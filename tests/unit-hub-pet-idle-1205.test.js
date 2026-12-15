'use strict';
// 2026-12-05 G13：锁屏与人走开时更省。
// 锁屏、睡眠：主进程停掉每 100ms 的光标巡视和每 6 秒的置顶复查，渲染端不排帧；解锁后恢复。
// 人走开了（系统 60 秒没键鼠、光标不在桌宠附近）：光标巡视退到 400ms，渲染端待机降到 10 帧/秒；光标一动当场恢复。
// 不能影响：锁屏期间到的提醒解锁后看得到、等你确认的紫灯、拖拽。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const M = require('../renderer/hub-pet/pet-motion');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 5, 12).getTime();
// 出来 6 秒后的自我介绍气泡与本题无关，比较状态时去掉
const noBubble = s => { const { bubble, ...rest } = s; return rest; };

// 开假时钟，并给每个定时器回调计数（按间隔分组），用来数「每分钟主进程定时器触发几次」。
function clock(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOON });
  const fires = new Map();
  const wrap = orig => (fn, ms, ...rest) => orig((...a) => { fires.set(ms, (fires.get(ms) || 0) + 1); return fn(...a); }, ms, ...rest);
  const si = globalThis.setInterval, st = globalThis.setTimeout;
  globalThis.setInterval = wrap(si); globalThis.setTimeout = wrap(st);
  t.after(() => { globalThis.setInterval = si; globalThis.setTimeout = st; });
  const advance = ms => { for (let i = 0; i < ms; i += 10) t.mock.timers.tick(10); };
  // 走 ms 毫秒，返回这段时间里各间隔定时器的触发次数和总数
  const count = ms => { fires.clear(); advance(ms); const by = Object.fromEntries(fires); return { by, total: [...fires.values()].reduce((a, b) => a + b, 0) }; };
  return { advance, count };
}

function rig(t, { act = { running: 0, sessions: [] } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-idle-1205-'));
  const sent = [];
  let moveTops = 0;
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); this.webContents.getOSProcessId = () => 0; }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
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
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const display = { id: 1, bounds: { ...area }, workArea: { ...area }, scaleFactor: 1 };
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getDisplayMatching: () => display, getAllDisplays: () => [display], getCursorScreenPoint: () => ({ x: 0, y: 0 }) });
  const power = new EventEmitter(); power.getSystemIdleTime = () => 0;
  // 系统锁屏状态替身：锁屏事件来时系统报 locked，解锁事件来时报 active；测试也可以直接改 power.sysLocked 模拟「没发事件」
  power.sysLocked = false; power.stateOverride = null; power.getSystemIdleState = () => power.stateOverride || (power.sysLocked ? 'locked' : 'active');
  power.on('lock-screen', () => { power.sysLocked = true; }); power.on('unlock-screen', () => { power.sysLocked = false; });
  const main = { webContents: {}, isDestroyed: () => false, isFocused: () => false };
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: new NoticeBus({ now: () => Date.now() }), dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen, powerMonitor: power, now: () => Date.now(), watchFullscreen: false, logger: { warn() {}, info() {}, log() {} },
    sendToRenderer: (ch, p) => sent.push({ channel: 'main:' + ch, payload: p }), focusPrimaryWindow: () => sent.push({ channel: 'main:focus' }), getSessionActivity: () => act, debug: true, getMainWindow: () => main });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const pet = () => ({ sender: c.getWindow().webContents });
  const dbg = req => handles['hub-pet:debug']({ sender: main.webContents }, req);
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  c.setSettings({ enabled: true, introduced: true, walk: true });   // 2026-12-11 起散步默认关；这里测散步与降频
  const far = { x: 200, y: 200 };   // 离桌宠（右下角）很远
  dbg({ op: 'cursor', pos: far });
  return { c, ipcMain, pet, dbg, state, power, far, sent, moveTops: () => moveTops };
}

