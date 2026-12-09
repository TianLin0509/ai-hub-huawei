'use strict';
// 负责人 #739 / #761（真机 YG1RC S8）：群聊 Claude 结构化成员回答中途后台进程被杀。
// 旧：卡片永远停在「结果待核对」（群聊成员不自动核对），重发又落回 submission_unknown。
// 新：旧进程确实不在了才按会话记录下结论——有这条提问 → 「Claude 后台进程退出，打断了这一轮」，没有 → 「消息没有送到成员」，
// 测试接入真实的 ChannelController（core/channel/handoff-controller.js），结构化退出的接线同 core/session-channel-wiring.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const delay = require('node:timers/promises').setTimeout;
const { ClaudeNativeSession } = require('../core/claude-native-session');
const { ChannelController } = require('../core/channel/handoff-controller');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const gc = require('../core/group-chat-orchestrator');
const AnswerCardState = require('../renderer/groupchat-answer-card-state');
const claudeFixture = path.join(__dirname, 'fixtures', 'claude-stream.js');

async function until(check, label = 'condition', ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await delay(20); }
  assert.fail(label + ' did not arrive');
}

function rig(t, { fixture = 'hold', submissionTimeoutMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-claude-kill-'));
  const dataDir = path.join(dir, 'data'), config = path.join(dir, 'claude-config');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(config, { recursive: true });
  const sid = 'claude1';
  const session = { id: sid, kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'structured', channelPrimary: 'structured',
    meetingId: 'room', groupChatMember: true, status: 'idle' };
  const native = new ClaudeNativeSession({ id: sid, cwd: dataDir, meetingId: 'room',
    executable: process.execPath, commandArgs: [claudeFixture, '--fixture=' + fixture],
    ...(submissionTimeoutMs ? { submissionTimeoutMs } : {}),
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_HUB_DATA_DIR: dataDir } });
  session.ccSessionId = native.sessionId;
  let current = native;
  let ptyTakeovers = 0;
  const fakePty = () => ({ channelLaunchSessionId: native.sessionId, pid: 99999, onData() {}, onExit() {}, write() {}, kill() {} });
  const takeOver = async () => { ptyTakeovers += 1; current = fakePty(); session.runtimeBackend = null; session.agentRuntime = 'pty'; return current; };
  const controller = new ChannelController({ dataDir, host: {
    context: id => ({ sessionId: id, get kind() { return session.kind; }, get info() { return session; }, get cwd() { return dir; },
      get handle() { return current; }, get structured() { return session.runtimeBackend === 'claude-stream-json' ? current : null; },
      get pty() { return session.runtimeBackend !== 'claude-stream-json' ? current : null; }, get dataDir() { return dataDir; },
      stopCurrent: async () => { if (current?.close) await current.close(); }, relaunchPty: takeOver, startPty: takeOver,
      relaunchStructured: async () => current, screenText: () => '', waitPtyReady: async () => true, log() {} }),
    setChannel() {}, isTurnActive: () => !!current?.active, currentPid: () => Number(current?.runtime?.childPid || current?.pid) || null,
    isChannelDead: () => current?.runtime?.connection === 'disconnected', persistHandoff() {}, onState() {}, diag() {},
  } });
  controller.register(sid, { kind: 'claude', channel: 'structured', channelPrimary: 'structured', key: 'claude:' + native.sessionId });
  // 结构化进程退出 → 控制器（同 core/session-channel-wiring.js 的接线）。
  let wasConnected = false, exitKey = null;
  const notifyExit = reason => {
    const pid = Number(native.runtime?.childPid || native.pid) || 0;
    const key = pid ? 'pid:' + pid : 'epoch:' + (native.runtime?.epoch ?? 0);
    if (exitKey === key) return;
    exitKey = key;
    controller.onStructuredExit(sid, { reason, dead: true, pid: pid || null }).catch(() => {});
  };
  native.on('state', rt => {
    if (!rt) return;
    if (rt.connection === 'connected') { if (!native.bootstrapping) wasConnected = true; return; }
    if (rt.connection !== 'disconnected' || !wasConnected) return;
    wasConnected = false; notifyExit(rt.reason || '结构化进程断开');
  });
  native.on('exit', () => notifyExit('结构化进程退出'));
  native.on('action-error', () => {});

  const meeting = { id: 'room', groupChat: true, subSessions: [sid], participants: [0], slotSpecs: [{ memberId: 'm1', kind: 'claude' }] };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: () => session, getNativeClaude: () => (session.runtimeBackend === 'claude-stream-json' ? current : null),
    getNativeSession: () => null, getNativeCodex: () => null, getGroupChatReady: () => true,
  });
  const rendered = [];
  const deps = { groupchat: { ...gc, getOrchestrator: () => orch }, getHubDataDir: () => dataDir,
    meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer: (channel, payload) => rendered.push({ channel, payload }), transcriptTap: tap };
  const dispatcher = createGroupChatDispatcher({ ...deps, sessionManager: manager, isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {} });
  const ipc = new Map();
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (key, fn) => ipc.set(key, fn), on() {} }, {
    ...deps, dispatchGroupChatTurn: dispatcher.dispatchGroupChatTurn, settleClaudeUnknownAttempt: dispatcher.settleClaudeUnknownAttempt,
    roomHasCard: dispatcher.roomHasCard, hasPendingMemberRetry: dispatcher.hasPendingMemberRetry,
    getUnsentMemberRetry: dispatcher.getUnsentMemberRetry, withdrawUnsentMemberRetry: dispatcher.withdrawUnsentMemberRetry,
    getActiveWatchers: dispatcher.getActiveWatchers, groupChatWatcher: dispatcher.getGroupChatWatcher(), sessionManager: manager,
  });
  t.after(async () => {
    try { controller.unregister(sid); } catch { /* 已注销 */ }
    await native.close().catch(() => {});
    await delay(100);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 子进程还占着，稍后清 */ }
  });
  // 真实 Claude 收到提问就把这一行写进会话记录（jsonl）；测试按同样格式写，模拟「提问已到、回答没完」。
  const writeHistoryRow = record => {
    const bucket = path.join(config, 'projects', 'bucket');
    fs.mkdirSync(bucket, { recursive: true });
    fs.appendFileSync(path.join(bucket, native.sessionId + '.jsonl'), JSON.stringify({ type: 'user', uuid: record.userMessageId,
      sessionId: native.sessionId, message: { role: 'user', content: record.content } }) + '\n');
  };
  // 卡片读的是这一轮这位成员的群消息（orch.state.messages）。
  const card = () => orch.state.messages.filter(m => m.role === 'assistant' && m.sid === sid).at(-1);
  const resend = (extra = {}) => ipc.get('groupchat:resend-member')({}, { meetingId: meeting.id, sid, turnNum: 1, ...extra });
  return { native, dispatcher, meeting, orch, card, writeHistoryRow, sid, resend, rendered, takeovers: () => ptyTakeovers, session };
}

