'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('日常功能和 PPT 共用的选择框与自定义输入框跟随各主题面板底色', () => {
  const read = name => fs.readFileSync(path.join(__dirname, '../renderer', name), 'utf8');
  const css = read('feature-agent-settings.js');
  const themes = read('styles/base.css');
  for (const selector of ['.fa-row select', '.fa-row .fa-custom input']) {
    const rule = css.split(selector + ' {')[1]?.split('}')[0];
    assert.match(rule, /background:\s*var\(--surface-raised\)/);
  }
  for (const id of ['dark', 'frost']) {
    const block = themes.split(`:root[data-theme='${id}'] {`)[1]?.split('}')[0];
    assert.match(block, /--surface-raised:\s*#[0-2]/);
  }
});
