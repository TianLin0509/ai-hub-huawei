'use strict';
// Issue #1155 续：Claude 结构化成员（claude-stream-json）也受小队「每棒时限」管。
// 以前它走另一条等待路径，没有任何时限。现在小队派成员时与终端、卡片成员同一套：到时限仍在干活自动续等，
// 最长到时限的 3 倍；到总上限或静默超宽限交回部分结果；交回后引擎这一轮答完，回答补回卡片。非小队的群聊照旧不设时限。
// 用真实 ClaudeNativeSession + 夹具进程（tests/fixtures/claude-stream.js 的 gated 模式：先出一段内容，等放行文件再给结果）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const delay = require('node:timers/promises').setTimeout;
const { ClaudeNativeSession } = require('../core/claude-native-session');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const gc = require('../core/group-chat-orchestrator');
const claudeFixture = path.join(__dirname, 'fixtures', 'claude-stream.js');

const until = async (check, label = 'condition', ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await delay(20); }
  assert.fail(label + ' did not arrive');
};
const within = (promise, ms) => Promise.race([promise, delay(ms).then(() => '__still_waiting__')]);

function rig(t, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-claude-1155-'));
  const dataDir = path.join(dir, 'data'), config = path.join(dir, 'claude-config'), gates = path.join(dir, 'gates');
  for (const p of [dataDir, config]) fs.mkdirSync(p, { recursive: true });
  const sid = 'claude1';
  const session = { id: sid, kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'structured', channelPrimary: 'structured',
    meetingId: 'room', groupChatMember: true, status: 'idle' };
  const native = new ClaudeNativeSession({ id: sid, cwd: dataDir, meetingId: 'room', executable: process.execPath,
    commandArgs: [claudeFixture, '--fixture=gated'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_HUB_DATA_DIR: dataDir, CLAUDE_HUB_FIXTURE_GATE_DIR: gates } });
  native.on('action-error', () => {});
  session.ccSessionId = native.sessionId;
  const meeting = { id: 'room', groupChat: true, subSessions: [sid], participants: [0], slotSpecs: [{ memberId: 'm1', kind: 'claude' }] };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: () => session, getNativeClaude: () => native, getNativeSession: () => null, getNativeCodex: () => null, getGroupChatReady: () => true,
  });
  const dispatcher = createGroupChatDispatcher({ groupchat: { ...gc, getOrchestrator: () => orch }, getHubDataDir: () => dataDir,
    meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer() {}, transcriptTap: tap, sessionManager: manager, isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {},
    activeMaxExtraMs: 600, ...deps });
  t.after(async () => {
    await native.close().catch(() => {});
    await delay(100);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 子进程还占着 */ }
  });
  // 夹具收到提问后记一行 received.jsonl；写 <uuid>.json 放行，给出最终结果。
  const received = () => { try { return fs.readFileSync(path.join(gates, 'received.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  const release = text => { const row = received().at(-1); fs.writeFileSync(path.join(gates, row.uuid + '.json'), JSON.stringify({ result: text })); };
  const card = () => orch.state.messages.filter(m => m.role === 'assistant' && m.sid === sid).at(-1);
  return { native, dispatcher, meeting, orch, received, release, card, sid };
}

const SQUAD = { squadMember: true, onAutoExtend() {}, onAutoExtendEnd() {} };

test('#1155 Claude 结构化成员：到时限仍在干活自动续等、不问用户；到 3 倍总上限交回部分结果；它答完后回答补回卡片', { timeout: 30000 }, async t => {
  const f = rig(t, { activeMaxExtraMs: 60_000 });   // 一直算「最近有输出」（默认 150 秒宽限），只会到总上限交回
  const ext = [];
  const ended = [];
  const started = Date.now();
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一次长仿真', turnTimeoutMs: 400,
    squadMember: true, onAutoExtend: info => ext.push(info), onAutoExtendEnd: info => ended.push(info) });
  await until(() => f.received().length >= 1, '夹具收到提问');
  await until(() => ext.length === 1, '到时限开始自动续等', 5000);
  assert.equal(ext[0].memberId, 'm1');
  assert.equal(typeof ext[0].handBackNow, 'undefined', '没有按钮句柄');
  const result = await within(turn, 8000);
  assert.notEqual(result, '__still_waiting__', '到总上限一定交回');
  assert.ok(Date.now() - started >= 1100, '等到时限的 3 倍附近');
  const item = result.results.find(r => r.sid === f.sid);
  assert.equal(item.stillRunning, 'cap');
  assert.equal(item.failure?.code, 'response_timeout', '卡片沿用超时码，迟到补回认它');
  await until(() => ended.length === 1, '状态收起', 2000);
  f.release('迟到的完整回答');
  await until(() => f.card()?.status === 'completed' && /迟到的完整回答/.test(String(f.card()?.content || '')), '迟到的回答补回卡片', 8000);
});

test('#1155 Claude 结构化成员：超过时限后长时间没新输出、但仍在跑，静默超宽限交回部分结果', { timeout: 30000 }, async t => {
  const f = rig(t, { activeMaxExtraMs: 300, activeGraceMs: 50 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一次长仿真', turnTimeoutMs: 300, ...SQUAD });
  const result = await within(turn, 8000);
  assert.notEqual(result, '__still_waiting__');
  assert.equal(result.results.find(r => r.sid === f.sid).stillRunning, 'silent');
});

test('#1155 Claude 结构化成员：非小队群聊照旧不设时限', { timeout: 30000 }, async t => {
  const f = rig(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一次长仿真', turnTimeoutMs: 300 });
  await until(() => f.received().length >= 1, '夹具收到提问');
  assert.equal(await within(turn, 1800), '__still_waiting__', '行为与以前一致：不按时限交回');
  f.release('正常答完');
  const result = await within(turn, 8000);
  assert.equal(result.results.find(r => r.sid === f.sid).status, 'completed');
});

// ── 复审 a8328300f ──
const { createClaudeNativeWatcher } = require('../core/claude-native-watcher');
function fakeDriver(runtimeReason = '') {
  const driver = new EventEmitter();
  const record = { submissionId: 'a1', status: 'running', userMessageId: 'u1', accepted: true, started: true };
  Object.assign(driver, { records: new Map([['a1', record]]), active: record, closed: false,
    runtime: { reason: runtimeReason, requests: [], connection: 'connected' }, transcript: () => [] });
  return { driver, record };
}

test('#1155 复审 P1-1①：用户点了停止、在等引擎确认时到点，不抢写「等待回答超时」', { timeout: 5000 }, async () => {
  const { driver, record } = fakeDriver();
  const w = createClaudeNativeWatcher(driver, { sid: 's', label: 'L', submissionId: 'a1', stopConfirmMs: 5000 });
  const waiting = w.wait();
  w.interrupt('', 'user_interrupt');
  w.markTimedOut();
  assert.equal(w.isSettled(), false, '停止进行中：时限让路');
  record.status = 'interrupted';
  driver.emit('lifecycle', { clientSubmissionId: 'a1' });
  const result = await waiting;
  assert.equal(result.status, 'interrupted');
  assert.equal(result.reason, 'user_interrupt');
});

test('#1155 复审 P1-1②：引擎残留的网络错误字样不截胡「等待回答超时」', { timeout: 5000 }, async () => {
  const { driver } = fakeDriver('read ECONNRESET network error');
  const w = createClaudeNativeWatcher(driver, { sid: 's', label: 'L', submissionId: 'a1' });
  const waiting = w.wait();
  w.markTimedOut();
  const result = await waiting;
  assert.equal(result.failure?.code, 'response_timeout');
});

test('#1155 复审 P1-2：交回部分结果后会话关闭，迟到补回的监听立即撤掉；补回时过程块写进卡片', { timeout: 30000 }, async t => {
  const f = rig(t, { activeMaxExtraMs: 100, activeGraceMs: 50 });
  const base = { lifecycle: f.native.listenerCount('lifecycle'), state: f.native.listenerCount('state'), exit: f.native.listenerCount('exit') };
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一次长仿真', turnTimeoutMs: 300, ...SQUAD });
  const result = await within(turn, 5000);
  assert.equal(result.results.find(r => r.sid === f.sid).failure?.code, 'response_timeout');
  await delay(50);
  assert.ok(f.native.listenerCount('lifecycle') > base.lifecycle, '交回后在等迟到的回答');
  await f.native.close();
  assert.equal(f.native.listenerCount('lifecycle'), base.lifecycle, '会话关了就不再等');
  assert.equal(f.native.listenerCount('state'), base.state);
  assert.equal(f.native.listenerCount('exit'), base.exit);
});

test('#1155 复审 P1-2②：迟到补回把完整过程写进卡片的过程记录', { timeout: 30000 }, async t => {
  const f = rig(t, { activeMaxExtraMs: 100, activeGraceMs: 50 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一次长仿真', turnTimeoutMs: 300, ...SQUAD });
  const result = await within(turn, 5000);
  const attemptId = result.results.find(r => r.sid === f.sid).attemptId;
  assert.ok(attemptId);
  f.release('迟到的完整回答');
  await until(() => f.card()?.status === 'completed', '迟到的回答补回卡片', 8000);
  await until(() => /迟到的完整回答/.test(JSON.stringify(f.orch.state.displayMessagesByAttempt?.[attemptId] || [])), '过程记录含补回的回答', 3000);
});

test('#1155 复审 P1-1 Claude 成员：交回部分结果瞬间卡片有已流正文、负责人上下文里有这条；之后补回完整回答', { timeout: 30000 }, async t => {
  const f = rig(t, { activeMaxExtraMs: 60_000 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一次长仿真', turnTimeoutMs: 300, ...SQUAD });
  const result = await within(turn, 8000);
  assert.notEqual(result, '__still_waiting__');
  assert.equal(result.results.find(r => r.sid === f.sid).stillRunning, 'cap');
  assert.match(String(f.card()?.content || ''), /阶段处理中/, '卡片上有已流出的正文');
  assert.equal(f.card().failure?.code, 'response_timeout');
  assert.match(JSON.stringify(f.orch.buildDelta('leader-sid', '验收')), /阶段处理中/, '负责人下一轮看得到');
  f.release('迟到的完整回答');
  await until(() => f.card()?.status === 'completed' && /迟到的完整回答/.test(String(f.card()?.content || '')), '迟到的回答补回卡片', 8000);
});
