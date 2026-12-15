'use strict';
// 2026-12-11：全屏躲边只往「伸出去的那一截不会落到别的屏上」的边躲。
// 起因：三块屏横排时，左屏、中屏的右边都是交界线，以前固定往右躲，桌宠一大半显示在隔壁屏上，看起来像「自己跳到两块屏中间」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { peekSide } = require('../core/hub-pet/motion');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController, WIN_W } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 11, 12).getTime();
const B = 150, SIDE = (WIN_W - B) / 2, H = 340;

function rig(t, { displays, saved, extra = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-peek-1211-'));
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
  const list = () => displays;
  const near = p => list().find(d => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width && p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height) || list()[0];
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => list().find(d => d.primary) || list()[0], getDisplayNearestPoint: near, getDisplayMatching: r => near(r), getAllDisplays: list, getCursorScreenPoint: () => ({ x: 0, y: 0 }) });
  fs.writeFileSync(path.join(root, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, position: saved, fullscreenStyle: 'peek', ...extra }));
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
  return { c, dbg, state, at, power };
}
const advance = (t, ms) => { for (let i = 0; i < ms; i++) t.mock.timers.tick(1); };
// 身体（测试里没有量过透明边，身体方块就是看得见的部分）在屏幕上的矩形。
const bodyRect = p => ({ x1: p.x + SIDE, x2: p.x + SIDE + B, y1: p.y + H - 6 - B, y2: p.y + H - 6 });
const overlap = (r, d) => Math.max(0, Math.min(r.x2, d.bounds.x + d.bounds.width) - Math.max(r.x1, d.bounds.x)) * Math.max(0, Math.min(r.y2, d.bounds.y + d.bounds.height) - Math.max(r.y1, d.bounds.y));
const area = r => (r.x2 - r.x1) * (r.y2 - r.y1);

