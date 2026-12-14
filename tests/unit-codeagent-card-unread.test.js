'use strict';
// CodeAgent 卡片会话（serve 走 ACP，kind 仍属 Claude 系）后台答完要记「有新回复」：
// transcript 完成事件只有终端会话（有 Stop 钩子）才把未读留给 Stop 记，结构化后端一律走有序完成 reducer。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { isStructuredBackend } = require('../core/agent-runtime-mode');
const { isClaudeFamily } = require('../core/ai-kinds');
const attention = require('../core/session-attention-state');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
function fnBody(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} 不在 renderer.js`);
  const next = source.indexOf('\nfunction ', start + 10);
  return source.slice(start, next < 0 ? undefined : next);
}

test('三种 Claude 系会话形态：只有终端会话归 Stop 钩子', () => {
  const ptyCodeAgent = { kind: 'codeagent', agentRuntime: 'pty', runtimeBackend: null };
  const cardCodeAgent = { kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp' };
  const nativeClaude = { kind: 'claude', runtimeBackend: 'claude-stream-json' };
  for (const s of [ptyCodeAgent, cardCodeAgent, nativeClaude]) assert.equal(isClaudeFamily(s.kind), true);
  assert.equal(isStructuredBackend(ptyCodeAgent), false);
  assert.equal(isStructuredBackend(cardCodeAgent), true);
  assert.equal(isStructuredBackend(nativeClaude), true);
});

test('renderer：transcript 完成事件的终端分支只认非结构化后端，其余交给有序 reducer', () => {
  const body = fnBody('onReplyCompleteFromTranscriptEvent');
  assert.match(body, /if \(isClaudeTranscriptRuntime && !isStructuredBackend\(session\)\) \{/);
  assert.doesNotMatch(body, /isClaudeTranscriptRuntime && session\.runtimeBackend !== 'claude-stream-json'/);
  // 终端分支之后：seenByUser = 当前会话且窗口有焦点，再进 applyReplyCompleted 记未读
  assert.match(body, /const seenByUser = isActive && focusOk;[\s\S]*applyReplyCompleted\(session, \{/);
  assert.match(source, /const \{ isPtyAgentSession, isStructuredBackend \} = require\('\.\.\/core\/agent-runtime-mode\.js'\);/);
  // 提问不进 reducer 的来源（卡片 CodeAgent）带 promptUntracked；口径与提问事件的过滤一致
  assert.match(body, /const promptTracked = isTranscriptCliKind\(kind\) \|\| session\.runtimeBackend === 'claude-stream-json';/);
  assert.match(body, /promptUntracked: !promptTracked,/);
  assert.match(fnBody('onPromptSubmittedFromTranscriptEvent'), /if \(!isTranscriptCliKind\(kind\) && session\.runtimeBackend !== 'claude-stream-json'\) return;/);
});

test('终端阶段留下的轮次编号不挡切回卡片后的完成；提问成对的来源照旧判过期', () => {
  const t0 = Date.parse('2026-12-14T01:00:00Z');
  const handoff = () => {
    const s = { id: 'card-2', kind: 'codeagent', agentRuntime: 'pty', runtimeBackend: null, status: 'idle' };
    // 终端阶段：提问钩子带轮次编号 → Stop 结算（不带编号），用户随后看过
    attention.applyPromptSubmitted(s, { submittedAt: t0, turnId: 'pty-turn-1' });
    attention.applyReplyCompleted(s, { completedAt: t0 + 5_000, text: '终端里答完', seenByUser: false });
    attention.clearSessionCompletedUnread(s);
    // 切回卡片（serve/ACP）：下一轮完成带 ACP 自己的轮次编号
    Object.assign(s, { agentRuntime: null, runtimeBackend: 'acp' });
    return s;
  };
  const card = handoff();
  const r = attention.applyReplyCompleted(card, { completedAt: t0 + 60_000, turnId: 'acp-uuid-1', text: '卡片里后台答完', seenByUser: false, promptUntracked: true });
  assert.equal(r.applied, true);
  assert.equal(card.unreadCount, 1);
  assert.equal(attention.attentionStateOf(card), attention.ATTENTION_REPLY_READY);
  // 同一轮补发仍判重
  assert.equal(attention.applyReplyCompleted(card, { completedAt: t0 + 60_500, turnId: 'acp-uuid-1', text: '补发', seenByUser: false, promptUntracked: true }).applied, false);
  assert.equal(card.unreadCount, 1);
  // 提问成对的来源（不带 promptUntracked）：轮次对不上仍按过期丢弃
  const tracked = handoff();
  const stale = attention.applyReplyCompleted(tracked, { completedAt: t0 + 60_000, turnId: 'other-turn', text: '旧轮次', seenByUser: false });
  assert.equal(stale.applied, false);
  assert.equal(stale.reason, 'stale-completion-turn');
});

test('卡片会话没有 prompt 事件：后台答完记一次未读，同一轮补发不重复记，正看着时不记', () => {
  const s = { id: 'card-1', kind: 'codeagent', runtimeBackend: 'acp', status: 'running' };
  const t0 = Date.parse('2026-12-14T00:00:00Z');
  let r = attention.applyReplyCompleted(s, { completedAt: t0, turnId: 'turn-uuid-1', text: '第一轮答完', seenByUser: false });
  assert.equal(r.applied, true);
  assert.equal(s.unreadCount, 1);
  assert.equal(attention.attentionStateOf(s), attention.ATTENTION_REPLY_READY);
  assert.equal(attention.sessionHasCompletedUnread(s), true);
  // 群聊恢复会按原轮次再发一次 turn-complete（core/codeagent-serve-session.js），不能记两次
  r = attention.applyReplyCompleted(s, { completedAt: t0 + 900, turnId: 'turn-uuid-1', text: '第一轮答完（补发）', seenByUser: false });
  assert.equal(r.applied, false);
  assert.equal(s.unreadCount, 1);
  r = attention.applyReplyCompleted(s, { completedAt: t0 + 60_000, turnId: 'turn-uuid-2', text: '第二轮答完', seenByUser: false });
  assert.equal(r.applied, true);
  assert.equal(s.unreadCount, 2);
  attention.clearSessionCompletedUnread(s);
  r = attention.applyReplyCompleted(s, { completedAt: t0 + 120_000, turnId: 'turn-uuid-3', text: '正看着的一轮', seenByUser: true });
  assert.equal(r.applied, true);
  assert.equal(s.unreadCount, 0);
  assert.equal(attention.attentionStateOf(s), attention.ATTENTION_NONE);
});
