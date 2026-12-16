'use strict';
// 负责人 #879 / #885（真机 S31M，final3b）：Claude 卡片 + DSH 终端的混合群，Hub 重启后两名成员都休眠；群发时只唤醒了 Claude（原生成员），
// DSH 终端成员仍在休眠，却被静默跳过，卡片干等 300 秒没有任何提示。
// 修法：路由按「醒着 + 休眠」的全体成员解；解出的目标里唤醒后仍在休眠的立刻结算「没唤醒、这条没发给它」，卡片给「恢复后重发」。
// 真实语义（#885 P0-1）：真实 SessionManager.getSession 对休眠会话返回 undefined（suspendSession 从内存删掉），休眠成员只能从
// loadSessionMeta（磁盘会话记录）读到。用真实 tier-member-wake.prepareTurn + 真实 dispatcher。
// #827（2026-12-16）起，因 Hub 重启而休眠的终端成员也先唤醒再派发（#827-* 用例）；「没唤醒 → 立刻结算 + 恢复后重发」这条路
// 仍用于没被唤醒的成员（手动休眠等），#885-1/2/3/6 改用手动休眠的 DSH 覆盖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const quiet = { log() {}, warn() {}, error() {} };
const CLAUDE_META = { kind: 'claude', title: 'Claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured', channel: 'structured', suspendReason: 'shutdown-cancelled' };
const DSH_META = { kind: 'deepseek-acp', title: 'DSH', suspendReason: 'shutdown-cancelled' };

// awake：开跑前已经醒着（在内存里）的成员；其余成员只在磁盘记录里（getSession → undefined）。
function fixture(t, { awake = [], meetingExtra = {}, inMemoryDormant = [], dshReason = 'user-suspend', resumeOk = true } = {}) {
  const gc = require('../core/group-chat-orchestrator');
  const watcher = require('../core/group-chat-watcher');
  const answers = require('../core/group-answer-files');
  const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
  const { createTierMemberWake } = require('../main/groupchat/tier-member-wake');
  const origEnabled = answers.enabled, origInit = watcher.init, origSend = watcher.sendToPty;
  answers.enabled = () => false; watcher.init = () => {};
  const sends = [];
  // 醒着的成员这一轮按「这条没有发出」立即结束，测试不用等回答。
  watcher.sendToPty = async sid => { sends.push(sid); return { ok: false, notSent: true, reason: 'cli-not-ready' }; };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dormant-target-'));
  t.after(() => { answers.enabled = origEnabled; watcher.init = origInit; watcher.sendToPty = origSend; fs.rmSync(dataDir, { recursive: true, force: true }); });
  const meeting = { id: 'meet-' + path.basename(dataDir), title: 'mix', groupChat: true, subSessions: ['sid-claude', 'sid-dsh'],
    participants: [0, 1], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }], ...meetingExtra };
  const metas = { 'sid-claude': CLAUDE_META, 'sid-dsh': { ...DSH_META, suspendReason: dshReason } };
  const sessions = new Map();
  for (const sid of awake) sessions.set(sid, { id: sid, kind: metas[sid].kind, title: metas[sid].title, status: 'idle' });
  for (const sid of inMemoryDormant) sessions.set(sid, { id: sid, kind: metas[sid].kind, title: metas[sid].title, status: 'dormant' });
  const getSession = sid => sessions.get(sid);
  const loadSessionMeta = sid => metas[sid] || null;
  const resumed = [];
  const wakeEvents = [];
  const wake = createTierMemberWake({ isEnabled: () => false, getSession, loadMeta: loadSessionMeta,
    resumeSession: async meta => { resumed.push(meta.hubId); if (resumeOk === false || (Array.isArray(resumeOk) && !resumeOk.includes(meta.hubId))) return false; sessions.set(meta.hubId, { id: meta.hubId, kind: meta.kind, title: meta.title, status: 'idle' }); return true; },
    emit: (channel, payload) => wakeEvents.push(payload), logger: quiet, getConfig: () => ({}) });
  const rendered = [];
  const tap = new EventEmitter(); tap.clearStreamingBuf = () => {}; tap.clearLastTokens = () => {};
  const dispatcher = createGroupChatDispatcher({ meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null) },
    groupchat: { ...gc, buildSystemPromptText: () => '' }, getHubDataDir: () => dataDir, loadSessionMeta,
    sessionManager: { getSession, getGroupChatReady: () => true, writeToSession() {}, getNativeClaude: () => null, getNativeCodex: () => null },
    logger: quiet, sendToRenderer: (channel, payload) => rendered.push({ channel, payload }), transcriptTap: tap, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, prepareTurnTargets: (m, args) => wake.prepareTurn(m, args) });
  const outcome = (result, sid) => (result.results || result.turn?.results || []).find(r => r.sid === sid);
  return { dispatcher, meeting, sends, resumed, wakeEvents, rendered, outcome };
}
function assertNotWoken(f, result) {
  const dsh = f.outcome(result, 'sid-dsh');
  assert.ok(dsh, `DSH 要在本轮结果里有结论：${JSON.stringify(result).slice(0, 300)}`);
  assert.equal(dsh.status, 'errored');
  assert.equal(dsh.failure.code, 'card-fallback-member-suspended');
  assert.equal(dsh.failure.action, 'resume_then_retry', '卡片按钮是「恢复后重发」');
  assert.match(dsh.failure.detail, /休眠、没有被唤醒，这条没有发给它/);
  const pushed = f.rendered.find(e => e.channel === 'groupchat-partial-update' && e.payload?.sid === 'sid-dsh');
  assert.ok(pushed, 'DSH 的结论当场推给卡片');
  return dsh;
}

