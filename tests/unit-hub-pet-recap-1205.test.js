'use strict';
// 桌宠「今日小结」（2026-12-05，第二轮 G10）：工作日 18:00–19:30 举一次，右键随时看；数据全来自本机，拿不到的不写。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHubPetController } = require('../main/hub-pet-controller');
const { bumpCount, countsFor, recapBlock, recapCard } = require('../core/hub-pet/recap');
const { normalize, defaults } = require('../core/hub-pet/settings');
const { KIND } = require('../renderer/hub-pet/pet-notices');
const { Profile } = require('../core/profile/service');

// 2026-12-04 是周五，12-05 周六，12-07 周一
const FRI = (h, m = 0) => new Date(2026, 11, 4, h, m).getTime();
const SAT = (h, m = 0) => new Date(2026, 11, 5, h, m).getTime();
const here = { idleSec: 5, fullscreen: false, meeting: false };

test('时间窗：工作日 18:00 起、19:30 前；之外不举', () => {
  assert.equal(recapBlock({}, FRI(17, 59), here), 'not-time');
  assert.equal(recapBlock({}, FRI(18, 0), here), '');
  assert.equal(recapBlock({}, FRI(19, 29), here), '');
  assert.equal(recapBlock({}, FRI(19, 30), here), 'not-time');
  assert.equal(recapBlock({}, FRI(12, 0), here), 'not-time');
});

test('周末不举；今天举过不再举，第二个工作日照常', () => {
  assert.equal(recapBlock({}, SAT(18, 30), here), 'weekend');
  assert.equal(recapBlock({}, new Date(2026, 11, 6, 18, 30).getTime(), here), 'weekend');
  assert.equal(recapBlock({ recapDate: '2026-12-04' }, FRI(18, 30), here), 'done-today');
  assert.equal(recapBlock({ recapDate: '2026-12-04' }, new Date(2026, 11, 7, 18, 30).getTime(), here), '');
});

test('各静默条件都不举：安静档、安静一小时、今天别说话、专注、开会、全屏、人不在', () => {
  const t = FRI(18, 30);
  assert.equal(recapBlock({ mode: 'quiet' }, t, here), 'quiet-mode');
  assert.equal(recapBlock({ quietUntil: t + 1000 }, t, here), 'quiet-hour');
  assert.equal(recapBlock({ silentDate: '2026-12-04' }, t, here), 'silent-today');
  assert.equal(recapBlock({ focusUntil: t + 1000 }, t, here), 'focus');
  assert.equal(recapBlock({}, t, { ...here, meeting: true }), 'meeting');
  assert.equal(recapBlock({}, t, { ...here, fullscreen: true }), 'fullscreen');
  assert.equal(recapBlock({}, t, { ...here, idleSec: 600 }), 'away');
  assert.equal(recapBlock({ silentDate: '2026-12-03', quietUntil: t - 1, focusUntil: t - 1 }, t, here), '', '过期的静音不挡');
});

test('计数按本地日期：同一天累加，日期变了归零；坏数据当 0', () => {
  let c = bumpCount(null, 'approve', FRI(10));
  c = bumpCount(c, 'approve', FRI(11));
  c = bumpCount(c, 'todo', FRI(12));
  assert.deepEqual(c, { date: '2026-12-04', approve: 2, todo: 1 });
  assert.deepEqual(countsFor(c, SAT(9)), { date: '2026-12-05', approve: 0, todo: 0 });
  assert.deepEqual(bumpCount(c, 'todo', SAT(9)), { date: '2026-12-05', approve: 0, todo: 1 });
  assert.deepEqual(countsFor({ date: '2026-12-04', approve: -3, todo: 'x' }, FRI(13)), { date: '2026-12-04', approve: 0, todo: 0 });
  assert.deepEqual(bumpCount(c, 'evil', FRI(13)), c);
  // 设置文件：坏的计数不认，保留原值；日期格式不对不认
  assert.equal(normalize({ recapCounts: { date: 'bad' } }, defaults()).recapCounts, null);
  assert.deepEqual(normalize({ recapCounts: c, recapDate: '2026-12-04' }, defaults()), { ...defaults(), recapCounts: c, recapDate: '2026-12-04' });
  assert.equal(normalize({ recapDate: 'tomorrow' }, defaults()).recapDate, '');
});

