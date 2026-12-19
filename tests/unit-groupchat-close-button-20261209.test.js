'use strict';
// 复核 0f43577fe（负责人 #1086，m20 报告 reviews/20261209-审群聊删除确认-agy.md）：
// 群聊顶栏 ✕（关闭不删除）按 suspend-meeting 的真实结果收尾；删除确认框、绕过路径的修补。
// 真实对象：main/ipc/meeting-handlers.js（suspend-meeting）、core/meeting-room-suspend.js、SessionManager、MeetingRoomManager、
// session-store / state-store（临时目录）、renderer/groupchat-close.js 的按钮绑定（用 Node 自带 EventTarget 派发真实 click 事件）、
// renderer/ui-feedback.js 的 noticeContent、main/ipc/persistence-handlers.js、main/ipc/session-handlers.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-close-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const { MeetingRoomManager } = require('../core/meeting-room.js');
const meetingStore = require('../core/meeting-store.js');
const sessionStore = require('../core/session-store.js');
const stateStore = require('../core/state-store.js');
const groupchat = require('../core/group-chat-orchestrator.js');
const { SessionManager } = require('../core/session-manager.js');
const { registerMeetingIpc } = require('../main/ipc/meeting-handlers.js');

function room(label) {
  const mm = new MeetingRoomManager();
  const sm = new SessionManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: label, workspace: dataDir });
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  registerMeetingIpc(ipc, { getHubDataDir: () => dataDir, groupchat, meetingManager: mm, scenes: {}, sendToRenderer() {},
    sessionManager: sm, sessionStore, stateStore, getLastPersistedSessions: () => [] });
  return { mm, sm, meeting, ipc };
}
// 和 SessionManager 里的活会话条目同形（照 m20 探针）。
function member(mm, sm, meetingId, sid, info = {}, pty = null) {
  mm.addSubSession(meetingId, sid);
  const full = { id: sid, hubId: sid, kind: 'codeagent', meetingId, title: sid, cwd: dataDir, status: 'idle', ...info };
  sessionStore.saveSessionFile(sid, { ...full });
  sm.sessions.set(sid, { info: full, pty, pendingTimers: [], lastOutputAt: Date.now(), lastInputAt: 0, agentTurnActive: false, confirmedExit: false });
}
class Button extends EventTarget { constructor() { super(); this.title = '关闭群聊'; this.disabled = false; } }
const click = async (button, run) => { button.dispatchEvent(new Event('click')); await new Promise(r => setTimeout(r, 30)); return run; };

test('复核 P0 顶栏 ✕：成员全部休眠 → 回主页（onClosed），不出提示；按钮点下即变灰、结束后恢复', async () => {
  const { mm, sm, meeting, ipc } = room('全部能休眠');
  member(mm, sm, meeting.id, 'all-1', { ccSessionId: 'cc-all-1' });
  member(mm, sm, meeting.id, 'all-2', { ccSessionId: 'cc-all-2' });
  const calls = [], button = new Button();
  const ipcRenderer = { invoke: async (ch, ...args) => { calls.push([ch, button.disabled, button.title]); return ipc[ch](null, ...args); } };
  const closed = [], problems = [];
  require('../renderer/groupchat-close.js').bindCloseButton(button, { meetingId: meeting.id, ipcRenderer,
    onClosed: o => closed.push(o), showProblem: m => problems.push(m) });
  await click(button);
  assert.deepEqual(calls, [['suspend-meeting', true, '正在关闭群聊（成员休眠中）…']], '点下立刻变灰、显示进行中');
  assert.equal(closed.length, 1);
  assert.equal(closed[0].result.meetingDormant, true);
  assert.deepEqual(problems, []);
  assert.equal(button.disabled, false);
  assert.equal(button.title, '关闭群聊');
  assert.equal(mm.getMeeting(meeting.id).status, 'dormant');
  assert.ok(meetingStore.meetingFileExists(meeting.id) || mm.getMeeting(meeting.id), '什么都没删');
});

test('复核 P0 顶栏 ✕：有成员没休眠（没绑会话、卡片还在答）→ 面板不关，列出哪几位、为什么，给「再试一次」', async () => {
  const { mm, sm, meeting, ipc } = room('有成员被拦');
  member(mm, sm, meeting.id, 'b-ok', { ccSessionId: 'cc-b-ok', title: '甲' });
  member(mm, sm, meeting.id, 'b-new', { codeagentIdentityPending: true, title: '乙' }, { pid: 99991, kill() {} });
  member(mm, sm, meeting.id, 'b-busy', { ccSessionId: 'cc-b-busy', codeagentRunMode: 'serve', title: '丙' },
    { pid: 99992, turnInFlight: () => true, turnStuck: () => false, kill() {} });
  const button = new Button();
  const ipcRenderer = { invoke: async (ch, ...args) => ipc[ch](null, ...args) };
  const closed = [], problems = [];
  const titles = { 'b-ok': '甲', 'b-new': '乙', 'b-busy': '丙' };
  const run = require('../renderer/groupchat-close.js').bindCloseButton(button, { meetingId: meeting.id, ipcRenderer, nameOf: sid => titles[sid],
    onClosed: o => closed.push(o), showProblem: (m, retry) => problems.push([m, retry]) });
  await click(button);
  assert.equal(closed.length, 0, '不回主页、面板不关');
  assert.equal(problems.length, 1);
  const [message, retry] = problems[0];
  assert.match(message, /^2 位成员没能休眠/);
  assert.match(message, /乙：/);
  assert.match(message, /丙：/);
  assert.match(message, /其他成员都没动，群里照常可以发消息/);
  assert.ok(sm.sessions.has('b-ok'), '有一位不能休眠就谁都不动：能休眠的甲也照常在线（负责人 #1099 P0-1）');
  assert.match(message, /什么都没删/);
  assert.equal(typeof retry, 'function', '给「再试一次」');
  assert.notEqual(mm.getMeeting(meeting.id).status, 'dormant');
  assert.ok(sm.sessions.has('b-busy') && sm.sessions.has('b-new'), '被拦的成员照实还在跑');
  assert.equal(button.disabled, false);
  // 再试一次：同样的结果，同样给提示。
  const again = await run();
  assert.equal(again.status, 'blocked');
  assert.equal(problems.length, 2);
});

