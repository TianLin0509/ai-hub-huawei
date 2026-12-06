'use strict';
// Issue #181（2026-12-06）：退出 / 重启前还有任务在跑先提醒，可「等它们答完再退出」；运行中计数含子任务。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createQuitWaiter, backgroundJobs, busyQuitDialogOptions, busyQuitChoiceFromButton } = require('../main/quit-guard');
const { createTrayController } = require('../main/tray-controller');
const { bannerText, formatWaited, createQuitGuardBanner } = require('../renderer/quit-guard-banner');
const { buildHomeLanes } = require('../renderer/home-workbench');

function fakeTimers() {
  const timers = new Set();
  return { timers, setIntervalFn: fn => { const t = { fn }; timers.add(t); return t; }, clearIntervalFn: t => timers.delete(t), tick: () => { for (const t of [...timers]) t.fn(); } };
}

test('等待器：选「等答完再退出」后不退；最后一个答完自动退出，期间推送还剩几个', () => {
  let busy = [{ title: 'A' }, { title: 'B' }], t = 1000;
  const fired = [], views = [], timers = fakeTimers();
  const w = createQuitWaiter({ list: () => busy, onIdle: a => fired.push(a), onChange: v => views.push(v), now: () => t, ...timers });
  const v = w.start('quit');
  assert.equal(v.count, 2); assert.deepEqual(v.titles, ['A', 'B']); assert.equal(v.since, 1000);
  timers.tick(); assert.deepEqual(fired, []);
  busy = [{ title: 'B' }]; t += 5000; timers.tick();
  assert.equal(views.at(-1).count, 1, '少了一个就推一次');
  assert.deepEqual(fired, []);
  busy = []; timers.tick();
  assert.deepEqual(fired, ['quit']);
  assert.equal(views.at(-1), null, '执行时等待条收起');
  assert.equal(w.waiting(), false); assert.equal(timers.timers.size, 0);
});

test('等待器：取消后不再执行；「现在就退出」立刻执行；本来就没有在跑的直接执行', () => {
  const busy = [{ title: 'A' }], fired = [], timers = fakeTimers();
  const w = createQuitWaiter({ list: () => busy, onIdle: a => fired.push(a), ...timers });
  w.start('quit'); w.cancel(); timers.tick();
  assert.deepEqual(fired, []); assert.equal(w.view(), null); assert.equal(timers.timers.size, 0);
  w.start('quit'); w.runNow();
  assert.deepEqual(fired, ['quit']);
  const idle = createQuitWaiter({ list: () => [], onIdle: a => fired.push(a), ...fakeTimers() });
  idle.start('quit');
  assert.deepEqual(fired, ['quit', 'quit']);
});

test('后台单次任务：只认问一下 / 问问 Hub / 功能单次任务 / PPT 库地图，自动标题等内部进程不算', () => {
  const list = backgroundJobs({ active: [
    { kind: 'codeagent-print', purpose: 'ask-aside' }, { kind: 'codeagent-print', purpose: 'auto-title' },
    { kind: 'cli-print', purpose: 'progress-ghost' }, { kind: 'edge', purpose: 'x' }, { kind: 'codeagent-print', purpose: 'help-ask' } ] });
  assert.deepEqual(list.map(x => x.title), ['后台：问一下', '后台：问问 Hub']);
  assert.deepEqual(backgroundJobs(null), []);
});

test('确认框：推荐「等它们答完」在前，Esc 等于取消；关窗多一个「最小化到托盘」', () => {
  const list = [{ title: '长回答' }, { title: '' }];
  const q = busyQuitDialogOptions(list, { action: 'quit', allowTray: true });
  assert.match(q.message, /2 个任务还在回答，现在退出/);
  assert.deepEqual(q.buttons, ['等它们答完再退出（推荐）', '最小化到托盘，任务继续', '仍然退出', '取消']);
  assert.equal(q.defaultId, 0); assert.equal(q.cancelId, 3);
  assert.deepEqual([0, 1, 2, 3, -1].map(i => busyQuitChoiceFromButton(i, { allowTray: true })), ['wait', 'tray', 'now', 'cancel', 'cancel']);
  const r = busyQuitDialogOptions(list);
  assert.deepEqual(r.buttons, ['等它们答完再退出（推荐）', '仍然退出', '取消']);
  assert.equal(r.cancelId, 2);
  assert.deepEqual([0, 1, 2].map(i => busyQuitChoiceFromButton(i)), ['wait', 'now', 'cancel']);
  assert.match(r.detail, /未命名会话/);
});

