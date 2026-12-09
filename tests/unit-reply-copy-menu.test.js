'use strict';
// 每段回复悬停「复制 ▾」（2026-12-09）：短回复也有按钮；多段各一个；长消息框只有一个组件；
// Markdown 复制给原文；卡片头下拉补齐 Markdown、HTML；各种卡片后端（终端、Claude/DSH 卡片、CodeAgent、opencode、Kimi、Qwen、pi 等）都覆盖。
// HTML 内容（<strong>/<table>、无按钮文字）要真实 DOM，在 tests/e2e-reply-copy-menu-cdp.js 里验。
const test = require('node:test');
const assert = require('node:assert/strict');
const view = require('../renderer/conversation-message-view');
const menu = require('../renderer/reply-copy-menu');
const { makeRenderer, runtime, T0 } = require('./helpers/turn-card-snapshot-cases');

const opts = { escapeHtml: s => String(s), renderMarkdown: s => `<p>${s}</p>` };
const count = (html, re) => (html.match(re) || []).length;

test('短回复（几十字）也带「复制 ▾」，且整块 data-copy-exclude', () => {
  const html = view.renderMessageBody('**好的**，已修完。', { ...opts, copyMenu: true });
  assert.match(html, /^<div class="reply-copy-frame" data-reply-copy-host data-copy-src="[^"]+"><div class="reply-copy" data-copy-exclude><div class="reply-copy-bar">.*<\/details><\/div><\/div><p>/);
  assert.match(html, /<div class="reply-copy" data-copy-exclude>/);
  for (const kind of ['text', 'image', 'markdown', 'html']) assert.match(html, new RegExp(`data-reply-copy="${kind}"`));
  assert.match(html, />复制为 Markdown</); assert.match(html, />复制为 HTML</); assert.match(html, />复制为图片</);
});

test('1198 字、29 行的回复（用户反馈那条，差 2 字够不上长消息）也有按钮', () => {
  const text = Array.from({ length: 29 }, (_, i) => `第${i}行` + '字'.repeat(40)).join('\n').slice(0, 1198);
  assert.equal(text.length, 1198);
  const html = view.renderMessageBody(text, { ...opts, copyMenu: true });
  assert.equal(count(html, /class="reply-copy"/g), 1);
  assert.doesNotMatch(html, /conversation-long-frame/);
});

test('不要求时不加（用户消息、进展、群聊等调用方），空正文不加', () => {
  assert.doesNotMatch(view.renderMessageBody('短消息', opts), /reply-copy/);
  assert.doesNotMatch(view.renderMessageBody('用户说的话', { ...opts, isUser: true }), /reply-copy/);
  assert.doesNotMatch(view.renderMessageBody('   ', { ...opts, copyMenu: true }), /reply-copy/);
});