test('右键休眠会议室区分全员未动和部分成功，指出需要查看的成员', async () => {
  const { mm, sm, meeting, ipc } = room('群聊休眠核验');
  const sessions = new Map();
  for (const id of ['a', 'b', 'c']) {
    member(mm, sm, meeting.id, id, id === 'c' ? { codeagentIdentityPending: true } : { ccSessionId: 'cc-' + id });
    sessions.set(id, { title: id === 'c' ? '成员 3 · 群聊 · 休眠核验' : id });
  }
  let clickClose, notice, result = ipc['suspend-meeting'](null, meeting.id);
  const btn = { dataset: { action: 'close' }, addEventListener: (_, fn) => { clickClose = fn; } };
  const menu = require('../renderer/context-menus').createSessionContextMenuController({
    document: { addEventListener() {} }, window: {}, sessions, meetings: { [meeting.id]: mm.getMeeting(meeting.id) },
    contextMenuEl: { style: {}, querySelector: () => null, querySelectorAll: () => [btn] },
    requestAnimationFrameFn() {}, ipcRenderer: { invoke: () => result }, notify: text => { notice = text; } });
  menu.init();
  menu.open(meeting.id, 0, 0); await clickClose();
  assert.match(notice, /^未休眠任何成员：成员 3 还没就绪.*登录.*就绪后再试/);
  result = { ok: true, suspended: ['a'], blocked: [{ sessionId: 'b', message: '结束失败' }] };
  menu.open(meeting.id, 0, 0); await clickClose();
  assert.equal(notice, '部分成员未能休眠：b：结束失败');
});

test('复核 P1 删除确认框：人数按成员名单算（没标题的也算）、指向真实菜单名；正文含 active writer 也不被改写；老会议室写「会议室」', () => {
  const del = require('../renderer/groupchat-delete.js');
  const sessions = new Map([['x1', { title: '甲' }], ['x2', { title: '' }], ['x3', {}]]);
  const text = del.deleteMessage({ title: '排查 active writer 锁冲突', subSessions: ['x1', 'x2', 'x3'] }, sessions);
  assert.match(text, /3 位成员（甲 等）的会话/);
  assert.match(text, /右上角 ✕ 或右键「休眠会议室」/);
  assert.doesNotMatch(text, /关闭会议室|任务文件/);
  const ui = require('../renderer/ui-feedback.js');
  const shown = ui.noticeContent(text, { confirm: true, title: '删除群聊「排查 active writer 锁冲突」？', danger: true });
  assert.equal(shown.body, text, '确认框正文原样');
  assert.equal(shown.icon, 'warning');
  assert.match(ui.noticeContent('active writer 冲突').body, /原 Hub 窗口/, '报错提示照旧');
  assert.match(del.deleteMessage({ title: '老会', groupChat: false, subSessions: [] }, new Map()), /会议室记录/);
});

test('复核 P1 绕过路径：界面快照漏带群聊不删盘；delete-session 不删群里的成员', async () => {
  // ① persist-sessions：群聊还在管理器里，界面快照漏了它 → 群聊文件不删、总表沿用上次那份。
  const { mm, sm, meeting } = room('快照漏带');
  meetingStore.saveMeetingFile(meeting.id, mm.getMeeting(meeting.id));
  let lastMeetings = [{ ...mm.getMeeting(meeting.id), updatedAt: Date.now() - 1000 }];
  let lastIds = new Set([meeting.id]);
  require('../main/ipc/persistence-handlers.js').handlePersistSessions([], [], {
    sessionManager: sm, meetingManager: mm, getImmersiveByMeeting: () => ({}),
    getLastPersistedMeetingIds: () => lastIds, getLastPersistedMeetings: () => lastMeetings,
    getLastPersistedSessionIds: () => new Set(), getLastPersistedSessions: () => [],
    setLastPersistedMeetingIds: ids => { lastIds = ids; }, setLastPersistedMeetings: m => { lastMeetings = m; },
    setLastPersistedSessionIds() {}, setLastPersistedSessions() {},
    meetingStore: { ...meetingStore, markDirty() {} }, sessionStore: { ...sessionStore, markDirty() {} },
    stateStore: { save() {}, markRemovedSession() {}, markRemovedMeeting: id => assert.fail('不该标删除 ' + id) } });
  assert.equal(meetingStore.meetingFileExists(meeting.id), true);
  assert.ok(lastIds.has(meeting.id));
  assert.ok(lastMeetings.some(m => m.id === meeting.id));
  // ② 没绑会话的群成员被「关闭」移出群：现有设计里卡片成员的关闭本来就走这条（#227-2、#246-1 用例），改动面大，单列给负责人排期，这次不动。
  member(mm, sm, meeting.id, 'u-1', { codeagentIdentityPending: true }, { pid: 99993, kill() {} });
  // ③ delete-session：群里的成员不直接删，指向「移除成员」。
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  require('../main/ipc/session-handlers.js').registerSessionIpc(ipc, { sessionManager: sm, meetingManager: mm, sendToRenderer() {} });
  const del = await ipc['delete-session'](null, 'u-1');
  assert.equal(del.ok, false);
  assert.equal(del.error, 'meeting-member');
  assert.ok(sm.sessions.has('u-1'));
});

