'use strict';
// 桌宠「手感」（2026-12-05）：摸头/戳肚分区、连点彩蛋、Ctrl+滚轮调大小、勾完待办欢呼、静音挂件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const feelUi = require('../renderer/hub-pet/pet-feel');
const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('分区：身体可见轮廓上 1/3 是头，下 2/3 是肚子', () => {
  const geom = { top: 0.1, height: 0.84 };   // 轮廓从 10% 到 94%
  assert.equal(feelUi.zoneAt(0.12, geom), 'head');
  assert.equal(feelUi.zoneAt(0.1 + 0.84 / 3 - 0.01, geom), 'head');
  assert.equal(feelUi.zoneAt(0.1 + 0.84 / 3 + 0.01, geom), 'belly');
  assert.equal(feelUi.zoneAt(0.8, geom), 'belly');
  // 点在轮廓上方的透明处（头饰、耳尖附近）也算头
  assert.equal(feelUi.zoneAt(0.02, geom), 'head');
  // 拿不到轮廓：按整个方框算
  assert.equal(feelUi.zoneAt(0.3, null), 'head');
  assert.equal(feelUi.zoneAt(0.4, null), 'belly');
  assert.equal(feelUi.zoneAt(0.3, { top: NaN, height: 0 }), 'head');
});

test('分区接线：按下时渲染端算好头/肚，主进程把它带回单击反应', () => {
  const pet = read('renderer/hub-pet/pet.js');
  assert.match(pet, /api\.press\(target, target === 'pet' \? zoneOf\(e\.clientY\) : ''\)/);
  assert.match(pet, /m\.zone === 'head'\) headPat\(\); else pokeReact\(\)/);
  assert.match(read('renderer/hub-pet/pet.html'), /<script src="pet-feel\.js"><\/script>\s*<script src="pet\.js">/);
  assert.match(read('renderer/hub-pet/pet-preload.js'), /zone: zone === 'head' \? 'head' : 'belly'/);
  const ctl = read('main/hub-pet-controller.js');
  assert.match(ctl, /handleClick\(d\.target, d\.zone\)/);
  assert.match(ctl, /phase: 'poke', play: true, zone: zone === 'head' \? 'head' : 'belly'/);
});

const feel = require('../core/hub-pet/feel');

test('连点彩蛋：2 秒内第 4 下触发，触发后清零、30 秒内不重复', () => {
  let track = null, fired = [];
  const tap = t => { const r = feel.comboTap(track, t); track = r.track; if (r.fire) fired.push(t); return r.fire; };
  assert.equal(tap(0), false);
  assert.equal(tap(500), false);
  assert.equal(tap(1000), false);
  assert.equal(tap(1500), true);           // 第 4 下，2 秒内
  // 冷却期：再快点 8 下也不触发
  for (let t = 2000; t < 6000; t += 500) assert.equal(tap(t), false);
  // 冷却过了（距上次触发满 30 秒），再连点 4 下才触发
  assert.equal(tap(31600), false);
  assert.equal(tap(31700), false);
  assert.equal(tap(31800), false);
  assert.equal(tap(31900), true);
  assert.deepEqual(fired, [1500, 31900]);
});

test('连点彩蛋：点得慢（4 下跨过 2 秒）不算', () => {
  let track = null;
  const tap = t => { const r = feel.comboTap(track, t); track = r.track; return r.fire; };
  assert.equal(tap(0), false);
  assert.equal(tap(700), false);
  assert.equal(tap(1400), false);
  assert.equal(tap(2100), false);   // 第 1 下已过 2 秒，只剩 3 下在窗口内
  // 700/1400/2100/2200 都在 2 秒内，但最后两下隔 100ms、前面停了 700ms，是一次正经双击（开待办），不算彩蛋（v3 复审 P2-1）
  assert.equal(tap(2200), false);
  assert.equal(tap(2500), true);    // 再快点一下：1400/2100/2200/2500，不再是孤立双击
});