async function killMidAnswer(f, { historyRow }) {
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '请分析这个问题' });
  await until(() => [...f.native.records.values()].some(r => r.accepted), '提问被引擎受理（回答进行中）');
  const record = [...f.native.records.values()].find(r => r.accepted);
  // 真实成员的会话记录文件早就在（之前的轮次）；「没送到」时只是里面没有这条提问。
  f.writeHistoryRow(historyRow ? record : { userMessageId: 'earlier-turn', content: '更早的一轮' });
  // 控制器重连起来的新进程正常作答（验证重发真能送达）。
  f.native.options.commandArgs = [claudeFixture, '--fixture=normal'];
  f.native.client.proc.kill();
  await pending;
  return record;
}

test('#761 杀进程（提问已写进记录）：控制器独自重连、不踢到终端；卡片落成「后台进程退出」，重发真正送达', async t => {
  const f = rig(t);
  await killMidAnswer(f, { historyRow: true });
  await until(() => f.card()?.failure?.code === 'claude_backend_interrupted', '按记录落成被中断');
  const first = JSON.parse(JSON.stringify(f.card()));
  assert.equal(first.status, 'interrupted');
  assert.equal(first.failure.restartInterrupted, true);
  assert.match(AnswerCardState.failureReasonLabel(first.failure), /后台进程/);
  assert.equal(AnswerCardState.isRestartInterruption(first.failure.code), true);
  await until(() => !f.native.unreconciled && f.native.runtime.connection === 'connected', '控制器换代重连后解锁');
  assert.equal(f.takeovers(), 0, '第一次杀进程不该被踢到终端');
  assert.equal(f.native.records.get(first.attemptId).status, 'unknown', '不把旧任务追认成功');
  const result = await f.resend();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(f.orch.state.pendingPrompts?.['1']?.[f.sid]?.attemptId || f.card().attemptId, first.attemptId, '返回时新一次派发已落盘');
  await until(() => f.card()?.attemptId !== first.attemptId && f.card()?.status === 'completed', '重发送达并拿到回答');
  assert.equal(f.takeovers(), 0);
});

