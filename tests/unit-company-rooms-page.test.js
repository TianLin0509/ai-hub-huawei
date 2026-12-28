'use strict';
const { roomReadiness } = require('../renderer/company-rooms-page');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const component = require('../core/company-assistant/room-component');
const { RoomBooking } = require('../core/company-assistant/rooms');
const { registerCompanyAssistantIpc } = require('../main/ipc/company-assistant-handlers');
const bundle = path.resolve(__dirname, '../core/company-assistant/room-component');

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-page-unit-'));
  const now = Date.UTC(2026, 10, 3, 12);
  let state = {}, settings = { rooms: { enabled: false } };
  const assistant = { dir: root, now: () => now, changed() {}, state: () => state,
    settings: () => settings, saveState: patch => { state = { ...state, ...patch }; },
    setSettings: patch => { settings = { ...settings, rooms: { ...settings.rooms, ...patch.rooms } }; } };
  const rooms = new RoomBooking(assistant, { roomHome: root, roomDownloader: null, noTimer: true });
  assistant.rooms = rooms;
  const write = (relative, value) => {
    const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), 'utf8'); return file;
  };
  t.after(() => {
    rooms.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('room-page-unit-'));
    assert.equal(fs.lstatSync(root).isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, now, assistant, rooms, write };
}

test('signed room adapter is version 2.2.3 and the shipped payload matches its hash', () => {
  const manifest = component.manifest(path.join(bundle, 'control.json'));
  assert.equal(manifest.version, '2.2.3');
  assert.ok(component.verified(path.join(bundle, manifest.code.file), manifest.code));
});

test('modified control manifest fails signature verification', t => {
  const f = rig(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'control.json'), 'utf8'));
  manifest.version = '2.1.99';
  assert.throws(() => component.manifest(f.write('tampered.json', manifest)), /签名/);
});

test('details preserve original history and never claim an unchecked login is valid', t => {
  const f = rig(t);
  const history = Array.from({ length: 60 }, (_, i) => ({ id: i, 状态: '成功' }));
  f.write('booking_history.json', history);
  f.write('hub-control/status.json', { protocol: 1, at: f.now, running: false, loginState: 'unknown',
    preferences: { 抢订设置: { 最大重试次数: 6 } }, logs: ['ready'], version: '2.1.2' });
  const detail = f.rooms.details();
  assert.equal(detail.connected, true);
  assert.equal(detail.loginState, 'unknown');
  assert.equal(detail.history.length, 50);
  assert.deepEqual(detail.history[0], history[10]);
  assert.deepEqual(detail.preferences, { 抢订设置: { 最大重试次数: 6 } });
  assert.deepEqual(detail.logs, ['ready']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, 'booking_history.json'), 'utf8')), history);
});

test('malformed original history reports failure and preserves the file', t => {
  const f = rig(t), file = f.write('booking_history.json', { unexpected: 'keep me' });
  const original = fs.readFileSync(file, 'utf8');
  assert.throws(() => f.rooms.details(), /历史格式/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('stale helper status cannot keep the page in a busy or running state', t => {
  const f = rig(t);
  f.write('hub-control/status.json', { protocol: 1, at: f.now - 31000, running: true,
    controlBusy: 'read-rooms', loginState: 'unknown', history: [] });
  const detail = f.rooms.details();
  assert.equal(detail.connected, false);
  assert.equal(detail.running, false);
  assert.equal(detail.controlBusy, null);
});

test('booking once, test messages and pending removal require a user action before starting any helper', async t => {
  const f = rig(t); let started = false;
  f.rooms.ensure = async () => { started = true; };
  for (const op of ['once', 'test-message', 'remove-pending']) {
    await assert.rejects(f.rooms.command(op), /亲自执行/);
  }
  assert.equal(started, false);
});

test('advanced settings cannot be changed by a background caller', async t => {
  const f = rig(t); let started = false;
  f.rooms.ensure = async () => { started = true; };
  for (const field of ['抢订设置', '会后动作', '系统', '高级']) {
    await assert.rejects(f.rooms.command('configure', { [field]: {} }), /亲自修改/);
  }
  assert.equal(started, false);
});

test('an explicit user action sends one request and matches its reply without replay', async t => {
  const f = rig(t); let prepared = 0, requests = [];
  f.rooms.ensure = async ({ user }) => { assert.equal(user, true); prepared++; };
  const timer = setInterval(() => {
    const dir = path.join(f.root, 'hub-control/requests');
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
      const request = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (requests.some(x => x.id === request.id)) continue;
      requests.push(request);
      f.write('hub-control/replies/' + name, { requestId: request.id, ok: true, receipt: 'local fixture' });
    }
  }, 10);
  try {
    const result = await f.rooms.command('once', {}, { user: true });
    assert.equal(result.ok, true); assert.equal(result.receipt, 'local fixture');
    assert.equal(prepared, 1); assert.equal(requests.length, 1); assert.equal(requests[0].op, 'once');
  } finally { clearInterval(timer); }
});

test('busy helpers are never terminated during reconnect', async () => {
  for (const flags of [{ running: true }, { loginBusy: true }, { controlBusy: 'read-rooms' }]) {
    await assert.rejects(component.stopManagedHelper({ pid: process.pid, ...flags }, process.execPath), /先停止/);
  }
});

test('a newer connected helper is preserved instead of being downgraded', async t => {
  const f = rig(t); let started = false;
  f.write('hub-control/status.json', { protocol: 1, at: f.now, version: '2.3.0', running: false });
  f.rooms.ensure = async () => { started = true; };
  await assert.rejects(f.rooms.reconnect(), /较新/);
  assert.equal(started, false);
});

test('room page IPC keeps explicit user intent and the original command payload', async t => {
  const f = rig(t), handlers = new Map(); let received;
  f.rooms.command = async (...args) => { received = args; return { ok: true }; };
  registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) }, f.assistant);
  const request = { op: 'configure', rules: { 优先会议室: [], 高级: { 浏览器: 'Edge' } } };
  const callback = handlers.get('company-assistant:room-command');
  assert.equal(typeof callback, 'function');
  assert.deepEqual(await callback(null, request), { ok: true });
  assert.deepEqual(received, [request.op, request.rules, { user: true }]);
});

