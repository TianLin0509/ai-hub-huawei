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
function room(t, { send, permissionMode, codeagentRunMode = 'pty', omitRunMode = false, submitNotReceivedMs = 60_000, leaderTurnTimeoutMs, memberTurnTimeoutMs, streamed = () => '', waiting = () => null, active = () => false, tapOverrides = {}, screen = null, submitNotReceivedStuckMs, submitNotReceivedMaxMs, kind = 'codeagent', dispatcherDeps = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(dataRoot, 'room-'));
  const sids = ['ld', 'w2', 'w3'];
  const sessions = new Map(sids.map((sid, i) => [sid, { id: sid, kind, permissionMode, agentRuntime: 'pty', ...(omitRunMode ? {} : { codeagentRunMode }), status: 'idle', title: `成员 ${i + 1}` }]));
  const meeting = { id: 'room-' + path.basename(dataDir), groupChat: true, subSessions: sids.slice(), participants: [0],
    slotSpecs: sids.map((_, i) => ({ memberId: `m${i + 1}`, kind })) };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {},
    getStreamingText: () => [], getStreamingBlocks: () => [],
    hasCodexUserMessageSince: async () => false, extractLatestTurn: async () => null, ...tapOverrides });
  // 终端屏幕：STUCK 时正文还留在输入框里（与真机一样，回车没生效）。
  const screens = new Map();
  const ptyWrites = [];
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: sid => sessions.get(sid), getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => true, getSessionBuffer: sid => screens.get(sid) || '', getGroupChatLastActivity: () => 0,
    isAgentTurnActive: sid => active(sid),
    // 终端里实际按下的键（补回车等），#1614 P1-1 用。
    writeToSession: (sid, data) => { ptyWrites.push({ sid, data }); }, getGroupChatOutputBytes: () => 1000,
  });
  // 记下 dispatcher 交给 watcher 的依赖：桩 sendToPty 也走真实的 prepareGroupAnswer，正文带上真实的本轮回答文件说明（#1614 P2-2）。
  const watcherModule = require('../core/group-chat-watcher');
  const realInit = watcherModule.init;
  let watcherDeps = null;
  t.mock.method(watcherModule, 'init', deps => { watcherDeps = deps; return realInit(deps); });
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: id => (id === meeting.id ? meeting : null), getAllMeetings: () => [meeting] },
    isCodexBaseKind: k => kind === 'codex' && /codex/.test(String(k || '')), maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer() {}, submitNotReceivedMs, ...(submitNotReceivedStuckMs ? { submitNotReceivedStuckMs } : {}), ...(submitNotReceivedMaxMs ? { submitNotReceivedMaxMs } : {}), getPtyInputWaiting: sid => waiting(sid), clearPtyInputWaiting() {},
    ...dispatcherDeps,
  });
  const writes = [];
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', (sid, rawPrompt, _kind, options) => {
    const prepared = options?.groupAnswer && watcherDeps?.prepareGroupAnswer?.(options.groupAnswer, sid, rawPrompt, sessions.get(sid), null);
    const prompt = prepared?.prompt || rawPrompt;
    writes.push({ sid, prompt });
    const receipt = send(sid, prompt, options);
    // 长正文在 Claude Code 里折叠成「[Pasted text #1 +N lines]」留在输入框（真机日志：贴进去、补过回车，CLI 没开工）。
    if (receipt === STUCK) screens.set(sid, `> [Pasted text #1 +${String(prompt).split(String.fromCharCode(10)).length} lines]` + String.fromCharCode(10));
    if (screen) screens.set(sid, screen(sid, prompt, screens.get(sid) || '') ?? screens.get(sid) ?? '');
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
  return { meeting, dispatcher, engine, base, run, notes, writes, answer, orch, tap, screens, ptyWrites };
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
  // 回执是「已发出、没逐字确认」（不是 stuck：没走到补回车那一步）；屏幕上没有留在输入框里的正文（看不清）。
  // 回执是 stuck（补过回车仍没开工）时看不清也要落「没收到」，见文末 #1594。
  const f = room(t, { send: () => ({ ok: true, sendStatus: 'ok' }), submitNotReceivedMs: 200, tapOverrides: {
    hasCodexUserMessageSince: async () => { throw new Error('rollout 还没绑定'); },
    extractLatestTurn: async () => ({ text: '', extractMode: 'read_failed' }) } });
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

