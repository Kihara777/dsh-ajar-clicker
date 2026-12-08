/**
 * **shim 必须插在最前面** —— 这是 clicker 的第一条判据。
 *
 * 为什么是这一格而不是别的：`sw.js` 里其余的东西（通道、cookie 罐、ws 三条消息）
 * 都要一个真的 Service Worker 环境才跑得起来，而这里**不需要** ——
 * 它是纯字符串变换，却决定了整条「WebSocket 不落中继」成不成立。
 *
 * 判据错的样子很安静：shim 插在后面，页面照样能用，只是 dsh 已经拿到了
 * 真的 `WebSocket` —— 而症状要到 lodge 的日志里才看得见（`/api/remote.mux` 出现）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { injectShim, SHIM_TAG } from '../public/inject.js'

test('**普通页面：插在 <head> 的紧后面**', () => {
  const out = injectShim('<!doctype html><html><head><title>x</title></head><body></body></html>')
  assert.equal(out, `<!doctype html><html><head>${SHIM_TAG}<title>x</title></head><body></body></html>`)
  // **必须在标题之前**：第一个脚本位由文档顺序决定，不是由"在 head 里"决定
  assert.ok(out.indexOf(SHIM_TAG) < out.indexOf('<title>'))
})

test('**<HEAD> 大写、<head lang="zh"> 带属性，都要认**', () => {
  for (const head of ['<HEAD>', '<head lang="zh-CN">', '<Head data-a="1">']) {
    const out = injectShim(`<html>${head}<meta charset="utf-8"></html>`)
    assert.equal(out, `<html>${head}${SHIM_TAG}<meta charset="utf-8"></html>`, `没认出 ${head}`)
  }
})

test('**没有 <head> 的片段：贴在整串最前面**（不许拼到后面去）', () => {
  const out = injectShim('<div id="app"></div>')
  assert.equal(out, `${SHIM_TAG}<div id="app"></div>`)
  assert.equal(out.slice(0, SHIM_TAG.length), SHIM_TAG)
})

test('**dsh 真的那一页**（含内联脚本与模块）仍然排在最前', () => {
  const html = '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + '<script type="module" src="/assets/index-abc.js"></script></head><body><div id="root"></div></body></html>'
  const out = injectShim(html)
  const shimAt = out.indexOf(SHIM_TAG)
  const assetAt = out.indexOf('<script type="module"')
  assert.ok(shimAt >= 0, 'shim 没插进去')
  assert.ok(assetAt > shimAt, `shim 在 dsh 的脚本之后（${shimAt} > ${assetAt}）—— 那等于没装`)
})