test('连点彩蛋接线：主进程发 dizzy、收掉连点途中双击弹出的待办卡片，渲染端画星星', () => {
  const ctl = read('main/hub-pet-controller.js');
  assert.match(ctl, /const combo = comboTap\(clickCombo, t, \{ doubleMs: DOUBLE_MS \}\)/);
  assert.match(ctl, /send\('hub-pet:motion', \{ phase: 'dizzy' \}\)/);
  assert.match(ctl, /if \(comboCardAt && t - comboCardAt < COMBO_WINDOW_MS\) todoCard\.hide\(\)/);
  assert.match(ctl, /ack: true, ms: 2600 \}\)/);
  const pet = read('renderer/hub-pet/pet.js');
  assert.match(pet, /else if \(m\.phase === 'dizzy'\) dizzy\(\)/);
  assert.match(read('renderer/hub-pet/pet.html'), /<div id="dizzy" hidden><i><\/i><i><\/i><i><\/i><\/div>/);
  assert.match(read('renderer/hub-pet/pet.css'), /#dizzy\.on i \{ opacity: 1; animation: dizzy-orbit \.6s linear 2; \}/);
});

// ---------- 主进程接线（假窗口，和 unit-hub-pet-notice-only 同一套假环境） ----------
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');
const NOON = new Date(2026, 11, 1, 12).getTime();

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-feel-1205-'));
  const sent = [];
  let clock = NOON;
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.visible = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve(); }
    showInactive() { this.visible = true; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    isVisible() { return this.visible; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const handles = {};
  const ipcMain = new EventEmitter(); ipcMain.handle = (ch, fn) => { handles[ch] = fn; }; ipcMain.removeHandler = () => {};
  const mainWin = { webContents: {}, isDestroyed: () => false };
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const bus = new NoticeBus({ now: () => clock });
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => clock, watchFullscreen: false, logger: { warn() {}, info() {} }, debug: true, getMainWindow: () => mainWin,
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, getSessionActivity: () => ({ running: 0 }) });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const win = () => c.getWindow();
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  const motions = () => sent.filter(x => x.channel === 'hub-pet:motion').map(x => x.payload);
  const debug = req => handles['hub-pet:debug']({ sender: mainWin.webContents }, req);
  const fromPet = (channel, payload) => ipcMain.emit(channel, { sender: win().webContents }, payload);
  c.setSettings({ enabled: true });
  win().webContents.emit('did-finish-load');
  return { root, c, bus, win, state, sent, motions, debug, fromPet, advance: ms => { clock += ms; c._evaluate(); } };
}

// 单击/双击按 Date.now() 判断：测试里换成可控的钟，按真实节奏「点」。
function fakeDateNow(t) {
  const real = Date.now;
  let ms = real();
  Date.now = () => ms;
  t.after(() => { Date.now = real; });
  return gap => { ms += gap; };
}

test('主进程：单击把头/肚分区带给渲染端；2 秒内 4 次单击发一次 dizzy 并说一句，冷却期不重复', t => {
  const r = rig(t);
  const wait = fakeDateNow(t);
  r.debug({ op: 'click', target: 'pet', zone: 'head' });
  assert.deepEqual(r.motions().pop(), { phase: 'poke', play: true, zone: 'head' });
  wait(450);
  r.debug({ op: 'click', target: 'bubble' });   // 收掉第一次单击时的玩法提示（常驻气泡会挡住回应句）
  r.sent.length = 0;
  for (let i = 0; i < 3; i++) { wait(450); r.debug({ op: 'click', target: 'pet', zone: 'belly' }); }
  const ms = r.motions();
  assert.equal(ms.filter(m => m.phase === 'dizzy').length, 1, '第 4 次单击晕一次（0/450/900/1350 毫秒，2 秒内）');
  const said = [r.c._speech.current, ...r.c._speech.pending].filter(Boolean);
  assert.ok(said.some(x => x.ack && /晕|金星/.test(x.title)), '说一句回应');
  // 冷却期内再连点不重复
  r.sent.length = 0;
  for (let i = 0; i < 6; i++) { wait(450); r.debug({ op: 'click', target: 'pet' }); }
  assert.equal(r.motions().filter(m => m.phase === 'dizzy').length, 0);
});

