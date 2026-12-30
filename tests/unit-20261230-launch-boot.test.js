'use strict';
// 2026-12-30：打开软件时，一条坏记录、一个页面或一个启动步骤出错，只影响它自己：
// 其余会话与群聊照常显示，侧栏、就绪信号、开屏点击回放照常执行，坏记录留在磁盘上。
// 直接跑 renderer.js 里真实的启动片段；保存走真实的主进程保存处理和存储模块（临时目录）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-boot-'));
process.env.AI_HUB_DATA_DIR = dataDir; process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 句柄晚释放 */ } });

const file = path.join(__dirname, '../renderer/renderer.js');
const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const realRequire = createRequire(file);
function cut(from, to, start = 0) {
  const a = source.indexOf(from, start), b = source.indexOf(to, a);
  assert.ok(a >= 0 && b > a, '找到 renderer.js 片段：' + from.slice(0, 40));
  return source.slice(a, b);
}
const full = () => { const e = new Error('exceeded the quota'); e.name = 'QuotaExceededError'; throw e; };
const quiet = { info() {}, log() {}, warn() {}, error() {} };

test('本地存储写满：字号和缩放照常生效，界面脚本继续往下跑', () => {
  let zoom = 0; const warned = [];
  const context = { window: {}, require: realRequire, displayPresets: null, activeSessionId: null, terminalCache: new Map(),
    webFrame: { setZoomFactor: v => { zoom = v; } }, document: { documentElement: { style: { setProperty() {} } } },
    scheduleFitAndResizeTerminal() {}, localStorage: { getItem: () => null, setItem: full }, console: { ...quiet, warn: (...a) => warned.push(a.join(' ')) } };
  const code = cut(source.includes('function saveLocalSetting') ? 'function saveLocalSetting' : 'let currentFontSize = ', '\nfunction setFontSize')
    + cut('const ZOOM_PERCENT_KEY', 'displayPresets = require(');
  vm.runInNewContext(`const FONT_SIZE_KEY = 'f', DEFAULT_FONT_SIZE = 16;\n${code}\nwindow.reached = true;`, context);
  assert.equal(context.window.reached, true);
  assert.equal(zoom, 1);
  assert.match(warned.join('\n'), /没存下/);
});

test('本地存储写满：显示设置保存失败不抛错', () => {
  const node = () => ({ dataset: {}, style: { setProperty() {}, removeProperty() {} }, classList: { toggle() {}, add() {}, remove() {} }, hidden: true, attrs: {},
    querySelectorAll: () => [], querySelector: () => node(), appendChild() {}, append() {}, addEventListener() {}, setAttribute() {}, contains: () => false });
  const document = { documentElement: node(), getElementById: () => node(), createElement: node, addEventListener() {}, querySelector: () => null };
  const presets = require('../renderer/display-presets').createDisplayPresets({ document, storage: { getItem: () => null, setItem: full },
    fontSize: 16, zoomPercent: 100, applyFont() {}, applyTerminalFont() {}, applyZoom() {} });
  assert.doesNotThrow(() => presets.record('zoomPercent', 110));
  assert.equal(presets.profile.zoomPercent, 110);
});