test('卡片内容：三行以内；拿不到或为 0 的项不写，一项都没有返回 null', () => {
  const full = recapCard({ turns: 23, approve: 4, todo: 3, level: 12, toNext: 120 });
  assert.equal(full.text, '今天陪你答完 23 轮、帮你批了 4 次、勾掉 3 条待办\n再 120 经验升到 Lv.13');
  assert.ok(full.text.split('\n').length <= 3);
  assert.equal(recapCard({ turns: 23, approve: 0, todo: undefined, level: NaN }).text, '今天陪你答完 23 轮');
  assert.doesNotMatch(recapCard({ turns: 5, approve: 0, todo: 0 }).text, /(?:^|\D)0(?:\D|$)/);
  assert.equal(recapCard({ level: 12, toNext: 120 }).text, '再 120 经验升到 Lv.13');
  assert.equal(recapCard({ level: 60, toNext: null }), null, '满级、今天也没记录');
  assert.equal(recapCard({}), null);
  assert.equal(KIND.recap, '今日小结');
});

test('个人页给桌宠的精简数据带上「离下一级差多少」和「今天答完几轮」', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-recap-prof-'));
  try {
    const p = new Profile({ dataDir: root, now: () => new Date(FRI(15)), saveDelayMs: 1e9 });
    p.record('turn'); p.record('turn'); p.record('turn');
    const b = p.brief();
    assert.equal(b.todayTurns, 3);
    assert.ok(Number.isFinite(b.toNext) && b.toNext > 0);
    clearTimeout(p.saveTimer);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function rig(t, { at = FRI(18, 30), profile = { level: 12, toNext: 120, todayTurns: 23 }, doneToday = null, act = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-recap-'));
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
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1600, height: 1000 }, bounds: { x: 0, y: 0, width: 1600, height: 1000 } };
  const bus = new EventEmitter();
  bus.reminders = () => [];
  bus.acknowledgeReminders = ids => ids;
  bus.hasTodos = () => doneToday != null;
  bus.todos = () => ({ today: [], later: [], done: Array.from({ length: doneToday || 0 }, (_, i) => ({ id: 'd' + i })) });
  bus.todoAction = () => true;
  const env = { now: at, idle: 5, meeting: false, profile };
  const mainWin = { isDestroyed: () => false, isFocused: () => false };
  const pm = Object.assign(new EventEmitter(), { getSystemIdleTime: () => env.idle });
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getDisplayMatching: () => display, getAllDisplays: () => [display], getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: pm, now: () => env.now, watchFullscreen: false, logger: { warn() {}, info() {} },
    inMeeting: () => env.meeting, getProfile: () => env.profile, getMainWindow: () => mainWin,
    getSessionActivity: () => act, respondApproval: async () => ({ ok: true }),
    sendToRenderer: () => {}, focusPrimaryWindow: () => {} });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  const bubble = () => (state() || {}).bubble;
  const recaps = () => sent.filter(x => x.channel === 'hub-pet:state' && x.payload.bubble && x.payload.bubble.kind === 'recap').map(x => x.payload.bubble.id);
  const emit = (channel, payload) => ipcMain.emit(channel, { sender: c.getWindow().webContents }, payload);
  return { c, env, state, bubble, recaps, root, emit, pm, bus };
}
const flush = () => new Promise(r => setTimeout(r, 0));

test('工作日 18:30 人在：举一张「今日小结」卡，点开去个人页；当天只举一次（写进设置，重启后也不再举）', t => {
  const r = rig(t, { doneToday: 3 });
  r.c.setSettings({ enabled: true, mode: 'lively' });
  const b = r.bubble();
  assert.equal(b.kind, 'recap');
  assert.equal(b.notify, true);
  assert.equal(r.c._speech.current.page, 'profile', '点卡片去「个人」页');
  assert.equal(b.cta, '看看成长');
  assert.equal(b.title, '今天辛苦了');
  assert.equal(b.text, '今天陪你答完 23 轮、勾掉 3 条待办\n再 120 经验升到 Lv.13');
  assert.equal(r.c.getSettings().recapDate, '2026-12-04');
  assert.ok(!r.c._speech.pending.some(p => /offwork/.test(p.id)), '活泼档：举了小结就不再说「下班了」（复审 P2-3）');
  r.c._speech.takeCurrent();
  r.env.now += 30 * 60000;
  r.c._evaluate();
  assert.notEqual((r.bubble() || {}).kind, 'recap');
  assert.equal(new Set(r.recaps()).size, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(r.root, 'hub-pet.json'), 'utf8'));
  assert.equal(saved.recapDate, '2026-12-04');
});

