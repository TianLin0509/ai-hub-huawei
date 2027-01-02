'use strict';
// AI 群聊协作体验升级回归测试（2027-01-02）：
// 覆盖 5 项体验升级与「默认并行快答零回归 / 运行中插话不丢已有回复」底线：
//   1. 默认并行模式零回归（多 AI 同时收到提问，不串行等待）
//   3. 运行中插话排队（queue 不打断正在生成）与显式局部打断（interrupt 只打断未完成成员、保留已答完回复、未 @ 不重问已答完成员）及单成员停止
//   4. 右键 AI 头像快捷 @ 插入与菜单接线
//   5. 临时职责帽去重（多次切换与历史残留彻底收敛成唯一一份，保留用户提问正文）
//   6. 负责人统筹自选非 CodeAgent 工具（默认仍 CodeAgent 不增步，自选 Claude/Codex/DSH 可创建并带队）
//   7. 在跑一览与助理可见活跃 AI 群聊，点击群聊行直接跳转 selectMeeting
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const delay = require('node:timers/promises').setTimeout;

const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { registerGroupchatTurnIpc } = require('../main/ipc/groupchat-turn-handlers');
const gc = require('../core/group-chat-orchestrator');
const { MeetingRoomManager } = require('../core/meeting-room');
const meetingStore = require('../core/meeting-store');
const {
  REPLY_MODE_PARALLEL,
  REPLY_MODE_RELAY,
  normalizeReplyMode,
  resolveRelayTargets,
  buildRelayPromptSection,
  resolveInterruptFollowUpSids,
} = require('../core/groupchat-relay');
const {
  dedupeAndReplaceDutyHatBlock,
  insertMentionToken,
  moveRelayOrderItem,
  computeDutyHatOrder,
  normalizeLeadKindOptions,
} = require('../renderer/groupchat-collab-helpers');
const { buildRunningOverview, createRunningOverview } = require('../core/running-overview');
const { HubTools } = require('../core/company-assistant/hub-tools');
const { createTeamService } = require('../main/team/service');
const { registerTeamIpc } = require('../main/ipc/team-handlers');
const { createTreeOps } = require('../renderer/sidebar-tree-ops');

const quiet = { log() {}, warn() {}, error() {} };
const until = async (pred, label, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await delay(10);
  }
  assert.fail(`等待超时：${label}`);
};

// 轻量可控原生 Claude 成员桩：不启动真实 CLI、零凭据、零网络，精确控制每次回复时机与中断行为。
function makeFakeNativeMember(sid, { onSend = null } = {}) {
  const emitter = new EventEmitter();
  let seq = 0;
  let active = null;
  const records = new Map();
  const sends = [];
  const runtime = { state: 'idle', connection: 'connected', turnId: null, cancellation: null, requests: [] };

  const settleCurrent = (status, finalText = '', error = null) => {
    if (!active) return false;
    const rec = active;
    active = null;
    rec.status = status;
    rec.finalText = finalText;
    rec.completedAt = Date.now();
    runtime.state = status === 'failed' ? 'failed' : status === 'interrupted' ? 'interrupted' : 'completed';
    runtime.cancellation = null;
    emitter.emit('state', { ...runtime });
    emitter.emit('lifecycle', { type: status, clientSubmissionId: rec.id });
    return true;
  };

  const api = Object.assign(emitter, {
    id: sid,
    runtime,
    records,
    sends,
    closed: false,
    async start() { return true; },
    async submit(prompt, opts = {}) {
      const id = opts.clientSubmissionId || `sub-${sid}-${++seq}`;
      const userMessageId = `um-${sid}-${seq}`;
      const fingerprint = `fp-${seq}-${String(prompt || '').length}`;
      const rec = {
        id,
        sid,
        prompt: String(prompt || ''),
        userMessageId,
        fingerprint,
        status: 'running',
        accepted: true,
        started: true,
        acceptedAt: Date.now(),
        startedAt: Date.now(),
        finalText: '',
        turnId: `turn-${sid}-${seq}`,
      };
      records.set(id, rec);
      active = rec;
      runtime.state = 'running';
      runtime.turnId = rec.turnId;
      sends.push({ id, sid, prompt: rec.prompt, at: Date.now() });
      emitter.emit('state', { ...runtime });
      if (typeof onSend === 'function') onSend(rec, api);
      return {
        ok: true,
        sendStatus: 'ok',
        acknowledgementSource: 'claude-stream-json',
        clientSubmissionId: id,
        userMessageId,
        promptFingerprint: fingerprint,
        turnId: rec.turnId,
      };
    },
    async interrupt() {
      if (!active) return { ok: true, interrupted: false };
      settleCurrent('interrupted', active.partialText || '');
      return { ok: true, interrupted: true };
    },
    complete(text) { return settleCurrent('completed', text); },
    fail(err) { return settleCurrent('failed', '', err); },
    stream(partial) {
      if (!active) return;
      active.partialText = partial;
      emitter.emit('stream-delta', { clientSubmissionId: active.id, text: partial });
    },
    async close() { api.closed = true; },
  });
  Object.defineProperty(api, 'active', { get: () => active, enumerable: true });
  return api;
}

function createDispatcherFixture(t, { replyMode = REPLY_MODE_PARALLEL, relayOrder = null, memberCount = 3, onSend = null } = {}) {
  const answers = require('../core/group-answer-files');
  const origAnswersEnabled = answers.enabled;
  answers.enabled = () => false;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-collab-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    answers.enabled = origAnswersEnabled;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sids = Array.from({ length: memberCount }, (_, i) => `sid-m${i + 1}`);
  const slotSpecs = sids.map((_, i) => ({ memberId: `m${i + 1}`, kind: 'claude', title: `成员${i + 1}` }));
  const meeting = {
    id: 'meet-' + path.basename(dir),
    title: '协作升级测试群',
    groupChat: true,
    scene: 'general',
    subSessions: sids,
    participants: sids.map((_, i) => i),
    slotSpecs,
    replyMode,
    relayOrder,
  };
  const sessions = new Map();
  const natives = new Map();
  for (let i = 0; i < sids.length; i += 1) {
    const sid = sids[i];
    sessions.set(sid, {
      id: sid,
      kind: 'claude',
      title: `成员${i + 1}`,
      status: 'idle',
      meetingId: meeting.id,
      groupChatMember: true,
      runtimeBackend: 'claude-stream-json',
      channel: 'structured',
      channelPrimary: 'structured',
    });
    natives.set(sid, makeFakeNativeMember(sid, { onSend }));
  }

  const emitted = [];
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const sessionManager = Object.assign(new EventEmitter(), {
    getSession: sid => sessions.get(sid) || null,
    getAllSessions: () => [...sessions.values()],
    getNativeClaude: sid => natives.get(sid) || null,
    getNativeSession: () => null,
    getNativeCodex: () => null,
    getGroupChatReady: () => true,
    isAgentTurnActive: sid => !!natives.get(sid)?.active,
    writeToSession() {},
  });
  const dispatcher = createGroupChatDispatcher({
    groupchat: { ...gc, getOrchestrator: () => orch, buildSystemPromptText: () => '' },
    getHubDataDir: () => dataDir,
    meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null), getAllMeetings: () => [meeting] },
    logger: quiet,
    sendToRenderer: (ch, payload) => emitted.push({ ch, payload }),
    transcriptTap: tap,
    sessionManager,
    isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {},
  });

  // 替换 groupChatWatcher.sendToPty 让 native 成员通过我们的可控假 submit 立即投递
  const watcher = dispatcher.getGroupChatWatcher();
  const origSendToPty = watcher.sendToPty;
  watcher.sendToPty = async (sid, prompt, _kind, opts = {}) => {
    if (typeof opts.shouldSubmit === 'function' && !opts.shouldSubmit()) {
      return { ok: false, notSent: true, stopped: true, reason: 'stopped_before_send' };
    }
    const native = natives.get(sid);
    if (!native) return { ok: false, notSent: true, reason: 'no_native' };
    return native.submit(prompt, opts);
  };
  t.after(() => { watcher.sendToPty = origSendToPty; });

  return { dir, dataDir, meeting, sids, sessions, natives, orch, dispatcher, emitted };
}

test('1. 默认并行模式零回归：三名成员同时收到提问，不互相等待', async t => {
  const f = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 3 });
  assert.equal(normalizeReplyMode(undefined), REPLY_MODE_PARALLEL);

  const turnPromise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '并行评估这个架构方案',
    recipientSids: f.sids,
  });

  // 在任何一位成员都还没答完之前，三名成员都必须已同时收到提问
  await until(() => f.sids.every(sid => f.natives.get(sid).sends.length === 1), '三名成员同时收到提问');
  assert.equal(f.natives.get('sid-m1').sends.length, 1);
  assert.equal(f.natives.get('sid-m2').sends.length, 1);
  assert.equal(f.natives.get('sid-m3').sends.length, 1);

  // 反序答完也照常结算
  f.natives.get('sid-m3').complete('成员3 的并行结论');
  f.natives.get('sid-m1').complete('成员1 的并行结论');
  f.natives.get('sid-m2').complete('成员2 的并行结论');

  const res = await turnPromise;
  assert.equal(res.status, 'completed');
  assert.equal(res.results.filter(r => r.status === 'completed').length, 3);
});