test('复审 P2-3：两次双击（开待办、再关）不算连点彩蛋，彩蛋只认单击', t => {
  const r = rig(t);
  const wait = fakeDateNow(t);
  r.debug({ op: 'click', target: 'pet' }); wait(450);
  r.debug({ op: 'click', target: 'bubble' }); wait(450);
  r.sent.length = 0;
  // 双击、停 600ms、再双击：4 下落在 2 秒内，但只有 2 次是单击
  r.debug({ op: 'click', target: 'pet' }); wait(150); r.debug({ op: 'click', target: 'pet' });
  wait(600);
  r.debug({ op: 'click', target: 'pet' }); wait(150); r.debug({ op: 'click', target: 'pet' });
  assert.equal(r.motions().filter(m => m.phase === 'dizzy').length, 0);
});

test('Ctrl+滚轮：每格 ±10%，对齐整十，夹在 60%–160%', () => {
  assert.equal(feelUi.wheelScale(1, -100), 1.1);
  assert.equal(feelUi.wheelScale(1, 100), 0.9);
  assert.equal(feelUi.wheelScale(1.15, -100), 1.3);   // 设置页拖出来的 115%：先加一格再对齐到整十
  assert.equal(feelUi.wheelScale(1.6, -100), 1.6);
  assert.equal(feelUi.wheelScale(0.6, 100), 0.6);
  assert.equal(feelUi.wheelScale(0.65, 100), 0.6);
  assert.equal(feelUi.wheelScale(undefined, -100), 1.1);
  let s = 1;
  for (let i = 0; i < 20; i++) s = feelUi.wheelScale(s, -120);
  assert.equal(s, 1.6);
  for (let i = 0; i < 20; i++) s = feelUi.wheelScale(s, 120);
  assert.equal(s, 0.6);
  assert.equal(feelUi.percent(1.2), '120%');
});

test('Ctrl+滚轮：触控板的小格攒够一格才动，鼠标一格就是一格', () => {
  assert.deepEqual(feelUi.wheelNotches(0, -100), { acc: 0, steps: 1 });    // 鼠标往上一格：放大一档
  assert.deepEqual(feelUi.wheelNotches(0, 120), { acc: 0, steps: -1 });    // 往下一格：缩小一档
  assert.deepEqual(feelUi.wheelNotches(0, -360), { acc: 0, steps: 1 });    // 高分屏一格数值更大，仍只算一格
  let acc = 0, steps = 0;
  for (let i = 0; i < 9; i++) { const r = feelUi.wheelNotches(acc, -12); acc = r.acc; steps += r.steps; }
  assert.equal(steps, 1, '触控板 9 个小数值（合计 108）攒成一格');
  assert.equal(feelUi.wheelNotches(0, 0).steps, 0);
});

test('Ctrl+滚轮接线：实时挪窗口但不写盘，停手后 final 才写盘；只在身上、按着 Ctrl 才处理', t => {
  const r = rig(t);
  const file = path.join(r.root, 'hub-pet.json');
  const onDisk = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).scale; } catch (_) { return undefined; } };
  const before = onDisk();
  const h0 = r.win().getBounds().height;
  r.fromPet('hub-pet:scale', { scale: 1.2, final: false });
  assert.equal(r.c.getSettings().scale, 1.2);
  assert.equal(r.state().scale, 1.2);
  assert.ok(r.win().getBounds().height > h0, '窗口跟着长高');
  assert.equal(onDisk(), before, '滚的过程中不写盘');
  r.fromPet('hub-pet:scale', { scale: 1.2, final: true });
  assert.equal(onDisk(), 1.2, '停手后写盘');
  r.fromPet('hub-pet:scale', { scale: 9, final: true });
  assert.equal(r.c.getSettings().scale, 1.6, '超范围夹到 160%');
  const pet = read('renderer/hub-pet/pet.js');
  assert.match(pet, /if \(!e\.ctrlKey\) return;\s*\n(?:\s*lastPointer = [^\n]*\n)?\s*if \(hitTarget\(e\.clientX, e\.clientY\) !== 'pet' && !wheelActive\(\)\) return;\s*\n\s*e\.preventDefault\(\);/);
  assert.match(pet, /\}, 600\);\s*\n\s*\}, \{ passive: false \}\);/);
});

