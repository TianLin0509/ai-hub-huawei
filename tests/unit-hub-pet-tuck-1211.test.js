'use strict';
// 2026-12-11 清爽一期：贴边收起（拖到整块桌面左右外侧边松手就缩进去露半身，鼠标停 0.15 秒探出、离开 0.6 秒缩回），
// 全屏默认原地隐身，散步默认关（老用户升级时关一次），全屏让开期间换屏重算（审查 P2-2）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController, WIN_W } = require('../main/hub-pet-controller');
const { createSettingsStore } = require('../core/hub-pet/settings');

const NOON = new Date(2026, 11, 11, 12).getTime();
const B = 150, SIDE = (WIN_W - B) / 2, H = 340;

function rig(t, { displays, saved, extra = {} }) {
  let shown = displays;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-tuck-1211-'));
  const sent = [];
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); this.webContents.getOSProcessId = () => 0; }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop(on) { this.top = !!on; }
    isAlwaysOnTop() { return this.top !== false; }
    moveTop() {}
    loadFile() { return Promise.resolve(); }
    showInactive() { this.hidden = false; }
    focus() {}
    hide() { this.hidden = true; }
    show() {}
    isVisible() { return !this.hidden; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const handles = {};
  const ipcMain = new EventEmitter(); ipcMain.handle = (ch, fn) => { handles[ch] = fn; }; ipcMain.removeHandler = () => {};
  const list = () => shown;
  const near = p => list().find(d => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width && p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height) || list()[0];
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => list().find(d => d.primary) || list()[0], getDisplayNearestPoint: near, getDisplayMatching: r => near(r), getAllDisplays: list, getCursorScreenPoint: () => ({ x: 0, y: 0 }) });
  fs.writeFileSync(path.join(root, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, position: saved, ...extra }));
  const power = new EventEmitter(); power.getSystemIdleTime = () => 0;
  const main = { webContents: {}, isDestroyed: () => false };
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: new NoticeBus({ now: () => NOON }), dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js', screen,
    powerMonitor: power, now: () => Date.now(), watchFullscreen: false, logger: { warn() {}, info() {}, log() {} },
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, getSessionActivity: () => ({ running: 0 }), debug: true, getMainWindow: () => main });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const dbg = req => handles['hub-pet:debug']({ sender: main.webContents }, req);
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  c.setSettings({ enabled: true, introduced: true });
  const at = () => { const b = c.getWindow().getBounds(); return { x: b.x, y: b.y }; };
  const hit = v => ipcMain.emit('hub-pet:hit', { sender: c.getWindow().webContents }, v);
  return { c, dbg, state, at, hit, screen, setDisplays: ds => { shown = ds; } };
}
const advance = (t, ms) => { for (let i = 0; i < ms; i++) t.mock.timers.tick(1); };
const enable = t => t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });

const S = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
const L = { id: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
const M = { id: 2, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
const R = { id: 3, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
// 贴边的「家」：身体（测试里没量透明边，身体方块就是看得见的部分）贴着工作区左 / 右边。
const flushRight = d => ({ x: d.workArea.x + d.workArea.width - WIN_W + SIDE, y: 400 });
const flushLeft = d => ({ x: d.workArea.x - SIDE, y: 400 });

test('贴边收起：存着贴右边收起的，启动就缩进去（姿态扒边，告诉渲染端露半身），窗口不动', t => {
  enable(t);
  const r = rig(t, { displays: [S], saved: flushRight(S), extra: { tuck: 'right' } });
  advance(t, 300);
  const s = r.state();
  assert.deepEqual(s.tuck, { side: 'right', in: true, visible: 0.5 });
  assert.equal(s.pose, 'peek');
  assert.deepEqual(r.at(), flushRight(S));
});

test('贴边收起：鼠标停 0.15 秒探出来，离开 0.6 秒缩回去', t => {
  enable(t);
  const r = rig(t, { displays: [S], saved: flushLeft(S), extra: { tuck: 'left' } });
  advance(t, 300);
  assert.equal(r.state().tuck.in, true);
  r.dbg({ op: 'cursor', pos: { x: 20, y: 650 } });   // 光标停在露出来的那半截身上（窗口内）
  r.hit(true);
  advance(t, 400);   // 巡视每 0.1 秒一次：停满 0.15 秒后最晚下一次巡视探出
  assert.equal(r.state().tuck.in, false, '停一下就探出来');
  assert.notEqual(r.state().pose, 'peek');
  r.dbg({ op: 'cursor', pos: { x: 900, y: 300 } });  // 移开
  r.hit(false);
  advance(t, 300);
  assert.equal(r.state().tuck.in, false, '刚离开还不缩');
  advance(t, 500);
  assert.equal(r.state().tuck.in, true, '离开 0.6 秒后缩回');
});

test('贴边收起：推到右外侧边松手就记下收起，鼠标移开后缩进去；拖离边缘就不再收起', t => {
  enable(t);
  const home = { x: 1200, y: 400 };
  const r = rig(t, { displays: [S], saved: home });
  advance(t, 200);
  let c = { x: home.x + 140, y: home.y + H - 6 - 75 };
  const move = (dx, steps) => { for (let i = 0; i < steps; i++) { c = { x: c.x + dx, y: c.y }; r.dbg({ op: 'cursor', pos: c }); advance(t, 16); } };
  r.dbg({ op: 'cursor', pos: c });
  r.dbg({ op: 'press', target: 'pet' });
  move(20, 40);            // 一路推过屏幕右边
  advance(t, 150);         // 停稳再松手，不算甩
  r.dbg({ op: 'release' });
  advance(t, 500);
  assert.equal(r.c.getSettings().tuck, 'right');
  assert.equal(r.state().tuck.in, false, '刚松手鼠标还在身上，先不缩');
  r.hit(false);
  advance(t, 800);
  assert.equal(r.state().tuck.in, true, '鼠标移开后缩进去');
  // 拖回屏幕中间
  c = { x: r.at().x + 140, y: c.y };
  r.dbg({ op: 'cursor', pos: c });
  r.dbg({ op: 'press', target: 'pet' });
  move(-20, 30);
  advance(t, 150);
  r.dbg({ op: 'release' });
  advance(t, 500);
  assert.equal(r.c.getSettings().tuck, null);
  assert.equal(r.state().tuck, undefined);
});

test('贴边收起：松手时离右外侧边 40 像素以内就贴过去收起（以前 28）', t => {
  enable(t);
  const home = { x: 1200, y: 400 };
  const r = rig(t, { displays: [S], saved: home });
  advance(t, 200);
  const flushX = flushRight(S).x;
  let c = { x: home.x + 140, y: home.y + H - 6 - 75 };
  r.dbg({ op: 'cursor', pos: c });
  r.dbg({ op: 'press', target: 'pet' });
  // 慢慢挪到离边 36 像素处停住再松手
  const target = flushX - 36 + 140;
  for (let i = 0; i < 40; i++) { c = { x: c.x + (target - c.x) / (40 - i), y: c.y }; r.dbg({ op: 'cursor', pos: c }); advance(t, 30); }
  advance(t, 150);
  r.dbg({ op: 'release' });
  advance(t, 500);
  assert.equal(r.c.getSettings().tuck, 'right');
  assert.equal(r.at().x, flushX);
});

test('贴边收起：两屏交界处不收（左屏右边是和中屏的交界线）', t => {
  enable(t);
  const r = rig(t, { displays: [L, M, R], saved: flushRight(L), extra: { tuck: 'right' } });
  advance(t, 300);
  assert.equal(r.state().tuck, undefined);
});

test('贴边收起：有话要说时探出来，说完再缩回', t => {
  enable(t);
  const r = rig(t, { displays: [S], saved: flushRight(S), extra: { tuck: 'right' } });
  advance(t, 300);
  assert.equal(r.state().tuck.in, true);
  assert.equal(r.c.notify({ sessionId: 'done', title: '答完了' }), true);
  advance(t, 300);
  const s = r.state();
  assert.ok(s.bubble, '举起了卡片');
  assert.equal(s.tuck.in, false, '说话时探出来');
});

test('全屏默认原地隐身：窗口不挪、身体藏起来，结束原地现身', t => {
  enable(t);
  const home = { x: 1500, y: 700 };
  const r = rig(t, { displays: [L, M, R], saved: home });
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  assert.equal(r.state().peeking, true);
  assert.equal(r.state().dock, 'hide');
  assert.deepEqual(r.at(), home);
  r.dbg({ op: 'override', fullscreen: false });
  advance(t, 600);
  assert.equal(r.state().peeking, false);
  assert.deepEqual(r.at(), home);
});

test('全屏让开期间插上显示器：按现在的屏幕重新让，不伸进新插上的屏（审查 P2-2）', t => {
  enable(t);
  const home = { x: 1500, y: 700 };
  const r = rig(t, { displays: [S], saved: home, extra: { fullscreenStyle: 'peek' } });
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  assert.equal(r.state().dock, 'right');
  assert.ok(r.at().x + SIDE + B > 1920, '单屏往右躲');
  const S2 = { id: 9, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
  r.setDisplays([S, S2]);
  r.screen.emit('display-added');
  advance(t, 1700);
  assert.notEqual(r.state().dock, 'right');
  assert.ok(r.at().x + SIDE + B <= 1920 + 1, '不再伸进新插上的屏：' + JSON.stringify(r.at()));
  r.dbg({ op: 'override', fullscreen: false });
  advance(t, 600);
  assert.deepEqual(r.at(), home, '全屏结束回到原处');
});

test('散步默认关；老用户升级时关一次，之后以自己的选择为准', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-calm-'));
  try {
    assert.equal(createSettingsStore({ dataDir: dir }).get().walk, false, '新用户默认不散步');
    fs.writeFileSync(path.join(dir, 'hub-pet.json'), JSON.stringify({ enabled: true, walk: true, optInV: 1 }));
    const a = createSettingsStore({ dataDir: dir });
    assert.equal(a.get().walk, false, '升级时关一次');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'hub-pet.json'), 'utf8')).calmV, 1, '记下已关过');
    a.update({ walk: true });
    assert.equal(createSettingsStore({ dataDir: dir }).get().walk, true, '用户再打开的，下次启动保留');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('渲染端：主进程这条状态不带 tuck 就当没收起，身体当场滑回来（离屏截图发现的遗留）', () => {
  const M = require('../renderer/hub-pet/pet-motion.js');
  const on = M.mergeMainState({}, { pose: 'peek', tuck: { side: 'right', in: true, visible: 0.5 } });
  assert.equal(on.tuck.side, 'right');
  assert.equal(M.mergeMainState(on, { pose: 'idle' }).tuck, null);
  assert.equal(M.mergeMainState({}, { tuck: { side: 'up', in: true } }).tuck, null, '非法方向不认');
});

test('「回到当前屏右下角」：多屏时回到鼠标所在的那块屏，并取消贴边收起；在主屏时和以前一样', t => {
  enable(t);
  const r = rig(t, { displays: [L, M, R], saved: flushLeft(L), extra: { tuck: 'left' } });
  advance(t, 300);
  r.dbg({ op: 'cursor', pos: { x: 2500, y: 500 } });   // 鼠标在右屏
  r.c.setSettings({ resetPosition: true });
  advance(t, 600);
  const p = r.at();
  assert.ok(p.x + WIN_W / 2 > R.bounds.x && p.x + WIN_W / 2 < R.bounds.x + R.bounds.width, '到了右屏：' + JSON.stringify(p));
  assert.ok(p.x + WIN_W - SIDE <= R.workArea.x + R.workArea.width, '在右屏工作区里');
  assert.equal(r.c.getSettings().tuck, null);
  r.dbg({ op: 'cursor', pos: { x: 900, y: 500 } });    // 鼠标在主屏
  r.c.setSettings({ resetPosition: true });
  advance(t, 600);
  assert.equal(r.c.getSettings().position, null, '主屏：照旧清空，回默认位置');
  assert.ok(r.at().x + WIN_W / 2 > M.bounds.x && r.at().x + WIN_W / 2 < M.bounds.x + M.bounds.width);
});

test('开会时自动安静：会议软件在用麦克风就算开会（M 行解析；调不通报 M ? 时不算）', () => {
  const { createFullscreenWatch, buildScript } = require('../core/hub-pet/fullscreen-watch');
  const w = createFullscreenWatch({ platform: 'linux', foreground: true });
  w._handleLine('M ffmpeg');
  assert.deepEqual(w.micApps(), ['ffmpeg']);
  assert.equal(w.micMeeting(), false, '普通程序用麦克风不算开会');
  w._handleLine('M chrome welink');
  assert.equal(w.micMeeting(), true, 'WeLink 在用麦克风');
  w._handleLine('M ?');
  assert.equal(w.micMeeting(), false);
  w._handleLine('M');
  assert.deepEqual(w.micApps(), []);
  assert.match(buildScript(1, 3, { foreground: true }), /HubPetMic\.Mic\]::ActivePids/);
  assert.doesNotMatch(buildScript(1, 3, { foreground: false }), /HubPetMic/, '非桌宠那一路不查麦克风');
});

test('开会时自动安静：会议软件在用麦克风时，状态带 meeting，卡片不举（只进小圆点）', t => {
  enable(t);
  const r = rig(t, { displays: [S], saved: { x: 1200, y: 600 } });
  advance(t, 300);
  r.dbg({ op: 'override', mic: ['ms-teams'] });
  advance(t, 100);
  assert.equal(r.state().meeting, true);
  r.c.notify({ sessionId: 'done', title: '答完了' });
  advance(t, 300);
  assert.ok(!r.state().bubble, '开会时不举卡片');
  r.dbg({ op: 'override', mic: [] });
  advance(t, 4500);
  assert.equal(r.state().meeting, false);
});

test('贴边收起：用着用着在收起那一侧插上一块屏，当场取消收起；拔掉后再缩回去（异构审查 P1-1）', t => {
  enable(t);
  const r = rig(t, { displays: [S], saved: flushRight(S), extra: { tuck: 'right' } });
  advance(t, 300);
  assert.equal(r.state().tuck.in, true);
  const S2 = { id: 9, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
  r.setDisplays([S, S2]);
  r.screen.emit('display-added');
  advance(t, 1700);
  assert.equal(r.state().tuck, undefined, '右边成了交界线：不再收起');
  assert.deepEqual(r.at(), flushRight(S), '位置不动');
  r.setDisplays([S]);
  r.screen.emit('display-removed');
  advance(t, 1700);
  assert.equal(r.state().tuck && r.state().tuck.in, true, '拔掉后右边又是外侧边：缩回去');
});

test('贴边收起：「回到当前屏右下角」后不再收起，关掉再开从缩着开始（审查 P2-1）', t => {
  enable(t);
  const r = rig(t, { displays: [S], saved: flushRight(S), extra: { tuck: 'right' } });
  advance(t, 300);
  r.dbg({ op: 'cursor', pos: { x: 900, y: 500 } });
  r.c.setSettings({ resetPosition: true });
  advance(t, 600);
  assert.equal(r.c.getSettings().tuck, null);
  assert.equal(r.state().tuck, undefined);
});

// 清爽一期复核 P2：常驻检测进程卡住不再报数时，超时兜底把「全屏」清掉，也要把麦克风名单清掉——不然一直当在开会、桌宠一直安静。
test('开会时自动安静：检测进程卡住超时后，麦克风名单一起清掉，不会一直当在开会', () => {
  const { EventEmitter } = require('node:events');
  const { createFullscreenWatch } = require('../core/hub-pet/fullscreen-watch');
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  let fire = null;
  const w = createFullscreenWatch({ platform: 'win32', foreground: true, spawnFn: () => child, setTimeoutFn: fn => { fire = fn; return 1; }, clearTimeoutFn: () => { fire = null; } });
  assert.equal(w.start(), true);
  child.stdout.emit('data', Buffer.from('M welink\nF desk\n'));
  assert.equal(w.micMeeting(), true);
  assert.equal(typeof fire, 'function', '每轮读数后排了超时兜底');
  fire();
  assert.equal(w.micMeeting(), false, '超时后不再当在开会');
  assert.deepEqual(w.micApps(), []);
  w.stop();
});