test('锁屏：光标巡视和置顶复查停下、状态带 locked；解锁后恢复，状态逐字节回到原样', t => {
  const { advance, count } = clock(t);
  const r = rig(t);
  advance(2000);
  const before = r.state();
  const awake = count(60000);
  r.power.emit('lock-screen');
  assert.deepEqual(r.dbg({ op: 'idle-state' }), { locked: true, away: false, hover: 0, topWatch: false });
  assert.equal(r.state().locked, true, '告诉渲染端：不排帧');
  const locked = count(60000);
  t.diagnostic(`主进程每分钟定时器触发：平时 ${awake.total} 次（100ms 巡视 ${awake.by[100] || 0}），锁屏 ${locked.total} 次（${JSON.stringify(locked.by)}）`);
  assert.ok(awake.by[100] >= 590, '平时 100ms 巡视每分钟约 600 次');
  assert.equal(locked.by[100] || 0, 0, '锁屏时不巡视光标');
  assert.equal(locked.by[6000] || 0, 0, '锁屏时不复查置顶');
  assert.ok(locked.total <= 20, '只剩每 4 秒的提醒巡视：' + locked.total);
  r.power.emit('unlock-screen');
  assert.deepEqual(r.dbg({ op: 'idle-state' }), { locked: false, away: false, hover: 100, topWatch: true });
  advance(2000);
  assert.equal(r.state().locked, undefined);
  assert.deepEqual(noBubble(r.state()), noBubble(before), '解锁后状态与锁屏前逐字节一致');
  // 睡眠、醒来走同一条路
  r.power.emit('suspend');
  assert.equal(r.dbg({ op: 'idle-state' }).hover, 0);
  r.power.emit('resume');
  assert.equal(r.dbg({ op: 'idle-state' }).hover, 100);
});

test('锁屏和睡眠交错：锁屏→睡眠→醒来仍在锁屏界面时不恢复，解锁才恢复；顺序反过来也一样', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  const idle = () => r.dbg({ op: 'idle-state' });
  r.power.emit('lock-screen'); r.power.emit('suspend'); r.power.emit('resume');
  assert.equal(idle().locked, true, '醒来时还在锁屏界面');
  assert.equal(idle().hover, 0);
  advance(4100);
  assert.equal(r.state().locked, true);
  r.power.emit('unlock-screen');
  assert.deepEqual(idle(), { locked: false, away: false, hover: 100, topWatch: true });
  // 睡眠→锁屏→解锁（醒来事件还没到）→醒来
  r.power.emit('suspend'); r.power.emit('lock-screen'); r.power.emit('unlock-screen');
  assert.equal(idle().locked, true, '还在睡');
  r.power.emit('resume');
  assert.equal(idle().locked, false);
  // 重复的事件不出错
  r.power.emit('unlock-screen'); r.power.emit('resume');
  assert.equal(idle().hover, 100);
});

test('漏了解锁事件（远程桌面断开重连、切换用户）：系统不再报锁屏且有人在操作，4 秒巡视内自行恢复', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  const idle = () => r.dbg({ op: 'idle-state' });
  r.power.emit('lock-screen');
  // 锁屏界面上输密码：有键鼠输入，但系统还报锁屏 → 不恢复
  advance(20000);
  assert.equal(idle().locked, true, '锁屏界面上输密码不算解锁');
  r.power.sysLocked = false;
  r.dbg({ op: 'override', idleSec: 3 });
  const tops = r.moveTops();
  advance(4100);
  assert.deepEqual(idle(), { locked: false, away: false, hover: 100, topWatch: true });
  assert.equal(r.state().locked, undefined, '渲染端恢复排帧');
  advance(1600);
  assert.ok(r.moveTops() > tops, '和解锁通知一样 1.5 秒后抬回最前');
  // 睡眠后漏了醒来事件：巡视在跑就说明醒着，一并恢复
  r.power.emit('suspend');
  advance(4100);
  assert.equal(idle().locked, true, '刚睡下 10 秒内不自检');
  advance(10000);   // 过完 10 秒再等一次 4 秒巡视
  assert.equal(idle().locked, false);
});

test('锁屏期间启动（Hub 重启、关掉桌宠再开）或漏了锁屏通知：按系统状态歇着，解锁后照常', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  const idle = () => r.dbg({ op: 'idle-state' });
  r.c.setSettings({ enabled: false });
  r.power.sysLocked = true;
  r.c.setSettings({ enabled: true });
  assert.deepEqual(idle(), { locked: true, away: false, hover: 0, topWatch: false }, '一启动就歇着');
  assert.equal(r.dbg({ op: 'state' }).walkScheduled, false, '锁着屏启动不排散步');
  advance(4100);
  assert.equal(r.state().locked, true);
  r.power.emit('unlock-screen');
  assert.deepEqual(idle(), { locked: false, away: false, hover: 100, topWatch: true });
  // 漏了锁屏通知：下一次 4 秒巡视按系统状态补上
  r.power.sysLocked = true;
  advance(4100);
  assert.equal(idle().locked, true);
  assert.equal(r.state().locked, true);
});

