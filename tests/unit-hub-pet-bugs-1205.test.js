'use strict';
// 2026-12-05 同事反馈的三个桌宠问题（v5.6.206）：
// 1. 「向上滑动最后仍然会滑到下面」：往上拖一把、手没停稳就松开，被当成「甩」，飞一下又掉回任务栏；
// 2. 「有时候出现，有时候又不见了」：前台窗口被误判成全屏时躲到屏幕边上，而且看不出它为什么躲；
// 3. 「好卡」：显卡被系统拉黑、Chromium 自己退到软件合成时，桌宠仍按显卡渲染的帧率排帧。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { allowedRange, flingPlan, isThrow, releasePlan, THROW_SPEED } = require('../core/hub-pet/motion');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController, WIN_W, INSET } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 5, 12).getTime();

function rig(t, { area = { x: 0, y: 0, width: 1920, height: 1040 }, extra = {}, displays = null, saved = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-bugs-1205-'));
  const sent = [];
  let setBoundsCalls = 0, moveTops = 0;
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); this.webContents.getOSProcessId = () => 0; }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { setBoundsCalls++; this.bounds = { ...b }; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop(on) { this.top = !!on; }
    isAlwaysOnTop() { return this.top !== false; }
    moveTop() { moveTops++; }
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
  const display = { id: 1, bounds: { ...area }, workArea: { ...area }, scaleFactor: 1 };
  const list = () => (displays ? displays() : [display]);
  const near = p => list().find(d => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width && p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height) || list()[0];
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => list()[0], getDisplayNearestPoint: near, getDisplayMatching: r => near(r), getAllDisplays: list, getCursorScreenPoint: () => ({ x: 0, y: 0 }) });
  if (saved) fs.writeFileSync(path.join(root, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, position: saved, fullscreenStyle: 'peek', walk: true, calmV: 1 }));
  const power = new EventEmitter(); power.getSystemIdleTime = () => 0;
  const main = { webContents: {}, isDestroyed: () => false };
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: new NoticeBus({ now: () => NOON }), dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen,
    powerMonitor: power, now: () => NOON, watchFullscreen: false, logger: { warn() {}, info() {}, log() {} },
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, getSessionActivity: () => ({ running: 0 }), debug: true, getMainWindow: () => main, ...extra });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const pet = () => ({ sender: c.getWindow().webContents });
  const dbg = req => handles['hub-pet:debug']({ sender: main.webContents }, req);
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  c.setSettings({ enabled: true, introduced: true, fullscreenStyle: 'peek', walk: true });   // 2026-12-11 起默认全屏隐身、不散步；这里测的是躲边与散步
  return { c, ipcMain, pet, dbg, state, sent, screen, setBounds: () => setBoundsCalls, moveTops: () => moveTops };
}
const clock = t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  return ms => { for (let i = 0; i < ms; i++) t.mock.timers.tick(1); };
};
// 按 [dx, dy, ms] 一段段挪光标（每段内每 16ms 一步，和真实鼠标事件的节奏相近）。
function dragPath(r, advance, start, legs) {
  let p = { ...start };
  r.dbg({ op: 'cursor', pos: p });
  r.ipcMain.emit('hub-pet:press', r.pet(), { target: 'pet' });
  for (const [dx, dy, ms] of legs) {
    const n = Math.max(1, Math.round(ms / 16));
    for (let i = 0; i < n; i++) { p = { x: p.x + dx / n, y: p.y + dy / n }; r.dbg({ op: 'cursor', pos: { x: Math.round(p.x), y: Math.round(p.y) } }); advance(Math.round(ms / n)); }
  }
  return p;
}