// ── 负责人 #1594 / #1606 / #1614：成员没接住提问（回车被吞）卡片永远「思考中」，以及复审 m28 的误判问题。
// 定因（m23 真机导出终端末尾 + 截图）：Claude Code 把整段正文直接显示在输入框里（没有折叠块），而旧判据找的首行在长正文最上面、
//   屏幕末尾看不到，且光标定位重画后空格换行全丢，一直判「看不清」，16 分钟后无声放弃。
// #1614 原则：宁可漏判，不误杀正在跑的成员。判据只看本次发送之后新增的输出、运行迹象优先、正文指纹只认本轮唯一的回答文件路径；
//   只有「确实补过回车、补后屏幕没有运行迹象」才算 sendStuck（第一次查提前到 60 秒），回车整个过程只补这一次；看不清按真实经过时间到总时限才落终态。
const GroupAnswers = require('../core/group-answer-files');
const ESC = String.fromCharCode(27);
const NL = String.fromCharCode(10);
// 发送阶段确实补过一次回车、补后屏幕也没有运行迹象（watcher 给的 enterRecoveryUnconfirmed）。
const STUCK_ENTER = { ok: true, sendStatus: 'stuck', enterAttempts: 2, enterRecoveryUnconfirmed: true };
// 按真机终端的样子画输入框里的正文：光标右移代替空格、光标定位代替换行，只剩正文末尾一段（含本轮回答文件路径）。
const claudeCodeScreen = prompt => {
  const rows = String(prompt).slice(-700).split(NL).map(l => l.trim()).filter(Boolean);
  return ESC + '[2J' + rows.map((row, i) => ESC + `[${i + 5};3H` + row.replace(/ /g, ESC + '[1C')).join('') + ESC + '[40;1H';
};
// 正在跑的 Claude Code：同样用光标右移代替空格（复审 P0-2 实测帧）。
const claudeRunningCsi = ESC + '[2J' + ESC + '[20;1H✻' + ESC + '[1CThinking…' + ESC + '[1C(esc' + ESC + '[1Cto' + ESC + '[1Cinterrupt)' + ESC + '[21;1H';

test('#1594 回车被吞、正文整段留在 Claude Code 输入框：小队按 60 秒档落「没收到」，只发一次', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK_ENTER, submitNotReceivedMs: 60_000, submitNotReceivedStuckMs: 300, screen: (_sid, prompt) => claudeCodeScreen(prompt) });
  await within(f.engine.userTurn(f.meeting.id, { userInput: '只回复两个字：收到' }, f.base), 6000);
  await until(() => f.run()?.status === 'error', 6000);
  assert.match(f.run().note, /负责人 成员 1 没收到这条（终端没接收提交）/);
  assert.equal(f.writes.filter(w => w.sid === 'ld').length, 1, '不得重复发送');
  assert.ok(f.writes[0].prompt.includes(GroupAnswers.instruction({ kind: 'plain', ready: f.writes[0].prompt.match(/写入 (\S+回答\.md)/)[1] })), '正文里是真实的回答文件说明');
});

