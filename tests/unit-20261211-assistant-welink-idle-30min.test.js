'use strict';
// 助理 7 天未打开助理页 → WeLink 定时取数从 10 分钟降频到 30 分钟；打开助理页立即恢复 10 分钟并按需补取（2026-12-11）。
// 全部使用合成时钟与内存替身，不访问真实 WeLink、不启动真实子进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const D = require('../core/company-assistant/data');
const { CompanyAssistant, PAGE_IDLE_MS, PAGE_IDLE_REFRESH_MINUTES } = require('../core/company-assistant/service');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { registerCompanyAssistantIpc } = require('../main/ipc/company-assistant-handlers');
const { createCompanyAssistantPage } = require('../renderer/company-assistant-page');

const WORKDAY_1000 = Date.parse('2026-12-11T10:00:00+08:00'); // 周五 10:00（工作日取数窗口内）
const WORKDAY_0100 = Date.parse('2026-12-11T01:00:00+08:00'); // 周五 01:00（夜间取数窗口外）
const WORKDAY_0729 = Date.parse('2026-12-11T07:29:00+08:00'); // 周五 07:29（开窗前 1 分钟）
const WORKDAY_2300 = Date.parse('2026-12-11T23:00:00+08:00'); // 周五 23:00（关窗时刻）
const WEEKEND_1000 = Date.parse('2026-12-12T10:00:00+08:00'); // 周六 10:00（周末窗口内）
const MIN = 60000;
const DAY_MS = 86400000;

function makeSnap(at) {
  return { at, day: D.dayKey(at), login: { ok: true, uid: 'u1' }, conversations: [], messages: {}, mails: [], meetings: [], calendar: [], errors: [] };
}

