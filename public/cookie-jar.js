/**
 * **cookie 罐。**
 *
 * 为什么它必须在这里：Service Worker **不能**把 `Set-Cookie` 交给浏览器 ——
 * 它是禁止的响应头（浏览器会直接丢掉），而页面又跑在另一个进程里。
 * 所以 worker 自己拿一张 Map 当罐子，下一次请求时拼成 `Cookie` 带回去。
 *
 * ## 抽出来时发现的缺陷（2026-12-08）
 *
 * 原来只做 `jar.set(name, value)` —— 一个属性都不解析。于是服务器用来**删**
 * cookie 的那条 `Max-Age=0` 只会把值设成空字符串：
 *
 * ```
 * Set-Cookie: dsh-session=; Max-Age=0   →   罐里 dsh-session → ''，下次发 "dsh-session="
 * ```
 *
 * 而浏览器在同样的情况下是**删掉**这一条。差别不是细节：罐里留下一条空值 cookie，
 * 服务端可能把它读成「登录态存在但为空」，而正确的读法是「没有登录态」。
 *
 * ## 边界
 *
 * - 只管同名覆盖，不区分 Path / Domain / Secure —— 这条通道是**单个 origin**，
 *   而 `Secure` 恒成立（整条都是 HTTPS）。
 * - 不做 URL 解码：值原样进、原样出（dsh 可能用它自己的编码）。
 * - **不吃 `Expires` 的未来时间做定时清理** —— 只在收到响应时按当时的时钟判一次。
 *   cookie 过期的精确语义不是这条通道需要扛的，罐子只要和服务器最近一次说法一致。
 */

/**
 * 解析一条 `Set-Cookie`。
 *
 * @param {string} line
 * @returns {{name: string, value: string, deleted: boolean} | null} 认不出返回 null
 */
export function parseSetCookie(line) {
  const parts = String(line).split(';')
  const first = parts[0]
  const eq = first.indexOf('=')
  // **`eq <= 0`**：没有 `=`，或者名字是空的（`=v`）—— 都不是一条能用的 cookie
  if (eq <= 0) return null
  const name = first.slice(0, eq).trim()
  const value = first.slice(eq + 1).trim()
  if (name === '') return null

  let maxAge = null
  let expiresAt = null
  for (const attr of parts.slice(1)) {
    const i = attr.indexOf('=')
    // **属性名大小写不敏感**（RFC 6265）—— `MAX-AGE` / `Max-Age` / `max-age` 都是它
    const k = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase()
    const v = i === -1 ? '' : attr.slice(i + 1).trim()
    if (k === 'max-age') {
      const n = Number(v)
      if (v !== '' && Number.isFinite(n)) maxAge = n
    } else if (k === 'expires') {
      const t = Date.parse(v)
      // **解析不了就当没写** —— 猜「已经过期」比猜「还活着」更危险，而两者都会错
      if (!Number.isNaN(t)) expiresAt = t
    }
  }

  // **`Max-Age` 优先于 `Expires`**（RFC 6265 §5.3）：
  // 两个都在、而 `Max-Age` 说还活着时，不能用那个过去的 Expires 把它判死。
  let deleted = false
  if (maxAge !== null) deleted = maxAge <= 0
  else if (expiresAt !== null) deleted = expiresAt <= Date.now()

  return { name, value, deleted }
}

/** 一张罐子。`remember` 吃服务器给的 `set-cookie`，`header` 吐出 `Cookie` 头的值。 */
export function createCookieJar() {
  const map = new Map()
  return {
    /** @param {string | string[] | undefined} setCookie */
    remember(setCookie) {
      if (setCookie === undefined || setCookie === null) return
      const list = Array.isArray(setCookie) ? setCookie : [setCookie]
      for (const line of list) {
        const c = parseSetCookie(line)
        if (c === null) continue
        if (c.deleted) map.delete(c.name)
        else map.set(c.name, c.value)
      }
    },
    /** @returns {string | null} 空罐子返回 null —— **不要返回空字符串**：那会变成一条空 Cookie 头 */
    header() {
      if (map.size === 0) return null
      return [...map].map(([k, v]) => `${k}=${v}`).join('; ')
    },
    size() { return map.size },
    clear() { map.clear() },
  }
}
