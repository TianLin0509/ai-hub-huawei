'use strict';
// #2824 点输入框的「工具」后弹层挡住正在写的问题：弹层固定在输入框容器底部往上 44px，正好盖住输入区左侧的文字。
// 隔离 Hub 实测（1280×720，CodeAgent 会话输入 3 行问题后点「工具」）：弹层 154×118px，与输入区重叠 154×66px，即输入区整个高度。
// 修法：弹层改为整体弹在输入框外沿上方（bottom: calc(100% + 4px)），不再与输入区重叠。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'renderer/styles/editor-workspace.css'), 'utf8');
const rule = (css.match(/^\.composer-tools-popover \{[^}]*\}/m) || [''])[0];

test('「工具」弹层整体在输入框上方，不盖住输入区', () => {
  assert.ok(rule, '找到 .composer-tools-popover 规则');
  assert.match(rule, /position:\s*absolute/);
  assert.match(rule, /bottom:\s*calc\(100% \+ \d+px\)/, '底边贴在输入框容器外沿上方：' + rule);
  assert.doesNotMatch(rule, /bottom:\s*44px/, '不再从容器底部往上 44px（会落在输入区里）');
});

test('弹层仍挂在输入框容器里（定位参照不变）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/composer-tools-menu.js'), 'utf8');
  assert.match(src, /composer\.append\(menu\)/);
});