test('2. 可选「按序接力」模式：严格按序发言并把前序结论传给下一位，支持自定义顺序与持久化', async t => {
  const prevHubDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm188-mstore-'));
  process.env.CLAUDE_HUB_DATA_DIR = storeDir;
  let createdId = null;
  t.after(() => {
    if (createdId) meetingStore.cancelDirty(createdId);
    if (prevHubDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevHubDataDir;
    fs.rmSync(storeDir, { recursive: true, force: true });
  });
  const mgr = new MeetingRoomManager();
  const created = mgr.createMeeting({ title: '接力群', mode: 'general' });
  createdId = created.id;
  assert.equal(created.replyMode, 'parallel', '新建群聊默认必须是并行讨论');
  assert.equal(created.relayOrder, null);
  mgr.addSubSession(created.id, 's1');
  mgr.addSubSession(created.id, 's2');
  mgr.addSubSession(created.id, 's3');
  const updated = mgr.updateMeeting(created.id, { replyMode: 'relay', relayOrder: ['s3', 's1', 's2'] });
  assert.equal(updated.replyMode, 'relay');
  assert.deepEqual(updated.relayOrder, ['s3', 's1', 's2']);
  mgr.removeSubSession(created.id, 's1');
  const afterRemove = mgr.getMeeting(created.id);
  assert.deepEqual(afterRemove.relayOrder, ['s3', 's2'], '移除成员同步清理 relayOrder');
  meetingStore.saveMeetingFile(created.id, afterRemove);
  const loadedFromDisk = meetingStore.loadMeetingFile(created.id);
  assert.equal(loadedFromDisk.replyMode, 'relay', 'meeting-store 磁盘持久化保留 replyMode');
  assert.deepEqual(loadedFromDisk.relayOrder, ['s3', 's2'], 'meeting-store 磁盘持久化保留 relayOrder');
  const mgr2 = new MeetingRoomManager();
  mgr2.restoreMeeting(loadedFromDisk);
  const restored = mgr2.getMeeting(created.id);
  assert.equal(restored.replyMode, 'relay');
  assert.deepEqual(restored.relayOrder, ['s3', 's2']);

  const sampleMembers = [
    { sid: 's1', memberId: 'm1', displayName: '成员1' },
    { sid: 's2', memberId: 'm2', displayName: '成员2' },
    { sid: 's3', memberId: 'm3', displayName: '成员3' },
  ];
  assert.deepEqual(
    resolveRelayTargets({ targetMembers: sampleMembers, relayOrder: ['s3', 's1'] }).map(m => m.sid),
    ['s3', 's1', 's2'],
  );
  assert.deepEqual(
    resolveRelayTargets({ targetMembers: sampleMembers, dutyHatOrder: ['s2', 's3', 's1'] }).map(m => m.sid),
    ['s2', 's3', 's1'],
  );
  assert.deepEqual(
    resolveRelayTargets({
      targetMembers: [sampleMembers[1], sampleMembers[0]],
      relayOrder: ['s1', 's2'],
      explicitMentionOrder: true,
    }).map(m => m.sid),
    ['s2', 's1'],
    '显式 @ 顺序优先生效',
  );
  assert.match(
    buildRelayPromptSection({
      stepIndex: 1,
      totalSteps: 3,
      priorReplies: [{ step: 1, speaker: '成员3', text: '前序结论 Alpha' }],
      remainingMembers: [sampleMembers[1]],
    }),
    /前序结论 Alpha/,
  );

  // 2c. 真实 dispatcher 按序接力：顺序 s3 -> s1 -> s2，确认后一位拿到前序结论且不提前派发
  const sendOrder = [];
  const f = createDispatcherFixture(t, {
    replyMode: REPLY_MODE_RELAY,
    relayOrder: ['sid-m3', 'sid-m1', 'sid-m2'],
    memberCount: 3,
    onSend: (rec) => { sendOrder.push(rec.sid); },
  });

  const turnPromise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '按职责依次评审这个发布方案',
    recipientSids: f.sids,
  });

  await until(() => sendOrder.length === 1, '第 1 位（m3）先收到提问');
  await delay(60);
  assert.deepEqual(sendOrder, ['sid-m3'], '第 1 位未答完前绝不提前派发第 2/3 位');
  assert.match(f.natives.get('sid-m3').sends[0].prompt, /按序接力（第 1\/3 位发言）/);

  f.natives.get('sid-m3').complete('M3_UNIQUE_CONCLUSION_先核对底数');
  await until(() => sendOrder.length === 2, '第 2 位（m1）在 m3 答完后才收到提问');
  await delay(60);
  assert.deepEqual(sendOrder, ['sid-m3', 'sid-m1']);
  const m1Prompt = f.natives.get('sid-m1').sends[0].prompt;
  assert.match(m1Prompt, /M3_UNIQUE_CONCLUSION_先核对底数/, '第 2 位 prompt 包含第 1 位的回答结论');
  assert.match(m1Prompt, /按序接力（第 2\/3 位发言）/);
  // 验证不重复拼两遍同一结论
  assert.equal(m1Prompt.split('M3_UNIQUE_CONCLUSION_先核对底数').length - 1, 1, '前序结论只出现一次，不重复冗余');

  f.natives.get('sid-m1').complete('M1_UNIQUE_CONCLUSION_反方挑出边界风险');
  await until(() => sendOrder.length === 3, '第 3 位（m2）在 m1 答完后收到提问');
  const m2Prompt = f.natives.get('sid-m2').sends[0].prompt;
  assert.match(m2Prompt, /M3_UNIQUE_CONCLUSION_先核对底数/, '第 3 位看到第 1 位结论');
  assert.match(m2Prompt, /M1_UNIQUE_CONCLUSION_反方挑出边界风险/, '第 3 位看到第 2 位结论');

  f.natives.get('sid-m2').complete('M2_UNIQUE_FINAL_综合裁判拍板');
  const res = await turnPromise;
  assert.equal(res.status, 'completed');
  assert.deepEqual(sendOrder, ['sid-m3', 'sid-m1', 'sid-m2']);
  assert.equal(res.results.filter(r => r.status === 'completed').length, 3);

  // 2d. 按序接力中途打断：第 1 位答完、第 2 位回答中点击停止，第 1 位完整保留，第 3 位不再派发
  const relayStopOrder = [];
  const fsStop = createDispatcherFixture(t, {
    replyMode: REPLY_MODE_RELAY,
    relayOrder: ['sid-m1', 'sid-m2', 'sid-m3'],
    memberCount: 3,
    onSend: (rec) => { relayStopOrder.push(rec.sid); },
  });
  const stopTurn = fsStop.dispatcher.dispatchGroupChatTurn(fsStop.meeting.id, {
    userInput: '接力中途停止测试',
    recipientSids: fsStop.sids,
  });
  await until(() => relayStopOrder.length === 1, '接力第 1 位开跑');
  fsStop.natives.get('sid-m1').complete('RELAY_STEP1_KEEP_INTACT');
  await until(() => relayStopOrder.length === 2, '接力第 2 位开跑');
  fsStop.dispatcher.interruptMeetingTurn(fsStop.meeting.id, { reason: 'user_interrupt' });
  const stopRes = await stopTurn;
  assert.equal(stopRes.status, 'completed');
  assert.deepEqual(relayStopOrder, ['sid-m1', 'sid-m2'], '第 3 位在停止后绝不被派发');
  assert.equal(stopRes.results.find(r => r.sid === 'sid-m1').text, 'RELAY_STEP1_KEEP_INTACT', '第 1 位已答完回复完整保留');
  assert.equal(stopRes.results.find(r => r.sid === 'sid-m2').status, 'interrupted');
  assert.equal(stopRes.results.find(r => r.sid === 'sid-m3').reason, 'stopped_before_send');
});

