'use strict';
// 负责人 #1363（定因报告 #1361，Issue #69 / #97）：小队派活卡死与新成员误点亮。
// 真机复现（隔离 Hub、真 Claude 替身、整机满载）：小队需求贴进负责人终端、回车也补按了，CLI 没接收提交；
// 群聊回合不带 turnTimeoutMs → 硬超时不生效 → 卡片永远「思考中」、小队永远「正在理解需求」。
// 这里用真实的 dispatcher（createGroupChatDispatcher）、真实的小队引擎（createSquadEngine）、真实的群聊编排器与卡片状态，
// 只把「往终端写」这一步换成固定回执（与 unit-groupchat-pty-input-waiting 同一做法），各时限缩短到毫秒级。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-fix-'));
process.env.CLAUDE_HUB_DATA_DIR = dataRoot;
test.after(() => { try { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const gc = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { createSquadEngine } = require('../main/groupchat/squad-engine');
const card = require('../renderer/groupchat-answer-card-state');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(20); } };
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => '__still_waiting__')]);

// 三位终端方式的 CodeAgent 成员：成员 1 是负责人。send(sid, prompt, options) 决定「往终端写」的回执。
function room(t, { send, submitNotReceivedMs = 60_000, leaderTurnTimeoutMs, memberTurnTimeoutMs, streamed = () => '', waiting = () => null, active = () => false, tapOverrides = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(dataRoot, 'room-'));
  const sids = ['ld', 'w2', 'w3'];
  const sessions = new Map(sids.map((sid, i) => [sid, { id: sid, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'idle', title: `成员 ${i + 1}` }]));
  const meeting = { id: 'room-' + path.basename(dataDir), groupChat: true, subSessions: sids.slice(), participants: [0],
    slotSpecs: sids.map((_, i) => ({ memberId: `m${i + 1}`, kind: 'codeagent' })) };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {},
    getStreamingText: () => [], getStreamingBlocks: () => [],
    hasCodexUserMessageSince: async () => false, extractLatestTurn: async () => null, ...tapOverrides });
  // 终端屏幕：STUCK 时正文还留在输入框里（与真机一样，回车没生效）。
  const screens = new Map();
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: sid => sessions.get(sid), getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => true, getSessionBuffer: sid => screens.get(sid) || '', getGroupChatLastActivity: () => 0,
    isAgentTurnActive: sid => active(sid),
  });
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null), getAllMeetings: () => [meeting] },
    isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer() {}, submitNotReceivedMs, getPtyInputWaiting: sid => waiting(sid), clearPtyInputWaiting() {},
  });
  const writes = [];
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', (sid, prompt, _kind, options) => {
    writes.push({ sid, prompt });
    const receipt = send(sid, prompt, options);
    // 长正文在 Claude Code 里折叠成「[Pasted text #1 +N lines]」留在输入框（真机日志：贴进去、补过回车，CLI 没开工）。
    if (receipt === STUCK) screens.set(sid, `> [Pasted text #1 +${String(prompt).split(String.fromCharCode(10)).length} lines]` + String.fromCharCode(10));
    return Promise.resolve(receipt);
  });
  t.mock.method(watcher, 'extractStreamingText', sid => ({ text: streamed(sid), blocks: [], source: streamed(sid) ? 'transcript' : 'placeholder' }));
  t.after(() => { try { dispatcher.interruptMeetingTurn(meeting.id); } catch { /* 已结束 */ } });
  const engine = createSquadEngine({
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null) },
    getDispatcher: () => dispatcher, getMembers: m => dispatcher.groupMembersForMeeting(m, { includeDormant: true }),
    ensureMemberReady: async () => {}, getOrchestrator: () => orch, logger: { warn() {}, log() {} },
    ...(leaderTurnTimeoutMs ? { leaderTurnTimeoutMs } : {}), ...(memberTurnTimeoutMs ? { memberTurnTimeoutMs } : {}),
  });
  engine.configure(meeting.id, { enabled: true, leaderMemberId: 'm1' });
  const base = (id, args) => dispatcher.dispatchGroupChatTurn(id, args);
  const run = () => engine.view(meeting.id).run;
  const notes = () => orch.state.messages.filter(m => m.systemNote || m.role === 'system').map(m => String(m.content || ''));
  // 让某位成员这一轮答完（Stop 钩子 + 正文），与真实 transcript-tap 同一事件。
  const answer = (sid, text) => tap.emit('turn-complete', { hubSessionId: sid, signalSource: 'stop_hook', text, completedAt: Date.now() });
  return { meeting, dispatcher, engine, base, run, notes, writes, answer, orch, tap, screens };
}
const ACK = { ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' };
// 真机日志里的那种：正文写进去了、补过回车，CLI 始终没回报开工。
const STUCK = { ok: true, sendStatus: 'stuck' };

test('A 群聊卡片：提交始终没被接收，到时限落「没收到」终态，给「打开 CLI」「重试」，不自动重发', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 300 });
  const result = await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', targetMemberIds: ['m1'] }), 6000);
  assert.notEqual(result, '__still_waiting__', '以前这里永远等下去（卡片一直「思考中」）');
  const item = result.results.find(r => r.sid === 'ld');
  assert.equal(item.status, 'errored');
  assert.equal(item.failure.code, 'submission_not_received');
  assert.equal(f.writes.length, 1, '不自动重发');
  const message = { sid: 'ld', turnNum: result.turnNum, status: 'errored', failure: item.failure };
  const failureText = card.answerFailureText(message);
  assert.match(failureText, /没收到这条（终端没接收提交）/);
  const view = card.plan({ message, state: { currentMode: 'group', currentTurn: result.turnNum }, failureText });
  assert.equal(view.statusText, '没收到');
  assert.ok(view.exposed.includes('openCli') && view.exposed.includes('retryFailed'), JSON.stringify(view.exposed));
  assert.ok(view.exposed.includes('extract'), '可能其实收到了（迟到回答），留着「提取」（复审 P1-2）');
});