// ---------- 1. 拖到哪停哪 ----------
test('复现：往上拖一把（约 1100 DIP/s）就松手，旧规则判成甩、落回任务栏；新规则不算甩、停在松手处', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const size = { width: WIN_W, height: 340 };
  const ctx = { area, size, inset: INSET };
  const floor = allowedRange(area, size, INSET).maxY;
  // 从任务栏往上拖到屏幕中间，最后 180ms 走了 200 DIP（≈1111 DIP/s），手还在动就松开。
  const samples = [];
  for (let i = 0; i <= 12; i++) samples.push({ t: i * 16, x: 1200, y: 700 - i * 18 });
  const pos = samples.at(-1);
  const old = flingPlan({ samples, position: pos, ...ctx });
  assert.ok(old && old.fling && old.final.y === floor, '旧规则：判成甩，落到任务栏上沿 ' + JSON.stringify(old && old.final));
  assert.equal(isThrow(samples, pos.t), false, '新规则：往上为主、不够快，都不算甩');
  const plan = releasePlan({ samples, position: pos, ...ctx });
  assert.ok(plan.final.y < pos.y, '顺势往上滑一小段');
  assert.ok(pos.y - plan.final.y <= 52, '最多滑 52 DIP');
  assert.ok(floor - plan.final.y > 250, '离任务栏还很远');
});

test('isThrow：手停了再松、速度在减、往上为主、采样稀疏都不算甩；横着或往下快速甩出才算', () => {
  const line = (vx, vy, n = 12, dt = 16) => Array.from({ length: n + 1 }, (_, i) => ({ t: i * dt, x: 800 + vx * i * dt / 1000, y: 500 + vy * i * dt / 1000 }));
  assert.equal(THROW_SPEED, 1600);
  const side = line(2400, 0);
  assert.equal(isThrow(side, side.at(-1).t), true, '横着 2400 DIP/s 甩出');
  assert.equal(isThrow(line(1800, 1200), 192), true, '斜向下甩');
  assert.equal(isThrow(line(1200, -1800), 192), false, '往上为主：不落回底边');
  assert.equal(isThrow(line(2400, -900), 192), true, '横为主略带上扬：仍算甩');
  assert.equal(isThrow(side, side.at(-1).t + 80), false, '手停了 80ms 再松开：是放下');
  assert.equal(isThrow(line(1400, 0), 192), false, '不够 1600 DIP/s');
  // 前面很快、最后 60ms 慢下来（拖到位、减速放下）
  const slowing = line(3000, 0, 9).concat([{ t: 160, x: 1240, y: 500 }, { t: 176, x: 1250, y: 500 }, { t: 192, x: 1258, y: 500 }]);
  assert.ok(isThrow(slowing.slice(0, 10), 144), '减速前那一刻是甩');
  assert.equal(isThrow(slowing, 192), false, '最后 60ms 慢了：是放下');
  // 主进程卡顿：两个采样隔 120ms
  assert.equal(isThrow([{ t: 0, x: 0, y: 0 }, { t: 120, x: 300, y: 0 }], 120), false, '最后 60ms 只有一个采样：不算甩');
});

test('真实控制器：从任务栏往上拖到屏幕中间松手，停在松手处并存下这个位置；再横甩一把才落回任务栏', t => {
  const advance = clock(t);
  const r = rig(t);
  const home = r.c.getWindow().getBounds();
  const floor = home.y;
  // 往上拖 500 DIP，用时 400ms（1250 DIP/s，旧规则必甩），手还在动就松开
  dragPath(r, advance, { x: home.x + 140, y: home.y + 250 }, [[0, -500, 400]]);
  const before = r.c.getWindow().getBounds();
  r.ipcMain.emit('hub-pet:release', r.pet());
  const rel = r.dbg({ op: 'state' }).lastRelease;
  assert.equal(rel.fling, false, '不算甩 ' + JSON.stringify(rel));
  advance(1600);
  const b = r.c.getWindow().getBounds();
  assert.ok(floor - b.y >= 440, `停在高处（离底 ${floor - b.y} DIP）`);
  assert.ok(Math.abs(b.y - before.y) <= 52, '只顺势滑一小段');
  assert.deepEqual(r.c.getSettings().position, { x: b.x, y: b.y }, '存下的就是停的位置');
  // 横着快速甩（2400 DIP/s，松手时手还在动）：照旧沿抛物线落到任务栏上
  dragPath(r, advance, { x: b.x + 140, y: b.y + 250 }, [[-480, 0, 200]]);
  r.ipcMain.emit('hub-pet:release', r.pet());
  assert.equal(r.dbg({ op: 'state' }).lastRelease.fling, true);
  advance(1600);
  const nb = r.c.getWindow().getBounds();
  assert.equal(nb.y, allowedRange({ x: 0, y: 0, width: 1920, height: 1040 }, { width: WIN_W, height: nb.height }, INSET).maxY, '甩出去落在任务栏上沿');
});