test('群聊回执指纹：默认权限的队长仅交正文，回车被吞仍按原档及时提示且不重复发送', async t => {
  const f = room(t, { permissionMode: 'default', send: () => STUCK_ENTER,
    submitNotReceivedMs: 60_000, submitNotReceivedStuckMs: 300, screen: (_sid, prompt) => claudeCodeScreen(prompt) });
  const result = await within(f.engine.userTurn(f.meeting.id, { userInput: '请派两人核查评审时长与交付项数' }, f.base), 3000);
  assert.notEqual(result, '__still_waiting__', '本轮完整输入还在屏幕上，不能等到总时限才发现');
  await until(() => f.run()?.status === 'error', 3000);
  assert.match(f.run().note, /没收到这条/);
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(f.writes[0].prompt, /把本轮最终回答写入/);
});
for (const running of [true, false]) {
  test('群聊回执指纹：' + (running ? '同轮回显并有运行迹象' : '屏幕上留着前一轮的同题同模板') + '不判没收到', async t => {
    let first;
    const f = room(t, { permissionMode: 'default', send: () => first ? STUCK_ENTER : ACK,
      submitNotReceivedMs: 300, submitNotReceivedStuckMs: 300, submitNotReceivedMaxMs: 60_000,
      screen: (_sid, prompt) => !first ? '' : running ? claudeCodeScreen(prompt) + claudeRunningCsi : claudeCodeScreen(first) });
    const turn = () => f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '核实总时长', targetMemberIds: ['m1'] });
    const one = turn();
    await until(() => f.writes.length && f.dispatcher.getActiveWatchers().has('ld'));
    first = f.writes[0].prompt;
    f.answer('ld', '150分钟');
    await one;
    const two = turn();
    assert.equal(await within(two, 1050), '__still_waiting__');
    assert.equal(f.writes.length, 2);
    f.answer('ld', '150分钟');
    assert.equal((await two).results[0].status, 'completed');
  });
}
for (const permissionMode of ['bypassPermissions', 'acceptEdits', 'plan', 'auto']) {
  test('群聊回执指纹：保留原来的非默认权限交答 ' + permissionMode, async t => {
    const f = room(t, { permissionMode, send: () => ACK });
    const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '核实总时长', targetMemberIds: ['m1'] });
    await until(() => f.writes.length && f.dispatcher.getActiveWatchers().has('ld'));
    f.answer('ld', '150分钟');
    await turn;
    assert.match(f.writes[0].prompt, /把本轮最终回答写入/);
  });
}

test('群聊回执指纹：同轮终端重发已有原稿时，回车被吞仍及时判没收到且保住原稿', async t => {
  let retrying = false;
  const f = room(t, { permissionMode: 'default', send: () => retrying ? STUCK_ENTER : ACK,
    submitNotReceivedMs: 60_000, submitNotReceivedStuckMs: 250,
    screen: (_sid, prompt) => retrying ? claudeCodeScreen(prompt) : '' });
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '核实总时长', targetMemberIds: ['m1'] });
  await until(() => f.writes.length && f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '原稿 150分钟');
  const firstRes = await first;
  const entryBefore = f.orch.answerFileFor(firstRes.turnNum, 'ld');
  assert.equal(fs.readFileSync(entryBefore.ready, 'utf8').trim(), '原稿 150分钟');
  retrying = true;
  const retry = await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '核实总时长', targetMemberIds: ['m1'],
    reuseTurnNum: firstRes.turnNum, appendUserMessage: false, dispatchMode: 'retry',
  }), 3000);
  assert.notEqual(retry, '__still_waiting__', '同轮重发回车被吞不能被旧回答文件屏蔽');
  assert.equal(retry.results.find(r => r.sid === 'ld')?.failure?.code, 'submission_not_received');
  assert.equal(f.writes.length, 2, '不重复发送');
  assert.equal(fs.readFileSync(entryBefore.ready, 'utf8').trim(), '原稿 150分钟', '原稿保留');
  assert.equal(f.orch.state.turns.find(turn => turn.n === firstRes.turnNum).by.ld, '原稿 150分钟', '卡片仍保留原稿');
});

