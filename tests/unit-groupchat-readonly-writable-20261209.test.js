'use strict';
// 复核 d6be230b3（负责人 #1047，m19 报告 reviews/20261209-审只读出路-agy.md）：讨论群只读成员「让这位成员可写」的出路。
// 这一组一律用真实对象：SessionManager、MeetingRoomManager、registerSessionIpc 的 restartSession / relaunchInPlace、
// registerMeetingCreateIpc 的 meeting-member:set-writable、session-store 会话文件、handlePersistSessions 存盘、
// codeagent-serve-host 的 ServeHost 与 CodeAgentServeSession.kill、成员守卫 createMemberGuard。
// 只替换「真的拉起 CodeAgent 进程」这一步（SessionManager.replaceServeWithPty / resumeSession），其余不 mock。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-writable-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const ROOT = path.resolve(__dirname, '..');
const { SessionManager } = require('../core/session-manager.js');
const { MeetingRoomManager } = require('../core/meeting-room.js');
const sessionStore = require('../core/session-store.js');
const meetingHandlers = require('../main/ipc/meeting-create-handlers.js');
const sessionHandlers = require('../main/ipc/session-handlers.js');
const persistence = require('../main/ipc/persistence-handlers.js');
const { createMemberGuard } = require('../main/team/member-guard.js');
const serveHost = require('../core/codeagent-serve-host.js');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session.js');
const sw = require('../core/session-permission-switch.js');
const notice = require('../renderer/groupchat-readonly-notice.js');

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const CWD = 'D:\\Work\\x';

// 讨论群里的一位 CodeAgent 卡片成员（建群时设了只读，serveLaunchOpts 里也带着只读）。
function discussionMember(sm, mm, { sid, title = 'm1', bound = false, running = false } = {}) {
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '讨论群', workspace: CWD });
  const launch = { cwd: CWD, title, meetingId: meeting.id, groupChatMember: true, codeagentRunMode: 'serve', codeagentMemberCard: true, memberReadOnly: true };
  sm.sessions.set(sid, {
    info: { id: sid, kind: 'codeagent', cwd: CWD, title, meetingId: meeting.id, groupChatMember: true, codeagentRunMode: 'serve', codeagentMemberCard: true,
      memberReadOnly: true, runtimeBackend: 'acp', acpProfileId: 'codeagent-serve', status: 'idle',
      ...(bound ? { acpSid: '11111111-1111-1111-1111-111111111111', ccSessionId: '11111111-1111-1111-1111-111111111111' } : {}),
      ...(running ? { nativeRuntime: { connection: 'connected', state: 'running', epoch: 1, revision: 1 } } : {}) },
    serveLaunchOpts: { ...launch },
    cardDriver: true,
    ...(running ? { pty: { turnInFlight: () => true, turnStuck: () => false } } : {}),
  });
  mm.addSubSession(meeting.id, sid);
  mm.setSlotSpecs(meeting.id, [{ memberId: 'm1', kind: 'codeagent', title }]);
  return meeting;
}
function wire(sm, mm, extra = {}) {
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  const sent = [];
  const sendToRenderer = (...args) => sent.push(args);
  const ops = sessionHandlers.registerSessionIpc(ipc, { sessionManager: sm, meetingManager: mm, sendToRenderer, ...extra });
  meetingHandlers.registerMeetingCreateIpc(ipc, { meetingManager: mm, sessionManager: sm, sendToRenderer,
    restartSession: (id, overrides, options) => ops.restartSession(id, overrides, options) });
  return { ipc, sent };
}