test('#885-1 混合群重启后群发（两名都只在磁盘记录里，DSH 是手动休眠的）：只唤醒 Claude；DSH 立刻结算「没唤醒」，给「恢复后重发」，卡片写具体原因、不露「提取」', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const at = Date.now();
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '大家好', recipientSids: ['sid-claude', 'sid-dsh'] });
  assert.ok(Date.now() - at < 5000, '不干等');
  assert.deepEqual(f.resumed, ['sid-claude'], '手动休眠的 DSH 不顺手唤醒');
  assert.equal(f.wakeEvents[0].count, 1, '横幅「正在唤醒 1 位」与实际一致');
  assert.deepEqual(f.sends, ['sid-claude'], '休眠的 DSH 不派发');
  const dsh = assertNotWoken(f, result);
  const card = require('../renderer/groupchat-answer-card-state');
  const message = { sid: 'sid-dsh', turnNum: 1, status: 'errored', failure: dsh.failure };
  const failureText = card.answerFailureText(message);
  assert.match(failureText, /休眠、没有被唤醒，这条没有发给它/, '卡片显示具体原因（P2）');
  const view = card.plan({ message, state: { currentMode: 'idle', currentTurn: 1 }, failureText });
  assert.ok(view.exposed.includes('resumeAndRetry'), JSON.stringify(view.exposed));
  assert.ok(!view.exposed.includes('extract'), '没发出去，不给「提取」');
});

test('#885-2 Claude 醒着、只点亮手动休眠的 DSH：不再报「请先勾选成员」，立刻结算 DSH「没唤醒」', { timeout: 20000 }, async t => {
  const f = fixture(t, { awake: ['sid-claude'] });
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', recipientSids: ['sid-dsh'] });
  assert.deepEqual(f.sends, [], '不派发');
  assert.deepEqual(f.resumed, [], '唤醒口径不变');
  assertNotWoken(f, result);
});

test('#885-3 头像全亮、Claude 醒着、正文 @手动休眠的 DSH：不错发给 Claude，DSH 立刻结算「没唤醒」', { timeout: 20000 }, async t => {
  const f = fixture(t, { awake: ['sid-claude'] });
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '@DSH 帮我看下', recipientSids: ['sid-claude', 'sid-dsh'] });
  assert.deepEqual(f.sends, [], '只 @DSH 的消息不发给 Claude');
  assertNotWoken(f, result);
});

test('#885-4 编排房：头像只勾了 Claude、正文提到 @DSH，没勾选的休眠 DSH 不被误结算', { timeout: 20000 }, async t => {
  // 内存里留着休眠记录的情形（in-memory dormant），旧代码会把它当成点名目标误结算。
  const f = fixture(t, { awake: ['sid-claude'], inMemoryDormant: ['sid-dsh'], meetingExtra: { orchestration: { enabled: true } } });
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '请参考 @DSH 上次的意见', recipientSids: ['sid-claude'] });
  assert.deepEqual(f.sends, ['sid-claude']);
  assert.equal(f.outcome(result, 'sid-dsh'), undefined, '没勾选的 DSH 不出现在本轮结果里');
  assert.ok(!f.rendered.some(e => e.channel === 'groupchat-partial-update' && e.payload?.sid === 'sid-dsh'));
});

test('#885-6 整组发送（不带头像快照）：手动休眠的成员同样结算「没唤醒」+「恢复后重发」，不再是旧的缺席 session_not_ready', { timeout: 20000 }, async t => {
  const f = fixture(t, { awake: ['sid-claude'] });
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '大家好' });
  assert.deepEqual(f.sends, ['sid-claude']);
  assertNotWoken(f, result);
});

test('#827-1 混合群重启后群发（两名都只在磁盘记录里）：Claude 与终端 DSH 都先唤醒，两人都派发', { timeout: 20000 }, async t => {
  const f = fixture(t, { dshReason: 'shutdown-cancelled' });
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '大家好', recipientSids: ['sid-claude', 'sid-dsh'] });
  assert.deepEqual([...f.resumed].sort(), ['sid-claude', 'sid-dsh']);
  assert.equal(f.wakeEvents[0].count, 2, '横幅「正在唤醒 2 位」');
  assert.deepEqual([...f.sends].sort(), ['sid-claude', 'sid-dsh']);
  const dsh = f.outcome(result, 'sid-dsh');
  assert.notEqual(dsh && dsh.failure && dsh.failure.code, 'card-fallback-member-suspended', '不再结算成「没唤醒」');
});

