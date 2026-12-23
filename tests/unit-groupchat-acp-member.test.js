'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const delay = require('node:timers/promises').setTimeout;
const { AcpSession } = require('../core/acp-session');
const { isAcpCard, isNativeMember, canRetryRoomQueueMessage, ANSWER_RULE } = require('../core/groupchat-native-member');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { transcriptTurnOutcome } = require('../core/codeagent-serve-client');
const answers = require('../core/group-answer-files');
const gc = require('../core/group-chat-orchestrator');

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(3);
  }
  assert.fail('condition did not arrive');
}

function fixture(t, opts = {}, deps = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-card-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sid = 'card1';
  const session = { id: sid, kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle' };
  const meeting = { id: 'room', groupChat: true, subSessions: [sid], participants: [0],
    slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }], ...opts };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const native = new AcpSession({ id: sid, cwd: dataDir, kind: 'codeagent' });
  native.ready = Promise.resolve();
  native.threadId = 'thread';
  native.apply({ type: 'snapshot', thread: { id: native.threadId, status: { type: 'idle' }, turns: [] } });
  const requests = [], events = [];
  native.client = { request(method, params) {
    assert.equal(method, 'session/prompt');
    return new Promise((resolve, reject) => requests.push({ text: params.prompt[0].text, resolve, reject }));
  }, fail(error) { throw error; } };
  native.on('lifecycle', event => tap.emit(event.type, event));
  const { GroupChatOrchestrator } = gc._private;
  let orch = new GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: () => session,
    getNativeSession: () => session.runtimeBackend === 'acp' ? native : null,
    getGroupChatReady: () => true,
  });
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {} },
    sendToRenderer(channel, event) {
      const file = orch.answerFileFor(event.turnNum, sid);
      const message = orch.state.messages.find(m => m.turnNum === event.turnNum && m.sid === sid);
      events.push({ channel, ...event, persisted: message?.status, file: file && fs.existsSync(file.ready)
        ? fs.readFileSync(file.ready, 'utf8') : null });
    },
    ...deps,
  });
  const update = update => native.notification({ method: 'session/update', params: { sessionId: native.threadId, update } });
  const output = (text, messageId) => update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
  return { dataDir, sid, session, native, meeting, requests, events, dispatcher, update, output, manager, tap,
    orch: () => orch, reload(restored = new GroupChatOrchestrator(dataDir, meeting.id)) { orch = restored; } };
}

test('排队只认本条提交编号，上一轮和终端外部提问的终态均被拒收', async t => {
  const f = fixture(t);
  const previous = f.native._send('终端输入', { externalPrompt: true });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await previous;
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '群问题' });
  await until(() => Object.values(f.orch().state.attempts).some(a => a.status === 'queued'));
  const attempt = Object.values(f.orch().state.attempts)[0];
  assert.equal(f.orch().state.groupContextBySid?.[f.sid]?.nativeAnswerRule, undefined);
  const previousTurnId = f.native.active.turnId;
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'acp', turnId: previousTurnId, text: '无身份的答案' });
  assert.equal(f.orch().getAttempt(attempt.attemptId).lastRejectedReason, 'submission_mismatch');
  for (const type of ['turn-error', 'turn-aborted', 'turn-pending']) {
    f.tap.emit(type, { hubSessionId: f.sid, signalSource: 'acp', turnId: previousTurnId, clientSubmissionId: f.native.active.id });
    assert.equal(f.orch().getAttempt(attempt.attemptId).status, 'queued');
  }
  f.output('终端回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await until(() => f.requests.length === 2);
  assert.match(f.requests[1].text, new RegExp(ANSWER_RULE));
  assert.doesNotMatch(f.requests[1].text, /【本轮回答】|〔消息/);
  assert.notEqual(f.orch().getAttempt(attempt.attemptId).providerTurnId, previousTurnId);
  assert.equal(f.orch().getActivePrompt(1, f.sid).status.providerTurnId, f.native.active.turnId);
  assert.equal(f.orch().state.groupContextBySid?.[f.sid]?.nativeAnswerRule, undefined, '落盘绑定也不是送达回执');
  f.output('先去查文件');
  assert.equal(f.orch().state.groupContextBySid[f.sid].nativeAnswerRule, true);
  f.update({ sessionUpdate: 'tool_call', toolCallId: 't1', status: 'completed' });
  f.output('本轮正确答案');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  const result = await pending;
  assert.equal(result.results[0].text, '本轮正确答案');
  const completed = f.events.find(e => e.channel === 'groupchat-partial-update' && e.status === 'completed');
  assert.equal(completed.file, '本轮正确答案');
  assert.notEqual(completed.persisted, 'completed');
  assert.equal(f.orch().state.turns[0].by[f.sid], completed.file);
});

test('同成员有执行中和排队两条时先撤排队，只发一次原生中断并保留迟到文字', async t => {
  const f = fixture(t);
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '执行中的消息' });
  await until(() => f.requests.length === 1);
  f.output('已经输出');
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const activeId = f.native.active.id;
  const queuedId = 'queued-second';
  assert.equal((await f.native.send('排队中的消息', { clientSubmissionId: queuedId })).sendStatus, 'queued');
  let queuedStatus = null;
  f.dispatcher.getActiveWatchersByAttempt().set(queuedId, {
    sid: f.sid, meetingId: f.meeting.id, interruptsNativeTurn: true,
    getAttemptIdentity: () => ({ attemptId: queuedId }), isQueuedNative: () => true,
    isSettled: () => queuedStatus !== null,
    interrupt() {
      assert.equal(f.native.promptQueue.removeUnsent(queuedId), true);
      queuedStatus = 'interrupted';
      return false;
    },
  });
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).getAttemptIdentity().attemptId, queuedId);
  const stop = t.mock.method(f.native, 'interrupt', async () => {
    assert.equal(queuedStatus, 'interrupted');
    assert.equal(f.native.promptQueue.records.length, 0);
    f.output('，中断确认前补出的文字');
  });
  const interrupted = f.dispatcher.interruptMeetingTurn(f.meeting.id);
  assert.deepEqual(interrupted.stoppedAttemptIds, [queuedId, activeId]);
  assert.deepEqual(interrupted.signaled, [f.sid]);
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).getAttemptIdentity().attemptId, activeId);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  const result = (await pending).results[0];
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.text, '已经输出，中断确认前补出的文字');
  assert.equal(fs.readFileSync(f.orch().answerFileFor(1, f.sid).ready, 'utf8'), result.text);
  f.requests[0].resolve({ stopReason: 'cancelled' });
});

test('同成员的退出和文件交接按派发逐条收尾，排队先处理', t => {
  const f = fixture(t);
  const calls = [];
  const registered = f.dispatcher.getActiveWatchersByAttempt();
  function track(id, queued) {
    registered.set(id, {
      sid: f.sid, meetingId: f.meeting.id, isSettled: () => false, isQueuedNative: () => queued,
      withdrawUnsent: () => calls.push('撤回 ' + id),
      markErrored: (_code, details) => { assert.equal(details.promptDelivered, false); calls.push('未发 ' + id); },
      markProcessExit: () => calls.push('退出 ' + id),
      handoff: () => calls.push('交接 ' + id),
      supersede: () => calls.push('让位 ' + id),
    });
  }
  track('active', false);
  track('queued', true);
  assert.equal(f.dispatcher.markProcessExitForSession(f.sid, { exitCode: 1 }), true);
  assert.deepEqual(calls, ['撤回 queued', '未发 queued', '退出 active']);
  calls.length = 0;
  assert.equal(f.dispatcher.handoffMeetingTurn(f.meeting.id), 2);
  assert.deepEqual(calls, ['让位 queued', '交接 active']);
});

test('移除排队消息后显示未发出，停止排队消息也不会中断终端上一轮', async t => {
  const f = fixture(t);
  const external = f.native._send('终端另一条消息', { externalPrompt: true });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await external;
  const interrupt = t.mock.method(f.native, 'interrupt', async () => {});
  const queued = async () => {
    const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '群里的另一个问题' });
    await until(() => f.dispatcher.getActiveWatchers().has(f.sid) && f.native.promptQueue.records.length === 1);
    return { pending, id: f.native.promptQueue.records[0].id };
  };
  const removed = await queued();
  f.native.promptQueue.action(removed.id, 'remove', f.native.runtime.epoch);
  assert.equal((await removed.pending).results[0].failure.code, 'queued_removed');
  const stopped = await queued();
  assert.deepEqual(f.dispatcher.interruptMeetingTurn(f.meeting.id).signaled, []);
  const result = (await stopped.pending).results[0];
  assert.equal(result.status, 'interrupted');
  assert.equal(result.promptDelivered, false);
  assert.equal(interrupt.mock.callCount(), 0);
  assert.equal(f.native.promptQueue.records.length, 0);
  assert.equal(f.orch().state.groupContextBySid?.[f.sid]?.nativeAnswerRule, undefined);
  f.requests[0].resolve({ stopReason: 'end_turn' });
});

test('停止超时后接回群聊，结果不明也能结束等待，无需完成通知', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '停止后核对' });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const { id } = f.native.active;
  f.native.groupRecoveryPending = true;
  f.native.apply({ type: 'disconnect', reason: '停止超时' });
  f.native.apply({ type: 'submission', submission: { ...f.native.runtime.submission, status: 'unknown' } });
  await until(() => f.orch().getAttempt(id).status === 'recovering');
  f.native.active = null;
  f.native.runtime = { ...f.native.runtime, connection: 'connected', turnId: null };
  f.native.groupRecoveryPending = false;
  f.native.emit('group-recovery');
  const result = (await pending).results[0];
  assert.equal(result.failure.code, 'submission_unknown');
  assert.equal(f.dispatcher.getActiveWatchers().has(f.sid), false);
});

test('serve 自动恢复期间保留群聊 watcher，恢复后只收本轮完整回答', async t => {
  const f = fixture(t);
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '断线后继续' });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.output('断流前文字');
  const id = f.native.active.id;
  f.native.groupRecoveryPending = true;
  f.native.apply({ type: 'disconnect', reason: 'serve 已退出' });
  f.native.apply({ type: 'submission', submission: { ...f.native.runtime.submission, status: 'unknown' } });
  await until(() => f.orch().getAttempt(id).status === 'recovering');
  assert.equal(f.dispatcher.markProcessExitForSession(f.sid, { exitCode: 1 }), true);
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).isSettled(), false);
  const turn = f.native.history.get(f.native.active.turnId);
  Object.assign(turn, { status: 'completed', answerText: '重连后补回的完整答复', hubCompletedAt: Date.now() });
  f.native.groupRecoveryPending = false;
  f.native.emit('group-recovery');
  const result = (await pending).results[0];
  assert.equal(result.status, 'completed');
  assert.equal(result.text, '重连后补回的完整答复');
});

for (const outcome of ['completed', 'interrupted', 'not-delivered']) {
  test(`S8 serve 在发送回执前退出，群卡按本提交的记录结算（${outcome}）`, async t => {
    const f = fixture(t);
    const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '发送回执还没收到' });
    await until(() => f.requests.length === 1);
    const { id: attemptId, turnId } = f.native.active;
    f.native.groupRecoveryPending = true;
    f.native.apply({ type: 'disconnect', reason: 'serve 已退出' });
    f.native.apply({ type: 'submission', submission: { ...f.native.runtime.submission, status: 'unknown' } });
    f.native.active.reject(new Error('CodeAgent serve 已退出'));
    await until(() => !!f.dispatcher.getActiveWatchers().get(f.sid));
    assert.equal(f.orch().getAttempt(attemptId).status, 'recovering');
    assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).isSettled(), false);
    f.native.groupRecoveryRecordTurnId = turnId;
    f.native.emit('group-recovery');
    await until(() => f.orch().getAttempt(attemptId).reason === 'native_record_checking');
    const { plan, waitingText } = require('../renderer/groupchat-answer-card-state');
    assert.equal(waitingText('recovering', 'native_record_checking'), '正在核对后台记录');
    const status = outcome === 'completed' ? 'completed' : 'interrupted';
    const code = outcome === 'not-delivered' ? 'serve_restart_not_delivered' : 'serve_restart_interrupted';
    const answerText = status === 'completed' ? '最初提交的真实回答' : '';
    Object.assign(f.native.history.get(turnId), { status, answerText,
      ...(status === 'interrupted' ? { recoveryReason: code, promptDelivered: outcome !== 'not-delivered' } : {}) });
    f.native.groupRecoveryRecordTurnId = null;
    f.native.groupRecoveryPending = false;
    f.native.emit('group-recovery');
    const result = (await pending).results[0];
    assert.equal(result.attemptId, attemptId);
    assert.equal(result.status, status);
    assert.equal(result.text, answerText);
    if (status === 'interrupted') {
      assert.equal(result.failure.code, code);
      assert.equal(result.promptDelivered, outcome !== 'not-delivered');
    } else assert.equal(fs.readFileSync(f.orch().answerFileFor(1, f.sid).ready, 'utf8'), answerText);
    if (outcome === 'not-delivered') {
      const state = f.orch().getState();
      assert.equal(state.lastDeliveredSeq[f.sid], undefined);
      assert.match(f.orch().buildDelta(f.sid, '下一条问题'), /发送回执还没收到/);
      const card = state.messages.find(m => m.attemptId === attemptId && m.role === 'assistant');
      const planned = plan({ message: card, state, failureText: card.failure.summary });
      assert.equal(planned.statusText, '未送达');
      assert.ok(planned.exposed.includes('retryFailed'));
    }
    assert.equal(f.requests.length, 1);
    f.requests[0].resolve({ stopReason: 'cancelled' });
  });
}

test('普通群聊连续三问，各自去向和回答文件完整保留', async t => {
  const f = fixture(t);
  const ask = () => f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '同样的问题' });
  const pending = [ask()];
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  pending.push(ask(), ask());
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).isSettled(), false);
  for (let i = 0; i < 3; i++) {
    await until(() => f.requests.length > i);
    f.output('第 ' + (i + 1) + ' 个回答');
    f.requests[i].resolve({ stopReason: 'end_turn' });
  }
  const completed = await Promise.all(pending);
  assert.deepEqual(completed.map(result => result.superseded), [false, false, false]);
  assert.deepEqual(completed.map(result => result.results[0].text), ['第 1 个回答', '第 2 个回答', '第 3 个回答']);
  for (const result of completed) {
    assert.equal(fs.readFileSync(f.orch().answerFileFor(result.turnNum, f.sid).ready, 'utf8'), result.results[0].text);
  }
});

test('上一轮原生记录仍在核对时，新轮卡片仍收到流式与本轮终态', async t => {
  const f = fixture(t, { scene: 'dev' });
  f.native.groupRecoveryPending = true;
  f.native.groupRecoveryRecordTurnId = 'old-native-turn';
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新一轮问题' });
  await until(() => f.requests.length === 1);
  const { id: attemptId } = f.native.active;
  f.output('本轮可见的流式');
  await until(() => f.events.some(event => event.attemptId === attemptId && event.status === 'streaming'
    && event.text === '本轮可见的流式'));
  assert.notEqual(f.orch().getAttempt(attemptId).status, 'recovering');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await pending).results[0].text, '本轮可见的流式');
});

