'use strict';
// 一级页面公共外壳（2026-12-11，B14）的静态守护；界面实测在 tests/e2e-page-shell-radius-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/page-shell.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
const shellJs = fs.readFileSync(path.join(ROOT, 'renderer/coldwhite-shell.js'), 'utf8');

test('page-shell.css loads right after the floating-island shell and before one-screen.css', () => {
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="styles\/([^"]+)"/g)].map(m => m[1]);
  const at = name => sheets.indexOf(name);
  assert.ok(at('page-shell.css') > 0, 'page-shell.css is linked');
  assert.equal(at('page-shell.css'), at('hw-float.css') + 1, 'directly after hw-float.css');
  assert.equal(sheets[sheets.length - 1], 'one-screen.css', 'one-screen.css stays last');
});

test('every full-page view the shell tracks gets the common page shell', () => {
  const m = /const panelIds = \[([^\]]+)\]/.exec(shellJs);
  assert.ok(m, 'coldwhite-shell panel list found');
  const ids = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
  assert.ok(ids.length >= 10);
  for (const id of ids) assert.ok(css.includes('#' + id), `#${id} is covered by page-shell.css`);
  for (const id of ['company-assistant-page', 'company-meeting-page', 'company-ppt-page', 'company-rooms-page', 'company-attendance-page', 'company-forum-page', 'profile-page', 'meeting-room-panel']) {
    assert.ok(css.includes('#' + id), `#${id} is covered by page-shell.css`);
  }
});

test('the shell takes the home panel geometry from shared variables, not per-page numbers', () => {
  assert.match(css, /left: max\(var\(--hw-page-gap\), var\(--hub-rail-slot\)\) !important/);
  assert.match(css, /top: calc\(var\(--hw-top, 44px\) \+ var\(--hw-page-gap-y\)\) !important/);
  assert.match(css, /bottom: calc\(var\(--hub-footer-height\) \+ var\(--hw-page-gap-y\)\) !important/);
  assert.match(css, /--hw-page-r: var\(--fd-r, 12px\)/);
  // 嵌套卡片比外壳小一级：逐个点名，不压全局圆角变量（会误伤开关、胶囊、分段控件和页内弹窗）
  assert.match(css, /--hw-page-inner-r: 10px/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /--hw-r-(lg|md|sm|item|xs|xl|pill)\s*:/);
  // 全屏沉浸阅读不套外壳
  for (const rule of css.replace(/\/\*[\s\S]*?\*\//g, '').split('}')) {
    if (/!important/.test(rule) && /(left|margin|border-radius):/.test(rule) && /#(hub-workspace|progress-panel|meeting-room-panel)/.test(rule)) assert.match(rule, /:not\(\.session-immersive\)/, rule.slice(0, 120));
  }
  // 只作用于公司版电脑外壳；手机预设不动
  for (const rule of css.split('}').filter(r => r.includes('{') && !r.trim().startsWith('@'))) {
    const selector = rule.slice(0, rule.indexOf('{')).replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!selector || selector.startsWith('@media')) continue;
    assert.match(selector, /:root\[data-hw-shell\]:not\(\[data-display-mode="phone"\]\)/, selector.slice(0, 80));
  }
});

test('colors come only from hw tokens so dark themes follow automatically', () => {
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  assert.doesNotMatch(body, /\[data-theme/);
});
