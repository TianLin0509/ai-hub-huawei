'use strict';
// 助理那一问还在等会话就绪时点了「停止」：就绪后不能再把问题写进会话（2026-12-24，核 #2994 时发现，v5.6.397 及以前都有）。
// 发送层（group-chat-watcher）本来就会在写入前问 shouldSubmit，缺的是助理和主进程没把它传下去。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { HubTools } = require('../core/company-assistant/hub-tools');
const settle = async (n = 40) => { for (let i = 0; i < n; i += 1) await new Promise(r => setImmediate(r)); };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-ready-')), sessions = new Map(), typed = [], interrupted = [], gates = [];
  const a = new CompanyAssistant({
    dataDir: root, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null, closeSession: async id => { sessions.delete(id); }, readFinals: () => [], isAgentTurnActive: () => false,
    interruptSession: async id => { interrupted.push(id); },
    // 照发送层的做法：先等输入框出现，再问一次还要不要发，要发才写进终端。
    sendPrompt: async (id, text, submissionId, options) => {
      await new Promise(ready => gates.push(ready));
      if (options?.shouldSubmit && !options.shouldSubmit()) return { ok: false, stopped: true, notSent: true, sendStatus: 'stopped' };
      typed.push(text); return { ok: true };
    },
  });
  t.after(() => { a.close(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  a.cli = () => 'fixture-cli'; a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.tools = new HubTools(a, { getAllSessions: () => [], isAgentTurnActive: () => false, sendPrompt: async () => ({ ok: true }), getSession: () => null });
  return { a, typed, interrupted, gates };
}

for (const via of ['phone', '']) test(`${via ? '手机' : '电脑'}上问的：等会话就绪时停止，就绪后不写进会话，下一问照常发`, async t => {
  const f = fixture(t), first = f.a.ask('这周四前要交什么', { via }); await settle();
  assert.equal(f.gates.length, 1);
  const stopped = await f.a.stopChat(first.id);
  assert.equal(stopped.stopped, true);
  f.gates.shift()(); await settle();
  assert.deepEqual(f.typed, []); assert.deepEqual(f.interrupted, []);
  f.a.ask('下周有哪些截止', { via }); await settle();
  assert.equal(f.gates.length, 1); f.gates.shift()(); await settle();
  assert.equal(f.typed.length, 1); assert.match(f.typed[0], /下周有哪些截止/);
});
test('主进程把 shouldSubmit 原样交给发送入口；没带的和以前一样', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  const from = main.indexOf('sendPrompt: (sessionId, text, clientSubmissionId, options) =>'), body = main.slice(from + 'sendPrompt: '.length, main.indexOf('waitServeFallback:', from)).trim().replace(/,$/, '');
  const sent = [], send = new Function('promptOperations', `return ${body}`)({ submitPrompt: (_e, request) => { sent.push(request); } });
  const shouldSubmit = () => false;
  send('s', '问', 'c', { shouldSubmit }); send('s', '问', 'c');
  assert.equal(sent[0].shouldSubmit, shouldSubmit); assert.equal(sent[0].waitForCliReady, true); assert.equal('shouldSubmit' in sent[1], false);
});

// ---- 取消条件在发送层各条路上都要管用（审查找到的三处缺口） ----
const { EventEmitter } = require('node:events');
const guards = require('../core/codeagent-input-guard');
function readyTerminal(t, kind, deps = {}) {
  const writes = [], cleared = [], state = { stopped: false, onGuard: null };
  const sm = Object.assign(new EventEmitter(), {
    getSession: () => ({ id: 's', kind, status: 'idle', createdAt: 1 }), getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => true, setGroupChatReady() {}, getSessionBuffer: () => '❯ ', getGroupChatLastActivity: () => 0, writeToSession: (_id, data) => { writes.push(String(data)); if (String(data).includes('\x1b[201~') && state.stopAfterPaste) state.stopped = true; },
  });
  t.mock.method(guards, 'codeAgentInputGuard', () => ({ check: async () => { state.onGuard?.(); return { ok: true }; }, inspect: async () => ({ input: { token: 'k' } }), clear: async (_sid, token) => { cleared.push(token); return { ok: true }; } }));
  const watcher = require('../core/group-chat-watcher');
  watcher.init({ sessionManager: sm, cliReadyDetector: require('../core/group-chat-cli-ready-detector'), bracketedPasteSettleMs: 20, ...deps });
  const send = () => Promise.race([watcher.sendToPty('s', '被停止的问题', kind, { requireReady: false, shouldSubmit: () => !state.stopped }), new Promise(r => setTimeout(() => r('没有返回'), 5000).unref())]);
  return { writes, cleared, state, send, sm };
}
test('会话已就绪、写入前的屏幕检查期间停止：一个字也不写', async t => {
  const f = readyTerminal(t, 'codeagent'); let n = 0; f.state.onGuard = () => { if (++n === 2) f.state.stopped = true; };
  const r = await f.send(); assert.equal(n, 2); assert.equal(r.stopped, true); assert.equal(r.notSent, true); assert.deepEqual(f.writes, []);
});
test('已经粘贴、还没回车时停止：不回车，并清掉输入框里的残留', async t => {
  const f = readyTerminal(t, 'codeagent'); f.state.stopAfterPaste = true;
  const r = await f.send(); assert.equal(r.stopped, true); assert.equal(r.cleared, true); assert.deepEqual(f.cleared, ['k']);
  assert.ok(f.writes.join('').includes('被停止的问题')); assert.ok(!f.writes.includes('\r'));
});
test('卡片会话：排在上一轮后面时停止，轮到它也不发，也不留在待发送里；别的照发', async () => {
  const { AcpPromptQueue } = require('../core/acp-prompt-queue');
  const sent = [], errors = [];
  const s = { runtime: { connection: 'connected', revision: 0 }, receipts: new Map(), active: { id: 'old' }, persist() {}, lifecycle(type) { errors.push(type); }, emit(type) { if (type === 'action-error') errors.push(type); },
    _send: async (text, o) => { o.beforeStart(); o.onDurable({}); sent.push(text); return { ok: true }; } };
  const q = new AcpPromptQueue(s); let stopped = false;
  await q.submit('被停止的问题', { clientSubmissionId: 'a', shouldSubmit: () => !stopped }); await q.submit('下一问', { clientSubmissionId: 'b' });
  stopped = true; s.active = null; q.schedule(); await settle();
  assert.deepEqual(sent, ['下一问']); assert.equal(q.records.length, 0); assert.deepEqual(errors, []);
});
test('Claude 原生会话：等启动期间停止，不登记也不写', async () => {
  const { ClaudeNativeSession } = require('../core/claude-native-session');
  const s = new ClaudeNativeSession({ id: 's', cwd: process.cwd(), kind: 'claude' }); let stopped = false;
  s.client = { failure: null }; s.start = async () => { stopped = true; };
  await assert.rejects(s.submit('被停止的问题', { shouldSubmit: () => !stopped }), e => e.stopped === true && e.notSent === true);
  assert.equal(s.queue.length, 0); assert.equal(s.records.size, 0);
});
test('Codex 原生会话：等空闲期间停止，不登记也不发', async () => {
  const { CodexNativeSession } = require('../core/codex-native-session');
  let stopped = false; const s = { runtime: { connection: 'connected', state: 'idle' }, threadId: 't', entry: { client: {} }, options: {}, receipts: new Map(), followGlobalAccount: async () => {}, start: async () => {}, checkSendIntent() {}, checkSendable() {}, idle: async () => { stopped = true; }, apply() { throw new Error('不该登记'); } };
  await assert.rejects(CodexNativeSession.prototype._send.call(s, '被停止的问题', { shouldSubmit: () => !stopped }, {}), e => e.stopped === true && e.notSent === true);
  assert.equal(s.receipts.size, 0);
});
test('Claude 原生会话：排在上一轮后面时停止，出队时不写，接着派后面的', async () => {
  const { ClaudeNativeSession } = require('../core/claude-native-session');
  const s = new ClaudeNativeSession({ id: 's', cwd: process.cwd(), kind: 'claude' }), written = []; let stopped = false;
  s.client = { failure: null, write: async m => { written.push(JSON.stringify(m.message.content)); } }; s.start = async () => {}; s.active = { submissionId: 'old' };
  await s.submit('被停止的问题', { clientSubmissionId: 'a', shouldSubmit: () => !stopped }); s.records.get('a').ack.catch(() => {});
  await s.submit('下一问', { clientSubmissionId: 'b' }); s.records.get('b').ack.catch(() => {});
  const cancelled = []; s.lifecycle = (type, record, extra, apply) => { cancelled.push([type, record.clientSubmissionId || record.submissionId, extra.withdrawn]); apply?.(); };
  let failed = null; s.records.get('a').ack.catch(e => { failed = e; });
  stopped = true; s.active = null; await s.pump(); await settle();
  assert.equal(written.length, 1); assert.match(written[0], /下一问/);
  // 待发箱只认带 withdrawn 的取消：不带就一直挂着，交接或重连时会把已经停掉的问题补发进来。
  assert.deepEqual(cancelled.filter(x => x[0] === 'submission-cancelled'), [['submission-cancelled', 'a', true]]);
  assert.deepEqual([failed.stopped, failed.notSent], [true, true]);
  for (const r of s.records.values()) clearTimeout(r.timer);
});
test('Codex 终端：粘贴后、回车前停止，不回车并清掉这一行', async t => {
  let f = readyTerminal(t, 'codex'); f.state.stopAfterPaste = true;
  const r = await f.send(); assert.equal(r.stopped, true); assert.equal(r.cleared, true); assert.equal(f.writes.at(-1), '\x15'); assert.ok(!f.writes.includes('\r'));
});
test('Codex：编辑器把正文载进输入框期间停止，清掉载进去的整段', async t => {
  const f = readyTerminal(t, 'codex'); f.sm.tryLoadCodexEditorInput = async () => { f.writes.push('编辑器载入'); f.state.stopped = true; return true; };
  const r = await f.send(); assert.equal(r.stopped, true); assert.equal(r.notSent, true); assert.equal(r.cleared, true);
  assert.deepEqual(f.writes, ['编辑器载入', '\x15']);
});
test('Codex：已经回车、原文不在输入框里时停止，不清行（框里可能是用户刚打的字）', async t => {
  const f = readyTerminal(t, 'codex', { agentTurnStartAckMs: 60 }), write = f.sm.writeToSession;
  f.sm.writeToSession = (id, data) => { write(id, data); if (data === '\r') f.state.stopped = true; };
  const r = await f.send(), enter = f.writes.indexOf('\r');
  assert.ok(enter > 0); assert.equal(r.stopped, true); assert.deepEqual(f.writes.slice(enter + 1), []);
});