// ---------- 2. 时隐时现：误判全屏 + 躲起来要说原因 ----------
const { buildScript, isFullscreenLine } = require('../core/hub-pet/fullscreen-watch');
test('全屏检测：普通最大化（任务栏自动隐藏时边界等于整屏）和 Alt+Tab、任务视图浮层不算全屏', () => {
  const script = buildScript(1234, 3, { foreground: true });
  assert.match(script, /IsZoomed\(\$h\)/, '查是不是最大化');
  assert.match(script, /GetWindowLong\(\$h, -16\)/, '查窗口样式');
  assert.match(script, /0x00C00000/, '带标题栏');
  assert.match(script, /0x00040000/, '或可拉伸边框');
  for (const cls of ['XamlExplorerHostIslandWindow', 'MultitaskingViewFrame']) assert.ok(script.includes(`'${cls}'`), cls);
  // 最大化、系统浮层输出的读数都不是「F win」十段式，解析成不是全屏。
  assert.equal(isFullscreenLine('F max 0 0 1920 1080'), false);
  assert.equal(isFullscreenLine('F shell'), false);
  assert.equal(isFullscreenLine('F win 0 0 1920 1080 0 0 1920 1080'), true, '真全屏照旧');
});

test('躲边时说原因：渲染状态带 peekWhy、右键菜单状态行写清；全屏结束后撤掉', t => {
  const r = rig(t);
  assert.equal('peekWhy' in r.state(), false, '平时不带');
  r.dbg({ op: 'override', fullscreen: true });
  assert.equal(r.state().peeking, true);
  assert.match(r.state().peekWhy, /全屏.*拖出来这次就不躲/);
  assert.match(r.c._menuState().status, /全屏中先躲着，拖出来就不躲/);
  r.dbg({ op: 'override', fullscreen: false });
  assert.equal(r.state().peeking, false);
  assert.equal('peekWhy' in r.state(), false);
  assert.doesNotMatch(r.c._menuState().status, /全屏/);
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(pet, /state\.peeking && typeof state\.peekWhy === 'string' \? state\.peekWhy : ''/, '渲染端：躲着时身体悬停提示写原因，不躲时清空');
});

// ---------- 3. 卡顿：软件合成也按软件档排帧；软件档下会话转圈灯不转 ----------
const { softCompositing } = require('../main/hub-pet-controller');
test('softCompositing：Chromium 退到软件合成时算软件渲染；启动 10 秒内、显卡正常、读不到时都不算', () => {
  const app = v => ({ getGPUFeatureStatus: () => ({ gpu_compositing: v }) });
  assert.equal(softCompositing(app('disabled_software'), 20000, 0), true);
  assert.equal(softCompositing(app('unavailable_software'), 20000, 0), true);
  assert.equal(softCompositing(app('enabled'), 20000, 0), false);
  assert.equal(softCompositing(app('enabled_on'), 20000, 0), false);
  assert.equal(softCompositing(app('disabled_software'), 5000, 0), false, '刚启动显卡进程还没起来，先不认');
  assert.equal(softCompositing({ getGPUFeatureStatus: () => { throw new Error('x'); } }, 20000, 0), false);
  assert.equal(softCompositing(undefined, 20000, 0), false);
  assert.equal(softCompositing({ getGPUFeatureStatus: () => ({}) }, 20000, 0), false);
});

test('软件渲染状态送到渲染端；软件档下转圈灯和忙碌圈不转', t => {
  const r2 = rig(t, { extra: { softGpu: () => true } });
  r2.c._evaluate();
  assert.equal(r2.state().softGpu, true);
  const css = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.css'), 'utf8');
  assert.match(css, /body\.soft-gpu \.lamp\.run, body\.soft-gpu \.busy i \{ animation: none; \}/);
});