test('3. 运行中插话：默认 queue 安全排队不打断当前轮；显式 interrupt 只打断未完成成员并完整保留已答完回复', async t => {
  // 3a. queue 安全排队
  const fq = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 2 });
  const turn1 = fq.dispatcher.dispatchGroupChatTurn(fq.meeting.id, {
    userInput: '第 1 轮问题',
    recipientSids: fq.sids,
  });
  await until(() => fq.sids.every(sid => fq.natives.get(sid).sends.length === 1), '第 1 轮两位成员开跑');

  // 运行中发排队追问
  const turn2 = fq.dispatcher.dispatchGroupChatTurn(fq.meeting.id, {
    userInput: '第 2 轮排队追问',
    recipientSids: fq.sids,
    dispatchIntent: 'queue',
  });
  await delay(80);
  // 第 1 轮两位成员依然在跑、未被中断，且尚未收到第 2 轮
  assert.ok(fq.natives.get('sid-m1').active, 'queue 不打断正在回答的成员1');
  assert.ok(fq.natives.get('sid-m2').active, 'queue 不打断正在回答的成员2');
  assert.equal(fq.natives.get('sid-m1').sends.length, 1);
  assert.equal(fq.natives.get('sid-m2').sends.length, 1);

  fq.natives.get('sid-m1').complete('第 1 轮成员1 回答');
  fq.natives.get('sid-m2').complete('第 1 轮成员2 回答');
  const r1 = await turn1;
  assert.equal(r1.status, 'completed');

  // 第 1 轮结束后，排队追问自动发出
  await until(() => fq.natives.get('sid-m1').sends.length === 2 && fq.natives.get('sid-m2').sends.length === 2, '排队追问自动发出');
  fq.natives.get('sid-m1').complete('第 2 轮成员1 追答');
  fq.natives.get('sid-m2').complete('第 2 轮成员2 追答');
  const r2 = await turn2;
  assert.equal(r2.status, 'completed');

  // 3b. 显式 interrupt：m1 已答完、m2 仍在跑 -> 只打断 m2，保留 m1 完整回复，新指令未 @ 时只发给 m2
  const fi = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 2 });
  const t1 = fi.dispatcher.dispatchGroupChatTurn(fi.meeting.id, {
    userInput: '原始问题',
    recipientSids: fi.sids,
  });
  await until(() => fi.sids.every(sid => fi.natives.get(sid).sends.length === 1), '两位成员开跑');
  fi.natives.get('sid-m1').complete('M1_GOOD_ANSWER_MUST_KEEP');
  await until(() => !fi.natives.get('sid-m1').active, 'm1 已完成');
  assert.ok(fi.natives.get('sid-m2').active, 'm2 仍在运行中');

  const t2 = fi.dispatcher.dispatchGroupChatTurn(fi.meeting.id, {
    userInput: '改方向：聚焦低延迟方案',
    recipientSids: fi.sids,
    dispatchIntent: 'interrupt',
  });

  const r1i = await t1;
  assert.equal(r1i.status, 'completed');
  const m1Turn1 = r1i.results.find(r => r.sid === 'sid-m1');
  const m2Turn1 = r1i.results.find(r => r.sid === 'sid-m2');
  assert.equal(m1Turn1.status, 'completed', '已答完的 m1 状态保持 completed');
  assert.equal(m1Turn1.text, 'M1_GOOD_ANSWER_MUST_KEEP', '已答完的 m1 回复内容完整保留不丢失');
  assert.equal(m2Turn1.status, 'interrupted', '仍在跑的 m2 被局部打断');

  await until(() => fi.natives.get('sid-m2').sends.length === 2, '被打断的 m2 立刻收到新指令');
  assert.equal(fi.natives.get('sid-m1').sends.length, 1, '未 @ 已答完的 m1 时不重复打扰它');
  fi.natives.get('sid-m2').complete('M2_REDIRECTED_ANSWER');
  const r2i = await t2;
  assert.equal(r2i.status, 'completed');
  assert.deepEqual(r2i.interruptedSids, ['sid-m2']);

  // 3b-2. 显式 interrupt 且用户在新指令里显式 @m1（哪怕 m1 刚答完）：保留 m1 第 1 轮回复，并按 @m1 发新指令给 m1
  const fm = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 2 });
  const tm1 = fm.dispatcher.dispatchGroupChatTurn(fm.meeting.id, { userInput: '初问', recipientSids: fm.sids });
  await until(() => fm.sids.every(sid => fm.natives.get(sid).sends.length === 1), '两位都开跑');
  fm.natives.get('sid-m1').complete('M1_FIRST_KEEP');
  await until(() => !fm.natives.get('sid-m1').active, 'm1 已完成');
  const tm2 = fm.dispatcher.dispatchGroupChatTurn(fm.meeting.id, {
    userInput: '@m1 顺便补充一个性能对比表',
    recipientSids: fm.sids,
    dispatchIntent: 'interrupt',
  });
  const rm1 = await tm1;
  assert.equal(rm1.results.find(r => r.sid === 'sid-m1').text, 'M1_FIRST_KEEP', '已答完的 m1 原回复完整保留');
  assert.equal(rm1.results.find(r => r.sid === 'sid-m2').status, 'interrupted');
  await until(() => fm.natives.get('sid-m1').sends.length === 2, '显式 @m1 时发给 m1');
  assert.equal(fm.natives.get('sid-m2').sends.length, 1, '未被 @ 的 m2 不收到仅点名 m1 的新消息');
  fm.natives.get('sid-m1').complete('M1_SECOND_PERF_TABLE');
  const rm2 = await tm2;
  assert.equal(rm2.status, 'completed');

  // 3c. 单成员右键局部停止（onlySids）与 IPC 透传：只停 m2，m1 照常答完
  const fp = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 2 });
  const ipcHandlers = new Map();
  let loopStopCalls = 0;
  registerGroupchatTurnIpc(
    { handle: (ch, fn) => ipcHandlers.set(ch, fn) },
    {
      dispatchGroupChatTurn: (...a) => fp.dispatcher.dispatchGroupChatTurn(...a),
      interruptGroupChatTurn: (...a) => fp.dispatcher.interruptMeetingTurn(...a),
      stopLoop: () => { loopStopCalls += 1; return true; },
      logger: quiet,
    },
  );
  const tp = fp.dispatcher.dispatchGroupChatTurn(fp.meeting.id, { userInput: '测试单成员停止', recipientSids: fp.sids });
  await until(() => fp.sids.every(sid => fp.natives.get(sid).sends.length === 1), '两位都开跑');
  const stopRes = await ipcHandlers.get('groupchat:interrupt')(null, {
    meetingId: fp.meeting.id,
    onlySids: ['sid-m2'],
  });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.partial, true);
  assert.deepEqual(stopRes.stopped, ['sid-m2']);
  assert.equal(loopStopCalls, 0, '局部停止单个成员不误停工作流');
  assert.ok(fp.natives.get('sid-m1').active, 'm1 不受 m2 局部停止影响，继续作答');
  fp.natives.get('sid-m1').complete('M1_SURVIVED_PARTIAL_STOP');
  const rp = await tp;
  assert.equal(rp.results.find(r => r.sid === 'sid-m1').text, 'M1_SURVIVED_PARTIAL_STOP');
  assert.equal(rp.results.find(r => r.sid === 'sid-m2').status, 'interrupted');

  // 目标收敛纯函数：显式 @ 时尊重 @
  assert.deepEqual(
    resolveInterruptFollowUpSids({
      interruptedSids: ['sid-m2'],
      selectedSids: ['sid-m1', 'sid-m2'],
      mentionedSids: ['sid-m1'],
      hasExplicitMention: true,
    }),
    ['sid-m1'],
  );
});