test('空计划或明确登录失效不可启动，重启后的未检查状态允许组件自动预检', () => {
  assert.deepEqual(roomReadiness({}, {}), { plan: false, login: false, missing: 2, ready: false });
  assert.deepEqual(roomReadiness({ 优先会议室: ['会议室 A'] }, {}), { plan: true, login: false, missing: 1, ready: true });
  assert.equal(roomReadiness({ 优先会议室: ['会议室 A'] }, { loginState: null, loginNeeded: false }).ready, true);
  assert.equal(roomReadiness({ 优先会议室: ['会议室 A'] }, { loginState: false }).ready, false);
  assert.equal(roomReadiness({ 优先会议室: ['会议室 A'] }, { loginState: null, loginNeeded: true }).ready, false);
  assert.equal(roomReadiness({ 优先会议室: ['会议室 A'] }, { loginState: true }).ready, true);
  assert.equal(roomReadiness({ 优先会议室: ['  '] }, { loginState: true }).ready, false);
  assert.equal(roomReadiness({ 优先会议室: ['会议室 A'] }, { loginState: true, loginNeeded: true }).ready, false);
});

test('「从页面读取」停在登录页时，旁边给「登录」按钮和不必开免密的说明；别的错误只给重新读取', () => {
  const { roomPickerHtml } = require('../renderer/company-rooms-page');
  // 组件（engine.py wait_for_form）实际回的两种登录类错误
  for (const error of ['页面停在了登录页', '等了 45 秒仍没看到预定表单（可能登录已失效，或内网/VPN 没连上）']) {
    const html = roomPickerHtml({ state: 'error', names: [], error });
    assert.match(html, /data-cr-op="login"/);
    assert.match(html, /工号密码或扫码/);
    assert.match(html, /不必开免密/);
    assert.match(html, /data-cr-op="read-rooms"/);
  }
  // 浏览器资料夹被占用的提示里也有「登录」二字，但不是登录问题，不给登录按钮
  for (const error of ['登录用的浏览器资料夹正被另一个浏览器窗口占用，请关掉它后重试', '找不到可用的浏览器（Edge、Chrome 都没启动成功）：x']) {
    const html = roomPickerHtml({ state: 'error', names: [], error });
    assert.doesNotMatch(html, /data-cr-op="login"/);
    assert.match(html, /data-cr-op="read-rooms"/);
  }
  assert.match(roomPickerHtml({ state: 'running' }), /正在读取/);
  const done = roomPickerHtml({ state: 'done', names: ['A101', 'B<2>'] }, ['A101']);
  assert.match(done, /data-cr-found="A101" disabled/);
  assert.match(done, /B&lt;2&gt;/);
  assert.equal(roomPickerHtml({}), '');
});