test('静默时错过就算了：开会、安静档、人不在时不举；19:30 后不补', t => {
  const r = rig(t);
  r.env.meeting = true;
  r.c.setSettings({ enabled: true });
  assert.equal(r.recaps().length, 0);
  r.env.meeting = false; r.c.setSettings({ mode: 'quiet' });
  r.env.now += 120000; r.c._evaluate();
  assert.equal(r.recaps().length, 0);
  r.env.idle = 900; r.c.setSettings({ mode: 'gentle' });
  r.env.now += 120000; r.c._evaluate();
  assert.equal(r.recaps().length, 0);
  r.env.idle = 5; r.env.now = FRI(19, 31); r.c._evaluate();
  assert.equal(r.recaps().length, 0);
  assert.equal(r.c.getSettings().recapDate, '');
});

test('周末、白天都不举；全屏时也不举', t => {
  const r = rig(t, { at: SAT(18, 30) });
  r.c.setSettings({ enabled: true });
  assert.equal(r.recaps().length, 0);
  r.env.now = FRI(15, 0); r.c._evaluate();
  assert.equal(r.recaps().length, 0);
  r.c._top.setScreenFull(true);
  r.env.now = FRI(18, 40); r.c._evaluate();
  assert.equal(r.recaps().length, 0);
  r.c._top.setScreenFull(false);
  r.env.now = FRI(18, 45); r.c._evaluate();
  assert.equal(r.recaps().length, 1, '全屏结束、还在时间窗里：照常举');
});

test('个人页没开（拿不到等级）且今天没记录：自动不举；手动看给一句「还没攒下记录」，不写 0', t => {
  const r = rig(t, { profile: null });
  r.c.setSettings({ enabled: true });
  assert.equal(r.recaps().length, 0);
  assert.equal(r.c.getSettings().recapDate, '');
  r.c._menuAct({ type: 'recap' });
  const b = r.bubble();
  assert.equal(b.kind, 'recap');
  assert.match(b.text, /还没攒下记录/);
  assert.doesNotMatch(b.title + b.text, /(?:^|\D)0(?:\D|$)/);
});

test('右键菜单有「今日小结」；手动看不受每天一次和安静档限制，也不占自动那一次', t => {
  const r = rig(t, { at: FRI(10, 0) });
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  const item = r.c._menuState().quick.find(q => q.type === 'recap');
  assert.deepEqual(item, { type: 'recap', label: '今日小结', icon: 'recap' });
  r.c._menuAct({ type: 'recap' });
  assert.equal(r.bubble().kind, 'recap');
  assert.equal(r.c.getSettings().recapDate, '');
  r.c._speech.takeCurrent();
  r.c._menuAct({ type: 'recap' });
  assert.equal(r.bubble().kind, 'recap');
  assert.equal(new Set(r.recaps()).size, 2);
});

