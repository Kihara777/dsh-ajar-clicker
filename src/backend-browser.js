/**
 * 浏览器那边的原语后端 —— **与 `seam/src/backend-node.js` 逐字节一致。**
 *
 * ## 全靠 WebCrypto，一行密码学都不自己写
 *
 * Chromium 158 实测（2026-12-07）：
 *
 *     ✔ X25519        ✔ ML-KEM-768      ✔ ChaCha20-Poly1305
 *     ✔ SHA-256       ✔ HKDF-SHA256     ✘ BLAKE2s
 *         ↓
 *     这就是协议哈希用 SHA-256 的唯一理由 —— 而它足够硬
 *
 * ## 线上格式与 Node 完全相同
 *
 * ```
 * 公钥     SPKI DER（ML-KEM 1206 字节 / X25519 44 字节），前面两个字节放长度
 * 共享密钥 X25519 那半在前，ML-KEM 那半在后 —— **顺序即约定**
 * AEAD     密文 || tag（WebCrypto 与 node:crypto 的产出形状一样）
 * ```
 *
 * **任何一处顺序或长度前缀不同，派生出的密钥就不同，
 * 而症状只是「解不开」** —— 所以下面的注释标了每一处对应关系。
 */

const subtle = globalThis.crypto.subtle
const encoder = new TextEncoder()
const encode = (s) => encoder.encode(s)

/** **与 `seam/src/primitives.js` 里的两个常量必须一字不差。** */
const LABEL_CHAIN = 'ajar-chain'
const LABEL_MESSAGE = 'ajar-message'
const LABEL_I2R = 'ajar-initiator-to-responder'
const LABEL_R2I = 'ajar-responder-to-initiator'

/** 与 Node 那边同一个前缀约定：`[dhLen >> 8, dhLen & 0xff] + dh + kem`。 */
function encodeSpkiPair(dhSpki, kemSpki) {
  const dh = new Uint8Array(dhSpki)
  const out = new Uint8Array(2 + dh.length + kemSpki.byteLength)
  out[0] = (dh.length >> 8) & 0xff
  out[1] = dh.length & 0xff
  out.set(dh, 2)
  out.set(new Uint8Array(kemSpki), 2 + dh.length)
  return out
}

function splitPublic(bytes) {
  const n = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (n.length < 2) throw new Error('public: too short')
  const dhLen = (n[0] << 8) | n[1]
  if (n.length < 2 + dhLen) throw new Error('public: truncated dh')
  return { dh: n.subarray(2, 2 + dhLen), kem: n.subarray(2 + dhLen) }
}