test('A 有开工证据（回执确认、会话记录里有这条）就不判「没收到」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK, submitNotReceivedMs: 200 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', targetMemberIds: ['m1'] });
  await sleep(600);
  f.answer('ld', '你好');
  const result = await within(turn, 6000);
  assert.equal(result.results.find(r => r.sid === 'ld').status, 'completed');
});

test('A 小队：负责人没收到需求，小队停下，进度条和群里写清是谁没收到', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 300 });
  await within(f.engine.userTurn(f.meeting.id, { userInput: '先让 @m2 列三个水果，再让 @m3 翻译' }, f.base), 6000);
  await until(() => f.run()?.status === 'error', 6000);
  assert.match(f.run().note, /负责人 成员 1 没收到这条（终端没接收提交）/);
  assert.match(f.run().note, /打开负责人的 CLI/);
  assert.ok(f.notes().some(n => /负责人 成员 1 没收到这条/.test(n)), '群里也留一行');
});

test('B 小队成员这一棒超时：落终态并交回负责人，负责人收口', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK, memberTurnTimeoutMs: 400 });
  const leaderTurns = () => f.writes.filter(w => w.sid === 'ld').length;
  const userTurn = f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base);
  await until(() => leaderTurns() === 1 && f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '好的。\n【派工·依次】\n@m2：列三个水果');
  await userTurn;
  // 成员 2 收到了任务，但一直不答完：30 分钟（这里 0.4 秒）到时落「等待回答超时」，交回负责人。
  await until(() => leaderTurns() === 2 && f.dispatcher.getActiveWatchers().has('ld'), 10000);
  assert.equal(f.run().steps[0].state, 'failed');
  assert.match(f.writes.filter(w => w.sid === 'ld').at(-1).prompt, /没有完成|没能交回|未完成|超时|没收到/);
  f.answer('ld', '成员 2 没交回，我直接给你：苹果、香蕉、橙子。');
  await until(() => f.run()?.status === 'done', 6000);
});

test('B 小队负责人这一棒超时：小队落终态停下，群里提示用户', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK, leaderTurnTimeoutMs: 400 });
  await within(f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base), 8000);
  await until(() => f.run()?.status === 'error', 8000);
  assert.match(f.run().note, /负责人 成员 1/);
  assert.ok(f.notes().some(n => /成员 1/.test(n) && /停下/.test(n)), JSON.stringify(f.notes()));
});

