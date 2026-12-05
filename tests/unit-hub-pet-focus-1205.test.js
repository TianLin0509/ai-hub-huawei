'use strict';
// 桌宠第 4 版（2026-12-05）：专注 25 分钟、多会话忙碌节奏、摸摸飘「+1」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { speakGate, SpeechQueue } = require('../core/hub-pet/state');
const { focusInfo, focusLabel, focusDueFresh, FOCUS_MS } = require('../core/hub-pet/feel');
const { createHubPetController } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 5, 12).getTime();

function rig(t, { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-focus-')), clock = { t: NOON }, cleanup = true, opts = {} } = {}) {
  const sent = [];
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve(); }
    showInactive() {}
    focus() {}
    hide() {}
    show() {}
    isVisible() { return true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const ipcMain = new EventEmitter(); ipcMain.handle = () => {}; ipcMain.removeHandler = () => {};
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const bus = new EventEmitter();
  bus.reminders = () => [];
  bus.acknowledgeReminders = ids => ids;
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => clock.t, watchFullscreen: false, logger: { warn() {}, info() {} },
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, ...opts });
  t.after(() => { c.dispose(); if (cleanup) fs.rmSync(root, { recursive: true, force: true }); });
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  const motions = () => sent.filter(x => x.channel === 'hub-pet:motion').map(x => x.payload);
  const click = (target, zone) => { const ev = { sender: c.getWindow().webContents }; ipcMain.emit('hub-pet:press', ev, { target, zone }); ipcMain.emit('hub-pet:release', ev); };
  return { c, bus, sent, state, motions, clock, root, click };
}

// ---------- 专注 25 分钟 ----------
test('门禁：专注中闲聊和普通通知不开口（只进小圆点）；等你确认、到点提醒、对点击的回应照常', () => {
  const s = { mode: 'gentle', focusUntil: NOON + 60000 };
  const g = item => speakGate(s, { now: NOON }, [], item);
  assert.equal(g({ kind: 'chatter' }).reason, 'focus');
  assert.equal(g({ kind: 'session', notify: true }).reason, 'focus');
  assert.equal(g({ kind: 'bridge', notify: true }).reason, 'focus');
  assert.equal(g({ kind: 'session-wait', notify: true }).ok, true);
  assert.equal(g({ kind: 'hub-reminder', notify: true }).ok, true);
  assert.equal(g({ kind: 'reminder', sticky: true }).ok, true);
  assert.equal(g({ kind: 'chatter', ack: true }).ok, true);
  assert.equal(speakGate({ mode: 'gentle', focusUntil: NOON - 1 }, { now: NOON }, [], { kind: 'chatter' }).ok, true, '到点后不再拦');
  // 正在说的普通话遇到专注是硬门禁，当场收起
  const q = new SpeechQueue({ now: () => NOON });
  q.push({ id: 'c1', kind: 'brief', title: '简报' }); q.tick(() => ({ ok: true }));
  q.tick((spoken, item) => speakGate(s, { now: NOON }, spoken, item));
  assert.equal(q.current, null);
});

test('胶囊与菜单文案：剩余分钟向上取整，悬停写「专注到 HH:MM」', () => {
  assert.equal(focusInfo({ focusUntil: 0 }, NOON), null);
  const f = focusInfo({ focusUntil: NOON + 18 * 60000 + 20000 }, NOON);
  assert.equal(f.left, 19);
  assert.match(f.title, /^专注到 12:18/);
  assert.equal(focusLabel({ focusUntil: 0 }, NOON), '专注 25 分钟');
  assert.equal(focusLabel({ focusUntil: NOON + 25 * 60000 }, NOON), '结束专注（剩 25 分）');
  assert.equal(focusDueFresh(NOON, NOON + 5 * 60000), true);
  assert.equal(focusDueFresh(NOON, NOON + 30 * 60000), false, '过点太久不提醒');
});

test('菜单开专注：普通通知进小圆点、到点提醒照说；到点小跳撒花并冒一句带「再来一轮 / 好的」', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c._menuAct({ type: 'focus', value: true });
  assert.equal(r.c.getSettings().focusUntil, NOON + FOCUS_MS);
  assert.equal(r.state().focus.left, 25);
  assert.equal(r.state().hush, true, '专注中不冒快捷钮');
  assert.equal(r.c._menuState().focusText, '结束专注（剩 25 分）');
  r.c.notify({ sessionId: 's1', title: '会话答完了', completedAt: NOON });
  assert.equal(r.state().bubble, null);
  assert.equal(r.state().dots, 1, '普通通知只进小圆点');
  r.bus.emit('notice', { id: 'rem-1', kind: 'reminder', title: '三点开会', sticky: true });
  assert.equal(r.state().bubble.id, 'rem-1', '到点提醒照常说');
  r.c._speech.takeCurrent();
  r.clock.t = NOON + FOCUS_MS;
  t.mock.timers.tick(FOCUS_MS + 100);
  const b = r.state().bubble;
  assert.equal(b.title, '专注 25 分钟完成，起来活动一下吧');
  assert.deepEqual(b.chips.map(c => c.label), ['再来一轮', '好的']);
  assert.ok(r.motions().some(m => m.phase === 'cheer'), '小跳撒花');
  assert.equal(r.c.getSettings().focusUntil, 0);
  assert.equal(r.state().focus, undefined);
  r.c._reply(b.id, 'again');
  assert.equal(r.c.getSettings().focusUntil, r.clock.t + FOCUS_MS, '再来一轮');
});

