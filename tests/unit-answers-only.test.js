'use strict';
// 2026-12-09：📌 开头的回答不被当成思考/进展折叠或截断；「只看回答」开关。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { isPinnedAnswer } = require('../core/answer-marker');
const { displayChatTurns } = require('../renderer/simple-chat-display');
const { renderMessageSequence } = require('../renderer/conversation-message-view');
const { createAnswersOnlyView } = require('../renderer/answers-only-view');

test('isPinnedAnswer only accepts 📌 at the start of the first non-empty line', () => {
  for (const text of ['📌 **结论**', '  📌 结论', '**📌 结论**', '## 📌 标题', '\n\n📌 结论', '_📌 结论_'])
    assert.equal(isPinnedAnswer(text), true, text);
  // 复审 P2-1：代码、列表、引用、分隔线里的 📌 是在引用规则原文，不算回答。
  for (const text of ['结论 📌', '先看 📌 标记', '', null, undefined, 42, '\u{1F4CD} 圆形图钉',
    '`📌` 开头规则要求', '```\n📌 **示范**\n```', '- 📌 作为开头标记', '> 📌 **引用规则原文**', '---\n📌 **分隔线后**', '* 📌 列表项'])
    assert.equal(isPinnedAnswer(text), false, String(text));
});

const project = (messages, extra = {}) => displayChatTurns([{ id: 'logical', logicalTurnId: 'logical', role: 'assistant', kind: 'gemini',
  text: '', displayMessages: messages, ...extra }])[0];

test('running turn: 📌 progress rows become white answer segments, other notes stay in the timeline', () => {
  const card = project([
    { id: 'a1', phase: 'commentary', text: '📌 **收到，已开跑。**\n细节第二行\n第三行', ts: 1000 },
    { id: 't1', phase: 'commentary', fromThinking: true, text: 'Distributed pipelines running…', ts: 2000 },
    { id: 'a2', phase: 'commentary', text: '📌 **巡检正常**：第 100 步', ts: 3000 },
    { id: 't2', phase: 'commentary', fromThinking: true, text: 'Validation loss dropping', ts: 4000 },
  ]);
  assert.equal(card.text, '📌 **收到，已开跑。**\n细节第二行\n第三行\n\n📌 **巡检正常**：第 100 步');
  assert.deepEqual(card.replySegments.map(s => s.id), ['a1', 'a2']);
  assert.deepEqual(card.chatProcessMessages.map(m => m.id), ['t1', 't2']);
  // 进展卡是透明底：有 📌 回答的回合按「消息」显示，回答落进白色气泡。
  assert.equal(card.phase, 'message');
});

test('running turn: a trailing plain progress note stays in the timeline before and after the next thought (no jumping)', () => {
  const rows = [
    { id: 'a1', phase: 'commentary', text: '📌 中途汇报', ts: 1000 },
    { id: 'm2', phase: 'commentary', text: '普通进展：正在上传', ts: 2000 },
  ];
  const before = project(rows);
  const after = project([...rows, { id: 't3', phase: 'commentary', fromThinking: true, text: 'thinking', ts: 3000 }]);
  for (const card of [before, after]) {
    assert.equal(card.text, '📌 中途汇报');
    assert.ok(card.chatProcessMessages.some(m => m.id === 'm2'));
  }
});

test('📌 inside a thinking record stays a thought: not promoted to the answer (复审 P1-1)', () => {
  const card = project([
    { id: 'think', phase: 'commentary', fromThinking: true, text: '📌 **The response requires structuring...**', ts: 1000 },
    { id: 'ans', phase: 'final_answer', text: '真正的回答', ts: 2000 },
  ]);
  assert.equal(card.text, '真正的回答');
  assert.deepEqual(card.chatProcessMessages.map(m => m.id), ['think']);
});

test('ACP turn without final tags: the last spoken message stays the answer even when a thought follows (复审 P1-2)', () => {
  const card = project([
    { id: 'm1', phase: 'message', text: '📌 中途汇报', ts: 1000 },
    { id: 'm2', phase: 'message', text: '无图钉最终结论', ts: 2000 },
    { id: 'r3', phase: 'commentary', fromThinking: true, text: 'reasoning', ts: 3000 },
  ]);
  assert.equal(card.text, '📌 中途汇报\n\n无图钉最终结论');
  assert.deepEqual(card.chatProcessMessages.map(m => m.id), ['r3']);
});