test('4. 临时职责帽去重（#3394 旧代码必败、新代码必过）与右键头像 @ 插入（#3607）', () => {
  const marker = '## 临时职责帽（本轮有效，不写入长期记忆）';
  const prompt1 = [
    marker,
    '【本轮完整分工：m1（CodeAgent）=澄清】',
    '所有成员都能看到完整分工；请只按自己的职责发言，不重复他人观点。涉及数字必须说明来源和时间点；无法核验请明确标注“未核验”。',
    '',
    '- m1（CodeAgent）：问题澄清员。负责拆解用户问题。',
    '  输出格式：问题拆解 / 已知前提',
  ].join('\n');
  const prompt2 = [
    marker,
    '【本轮完整分工：m1（CodeAgent）=澄清；m2（Claude）=反方】',
    '所有成员都能看到完整分工；请只按自己的职责发言，不重复他人观点。涉及数字必须说明来源和时间点；无法核验请明确标注“未核验”。',
    '',
    '- m1（CodeAgent）：问题澄清员。负责拆解用户问题。',
    '  输出格式：问题拆解 / 已知前提',
    '- m2（Claude）：反方挑战者。负责寻找漏洞。',
    '  输出格式：最大风险 / 反例',
  ].join('\n');

  // 复刻旧实现带 'm' 标志正则的缺陷：验证旧代码确实会把分工信息重复拼接
  const legacyBlockRe = new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?(?=\\n\\n(?!- )|$)`, 'm');
  const legacyStep1 = `${prompt1}\n\n请帮我评审接口设计`;
  const legacyStep2 = legacyStep1.replace(legacyBlockRe, prompt2);
  assert.equal((legacyStep2.match(/【本轮完整分工：/g) || []).length, 2, '旧正则因 m 标志 $ 匹配行尾导致分工重复');

  // 新实现：连续 3 次更新职责帽，始终只有唯一一份分工，且完整保留用户正文
  let text = '请帮我评审接口设计';
  text = dedupeAndReplaceDutyHatBlock(text, marker, prompt1);
  text = dedupeAndReplaceDutyHatBlock(text, marker, prompt2);
  text = dedupeAndReplaceDutyHatBlock(text, marker, prompt2);
  assert.equal((text.match(/## 临时职责帽/g) || []).length, 1);
  assert.equal((text.match(/【本轮完整分工：/g) || []).length, 1);
  assert.match(text, /请帮我评审接口设计$/, '用户原有提问正文完整保留');

  // 历史草稿中已有 2 份重复职责帽残留，也能一键洗净；清空后只剩用户正文
  const dirty = `${prompt1}\n\n${prompt1}\n\n请帮我评审接口设计`;
  const cleaned = dedupeAndReplaceDutyHatBlock(dirty, marker, prompt2);
  assert.equal((cleaned.match(/【本轮完整分工：/g) || []).length, 1);
  assert.equal(dedupeAndReplaceDutyHatBlock(cleaned, marker, ''), '请帮我评审接口设计');

  // 临时职责帽接力顺序提取与调序
  const hats = [{ id: 'clarifier' }, { id: 'critic' }, { id: 'judge' }];
  assert.deepEqual(computeDutyHatOrder(hats, { judge: 's3', clarifier: 's1', critic: 's2' }, ['s1', 's2', 's3']), ['s1', 's2', 's3']);
  assert.deepEqual(moveRelayOrderItem(['s1', 's2', 's3'], ['s1', 's2', 's3'], 's3', -1), ['s1', 's3', 's2']);

  // 右键 AI 头像快捷 @ 插入
  assert.deepEqual(insertMentionToken('', 0, 'm1'), { text: '@m1 ', caret: 4 });
  assert.deepEqual(insertMentionToken('帮我看下', 4, '@m2'), { text: '帮我看下 @m2 ', caret: 9 });
  assert.deepEqual(insertMentionToken('请评估方案', 1, 'm3'), { text: '请 @m3 评估方案', caret: 6 });

  // 验证 meeting-room.js 已将右键头像菜单、按序接力开关、运行中打断发与单成员停止全部接线
  const mrSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(mrSrc, /_openGcAvatarContextMenu/);
  assert.match(mrSrc, /data-gc-reply-mode-toggle/);
  assert.match(mrSrc, /data-gc-interrupt-send/);
  assert.match(mrSrc, /data-gc-stop-member-sid/);
  assert.match(mrSrc, /dedupeAndReplaceDutyHatBlock/);
});

test('5. 负责人统筹自选非 CodeAgent 工具（#3616 / #3471）：默认仍 CodeAgent，自选 Claude/Codex/DSH 可创建并带队', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-lead-kind-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map();
  const createdCalls = [];
  const add = (id, extra = {}) => {
    const s = { id, title: id, kind: 'codeagent', cwd: dir, status: 'idle', ...extra };
    sessions.set(id, s);
    return s;
  };
  add('kid-0001');
  add('kid-0002');
  let made = 0;
  const team = createTeamService({
    company: true,
    getHubDataDir: () => dir,
    getConfig: () => ({}),
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    listBackends: () => [
      { kind: 'claude', label: 'Claude Code', ready: true, routeLabel: '公司模型', models: ['claude-sonnet'], defaultModel: 'claude-sonnet' },
      { kind: 'codex', label: 'Codex', ready: true, routeLabel: '公司模型', models: ['gpt-5'], defaultModel: 'gpt-5' },
      { kind: 'deepseek-acp', label: 'DSH', ready: false, unavailableReason: '未安装终端界面包' },
    ],
    sessionManager: {
      getSession: id => sessions.get(id) || null,
      getAllSessions: () => [...sessions.values()],
      isAgentTurnActive: () => false,
      getGroupChatLastActivity: () => 0,
      updateSessionMeta: (id, fields) => Object.assign(sessions.get(id) || {}, fields),
    },
    commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async ({ kind, opts }) => {
      createdCalls.push({ kind, opts });
      return add(opts.id || `lead-${++made}-xxxx`, { kind, title: opts.title, cwd: opts.cwd || dir });
    },
    submitPrompt: async () => ({ ok: true }),
  });
  t.after(() => { team.freeze(); team.stop(); });

  // leadKinds 默认 CodeAgent 排第一，并带出本机就绪的 Claude Code 和 Codex（不带未就绪的 DSH）
  const kinds = team.leadKinds();
  assert.deepEqual(kinds.map(k => k.kind), ['codeagent', 'claude', 'codex']);
  assert.equal(kinds[0].default, true);
  assert.deepEqual(normalizeLeadKindOptions([{ kind: 'claude', label: 'Claude Code' }]).map(k => k.kind), ['codeagent', 'claude']);

  // 通过 IPC 注册验证 team:lead-kinds 与 team:create-parent 透传 kind
  const handlers = new Map();
  registerTeamIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, () => team);
  assert.ok(handlers.has('team:lead-kinds'));
  const ipcKinds = await handlers.get('team:lead-kinds')(null, {});
  assert.equal(ipcKinds.ok, true);
  assert.deepEqual(ipcKinds.result.map(k => k.kind), ['codeagent', 'claude', 'codex']);

  // 自选 Claude Code（支持别名 claudecode）新建负责人
  const rClaude = await handlers.get('team:create-parent')(null, {
    title: '架构总负责',
    goal: '统筹两个子任务',
    sids: ['kid-0001'],
    kind: 'claudecode',
  });
  assert.equal(rClaude.ok, true);
  assert.equal(rClaude.result.ok, true);
  const claudeLeadSid = rClaude.result.sessionId;
  assert.equal(sessions.get(claudeLeadSid).kind, 'claude');
  assert.equal(createdCalls.at(-1).opts.codeagentAccount, undefined, '非 CodeAgent 负责人不带 CodeAgent 号池参数');
  assert.ok(team.leadOptions().some(o => o.sid === claudeLeadSid), '自选新建的 Claude 负责人出现在负责人下拉列表');

  // 已登记的 Claude 负责人可以继续手动挂成员
  const att = team.attachMember({ leadSid: claudeLeadSid, sessionId: 'kid-0002', task: '补文档' });
  assert.equal(att.memberId, 'm2');

  // 未就绪工具（DSH）与未知工具给出明确中文报错
  await assert.rejects(
    team.createParent({ title: '测试', goal: '目标', sids: ['kid-0001'], kind: 'dsh' }),
    /未安装终端界面包/,
  );
  await assert.rejects(
    team.createParent({ title: '测试', goal: '目标', sids: ['kid-0001'], kind: 'unknown-tool' }),
    /不支持工具/,
  );

  // 前端 createTreeOps：不传 kind 时保持原 payload 形状；传 kind 时正确透传
  const ipcCalls = [];
  const ops = createTreeOps({
    invoke: async (ch, arg) => {
      ipcCalls.push([ch, arg]);
      return { ok: true, result: { ok: true, sessionId: 'L1', attached: arg.sids, rejected: [], warnings: [] } };
    },
    teamUi: {},
    titleOf: id => id,
    notify() {},
  });
  await ops.createParent({ title: '默认负责', goal: '目标', ids: ['kid-0001'] });
  assert.deepEqual(ipcCalls.at(-1), ['team:create-parent', { title: '默认负责', goal: '目标', sids: ['kid-0001'] }]);
  await ops.createParent({ title: '自选负责', goal: '目标', ids: ['kid-0001'], kind: 'claude' });
  assert.deepEqual(ipcCalls.at(-1), ['team:create-parent', { title: '自选负责', goal: '目标', sids: ['kid-0001'], kind: 'claude' }]);
});

test('6. 在跑一览与助理可见活跃 AI 群聊（#3605 / #3296），点击群聊行直接跳到对应群聊', async t => {
  const NOW = Date.parse('2027-01-02T15:00:00+08:00');
  const MIN = 60_000;
  const sessions = [
    { id: 's-single', title: '普通单会话', kind: 'codeagent', status: 'running', lastOutputAt: NOW - MIN },
    { id: 'gc-m1', title: 'CodeAgent', kind: 'codeagent', meetingId: 'mt-running', status: 'running', lastOutputAt: NOW - 30_000 },
    { id: 'gc-m2', title: 'Claude', kind: 'claude', meetingId: 'mt-running', status: 'idle', lastOutputAt: NOW - 2 * MIN },
    { id: 'gc-w1', title: 'Codex', kind: 'codex', meetingId: 'mt-waiting', status: 'running', needsUserInput: true, lastOutputAt: NOW - MIN },
    { id: 'gc-d1', title: 'DSH', kind: 'deepseek-acp', meetingId: 'mt-done', status: 'idle', lastOutputAt: NOW - 10 * MIN },
  ];
  const meetings = [
    { id: 'mt-running', title: '架构评审群', groupChat: true, status: 'running', replyMode: 'relay', subSessions: ['gc-m1', 'gc-m2'], lastMessageTime: NOW - MIN },
    { id: 'mt-waiting', title: '审批群聊', groupChat: true, status: 'running', subSessions: ['gc-w1'], lastMessageTime: NOW - MIN },
    { id: 'mt-done', title: '刚答完群聊', groupChat: true, status: 'idle', subSessions: ['gc-d1'], lastCompletedAt: NOW - 10 * MIN },
    { id: 'mt-old', title: '昨天的空闲群', groupChat: true, status: 'idle', subSessions: [], lastCompletedAt: NOW - 10 * 3600_000 },
  ];

  // 6a. createRunningOverview + buildRunningOverview
  const ro = createRunningOverview({
    getSessions: () => sessions,
    getMeetings: () => meetings,
    getMeetingRuntime: (id) => (id === 'mt-running' ? { busy: true, outputAt: NOW - 20_000 } : {}),
    isAgentTurnActive: id => id === 's-single' || id === 'gc-m1',
    now: () => NOW,
  });
  const view = ro.get();
  const runningGroup = view.rows.find(r => r.id === 'mt-running');
  const waitingGroup = view.rows.find(r => r.id === 'mt-waiting');
  const doneGroup = view.rows.find(r => r.id === 'mt-done');
  assert.ok(runningGroup && runningGroup.targetType === 'meeting' && runningGroup.group === 'running');
  assert.equal(runningGroup.kind, 'AI 群聊');
  assert.match(runningGroup.state, /群聊在跑/);
  assert.match(runningGroup.line, /按序接力/);
  assert.ok(waitingGroup && waitingGroup.group === 'waiting');
  assert.ok(doneGroup && doneGroup.group === 'done');
  assert.equal(view.rows.find(r => r.id === 'mt-old'), undefined, '过久空闲的群聊不占行');
  assert.match(view.text, /架构评审群｜AI 群聊｜群聊在跑/);

  // 6b. 公司助理 HubTools：running_overview 与 list_sessions 均能查到活跃 AI 群聊，且 find() 不误把群聊当单会话
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-gc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assistantStub = {
    dir,
    now: () => NOW,
    changed() {},
    state: () => ({ sessionId: 'asst-main' }),
    toolsetFor: id => (id === 'desk-1' ? 'desk' : null),
  };
  const tools = new HubTools(assistantStub, {
    getAllSessions: () => sessions,
    getMeetings: () => meetings,
    getMeetingRuntime: (id) => (id === 'mt-running' ? { busy: true } : {}),
    isAgentTurnActive: id => id === 's-single' || id === 'gc-m1',
    runningOverview: opts => ro.get(opts),
  });
  const ovRes = await tools.invoke({ name: 'running_overview', arguments: {}, callerSessionId: 'desk-1' });
  assert.match(ovRes.overview, /架构评审群｜AI 群聊/);
  const listRes = await tools.invoke({ name: 'list_sessions', arguments: {}, callerSessionId: 'desk-1' });
  assert.ok(listRes.sessions.some(s => s.id === 'mt-running' && s.type === 'meeting' && s.state === 'running'), 'list_sessions 的 sessions 包含运行中群聊');
  assert.ok(listRes.groupChats.some(g => g.id === 'mt-running' && g.runningMembers >= 1), 'list_sessions 的 groupChats 列出群聊详情');
  assert.throws(() => tools.find('mt-running'), /找不到这个会话/, '群聊只读展示，不被单会话发话/按键工具误操作');

  // 6c. 纯函数 buildRunningOverview 不传 meetings 时与旧契约 100% 一致
  const pure = buildRunningOverview({ sessions: [{ id: 'a', title: '单会话', lastOutputAt: NOW - MIN }], now: NOW, facts: () => ({ busy: true, kind: 'CodeAgent' }) });
  assert.equal(pure.rows.length, 1);
  assert.equal(pure.rows[0].targetType, undefined);

  // 6d. 前端 renderer/running-overview.js 点击群聊行直接调用 selectMeeting(meetingId)
  const jumpedMeetings = [];
  const jumpedSessions = [];
  let clickHandler = null;
  const makeNode = (dataset = {}) => ({
    dataset,
    className: '',
    style: {},
    innerHTML: '',
    textContent: '',
    setAttribute() {},
    focus() {},
    remove() {},
    closest() { return null; },
    addEventListener(ev, fn) { if (ev === 'click') clickHandler = fn; },
    querySelector(sel) {
      if (sel === '.ro-body') return bodyNode;
      if (sel === '.ro-sub') return subNode;
      if (sel === '.ro-foot-text') return footNode;
      if (sel === '.ro-close') return closeNode;
      return null;
    },
  });
  const bodyNode = makeNode(), subNode = makeNode(), footNode = makeNode(), closeNode = makeNode();
  const fakeWindow = {
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    selectMeeting: (id, opts) => jumpedMeetings.push({ id, opts }),
  };
  const fakeDoc = {
    readyState: 'complete',
    activeElement: null,
    body: { appendChild() {} },
    getElementById: () => null,
    createElement: () => makeNode(),
    addEventListener() {},
    removeEventListener() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'running-overview.js'), 'utf8'), {
    window: fakeWindow,
    document: fakeDoc,
    selectSession: (id, opts) => jumpedSessions.push({ id, opts }),
    selectMeeting: (id, opts) => jumpedMeetings.push({ id, opts }),
    require: (mod) => {
      if (mod === 'electron') {
        return {
          ipcRenderer: {
            on() {},
            invoke: async ch => (ch === 'running-overview:get' ? { ok: true, ...view } : { ok: false }),
          },
        };
      }
      return require(path.resolve(__dirname, '..', 'renderer', mod));
    },
    Promise, Date, Math, Array, Object, Set, Map, String, Number, Error, console,
  });
  fakeWindow.__runningOverview.open();
  await delay(30);
  assert.match(bodyNode.innerHTML, /data-meeting-id="mt-running"/, '在跑一览弹窗渲染出群聊行 data-meeting-id');
  assert.match(bodyNode.innerHTML, /ro-team-group">群聊</, '群聊行带简洁「群聊」标签');
  assert.ok(typeof clickHandler === 'function');
  clickHandler({
    target: { closest: sel => (sel === 'button' ? { dataset: { meetingId: 'mt-running' } } : null) },
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(jumpedMeetings)),
    [{ id: 'mt-running', opts: { forceScrollBottom: true } }],
    '点击群聊行直接跳转到对应群聊',
  );
  assert.deepEqual(jumpedSessions, []);
});

test('7. [P0-1a/b & P2-1] 已有排队消息时「⚡ 打断未完成立刻发」先取消旧排队、旧轮标 superseded:true、支持 @all', async t => {
  const f = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 2 });

  // Turn 1 开跑，m1 先答完，m2 仍在回答
  const t1Promise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '第一轮初始问题',
    recipientSids: f.sids,
  });
  await until(() => f.natives.get('sid-m1').sends.length === 1 && f.natives.get('sid-m2').sends.length === 1, 'T1 两人都收到');
  f.natives.get('sid-m1').complete('M1_DONE_GOOD_ANSWER');
  await delay(30);

  // 先回车排队消息 A
  const queuedAPromise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: 'QUEUED_MSG_A_SHOULD_BE_CANCELLED',
    recipientSids: f.sids,
    dispatchIntent: 'queue',
  });
  await delay(30);
  assert.ok(f.orch.state.messages.some(m => m.roomQueueStatus === 'queued' && m.roomQueueInput === 'QUEUED_MSG_A_SHOULD_BE_CANCELLED'), '消息 A 已进入房间排队');

  // 再点「⚡ 打断未完成立刻发」发消息 B：必须取消旧排队 A，且紧跟 Turn 1 直接只发给未完成的 m2
  const interruptBPromise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: 'INTERRUPT_MSG_B_IMMEDIATE',
    recipientSids: f.sids,
    dispatchIntent: 'interrupt',
  });

  const t1Res = await t1Promise;
  const queuedARes = await queuedAPromise;
  assert.equal(queuedARes.status, 'cancelled', '旧排队消息 A 被取消，不再抢跑');
  assert.equal(t1Res.superseded, true, 'Turn 1 返回 superseded:true');

  const t1CompleteEv = f.emitted.find(e => e.ch === 'groupchat-turn-complete' && e.payload?.turnNum === t1Res.turnNum);
  assert.equal(t1CompleteEv?.payload?.superseded, true, 'Turn 1 的 turn-complete 广播带 superseded:true，避免前端抹掉 Turn 2 思考态');
  assert.equal(t1Res.results.find(r => r.sid === 'sid-m1')?.status, 'completed', '已答完的 m1 完整保留');
  assert.equal(t1Res.results.find(r => r.sid === 'sid-m2')?.status, 'interrupted', '未完成的 m2 被局部打断');

  await until(() => f.natives.get('sid-m2').sends.length === 2, 'm2 立即收到打断指令 B');
  assert.equal(f.natives.get('sid-m1').sends.length, 1, '已答完的 m1 既没收到旧排队 A 也没被指令 B 打扰');
  assert.match(f.natives.get('sid-m2').sends[1].prompt, /INTERRUPT_MSG_B_IMMEDIATE/, 'm2 第二条收到的是立刻发指令 B');
  assert.doesNotMatch(f.natives.get('sid-m2').sends[1].prompt, /QUEUED_MSG_A_SHOULD_BE_CANCELLED/, '旧排队 A 未泄露给 m2');

  f.natives.get('sid-m2').complete('M2_FOLLOWUP_B_DONE');
  const t2Res = await interruptBPromise;
  assert.equal(t2Res.status, 'completed');
  assert.equal(t2Res.superseded, false, 'Turn 2 正常收尾 superseded:false');

  // 验证 @all + interrupt 会尊重显式全体点名（P2-1）
  const t3Promise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '第三轮问题',
    recipientSids: f.sids,
  });
  await until(() => f.natives.get('sid-m1').sends.length === 2 && f.natives.get('sid-m2').sends.length === 3, 'T3 两人都收到');
  f.natives.get('sid-m1').complete('T3_M1_DONE');
  await delay(30);
  const t4AllPromise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '@all 全体按新方向重算',
    recipientSids: f.sids,
    dispatchIntent: 'interrupt',
  });
  await t3Promise;
  await until(() => f.natives.get('sid-m1').sends.length === 3 && f.natives.get('sid-m2').sends.length === 4, '@all 打断追问发给全体成员');
  f.natives.get('sid-m1').complete('T4_M1_ALL');
  f.natives.get('sid-m2').complete('T4_M2_ALL');
  const t4Res = await t4AllPromise;
  assert.equal(t4Res.results.filter(r => r.status === 'completed').length, 2);
});

test('8. [P0-1c] 并行发送窗与唤醒窗内的单成员停止及打断立刻发绝不落空', async t => {
  // 8a. sendToPty 发送在途（尚未建 watcher）时单成员停止（onlySids）与打断立刻发
  const f = createDispatcherFixture(t, { replyMode: REPLY_MODE_PARALLEL, memberCount: 2 });
  const watcher = f.dispatcher.getGroupChatWatcher();
  const baseSendToPty = watcher.sendToPty;
  const gates = new Map();
  let gateActive = true;
  watcher.sendToPty = async (sid, prompt, kind, opts = {}) => {
    if (gateActive) {
      let release;
      const p = new Promise(resolve => { release = resolve; });
      gates.set(sid, { release, opts, prompt, kind });
      await p;
    }
    return baseSendToPty(sid, prompt, kind, opts);
  };

  // 先测单成员停止：在 m2 仍卡在 sendToPty（未建 watcher）时停 m2，m1 照常完成，m2 绝不发出或滞留思考中
  const t1 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '发送窗单成员停止验证',
    recipientSids: f.sids,
  });
  await until(() => gates.has('sid-m1') && gates.has('sid-m2'), '两名成员都进入 sendToPty 发送窗');
  const stopM2 = f.dispatcher.interruptMeetingTurn(f.meeting.id, { onlySids: ['sid-m2'], reason: 'user_interrupt' });
  assert.equal(stopM2.partial, true);
  assert.ok(stopM2.stoppedAttemptIds.length >= 1, '命中发送中 attemptId');

  // 放行发送窗：m2 应被 shouldSubmit 拦截为 stopped_before_send，m1 照常进入监听并完成
  gateActive = false;
  gates.get('sid-m1').release();
  gates.get('sid-m2').release();
  gates.clear();

  await until(() => f.natives.get('sid-m1').sends.length === 1, '未被停的 m1 照常收到提问');
  assert.equal(f.natives.get('sid-m2').sends.length, 0, '发送窗内被单停的 m2 绝不继续投递');
  assert.equal(f.natives.get('sid-m2').active, null, 'm2 未进入活跃态');
  f.natives.get('sid-m1').complete('M1_OK_WHILE_M2_STOPPED_IN_SEND');
  const t1Res = await t1;
  assert.equal(t1Res.results.find(r => r.sid === 'sid-m1')?.status, 'completed');
  assert.equal(t1Res.results.find(r => r.sid === 'sid-m2')?.status, 'interrupted');

  // 8b. 发送窗已过 shouldSubmit（甚至已提交原生会话）但未进 startWatch 时被 interrupt 改方向：startWatch 必须立刻结算不滞留
  const submitGates = new Map();
  let trapAfterSubmit = true;
  watcher.sendToPty = async (sid, prompt, kind, opts = {}) => {
    const res = await baseSendToPty(sid, prompt, kind, opts);
    if (trapAfterSubmit) {
      let release;
      const p = new Promise(resolve => { release = resolve; });
      submitGates.set(sid, { release });
      await p;
    }
    return res;
  };
  const t2 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '提交后建监听前被 interrupt 改方向',
    recipientSids: f.sids,
  });
  await until(() => submitGates.has('sid-m1') && submitGates.has('sid-m2'), '两名成员完成 submit 但尚未进 startWatch');
  trapAfterSubmit = false;
  const t3 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: 'NEW_DIRECTION_IN_SUBMIT_WINDOW',
    recipientSids: f.sids,
    dispatchIntent: 'interrupt',
  });
  submitGates.get('sid-m1').release();
  submitGates.get('sid-m2').release();
  submitGates.clear();

  const t2Res = await t2;
  assert.equal(t2Res.superseded, true, '发送窗被打断的 T2 标 superseded:true');
  assert.ok(t2Res.results.every(r => r.status === 'interrupted'), 'T2 两名未建监听成员都被即时结算为 interrupted');
  await until(() => f.natives.get('sid-m1').sends.length >= 3 && f.natives.get('sid-m2').sends.length >= 2, 'T3 立刻接手派发');
  f.natives.get('sid-m1').complete('T3_M1_DONE');
  f.natives.get('sid-m2').complete('T3_M2_DONE');
  const t3Res = await t3;
  assert.equal(t3Res.status, 'completed');

  // 8c. 唤醒窗（prepareTurnTargets）内被 dispatchIntent:'interrupt' 打断：旧轮立刻取消不发出，新轮直接跑通
  let releaseWake;
  let wakeSeenInterrupted = null;
  let wakeCalls = 0;
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'm188-wake-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const dataDir2 = path.join(dir2, 'hub-data');
  fs.mkdirSync(dataDir2, { recursive: true });
  const meeting2 = {
    id: 'mt-wake-interrupt',
    title: '唤醒窗测试群',
    groupChat: true,
    mode: 'free',
    scene: 'general',
    subSessions: ['w-m1'],
    participants: [0],
    slotSpecs: [{ memberId: 'm1', kind: 'claude', label: '成员1' }],
    replyMode: REPLY_MODE_PARALLEL,
  };
  const nativeW1 = makeFakeNativeMember('w-m1');
  const orch2 = new gc._private.GroupChatOrchestrator(dataDir2, meeting2.id);
  const disp2 = createGroupChatDispatcher({
    groupchat: { ...gc, getOrchestrator: () => orch2, buildSystemPromptText: () => '' },
    getHubDataDir: () => dataDir2,
    meetingManager: { getMeeting: id => (id === meeting2.id ? meeting2 : null), getAllMeetings: () => [meeting2] },
    logger: quiet,
    sendToRenderer() {},
    transcriptTap: Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} }),
    sessionManager: Object.assign(new EventEmitter(), {
      getSession: sid => (sid === 'w-m1' ? { id: 'w-m1', kind: 'claude', title: '成员1', status: 'idle', meetingId: meeting2.id, groupChatMember: true, runtimeBackend: 'claude-stream-json', channel: 'structured', channelPrimary: 'structured' } : null),
      getAllSessions: () => [{ id: 'w-m1', kind: 'claude', title: '成员1', status: 'idle', meetingId: meeting2.id, groupChatMember: true, runtimeBackend: 'claude-stream-json', channel: 'structured', channelPrimary: 'structured' }],
      getNativeClaude: sid => (sid === 'w-m1' ? nativeW1 : null),
      getNativeSession: () => null,
      getNativeCodex: () => null,
      getGroupChatReady: () => true,
      isAgentTurnActive: () => !!nativeW1.active,
      writeToSession() {},
    }),
    isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {},
    prepareTurnTargets: async (_m, opts) => {
      wakeCalls += 1;
      if (wakeCalls === 1) {
        await new Promise(resolve => { releaseWake = resolve; });
        wakeSeenInterrupted = opts.isInterrupted();
        return { interrupted: wakeSeenInterrupted };
      }
      return { interrupted: false };
    },
  });
  const w2 = disp2.getGroupChatWatcher();
  const origW2Send = w2.sendToPty;
  w2.sendToPty = async (_sid, prompt, _kind, opts) => (opts?.shouldSubmit && !opts.shouldSubmit() ? { ok: false, notSent: true, stopped: true, reason: 'stopped_before_send' } : nativeW1.submit(prompt, opts));
  t.after(() => { w2.sendToPty = origW2Send; });

  const wakeT1 = disp2.dispatchGroupChatTurn(meeting2.id, { userInput: 'WAKE_OLD_Q', recipientSids: ['w-m1'] });
  await until(() => typeof releaseWake === 'function', 'T1 进入 prepareTurnTargets 唤醒窗');
  const wakeT2 = disp2.dispatchGroupChatTurn(meeting2.id, { userInput: 'WAKE_NEW_Q', recipientSids: ['w-m1'], dispatchIntent: 'interrupt' });
  releaseWake();
  const wakeT1Res = await wakeT1;
  assert.equal(wakeSeenInterrupted, true, '唤醒窗内 isInterrupted 感知到 dispatchIntent:interrupt');
  assert.equal(wakeT1Res.cancelledBeforeDispatch, true, '旧轮在唤醒窗内直接取消，不发出');
  await until(() => nativeW1.sends.length === 1, '新轮直接发出');
  assert.match(nativeW1.sends[0].prompt, /WAKE_NEW_Q/);
  assert.doesNotMatch(nativeW1.sends[0].prompt, /WAKE_OLD_Q/);
  nativeW1.complete('WAKE_NEW_DONE');
  const wakeT2Res = await wakeT2;
  assert.equal(wakeT2Res.status, 'completed');
});

test('9. [P1-1] 临时职责帽去重绝不吞掉用户以「- 」开头的 Markdown 列表提问', () => {
  const marker = '## 临时职责帽（本轮有效，不写入长期记忆）';
  const hat1 = [
    marker,
    '【本轮完整分工：m1（Claude）=澄清】',
    '所有成员都能看到完整分工；请只按自己的职责发言。',
    '',
    '- m1（Claude）：问题澄清员。拆解前提。',
    '  输出格式：前提 / 缺口',
  ].join('\n');
  const hat2 = [
    marker,
    '【本轮完整分工：m1（Claude）=核验；m2（Codex）=方案】',
    '所有成员都能看到完整分工；请只按自己的职责发言。',
    '',
    '- m1（Claude）：事实核验员。核验口径。',
    '  输出格式：事实 / 来源',
    '- m2（Codex）：方案设计师。给可执行方案。',
    '  输出格式：方案 / 风险',
  ].join('\n');
  const userBulletQuestion = '- 请检查接口超时\n- 请检查重试逻辑\n- 确认是否需要降级';

  const step1 = dedupeAndReplaceDutyHatBlock(userBulletQuestion, marker, hat1);
  assert.ok(step1.includes('- 请检查接口超时'), '首次套职责帽保留列表第 1 项');
  assert.ok(step1.includes('- 请检查重试逻辑'), '首次套职责帽保留列表第 2 项');

  const step2 = dedupeAndReplaceDutyHatBlock(step1, marker, hat2);
  assert.equal(step2.split(marker).length - 1, 1, '切换职责帽后仅保留一份 marker');
  assert.ok(step2.includes('- 请检查接口超时'), '切换职责帽后保留用户列表第 1 项');
  assert.ok(step2.includes('- 请检查重试逻辑'), '切换职责帽后保留用户列表第 2 项');
  assert.ok(step2.includes('- 确认是否需要降级'), '切换职责帽后保留用户列表第 3 项');

  const cleared = dedupeAndReplaceDutyHatBlock(step2, marker, '');
  assert.equal(cleared, userBulletQuestion, '清空职责帽后用户 Markdown 列表提问完好无损');

  // 即使历史残留了两份无重复 marker 的旧分工块，仍彻底去重且保留用户列表提问
  const legacyCorrupted = `${hat1}\n\n【本轮完整分工：m1（Claude）=核验】\n所有成员都能看到完整分工。\n\n- m1（Claude）：事实核验员。\n  输出格式：事实\n\n${userBulletQuestion}`;
  const cleaned = dedupeAndReplaceDutyHatBlock(legacyCorrupted, marker, hat2);
  assert.equal(cleaned.split('【本轮完整分工：').length - 1, 1, '历史残留旧分工块彻底清理');
  assert.ok(cleaned.includes(userBulletQuestion), '去重历史残留后仍完整保留用户列表正文');
});

test('10. [P1-2] 按序接力前序成员全部失败/被停时，后序成员收到兜底提示而非空括号', async t => {
  const f = createDispatcherFixture(t, {
    replyMode: REPLY_MODE_RELAY,
    relayOrder: ['sid-m1', 'sid-m2', 'sid-m3'],
    memberCount: 3,
  });
  const watcher = f.dispatcher.getGroupChatWatcher();
  const origSend = watcher.sendToPty;
  watcher.sendToPty = async (sid, prompt, kind, opts = {}) => {
    // 第 1 位成员发送失败，第 2 位成员被单成员停止，均未产出有效回答
    if (sid === 'sid-m1') return { ok: false, notSent: true, reason: 'mock_send_failed' };
    return origSend(sid, prompt, kind, opts);
  };
  t.after(() => { watcher.sendToPty = origSend; });

  const turnPromise = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '前序都失败时测试第 3 位兜底提示',
    recipientSids: f.sids,
  });

  await until(() => f.natives.get('sid-m2').sends.length === 1, '第 2 位收到提问');
  // 第 2 位也看到第 1 位未能产出有效回答
  const m2Prompt = f.natives.get('sid-m2').sends[0].prompt;
  assert.doesNotMatch(m2Prompt, /前序成员（）/, '第 2 位绝不出现空括号误导提示');
  assert.match(m2Prompt, /排在你前面的成员未能产出有效回答，请直接基于用户问题给出你的完整回答/);

  // 单成员停掉第 2 位（不触发整房停止）
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { onlySids: ['sid-m2'], reason: 'user_interrupt' });
  await until(() => f.natives.get('sid-m3').sends.length === 1, '第 3 位继续接力收到提问');
  const m3Prompt = f.natives.get('sid-m3').sends[0].prompt;
  assert.doesNotMatch(m3Prompt, /前序成员（）/, '第 3 位绝不出现空括号误导提示');
  assert.match(m3Prompt, /排在你前面的成员未能产出有效回答，请直接基于用户问题给出你的完整回答/);

  f.natives.get('sid-m3').complete('M3_FALLBACK_COMPLETE');
  const res = await turnPromise;
  assert.equal(res.status, 'completed');
  assert.equal(res.results.find(r => r.sid === 'sid-m3')?.status, 'completed');
});

test('11. [P1-3] 非 CodeAgent 负责人公司版审批、只读拦截、DSH 身份注入、hub-cli 与 sidebar-s2 完整打通', async t => {
  const { createTeamService } = require('../main/team/service');
  const { createHubCliService } = require('../core/hub-cli/service');
  const s2 = require('../renderer/sidebar-s2');
  const sessionStore = require('../core/session-store');

  // 11a. 公司版策略下，createParent 建非 CodeAgent（非 proxy api 线 DSH）负责人：
  //      1) 建会话携带 hubTeamLead:true；2) propose + decideNow（自动批准与人工批准）正常通过；
  //      3) 切到 permissionMode:'plan' 只读后，propose 与 decideNow 双双拦截。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm188-p13-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map([
    ['child-a1', { id: 'child-a1', kind: 'claude', title: '子会话A', cwd: dir }],
  ]);
  const createdRequests = [];
  const rows = [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }];
  const svc = createTeamService({
    company: true,
    getHubDataDir: () => dir,
    getConfig: () => ({ team: { autoApprove: false } }),
    listAccounts: () => ({ recommendedId: 'pool-a', rows }),
    listBackends: () => [
      { kind: 'codeagent', label: 'CodeAgent', ready: true },
      { kind: 'deepseek-acp', label: 'DSH', ready: true },
      { kind: 'claude', label: 'Claude Code', ready: true },
    ],
    sessionManager: { getSession: id => sessions.get(id) || null, isAgentTurnActive: () => false },
    commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async req => {
      createdRequests.push(req);
      const id = `lead-dsh-${createdRequests.length}000`;
      const s = { id, kind: req.kind, title: req.opts?.title || id, cwd: req.opts?.cwd || dir, companyRoute: 'api', ...(req.opts?.hubTeamLead ? { hubTeamLead: true } : {}) };
      sessions.set(id, s);
      return s;
    },
    submitPrompt: async () => ({ ok: true }),
    briefWaitMs: 0,
  });
  t.after(() => { svc.freeze(); svc.stop(); });

  const parentRes = await svc.createParent({ title: 'DSH 统筹官', goal: '统筹验证', kind: 'deepseek-acp', sids: ['child-a1'] });
  assert.equal(parentRes.ok, true);
  assert.equal(createdRequests[0].opts?.hubTeamLead, true, 'createParent 建会话写入 hubTeamLead:true');
  const dshLeadSid = parentRes.sessionId;

  // 正常可写态：非 proxy 线的已登记 DSH 负责人提交计划并经 decide 批准，不被公司版 canLead 误拒
  const plan1 = await svc.invoke(dshLeadSid, 'propose', {
    goal: '招人验证公司版审批',
    members: [{ role: '开发', title: '成员甲', kind: 'codeagent', account: 'pool-a', model: 'GLM-5.2', task: '完成任务' }],
  });
  assert.equal(plan1.status, 'pending');
  const approved1 = await svc.decide({ leadSid: dshLeadSid, planId: plan1.planId, approve: true });
  assert.equal(approved1.ok, true, '公司版已登记非 CodeAgent 负责人 decideNow 正常放行');

  // 切到只读 plan 模式后：propose 必须被拦截
  sessions.get(dshLeadSid).permissionMode = 'plan';
  await assert.rejects(
    svc.invoke(dshLeadSid, 'propose', {
      goal: '只读态企图招人',
      members: [{ role: '开发', title: '成员乙', kind: 'codeagent', account: 'pool-a', model: 'GLM-5.2', task: '绕过测试' }],
    }),
    /只读|计划模式/,
    '已登记负责人切到只读/计划模式后 propose 必须拦截',
  );

  // 提交时可写、批准前切只读：decideNow 必须拦截
  sessions.get(dshLeadSid).permissionMode = 'default';
  const plan2 = await svc.invoke(dshLeadSid, 'propose', {
    goal: '批准前切只读测试',
    members: [{ role: '开发', title: '成员丙', kind: 'codeagent', account: 'pool-a', model: 'GLM-5.2', task: '检查审批' }],
  });
  sessions.get(dshLeadSid).permissionMode = 'plan';
  await assert.rejects(
    svc.decide({ leadSid: dshLeadSid, planId: plan2.planId, approve: true }),
    /权限已变化|只读/,
    '提交后切只读时 decideNow 必须拦截',
  );
  sessions.get(dshLeadSid).permissionMode = 'default';

  // 11b. core/hub-cli/service.js caller 放行已登记的非 CodeAgent 负责人（teamOfLead）
  const hubCli = createHubCliService({
    dataDir: dir,
    getConfig: () => ({}),
    logger: quiet,
    deps: {
      getSession: id => sessions.get(id) || null,
      getAllSessions: () => [...sessions.values()],
      listKnownSessions: () => [...sessions.values()],
      isAgentTurnActive: () => false,
      teamOfMember: id => svc.teamOfMember(id),
      teamOfLead: id => svc.teamOfLead(id),
    },
  });
  const listByDshLead = await hubCli.invoke(dshLeadSid, 'sessions', {});
  assert.ok(Array.isArray(listByDshLead.sessions), 'hub-cli 放行非 CodeAgent 负责人调用');

  // 11c. session-store 持久化 hubTeamLead + core/session-manager.js 为 DSH 负责人注入 dshIdentity（含新建与恢复）
  const prevHubDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => {
    if (prevHubDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevHubDataDir;
  });
  sessionStore.saveSessionFile(dshLeadSid, { id: dshLeadSid, kind: 'deepseek-acp', title: 'DSH 统筹官', hubTeamLead: true });
  const loadedMeta = sessionStore.loadSessionFile(dshLeadSid);
  assert.equal(loadedMeta.hubTeamLead, true, 'session-store 磁盘持久化保留 hubTeamLead');
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(smSrc, /isTeamDshLead\s*=\s*!!\(opts\.hubTeamLead \|\| \(typeof global !== 'undefined' && global\.__teamService\?\.teamOfLead\?\.\(id\)\)\)/);
  assert.match(smSrc, /codingDsh \|\| isTeamDshLead \|\| \(opts\.hubTeamMember && !isDshCard && !structuredDsh\)/);

  // 11d. renderer/sidebar-s2.js 兜底路径只放行支持带队的 4 种工具，不误消费 pending
  const winListeners = {}, ipcListeners = {}, invoked = [], notices = [];
  const doc = { defaultView: { addEventListener: (n, fn) => { winListeners[n] = fn; }, setTimeout } };
  const ipc = { on: (n, fn) => { ipcListeners[n] = fn; }, invoke: async (_ch, a) => { invoked.push([a.leadSid, a.sessionId]); return { ok: true }; } };
  const s2Sessions = new Map([['x', { id: 'x', kind: 'claude', title: 'x' }]]);
  const actions = s2.createS2TeamActions({
    document: doc,
    ipcRenderer: ipc,
    getSessions: () => s2Sessions,
    openLauncher() {},
    notify: (msg, level) => notices.push([level, msg]),
  });
  actions.startLeadForSelection(['x']);
  // 不支持的工具（gemini / powershell）不触发挂接也不清空 pending
  ipcListeners['session-created'](null, { createRequestId: 'r-gem', session: { id: 'gem-1', kind: 'gemini' } });
  ipcListeners['session-created'](null, { createRequestId: 'r-ps', session: { id: 'ps-1', kind: 'powershell' } });
  assert.ok(actions.pending(), '不支持的工具绝不误消费 pending');
  assert.deepEqual(invoked, []);
  // 支持的工具（deepseek-acp）正常触发挂接
  ipcListeners['session-created'](null, { createRequestId: 'r-dsh', session: { id: 'dsh-lead', kind: 'deepseek-acp' } });
  await delay(10);
  assert.deepEqual(invoked, [['dsh-lead', 'x']]);
  assert.match(notices[0][1], /CodeAgent \/ Claude Code \/ Codex \/ DSH/);
});

test('12. [P1-4 & P1-5] 重启切回并行不被旧盘翻回接力；老群新提问在跑一览不误报卡住', async t => {
  const { buildRunningOverview } = require('../core/running-overview');
  const { HubTools } = require('../core/company-assistant/hub-tools');

  const prevHubDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm188-p14-'));
  process.env.CLAUDE_HUB_DATA_DIR = storeDir;
  const meetingId = 'mt-p14-restore';
  t.after(() => {
    meetingStore.cancelDirty(meetingId);
    if (prevHubDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevHubDataDir;
    fs.rmSync(storeDir, { recursive: true, force: true });
  });
  meetingStore.saveMeetingFile(meetingId, {
    id: meetingId,
    title: '旧接力群',
    groupChat: true,
    subSessions: ['s1', 's2'],
    replyMode: 'relay',
    relayOrder: ['s2', 's1'],
    _timeline: [{ idx: 0, sid: 's1', text: '旧记录', ts: 1 }],
    _cursors: { s1: 1 },
    _nextIdx: 1,
    _timelineLoaded: true,
  });

  const mgrA = new MeetingRoomManager();
  mgrA.restoreMeeting({
    id: meetingId,
    title: '旧接力群',
    groupChat: true,
    subSessions: ['s1', 's2'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }],
    replyMode: 'relay',
    relayOrder: ['s2', 's1'],
  });
  mgrA.updateMeeting(meetingId, { replyMode: 'parallel', relayOrder: null });
  mgrA.loadTimelineLazy(meetingId);
  const afterLazyA = mgrA.getMeeting(meetingId);
  assert.equal(afterLazyA.replyMode, 'parallel', '切回并行后 loadTimelineLazy 绝不翻回接力');
  assert.equal(afterLazyA.relayOrder, null, '清空顺序后 loadTimelineLazy 绝不翻回旧顺序');
  assert.equal('_replyModeModified' in afterLazyA, false, '不向外部暴露内部标记字段');

  const mgrB = new MeetingRoomManager();
  mgrB.restoreMeeting({
    id: meetingId,
    title: '旧接力群',
    groupChat: true,
    subSessions: ['s1', 's2'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }],
  });
  mgrB.loadTimelineLazy(meetingId);
  const afterLazyB = mgrB.getMeeting(meetingId);
  assert.equal(afterLazyB.replyMode, 'relay', '老版本 state.json 缺字段时照常从磁盘迁移补回');
  assert.deepEqual(afterLazyB.relayOrder, ['s2', 's1']);

  // 12b. P1-5：空闲超 2 小时的老群聊刚发起新一轮（startedAt = 5 秒前，尚未首字输出）不得误报卡住嫌疑
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;
  const oldMeetingFreshTurn = {
    id: 'mt-old-fresh',
    title: '老群新提问',
    groupChat: true,
    status: 'running',
    subSessions: ['og-1'],
    lastCompletedAt: NOW - 120 * MIN,
    lastMessageTime: NOW - 5_000,
  };
  const oldMeetingStalledTurn = {
    id: 'mt-old-stalled',
    title: '老群真卡住',
    groupChat: true,
    status: 'running',
    subSessions: ['og-2'],
    lastCompletedAt: NOW - 120 * MIN,
    lastMessageTime: NOW - 45 * MIN,
  };
  const ov = buildRunningOverview({
    sessions: [
      { id: 'og-1', kind: 'claude', title: '成员1', meetingId: 'mt-old-fresh', lastOutputAt: NOW - 120 * MIN },
      { id: 'og-2', kind: 'codex', title: '成员2', meetingId: 'mt-old-stalled', lastOutputAt: NOW - 120 * MIN },
    ],
    meetings: [oldMeetingFreshTurn, oldMeetingStalledTurn],
    now: NOW,
    facts: s => ({ busy: true, kind: s.kind === 'claude' ? 'Claude Code' : 'Codex' }),
    meetingFacts: m => (m.id === 'mt-old-fresh'
      ? { busy: true, startedAt: NOW - 5_000, completedAt: m.lastCompletedAt }
      : { busy: true, startedAt: NOW - 45 * MIN, completedAt: m.lastCompletedAt }),
  });
  const freshRow = ov.rows.find(r => r.meetingId === 'mt-old-fresh');
  const stalledRow = ov.rows.find(r => r.meetingId === 'mt-old-stalled');
  assert.equal(freshRow?.group, 'running', '老群新提问 5 秒内判为 running，不误报 suspect');
  assert.equal(stalledRow?.group, 'suspect', '本轮开跑超 30 分钟无输出才判为 suspect');
  assert.doesNotMatch(ov.text, /卡：成员：/, '文本版群聊行不带误导性的进展卡「卡：」前缀');

  // P2-3：HubTools.groupChatRows 覆盖 runtimeTruth.state === 'waiting'
  const tools = new HubTools({ dir: storeDir, now: () => NOW }, {
    getAllSessions: () => [{ id: 'w-s1', kind: 'claude', title: '成员1', meetingId: 'mt-wait', status: 'idle', runtimeTruth: { state: 'waiting' } }],
    getMeetings: () => [{ id: 'mt-wait', title: '等待确认群', groupChat: true, status: 'idle', subSessions: ['w-s1'] }],
    isAgentTurnActive: () => false,
  });
  const gRows = tools.groupChatRows();
  assert.equal(gRows.length, 1);
  assert.equal(gRows[0].state, 'stuck', 'runtimeTruth.state=waiting 正确归入等待确认态');
});
