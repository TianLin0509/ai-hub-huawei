'use strict';
// Issue #1155：小队成员干活慢，负责人被提前叫醒验收，拿到空结果。
// 以前成员每棒上限写死 30 分钟、在干活时最多再顺延 8 分钟，到点就交回负责人。
// 现在：每棒时限可在小队设置里选（30/60/120 分钟，默认 30 不变）；到点时成员仍在出内容 / 调工具就自动续等，
// 不问用户，最长到时限的 3 倍；到总上限（或超过时限后长时间没有新输出、但仍在运行）才交回负责人，
// 标为「仍在跑、已交回部分结果」，不记成员失败。非小队场景计时不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-1155-'));
process.env.CLAUDE_HUB_DATA_DIR = dataRoot;
test.after(() => { try { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const P = require('../core/squad-protocol');
const gc = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { createSquadEngine } = require('../main/groupchat/squad-engine');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(20); } };
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => '__still_waiting__')]);

// ── 配置 ──
test('#1155 小队配置有「成员每棒时限」：默认 30 分钟，只认 30/60/120', () => {
  assert.equal(P.normalizeConfig(null).memberTurnMinutes, 30, '老用户默认不变');
  assert.equal(P.normalizeConfig({ memberTurnMinutes: 60 }).memberTurnMinutes, 60);
  assert.equal(P.normalizeConfig({ memberTurnMinutes: '120' }).memberTurnMinutes, 120);
  assert.equal(P.normalizeConfig({ memberTurnMinutes: 45 }).memberTurnMinutes, 30, '不在选项里的值回到默认');
  assert.deepEqual(P.MEMBER_TURN_MINUTE_CHOICES, [30, 60, 120]);
});

// ── 小队引擎（派发器换成桩，只看引擎怎么用时限、怎么显示自动续等、怎么处理部分结果） ──
function squadRig(t, { memberDispatch, leaderReplies = [] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(dataRoot, 'eng-'));
  const meeting = { id: 'room-' + path.basename(dataDir), groupChat: true, participants: [0, 1] };
  const list = [
    { memberId: 'm1', sid: 's1', index: 0, displayName: '成员 1' },
    { memberId: 'm2', sid: 's2', index: 1, displayName: '成员 2' },
  ];
  const calls = [];
  const changed = [];
  const dispatcher = {
    async dispatchGroupChatTurn(_id, opts) {
      calls.push(opts);
      if (opts.targetMemberIds.includes('m2')) return memberDispatch(opts);
      const text = leaderReplies.length ? leaderReplies.shift() : '验收完成，直接答复用户。';
      return { status: 'completed', turnNum: 3, results: [{ sid: 's1', status: 'completed', text }] };
    },
  };
  const engine = createSquadEngine({
    getHubDataDir: () => dataDir,
    meetingManager: { getMeeting: () => meeting },
    getDispatcher: () => dispatcher,
    getMembers: () => list,
    ensureMemberReady: async () => {},
    sendToRenderer: (ch, v) => { if (ch === 'squad:changed') changed.push(v); },
    logger: { warn() {}, log() {} },
  });
  const leaderBase = async () => ({ status: 'completed', turnNum: 1, results: [{ sid: 's1', status: 'completed', text: '好的。\n【派工·依次】\n@m2 跑一次长仿真并汇报' }] });
  t.after(() => engine.freeze?.());
  return { engine, meeting, calls, changed, leaderBase };
}

test('#1155 小队按设置里的时限派成员：选 60 分钟，成员这一棒的上限就是 60 分钟', { timeout: 10000 }, async t => {
  const rig = squadRig(t, { memberDispatch: async () => ({ status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'completed', text: '仿真跑完了' }] }) });
  rig.engine.configure(rig.meeting.id, { enabled: true, leaderMemberId: 'm1', memberTurnMinutes: 60 });
  await rig.engine.userTurn(rig.meeting.id, { userInput: '跑仿真' }, rig.leaderBase);
  await until(() => rig.calls.length >= 2, 5000);
  const memberCall = rig.calls.find(c => c.targetMemberIds.includes('m2'));
  assert.equal(memberCall.turnTimeoutMs, 60 * 60 * 1000);
});