test('勾完待办：卡片里勾掉一条，桌宠收到 cheer；重开、删除不欢呼', t => {
  const r = rig(t);
  // 待办来源用一个最小的假实现（真实来源是助理的提醒存储）
  const acts = [];
  r.bus.setReminderSource({ notices: () => [], acknowledge: () => [], todos: () => ({ today: [{ id: 't1', title: '下午把周报发出去' }], later: [], done: [] }),
    addTodo: () => true, todoAction: a => { acts.push(a.op); return true; } });
  const items = r.c._todoCard.state().today;
  r.sent.length = 0;
  assert.equal(r.c._todoCard.act({ type: 'done', id: items[0].id }).ok, true);
  assert.equal(r.motions().filter(m => m.phase === 'cheer').length, 1);
  r.sent.length = 0;
  r.c._todoCard.act({ type: 'reopen', id: items[0].id });
  r.c._todoCard.act({ type: 'remove', id: items[0].id });
  assert.equal(r.motions().filter(m => m.phase === 'cheer').length, 0);
  // 渲染端：安静档、低开销、减少动态效果（stillMode）或软件渲染时只跳不撒
  const pet = read('renderer/hub-pet/pet.js');
  assert.match(pet, /hops\.push\(\{ start: now\(\) \+ 30, dur: 340, height: 13, crouch: 100 \}\);\s*\n\s*if \(stillMode\(\) \|\| softGpu\(\)\) return;\s*\n\s*burst\('i', 12,/);
  assert.match(pet, /else if \(m\.phase === 'cheer'\) cheer\(\)/);
});

test('静音挂件文案：按 3 种静音来源写清楚，都没开时不挂', () => {
  const t = new Date(2026, 11, 5, 14, 30).getTime();
  const today = '2026-12-05';
  assert.equal(feel.muteInfo({ mode: 'gentle', quietUntil: 0, silentDate: '' }, t), null);
  assert.equal(feel.muteInfo({ quietUntil: t - 1 }, t), null, '安静一小时已过期');
  assert.equal(feel.muteInfo({ silentDate: '2026-12-04' }, t), null, '昨天的「今天别说话」不算');
  const hour = feel.muteInfo({ quietUntil: new Date(2026, 11, 5, 15, 30).getTime() }, t);
  assert.equal(hour.kind, 'hour');
  assert.match(hour.title, /^安静到 15:30/);
  const silent = feel.muteInfo({ silentDate: today }, t);
  assert.equal(silent.kind, 'today');
  assert.match(silent.title, /^今天别说话/);
  const quiet = feel.muteInfo({ mode: 'quiet' }, t);
  assert.equal(quiet.kind, 'quiet');
  assert.match(quiet.title, /^安静档/);
  const both = feel.muteInfo({ mode: 'quiet', silentDate: today }, t);
  assert.match(both.title, /今天别说话 · 安静档/);
  for (const m of [hour, silent, quiet]) assert.match(m.title, /点我可关掉/);
});

test('静音挂件接线：开了静音 state 带 mute，关掉就不带；渲染端躲边不显示、点它打开右键菜单', t => {
  const r = rig(t);
  assert.equal('mute' in r.state(), false, '平时状态里没有这个键');
  r.c.setSettings({ quietHour: true });
  assert.equal(r.state().mute.kind, 'hour');
  assert.match(r.state().mute.title, /^安静到 \d\d:\d\d/);
  r.c.setSettings({ quietHour: false, silentToday: true });
  assert.equal(r.state().mute.kind, 'today');
  r.c.setSettings({ silentToday: false, mode: 'quiet' });
  assert.equal(r.state().mute.kind, 'quiet');
  r.c.setSettings({ mode: 'gentle' });
  assert.equal('mute' in r.state(), false);
  const pet = read('renderer/hub-pet/pet.js');
  // 2026-12-05 第 4 版：专注中由专注胶囊代替月牙，条件末尾多一项。
  assert.match(pet, /const on = !!\(m && m\.title\) && !state\.peeking && pose !== 'peek' && !\(state\.focus && state\.focus\.until\);/);
  assert.match(pet, /if \(target === 'mute'\) \{ hideQuick\(\);(?: hideLampPop\(true\);)? api\.menu\(\); return; \}/);
  assert.match(read('renderer/hub-pet/pet.html'), /id="mute" class="mute" data-hit="mute" hidden/);
  assert.match(read('renderer/hub-pet/pet.css'), /body\.peeking \.mute \{ display: none; \}/);
});

test('静音挂件：主进程关掉静音后不再带 mute，渲染端合并状态时当场清掉（不沿用旧值）', () => {
  const M = require('../renderer/hub-pet/pet-motion');
  const on = M.mergeMainState({}, { pose: 'idle', mute: { kind: 'hour', title: '安静到 15:30（点我可关掉）' } });
  assert.equal(on.mute.kind, 'hour');
  const off = M.mergeMainState(on, { pose: 'idle' });
  assert.equal(off.mute, null);
  assert.equal(M.mergeMainState(on, { mute: 'x' }).mute, null, '格式不对按没开算');
});

test('复审 P1-2：滚完马上按住鼠标（拖动开始），停手后的 final 仍然写盘；拖动中只拦实时帧', t => {
  const r = rig(t);
  const file = path.join(r.root, 'hub-pet.json');
  const onDisk = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).scale; } catch (_) { return undefined; } };
  r.fromPet('hub-pet:scale', { scale: 1.3, final: false });
  r.debug({ op: 'press', target: 'pet' });            // 停手 600ms 内按下鼠标
  r.fromPet('hub-pet:scale', { scale: 1.4, final: false });
  assert.equal(r.c.getSettings().scale, 1.3, '拖动中的实时帧不处理');
  r.fromPet('hub-pet:scale', { scale: 1.3, final: true });
  assert.equal(onDisk(), 1.3, 'final 照常写盘');
  r.fromPet('hub-pet:release');
});

