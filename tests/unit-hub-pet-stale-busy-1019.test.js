'use strict';
// Issue #1019（v5.6.305）：桌宠一直显示「干活中」，实际没有会话在运行。
// 根因：社区实时状态的兜底「人在电脑前 → working」和「会话 3 分钟内动过 → 按会话归类」都被桌宠当成在干活，
// 会话答完、被关掉或崩溃后桌宠照样敲键盘、冒「干活中」。修复后桌宠只认真信号。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { petLiveView, sessionGone, sessionWorking } = require('../core/hub-pet/state');
const { detectLiveStatus, createStatusSmoother } = require('../core/community/live-status-detector');
const { createHubPetController } = require('../main/hub-pet-controller');
const { createCommunityService } = require('../main/community-service');

function createFakePetEnv() {
  const sent = [];
  const ipcListeners = new Map();
  const ipcHandlers = new Map();
  const ipcMain = {
    on: (ch, fn) => ipcListeners.set(ch, fn),
    removeListener: (ch) => ipcListeners.delete(ch),
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    removeHandler: (ch) => ipcHandlers.delete(ch),
  };
  class FakeWin {
    constructor(opts) {
      this._bounds = { x: 0, y: 0, width: opts.width || 280, height: opts.height || 340 };
      this._visible = false;
      this._destroyed = false;
      this._ev = new Map();
      this.webContents = {
        send: (ch, payload) => sent.push({ ch, payload }),
        once: (ev, fn) => { if (ev === 'did-finish-load') setImmediate(fn); },
        on: () => {},
        setWindowOpenHandler: () => {},
        getOSProcessId: () => 1234,
      };
    }
    on(ev, fn) { this._ev.set(ev, fn); }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    show() { this._visible = true; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    destroy() { this._destroyed = true; }
    setBounds(b) { this._bounds = { ...this._bounds, ...b }; }
    getBounds() { return { ...this._bounds }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    isAlwaysOnTop() { return true; }
    setMenuBarVisibility() {}
    loadFile() { return Promise.resolve(); }
  }
  const screen = {
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
    getDisplayNearestPoint: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getCursorScreenPoint: () => ({ x: 500, y: 500 }),
    on: () => {},
    removeListener: () => {},
  };
  const powerMonitor = {
    getSystemIdleTime: () => 2,
    getSystemIdleState: () => 'active',
    on: () => {},
    removeListener: () => {},
  };
  return { FakeWin, ipcMain, screen, powerMonitor, sent };
}

test('识别来源：兜底记 active、会话余温记 recent、真在跑记 session', () => {
  const t = Date.parse('2026-12-11T15:30:00+08:00');
  assert.equal(detectLiveStatus({ idleSec: 5, now: t }).source, 'active');
  const rec = detectLiveStatus({ idleSec: 5, now: t, sessions: [{ recent: true, title: 'fix bug' }] });
  assert.equal(rec.status, 'coding');
  assert.equal(rec.source, 'recent');
  assert.equal(detectLiveStatus({ idleSec: 5, now: t, sessions: [{ active: true, title: 'fix bug' }] }).source, 'session');
});

test('petLiveView：只有兜底和余温被桌宠忽略，手动、前台软件、真在跑、非干活状态照常', () => {
  assert.equal(petLiveView({ status: 'working', source: 'active' }), null);
  assert.equal(petLiveView({ status: 'coding', source: 'recent' }), null);
  assert.equal(petLiveView({ status: 'coding', source: 'session' }).status, 'coding');
  assert.equal(petLiveView({ status: 'ppt', source: 'app' }).status, 'ppt');
  assert.equal(petLiveView({ status: 'working', manual: true, source: 'manual' }).status, 'working');
  assert.equal(petLiveView({ status: 'meeting', source: 'meeting' }).status, 'meeting');
  assert.equal(petLiveView({ status: 'idle', source: 'active' }).status, 'idle');
  assert.equal(petLiveView({ status: 'coding' }).status, 'coding');   // 没带来源：按原样
  assert.equal(petLiveView(null), null);
});

test('会话开始 → 敲键盘；关闭或崩溃后 → 回到空闲，不再显示干活中', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-stale-busy-'));
  const noon = new Date(2026, 11, 11, 14, 30, 0).getTime();
  // 人在电脑前、AI Hub 在前台、没有会话在跑：自动识别给的是兜底 working。
  let autoState = { status: 'working', reason: '正在电脑前活跃办公', source: 'active' };
  let running = 0;
  const community = createCommunityService({
    dataDir: dir, edition: 'member', version: '2.1.0', profileController: () => null,
    isEnabled: () => true, setEnabledFlag: async () => {}, getLiveStatus: () => autoState, sendToRenderer: () => {},
  });
  const env = createFakePetEnv();
  const pet = createHubPetController({
    BrowserWindow: env.FakeWin, screen: env.screen, ipcMain: env.ipcMain, powerMonitor: env.powerMonitor,
    app: { getGPUFeatureStatus: () => ({}) },
    htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'),
    preloadPath: path.join(__dirname, '../renderer/hub-pet/pet-preload.js'),
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'),
    dataDir: dir, company: true, watchFullscreen: false, now: () => noon,
    getLiveStatus: () => community.getLiveStatusInfo(),
    setLiveStatus: st => community.setManualStatus(st),
    getSessionActivity: () => ({ running, sessions: running ? [{ id: 's1', title: 'fix bug' }] : [], known: [{ id: 's1', title: 'fix bug' }], waiting: [] }),
  });
  const lastState = () => [...env.sent].reverse().find(x => x.ch === 'hub-pet:state')?.payload;
  try {
    pet.setSettings({ enabled: true });
    pet._evaluate();
    let st = lastState();
    assert.notEqual(st.pose, 'typing', '没有会话在跑时不该敲键盘');
    assert.equal(st.liveStatus, undefined, '兜底的「人在电脑前」不冒干活中');
    assert.equal(pet._menuState().liveStatus.current, '');

    // 会话开始跑
    running = 1;
    autoState = { status: 'coding', reason: '正在 AI Hub 敲代码', source: 'session' };
    pet.refreshLiveStatus();
    st = lastState();
    assert.equal(st.pose, 'typing');
    assert.deepEqual(st.liveStatus, { status: 'coding', manual: false });

    // 会话被关掉：3 分钟内自动识别仍报这个会话（余温），桌宠以真在跑为准回到空闲
    running = 0;
    autoState = { status: 'coding', reason: '正在 AI Hub 敲代码', source: 'recent' };
    pet.refreshLiveStatus();
    st = lastState();
    assert.notEqual(st.pose, 'typing');
    assert.equal(st.liveStatus, undefined);

    // 会话崩溃退出：退出的会话不再计数，自动识别回到兜底
    autoState = { status: 'working', reason: '正在电脑前活跃办公', source: 'active' };
    pet.refreshLiveStatus();
    st = lastState();
    assert.notEqual(st.pose, 'typing');
    assert.equal(st.liveStatus, undefined);

    // 前台真在做 PPT：照常陪着敲键盘
    autoState = { status: 'ppt', reason: '检测到 PowerPoint 在前台', source: 'app' };
    pet.refreshLiveStatus();
    st = lastState();
    assert.equal(st.pose, 'typing');
    assert.deepEqual(st.liveStatus, { status: 'ppt', manual: false });

    // 手动选的状态照用户的意思显示
    autoState = { status: 'working', reason: '正在电脑前活跃办公', source: 'active' };
    pet._menuAct({ type: 'liveStatus', status: 'coding' });
    st = lastState();
    assert.deepEqual(st.liveStatus, { status: 'coding', manual: true });
    // 广场：默认不公开（shareStatus 关）时对外不报状态；打开分享后对外报的仍是 working，不受桌宠过滤影响。
    pet._menuAct({ type: 'liveStatus', status: '' });
    assert.equal(community.getLiveStatusInfo().status, 'working', '本机识别照常');
    assert.equal(community.getLiveStatusInfo().source, 'active');
    assert.equal(community.handlers['get-settings']().myStatus, '', '默认不公开：不对外泄露');
    community.handlers['set-live-prefs']({ shareStatus: true });
    assert.equal(community.handlers['get-settings']().myStatus, 'working', '打开分享后广场照常显示');
    pet._evaluate();
    st = lastState();
    assert.notEqual(st.pose, 'typing', '分享开着，桌宠也不因兜底敲键盘');
    assert.equal(st.liveStatus, undefined);
  } finally {
    pet.dispose();
    community.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('会话是否真在跑：已退出、关闭/休眠中、出错收尾、等你确认的都不算（回合标记滞留也不算）', () => {
  const base = { agentTurnActive: true, info: { status: 'idle' } };
  assert.equal(sessionWorking(base), true);
  assert.equal(sessionWorking({ ...base, confirmedExit: { exitCode: 1 } }), false, 'PTY 已退出但落盘未完');
  assert.equal(sessionWorking({ ...base, closeRequestedAt: 1 }), false, '关闭中');
  assert.equal(sessionWorking({ ...base, suspendRequestedAt: 1 }), false, '休眠中');
  for (const status of ['exited', 'error', 'dormant', 'closed', 'suspending']) {
    assert.equal(sessionWorking({ ...base, info: { status } }), false, status);
  }
  assert.equal(sessionWorking(base, { needsInput: true }), false, '停在权限审批上是在等你');
  assert.equal(sessionWorking({ agentTurnActive: false, info: { status: 'idle' }, pty: { turnInFlight: () => true } }), true, '卡片会话自报在途');
  assert.equal(sessionWorking({ agentTurnActive: false, info: { status: 'idle' } }), false);
  assert.equal(sessionGone(null), true);
  assert.equal(sessionGone(base), false);
});

test('防抖平滑器透传识别来源：同一状态从真在跑变成余温时来源跟着变', () => {
  const sm = createStatusSmoother({ confirmSamples: 2 });
  assert.equal(sm.push({ status: 'coding', reason: 'x', source: 'session' }).source, 'session');
  assert.equal(sm.push({ status: 'coding', reason: 'x', source: 'recent' }).source, 'recent');
  assert.equal(sm.push({ status: 'coding', reason: 'x', source: 'bogus' }).source, undefined, '来源不在白名单就丢掉');
});
