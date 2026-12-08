/**
 * **在 HTML 的最前面插上 ws-shim。**
 *
 * 抽出来只有一个理由：**它是「WebSocket 不落中继」这句话的唯一保证点**，
 * 而它此前内联在 `fetch` 事件里 —— 那段代码在 Node 里跑不了，
 * 于是这一格一直没有判据（`clicker` 是四个仓里唯一零判据的一个）。
 *
 * 而它真的会坏，坏法很具体：
 *
 * ```
 * 插在 <head> 之后而不是之前 → dsh 的脚本已经拿到真的 WebSocket 了，shim 白装
 * 认不出 <HEAD> 或 <head lang="zh"> → 走到「没有 head」那一支，插到最前面去
 *   （那一支是对的，但它说明正则漏了一种写法）
 * 没有 head 的片段 → 必须仍然插在最前面，不能拼在后面
 * ```
 *
 * 所以这里只做一件事，判据也只需要四格 —— 见 `test/inject.test.js`。
 */

/** shim 的地址是固定的：它与 `sw.js` 同在 `/ajar-public/` 下。 */
export const SHIM_TAG = '<script src="/ajar-public/ws-shim.js"></script>'

/**
 * 把 shim 插到 `<head ...>` 的**紧后面**（也就是页面里第一个脚本位）；
 * 没有 `<head>` 的片段，就贴在字符串最前面。
 *
 * **不处理「已经插过」**：每一次响应都是新的 HTML，重复插只可能出现在
 * 调用方把同一份字符串喂两次 —— 那不是这条通道会发生的事（真发生了，
 * 症状是页面上两个 shim，第二个会把第一个覆盖掉，仍然是同一份实现）。
 */
export function injectShim(html, tag = SHIM_TAG) {
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + html
}