test('长消息框：同一个组件、只出现一次，旧的两个按钮不再出现', () => {
  const long = 'x'.repeat(1300);
  for (const copyMenu of [true, false]) {
    const html = view.renderMessageBody(long, { ...opts, copyMenu });
    assert.match(html, /^<div class="conversation-long-frame" data-reply-copy-host data-copy-src="/);
    assert.equal(count(html, /class="reply-copy"/g), 1);
    assert.doesNotMatch(html, /reply-copy-frame|conversation-long-actions|long-copy/);
  }
});

test('多段回复：每段各一个，只登记这一段的原文', () => {
  const turn = { ts: T0, replySegments: [
    { id: 's1', ts: T0 + 60000, text: '第一段 **加粗**' },
    { id: 's2', ts: T0 + 180000, text: '| a | b |\n|---|---|\n| 1 | 2 |' },
  ] };
  const html = view.renderReplySegments(turn, { ...opts, copyMenu: true });
  assert.equal(count(html, /class="reply-copy"/g), 2);
  const keys = [...html.matchAll(/data-copy-src="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(keys.map(menu.sourceFor), ['第一段 **加粗**', '| a | b |\n|---|---|\n| 1 | 2 |']);
});

test('原文登记：同样内容同一个 key（流式重画属性不抖），Markdown 复制取回原文而不是渲染文字', () => {
  const raw = '## 结论\n\n- **一**\n- `二`\n';
  const k1 = menu.rememberSource(raw), k2 = menu.rememberSource(String(raw));
  assert.equal(k1, k2);
  assert.notEqual(menu.rememberSource(raw + 'x'), k1);
  const host = { getAttribute: name => (name === 'data-copy-src' ? k1 : null) };
  assert.equal(menu.markdownOf(host), raw.trim());
});

test('copyAs：Markdown 写原文；失败时按钮先「复制中…」再「复制失败」并给原因', async () => {
  const writes = [];
  const btn = { textContent: '复制', title: '只复制这一段', dataset: {}, disabled: false, closest: () => null, setAttribute() {}, removeAttribute() {} };
  const ok = await menu.copyAs('markdown', { markdown: () => '**原文**', shownBtn: btn,
    copyText: async (text, extra) => { writes.push([text, extra]); assert.equal(btn.textContent, '复制中…'); return { ok: true }; } });
  assert.equal(ok.ok, true);
  assert.deepEqual(writes, [['**原文**', undefined]]);
  assert.equal(btn.textContent, '已复制 Markdown');
  const notes = [];
  const bad = await menu.copyAs('markdown', { markdown: () => 'x', shownBtn: btn, notify: (m, level) => notes.push([m, level]),
    copyText: async () => ({ ok: false, reason: '剪贴板被占用' }) });
  assert.equal(bad.ok, false);
  assert.equal(btn.textContent, '复制失败');
  assert.match(btn.title, /剪贴板被占用/);
  assert.deepEqual(notes, [['复制失败：剪贴板被占用', 'error']]);
  clearTimeout(btn._replyCopy.timer);
});

const KINDS = [
  { id: 'k-pty', kind: 'claude' },
  { id: 'k-claude-card', kind: 'claude', cardRunMode: 'card', runtimeBackend: 'claude-stream-json', nativeRuntime: runtime('u-1') },
  { id: 'k-dsh-card', kind: 'deepseek-acp', cardRunMode: 'card', runtimeBackend: 'acp', nativeRuntime: runtime('u-1') },
  { id: 'k-codeagent', kind: 'codeagent' },
  { id: 'k-codeagent-lite', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', nativeRuntime: runtime('u-1') },
  { id: 'k-codex', kind: 'codex' },
  { id: 'k-gemini', kind: 'gemini' },
  { id: 'k-opencode', kind: 'opencode', cardRunMode: 'card', runtimeBackend: 'acp', nativeRuntime: runtime('u-1') },
  { id: 'k-kimi', kind: 'kimi', cardRunMode: 'card', runtimeBackend: 'acp', nativeRuntime: runtime('u-1') },
  { id: 'k-qwen', kind: 'qwen', cardRunMode: 'card', runtimeBackend: 'acp', nativeRuntime: runtime('u-1') },
  { id: 'k-pi', kind: 'pi', cardRunMode: 'card', runtimeBackend: 'acp', nativeRuntime: runtime('u-1') },
  { id: 'k-glm', kind: 'glm' },
  { id: 'k-hermes', kind: 'hermes' },
  { id: 'k-deepseek', kind: 'deepseek' },
  { id: 'k-deepseek-claude', kind: 'deepseek-claude' },
  { id: 'k-codex-app-server', kind: 'codex', runtimeBackend: 'codex-app-server', channelPrimary: 'structured' },
].map(s => ({ cwd: 'D:/w', ...s }));

test('各种卡片后端：回答卡都带每段「复制 ▾」，用户卡不带；卡片头下拉有图片、Markdown、HTML', () => {
  const r = makeRenderer(KINDS);
  try {
    for (const s of KINDS) {
      const reply = r.renderTurnCard(r.prepareTurnForRender(s.id,
        { id: 'a-9', role: 'assistant', text: '好的，**已完成**。', ts: T0 + 1000, userMessageId: 'u-1', stopReason: 'completed' }, { session: s }), {});
      assert.equal(count(reply, /class="reply-copy"/g), 1, s.id);
      for (const action of ['copy-image', 'copy-markdown', 'copy-html']) assert.match(reply, new RegExp(`data-action="${action}"`), `${s.id} ${action}`);
      const segmented = r.renderTurnCard(r.prepareTurnForRender(s.id, { id: 'a-8', role: 'assistant', text: '一\n\n二', ts: T0, userMessageId: 'u-1',
        stopReason: 'completed', replySegments: [{ id: 'x1', ts: T0 + 120000, text: '一' }, { id: 'x2', ts: T0 + 240000, text: '二' }] }, { session: s }), {});
      assert.equal(count(segmented, /class="reply-copy"/g), 2, `${s.id} 多段`);
      const user = r.renderTurnCard(r.prepareTurnForRender(s.id, { id: 'u-1', role: 'user', text: '修一下', ts: T0 }, { session: s }), {});
      assert.doesNotMatch(user, /class="reply-copy"/, `${s.id} 用户卡`);
    }
  } finally { r.dispose(); }
});
