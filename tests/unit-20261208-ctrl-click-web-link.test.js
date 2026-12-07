'use strict';
// Issue #526：卡片里的网页链接 Ctrl/Cmd + 点击直接用默认浏览器打开，普通点击仍走内置预览。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { wantsExternalBrowser, isWebHref, openInExternalBrowser } = require('../renderer/web-link-open.js');

test('只有单独的 Ctrl/Cmd + 左键才外开', () => {
  assert.equal(wantsExternalBrowser({ ctrlKey: true, button: 0 }), true);
  assert.equal(wantsExternalBrowser({ metaKey: true, button: 0 }), true);
  assert.equal(wantsExternalBrowser({ ctrlKey: true }), true, '没有 button 字段按左键处理');
  assert.equal(wantsExternalBrowser({ button: 0 }), false, '普通点击仍走预览');
  assert.equal(wantsExternalBrowser({ ctrlKey: true, shiftKey: true, button: 0 }), false);
  assert.equal(wantsExternalBrowser({ ctrlKey: true, altKey: true, button: 0 }), false);
  assert.equal(wantsExternalBrowser({ ctrlKey: true, button: 1 }), false);
  assert.equal(wantsExternalBrowser(null), false);
});

test('只认 http(s) 网页地址', () => {
  assert.equal(isWebHref('https://example.com/a'), true);
  assert.equal(isWebHref('HTTP://example.com'), true);
  assert.equal(isWebHref('file:///C:/a.md'), false);
  assert.equal(isWebHref('javascript:alert(1)'), false);
});

test('打开成功回调 onOpened，失败给出原因而不是静默', async () => {
  const calls = [];
  const ok = await openInExternalBrowser('https://example.com', { shell: { openExternal: async url => calls.push(url) }, onOpened: url => calls.push('ok:' + url) });
  assert.equal(ok, true);
  assert.deepEqual(calls, ['https://example.com', 'ok:https://example.com']);
  let reason = '';
  const bad = await openInExternalBrowser('https://example.com', { shell: { openExternal: async () => { throw new Error('no handler'); } }, onError: e => { reason = e.message; } });
  assert.equal(bad, false);
  assert.equal(reason, 'no handler');
  let missing = '';
  assert.equal(await openInExternalBrowser('https://x', { onError: e => { missing = e.message; } }), false);
  assert.ok(missing);
});

test('非网页地址（编码过的协议、file、javascript）交不到 openExternal', async () => {
  for (const href of ['%68ttps://example.com', 'file:///C:/a.md', 'javascript:alert(1)', 'ms-settings:', '']) {
    const calls = []; let reason = '';
    const ok = await openInExternalBrowser(href, { shell: { openExternal: async u => calls.push(u) }, onError: e => { reason = e.message; } });
    assert.equal(ok, false, href);
    assert.deepEqual(calls, [], href);
    assert.ok(reason, href);
  }
  const preview = fs.readFileSync(path.join(__dirname, '../renderer/preview-panel-controller.js'), 'utf8');
  assert.match(preview, /wantsExternalBrowser\(event\) && webLinkOpen\.isWebHref\(rawHref\)/);
});

test('全局链接拦截与预览面板都接上了 Ctrl 外开，且外开分支在预览分支之前', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const start = renderer.indexOf("const a = e.target && e.target.closest && e.target.closest('a[href]');");
  assert.ok(start > 0, '找到全局链接拦截');
  const block = renderer.slice(start, renderer.indexOf('}, true);', start));
  const ext = block.indexOf('wantsExternalBrowser(e)');
  const prev = block.indexOf('openPreviewPanel(href, { preview: true })');
  assert.ok(ext > 0 && prev > ext, 'Ctrl 判断在打开预览之前');
  const preview = fs.readFileSync(path.join(__dirname, '../renderer/preview-panel-controller.js'), 'utf8');
  assert.match(preview, /wantsExternalBrowser\(event\)[\s\S]{0,200}__hubOpenWebLinkExternally/);
});