test('structured channel (CodeAgent Serve / ACP): an untagged running note does not jump into the answer; once done it is the answer', () => {
  const rows = status => [
    { id: 'm0', phase: 'message', text: '📌 **收到**', ts: 1, stopReason: status },
    { id: 'm1', phase: 'message', text: '正在上传数据包到云端', ts: 2, stopReason: status },
  ];
  const running = project(rows('inProgress'));
  assert.equal(running.text, '📌 **收到**');
  assert.ok(running.chatProcessMessages.some(m => m.id === 'm1'));
  const done = project(rows('completed'));
  assert.equal(done.text, '📌 **收到**\n\n正在上传数据包到云端');
});

test('ended turn whose final answer is still tagged commentary keeps it as the answer', () => {
  const codex = project([{ id: 'a1', phase: 'commentary', text: '📌 中途', ts: 1 }, { id: 'f', phase: 'commentary', text: '最终结论无图钉', ts: 2, stopReason: 'task_complete' }]);
  assert.equal(codex.text, '📌 中途\n\n最终结论无图钉');
  const card = project([
    { id: 'a1', phase: 'commentary', text: '📌 中途汇报', ts: 1000 },
    { id: 'f', phase: 'commentary', text: '已完成，结论如下', ts: 2000, stopReason: 'completed' },
  ]);
  assert.equal(card.text, '📌 中途汇报\n\n已完成，结论如下');
});

test('finished turn: earlier 📌 answers join the final; a final repeating a 📌 row is shown once (incl. hidden hub markers)', () => {
  const card = project([
    { id: 'a1', phase: 'commentary', text: '📌 第一段', ts: 1000 },
    { id: 'p', phase: 'commentary', text: '普通进展', ts: 2000 },
    { id: 'a2', phase: 'commentary', text: '📌 最终结论', ts: 3000 },
    { id: 'f', phase: 'final_answer', text: '📌 最终结论\n[[hub:compact]]', ts: 3000 },
  ]);
  assert.equal(card.phase, 'final_answer');
  assert.equal(card.text, '📌 第一段\n\n📌 最终结论\n[[hub:compact]]');
  assert.deepEqual(card.chatProcessMessages.map(m => m.id), ['p']);
});

test('two identical formal replies in one card (background resume) are both kept (复审 P2-3)', () => {
  const card = project([
    { id: 'a', phase: 'final_answer', displayVisibility: 'body', text: '好的', ts: 1000 },
    { id: 'b', phase: 'final_answer', displayVisibility: 'body', text: '好的', ts: 9000000 },
  ]);
  assert.equal(card.text, '好的\n\n好的');
});

test('turns without 📌 keep their old shape', () => {
  const running = project([{ id: 'p1', phase: 'commentary', text: 'Investigating', ts: 1000 },
    { id: 'p2', phase: 'commentary', text: 'Still going', ts: 2000 }]);
  assert.equal(running.phase, 'commentary');
  assert.equal(running.text, 'Still going');
  assert.deepEqual(running.chatProcessMessages.map(m => m.id), ['p1']);
});