test('房间队列落盘，重启后保留原选人和正文，由用户重发一次', async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '当前问题' });
  await until(() => f.requests.length === 1);
  const next = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '待发送的原文', clientMessageId: 'renderer-id', recipientSids: [f.sid],
  });
  const queued = f.orch().state.messages.find(m => m.clientMessageId === 'renderer-id');
  assert.equal(queued.roomQueueStatus, 'queued');
  assert.doesNotMatch(f.orch().buildDelta(f.sid, '其他问题'), /待发送的原文/);
  assert.doesNotMatch(fs.readFileSync(f.orch().transcriptPath(), 'utf8'), /待发送的原文/);
  const reloaded = new gc._private.GroupChatOrchestrator(f.dataDir, f.meeting.id);
  assert.equal(reloaded.roomQueueMessage(queued.id).roomQueueStatus, 'restart_unsent');
  assert.deepEqual(reloaded.roomQueueMessage(queued.id).roomQueueRecipients, [f.sid]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.dispatcher.interruptMeetingTurn(f.meeting.id).ok, true);
  f.requests[0].resolve({ stopReason: 'cancelled' });
  await first;
  assert.equal((await next).status, 'cancelled');
  assert.equal(f.requests.length, 1);
  assert.equal(f.orch().roomQueueMessage(queued.id).roomQueueStatus, 'cancelled');
  f.reload(reloaded);
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { retryRoomMessageId: queued.id });
  const duplicate = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { retryRoomMessageId: queued.id });
  assert.equal(duplicate.status, 'error');
  await until(() => f.requests.length === 2);
  assert.match(f.requests[1].text, /待发送的原文/);
  f.output('重发后答复');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  assert.equal((await retry).results[0].text, '重发后答复');
});

test('S7 Hub 重启中断旧轮并提供单成员重发，新消息不会被堵住', async t => {
  let wake;
  const f = fixture(t, {}, { prepareTurnTargets: (...args) => wake.prepareTurn(...args), loadSessionMeta: () => f.session });
  let online = false, wakes = 0;
  const { createTierMemberWake } = require('../main/groupchat/tier-member-wake');
  wake = createTierMemberWake({ isEnabled: () => false, getSession: () => f.manager.getSession(),
    loadMeta: () => ({ ...f.session, suspendReason: 'shutdown-cancelled' }), logger: { log() {} },
    resumeSession: async meta => { assert.equal(meta.hubId, f.sid); wakes++; online = true; return true; },
  });
  const roomId = f.meeting.id;
  f.session.meetingId = roomId;
  const begun = f.orch().beginTurn('重启之前已经提交的问题');
  const old = f.orch().recordTurnPrompt(1, f.sid, '重启之前已经提交的问题', { runId: begun.runId, kind: 'codeagent' });
  const entry = answers.entryFor({ dataDir: f.dataDir, meetingId: roomId, turnNum: 1, memberId: 'm1', answerId: begun.runId });
  f.orch().registerAnswerFile(1, f.sid, { ...entry, writer: 'hub', attemptId: old.attemptId });
  f.orch().updateAttempt(old.attemptId, { status: 'accepted', nativeOnly: true, providerTurnId: 'before-restart' });
  f.reload();
  f.manager.getSession = () => online ? f.session : null;
  await f.dispatcher.recoverPendingAttempts({ meetingId: roomId });
  assert.equal(f.orch().state.currentMode, 'idle');
  const oldCard = () => f.orch().state.messages.find(m => m.role === 'assistant' && m.turnNum === 1);
  assert.equal(oldCard()?.status, 'interrupted');
  assert.equal(oldCard().failure.code, 'hub_restart_interrupted');
  assert.match(oldCard().failure.summary, /Hub 重启打断了这一轮/);
  const card = require('../renderer/groupchat-answer-card-state').plan({
    message: oldCard(), failureText: oldCard().failure.summary, state: f.orch().getState(),
  });
  assert.ok(card.exposed.includes('retryFailed'));
  assert.ok(!card.exposed.includes('openReview'));
  assert.equal(f.orch().getAttempt(old.attemptId).promptDelivered, null);
  assert.equal(f.orch().state.lastDeliveredSeq[f.sid], undefined);
  assert.equal(f.requests.length, 0);

  const next = f.dispatcher.dispatchGroupChatTurn(roomId, { userInput: '重启后的新问题', clientMessageId: 'after-restart', recipientSids: [f.sid] });
  assert.equal(f.orch().state.messages.find(m => m.clientMessageId === 'after-restart').roomQueueStatus, 'queued');
  await until(() => f.requests.length === 1);
  assert.equal(wakes, 1, '高配档也会唤醒重启前还在答的选中成员');
  assert.equal(f.orch().state.messages.find(m => m.clientMessageId === 'after-restart').turnNum, 2);
  f.output('新一轮的回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await next).results[0].text, '新一轮的回答');

  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager,
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir, ...f.dispatcher,
  });
  const retried = await handlers['groupchat:resend-member']({}, { meetingId: roomId, sid: f.sid, turnNum: 1 });
  assert.equal(retried.ok, true);
  await until(() => f.requests.length === 2);
  assert.match(f.requests[1].text, /重启之前已经提交的问题/);
  assert.notEqual(f.native.active.id, old.attemptId);
  f.output('点击重试后拿到旧问题的回答');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  await until(() => oldCard().status === 'completed');
  assert.equal(oldCard().content, '点击重试后拿到旧问题的回答');
  assert.equal(f.orch().state.turns[1].by[f.sid], '新一轮的回答');
});

test('S7 高配档的重启唤醒只触及选中的卡片，手动休眠成员继续休眠', async () => {
  const { createTierMemberWake } = require('../main/groupchat/tier-member-wake');
  const members = ['previous', 'manual', 'other'];
  const resumed = [];
  const wake = createTierMemberWake({ getSession: () => null, logger: { log() {} },
    loadMeta: sid => ({ runtimeBackend: 'acp', codeagentRunMode: 'serve', suspendReason: sid === 'manual' ? 'user-close' : '' }),
    resumeSession: async meta => { resumed.push(meta.hubId); return true; },
  });
  const meeting = { id: 'r', groupChat: true, subSessions: members, participants: [0, 1, 2] };
  await wake.prepareTurn(meeting, { userInput: '重启后的新问题', restartCardSids: members, recipientSids: ['previous', 'manual'] });
  assert.deepEqual(resumed, ['previous']);
});

for (const origin of ['Hub 历史已完成', 'CodeAgent 最后回答已落盘']) {
  test(`S7 成员未唤醒也按 clientId 补回原回答（${origin}）`, async t => {
    let meta;
    const f = fixture(t, {}, { loadSessionMeta: () => meta });
    const roomId = f.meeting.id;
    const sessionId = 's7_native_session';
    const cwd = f.dataDir;
    const configDir = path.join(f.dataDir, 'serve-config');
    meta = { kind: 'codeagent', cwd, acpSid: sessionId, codeagentConfigDir: configDir };
    const userInput = '重新启动前最后一问';
    const { turnNum, runId } = f.orch().beginTurn(userInput);
    const { attemptId } = f.orch().recordTurnPrompt(turnNum, f.sid, userInput, { runId, kind: 'codeagent' });
    const entry = answers.entryFor({ dataDir: f.dataDir, meetingId: roomId, turnNum, memberId: 'm1', answerId: runId });
    f.orch().registerAnswerFile(turnNum, f.sid, { ...entry, writer: 'hub', attemptId });
    const nativeTurnId = 'original-native-turn';
    f.orch().updateAttempt(attemptId, { nativeOnly: true, status: 'accepted', providerTurnId: nativeTurnId });
    const storeDir = path.join(f.dataDir, 'acp-history');
    const archive = new AcpSession({ id: f.sid, kind: 'codeagent', profileId: 'codeagent-serve', cwd, storeDir });
    archive.threadId = sessionId;
    const exactUserId = 's7-exact-user-uuid';
    const expected = '重启前该提交的正确答复';
    const hubCompleted = origin === 'Hub 历史已完成';
    const hubStartedAt = Date.now();
    const user = (clientId, id) => ({ type: 'userMessage', clientId, id, content: [{ type: 'text', text: userInput }] });
    const wrong = { id: 'another-native-turn', status: 'completed', answerText: '其他同文消息的回答', items: [user('another-submit', 'u0')] };
    archive.history.set(wrong.id, wrong);
    archive.history.set(nativeTurnId, { id: nativeTurnId, status: hubCompleted ? 'completed' : 'inProgress',
      requireTranscriptIdentity: true, transcriptBase: 0, hubStartedAt, userMessageIds: [exactUserId],
      ...(hubCompleted ? { answerText: expected } : {}), items: [user(attemptId, 'u1')] });
    archive.persist();
    archive.historyStore().close();
    if (!hubCompleted) {
      const folder = path.join(configDir, 'projects', require('../core/codeagent-transcript-dirs').projectSlugOf(fs.realpathSync.native(cwd)));
      fs.mkdirSync(folder, { recursive: true });
      const timestamp = new Date().toISOString();
      fs.writeFileSync(path.join(folder, sessionId + '.jsonl'), [
        { type: 'user', uuid: exactUserId, timestamp, message: { content: userInput } },
        { type: 'assistant', uuid: 's7-answer', timestamp, message: { content: [{ type: 'text', text: expected }], stop_reason: 'end_turn' } },
        { type: 'user', uuid: 's7-other-uuid', timestamp, message: { content: userInput } },
        { type: 'assistant', uuid: 's7-other-answer', timestamp, message: { content: '另一条提问的回答', stop_reason: 'end_turn' } },
      ].map(row => JSON.stringify(row)).join('\n'), 'utf8');
    }
    f.reload();
    f.manager.getSession = () => null;
    f.manager.getNativeSession = () => { throw new Error('历史查询不能启动成员'); };
    const recovered = await f.dispatcher.recoverPendingAttempts({ meetingId: roomId });
    assert.deepEqual(recovered.errors, []);
    assert.equal(recovered.recovered, 1);
    assert.equal(f.orch().state.currentMode, 'idle');
    const original = f.orch().getAttempt(attemptId);
    assert.equal(original.status, 'completed');
    assert.equal(original.providerTurnId, nativeTurnId);
    assert.equal(original.promptDelivered, true);
    assert.equal(f.orch().state.turns[0].by[f.sid], expected);
    assert.equal(fs.readFileSync(entry.ready, 'utf8'), expected);
    assert.equal(f.requests.length, 0);
  });
}

for (const scenario of ['already-completed', 'offline-held', 'held-on-bind']) test(`重启休眠卡片恢复凭证（${scenario}）`, async t => {
  let meta;
  const f = fixture(t, {}, { loadSessionMeta: () => meta });
  f.session.meetingId = f.meeting.id;
  const { turnNum, runId } = f.orch().beginTurn('休眠前已经提交或排队的问题');
  const attempt = f.orch().recordTurnPrompt(turnNum, f.sid, '休眠前已经提交或排队的问题', { runId, kind: 'codeagent' });
  f.orch().updateAttempt(attempt.attemptId, { nativeOnly: true, status: scenario === 'already-completed' ? 'accepted' : 'queued' });
  let archive;
  if (scenario === 'offline-held') {
    const storeDir = path.join(f.dataDir, 'acp-history');
    meta = { kind: 'codeagent', cwd: f.dataDir, acpSid: 'thread' };
    archive = new AcpSession({ id: f.sid, kind: 'codeagent', cwd: f.dataDir, profileId: 'codeagent-serve', storeDir });
    archive.threadId = 'thread';
    archive.promptQueue.restore([{ id: attempt.attemptId, text: '休眠前已经提交或排队的问题' }, { id: 'another-held', text: '另一条' }]);
    archive.persist();
    archive.historyStore().close();
    archive._historyStore = null;
  }
  f.reload();
  f.manager.getSession = () => null;
  await f.dispatcher.recoverPendingAttempts();
  if (archive) {
    archive.loadHistory();
    assert.deepEqual(archive.promptQueue.records.map(r => r.id), ['another-held']);
    archive.historyStore().close();
  } else {
    assert.equal(f.orch().getAttempt(attempt.attemptId).failure.code, 'hub_restart_interrupted');
    if (scenario === 'already-completed') {
      f.native.history.set('after-bound', { id: 'after-bound', status: 'completed', answerText: '唤醒后查回的原回答',
        items: [{ type: 'userMessage', clientId: attempt.attemptId }] });
    } else {
      f.native.promptQueue.restore([{ id: attempt.attemptId, text: '原待发内容' }, { id: 'another-held', text: '另一条' }]);
    }
    f.manager.getSession = () => f.session;
    f.manager.emit('native-groupchat-bound', f.sid);
    await until(() => f.orch().getAttempt(attempt.attemptId).failure?.code !== 'hub_restart_interrupted');
  }
  const settled = f.orch().getAttempt(attempt.attemptId);
  if (scenario === 'already-completed') {
    assert.equal(settled.status, 'completed');
    assert.equal(f.orch().state.turns[0].by[f.sid], '唤醒后查回的原回答');
  } else {
    assert.equal(settled.status, 'failed');
    assert.equal(settled.failure.code, 'restart_queued_not_sent');
    assert.equal(settled.promptDelivered, false);
    if (!archive) assert.deepEqual(f.native.promptQueue.records.map(r => r.id), ['another-held']);
  }
  assert.equal(f.requests.length, 0);
});

test('S16 同文连发的第二张卡先排队，派发后获得自己的轮号和回答', async t => {
  const f = fixture(t);
  const send = clientMessageId => f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '这是同一句话', clientMessageId });
  const first = send('same-one');
  await until(() => f.requests.length === 1);
  const second = send('same-two');
  const userCards = () => f.orch().getState().messages.filter(m => m.role === 'user' && m.content === '这是同一句话');
  const oldProbeSnapshot = userCards().map(m => m.turnNum);
  assert.deepEqual(oldProbeSnapshot, [1, undefined], '数到两张卡时冻结轮号会产生一次假丢话');
  assert.equal(userCards()[1].roomQueueStatus, 'queued');
  assert.equal(f.requests.length, 1);
  f.output('同文第一条的回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await until(() => f.requests.length === 2);
  assert.deepEqual(userCards().map(m => [m.clientMessageId, m.turnNum]), [['same-one', 1], ['same-two', 2]]);
  f.output('同文第二条的回答');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  const replies = (await Promise.all([first, second])).map(r => r.results[0]);
  assert.notEqual(replies[0].attemptId, replies[1].attemptId);
  assert.deepEqual(replies.map(r => r.text), ['同文第一条的回答', '同文第二条的回答']);
});

