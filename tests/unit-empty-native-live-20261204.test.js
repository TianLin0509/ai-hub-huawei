'use strict';
// 回答进行中只出了思考、正文未到：卡片说「正在生成…」，不说「这条消息没有正文」（合成数据）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r = require(path.join(root, 'renderer/turn-card-renderer.js')).createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
  marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
  getSessionContext: id => ({ busy: { id: 'busy', status: 'running' }, idle: { id: 'idle', status: 'idle' } })[id] || null });
const BUSY = { sessionId: 'busy' }, IDLE = { sessionId: 'idle' };

test('进行中、只有思考（正文被挪进过程框后为空）：显示「正在生成…」', () => {
  for (const stopReason of ['inProgress', 'running']) {
    const html = r.renderTurnCard({ id: 'live', role: 'assistant', kind: 'codeagent', text: '', thinking: null, stopReason, nativeOutcome: null,
      chatProcessMessages: [{ id: 'p', phase: 'commentary', fromThinking: true, text: 'User says continue searching.' }] }, BUSY);
    assert.match(html, /正在生成…/);
    assert.doesNotMatch(html, /这一轮没有输出文字/);
  }
});
test('已结束仍没有正文：照旧给结果说明；没有任何状态的旧记录：照旧占位', () => {
  assert.match(r.renderTurnCard({ id: 'done', role: 'assistant', text: '', stopReason: 'completed', nativeOutcome: 'completed' }), /本轮已完成，没有回答正文/);
  assert.match(r.renderTurnCard({ id: 'old', role: 'assistant', text: '' }), /这一轮没有输出文字/);
  assert.doesNotMatch(r.renderTurnCard({ id: 'old2', role: 'assistant', text: '', stopReason: 'completed' }), /正在生成…/);
});
test('进行中已有工具调用或正文：不出任何占位', () => {
  const tools = r.renderTurnCard({ id: 't', role: 'assistant', text: '', stopReason: 'inProgress', toolCalls: [{ name: 'Read', input: { file_path: 'a.txt' } }] }, BUSY);
  assert.doesNotMatch(tools, /正在生成…|这条消息没有正文/);
  assert.match(r.renderTurnCard({ id: 'b', role: 'assistant', text: '答案', stopReason: 'inProgress' }), /答案/);
});
test('真实链路：原生记录只有思考、回合进行中 → 普通对话合并后渲染为「正在生成…」；回合完成后给完成说明', () => {
  const { nativeTranscriptTurns } = require(path.join(root, 'core/codex-native-transcript.js'));
  const { displayChatTurns } = require(path.join(root, 'renderer/simple-chat-display.js'));
  const thread = status => ({ id: 'th1', turns: [{ id: 'tu1', status, items: [
    { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '接着查' }] },
    { id: 'r1', type: 'reasoning', summary: [], content: [{ type: 'text', text: 'User says continue searching.' }] },
  ] }] });
  const render = status => {
    const cards = nativeTranscriptTurns('th1', thread(status).turns);
    const chat = displayChatTurns(cards).filter(t => t.role === 'assistant');
    assert.ok(chat.length, 'assistant card exists');
    return chat.map(t => r.renderTurnCard(t, BUSY)).join('\n');
  };
  const live = render('inProgress');
  assert.match(live, /正在生成…/);
  assert.doesNotMatch(live, /这一轮没有输出文字/);
  assert.doesNotMatch(render('completed'), /正在生成…/);
});
test('回合停在 inProgress 但会话已空闲或未知（Hub 重启、进程崩溃后）：不显示「正在生成…」，照旧原占位', () => {
  for (const ctx of [IDLE, {}, { sessionId: 'gone' }]) {
    const html = r.renderTurnCard({ id: 'stale', role: 'assistant', text: '', stopReason: 'inProgress', nativeOutcome: null }, ctx);
    assert.doesNotMatch(html, /正在生成…/);
    assert.match(html, /这一轮没有输出文字/);
  }
});
test('会话在跑但这张卡是本次运行之前遗留的旧回合（停在 inProgress）：不显示「正在生成…」', () => {
  const r2 = require(path.join(root, 'renderer/turn-card-renderer.js')).createTurnCardRenderer({ document: { addEventListener() {} }, window: {}, navigator: {}, escapeHtml: esc,
    marked: { parse: s => '<p>' + esc(s) + '</p>' }, DOMPurify: { sanitize: s => s }, formatAbsoluteTime: () => '', normalizeMarkdownPathBreaks: s => s,
    getSessionContext: () => ({ id: 's', status: 'running', runStartedAt: 2000 }) });
  assert.doesNotMatch(r2.renderTurnCard({ id: 'old', role: 'assistant', text: '', ts: 1000, stopReason: 'inProgress' }, { sessionId: 's' }), /正在生成…/);
  assert.match(r2.renderTurnCard({ id: 'new', role: 'assistant', text: '', ts: 3000, stopReason: 'inProgress' }, { sessionId: 's' }), /正在生成…/);
});
