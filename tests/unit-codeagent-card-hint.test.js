'use strict';
// CodeAgent 卡片视图顶部提示条（renderer/codeagent-card-hint.js，2026-12-02）：只对 CodeAgent 普通终端会话的卡片视图显示，
// 有回答自动消失并记住，「已知晓」后全局不再显示。
const assert = require('node:assert/strict');
const test = require('node:test');
const H = require('../renderer/codeagent-card-hint');
const { isCodeAgentKind } = require('../core/ai-kinds');

const base = { session: { id: 's1', kind: 'codeagent' }, channelClass: 'pty', view: 'card', visible: true, acked: false, answered: false, isCodeAgentKind };

test('CodeAgent 终端会话、卡片视图、还没回答 → 显示', () => {
  assert.equal(H.shouldShow(base), true);
  assert.equal(H.shouldShow({ ...base, session: { id: 's1', kind: 'codeagent-resume' } }), true);
});

test('其他后端、Lite/卡片接力/结构化通道、后台视图都不显示', () => {
  for (const kind of ['claude', 'codex', 'deepseek', 'gemini']) assert.equal(H.shouldShow({ ...base, session: { id: 's1', kind } }), false, kind);
  for (const channelClass of ['legacy-pilot', 'structured', null]) assert.equal(H.shouldShow({ ...base, channelClass }), false, String(channelClass));
  assert.equal(H.shouldShow({ ...base, view: 'pty' }), false);
  assert.equal(H.shouldShow({ ...base, visible: false }), false);
  assert.equal(H.shouldShow({ ...base, session: null }), false);
});

test('已回答或已知晓 → 不显示', () => {
  assert.equal(H.shouldShow({ ...base, answered: true }), false);
  assert.equal(H.shouldShow({ ...base, acked: true }), false);
});

function fakeOverlay(cards) {
  const nodes = cards.map(c => ({ c, querySelector: () => ({ textContent: c.text }) }));
  return { nodes, querySelectorAll: sel => nodes.filter(n => sel.includes(':not(.turn-render-error)') && n.c.role === 'assistant' && !n.c.error) };
}

test('卡片层判回答：正文不空的助手卡才算；切会话前留下的旧卡不算', () => {
  assert.equal(H.hasAnswerCard(null), false);
  assert.equal(H.hasAnswerCard(fakeOverlay([{ role: 'user', text: '你好' }])), false);
  assert.equal(H.hasAnswerCard(fakeOverlay([{ role: 'assistant', text: '   ' }])), false);
  assert.equal(H.hasAnswerCard(fakeOverlay([{ role: 'assistant', text: '好的', error: true }])), false);
  const o = fakeOverlay([{ role: 'assistant', text: '好的' }]);
  assert.equal(H.hasAnswerCard(o), true);
  assert.equal(H.hasAnswerCard(o, new WeakSet(o.nodes)), false);
});