function makeFixture(t, { startAt = WORKDAY_1000, noTimer = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-idle-30m-'));
  let now = startAt;
  const a = new CompanyAssistant({
    dataDir: root,
    noTools: true,
    noTimer,
    noArchive: true,
    noPrewarm: true,
    now: () => now,
    bus: new NoticeBus({ now: () => now }),
    getSession: () => null,
    resolveCli: () => null,
  });
  t.after(() => {
    try { a.close(); } catch { /* 已关 */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  a.cli = () => null;
  a.pump = async () => {};
  a.auth = { check: async () => {}, status: () => ({ login: { ok: true, uid: 'u1' } }), close() {} };
  a.generateBrief = async () => null;
  a.maybeSizeGroups = async () => 0;
  a.maybeReviewReplies = () => false;
  a.remind = () => [];
  const calls = { refresh: 0, refreshAt: [] };
  a.refresh = async () => {
    calls.refresh += 1;
    calls.refreshAt.push(now);
    const s = makeSnap(now);
    a.write('raw-' + D.dayKey(now) + '.json', s);
    return s;
  };
  return { a, calls, root, getNow: () => now, setNow: v => { now = v; }, advance: ms => { now += ms; } };
}

function watchTimersAndProcesses(t) {
  const counts = { intervals: 0, timeouts: 0, spawns: 0, execFiles: 0 };
  const origSetInterval = global.setInterval;
  const origSetTimeout = global.setTimeout;
  const origSpawn = cp.spawn;
  const origExecFile = cp.execFile;
  global.setInterval = (...args) => { counts.intervals += 1; return origSetInterval(...args); };
  global.setTimeout = (...args) => { counts.timeouts += 1; return origSetTimeout(...args); };
  cp.spawn = (...args) => { counts.spawns += 1; return origSpawn(...args); };
  cp.execFile = (...args) => { counts.execFiles += 1; return origExecFile(...args); };
  t.after(() => {
    global.setInterval = origSetInterval;
    global.setTimeout = origSetTimeout;
    cp.spawn = origSpawn;
    cp.execFile = origExecFile;
  });
  return counts;
}

// 极简 DOM 替身（与 unit-company-assistant-page-gate.test.js 同风格），用于真实执行 renderer/company-assistant-page.js 的可见性上报逻辑。
class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.className = '';
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' '); },
      remove: name => { this.className = this.className.split(' ').filter(n => n && n !== name).join(' '); },
      contains: name => this.className.split(' ').includes(name),
    };
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  appendChild(node) { this.append(node); }
  prepend(node) { node.parent = this; this.children.unshift(node); }
  after(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  matches(selector) {
    const data = /^\[data-([\w-]+)="([^"]+)"\]$/.exec(selector);
    if (data) return this.dataset[data[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] === data[2];
    return selector[0] === '#' ? this.id === selector.slice(1) : selector[0] === '.' ? this.classList.contains(selector.slice(1)) : this.tagName === selector;
  }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) || null; }
  querySelector(selector) {
    for (const node of this.children) {
      if (node.matches(selector)) return node;
      const found = node.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll() { return []; }
  set innerHTML(html) {
    this.html = html; this.children = []; const stack = [this];
    for (const m of html.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/g)) {
      if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
      const node = new FakeElement(m[2]);
      for (const attr of m[3].matchAll(/([\w-]+)="([^"]*)"/g)) {
        if (attr[1].startsWith('data-')) node.dataset[attr[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = attr[2];
        else node[attr[1] === 'class' ? 'className' : attr[1]] = attr[2];
      }
      stack.at(-1).append(node);
      if (!['img', 'input', 'br', 'link', 'hr'].includes(m[2]) && !m[3].endsWith('/')) stack.push(node);
    }
  }
  get innerHTML() { return this.html || ''; }
}

test('关闭态红线：助理未开启、已暂停或 settings.enabled=false 时，0 定时器、0 子进程、不改写 pageOpenedAt、不补取', async t => {
  const counts = watchTimersAndProcesses(t);
  const { a, calls, advance } = makeFixture(t, { noTimer: false });
  const handlers = new Map();
  registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) }, a);
  const statusIpc = handlers.get('company-assistant:status');

  // 1) 冷启动未开启（同 main.js 关着冷启动：不调 start()，paused = true）
  a.paused = true;
  await a.tick();
  await statusIpc({}, { page: true });
  assert.equal(a.timers.length, 0, '关闭态不挂任何定时器');
  assert.equal(counts.intervals, 0, '未创建 setInterval');
  assert.equal(counts.spawns + counts.execFiles, 0, '未起任何子进程');
  assert.equal(calls.refresh, 0, '不触发取数');
  assert.equal(a.state().pageOpenedAt, undefined, '关闭态不写 pageOpenedAt');

  // 2) settings.enabled = false：即使已有 8 天前的 pageOpenedAt，tick 与打开页均不改写 pageOpenedAt、不触发取数
  const oldOpened = WORKDAY_1000 - 8 * DAY_MS;
  a.paused = false;
  a.saveState({ pageOpenedAt: oldOpened });
  a.setSettings({ enabled: false });
  await a.tick();
  await statusIpc({}, { page: true });
  assert.equal(a.state().pageOpenedAt, oldOpened, '禁用态不改写 pageOpenedAt');
  assert.equal(calls.refresh, 0, '禁用态不取数不补取');
  assert.equal(counts.intervals, 0, '禁用态不创建定时器');
  assert.equal(counts.spawns + counts.execFiles, 0, '禁用态不起子进程');

  // 3) 开启后 pause()：处于 8 天未开档时，notePageOpen 与 tick 也不改写 pageOpenedAt、不补取、不起定时器
  a.setSettings({ enabled: true });
  a.started = true;
  a.pause();
  advance(20 * MIN);
  await a.tick();
  await statusIpc({}, { page: true });
  assert.equal(a.state().pageOpenedAt, oldOpened, 'pause 后不改写 pageOpenedAt');
  assert.equal(a.timers.length, 0, 'pause 后 0 定时器');
  assert.equal(calls.refresh, 0, 'pause 后不取数不补取');
  assert.equal(counts.spawns + counts.execFiles, 0, 'pause 后 0 子进程');
});