test('S18 停止或重启后的两条未发消息按原卡片显式重发', async t => {
  for (const mode of ['stop', 'restart']) await t.test(mode, async sub => {
    const f = fixture(sub);
    const roomId = f.meeting.id;
    const send = userInput => f.dispatcher.dispatchGroupChatTurn(roomId, { userInput, recipientSids: [f.sid] });
    const expected = mode === 'stop' ? 'cancelled' : 'restart_unsent';
    if (mode === 'stop') {
      const active = send('尚未答完的第一条');
      await until(() => f.requests.length === 1);
      f.native.acknowledge();
      await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
      const queued = [send('排队第二条'), send('排队第三条')];
      sub.mock.method(f.native, 'interrupt', async () => f.requests[0].resolve({ stopReason: 'cancelled' }));
      assert.equal(f.dispatcher.interruptMeetingTurn(roomId).ok, true);
      assert.equal((await active).results[0].status, 'interrupted');
      assert.deepEqual((await Promise.all(queued)).map(r => r.status), ['cancelled', 'cancelled']);
      assert.equal(f.requests.length, 1);
    } else {
      f.orch().beginTurn('尚未答完的第一条');
      for (const userInput of ['排队第二条', '排队第三条']) f.orch().queueRoomMessage({ userInput, recipientSids: [f.sid] });
      f.reload();
      assert.equal(f.requests.length, 0);
      assert.equal(f.orch().state.currentMode, 'idle');
    }
    const rows = f.orch().state.messages.filter(m => m.roomQueueStatus);
    assert.deepEqual(rows.map(m => [m.roomQueueStatus, m.turnNum]), [[expected, undefined], [expected, undefined]]);
    assert.ok(rows.every(m => canRetryRoomQueueMessage(m) && /未发出/.test(m.roomQueueReason)));
    for (const [i, row] of rows.entries()) {
      const requestIndex = f.requests.length;
      const retry = f.dispatcher.dispatchGroupChatTurn(roomId, { retryRoomMessageId: row.id });
      const duplicate = await f.dispatcher.dispatchGroupChatTurn(roomId, { retryRoomMessageId: row.id });
      assert.equal(duplicate.status, 'error');
      await until(() => f.requests.length === requestIndex + 1);
      assert.match(f.requests[requestIndex].text, new RegExp(row.content));
      f.output(`单独重发后回答 ${i + 2}`);
      f.requests[requestIndex].resolve({ stopReason: 'end_turn' });
      assert.equal((await retry).results[0].text, `单独重发后回答 ${i + 2}`);
    }
    assert.equal(f.orch().state.messages.filter(m => m.roomQueueStatus).length, 0);
  });
});

test('S18 停止还未结算时重发取消卡，旧任务不能接手重发', async t => {
  const f = fixture(t);
  const roomId = f.meeting.id;
  const send = userInput => f.dispatcher.dispatchGroupChatTurn(roomId, { userInput });
  const first = send('正在回答的消息');
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const queued = send('待撤销的旧派发');
  const row = f.orch().state.messages.find(m => m.roomQueueStatus === 'queued');
  let finishStop;
  const stopPending = new Promise(resolve => { finishStop = resolve; });
  t.mock.method(f.native, 'interrupt', async () => {
    await stopPending;
    f.requests[0].resolve({ stopReason: 'cancelled' });
  });
  f.dispatcher.interruptMeetingTurn(roomId);
  assert.equal(row.roomQueueStatus, 'cancelled');
  const retry = f.dispatcher.dispatchGroupChatTurn(roomId, { retryRoomMessageId: row.id });
  finishStop();
  await first;
  await until(() => f.requests.length === 2);
  f.output('用户明确重发的结果');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  assert.equal((await queued).status, 'cancelled');
  assert.equal((await retry).results[0].text, '用户明确重发的结果');
  assert.equal(f.requests.length, 2);
});

test('S18 停止唤醒阶段的旧派发，不把同卡片的手动重发标为未发出', async t => {
  let releaseWake;
  const waking = new Promise(resolve => { releaseWake = resolve; });
  let readinessChecks = 0;
  const f = fixture(t, {}, { prepareTurnTargets: () => ++readinessChecks === 1 ? waking : null });
  const roomId = f.meeting.id;
  const old = f.dispatcher.dispatchGroupChatTurn(roomId, { userInput: '原消息仍在等唤醒' });
  await until(() => readinessChecks === 1);
  const row = f.orch().state.messages.find(m => m.roomQueueStatus === 'queued');
  f.dispatcher.interruptMeetingTurn(roomId);
  const retry = f.dispatcher.dispatchGroupChatTurn(roomId, { retryRoomMessageId: row.id });
  releaseWake({ interrupted: true });
  assert.equal((await old).status, 'cancelled');
  await until(() => f.requests.length === 1);
  f.output('手动重发后已回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await retry).results[0].text, '手动重发后已回答');
});

test('给失败成员重试时，同轮还在回答的终端成员正常交卷', async t => {
  const f = fixture(t);
  const terminal = { id: 'terminal', kind: 'claude', status: 'idle' };
  f.meeting.subSessions.push(terminal.id);
  f.meeting.slotSpecs.push({ memberId: 'm2', kind: terminal.kind });
  f.meeting.participants.push(1);
  f.manager.getSession = sid => sid === terminal.id ? terminal : f.session;
  f.manager.getNativeSession = sid => sid === f.sid ? f.native : null;
  f.manager.getSessionBuffer = () => '';
  const watcher = require('../core/group-chat-watcher');
  const send = watcher.sendToPty;
  t.mock.method(watcher, 'sendToPty', (sid, ...args) => sid === terminal.id
    ? Promise.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' }) : send(sid, ...args));
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '两家分别回答' });
  await until(() => f.requests.length === 1);
  f.requests[0].reject(new Error('fetch failed'));
  await until(() => f.dispatcher.getActiveWatchers().has(terminal.id));
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '两家分别回答', reuseTurnNum: 1, appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry',
  });
  await until(() => f.requests.length === 2);
  assert.equal(f.dispatcher.getActiveWatchers().get(terminal.id).isSettled(), false);
  assert.equal(f.orch().state.currentMode, 'group');
  f.tap.emit('turn-complete', { hubSessionId: terminal.id, signalSource: 'stop_hook', text: '终端回答', completedAt: Date.now() });
  const firstResult = await first;
  assert.equal(firstResult.results.find(r => r.sid === terminal.id).text, '终端回答');
  await until(() => f.requests.length === 2);
  f.output('卡片重试的回答');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  await retry;
  assert.equal(f.orch().state.turns[0].by[terminal.id], '终端回答');
  assert.equal(f.orch().state.turns[0].by[f.sid], '卡片重试的回答');
});

test('忙碌成员显示等空闲后重发，跨入口连点仍只送一次', async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '这个问题' });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager,
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir,
    ...f.dispatcher,
  });
  const args = { meetingId: f.meeting.id, sid: f.sid, turnNum: 1 };
  const retry = handlers['groupchat-resend-participant']({}, args);
  const state = f.orch().getState();
  const { plan } = require('../renderer/groupchat-answer-card-state');
  assert.equal(plan({ message: { sid: f.sid, turnNum: 1 }, state }).statusText, '等该成员空闲后重发');
  assert.deepEqual(await handlers['groupchat:resend-member']({}, args), { ok: true, reason: 'retry_already_queued' });
  const duplicate = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '这个问题', reuseTurnNum: 1, appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry',
  });
  assert.equal(duplicate.status, 'already_queued');
  assert.equal(f.requests.length, 1);
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).isSettled(), false);
  f.output('先完成的答案');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await first).results[0].text, '先完成的答案');
  await until(() => f.requests.length === 2);
  f.output('重答的答案');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  assert.equal((await retry).participant.text, '重答的答案');
  assert.equal(f.orch().state.turns[0].by[f.sid], '重答的答案');
  assert.equal(f.orch().getState().queuedMemberRetries, undefined);
  assert.equal(f.requests.length, 2);
});

function failedQuestion(f, text, { unknown = false, notDelivered = false } = {}) {
  const { turnNum, runId } = f.orch().beginTurn(text);
  const { attemptId } = f.orch().recordTurnPrompt(turnNum, f.sid, text, { runId, kind: f.session.kind });
  const providerTurnId = `original-${turnNum}`;
  const entry = answers.entryFor({ dataDir: f.dataDir, meetingId: f.meeting.id, turnNum, memberId: 'm1', answerId: runId });
  if (answers.enabled(f.meeting)) f.orch().registerAnswerFile(turnNum, f.sid, { ...entry, writer: 'hub', attemptId });
  f.orch().updateAttempt(attemptId, { nativeOnly: true, providerTurnId });
  const failure = unknown ? { code: 'submission_unknown', confirmableRetry: true }
    : { code: notDelivered ? 'serve_restart_not_delivered' : 'network_interrupted' };
  f.orch().completeTurn(turnNum, text, [{ sid: f.sid, status: 'errored', text: '', attemptId, runId, providerTurnId, failure,
    ...(notDelivered ? { promptDelivered: false } : {}) }],
    { [f.sid]: { memberId: 'm1' } }, {}, { runId });
  return { turnNum, attemptId, providerTurnId, runId, entry };
}

test('同一成员两张失败卡各自排队，同轮跨入口去重', async t => {
  const f = fixture(t);
  failedQuestion(f, '历史第一轮');
  failedQuestion(f, '历史第二轮');
  const busy = f.native.send('别的工作先运行');
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await busy;
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager,
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir, ...f.dispatcher,
  });
  const args = { meetingId: f.meeting.id, sid: f.sid };
  assert.equal((await handlers['groupchat:resend-member']({}, { ...args, turnNum: 1 })).turnNum, 1);
  assert.equal((await handlers['groupchat:resend-member']({}, { ...args, turnNum: 2 })).turnNum, 2);
  assert.deepEqual(await handlers['groupchat-resend-participant']({}, { ...args, turnNum: 2 }), { ok: true, reason: 'retry_already_queued' });
  const { plan } = require('../renderer/groupchat-answer-card-state');
  const state = f.orch().getState();
  for (const turnNum of [1, 2]) assert.equal(plan({ message: { sid: f.sid, turnNum }, state }).statusText, '等该成员空闲后重发');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  for (const n of [1, 2]) {
    await until(() => f.requests.length === n + 1);
    assert.match(f.requests[n].text, n === 1 ? /历史第一轮/ : /历史第二轮/);
    f.output(`第 ${n} 轮的重答`);
    f.requests[n].resolve({ stopReason: 'end_turn' });
  }
  await until(() => f.orch().state.turns.find(turn => turn.n === 2).by[f.sid] === '第 2 轮的重答');
  assert.deepEqual(f.orch().state.turns.map(turn => turn.by[f.sid]), ['第 1 轮的重答', '第 2 轮的重答']);
});

test('迟到答案取消本轮已排队的确认重发，其他轮的重发照常发送', async t => {
  const f = fixture(t);
  const first = failedQuestion(f, '原先待核对的问题', { unknown: true });
  failedQuestion(f, '另一轮明确失败');
  const busy = f.native.send('成员还在忙');
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await busy;
  const retry = (turnNum, userInput) => f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput, reuseTurnNum: turnNum, appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry',
  });
  const same = retry(1, '原先待核对的问题');
  const other = retry(2, '另一轮明确失败');
  f.tap.emit('turn-complete', { signalSource: 'acp', hubSessionId: f.sid, turnId: first.providerTurnId,
    clientSubmissionId: first.attemptId, answerText: '原提交已补回的正文' });
  await until(() => f.orch().state.turns.find(turn => turn.n === 1).by[f.sid] === '原提交已补回的正文');
  assert.equal(f.dispatcher.hasPendingMemberRetry(f.meeting.id, f.sid, 1), false);
  assert.equal(f.dispatcher.hasPendingMemberRetry(f.meeting.id, f.sid, 2), true);
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await until(() => f.requests.length === 2);
  assert.match(f.requests[1].text, /另一轮明确失败/);
  f.output('另一轮重发后的正文');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  assert.equal((await same).status, 'recovered');
  assert.equal((await other).results[0].text, '另一轮重发后的正文');
  assert.equal(fs.readFileSync(first.entry.ready, 'utf8'), '原提交已补回的正文');
  assert.equal(f.orch().state.turns.find(turn => turn.n === 1).by[f.sid], '原提交已补回的正文');
});

for (const answerSource of [undefined, 'transcript']) test(`原提交补答撤下原生待发重试且保留原答（${answerSource || '回答文件'}）`, async t => {
  const f = fixture(t, { answerSource });
  const original = failedQuestion(f, '原生队列待重试', { unknown: true });
  const send = f.native.send.bind(f.native);
  t.mock.method(f.native, 'send', async (text, opts) => {
    const external = f.native._send('并发的终端输入', { externalPrompt: true });
    await until(() => f.requests.length === 1);
    f.native.acknowledge();
    await external;
    return send(text, opts);
  });
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '原生队列待重试', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  await until(() => f.dispatcher.getActiveWatchers().get(f.sid)?.isQueuedNative());
  const replacement = f.native.promptQueue.records[0].id;
  if (!answerSource) assert.equal(f.orch().answerFileFor(1, f.sid).attemptId, replacement);
  f.tap.emit('turn-complete', { signalSource: 'acp', hubSessionId: f.sid, turnId: original.providerTurnId,
    clientSubmissionId: original.attemptId, text: '恢复的旧答案', answerText: '恢复的旧答案' });
  assert.equal((await retry).status, 'recovered');
  assert.equal(f.native.promptQueue.records.length, 0);
  assert.equal(f.orch().getAttempt(replacement).promptDelivered, false);
  if (!answerSource) assert.equal(f.orch().answerFileFor(1, f.sid).attemptId, original.attemptId);
  assert.equal(f.orch().state.turns[0].by[f.sid], '恢复的旧答案');
  assert.equal(f.orch().state.turns[0].byStatus[f.sid], 'completed');
  assert.equal(f.orch().state.messages.find(m => m.role === 'assistant' && m.turnNum === 1).attemptId, original.attemptId);
  assert.ok(f.events.some(e => e.notice === '原消息的回答已补回，已取消重发'));
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 1);
});

test('重试已经写到原生引擎时，迟到旧答案不覆盖新提交', async t => {
  const f = fixture(t);
  const original = failedQuestion(f, '已经送往原生的重试', { unknown: true });
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '已经送往原生的重试', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  await until(() => f.requests.length === 1);
  f.tap.emit('turn-complete', { signalSource: 'acp', hubSessionId: f.sid, turnId: original.providerTurnId,
    clientSubmissionId: original.attemptId, answerText: '不能覆盖的旧答复' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.orch().answerFileFor(1, f.sid).attemptId, f.native.active.id);
  f.output('已发重试的正式答复');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await retry).results[0].text, '已发重试的正式答复');
  assert.equal(f.orch().state.turns[0].by[f.sid], '已发重试的正式答复');
});

test('确认重试已准备但仍在等原生连接时，迟到补答后不写出', async t => {
  const f = fixture(t);
  const original = failedQuestion(f, '在等原生连接的重试', { unknown: true });
  let ready;
  const start = new Promise(resolve => { ready = resolve; });
  t.mock.method(f.native, 'start', () => start);
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '在等原生连接的重试', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  await until(() => f.orch().answerFileFor(1, f.sid).attemptId !== original.attemptId);
  assert.equal(f.requests.length, 0);
  f.tap.emit('turn-complete', { signalSource: 'acp', hubSessionId: f.sid, turnId: original.providerTurnId,
    clientSubmissionId: original.attemptId, answerText: '连接就绪前补回' });
  await until(() => f.orch().state.turns[0].by[f.sid] === '连接就绪前补回');
  ready();
  assert.equal((await retry).status, 'recovered');
  assert.equal(f.requests.length, 0);
});

test('手动提取补齐待核对的回答文件后清除核对提醒', t => {
  const f = fixture(t);
  const { turnNum, attemptId, runId } = failedQuestion(f, '待核对的问题', { unknown: true });
  f.orch().patchTurnResult(turnNum, f.sid, { attemptId, runId, text: '手动提取的正文', status: 'manual_extracted' });
  const message = f.orch().state.messages.find(m => m.role === 'assistant' && m.turnNum === turnNum);
  const card = require('../renderer/groupchat-answer-card-state').plan({ message, state: f.orch().getState() });
  assert.equal(message.content, '手动提取的正文');
  assert.equal(message.statusReason, undefined);
  assert.equal(card.statusText, '');
  assert.equal(card.exposed.includes('openReview'), false);
});

