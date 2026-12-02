'use strict';
// 卡片快照用例：非结构化会话（纯终端、Claude / DSH 卡片接力试点、CodeAgent-Lite）的回合在结构化界面改动前后逐字节一致。
// 生成：node tests/helpers/turn-card-snapshot-cases.js --write（只在改动前的基线上跑一次）；比对：tests/unit-turn-card-structured-snapshot.test.js。
const fs = require('node:fs');
const path = require('node:path');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'turn-card-snapshot', 'non-structured.json');
const T0 = 1764500000000;

function runtime(turnId, extra = {}) {
  return { state: 'running', connection: 'connected', epoch: 3, turnId, startedAt: T0, requests: [
    { id: 'req-1', epoch: 3, submissionId: 'sub-1', activityId: turnId, method: 'claude/requestApproval',
      params: { toolName: 'Bash', toolUseId: 'tu-2', command: 'npm test' }, raw: { tool_name: 'Bash', input: { command: 'npm test', description: '跑测试' } } },
  ], ...extra };
}
const SESSIONS = [
  { id: 'snap-pty', kind: 'claude', cwd: 'D:/w' },
  { id: 'snap-claude-card', kind: 'claude', cardRunMode: 'card', runtimeBackend: 'claude-stream-json', cwd: 'D:/w', nativeRuntime: runtime('u-1') },
  { id: 'snap-dsh-card', kind: 'deepseek-acp', cardRunMode: 'card', runtimeBackend: 'acp', cwd: 'D:/w',
    nativeRuntime: runtime('u-1', { requests: [{ id: 'p-1', epoch: 3, method: 'session/request_permission', params: { toolCall: { title: 'Bash · npm test' }, options: [{ optionId: 'a', kind: 'allow_once', name: '允许' }] } }] }) },
  { id: 'snap-lite', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', cwd: 'D:/w', nativeRuntime: runtime('u-1') },
];
const TURNS = [
  { id: 'u-1', role: 'user', text: '把失败的测试修掉', ts: T0, clientSubmissionId: 'sub-1', userMessageId: 'u-1' },
  { id: 'a-1', role: 'assistant', text: '我先看一下测试输出。', ts: T0 + 1000, userMessageId: 'u-1', liveStream: 'tool_use', toolCalls: [
    { id: 'tu-1', name: 'Edit', input: { file_path: 'D:/w/src/a.js', old_string: 'a', new_string: 'b' }, status: 'completed', result: 'ok' },
    { id: 'tu-2', name: 'Bash', input: { command: 'npm test' }, status: 'running' },
  ] },
  { id: 'a-0', role: 'assistant', text: '上一轮已完成。', ts: T0 - 5000, userMessageId: 'u-0', stopReason: 'completed', durationMs: 12000,
    usage: { input_tokens: 1200, output_tokens: 300 }, toolCalls: [{ id: 'tu-0', name: 'Bash', input: { command: 'node --test tests/x.test.js' }, status: 'completed', result: 'ℹ pass 3\nℹ fail 0' }] },
];

function makeRenderer(sessions) {
  const { createTurnCardRenderer } = require('../../renderer/turn-card-renderer');
  const node = () => ({ addEventListener() {}, removeEventListener() {}, appendChild() {}, append() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} }, style: {}, dataset: {}, querySelectorAll: () => [], querySelector: () => null });
  const document = { addEventListener() {}, removeEventListener() {}, createElement: node, body: node() };
  const root = node();
  const byId = new Map(sessions.map(s => [s.id, s]));
  return createTurnCardRenderer({ document, window: {}, root, container: root, bridgeIpc: null, getSessionContext: id => byId.get(id) || null,
    formatAbsoluteTime: () => 't', escapeHtml: v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    normalizeMarkdownPathBreaks: v => v, marked: { parse: v => v }, DOMPurify: { sanitize: v => v } });
}

// 返回 { "<会话>|<回合>": html }。Date.now 固定，免得计时进快照。
function renderAll(sessions = SESSIONS) {
  const realNow = Date.now;
  Date.now = () => T0 + 30000;
  try {
    const r = makeRenderer(sessions);
    const out = {};
    for (const s of sessions) for (const t of TURNS) {
      const turn = r.prepareTurnForRender(s.id, JSON.parse(JSON.stringify(t)), { session: s });
      out[`${s.id}|${t.id}`] = r.renderTurnCard(turn, {});
    }
    r.dispose();
    return out;
  } finally { Date.now = realNow; }
}

module.exports = { FIXTURE, SESSIONS, TURNS, T0, renderAll, makeRenderer, runtime };

if (require.main === module && process.argv.includes('--write')) {
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  fs.writeFileSync(FIXTURE, JSON.stringify(renderAll(), null, 1) + '\n');
  console.log('wrote', FIXTURE);
}