test('普通讨论真实会话形态：SessionManager.getSession 终端会话不含 codeagentRunMode 字段时仍走 Hub 收答不要求写文件', async t => {
  // core/session-manager.js:4152 仅在 isCodeAgentServe 时写 codeagentRunMode:'serve'，终端会话的 info.codeagentRunMode 为 undefined。
  const f = room(t, { permissionMode: 'default', omitRunMode: true, send: () => ACK });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '评审共几分钟', targetMemberIds: ['m1'] });
  await until(() => f.writes.length && f.dispatcher.getActiveWatchers().has('ld'));
  f.answer('ld', '150分钟');
  const res = await turn;
  assert.equal(res.results[0].status, 'completed');
  assert.match(f.writes[0].prompt, /本轮群聊回执由 Hub 保存/);
  assert.doesNotMatch(f.writes[0].prompt, /把本轮最终回答写入/);
  const entry = f.orch.answerFileFor(res.turnNum, 'ld');
  assert.equal(fs.readFileSync(entry.ready, 'utf8').trim(), '150分钟');
  // 卡片（serve）会话即使 native 暂时为空，也不误走终端口头交答分支。
  const fsrv = room(t, { permissionMode: 'default', codeagentRunMode: 'serve', send: () => ACK });
  const srvTurn = fsrv.dispatcher.dispatchGroupChatTurn(fsrv.meeting.id, { userInput: '核实总时长', targetMemberIds: ['m1'] });
  await until(() => fsrv.writes.length && fsrv.dispatcher.getActiveWatchers().has('ld'));
  fsrv.answer('ld', '150分钟');
  await srvTurn;
  assert.match(fsrv.writes[0].prompt, /把本轮最终回答写入/);
  assert.doesNotMatch(fsrv.writes[0].prompt, /本轮群聊回执由 Hub 保存/);
});

for (const corrected of ['', '已同步', '尚未同步']) {
  test('小队终端交回部分正文后，' + (corrected ? '保留用户写下的更正 · ' + corrected : '再收到完整结果要补回卡片'), async t => {
    const partial = '确认有3项', full = '确认有3项，评审共150分钟', correction = '最新人工校正为4项';
    const f = room(t, { permissionMode: 'default', send: () => ACK, active: () => true,
      tapOverrides: { extractLatestTurn: async () => ({ aligned: true, text: partial }) } });
    const res = await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
      targetMemberIds: ['m2'], appendUserMessage: false, dispatchMode: 'squad',
      perMemberInput: { m2: '请核实交付项数和总时长' }, userInput: '负责人派给 @成员 2：核实交付项数和总时长',
      squadMember: true, turnTimeoutMs: 300,
      workflowRun: { kind: 'squad', stepIndex: 1, attempt: 1, runId: 'squad-54-1' },
    });
    assert.equal(res.results[0].stillRunning, 'cap');
    const entry = f.orch.answerFileFor(res.turnNum, 'w2');
    const current = () => f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === 'w2' && m.turnNum === res.turnNum);
    assert.equal(current().content, partial, '负责人现在能看到部分回答');
    if (corrected) {
      fs.writeFileSync(entry.ready, correction, 'utf8');
      if (corrected === '已同步') GroupAnswers.reconcile(f.orch);
    }
    const draftPath = entry.ready;
    f.answer('w2', full);
    await sleep(100);
    GroupAnswers.reconcile(f.orch);
    const visible = corrected ? correction : full;
    assert.equal(current().content, visible);
    assert.equal(fs.readFileSync(draftPath, 'utf8').trim(), corrected ? correction : partial, '原文件不会被回写');
    assert.equal(f.orch.state.turns.find(turn => turn.n === res.turnNum).by.w2, visible);
    assert.equal(fs.readFileSync(f.orch.answerFileFor(res.turnNum, 'w2').ready, 'utf8').trim(), visible);
  });
}