// ---------- 第 6 版返工 ----------
test('被别的置顶窗盖住：走到窗口边坐着时照常抬回最前（走动中不抬）；鼠标凑近桌宠当场抬一次', t => {
  const advance = clock(t);
  const r = rig(t);
  r.dbg({ op: 'override', foreground: { kind: 'desk' } });
  const res = r.dbg({ op: 'walk', rnd: 0.9 });
  assert.ok(res.plan, '能出发');
  let n = r.moveTops();
  advance(Math.min(res.plan.durationMs - 100, 5900));
  assert.equal(r.dbg({ op: 'state' }).excursion.phase, 'out');
  const walkingRaises = r.moveTops() - n;
  advance(res.plan.durationMs + 200 - Math.min(res.plan.durationMs - 100, 5900));
  assert.equal(r.dbg({ op: 'state' }).excursion.phase, 'dwell', '坐下了');
  n = r.moveTops();
  advance(6100);
  assert.ok(r.moveTops() > n, '坐着时 6 秒复查照常抬回最前');
  assert.ok(walkingRaises <= 1, '走动途中不抬（moveTop 会让窗口抖一下）');
  // 鼠标凑近
  r.dbg({ op: 'cursor', pos: { x: 0, y: 0 } });
  advance(300);
  n = r.moveTops();
  const b = r.c.getWindow().getBounds();
  r.dbg({ op: 'cursor', pos: { x: b.x + 140, y: b.y + b.height - 80 } });
  advance(150);
  assert.equal(r.moveTops() - n, 1, '凑近时当场抬一次');
  advance(1000);
  assert.equal(r.moveTops() - n, 1, '停在身上不重复抬');
});

test('拔副屏、改分辨率：1.5 秒后把桌宠摆回现有屏幕；副屏插回来回到原处，存的位置不被覆盖', t => {
  const advance = clock(t);
  const P = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
  const S = { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, workArea: { x: 1920, y: 0, width: 2560, height: 1400 }, scaleFactor: 1 };
  let ds = [P, S];
  const home = { x: 3000, y: 500 };
  const r = rig(t, { displays: () => ds, saved: home });
  const at = () => { const b = r.c.getWindow().getBounds(); return { x: b.x, y: b.y }; };
  assert.deepEqual(at(), home, '开机在副屏');
  ds = [P];
  r.screen.emit('display-removed');
  advance(1000);
  assert.deepEqual(at(), home, '1.5 秒内先不动（合并连着来的事件）');
  advance(600);
  const p = at();
  assert.ok(p.x + 140 < 1920 && p.y + 340 <= 1040 + 6, '拉回主屏工作区内 ' + JSON.stringify(p));
  assert.deepEqual(r.c.getSettings().position, home, '存的副屏位置不覆盖');
  ds = [P, S];
  r.screen.emit('display-added');
  advance(1600);
  assert.deepEqual(at(), home, '副屏插回来回到原处');
  // 主屏分辨率变小（1920→1366）：存的位置在右边已经没有的地方，收进新工作区
  ds = [{ ...P, bounds: { x: 0, y: 0, width: 1366, height: 768 }, workArea: { x: 0, y: 0, width: 1366, height: 728 } }];
  r.screen.emit('display-metrics-changed');
  advance(1600);
  const q = at();
  assert.ok(q.x + 140 < 1366 && q.y + 340 <= 728 + 6, '收进新工作区 ' + JSON.stringify(q));
});

test('切到「只在提醒时出现」：先说一句去哪改回来，说完再躲；从设置页切也一样；本来就是这个模式不重复说', t => {
  const advance = clock(t);
  const r = rig(t, { extra: { now: () => Date.now() } });   // 气泡计时跟着模拟时钟走
  const win = r.c.getWindow();
  const hintIds = () => new Set(r.sent.filter(x => x.channel === 'hub-pet:state' && x.payload.bubble && /躲起来/.test(x.payload.bubble.title)).map(x => x.payload.bubble.id));
  r.c._menuAct({ type: 'showMode', value: true });
  const b = r.state().bubble;
  assert.ok(b && /躲起来.*设置 → 桌宠/.test(b.title), '说明去哪改回来：' + JSON.stringify(b));
  advance(4000);
  assert.equal(win.isVisible(), true, '说着话时不躲');
  advance(15000);
  assert.equal(win.isVisible(), false, '说完再待几秒就躲起来');
  r.c.setSettings({ showMode: 'notice' });
  assert.equal(hintIds().size, 1, '已经是这个模式：不再说');
  r.c.setSettings({ showMode: 'always' });
  r.c.setSettings({ showMode: 'notice' });
  assert.equal(hintIds().size, 2, '从设置页再切过来：再说一次');
});

