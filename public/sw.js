/**
 * clicker 的 Service Worker —— **它把整个 dsh 扛在自己身上。**
 *
 * ## 它在做什么
 *
 * ```
 * 浏览器要 https://dsh.g41.moe/anything
 *         ↓ 被这个 worker 截下
 * 它把请求塞进一条 **pqNoise 加密的通道**
 *         ↓
 * 中继只搬密文 → 主机的 hatch → 本机的 dsh
 * ```
 *
 * **中继从头到尾看不到一个 URL、一个字节。** 这是 B 方案的全部意义。
 *
 * ## 为什么非得是 Service Worker
 *
 * ```
 * 页面里 patch fetch    只管页面自己的 JS —— iframe / 图片 / 导航都跑出去了
 * iframe + 改写 URL     脆,而且绝对路径一片一片失效
 * Service Worker        **拦得住这个 origin 的一切**,包括导航与子资源
 * ```
 *
 * ## 一条绕过自己的路径
 *
 * worker 脚本与它的 import **不由 fetch 事件经手**（那是浏览器直接取的），
 * 所以 `/ajar-sw.js` 与 `/ajar-seam/*` 不会造成递归。
 */
// **不要 import '/ajar-seam/index.js'** —— 那是 Node 的入口，
// 它导出 `nodeBackend`，而那个模块 import 'node:crypto'。
// 浏览器里整条 import 链会失败，而症状只是「worker 装不上」。
// 所以只拿这里真的用得上的几个模块。
import { Handshake } from '/ajar-seam/handshake.js'
import { RecordLayer } from '/ajar-seam/frame.js'
import { ChunkReader, encodeChunk, iterateWebReadable } from '/ajar-seam/stream.js'
// **导出名是 decode，不是 decodeMessage** —— 名字对不上是链接失败，
// 而 Chrome 只报「脚本求值失败」，一个字都不提是哪个名字。实测踩过。
import { encodeRequest, encodeResponse, decode as decodeMessage } from '/ajar-seam/message.js'
import { encodePairing } from '/ajar-seam/pairing.js'
import { encodeWsOpen, encodeWsFrame, encodeWsClose, decodeWsFrame } from '/ajar-seam/ws.js'
import { encodeHttpRequest, decodeHttpResponse } from '/ajar-seam/http.js'
import { base64Decode } from '/ajar-seam/bytes.js'
import { browserBackend } from '/ajar-clicker/backend-browser.js'
import { loadOrCreateIdentity, createProof } from '/ajar-clicker/auth-browser.js'
import { injectShim } from '/ajar-public/inject.js'
import { shouldTunnel } from '/ajar-public/route.js'
import { createCookieJar } from '/ajar-public/cookie-jar.js'

const config = new URL(self.location.href).searchParams
const LODGE = config.get('lodge')
const HOST_PUBLIC = config.get('host')
/**
 * **这条连接要连哪一台。**
 *
 * 库按**注册时的 path** 分流会话（客户端连接时的 query 服务端拿不到 —— 见 lodge 的探针），
 * 所以「连哪一台」只能写进 path：`/api/ajar/connect/<hostId>`。
 * 没给 `id` 时退回旧的 `/ajar`（单主机兜底）。
 */
const HOST_ID = config.get('id') ?? ''
const WT_PATH = HOST_ID === '' ? '/ajar' : `/api/ajar/connect/${encodeURIComponent(HOST_ID)}`
/**
 * 中继证书的指纹（base64 sha-256）。
 *
 * **只有自签证书才需要它。** 如果中继用的是真证书（比如 `dsh.g41.moe`），
 * 这一项可以不传 —— 那时浏览器的正常校验就够了，而正常校验更好。
 */
const CERT_HASH = config.get('cert')

/**
 * **worker 自己的 cookie 罐。**
 *
 * ## 为什么要自己管
 *
 * `Set-Cookie` 是**禁止的响应头**：脚本构造的 `Response` 里放不进去。
 * 所以「把 dsh 的 Set-Cookie 转发给浏览器」这条路根本不通 ——
 * 实测的症状是**重定向死循环**（浏览器永远拿不到那个会话 cookie）。
 *
 * 而这里所有请求都经过这一层，所以罐子放在这里反而更合适：
 * **cookie 根本不需要进浏览器**，它连存在过的痕迹都没有。
 *
 * ```
 * 回来的 set-cookie   → 存进罐子，从响应里拿掉
 * 出去的请求          → 从罐子里取，加到 headers
 * ```
 */