test('8 天未打开助理页：工作日下一次取数排在 30 分钟；边界 7 天生效，用户设更大间隔不反向加速，周末仍 120 分钟', async t => {
  const { a, calls, advance } = makeFixture(t);
  a.saveState({ pageOpenedAt: WORKDAY_1000 - 8 * DAY_MS });
  a.write('raw-' + D.dayKey(WORKDAY_1000) + '.json', makeSnap(WORKDAY_1000));

  assert.equal(a.refreshGapMs(WORKDAY_1000), PAGE_IDLE_REFRESH_MINUTES * MIN);

  advance(10 * MIN);
  await a.tick();
  assert.equal(calls.refresh, 0, '10 分钟不取数');

  advance(10 * MIN); // +20 分钟
  await a.tick();
  assert.equal(calls.refresh, 0, '20 分钟不取数');

  advance(9 * MIN); // +29 分钟
  await a.tick();
  assert.equal(calls.refresh, 0, '29 分钟不取数');

  advance(1 * MIN); // +30 分钟
  await a.tick();
  assert.equal(calls.refresh, 1, '满 30 分钟才取数');

  // 边界验证：7 天 - 1ms 仍为 10 分钟；7 天整降为 30 分钟
  const baseAt = WORKDAY_1000 + 30 * MIN;
  a.saveState({ pageOpenedAt: baseAt - (PAGE_IDLE_MS - 1) });
  assert.equal(a.refreshGapMs(baseAt), 10 * MIN, '未满 7 天保持 10 分钟');
  a.saveState({ pageOpenedAt: baseAt - PAGE_IDLE_MS });
  assert.equal(a.refreshGapMs(baseAt), 30 * MIN, '满 7 天降为 30 分钟');

  // 用户手动设 refreshMinutes=45 时，8 天未开保持 45 分钟，不反向加速到 30 分钟
  a.setSettings({ refreshMinutes: 45 });
  assert.equal(a.refreshGapMs(baseAt), 45 * MIN, '不覆盖用户更大的间隔设置');

  // 周末回归：无论是否 8 天未开，周末仍保持 120 分钟
  a.setSettings({ refreshMinutes: 10 });
  a.saveState({ pageOpenedAt: WEEKEND_1000 - 8 * DAY_MS });
  assert.equal(a.refreshGapMs(WEEKEND_1000), 120 * MIN, '周末保持 120 分钟');
});

test('打开助理页（status page:true）：工作日取数时段内恢复 10 分钟并按需补取；夜间与周末仅恢复不补取；其他调用不误触发', async t => {
  const { a, calls, setNow, advance } = makeFixture(t);
  const handlers = new Map();
  registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) }, a);
  const statusIpc = handlers.get('company-assistant:status');

  // 场景 A：工作日 10:15，8 天未开，距上次取数已过 15 分钟（>10 分钟）
  a.saveState({ pageOpenedAt: WORKDAY_1000 - 8 * DAY_MS });
  a.write('raw-' + D.dayKey(WORKDAY_1000) + '.json', makeSnap(WORKDAY_1000));
  advance(15 * MIN); // 10:15

  // 侧栏、头像等其他 status 调用不带 page:true → 不改 pageOpenedAt、不恢复、不补取
  await statusIpc({});
  await statusIpc({}, {});
  await statusIpc({}, { page: false });
  assert.equal(a.refreshGapMs(), 30 * MIN, '非助理页 status 调用不解除 30 分钟档');
  assert.equal(calls.refresh, 0, '非助理页 status 调用不触发补取');

  // 打开助理页 → 立即更新 pageOpenedAt、恢复 10 分钟档、当场补取一次
  await statusIpc({}, { page: true });
  assert.equal(a.state().pageOpenedAt, WORKDAY_1000 + 15 * MIN, '写入打开时间');
  assert.equal(a.refreshGapMs(), 10 * MIN, '立即恢复 10 分钟档');
  assert.equal(calls.refresh, 1, '工作日时段内且距上次取数超 10 分钟：当场补取一次');

  // 10 分钟后 tick 按 10 分钟档继续取数
  advance(10 * MIN); // 10:25
  await a.tick();
  assert.equal(calls.refresh, 2, '恢复后按 10 分钟周期取数');

  // 场景 B：工作日 11:05，8 天未开，但距上次取数仅 5 分钟（<10 分钟）→ 恢复 10 分钟档，不当场补取，满 10 分钟由 tick 取
  const tB = WORKDAY_1000 + 60 * MIN; // 11:00
  setNow(tB);
  a.saveState({ pageOpenedAt: tB - 8 * DAY_MS });
  a.write('raw-' + D.dayKey(tB) + '.json', makeSnap(tB));
  advance(5 * MIN); // 11:05
  await statusIpc({}, { page: true });
  assert.equal(a.state().pageOpenedAt, tB + 5 * MIN, '写入打开时间');
  assert.equal(a.refreshGapMs(), 10 * MIN, '立即恢复 10 分钟档');
  assert.equal(calls.refresh, 2, '距上次取数不足 10 分钟：不当场补取');

  advance(5 * MIN); // 11:10（距 11:00 满 10 分钟）
  await a.tick();
  assert.equal(calls.refresh, 3, '到 10 分钟点正常取数');

  // 场景 C：工作日取数时段外（01:00、07:29、23:00）打开助理页 → 写入打开时间并恢复 10 分钟档，但不当场补取
  for (const offAt of [WORKDAY_0100, WORKDAY_0729, WORKDAY_2300]) {
    setNow(offAt);
    a.saveState({ pageOpenedAt: offAt - 8 * DAY_MS });
    await statusIpc({}, { page: true });
    assert.equal(a.state().pageOpenedAt, offAt, '非取数时段打开也更新 pageOpenedAt');
    assert.equal(a.refreshGapMs(offAt), 10 * MIN, '非取数时段打开也恢复 10 分钟档');
    assert.equal(calls.refresh, 3, '非取数时段不触发当场补取');
  }

  // 场景 D：周末（周六 10:15，距 10:00 快照已过 15 分钟）打开助理页 → 更新 pageOpenedAt，但不当场补取
  setNow(WEEKEND_1000 + 15 * MIN);
  a.saveState({ pageOpenedAt: WEEKEND_1000 - 8 * DAY_MS });
  a.write('raw-' + D.dayKey(WEEKEND_1000) + '.json', makeSnap(WEEKEND_1000));
  await statusIpc({}, { page: true });
  assert.equal(a.state().pageOpenedAt, WEEKEND_1000 + 15 * MIN, '周末打开更新 pageOpenedAt');
  assert.equal(calls.refresh, 3, '周末打开不触发当场补取');
});