function rig({ busy = [], answer = 'wait', trayOn = false, withWait = true } = {}) {
  const calls = { quit: 0, focus: 0, asked: [], waited: [], hidden: 0, cancelled: 0 };
  const win = { isDestroyed: () => false, hide: () => { calls.hidden += 1; }, once() {} };
  class Tray { setToolTip() {} setContextMenu(m) { calls.menu = m; } on() {} destroy() {} }
  const tc = createTrayController({ Tray, Menu: { buildFromTemplate: x => x }, getIcon: () => null, getMainWindow: () => win,
    focusWindow: () => { calls.focus += 1; }, quit: () => { calls.quit += 1; }, isEnabled: () => trayOn, closeChoice: { pending: () => false },
    busyClose: { list: () => busy, ask: (_w, list, opts) => { calls.asked.push({ n: list.length, allowTray: opts.allowTray }); return answer; },
      ...(withWait ? { wait: a => calls.waited.push(a), cancelWait: () => { calls.cancelled += 1; } } : {}) }, logger: { warn() {} } });
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  return { tc, calls, event };
}
const one = [{ title: 'A' }];

test('关窗：有任务在跑选「等它们答完再退出」→ 窗口不关、开始等；没接等待器时按取消处理', () => {
  const r = rig({ busy: one, answer: 'wait' });
  assert.equal(r.tc.interceptClose(r.event), true);
  assert.equal(r.event.prevented, true); assert.deepEqual(r.calls.waited, ['quit']); assert.equal(r.calls.hidden, 0);
  assert.equal(r.calls.asked[0].allowTray, true);
  const old = rig({ busy: one, answer: 'wait', withWait: false });
  assert.equal(old.tc.interceptClose(old.event), true); assert.equal(old.event.prevented, true);
});

test('托盘「退出」：没有在跑直接退；有就叫出窗口再问（不给「最小化到托盘」），等 / 取消都不退，仍然退出才退', () => {
  const idle = rig({ busy: [] });
  assert.equal(idle.tc.requestQuit(), 'quit'); assert.equal(idle.calls.quit, 1); assert.deepEqual(idle.calls.asked, []);
  const w = rig({ busy: one, answer: 'wait', trayOn: true });
  assert.equal(w.tc.requestQuit(), 'wait');
  assert.equal(w.calls.quit, 0); assert.equal(w.calls.focus, 1); assert.deepEqual(w.calls.waited, ['quit']);
  assert.equal(w.calls.asked[0].allowTray, false);
  const c = rig({ busy: one, answer: 'cancel', trayOn: true });
  assert.equal(c.tc.requestQuit(), 'cancel'); assert.equal(c.calls.quit, 0);
  const q = rig({ busy: one, answer: 'quit', trayOn: true });
  assert.equal(q.tc.requestQuit(), 'quit'); assert.equal(q.calls.quit, 1);
  // 退出后窗口关闭不再拦
  assert.equal(q.tc.interceptClose(q.event), false);
});

test('托盘菜单的「退出」走 requestQuit（会先问），不再直接退', () => {
  const r = rig({ busy: one, answer: 'cancel', trayOn: true });
  r.tc.sync();
  const item = r.calls.menu.find(x => /退出/.test(x.label || ''));
  item.click();
  assert.equal(r.calls.quit, 0); assert.equal(r.calls.asked.length, 1);
});

test('等待条文字：还剩几个、是谁、已等多久；答完时说正在退出', () => {
  assert.equal(formatWaited(5000), '5 秒');
  assert.equal(formatWaited(65000), '1 分 05 秒');
  const v = { action: 'quit', since: 0, count: 2, titles: ['A', 'B'], more: 0 };
  assert.equal(bannerText(v, 65000), '等 2 个任务答完再退出：A、B · 已等 1 分 05 秒');
  assert.match(bannerText({ ...v, count: 7, titles: ['1', '2', '3', '4', '5'], more: 2 }, 1000), /再退出：1、2、3、4、5，另有 2 个/);
  assert.equal(bannerText({ ...v, count: 0 }), '任务都答完了，正在退出…');
  assert.equal(bannerText(null), '');
});

test('运行中计数：隐藏的子任务会话在跑算进去并标 subTask；没在跑的、休眠的、群聊成员不算', () => {
  const now = Date.now();
  const S = (id, extra) => [id, { id, kind: 'codeagent', title: id, createdAt: now - 60000, lastMessageTime: now - 1000, ...extra }];
  const sessions = new Map([
    S('lead', { status: 'running' }),
    S('member', { status: 'running', hiddenFromSidebar: true }),
    S('member-idle', { status: 'idle', hiddenFromSidebar: true }),
    S('member-dormant', { status: 'dormant', hiddenFromSidebar: true }),
    S('meet-member', { status: 'running', hiddenFromSidebar: true, meetingId: 'g1' }),
  ]);
  const lanes = buildHomeLanes({ sessions, meetings: {}, now });
  const ids = lanes.running.map(x => x.id).sort();
  assert.deepEqual(ids, ['lead', 'member']);
  assert.equal(lanes.running.find(x => x.id === 'member').subTask, true);
  assert.equal(lanes.waiting.some(x => x.id === 'member'), false);
});