// **罐子抽在 cookie-jar.js 里**，判据在 test/cookie-jar.test.js。
// 它管着登录态：Set-Cookie 不能交给浏览器（那是禁止的响应头），只能由 worker 自己拿。
// 原来这里只有一张裸 Map —— `Max-Age=0` 只会把值置空，而浏览器是删掉那一条。
const jar = createCookieJar()

/** 一条已建立的通道。**整个 origin 共用一条** —— 那也是一条连接的全部意义。 */
let channel = null
let nextChannelNo = 0
let opening = null

/**
 * 只建通道并握手 —— **不验身份**。绑定用的就是这一条。
 *
 * **WebTransport 冷启动那一下会失败**（`Opening handshake failed`）——
 * 2026-12-24 实测：同一条链上第一次 `wt.ready` 失败，几秒后再连就通了。
 * 一次失败不该直接变成 502 让用户去碰运气刷新，所以这里等 1 秒重试，
 * 最多 4 次。
 */
async function openRawChannel() {
  let lastError
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await openRawChannelOnce()
    } catch (e) {
      lastError = e
      // **诊断**：每一次重试的失败原因都报出去（看 4 次各挂在哪）
      try { await fetch('/ajar-report', { method: 'POST', body: 'openRawChannel attempt ' + (attempt + 1) + '/4 failed: ' + (e && e.message ? e.message : String(e)) }) } catch {}
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1000))
    }
  }
  throw lastError
}

async function openRawChannelOnce() {
  const chn = ++nextChannelNo

  // **换成 WebSocket（TCP）** —— 2026-12-30 实测：到 VPS 的 QUIC（WebTransport）
  // 吞吐只有 ~1KB/s（每 ~2 个 RTT 才 1226B），而 TCP 是 4.25MB/s。
  // 同源 wss:// 经 nginx 反代到 lodge 的 /api/ajar/connect/<hostId>。
  const ws = new WebSocket(`wss://${self.location.host}${WT_PATH}`)
  ws.binaryType = 'arraybuffer'
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error('WS_OPEN_ERROR')), { once: true })
  })

  // 把 ws 的 message 变成异步可迭代（与原来的 iterateWebReadable 同形）。
  const chunks = []
  let wake = null
  let wsClosed = false
  let wsError = null
  ws.addEventListener('message', (ev) => {
    chunks.push(new Uint8Array(ev.data))
    if (wake !== null) { const w = wake; wake = null; w() }
  })
  ws.addEventListener('close', () => { wsClosed = true; if (wake !== null) { const w = wake; wake = null; w() } })
  ws.addEventListener('error', () => { wsError = new Error('WS_ERROR'); if (wake !== null) { const w = wake; wake = null; w() } })
  const wsReadable = (async function* () {
    for (;;) {
      if (chunks.length > 0) { yield chunks.shift(); continue }
      if (wsError !== null) throw wsError
      if (wsClosed) return
      await new Promise((r) => { wake = r })
    }
  })()

  const countedReadable = (async function* () {
    let total = 0
    let n = 0
    for await (const v of wsReadable) {
      total += v.length
      n += 1
      if (n % 200 === 0) try { fetch('/ajar-report', { method: 'POST', body: 'ch' + chn + ' ws read ' + n + '块 total=' + total }) } catch {}
      yield v
    }
  })()
  let chunkLogN = 0
  const reader = new ChunkReader(countedReadable, (m) => {
    chunkLogN += 1
    if (chunkLogN % 50 === 1) try { fetch('/ajar-report', { method: 'POST', body: 'ch' + chn + ' ' + m }) } catch {}
  })
  const writer = {
    write: (chunk) => { ws.send(chunk); return Promise.resolve() },
    close: () => ws.close(),
  }
  const wt = {
    closed: new Promise((resolve, reject) => {
      ws.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true })
      ws.addEventListener('error', () => reject(new Error('WS_ERROR')), { once: true })
    }),
    close: () => ws.close(),
  }

  const hs = await new Handshake({
    role: 'initiator',
    backend: browserBackend,
    remoteStatic: await browserBackend.decodePublic(base64Decode(HOST_PUBLIC)),
  }).init()

  await writer.write(encodeChunk(await hs.write(new Uint8Array(0))))
  const second = await reader.readChunk()
  if (second === null) {
    // 诊断：哪一次、等了多久 —— 4 次重试里每次的结局都要能看见
    try { await fetch('/ajar-report', { method: 'POST', body: 'openRawChannel: second === null (HANDSHAKE_TRUNCATED)' }) } catch {}
    throw new Error('HANDSHAKE_TRUNCATED')
  }
  await hs.read(second)

  return {
    wt,
    reader,
    writer,
    layer: new RecordLayer({
      send: hs.transport().send,
      receive: hs.transport().receive,
      handshakeHash: hs.handshakeHash,
      backend: browserBackend,
    }),
    // **通道绑定用的那个哈希** —— 身份签名要把它签进去
    handshakeHash: hs.handshakeHash,
  }
}