test('C 成员在等你确认模型：卡片与小队进度条点名；超过 3 分钟（这里 0.3 秒）落「未发出」', { timeout: 20000 }, async t => {
  // 真实发送入口 + 真实等模型确认：会话模型不可用，确认要用户在成员会话里点，迟迟不点。
  const watcher = require('../core/group-chat-watcher');
  const sm = { getSession: () => ({ id: 'cm', kind: 'codeagent' }), getSessionBuffer: () => '', getGroupChatReady: () => true,
    getGroupChatLastActivity: () => 0, getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    ensureSessionModelReady: async () => { throw Object.assign(new Error('模型不可用'), { code: 'SESSION_MODEL_UNAVAILABLE' }); } };
  const confirmSessionModel = (_sid, _error, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('已取消'), { stopped: true, notSent: true })), { once: true });
  });
  watcher.init({ sessionManager: sm, confirmSessionModel, cliReadyDetector: require('../core/group-chat-cli-ready-detector') });
  let waited = 0;
  let error = null;
  try {
    await within(watcher.sendToPty('cm', '你好', 'codeagent', { groupAnswer: { meetingId: 'g' }, metadata: { meetingId: 'g' },
      modelConfirmLimitMs: 300, onModelConfirmationWait: () => { waited += 1; } }).then(r => { throw Object.assign(new Error('resolved'), { result: r }); }), 5000);
  } catch (e) { error = e; }
  assert.equal(waited, 1, '进入等待就通知卡片');
  assert.equal(error?.code, 'model_confirmation_timeout', error?.message);
  assert.equal(error.notSent, true);
  const failure = require('../core/groupchat-attempt-protocol').classifyProviderFailure({ code: error.code, reason: error.message, notSent: true, force: true });
  assert.equal(failure.code, 'model_confirmation_timeout');
  const message = { sid: 'cm', turnNum: 1, status: 'errored', failure };
  const failureText = card.answerFailureText(message);
  const done = card.plan({ message, state: { currentMode: 'group', currentTurn: 1 }, failureText });
  assert.equal(done.statusText, '未发出');
  assert.ok(done.exposed.includes('openCli') && done.exposed.includes('retryFailed'), JSON.stringify(done.exposed));
  const pending = card.plan({ message: { sid: 'cm', turnNum: 1, status: 'waiting', statusReason: 'model_confirmation_pending' }, state: { currentMode: 'group', currentTurn: 1 } });
  assert.equal(pending.statusText, '在等你确认模型');
  assert.ok(pending.exposed.includes('openCli'));
});

test('C 小队：派发器把「在等你确认模型」接到小队进度条上，点名是谁', { timeout: 20000 }, async t => {
  const f = room(t, { send: (_sid, _prompt, options) => { options.onModelConfirmationWait?.(); return new Promise(() => {}); } });
  void f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base);
  await until(() => /成员 1 在等你确认模型/.test(f.run()?.note || ''), 5000);
  const attempt = Object.values(f.orch.state.attempts).find(a => a.sid === 'ld');
  assert.equal(attempt.status, 'waiting');
  assert.equal(attempt.reason, 'model_confirmation_pending');
});

test('D 负责人第一棒没写派工块：群里留一行人话，说明成员都没收到任务', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK });
  const userTurn = f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base);
  await until(() => f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '已经派给成员 2 了，稍等。');
  await userTurn;
  await until(() => f.run()?.status === 'done');
  assert.ok(f.notes().some(n => /负责人 成员 1 这次没有派工/.test(n) && /成员都没有收到任务/.test(n)), JSON.stringify(f.notes()));
});