test('#761 杀进程（记录里没有这条提问）：落成「消息没有送到成员」，可重发', async t => {
  const f = rig(t);
  await killMidAnswer(f, { historyRow: false });
  await until(() => f.card()?.failure?.code === 'serve_restart_not_delivered', '按记录落成没送到');
  assert.equal(f.card().status, 'interrupted');
  assert.equal(f.takeovers(), 0);
});

test('#761 进程没死、只是提交确认超时：保持「待核对」，不解锁、不放行重发（不会在同一进程执行两遍）', async t => {
  const f = rig(t, { fixture: 'no-echo', submissionTimeoutMs: 200 });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '请分析这个问题' });
  await until(() => f.card()?.failure?.code === 'submission_unknown', '确认超时落成待核对');
  await pending;
  const pid = f.native.pid;
  await delay(500);
  assert.equal(f.card().failure.code, 'submission_unknown', '进程还活着：不下「后台进程退出」的结论');
  assert.equal(f.native.unreconciled, true, '不解锁');
  assert.equal(f.native.pid, pid, '没有换进程');
  const written = () => [...f.native.records.values()].filter(r => r.writeStarted || r.accepted).length;
  const before = written();
  await f.resend({ force: true });
  await delay(300);
  assert.equal(written(), before, '没有把第二条写进同一个还在跑的进程');
  assert.equal(f.native.unreconciled, true);
  assert.equal(f.takeovers(), 0);
});

test('#761 后台结论与用户重发并发：只核对一次，不报「核对信息已变化」，重发送达；等重连期间卡片写「正在恢复 Claude 后台…」', async t => {
  const f = rig(t);
  // 控制器的重连慢一点（真机首连要几百毫秒），好在等待期间看到恢复提示。
  const reconnect = f.native.reconnect.bind(f.native);
  f.native.reconnect = async (...args) => { await delay(600); return reconnect(...args); };
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '请分析这个问题' });
  await until(() => [...f.native.records.values()].some(r => r.accepted), '回答进行中');
  const record = [...f.native.records.values()].find(r => r.accepted);
  f.writeHistoryRow(record);
  f.native.options.commandArgs = [claudeFixture, '--fixture=normal'];
  f.native.client.proc.kill();
  await pending;
  const reasons = [];
  const update = f.orch.updateAttempt.bind(f.orch);
  f.orch.updateAttempt = (id, patch, ...rest) => { if (patch?.reason) reasons.push(patch.reason); return update(id, patch, ...rest); };
  // 卡片还停在「待核对」时用户就点了重发（与后台结论并发）。
  const message = f.card();
  if (message.failure?.code !== 'submission_unknown') {
    message.status = 'errored';
    message.failure = { code: 'submission_unknown', category: 'reconciliation', retryable: false, confirmableRetry: true, summary: '本条提交待核对' };
  }
  const result = await f.resend();
  assert.equal(result.ok, true, JSON.stringify(result));
  await until(() => f.card()?.status === 'completed' && f.card()?.attemptId !== record.submissionId, '重发送达');
  assert.ok(reasons.includes('claude_backend_recovering'), '等重连期间这一次派发标成「正在恢复 Claude 后台…」');
  assert.equal(AnswerCardState.waitingText('recovering', 'claude_backend_recovering'), '正在恢复 Claude 后台…');
  assert.equal(f.takeovers(), 0);
});