for (const answerSource of [undefined, 'transcript']) test(`提取救回未送达的原生回答后只推进原轮游标（${answerSource || '回答文件'}）`, async t => {
  const f = fixture(t, { answerSource });
  const orch = f.orch();
  orch.buildFirstDelta(f.sid, '', '首轮群规');
  const original = failedQuestion(f, '后来救回的原问题', { notDelivered: true });
  const first = orch.state.messages.find(row => row.role === 'user' && row.turnNum === original.turnNum);
  failedQuestion(f, '还没送达的更新问题', { notDelivered: true });
  f.native.history.set(original.providerTurnId, { id: original.providerTurnId, status: 'completed', promptDelivered: true,
    answerText: '按提交身份补回的原答', items: [{ type: 'userMessage', clientId: original.attemptId }] });
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager, sendToRenderer() {},
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir, ...f.dispatcher,
  });
  assert.equal(orch.state.lastDeliveredSeq[f.sid], undefined);
  const result = await handlers['groupchat-manual-extract']({}, { meetingId: f.meeting.id, sid: f.sid, turnNum: 1, answerFileFallback: 'transcript' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(orch.state.lastDeliveredSeq[f.sid], first.seq);
  assert.equal(orch.getAttempt(original.attemptId).promptDelivered, true);
  const next = orch.buildFirstDelta(f.sid, '第三问', '首轮群规');
  assert.doesNotMatch(next, /后来救回的原问题|首轮群规/);
  assert.match(next, /还没送达的更新问题/);
});

for (const staged of [false, true]) test(`手动提取同轮会撤掉未发重试（${staged ? '已进原生待发箱' : '成员忙碌中排队'}）`, async t => {
  const f = fixture(t);
  const original = failedQuestion(f, '要自己提取的老问题');
  f.native.history.set(original.providerTurnId, { id: original.providerTurnId, status: 'completed',
    answerText: '用户提取的原回答', items: [{ type: 'userMessage', clientId: original.attemptId }] });
  const occupy = async () => {
    const external = f.native._send('成员正在回答另一条问题', { externalPrompt: true });
    await until(() => f.requests.length === 1);
    f.native.acknowledge();
    await external;
  };
  if (staged) {
    const send = f.native.send.bind(f.native);
    t.mock.method(f.native, 'send', async (text, opts) => { await occupy(); return send(text, opts); });
  } else await occupy();
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '要自己提取的老问题', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  if (staged) await until(() => f.dispatcher.getActiveWatchers().get(f.sid)?.isQueuedNative());
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager, sendToRenderer() {},
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir, ...f.dispatcher,
  });
  const result = await handlers['groupchat-manual-extract']({}, { meetingId: f.meeting.id, sid: f.sid, turnNum: 1, answerFileFallback: 'transcript' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.dispatcher.hasPendingMemberRetry(f.meeting.id, f.sid, 1), false);
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await retry).status, 'recovered');
  assert.equal(f.native.promptQueue.records.length, 0);
  assert.equal(f.requests.length, 1);
  assert.equal(f.orch().state.turns[0].byStatus[f.sid], 'manual_extracted');
  assert.equal(fs.readFileSync(original.entry.ready, 'utf8'), '用户提取的原回答');
});

test('重读成员写的原回答，撤回已经登记但未发的重试', async t => {
  const f = fixture(t, { answerSource: 'file' });
  const original = failedQuestion(f, '从文件提取原答');
  f.orch().registerAnswerFile(1, f.sid, { ...original.entry, writer: 'member', attemptId: original.attemptId });
  fs.mkdirSync(original.entry.dir, { recursive: true });
  fs.writeFileSync(original.entry.ready, '成员原来写好的回答', 'utf8');
  answers.reconcile(f.orch());
  const send = f.native.send.bind(f.native);
  t.mock.method(f.native, 'send', async (text, opts) => {
    const external = f.native._send('成员在回答另一条消息', { externalPrompt: true });
    await until(() => f.requests.length === 1);
    f.native.acknowledge();
    await external;
    return send(text, opts);
  });
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '从文件提取原答', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  await until(() => f.dispatcher.getActiveWatchers().get(f.sid)?.isQueuedNative());
  const replacement = f.orch().answerFileFor(1, f.sid);
  assert.notEqual(replacement.ready, original.entry.ready);
  fs.writeFileSync(replacement.ready, '重试名下的文件，不能当成原答', 'utf8');
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager, sendToRenderer() {},
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir, ...f.dispatcher,
  });
  const result = await handlers['groupchat-manual-extract']({}, { meetingId: f.meeting.id, sid: f.sid, turnNum: 1 });
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal(result.mode, 'answer_file_recollect');
  assert.equal(result.text, '成员原来写好的回答');
  assert.equal((await retry).status, 'recovered');
  const card = f.orch().state.messages.find(message => message.role === 'assistant' && message.turnNum === 1);
  assert.equal(card.attemptId, original.attemptId);
  assert.equal(card.status, 'manual_extracted');
  assert.equal(card.content, '成员原来写好的回答');
  assert.equal(f.native.promptQueue.records.length, 0);
  assert.equal(f.requests.length, 1);
});

test('独立终端重发的发送卡住事件只发给该重试卡片', async t => {
  const f = fixture(t);
  failedQuestion(f, '终端上的旧问题');
  const card = { ...f.session, id: 'another-card' };
  f.meeting.subSessions.push(card.id);
  f.meeting.slotSpecs.push({ memberId: 'm2', kind: card.kind });
  const terminal = { id: f.sid, kind: 'claude', status: 'idle' };
  f.manager.getSession = sid => sid === f.sid ? terminal : card;
  f.manager.getNativeSession = sid => sid === card.id ? f.native : null;
  const watcher = f.dispatcher.getGroupChatWatcher();
  t.mock.method(watcher, 'sendToPty', async () => ({ ok: false, sendStatus: 'stuck', error: '粘贴卡住' }));
  await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '终端上的旧问题', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  const event = f.events.find(e => e.channel === 'groupchat:detached-partial' && e.sendStatus === 'stuck');
  assert.equal(event?.turnNum, 1);
  assert.equal(event.sid, f.sid);
  assert.ok(f.orch().getAttempt(event.attemptId)?.detached);
  assert.equal(f.events.some(e => e.channel === 'groupchat-send-stuck'), false);
  const state = { currentMode: 'idle', pendingPrompts: { 1: { [f.sid]: { status: 'stuck', attemptId: event.attemptId } } },
    attempts: { [event.attemptId]: { attemptId: event.attemptId, detached: true, status: 'awaiting_binding' } } };
  const { plan, detachedCardMessage } = require('../renderer/groupchat-answer-card-state');
  const original = { role: 'assistant', sid: f.sid, turnNum: 1 };
  const live = partial => detachedCardMessage(original, state, new Map([[event.attemptId, partial]]));
  assert.ok(plan({ message: live(event), state }).exposed.includes('submitAgain'));
  assert.equal(plan({ message: live({ status: 'streaming', text: '恢复发送后的正文' }), state }).sendStuck, false);
  assert.equal(state.currentMode, 'idle');
});

test('排队项启动空窗回落终端，回落事件未列该项也按未发出收尾', async t => {
  const f = fixture(t);
  const previous = f.native.send('终端发来的独立任务');
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await previous;
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '等待中的群消息' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.native.promptQueue.launching = f.native.promptQueue.records[0];
  f.native.fellBack = true;
  f.native.emit('serve-fallback', { pendingPrompts: [] });
  const result = (await task).results[0];
  assert.equal(result.failure.code, 'queued_not_sent');
  assert.equal(result.promptDelivered, false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.native.promptQueue.records.length, 0);
  f.native.promptQueue.launching = null;
  f.requests[0].resolve({ stopReason: 'end_turn' });
});

test('建 watcher 前已落盘的排队绑定在驱动离开后仍显示结果待核对', async t => {
  const f = fixture(t, { subSessions: ['card1', 'peer'], participants: [0, 1],
    slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }, { memberId: 'm2', kind: 'claude' }] });
  f.manager.getSession = sid => sid === f.sid ? f.session : { id: sid, kind: 'claude', status: 'idle' };
  let releasePeer;
  const peer = new Promise(resolve => { releasePeer = resolve; });
  const watcher = f.dispatcher.getGroupChatWatcher();
  const send = watcher.sendToPty;
  t.mock.method(watcher, 'sendToPty', (sid, ...args) => sid === f.sid ? send(sid, ...args) : peer);
  const external = f.native.send('卡片上一条消息');
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await external;
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '群里的问题' });
  await until(() => f.events.some(e => e.channel === 'groupchat-send-ack' && e.sendStatus === 'queued'));
  const { attemptId } = f.events.find(e => e.channel === 'groupchat-send-ack');
  f.tap.emit('submission-bound', { signalSource: 'acp', hubSessionId: f.sid, clientSubmissionId: attemptId, turnId: 'now-bound' });
  assert.equal(f.orch().getAttempt(attemptId).providerTurnId, 'now-bound');
  // 成员一发出就开始收回答（群聊冷启动并行）：监听在驱动离开前已建好，驱动离开时它发出改走终端的事件，监听据此收尾。
  f.manager.getNativeSession = () => null;
  f.native.emit('serve-fallback', { pendingPrompts: [] });
  releasePeer({ ok: false, reason: 'fixture' });
  const result = (await task).results.find(row => row.sid === f.sid);
  assert.equal(result.failure.code, 'submission_unknown');
  assert.equal(result.promptDelivered, null);
  assert.equal(result.providerTurnId, 'now-bound');
  f.native.promptQueue.removeUnsent(attemptId);
  f.requests[0].resolve({ stopReason: 'end_turn' });
});

test('原生 items 与 SSE 活动都顺延恢复，静默后只收本提交的迟到终态', async t => {
  const f = fixture(t, {}, { nativeRecoveryIdleMs: 100 });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '等待迟到答复' });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const { id: attemptId, turnId } = f.native.active;
  f.native.groupRecoveryPending = true;
  f.native.emit('group-recovery');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.orch().getAttempt(attemptId).status, 'recovering');
  t.mock.timers.tick(70);
  f.native.emit('items');
  t.mock.timers.tick(35);
  assert.equal(f.orch().getAttempt(attemptId).status, 'recovering', '收到原生 items 顺延首个截止时间');
  t.mock.timers.tick(45);
  f.native.client.pending = { lastEventAt: Date.now() };
  t.mock.timers.tick(30);
  assert.equal(f.orch().getAttempt(attemptId).status, 'recovering', 'SSE 上仍有活动则继续等');
  t.mock.timers.tick(80);
  const uncertain = (await task).results[0];
  assert.equal(uncertain.failure.code, 'submission_unknown');
  assert.equal(fs.existsSync(f.orch().answerFileFor(1, f.sid).ready), false);
  const terminal = { hubSessionId: f.sid, turnId, signalSource: 'acp', answerText: '串轮回答' };
  f.tap.emit('turn-complete', { ...terminal, clientSubmissionId: 'another-submission' });
  f.tap.emit('turn-complete', { ...terminal, clientSubmissionId: attemptId, turnId: 'unrelated-turn' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.orch().getAttempt(attemptId).status, 'failed');
  f.native.groupRecoveryPending = false;
  f.native.client.pending = null;
  f.output('迟到的完整回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await new Promise(resolve => setImmediate(resolve));
  const card = f.orch().state.messages.find(m => m.role === 'assistant' && m.sid === f.sid);
  assert.equal(card.content, '迟到的完整回答');
  assert.equal(card.status, 'completed');
  assert.equal(card.failure, undefined);
  assert.equal(card.statusReason, undefined);
  const recoveredCard = require('../renderer/groupchat-answer-card-state').plan({ message: card, state: f.orch().getState() });
  assert.equal(recoveredCard.statusText, '');
  assert.equal(recoveredCard.exposed.includes('openReview'), false);
  assert.equal(recoveredCard.retry, 'resend');
  assert.equal(f.orch().getAttempt(attemptId).status, 'completed');
  assert.equal(fs.readFileSync(f.orch().answerFileFor(1, f.sid).ready, 'utf8'), card.content);
});

test('旧重发发送回执迟到时，仅补结算旧 attempt，已启动的新一轮继续答', async t => {
  const f = fixture(t, { subSessions: ['card1', 'terminal'], participants: [0, 1],
    slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }, { memberId: 'm2', kind: 'claude' }] });
  const terminal = { id: 'terminal', kind: 'claude', status: 'idle' };
  f.manager.getSession = sid => sid === f.sid ? f.session : terminal;
  f.manager.getNativeSession = sid => sid === f.sid ? f.native : null;
  f.manager.getSessionBuffer = () => '';
  f.manager.writeToSession = () => {};
  const seeded = f.orch().beginTurn('之前的问题');
  f.orch().completeTurn(seeded.turnNum, '之前的问题', [], {}, {}, { runId: seeded.runId });
  let finishSend;
  const pendingSend = new Promise(resolve => { finishSend = resolve; });
  const watcher = f.dispatcher.getGroupChatWatcher();
  const send = watcher.sendToPty;
  const sendSpy = t.mock.method(watcher, 'sendToPty', (sid, ...args) => sid === terminal.id ? pendingSend : send(sid, ...args));
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '之前的问题', reuseTurnNum: 1, appendUserMessage: false, targetMemberIds: ['m2'], dispatchMode: 'retry',
  });
  await until(() => sendSpy.mock.callCount() === 1);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  const next = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '下一题', targetMemberIds: ['m1'] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  finishSend({ ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' });
  assert.equal((await retry).results[0].status, 'interrupted');
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid)?.isSettled(), false);
  assert.equal(f.events.filter(e => e.channel === 'groupchat-turn-interrupted').length, 1);
  f.output('下一题仍有完整答复');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  const completed = await next;
  assert.equal(completed.interrupted, false);
  assert.equal(completed.results[0].text, '下一题仍有完整答复');
});

test('Codex app-server 仍由成员写回答文件，补答沿用已有文件路径', async t => {
  const f = fixture(t, { slotSpecs: [{ memberId: 'm1', kind: 'codex' }] });
  Object.assign(f.session, { kind: 'codex', runtimeBackend: 'codex-app-server', channel: 'native' });
  const prompts = [];
  const driver = Object.assign(new EventEmitter(), {
    runtime: { connection: 'connected' },
    async send(prompt) {
      prompts.push(prompt);
      return { ok: true, sendStatus: 'ok', turnId: `codex-${prompts.length}` };
    },
    async readOutcome(turnId) {
      return { hubSessionId: f.sid, turnId, signalSource: 'codex-app-server', status: 'completed', text: '' };
    },
  });
  f.manager.getNativeSession = () => driver;
  const first = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: 'Codex 问题' });
  assert.equal(first.results[0].status, 'completed');
  const entry = f.orch().answerFileFor(1, f.sid);
  assert.equal(entry.attemptId, undefined);
  assert.equal(entry.writer, 'member');
  await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: 'Codex 问题', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  const reused = f.orch().answerFileFor(1, f.sid);
  assert.equal(reused.ready, entry.ready);
  assert.equal(reused.attemptId, undefined);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(prompt => prompt.includes('回答.md')));
});