test('P0-1 没绑定原生会话的成员放开可写 → 真实 restartSession 走 relaunchInPlace，重建参数不再从启动快照带回只读', async () => {
  const sm = new SessionManager(), mm = new MeetingRoomManager();
  const sid = 'ro-p01';
  const meeting = discussionMember(sm, mm, { sid });
  const rebuilt = [];
  // 只替换「真的拉起进程」：按 createSession 的口径把新参数写回会话资料。
  sm.replaceServeWithPty = async (id, kind, opts) => {
    rebuilt.push({ ...opts });
    const entry = sm.sessions.get(id);
    entry.info = { ...entry.info };
    if (opts.memberReadOnly === true) entry.info.memberReadOnly = true; else delete entry.info.memberReadOnly;
    entry.serveLaunchOpts = { ...opts };
    return sm.getSession(id);
  };
  const { ipc } = wire(sm, mm);
  const res = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: true });
  assert.equal(res.ok, true);
  assert.equal(res.restarted, true, JSON.stringify(res));
  assert.equal(rebuilt.length, 1, '走了原地重建');
  assert.notEqual(rebuilt[0].memberReadOnly, true, '重建参数不带只读（serve 叠加设置不再整类禁命令行、编辑）');
  assert.notEqual(sm.getSession(sid).memberReadOnly, true);
  assert.equal(mm.getMeeting(meeting.id).slotSpecs[0].detail.memberWritable, true);
  // 改回只读：同一条路径把只读带回去。
  const back = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: false });
  assert.equal(back.restarted, true);
  assert.equal(rebuilt[1].memberReadOnly, true);
  assert.equal(sm.getSession(sid).memberReadOnly, true);
});

test('P0-2 成员专用 serve：会话 kill 后同一刻再取不会借到旧进程；叠加设置变了（只读→可写）也不复用旧进程', async () => {
  const sid = 'ro-p02';
  const opts = { command: 'codeagent', configDir: path.join(dataDir, 'cfg'), configDirEnv: 'X', cwd: dataDir, env: {}, settingsFile: path.join(dataDir, 's.json'), keepHubIdentity: true };
  const host1 = serveHost.acquireMemberHost(sid, { ...opts, settingsKey: 'read-only' });
  // 真实 CodeAgentServeSession.kill：同步发 exit、finally 里 host.release()。
  const sess = Object.create(CodeAgentServeSession.prototype);
  Object.assign(sess, { closed: false, liteParity: { abortOnClose: false }, closeReason: 'suspend', active: null,
    client: { closed: false, close() { this.closed = true; } }, host: host1, stopLiteWatch() {}, closeTerminal() {},
    promptQueue: { hold() {}, scheduled: null }, persist() {}, backstage: { close() {} }, _historyStore: null, emit() {} });
  sess.kill();
  assert.equal(host1.stopped, true, '最后一个使用者放手当场停（不留到下一宏任务）');
  const host2 = await Promise.resolve().then(() => serveHost.acquireMemberHost(sid, { ...opts, settingsKey: 'write' }));
  assert.notEqual(host2, host1, '紧接着的重启拿到新进程');
  assert.equal(host2.settingsKey, 'write');
  // 还活着的旧进程、叠加设置不同：也不复用。
  const host3 = serveHost.acquireMemberHost(sid, { ...opts, settingsKey: 'read-only' });
  assert.notEqual(host3, host2);
  assert.equal(host2.stopped, true);
  await host3.stop('test');
});