test('#1614 判据：本轮回答路径是唯一指纹——上一轮的说明、模板句、别的轮次都认不出；运行帧优先', () => {
  const watcher = require('../core/group-chat-watcher');
  const entry = n => GroupAnswers.entryFor({ dataDir: 'D:/hub-data', meetingId: 'mtg-1', turnNum: n, memberId: 'm1', answerId: `gcr-mtg-1-${n}-run${n}` });
  const e1 = entry(1); const e2 = entry(2);
  const screenOf = text => ESC + '[2J' + ESC + '[5;3H' + String(text).replace(/ /g, ESC + '[1C');
  const buffers = {
    turn1Pending: screenOf('## 用户这次说 只回复两个字：收到 请发言。 ' + GroupAnswers.instruction(e1)),
    turn1Running: screenOf('> 只回复两个字：收到 ' + GroupAnswers.instruction(e1)) + claudeRunningCsi,
  };
  watcher.init({ sessionManager: { getSessionBuffer: sid => buffers[sid], getSession: () => ({ kind: 'codeagent' }) } });
  const look = (sid, fingerprint, anchor = '') => watcher.inspectNotReceivedScreen({ sid, kind: 'codeagent', anchor, fingerprint }).state;
  assert.equal(look('turn1Pending', e1.ready), 'input_pending', '本轮路径还在输入框里');
  assert.notEqual(look('turn1Pending', e2.ready), 'input_pending', '第 2 轮看见第 1 轮的残留不算（复审 P0-1：模板句跨轮相同）');
  assert.notEqual(look('turn1Pending', '收到'), 'input_pending', '短于 24 字的指纹不比对');
  assert.equal(look('turn1Running', e1.ready), 'running', '提交后回显 + 在跑：运行迹象优先（复审 P0-1/P0-2）');
  assert.notEqual(look('turn1Pending', e1.ready, buffers.turn1Pending.slice(-200)), 'input_pending', '只看发送之后新增的输出');
});

test('#1614 P0-1 上一轮的回答说明还留在屏幕上、本轮正文已发出：不判「没收到」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK_ENTER, submitNotReceivedMs: 300, submitNotReceivedStuckMs: 300, submitNotReceivedMaxMs: 60_000,
    screen: (_sid, _prompt, before) => before + NL + '> 下一个问题' + NL });
  // 上一轮：正文和回答说明画在屏幕上，回答完回到空输入框。
  const prev = GroupAnswers.entryFor({ dataDir: 'D:/hub-data', meetingId: f.meeting.id, turnNum: 0, memberId: 'm1', answerId: 'gcr-prev' });
  f.screens.set('ld', '> 上一轮的问题 ' + GroupAnswers.instruction(prev) + NL + '收到' + NL);
  assert.equal(await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '只回复两个字：收到', targetMemberIds: ['m1'] }), 1500), '__still_waiting__');
});

test('#1614 P0-1 提交后屏幕回显正文、成员正在思考（没有开工钩子）：不判「没收到」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK_ENTER, submitNotReceivedMs: 300, submitNotReceivedStuckMs: 300, submitNotReceivedMaxMs: 60_000,
    screen: (_sid, prompt) => '> ' + String(prompt).slice(-700) + NL + '✻ Thinking… (12s · 100 tokens · esc to interrupt)' + NL });
  assert.equal(await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: 'ok', targetMemberIds: ['m1'] }), 1500), '__still_waiting__');
});

test('#1614 P0-2 回执是 stuck 但没真补过回车（屏幕在跑），Claude 光标重画的运行帧：不判「没收到」', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ({ ok: true, sendStatus: 'stuck', enterAttempts: 1 }), submitNotReceivedMs: 300, submitNotReceivedStuckMs: 300,
    submitNotReceivedMaxMs: 60_000, screen: () => claudeRunningCsi });
  assert.equal(await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一下仿真', targetMemberIds: ['m1'] }), 1500), '__still_waiting__');
});