/** 建通道、握手、**然后证明身份**。返回一条能用的通道。 */
async function openChannel() {
  const raw = await openRawChannel()
  const { wt, reader, writer, layer } = raw

  // ── **身份：握手之后第一件事** ──────────────────────────────
  // 主机没验过之前不会给任何数据，所以这一步失败就等于连不上。
  const identity = await loadOrCreateIdentity()
  // **把这个客户端的公钥报出来** —— 它是"绑定"需要的那一半。
  // 在真正的绑定流程做出来之前，这一步是手抄的，所以这里明说是一次性动作。
  try {
    const b64 = btoa(String.fromCharCode(...identity.publicKeyRaw))
    await fetch('/ajar-report', { method: 'POST', body: '客户端公钥 ' + b64 })
  } catch { /* 报不出去不影响连接 */ }

  const proof = await createProof(identity, raw.handshakeHash)
  await writer.write(encodeChunk(await layer.seal(
    encodeRequest({ id: 0, op: 'auth', body: proof }),
  )))
  const authReplyChunk = await reader.readChunk()
  if (authReplyChunk === null) throw new Error('主机在验身份之前就断开了')
  const authReply = decodeMessage(await layer.open(authReplyChunk))
  if (authReply.ok !== true) {
    // **说清是被拒还是没报备** —— 这两件事对用户的意义完全不同
    throw new Error(authReply.raw === 'UNKNOWN_CLIENT'
      ? '这台主机不认这个客户端 —— 先做一次绑定'
      : `身份没通过：${authReply.raw ?? authReply.code}`)
  }

  const c = {
    wt, reader, writer, layer,
    nextId: 1,
    pending: new Map(),
    pump: null,
  }
  // **连接断了要立刻把 channel 清掉** —— 不能等 startPump 的 catch/finally：
  // 那之间有个空窗，ensureChannel 会返回这条死通道，roundTrip 的 write
  // 抛 `Connection lost` → 502（2026-12-25 实测）。
  // **诊断**：谁关了这条 WT session（closed 的 error/reason）
  wt.closed.then(
    () => { if (channel === c) channel = null; try { fetch('/ajar-report', { method: 'POST', body: 'wt.closed: ok' }) } catch {} },
    (e) => { if (channel === c) channel = null; try { fetch('/ajar-report', { method: 'POST', body: 'wt.closed error: ' + (e && e.message ? e.message : String(e)) }) } catch {} },
  )
  return c
}