test('混合群即使只发给终端成员也整轮排队，不抢占在答的终端', async t => {
  const f = fixture(t);
  const terminal = { id: 'terminal', kind: 'claude', status: 'idle' };
  f.meeting.subSessions.push(terminal.id);
  f.meeting.slotSpecs.push({ memberId: 'm2', kind: terminal.kind });
  f.manager.getSession = sid => sid === terminal.id ? terminal : f.session;
  f.manager.getNativeSession = sid => sid === f.sid ? f.native : null;
  f.manager.getSessionBuffer = () => '';
  const prompts = [];
  t.mock.method(require('../core/group-chat-watcher'), 'sendToPty', async (sid, prompt) => {
    assert.equal(sid, terminal.id);
    prompts.push(prompt);
    return { ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' };
  });
  const ask = userInput => f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput, targetMemberIds: ['m2'] });
  const first = ask('第一条');
  await until(() => f.dispatcher.getActiveWatchers().has(terminal.id));
  const second = ask('第二条');
  assert.equal(f.dispatcher.getActiveWatchers().get(terminal.id).isSettled(), false);
  assert.equal(prompts.length, 1);
  const finish = text => f.tap.emit('turn-complete', { hubSessionId: terminal.id, signalSource: 'stop_hook', text, completedAt: Date.now() });
  finish('第一条回答');
  assert.equal((await first).results[0].text, '第一条回答');
  await until(() => prompts.length === 2 && f.dispatcher.getActiveWatchers().has(terminal.id));
  finish('第二条回答');
  assert.equal((await second).results[0].text, '第二条回答');
});

test('保持运行的事件流能收迟到的本轮终态，打开过后台仍由 Hub 写回答', async t => {
  const f = fixture(t);
  f.native.client.sse = {};
  f.native.terminal = {};
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '慢模型' });
  await until(() => f.requests.length === 1);
  assert.doesNotMatch(f.requests[0].text, /【本轮回答】/);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const id = f.native.active.id;
  f.native.apply({ type: 'submission', submission: { ...f.native.runtime.submission, status: 'unknown' } });
  await until(() => f.orch().getAttempt(id).status === 'recovering');
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).isSettled(), false);
  const entry = f.orch().answerFileFor(1, f.sid);
  assert.equal(entry.writer, 'hub');
  fs.writeFileSync(entry.ready, '抢写的旧文件');
  assert.equal(answers.reconcile(f.orch()), false);
  assert.equal(f.orch().state.messages.find(m => m.sid === f.sid)?.answer, undefined);
  fs.unlinkSync(entry.ready);
  f.output('迟到的答案');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await task).results[0].text, '迟到的答案');
  assert.equal(fs.readFileSync(entry.ready, 'utf8'), '迟到的答案');
});

test('DSH 未回首字超时后仍等原生终态，ACP 传输无需 SSE', async t => {
  const f = fixture(t);
  Object.assign(f.session, { kind: 'deepseek-acp', cardRunMode: 'card' });
  f.native.options.ackTimeoutMs = 20;
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '长思考' });
  await until(() => f.requests.length === 1);
  const id = f.native.active.id;
  await until(() => f.native.runtime.submission.status === 'unknown' && f.dispatcher.getActiveWatchers().has(f.sid));
  await until(() => f.orch().getAttempt(id).status === 'recovering');
  assert.equal(f.dispatcher.getActiveWatchers().get(f.sid).isSettled(), false);
  f.output('迟到的 DSH 正文');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await task).results[0].text, '迟到的 DSH 正文');
});

test('连发队列在末尾，先结束的回答与取消后迟到的回答均归回所属轮', t => {
  const f = fixture(t);
  const orch = f.orch();
  const first = orch.beginTurn('第一题');
  const pending2 = orch.queueRoomMessage({ userInput: '第二题' });
  const pending3 = orch.queueRoomMessage({ userInput: '第三题' });
  orch.patchTurnResult(first.turnNum, f.sid, { text: '第一答', status: 'completed' });
  assert.deepEqual(orch.state.messages.map(m => m.content), ['第一题', '第一答', '第二题', '第三题']);
  const second = orch.beginTurn('第二题', { roomQueueMessageId: pending2.id });
  orch.finishRoomQueue('cancelled');
  const third = orch.beginTurn('新问题');
  orch.patchTurnResult(second.turnNum, f.sid, { text: '第二答', status: 'completed' });
  orch.patchTurnResult(third.turnNum, f.sid, { text: '新回答', status: 'completed' });
  assert.equal(orch.roomQueueMessage(pending3.id).roomQueueStatus, 'cancelled');
  assert.deepEqual(orch.state.messages.map(m => m.content), ['第一题', '第一答', '第二题', '第二答', '第三题', '新问题', '新回答']);
});

test('全员休眠保留原排队卡和原因，重发失败回执为失败', async t => {
  const f = fixture(t);
  f.session.status = 'dormant';
  const task = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '休眠中的问题' });
  assert.equal(task.status, 'no_subs');
  const row = f.orch().roomQueueMessage(task.roomQueueMessageId);
  assert.equal(row.roomQueueStatus, 'not_sent');
  assert.match(row.roomQueueReason, /唤醒成员/);
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, { dispatchGroupChatTurn: f.dispatcher.dispatchGroupChatTurn });
  const result = await handlers['groupchat:retry-room-message']({}, { meetingId: f.meeting.id, messageId: row.id });
  assert.equal(result.ok, false);
  assert.match(result.reason, /唤醒成员/);
  assert.equal(f.orch().state.messages.length, 1);
});

test('卡片会话仅有休眠元数据时，混合群仍允许单成员独立重发', async t => {
  const f = fixture(t, {}, { loadSessionMeta: () => ({ runtimeBackend: 'acp', cardRunMode: 'card' }) });
  const terminal = { kind: 'claude', status: 'idle' };
  f.meeting.subSessions.push('terminal');
  f.meeting.slotSpecs.push({ memberId: 'm2', kind: 'claude' });
  f.manager.getSession = sid => sid === 'terminal' ? terminal : null;
  f.orch().beginTurn('本轮提问');
  assert.equal(f.dispatcher.roomHasCard(f.meeting), true);
  const handlers = {};
  const dispatch = t.mock.fn(async () => ({ status: 'completed', results: [{ sid: 'terminal', status: 'completed', text: '补答' }] }));
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, { dispatchGroupChatTurn: dispatch, roomHasCard: f.dispatcher.roomHasCard, meetingManager: { getMeeting: () => f.meeting },
    sessionManager: f.manager, getActiveWatchers: () => new Map(), groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir });
  const result = await handlers['groupchat-resend-participant']({}, { meetingId: f.meeting.id, sid: 'terminal', turnNum: 1 });
  assert.equal(result.ok, true);
  assert.deepEqual(dispatch.mock.calls[0].arguments[1].targetMemberIds, ['m2']);
});

test('开发群、编排群、旧工作流有卡片时仍立即抢占或交接', async t => {
  for (const [name, opts, status] of [
    ['开发群', { scene: 'dev' }, 'superseded'],
    ['编排群', { orchestration: { enabled: true } }, 'handed_off'],
    ['旧工作流', { serialWorkflow: { enabled: true, settingsVersion: 1 } }, 'superseded'],
  ]) await t.test(name, async seat => {
    const f = fixture(seat, opts);
    const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第一条' });
    await until(() => f.requests.length === 1);
    f.native.acknowledge();
    await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
    const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二条' });
    assert.equal((await first).results[0].status, status);
    await until(() => f.orch().state.currentTurn === 2);
    assert.equal(f.orch().state.messages.some(m => m.roomQueueStatus), false);
    f.requests[0].resolve({ stopReason: 'end_turn' });
    await until(() => f.requests.length === 2);
    f.output('第二条回答');
    f.requests[1].resolve({ stopReason: 'end_turn' });
    assert.equal((await second).results[0].text, '第二条回答');
  });
});
function rateFixture(t) {
  let now = Date.now() + 10;
  const service = { autoSettings: () => ({ enabled: true, sessionOn: true }),
    rate: new (require('../core/auto-resume/rate-plan').RatePlan)({ now: () => now, random: () => 0, cards: new Map() }) };
  const f = fixture(t, {}, { getResumeService: () => service });
  const tick = ms => { now += ms; f.dispatcher.tickRateRetries(); };
  const answer = () => f.orch().state.messages.find(m => m.role === 'assistant');
  const reject = async (n, message = 'API Error token 消耗过快', evidence = true) => {
    await until(() => f.requests.length === n);
    f.native.acknowledge();
    await delay(5);
    f.requests[n-1].reject(Object.assign(new Error(message), { emptyRejection: evidence }));
  };
  return { ...f, tick, answer, reject, service };
}

test('群聊自动重试又收到限流，沿用第一次时间和下一档间隔', async t => {
  const f = rateFixture(t);
  const task = f.dispatcher.dispatchGroupChatTurn('room', { userInput:'原问题' });
  await f.reject(1,'429 Too Many Requests');
  await task;
  const first = f.answer().rateRetry;
  f.tick(61000);
  await f.reject(2,'429 Too Many Requests');
  await until(() => f.answer().rateRetry?.attemptId !== first.attemptId && f.answer().rateRetry);
  const next = f.answer().rateRetry;
  assert.equal(next.rateStart,first.rateStart);
  assert.equal(next.rateAttempt,2);
  assert.equal(next.autoAt-next.since,120000);
  f.dispatcher.interruptMeetingTurn('room');
  f.tick(180000);
  assert.equal(f.requests.length,2);
});

test('群聊限流只重发原成员，保留原问题与轮次，不发通用续跑语', async t => {
  const f = rateFixture(t);
  const task = f.dispatcher.dispatchGroupChatTurn('room', { userInput: '群问题' });
  await f.reject(1);
  const result = (await task).results[0];
  assert.ok(result.emptyRejection);
  const c = f.answer().rateRetry;
  assert.ok(c);
  assert.equal(c.autoAt - c.since, 300000);
  f.tick(290000);
  assert.equal(f.requests.length, 1);
  f.tick(11000);
  await until(() => f.requests.length === 2);
  assert.match(f.requests[1].text, /群问题/);
  assert.doesNotMatch(f.requests[1].text, /Hub 续跑/);
  f.output('补发成功');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  await until(() => f.answer().status === 'completed');
  assert.notEqual(f.answer().attemptId, c.attemptId);
  assert.equal(f.answer().turnNum, 1);
  assert.equal(f.orch().state.messages.filter(m => m.role === 'user').length, 1);
  assert.equal(f.answer().rateRetry, undefined);
  f.tick(360000);
  assert.equal(f.requests.length, 2);
});

for (const mode of ['额度混报','仅文字','工具','答过','关开关','停止','新轮','手动','迟到','迟到拒绝','重启未明','到期','关群','成员输入框','后台终端']) {
  test('群聊限流不多发：' + mode, async t => {
    const f = rateFixture(t);
    const task = f.dispatcher.dispatchGroupChatTurn('room',{userInput:'原问题'});
    await until(() => f.requests.length === 1);
    if (mode === '工具') f.update({sessionUpdate:'tool_call', toolCallId:'test', title:'查询'});
    if (mode === '答过') f.output('部分结果');
    await f.reject(1,mode === '额度混报' ? '429 当日额度已用完' : '429 Too Many Requests', mode !== '仅文字');
    const result = (await task).results[0];
    const c = f.answer().rateRetry;
    if (['额度混报','仅文字','工具','答过'].includes(mode)) assert.equal(c,undefined);
    else {
      assert.equal(c.autoAt-c.since,60000);
      if (mode === '关开关') f.service.autoSettings = () => ({enabled:false});
      if (mode === '停止') f.dispatcher.interruptMeetingTurn('room');
      if (mode === '成员输入框' || mode === '后台终端') {
        if (mode === '成员输入框') {
          const { createResumeCandidatesService } = require('../main/resume-candidates-service');
          const service = createResumeCandidatesService({ ipcMain:{handle(){}}, dataDir:f.dataDir, sessionManager:f.manager,
            onTakeover:f.dispatcher.cancelMemberRateRetry });
          service.noteUserInput(f.sid);
          assert.equal(f.answer().rateRetry,undefined);
        }
        const direct = f.native._send('请继续', { externalPrompt:mode === '后台终端' });
        await until(() => f.requests.length === 2);
        f.output('已处理');
        f.requests[1].resolve({stopReason:'end_turn'});
        await direct;
        await until(() => !f.native.active);
      }
      if (mode === '新轮' || mode === '手动') {
        const next = f.dispatcher.dispatchGroupChatTurn('room',mode === '新轮' ? {userInput:'新问题'} :
          {userInput:'原问题',reuseTurnNum:1,appendUserMessage:false,dispatchMode:'retry',targetMemberIds:['m1']});
        await until(() => f.requests.length === 2);
        f.output('完成');
        f.requests[1].resolve({stopReason:'end_turn'});
        await next;
      }
      if (mode === '迟到' || mode === '迟到拒绝') {
        const text = mode === '迟到' ? '原答案' : 'Usage limit reached';
        f.tap.emit('turn-complete',{hubSessionId:f.sid,turnId:result.providerTurnId,signalSource:'acp',
          clientSubmissionId:c.attemptId,answerText:text,text,finality:'provider_final'});
        await until(() => !f.answer().rateRetry); // 迟到消息在微任务中回填
        if (mode === '迟到') assert.equal(f.answer().content,text);
        else assert.equal(f.answer().failure.code,'quota_exceeded');
      }
      if (mode === '重启未明') {
        f.reload();
        f.orch().state.attempts[c.attemptId].failure.code = 'submission_unknown';
      }
      if (mode === '关群') f.meeting.subSessions = [];
    }
    f.tick(mode === '到期' ? 7201000 : 61000);
    await delay(20);
    if (f.requests.length > 2 && f.native.active) f.requests.at(-1).resolve({stopReason:'end_turn'});
    assert.equal(f.answer().rateRetry,undefined);
    assert.equal(f.requests.length,['新轮','手动','成员输入框','后台终端'].includes(mode)?2:1);
  });
}

test('原生报错只保留失败原因，工具前旁白不写回答文件或传给队友', async t => {
  const f = fixture(t);
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '会报错的问题' });
  await until(() => f.requests.length === 1);
  f.output('工具前旁白');
  f.requests[0].reject(new Error('429 rate limit exceeded'));
  const result = (await task).results[0];
  assert.equal(result.status, 'errored');
  assert.equal(result.failure.code, 'rate_limited');
  assert.equal(result.text, '');
  assert.equal(fs.existsSync(f.orch().answerFileFor(1, f.sid).ready), false);
  assert.doesNotMatch(f.orch().buildDelta('peer', '下一问'), /工具前旁白/);
});

test('等待审批禁用提取和重试，8000 字流式正文合并推送', async t => {
  const f = fixture(t);
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '长回答' });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const turnId = f.native.active.turnId;
  f.native.apply({ type: 'request', threadId: f.native.threadId, request: { id: 'approve', method: 'session/request_permission', params: {} } });
  assert.ok(f.events.some(e => e.status === 'waiting' && e.approvalPending));
  const { plan } = require('../renderer/groupchat-answer-card-state');
  const card = plan({ message: { sid: f.sid, status: 'waiting', approvalPending: true, content: '正在查资料' } });
  assert.equal(card.statusText, '等你批准');
  assert.deepEqual(card.exposed, ['openApproval']);
  assert.equal(card.retry, '');
  f.native.apply({ type: 'resolved', threadId: f.native.threadId, requestId: 'approve', turnId });
  for (let n = 0; n < 100; n++) f.output('长'.repeat(80), 'latest');
  await until(() => f.events.some(e => e.status === 'streaming' && e.text?.length === 8000));
  assert.ok(f.events.filter(e => e.channel === 'groupchat-partial-update' && e.status === 'streaming').length <= 3);
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await pending).results[0].text.length, 8000);
});