test('系统说不清（unknown）时不当成已解锁：要 5 秒内有人动过键鼠才恢复', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  const idle = () => r.dbg({ op: 'idle-state' });
  r.power.emit('lock-screen');
  r.power.stateOverride = 'unknown';
  r.dbg({ op: 'override', idleSec: 0 });
  advance(9000);
  assert.equal(idle().locked, true, '10 秒内不自检');
  r.dbg({ op: 'override', idleSec: 30 });
  advance(12000);
  assert.equal(idle().locked, true, 'unknown 且没人动：不恢复');
  r.dbg({ op: 'override', idleSec: 4 });
  advance(4100);
  assert.equal(idle().locked, false, '4 秒前动过（落在 4 秒巡视间隔里）：恢复');
});

test('锁屏刚发生、系统状态还没跟上时，10 秒内不自检', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  r.power.emit('lock-screen');
  r.power.sysLocked = false;   // 系统状态滞后
  advance(9000);
  assert.equal(r.dbg({ op: 'idle-state' }).locked, true);
});

test('锁屏 90 秒期间：等你确认的紫灯照常亮，卡片排着不在锁屏上说完，解锁后举起并留满倒计时', t => {
  const { advance } = clock(t);
  const act = { running: 0, sessions: [], waiting: [], known: [{ id: 'w1', title: '等审批的 B', startedAt: 0 }] };
  const r = rig(t, { act });
  advance(1000);
  r.power.emit('lock-screen');
  act.waiting = [{ id: 'w1', title: '等审批的 B' }];
  advance(90000);
  const s = r.state();
  assert.equal(s.locked, true);
  assert.equal(s.waiting, 1, '紫灯');
  assert.ok(s.lamps.some(l => l.id === 'w1' && l.st === 'ask'));
  assert.notEqual(s.bubble && s.bubble.kind, 'session-wait', '锁屏里不举卡（没人看）');
  assert.ok(!r.c._speech.dots.some(i => i.kind === 'session-wait'), '也没收进小圆点');
  r.power.emit('unlock-screen');
  advance(500);
  const u = r.state();
  assert.equal(u.locked, undefined);
  assert.ok(u.bubble && u.bubble.kind === 'session-wait', '解锁后举起：' + JSON.stringify(u.bubble));
  assert.equal(u.waiting, 1);
  advance(5000);
  assert.ok(r.state().bubble && r.state().bubble.kind === 'session-wait', '解锁后照常留几秒，不是一闪就收');
});

test('锁屏前正在说的卡片：锁屏 60 秒不倒数，解锁后接着说完', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(7000);   // 过了 6 秒的自我介绍
  r.c._speech.current = null; r.c._speech.pending = [];
  r.dbg({ op: 'push', notice: { id: 'n1', kind: 'answer', title: '助理答完了' } });
  advance(500);
  assert.equal(r.state().bubble && r.state().bubble.id, 'n1');
  r.power.emit('lock-screen');
  advance(60000);
  r.power.emit('unlock-screen');
  advance(500);
  assert.equal(r.state().bubble && r.state().bubble.id, 'n1', '解锁后还在');
});

test('「只在提醒时出现」：锁屏期间到的提醒不在锁屏上先出来再躲、不标成已看；解锁后出来让人看到', t => {
  const { advance } = clock(t);
  const r = rig(t);
  r.c.setSettings({ showMode: 'notice' });
  advance(30000);
  assert.equal(r.c.getWindow().isVisible(), false, '平时躲着');
  r.power.emit('lock-screen');
  r.dbg({ op: 'push', notice: { id: 'n2', kind: 'answer', title: '助理答完了' } });
  advance(60000);
  assert.equal(r.c.getWindow().isVisible(), false, '锁屏里不出来');
  r.power.emit('unlock-screen');
  advance(500);
  assert.equal(r.c.getWindow().isVisible(), true, '解锁后出来');
  assert.equal(r.state().bubble && r.state().bubble.id, 'n2', '说的是锁屏期间到的那条');
});