// ---- 启动主流程 ----
function boot({ sessions: rows = [], meetings: groups = [], live = [], fail = '', drop = '' } = {}) {
  const sent = [], logs = [], sessions = new Map(), meetings = {}, calls = { render: 0, drained: 0, restored: 0 };
  const step = name => (...args) => { if (fail === name) throw new Error('故障注入：' + name); return args[0]; };
  const answers = { 'get-usage-cache': { a: 1 }, 'get-sessions': live, 'get-dormant-sessions': { sessions: rows }, 'get-dormant-meetings': groups };
  const guards = realRequire('../core/session-title-guards'), caps = realRequire('../core/session-capabilities');
  const log = (...args) => logs.push(args.map(a => a?.message || String(a)).join(' '));
  const window = { __hubEarlyClicks: { drain: () => { calls.drained += 1; }, cancel() {} } };
  const context = {
    window, sessions, meetings, require: realRequire, console: { ...quiet, warn: log, error: log }, setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; }, clearTimeout,
    ipcRenderer: { on() {}, send: (...a) => sent.push(structuredClone(a)), invoke: async ch => { if (ch === drop) throw new Error('读取失败'); return answers[ch] ?? null; } },
    isAiKind: realRequire('../core/ai-kinds').isAiKind, ...guards, ...caps, modelOptionsFor: () => [{ id: 'm1', label: 'M1' }],
    traceRendererStartup() {}, initialSidebarFoldersReady: null, initialSidebarArchiveReady: null, initialTeammatesReady: null,
    sessionListRenderer: { whenAutoSourcesReady: step('auto') }, sidebarFoldersController: {},
    accountUsageController: { applyUsageCache: step('usage') }, renderAccountUsage() {},
    nativeSessionBootstrap: realRequire('./native-session-bootstrap').createNativeSessionBootstrap(),
    maybePreloadMeetingRoom: step('preload'), isNativeSession: () => false, observeSessionRuntime: () => ({}),
    collapseDormantNativeDuplicates: () => { step('collapse')(); return []; },
    initialSidebarBootDone: false, sessionReadyNotifier: { prime: step('prime') }, approvalChime: { prime() {} },
    renderSessionList: () => { calls.render += 1; step('sidebar')(); }, homeWorkbench: { render: step('home') },
    refreshSystemResourceUsage: step('strip'), refreshHubProxyInfo() {}, lowOverheadUi: { createAdaptiveInterval: () => ({ start() {}, reset() {} }) }, lowOverheadStore: { get() {}, onChange() {} },
    applyViewMode: step('view'), currentAppToolbarView: () => '主页', menuEl: null, sessionOpenIntent: 0, activeSessionId: null, activeMeetingId: null,
    escapeToHome: step('escape'), document: { activeElement: null, getElementById: () => null },
    restartController: { restore: async () => { calls.restored += 1; step('restore')(); } },
  };
  vm.createContext(context);
  vm.runInContext(cut('const PERSIST_DELAY_MS =', 'const restartController'), context);
  const main = cut('function dormantSessionFromMeta(meta)', '\n// Persist on relevant changes');
  vm.runInContext(main.replace('\n(async () => {\n', '\nwindow.booted = (async () => {\n'), context);
  const done = window.booted.then(() => null, error => error);
  return done.then(error => ({ error, context, sessions, meetings, sent, logs, calls,
    ready: sent.some(a => a[0] === 'renderer-sidebar-ready'), save: () => { context.persistWorkscene(); return sent.filter(a => a[0] === 'persist-sessions').at(-1); } }));
}

const good = id => ({ hubId: id, kind: 'claude', title: id, cwd: 'C:\\w', ccSessionId: 'cc-' + id, lastMessageTime: 5, updatedAt: 5 });
const badModel = { hubId: 's-bad', kind: 'codex', title: '模型名混进控制字符', codexSid: 'sid-bad', codexSessionsRoot: 'D:\\data\\codex-api-profile\\sessions', model: 'gpt-5\u0007', lastMessageTime: 5, updatedAt: 5 };
const badTitle = { hubId: 's-odd', kind: 'claude', title: { text: '标题不是文字' }, cwd: ['x'], ccSessionId: 'cc-odd', lastMessageTime: 5, updatedAt: 5 };
const group = id => ({ id, type: 'meeting', title: id, scene: 'general', subSessions: [], createdAt: 5, lastMessageTime: 5, updatedAt: 5, schemaVersion: 2 });
const badGroup = { ...group('m-bad'), title: { text: '坏群聊' }, subSessions: 'm1', participants: 3 };

test('坏会话、坏群聊夹在中间：正常的全部显示，坏的也留在列表，收尾步骤都执行', async t => {
  const warn = console.warn, warned = []; console.warn = (...a) => warned.push(a.join(' ')); t.after(() => { console.warn = warn; });
  const r = await boot({ sessions: [good('s1'), badModel, null, badTitle, { title: '没有编号' }, good('s2')], meetings: [{ ...group('m1'), layout: 'split' }, null, badGroup, group('m2')] });
  assert.equal(r.error, null);
  assert.deepEqual([...r.sessions.keys()], ['s1', 's-bad', 's-odd', 's2']);
  assert.deepEqual(Object.keys(r.meetings), ['m1', 'm-bad', 'm2']);
  assert.equal(r.meetings.m1.layout, 'focus');
  assert.equal(r.sessions.get('s-bad').codexSid, 'sid-bad', '续接编号还在');
  assert.equal(typeof r.sessions.get('s-odd').title, 'string');
  assert.ok(Array.isArray(r.meetings['m-bad'].subSessions) && typeof r.meetings['m-bad'].title === 'string', '侧栏拿到的是能画出来的形状');
  assert.ok(r.ready && r.calls.render === 1 && r.calls.drained === 1 && r.calls.restored === 1);
  assert.match(warned.join('\n'), /s-bad/); assert.match(warned.join('\n'), /m-bad/);
});

