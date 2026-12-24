'use strict';
// 内源 #3012：能盖到顶栏上的弹出层必须声明 no-drag，否则那几项会被系统判成标题栏、点下去变成拖窗口。真窗口命中测试见 tests/e2e-20261224-rename-under-titlebar-cdp.js。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/toolbar.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''), html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const { placeMenuInViewport } = require('../renderer/menu-viewport');

test('右键菜单、改名框、对话框都不算拖窗口区', () => {
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => /-webkit-app-region:\s*no-drag/.test(m[2])).flatMap(m => m[1].split(',').map(s => s.trim()));
  for (const s of ['.context-menu', '.hub-name-overlay', '.sidebar-inline-rename', 'dialog']) assert.ok(rule.includes(s), s);
  // 后声明的才算数：Chromium 按页面顺序叠加，菜单要排在顶栏后面，no-drag 才能把那块挖掉。
  assert.ok(html.indexOf('id="context-menu"') > html.indexOf('id="app-toolbar"'));
});
test('场景成立：1440×900 里在中间一行点右键，菜单会夹到窗口顶、盖住顶栏（58px）', () => {
  const menu = { style: {}, getBoundingClientRect: () => ({ width: 180, height: 560 }) };
  assert.ok(placeMenuInViewport(menu, 120, 450, { innerWidth: 1440, innerHeight: 900 }).top < 40);
});