test('timeline rows: spoken 📌 rows render as full answers (is-answer); thinking 📌 stays a thought', () => {
  const html = renderMessageSequence([
    { id: 'a', phase: 'commentary', text: '📌 结论' },
    { id: 'tp', phase: 'commentary', fromThinking: true, text: '📌 思考摘要' },
    { id: 't', phase: 'commentary', fromThinking: true, text: '思考' },
    { id: 's', phase: 'commentary', text: '进展' },
  ], { escapeHtml: String, renderMarkdown: s => `<p>${s}</p>` });
  // HUB-H 的思考行用 data-from-thinking（灰色斜体），没有 is-thought / is-spoken 类。
  assert.match(html, /conversation-progress-row is-answer" data-message-id="a" data-phase="commentary">/);
  assert.match(html, /conversation-progress-row" data-message-id="tp" data-phase="commentary" data-from-thinking="1">/);
  assert.match(html, /conversation-progress-row" data-message-id="t" data-phase="commentary" data-from-thinking="1">/);
  assert.match(html, /conversation-progress-row" data-message-id="s" data-phase="commentary">/);
  const css = fs.readFileSync(path.join(__dirname, '../renderer/conversation-stream.css'), 'utf8');
  assert.match(css, /\.conversation-progress-row\.is-answer > \.conversation-progress-content \{\s*display: block; -webkit-line-clamp: unset; max-height: none;/);
});

function fakeDocument() {
  const classes = new Set();
  const listeners = {};
  const button = {
    attrs: {}, classSet: new Set(), textContent: '', title: '', type: '', className: '',
    setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { listeners[t] = f; },
    classList: { toggle(c, on) { on ? button.classSet.add(c) : button.classSet.delete(c); } },
  };
  return { button, click: () => listeners.click(), classes, doc: {
    documentElement: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } },
    createElement: () => button, dispatchEvent() {}, defaultView: { CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i?.detail; } } },
  } };
}

test('answers-only toggle flips the root class, the pressed state, and remembers the choice', () => {
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const f = fakeDocument();
  const view = createAnswersOnlyView({ document: f.doc, storage });
  assert.equal(f.button.textContent, '只看回答');
  assert.equal(f.button.attrs['aria-pressed'], 'false');
  assert.equal(f.classes.has('hub-answers-only'), false);
  f.click();
  assert.equal(view.isOn(), true);
  assert.equal(f.classes.has('hub-answers-only'), true);
  assert.equal(f.button.attrs['aria-pressed'], 'true');
  assert.equal(store.get('hub.answersOnly.v1'), '1');
  f.click();
  assert.equal(f.classes.has('hub-answers-only'), false);
  assert.equal(store.get('hub.answersOnly.v1'), '0');
  store.set('hub.answersOnly.v1', '1');
  const g = fakeDocument();
  createAnswersOnlyView({ document: g.doc, storage });
  assert.equal(g.classes.has('hub-answers-only'), true);
});

test('answers-only CSS hides process parts but never the answer bubble or permission boxes', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/simple-chat.css'), 'utf8');
  const rules = css.split('\n').filter(l => l.startsWith('html.hub-answers-only .msg-overlay')).join('\n');
  for (const part of ['.chat-progress-timeline', '.chat-process', '.turn-files', '.turn-delivery-summary', '.turn-live-steps', '.turn-foot-tools', '.team-notice'])
    assert.ok(rules.includes(part), part);
  assert.doesNotMatch(rules, /\.turn-perm[^,)]*\) \{|\.turn-perm \{/);
  for (const line of rules.split(/\r?\n/).filter(l => /display: none/.test(l) && /turn-body-empty/.test(l))) assert.match(line, /\.turn-card\.assistant/, line);
  assert.doesNotMatch(rules, /data-phase='commentary'/);
  // 回答气泡只在「纯进展卡」或「空正文」时才藏。
  for (const line of rules.split(/\r?\n/).filter(l => /\.chat-message-bubble[^{]*\{/.test(l) && !/:has\(\.chat-message-bubble/.test(l)))
    assert.match(line, /data-phase='commentary'\] \.chat-message-bubble|\.chat-message-bubble:has\(\.turn-body-empty\)/, line);
});

test('the same 📌 merge applies to CodeAgent, Claude and Codex cards', () => {
  for (const kind of ['codeagent', 'claude', 'codex']) {
    const card = displayChatTurns([{ id: 'l', logicalTurnId: 'l', role: 'assistant', kind, text: '', displayMessages: [
      { id: 'a', phase: 'commentary', text: '📌 **结论**\n第二行\n第三行', ts: 1000 },
      { id: 't', phase: 'commentary', fromThinking: true, text: 'thinking', ts: 2000 },
    ] }])[0];
    assert.equal(card.text, '📌 **结论**\n第二行\n第三行', kind);
    assert.equal(card.phase, 'message', kind);
    assert.deepEqual(card.chatProcessMessages.map(m => m.id), ['t'], kind);
  }
});

test('answers-only CSS: tool-only activity cards hide only when not running and not waiting for permission (复审二轮)', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/simple-chat.css'), 'utf8');
  const rules = css.split(/\r?\n/).filter(l => l.startsWith('html.hub-answers-only .msg-overlay'));
  const activity = rules.filter(l => l.includes("data-phase='activity'"));
  assert.equal(activity.length, 1);
  assert.match(activity[0], /\.turn-card\.assistant\[data-chat-style='message'\]:not\(:has\(\.turn-live, \.turn-perm[,)]/);
  // 卡片渲染器确实把回合阶段写在卡片的 data-phase 上（HUB-H 实际 DOM）。
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/turn-card-renderer.js'), 'utf8');
  assert.match(renderer, /data-phase="\$\{escapeHtml\(turn\.phase/);
});

test('answers-only CSS keeps outcome / upgrade-hint cards and leaves no dangling separator (复审 P2-1, P2-2)', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/simple-chat.css'), 'utf8');
  const rules = css.split(/\r?\n/).filter(l => l.startsWith('html.hub-answers-only .msg-overlay'));
  const activity = rules.find(l => l.includes("data-phase='activity'"));
  assert.match(activity, /:not\(:has\([^)]*\.turn-native-outcome[^)]*\.cav-inline-slot/);
  // HUB-H 实际 DOM：失败 / 中断 / 没有正文的结局写在 .turn-native-outcome，CodeAgent 升级提示槽是 .cav-inline-slot。
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/turn-card-renderer.js'), 'utf8');
  assert.match(renderer, /<span class="turn-native-outcome">/);
  assert.match(fs.readFileSync(path.join(__dirname, '../renderer/codeagent-version-inline.js'), 'utf8'), /class="cav-inline-slot"/);
  // 底栏只有「工具 N 条」和时间时，藏掉工具后不留开头的「·」。
  assert.ok(rules.some(l => l.includes('.turn-foot-tools:first-child + .sep')));
  assert.ok(rules.some(l => l.includes('.sep:has(+ .turn-foot-tools)')));
});
// 2026-12-09：「只看回答」也覆盖群聊卡片。
test('group sequence: rows the caller marks as the answer render as is-answer', () => {
  const html = renderMessageSequence([
    { id: 'p', phase: 'commentary', text: '早先进展' },
    { id: 'last', phase: 'commentary', text: '最后一句回答' },
  ], { escapeHtml: String, renderMarkdown: s => `<p>${s}</p>`, answerIds: new Set(['last']) });
  assert.match(html, /conversation-progress-row" data-message-id="p"/);
  assert.match(html, /is-answer" data-message-id="last"/);
  // 思考行即使被点名也不算回答（HUB-H 思考行用 data-from-thinking 标记）。
  const thought = renderMessageSequence([{ id: 't', phase: 'commentary', fromThinking: true, text: '思考' }],
    { escapeHtml: String, renderMarkdown: s => s, answerIds: new Set(['t']) });
  assert.doesNotMatch(thought, /is-answer/);
});

test('a second answers-only button (group composer) shares the same switch', () => {
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const made = [];
  const rootClasses = new Set();
  const doc = {
    documentElement: { classList: { toggle: (c, on) => (on ? rootClasses.add(c) : rootClasses.delete(c)) } },
    querySelectorAll: () => [], dispatchEvent() {}, defaultView: { CustomEvent: class { constructor(t, i) { this.detail = i?.detail; } } },
    createElement: () => { const b = { attrs: {}, cls: new Set(), handlers: {}, setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(t, f) { this.handlers[t] = f; }, classList: { toggle(c, on) { on ? b.cls.add(c) : b.cls.delete(c); } } }; made.push(b); return b; },
  };
  const view = createAnswersOnlyView({ document: doc, storage });
  const groupBtn = view.makeButton('composer-chip mr-composer-answers-only');
  assert.equal(groupBtn.className, 'composer-chip mr-composer-answers-only');
  groupBtn.handlers.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(rootClasses.has('hub-answers-only'), true);
  assert.equal(view.button.attrs['aria-pressed'], 'true');
  assert.equal(groupBtn.attrs['aria-pressed'], 'true');
  view.button.handlers.click();
  assert.equal(groupBtn.attrs['aria-pressed'], 'false');
});

test('group CSS hides process rows, tools, notes and pure-progress cards but never my questions or running cards', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/simple-chat.css'), 'utf8');
  const rules = css.split(/\r?\n/).filter(l => l.startsWith('html.hub-answers-only .mr-gc-messages')).join('\n');
  for (const part of ['.conversation-progress-row:not(.is-answer)', '.conversation-activity', '.conversation-header-activity', '.turn-delivery-summary', '.mr-gc-sysnote', "[data-dispatch-kind='orchestration']", "[data-dispatch-kind='orch-notice']", "[data-ao-empty='1']", ":not([data-ao-pinned='1'])"])
    assert.ok(rules.includes(part), part);
  assert.match(rules, /\.mr-gc-msg\.ai:not\(\.pending\)/);
  assert.match(rules, /:not\(:has\(\.is-answer\)\)/);
  assert.doesNotMatch(rules, /data-user-question='true'/);
});

test('group history keeps the thinking flag when it is saved (复审 P1-3)', () => {
  const os = require('os');
  const { GroupChatOrchestrator } = require('../core/group-chat-orchestrator')._private;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'answers-only-thinking-'));
  const orch = new GroupChatOrchestrator(root, 'meeting');
  const { turnNum, runId } = orch.beginTurn('prompt');
  const receipt = orch.recordTurnPrompt(turnNum, 'sid', 'prompt', { runId, kind: 'codex', memberId: 'm1' });
  orch.setSendStatus(turnNum, 'sid', 'ok', { attemptId: receipt.attemptId, acknowledgementSource: 'codex-app-server', providerTurnId: 't', providerThreadId: 'thread' });
  assert.equal(orch.recordDisplayMessages(receipt.attemptId, [
    { id: 'th', text: 'thinking', phase: 'commentary', fromThinking: true, providerTurnId: 't', ts: 1 },
    { id: 'sp', text: 'spoken', phase: 'commentary', providerTurnId: 't', ts: 2 },
  ]), true);
  const stored = orch.state.displayMessagesByAttempt[receipt.attemptId];
  assert.equal(stored.find(m => m.id === 'th').fromThinking, true);
  assert.equal('fromThinking' in stored.find(m => m.id === 'sp'), false);
});