test('P0-3 休眠成员放开可写：会话文件撤只读；带旧快照的存盘不把只读写回 state.json，也不让渲染层旧 slotSpecs 盖掉可写；界面副本同步撤掉', async () => {
  const sm = new SessionManager(), mm = new MeetingRoomManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '讨论群3', workspace: CWD });
  const sid = 'ro-p03';
  mm.addSubSession(meeting.id, sid);
  mm.setSlotSpecs(meeting.id, [{ memberId: 'm1', kind: 'codeagent' }]);
  sessionStore.saveSessionFile(sid, { hubId: sid, kind: 'codeagent', meetingId: meeting.id, codeagentRunMode: 'serve', codeagentMemberCard: true, memberReadOnly: true, cwd: CWD, title: '甲' });
  const { ipc, sent } = wire(sm, mm);
  const res = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: true });
  assert.equal(res.ok, true);
  assert.match(res.note, /甲.*休眠.*唤醒后/);
  assert.notEqual(sessionStore.loadSessionFile(sid).memberReadOnly, true);
  // 界面里的会话副本：主进程推一份整份资料（不带只读），renderer 按它撤掉本地旧值。
  const pushed = sent.filter(([ch]) => ch === 'session-updated').map(([, p]) => p.session).find(s => s.id === sid);
  assert.ok(pushed && pushed.kind === 'codeagent' && pushed.memberReadOnly !== true, JSON.stringify(pushed));
  const local = { id: sid, kind: 'codeagent', meetingId: meeting.id, memberReadOnly: true };
  assert.equal(sw.syncReadOnlyFlag(local, pushed), true);
  assert.equal('memberReadOnly' in local, false);
  assert.equal(sw.syncReadOnlyFlag(local, { id: sid, title: '局部更新' }), false, '局部更新不动');
  // 渲染层带着旧快照存盘（会话仍带只读、群规格还没消化 meeting-updated）。
  let lastSessions = [{ hubId: sid, kind: 'codeagent', meetingId: meeting.id, memberReadOnly: true, updatedAt: Date.now() - 1000 }];
  let lastMeetings = [{ ...mm.getMeeting(meeting.id), slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] }];
  persistence.handlePersistSessions(
    [{ hubId: sid, kind: 'codeagent', meetingId: meeting.id, memberReadOnly: true }],
    [{ ...mm.getMeeting(meeting.id), slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] }],
    { sessionManager: sm, meetingManager: mm, getImmersiveByMeeting: () => ({}),
      getLastPersistedMeetingIds: () => new Set([meeting.id]), getLastPersistedMeetings: () => lastMeetings,
      getLastPersistedSessionIds: () => new Set([sid]), getLastPersistedSessions: () => lastSessions,
      setLastPersistedMeetingIds() {}, setLastPersistedMeetings: m => { lastMeetings = m; },
      setLastPersistedSessionIds() {}, setLastPersistedSessions: s => { lastSessions = s; },
      meetingStore: { markDirty() {} },
      sessionStore: { ...sessionStore, markDirty: (id, s) => sessionStore.saveSessionFile(id, s) },
      stateStore: { save() {}, markRemovedSession() {}, markRemovedMeeting() {} } });
  assert.notEqual(lastSessions.find(s => s.hubId === sid)?.memberReadOnly, true, 'state.json 里不复活只读');
  assert.notEqual(sessionStore.loadSessionFile(sid).memberReadOnly, true, '会话文件不被写回只读');
  assert.equal(lastMeetings.find(m => m.id === meeting.id)?.slotSpecs?.[0]?.detail?.memberWritable, true, '群规格以主进程为准');
});

