'use strict';
// w3 登录中心 ↔ 会议室：开关文件（租约 / 代际 / 测试钩子）与「登录 w3 并重试」只重放一次、且必须是同一件事（复审 Codex ③④）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { RoomBooking } = require('../core/company-assistant/rooms');
const { createRoomBridge, LEASE_MS } = require('../main/w3-room-bridge');

const stamp = n => { const d = new Date(n), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

function fakeCenter(now) {
  const bus = new EventEmitter();
  const c = {
    st: { state: 'need-login', paused: false, lastConfirmedAt: 0, enabled: true },
    logins: 0, reports: [], bridge: null, block: false,
    status: () => ({ ...c.st }), enabled: () => c.st.enabled,
    login: () => { c.logins += 1; c.st = { ...c.st, state: 'logging-in' }; return c.status(); },
    loginOk: () => { c.st = { ...c.st, state: 'ok', paused: false, lastConfirmedAt: now() }; bus.emit('login-ok', c.status()); },
    loginFailed: () => { c.st = { ...c.st, state: 'need-login', reason: 'cancelled' }; bus.emit('login-failed', c.status()); },
    reportNeedLogin: f => { c.reports.push(f); },
    paths: { profile: 'D:/x/w3-login/edge-profile', lock: 'D:/x/w3-login/profile.lock' },
    testBlockXgate: () => c.block,
    setRoomBridge: b => { c.bridge = b; },
    on: (e, f) => bus.on(e, f), off: (e, f) => bus.off(e, f),
  };
  return c;
}

function rig(t, { daemon = false, startAt = new Date(2026, 10, 16, 12, 1).getTime() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-w3-'));
  let now = startAt;
  const deps = { dataDir: root, noTimer: true, noTools: true, powerSaveBlocker: {}, roomHome: root, roomDownloader: null, now: () => now };
  const a = new CompanyAssistant(deps), ops = [];
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'hub-control'), { recursive: true });
  const helper = { protocol: 1, at: now, running: daemon, mode: daemon ? 'daemon' : null, rules: { 优先会议室: ['上海 R1'], 开始时间: '14:00' },
    preferences: { 抢订设置: { 开放时间: '12:00:00' } }, capabilities: ['full-ui', 'advance-days', 'shared-w3-profile'],
    loginState: null, loginProfileKind: null, loginReason: null, loginFailedAt: 0, sharedGeneration: 1 };
  const history = [];
  const write = () => { helper.at = now; helper.history = history; fs.writeFileSync(path.join(root, 'hub-control/status.json'), JSON.stringify(helper)); fs.writeFileSync(path.join(root, 'booking_history.json'), JSON.stringify(history)); };
  let failOnce = false;
  const command = async (op, args, opts) => {
    ops.push({ op, args, opts });
    if (op === 'once' && failOnce) throw new Error('秘书尚未回报结果');
    helper.running = op !== 'pause'; helper.mode = op === 'start' ? 'daemon' : op === 'once' ? 'once' : null; write(); return {};
  };
  a.rooms.command = command;
  a.setSettings({ rooms: { enabled: daemon } });
  a.saveState({ roomSeen: [] });
  const center = fakeCenter(() => now);
  center.on('login-failed', () => a.rooms.w3LoginFailed());
  a.rooms.setW3({ status: center.status, login: center.login, reportNeedLogin: center.reportNeedLogin, writeFlag: () => null });
  const failShared = (reason = 'password-page', kind = 'shared', manual = true) => {
    history.push({ 日期: '2026-11-23', 时间: '14:00 起 1h0m', 时间戳: stamp(now), 状态: '错误', 备注: '登录失效：页面停在了登录页' });
    Object.assign(helper, { loginState: false, loginProfileKind: kind, loginReason: reason, loginFailedAt: now, running: daemon, mode: daemon ? 'daemon' : null });
    helper.sharedManualRetry = manual ? { record: history.at(-1), generation: helper.sharedGeneration, rules: structuredClone(helper.rules) } : null;
    write();
  };
  write();
  return { a, ops, helper, history, center, failShared, write, root,
    advance: ms => { now += ms; write(); }, idle: () => { helper.running = false; helper.mode = null; write(); },
    add: (状态, 备注 = '') => { history.push({ 日期: '2026-11-23', 时间: '14:00 起 1h0m', 时间戳: stamp(now), 状态, 备注 }); write(); },
    failOnce: v => { failOnce = v; },
    replaceRooms: () => { a.rooms.close(); a.rooms = new RoomBooking(a, deps); a.rooms.command = command; a.rooms.setW3({ status: center.status, login: center.login, reportNeedLogin: center.reportNeedLogin, writeFlag: () => null }); } };
}