test('空闲房的独立重发从旧失败卡进入审批、流式和可停止状态', async t => {
  const f = fixture(t);
  f.manager.serveFallbackPending = () => true;
  f.manager.waitServeFallback = async () => false;
  await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '需要恢复的提问' });
  assert.equal(f.orch().answerFileFor(1, f.sid), null);
  const newer = f.orch().beginTurn('另一条已经结束的提问');
  f.orch().completeTurn(newer.turnNum, '另一条已经结束的提问', [], {}, {}, { runId: newer.runId });
  f.manager.serveFallbackPending = () => false;
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '需要恢复的提问', reuseTurnNum: 1, appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry',
  });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  assert.equal(f.orch().state.currentMode, 'idle');
  assert.equal(f.orch().state.currentTurn, 2);
  const attemptId = f.native.active.id;
  const { activeDetachedAttempt, detachedCardMessage, plan } = require('../renderer/groupchat-answer-card-state');
  const message = () => f.orch().state.messages.find(m => m.role === 'assistant' && m.sid === f.sid && m.turnNum === 1);
  assert.equal(message().attemptId, attemptId);
  assert.equal(message().status, 'thinking');
  f.native.apply({ type: 'request', threadId: f.native.threadId, request: { id: 'approve', method: 'session/request_permission' } });
  await until(() => f.orch().getAttempt(attemptId).status === 'waiting');
  assert.equal(activeDetachedAttempt(f.orch().getAttempt(attemptId)), true);
  const pendingCard = detachedCardMessage(message(), f.orch().state);
  const approval = plan({ message: pendingCard, state: f.orch().state });
  assert.equal(approval.statusText, '等你批准');
  assert.ok(approval.exposed.includes('openApproval'));
  const storedWithOldId = { ...message(), attemptId: 'old-record', failure: { code: 'submission_unknown' } };
  assert.equal(detachedCardMessage(storedWithOldId, f.orch().state).approvalPending, true);
  f.native.apply({ type: 'resolved', threadId: f.native.threadId, requestId: 'approve', turnId: f.native.active.turnId });
  f.output('独立重发的流式正文');
  await until(() => f.events.some(e => e.channel === 'groupchat:detached-partial' && e.text === '独立重发的流式正文'));
  t.mock.method(f.native, 'interrupt', async () => f.requests[0].resolve({ stopReason: 'cancelled' }));
  assert.equal(f.dispatcher.interruptMeetingTurn(f.meeting.id).ok, true);
  assert.equal((await retry).results[0].status, 'interrupted');
  assert.equal(f.orch().state.currentMode, 'idle');
});

test('重启后按 clientId 查回应，未发送的 held 消息可重发', async t => {
  const f = fixture(t);
  const first = f.orch().beginTurn('原生已发');
  const a = f.orch().recordTurnPrompt(first.turnNum, f.sid, '原生已发', { runId: first.runId, kind: 'codeagent' });
  const stored = answers.entryFor({ dataDir: f.dataDir, meetingId: f.meeting.id, turnNum: first.turnNum, memberId: 'm1', answerId: first.runId });
  f.orch().registerAnswerFile(first.turnNum, f.sid, { ...stored, writer: 'hub', attemptId: a.attemptId });
  f.native.history.set('started-turn', { id: 'started-turn', status: 'completed', answerText: '重启恢复的正文',
    items: [{ type: 'userMessage', clientId: a.attemptId }, { type: 'agentMessage', text: '之前的说明' }] });
  const second = f.orch().beginTurn('还在排队');
  const b = f.orch().recordTurnPrompt(second.turnNum, f.sid, '还在排队', { runId: second.runId, kind: 'codeagent' });
  f.orch().setSendStatus(second.turnNum, f.sid, 'queued', { attemptId: b.attemptId });
  f.native.promptQueue.restore([{ id: b.attemptId, text: '还在排队' }]);
  f.reload();
  const result = await f.dispatcher.recoverPendingAttempts({ meetingId: f.meeting.id });
  assert.equal(result.recovered, 2, JSON.stringify(result));
  assert.equal(fs.readFileSync(stored.ready, 'utf8'), '重启恢复的正文');
  const failed = f.orch().getAttempt(b.attemptId);
  assert.equal(failed.failure.code, 'restart_queued_not_sent');
  assert.equal(failed.failure.retryable, true);
  assert.equal(failed.promptDelivered, false);
  assert.equal(f.native.promptQueue.records.length, 0);
});

test('重发使用新文件，旧回答和晚到回调留在原身份下', async t => {
  const f = fixture(t);
  const send = async (index, text, opts = {}) => {
    const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '同一句', ...opts });
    await until(() => f.requests.length > index);
    f.output(text);
    f.requests[index].resolve({ stopReason: 'end_turn' });
    return pending;
  };
  const first = await send(0, '第一次回答');
  const prior = f.orch().answerFileFor(1, f.sid);
  await send(1, '重发后的回答', { appendUserMessage: false, reuseTurnNum: 1, dispatchMode: 'retry' });
  const current = f.orch().answerFileFor(1, f.sid);
  assert.notEqual(prior.ready, current.ready);
  assert.equal(fs.readFileSync(prior.ready, 'utf8'), '第一次回答');
  assert.equal(fs.readFileSync(current.ready, 'utf8'), '重发后的回答');
  assert.equal(f.requests[1].text.includes(ANSWER_RULE), false);
  assert.equal(f.orch().patchTurnResult(1, f.sid, { ...first.results[0], text: '迟到的旧答案' }), null);
  assert.equal(f.orch().state.turns[0].by[f.sid], '重发后的回答');
});

test('网络报错有重试入口，重试只发给失败成员并落下新回答', async t => {
  const f = fixture(t);
  const send = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '网络恢复后重试' });
  await until(() => f.requests.length === 1);
  f.requests[0].reject(new Error('fetch failed'));
  const failed = (await send).results[0];
  assert.equal(failed.failure.code, 'network_interrupted');
  const { plan } = require('../renderer/groupchat-answer-card-state');
  assert.ok(plan({ message: { sid: f.sid, status: 'errored', failure: failed.failure },
    state: f.orch().getState(), failureText: '网络连接中断' }).exposed.includes('retryFailed'));
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager,
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir,
    dispatchGroupChatTurn: f.dispatcher.dispatchGroupChatTurn,
  });
  assert.equal((await handlers['groupchat:resend-member']({}, { meetingId: f.meeting.id, sid: f.sid, turnNum: 1 })).ok, true);
  await until(() => f.requests.length === 2);
  f.output('网络恢复后的答案');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  await until(() => f.orch().state.turns[0].by[f.sid] === '网络恢复后的答案');
});

test('回答来源切回文件时按原方式追加写文件指令', async t => {
  const f = fixture(t, { answerSource: 'file' });
  let basePrompt;
  f.manager.isChannelManaged = () => true;
  f.manager.getChannelController = () => ({
    submit(_sid, text, _source, options, deliver) { basePrompt = text; return deliver(text, options); },
  });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '旧方式' });
  await until(() => f.requests.length === 1);
  const entry = f.orch().answerFileFor(1, f.sid);
  assert.equal(entry.writer, 'member');
  assert.match(f.requests[0].text, /【本轮回答】.*回答\.md/);
  const { splitHubEnvelopes } = require('../core/synthetic-user-filter');
  const { Outbox } = require('../core/channel/outbox');
  const entryToCheck = { text: basePrompt, cursor: 0 };
  const evidence = [{ text: f.requests[0].text }];
  assert.equal(Outbox.judge(entryToCheck, evidence), 'missing');
  assert.equal(Outbox.judge(entryToCheck, evidence, new Set(), { cleanText: text => splitHubEnvelopes(text).text }), 'confirmed');
  fs.writeFileSync(entry.ready, '成员写的完整答案', 'utf8');
  answers.reconcile(f.orch());
  f.output('聊天里的摘要');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await pending;
  assert.equal(f.orch().state.turns[0].by[f.sid], '成员写的完整答案');
});

test('结构化 Claude 的最终回答由 Hub 持久化', async t => {
  const f = fixture(t);
  Object.assign(f.session, { kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'structured' });
  const driver = Object.assign(new EventEmitter(), { records: new Map(), runtime: {} });
  let prompt;
  driver.submit = async (text, { clientSubmissionId }) => {
    prompt = text;
    driver.records.set(clientSubmissionId, { status: 'completed', finalText: '结构化 Claude 的回答', userMessageId: 'provider-user' });
    return { ok: true, sendStatus: 'completed', clientSubmissionId, userMessageId: 'provider-user' };
  };
  f.manager.getNativeSession = () => null;
  f.manager.getNativeClaude = () => driver;
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '群里的问题' });
  const entry = f.orch().answerFileFor(1, f.sid);
  assert.equal(entry.writer, 'hub');
  assert.match(prompt, new RegExp(ANSWER_RULE));
  assert.doesNotMatch(prompt, /【本轮回答】/);
  const { text, attached } = require('../core/synthetic-user-filter').splitHubEnvelopes(prompt);
  assert.doesNotMatch(text, new RegExp(ANSWER_RULE));
  assert.equal(attached.find(block => block.ref === 'groupchat-delivery').content, ANSWER_RULE);
  assert.equal(fs.readFileSync(entry.ready, 'utf8'), result.results[0].text);
  assert.equal(result.results[0].text, '结构化 Claude 的回答');
});

test('结构化群消息待核对时可明确确认重发，保留旧 entry 并用新的提交编号', async t => {
  const f = fixture(t);
  Object.assign(f.session, { kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'structured' });
  const driver = Object.assign(new EventEmitter(), { records: new Map(), runtime: {} });
  const sent = [];
  driver.submit = async (_text, { clientSubmissionId }) => {
    sent.push(clientSubmissionId);
    if (sent.length === 1) {
      driver.records.set(clientSubmissionId, { submissionId: clientSubmissionId, status: 'unknown' });
      return { ok: false, unconfirmed: true, sendStatus: 'unknown' };
    }
    driver.records.set(clientSubmissionId, { submissionId: clientSubmissionId, status: 'completed', finalText: '重发后的答复' });
    return { ok: true, sendStatus: 'completed', clientSubmissionId };
  };
  f.manager.getNativeSession = () => null;
  f.manager.getNativeClaude = () => driver;
  const first = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '原问题' });
  const oldEntry = f.orch().answerFileFor(1, f.sid);
  const failed = first.results[0];
  assert.equal(failed.failure.code, 'submission_unknown');
  assert.equal(failed.failure.autoRetry, false);
  const plan = require('../renderer/groupchat-answer-card-state').plan({ message: failed, state: f.orch().getState() });
  assert.equal(plan.statusText, '结果待核对');
  assert.ok(plan.more.includes('resend'));
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, {
    meetingManager: { getMeeting: () => f.meeting }, sessionManager: f.manager,
    groupchat: { getOrchestrator: f.orch }, getHubDataDir: () => f.dataDir,
    dispatchGroupChatTurn: f.dispatcher.dispatchGroupChatTurn,
  });
  const resend = handlers['groupchat:resend-member'];
  const args = { meetingId: f.meeting.id, sid: f.sid, turnNum: 1 };
  assert.equal((await resend({}, args)).reason, 'confirm_unknown_retry');
  assert.equal(sent.length, 1);
  assert.equal((await resend({}, { ...args, force: true })).ok, true);
  await until(() => f.orch().state.turns[0]?.by[f.sid] === '重发后的答复');
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0], sent[1]);
  assert.notEqual(f.orch().answerFileFor(1, f.sid).ready, oldEntry.ready);
  assert.ok(fs.existsSync(oldEntry.dir));
});

test('交接待发的话经终端送出，交回结构化后仍按本条终端回执收答', async t => {
  const watcher = require('../core/group-chat-watcher');
  const init = watcher.init;
  let prepare;
  t.mock.method(watcher, 'init', deps => {
    prepare = deps.prepareGroupAnswer;
    init(deps);
  });
  const f = fixture(t);
  Object.assign(f.session, { kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'structured' });
  const newDriver = Object.assign(new EventEmitter(), { records: new Map(), runtime: {} });
  f.manager.getNativeSession = () => null;
  f.manager.getNativeClaude = () => newDriver;
  f.manager.getSessionBuffer = () => '';
  t.mock.method(watcher, 'sendToPty', async (sid, text, _kind, options) => {
    const replayed = JSON.parse(JSON.stringify(options.groupAnswer));
    const prepared = prepare(replayed, sid, text, { ...f.session, runtimeBackend: null, channel: 'pty' }, null);
    assert.match(prepared.prompt, /【本轮回答】.*回答\.md/);
    return { ok: true, queued: true, sendStatus: 'ok', acknowledgementSource: 'stop_hook' };
  });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '交接时发出的群消息' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const entry = f.orch().answerFileFor(1, f.sid);
  assert.equal(entry.writer, 'member');
  fs.writeFileSync(entry.ready, '终端成员写的完整答案', 'utf8');
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: '终端的聊天摘要', completedAt: Date.now() });
  const result = await pending;
  assert.equal(result.results[0].status, 'completed');
  answers.reconcile(f.orch());
  assert.equal(f.orch().state.turns[0].by[f.sid], '终端成员写的完整答案');
});

test('回答按片段首次到达顺序，工具收尾、复用编号与无工具各按原语义处理', () => {
  const native = new AcpSession({ id: 'test', kind: 'codeagent' });
  const item = (type, hubItemOrder, text, extra = {}) => ({ type, hubItemOrder, text, ...extra });
  const answer = (...items) => { native.items = new Map(items.map((i, k) => [k, i])); return native.answerText(); };
  const intro = item('agentMessage', 1, '开场');
  const tool = item('acpTool', 2);
  const final = item('agentMessage', 3, '结论');
  assert.equal(answer(final, tool, intro), '结论');
  assert.equal(answer(intro, tool, item('agentMessage', 3, '进程已退出', { hubFailureNotice: true })), '开场');
  assert.equal(answer(tool, item('agentMessage', 1, '开场和结尾合在同一片段')), '开场和结尾合在同一片段');
  assert.equal(answer(final, intro), '开场\n\n结论');
  assert.equal(native.finalText(), '结论\n\n开场');
});

test('同文连发用 serve 用户消息编号定位，缺失身份不收取任何一轮', () => {
  const at = Date.now();
  const rows = ['1', '2'].flatMap(n => [
    { type: 'user', uuid: 'user' + n, timestamp: new Date(at).toISOString(), message: { content: '完全相同的问题' } },
    { type: 'assistant', message: { id: 'pre' + n, stop_reason: 'tool_use', content: '工具前旁白' } },
    { type: 'assistant', message: { id: 'answer' + n, stop_reason: 'end_turn', content: '回答 ' + n } },
  ]).map(row => JSON.stringify(row));
  const read = ids => transcriptTurnOutcome(rows, { startedAt: at, userMessageIds: ids, requireTranscriptIdentity: true });
  assert.equal(read(['user1']).answerText, '回答 1');
  assert.equal(read(['user2']).answerText, '回答 2');
  assert.equal(read([]), null);
  assert.equal(read(['unknown']), null);
});