test('#1155 默认 30 分钟不变（老配置文件没有这一项）', { timeout: 10000 }, async t => {
  const rig = squadRig(t, { memberDispatch: async () => ({ status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'completed', text: '好了' }] }) });
  rig.engine.configure(rig.meeting.id, { enabled: true, leaderMemberId: 'm1' });
  await rig.engine.userTurn(rig.meeting.id, { userInput: '跑仿真' }, rig.leaderBase);
  await until(() => rig.calls.length >= 2, 5000);
  assert.equal(rig.calls.find(c => c.targetMemberIds.includes('m2')).turnTimeoutMs, 30 * 60 * 1000);
});

test('#1155 新口径：到时限仍在干活不问用户——进度条只读显示自动续等，没有按钮与选择入口', { timeout: 10000 }, async t => {
  let release;
  const rig = squadRig(t, {
    memberDispatch: opts => new Promise(resolve => {
      release = resolve;
      assert.equal(opts.squadMember, true, '小队派成员时告诉派发器按小队口径续等');
      assert.equal(opts.onOverrun, undefined, '不再传询问回调');
      opts.onAutoExtend({ memberId: 'm2', sid: 's2', label: '成员 2', elapsedMs: 30 * 60_000, autoUntil: Date.now() + 60 * 60_000 });
    }),
  });
  rig.engine.configure(rig.meeting.id, { enabled: true, leaderMemberId: 'm1' });
  await rig.engine.userTurn(rig.meeting.id, { userInput: '跑仿真' }, rig.leaderBase);
  await until(() => !!release, 5000);
  const live = rig.engine.view(rig.meeting.id).run;
  assert.ok(live.overruns?.m2, '进度条显示这位成员在自动续等');
  assert.ok(live.overruns.m2.autoUntil > Date.now());
  assert.equal('choice' in live.overruns.m2, false, '没有选择状态');
  assert.equal(typeof rig.engine.overrunChoice, 'undefined', '撤掉「继续等 / 现在交回」入口');
  release({ status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'completed', text: '跑完了' }] });
  await until(() => rig.calls.length >= 2, 5000);
  assert.equal(rig.engine.view(rig.meeting.id).run?.overruns?.m2, undefined, '交回后状态收起');
});

test('#1155 新口径：到总上限仍在干活交回部分结果——负责人提示写清、不记失败', { timeout: 10000 }, async t => {
  const rig = squadRig(t, { memberDispatch: async () => ({ status: 'completed', turnNum: 2,
    results: [{ sid: 's2', status: 'errored', reason: 'response_timeout', failure: { code: 'response_timeout' }, stillRunning: 'cap', text: '前半段结论' }] }) });
  rig.engine.configure(rig.meeting.id, { enabled: true, leaderMemberId: 'm1' });
  await rig.engine.userTurn(rig.meeting.id, { userInput: '跑仿真' }, rig.leaderBase);
  await until(() => rig.calls.length >= 2, 5000);
  const back = rig.calls[1].userInput;
  assert.match(back, /@m2 成员 2：到总上限仍在干活，已交回已有的部分结果/);
  assert.match(back, /它可能还没做完/);
  assert.doesNotMatch(back, /没有完成/, '不当成员失败');
});

test('#1155 新口径：超过时限后长时间没输出但仍在运行，交回部分结果并写清', { timeout: 10000 }, async t => {
  const rig = squadRig(t, { memberDispatch: async () => ({ status: 'completed', turnNum: 2,
    results: [{ sid: 's2', status: 'errored', reason: 'response_timeout', failure: { code: 'response_timeout' }, stillRunning: 'silent' }] }) });
  rig.engine.configure(rig.meeting.id, { enabled: true, leaderMemberId: 'm1' });
  await rig.engine.userTurn(rig.meeting.id, { userInput: '跑仿真' }, rig.leaderBase);
  await until(() => rig.calls.length >= 2, 5000);
  assert.match(rig.calls[1].userInput, /长时间没有新输出，但仍在运行，已交回已有的部分结果/);
});

test('#1155 新口径：真失败照旧报真实原因（部分结果标记只认这一棒）', { timeout: 10000 }, async t => {
  let leg = 0;
  const rig = squadRig(t, {
    leaderReplies: ['接着做。\n【派工·依次】\n@m2 把剩下的跑完', '验收完成。'],
    memberDispatch: async () => {
      leg += 1;
      return leg === 1
        ? { status: 'completed', turnNum: 2, results: [{ sid: 's2', status: 'errored', reason: 'response_timeout', failure: { code: 'response_timeout' }, stillRunning: 'cap' }] }
        : { status: 'completed', turnNum: 4, results: [{ sid: 's2', status: 'errored', reason: 'auth_required', failure: { code: 'auth_required' } }] };
    },
  });
  rig.engine.configure(rig.meeting.id, { enabled: true, leaderMemberId: 'm1' });
  await rig.engine.userTurn(rig.meeting.id, { userInput: '跑仿真' }, rig.leaderBase);
  await until(() => rig.calls.length >= 4, 5000);
  assert.match(rig.calls[1].userInput, /到总上限仍在干活/);
  assert.match(rig.calls[3].userInput, /没有完成（登录或授权已失效）/);
});