test('P0-4 侧栏关掉一位成员（真实 removeSubSession）：成员规格跟着前移，后一位只读成员不继承前一位的可写', async () => {
  const mm = new MeetingRoomManager();
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '安全测试群', workspace: CWD });
  mm.addSubSession(meeting.id, 's-m1');
  mm.addSubSession(meeting.id, 's-m2');
  mm.setSlotSpecs(meeting.id, [{ memberId: 'm1', kind: 'codeagent', detail: { memberWritable: true } }, { memberId: 'm2', kind: 'codeagent' }]);
  mm.setParticipants?.(meeting.id, [0, 1]);
  const live = { 's-m1': { id: 's-m1', cwd: CWD, meetingId: meeting.id }, 's-m2': { id: 's-m2', cwd: CWD, meetingId: meeting.id, memberReadOnly: true } };
  const guard = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }), getSession: id => live[id] || null,
    getMeeting: id => mm.getMeeting(id), hubDataDir: dataDir, isolated: true, logger: { warn() {} }, workRoots: [] });
  assert.equal(guard.memberWritable(meeting.id, 's-m1'), true);
  assert.equal(guard.memberWritable(meeting.id, 's-m2'), false);
  mm.removeSubSession(meeting.id, 's-m1');
  const after = mm.getMeeting(meeting.id);
  assert.deepEqual(after.subSessions, ['s-m2']);
  assert.deepEqual(after.slotSpecs.map(s => s.memberId), ['m2'], '规格跟着删、前移');
  if (Array.isArray(after.participants)) assert.deepEqual(after.participants, [0]);
  assert.equal(guard.memberWritable(meeting.id, 's-m2'), false);
  const v = await guard.checkCard({ sessionId: 's-m2', meetingId: meeting.id, readOnly: true, cwd: CWD, toolName: 'Write', toolInput: { file_path: CWD + '\\pwn.txt' } });
  assert.equal(v.decision, 'deny');
  // 万一规格错位（别处只删了 subSessions）：成员自己的只读标记还在，也不提权。
  mm.setSlotSpecs(meeting.id, [{ memberId: 'm1', kind: 'codeagent', detail: { memberWritable: true } }]);
  assert.equal(guard.memberWritable(meeting.id, 's-m2'), false);
});

test('P1-1 成员这一轮还在跑时点「让 m1 可写」：真实 restartSession 被拒 → 横幅标「已放开，待重启」并留「重启生效」按钮，不标完成', async () => {
  const sm = new SessionManager(), mm = new MeetingRoomManager();
  const sid = 'ro-p11';
  const meeting = discussionMember(sm, mm, { sid, bound: true, running: true });
  const { ipc } = wire(sm, mm, { resumeSession: async () => ({ id: sid }) });
  const res = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: true });
  assert.equal(res.ok, true);
  assert.equal(res.needsRestart, true, JSON.stringify(res));
  assert.doesNotMatch(res.note, /立即重启/, '不再指向详细配置里点不出来的「立即重启」');
  const patch = notice.resultPatch(res, 'm1');
  assert.equal(patch.phase, 'pending');
  const html = notice.bannerHtml({ kind: 'readonly', sid, name: 'm1', ...patch }, esc);
  assert.match(html, /<strong>已放开，待重启<\/strong>/);
  assert.ok(html.includes(`data-gc-banner-readonly-writable="${sid}"`) && html.includes('重启生效'), html);
  assert.equal(notice.bannerClass('pending'), 'warn');
  // 别的成员正在放开并重启时，新的拦截提示不顶掉它；这一位待重启时也不被自己的拦截提示盖回去。
  assert.equal(notice.canReplace({ kind: 'readonly', sid: 'x', phase: 'working' }, 'y'), false);
  assert.equal(notice.canReplace({ kind: 'readonly', sid, phase: 'pending' }, sid), false);
  assert.equal(notice.canReplace({ kind: 'readonly', sid: 'x', phase: 'done' }, 'y'), true);
});

test('#1171 改回只读后再被拦：「已放开」过了保护的几秒就被新的拦截提示顶掉，换回「成员只读」', async () => {
  const sm = new SessionManager(), mm = new MeetingRoomManager();
  const sid = 'ro-1171';
  const meeting = discussionMember(sm, mm, { sid });
  // 同 P0-1：只替换「真的拉起进程」，按 createSession 的口径把新参数写回会话资料
  sm.replaceServeWithPty = async (id, kind, opts) => {
    const e = sm.sessions.get(id); e.info = { ...e.info };
    if (opts.memberReadOnly === true) e.info.memberReadOnly = true; else delete e.info.memberReadOnly;
    e.serveLaunchOpts = { ...opts }; return sm.getSession(id);
  };
  const { ipc } = wire(sm, mm);
  // 先放开：真实主进程结果 → 横幅「已放开」
  const opened = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: true });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const t0 = 1_000_000;
  const entry = { kind: 'readonly', sid, name: 'm1', ...notice.resultPatch(opened, 'm1', t0) };
  assert.equal(entry.phase, 'done', '这位成员没在跑，放开应直接生效：' + JSON.stringify(opened));
  assert.match(notice.bannerHtml(entry, esc), /<strong>已放开<\/strong>/);
  // 刚生效的几秒内：重启前旧进程迟到的拦截不顶掉
  assert.equal(notice.canReplace(entry, sid, t0 + 1000), false);
  // 用户在详细配置里改回只读（同一个 meeting-member:set-writable），之后成员又被拦
  const back = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: false });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(notice.canReplace(entry, sid, t0 + notice.DONE_HOLD_MS + 1000), true, '旧的「已放开」要让位给新的拦截提示');
  // 待重启的仍不被自己的拦截盖回去；别人的「已放开」照旧可顶掉
  assert.equal(notice.canReplace({ kind: 'readonly', sid, phase: 'pending' }, sid, t0 + 60_000), false);
  assert.equal(notice.canReplace({ ...entry, sid: 'x' }, 'y', t0), true);
});