// 三块 1920x1080 横排，中间是主屏（带任务栏），左右两块没有任务栏。
const L = { id: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
const M = { id: 2, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
const R = { id: 3, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
const THREE = [L, M, R];
const homeOn = (d, dx) => ({ x: d.workArea.x + dx, y: d.workArea.y + d.workArea.height - H + 6 });

function peekCase(t, displays, home, d) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const r = rig(t, { displays, saved: home });
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  const p = r.at(), s = r.state(), body = bodyRect(p);
  const others = displays.filter(o => o !== d);
  for (const o of others) assert.equal(overlap(body, o), 0, `身体不能落到别的屏（${o.id}）上：${JSON.stringify(body)}`);
  return { r, p, s, body };
}

test('三屏横排：左屏靠右的桌宠，往左边（整个桌面的外侧边）躲', t => {
  const { s, body } = peekCase(t, THREE, homeOn(L, 1500), L);
  assert.equal(s.dock, 'left');
  assert.equal(s.peeking, true);
  assert.ok(body.x1 < L.bounds.x && body.x2 > L.bounds.x, '身体骑在整个桌面的左外侧边上：' + JSON.stringify(body));
  assert.ok(Math.abs(overlap(body, L) / area(body) - 0.42) < 0.02, '露出约 42%');
});

test('三屏横排：中屏的桌宠左右都是交界线，从屏幕底边探头，不跑到隔壁屏', t => {
  const { s, body } = peekCase(t, THREE, homeOn(M, 1500), M);
  assert.equal(s.dock, 'bottom');
  assert.ok(body.y2 > M.bounds.y + M.bounds.height && body.y1 < M.bounds.y + M.bounds.height, '身体骑在屏幕底边上：' + JSON.stringify(body));
  assert.ok(body.x2 <= M.workArea.x + M.workArea.width && body.x1 >= M.workArea.x, '横向完全在本屏里');
  assert.ok(Math.abs(overlap(body, M) / area(body) - 0.42) < 0.02, '露出约 42%');
});

test('三屏横排：中屏靠左的桌宠从左下角探头', t => {
  const { s, body } = peekCase(t, THREE, homeOn(M, 200), M);
  assert.equal(s.dock, 'bottom');
  assert.ok(body.x1 < M.workArea.x + 40, '贴左下角：' + JSON.stringify(body));
});

test('三屏横排：右屏靠左的桌宠，往右边（外侧边）躲', t => {
  const { s, body } = peekCase(t, THREE, homeOn(R, 300), R);
  assert.equal(s.dock, 'right');
  assert.ok(body.x2 > R.bounds.x + R.bounds.width && body.x1 < R.bounds.x + R.bounds.width, '骑在右外侧边：' + JSON.stringify(body));
});

test('三屏横排：全屏结束回到原处', t => {
  const home = homeOn(M, 1500);
  const { r } = peekCase(t, THREE, home, M);
  r.dbg({ op: 'override', fullscreen: false });
  advance(t, 600);
  assert.deepEqual(r.at(), home);
  assert.equal(r.state().peeking, false);
});

test('单屏：和以前一样往右躲；在左半边的往左躲（就近）', t => {
  const S = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
  const right = peekCase(t, [S], homeOn(S, 1500), S);
  assert.equal(right.s.dock, 'right');
  assert.equal(right.p.x, 1920 - SIDE - Math.round(B * 0.42), '单屏往右躲的落点和旧版逐像素一致');
});

test('单屏：左半边的桌宠往左躲', t => {
  const S = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
  const { s, body } = peekCase(t, [S], homeOn(S, 100), S);
  assert.equal(s.dock, 'left');
  assert.ok(Math.abs(overlap(body, S) / area(body) - 0.42) < 0.02);
});

test('四面都挨着别的屏：原地藏起来，不挪窗口', t => {
  const D = { id: 4, bounds: { x: 0, y: 1080, width: 1920, height: 1080 }, workArea: { x: 0, y: 1080, width: 1920, height: 1080 }, scaleFactor: 1 };
  const home = homeOn(M, 900);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const r = rig(t, { displays: [L, M, R, D], saved: home });
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  assert.equal(r.state().dock, 'hide');
  assert.deepEqual(r.at(), home);
  r.dbg({ op: 'override', fullscreen: false });
  advance(t, 600);
  assert.deepEqual(r.at(), home);
  assert.equal(r.state().peeking, false);
});

test('peekSide：交界处隔着任务栏、伸出去的都还在任务栏那一条里时，照样可以躲', () => {
  // 左屏右边有一条 100px 宽的竖任务栏，伸出去 87px 落在任务栏上（本屏），不算落到隔壁屏。
  const LT = { id: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1820, height: 1080 } };
  const span = { x1: -1920, x2: -100, y1: 930, y2: 1080 };
  assert.equal(peekSide({ home: LT, displays: [LT, M], span, overX: 87, prefer: 'right' }), 'right');
  assert.equal(peekSide({ home: LT, displays: [LT, M], span, overX: 120, prefer: 'right' }), 'left');
});

test('peekSide：上下错位的两块屏，身体那一段没挨着隔壁屏就可以往那边躲', () => {
  // 右屏只盖住本屏右边的上半段（0..500），身体在底部（930..1080）：右边在这一段是外侧边。
  const A = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  const Bd = { id: 2, bounds: { x: 1920, y: -580, width: 1920, height: 1080 }, workArea: { x: 1920, y: -580, width: 1920, height: 1080 } };
  assert.equal(peekSide({ home: A, displays: [A, Bd], span: { x1: 0, x2: 1920, y1: 930, y2: 1080 }, overX: 87, prefer: 'right' }), 'right');
  assert.equal(peekSide({ home: A, displays: [A, Bd], span: { x1: 0, x2: 1920, y1: 300, y2: 450 }, overX: 87, prefer: 'right' }), 'left');
});

test('Issue #578：锁着屏时锁屏界面被读成全屏，不躲边；解锁后几秒内也不躲，之后真全屏照常躲', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const home = homeOn(M, 1500);
  const r = rig(t, { displays: THREE, saved: home });
  r.power.emit('lock-screen');
  advance(t, 200);
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  assert.equal(r.state().peeking, false, '锁着屏不躲');
  assert.deepEqual(r.at(), home);
  r.power.emit('unlock-screen');
  advance(t, 200);
  r.dbg({ op: 'override', fullscreen: true });   // 解锁瞬间锁屏界面还没退干净
  advance(t, 600);
  assert.equal(r.state().peeking, false, '解锁后几秒内不躲');
  assert.deepEqual(r.at(), home);
  advance(t, 4500);
  r.dbg({ op: 'override', fullscreen: true });   // 过了宽限期的下一次读数：真全屏
  advance(t, 600);
  assert.equal(r.state().peeking, true, '真全屏照常躲');
  assert.equal(r.state().dock, 'bottom');
});