test('发送时 serve 回落 PTY，重新补回答文件指令并登记为成员写入', async t => {
  const f = fixture(t);
  let original;
  t.mock.method(f.native, 'send', async text => {
    original = text;
    throw Object.assign(new Error('serve startup fallback'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: true });
  });
  f.manager.waitServeFallback = async () => {
    f.session.runtimeBackend = null;
    f.session.codeagentRunMode = 'pty';
    return true;
  };
  const guard = require('../core/codeagent-input-guard');
  t.mock.method(guard, 'codeAgentInputGuard', () => ({ check: async () => ({ ok: false, notSent: true, reason: 'fixture' }) }));
  await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '回落问题' });
  assert.doesNotMatch(original, /【本轮回答】/);
  const entry = f.orch().answerFileFor(1, f.sid);
  assert.equal(entry.writer, 'member');
  const message = f.orch().state.messages.find(m => m.sid === f.sid);
  assert.match(message.sourcePrompt, /【本轮回答】.*回答\.md/);
  assert.equal(f.orch().getAttempt(message.attemptId).nativeOnly, false);
});

test('DSH 投递触发回落，向终端补投并用终端记录结算', async t => {
  const f = fixture(t);
  Object.assign(f.session, { kind: 'deepseek-acp-resume', cardRunMode: 'card' });
  let cardSubmission;
  t.mock.method(f.native, 'send', async (text, options) => {
    cardSubmission = options.clientSubmissionId;
    assert.match(text, new RegExp(ANSWER_RULE));
    assert.doesNotMatch(text, /【本轮回答】/);
    throw Object.assign(new Error('正在改回终端'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: true });
  });
  const terminal = Object.assign(new EventEmitter(), {
    isCliProvider: true, runtime: { connection: 'connected', state: 'idle' },
    send: t.mock.fn(async (text, options) => {
      assert.equal(options.clientSubmissionId, cardSubmission + '-pty');
      assert.match(text, /【本轮回答】.*回答\.md/);
      assert.doesNotMatch(text, new RegExp(ANSWER_RULE));
      assert.equal(f.orch().answerFileFor(1, f.sid).writer, 'member');
      assert.equal(f.orch().getAttempt(cardSubmission).nativeOnly, false);
      return { ok: true, sendStatus: 'ok', acknowledgementSource: 'provider-cli', turnId: 'terminal-turn' };
    }),
    readOutcome: t.mock.fn(async turnId => ({
      hubSessionId: f.sid, turnId, signalSource: 'provider-cli', status: 'completed',
      text: '终端记录的答案', answerText: '原生字段中的文字', completedAt: Date.now(),
    })),
  });
  f.manager.getNativeSession = () => f.session.cardTerminal ? terminal : f.native;
  f.manager.waitServeFallback = async () => {
    Object.assign(f.session, { cardTerminal: true, kind: 'deepseek-acp' });
    return true;
  };
  const { results } = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '回落后继续回答' });
  assert.equal(terminal.send.mock.callCount(), 1);
  assert.equal(terminal.readOutcome.mock.calls[0].arguments[0], 'terminal-turn');
  assert.equal(results[0].signalSource, 'provider-cli');
  assert.equal(results[0].text, '终端记录的答案');
  assert.equal(fs.readFileSync(f.orch().answerFileFor(1, f.sid).ready, 'utf8'), '终端记录的答案\n');
});

test('DSH 改建失败事件结束外层重试，其他会话的事件不影响本次发送', async t => {
  const f = fixture(t);
  Object.assign(f.session, { kind: 'deepseek-acp', cardRunMode: 'card' });
  const events = new EventEmitter();
  f.manager.on = events.on.bind(events);
  f.manager.removeListener = events.removeListener.bind(events);
  f.manager.waitServeFallback = () => new Promise(() => {});
  const send = t.mock.method(f.native, 'send', async () => {
    throw Object.assign(new Error('正在改回终端'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: true });
  });
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '终端未就绪' });
  await until(() => events.listenerCount('card-run-fallback-result') === 1);
  events.emit('card-run-fallback-result', { sessionId: 'another', ok: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.listenerCount('card-run-fallback-result'), 1);
  events.emit('card-run-fallback-result', { sessionId: f.sid, ok: false });
  const { results } = await task;
  const failed = results[0];
  assert.equal(send.mock.callCount(), 1);
  assert.equal(events.listenerCount('card-run-fallback-result'), 0);
  assert.equal(failed.promptDelivered, false);
  assert.equal(failed.failure.code, 'card-fallback-failed');
  assert.equal(failed.failure.retryable, true);
  assert.match(failed.failure.summary, /侧栏休眠后恢复再重试/);
});

for (const variant of ['DSH 已在改建', 'CodeAgent 发送时才启动改建']) {
  test(`终端改建失败时群卡片提示未发出并允许重试（${variant}）`, async t => {
    const f = fixture(t);
    if (variant.startsWith('DSH')) Object.assign(f.session, { kind: 'deepseek-acp', cardRunMode: 'card' });
    f.manager.serveFallbackPending = () => variant.startsWith('DSH');
    f.manager.waitServeFallback = async () => false;
    const send = t.mock.method(f.native, 'send', async () => {
      throw Object.assign(new Error('serve startup fallback'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: true });
    });
    const write = t.mock.fn();
    f.manager.writePty = write;
    const watcher = f.dispatcher.getGroupChatWatcher();
    if (variant.startsWith('DSH')) {
      const receipt = await watcher.sendToPty(f.sid, '等待改建', f.session.kind);
      assert.equal(receipt.notSent, true);
      assert.equal(receipt.sendStatus, 'rejected');
      assert.equal(receipt.error, 'card-fallback-failed');
    }
    const failed = (await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '改建没有完成' })).results[0];
    assert.equal(send.mock.callCount(), variant.startsWith('DSH') ? 0 : 1);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(failed.promptDelivered, false);
    assert.equal(failed.failure.code, 'card-fallback-failed');
    assert.equal(failed.failure.summary, '这个成员改回终端没有成功，消息没有发出；可从侧栏休眠后恢复再重试');
    const plan = require('../renderer/groupchat-answer-card-state').plan({
      message: failed, failureText: failed.failure.summary, state: f.orch().getState(),
    });
    assert.ok(plan.exposed.includes('retryFailed'));
  });
}

test('改建未成功时只显示本次原因，并给出重发或恢复后重发', async t => {
  for (const [reason, stale, code, summary, action] of [
    ['成员已被关闭', false, 'card-fallback-member-closed', '成员已被关闭', 'resumeAndRetry'],
    ['成员已休眠', false, 'card-fallback-member-suspended', '成员已休眠', 'resumeAndRetry'],
    ['启动失败', false, 'card-fallback-failed', '改回终端没有成功', 'retryFailed'],
    ['成员已被关闭', true, 'card-fallback-failed', '改回终端没有成功', 'retryFailed'],
  ]) await t.test(`${reason}${stale ? '（上次改建）' : ''}`, async sub => {
    const f = fixture(sub);
    f.manager.serveFallbackPending = () => true;
    let at;
    f.manager.waitServeFallback = async () => { at = Date.now() - (stale ? 60_000 : 0); return false; };
    f.manager.lastRebuildOutcome = sid => sid === f.sid ? { ok: false, reason, at } : null;
    const { results } = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '等该成员改建完成再发送' });
    const failed = results[0];
    const card = f.orch().state.messages.find(message => message.attemptId === failed.attemptId && message.role === 'assistant');
    assert.equal(f.requests.length, 0);
    assert.equal(failed.promptDelivered, false);
    assert.equal(card.failure.code, code);
    assert.ok(card.failure.summary.includes(summary));
    const plan = require('../renderer/groupchat-answer-card-state').plan({
      message: card, failureText: card.failure.summary, state: f.orch().getState(),
    });
    assert.equal(plan.statusText, '未发出');
    assert.ok(plan.exposed.includes(action));
    assert.ok(!plan.exposed.includes(action === 'retryFailed' ? 'resumeAndRetry' : 'retryFailed'));
  });
});

test('DSH 卡片与结构化 Claude 可识别，真实终端不走卡片直取', () => {
  assert.equal(isAcpCard({ kind: 'deepseek-acp', runtimeBackend: 'acp', cardRunMode: 'card' }), true);
  assert.equal(isAcpCard({ kind: 'deepseek-acp', runtimeBackend: 'acp', cardRunMode: 'card', cardTerminal: true }), false);
  assert.equal(isNativeMember({ runtimeBackend: 'claude-stream-json' }), true);
  assert.equal(isNativeMember({ runtimeBackend: 'claude-stream-json', channel: 'pty' }), false);
});

test('审查 P2-2 单成员重发在等原成员空闲时被停止：按已取消结算，不报「仍在处理上一条」', async t => {
  const f = fixture(t);
  failedQuestion(f, '等空闲时被停止的重发');
  let busy = true;
  f.manager.isAgentTurnActive = sid => busy && sid === f.sid;
  const retry = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '等空闲时被停止的重发', reuseTurnNum: 1,
    appendUserMessage: false, targetMemberIds: ['m1'], dispatchMode: 'retry' });
  await new Promise(resolve => setTimeout(resolve, 250));
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  const result = await retry;
  busy = false;
  assert.equal(result.status, 'cancelled', JSON.stringify(result));
});

test('负责人 #544 第 3 处：排队的这条轮到自己、等休眠成员唤醒时标「唤醒中」，唤醒完收起', async t => {
  let seen = null;
  const f = fixture(t, {}, {
    prepareTurnTargets: async () => {
      const queued = f.orch().state.messages.find(m => m.roomQueueStatus === 'queued');
      seen = queued ? queued.roomQueueWaking === true : null;
      f.session.status = 'idle';
      return {};
    },
  });
  f.session.status = 'dormant';
  const task = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '唤醒期间发的话' });
  await until(() => f.requests.length === 1);
  assert.equal(seen, true, '唤醒期间排队消息标了「唤醒中」');
  assert.ok(!f.orch().state.messages.some(m => m.roomQueueWaking), '转正后不再带标记');
  f.output('唤醒后的回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await task;
});

// ---------------------------------------------------------------- 真机 SF1（负责人 #689）：卡片成员停止要真的停下再结算
// 停止只是发出取消请求；serve 还没确认停下时，这一轮不结算、卡片显示正在停止，房间里新来的问题排在后面，等旧轮落定再发。
test('SF1 卡片成员停止未确认期间来了新问题：旧轮不提前结算，新问题排队，旧轮确认停下后才发出', async t => {
  const f = fixture(t);
  const roomId = f.meeting.id;
  const send = userInput => f.dispatcher.dispatchGroupChatTurn(roomId, { userInput, recipientSids: [f.sid] });
  const first = send('从 1 数到 500');
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.output('1 2 3 4 5 6');
  // 真实的停止：只发出取消、置 cancelling，serve 还没确认。
  t.mock.method(f.native, 'interrupt', async () => {
    f.native.active.cancelling = true;
    f.native.apply({ type: 'cancelling', threadId: f.native.threadId, turnId: f.native.active.turnId, deadlineAt: Date.now() + 15000 });
    return { ok: true, pending: true };
  });
  assert.equal(f.dispatcher.interruptMeetingTurn(roomId).ok, true);
  let firstDone = false;
  void first.then(() => { firstDone = true; });
  await delay(300);
  assert.equal(firstDone, false, '没确认停下就不结算');
  const second = send('新问题 探针-9c1e');
  await delay(200);
  assert.equal(f.requests.length, 1, '新问题不和没停住的旧轮并发');
  assert.ok(f.orch().state.messages.some(m => m.roomQueueStatus === 'queued'), '新问题在房间里排队');
  // serve 确认停下（prompt 以 cancelled 返回）。
  f.requests[0].resolve({ stopReason: 'cancelled' });
  const r1 = await first;
  assert.equal(r1.results[0].status, 'interrupted');
  await until(() => f.requests.length === 2);
  assert.match(f.requests[1].text, /探针-9c1e/);
  f.output('探针-9c1e 的回答');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  assert.equal((await second).results[0].text, '探针-9c1e 的回答');
});

test('SF1 卡片成员停止过了确认期限还没确认：按「没收到确认」收尾，不一直停在正在停止', async t => {
  const f = fixture(t);
  f.native.options.cancelTimeoutMs = 200;
  const roomId = f.meeting.id;
  const first = f.dispatcher.dispatchGroupChatTurn(roomId, { userInput: '从 1 数到 500', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.output('1 2 3');
  t.mock.method(f.native, 'interrupt', async () => {
    f.native.active.cancelling = true;
    f.native.apply({ type: 'cancelling', threadId: f.native.threadId, turnId: f.native.active.turnId, deadlineAt: Date.now() + 200 });
    return { ok: true, pending: true };
  });
  f.dispatcher.interruptMeetingTurn(roomId);
  const r1 = await Promise.race([first, delay(8000).then(() => null)]);
  assert.ok(r1, '到期后有终态，不一直挂着');
  assert.equal(r1.results[0].status, 'interrupted');
  const card = f.orch().state.messages.find(m => m.sid === f.sid && m.turnNum === r1.turnNum);
  assert.equal(card?.stopReason, 'stop_unconfirmed', JSON.stringify(card && { status: card.status, stopReason: card.stopReason }));
});

test('SF1 发送时明确没发出（消息已取消，未发送）：按「未发出」结算、写明原因、给重新发送，不归成本轮异常结束', async t => {
  const f = fixture(t);
  t.mock.method(f.native, 'send', async () => { throw Object.assign(new Error('消息已取消，未发送'), { notSent: true }); });
  const r = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新问题', recipientSids: [f.sid] });
  const card = f.orch().state.messages.find(m => m.sid === f.sid && m.turnNum === r.turnNum);
  const CardState = require('../renderer/groupchat-answer-card-state');
  const failureText = CardState.answerFailureText(card);
  const plan = CardState.plan({ message: card, opts: {}, state: { currentMode: 'idle', currentTurn: r.turnNum, turns: [] }, failureText });
  const diag = JSON.stringify({ code: card?.failure?.code, failureText, statusText: plan.statusText, exposed: plan.exposed });
  assert.equal(card?.failure?.code, 'send_not_sent', diag);
  assert.match(failureText, /没有发出/, diag);
  assert.match(failureText, /消息已取消，未发送/, '写明原因：' + diag);
  assert.doesNotMatch(failureText, /本轮异常结束/, diag);
  assert.equal(plan.statusText, '未发出', diag);
  assert.ok(plan.exposed.includes('retryFailed') && !plan.exposed.includes('extract'), diag);
});

// ---------------------------------------------------------------- 复核 f70cdd5b0（m14，负责人 #717）
async function startLongTurn(f) {
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '从 1 数到 500', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.output('1 2 3 4 5 6');
  return { first };   // 包一层：直接返回 promise 会被 await 一路等到这一轮结束
}
const cardOf = (f, r) => f.orch().state.messages.find(m => m.sid === f.sid && m.turnNum === r.turnNum);

test('复核 f70cd P0-1 停止请求本身失败（连接正好断了、取消没发出去）：不说「你停止了这一轮」，按没收到确认收尾', async t => {
  const f = fixture(t);
  const { first } = await startLongTurn(f);
  t.mock.method(f.native, 'interrupt', async () => { throw new Error('没有可确认的 ACP 活跃轮次'); });
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  const r = await Promise.race([first, delay(3000).then(() => null)]);
  assert.ok(r);
  assert.equal(cardOf(f, r)?.stopReason, 'stop_unconfirmed');
});

test('复核 f70cd P0-2 停止期限到了断线清掉 active（没确认停下）：不靠时钟误判成已确认，按没收到确认收尾', async t => {
  const f = fixture(t);
  f.native.options.cancelTimeoutMs = 300;
  const { first } = await startLongTurn(f);
  const active = f.native.active;
  t.mock.method(f.native, 'interrupt', async () => {
    active.cancelling = true;
    setTimeout(() => { f.native.active = null; }, 300);   // 期限到了断线收尾，不是确认停下
    await delay(200);                                      // /abort 本身慢
    return { ok: true, pending: true };
  });
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  const r = await Promise.race([first, delay(5000).then(() => null)]);
  assert.ok(r);
  assert.equal(cardOf(f, r)?.stopReason, 'stop_unconfirmed');
});

test('复核 f70cd P0-3 原生会话已断线、残留的 active 不算在跑：单成员重发不干等', async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '这个问题', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  f.output('答完了');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  const r1 = await first;
  // 停止超时断线后：active 残留、连接已断
  f.native.active = { id: 'stale', turnId: 'stale-turn' };
  f.native.runtime = { ...f.native.runtime, connection: 'disconnected' };
  const startedAt = Date.now();
  const retry = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '这个问题', reuseTurnNum: r1.turnNum, appendUserMessage: false,
    targetMemberIds: ['m1'], dispatchMode: 'retry', turnTimeoutMs: 2500 });
  const waited = Date.now() - startedAt;
  assert.ok(waited < 2000, '不等到超时：' + waited + 'ms ' + JSON.stringify(retry && { status: retry.status, reason: retry.reason }));
  assert.notEqual(retry?.reason, '该成员仍在处理上一条消息，本条重发未发出');
});