test('抢订计划一句话说明：写清什么时候抢、抢哪天哪个时段、按什么顺序', () => {
  const { planSummary } = require('../renderer/company-rooms-page');
  const s = planSummary({ days: [1, 3], span: '14:00–15:00', rooms: ['A101', 'B202'], advanceDays: 7, openTime: '12:00:00' });
  assert.match(s, /每天 12:00 放号时，如果 7 天后那天是周一、周三，就替你预订那天 14:00–15:00 的会议室，按 A101 → B202 的顺序，前一间被抢走就换下一间/);
  const missing = planSummary({ days: [], span: '', rooms: [], advanceDays: 3, openTime: '08:00:00' });
  assert.match(missing, /还差：勾选会议在周几、填开始时间和时长、添加至少一间会议室/);
  assert.match(missing, /3 天后/);
  assert.match(planSummary({ days: [1, 2, 3, 4, 5], span: '09:00–10:00', rooms: ['A'], openTime: '12:00' }), /如果 7 天后那天是周一至周五，就替你预订那天 09:00–10:00 的会议室/);
  assert.match(planSummary({ days: [7, 1, 2, 3, 4, 5, 6], span: '09:00–10:00', rooms: ['A'], openTime: '12:00' }), /每天 12:00 放号时，替你预订 7 天后那天 09:00–10:00 的会议室，按 A 的顺序。/);
  assert.match(planSummary({ days: [5], span: '09:00–10:00', rooms: ['A', 'B', 'C', 'D'], switchNext: false, openTime: '12:00' }), /A → B → C 等 4 间 的顺序，只抢第一间/);
});

test('会议室所在地域：Hub 把「地域」原样转给组件（之前不在允许的设置里会被拒）', async t => {
  const f = rig(t); const requests = [];
  f.rooms.ensure = async () => {};
  f.rooms.checkSchedule = () => {};
  const timer = setInterval(() => {
    const dir = path.join(f.root, 'hub-control/requests');
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
      const request = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (requests.some(x => x.id === request.id)) continue;
      requests.push(request);
      f.write('hub-control/replies/' + name, { requestId: request.id, ok: true });
    }
  }, 10);
  try {
    const area = { '国家/地区': '', 城市: '北京', 楼宇: '北研所B座' };
    await f.rooms.command('configure', { 地域: area }, { user: true });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].args, { 地域: area });
  } finally { clearInterval(timer); }
});

test('会议室页「所在地域」：默认全空、在计划页有三格输入，旧组件不支持时不发非空地域', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/company-rooms-page.js'), 'utf8');
  assert.match(src, /地域: \{ '国家\/地区': '', 城市: '', 楼宇: '' \}/);
  for (const k of ['国家/地区', '城市', '楼宇']) assert.ok(src.includes(`box('${k}'`), k);
  assert.match(src, /'抢订设置', '会后动作', '系统', '高级', '地域'\]\) draft\[key\]/);
  assert.match(src, /patch\.地域 && state\.connected && !state\.capabilities\?\.includes\('area'\)/);
});

test('「抢不到换下一间」说明写已备候选的实测速度，不再是旧的重载换房耗时', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/company-rooms-page.js'), 'utf8');
  assert.doesNotMatch(source, /20–30 秒/);
  assert.match(source, /抢不到换下一间', '首选被抢走时，自动换下一间（已提前备好的候选不到 1 秒就提交，没备好的约 15 秒）/);
});

test('已关闭状态下重复调用 close() 产生 0 条属性变更记录', () => {
  const { createCompanyRoomsPage } = require('../renderer/company-rooms-page');
  let mutations = 0;
  const mkClassList = () => {
    const set = new Set();
    return {
      add(c) { if (!set.has(c)) { set.add(c); mutations += 1; } },
      // 模拟浏览器真实 DOM 行为：classList.remove 即使类不存在也会触发 class 属性写回记录
      remove(c) { set.delete(c); mutations += 1; },
      toggle(c, force) {
        const want = force === undefined ? !set.has(c) : Boolean(force);
        if (want === set.has(c)) return want;
        if (want) set.add(c); else set.delete(c);
        mutations += 1;
        return want;
      },
      contains: c => set.has(c),
    };
  };
  const nav = {
    classList: mkClassList(), setAttribute() {}, addEventListener() {},
  };
  const document = {
    body: { classList: mkClassList(), append() {} },
    createElement: () => nav,
    getElementById: () => ({ after() {} }),
    addEventListener() {},
  };
  const window = { addEventListener() {}, removeEventListener() {} };
  const page = createCompanyRoomsPage({ document, window, ipcRenderer: { invoke: async () => ({ ok: true }) } });
  mutations = 0;
  page.close();
  page.close();
  assert.equal(mutations, 0, '已关闭状态下重复 close() 不应产生 class/hidden 属性变更');
});