test('复审 P2-5：静音挂件的到期时刻——安静一小时到点、「今天别说话」过午夜、安静档不自己到期', () => {
  const t = new Date(2026, 11, 5, 14, 30).getTime();
  const until = new Date(2026, 11, 5, 15, 30).getTime();
  const midnight = new Date(2026, 11, 6).getTime();
  assert.equal(feel.muteExpiry({ quietUntil: until }, t), until);
  assert.equal(feel.muteExpiry({ silentDate: '2026-12-05' }, t), midnight);
  assert.equal(feel.muteExpiry({ quietUntil: until, silentDate: '2026-12-05' }, t), until, '取先到的');
  assert.equal(feel.muteExpiry({ mode: 'quiet' }, t), null);
  assert.equal(feel.muteExpiry({ quietUntil: t - 1 }, t), null);
  const ctl = read('main/hub-pet-controller.js');
  assert.match(ctl, /scheduleDeadline\(\);\s*\n\s*scheduleMuteExpiry\(s, t\);/);
});

test('复审 P2-5：安静一小时过了点，下一次重算时挂件撤下', t => {
  const r = rig(t);
  r.c.setSettings({ quietHour: true });
  assert.equal(r.state().mute.kind, 'hour');
  r.advance(3600000 + 1000);
  assert.equal('mute' in r.state(), false);
});