// ── 负责人 #1099（m20 复审 3a799830c）──────────────────────────────────────────
const { createDeliveryEngine } = require('../main/groupchat/delivery-engine.js');
const { registerGroupchatSupplementIpc } = require('../main/ipc/groupchat-supplement-handlers.js');

// 带文件交付工作流的群聊：真实的交付引擎、suspend-meeting、群聊补充消息 IPC。派工和发消息记下来、直接回「完成」。
function deliveryRoom(label, stages) {
  const mm = new MeetingRoomManager();
  const sm = new SessionManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'dev', title: label, workspace: dataDir,
    slotSpecs: [{ index: 0, memberId: 'm1', kind: 'codeagent', title: '甲' }, { index: 1, memberId: 'm2', kind: 'codeagent', title: '乙' }],
    participants: [0, 1],
    serialWorkflow: { enabled: true, deliveryVersion: 1, deliveryKind: 'text', deliveryStages: stages } });
  const turns = [], sent = [];
  const engine = createDeliveryEngine({ meetingManager: mm, sessionManager: sm, getHubDataDir: () => dataDir,
    getDispatcher: () => ({
      dispatchGroupChatTurn: async (mid, args) => { turns.push(args.targetMemberIds); return { status: 'completed', results: args.targetMemberIds.map(id => ({ memberId: id, status: 'completed' })) }; },
      interruptMeetingTurn() {}, handoffMeetingTurn() {} }),
    ensureMemberReady: async () => {},
    getMembers: m => (m.slotSpecs || []).map((s, i) => ({ memberId: s.memberId, sid: m.subSessions[i], displayName: s.title })),
    sendToRenderer() {} });
  global.__deliveryEngine = engine;
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  registerMeetingIpc(ipc, { getHubDataDir: () => dataDir, groupchat, meetingManager: mm, scenes: {}, sendToRenderer() {},
    sessionManager: sm, sessionStore, stateStore, getLastPersistedSessions: () => [] });
  registerGroupchatSupplementIpc(ipc, { getActiveWatchers: () => new Map(), getHubDataDir: () => dataDir, groupchat,
    groupChatWatcher: { sendToPty: async sid => { sent.push(sid); return { ok: true, sendStatus: 'confirmed' }; } },
    meetingManager: mm, sendToRenderer() {}, sessionManager: sm });
  return { mm, sm, meeting, ipc, engine, turns, sent };
}
function writeStepDeliveries(meetingId, memberIds) {
  const root = path.join(dataDir, 'task-docs', meetingId, 'deliveries');
  const run = JSON.parse(fs.readFileSync(path.join(root, 'run.json'), 'utf8'));
  for (const id of memberIds) {
    fs.mkdirSync(path.join(root, run.id, 'step-1', id), { recursive: true });
    fs.writeFileSync(path.join(root, run.id, 'step-1', id, '已交付.md'), '完成', 'utf8');
  }
}

test('#1099 P0-1 交付群聊点 ✕ 被拦之后：交付照常跑，再发的消息送达全部成员，交付齐了照常接到下一棒并拿到回答', async () => {
  const { mm, sm, meeting, ipc, engine, turns, sent } = deliveryRoom('交付群-被拦',
    [{ name: '实现', members: ['m1', 'm2'], after: 'next', prompt: '完成实现' }, { name: '审查', members: ['m1'], after: 'end', prompt: '完成审查' }]);
  try {
    member(mm, sm, meeting.id, 'd-m1', { ccSessionId: 'cc-d-m1', title: '甲' });
    member(mm, sm, meeting.id, 'd-m2', { ccSessionId: 'cc-d-m2', codeagentRunMode: 'serve', title: '乙' },
      { pid: 98101, turnInFlight: () => true, turnStuck: () => false, kill() {} });
    await engine.start(meeting.id, '实现模块 X');
    assert.equal(engine.status(meeting.id).status, 'running');
    const closed = await ipc['suspend-meeting'](null, meeting.id);
    assert.equal(closed.meetingDormant, false);
    assert.deepEqual(closed.blocked.map(b => b.sessionId), ['d-m2']);
    assert.deepEqual(closed.suspended, [], '有一位不能休眠就谁都不动');
    assert.ok(sm.sessions.has('d-m1'), '甲照常在线');
    assert.equal(engine.status(meeting.id).status, 'running', '交付流程没被停');
    // 没关成之后，用户在群里接着发消息：两位都马上送达。
    const supp = await ipc['groupchat:user-supplement'](null, { meetingId: meeting.id, text: '顺便把错误处理也补上', recipientSids: ['d-m1', 'd-m2'] });
    assert.equal(supp.ok, true, JSON.stringify(supp));
    assert.deepEqual([...supp.deliveredNow].sort(), ['d-m1', 'd-m2']);
    assert.deepEqual([...sent].sort(), ['d-m1', 'd-m2']);
    // 第 1 步两位都交了：接到下一棒（审查），派出去并拿到回答。
    writeStepDeliveries(meeting.id, ['m1', 'm2']);
    const before = turns.length;
    engine.tick(meeting.id);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(turns.length > before, '接到了下一棒');
    assert.deepEqual(turns.at(-1), ['m1']);
    assert.notEqual(engine.status(meeting.id).status, 'paused');
  } finally { engine.dispose(); delete global.__deliveryEngine; }
});

