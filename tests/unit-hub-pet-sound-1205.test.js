'use strict';
// 桌宠轻音效（内源 #162，2026-12-05）：默认关；安静 / 开会 / 全屏 / 专注 / 低开销 / 窗口不可见时不响；
// 同种音 400ms 冷却、一下动作只响一声、提醒音同一张卡片一次且全局隔 5 秒；设置持久化与白名单；右键菜单开关；设置页两个开关和音量。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const S = require('../renderer/hub-pet/pet-sound');
const settingsMod = require('../core/hub-pet/settings');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');

const ON = { touch: true, alert: true, volume: 'mid' };

// ---------- 纯函数：能不能响 ----------
test('默认关：状态里没有 sound 就一律不响', () => {
  assert.equal(S.blockReason('poke', {}), 'off');
  assert.equal(S.blockReason('alert', { pose: 'idle' }), 'off');
  assert.equal(S.blockReason('poke', { sound: { touch: false, alert: true } }), 'off', '只开提醒音时摸它不响');
  assert.equal(S.blockReason('alert', { sound: { touch: true, alert: false } }), 'off', '只开摸它音时提醒不响');
  assert.equal(S.blockReason('poke', { sound: ON }), '');
  assert.equal(S.blockReason('alert', { sound: ON }), '');
  assert.equal(S.blockReason('nope', { sound: ON }), 'unknown');
});

test('自动静音：安静档、临时安静/今天静音（hush）、专注、开会、全屏躲边、低开销、窗口不可见', () => {
  const cases = [
    [{ mode: 'quiet' }, {}, 'quiet'],
    [{ hush: true }, {}, 'quiet'],
    [{ focus: { left: 20 } }, {}, 'focus'],
    [{ meeting: true }, {}, 'meeting'],
    [{ peeking: true }, {}, 'fullscreen'],
    [{ lowPower: true }, {}, 'low-power'],
    [{}, { hidden: true }, 'hidden'],
  ];
  for (const [extra, opts, why] of cases) {
    assert.equal(S.blockReason('poke', { sound: ON, ...extra }, opts), why, JSON.stringify(extra));
    assert.equal(S.blockReason('alert', { sound: ON, ...extra }, opts), why, '提醒音同样静音 ' + JSON.stringify(extra));
  }
});

test('音色：摸它的音都在 40–150ms，各种动作的起始音高不同；提醒音是两个低音', () => {
  const touch = Object.entries(S.VOICES).filter(([, v]) => v.touch);
  assert.deepEqual(touch.map(([k]) => k).sort(), ['cheer', 'combo', 'pat', 'pet', 'plus', 'poke']);
  for (const [k, v] of touch) {
    const ms = v.notes.reduce((a, n) => a + n.ms, 0);
    assert.ok(ms >= 40 && ms <= 150, k + ' 时长 ' + ms);
  }
  const firstF = touch.map(([, v]) => v.notes[0].f);
  assert.equal(new Set(firstF).size, firstF.length, '起始音高互不相同');
  const alert = S.VOICES.alert.notes;
  assert.equal(alert.length, 2);
  assert.ok(alert.every(n => n.f < 500), '低音');
  assert.equal(S.volumeOf('mid'), 0.35, '默认 35%');
  assert.equal(S.volumeOf('bogus'), 0.35);
  assert.ok(S.volumeOf('low') < S.volumeOf('mid') && S.volumeOf('mid') < S.volumeOf('high'));
});

// ---------- 冷却 ----------
test('冷却：同种音 400ms 内只响一次；不同的摸它音 80ms 内只响第一声', () => {
  const g = S.createGate();
  assert.equal(g.allow('poke', 1000), true);
  assert.equal(g.allow('poke', 1200), false);
  assert.equal(g.allow('poke', 1399), false);
  assert.equal(g.allow('poke', 1400), true);
  assert.equal(g.allow('plus', 1450), false, '摸头紧跟的 +1 不叠一声');
  assert.equal(g.allow('plus', 1500), true);
  assert.equal(g.allow('pat', 2000), true);
});

test('冷却：提醒音同一张卡片只响一次，全局至少隔 5 秒；同一会话下一次等确认（新卡片）照样响', () => {
  const g = S.createGate();
  assert.equal(g.allow('poke', 0), true);
  assert.equal(g.allow('alert', 10, 'wait:s1:100'), true, '摸它音不挡提醒音');
  assert.equal(g.allow('alert', 6000, 'wait:s1:100'), false, '同一张卡片不再响');
  assert.equal(g.allow('alert', 3000, 'wait:s2:200'), false, '全局 5 秒内不响');
  assert.equal(g.allow('alert', 5010, 'wait:s2:200'), true);
  assert.equal(g.allow('alert', 60000, 'wait:s1:59000'), true, '同一个长会话第二次等确认（新卡片 id）照样响');
  assert.equal(g.allow('poke', 5020), true, '提醒音不挡摸它音');
});

