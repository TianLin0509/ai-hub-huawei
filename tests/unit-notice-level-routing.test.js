'use strict';
// 提醒定级在两个出口的效果（少打扰第三步）：桌宠对「想看再看」的提醒只亮小圆点；助理页把别处发的这类提醒记进今天的列表。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');
const { SpeechQueue } = require('../core/hub-pet/state');
const { CompanyAssistant } = require('../core/company-assistant/service');

const NOON = new Date(2026, 11, 11, 12).getTime();

function rig(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-level-'));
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
  const bus = new NoticeBus({ now: () => NOON });
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => NOON, watchFullscreen: false, logger: { warn() {}, info() {} },
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, getSessionActivity: () => ({ running: 0 }), ...extra });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  return { c, bus, state };
}

test('桌宠：简报已生成、下班小结、发文上新、节假日倒计时只亮小圆点，不开口', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  assert.equal(r.c.getSettings().notifyMinor, false, '默认不弹这类');
  r.bus.publish({ id: 'brief:2026-12-11', kind: 'brief', title: '今日简报好了' });
  assert.equal(r.state().bubble, null);
  assert.equal(r.state().dots, 1, '收进小圆点，点开能翻到');
  r.bus.publish({ id: 'summary:2026-12-11', kind: 'day-summary', title: '下班前小结' });
  r.bus.publish({ id: 'docs:1', kind: 'docs', notify: true, page: 'forum', title: '公司发文上新 2 条' });
  r.bus.publish({ id: 'attendance-holiday:2026-12-31:3', kind: 'attendance', notify: true, page: 'attendance', title: '离元旦还有 3 天' });
  assert.equal(r.state().bubble, null);
  assert.equal(r.state().dots, 4);
});

test('桌宠：想看再看的提醒来了，不顶掉正在举着的那条', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  r.bus.publish({ id: 'await:c1:k1', kind: 'awaiting-reply', title: '有人等你回复 5 小时' });
  assert.equal(r.state().bubble.title, '有人等你回复 5 小时');
  const dots = r.state().dots || 0;
  // 发文上新、节假日倒计时带着「通知卡片」标记：以前会插到队首、把正在说的先收起来
  r.bus.publish({ id: 'docs:1', kind: 'docs', notify: true, page: 'forum', title: '公司发文上新 2 条' });
  r.bus.publish({ id: 'attendance-holiday:2026-12-31:3', kind: 'attendance', notify: true, page: 'attendance', title: '离元旦还有 3 天' });
  assert.equal(r.state().bubble.title, '有人等你回复 5 小时', '正在举着的那条还在');
  assert.equal(r.state().dots, dots + 2, '两条都进了小圆点');
});

test('桌宠的说话队列：安静的直接进小圆点，不排队、不抢占，也不算「还没看到」', () => {
  const q = new SpeechQueue({ now: () => NOON });
  q.push({ id: 'pet-reminder:1', kind: 'reminder', title: '到点：交周报', sticky: true });
  q.tick(() => ({ ok: true }));
  assert.equal(q.current.id, 'pet-reminder:1');
  assert.equal(q.push({ id: 'docs:1', kind: 'docs', notify: true, title: '公司发文上新 2 条' }, { quiet: true }), true);
  assert.equal(q.push({ id: 'summary:1', kind: 'day-summary', title: '下班前小结' }, { quiet: true }), true);
  assert.equal(q.current.id, 'pet-reminder:1', '到点提醒还举着');
  assert.equal(q.pending.length, 0);
  assert.deepEqual(q.dots.map(d => d.id), ['docs:1', 'summary:1']);
  assert.equal(q.hasUnseenDots(), false, '不为它把躲着的桌宠叫出来');
  assert.equal(q.push({ id: 'docs:1', kind: 'docs', notify: true, title: '公司发文上新 2 条' }, { quiet: true }), false, '同一条只收一次');
  // 对照：普通通知卡片照旧抢占
  q.push({ id: 'notify:s1:1', kind: 'session', notify: true, title: '会话答完了' });
  assert.equal(q.current, null);
  assert.equal(q.pending[0].id, 'notify:s1:1');
});

test('桌宠：助理关着时没有助理页可留，想看再看的照原样说', t => {
  const r = rig(t, { quietAllowed: () => false });
  r.c.setSettings({ enabled: true });
  r.bus.publish({ id: 'docs:1', kind: 'docs', notify: true, page: 'forum', title: '公司发文上新 2 条' });
  assert.equal(r.state().bubble.title, '公司发文上新 2 条');
});

test('桌宠：判断「想看再看」时出错，照原样说', t => {
  const r = rig(t, { quietAllowed: () => { throw new Error('读不到'); } });
  r.c.setSettings({ enabled: true });
  r.bus.publish({ id: 'summary:2026-12-11', kind: 'day-summary', title: '下班前小结' });
  assert.equal(r.state().bubble.title, '下班前小结');
});

