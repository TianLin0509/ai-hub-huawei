'use strict';
// Ctrl+Shift+N 按上次配置启动没反应（审查 P1-2，12-16；主线原有）：上次建的是 CodeAgent 卡片，之后在启动中心改成终端并保存、没建会话，
// 快速启动套回「卡片」时运行方式异步保存，期间「创建」按钮禁用；旧代码紧接着 .click() 禁用按钮，浏览器不派发点击，保存完也没补交。
// 修法：快速启动等运行方式、账号存完再点；按钮仍禁用时给提示，不静默。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');

test('启动中心对外报告「运行方式 / 账号正在保存」', () => {
  const src = read('renderer/workspace-controller.js');
  assert.match(src, /isSettling: \(\) => accountSaving \|\| codeagentRunModeSaving \|\| structuredSaving,/);
});

test('快速启动套回配置后，等保存完再启动', () => {
  const src = read('renderer/launch-f1.js');
  const at = src.indexOf('async function quickStart()');
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('\n  }\n', at));
  const wait = body.indexOf('wc().isSettling?.()');
  assert.ok(wait > 0, '快速启动要等 isSettling 结束');
  assert.ok(wait < body.indexOf('await launch()'), '先等保存完，再启动');
});

test('按钮禁用时不静默：给提示', () => {
  const src = read('renderer/launch-f1.js');
  const at = src.indexOf('function pass()');
  const body = src.slice(at, src.indexOf('\n  }\n', at));
  assert.match(body, /if \(submit\?\.disabled\) \{ setNotice\(/);
});