// ---------- 播放器 ----------
function fakeAudio() {
  const made = [];
  class Param { constructor() { this.calls = []; } setValueAtTime(v, t) { this.calls.push(['set', v, t]); } exponentialRampToValueAtTime(v, t) { this.calls.push(['exp', v, t]); } }
  class Ctx {
    constructor() { this.state = 'running'; this.currentTime = 1; this.destination = {}; this.oscs = []; this.gains = []; made.push(this); }
    createOscillator() { const o = { frequency: new Param(), connect() {}, start(t) { o.startAt = t; }, stop(t) { o.stopAt = t; } }; this.oscs.push(o); return o; }
    createGain() { const g = { gain: new Param(), connect() {} }; this.gains.push(g); return g; }
    suspend() { this.state = 'suspended'; return Promise.resolve(); }
    resume() { this.state = 'running'; return Promise.resolve(); }
  }
  return { Ctx, made };
}

test('播放器：关着时不建 AudioContext；第一次真要响才建，只建一次；音量按档位、峰值很轻', () => {
  const { Ctx, made } = fakeAudio();
  let state = {}, t = 0, hidden = false;
  const p = S.createPlayer({ getState: () => state, isHidden: () => hidden, now: () => t, AudioCtx: Ctx });
  assert.equal(p.play('poke'), 'off');
  assert.equal(made.length, 0, '默认关：从不创建音频');
  state = { sound: { touch: true, alert: false, volume: 'high' }, meeting: true };
  assert.equal(p.play('poke'), 'meeting');
  assert.equal(made.length, 0);
  state = { sound: { touch: true, alert: false, volume: 'high' } };
  assert.equal(p.play('poke'), '');
  assert.equal(made.length, 1);
  const peak = made[0].gains[0].gain.calls.find(c => c[0] === 'exp')[1];
  assert.ok(Math.abs(peak - 0.6 * S.PEAK) < 1e-9, '响档峰值 ' + peak);
  assert.ok(peak <= 0.25);
  t = 100; assert.equal(p.play('poke'), 'cooldown');
  t = 500; assert.equal(p.play('cheer'), '');
  assert.equal(made.length, 1, '复用同一个 AudioContext');
  assert.equal(made[0].oscs.length, 3, '勾待办两个音');
  hidden = true; t = 2000;
  assert.equal(p.play('pat'), 'hidden');
});

test('播放器：窗口隐藏时挂起，下次真要响时恢复', async () => {
  const { Ctx, made } = fakeAudio();
  const p = S.createPlayer({ getState: () => ({ sound: ON }), now: () => 0, AudioCtx: Ctx });
  p.suspend();   // 还没建：什么都不做
  assert.equal(p.hasContext(), false);
  p.play('alert', { cardId: 'x' });
  p.suspend();
  assert.equal(made[0].state, 'suspended');
  const p2 = S.createPlayer({ getState: () => ({ sound: ON }), now: () => 0, AudioCtx: class extends Ctx { constructor() { super(); this.state = 'suspended'; } } });
  p2.play('poke');
  await Promise.resolve();
  assert.equal(made[1].state, 'running');
});

// ---------- 设置持久化与白名单 ----------
test('设置：三个字段默认关 / 中，只认合法值', () => {
  const d = settingsMod.defaults();
  assert.equal(d.soundTouch, false);
  assert.equal(d.soundAlert, false);
  assert.equal(d.soundVolume, 'mid');
  const n = settingsMod.normalize({ soundTouch: 'yes', soundAlert: 1, soundVolume: 'max' }, d);
  assert.equal(n.soundTouch, false); assert.equal(n.soundAlert, false); assert.equal(n.soundVolume, 'mid');
  const m = settingsMod.normalize({ soundTouch: true, soundAlert: true, soundVolume: 'low' }, d);
  assert.equal(m.soundTouch, true); assert.equal(m.soundAlert, true); assert.equal(m.soundVolume, 'low');
});