/** **一条通道、多个并发请求** —— 靠 id 对上。 */
function startPump(c) {
  if (c.pump !== null) return
  const seenPumpIds = new Set()
  let msgCount = 0
  c.pump = (async () => {
    try {
      for (;;) {
        const chunk = await c.reader.readChunk()
        if (chunk === null) {
          // 诊断：流断了（对端关 / idle）时谁先发现
          try { await fetch('/ajar-report', { method: 'POST', body: 'pump ended: readChunk null' }) } catch {}
          break
        }
        const msg = decodeMessage(await c.layer.open(chunk))
        msgCount += 1
        if (msgCount <= 40) try { fetch('/ajar-report', { method: 'POST', body: 'pump msg #' + msgCount + ' id=' + msg.id + ' more=' + msg.more + ' bytes=' + chunk.length }) } catch {}
        // 诊断：每个 id 的第一条 msg 到没到（看那 5 个 head 帧是否到达 SW）
        if (!seenPumpIds.has(msg.id)) {
          seenPumpIds.add(msg.id)
          try { fetch('/ajar-report', { method: 'POST', body: 'pump first id=' + msg.id + ' more=' + msg.more + ' bytes=' + chunk.length }) } catch {}
        }
        const slot = c.pending.get(msg.id)
        if (slot !== undefined) {
          slot.push(msg)
          // **没写 more 就是最后一块** —— 到这里这个 id 才算完
          if (msg.more !== true) { c.pending.delete(msg.id); slot.close() }
        }
      }
    } catch (e) {
      // 诊断：读/解帧的错是什么
      try { await fetch('/ajar-report', { method: 'POST', body: 'pump error: ' + (e && e.message ? e.message : String(e)) }) } catch {}
      // 通道断了：把所有等着的都叫醒，**不要让它们挂到超时**
      for (const [, slot] of c.pending) slot.close()
      c.pending.clear()
    } finally {
      c.pump = null
      channel = null
    }
  })()
}

async function ensureChannel() {
  if (channel !== null) return channel
  if (opening !== null) return await opening
  opening = (async () => {
    try {
      const c = await openChannel()
      channel = c
      startPump(c)
      return c
    } finally {
      opening = null
    }
  })()
  return await opening
}

/**
 * 一条请求走一趟 —— **而回应可能是很多块。**
 *
 * 正常的页面是一次头 + 一块数据 + 一块"完了"；
 * 而 SSE 会在中间一直挂着，直到上游自己结束。
 *
 * 所以这里返回的是一个 `ReadableStream`，不是 `{status, headers, body}`。
 */
async function roundTrip(request) {
  // 诊断：每条需求走 roundTrip 时都报一声（看 `/` 卡在哪）
  try { fetch('/ajar-report', { method: 'POST', body: 'roundTrip start: ' + request.method + ' ' + request.path }) } catch {}
  const c = await ensureChannel()
  const id = c.nextId++
  // 诊断：id 分配 + 路径（看 6 个并发 id 有没有撞 / 哪个 id 没回 head）
  try { fetch('/ajar-report', { method: 'POST', body: 'roundTrip id=' + id + ' ' + String(request.path).slice(0, 60) }) } catch {}
  // **`await request.body` 是错的。** body 是一个 ReadableStream，
  // `new Uint8Array(stream)` 得到的是空数组 —— 于是 POST 一个个都成了空体，
  // dsh 全回 400，而请求看起来"发出去了"（实测踩过）。
  const body = request.hasBody === true
    ? new Uint8Array(await request.arrayBuffer())
    : new Uint8Array(0)
  const headers = {}
  for (const [k, v] of request.headers) headers[k] = v
  // **cookie 从罐子里取** —— 浏览器那份可能压根没有（见上面那段）
  delete headers.cookie
  // **长度以真实字节为准** —— 浏览器报的那个数可能和我们对不上
  if (headers['content-length'] !== undefined) {
    delete headers['content-length']
  }
  const cookie = jar.header()
  if (cookie !== null) headers.cookie = cookie
  const wire = encodeRequest({
    id,
    op: 'http',
    body: encodeHttpRequest({ method: request.method, path: request.path, headers, body }),
  })

  // **同一个 id 会来很多次** —— 所以槽位是一组回调，不是一个 resolve
  const queue = []
  let wake = null
  let ended = false
  let failure = null
  const notify = () => { if (wake !== null) { const w = wake; wake = null; w() } }
  c.pending.set(id, {
    push: (msg) => {
      if (msg.ok !== true) { failure = new Error(msg.code ?? 'REQUEST_FAILED'); ended = true }
      else queue.push(msg)
      notify()
    },
    close: () => { ended = true; notify() },
  })

  await c.writer.write(encodeChunk(await c.layer.seal(wire)))

  // 第一块必须是头 —— 等它到了才建 Response
  const first = await (async () => {
    while (queue.length === 0) {
      if (failure !== null) throw failure
      if (ended) throw new Error('CHANNEL_CLOSED')
      await new Promise((r) => { wake = r })
    }
    return queue.shift()
  })()
  const head = decodeHttpResponse(first.body)
  // 诊断：头回来了没
  try { fetch('/ajar-report', { method: 'POST', body: 'roundTrip head: ' + head.status + ' ' + request.path }) } catch {}
  // 回来的 cookie 存进罐子 —— 它不进浏览器
  jar.remember(head.headers['set-cookie'])

  return {
    status: head.status,
    headers: head.headers,
    body: new ReadableStream({
      async pull(controller) {
        for (;;) {
          if (queue.length > 0) { controller.enqueue(queue.shift().body); return }
          if (failure !== null) { controller.error(failure); return }
          if (ended) { controller.close(); return }
          await new Promise((r) => { wake = r })
        }
      },
      cancel() {
        // 诊断：谁取消（浏览器取消流时打一条）
        try { fetch('/ajar-report', { method: 'POST', body: 'roundTrip cancel: ' + request.path }) } catch {}
        c.pending.delete(id)
      },
    }),
  }
}