test('#827-2 Claude 醒着、正文 @重启休眠的 DSH：唤醒 DSH 并只发给它', { timeout: 20000 }, async t => {
  const f = fixture(t, { awake: ['sid-claude'], dshReason: 'process-exit' });
  await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '@DSH 帮我看下', recipientSids: ['sid-claude', 'sid-dsh'] });
  assert.deepEqual(f.resumed, ['sid-dsh']);
  assert.deepEqual(f.sends, ['sid-dsh'], '只 @DSH 的消息不发给 Claude');
});

test('#827-3 编排房：只勾 Claude、正文 @重启休眠的 DSH：不唤醒 DSH，Claude 照常收到（DSH 恢复成功或失败都一样）', { timeout: 20000 }, async t => {
  for (const resumeOk of [true, false]) {
    const f = fixture(t, { awake: ['sid-claude'], dshReason: 'shutdown-cancelled', resumeOk, meetingExtra: { orchestration: { enabled: true } } });
    const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '请参考 @DSH 上次的意见', recipientSids: ['sid-claude'] });
    assert.deepEqual(f.resumed, [], `resumeOk=${resumeOk}：没勾选的 DSH 不唤醒`);
    assert.deepEqual(f.sends, ['sid-claude'], `resumeOk=${resumeOk}：Claude 照常收到`);
    assert.notEqual(result.wakeFailed, true);
  }
});

test('#827-4 Claude 醒着、只点重启休眠的 DSH、DSH 唤醒失败：不整轮失败，DSH 单独结算并给「恢复后重发」', { timeout: 20000 }, async t => {
  const f = fixture(t, { awake: ['sid-claude'], dshReason: 'shutdown-cancelled', resumeOk: false });
  const result = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', recipientSids: ['sid-dsh'] });
  assert.deepEqual(f.resumed, ['sid-dsh'], '先试着唤醒');
  assert.notEqual(result.wakeFailed, true, '不再整轮失败：' + JSON.stringify(result).slice(0, 200));
  assert.deepEqual(f.sends, [], '不发给 Claude');
  assertNotWoken(f, result);
});

test('#885-5 纯终端群点「恢复后重发」：刚恢复、还在启动（starting）的 DSH 不报 member_busy，直接重发这条', async t => {
  const answers = require('../core/group-answer-files');
  const origEnabled = answers.enabled; answers.enabled = () => true;
  t.after(() => { answers.enabled = origEnabled; });
  const meeting = { id: 'room-term', groupChat: true, subSessions: ['sid-dsh'], participants: [0], slotSpecs: [{ memberId: 'm1' }] };
  const failure = { code: 'card-fallback-member-suspended', action: 'resume_then_retry', retryable: true, autoRetry: false };
  const orch = { state: { currentTurn: 1, pendingPrompts: {}, messages: [
    { role: 'user', turnNum: 1, content: '你好' },
    { role: 'assistant', sid: 'sid-dsh', turnNum: 1, status: 'errored', failure },
  ] } };
  // 刚被「恢复后重发」唤醒：DshCliSession 还在启动。
  const session = { id: 'sid-dsh', kind: 'deepseek-acp', agentRuntime: 'pty', status: 'idle', cliRuntime: { state: 'starting', connection: 'starting' } };
  const dispatched = [];
  const ipc = new Map();
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (key, fn) => ipc.set(key, fn), on() {} }, {
    dispatchGroupChatTurn: async (_id, args) => { dispatched.push(args); return {}; },
    getHubDataDir: () => os.tmpdir(), getActiveWatchers: () => new Map(), groupchat: { getOrchestrator: () => orch },
    groupChatWatcher: {}, logger: quiet, meetingManager: { getMeeting: () => meeting }, roomHasCard: () => false,
    sendToRenderer() {}, sessionManager: { getSession: () => session }, transcriptTap: new EventEmitter(),
  });
  const r = await ipc.get('groupchat:resend-member')({}, { meetingId: meeting.id, sid: 'sid-dsh', turnNum: 1 });
  assert.notEqual(r.reason, 'member_busy', JSON.stringify(r));
  assert.equal(r.ok, true);
  assert.deepEqual(dispatched.map(a => a.targetMemberIds), [['m1']]);
  // 对照：不是「恢复后重发」的卡片，成员在启动时照旧按 member_busy 确认。
  orch.state.messages[1] = { role: 'assistant', sid: 'sid-dsh', turnNum: 1, status: 'errored', failure: { code: 'provider_error', action: 'inspect_then_retry' } };
  const r2 = await ipc.get('groupchat:resend-member')({}, { meetingId: meeting.id, sid: 'sid-dsh', turnNum: 1 });
  assert.equal(r2.reason, 'member_busy');
});