test('在桌宠卡片上允许一次、在待办卡片上勾掉一条：当天计数加一，写进小结；跨日归零', async t => {
  const approve = { requestId: 'r1', tool: 'Bash', short: '运行：npm test', full: 'npm test' };
  const act = { running: 0, sessions: [], waiting: [{ id: 'w1', title: '会话 B', hint: '要不要允许 Bash', approve }] };
  const r = rig(t, { at: FRI(10, 0), profile: null, act, doneToday: 0 });
  r.c.setSettings({ enabled: true });
  r.env.now += 16000; r.c._evaluate();
  const b = r.bubble();
  assert.equal(b.kind, 'session-wait');
  r.emit('hub-pet:card-approve', { id: b.id, action: 'allow' });
  await flush();
  assert.equal(r.c.getSettings().recapCounts.approve, 1);
  assert.equal(r.c._todoCard.act({ type: 'done', id: 'x' }).ok, true);
  assert.deepEqual(r.c.getSettings().recapCounts, { date: '2026-12-04', approve: 1, todo: 1 });
  act.waiting = [];
  r.c._speech.takeCurrent();
  r.c._menuAct({ type: 'recap' });
  assert.equal(r.bubble().text, '今天帮你批了 1 次、勾掉 1 条待办');
  r.env.now = new Date(2026, 11, 7, 9).getTime();
  r.c._speech.takeCurrent();
  r.c._menuAct({ type: 'recap' });
  assert.match(r.bubble().text, /还没攒下记录/);
});

test('回执选「右下角小卡」或「关闭」时小结照样由桌宠说（只有桌宠会说的卡片）', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, notifyMode: 'popup' });
  assert.equal(r.bubble().kind, 'recap');
});