test('#1099 P0-1 空闲的交付群聊点 ✕ 被拦后新开任务：成员短暂离开会话表，任务不会被残留的退役标记踢掉', async () => {
  const { mm, sm, meeting, ipc, engine } = deliveryRoom('交付群-空闲', [{ name: '实现', members: ['m1'], after: 'end', prompt: '做完' }]);
  try {
    member(mm, sm, meeting.id, 'i-m1', { codeagentIdentityPending: true, title: '甲' }, { pid: 98102, kill() {} });
    assert.equal((await ipc['suspend-meeting'](null, meeting.id)).meetingDormant, false);
    await engine.start(meeting.id, '新任务');
    sm.sessions.delete('i-m1');   // 成员重启的一瞬间
    engine.tick();
    assert.equal(engine.status(meeting.id).recoveryPending, false, '新任务还在被盯着');
  } finally { engine.dispose(); delete global.__deliveryEngine; }
});

test('#1099 P0-1 检查过了、真休眠时仍有成员没睡成：交付流程原样接回（unretire），不留暂停；之前已暂停的不擅自恢复', async () => {
  const { mm, sm, meeting, engine, turns } = deliveryRoom('交付群-接回',
    [{ name: '实现', members: ['m1', 'm2'], after: 'next', prompt: '完成实现' }, { name: '审查', members: ['m1'], after: 'end', prompt: '完成审查' }]);
  try {
    member(mm, sm, meeting.id, 'u-m1', { ccSessionId: 'cc-u-m1' });
    member(mm, sm, meeting.id, 'u-m2', { ccSessionId: 'cc-u-m2' });
    await engine.start(meeting.id, '任务');
    const token = engine.retire(meeting.id);
    assert.equal(engine.status(meeting.id).status, 'paused');
    assert.equal(engine.unretire(meeting.id, token), true);
    assert.equal(engine.status(meeting.id).status, 'running');
    writeStepDeliveries(meeting.id, ['m1', 'm2']);
    const before = turns.length;
    sm.sessions.delete('u-m1'); sm.sessions.delete('u-m2');   // 退役标记若残留，这一拍就会放掉任务
    engine.tick(meeting.id);
    await new Promise(r => setTimeout(r, 60));
    assert.ok(turns.length > before, '接回后照常推进');
    // 用户自己先暂停过的：retire 时不在跑，接回时保持暂停。
    engine.stop(meeting.id);
    const t2 = engine.retire(meeting.id);
    assert.equal(engine.unretire(meeting.id, t2), false);
    assert.equal(engine.status(meeting.id).status, 'paused');
  } finally { engine.dispose(); delete global.__deliveryEngine; }
});

// 真实的 renderer/group-member-split.js 要的最小元素（EventTarget 搭的）。
class SplitEl extends EventTarget {
  constructor(tag) {
    super(); this.tagName = tag; this.children = []; this.dataset = {}; this.hidden = false; this.style = { setProperty() {} }; this.attrs = {};
    const set = new Set();
    this.classList = { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c),
      toggle: (c, force) => { const on = force === undefined ? !set.has(c) : !!force; if (on) set.add(c); else set.delete(c); return on; } };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...n) { this.children.push(...n); }
  insertBefore(n) { this.children.unshift(n); }
  replaceChildren(...n) { this.children = n; }
  remove() {}
  focus() {}
}

// 真机 GD2（负责人 #1203）：成员还在答时点 ✕，原来成员双屏下先同步切回总览、整面重画群聊（setGroupLayout → _renderActivePanelFromCache），
// 渲染进程卡 3.4 秒，按钮变灰和「正在关闭群聊…」都没画出来。这里的 revealProblem 用真实的成员双屏控件切布局，
// 再按真机量到的整面重画时长同步占住主线程（测试环境没有群聊面板 DOM，重画本身跑不了，用同样长的同步占用代替）。
function heavyReveal(split, ms) {
  return () => { if (split.mode() !== 'two') return; split.setMode('overview'); const end = Date.now() + ms; while (Date.now() < end) { /* 整面重画 */ } };
}
function stallMeter() {
  let last = performance.now(), max = 0;
  const timer = setInterval(() => { const now = performance.now(); max = Math.max(max, now - last); last = now; }, 5);
  return { stop() { clearInterval(timer); const now = performance.now(); return Math.max(max, now - last); } };
}