test('已在等待时再关窗选「取消」：等待一并取消（等待条收起），与按钮文字一致', () => {
  const r = rig({ busy: one, answer: 'cancel' });
  assert.equal(r.tc.interceptClose(r.event), true);
  assert.equal(r.event.prevented, true);
  assert.equal(r.calls.cancelled, 1);
  // 真等待器：先开始等，再「取消」后不会再自动退出
  const fired = [], timers = fakeTimers();
  const w = createQuitWaiter({ list: () => one, onIdle: a => fired.push(a), ...timers });
  w.start('quit'); w.cancel(); timers.tick();
  assert.equal(w.waiting(), false); assert.deepEqual(fired, []);
});

test('侧栏「重启」保持原设计：中断后自动续作，不弹 quit-guard 确认（负责人 12-06 拍板）', () => {
  const fs = require('node:fs'), path = require('node:path');
  const ctl = fs.readFileSync(path.join(__dirname, '../renderer/hub-restart-controller.js'), 'utf8');
  assert.doesNotMatch(ctl, /quit-guard/);
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.doesNotMatch(main, /quit-guard:confirm-restart|quit-guard:run-restart/);
  // 等待条的「取消 / 现在就退出」只认主窗口主页面
  assert.match(main, /ipcMain\.handle\('quit-guard:cancel', event => \{ if \(!fromMainWindowFrame\(event\)\)/);
  assert.match(main, /ipcMain\.handle\('quit-guard:now', event => \{ if \(!fromMainWindowFrame\(event\)\)/);
});

test('主页工作清单：隐藏的子任务只列名字和「子任务」，不给「查看」按钮', () => {
  const { buildWorklist, worklistHtml } = require('../renderer/home-workbench');
  const now = Date.now();
  const lanes = { waiting: [], delivered: [], running: [
    { id: 'lead', type: 'session', title: '负责人', running: true, lastMessageTime: now },
    { id: 'm1', type: 'session', title: '成员一', running: true, lastMessageTime: now, subTask: true } ] };
  const wl = buildWorklist({ lanes, items: lanes.running }, { tab: 'running', now });
  const html = worklistHtml(wl);
  assert.match(html, /data-home-open="lead"/);
  assert.doesNotMatch(html, /data-home-open="m1"/);
  assert.match(html, /home-worklist-subtask[^>]*title="子任务：成员一/);
});

// ---- Antigravity 审查返工（12-06）----
function rigReal({ answers }) {
  let busy = [{ title: 'A' }];
  const fired = [], timers = fakeTimers();
  const waiter = createQuitWaiter({ list: () => busy, onIdle: a => fired.push(a), ...timers });
  const calls = { quit: 0, hidden: 0 };
  const win = { isDestroyed: () => false, hide: () => { calls.hidden += 1; }, once() {} };
  class Tray { setToolTip() {} setContextMenu() {} on() {} destroy() {} }
  const tc = createTrayController({ Tray, Menu: { buildFromTemplate: x => x }, getIcon: () => null, getMainWindow: () => win, focusWindow() {},
    quit: () => { calls.quit += 1; }, isEnabled: () => false, closeChoice: { pending: () => false },
    busyClose: { list: () => busy, ask: () => answers.shift(), wait: a => waiter.start(a), cancelWait: () => waiter.cancel() }, logger: { warn() {} } });
  const ev = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  return { tc, waiter, fired, timers, calls, ev, done: () => { busy = []; } };
}

test('等待中改选「最小化到托盘」：等待停掉，任务答完后不会静默退出', () => {
  const r = rigReal({ answers: ['wait', 'tray'] });
  r.tc.interceptClose(r.ev());
  assert.equal(r.waiter.waiting(), true);
  r.tc.interceptClose(r.ev());
  assert.equal(r.calls.hidden, 1);
  assert.equal(r.waiter.waiting(), false);
  r.done(); r.timers.tick();
  assert.deepEqual(r.fired, [], '藏到托盘后答完不退出');
});

test('等待中改选「仍然退出」：等待停掉（退出走原流程，不会再由等待器二次退出）', () => {
  const r = rigReal({ answers: ['wait', 'quit'] });
  r.tc.interceptClose(r.ev());
  assert.equal(r.tc.interceptClose(r.ev()), false);
  assert.equal(r.waiter.waiting(), false);
  r.done(); r.timers.tick();
  assert.deepEqual(r.fired, []);
});

test('退出时 dispose：等待器不再执行', () => {
  const r = rigReal({ answers: ['wait'] });
  r.tc.interceptClose(r.ev());
  r.waiter.dispose();
  r.done(); r.timers.tick();
  assert.deepEqual(r.fired, []); assert.equal(r.waiter.view(), null);
});

test('等待条名单变了就刷新（一个答完、一个新开，个数不变）', () => {
  let busy = [{ title: 'A' }];
  const views = [], timers = fakeTimers();
  const w = createQuitWaiter({ list: () => busy, onIdle() {}, onChange: v => views.push(v), ...timers });
  w.start('quit');
  const before = views.length;
  busy = [{ title: 'B' }]; timers.tick();
  assert.equal(views.length, before + 1);
  assert.deepEqual(views.at(-1).titles, ['B']);
  timers.tick();
  assert.equal(views.length, before + 1, '没变不重复推');
});

test('没在等时「取消」也推一次空状态，界面不会卡着禁用的等待条', () => {
  const views = [];
  const w = createQuitWaiter({ list: () => [], onIdle() {}, onChange: v => views.push(v), ...fakeTimers() });
  w.cancel();
  assert.deepEqual(views, [null]);
});

function fakeBannerDom() {
  const mk = () => ({ textContent: '', disabled: false, hidden: false, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; }, setAttribute() {} });
  const nodes = { '.qg-text': mk(), '[data-qg="now"]': mk(), '[data-qg="cancel"]': mk() };
  const el = mk();
  el.querySelector = sel => nodes[sel];
  Object.defineProperty(el, 'innerHTML', { set() {} });
  const document = { createElement: () => el, body: { append() {} } };
  return { document, el, nodes };
}

test('等待条：点过「取消」后第二次进入等待，按钮复原（不再卡在「取消中…」或禁用）', async () => {
  const { document, el, nodes } = fakeBannerDom();
  let state = { action: 'quit', since: 0, count: 1, titles: ['A'], more: 0 };
  const handlers = {};
  const ipcRenderer = { on: (ch, f) => { handlers[ch] = f; }, invoke: async ch => {
    if (ch === 'quit-guard:cancel') { state = null; return { ok: true }; }
    if (ch === 'quit-guard:state') return state;
    return { ok: true };
  } };
  const b = createQuitGuardBanner({ document, ipcRenderer, now: () => 1000, setIntervalFn: () => 1, clearIntervalFn() {} });
  await new Promise(r => setImmediate(r));
  assert.equal(el.hidden, false);
  await nodes['[data-qg="cancel"]'].listeners.click();
  await new Promise(r => setImmediate(r));
  assert.equal(el.hidden, true, '取消后按主进程状态收起');
  state = { action: 'quit', since: 0, count: 2, titles: ['A', 'B'], more: 0 };
  handlers['quit-guard:changed'](null, state);
  assert.equal(el.hidden, false);
  assert.equal(nodes['[data-qg="cancel"]'].textContent, '取消');
  assert.equal(nodes['[data-qg="cancel"]'].disabled, false);
  assert.equal(nodes['[data-qg="now"]'].disabled, false);
  assert.ok(b.view);
});

test('主页「运行中」子任务只算 AI 会话，隐藏的普通终端不算', () => {
  const now = Date.now();
  const sessions = new Map([
    ['ps', { id: 'ps', kind: 'powershell', title: 'ps', status: 'running', hiddenFromSidebar: true, createdAt: now, lastMessageTime: now }],
    ['m', { id: 'm', kind: 'codeagent', title: 'm', status: 'running', hiddenFromSidebar: true, createdAt: now, lastMessageTime: now }],
  ]);
  const ids = buildHomeLanes({ sessions, meetings: {}, now }).running.map(x => x.id);
  assert.deepEqual(ids, ['m']);
});

test('等待条：主进程回 ok:false 时按钮复原并显示原因', async () => {
  const { document, el, nodes } = fakeBannerDom();
  const ipcRenderer = { on() {}, invoke: async ch => (ch === 'quit-guard:state' ? { action: 'quit', since: 0, count: 1, titles: ['A'], more: 0 } : { ok: false, error: '只有主窗口能执行' }) };
  createQuitGuardBanner({ document, ipcRenderer, now: () => 0, setIntervalFn: () => 1, clearIntervalFn() {} });
  await new Promise(r => setImmediate(r));
  await nodes['[data-qg="now"]'].listeners.click();
  assert.equal(nodes['[data-qg="now"]'].textContent, '现在就退出');
  assert.equal(nodes['[data-qg="now"]'].disabled, false);
  assert.equal(nodes['[data-qg="cancel"]'].disabled, false);
  assert.match(nodes['.qg-text'].textContent, /没能执行：只有主窗口能执行/);
  assert.equal(el.hidden, false);
});