test('锁屏时改「总在最前」不会把置顶复查重新开起来；关掉桌宠再开不残留锁屏', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  r.power.emit('lock-screen');
  r.c.setSettings({ alwaysTop: false });
  r.c.setSettings({ alwaysTop: true });
  assert.equal(r.dbg({ op: 'idle-state' }).topWatch, false);
  r.c.setSettings({ enabled: false });
  r.power.sysLocked = false;   // 关掉期间解了锁（解锁通知发生在关着时，没收到）
  r.c.setSettings({ enabled: true });
  assert.deepEqual(r.dbg({ op: 'idle-state' }), { locked: false, away: false, hover: 100, topWatch: true });
});

test('人走开了：60 秒没键鼠、光标在远处时巡视退到 400ms、状态带 away；光标一动最迟 400ms 恢复', t => {
  const { advance, count } = clock(t);
  const r = rig(t);
  advance(2000);
  const before = r.state();
  r.dbg({ op: 'override', idleSec: 30 });
  advance(3000);
  assert.equal(r.dbg({ op: 'idle-state' }).away, false, '30 秒没动不算走开');
  const normal = count(60000);
  r.dbg({ op: 'override', idleSec: 61 });
  advance(1100);   // 平时每秒看一次系统空闲
  assert.deepEqual(r.dbg({ op: 'idle-state' }), { locked: false, away: true, hover: 400, topWatch: true });
  assert.equal(r.state().away, true);
  const away = count(60000);
  t.diagnostic(`主进程每分钟定时器触发：平时 ${normal.total} 次（巡视 ${normal.by[100] || 0}），走开 ${away.total} 次（巡视 ${away.by[400] || 0}）`);
  assert.equal(away.by[100] || 0, 0);
  assert.ok(away.by[400] >= 148 && away.by[400] <= 151, '巡视每分钟约 150 次：' + away.by[400]);
  assert.ok(away.total < normal.total / 3, `${away.total} vs ${normal.total}`);
  // 光标一动（系统空闲时间还没刷新也一样）
  r.dbg({ op: 'cursor', pos: { x: 260, y: 200 } });
  advance(400);
  assert.deepEqual(r.dbg({ op: 'idle-state' }), { locked: false, away: false, hover: 100, topWatch: true });
  r.dbg({ op: 'override', idleSec: 0 });
  advance(200);
  assert.deepEqual(noBubble(r.state()), noBubble(before), '回来后状态与走开前逐字节一致');
});

test('人走开了：只敲键盘（光标不动）也当场恢复；光标停在桌宠旁边不算走开', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(1000);
  r.dbg({ op: 'override', idleSec: 120 });
  advance(1100);
  assert.equal(r.dbg({ op: 'idle-state' }).away, true);
  r.dbg({ op: 'override', idleSec: 0 });   // 敲了一下键盘
  advance(400);
  assert.equal(r.dbg({ op: 'idle-state' }).away, false);
  // 光标停在桌宠身边（离身体中心不到「半宽 + 110」）不动：人可能正看着它，不降
  const b = r.c.getWindow().getBounds();
  r.dbg({ op: 'cursor', pos: { x: b.x + b.width / 2, y: b.y + b.height - 120 } });
  r.dbg({ op: 'override', idleSec: 300 });
  advance(3000);
  assert.equal(r.dbg({ op: 'state' }).near !== '', true, '光标在附近');
  assert.equal(r.dbg({ op: 'idle-state' }).away, false);
});

test('人走开：光标离窗口 300 DIP 内不算；从远处回来点桌宠，半路就恢复 100ms 巡视，到身体上 100ms 内接住', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  const b = r.c.getWindow().getBounds();
  const idle = () => r.dbg({ op: 'idle-state' });
  r.dbg({ op: 'override', idleSec: 300 });
  r.dbg({ op: 'cursor', pos: { x: b.x - 250, y: b.y + 100 } });
  advance(3000);
  assert.equal(idle().away, false, '离窗口 250 DIP：不降');
  r.dbg({ op: 'cursor', pos: { x: b.x - 420, y: b.y + 100 } });
  advance(3000);
  assert.equal(idle().away, true, '离窗口 420 DIP：降');
  // 往回移：400ms 内某一拍看到光标动了，恢复 100ms
  r.dbg({ op: 'cursor', pos: { x: b.x - 380, y: b.y + 120 } });
  advance(400);
  assert.equal(idle().hover, 100);
  const probes = () => r.sent.filter(x => x.channel === 'hub-pet:probe').length;
  const before = probes();
  r.dbg({ op: 'cursor', pos: { x: b.x + b.width / 2, y: b.y + b.height - 80 } });
  advance(100);
  assert.equal(idle().away, false);
  assert.equal(probes(), before + 1, '100ms 内问渲染端「点到身体没有」，接住鼠标');
});

