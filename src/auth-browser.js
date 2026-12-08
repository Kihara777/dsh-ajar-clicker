/**
 * 客户端这一半 —— **它是那把钥匙。**
 *
 * ## 三样东西，三种寿命
 *
 * ```
 * 身份密钥对    这个客户端的身份。**绑定时生成，之后一直在。**
 *              私钥不可导出：它出不了浏览器，也就偷不走。
 * 序号          每连一次加一。**存放位置决定它有多难被回滚。**
 * ```
 *
 * ## 签名在浏览器里完成
 *
 * 私钥是 `extractable: false` 的 CryptoKey —— 脚本读不出它的字节，
 * 只能用 `crypto.subtle.sign` 让它签。**这就是"客户端不被篡改"之外的第二道**：
 * 就算脚本被换了，换出来的脚本也导不出那把私钥。
 */
import { signedPayload, encodeAuthProof } from '/ajar-seam/auth.js'

const DB = 'ajar-identity'
const STORE = 'keys'

/** 把 IndexedDB 包一层 —— CryptoKey 能直接存进去，而 localStorage 会把它变成字符串。 */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbGet(key) {
  const db = await openDb()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly').objectStore(STORE).get(key)
      tx.onsuccess = () => resolve(tx.result)
      tx.onerror = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function idbPut(key, value) {
  const db = await openDb()
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite').objectStore(STORE).put(value, key)
      tx.onsuccess = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally { db.close() }
}

const subtle = globalThis.crypto.subtle

/**
 * 拿这个客户端的身份。**没有就造一个** —— 那一步就是"绑定"的一半；
 * 另一半是把它交给主机（那需要主机自己也参与，见后面的绑定流程）。
 */
export async function loadOrCreateIdentity() {
  const saved = await idbGet('identity')
  if (saved !== undefined) return saved

  const pair = await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
  const raw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey))
  const identity = { privateKey: pair.privateKey, publicKeyRaw: raw }
  // **privateKey 存进去了但导不出来** —— extractable:false 的 CryptoKey
  // 可以放进 IndexedDB，而 exportKey 对它永远失败。
  await idbPut('identity', identity)
  return identity
}

/** 序号要往前走，而且**先落盘再签** —— 否则中途崩了会重用一个序号。 */
async function nextSeq() {
  const last = (await idbGet('seq')) ?? 0
  const next = last + 1
  await idbPut('seq', next)
  return next
}

/**
 * 造一份证明。
 *
 * 序号从库里取、加一、**先写回去**，然后才签 —— 顺序反过来的话，
 * 签名发出去而序号没落盘，下一次就会重用一个已经被主机记下的序号，
 * 而主机只会回一句 `REPLAYED`，看起来像"钥匙坏了"。
 */
export async function createProof(identity, handshakeHash) {
  const seq = await nextSeq()
  const sig = await subtle.sign(
    { name: 'Ed25519' }, identity.privateKey, signedPayload(handshakeHash, seq),
  )
  return encodeAuthProof({
    seq,
    publicKey: identity.publicKeyRaw,
    signature: new Uint8Array(sig),
  })
}