test('桌宠：该回的、到点的照常开口；已满工时照常说，但不再算要紧', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  r.bus.publish({ id: 'await:c1:k1', kind: 'awaiting-reply', title: '有人等你回复 5 小时' });
  assert.equal(r.state().bubble.kind, 'awaiting-reply');
  r.bus.publish({ id: 'attendance-full:2026-12-11', kind: 'attendance', notify: true, page: 'attendance', tone: 'good', title: '今天已满 8 小时，可以下班了' });
  assert.equal(r.state().bubble.title, '今天已满 8 小时，可以下班了');
  // 回执选了「关闭（只留要紧的）」：已满工时不再穿透，缺卡仍然提醒
  r.c.setSettings({ notifyMode: 'off' });
  r.bus.publish({ id: 'attendance-workweekend:2026-12-12', kind: 'attendance', notify: true, page: 'attendance', title: '明天是月末周六，正常上班' });
  assert.notEqual(r.state().bubble?.title, '明天是月末周六，正常上班');
  r.bus.publish({ id: 'attendance-missing:2026-12-10', kind: 'attendance', notify: true, page: 'attendance', title: '昨天少一次打卡，记得补卡' });
  assert.equal(r.state().bubble.title, '昨天少一次打卡，记得补卡');
});

test('桌宠：设置里点亮「简报小结也弹」后照常开口；关回去又只亮小圆点', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, notifyMinor: true });
  assert.equal(r.c.getSettings().notifyMinor, true);
  r.bus.publish({ id: 'brief:2026-12-11', kind: 'brief', title: '今日简报好了' });
  assert.equal(r.state().bubble.title, '今日简报好了');
  r.c.setSettings({ notifyMinor: false });
  assert.equal(r.state().bubble, null, '正举着的那条简报当场收进小圆点');
  r.bus.publish({ id: 'summary:2026-12-11', kind: 'day-summary', title: '下班前小结' });
  assert.notEqual(r.state().bubble?.title, '下班前小结');
  r.c.setSettings({ notifyMinor: 'x' });
  assert.equal(r.c.getSettings().notifyMinor, false, '不认布尔以外的值');
});

function assistant(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-keep-'));
  let now = NOON;
  const a = new CompanyAssistant({ dataDir: root, now: () => now, bus: new NoticeBus({ now: () => now }) });
  t.after(() => { try { a.close?.(); } catch { /* 测试收尾 */ } fs.rmSync(root, { recursive: true, force: true }); });
  return { a, tick: ms => { now += ms; } };
}

test('助理页：别处发的「想看再看」提醒记进今天的列表，同一条不重复记', t => {
  const { a } = assistant(t);
  assert.equal(a.keepNotice({ id: 'docs:1', kind: 'docs', notify: true, page: 'forum', cta: '打开帖子', title: '公司发文上新 2 条', text: '【通知】A\n【通知】B' }), true);
  assert.equal(a.keepNotice({ id: 'docs:1', kind: 'docs', title: '公司发文上新 2 条' }), false, '同一个编号只记一次');
  assert.equal(a.state().notices.filter(n => n.id === 'docs:1').length, 1);
  assert.equal(a.keepNotice({ id: 'attendance-holiday:2026-12-31:3', kind: 'attendance', page: 'attendance', title: '离元旦还有 3 天', text: '周四开始放' }), true);
  assert.equal(a.keepNotice(null), false);
  assert.equal(a.keepNotice({ kind: 'docs', title: '没有编号' }), false);
  const kept = a.state().notices;
  assert.deepEqual(kept.map(n => n.id), ['attendance-holiday:2026-12-31:3', 'docs:1']);
  assert.equal(kept[1].page, 'forum'); assert.equal(kept[1].kind, 'docs'); assert.equal(kept[1].at, NOON);
  assert.equal('notify' in kept[1], false, '只留显示要用的字段');
});

test('助理页：自己发的简报已生成也只留一条（发布时本来就会记）', t => {
  const { a } = assistant(t);
  a.bus.on('notice', notice => a.keepNotice(notice));   // 主进程里就是这样接的：总线上每条「想看再看」的都交给 keepNotice
  assert.equal(a.publish({ id: 'brief:2026-12-11', kind: 'brief', title: '今日简报好了', text: '3 件事' }), true);
  assert.equal(a.state().notices.filter(n => n.id === 'brief:2026-12-11').length, 1);
});

test('助理页：「想看再看」的提醒不弹出来，不占、也不受每小时弹出条数的限制', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-quota-'));
  const { isQuietNotice } = require('../core/notice-level');
  const a = new CompanyAssistant({ dataDir: root, now: () => NOON, bus: new NoticeBus({ now: () => NOON }), isQuietNotice: n => isQuietNotice(n, {}) });
  t.after(() => { try { a.close?.(); } catch { /* 测试收尾 */ } fs.rmSync(root, { recursive: true, force: true }); });
  for (const i of [1, 2, 3]) assert.equal(a.publish({ id: `await:c${i}:k`, kind: 'awaiting-reply', title: '有人等你回复' }), true);
  assert.equal(a.publish({ id: 'await:c4:k', kind: 'awaiting-reply', title: '第四条' }), false, '一小时最多弹 3 条');
  assert.equal(a.publish({ id: 'brief:2026-12-11', kind: 'brief', title: '今日简报好了' }), true, '简报不弹，不受这个限制');
  assert.equal(a.state().sentTimes.length, 3, '也不占弹出的名额');
  assert.equal(a.state().notices[0].id, 'brief:2026-12-11');
});
