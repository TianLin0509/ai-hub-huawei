'use strict';
// Issue #22（2026-12-01）：会议室抢订中，点「打开登录」无法打开浏览器。
// 根因：登录失效多半是守护开抢前自检发现的，此时守护在跑，「打开登录」被灰掉、组件也拒绝任务中登录；
// 打开失败（浏览器资料夹被占用、Edge 起不来）的原因只写在组件日志里，界面照样说「请在打开的浏览器中完成登录」。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { loginFailure } = require('../core/company-assistant/rooms');

function rig(t, helper) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-room-login-'));
  const now = Date.now();
  const a = new CompanyAssistant({ dataDir: root, noTimer: true, noTools: true, powerSaveBlocker: {}, roomHome: root, now: () => now,
    roomPollMs: 5, roomStopWaitMs: 500, roomLoginPollMs: 5, roomLoginSettleMs: 50, roomLoginWatchMs: 2000 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'hub-control'));
  let cur = { protocol: 1, at: now, running: false, capabilities: ['full-ui'], ...helper };
  const write = patch => { cur = { ...cur, ...patch, at: now }; fs.writeFileSync(path.join(root, 'hub-control', 'status.json'), JSON.stringify(cur)); };
  write({});
  const calls = [];
  a.rooms.ensure = async () => a.rooms.status();
  a.rooms.applySchedule = async () => {};
  return { a, root, calls, write };
}
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise(r => setTimeout(r, 10)); return fn(); };

test('#22 守护在跑时点「打开登录」：先暂停守护、再开登录浏览器，登好后自动恢复守护', async t => {
  const { a, calls, write } = rig(t, { running: true, mode: 'daemon', loginNeeded: true, loginState: false });
  a.setSettings({ rooms: { enabled: true } });
  const real = a.rooms.command.bind(a.rooms);
  a.rooms.command = async (op, args, opts = {}) => {
    if (op === 'login' && !opts.internal) return real(op, args, opts);
    calls.push(op + (opts.internal ? ':internal' : ''));
    if (op === 'pause') write({ running: false });
    if (op === 'login') { write({ loginBusy: true, logs: '12:00 打开浏览器供你登录…\n' }); setTimeout(() => write({ loginBusy: false, loginNeeded: false, loginState: true, logs: '12:00 打开浏览器供你登录…\n12:01 登录成功，已看到预定表单\n' }), 60); }
    if (op === 'start') write({ running: true, mode: 'daemon' });
    return a.rooms.status();
  };
  const r = await a.rooms.command('login', {}, { user: true });
  assert.equal(r.loginOpened, true);
  assert.equal(r.pausedForLogin, true);
  assert.ok(await until(() => calls.includes('start')), '登好后恢复守护');
  assert.deepEqual(calls, ['pause:internal', 'login:internal', 'start']);
  assert.equal(a.rooms.status().loginIssue, null);
});

test('#22 返工 r1：连点两次「打开登录」只暂停一次、只开一次浏览器，登好后只恢复一次', async t => {
  const { a, calls, write } = rig(t, { running: true, mode: 'daemon', loginNeeded: true, loginState: false });
  a.setSettings({ rooms: { enabled: true } });
  const real = a.rooms.command.bind(a.rooms);
  a.rooms.command = async (op, args, opts = {}) => {
    if (op === 'login' && !opts.internal) return real(op, args, opts);
    calls.push(op + (opts.internal ? ':internal' : ''));
    if (op === 'pause') setTimeout(() => write({ running: false }), 30);
    if (op === 'login') { write({ loginBusy: true }); setTimeout(() => write({ loginBusy: false, loginNeeded: false, loginState: true, logs: '打开浏览器供你登录…\n登录成功，已看到预定表单\n' }), 60); }
    if (op === 'start') write({ running: true, mode: 'daemon' });
    return a.rooms.status();
  };
  const [r1, r2] = await Promise.all([a.rooms.command('login', {}, { user: true }), a.rooms.command('login', {}, { user: true })]);
  assert.equal(r1, r2, '第二次点击沿用第一次');
  assert.ok(await until(() => calls.includes('start')));
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(calls, ['pause:internal', 'login:internal', 'start']);
});

test('#22 返工 r1：第一次登录没成、还在盯结果时再点一次，守护照样在最后恢复（只恢复一次）', async t => {
  const { a, calls, write } = rig(t, { running: true, mode: 'daemon', loginNeeded: true, loginState: false });
  a.setSettings({ rooms: { enabled: true } });
  a.rooms.deps.roomLoginSettleMs = 400;
  const real = a.rooms.command.bind(a.rooms);
  let logins = 0;
  a.rooms.command = async (op, args, opts = {}) => {
    if (op === 'login' && !opts.internal) return real(op, args, opts);
    calls.push(op + (opts.internal ? ':internal' : ''));
    if (op === 'pause') write({ running: false });
    if (op === 'login' && ++logins === 1) write({ logs: '打开浏览器供你登录…\n打开登录浏览器失败：登录用的浏览器资料夹正被另一个浏览器窗口占用\n' });
    if (op === 'login' && logins === 2) { write({ loginBusy: true }); setTimeout(() => write({ loginBusy: false, loginNeeded: false, loginState: true, logs: '打开浏览器供你登录…\n登录成功\n' }), 60); }
    if (op === 'start') write({ running: true, mode: 'daemon' });
    return a.rooms.status();
  };
  await a.rooms.command('login', {}, { user: true });
  const second = await a.rooms.command('login', {}, { user: true });
  assert.equal(second.resumeAfterLogin, true, '第二次接过「登完恢复守护」');
  assert.ok(await until(() => calls.includes('start')));
  await new Promise(r => setTimeout(r, 600));
  assert.deepEqual(calls, ['pause:internal', 'login:internal', 'login:internal', 'start']);
});