test('复审 P1-1 / P2-4：滚轮手势进行中光标离开身体也接住、窗口不点穿；50ms 合并只发最新值', () => {
  const pet = read('renderer/hub-pet/pet.js');
  assert.match(pet, /if \(hitTarget\(e\.clientX, e\.clientY\) !== 'pet' && !wheelActive\(\)\) return;/);
  // v3 复审 P1-1：只在还按着 Ctrl 时替手势留住窗口；探测不再强留；手势结束先交还点穿
  assert.match(pet, /setHit\(!!hit \|\| \(wheelActive\(\) && e\.ctrlKey\)\)/);
  assert.match(pet, /const v = !!hit;/);
  assert.match(pet, /wheelTarget = null; wheelSent = null; wheelAcc = 0;\s*\n\s*\/\/[^\n]*\n\s*if \(!pressing\) setHit\(false\);\s*\n\s*\}, 600\);/);
  assert.match(pet, /if \(!wheelSendTimer\) wheelSendTimer = setTimeout\(sendWheelScale, 50\);/);
  assert.doesNotMatch(pet, /if \(s !== wheelTarget\) api\.scale\?\.\(s, false\);/, '不再每格直接发');
});

test('v3 复审 P2-1：真实快点（每下 150–350ms）4 下就触发；只有「双击、停一下、再双击」不算', () => {
  const run = gaps => { let track = null, t = 0, fired = false; for (const g of [0, ...gaps]) { t += g; const r = feel.comboTap(track, t, { doubleMs: 400 }); track = r.track; fired = fired || r.fire; } return fired; };
  assert.equal(run([200, 200, 200]), true, '匀速快点 4 下');
  assert.equal(run([150, 350, 250]), true);
  assert.equal(run([300, 300, 300]), true);
  assert.equal(run([150, 600, 150]), false, '双击、停 600ms、再双击：开一次关一次待办');
  assert.equal(run([500, 500, 500]), true, '慢一点的 4 次单击照旧');
  assert.equal(run([700, 700, 700]), false, '跨过 2 秒不算');
  assert.equal(run([900, 150, 600]), false, '先单击一下，再双击、停一下：中间那次是正经双击，不算');
  assert.equal(run([150, 600, 600]), false, '双击开待办后再点两下：不算');
});

test('v3 复审 P2-1：主进程里真实快点 4 下触发一次，并收掉第 2 下双击弹出的待办卡片', t => {
  const r = rig(t);
  const wait = fakeDateNow(t);
  r.debug({ op: 'click', target: 'pet' }); wait(450);
  r.debug({ op: 'click', target: 'bubble' }); wait(450);
  r.sent.length = 0;
  for (let i = 0; i < 4; i++) { r.debug({ op: 'click', target: 'pet' }); wait(200); }
  assert.equal(r.motions().filter(m => m.phase === 'dizzy').length, 1);
});

test('v3 复审 P1-2 / P2：按下前先把滚轮最后的值落盘；静音挂件给会话灯让位、点它收起灯速览；窗口关掉清静音定时器', () => {
  const pet = read('renderer/hub-pet/pet.js');
  assert.ok(/flushWheel\(\);[^\n]*\n\s*pressing = true; stroke\.at = 0;/.test(pet), '按下前先落盘');
  assert.ok(/function flushWheel\(\) \{\s*\n\s*if \(!wheelSaveTimer\) return;[\s\S]{0,200}if \(wheelTarget != null\) api\.scale\?\.\(wheelTarget, true\);/.test(pet));
  assert.ok(pet.includes("if (target === 'mute') { hideQuick(); hideLampPop(true); api.menu(); return; }"));
  // 2026-12-05 第 4 版：月牙和专注胶囊共用这段让位逻辑，宽度改为 FW（月牙 16）。
  assert.ok(pet.includes('left = clampNum(lampBox.left + lampBox.width + 3, visL, visR - FW);'));
  assert.ok(read('main/hub-pet-controller.js').includes('if (muteTimer) clearTimeout(muteTimer); muteTimer = null; muteDue = null; if (focusTimer) clearTimeout(focusTimer); focusTimer = null; focusDue = 0; focusNow = false; });'));   // 2026-12-05 第 4 版：窗口关掉时一并清专注定时器
});