test('共享资料停在登录页：页面给「w3 未登录」，胶囊只报一次；点「登录 w3 并重试」登上后只重放一次预订', async t => {
  const r = rig(t);
  r.failShared();
  await r.a.rooms.tick(); await r.a.rooms.tick();
  assert.deepEqual(r.center.reports, ['rooms'], '同一次失败只报一次');
  assert.equal(r.a.rooms.status().w3.needLogin, true);
  const res = r.a.rooms.loginW3({ retry: true });
  assert.equal(res.w3RetryArmed, true);
  assert.equal(r.center.logins, 1);
  await r.a.rooms.tick();
  assert.equal(r.ops.length, 0, '还没登上不重试');
  r.advance(20000); r.center.loginOk(); r.helper.loginState = null; r.write();
  await r.a.rooms.tick();
  assert.deepEqual(r.ops.map(x => x.op), ['once']);
  assert.deepEqual(r.ops[0].args.w3Retry, { generation: 1, target: '2026-11-23', rules: r.helper.rules });
  assert.equal(r.a.rooms.status().w3.retry.phase, 'booking');
  await r.a.rooms.tick(); await r.a.rooms.tick();
  assert.equal(r.ops.length, 1, '回执前后都不会再发');
  r.idle(); r.advance(30000); r.add('成功', '已订到 R1');
  await r.a.rooms.tick();
  assert.match(r.a.rooms.status().w3.retry.result, /重试结果：成功/);
  r.replaceRooms(); await r.a.rooms.tick();
  assert.equal(r.ops.length, 1);
});

test('cancelling the requested sign-in ends the room retry and a later sign-in cannot submit it', async t => {
  const r = rig(t);
  r.failShared();
  assert.equal(r.a.rooms.loginW3({ retry: true }).w3RetryArmed, true);
  r.center.loginFailed();
  assert.equal(r.a.rooms.status().w3.retry.phase, 'done');
  assert.match(r.a.rooms.status().w3.retry.result, /已取消自动重试/);
  r.advance(100);
  r.center.loginOk();
  await r.a.rooms.tick();
  assert.deepEqual(r.ops, []);
});

test('stale helper failure does not restart a check or block a newly signed-in room retry', async t => {
  const r = rig(t);
  r.failShared();
  assert.equal(r.a.rooms.loginW3({ retry: true }).w3RetryArmed, true);
  r.advance(1000);
  r.center.loginOk();
  await r.a.rooms.tick();
  assert.deepEqual(r.center.reports, []);
  assert.deepEqual(r.ops.map(x => x.op), ['once']);
});

test('组件自己的资料、网络超时、或已订到：不记自动重试（只登录）', async t => {
  for (const [reason, kind] of [['password-page', 'own'], ['timeout', 'shared'], ['net-error', 'shared']]) {
    const r = rig(t);
    r.failShared(reason, kind);
    await r.a.rooms.tick();
    assert.equal(r.center.reports.length, 0, `${kind}/${reason} 不报 w3 未登录`);
    assert.equal(r.a.rooms.loginW3({ retry: true }).w3RetryArmed, false);
    r.center.loginOk(); await r.a.rooms.tick();
    assert.equal(r.ops.length, 0);
    if (reason !== 'password-page') assert.equal(r.a.rooms.status().w3.netIssue, true);
  }
  const r = rig(t);
  r.add('成功', '已订到'); r.advance(1000); r.failShared();
  assert.equal(r.a.rooms.loginW3({ retry: true }).w3RetryArmed, false, '这一天已订到');
});

test('登录期间改了规则、跨过午夜、等太久、或用户自己又订过：放弃重试并说明原因', async t => {
  const cases = [
    ['规则', r => { r.helper.rules = { ...r.helper.rules, 开始时间: '15:00' }; r.write(); }, /规则已修改/],
    ['跨日', r => { r.advance(3 * 60000); }, /目标日期已变/, new Date(2026, 10, 16, 23, 58).getTime()],
    ['超时', r => { r.advance(11 * 60000); }, /用时过长/],
    ['代际', r => { r.helper.sharedGeneration += 1; r.write(); }, /登录资料已变/],
    ['又订过', r => { r.add('满员', '候选全部被占'); }, /又预订过一次/],
  ];
  for (const [name, mutate, want, startAt] of cases) {
    const r = rig(t, startAt ? { startAt } : {});
    r.failShared();
    assert.equal(r.a.rooms.loginW3({ retry: true }).w3RetryArmed, true, name);
    mutate(r);
    r.center.loginOk(); await r.a.rooms.tick();
    assert.equal(r.ops.filter(x => x.op === 'once').length, 0, name);
    assert.match(r.a.rooms.status().w3.retry.result, want, name);
  }
});

test('守护在跑：先内部暂停，重试结束后照原样恢复守护', async t => {
  const r = rig(t, { daemon: true });
  r.failShared();
  r.a.rooms.loginW3({ retry: true });
  r.center.loginOk();
  await r.a.rooms.tick();
  assert.deepEqual(r.ops.map(x => x.op), ['pause']);
  await r.a.rooms.tick();
  assert.deepEqual(r.ops.map(x => x.op), ['pause', 'once']);
  r.idle(); r.add('成功', '已订到'); await r.a.rooms.tick(); await r.a.rooms.tick();
  assert.deepEqual(r.ops.map(x => x.op), ['pause', 'once', 'start']);
});