test('按着桌宠时锁屏：当场松开、不当单击，16ms 拖动循环不在锁屏里空转', t => {
  const { advance, count } = clock(t);
  const r = rig(t);
  advance(500);
  const b = r.c.getWindow().getBounds();
  r.dbg({ op: 'cursor', pos: { x: b.x + 140, y: b.y + 250 } });
  r.ipcMain.emit('hub-pet:press', r.pet(), { target: 'pet' });
  advance(700);   // 按住超过 600ms：算抱抱
  r.power.emit('lock-screen');
  assert.equal(r.dbg({ op: 'state' }).drag, null, '拖动已结束');
  assert.equal(r.dbg({ op: 'state' }).moving, false);
  const motions = r.sent.filter(x => x.channel === 'hub-pet:motion').map(x => x.payload);
  assert.ok(motions.some(m => m.phase === 'release' && m.forced === true), '告诉渲染端松手、清掉按住状态');
  const locked = count(130000);
  assert.equal(locked.by[16] || 0, 0, '没有 16ms 拖动循环：' + JSON.stringify(locked.by));
  assert.equal(r.sent.filter(x => x.channel === 'main:focus' || x.channel === 'main:hub-pet:open-assistant').length, 0, '锁屏里没有打开助理或主窗口');
  // 解锁后鼠标抬起的消息迟到：什么都不发生
  r.power.emit('unlock-screen');
  r.ipcMain.emit('hub-pet:release', r.pet(), {});
  advance(500);
  assert.equal(r.sent.filter(x => x.channel === 'main:focus' || x.channel === 'main:hub-pet:open-assistant').length, 0);
});

test('拖着桌宠时锁屏：停在当前位置并存下，不甩不滑', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(500);
  const home = r.c.getWindow().getBounds();
  let p = { x: home.x + 140, y: home.y + 250 };
  r.dbg({ op: 'cursor', pos: p });
  r.ipcMain.emit('hub-pet:press', r.pet(), { target: 'pet' });
  for (let i = 0; i < 20; i++) { p = { x: p.x - 20, y: p.y - 15 }; r.dbg({ op: 'cursor', pos: p }); advance(16); }
  const at = r.c.getWindow().getBounds();
  r.power.emit('lock-screen');
  const saved = r.dbg({ op: 'state' }).savedPosition;
  assert.ok(Math.abs(saved.x - at.x) <= 2 && Math.abs(saved.y - at.y) <= 2, '存下当前位置：' + JSON.stringify({ saved, at }));
  advance(5000);
  const after = r.c.getWindow().getBounds();
  assert.ok(Math.abs(after.x - at.x) <= 2 && Math.abs(after.y - at.y) <= 2, '锁屏后没再挪动');
});

test('人走开（降频中）不出去散步；渲染端只给空闲类姿态降帧，开心、打字、走动照常', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(7000);
  r.c._speech.current = null; r.c._speech.pending = [];   // 去掉自我介绍气泡（说话时本来就不走）
  r.dbg({ op: 'override', idleSec: 90 });   // 60–120 秒：以前还会出去走
  advance(9 * 60000);
  assert.equal(r.dbg({ op: 'idle-state' }).away, true);
  assert.equal(r.dbg({ op: 'state' }).lastWalk && r.dbg({ op: 'state' }).lastWalk.skipped, 'away');
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(pet, /if \(away\(\) && restingPose\(\) && !walking && !lifted && !flying && !pressing\)/);
});

