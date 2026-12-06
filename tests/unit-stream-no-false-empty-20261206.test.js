'use strict';
// 用户反馈（复发）：会话卡片在流式输出期间误报「这条消息没有正文，可切到后台终端查看。」。
// 复现用 Claude Code 实际写出的 jsonl 格式：经部门网关 / 公司模型（deepseek 的思考是明文），流式期间只落了思考那一条，stop_reason 为 null。
// 上一版（905c37e21 / 9b06a600c）只认 stopReason 为 inProgress / running（Codex 原生记录的写法），Claude Code 这条路正好漏掉。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SESSIONS = { busy: { id: 'busy', status: 'running' }, idle: { id: 'idle', status: 'idle' }, recent: { id: 'recent', status: 'idle', lastOutputAt: Date.now() } };
const r = require(path.join(root, 'renderer/turn-card-renderer.js')).createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
  marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
  getSessionContext: id => SESSIONS[id] || null });
const P = require(path.join(root, 'core/claude-transcript-parser.js'));
const { displayChatTurns } = require(path.join(root, 'renderer/simple-chat-display.js'));
const { displayTurns } = require(path.join(root, 'core/conversation-display.js'));
const MISLEADING = /没有正文|可切到后台终端查看|本轮已完成，没有回答正文/;

function claudeJsonl(t, assistantEntries) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stream-empty-')), 'session.jsonl');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const lines = [{ type: 'user', uuid: 'u1', timestamp: '2026-12-06T08:26:00.000Z', message: { role: 'user', content: '能选思考深度吗' } }, ...assistantEntries];
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return P.parseClaudeTranscriptToTurns(file);
}
const thinkingEntry = (stop = null) => ({ type: 'assistant', uuid: 'a1', timestamp: '2026-12-06T08:26:03.000Z', message: { id: 'msg_1', role: 'assistant', model: 'deepseek-v4.1-flash-1017', stop_reason: stop,
  content: [{ type: 'thinking', thinking: "The user asks whether they can choose my thinking depth. In Claude Code there's effort levels.", signature: '' }] } });
const renderAll = (turns, sessionId) => [
  ...displayChatTurns(turns).filter(x => x.role === 'assistant').map(x => r.renderTurnCard(x, { sessionId })),
  ...displayTurns(turns).filter(x => x.role === 'assistant').map(x => r.renderTurnCard(x, { sessionId })),
].join('\n');

test('Claude Code 流式期间只落了思考（stop_reason=null）、会话在跑：写「正在生成…」，不出任何「没有正文」类占位', t => {
  const turns = claudeJsonl(t, [thinkingEntry(null)]);
  assert.equal(turns.at(-1).stopReason, undefined, '真实格式：流式期间没有 stop_reason');
  const html = renderAll(turns, 'busy');
  assert.match(html, /正在生成…/);
  assert.doesNotMatch(html, MISLEADING);
});

test('会话状态没标成在跑、但最近几秒刚有输出：同样算在跑', t => {
  const html = renderAll(claudeJsonl(t, [thinkingEntry(null)]), 'recent');
  assert.doesNotMatch(html, MISLEADING);
  assert.match(html, /正在生成…/);
});

test('空的中间回合（思考单独一条、带终态 stop_reason 却没有正文）在跑时也不出「没有正文」；思考已单独成行时不再多一张空活动卡', t => {
  const turns = claudeJsonl(t, [thinkingEntry('end_turn')]);
  assert.doesNotMatch(renderAll(turns, 'busy'), MISLEADING);
  const cards = displayTurns(turns).filter(x => x.role === 'assistant');
  assert.ok(!cards.some(c => c.phase === 'activity' && !c.text && !c.thinking && !c.toolCalls?.length), '没有空活动卡');
});

test('思考字段不是字符串（数组 / 对象）也算有内容：停下后不显示「没有输出文字」', () => {
  for (const thinking of [['先看看设置'], { summary: '先看看设置' }]) {
    const html = r.renderTurnCard({ id: 'x', role: 'assistant', text: '', thinking }, { sessionId: 'idle' });
    assert.doesNotMatch(html, MISLEADING); assert.doesNotMatch(html, /这一轮没有输出文字/);
  }
});

test('会话已停、回答确实为空：给如实占位「这一轮没有输出文字」，不再说「可切到后台终端查看」', t => {
  const html = r.renderTurnCard({ id: 'done', role: 'assistant', text: '' }, { sessionId: 'idle' });
  assert.match(html, /这一轮没有输出文字/);
  assert.doesNotMatch(html, /可切到后台终端查看/);
  // 已经有工具调用的在跑回合：不占位（过程行自己显示）
  assert.doesNotMatch(r.renderTurnCard({ id: 't', role: 'assistant', text: '', toolCalls: [{ name: 'Read', input: {} }] }, { sessionId: 'busy' }), /正在生成…|没有输出文字|没有正文/);
  // 回合已标完成、会话还在跑：不说「本轮已完成，没有回答正文」
  assert.doesNotMatch(r.renderTurnCard({ id: 'c', role: 'assistant', text: '', nativeOutcome: 'completed', stopReason: 'completed' }, { sessionId: 'busy' }), MISLEADING);
});
