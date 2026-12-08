/**
 * **cookie 罐** —— clicker 的第三条判据。
 *
 * 这一格管着 dsh 的登录态。它坏起来的样子很具体，而且两个方向都会坏：
 *
 * ```
 * 该删的没删   服务器用 Max-Age=0 撤销登录，罐里却留下一条空值 cookie
 * 该留的删了   一条过去的 Expires 把还活着的会话判死
 * ```
 *
 * 两个方向都不会在界面上报错 —— 只会在几分钟后表现为「登录态莫名其妙丢了」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCookieJar, parseSetCookie } from '../public/cookie-jar.js'

test('**一条简单 cookie**：存进去，拼回来', () => {
  const jar = createCookieJar()
  jar.remember('dsh-session=abc123')
  assert.equal(jar.header(), 'dsh-session=abc123')
})

test('**多条 cookie**：按存入顺序拼成一条头', () => {
  const jar = createCookieJar()
  jar.remember(['a=1', 'b=2'])
  assert.equal(jar.header(), 'a=1; b=2')
  assert.equal(jar.size(), 2)
})

test('**同名覆盖**：后值胜，且不重复', () => {
  const jar = createCookieJar()
  jar.remember('a=1')
  jar.remember('a=2')
  assert.equal(jar.header(), 'a=2')
  assert.equal(jar.size(), 1)
})

test('**`Max-Age=0` 是删除** —— 不是"把值设成空"', () => {
  // 浏览器在同样情况下会删掉这一条；罐子必须和它一致，否则服务端会读到
  // 「登录态存在但为空」，而正确的读法是「没有登录态」。
  const jar = createCookieJar()
  jar.remember('dsh-session=abc123')
  jar.remember('dsh-session=; Max-Age=0')
  assert.equal(jar.header(), null)
  assert.equal(jar.size(), 0)
})

test('**过去的 `Expires` 也删**，而未到期的保留', () => {
  const jar = createCookieJar()
  jar.remember('a=1')
  jar.remember('a=; Expires=Thu, 01 Jan 1970 00:00:00 GMT')
  assert.equal(jar.header(), null)

  jar.remember('b=2; Expires=Thu, 01 Jan 2099 00:00:01 GMT')
  assert.equal(jar.header(), 'b=2')
})

test('**`Max-Age` 优先于 `Expires`**（两个都在时）', () => {
  // RFC 6265 §5.3：不能用一条过去的 Expires 把 Max-Age 说还活着的东西判死
  const c = parseSetCookie('a=1; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT')
  assert.equal(c.deleted, false, 'Max-Age 说还活着，它就该活着')
  const d = parseSetCookie('a=1; Max-Age=0; Expires=Fri, 31 Dec 9999 23:59:59 GMT')
  assert.equal(d.deleted, true, 'Max-Age 说删，就删')
})

test('**属性名大小写不敏感**：`MAX-AGE` / `Max-Age` 都是它', () => {
  assert.equal(parseSetCookie('a=1; MAX-AGE=0').deleted, true)
  assert.equal(parseSetCookie('a=1; Max-Age=0').deleted, true)
})

test('**值里的 `=` 要原样保留**（base64 值会带它）', () => {
  const jar = createCookieJar()
  jar.remember('k=YWJjZA==; Path=/; HttpOnly')
  assert.equal(jar.header(), 'k=YWJjZA==')
})

test('**认不出的那几条**：空名字、没有等号、空串 —— 全部跳过', () => {
  const jar = createCookieJar()
  jar.remember(['=v', 'novalue', '', '   '])
  assert.equal(jar.header(), null)
  assert.equal(jar.size(), 0)
})

test('**没收到过 `set-cookie` 时返回 null**，不是空字符串', () => {
  // 空字符串会变成一条空的 `Cookie:` 头 —— 服务端那边是另一回事
  const jar = createCookieJar()
  assert.equal(jar.header(), null)
  jar.remember(undefined)
  assert.equal(jar.header(), null)
})