/**
 * 页面可以叫 worker 做两件事 —— **它们都需要通道，而通道在这里。**
 *
 * ```
 * pair   用一个码把自己绑上（还没身份的时候唯一的合法动作）
 * reset  忘掉身份（换一台机器或者重新绑定的时候用）
 * ```
 */
self.addEventListener('message', (event) => {
  const data = event.data
  if (data === null || typeof data !== 'object') return
  // **两条回话的路都要留着。**
  //
  // ```
  // 页面给了 MessagePort   → 用它（绑定页就是这样，它拿得到即时回话）
  // 页面没给               → 用 event.source（ws 的帧可能在很久之后才到，
  //                          那时 port 早就关了，而 source 还在）
  // ```
  //
  // 一开始我只留了 source 那条，于是绑定页的回话（它发的是 port）丢了 ——
  // 页面上看着像"按了没反应"（实测）。
  const page = event.source ?? null
  const givenPort = event.ports?.[0] ?? null
  const port = {
    postMessage: (msg) => {
      try {
        if (givenPort !== null) givenPort.postMessage(msg)
        else page?.postMessage(msg)
      } catch { /* 页面走了 */ }
    },
  }
  const reply = (msg) => { try { port.postMessage(msg) } catch { /* 页面走了 */ } }

  if (data.type === 'ws-open') {
    void (async () => {
      try {
        await openWs(data.id, data.url, port)
        reply({ ws: data.id, type: 'open' })
      } catch (e) {
        reply({ ws: data.id, type: 'close', code: 1006, reason: e.message })
      }
    })()
    return
  }
  if (data.type === 'ws-send') {
    void sendWs(data.id, data.kind, data.data).catch(() => { /* 关了就算了 */ })
    return
  }
  if (data.type === 'ws-close') {
    void closeWs(data.id).catch(() => {})
    return
  }

  if (data.type === 'pair') {
    void (async () => {
      try {
        await pairWith(data.code)
        reply({ ok: true })
      } catch (e) {
        reply({ ok: false, message: e && e.message ? e.message : String(e) })
      }
    })()
  }
})

/**
 * 页面里换掉的 `window.WebSocket` 从这里走。
 *
 * ```
 * 页面 shim  --postMessage-->  这个 worker  --通道-->  hatch  --真的 ws--> 本机
 * ```
 *
 * **每条 ws 占一个通道 id**：开的时候那条 `ws-open` 会一直流回来（more:true），
 * 而 `ws-send` / `ws-close` 是另外两条短请求。
 */
const wsSockets = new Map()