test('手动结束专注不撒花不提醒', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c._menuAct({ type: 'focus', value: true });
  r.c._menuAct({ type: 'focus', value: false });
  assert.equal(r.c.getSettings().focusUntil, 0);
  r.clock.t = NOON + FOCUS_MS; t.mock.timers.tick(FOCUS_MS + 100);
  assert.ok(!r.motions().some(m => m.phase === 'cheer'));
  assert.equal(r.c._menuState().focusText, '专注 25 分钟');
});

test('重启 Hub：没到点的剩余时间照算；Hub 关着期间过期的悄悄清掉、不补提醒', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-focus-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clock = { t: NOON };
  const a = rig(t, { root, clock, cleanup: false });
  a.c.setSettings({ enabled: true });
  a.c._menuAct({ type: 'focus', value: true });
  a.c.dispose();
  clock.t = NOON + 10 * 60000;
  const b = rig(t, { root, clock, cleanup: false });
  b.c.start();
  assert.equal(b.state().focus.left, 15, '重启后还剩 15 分钟');
  b.c.dispose();
  clock.t = NOON + 60 * 60000;
  const c = rig(t, { root, clock, cleanup: false });
  c.c.start();
  assert.equal(c.c.getSettings().focusUntil, 0);
  assert.equal(c.state().focus, undefined);
  assert.ok(!c.motions().some(m => m.phase === 'cheer'));
  assert.ok(!(c.state().bubble && /专注/.test(c.state().bubble.title || '')));
});

// ---------- 多会话忙碌节奏 ----------
test('节奏：在跑的会话 ≥3 个时敲键盘每帧 75ms，少于 3 个 110ms；安静档 / 低开销 / 减少动态效果（still）、软件渲染时不变', () => {
  const M = require('../renderer/hub-pet/pet-motion');
  assert.equal(M.BUSY_SESSIONS, 3);
  assert.equal(M.typingFrameMs({ running: 2 }), 110);
  assert.equal(M.typingFrameMs({ running: 3 }), 75);
  assert.equal(M.typingFrameMs({ running: 8 }), 75);
  assert.equal(M.typingFrameMs({ running: 5, still: true }), 110);
  assert.equal(M.typingFrameMs({ running: 5, soft: true }), 110);
  assert.equal(M.typingFrameMs({}), 110);
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(pet, /M\.typingFrameMs\(\{ running: state\.running, still: stillMode\(\), soft: softGpu\(\) \}\)/);
  assert.match(pet, /M\.pingPong\(frames, tempo\)/);
  assert.match(pet, /visual\.spec\.tempo !== typingTempo\(\)\) show\(\{ \.\.\.baseSpec\('typing'\), restart: true \}/, '会话数跨过 3 个时当场换节奏');
});

// ---------- 摸摸飘「+1」 ----------
test('+1：个人页在时，摸摸和摸头真的记上亲密度才飘；个人页没启动、3 秒内重复、抱抱都不飘', t => {
  let profile = { level: 3 };
  let notes = 0;
  const r = rig(t, { opts: { getProfile: () => profile, onPetted: () => { notes++; } } });
  r.c.setSettings({ enabled: true });
  const plus = () => r.motions().filter(m => m.plus === true || m.phase === 'plus').length;
  r.c.petted();
  assert.equal(notes, 1);
  assert.equal(r.motions().at(-1).plus, true, '摸摸成功：带 +1');
  r.c.petted();
  assert.equal(plus(), 1, '3 秒内重复不记、不飘');
  r.clock.t += 5000;
  r.c.petted(null);
  assert.equal(plus(), 1, '抱抱（motion=null）不飘');
  r.clock.t += 5000;
  profile = null;
  r.c.petted();
  assert.equal(plus(), 1, '个人页没启动不飘');
  assert.equal(r.motions().at(-1).phase, 'petted', '爱心照冒');
});