test('锁屏时不出声', () => {
  global.window = global.window || {};
  const Sound = require('../renderer/hub-pet/pet-sound.js');
  const api = Sound.blockReason ? Sound : (global.window.HubPetSound || {});
  assert.equal(api.blockReason('alert', { locked: true, sound: { touch: true, alert: true, volume: 'mid' } }), 'locked');
  assert.equal(api.blockReason('alert', { sound: { touch: true, alert: true, volume: 'mid' } }), '');
});

test('人走开时拖拽照常：按住拖动跟手，松手后回到 100ms 巡视', t => {
  const { advance } = clock(t);
  const r = rig(t);
  advance(1000);
  r.dbg({ op: 'override', idleSec: 120 });
  advance(1100);
  assert.equal(r.dbg({ op: 'idle-state' }).away, true);
  const home = r.c.getWindow().getBounds();
  let p = { x: home.x + 140, y: home.y + 250 };
  r.dbg({ op: 'cursor', pos: p });
  r.dbg({ op: 'override', idleSec: 0 });
  r.ipcMain.emit('hub-pet:press', r.pet(), { target: 'pet' });
  for (let i = 0; i < 25; i++) { p = { x: p.x - 12, y: p.y - 12 }; r.dbg({ op: 'cursor', pos: p }); advance(20); }
  const mid = r.c.getWindow().getBounds();
  assert.ok(home.x - mid.x >= 280 && home.y - mid.y >= 280, '跟手：' + JSON.stringify({ home, mid }));
  advance(300);
  r.ipcMain.emit('hub-pet:release', r.pet(), {});
  advance(2000);
  assert.equal(r.dbg({ op: 'idle-state' }).away, false);
  assert.equal(r.dbg({ op: 'idle-state' }).hover, 100);
});

test('渲染端：走开时空闲类姿态封顶 10 帧/秒、其他姿态不变；locked / away 按本条消息归一化', () => {
  const CALM = { idle: 20, tired: 20, peek: 15, sleep: 12, typing: 30, happy: 30 };
  const base = { calmFps: CALM, t: 0 };
  for (const pose of ['idle', 'tired', 'peek', 'sleep']) assert.equal(M.calmDelay({ ...base, pose, away: true }), 100, pose);
  for (const pose of ['typing', 'happy']) assert.equal(M.calmDelay({ ...base, pose, away: true }), 1000 / 30, pose + ' 不降');
  assert.equal(M.calmDelay({ ...base, pose: 'idle' }), 50, '平时照旧 20 帧/秒');
  assert.equal(M.calmDelay({ ...base, pose: 'idle', soft: true, away: true }), 1000 / 6, '软件档本来就 6 帧/秒，不变快');
  assert.equal(M.calmDelay({ ...base, pose: 'sleep', soft: true, away: true }), null, '静止的仍静止');
  assert.equal(M.calmDelay({ ...base, pose: 'idle', still: true, away: true, nextGestureAt: 3000 }), 3000, '安静档只在下一次小动作醒');
  let s = M.mergeMainState({}, { locked: true, away: true });
  assert.equal(s.locked, true); assert.equal(s.away, true);
  s = M.mergeMainState(s, { pose: 'idle' });
  assert.equal(s.locked, false, '省略＝已解锁'); assert.equal(s.away, false, '省略＝人回来了');
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(pet, /if \(locked\(\) && !lifted && !flying && !pressing\) return;/, '锁屏不排帧，交互收尾除外');
  assert.match(pet, /away: away\(\)/, '空闲帧带上 away');
  assert.match(pet, /m\.phase === 'release'\) \{[^}]*if \(m\.forced\) pressing = false;/, '主进程替用户松手时清掉按住状态');
});

test('锁屏时有卡片过了原倒计时：不排到点重算，定时器不空转（复审 r2f 窄审 P1）', t => {
  const { advance, count } = clock(t);
  const r = rig(t);
  advance(1000);
  r.dbg({ op: 'push', notice: { id: 'n-lock', kind: 'answer', title: '助理答完了' } });
  advance(200);
  r.power.emit('lock-screen');
  advance(30000);   // 卡片原倒计时早已过点
  const { total } = count(60000);
  assert.ok(total <= 30, '锁屏一分钟内定时器触发 ' + total + ' 次');
  r.power.emit('unlock-screen');
  advance(500);
  assert.ok(r.state().bubble && r.state().bubble.id === 'n-lock', '解锁后卡片照常');
});