async function openWs(pageId, url, port) {
  const c = await ensureChannel()
  const id = c.nextId++
  const wire = encodeRequest({ id, op: 'ws-open', body: encodeWsOpen({ url }) })
  const queue = []
  let wake = null
  let ended = false
  let failure = null
  const notify = () => { if (wake !== null) { const w = wake; wake = null; w() } }

  c.pending.set(id, {
    push: (msg) => {
      if (msg.ok !== true) { failure = new Error(msg.raw ?? msg.code ?? 'WS_FAILED'); ended = true }
      else queue.push(msg)
      notify()
    },
    close: () => { ended = true; notify() },
  })
  await c.writer.write(encodeChunk(await c.layer.seal(wire)))

  // 第一块：主机给的 socket id
  const first = await (async () => {
    for (;;) {
      if (queue.length > 0) return queue.shift()
      if (failure !== null) throw failure
      if (ended) throw new Error('WS_CLOSED')
      await new Promise((r) => { wake = r })
    }
  })()
  const head = decodeWsFrame(first.body)
  wsSockets.set(pageId, { socketId: head.socket, channel: c })

  // 然后把帧一条条推回页面
  void (async () => {
    for (;;) {
      if (queue.length > 0) {
        const msg = queue.shift()
        const frame = decodeWsFrame(msg.body)
        if (frame.data.length > 0) {
          port?.postMessage({
            ws: pageId, type: 'message', kind: frame.kind,
            data: frame.kind === 'text'
              ? new TextDecoder().decode(frame.data)
              : btoa(String.fromCharCode(...frame.data)),
          })
        }
        continue
      }
      if (failure !== null) { port?.postMessage({ ws: pageId, type: 'close', code: 1006, reason: failure.message }); break }
      if (ended) { port?.postMessage({ ws: pageId, type: 'close', code: 1000 }); break }
      await new Promise((r) => { wake = r })
    }
    wsSockets.delete(pageId)
    c.pending.delete(id)
  })()

  return head.socket
}

async function sendWs(pageId, kind, data) {
  const entry = wsSockets.get(pageId)
  if (entry === undefined) throw new Error('NO_SUCH_WS')
  const payload = kind === 'text'
    ? new TextEncoder().encode(data)
    : Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
  const id = entry.channel.nextId++
  const answered = new Promise((resolve, reject) => {
    entry.channel.pending.set(id, {
      push: (msg) => (msg.ok === true ? resolve() : reject(new Error(msg.raw ?? 'WS_SEND_FAILED'))),
      close: () => reject(new Error('WS_CLOSED')),
    })
  })
  await entry.channel.writer.write(encodeChunk(await entry.channel.layer.seal(
    encodeRequest({ id, op: 'ws-send', body: encodeWsFrame({ socket: entry.socketId, kind, data: payload }) }),
  )))
  await answered
}

async function closeWs(pageId) {
  const entry = wsSockets.get(pageId)
  if (entry === undefined) return
  wsSockets.delete(pageId)
  const id = entry.channel.nextId++
  await entry.channel.writer.write(encodeChunk(await entry.channel.layer.seal(
    encodeRequest({ id, op: 'ws-close', body: encodeWsClose({ socket: entry.socketId }) }),
  )))
}

/**
 * 用一个码把自己绑上。
 *
 * **绑定是一条独立的一次性连接** —— 它不需要（也不该需要）先有身份。
 * 绑完就断，然后重新连一次，那时名单上就有它了。
 */
