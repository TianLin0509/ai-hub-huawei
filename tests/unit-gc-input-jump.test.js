'use strict';
// #198「AI 群聊刚开始输入时会跳动」：首字输入时输入区头部不再冒出「字数」「草稿 已保存」标签。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('群聊输入区头部：字数只在超长时出现（1200 不出、1201 出），草稿标签不在群聊里出现；普通会议照旧', () => {
  const { showCharCount, showDraftSaved } = require('../renderer/gc-composer-chips');
  assert.equal(showCharCount({ groupChat: true, charCount: 1, threshold: 1200 }), false, '首字不出');
  assert.equal(showCharCount({ groupChat: true, charCount: 1200, threshold: 1200 }), false);
  assert.equal(showCharCount({ groupChat: true, charCount: 1201, threshold: 1200 }), true);
  assert.equal(showCharCount({ groupChat: false, charCount: 1, threshold: 1200 }), true, '普通会议照旧');
  assert.equal(showCharCount({ groupChat: false, charCount: 0 }), false);
  assert.equal(showDraftSaved({ groupChat: true, hasDraft: true }), false);
  assert.equal(showDraftSaved({ groupChat: false, hasDraft: true }), true);
  const src = read('renderer/meeting-room.js');
  assert.match(src, /_chipRule\.showCharCount\(\{ groupChat: !!current\.groupChat, charCount, threshold: _LONG_INPUT_CHAR_THRESHOLD \}\)/);
});

test('群聊输入区头部不出横向滚动条（实际生效的是紧凑样式的 overflow: visible），这次不改它', () => {
  const css = read('renderer/styles/group-composer-compact.css');
  assert.match(css, /:root body \.mr-group-composer \.mr-composer-head \{[^}]*overflow: visible;/);
  assert.match(read('renderer/styles/meeting-room-toolbar-input.css'), /scrollbar-width: thin; \}/);
});