test('#761 P2 有半截正文的「后台进程退出」卡片：标「未完成」，直接露出「重试」', () => {
  const message = { sid: 's1', turnNum: 1, status: 'interrupted', content: '已经说了一半',
    failure: { code: 'claude_backend_interrupted', restartInterrupted: true, summary: 'Claude 后台进程退出，打断了这一轮，可以重新发送' } };
  const view = AnswerCardState.plan({ message, state: { messages: [message] } });
  assert.equal(view.partial, true);
  assert.ok(view.exposed.includes('retryFailed'), JSON.stringify(view.exposed));
  assert.equal(view.statusText, '已中断');
});

test('#783 P1 换代窗口里下结论：控制器已进入新一代、还在启动时核对，记的仍是旧进程那一代，换代完成后能解锁（不白等）', async t => {
  const f = rig(t);
  const Interruption = require('../core/claude-group-interruption');
  await f.native.start();
  // 新一代启动慢一点：_reconnect 先把 epoch 加一（initialRuntime），再 await start()。
  const start = f.native.start.bind(f.native);
  let slow = false;
  f.native.start = async (...args) => { if (slow) await delay(800); return start(...args); };
  await f.native.submit('请分析这个问题', { clientSubmissionId: 'X' });
  await until(() => f.native.records.get('X')?.accepted, '回答进行中');
  f.writeHistoryRow(f.native.records.get('X'));
  f.native.options.commandArgs = [claudeFixture, '--fixture=normal'];
  const oldEpoch = f.native.runtime.epoch;
  slow = true;
  f.native.client.proc.kill();
  await until(() => f.native.runtime.epoch > oldEpoch && f.native.reconnectPending && !f.native.reconnecting
    && f.native.runtime.connection !== 'connected', '进入新一代、正在启动');
  const settled = await Interruption.settleFromRecord(f.native, 'X');
  assert.equal(settled.evidence, 'received');
  const unblocked = await Interruption.unblockForSend(f.native, { connectWaitMs: 4000 });
  assert.deepEqual(unblocked, { ok: true });
  assert.equal(f.native.unreconciled, false);
  assert.equal(f.takeovers(), 0);
});

test('#783 P2 确认超时后迟到的回显把这一轮跑完了：不当成中断，重发仍要确认（不把完成的任务再跑一遍）', async t => {
  const f = rig(t, { fixture: 'no-echo', submissionTimeoutMs: 200 });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '请分析这个问题' });
  await until(() => f.card()?.failure?.code === 'submission_unknown', '确认超时落成待核对');
  await pending;
  const record = [...f.native.records.values()].find(r => r.status === 'unknown');
  f.writeHistoryRow(record);
  // 活着的进程收到迟到的回显并跑完这一轮。
  f.native.message({ type: 'user', uuid: record.userMessageId, session_id: f.native.sessionId, parent_tool_use_id: null, message: { role: 'user', content: record.content } });
  f.native.message({ type: 'assistant', uuid: require('node:crypto').randomUUID(), session_id: f.native.sessionId, message: { id: 'late', content: [{ type: 'text', text: '迟到的回答' }] } });
  f.native.message({ type: 'result', uuid: require('node:crypto').randomUUID(), session_id: f.native.sessionId, subtype: 'success', result: '迟到的回答' });
  assert.equal(record.status, 'completed');
  const Interruption = require('../core/claude-group-interruption');
  assert.deepEqual(await Interruption.settleFromRecord(f.native, record.submissionId), { terminal: 'completed' });
  const result = await f.resend();
  assert.equal(result.reason, 'confirm_unknown_retry', JSON.stringify(result));
  assert.notEqual(f.card().failure?.code, 'claude_backend_interrupted');
});
