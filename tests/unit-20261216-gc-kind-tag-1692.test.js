'use strict';
// 群聊消息卡片：成员改过名后在名字旁显示工具名小标签；默认名「工具名 + 序号」不重复显示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { kindTagText, renderKindTag } = require('../renderer/gc-kind-tag');
// 源码里的 require 原文拆开拼：公开版生成会把测试里的字面 require 当成真实引用、按 tests/ 解析而报缺失。
const REQ_TAG = ['require(', "'./gc-kind-tag'", ')'].join('');

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('改过名的成员：显示工具名', () => {
  assert.equal(kindTagText('codex', '测试员'), 'Codex');
  assert.equal(kindTagText('claude', '审查-甲'), 'Claude');
  assert.equal(kindTagText('codeagent', '内网助手'), 'CodeAgent');
  assert.equal(renderKindTag('codex', '测试员', esc), '<span class="mr-gc-kind-tag">Codex</span>');
});

test('默认名「工具名 + 序号」或名字已含工具名：不重复显示', () => {
  assert.equal(kindTagText('claude', 'Claude 1'), '');
  assert.equal(kindTagText('codex', 'Codex 2'), '');
  assert.equal(kindTagText('codeagent', 'CodeAgent 3'), '');
  assert.equal(kindTagText('codex', 'codex-测试'), '', '大小写不敏感');
  assert.equal(kindTagText('qwen', '千问 · Qwen Code'), '', '提供方初始标题');
  assert.equal(kindTagText('deepseek-acp', 'DeepSeek · DSH 1'), '');
  assert.equal(kindTagText('deepseek-acp', '数据员'), 'DeepSeek · DSH');
});

test('没有 kind（用户卡片、成员会话已关）：不显示', () => {
  assert.equal(kindTagText(undefined, '我'), '');
  assert.equal(renderKindTag('', 'AI', esc), '');
});

test('名字用 escapeHtml 转义，不注入', () => {
  assert.equal(renderKindTag('<x>', 'n', esc), '<span class="mr-gc-kind-tag">&lt;x&gt;</span>');
});

test('两种卡片渲染路径都接上标签，名字 span 本身不变（复制发言人仍取 .mr-gc-name）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/meeting-room.js'), 'utf8');
  assert.ok(src.includes(`<span class="mr-gc-name\${kindCls}">\${escapeHtml(message.speaker || (slot && slot.displayLabel) || 'AI')}</span>\${${REQ_TAG}.renderKindTag(slot?.kind, message.speaker || slot?.displayLabel, escapeHtml)}`));
  assert.ok(src.includes(`<span class="mr-gc-name\${kindCls}">\${escapeHtml(label)}</span>\${isUser ? '' : ${REQ_TAG}.renderKindTag(slot?.kind, label, escapeHtml)}`));
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/meeting-room-chat-flow.css'), 'utf8');
  assert.match(css, /\.mr-gc-kind-tag \{[^}]*var\(--fg-muted\)[^}]*var\(--surface-overlay\)/);
});
