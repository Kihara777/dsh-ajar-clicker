/**
 * **哪些请求不搬进隧道。**
 *
 * worker 自己有几条路径必须放行 —— 否则它会把**自己**、以及**诊断回话**
 * 也塞进隧道，而那条隧道恰好可能正是不通的那个（那就再也查不到原因了）。
 *
 * 抽出来有一个具体理由：这一格决定「什么会绕过隧道」，而它此前是
 * 三行 `startsWith` 内联在 `fetch` 事件里 —— 那种写法在 Node 里跑不了，
 * 于是它一直没有判据。**而它有一个真的坏的写法**，见下面 `bug`。
 *
 * ## 那个 bug（2026-12-08 抽出来的时候发现）
 *
 * 原来是一张混着的清单：`['/ajar-public/', '/ajar-report']`。
 * 后一个**没有尾斜杠**，而它走的是 `startsWith` —— 于是
 * `/ajar-report-anything` 也会被当成"worker 自己的"，**静默绕过隧道**。
 *
 * 今天 dsh 没有这样的路径，所以它没造成事故。但这类判定的错误形态是
 * 「多放行了一条」，而症状是**看不见的**（那条请求根本没进隧道，
 * 也就不会出现在任何日志里）。所以清单拆成两张：精确的归精确，前缀的带斜杠。
 */

/** 要**完全相等**才算自己的（它们不是目录）。 */
export const SELF_EXACT = ['/ajar-report']

/** 要**以斜杠结尾**才当前缀匹配 —— 少了斜杠就会吞掉邻居。 */
export const SELF_PREFIX = ['/ajar-public/', '/ajar-seam/', '/ajar-clicker/']

/**
 * 这条请求要不要搬进隧道？
 *
 * @param {URL} url
 * @param {string} selfOrigin worker 自己的 origin（`self.location.origin`）
 */
export function shouldTunnel(url, selfOrigin) {
  // **只管自己这个 origin** —— 别人的请求不归我们搬
  if (url.origin !== selfOrigin) return false

  const p = url.pathname
  if (SELF_EXACT.includes(p)) return false
  if (SELF_PREFIX.some((x) => p.startsWith(x))) return false

  // **其余全部走隧道** —— 包括 `/api/remote.mux`。
  // 那一条是 dsh 的主 RPC 通道，**它必须被搬走**：留在外面就是明文。
  return true
}