// ── 派发器（真实 dispatcher + 真实 AcpSession 卡片成员，与 unit-squad-fix-20261210 同一做法） ──
function cardRoom(t, deps = {}) {
  const { AcpSession } = require('../core/acp-session');
  const dataDir = fs.mkdtempSync(path.join(dataRoot, 'card-'));
  const sid = 'card1';
  const session = { id: sid, kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle' };
  const meeting = { id: 'card-room-' + path.basename(dataDir), groupChat: true, subSessions: [sid], participants: [0], slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const native = new AcpSession({ id: sid, cwd: dataDir, kind: 'codeagent' });
  native.ready = Promise.resolve();
  native.threadId = 'thread';
  native.apply({ type: 'snapshot', thread: { id: native.threadId, status: { type: 'idle' }, turns: [] } });
  const requests = [];
  native.client = { request(method, params) { return new Promise((resolve, reject) => requests.push({ method, text: params?.prompt?.[0]?.text, resolve, reject })); }, fail(error) { throw error; } };
  native.on('lifecycle', event => tap.emit(event.type, event));
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), { getSession: () => session, getNativeSession: () => native, getGroupChatReady: () => true });
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {} }, sendToRenderer() {},
    activeMaxExtraMs: 600, ...deps,
  });
  const update = u => native.notification({ method: 'session/update', params: { sessionId: native.threadId, update: u } });
  t.after(async () => { for (const r of requests) { try { r.resolve({ stopReason: 'end_turn' }); } catch { /* 已结束 */ } } await sleep(50); });
  return { meeting, dispatcher, requests, update, native, orch };
}
// 一直在出内容（liteActivity 是会话记录跟进，慢工具也算在干活）。
function keepBusy(t, f) {
  const ticker = setInterval(() => { f.native.liteActivity = { eventAt: Date.now(), visibleAt: 0, step: '仿真中' }; }, 40);
  t.after(() => clearInterval(ticker));
  return () => clearInterval(ticker);
}

// 卡片成员：受理后连接正常、这一轮在跑就算「仍在运行」；keepBusy 模拟一直有输出。
const SQUAD = { squadMember: true };

test('#1155 派发器·卡片成员：到时限仍在出内容就自动续等，超过旧上限也不交回；到 3 倍总上限交回部分结果', { timeout: 20000 }, async t => {
  const f = cardRoom(t, { activeMaxExtraMs: 200 });
  const ext = [];
  const ended = [];
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑仿真', turnTimeoutMs: 800, ...SQUAD,
    onAutoExtend: info => ext.push(info), onAutoExtendEnd: info => ended.push(info) });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  keepBusy(t, f);
  const started = Date.now();
  await until(() => ext.length === 1, 3000);
  assert.equal(ext[0].memberId, 'm1');
  assert.ok(ext[0].autoUntil > Date.now(), '告诉进度条续等到几点');
  // 余量留足（整机满载时定时器会晚）：旧上限 = 1.0 秒，总上限 = 2.4 秒。
  assert.equal(await within(turn, 600), '__still_waiting__', '旧上限（时限 + 0.2 秒）早过了，仍在出内容就接着等');
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__', '到总上限一定交回');
  const item = result.results.find(r => r.sid === 'card1');
  assert.equal(item.stillRunning, 'cap', '标为仍在跑、交回部分结果');
  assert.ok(Date.now() - started >= 2000, '至少等到时限的 3 倍附近');
  assert.equal(ext.length, 1, '只通知一次，不刷屏');
  await until(() => ended.length === 1, 2000);
});

test('#1155 派发器·卡片成员：超过时限后长时间没新输出、但仍在运行，静默超宽限交回部分结果', { timeout: 20000 }, async t => {
  const f = cardRoom(t, { activeMaxExtraMs: 300, activeGraceMs: 100 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑仿真', turnTimeoutMs: 300, ...SQUAD,
    onAutoExtend() {}, onAutoExtendEnd() {} });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();     // 受理后一直不出内容（慢工具），但这一轮在跑
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__');
  assert.equal(result.results.find(r => r.sid === 'card1').stillRunning, 'silent');
});