test('软件渲染下待机小动作的帧封顶 20 帧/秒；拎着、飞着、按住时照常每帧刷新', () => {
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(pet, /const SOFT_BUSY_MS = 50;/);
  const sched = pet.slice(pet.indexOf('function schedule(busy)'), pet.indexOf('function softGpu()'));
  assert.ok(sched.includes('if (softGpu() && !lifted && !flying && !pressing) { timer = setTimeout('), '软件档非交互忙帧走 50ms 定时器');
  assert.ok(sched.indexOf('SOFT_BUSY_MS') < sched.indexOf('raf = requestAnimationFrame(frame); return;'), '其余照旧 rAF');
});

test('复审 P2-1：真全屏里按 Alt+Tab（F shell）沿用全屏，不先弹出再躲回；平时按 Alt+Tab 也不躲', () => {
  const { createFullscreenWatch } = require('../core/hub-pet/fullscreen-watch');
  const seen = [];
  const w = createFullscreenWatch({ onSample: (v, rect) => seen.push([v, rect && rect.width]), platform: 'linux' });
  w._handleLine('F win 0 0 1920 1080 0 0 1920 1080');
  w._handleLine('F shell');
  w._handleLine('F shell');
  w._handleLine('F win 0 0 1920 1080 0 0 1920 1080');
  assert.deepEqual(seen.map(x => x[0]), [true, true, true, true], '全屏中按 Alt+Tab：一直算全屏');
  assert.equal(seen[1][1], 1920, '沿用上一次的全屏屏幕');
  w._handleLine('F max 0 0 1920 1080');
  w._handleLine('F shell');
  assert.deepEqual(seen.slice(-2).map(x => x[0]), [false, false], '平时按 Alt+Tab：不躲');
});

test('复审 P1：全屏躲边时拔掉副屏，全屏结束回到现有屏幕上，不回已经没有的屏；忙着时的屏幕变化等忙完补摆', t => {
  const advance = clock(t);
  const P = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
  const S = { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, workArea: { x: 1920, y: 0, width: 2560, height: 1400 }, scaleFactor: 1 };
  let ds = [P, S];
  const home = { x: 3000, y: 500 };
  const r = rig(t, { displays: () => ds, saved: home });
  const at = () => { const b = r.c.getWindow().getBounds(); return { x: b.x, y: b.y }; };
  const onPrimary = p => p.x + 140 < 1920 && p.y + 340 <= 1040 + 6;
  r.dbg({ op: 'override', fullscreen: true });
  advance(500);
  ds = [P];
  r.screen.emit('display-removed');
  advance(1600);
  r.dbg({ op: 'override', fullscreen: false });
  advance(600);
  assert.ok(onPrimary(at()), '全屏结束落在现有屏幕上 ' + JSON.stringify(at()));
  assert.deepEqual(r.c.getSettings().position, home, '存的副屏位置不覆盖');
  // 躲着时插回副屏：1.5 秒到点时还在躲，记成待补；全屏结束回位后补摆回原处
  ds = [P, S];
  r.dbg({ op: 'override', fullscreen: true });
  advance(500);
  r.screen.emit('display-added');
  advance(1600);
  assert.ok(onPrimary(at()) === false || r.state().peeking, '躲着时不挪');
  r.dbg({ op: 'override', fullscreen: false });
  advance(600);
  assert.deepEqual(at(), home, '忙完补摆：副屏插回来回到原处');
});