test('#22 正在立即抢 / 测试填表时不打断，说清原因', async t => {
  const { a } = rig(t, { running: true, mode: 'once' });
  await assert.rejects(a.rooms.command('login', {}, { user: true }), /等这一轮结束再登录/);
});

test('#22 浏览器资料夹被占用：登录没打开的原因就地给出，下一步可重试', async t => {
  const { a, write } = rig(t, { loginNeeded: true, loginState: false });
  const real = a.rooms.command.bind(a.rooms);
  a.rooms.command = async (op, args, opts = {}) => {
    if (op === 'login' && !opts.internal) return real(op, args, opts);
    if (op === 'login') { write({ loginBusy: true }); setTimeout(() => write({ loginBusy: false, logs: '打开浏览器供你登录…\n打开登录浏览器失败：登录用的浏览器资料夹正被另一个浏览器窗口占用，请关掉它后重试\n' }), 30); }
    return a.rooms.status();
  };
  const r = await a.rooms.command('login', {}, { user: true });
  assert.equal(r.pausedForLogin, false);
  assert.ok(await until(() => a.rooms.status().loginIssue));
  const issue = a.rooms.status().loginIssue;
  assert.match(issue.reason, /浏览器还开着/);
  assert.match(issue.hint, /重试登录/);
});

test('#22 组件日志的几种结局翻成人话；登录成功不报', () => {
  assert.equal(loginFailure('打开浏览器供你登录…\n登录成功，已看到预定表单'), null);
  assert.match(loginFailure('打开浏览器供你登录…\n打开登录浏览器失败：找不到可用的浏览器（Edge、Chrome 都没启动成功）：x').reason, /Edge 和 Chrome 都没能启动/);
  assert.match(loginFailure('打开浏览器供你登录…\n登录窗口被关闭').reason, /被关掉/);
  assert.match(loginFailure('打开浏览器供你登录…\n等待登录超时（10 分钟）').reason, /10 分钟内没完成登录/);
  assert.match(loginFailure('打开浏览器供你登录…\n打开登录浏览器失败：Target page, context or browser has been closed').reason, /登录窗口被关掉了/, '打开途中关窗按关窗说（2026-12-04 审查 r2）');
  assert.match(loginFailure('打开浏览器供你登录…\n打开登录浏览器失败：net::ERR_FAILED').reason, /没能打开：net::ERR_FAILED/);
  assert.equal(loginFailure('旧日志：打开登录浏览器失败：x\n打开浏览器供你登录…\n登录成功'), null, '只看最近一次');
});

test('#22 返工 r2（M1）：为登录暂停守护期间，15 秒巡检不把「自动抢订」开关抹成关，也不趁机换组件', async t => {
  const { a, calls, write } = rig(t, { running: true, mode: 'daemon', loginNeeded: true, loginState: false });
  a.setSettings({ rooms: { enabled: true } });
  const real = a.rooms.command.bind(a.rooms);
  a.rooms.command = async (op, args, opts = {}) => {
    if (op === 'login' && !opts.internal) return real(op, args, opts);
    calls.push(op + (opts.internal ? ':internal' : ''));
    if (op === 'pause') write({ running: false });
    if (op === 'login') write({ loginBusy: false });   // 组件还没写出 loginBusy 的窗口
    return a.rooms.status();
  };
  let upgrades = 0; a.rooms.reconnect = async () => { upgrades++; };
  await a.rooms.command('login', {}, { user: true });
  assert.equal(a.rooms.loginBusyHere(), true);
  await a.rooms.tick();
  assert.equal(a.settings().rooms.enabled, true, '开关保留');
  assert.equal(upgrades, 0);
  assert.match(a.rooms.offBlocker(), /自动抢订还开着|正在登录/);
});

test('#22 返工 r2（M1）：登录途中 Hub 重启过——记号还在、组件登录已结束，巡检照约定恢复守护并清掉记号', async t => {
  const { a, calls, write } = rig(t, { running: false, loginNeeded: false, loginState: true });
  a.setSettings({ rooms: { enabled: true } });
  a.saveState({ roomLoginPause: Date.now() - 60000 });
  a.rooms.command = async (op, args, opts = {}) => { calls.push(op + (opts.internal ? ':internal' : '')); if (op === 'start') write({ running: true, mode: 'daemon' }); return a.rooms.status(); };
  await a.rooms.tick();
  assert.ok(calls.includes('start'), '恢复守护');
  assert.equal(a.settings().rooms.enabled, true);
  assert.equal(Number(a.state().roomLoginPause || 0), 0);
});