class FakeWindow extends EventEmitter {
  constructor(opts) {
    super(); this.opts = opts; this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height }; this.destroyed = false; this.visible = false;
    this.webContents = new EventEmitter(); this.sent = []; this.webContents.send = (channel, payload) => this.sent.push({ channel, payload });
  }
  isDestroyed() { return this.destroyed; }
  getBounds() { return this.bounds; }
  setBounds(b) { this.bounds = { ...b }; }
  setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
  setIgnoreMouseEvents() {} setMenuBarVisibility() {} setAlwaysOnTop() {} moveTop() {}
  isAlwaysOnTop() { return true; }
  loadFile() { return Promise.resolve(); }
  show() { this.visible = true; } showInactive() { this.visible = true; this.emit('show'); } hide() { this.visible = false; }
  focus() {} isVisible() { return this.visible; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}
function fakeIpc() { const ipc = new EventEmitter(); ipc.handle = () => {}; ipc.removeHandler = () => {}; return ipc; }

function setup(t, saved = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-sound-'));
  fs.writeFileSync(path.join(dataDir, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, ...saved }));
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) });
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleTime: () => 0 });
  const make = () => createHubPetController({ BrowserWindow: FakeWindow, ipcMain: fakeIpc(), noticeBus: new NoticeBus(), dataDir,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'), preloadPath: 'fixture-preload.js',
    screen, powerMonitor, now: () => Date.now(), watchFullscreen: false, logger: { warn() {} }, sendToRenderer() {} });
  const c = make();
  c.start();
  const win = c.getWindow();
  win.showInactive();
  t.after(() => { c.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const lastState = () => { const s = win.sent.filter(m => m.channel === 'hub-pet:state').pop(); return s && s.payload; };
  return { c, win, dataDir, make, lastState };
}

test('状态下发：默认不带 sound 键（状态逐字节不变）；开了才带开关和音量', t => {
  const { c, lastState } = setup(t);
  c._evaluate();
  assert.equal('sound' in lastState(), false);
  c.setSettings({ soundTouch: true });
  assert.deepEqual(lastState().sound, { touch: true, alert: false, volume: 'mid' });
  c.setSettings({ soundAlert: true, soundVolume: 'low' });
  assert.deepEqual(lastState().sound, { touch: true, alert: true, volume: 'low' });
  c.setSettings({ soundTouch: false, soundAlert: false });
  assert.equal('sound' in lastState(), false);
});

test('白名单与持久化：非法值不收，合法值写进 hub-pet.json，重开后还在', t => {
  const { c, dataDir } = setup(t);
  c.setSettings({ soundTouch: 'on', soundAlert: 1, soundVolume: 'loud', soundEvil: true });
  let s = c.getSettings();
  assert.equal(s.soundTouch, false); assert.equal(s.soundAlert, false); assert.equal(s.soundVolume, 'mid');
  assert.equal('soundEvil' in s, false);
  c.setSettings({ soundTouch: true, soundAlert: true, soundVolume: 'high' });
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub-pet.json'), 'utf8'));
  assert.equal(disk.soundTouch, true); assert.equal(disk.soundAlert, true); assert.equal(disk.soundVolume, 'high');
  s = settingsMod.createSettingsStore({ dataDir, logger: { warn() {} } }).get();
  assert.equal(s.soundTouch, true); assert.equal(s.soundVolume, 'high');
});

test('右键菜单：带「摸它时有声音」状态，点一下切换并写盘', t => {
  const { c, dataDir, lastState } = setup(t);
  assert.equal(c._menuState().soundTouch, false);
  c._menuAct({ type: 'soundTouch', value: true });
  assert.equal(c._menuState().soundTouch, true);
  assert.equal(c.getSettings().soundTouch, true);
  assert.equal(lastState().sound.touch, true, '桌宠马上拿到开关');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'hub-pet.json'), 'utf8')).soundTouch, true);
  c._menuAct({ type: 'soundTouch', value: false });
  assert.equal(c._menuState().soundTouch, false);
});