test('复审 P2-2：换屏后 1.5 秒内切「总在最前」，待执行的重摆照样执行', t => {
  const advance = clock(t);
  const P = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
  const S = { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, workArea: { x: 1920, y: 0, width: 2560, height: 1400 }, scaleFactor: 1 };
  let ds = [P, S];
  const r = rig(t, { displays: () => ds, saved: { x: 3000, y: 500 } });
  ds = [P];
  r.screen.emit('display-removed');
  advance(500);
  r.c._menuAct({ type: 'alwaysTop', value: false });
  r.c._menuAct({ type: 'alwaysTop', value: true });
  advance(1200);
  const b = r.c.getWindow().getBounds();
  assert.ok(b.x + 140 < 1920, '已摆回主屏 ' + JSON.stringify(b));
});

test('复审 P2-3：那句提示被挡住时先不躲——安静档照说；开会时留在外面，散会说完再躲；切回「一直在」作罢', t => {
  const advance = clock(t);
  const r = rig(t, { extra: { now: () => Date.now() } });
  const win = r.c.getWindow();
  const saying = () => { const b = r.state().bubble; return !!(b && /躲起来/.test(b.title)); };
  // 安静档：是对用户点击的当面回应，照说
  r.c.setSettings({ mode: 'quiet' });
  r.c._menuAct({ type: 'showMode', value: true });
  assert.ok(saying(), '安静档也说');
  advance(20000);
  assert.equal(win.isVisible(), false, '说完躲起来');
  r.c.setSettings({ mode: 'gentle', showMode: 'always' });
  advance(500);
  assert.equal(win.isVisible(), true);
  // 开会：说不了，先不躲
  r.dbg({ op: 'override', meeting: true });
  r.c._menuAct({ type: 'showMode', value: true });
  assert.equal(saying(), false, '开会时不说');
  advance(30000);
  assert.equal(win.isVisible(), true, '没说出来之前不躲');
  r.dbg({ op: 'override', meeting: false });
  advance(4500);
  assert.ok(r.sent.some(x => x.channel === 'hub-pet:state' && x.payload.bubble && /躲起来/.test(x.payload.bubble.title) && x.payload.meeting === false), '散会后说出来');
  advance(20000);
  assert.equal(win.isVisible(), false, '说完再躲');
  // 开会时切过去又切回「一直在」：作罢，不留尾巴
  r.c.setSettings({ showMode: 'always' });
  r.dbg({ op: 'override', meeting: true });
  r.c._menuAct({ type: 'showMode', value: true });
  r.c._menuAct({ type: 'showMode', value: false });
  r.dbg({ op: 'override', meeting: false });
  const before = r.sent.length;
  advance(9000);
  assert.equal(r.sent.slice(before).some(x => x.channel === 'hub-pet:state' && x.payload.bubble && /躲起来/.test(x.payload.bubble.title)), false, '切回后不再说');
});

test('复审 P1-1：0–1ms 的两个采样、时钟回拨不算甩；真实控制器横拖后停手 64ms、松手抖 2px，停在原处', t => {
  assert.equal(isThrow([{ t: 100, x: 500, y: 300 }, { t: 100, x: 502, y: 300 }], 100), false, '同一毫秒两个点');
  assert.equal(isThrow([{ t: 100, x: 500, y: 300 }, { t: 101, x: 502, y: 300 }], 101), false, '差 1ms');
  const fast = Array.from({ length: 13 }, (_, i) => ({ t: i * 16, x: 800 + i * 40, y: 300 }));
  assert.equal(isThrow(fast, 192), true, '正常横甩仍算');
  assert.equal(isThrow(fast.concat([{ t: 150, x: 1300, y: 300 }]), 150), false, '时间倒退');
  assert.equal(isThrow(fast, 150), false, '松手时刻早于最后采样');
  const advance = clock(t);
  const r = rig(t);
  const home = r.c.getWindow().getBounds();
  // 先往左上拖到半空，再快速横拖 400 DIP（2500 DIP/s），停手 64ms，松手瞬间抖 2px
  const p = dragPath(r, advance, { x: home.x + 140, y: home.y + 250 }, [[-100, -400, 400], [-400, 0, 160]]);
  advance(64);
  r.dbg({ op: 'cursor', pos: { x: Math.round(p.x) + 2, y: Math.round(p.y) } });
  advance(1);
  r.ipcMain.emit('hub-pet:release', r.pet());
  const rel = r.dbg({ op: 'state' }).lastRelease;
  assert.equal(rel.fling, false, '停稳了再放：不算甩 ' + JSON.stringify(rel));
  advance(800);
  assert.ok(home.y - r.c.getWindow().getBounds().y > 300, '停在半空');
});