test('E 小队开着时「+ 成员」：真实 addMeetingSubInternal 不把新成员推进点亮名单；没开小队照旧点亮', async () => {
  const { MeetingRoomManager } = require('../core/meeting-room');
  const handlers = require('../main/ipc/meeting-create-handlers');
  const capabilities = require('../core/codeagent-capabilities');
  const realPrepare = capabilities.prepareForKind;
  capabilities.prepareForKind = async () => {};
  try {
    for (const squadOn of [true, false]) {
      const dataDir = fs.mkdtempSync(path.join(dataRoot, 'add-'));
      const mm = new MeetingRoomManager();
      const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '小队群' });
      for (const sid of ['a1', 'a2', 'a3']) mm.addSubSession(meeting.id, sid);
      mm.setSlotSpecs(meeting.id, [{ memberId: 'm1' }, { memberId: 'm2' }, { memberId: 'm3' }]);
      const engine = createSquadEngine({ getHubDataDir: () => dataDir, meetingManager: mm, getDispatcher: () => null,
        getMembers: m => m.subSessions.map((sid, i) => ({ sid, index: i, memberId: `m${i + 1}`, displayName: `成员 ${i + 1}` })),
        ensureMemberReady: async () => {} });
      if (squadOn) { engine.configure(meeting.id, { enabled: true, leaderMemberId: 'm1' }); mm.setParticipants(meeting.id, [0]); }
      else mm.setParticipants(meeting.id, [0, 1, 2]);
      let n = 0;
      const add = handlers.createMeetingSubAdder({ meetingManager: mm, slotIds: ['a', 'b', 'c', 'd'], getHookPort: () => 0, scenes: {},
        isCodexBaseKind: () => false, registerSessionForTap() {}, sendToRenderer() {}, isIsolatedHub: () => false,
        fs: { mkdirSync() {}, readFileSync: (...a) => fs.readFileSync(...a) }, path, getSlotPromptName: () => 'slot', getHubDataDir: () => dataDir,
        sessionManager: { createSession: kind => ({ id: `new${++n}`, kind }) } });
      const result = await add(meeting.id, 'claude', { model: 'opus' });
      assert.ok(result && result.meeting, '加成员成功');
      assert.equal(mm.getMeeting(meeting.id).subSessions.length, 4);
      assert.deepEqual(mm.getMeeting(meeting.id).participants, squadOn ? [0] : [0, 1, 2, 3],
        squadOn ? '小队开着：只点亮负责人（以前变成 [0,3]）' : '普通群聊：新成员照旧点亮');
    }
  } finally { capabilities.prepareForKind = realPrepare; }
});