test('右键菜单结构：有「摸它时有声音」开关并接到 soundTouch；桌宠页先加载音效模块', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.html'), 'utf8');
  assert.match(html, /id="sound-touch"[^>]*role="menuitemcheckbox"[\s\S]*?摸它时有声音/);
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  assert.match(js, /\$\('sound-touch'\)\.addEventListener\('click', \(\) => api\.act\(\{ type: 'soundTouch'/);
  assert.match(js, /\$\('sound-touch'\)\.classList\.toggle\('on', s\.soundTouch === true\)/);
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.html'), 'utf8');
  assert.ok(pet.indexOf('pet-sound.js') > 0 && pet.indexOf('pet-sound.js') < pet.indexOf('src="pet.js"'));
  // 音效挂在摸头 / 戳肚 / 摸摸 / +1 / 连点 / 勾待办 / 等你确认卡片上
  const pj = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  const motionSound = eval('(' + pj.match(/const motionSound = (m => [\s\S]*?: '')\);/)[1] + ')' + ')');
  assert.equal(motionSound({ phase: 'poke', play: true, zone: 'head' }), 'pat');
  assert.equal(motionSound({ phase: 'poke', play: true, zone: 'belly' }), 'poke');
  assert.equal(motionSound({ phase: 'poke' }), '', '单击打开、连点前那一下不响');
  assert.equal(motionSound({ phase: 'petted' }), 'pet');
  assert.equal(motionSound({ phase: 'petted', plus: true }), 'plus');
  assert.equal(motionSound({ phase: 'plus' }), 'plus');
  assert.equal(motionSound({ phase: 'dizzy' }), 'combo');
  assert.equal(motionSound({ phase: 'cheer' }), 'cheer');
  assert.equal(motionSound({ phase: 'lift' }), '');
  assert.ok(pj.includes('if (k) beep(k);'));
  assert.ok(pj.includes("if (b.kind === 'session-wait') beep('alert', { cardId: b.id });"));
});

test('设置页：两个开关默认不勾、音量默认「中」；点音量档位保存', async () => {
  const { mountPetSettingsTab } = require('../renderer/hub-pet/pet-settings-tab');
  const listeners = {}, writes = [];
  const container = { innerHTML: '', classList: { add() {} }, isConnected: true, addEventListener: (k, f) => { listeners[k] = f; }, querySelector: () => null };
  const data = { available: true, settings: { ...settingsMod.defaults(), enabled: true }, roles: [], modes: [] };
  const ipc = { on() {}, invoke: async (channel, patch) => { if (channel === 'hub-pet:set-settings') { writes.push(patch); return data; } return channel === 'hub-pet:get-settings' ? data : { roles: [], state: {} }; } };
  mountPetSettingsTab(container, { ipcRenderer: ipc, window: {}, document: {} });
  await new Promise(r => setTimeout(r, 5));
  const h = container.innerHTML;
  assert.match(h, /摸它时有声音/);
  assert.match(h, /等你确认时响一声/);
  assert.match(h, /data-pet="soundTouch">/, '默认不勾');
  assert.match(h, /data-pet="soundAlert">/, '默认不勾');
  assert.match(h, /aria-checked="true" data-pet="soundVolume" data-id="mid" class="on">中</);
  const btn = { dataset: { pet: 'soundVolume', id: 'low' }, disabled: false };
  listeners.click({ target: { closest: s => (s === '[data-pet]' ? btn : null) } });
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(writes, [{ soundVolume: 'low' }]);
});

test('复审 P0：开 → 关 → 摸，经过 mergeMainState 后不再响（省略 sound ＝ 都关）', () => {
  const M = require('../renderer/hub-pet/pet-motion');
  const { Ctx, made } = fakeAudio();
  let state = {}, t = 0;
  const p = S.createPlayer({ getState: () => state, now: () => t, AudioCtx: Ctx });
  state = M.mergeMainState(state, { pose: 'idle', sound: { touch: true, alert: false, volume: 'mid' } });
  assert.equal(p.play('poke'), '');
  state = M.mergeMainState(state, { pose: 'idle' });   // 主进程两个开关都关：不带 sound 键
  assert.equal(state.sound, null);
  t = 1000;
  assert.equal(p.play('poke'), 'off', '关掉后当场不响');
  assert.equal(made[0].oscs.length, 1, '只响过开着时那一声');
  assert.equal(M.mergeMainState(state, { sound: { touch: false, alert: false } }).sound, null, '两个都 false 也按关');
  assert.equal(M.mergeMainState(state, { sound: 'x' }).sound, null, '格式不对按关');
});

test('复审 P2-2：音频没建成 / 合成出错时不占冷却名额，下一次能建成就照常响', () => {
  const { Ctx, made } = fakeAudio();
  let fail = true;
  const Flaky = class extends Ctx { constructor() { if (fail) throw new Error('no device'); super(); } };
  const p = S.createPlayer({ getState: () => ({ sound: ON }), now: () => 0, AudioCtx: Flaky });
  assert.equal(p.play('poke'), 'no-audio');
  assert.equal(p.play('alert', { cardId: 'c1' }), 'no-audio');
  fail = false;
  assert.equal(p.play('poke'), '', '同一时刻再试：没被冷却挡住');
  assert.equal(p.play('alert', { cardId: 'c1' }), '', '同一张卡片没被记成已响');
  assert.equal(made.length, 1);
  // 合成中途出错也不记账
  const Broken = class extends Ctx { createOscillator() { throw new Error('boom'); } };
  const q = S.createPlayer({ getState: () => ({ sound: ON }), now: () => 0, AudioCtx: Broken });
  assert.equal(q.play('pat'), 'error');
  const g = S.createGate();
  assert.equal(g.ready('pat', 0), true);
  assert.equal(g.ready('pat', 0), true, 'ready 不记账');
});

test('复审 P1-1：「只在提醒时出现」窗口还没显出来时提醒音先记着，3 秒内显出来、还是这张卡片就补响一次', () => {
  const { Ctx, made } = fakeAudio();
  let hidden = true, t = 0;
  const p = S.createPlayer({ getState: () => ({ sound: ON }), isHidden: () => hidden, now: () => t, AudioCtx: Ctx });
  assert.equal(p.play('alert', { cardId: 'wait:s1:1' }), 'hidden');
  assert.equal(made.length, 0, '藏着时不出声');
  hidden = false; t = 300;
  assert.equal(p.onVisible('wait:s1:1'), '', '显出来补响');
  assert.equal(made[0].oscs.length, 2, '低双音');
  assert.equal(p.onVisible('wait:s1:1'), 'none', '只补一次');
  // 卡片已换 / 撤下、超过 3 秒、真藏着没显出来：都不补
  hidden = true; t = 10000;
  p.play('alert', { cardId: 'wait:s2:2' });
  hidden = false;
  assert.equal(p.onVisible(''), 'none', '卡片撤了不补');
  hidden = true; t = 20000;
  p.play('alert', { cardId: 'wait:s3:3' });
  hidden = false; t = 23500;
  assert.equal(p.onVisible('wait:s3:3'), 'none', '超过 3 秒不补');
  // 因为别的原因（开会）没响的不记
  const q = S.createPlayer({ getState: () => ({ sound: ON, meeting: true }), isHidden: () => false, now: () => 0, AudioCtx: Ctx });
  assert.equal(q.play('alert', { cardId: 'c' }), 'meeting');
  assert.equal(q.onVisible('c'), 'none');
  const pj = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.ok(pj.includes('sound.onVisible(cardId)'), '渲染端显窗时调用补响');
});

test('复审 P1-3：声音开关放在菜单头部（不加高菜单）；屏幕不够高时卡片内滚动，底部项够得着', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.html'), 'utf8');
  const head = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(head, /id="sound-touch"/, '在头部');
  assert.equal((html.match(/class="item toggle"/g) || []).length, 5, '开关行数和加音效前一样（专注、安静一小时、今天别说话、只在提醒时出现、总在最前）');
  const css = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.css'), 'utf8');
  assert.match(css, /max-height: calc\(100vh - 28px\); overflow-y: auto;/);
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  assert.ok(js.includes('height: Math.ceil(card.scrollHeight + 28)'), '报完整内容高度，窗口最多到工作区高');
  assert.ok(js.includes("next.scrollIntoView?.({ block: 'nearest' })"), '键盘上下移动时跟着滚');
});