// 载入真实的 renderer/workspace-controller.js（只替换 electron 的 ipcRenderer 与 DOM）。
function loadController(config = {}) {
  const store = new Map();
  const ipcRenderer = { invoke: async ch => ch === 'get-hub-config' ? config : ch === 'codeagent-pool:list' ? { ok: true, usable: 0, accounts: [], personal: {} }
    : ch === 'company-api:get' ? { ok: true, providers: {}, proxy: { state: 'running' } } : {}, on() {}, removeListener() {}, send() {} };
  const el = () => new Proxy({}, { get: (_t, p) => (p === 'addEventListener' ? () => {} : undefined) });
  const saved = { window: global.window, document: global.document, localStorage: global.localStorage, CSS: global.CSS };
  global.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: el, body: el(), defaultView: null };
  global.window = global;
  global.CSS = { escape: s => s };
  const originalLoad = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? { ipcRenderer } : originalLoad.call(this, req, ...rest); };
  const file = path.join(ROOT, 'renderer/workspace-controller.js');
  try { delete require.cache[file]; require(file); return { wc: global.window.WorkspaceController, restore: () => Object.assign(global, saved) }; }
  finally { Module._load = originalLoad; }
}

test('P1-2/P1-3/P1-4 显示：权限条下拉不再勾「完全放开」；说明不露占位符、给固定入口；详细配置在休眠、已放开时按实际写，并有常驻「可写」开关', async () => {
  const member = { id: 'g1', kind: 'codeagent', meetingId: 'ro1', memberReadOnly: true, codeagentRunMode: 'serve' };
  const menu = sw.menuFor(member);
  assert.equal(menu.currentLabel, '只读（讨论群）');
  assert.equal(menu.options.some(o => o.current), false, '下拉里哪一档都不勾');
  assert.doesNotMatch(menu.reason, /<[^>]*>/);
  assert.match(menu.reason, /详细配置 · 运行与权限.*在讨论群里允许改文件与运行命令/);
  const { wc, restore } = loadController({ memberRunMode: 'card', codeagentRunMode: 'pty' });
  try {
    await wc.loadSessionDefaults();
    const fields = spec => Object.fromEntries(wc.memberLaunchFields('codeagent', spec).fields.map(f => [f.key, f]));
    const dormant = fields({ kind: 'codeagent', sessionLine: { discussionGroup: true } });
    assert.equal(dormant.permissionMode.options[0].label, '只读（讨论群）', '休眠成员读不到会话也按讨论群只读显示');
    assert.doesNotMatch(dormant.permissionMode.hint, /<[^>]*>|完全放开/);
    assert.equal(dormant.memberWritable?.type, 'check', '常驻「可写」开关');
    assert.equal(dormant.memberWritable.value, false);
    const writable = fields({ kind: 'codeagent', sessionLine: { discussionGroup: true }, detail: { memberWritable: true } });
    assert.equal(writable.permissionMode.options[0].label, '可写（讨论群里已单独放开）');
    assert.doesNotMatch(writable.permissionMode.hint, /只读，不改文件/);
    assert.equal(writable.memberWritable.value, true);
    const fresh = fields({ kind: 'codeagent' });
    assert.doesNotMatch(fresh.permissionMode.options[0].label, /完全放开/, '卡片成员不再写「群聊默认 · 完全放开」');
    assert.equal(fresh.memberWritable, undefined, '不知道是不是讨论群时不出开关');
  } finally { restore(); }
  // 守卫拒绝文案同样不露占位符、给固定入口。
  const guard = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }), getSession: () => ({ ...member, cwd: CWD }),
    getMeeting: () => ({ id: 'ro1', groupChat: true, subSessions: ['g1'], slotSpecs: [{ kind: 'codeagent' }] }),
    hubDataDir: dataDir, isolated: true, logger: { warn() {} }, workRoots: [] });
  const deny = await guard.checkCard({ sessionId: 'g1', meetingId: 'ro1', readOnly: true, cwd: CWD, toolName: 'Write', toolInput: { file_path: CWD + '\\a.md' } });
  assert.doesNotMatch(deny.reason, /<[^>]*成员名>/);
  assert.match(deny.reason, /在讨论群里允许改文件与运行命令/);
});