test('回执丢失：先落盘已派出，不会发第二次', async t => {
  const r = rig(t);
  r.failShared();
  r.a.rooms.loginW3({ retry: true });
  r.center.loginOk(); r.failOnce(true);
  await r.a.rooms.tick();
  r.failOnce(false); r.replaceRooms();
  await r.a.rooms.tick(); await r.a.rooms.tick();
  assert.equal(r.ops.filter(x => x.op === 'once').length, 1);
  assert.match(r.a.rooms.status().w3.retry.result, /结果尚未确认/);
  assert.equal(r.a.rooms.loginW3().w3RetryArmed, false);
});

test('定时任务、没有确认写阶段的旧记录、取消或登出均不重放', async t => {
  const scheduled = rig(t);
  scheduled.failShared('password-page', 'shared', false);
  assert.equal(scheduled.a.rooms.loginW3().w3RetryArmed, false);
  for (const cancel of [r => r.a.rooms.cancelW3Retry(), r => { r.center.st.paused = true; }]) {
    const r = rig(t);
    r.failShared();
    assert.equal(r.a.rooms.loginW3().w3RetryArmed, true);
    r.center.loginOk();
    cancel(r);
    await r.a.rooms.tick();
    assert.equal(r.ops.length, 0);
  }
});

test('开关文件：只在组件目录存在时写；暂停 / 关闭让代际加 1；带租约与本进程号；测试钩子只在隔离目录内生效；退出前等组件放手', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-bridge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 1_000_000, home = path.join(root, 'meeting-room'), helper = null;
  const center = fakeCenter(() => now);
  const rooms = { home: () => home, helper: () => helper };
  const timers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const b = createRoomBridge({ center, rooms, dataDir: root, now: () => now, timers, pid: 4242, ackMs: 300, pollMs: 20 });
  assert.equal(b.start(), null, '组件目录还没有：不建、不写');
  assert.equal(typeof center.bridge.write, 'function');
  fs.mkdirSync(home);
  const w1 = b.write();
  assert.equal(w1.enabled, true); assert.equal(w1.hubPid, 4242); assert.equal(w1.leaseUntil, now + LEASE_MS);
  assert.equal(w1.profileDir, center.paths.profile); assert.equal(w1.testBlockXgate, false);
  const g1 = w1.generation;
  assert.equal(b.write().generation, g1, '没变化不加代际');
  center.st.paused = true;
  assert.equal(b.write().generation, g1 + 1);
  center.st.enabled = false;
  assert.equal(b.write().generation, g1 + 2);
  const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'hub-control', 'shared-profile.json'), 'utf8'));
  assert.equal(onDisk.enabled, false);
  assert.ok(!JSON.stringify(onDisk).match(/cookie|token|password/i), '不写凭据');
  center.block = true;
  assert.equal(b.write().testBlockXgate, true, '组件目录在隔离数据目录里');
  home = path.join(os.tmpdir(), 'room-bridge-outside-' + process.pid); fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(b.write().testBlockXgate, false, '组件目录在数据目录外：不传测试钩子');
  now += 5000; center.loginOk();
  assert.equal(JSON.parse(fs.readFileSync(b.file(), 'utf8')).lastLoginOkAt, now);
  helper = { sharedInUse: true };
  setTimeout(() => { helper = { sharedInUse: false }; }, 60);
  assert.equal(await b.ack(), true);
  helper = { sharedInUse: true };
  const realNow = Date.now; now = 0;
  const b2 = createRoomBridge({ center, rooms, dataDir: root, timers, pid: 1, ackMs: 100, pollMs: 20 });
  assert.equal(await b2.ack(), false, '等不到确认：返回 false（中心随后仍要拿资料锁才删）');
  assert.equal(Date.now, realNow);
  b.stop();
});

test('后台确认让路：守护在跑且离放号 10 分钟内 / 放号后 5 分钟内、组件正在用共享资料或正在立即抢时，静默确认不占资料锁', () => {
  let now = new Date(2026, 11, 6, 11, 55).getTime(), helper = { running: true, mode: 'daemon' };
  const center = fakeCenter(() => now);
  const rooms = { home: () => '', helper: () => helper, status: () => ({ schedule: { openTime: '12:00:00' } }) };
  const b = createRoomBridge({ center, rooms, dataDir: os.tmpdir(), now: () => now, timers: { setInterval: () => ({ unref() {} }), clearInterval() {} } });
  assert.equal(b.quiet(), true, '放号前 5 分钟');
  now = new Date(2026, 11, 6, 12, 4).getTime(); assert.equal(b.quiet(), true, '放号后 4 分钟');
  now = new Date(2026, 11, 6, 12, 30).getTime(); assert.equal(b.quiet(), false);
  helper = { running: false }; now = new Date(2026, 11, 6, 11, 55).getTime(); assert.equal(b.quiet(), false, '守护没开：不让路');
  helper = { sharedInUse: true }; assert.equal(b.quiet(), true);
  helper = { running: true, mode: 'once' }; now = new Date(2026, 11, 6, 15, 0).getTime(); assert.equal(b.quiet(), true);
});