test('#1614 P0-2 补过回车、屏幕看不清：不提前落终态，到总时限（按真实经过时间）才落', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => STUCK_ENTER, submitNotReceivedMs: 200, submitNotReceivedStuckMs: 200, submitNotReceivedMaxMs: 1500, screen: () => 'loading' });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', targetMemberIds: ['m1'] });
  assert.equal(await within(turn, 900), '__still_waiting__', '看不清时不在第一次查就落终态');
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__', '到总时限落终态，不永远「思考中」');
  assert.equal(result.results.find(r => r.sid === 'ld').failure.code, 'submission_not_received');
  assert.equal(f.writes.length, 1, '不自动重发');
});

test('#1614 P1-2 非 stuck 看不清：总时限按真实经过时间算（以前按 3 分钟×次数，7 分钟就落）', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ({ ok: true, sendStatus: 'ok' }), submitNotReceivedMs: 200, submitNotReceivedMaxMs: 1500, screen: () => 'loading' });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好', targetMemberIds: ['m1'] });
  assert.equal(await within(turn, 900), '__still_waiting__');
  const result = await within(turn, 5000);
  assert.notEqual(result, '__still_waiting__', '到总时限落终态');
  assert.equal(result.results.find(r => r.sid === 'ld').failure.code, 'submission_not_received');
});

test('#1614 P1-1 Codex 成员发送阶段已补过回车：不再起折叠块巡检补按回车（整个过程只补一次）', { timeout: 30000 }, async t => {
  const f = room(t, { kind: 'codex', send: () => STUCK_ENTER, submitNotReceivedMs: 60_000, screen: () => '› [[Pasted Content 1200 chars]]' + NL });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑一下仿真', targetMemberIds: ['m1'] });
  await within(turn, 11_000);
  assert.deepEqual(f.ptyWrites.filter(w => w.sid === 'ld' && /[\r\n]/.test(String(w.data))), [], '发送阶段之后不再按回车');
});

test('#1606 非 stuck 照旧等 3 分钟档，不按 60 秒档提前判', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ({ ok: true, sendStatus: 'ok' }), submitNotReceivedMs: 60_000, submitNotReceivedStuckMs: 300,
    screen: (_sid, prompt) => claudeCodeScreen(prompt) });
  assert.equal(await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '只回复两个字：收到', targetMemberIds: ['m1'] }), 1500), '__still_waiting__');
});


// #1155 新口径复审 P1-1：终端成员交回「部分结果」时，回答文件模式（真实小队默认）下卡片和负责人都要看得到已写出的正文。
test('#1155 终端成员到时限后仍在跑、静默超宽限交回部分结果：卡片有正文，负责人上下文里有这条', { timeout: 20000 }, async t => {
  const f = room(t, { send: () => ACK, active: sid => sid === 'w2',
    tapOverrides: { extractLatestTurn: async () => ({ aligned: true, text: '终端里已经写出的前半段结论' }) },
    dispatcherDeps: { activeMaxExtraMs: 200, activeGraceMs: 50 } });
  const result = await within(f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '跑仿真', targetMemberIds: ['m2'],
    turnTimeoutMs: 300, squadMember: true, onAutoExtend() {}, onAutoExtendEnd() {} }), 6000);
  assert.notEqual(result, '__still_waiting__');
  const item = result.results.find(r => r.sid === 'w2');
  assert.equal(item.stillRunning, 'silent');
  assert.equal(item.failure?.code, 'response_timeout', '卡片仍是超时码，迟到补回认它');
  const msg = f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === 'w2' && m.turnNum === result.turnNum);
  assert.match(String(msg?.content || ''), /终端里已经写出的前半段结论/, '卡片上有已写出的正文');
  assert.equal(msg.status, 'errored');
  assert.match(JSON.stringify(f.orch.buildDelta('ld', '验收')), /终端里已经写出的前半段结论/, '负责人下一轮看得到');
});