test('复审 P2-1：关了「全屏时躲边」或全屏中被拖出来（没在躲边）也不响', t => {
  assert.equal(S.blockReason('poke', { sound: { ...ON, fullscreen: true }, peeking: false }), 'fullscreen');
  const { c, lastState } = setup(t, { soundTouch: true, peekOnFullscreen: false });
  c._evaluate();
  assert.equal('fullscreen' in lastState().sound, false, '平时不带');
  c._top.setScreenFull(true);
  c._evaluate();
  const s = lastState();
  assert.equal(s.peeking, false, '没躲边');
  assert.equal(s.sound.fullscreen, true);
  assert.equal(S.blockReason('poke', s), 'fullscreen');
});

test('复审 P2-3：声音开关都关掉时渲染端挂起已建的音频', () => {
  const pj = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.ok(pj.includes('state = M.mergeMainState(state, next);\r\n    if (sound && !state.sound) sound.suspend();'));
});

test('复审 P2-4：原型链上的名字不算音色；音量为 0 时包络峰值不为 0', () => {
  assert.equal(S.blockReason('toString', { sound: ON }), 'unknown');
  assert.equal(S.blockReason('__proto__', { sound: ON }), 'unknown');
  const { Ctx, made } = fakeAudio();
  const realVolumeOf = S.volumeOf;
  const p = S.createPlayer({ getState: () => ({ sound: { ...ON, volume: 'mid' } }), now: () => 0, AudioCtx: Ctx });
  assert.equal(p.play('poke'), '');
  for (const c of made[0].gains[0].gain.calls) assert.ok(c[1] > 0, '每个包络点都大于 0');
  assert.equal(realVolumeOf, S.volumeOf);
});