test('renderer 可见性判定：窗口最小化或收进托盘（visibilityState=hidden）报 page:false 不解除降频，恢复可见才报 page:true 并补取', async t => {
  const { a, calls, advance } = makeFixture(t);
  const oldOpened = WORKDAY_1000 - 8 * DAY_MS;
  a.saveState({ pageOpenedAt: oldOpened });
  a.write('raw-' + D.dayKey(WORKDAY_1000) + '.json', makeSnap(WORKDAY_1000));
  advance(15 * MIN); // 工作日 10:15

  const handlers = new Map();
  registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) }, a);

  const root = new FakeElement(), head = new FakeElement('head'), body = new FakeElement('body'), home = new FakeElement('button');
  home.id = 'btn-home'; root.append(head, body); body.append(home);
  let vis = 'hidden';
  const document = {
    head,
    body,
    get visibilityState() { return vis; },
    createElement: tag => new FakeElement(tag),
    getElementById: id => root.querySelector('#' + id),
    addEventListener() {},
  };
  const window = {
    addEventListener() {},
    removeEventListener() {},
    __optionalFeatures: { get: () => ({ id: 'assistant', name: '助理', on: true }), refresh: async () => {} },
  };
  const ipcListeners = new Map();
  const statusPayloads = [];
  const ipcRenderer = {
    on: (ch, fn) => { (ipcListeners.get(ch) || ipcListeners.set(ch, []).get(ch)).push(fn); },
    invoke: async (channel, payload) => {
      if (channel === 'company-assistant:status') {
        statusPayloads.push(payload);
        await handlers.get(channel)({}, payload);
        return { ok: false, error: 'stop-before-render' }; // 跳过完整 DOM 渲染，仅测真实 load→IPC→service 链路
      }
      return { ok: true };
    },
  };

  const controller = createCompanyAssistantPage({ document, window, ipcRenderer, showMessage: () => {} });
  t.after(() => controller.close());

  // 1) 助理页停在当前 Tab（page.hidden=false），但窗口最小化/收托盘（visibilityState=hidden）
  await controller.open();
  assert.equal(controller.isOpen(), true, '助理 Tab 处于打开状态');
  assert.deepEqual(statusPayloads, [{ page: false }], '最小化/收托盘时必须报 page:false');
  assert.equal(a.state().pageOpenedAt, oldOpened, '最小化/收托盘不更新 pageOpenedAt');
  assert.equal(a.refreshGapMs(), 30 * MIN, '最小化/收托盘仍保持 30 分钟档');
  assert.equal(calls.refresh, 0, '最小化/收托盘不补取');

  // 2) 窗口恢复可见（visibilityState=visible），触发一次状态刷新 → 报 page:true，立即恢复 10 分钟档并补取
  vis = 'visible';
  for (const fn of ipcListeners.get('company-assistant:changed') || []) fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(statusPayloads, [{ page: false }, { page: true }], '窗口恢复可见后报 page:true');
  assert.equal(a.state().pageOpenedAt, WORKDAY_1000 + 15 * MIN, '恢复可见后写入 pageOpenedAt');
  assert.equal(a.refreshGapMs(), 10 * MIN, '恢复可见后立即回到 10 分钟档');
  assert.equal(calls.refresh, 1, '恢复可见后工作日时段内补取一次');
});

