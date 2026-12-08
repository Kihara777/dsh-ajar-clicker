/**
 * **什么会绕过隧道** —— 这是 clicker 的第二条判据。
 *
 * 这一格之所以先做：它决定**哪些请求不经过中继**。判错的方向有两个，
 * 而两个都不会响：
 *
 * ```
 * 多放行一条   那条请求根本没进隧道 —— 它不出现在任何日志里，中继也看不见它
 * 少放行一条   worker 自己把自己拦下来，或者诊断回话被塞进那条可能不通的隧道
 * ```
 *
 * 所以最后那条（`/api/remote.mux` 必须走隧道）是安全判据，不是功能判据。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldTunnel, SELF_EXACT, SELF_PREFIX } from '../public/route.js'

const ORIGIN = 'https://dsh.example.test'
const u = (path, origin = ORIGIN) => new URL(path, origin)

test('**同源的普通路径：全部走隧道**', () => {
  for (const p of ['/', '/favicon.ico', '/assets/index-abc.js', '/assets/index-abc.css']) {
    assert.equal(shouldTunnel(u(p), ORIGIN), true, `${p} 应该走隧道`)
  }
})

test('**`/api/remote.mux` 必须走隧道** —— 它是 dsh 的主 RPC 通道', () => {
  // 这一条是安全判据：它要是被放行，WebSocket 就绕到中继上，而页面照样能用
  assert.equal(shouldTunnel(u('/api/remote.mux'), ORIGIN), true)
  assert.equal(shouldTunnel(u('/api/anything'), ORIGIN), true)
})

test('**别人的 origin：一律不碰**', () => {
  assert.equal(shouldTunnel(u('/anything', 'https://elsewhere.test'), ORIGIN), false)
  assert.equal(shouldTunnel(u('https://cdn.example.test/x.js'), ORIGIN), false)
})

test('**worker 自己的三条前缀：放行**（否则它会把自己拦下来）', () => {
  for (const p of ['/ajar-public/sw.js', '/ajar-public/boot.html', '/ajar-public/inject.js',
    '/ajar-seam/handshake.js', '/ajar-clicker/auth-browser.js']) {
    assert.equal(shouldTunnel(u(p), ORIGIN), false, `${p} 不该进隧道`)
  }
})

test('**诊断回话 `/ajar-report`：放行** —— 隧道不通时它是唯一的嘴', () => {
  assert.equal(shouldTunnel(u('/ajar-report'), ORIGIN), false)
})

test('**前缀不许吞掉邻居** —— `/ajar-report-other` 必须走隧道', () => {
  // 原来那份清单里 `/ajar-report` 没有尾斜杠，于是 `startsWith` 会把它认成自己的。
  // 多放行一条是静默的：那条请求不进隧道、也不出现在任何日志里。
  for (const p of ['/ajar-report-other', '/ajar-publicity/x.js', '/ajar-seamless/x.js']) {
    assert.equal(shouldTunnel(u(p), ORIGIN), true, `${p} 被前缀误吞了`)
  }
})

test('**清单本身的形状**：前缀的都带尾斜杠，精确的都不带', () => {
  // 这一格防的是「以后有人往清单里加一条没写斜杠的前缀」
  for (const p of SELF_PREFIX) assert.ok(p.endsWith('/'), `${p} 少了尾斜杠`)
  for (const p of SELF_EXACT) assert.ok(!p.endsWith('/'), `${p} 不该带尾斜杠`)
})