test('菜单图标与金色点缀：菜单里有 recap 图标，卡片用成长的金色', () => {
  const menu = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet-menu.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  assert.match(menu, /\n\s+recap: '<path/);
  assert.match(js, /b\.kind === 'growth' \|\| b\.kind === 'recap'/);
});

test('复审 P1-1：举着「等你确认」卡（带允许/拒绝）时自动小结不抢，卡片收了再举', t => {
  const approve = { requestId: 'r1', tool: 'Bash', short: '运行：npm test', full: 'npm test' };
  const act = { running: 0, sessions: [], waiting: [{ id: 'w1', title: '会话 B', hint: '要不要允许 Bash', approve }] };
  const r = rig(t, { at: FRI(17, 59) + 40000, act });
  r.c.setSettings({ enabled: true });
  r.env.now += 16000; r.c._evaluate();
  assert.equal(r.bubble().kind, 'session-wait');
  r.env.now = FRI(18, 0) + 2000; r.c._evaluate();
  assert.equal(r.bubble().kind, 'session-wait', '审批卡留在原位');
  assert.ok(r.bubble().approve, '按钮还在');
  assert.equal(r.recaps().length, 0);
  assert.equal(r.c.getSettings().recapDate, '', '没举就不记当天已举');
  act.waiting = [];
  r.c._speech.takeCurrent();
  r.env.now += 4000; r.c._evaluate();
  assert.equal(r.bubble().kind, 'recap');
});

test('复审 P1-1：专注完成提示（再来一轮 / 好的）排着或举着时，自动小结不插队、不吞掉它', t => {
  const r = rig(t, { at: FRI(18, 10) });
  r.c.setSettings({ enabled: true, mode: 'quiet' });   // 先不举
  r.c._speech.push({ id: 'focus-done-1', kind: 'chatter', ack: true, ms: 15000, title: '专注 25 分钟完成，起来活动一下吧', chips: [{ id: 'again', label: '再来一轮' }, { id: 'ok', label: '好的' }] });
  r.c.setSettings({ mode: 'gentle' });
  assert.equal(r.bubble().title, '专注 25 分钟完成，起来活动一下吧');
  assert.equal(r.recaps().length, 0);
  r.c._speech.takeCurrent();
  r.env.now += 4000; r.c._evaluate();
  assert.equal(r.bubble().kind, 'recap');
});

test('复审 P1-2：只在提醒时出现、锁屏时都不举、不记当天已举；解锁回来还在时间窗里照常举', t => {
  assert.equal(recapBlock({ showMode: 'notice' }, FRI(18, 30), here), 'notice-only');
  assert.equal(recapBlock({}, FRI(18, 30), { ...here, locked: true }), 'locked');
  const r = rig(t, { at: FRI(18, 10) });
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.pm.emit('lock-screen');
  r.c._speech.takeCurrent?.();
  r.c.setSettings({ showMode: 'always' });
  r.env.now += 120000; r.c._evaluate();
  assert.equal(r.recaps().length, 0, '锁屏中');
  assert.equal(r.c.getSettings().recapDate, '');
  r.pm.emit('unlock-screen');
  r.env.now += 4000; r.c._evaluate();
  assert.equal(r.recaps().length > 0, true, '解锁后照常举');
  assert.equal(r.c.getSettings().recapDate, '2026-12-04');
});

test('复审 P1-2：notice 模式下躲着的桌宠不为小结冒出来', t => {
  const r = rig(t, { at: FRI(17, 50) });
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.c._speech.takeCurrent?.();
  r.env.now = FRI(18, 20); r.c._evaluate();
  assert.equal(r.recaps().length, 0);
  assert.equal(r.c.getSettings().recapDate, '');
});

test('复审 P1-2：今天没有实际记录（只有经验进度）时不自动举，手动看仍给进度', t => {
  const r = rig(t, { profile: { level: 12, toNext: 120, todayTurns: 0 } });
  r.c.setSettings({ enabled: true });
  assert.equal(r.recaps().length, 0);
  assert.equal(r.c.getSettings().recapDate, '');
  r.c._menuAct({ type: 'recap' });
  assert.equal(r.bubble().text, '再 120 经验升到 Lv.13');
});

test('复审 P2-6：计数上限 9999、坏时刻不放行、读出来的计数是拷贝、设置页拿不到内部字段', t => {
  assert.equal(bumpCount({ date: '2026-12-04', approve: 9999, todo: 0 }, 'approve', FRI(10)).approve, 9999);
  assert.equal(recapBlock({}, NaN, here), 'not-time');
  const r = rig(t, { at: FRI(10) });
  r.c.setSettings({ enabled: true });
  r.c._menuAct({ type: 'recap' });
  const got = r.c.getSettings();
  assert.equal(got.recapCounts, null);
  r.c._todoCard.act({ type: 'done', id: 'x' });
  const c1 = r.c.getSettings().recapCounts; c1.todo = 999;
  assert.equal(r.c.getSettings().recapCounts.todo, 1);
});

test('复审 P2-4：手动连看两次，小圆点里只留一张；开会时点不戳桌宠；外部通知带 direct 不能穿透安静档', t => {
  const r = rig(t, { at: FRI(10) });
  const motions = [];
  r.c.setSettings({ enabled: true });
  const win = r.c.getWindow();
  const send0 = win.webContents.send;
  win.webContents.send = (ch, p) => { if (ch === 'hub-pet:motion') motions.push(p.phase); return send0(ch, p); };
  r.c._menuAct({ type: 'recap' });
  r.env.now += 20000; r.c._evaluate();
  r.c._menuAct({ type: 'recap' });
  r.env.now += 20000; r.c._evaluate();
  assert.equal(r.c._speech.dots.filter(d => d.kind === 'recap').length, 1);
  motions.length = 0;
  r.env.meeting = true;
  r.c._menuAct({ type: 'recap' });
  assert.deepEqual(motions.filter(m => m === 'poke'), []);
  r.env.meeting = false;
  r.c.setSettings({ mode: 'quiet' });
  r.c._speech.takeCurrent();
  // 外部通知（总线 notice → onNotice）带 direct：安静档照旧不说
  r.bus.emit('notice', { id: 'x', kind: 'growth', notify: true, title: '外部带 direct', text: '', direct: true });
  assert.notEqual((r.bubble() || {}).title, '外部带 direct');
});

test('复审 P2-2：误勾后点「恢复」，勾掉待办的计数退回，不虚报；不会减成负数', t => {
  const r = rig(t, { at: FRI(10), profile: null, doneToday: 0 });
  r.c.setSettings({ enabled: true });
  r.c._todoCard.act({ type: 'done', id: 'x' });
  r.c._todoCard.act({ type: 'reopen', id: 'x' });
  r.c._todoCard.act({ type: 'done', id: 'x' });
  r.c._todoCard.act({ type: 'reopen', id: 'x' });
  assert.equal(r.c.getSettings().recapCounts.todo, 0);
  r.c._todoCard.act({ type: 'reopen', id: 'y' });
  assert.equal(r.c.getSettings().recapCounts.todo, 0);
  r.c._todoCard.act({ type: 'done', id: 'x' });
  r.c._menuAct({ type: 'recap' });
  assert.equal(r.bubble().text, '今天勾掉 1 条待办');
});