test('坏记录经界面保存、主进程合并后仍在磁盘上，内容不变', async () => {
  const stateStore = require('../core/state-store'), sessionStore = require('../core/session-store'), meetingStore = require('../core/meeting-store');
  const { handlePersistSessions } = require('../main/ipc/persistence-handlers');
  const rows = [good('s1'), badModel, badTitle, good('s2')], groups = [group('m1'), badGroup, group('m2')];
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, sessions: rows, meetings: groups, immersiveByMeeting: {} }));
  const r = await boot({ sessions: structuredClone(rows), meetings: structuredClone(groups) });
  r.sessions.get('s1').pinned = true; r.sessions.get('s-bad').pinned = true;
  const [, list, meetingList] = r.save();
  let lastS = structuredClone(rows), lastM = structuredClone(groups), sIds = new Set(rows.map(s => s.hubId)), mIds = new Set(groups.map(m => m.id));
  assert.equal(handlePersistSessions(list, meetingList, {
    sessionStore, meetingStore, stateStore, meetingManager: { getMeeting: () => null, getAllMeetings: () => [] }, getImmersiveByMeeting: () => ({}),
    getLastPersistedSessions: () => lastS, setLastPersistedSessions: v => { lastS = v; }, getLastPersistedSessionIds: () => sIds, setLastPersistedSessionIds: v => { sIds = v; },
    getLastPersistedMeetings: () => lastM, setLastPersistedMeetings: v => { lastM = v; }, getLastPersistedMeetingIds: () => mIds, setLastPersistedMeetingIds: v => { mIds = v; },
  }), true);
  await stateStore.saveForRestart({ version: 1, cleanShutdown: true, sessions: lastS, meetings: lastM, immersiveByMeeting: {} });
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.deepEqual(disk.sessions.map(s => s.hubId), ['s1', 's-bad', 's-odd', 's2']);
  assert.deepEqual(disk.meetings.map(m => m.id), ['m1', 'm-bad', 'm2']);
  const bad = disk.sessions[1], g = disk.meetings[1];
  assert.equal(bad.model, badModel.model); assert.equal(bad.codexSid, 'sid-bad'); assert.equal(bad.pinned, true, '用户给坏记录置顶也能存下');
  assert.deepEqual(disk.sessions[2].cwd, badTitle.cwd);
  assert.deepEqual([g.title, g.subSessions, g.participants], [badGroup.title, badGroup.subSessions, badGroup.participants]);
  sessionStore.cancelDirty('s1'); sessionStore.cancelDirty('s-bad'); meetingStore.cancelDirty('m-bad');
});

for (const [channel, what] of [['get-dormant-meetings', '群聊'], ['get-dormant-sessions', '会话']]) test(`没读到历史${what}：界面照常起来，但本次运行不保存`, async () => {
  const r = await boot({ sessions: [good('s1')], meetings: [group('m1')], drop: channel });
  assert.equal(r.error, null); assert.equal(r.ready, true);
  assert.equal(r.save(), undefined);
  assert.equal((await r.context.persistWorkscene(true)).skipped, true);
});

test('任何一个启动步骤出错，侧栏、就绪信号、点击回放、重启恢复都照常执行', async () => {
  for (const fail of ['auto', 'preload', 'collapse', 'prime', 'usage', 'sidebar', 'home', 'strip', 'view', 'escape', 'restore']) {
    const r = await boot({ sessions: [good('s1')], fail });
    assert.equal(r.error, null, fail);
    assert.ok(r.ready && r.context.initialSidebarBootDone && r.calls.render === 1 && r.calls.drained === 1 && r.calls.restored === 1, fail);
    assert.match(r.logs.join('\n'), new RegExp('故障注入：' + fail), fail + ' 要留日志');
  }
});

test('运行中的会话有一条合并出错，其余照常接回', async () => {
  const odd = { id: 'live-bad', kind: 'claude', get title() { throw new Error('读不出'); } };
  const r = await boot({ live: [odd, { id: 'live-ok', kind: 'claude', title: 'ok' }] });
  assert.equal(r.error, null);
  assert.deepEqual([...r.sessions.keys()], ['live-bad', 'live-ok']);
});

test('主进程启动：名称、成员表格式不对的群聊不中断恢复，其余群聊照常', t => {
  const Module = require('node:module'), load = Module._load, warn = console.warn;
  Module._load = (id, ...rest) => (id === 'uuid' ? { v4: () => 'u' } : load(id, ...rest)); console.warn = () => {};
  t.after(() => { Module._load = load; console.warn = warn; });
  const { MeetingRoomManager } = require('../core/meeting-room');
  const { restoreMissingMeetingIds } = require('../core/session-meeting-membership');
  const rows = [{ ...group('m1'), subSessions: ['s1'] }, { ...group('m-bad'), title: { text: '坏' }, subSessions: { a: 1 } }, group('m2')], sessions = [good('s1')];
  assert.deepEqual(restoreMissingMeetingIds(sessions, rows), ['s1']);
  const manager = new MeetingRoomManager();
  for (const row of rows) manager.restoreMeeting(row);
  assert.deepEqual(manager.getAllMeetings().map(m => [m.id, typeof m.title, m.subSessions]), [['m1', 'string', ['s1']], ['m-bad', 'string', []], ['m2', 'string', []]]);
});