test('+1：摸头记一次亲密度并飘「+1」（phase plus）；渲染端减少动态效果时不飘', t => {
  let notes = 0;
  const r = rig(t, { opts: { getProfile: () => ({ level: 2 }), onPetted: () => { notes++; } } });
  r.c.setSettings({ enabled: true });
  r.click('pet', 'head');
  assert.equal(notes, 1, '摸头记一次亲密度');
  assert.ok(r.motions().some(m => m.phase === 'plus'), '飘 +1');
  r.click('pet', 'belly');
  assert.equal(notes, 1, '戳肚子不算摸');
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  const ctl = fs.readFileSync(path.join(__dirname, '../main/hub-pet-controller.js'), 'utf8');
  assert.match(ctl, /if \(zone === 'head'\) petted\(null, \{ plus: true \}\);/);
  assert.match(pet, /function plusOne\(head\) \{\n?\r?\n?\s*if \(reducedMotion\.matches/);
  assert.match(pet, /else if \(m\.phase === 'plus'\) plusOne\(true\);/);
  assert.match(pet, /if \(m\.plus === true\) plusOne\(false\);/);
});

// ---------- 第 4 版复审修复 ----------
test('v4 P2-1 Hub 关着时刚过点（10 分钟内）：重启后补提醒一次；P2-2 静音时到点不撒花、只推那句话', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-focus-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clock = { t: NOON };
  const a = rig(t, { root, clock, cleanup: false });
  a.c.setSettings({ enabled: true });
  a.c._menuAct({ type: 'focus', value: true });
  a.c.dispose();
  clock.t = NOON + FOCUS_MS + 3 * 60000;   // 过点 3 分钟才重新打开 Hub
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const b = rig(t, { root, clock, cleanup: false });
  b.c.start();
  t.mock.timers.tick(200);
  assert.equal(b.c.getSettings().focusUntil, 0);
  const said = b.sent.filter(x => x.channel === 'hub-pet:state' && x.payload.bubble && /专注 25 分钟完成/.test(x.payload.bubble.title));
  assert.ok(said.length >= 1, '补提醒');
  assert.equal(new Set(said.map(x => x.payload.bubble.id)).size, 1, '只提醒一次');
  assert.ok(b.motions().some(m => m.phase === 'cheer'));
  b.c.dispose();

  // 静音（安静一小时）时到点：不撒花，那句话仍推进队列（门禁决定只进小圆点还是被丢掉）
  clock.t = NOON + 2 * 3600000;
  const c = rig(t, { root, clock, cleanup: false });
  c.c.start();
  c.c._menuAct({ type: 'focus', value: true });
  c.c._menuAct({ type: 'quietHour', value: true });
  clock.t += FOCUS_MS;
  t.mock.timers.tick(FOCUS_MS + 100);
  t.mock.timers.tick(100);   // 到点那一刻的巡视会改排「50ms 后收尾」
  assert.equal(c.c.getSettings().focusUntil, 0);
  assert.ok(!c.motions().some(m => m.phase === 'cheer'), '静音时不撒花');
});

// ---------- 第 4 版 Antigravity 复审修复 ----------
test('v4 P1-1 睡眠唤醒：定时器被冻住、醒来时已过点几分钟，唤醒（resume）或下一次巡视马上补提醒，不等到被判过期', t => {
  const pm = new EventEmitter(); pm.getSystemIdleTime = () => 0;
  const r = rig(t, { opts: { powerMonitor: pm } });
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c._menuAct({ type: 'focus', value: true });
  t.mock.timers.tick(5 * 60000);                     // 醒着走了 5 分钟
  r.clock.t = NOON + FOCUS_MS + 4 * 60000;           // 睡了一觉：墙钟已过点 4 分钟，旧定时器还剩 20 分钟
  pm.emit('resume');
  t.mock.timers.tick(100);
  assert.equal(r.c.getSettings().focusUntil, 0);
  assert.ok(r.sent.some(x => x.channel === 'hub-pet:state' && x.payload.bubble && /专注 25 分钟完成/.test(x.payload.bubble.title)), '醒来就提醒');
  const n = r.motions().filter(m => m.phase === 'cheer').length;
  t.mock.timers.tick(30 * 60000);
  r.c._evaluate();
  assert.equal(r.motions().filter(m => m.phase === 'cheer').length, n, '旧定时器不会再提醒一次');
});

test('v4 P1-2 全屏时专注到点不撒花（门禁不让说就不演）', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c._menuAct({ type: 'focus', value: true });
  r.c._top.setScreenFull(true);
  r.clock.t = NOON + FOCUS_MS;
  t.mock.timers.tick(FOCUS_MS + 100);
  assert.equal(r.c.getSettings().focusUntil, 0);
  assert.ok(!r.motions().some(m => m.phase === 'cheer'));
});

test('v4 P2-1 渲染端：专注胶囊单独落位，避让灯条和等级角标，放不下缩成「专注」或抬高一层', () => {
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(pet, /if \(!focusEl\.hidden\) placeFocus\(\{ side, body, visL, visR, lampBox \}\);/);
  assert.match(pet, /if \(!lvEl\.hidden\) \{ const r = lvEl\.getBoundingClientRect\(\);/);
  assert.match(pet, /for \(const b of \[9, 30\]\) for \(const text of \[focusEl\.dataset\.full \|\| focusLeftEl\.textContent, '专注'\]\)/, '先保脚边一层（全称、缩写），最后才抬高');
});