test('Issue #578：已经在躲（真全屏）时锁屏，继续躲着，不来回挪', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const r = rig(t, { displays: THREE, saved: homeOn(R, 300) });
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  const p = r.at();
  assert.equal(r.state().peeking, true);
  r.power.emit('lock-screen');
  advance(t, 200);
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  assert.equal(r.state().peeking, true);
  assert.deepEqual(r.at(), p);
});

test('复审 P3-1：中屏右下角底下挨着一块窄屏，换到左下角探头，不整只藏起来', t => {
  const N = { id: 5, bounds: { x: 1200, y: 1080, width: 720, height: 1280 }, workArea: { x: 1200, y: 1080, width: 720, height: 1280 }, scaleFactor: 1 };
  const { s, body } = peekCase(t, [L, M, R, N], homeOn(M, 1500), M);
  assert.equal(s.dock, 'bottom');
  assert.ok(body.x1 < M.workArea.x + 40, '贴左下角：' + JSON.stringify(body));
});

// ---------- 异构审查 P1-1：用真实形象的透明边（默认小猫 01-cat 实测值）核对露出多少 ----------
const CAT = { left: 0.1531, right: 0.2031, top: 0.1, bottom: 0.1375 };
// 看得见的身体在屏幕上的矩形：渲染端把身体往下挪了脚底透明边（--feet），看得见的脚底在窗口底边上方 6 处；往左躲时左右翻转。
function visRect(p, box, flip) {
  const l = flip ? box.right : box.left, r = flip ? box.left : box.right;
  const y2 = p.y + H - 6, visH = B * (1 - box.top - box.bottom);
  return { x1: p.x + SIDE + l * B, x2: p.x + SIDE + B - r * B, y1: y2 - visH, y2 };
}
function catCase(t, displays, home, d) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const r = rig(t, { displays, saved: home, extra: { role: '01-cat', bodyBoxes: { '01-cat': CAT } } });
  r.dbg({ op: 'override', fullscreen: true });
  advance(t, 600);
  const s = r.state(), p = r.at();
  const v = visRect(p, CAT, s.dock === 'left');
  for (const o of displays.filter(o => o !== d)) assert.equal(overlap(v, o), 0, `看得见的身体不能落到别的屏（${o.id}）上：${JSON.stringify(v)}`);
  return { s, v, frac: overlap(v, d) / area(v) };
}

test('真实小猫透明边：中屏从底边探头，露出约 42%（审查 P1-1：以前只露 24%）', t => {
  const { s, frac } = catCase(t, THREE, homeOn(M, 1500), M);
  assert.equal(s.dock, 'bottom');
  assert.ok(Math.abs(frac - 0.42) < 0.015, '露出比例 ' + frac.toFixed(3));
});

test('真实小猫透明边：左屏往左外侧边躲（左右翻转），露出约 42%', t => {
  const { s, frac } = catCase(t, THREE, homeOn(L, 1500), L);
  assert.equal(s.dock, 'left');
  assert.ok(Math.abs(frac - 0.42) < 0.015, '露出比例 ' + frac.toFixed(3));
});

test('真实小猫透明边：右屏往右外侧边躲，露出约 42%', t => {
  const { s, frac } = catCase(t, THREE, homeOn(R, 300), R);
  assert.equal(s.dock, 'right');
  assert.ok(Math.abs(frac - 0.42) < 0.015, '露出比例 ' + frac.toFixed(3));
});

test('审查 P2-1：锁屏通知还没到、系统已经报锁屏时，读到的全屏也不躲', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const home = homeOn(M, 1500);
  const r = rig(t, { displays: THREE, saved: home });
  r.dbg({ op: 'override', sysLocked: true, fullscreen: true });
  advance(t, 600);
  assert.equal(r.state().peeking, false);
  assert.deepEqual(r.at(), home);
});