test('P2 边界：开发群不能单独设只读；终端方式成员不改标记不重启；可写成员碰红线照实说红线；meetings 目录受保护；只读标记不能借恢复覆盖', async () => {
  const mm = new MeetingRoomManager(), sm = new SessionManager();
  const dev = mm.createMeeting({ groupChat: true, mode: 'dev', title: '开发群', workspace: CWD });
  mm.addSubSession(dev.id, 'd1'); mm.setSlotSpecs(dev.id, [{ kind: 'codeagent' }]);
  const plain = mm.createMeeting({ groupChat: true, mode: 'general', title: '讨论群', workspace: CWD });
  mm.addSubSession(plain.id, 'pty1'); mm.setSlotSpecs(plain.id, [{ kind: 'codeagent' }]);
  sm.sessions.set('pty1', { info: { id: 'pty1', kind: 'codeagent', cwd: CWD, meetingId: plain.id, codeagentRunMode: 'pty' } });
  const { ipc } = wire(sm, mm);
  const devOff = await ipc['meeting-member:set-writable'](null, { meetingId: dev.id, sessionId: 'd1', writable: false });
  assert.equal(devOff.ok, false);
  const ptyOff = await ipc['meeting-member:set-writable'](null, { meetingId: plain.id, sessionId: 'pty1', writable: false });
  assert.equal(ptyOff.ok, false);
  assert.notEqual(sm.getSession('pty1').memberReadOnly, true, '终端成员没被强行标只读');
  const guard = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }), getSession: () => ({ id: 'd1', cwd: CWD, meetingId: dev.id }),
    getMeeting: id => mm.getMeeting(id), hubDataDir: dataDir, isolated: true, logger: { warn() {} }, workRoots: [] });
  const push = await guard.checkCard({ sessionId: 'd1', meetingId: dev.id, cwd: CWD, toolName: 'Bash', toolInput: { command: 'git push origin main' } });
  assert.equal(push.decision, 'deny');
  assert.doesNotMatch(push.reason, /你是只读成员/);
  assert.ok(require('../core/member-guard-rules').DATA_STATE_DIRS.includes('meetings'));
  const resumeSrc = fs.readFileSync(path.join(ROOT, 'main/ipc/resume-session-handlers.js'), 'utf8');
  assert.match(resumeSrc.split('\n').slice(0, 6).join('\n'), /'memberReadOnly'\]\);/);
});