test('#1203 成员这一轮还在答（卡片模式）时点 ✕：0.3 秒内看得见「正在关闭群聊…」、按钮变灰，主线程没有超过 200ms 的停顿；双屏不切布局', async () => {
  const { mm, sm, meeting, ipc } = room('GD2-在答');
  member(mm, sm, meeting.id, 'gd2-ok', { ccSessionId: 'cc-gd2-ok', title: '甲' });
  // 卡片模式成员这一轮还在执行（真实 _evaluateSuspendEligibility 认 pty.turnInFlight）
  member(mm, sm, meeting.id, 'gd2-busy', { ccSessionId: 'cc-gd2-busy', title: '乙', codeagentRunMode: 'serve', codeagentMemberCard: true },
    { pid: 98203, kill() {}, turnInFlight: () => true, turnStuck: () => false });
  const doc = { createElement: tag => new SplitEl(tag) };
  const host = new SplitEl('main');
  const split = require('../renderer/group-member-split.js').createGroupMemberSplit({ document: doc, host, before: null,
    services: { members: () => [], session: () => null, logo: () => '', status: () => '', running: () => false, createView() {} } });
  split.open({ id: meeting.id });
  split.setMode('two');
  const button = new Button();
  const events = [];
  const t0 = performance.now();
  const at = () => Math.round(performance.now() - t0);
  require('../renderer/groupchat-close.js').bindCloseButton(button, { meetingId: meeting.id,
    ipcRenderer: { invoke: async (ch, ...a) => { events.push(['ipc', at()]); return ipc[ch](null, ...a); } },
    nameOf: sid => sm.sessions.get(sid)?.info?.title || sid,
    revealProblem: heavyReveal(split, 3400),
    showProgress: text => events.push(['progress', at(), text, button.disabled]),
    clearProgress: () => events.push(['clear', at()]),
    onClosed: () => events.push(['closed', at()]),
    showProblem: (message, retry) => events.push(['problem', at(), message, typeof retry]) });
  const meter = stallMeter();
  // 驱动每 50ms 读一次（真机 m4 的做法）：0.3 秒内要读到按钮变灰和进度文字
  const reads = [];
  const poll = setInterval(() => reads.push([at(), button.disabled, events.some(e => e[0] === 'progress')]), 50);
  button.dispatchEvent(new Event('click'));
  await new Promise(r => setTimeout(r, 400));
  clearInterval(poll);
  const stall = meter.stop();
  // 变灰和进度在点下的同一拍出现；结论（这里是「没关成」）也在 0.3 秒内出来，驱动 50ms 一次的读数都不被卡住
  assert.ok(events.find(e => e[0] === 'progress')?.[1] <= 300, JSON.stringify(events));
  assert.ok(events.find(e => e[0] === 'problem')?.[1] <= 300, JSON.stringify(events));
  assert.ok(reads.length >= 6 && reads.every((r, i) => i === 0 || r[0] - reads[i - 1][0] < 200), `驱动读数不被卡住：${JSON.stringify(reads)}`);
  assert.ok(stall < 200, `主线程最长停顿 ${Math.round(stall)}ms，要小于 200ms`);
  const progress = events.find(e => e[0] === 'progress');
  assert.equal(progress[2], '正在关闭群聊…');
  assert.equal(progress[3], true, '出进度时按钮已变灰');
  assert.ok(events.findIndex(e => e[0] === 'progress') < events.findIndex(e => e[0] === 'ipc'), '先出进度、让出一帧，再发 suspend-meeting');
  const problem = events.find(e => e[0] === 'problem');
  assert.ok(problem, JSON.stringify(events));
  assert.match(problem[2], /乙：卡片模式会话这一轮还在执行/);
  assert.equal(problem[3], 'function', '带「再试一次」');
  assert.equal(split.mode(), 'two', '不为出提示切布局（切布局要整面重画）');
  assert.equal(button.disabled, false, '结束后按钮恢复');
  assert.ok(sm.sessions.has('gd2-ok') && sm.sessions.has('gd2-busy'), '有一位不能休眠就谁都不动');

  // 界面接线：成员双屏时进度和没关成都走角落提示，不再切回总览
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/meeting-room.js'), 'utf8');
  const anchor = "groupchat-close').bindCloseButton(";   // 只取 meeting-room 里绑定 ✕ 的那一段
  const bind = src.slice(src.indexOf(anchor), src.indexOf(anchor) + 3000);
  assert.doesNotMatch(bind, /setGroupLayout\('overview'/);
  // （#1268 起双屏下用顶栏下方横幅，不用角落通知）
  assert.match(bind, /showProgress: text => \{\s*if \(memberSplit\?\.mode\(\) === 'two'\) \{[\s\S]*?setCloseStrip/);
  assert.match(bind, /showProblem: \(message, retry\) => \{[\s\S]*?if \(memberSplit\?\.mode\(\) === 'two'\) \{[\s\S]*?setCloseStrip[\s\S]*?retry:/);
});

test('#1099 P2 delete-session 不删已休眠的群成员（不在会话表里，按群聊名单查）', async () => {
  const { mm, sm, meeting } = room('休眠成员');
  mm.addSubSession(meeting.id, 'z-dormant');
  sessionStore.saveSessionFile('z-dormant', { hubId: 'z-dormant', kind: 'codeagent', meetingId: meeting.id, status: 'dormant', cwd: dataDir });
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  require('../main/ipc/session-handlers.js').registerSessionIpc(ipc, { sessionManager: sm, meetingManager: mm, sendToRenderer() {} });
  const del = await ipc['delete-session'](null, 'z-dormant');
  assert.equal(del.ok, false);
  assert.equal(del.error, 'meeting-member');
  assert.ok(sessionStore.loadSessionFile('z-dormant'), '会话文件还在');
});

test('#1109 P2-2 已暂停的交付任务在点 ✕ 收尾时保留原来的暂停原因', async () => {
  const { mm, sm, meeting, engine } = deliveryRoom('交付群-原因', [{ name: '实现', members: ['m1'], after: 'end', prompt: '做完' }]);
  try {
    member(mm, sm, meeting.id, 'r-m1', { ccSessionId: 'cc-r-m1' });
    await engine.start(meeting.id, '任务');
    engine.stop(meeting.id);
    const runPath = path.join(dataDir, 'task-docs', meeting.id, 'deliveries', 'run.json');
    const run = JSON.parse(fs.readFileSync(runPath, 'utf8'));
    run.error = '候选连续 3 次未通过 Hub 测试闸门，日志已保留；点继续再试';
    fs.writeFileSync(runPath, JSON.stringify(run));
    engine.retire(meeting.id);
    assert.equal(engine.status(meeting.id).error, run.error);
  } finally { engine.dispose(); delete global.__deliveryEngine; }
});

// 负责人 #1215：suspend-meeting 慢时记一行耗时日志（预检、retire、各成员 suspendSession、主进程事件循环延迟），只记日志、不改结果。
test('#1215 suspend-meeting 超过 200ms：warn 一行写明各段耗时和事件循环延迟；快的不记', async () => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); };
  try {
    const { mm, sm, meeting, ipc } = room('耗时日志');
    const spin = ms => { const end = Date.now() + ms; while (Date.now() < end) { /* 占住主线程 */ } };
    // 成员结束进程时同步占住 250ms（真实 suspendSession 会调 pty.kill）
    member(mm, sm, meeting.id, 'slow-1', { ccSessionId: 'cc-slow-1' }, { pid: 98301, kill() { spin(250); } });
    member(mm, sm, meeting.id, 'fast-1', { ccSessionId: 'cc-fast-1' }, { pid: 98302, kill() {} });
    // 点 ✕ 之前主进程被别的事占住 300ms：事件循环延迟要能记到
    await new Promise(r => setTimeout(r, 30));
    await new Promise(r => setTimeout(() => { spin(300); r(); }, 0));
    await new Promise(r => setTimeout(r, 60));
    const res = await ipc['suspend-meeting'](null, meeting.id);
    assert.equal(res.ok, true);
    assert.equal(res.meetingDormant, true, '只加日志，结果不变');
    const line = warns.find(w => w.startsWith('[suspend-meeting] 慢：'));
    assert.ok(line, JSON.stringify(warns));
    assert.match(line, new RegExp(`${meeting.id} 共 [0-9]+ms；预检 [0-9]+ms；retire [0-9-]+ms；成员 suspendSession slow-1=(2[5-9][0-9]|[3-9][0-9][0-9])ms fast-1=[0-9]+ms；结果 全部休眠`));
    const maxLoop = Number(line.match(/最大 (\d+)ms/)[1]);
    assert.ok(maxLoop >= 250, line);

    // 快的不记：没有成员要睡、主进程空闲
    warns.length = 0;
    const quick = room('耗时日志-快');
    member(quick.mm, quick.sm, quick.meeting.id, 'q-new', { codeagentIdentityPending: true });
    await new Promise(r => setTimeout(r, 120));
    await quick.ipc['suspend-meeting'](null, quick.meeting.id);
    assert.equal(warns.filter(w => w.startsWith('[suspend-meeting] 慢：')).length, 0, JSON.stringify(warns));
  } finally { console.warn = origWarn; }
});

// 负责人 #1286（七审方案 A，治本）：真机 GD2 流式时顶栏每次 meeting-updated 都整块 innerHTML 重写，按下和松开之间 ✕ 被换掉，click 丢了。
// 改为：HTML 没变不重写；变了也沿用原 ✕ 节点（连同祖先链，从不摘下），✕ 只用标准 click——拖走取消、键盘、辅助功能按原生规则。
class KNode {
  constructor(tag, attrs = {}, kids = []) { this.nodeType = 1; this.tagName = tag.toUpperCase(); this.parentNode = null; this.childNodes = []; this._a = new Map(Object.entries(attrs)); this.removed = 0; for (const k of kids) this.appendChild(k); }
  get attributes() { return [...this._a].map(([name, value]) => ({ name, value })); }
  hasAttribute(n) { return this._a.has(n); } getAttribute(n) { return this._a.has(n) ? this._a.get(n) : null; }
  setAttribute(n, v) { this._a.set(n, String(v)); } removeAttribute(n) { this._a.delete(n); }
  remove() { if (this.parentNode) { const s = this.parentNode.childNodes; s.splice(s.indexOf(this), 1); this.parentNode = null; this.removed++; } }
  appendChild(n) { n.remove(); n.removed = n.removed && n.removed - 1; n.parentNode = this; this.childNodes.push(n); return n; }
  insertBefore(n, ref) { n.remove(); n.removed = n.removed && n.removed - 1; n.parentNode = this; const i = this.childNodes.indexOf(ref); this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, n); return n; }
  find(id) { if (this._a.get('id') === id) return this; for (const c of this.childNodes) { const h = c.find?.(id); if (h) return h; } return null; }
  text() { return this.childNodes.map(c => c.nodeType === 3 ? c.data : `<${c.tagName.toLowerCase()}${c._a.get('id') ? '#' + c._a.get('id') : ''}${c._a.get('class') ? '.' + c._a.get('class') : ''}>` + c.text()).join(''); }
}
const KText = data => ({ nodeType: 3, data, parentNode: null, remove() { if (this.parentNode) { const s = this.parentNode.childNodes; s.splice(s.indexOf(this), 1); this.parentNode = null; } } });
const header = (title, count, closeAttrs = {}) => new KNode('div', {}, [
  new KNode('div', { class: 'mr-header-left' }, [new KNode('span', { id: 'mr-title' }, [KText(title)])]),
  new KNode('div', { class: 'mr-header-right' }, [
    new KNode('div', { class: 'mr-header-primary-actions' }, [new KNode('button', { id: 'mr-btn-group-members' }, [KText(`群成员 ${count}`)])]),
    new KNode('div', { class: 'mr-header-secondary-actions' }, [new KNode('button', { id: 'mr-btn-zoom-in' }), new KNode('button', { id: 'mr-btn-close', title: '关闭群聊', ...closeAttrs })]),
  ]),
]);

test('#1286 顶栏重画前后 ✕ 是同一个节点、从不摘下；其余部分换成新内容；对不上时退回整块重写', () => {
  const { replaceKeeping } = require('../renderer/header-keep.js');
  const el = header('旧标题', 2, { 'data-gc-close-for': 'm1', disabled: '' });
  const close = el.find('mr-btn-close');
  const right = el.childNodes[1], secondary = right.childNodes[1];
  const oldZoom = el.find('mr-btn-zoom-in');
  const src = header('新标题', 3);
  assert.equal(replaceKeeping(el, src, close, src.find('mr-btn-close')), true);
  assert.equal(el.find('mr-btn-close'), close, '重画后还是同一个 ✕ 节点');
  assert.equal(close.removed, 0, '✕ 从没被摘下（摘下再挂回 click 也会丢）');
  assert.equal(close.parentNode, secondary, '祖先链原地不动');
  assert.equal(secondary.parentNode, right);
  assert.equal(right.parentNode, el);
  assert.equal(close.getAttribute('disabled'), '', '✕ 自己的状态（关闭中变灰）保留');
  assert.match(el.text(), /新标题/);
  assert.match(el.text(), /群成员 3/);
  assert.doesNotMatch(el.text(), /旧标题|群成员 2/);
  assert.notEqual(el.find('mr-btn-zoom-in'), oldZoom, '其余按钮换成新的（重新绑定处理函数）');
  assert.equal(secondary.childNodes.indexOf(close), 1, '✕ 仍在原位置');
  // 对不上（新内容里 ✕ 换了层级）：什么都不动，返回 false，调用方整块重写
  const moved = new KNode('div', {}, [new KNode('button', { id: 'mr-btn-close' })]);
  const before = el.text();
  assert.equal(replaceKeeping(el, moved, close, moved.find('mr-btn-close')), false);
  assert.equal(el.text(), before);
});

test('#1286 ✕ 只用标准 click：按下后拖走（没有 click）不关；键盘 / 辅助功能的 click 能关；连点不重复发', async () => {
  const gc = require('../renderer/groupchat-close.js');
  const { mm, sm, meeting, ipc } = room('标准点击');
  member(mm, sm, meeting.id, 'std-1', { ccSessionId: 'cc-std-1' });
  const calls = [];
  const button = new Button();
  const shown = [];
  gc.bindCloseButton(button, { meetingId: meeting.id, ipcRenderer: { invoke: async (ch, ...a) => { calls.push(ch); return ipc[ch](null, ...a); } },
    onClosed: () => shown.push('closed'), showProblem: m => shown.push(m), showProgress: t => shown.push(t), clearProgress() {} });
  // 按下后拖走、在别处松开：浏览器不派 click
  for (const type of ['pointerdown', 'mousedown']) { const e = new Event(type); e.button = 0; button.dispatchEvent(e); }
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(calls, [], '按下本身不关（拖走能取消）');
  // 键盘回车 / 辅助功能：只有 click
  button.dispatchEvent(new Event('click'));
  button.dispatchEvent(new Event('click'));
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(calls, ['suspend-meeting'], 'click 能关，连点只发一次');
  assert.deepEqual(shown, ['正在关闭群聊…', 'closed']);
});

test('#1286 renderHeader 接线：HTML 没变不重写、变了沿用 ✕、沿用时不重复绑定、处理函数取最新群聊数据', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/meeting-room.js'), 'utf8');
  const body = src.slice(src.indexOf('  function renderHeader(meeting) {'), src.indexOf('  // --- Add Sub-Session Menu ---'));
  assert.match(body, /if \(sameMeeting && el\._headerHtml === headerHtml\) \{[\s\S]*?return;\s*\}/, 'HTML 没变就不重写');
  assert.match(body, /replaceKeeping\(el, tpl\.content, previousCloseBtn, tpl\.content\.querySelector\('#mr-btn-close'\)\)/);
  assert.match(body, /if \(!keptCloseBtn\) el\.innerHTML = headerHtml;/);
  assert.match(body, /if \(!keptCloseBtn\) \{\s*require\('\.\/groupchat-close'\)\.markBound/);
  assert.doesNotMatch(body, /el\.innerHTML = `/, '不再直接整块写模板');
  assert.doesNotMatch(body.slice(body.indexOf('{') + 1), /renderHeader\(meeting\)/, '处理函数里重画顶栏用 live()');
  const close = fs.readFileSync(path.join(__dirname, '..', 'renderer/groupchat-close.js'), 'utf8');
  assert.doesNotMatch(close, /pointerdown|pressedAt/, '撤掉按下即关和 1.5 秒去重');
});

// 负责人 #1268（真机 GD2T：双屏下「群聊没有关闭」用右下角常驻通知，盖住了发送按钮，再发一条没进群）：
// 双屏下进度和结论挂在顶栏正下方的横幅上，不再用角落通知；「再试一次」重跑关闭，× 收掉；换群聊时收掉。
class StripNode extends EventTarget {
  constructor(doc, tag) { super(); this.doc = doc; this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.dataset = {}; this.style = {}; this.attrs = {}; this.id = ''; this.className = ''; this.textContent = ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  get previousElementSibling() { const s = this.parent?.children; return s ? s[s.indexOf(this) - 1] || null : null; }
  append(...n) { for (const c of n) { c.remove(); c.parent = this; this.children.push(c); } }
  replaceChildren(...n) { for (const c of this.children) c.parent = null; this.children = []; this.append(...n); }
  after(n) { n.remove(); n.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, n); }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  closest(sel) { const key = sel.match(/data-([\w-]+)/)?.[1].replace(/-(\w)/g, (_, c) => c.toUpperCase()); for (let n = this; n; n = n.parent) if (key && n.dataset[key] != null) return n; return null; }
  get innerText() { return [this.textContent, ...this.children.map(c => c.innerText)].join(' '); }
}
function stripDoc() {
  const doc = {}; const body = new StripNode(doc, 'body');
  const walk = (n, id) => { if (n.id === id) return n; for (const c of n.children) { const h = walk(c, id); if (h) return h; } return null; };
  Object.assign(doc, { body, createElement: tag => new StripNode(doc, tag), getElementById: id => walk(body, id) });
  return doc;
}
test('#1268 双屏下关群的进度和「群聊没有关闭」挂在顶栏下方横幅：不盖输入区，带「再试一次」，× 能收，换群聊收掉', async () => {
  const gc = require('../renderer/groupchat-close.js');
  assert.equal(typeof gc.setCloseStrip, 'function');
  const doc = stripDoc();
  const panel = doc.createElement('div'); doc.body.append(panel);
  const header = doc.createElement('div'); header.id = 'mr-header'; panel.append(header);
  const content = doc.createElement('div'); panel.append(content);
  let retried = 0;
  const strip = gc.setCloseStrip(doc, header, { meetingId: 'm1', cls: 'urgent', title: '群聊没有关闭', text: '1 位成员没能休眠', retry: async () => { retried++; } });
  assert.equal(strip.previousElementSibling, header, '紧跟在顶栏后面（顶栏重画只换顶栏里面，不碰它）');
  assert.equal(strip.parent, panel);
  assert.match(strip.className, /mr-gc-soft-alert-banner .*urgent/);
  assert.match(strip.innerText, /群聊没有关闭.*1 位成员没能休眠.*再试一次/s);
  const retryBtn = strip.children.find(c => c.dataset.gcCloseStripRetry);
  // 事件目标：在按钮上点
  const ev = new Event('click'); Object.defineProperty(ev, 'target', { value: retryBtn });
  strip.dispatchEvent(ev);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(retried, 1, '「再试一次」重跑关闭');
  assert.equal(doc.getElementById('mr-gc-close-strip'), null, '点了就收掉');
  // × 收掉
  const s2 = gc.setCloseStrip(doc, header, { meetingId: 'm1', title: '群聊没有关闭', text: 'x' });
  const ev2 = new Event('click'); Object.defineProperty(ev2, 'target', { value: s2.children.find(c => c.dataset.gcCloseStripDismiss) });
  s2.dispatchEvent(ev2);
  assert.equal(doc.getElementById('mr-gc-close-strip'), null);

  // 界面接线：双屏不再用右下角角落通知（会盖住发送按钮），改用这条横幅；关面板、换群聊时收掉
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/meeting-room.js'), 'utf8');
  const anchor = "groupchat-close').bindCloseButton(";
  const bind = src.slice(src.indexOf(anchor), src.indexOf(anchor) + 3500);
  assert.doesNotMatch(bind, /showHubNotice/, '双屏下不用角落通知');
  assert.match(bind, /showProblem: \(message, retry\) => \{[\s\S]*?memberSplit\?\.mode\(\) === 'two'[\s\S]*?setCloseStrip\(document, headerEl\(\), \{ meetingId: meeting\.id, cls: 'urgent', title: '群聊没有关闭'/);
  assert.match(src, /function closeMeetingPanel\(\) \{\s*require\('\.\/groupchat-close'\)\.setCloseStrip\(document, null, null\);/);
  assert.match(src, /closeStrip\.dataset\.meetingId !== String\(meeting\.id\)\) closeStrip\.remove\(\)/);
});