test('复审 P1-2：L 形收尾（先横拖、最后往上一提）不算甩；整次拖动往上抬过 120 DIP 后再横甩也不落回底边', t => {
  // 前 128ms 往左 320 DIP，最后 64ms 纯往上 128 DIP
  const L = [];
  for (let i = 0; i <= 8; i++) L.push({ t: i * 16, x: 1000 - i * 40, y: 600 });
  for (let i = 1; i <= 4; i++) L.push({ t: 128 + i * 16, x: 680, y: 600 - i * 32 });
  assert.equal(isThrow(L, L.at(-1).t), false, 'L 形往上收尾');
  const side = Array.from({ length: 13 }, (_, i) => ({ t: i * 16, x: 800 + i * 40, y: 300 }));
  assert.equal(isThrow(side, 192, { from: { x: 300, y: 320 } }), true, '没怎么往上抬：横甩照旧算');
  assert.equal(isThrow(side, 192, { from: { x: 300, y: 700 } }), false, '从底边抬上来 400 DIP 再横甩：不落回去');
  const advance = clock(t);
  const r = rig(t);
  const home = r.c.getWindow().getBounds();
  // 从任务栏往上拖 400 DIP（慢），再横着快速一甩
  dragPath(r, advance, { x: home.x + 140, y: home.y + 250 }, [[0, -400, 800], [-480, 0, 200]]);
  r.ipcMain.emit('hub-pet:release', r.pet());
  assert.equal(r.dbg({ op: 'state' }).lastRelease.fling, false);
  advance(800);
  assert.ok(home.y - r.c.getWindow().getBounds().y > 300, '停在高处');
});

test('复审 P1-3：右键状态行最多两行、悬停看全文，躲边原因不再被省略号裁掉', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.css'), 'utf8');
  const rule = css.split(String.fromCharCode(10)).find(l => l.startsWith('.who span'));
  assert.ok(rule && /-webkit-line-clamp: 2/.test(rule) && !/nowrap/.test(rule), rule);
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  assert.ok(js.includes("$('status').title = s.status || '';"));
  // 离屏实测（m7-out/menu-status.js）：宽 160px，「全屏中先躲着，拖出来就不躲 · 2 条没看」与完整长句都两行放下，scrollHeight＝clientHeight＝34。
});

test('复审 P2 收尾：软件合成只认明确的软件/关闭状态；躲边原因省略即清空；松手动画被全屏打断时落点照样记住', t => {
  const app = v => ({ getGPUFeatureStatus: () => ({ gpu_compositing: v }) });
  assert.equal(softCompositing(app('disabled_off'), 20000, 0), true);
  assert.equal(softCompositing(app('some_future_state'), 20000, 0), false, '不认识的新状态不降级');
  const M = require('../renderer/hub-pet/pet-motion.js');
  const st = M.mergeMainState({ peekWhy: '检测到全屏' }, { peeking: false });
  assert.equal(st.peekWhy, '');
  const script = require('../core/hub-pet/fullscreen-watch').buildScript(1, 3);
  assert.ok(script.includes('StringBuilder 256') && script.includes('$sb, 256'));
  const advance = clock(t);
  const r = rig(t);
  const home = r.c.getWindow().getBounds();
  // 往左上慢拖，松手时还有点速度（滑一小段），滑行途中进全屏
  dragPath(r, advance, { x: home.x + 140, y: home.y + 250 }, [[-300, -300, 600], [-40, 0, 60]]);
  r.ipcMain.emit('hub-pet:release', r.pet());
  const rel = r.dbg({ op: 'state' }).lastRelease;
  assert.ok(rel.steps.length >= 1 && rel.fling === false, JSON.stringify(rel));
  advance(30);
  r.dbg({ op: 'override', fullscreen: true });
  assert.deepEqual(r.c.getSettings().position, rel.final, '落点已记住');
});