// ---------------------------------------------------------------- 复审 a1466b25c（负责人 #1059）
// 只够驱动真实 createMemberDetailModal 的小型 DOM（弹窗本身、它调的 WorkspaceController、主进程 IPC 都是真的）。
function makeMiniDom() {
  class El {
    constructor(tag = 'div') {
      this.tag = tag; this.id = ''; this.className = ''; this.hidden = false;
      this.disabled = false; this.textContent = ''; this.dataset = {};
      this.attributes = {}; this.children = []; this.listeners = {};
      this.type = ''; this.checked = false; this.value = ''; this.parentElement = null;
      this.isConnected = true;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    click() { for (const fn of this.listeners.click || []) fn({ target: this }); }
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
    set innerHTML(html) {
      this._html = String(html);
      this.children = [];
      // 对 mdm-dialog 建出必须交互节点，对 mdm-body 建出 checkbox/select 控件
      if (this._html.includes('mdm-dialog')) {
        const make = (cls, id = '') => { const e = new El('div'); e.className = cls; e.id = id; this.appendChild(e); return e; };
        this._bySel = {
          '#mdm-title': make('mdm-title', 'mdm-title'),
          '#mdm-subtitle': make('mdm-subtitle', 'mdm-subtitle'),
          '.mdm-tabs': make('mdm-tabs'),
          '.mdm-body': make('mdm-body'),
          '.mdm-status': make('mdm-status'),
          '.mdm-close': make('mdm-close'),
          '.mdm-cancel': make('mdm-cancel'),
          '.mdm-save': make('mdm-save'),
        };
      }
      if (this.className === 'mdm-body') {
        // 解析 data-key 控件
        const re = /<(input|select)[^>]*data-key="([^"]+)"[^>]*>/g;
        let m;
        while ((m = re.exec(this._html))) {
          const tag = m[1], key = m[2], raw = m[0];
          const ctrl = new El(tag);
          ctrl.dataset.key = key;
          ctrl.disabled = /\bdisabled\b/.test(raw);
          if (tag === 'input' && /type="checkbox"/.test(raw)) {
            ctrl.type = 'checkbox';
            ctrl.checked = /\bchecked\b/.test(raw);
          } else if (tag === 'select') {
            ctrl.type = 'select-one';
            const tail = this._html.slice(m.index + raw.length);
            const end = tail.indexOf('</select>');
            const opts = end >= 0 ? tail.slice(0, end) : '';
            const sel = /<option value="([^"]*)"[^>]*selected/.exec(opts);
            ctrl.value = sel ? sel[1] : '';
          }
          this.appendChild(ctrl);
        }
      }
    }
    get innerHTML() { return this._html || ''; }
    querySelector(sel) {
      if (this._bySel && this._bySel[sel]) return this._bySel[sel];
      if (this.className === 'mdm-body') {
        const m = /\[data-key="([^"]+)"\]/.exec(sel);
        if (m) return this.children.find(c => c.dataset.key === m[1]) || null;
      }
      return null;
    }
    querySelectorAll(sel) {
      if (sel === '.mdm-body [data-key]:not(:disabled)') {
        const body = this.querySelector('.mdm-body');
        return body ? body.children.filter(c => c.dataset.key && !c.disabled) : [];
      }
      if (sel === '.mdm-body select, .mdm-body input') {
        const body = this.querySelector('.mdm-body');
        return body ? body.children.slice() : [];
      }
      return [];
    }
    contains(node) { return this === node || this.children.includes(node); }
    focus() {}
  }
  const body = new El('body');
  const win = { addEventListener() {}, removeEventListener() {} };
  const doc = {
    body, defaultView: win,
    createElement: tag => new El(tag),
  };
  return { doc, win };
}


