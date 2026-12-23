'use strict';
// #1280：说明书 2.1「左侧导航」要讲清怎么自定义：长按调顺序、首页样式、可选功能开关。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

function section21(file) {
  const text = fs.readFileSync(path.join(__dirname, '..', 'core', 'help-ask', file), 'utf8');
  const start = text.indexOf('### 2.1');
  const end = text.indexOf('### 2.2', start);
  assert.ok(start >= 0 && end > start, `${file} 缺 2.1 节`);
  return text.slice(start, end);
}

for (const file of ['manual-member.md', 'manual-public.md']) {
  // 公开版不带成员版说明书；公开版那份必须在。
  if (file === 'manual-member.md' && !fs.existsSync(path.join(__dirname, '../core/help-ask', file))) continue;
  test(`#1280 ${file} 2.1 节写明左侧导航怎么自定义`, () => {
    const s = section21(file);
    assert.match(s, /长按/);
    assert.match(s, /F2/);
    assert.match(s, /首页样式/);
    assert.match(s, /切换到完整界面/);
    assert.match(s, /可选功能/);
  });
}