test('复核 f70cd P1-1 等停止确认期间点「强制结束」：不被吞掉，按已流出的半截立刻结算', async t => {
  const f = fixture(t);
  const { first } = await startLongTurn(f);
  t.mock.method(f.native, 'interrupt', async () => {
    f.native.active.cancelling = true;
    return { ok: true, pending: true };
  });
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await delay(50);
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { reason: 'force_settle' });
  const r = await Promise.race([first, delay(1500).then(() => null)]);
  assert.ok(r, '强制结束立刻生效');
  const card = cardOf(f, r);
  assert.equal(r.results[0].status, 'interrupted');
  assert.equal(card?.stopReason, 'force_settle');
  assert.match(String(card?.content || r.results[0].text || ''), /1 2 3/, '半截正文保留');
});

// ---------------------------------------------------------------- 真机 S5 二分（负责人 #720）：成员冷启动时被停，第 1 轮没投出去
// 下一轮的「新增发言」把没看过的第 1 轮用户原话带了进去、又没说已停止，成员就去回应长任务（看起来像串轮）。
test('S5 成员冷启动时被停、第 1 轮没投出去：卡片按「已停止」结算；下一轮 prompt 里第 1 轮原话带「已停止」标注、只回应新问题', async t => {
  const f = fixture(t);
  const roomId = f.meeting.id;
  let release;
  const cold = new Promise(resolve => { release = resolve; });
  const realStart = f.native.start.bind(f.native);
  f.native.start = async (...args) => { await cold; return realStart(...args); };
  const first = f.dispatcher.dispatchGroupChatTurn(roomId, { userInput: '从 1 数到 200', recipientSids: [f.sid] });
  await delay(50);
  const stop = f.dispatcher.interruptMeetingTurn(roomId);
  assert.equal(stop.pendingDispatch, true, '停在投递之前');
  release();
  const r1 = await first;
  assert.equal(f.requests.length, 0, '第 1 轮没投出去');
  const card1 = f.orch().state.messages.find(m => m.sid === f.sid && m.turnNum === r1.turnNum);
  assert.equal(card1?.status, 'interrupted', JSON.stringify(card1 && { status: card1.status, failure: card1.failure }));
  assert.equal(card1?.failure ?? null, null, '不当成出错');
  f.native.start = realStart;
  const second = f.dispatcher.dispatchGroupChatTurn(roomId, { userInput: '新问题 探针-5b2c', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  const prompt = f.requests[0].text;
  assert.match(prompt, /从 1 数到 200\n（用户已停止这一轮，不用回应这一条）/, prompt);
  assert.match(prompt, /## 用户\n新问题 探针-5b2c/);
  f.output('探针-5b2c 的回答');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  assert.equal((await second).results[0].text, '探针-5b2c 的回答');
});

// 负责人 #730：标注只给需要的人、要落盘、别误标；「## 用户」只放这一轮的新问题。
const STOP_NOTE = '（用户已停止这一轮，不用回应这一条）';
function promptParts(prompt) {
  const tail = prompt.slice(prompt.indexOf('## 用户\n') + '## 用户\n'.length); const end = tail.indexOf('\n\n请发言。'); const user = end >= 0 ? tail.slice(0, end) : tail;
  const delta = prompt.includes('## 新增发言') ? prompt.slice(prompt.indexOf('## 新增发言'), prompt.indexOf('## 用户\n')) : '';
  return { user, delta };
}
async function coldStop(f) {
  let release;
  const cold = new Promise(resolve => { release = resolve; });
  const realStart = f.native.start.bind(f.native);
  f.native.start = async (...args) => { await cold; return realStart(...args); };
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '从 1 数到 200', recipientSids: [f.sid] });
  await delay(50);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  release();
  const r1 = await first;
  f.native.start = realStart;
  return r1;
}

test('S5 第 2 轮 prompt 结构：上下文是带「已停止」标注的第 1 轮原话，「## 用户」只有第 2 轮的问题；重载状态后标注照样在', async t => {
  const f = fixture(t);
  await coldStop(f);
  f.reload();   // 重启 Hub / 成员休眠再唤醒：状态从盘上读回
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新问题 探针-5b2c', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  const { user, delta } = promptParts(f.requests[0].text);
  assert.match(delta, new RegExp('#\\d+ 你：从 1 数到 200\\n' + STOP_NOTE.replace(/[（）]/g, m => '\\' + m)), delta);
  assert.equal(user, '新问题 探针-5b2c', '「## 用户」只有第 2 轮的问题');
  assert.doesNotMatch(user, /数到 200/);
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await second;
});

test('S5 答到一半被停（成员已收到第 1 轮）：第 2 轮不再带第 1 轮原话，不受标注影响', async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '从 1 数到 200', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.output('1 2 3');
  t.mock.method(f.native, 'interrupt', async () => f.requests[0].resolve({ stopReason: 'cancelled' }));
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await first;
  const userMsg = f.orch().state.messages.find(m => m.role === 'user' && m.content === '从 1 数到 200');
  assert.equal(userMsg?.userStopped, true, '这一轮照样打标（其他成员看到时说法一致）');
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新问题', recipientSids: [f.sid] });
  await until(() => f.requests.length === 2);
  const { user, delta } = promptParts(f.requests[1].text);
  assert.doesNotMatch(delta, /数到 200/, '成员已经看过，不再带进上下文');
  assert.equal(user, '新问题');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  await second;
});

for (const reason of ['force_settle', 'hub_restart']) test(`S5 别误标：${reason} 不给这一轮打「已停止」`, async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '一个问题', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  t.mock.method(f.native, 'interrupt', async () => f.requests[0].resolve({ stopReason: 'cancelled' }));
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { reason });
  await Promise.race([first, delay(2000)]);
  const userMsg = f.orch().state.messages.find(m => m.role === 'user' && m.content === '一个问题');
  assert.notEqual(userMsg?.userStopped, true);
});

// ---------------------------------------------------------------- 复核 b3e000f83 / 55b83ad37（负责人 #734 / #738）
test('复核 b3e P1-2 没先点停止、直接强制结束：同步结算（抢救不会改走跳过），半截正文保留', async t => {
  const f = fixture(t);
  const { first } = await startLongTurn(f);
  t.mock.method(f.native, 'interrupt', async () => ({ ok: true, pending: true }));
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { reason: 'force_settle' });
  assert.equal(f.dispatcher.getActiveWatchers().has(f.sid), false, '同步结算，抢救看到的已经是结算好的');
  const r = await first;
  assert.equal(r.results[0].status, 'interrupted');
  assert.match(String(cardOf(f, r)?.content || ''), /1 2 3/);
});

test('复核 55b P1-1 房间已空闲时晚点了停止：不给已经正常答完的上一轮打「已停止」', async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '正常的问题', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  f.output('答完了');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await first;
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  const userMsg = f.orch().state.messages.find(m => m.role === 'user' && m.content === '正常的问题');
  assert.notEqual(userMsg?.userStopped, true);
});

test('复核 55b P1-2 发送前被停但 sendToPty 返回 stopped（不是抛错）：同样按「已停止（成员还没收到）」结算', async t => {
  const f = fixture(t);
  // 用户在发送前检查期间点了停止（#798 起要求这一轮确实被停过，sendToPty 的 stopped 不再单独算用户停止）。
  t.mock.method(f.native, 'send', async () => {
    f.dispatcher.interruptMeetingTurn(f.meeting.id);
    return { ok: false, stopped: true, notSent: true, sendStatus: 'stopped', reason: '派工已暂停或取消，本条未提交' };
  });
  const r = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新问题', recipientSids: [f.sid] });
  const card = cardOf(f, r);
  assert.equal(card?.status, 'interrupted', JSON.stringify(card && { status: card.status, failure: card.failure }));
  assert.equal(card?.stopReason, 'stopped_before_send');
  assert.equal(card?.failure ?? null, null);
});

test('#798 sendToPty 返回 stopped 但这一轮没人停（等模型确认被撤、会话执行身份变了）：按「这条没有发出」失败结算，不冒充已停止', async t => {
  const f = fixture(t);
  t.mock.method(f.native, 'send', async () => ({ ok: false, stopped: true, notSent: true, sendStatus: 'stopped', message: '会话或派工已取消，本条消息未发送。' }));
  const r = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '新问题', recipientSids: [f.sid] });
  const card = cardOf(f, r);
  assert.equal(card?.status, 'errored', JSON.stringify(card && { status: card.status, stopReason: card.stopReason }));
  assert.notEqual(card?.stopReason, 'stopped_before_send');
  assert.equal(card?.failure?.code, 'send_not_sent');
});

test('复核 55b P2-1 / 文案：停在投出去之前的卡片写「成员还没收到这条」，不给「提取」', () => {
  const CardState = require('../renderer/groupchat-answer-card-state');
  const message = { id: 'a1', role: 'assistant', sid: 's1', turnNum: 1, status: 'interrupted', content: '', stopReason: 'stopped_before_send' };
  const plan = CardState.plan({ message, opts: {}, state: { currentMode: 'idle', currentTurn: 1, turns: [] }, failureText: CardState.answerFailureText(message) });
  assert.equal(plan.statusText, '已停止：你停止了这一轮（成员还没收到这条）');
  assert.ok(!plan.exposed.includes('extract'), JSON.stringify(plan.exposed));
});

test('复核 55b P1-1(b) 第 2 轮还在唤醒成员（没 beginTurn）时点停止：不给已经正常答完的第 1 轮打「已停止」', async t => {
  let releaseWake = null, wakeCalls = 0;
  const f = fixture(t, {}, { prepareTurnTargets: () => (++wakeCalls === 2 ? new Promise(resolve => { releaseWake = resolve; }) : null) });
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '正常的第一个问题', recipientSids: [f.sid] });
  await until(() => f.requests.length === 1);
  f.native.acknowledge();
  f.output('答完了');
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await first;
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二个问题', recipientSids: [f.sid] });
  await until(() => !!releaseWake);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  releaseWake({ interrupted: true });
  await second;
  const turn1 = f.orch().state.messages.find(m => m.role === 'user' && m.content === '正常的第一个问题');
  assert.notEqual(turn1?.userStopped, true, '已经答完的第 1 轮不打标');
});

// ---------------------------------------------------------------- 并入 main bf9fb7442（负责人 #793）：main 的「启动中可停止」与群聊冷启动停止统一成一套
// 卡片成员真的还在启动（connecting、bootstrapping、还没有回合）。
function startingCard(f, { rejectOnClose = false } = {}) {
  let release, fail;
  const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  const realStart = f.native.start.bind(f.native);
  const connected = f.native.runtime.connection;
  f.native.runtime = { ...f.native.runtime, connection: 'connecting' };
  f.native.bootstrapping = true;
  f.native.client.close = () => { if (rejectOnClose) fail(new Error('ACP 进程已退出')); };
  f.native.start = async (...args) => {
    await gate;
    f.native.bootstrapping = false;
    f.native.runtime = { ...f.native.runtime, connection: connected };
    f.native.start = realStart;
    return realStart(...args);
  };
  return { release };
}

test('并入 main：整房停止打到还在启动的卡片成员时不取消它的启动，这一轮仍按「已停止（成员还没收到这条）」结算', async t => {
  const f = fixture(t);
  const { release } = startingCard(f);
  const interrupt = t.mock.method(f.native, 'interrupt');
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '从 1 数到 200', recipientSids: [f.sid] });
  await delay(50);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  assert.equal(interrupt.mock.callCount(), 0, '不调 interrupt（main 的 interrupt 在启动中会取消启动、杀掉成员进程）');
  assert.notEqual(f.native.startCancelRequested, true);
  release();
  const r = await first;
  assert.equal(f.requests.length, 0, '没投出去');
  const card = cardOf(f, r);
  assert.equal(card?.status, 'interrupted');
  assert.equal(card?.stopReason, 'stopped_before_send');
});

test('并入 main：群聊冷启动时在成员卡片上点停止（取消启动）：这一轮按「已停止（成员还没收到这条）」结算，不报「未发出」', async t => {
  const f = fixture(t);
  startingCard(f, { rejectOnClose: true });
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '从 1 数到 200', recipientSids: [f.sid] });
  await delay(50);
  assert.deepEqual(await f.native.interrupt(), { ok: true, cancelledStart: true });
  const r = await first;
  assert.equal(f.requests.length, 0);
  const card = cardOf(f, r);
  assert.equal(card?.status, 'interrupted', JSON.stringify(card && { status: card.status, failure: card.failure, stopReason: card.stopReason }));
  assert.equal(card?.stopReason, 'stopped_before_send');
  assert.equal(card?.failure ?? null, null);
});

test('并入 main：取消启动只算这一次——之后再派的一轮遇到还没重新启动的成员，照常报「未发出」，不冒充已停止', async t => {
  const f = fixture(t);
  startingCard(f, { rejectOnClose: true });
  const cancelled = f.native.start();
  await f.native.interrupt();
  await assert.rejects(cancelled);
  const dead = cancelled;
  f.native.start = () => dead;   // 和 main 一样：取消后 ready 停在失败上，等用户点「重新启动」
  const r = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '下一轮', recipientSids: [f.sid] });
  const card = cardOf(f, r);
  assert.notEqual(card?.stopReason, 'stopped_before_send', JSON.stringify(card && { status: card.status, stopReason: card.stopReason }));
  assert.equal(card?.status, 'errored');
});
