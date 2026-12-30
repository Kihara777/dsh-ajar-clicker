// **Service Worker 保活** —— 2026-12-30 实测：Chrome 在 SW 空闲 30s 后回收它
// （sw-event：11:30:30 stopping → 11:43 starting），而我们的长传输（6.9MB 的
// client-modules）恰好死在这一刻：WT session 被关 → `Session closed (code 0)`
// → reader.read() 悬住 → 页面停在 loading。`event.waitUntil` 也拦不住。
// 页面每 10s 发一个 fetch：SW 的 fetch 事件重置 idle 计时。
// 路径在 `/ajar-public/` 下 —— shouldTunnel 会让它 bypass 隧道，不会递归。
setInterval(() => {
  try { fetch('/ajar-public/keepalive', { cache: 'no-store' }).catch(() => {}) } catch { /* 页面卸载中 */ }
}, 10000)

/**
 * 把 `window.WebSocket` 换成一个走我们通道的实现。
 *
 * ## 为什么必须这么做
 *
 * ```
 * Service Worker 的 fetch 事件**不覆盖 WebSocket**
 *         ↓
 * dsh 的 /api/remote.mux 直接打到了中继
 *         ↓
 * 而那是它的主 RPC 通道 —— 最要紧的那一条恰恰是裸奔的
 * ```
 *
 * 而换成这个之后，帧走 MessageChannel → worker → 通道 → 主机。
 *
 * ## 它必须在 dsh 的任何脚本之前执行
 *
 * worker 把它插在 `<head>` 的**最前面**。插在后面就来不及 ——
 * 那时 dsh 已经拿到真的 `WebSocket` 了。
 *
 * ## 它只做 dsh 用到的那部分
 *
 * ```
 * 有   构造、(url, protocols)、send、close、binaryType
 *      事件 onopen / onmessage / onclose / onerror + addEventListener
 * 没有 扩展协商、permessage-deflate、子协议语义
 * ```
 *
 * **不支持的要明确抛**，而不是装作支持 —— 一个"看起来能用"的替身
 * 比没有替身更坏。
 */
;(() => {
  const RealWebSocket = window.WebSocket
  if (RealWebSocket === undefined) return
  if (navigator.serviceWorker === undefined) return
  if (navigator.serviceWorker.controller === null) return

  const CONNECTING = 0
  const OPEN = 1
  const CLOSING = 2
  const CLOSED = 3

  let nextId = 1

  class TunneledWebSocket extends EventTarget {
    #id = String(nextId++)
    #state = CONNECTING
    #buffered = []

    constructor(url, protocols) {
      super()
      // **子协议在这一层没有意义** —— 帧是原样搬的，握手在主机那边发生。
      // 与其装作协商过，不如说清楚。
      if (protocols !== undefined && (Array.isArray(protocols) ? protocols.length > 0 : protocols !== '')) {
        throw new Error('ajar ws-shim: 不支持子协议协商')
      }
      this.url = String(url)
      this.readyState = CONNECTING
      this.binaryType = 'blob'
      this.onopen = null
      this.onmessage = null
      this.onclose = null
      this.onerror = null

      const absolute = new URL(this.url, location.href).toString()
      navigator.serviceWorker.controller.postMessage({ type: 'ws-open', id: this.#id, url: absolute })

      const onReply = (event) => {
        const data = event.data
        if (data === null || typeof data !== 'object' || data.ws !== this.#id) return
        if (data.type === 'open') {
          this.readyState = OPEN
          this.#state = OPEN
          this.#emit('open', new Event('open'))
          // **先缓冲再发** —— 构造之后立刻 send 是常见写法
          for (const frame of this.#buffered) this.#send(frame)
          this.#buffered = []
        } else if (data.type === 'message') {
          const payload = data.kind === 'text' ? data.data : Uint8Array.from(atob(data.data), (c) => c.charCodeAt(0))
          this.#emit('message', new MessageEvent('message', { data: payload }))
        } else if (data.type === 'close') {
          this.readyState = CLOSED
          this.#state = CLOSED
          this.#emit('close', new CloseEvent('close', { code: data.code ?? 1000, reason: data.reason ?? '' }))
        }
      }
      navigator.serviceWorker.addEventListener('message', onReply)
      this.#cleanup = () => navigator.serviceWorker.removeEventListener('message', onReply)
    }

    #cleanup = () => {}

    #emit(type, event) {
      const handler = this['on' + type]
      if (typeof handler === 'function') handler.call(this, event)
      this.dispatchEvent(event)
    }

    send(data) {
      if (this.readyState === CONNECTING) {
        this.#buffered.push(data)
        return
      }
      if (this.readyState !== OPEN) throw new Error('ajar ws-shim: 已经关了')
      this.#send(data)
    }

    #send(data) {
      const kind = typeof data === 'string' ? 'text' : 'binary'
      const payload = kind === 'text'
        ? data
        : btoa(String.fromCharCode(...new Uint8Array(data)))
      navigator.serviceWorker.controller.postMessage({
        type: 'ws-send', id: this.#id, kind, data: payload,
      })
    }

    close(code = 1000, reason = '') {
      if (this.readyState >= CLOSING) return
      this.readyState = CLOSING
      navigator.serviceWorker.controller.postMessage({ type: 'ws-close', id: this.#id, code, reason })
      this.#cleanup()
    }
  }

  // 常量放在类上 —— 有代码会读它们
  TunneledWebSocket.CONNECTING = CONNECTING
  TunneledWebSocket.OPEN = OPEN
  TunneledWebSocket.CLOSING = CLOSING
  TunneledWebSocket.CLOSED = CLOSED

  window.WebSocket = TunneledWebSocket
  // **留一条痕迹**：从外面看不到替换有没有生效，而它必须生效
  document.documentElement.dataset.ajarWsShim = '1'
})()