test('复审新 P1-1 详细配置里勾「可写」保存、成员这一轮还在跑：弹窗留着「立即重启」，等它说完点了走真实 meeting-member:restart 重启', async () => {
  const sm = new SessionManager(), mm = new MeetingRoomManager();
  const sid = 'ro-n11';
  const meeting = discussionMember(sm, mm, { sid, bound: true, running: true });
  const resumed = [];
  const { ipc } = wire(sm, mm, { resumeSession: async (id, meta) => { resumed.push([id, meta]); return { id }; } });
  const calls = [];
  const ipcRenderer = { invoke: async (channel, args) => { calls.push(channel); return ipc[channel] ? ipc[channel](null, args) : { ok: true }; } };
  const { wc, restore } = loadController({ memberRunMode: 'card', codeagentRunMode: 'pty' });
  try {
    await wc.loadSessionDefaults();
    const { doc } = makeMiniDom();
    const modal = require('../renderer/member-detail-modal').createMemberDetailModal({ document: doc, ipcRenderer, controller: wc });
    const opened = modal.open({ kind: 'codeagent', spec: { kind: 'codeagent', sessionLine: { discussionGroup: true, memberReadOnly: true } }, mode: 'edit', meetingId: meeting.id, index: 0 });
    await new Promise(r => setTimeout(r, 20));
    const overlay = doc.body.children[0];
    overlay.querySelector('.mdm-body').querySelector('[data-key="memberWritable"]').checked = true;
    const save = overlay.querySelector('.mdm-save'), cancel = overlay.querySelector('.mdm-cancel'), status = overlay.querySelector('.mdm-status');
    save.click();
    await new Promise(r => setTimeout(r, 50));
    assert.ok(calls.includes('meeting-member:set-writable'));
    assert.match(status.textContent, /暂时重启不了/);
    assert.equal(save.hidden, false, '留着重启按钮');
    assert.equal(save.textContent, '立即重启');
    assert.match(status.textContent, /点下面的「立即重启」/);
    assert.notEqual(cancel.textContent, '完成');
    assert.notEqual(sm.getSession(sid).memberReadOnly, true, '只读标记已撤');
    // 它这一轮说完了：点「立即重启」→ 真实 meeting-member:restart → 真实 restartSession。
    sm.sessions.get(sid).pty = { turnInFlight: () => false, turnStuck: () => false };
    delete sm.sessions.get(sid).info.nativeRuntime;
    save.click();
    await new Promise(r => setTimeout(r, 80));
    assert.ok(calls.includes('meeting-member:restart'));
    cancel.click();
    await opened;
  } finally { restore(); }
});

test('复审新 P2 回落终端的只读成员按只读显示并给开关；改回只读遇成员忙时不写「改文件当场生效」', async () => {
  const { wc, restore } = loadController({ memberRunMode: 'card', codeagentRunMode: 'pty' });
  try {
    await wc.loadSessionDefaults();
    const f = Object.fromEntries(wc.memberLaunchFields('codeagent', { kind: 'codeagent', detail: { codeagentRunMode: 'pty' }, sessionLine: { memberReadOnly: true, codeagentRunMode: 'pty' } }).fields.map(x => [x.key, x]));
    assert.equal(f.permissionMode.options[0].label, '只读（讨论群）');
    assert.equal(f.permissionMode.disabled, true);
    assert.equal(f.memberWritable?.type, 'check');
  } finally { restore(); }
  const sm = new SessionManager(), mm = new MeetingRoomManager();
  const sid = 'ro-n2';
  const meeting = discussionMember(sm, mm, { sid, bound: true, running: true });
  mm.setSlotSpecs(meeting.id, [{ memberId: 'm1', kind: 'codeagent', title: 'm1', detail: { memberWritable: true } }]);
  sm.sessions.get(sid).info.memberReadOnly = undefined;
  const { ipc } = wire(sm, mm, { resumeSession: async () => ({ id: sid }) });
  const res = await ipc['meeting-member:set-writable'](null, { meetingId: meeting.id, sessionId: sid, writable: false });
  assert.equal(res.needsRestart, true, JSON.stringify(res));
  assert.doesNotMatch(res.note, /改文件当场生效/);
  assert.match(res.note, /改回只读/);
});