test('老用户无 pageOpenedAt 字段：首次判定按升级首日起算写入当前时间并保持 10 分钟；1 小时内不重复写', async t => {
  const { a, calls, advance } = makeFixture(t);
  assert.equal(a.state().pageOpenedAt, undefined, '初始无字段');
  a.write('raw-' + D.dayKey(WORKDAY_1000) + '.json', makeSnap(WORKDAY_1000 - 10 * MIN));

  // 第一次 tick 判定：写入 pageOpenedAt=now，保持 10 分钟，按 10 分钟档立即取数
  await a.tick();
  assert.equal(a.state().pageOpenedAt, WORKDAY_1000, '无字段时写入当前时间作为升级首日起算点');
  assert.equal(a.refreshGapMs(), 10 * MIN, '升级当天保持 10 分钟不降频');
  assert.equal(calls.refresh, 1);

  // 10 分钟后仍在 10 分钟档正常取数；1 小时内多次打开助理页不重复写 state.json
  advance(10 * MIN);
  a.notePageOpen();
  assert.equal(a.state().pageOpenedAt, WORKDAY_1000, '1 小时内不重复写入');
  await a.tick();
  assert.equal(calls.refresh, 2);

  // 超过 1 小时后再打开，更新 pageOpenedAt
  advance(51 * MIN); // +61 分钟
  a.notePageOpen();
  assert.equal(a.state().pageOpenedAt, WORKDAY_1000 + 61 * MIN, '超过 1 小时才更新');

  // 再过 7 天未打开：降到 30 分钟档
  advance(7 * DAY_MS);
  assert.equal(a.refreshGapMs(), 30 * MIN, '7 天未开后降到 30 分钟');
});

test('定时器总数不增加：不新增常驻定时器，只改已有取数定时间隔', async t => {
  const counts = watchTimersAndProcesses(t);
  const { a, advance } = makeFixture(t, { noTimer: false });

  a.startTimers();
  assert.equal(a.timers.length, 2, '原有定时器 2 个（tick + 首次 15s；收答器包1#E 起有活才转，不常驻）');
  const intervalsAfterStart = counts.intervals;
  const timeoutsAfterStart = counts.timeouts;
  assert.equal(intervalsAfterStart, 1, '常驻 setInterval 仅 1 个（tick）');
  assert.equal(timeoutsAfterStart, 1, '首次延迟 setTimeout 仅 1 个');

  // 处于 8 天未开档 → tick → 打开页恢复 10 分钟并补取 → 再 tick：期间不新增任何定时器
  a.saveState({ pageOpenedAt: WORKDAY_1000 - 8 * DAY_MS });
  a.write('raw-' + D.dayKey(WORKDAY_1000) + '.json', makeSnap(WORKDAY_1000));
  advance(15 * MIN);
  await a.tick();
  a.notePageOpen();
  advance(10 * MIN);
  await a.tick();

  assert.equal(a.timers.length, 2, 'timers 数组长度不增加');
  assert.equal(counts.intervals, intervalsAfterStart, '未新增任何 setInterval');
  assert.equal(counts.timeouts, timeoutsAfterStart, '未新增任何 setTimeout');

  a.close();
  assert.equal(a.timers.length, 0, '关闭后清空全部定时器');
});