async function pairWith(code) {
  const identity = await loadOrCreateIdentity()
  const c = await openRawChannel()
  try {
    await c.writer.write(encodeChunk(await c.layer.seal(
      encodeRequest({ id: 0, op: 'pair', body: encodePairing({ code, publicKey: identity.publicKeyRaw }) }),
    )))
    const chunk = await c.reader.readChunk()
    if (chunk === null) throw new Error('主机在绑定时断开了')
    const msg = decodeMessage(await c.layer.open(chunk))
    if (msg.ok !== true) throw new Error(msg.raw === 'NO_PAIRING_OPEN'
      ? '主机那边没有开着的绑定 —— 先在本机发一个码'
      : `绑定失败：${msg.raw ?? msg.code}`)
  } finally {
    try { c.wt.close() } catch { /* 已经关了 */ }
  }
}

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  // **什么会绕过隧道** 是一格判据（route.js）—— 这里只问一句，不在这里重新想一遍。
  // 原来那三行里有个真的坏写法：`/ajar-report` 没尾斜杠却走 startsWith，
  // 于是 `/ajar-report-anything` 静默绕过隧道。
  if (!shouldTunnel(url, self.location.origin)) return

  // **诊断**：看每次走隧道的请求有没有到 SW（mode + path）——
  // 2026-12-25：绑定成功 + 身份通过之后 `/` 一直没到，需要先分清是
  // 「导航请求没被 SW 接住」还是「接住了但 roundTrip 卡住」。
  try {
    fetch('/ajar-report', { method: 'POST', body: 'sw fetch: ' + event.request.mode + ' ' + url.pathname })
  } catch { /* 报不出去不影响 */ }

  const work = (async () => {
    try {
      const res = await roundTrip({
        method: event.request.method,
        // **path 原样** —— 带 query。改写会让 dsh 里的绝对路径一片失效
        path: url.pathname + url.search,
        headers: event.request.headers,
        // **整个 request 传进去读** —— 见 roundTrip 里那段注释
        arrayBuffer: () => event.request.arrayBuffer(),
        hasBody: event.request.method !== 'GET' && event.request.method !== 'HEAD',
      })
      // **逐跳头不能带回去** —— 浏览器会因为 transfer-encoding 之类拒收
      const headers = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        const lower = k.toLowerCase()
        if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') continue
        // **set-cookie 不进浏览器** —— 它已经在罐子里了，而放进 Response 也会被丢掉
        if (lower === 'set-cookie') continue
        try { headers.set(k, v) } catch { /* 非法头值：跳过，不因一个头丢掉整个响应 */ }
      }
      // **HTML 要改写**：在 <head> 最前面插 ws-shim。
      // Service Worker 拦不到 WebSocket，但**它能改 HTML** —— 而那已经够了。
      const type = (res.headers['content-type'] ?? '')
      const isHtml = String(type).includes('text/html')

      if (isHtml) {
        const buf = await new Response(res.body).arrayBuffer()
        const html = new TextDecoder().decode(buf)
        // **诊断**：HTML 到了多少字节（对照 dsh 直接 curl 的 57243B）
        try { fetch('/ajar-report', { method: 'POST', body: 'html len: ' + buf.byteLength + ' ' + res.status + ' ' + url.pathname }) } catch {}
        // **必须是最前面**：dsh 的脚本一旦执行，就已经拿到真的 WebSocket 了。
        // 这一步抽在 inject.js 里，判据在 test/inject.test.js —— 纯字符串，不需要浏览器。
        const patched = injectShim(html)
        headers.delete('content-length')
        return new Response(patched, { status: res.status, headers })
      }

      // **非 HTML 也必须缓冲完再回** —— respondWith 的 promise 一旦 resolve，
      // fetch 事件就算结束，Chrome 会在 30s idle 后回收 SW；而流还没泵完就被掐断。
      // 2026-12-30 实测：6.9MB 的 client-modules 中途被掐 → Session closed (code 0)
      // → 浏览器 reader.read() 悬住 → 页面停在 loading；sw-event 里能看到
      // stopping/stopped 与 13s 后 starting。
      const buf = await new Response(res.body).arrayBuffer()
      headers.delete('content-length')
      return new Response(buf, { status: res.status, headers })
    } catch (e) {
      // **失败要说清是通道的问题** —— 而不是伪装成一个 404
      try { await fetch('/ajar-report', { method: 'POST', body: 'sw 通道失败: ' + e.message }) } catch {}
      return new Response(`ajar: 通道没通 —— ${e.message}`, {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }
  })()
  event.respondWith(work)
  // **延长 SW 生命周期**：respondWith 的 promise 实测不够（Chrome 仍会在 30s 后回收），
  // waitUntil 是规范里专门用来延长事件生命周期的口子。
  event.waitUntil(work.then(() => undefined, () => undefined))
})
