'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const R = require('../core/profile/rules');
const { LIVE_MENU_STATUSES, LIVE_WORK_STATUSES, decidePose } = require('../core/hub-pet/state');
const M = require('../renderer/hub-pet/pet-motion');
const { createHubPetController } = require('../main/hub-pet-controller');
const { createCommunityService } = require('../main/community-service');

test('进化新形态：门槛前移 1/5/10/15/20/30，伴生 5 阶与双星盘素材齐全合法且向下兼容', () => {
  assert.deepEqual(R.EVOLUTIONS.map(e => e.level), [1, 5, 10, 15, 20, 30]);
  assert.deepEqual(R.EVOLUTIONS.map(e => e.aura), ['', 'egg', 'hatch', 'crystal', 'guardian', 'dragon']);
  assert.deepEqual(R.EVOLUTIONS.map(e => e.spirit), ['', 'spirit-2', 'spirit-3', 'spirit-4', 'spirit-5', 'spirit-6']);
  assert.deepEqual(R.EVOLUTIONS.map(e => e.wheel), ['', '', '', 'wheel-gold', 'wheel-gold', 'wheel-legend']);
  for (const name of ['spirit-2', 'spirit-3', 'spirit-4', 'spirit-5', 'spirit-6', 'wheel-gold', 'wheel-legend']) {
    const file = path.join(__dirname, '../renderer/assets/hub-pet/evolve', name + '.webp');
    const buf = fs.readFileSync(file);
    assert.equal(buf.subarray(8, 12).toString(), 'WEBP');
    assert.ok(buf.length <= 40 * 1024, `${name}.webp 超过 40KB 上限`);
  }
  // 历史字段完整保留
  assert.equal(R.evolutionOf(20).wings, 'wings-5');
  assert.equal(R.evolutionOf(30).head, 'head-6');
});

test('桌宠姿态决策：外部干活进入敲键盘陪伴，手动小憩进入打盹，缺省时与旧行为完全一致', () => {
  const noon = new Date(2026, 11, 9, 14, 0, 0).getTime();
  assert.equal(decidePose({ now: noon, idleSec: 5 }), 'idle');
  assert.equal(decidePose({ now: noon, idleSec: 5, workActive: true }), 'typing');
  assert.equal(decidePose({ now: noon, idleSec: 5, liveSleep: true }), 'sleep');
  assert.equal(decidePose({ now: noon, idleSec: 5, fullscreen: true, workActive: true }), 'peek');
  assert.ok(LIVE_WORK_STATUSES.includes('coding') && LIVE_WORK_STATUSES.includes('ppt') && LIVE_WORK_STATUSES.includes('writing'));
  assert.equal(LIVE_MENU_STATUSES.length, 8);
});

test('渲染端状态合并：liveStatus 按最新状态归一化，省略时清空', () => {
  const s1 = M.mergeMainState({}, { pose: 'typing', liveStatus: { status: 'coding', manual: false } });
  assert.deepEqual(s1.liveStatus, { status: 'coding', manual: false });
  const s2 = M.mergeMainState(s1, { pose: 'idle' });
  assert.equal(s2.liveStatus, null);
});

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

test('桌宠与社区实时状态双向联动：写代码陪敲键盘、开会软件自动静音、右键菜单切状态同步社区', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-live-sync-'));
  const noon = new Date(2026, 11, 9, 14, 30, 0).getTime();
  let autoState = { status: 'coding', reason: 'vscode' };
  const rendererEvents = [];
  let petRef = null;
  const community = createCommunityService({
    dataDir: dir,
    edition: 'member',
    version: '2.1.0',
    profileController: () => null,
    isEnabled: () => true,
    setEnabledFlag: async () => {},
    getLiveStatus: () => autoState,
    onLiveStatusChange: () => petRef?.refreshLiveStatus?.(),
    sendToRenderer: (ch, payload) => rendererEvents.push({ ch, payload }),
  });

  const env = createFakePetEnv();
  const pet = createHubPetController({
    BrowserWindow: env.FakeWin,
    screen: env.screen,
    ipcMain: env.ipcMain,
    powerMonitor: env.powerMonitor,
    app: { getGPUFeatureStatus: () => ({}) },
    htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'),
    preloadPath: path.join(__dirname, '../renderer/hub-pet/pet-preload.js'),
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'),
    dataDir: dir,
    company: true,
    watchFullscreen: false,
    now: () => noon,
    getLiveStatus: () => community.getLiveStatusInfo(),
    setLiveStatus: st => community.setManualStatus(st),
  });
  petRef = pet;

  try {
    pet.setSettings({ enabled: true });
    pet._evaluate();
    const lastState = () => [...env.sent].reverse().find(x => x.ch === 'hub-pet:state')?.payload;

    // 1. 即使默认 shareStatus=false（不对外公开到广场），桌宠本机写代码仍自动进入敲键盘陪伴，且不对外泄露状态
    assert.equal(community.handlers['get-settings']().shareStatus, false);
    assert.equal(community.handlers['get-settings']().myStatus, '');
    let st = lastState();
    assert.equal(st.pose, 'typing');
    assert.deepEqual(st.liveStatus, { status: 'coding', manual: false });
    assert.equal(st.meeting, false);

    // 2. 不公开状态时检测到外部会议软件 → 桌宠照样自动进入开会静音态（防止共享屏幕弹窗），不敲键盘
    autoState = { status: 'meeting', reason: 'wemeet' };
    pet.refreshLiveStatus();
    st = lastState();
    assert.equal(st.meeting, true);
    assert.equal(st.liveStatus.status, 'meeting');
    assert.equal(st.pose, 'idle');

    // 3. 右键菜单里切换「我的状态」为喝咖啡 → 本机桌宠立刻生效且取消会议静音，但不会擅自把 shareStatus 改成 true
    const msBefore = pet._menuState();
    assert.equal(msBefore.liveStatus.current, 'meeting');
    assert.equal(msBefore.liveStatus.manual, false);
    pet._menuAct({ type: 'liveStatus', status: 'coffee' });
    assert.equal(community.getLiveStatusInfo().status, 'coffee');
    assert.equal(community.getLiveStatusInfo().manual, true);
    assert.equal(community.handlers['get-settings']().shareStatus, false, '桌宠右键切状态不应擅自开启对外公开');
    assert.equal(community.handlers['get-settings']().myStatus, '');
    st = lastState();
    assert.equal(st.meeting, false);
    assert.deepEqual(st.liveStatus, { status: 'coffee', manual: true });

    // 勾选「对外展示我的实时状态」后，社区广场立即收到公开状态同步
    community.handlers['set-live-prefs']({ shareStatus: true });
    assert.equal(community.handlers['get-settings']().myStatus, 'coffee');
    assert.ok(rendererEvents.some(e => e.ch === 'community:live-status' && e.payload.myStatus === 'coffee'));

    // 4. 手动切为「小憩中」→ 桌宠立刻进入打盹姿态
    pet._menuAct({ type: 'liveStatus', status: 'sleep' });
    st = lastState();
    assert.equal(st.pose, 'sleep');
    assert.deepEqual(st.liveStatus, { status: 'sleep', manual: true });

    // 5. 点「恢复自动」→ 清空手动覆盖，回到自动检测状态
    autoState = { status: 'ppt', reason: 'powerpnt' };
    pet._menuAct({ type: 'liveStatus', status: '' });
    assert.equal(community.getLiveStatusInfo().manual, false);
    st = lastState();
    assert.equal(st.pose, 'typing');
    assert.deepEqual(st.liveStatus, { status: 'ppt', manual: false });
  } finally {
    pet.dispose();
    community.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
