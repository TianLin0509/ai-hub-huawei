'use strict';
// 整页功能盖住会话时，标题栏右侧的会话控件一起藏掉（2026-12-06 压测发现：在会话里切到助理/PPT/账号等页，
// ⋯、卡片宽度、上轮速度、后台、单屏/分屏、全屏还露在标题栏上，点了作用在看不见的会话上）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'renderer', 'styles', 'hw-shell.css'), 'utf8');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
// 标题栏里与会话无关、整页时照常显示的：导航/会话栏开关、面包屑与动作区（各页自己藏）、居中标题、窗口按钮。
const NOT_SESSION = new Set(['btn-toggle-navigation', 'btn-expand-sidebar', 'toolbar-crumb', 'hub-identity', 'toolbar-actions', 'toolbar-window-controls']);
// 运行时由脚本插进标题栏的会话控件。
const INJECTED = ['#btn-card-width', '.session-turn-speed'];

function hideLists() {
  const block = /\/\* 整页功能[\s\S]*?\{ display: none !important; \}/.exec(css);
  assert.ok(block, 'hw-shell.css 里有统一的整页隐藏规则');
  return [...block[0].matchAll(/#app-toolbar :is\(([^)]*)\)/g)].map(m => m[1].split(',').map(s => s.trim()));
}

test('标题栏里每个会话控件都在整页隐藏名单里（枚举 index.html 的标题栏，新增控件漏了就失败）', () => {
  const header = /<header[^>]*id="app-toolbar"[\s\S]*?<\/header>/.exec(html);
  assert.ok(header, '找到标题栏');
  const ids = [...header[0].matchAll(/^\s{6}<[a-z]+[^>]*\bid="([^"]+)"/gm)].map(m => m[1]);
  assert.ok(ids.length >= 8, '枚举到标题栏的直接子元素');
  const sessionControls = ids.filter(id => !NOT_SESSION.has(id)).map(id => '#' + id).concat(INJECTED);
  const lists = hideLists();
  assert.equal(lists.length, 2, '两条：*-page-open 整页，和 HUB-H 下不带 -page-open 的整页');
  for (const list of lists) for (const sel of sessionControls) assert.ok(list.includes(sel), `${sel} 要藏`);
});

test('不带 -page-open 的整页（规则、资源、回顾、账号中心）也藏，限 HUB-H；用 display:none 不留拖不动窗口的 no-drag 区', () => {
  assert.match(css, /:root\[data-hw-shell\] body:is\(\.rules-open, \.capabilities-open, \.hub-workspace-open, \.accounts-open\) #app-toolbar :is\(/);
  assert.match(css, /:root\[data-hw-shell\] body\[class\*="-page-open"\] #app-toolbar :is\(/, '和本文件其余规则一样只管 HUB-H，公开版不动');
  assert.doesNotMatch(/\/\* 整页功能[\s\S]*?\{ display: none !important; \}/.exec(css)[0], /visibility: hidden/);
  assert.match(html, /<link rel="stylesheet" href="styles\/hw-shell\.css">/, 'hw-shell.css 一直加载');
});