test('G 「正在添加成员…」加好后换成「已添加」并自动收起；切走的群里只清这条提示', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  const at = src.indexOf("_showGcEscapeNotice('正在添加成员…');");
  assert.ok(at > 0);
  const block = src.slice(at, src.indexOf('menu.appendChild(item);', at));
  const success = block.slice(block.indexOf('meetingData[meetingId] = result.meeting;'), block.indexOf('renderHeader(result.meeting);'));
  assert.match(success, /_showGcEscapeNotice\(`已添加[^`]*`, 'warn', \{ autoDismiss: true \}\)/);
  assert.match(success, /正在添加成员\/\.test\(_gcSoftBanner\.get\(meetingId\)\?\.html \|\| ''\)\) _setGcSoftBanner\(meetingId, null\)/);
  assert.match(block, /const failText = '添加成员失败：'/, '失败照旧换成报错');
});

// ── 复审 a73433f11（m14，reviews/20261210-审小队派活落地-agy.md）：2 个 P0、3 个 P1 ──
const notMarkedWithin = async (f, ms) => {
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一下仿真', targetMemberIds: ['m1'] });
  const result = await within(turn, ms);
  return result;
};

test('P0-1 正在干活的成员不判「没收到」：卡片已有流式正文', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 200, streamed: sid => (sid === 'ld' ? '我先读一下代码，再跑仿真。' : '') });
  assert.equal(await notMarkedWithin(f, 1200), '__still_waiting__', '有开工迹象就继续等，不落「没收到」');
});

test('P0-1 停在审批 / 提问上的成员不判「没收到」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 200, waiting: sid => (sid === 'ld' ? { at: Date.now(), text: '允许写 a.txt？', tool: 'Write' } : null) });
  assert.equal(await notMarkedWithin(f, 1200), '__still_waiting__');
});

test('P0-1 CLI 报告这一轮在跑（长命令不刷屏）的成员不判「没收到」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 200, active: sid => sid === 'ld' });
  assert.equal(await notMarkedWithin(f, 1200), '__still_waiting__');
});

test('P0-1 会话记录读不到、屏幕也看不清：不算「没收到」的证据，继续等', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ({ ok: true, sendStatus: 'stuck' }), submitNotReceivedMs: 200, tapOverrides: {
    hasCodexUserMessageSince: async () => { throw new Error('rollout 还没绑定'); },
    extractLatestTurn: async () => ({ text: '', extractMode: 'read_failed' }) } });
  // 这个回执不是 STUCK 常量本身：屏幕上没有留在输入框里的正文（看不清）。
  assert.equal(await notMarkedWithin(f, 1200), '__still_waiting__');
});

test('P0-1 小队：负责人判「没收到」后不给「重新交给负责人」直接重发，改为重启或在终端里按回车', { timeout: 20000 }, async t => {
  const P = require('../core/squad-protocol');
  assert.equal(P.leaderRecoverMode('submission_not_received'), 'restart-only');
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 300 });
  await within(f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base), 6000);
  await until(() => f.run()?.status === 'error', 6000);
  assert.equal(f.run().recoverMode, 'restart-only');
  assert.doesNotMatch(f.run().note, /重新交给负责人/);
  assert.match(f.run().note, /按回车/);
});

function squadUi(t) {
  const Module = require('node:module');
  const handlers = {};
  const original = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? { ipcRenderer: { on: (ch, fn) => { handlers[ch] = fn; }, invoke: async () => ({}) } } : original.call(this, req, ...rest); };
  const file = require.resolve('../renderer/squad-ui.js');
  delete require.cache[file];
  try { const ui = require(file); return { ui, push: view => handlers['squad:changed']({}, view) }; }
  finally { Module._load = original; t.after(() => { delete require.cache[file]; }); }
}

test('P0-2 成员派工期「在等你确认模型」真的画在小队进度条上；发出去后换回原说明', { timeout: 20000 }, async t => {
  let confirmLater = null;
  const f = room(t, { send: (sid, _prompt, options) => {
    if (sid === 'w2') { options.onModelConfirmationWait?.(); return new Promise(resolve => { confirmLater = () => resolve(ACK); }); }
    return ACK;
  } });
  const userTurn = f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base);
  await until(() => f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '【派工·依次】\n@m2：列三个水果');
  await userTurn;
  await until(() => /成员 2 在等你确认模型/.test(f.run()?.note || ''), 5000);
  const { ui, push } = squadUi(t);
  push(f.engine.view(f.meeting.id));
  const row = { innerHTML: '', querySelector: () => null };
  ui.renderStrip(row, { id: f.meeting.id, groupChat: true });
  assert.match(row.innerHTML, /成员 2 在等你确认模型/, '以前派工期只画「第 1/6 轮」');
  confirmLater();
  await until(() => !/在等你确认模型/.test(f.run()?.note || ''), 5000);
});

test('P0-2 交回负责人那一棒也接上「在等你确认模型」；卡片正文给选模型指引而不是「需要审批」', { timeout: 20000 }, async t => {
  let leaderSends = 0;
  const f = room(t, { send: (sid, _prompt, options) => {
    if (sid === 'ld' && ++leaderSends === 2) { options.onModelConfirmationWait?.(); return new Promise(() => {}); }
    return ACK;
  } });
  const userTurn = f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base);
  await until(() => f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '【派工·依次】\n@m2：列三个水果');
  await userTurn;
  await until(() => f.dispatcher.getActiveWatchers().has('w2'));
  f.answer('w2', '苹果、香蕉、橙子');
  await until(() => /成员 1 在等你确认模型/.test(f.run()?.note || ''), 5000);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(src, /message\.statusReason === 'model_confirmation_pending' \? AnswerCardState\.failureReasonLabel\('model_confirmation_pending'\)/);
});

test('P1-1 停在审批上的成员到了小队时限也不强杀', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK, leaderTurnTimeoutMs: 300, waiting: sid => (sid === 'ld' ? { at: Date.now(), text: '允许运行 make？', tool: 'Bash' } : null) });
  void f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base);
  await sleep(1500);
  assert.equal(f.run().status, 'leader', '还在等用户审批，不判超时');
});

test('P1-2 判「没收到」后迟到的回答补回来：推进已读游标，下一轮不重灌；卡片留着「提取」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK, submitNotReceivedMs: 200 });
  const result = await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', targetMemberIds: ['m1'] }), 6000);
  assert.equal(result.results.find(r => r.sid === 'ld').failure.code, 'submission_not_received');
  assert.equal(f.orch.state.lastDeliveredSeq.ld ?? 0, 0);
  f.answer('ld', '你好，我其实收到了。');
  await until(() => (f.orch.state.lastDeliveredSeq.ld ?? 0) > 0, 5000);
  const failure = result.results.find(r => r.sid === 'ld').failure;
  const view = card.plan({ message: { sid: 'ld', turnNum: 1, status: 'errored', failure }, state: { currentMode: 'group', currentTurn: 1 }, failureText: card.answerFailureText({ status: 'errored', failure }) });
  assert.ok(view.exposed.includes('extract'));
});

test('P1-3 没重启就重新交给负责人时，群里不写「会话重启后」', { timeout: 20000 }, async t => {
  let first = true;
  const f = room(t, { send: (sid, _prompt, options) => {
    if (sid === 'ld' && first) { first = false; return Promise.reject(Object.assign(new Error('等你确认模型超过 3 分钟'), { notSent: true, code: 'model_confirmation_timeout' })); }
    return ACK;
  } });
  await within(f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 列三个水果' }, f.base), 6000);
  await until(() => f.run()?.status === 'error', 6000);
  assert.equal(f.run().recoverMode, 'resend');
  f.engine.resume(f.meeting.id);
  await until(() => f.orch.state.messages.some(m => /Hub 重发给负责人/.test(String(m.content || ''))), 5000);
  const card1 = f.orch.state.messages.find(m => /Hub 重发给负责人/.test(String(m.content || '')));
  assert.doesNotMatch(card1.content, /会话重启后/);
});

test('P2-2 负责人正常直接回答简单问题时不留「没有派工」那一行', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK });
  const userTurn = f.engine.userTurn(f.meeting.id, { userInput: '1+1 等于几？' }, f.base);
  await until(() => f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '等于 2。');
  await userTurn;
  await until(() => f.run()?.status === 'done');
  assert.ok(!f.notes().some(n => /没有派工/.test(n)));
});

// ── 复审 2c68f850a（m14）新 P1-1、新 P2-1，以及负责人 #1411 的范围问题 S7a（卡片成员的每棒上限）──
test('复审 2c68f850a 新 P1-1 钩子一直标着「在跑」也不能绕过无人值守步的超时（allowActiveExtend:false）', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK, active: () => true });
  const result = await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一步', targetMemberIds: ['m1'], turnTimeoutMs: 300, allowActiveExtend: false }), 5000);
  assert.notEqual(result, '__still_waiting__', '漏掉 Stop 钩子时以前会永远顺延');
  const item = result.results.find(r => r.sid === 'ld');
  assert.equal(item.status, 'errored');
  assert.equal(item.failure?.code || item.reason, 'response_timeout');
});

test('复审 2c68f850a 新 P2-1 同时派工：一位成员发出去不冲掉另一位「在等你确认模型」', { timeout: 20000 }, async t => {
  const f = room(t, { send: (sid, _prompt, options) => {
    if (sid === 'w3') { options.onModelConfirmationWait?.(); return new Promise(() => {}); }
    if (sid === 'w2') return new Promise(resolve => setTimeout(() => resolve(ACK), 150));
    return ACK;
  } });
  const userTurn = f.engine.userTurn(f.meeting.id, { userInput: '让 @m2 和 @m3 各列三个水果' }, f.base);
  await until(() => f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '【派工·同时】\n@m2：列三个水果\n@m3：列三个蔬菜');
  await userTurn;
  await until(() => f.writes.some(w => w.sid === 'w2') && f.writes.some(w => w.sid === 'w3'), 5000);
  await sleep(500);   // 成员 2 已经发出去了
  assert.match(f.run().note, /成员 3 在等你确认模型/, '成员 3 还在等，提示不能被成员 2 的发出冲掉');
  assert.doesNotMatch(f.run().note, /成员 2 在等你确认模型/);
});

// 真实 AcpSession（CodeAgent 卡片成员，公司默认运行方式），与 unit-groupchat-acp-member 同一做法。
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
    // 卡片受理后连接正常、这一轮在跑也算活跃（有界顺延）；把顺延上限缩到 0.3 秒，测「到上限就落终态」。
    activeMaxExtraMs: 300, ...deps,
  });
  const update = u => native.notification({ method: 'session/update', params: { sessionId: native.threadId, update: u } });
  // 收尾：把还挂着的请求都答完，等待器自己结算、定时器随之清掉，node --test 不会被拖住（三审 P2-2）。
  t.after(async () => { for (const r of requests) { try { r.resolve({ stopReason: 'end_turn' }); } catch { /* 已结束 */ } } await sleep(50); });
  return { meeting, dispatcher, requests, update, native, orch };
}

test('#1411 S7a 卡片成员（CodeAgent 卡片）同样受每一棒的上限：到点落「等待回答超时」，不再永远等', { timeout: 20000 }, async t => {
  const f = cardRoom(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一步', turnTimeoutMs: 300 });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();          // serve 已受理这一棒，之后一直不答完
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__', '以前卡片成员不受这个上限');
  const item = result.results.find(r => r.sid === 'card1');
  assert.equal(item.status, 'errored');
  assert.equal(item.failure?.code || item.reason, 'response_timeout');
});

test('#1411 S7a 卡片成员还在出内容时到点先顺延，不当场判超时', { timeout: 20000 }, async t => {
  const f = cardRoom(t, { activeMaxExtraMs: 60_000 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一步', turnTimeoutMs: 400 });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  const ticker = setInterval(() => f.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: '进行中…' } }), 100);
  t.after(() => clearInterval(ticker));
  assert.equal(await within(turn, 1200), '__still_waiting__');
  clearInterval(ticker);
});

// ── 三审 10399a2f0（m14）：卡片成员超时的 2 个 P1 ──
test('三审 P1-1 卡片成员还在排队的那一棒超时：撤出队列、落「排队未发出」，前一轮结束后不会被偷偷发出去', { timeout: 20000 }, async t => {
  const f = cardRoom(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第一棒', turnTimeoutMs: 300 });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  const r1 = await within(first, 5000);
  assert.notEqual(r1, '__still_waiting__');
  // 第一棒超时后它还在跑（不替用户打断）；第二棒排在它后面。
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二棒', turnTimeoutMs: 300 });
  const r2 = await within(second, 5000);
  assert.notEqual(r2, '__still_waiting__');
  const item = r2.results.find(r => r.sid === 'card1');
  assert.equal(item.failure?.code || item.reason, 'queued_not_sent');
  // 第一棒真的结束：队列里不能再有第二棒。
  f.update({ sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: '第一棒答完' } });
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await sleep(400);
  assert.equal(f.requests.length, 1, '已超时的第二棒没有被发给 serve');
});

test('三审 P1-2 卡片成员在跑静默的慢工具（会话记录跟进在更新）：到点有界顺延，不当场判超时', { timeout: 20000 }, async t => {
  const f = cardRoom(t, { activeMaxExtraMs: 60_000 });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑仿真', turnTimeoutMs: 300 });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  const ticker = setInterval(() => { f.native.liteActivity = { eventAt: Date.now(), visibleAt: 0, step: '仿真中' }; }, 50);
  t.after(() => clearInterval(ticker));
  assert.equal(await within(turn, 1200), '__still_waiting__', '没有屏幕输出也在干活，不判超时');
  clearInterval(ticker);
});

test('三审 P1-2 卡片成员判「等待回答超时」后迟到的真回答自动补回卡片', { timeout: 20000 }, async t => {
  const f = cardRoom(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一步', turnTimeoutMs: 300 });
  await until(() => f.requests.length >= 1, 3000);
  f.native.acknowledge();
  const result = await within(turn, 5000);
  assert.equal(result.results.find(r => r.sid === 'card1').failure?.code, 'response_timeout');
  f.update({ sessionUpdate: 'agent_message_chunk', messageId: 'late', content: { type: 'text', text: '迟到的完整回答' } });
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await until(() => {
    const m = f.orch.state.messages.find(x => x.role === 'assistant' && x.sid === 'card1' && x.turnNum === result.turnNum);
    return m && m.status === 'completed' && /迟到的完整回答/.test(String(m.content || ''));
  }, 5000);
});
