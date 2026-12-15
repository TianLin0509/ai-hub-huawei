'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const watchModule = require('../core/hub-pet/fullscreen-watch');
const { createFullscreenWatch } = watchModule;

const PRIMARY = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
const SECONDARY = { id: 2, scaleFactor: 1.5, bounds: { x: 1920, y: 0, width: 1707, height: 960 } };
PRIMARY.workArea = { ...PRIMARY.bounds, height: 940 };
SECONDARY.workArea = { ...SECONDARY.bounds, height: 930 };
const PRIMARY_FULL = 'F win 1 0 1919 1080 0 0 1920 1080';
const SECONDARY_FULL = 'F win 1920 0 4480 1440 1920 0 4480 1440';
const NOON = new Date(2026, 11, 5, 12).getTime();

class FakeWindow extends EventEmitter {
  constructor(opts) {
    super();
    this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height };
    this.webContents = new EventEmitter();
    this.webContents.send = (channel, value) => { if (channel === 'hub-pet:state') this.state = value; };
  }
  isDestroyed() { return this.destroyed === true; }
  getBounds() { return this.bounds; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  setIgnoreMouseEvents() {}
  setAlwaysOnTop() {}
  loadFile() { return Promise.resolve(); }
  showInactive() {}
  isVisible() { return true; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}

function setup(t, settings = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOON });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-fullscreen-'));
  const home = { x: 1000, y: 200 };
  fs.writeFileSync(path.join(dataDir, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, position: home, fullscreenStyle: 'peek', walk: true, calmV: 1, ...settings }));
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  let spawns = 0;
  let cursor = { x: 1140, y: 455 };
  const conversions = [];
  let convert = rect => rect.x === 0 ? rect : SECONDARY.bounds;
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  ipcMain.removeHandler = () => {};
  const screen = {
    getPrimaryDisplay: () => PRIMARY,
    getAllDisplays: () => [PRIMARY, SECONDARY],
    getDisplayNearestPoint: point => point.x < 1920 ? PRIMARY : SECONDARY,
    getCursorScreenPoint: () => cursor,
    screenToDipRect: (window, rect) => {
      conversions.push({ window, rect });
      return convert(rect);
    },
  };
  // 保留真实 watcher/parser，通过假的 stdout 接到控制器，全程不启动 PowerShell 或 Electron。
  const watcher = t.mock.method(watchModule, 'createFullscreenWatch', options => createFullscreenWatch({
    ...options, platform: 'win32', spawnFn: () => { spawns += 1; return child; },
  }));
  const controllerPath = require.resolve('../main/hub-pet-controller');
  delete require.cache[controllerPath];
  const { createHubPetController } = require(controllerPath);
  watcher.mock.restore();
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, screen, dataDir,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    powerMonitor: { getSystemIdleTime: () => 0 }, logger: { warn() {} } });
  t.after(() => {
    c.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  c.start();
  const win = c.getWindow();
  const advance = ms => { for (let elapsed = 0; elapsed < ms; elapsed += 10) t.mock.timers.tick(10); };
  return { c, child, home, win, advance, conversions, spawns: () => spawns, convertWith: fn => { convert = fn; },
    sample: line => child.stdout.emit('data', Buffer.from(line + '\r\n')),
    press: () => ipcMain.emit('hub-pet:press', { sender: win.webContents }, { target: 'pet' }),
    moveCursor: x => { cursor = { ...cursor, x }; },
    release: () => ipcMain.emit('hub-pet:release', { sender: win.webContents }),
    state: () => [win.state.peeking, win.state.quiet],
  };
}

test('混合缩放双屏：副屏全屏时主屏照常，全屏窗换到同屏时躲边禁言，换走恢复', t => {
  const f = setup(t);
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [false, false]);
  assert.equal(f.win.getBounds().x, f.home.x);
  f.sample(PRIMARY_FULL);
  assert.deepEqual(f.state(), [true, true]);
  f.advance(450);
  // 2026-12-11：主屏右边是和副屏的交界线，改为往主屏左外侧边躲，身体不伸进副屏（以前骑在交界上，Issue #578）。
  const px = f.win.getBounds().x;
  assert.ok(px + 140 <= PRIMARY.bounds.x && px + 215 <= SECONDARY.bounds.x, '露头时往左外侧边躲、不进副屏：' + px);
  f.sample(PRIMARY_FULL);
  assert.deepEqual(f.state(), [true, true], '露头位置不造成下一轮误恢复');
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [false, false]);
  f.advance(450);
  assert.equal(f.win.getBounds().x, f.home.x);
  assert.equal(f.spawns(), 1);
  assert.deepEqual(f.conversions.slice(0, 2), [
    { window: null, rect: { x: 1920, y: 0, width: 2560, height: 1440 } },
    { window: null, rect: PRIMARY.bounds },
  ], '用显示器物理边界换算，不用差了 1px 的窗口边界或桌宠窗口');
});

test('同一条副屏全屏读数：桌宠跨屏拖动后，下一轮重新判断', t => {
  const f = setup(t);
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [false, false]);
  f.press();
  f.moveCursor(2450);
  f.advance(240);
  assert.ok(f.win.getBounds().x > 1920);
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [false, true], '拖住时立即按同屏禁言');
  f.release();
  f.advance(450);
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [true, true]);
  f.child.emit('exit', 0);
  assert.deepEqual(f.state(), [false, false]);
});

test('全屏已确认但矩形缺失、坐标无法换算时沿用原行为', t => {
  const f = setup(t);
  f.c._top.setScreenFull(true);
  assert.deepEqual(f.state(), [true, true]);
  f.sample('F desk');
  f.convertWith(() => { throw new Error('DPI 不可用'); });
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [true, true]);
});

test('关闭躲边时，同屏仍禁言，异屏照常开口', t => {
  const f = setup(t, { peekOnFullscreen: false });
  f.sample(PRIMARY_FULL);
  assert.deepEqual(f.state(), [false, true]);
  f.sample(SECONDARY_FULL);
  assert.deepEqual(f.state(), [false, false]);
});

test('从边缘拖回同一屏后，同一轮全屏内保持禁言和展开，下一轮全屏仍会躲', t => {
  const f = setup(t);
  f.sample(PRIMARY_FULL);
  f.advance(450);
  f.moveCursor(40);     // 躲在主屏左外侧边（2026-12-11 起不再躲到和副屏的交界线上）
  f.press();
  f.moveCursor(560);
  f.advance(240);
  f.release();
  f.advance(450);
  f.sample(PRIMARY_FULL);
  assert.deepEqual(f.state(), [false, true]);
  f.sample('F desk');
  assert.deepEqual(f.state(), [false, false]);
  f.sample(PRIMARY_FULL);
  assert.deepEqual(f.state(), [true, true]);
});