export const browserBackend = Object.freeze({
  /** 一对混合密钥。**两半都是不可导出的? 不 —— 这里要能导出公钥，所以 private 也不能 extractable** */
  async generate() {
    const dh = await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])
    const kem = await subtle.generateKey(
      { name: 'ML-KEM-768' }, false, ['encapsulateBits', 'decapsulateBits'],
    )
    return { dh, kem }
  },

  async encodePublic(pair) {
    const dhSpki = await subtle.exportKey('spki', pair.dh.publicKey)
    const kemSpki = await subtle.exportKey('spki', pair.kem.publicKey)
    return encodeSpkiPair(dhSpki, kemSpki)
  },

  async decodePublic(bytes) {
    const { dh, kem } = splitPublic(bytes)
    return {
      dh: await subtle.importKey('spki', dh, { name: 'X25519' }, true, []),
      kem: await subtle.importKey('spki', kem, { name: 'ML-KEM-768' }, true, ['encapsulateBits']),
    }
  },

  /**
   * 一次混合协商的**前向** —— DH 与 KEM 各出一半。
   *
   * `X25519 那半在前` —— 与 Node 的 `Buffer.concat([dh, sharedKey])` 对应。
   */
  async mixForward(own, peer) {
    const dh = await subtle.deriveBits({ name: 'X25519', public: peer.dh }, own.dh.privateKey, 256)
    const { ciphertext, sharedKey } = await subtle.encapsulateBits({ name: 'ML-KEM-768' }, peer.kem)
    const shared = new Uint8Array(64)
    shared.set(new Uint8Array(dh), 0)
    shared.set(new Uint8Array(sharedKey), 32)
    return { shared, ciphertext: new Uint8Array(ciphertext) }
  },

  async mixBackward(own, peer, ciphertext) {
    const dh = await subtle.deriveBits({ name: 'X25519', public: peer.dh }, own.dh.privateKey, 256)
    const sharedKey = await subtle.decapsulateBits({ name: 'ML-KEM-768' }, own.kem.privateKey, ciphertext)
    const shared = new Uint8Array(64)
    shared.set(new Uint8Array(dh), 0)
    shared.set(new Uint8Array(sharedKey), 32)
    return shared
  },

  async hash(...parts) {
    const total = parts.reduce((n, p) => n + p.length, 0)
    const buf = new Uint8Array(total)
    let at = 0
    for (const p of parts) { buf.set(new Uint8Array(p), at); at += p.length }
    return new Uint8Array(await subtle.digest('SHA-256', buf))
  },

  /**
   * HKDF —— **两次派生，两个标签**，与 Node 那边一字不差。
   *
   * ## 为什么不是一次取 64 字节再劈开
   *
   * 因为这个浏览器的 `ChaCha20-Poly1305` **不支持 `importKey('raw')`**（实测）：
   *
   *     ✘ importKey('raw', bytes, {name:'ChaCha20-Poly1305'}, …) → NotSupportedError
   *     ✔ HKDF deriveKey(…, {name:'ChaCha20-Poly1305', length:256}, …)  → 可以
   *
   * 所以消息密钥必须**由 HKDF 直接派生出来**，而一次 deriveKey 只能出一样东西 ——
   * 于是链密钥与消息密钥分成两个派生。标签进 info。
   *
   * **注意参数位置**：WebCrypto 把 ikm 放在 importKey，把 salt 放在派生参数里。
   */
  async mixKey(chainKey, input) {
    const ikm = await subtle.importKey('raw', input, 'HKDF', false, ['deriveBits', 'deriveKey'])
    const base = { name: 'HKDF', hash: 'SHA-256', salt: chainKey }
    const chainBits = await subtle.deriveBits(
      { ...base, info: encode(LABEL_CHAIN) }, ikm, 256,
    )
    // **消息密钥是一个 CryptoKey，不是字节** —— 见上面那段理由
    const messageKey = await subtle.deriveKey(
      { ...base, info: encode(LABEL_MESSAGE) },
      ikm,
      { name: 'ChaCha20-Poly1305', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    return [new Uint8Array(chainBits), messageKey]
  },

  /**
   * 把链密钥切成两条方向密钥 —— **各自派生，都是 CryptoKey**。
   *
   * 不能重用 `mixKey` 的产物：那里返回的是「链密钥 + 一条消息密钥」，
   * 而这里需要**两条独立的**。Node 那边曾经拿链密钥当消息密钥用也能跑
   * （都是 32 字节裸密钥），而浏览器里立刻炸 —— 一个被巧合掩盖过的错误。
   */
  async split(chainKey) {
    const ikm = await subtle.importKey('raw', new Uint8Array(0), 'HKDF', false, ['deriveKey'])
    const base = { name: 'HKDF', hash: 'SHA-256', salt: chainKey }
    const make = (label) => subtle.deriveKey(
      { ...base, info: encode(label) },
      ikm,
      { name: 'ChaCha20-Poly1305', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    return [await make(LABEL_I2R), await make(LABEL_R2I)]
  },

  /**
   * AEAD 加密。`key` 是一个 CryptoKey（由 mixKey 派生）。
   *
   * **WebCrypto 的产出是 `密文 || tag`** —— 与 Node 那边 `body + authTag`
   * 拼出来的形状一样，所以线上不用再处理。
   */
  async seal(key, ad, plaintext, nonce) {
    const iv = nonce ?? new Uint8Array(12)
    const out = await subtle.encrypt(
      { name: 'ChaCha20-Poly1305', iv, additionalData: ad },
      key,
      plaintext,
    )
    return new Uint8Array(out)
  },

  async open(key, ad, ciphertext, nonce) {
    const iv = nonce ?? new Uint8Array(12)
    const out = await subtle.decrypt(
      { name: 'ChaCha20-Poly1305', iv, additionalData: ad },
      key,
      ciphertext,
    )
    return new Uint8Array(out)
  },
})