test('#1155 派发器：非小队群聊计时不变——到点有界顺延后按超时收，不打部分结果标记', { timeout: 20000 }, async t => {
  const f = cardRoom(t, { activeMaxExtraMs: 200 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑仿真', turnTimeoutMs: 300 });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  keepBusy(t, f);
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__');
  const item = result.results.find(r => r.sid === 'card1');
  assert.equal(item.failure?.code, 'response_timeout');
  assert.equal(item.stillRunning, undefined);
});

// ── 判断模块（纯函数，假时钟） ──
const { createTurnOverrun } = require('../main/groupchat/turn-overrun');
const policy = (t0, extra = {}) => createTurnOverrun({ startTs: 0, hardTimeoutMs: 100, silentGraceMs: 40, graceMs: 20, extendMs: 1000,
  squad: true, now: () => t0.v, ...extra });

test('#1155 判断：最近有输出就续等到 3 倍时限，到点交回部分结果', () => {
  const t0 = { v: 100 };
  const ext = [];
  const o = policy(t0, { onAutoExtend: i => ext.push(i) });
  assert.equal(o.decide({ lastAt: 95 }).wait, 200, '续等到 300');
  assert.equal(ext[0].autoUntil, 300);
  t0.v = 299;
  assert.ok(o.decide({ lastAt: 290 }).wait > 0);
  t0.v = 300;
  assert.deepEqual(o.decide({ lastAt: 299 }), { end: 'partial', kind: 'cap' });
  assert.equal(ext.length, 1);
});

test('#1155 判断：只在运行、没输出——静默超宽限交回部分结果；既不在跑也没输出按超时收', () => {
  const t0 = { v: 100 };
  const o = policy(t0);
  assert.equal(o.decide({ lastAt: 10, running: true }).wait, 40, '从时限起算静默');
  t0.v = 140;
  assert.deepEqual(o.decide({ lastAt: 10, running: true }), { end: 'partial', kind: 'silent' });
  assert.deepEqual(policy({ v: 100 }).decide({ lastAt: 10, running: false }), { end: 'timeout' });
});

test('#1155 判断：等审批的时间不算「没输出」', () => {
  const t0 = { v: 130 };
  const o = policy(t0);
  o.touch();                  // 刚等完审批
  t0.v = 160;                 // 离时限 60 > 宽限 40，但离审批结束才 30
  assert.ok(o.decide({ lastAt: 10, running: true }).wait > 0);
});

test('#1155 判断：非小队与原来逐分支一致', () => {
  const t0 = { v: 100 };
  const o = createTurnOverrun({ startTs: 0, hardTimeoutMs: 100, silentGraceMs: 40, graceMs: 20, extendMs: 1000, now: () => t0.v,
    onAutoExtend() { throw new Error('非小队不通知'); } });
  assert.equal(o.decide({ lastAt: 95 }).wait, 40, '有界顺延到时限 + 宽限');
  t0.v = 140;
  assert.deepEqual(o.decide({ lastAt: 139, running: true }), { end: 'timeout' });
});

test('#1155 复审 P1-1 卡片成员：到总上限交回部分结果时卡片有已流正文、负责人上下文里有这条；之后答完补回完整回答', { timeout: 20000 }, async t => {
  const f = cardRoom(t, { activeMaxExtraMs: 200 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑仿真', turnTimeoutMs: 300, ...SQUAD,
    onAutoExtend() {}, onAutoExtendEnd() {} });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  f.update({ sessionUpdate: 'agent_message_chunk', messageId: 'p', content: { type: 'text', text: '卡片已流出的前半段' } });
  keepBusy(t, f);
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__');
  const item = result.results.find(r => r.sid === 'card1');
  assert.equal(item.stillRunning, 'cap');
  const msg = () => f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === 'card1' && m.turnNum === result.turnNum);
  assert.match(String(msg()?.content || ''), /卡片已流出的前半段/, '卡片上有已流出的正文');
  assert.equal(msg().failure?.code, 'response_timeout');
  assert.match(JSON.stringify(f.orch.buildDelta('leader-sid', '验收')), /卡片已流出的前半段/, '负责人下一轮看得到');
  f.update({ sessionUpdate: 'agent_message_chunk', messageId: 'p', content: { type: 'text', text: '，后半段也写完了' } });
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await until(() => msg()?.status === 'completed' && /后半段也写完了/.test(String(msg()?.content || '')), 5000);
});
