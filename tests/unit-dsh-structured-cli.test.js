'use strict';
// 启动无进展判失败、首句保护（画面静止）、接回会话核对、结束终端并确认退出；managed=false 行为不变。
// 用假 PTY 代替 node-pty；观察插件的事件直接喂给 observe()。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ptyHost = require('../core/pty-host');
const { DshCliSession, dshLockBusyText } = require('../core/dsh-cli-session');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let nextPid = 3_900_000;

class FakePty {
  constructor() { this.pid = nextPid++; this.dataCbs = []; this.exitCbs = []; this.killed = 0; }
  onData(cb) { this.dataCbs.push(cb); return { dispose: () => {} }; }
  onExit(cb) { this.exitCbs.push(cb); return { dispose: () => {} }; }
  write() {}
  resize() {}
  kill() { this.killed++; setTimeout(() => this.exit({ exitCode: 1 }), 5); }
  data(text) { for (const cb of this.dataCbs) cb(text); }
  exit(info) { if (this.exited) return; this.exited = true; for (const cb of this.exitCbs) cb(info); }
}

function harness(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-struct-cli-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-struct-cwd-'));
  const original = ptyHost.spawnPty;
  const pty = new FakePty();
  ptyHost.spawnPty = () => pty;
  const session = new DshCliSession({ id: 'hub-1', kind: 'deepseek-acp', home, cwd, resumeId: 'sid-A',
    launch: { command: 'x', args: [], env: {} }, managedByChannel: true, watchdogTickMs: 20, ...extra });
  const errors = [];
  session.on('action-error', message => errors.push(message));
  t.after(() => {
    ptyHost.spawnPty = original;
    try { session.kill(); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const servers = sessionId => {
    const file = path.join(home, '.dsh-tui', 'inject', 'servers.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([{ pid: pty.pid, sessionId, cwd }]));
  };
  const bound = (sessionId = 'sid-A') => session.observe({ type: 'bound', sessionId, cwd, events: [], status: 'idle' });
  return { session, pty, errors, servers, bound, home, cwd };
}

// 同步返回 start() 的 promise（先挂空 catch 防未处理拒绝）；测试里 await wait(10) 之后假 PTY 已经起好。
test('交接期间终端退出保留会话，用户关闭、休眠、普通终端和交接成功后的退出不留', t => {
  const { _channelHandoffExit } = require('../core/session-channel-wiring').methods;
  const { terminalSessionOptions } = require('../core/channel/adapters/dsh');
  const { session } = harness(t, terminalSessionOptions());
  const state = { phase: 'handing-off' };
  const manager = { _channelController: { has: id => id === 's', getState: () => state } };
  const keep = (entry, handle = session, id = 's') => _channelHandoffExit.call(manager, id, entry, handle);
  assert.equal(keep({}), true);
  assert.equal(keep({ closeRequestedAt: 1 }), false);
  assert.equal(keep({ suspendRequestedAt: 1 }), false);
  assert.equal(keep({}, session, 'other'), false);
  state.phase = 'active';
  assert.equal(keep({}), false);
});

test('普通群聊终端保留自己的退出处理', t => {
  const { _channelHandoffExit } = require('../core/session-channel-wiring').methods;
  const { session } = harness(t, { managedByChannel: false, groupTerminal: true });
  const manager = { _channelController: { has: () => true, getState: () => ({ phase: 'handing-off' }) } };
  assert.equal(_channelHandoffExit.call(manager, 's', {}, session), false);
});

function started(session) {
  const ready = session.start();
  ready.catch(() => {});
  return ready;
}
async function spawned(session) {
  for (let i = 0; i < 400 && !session.pty; i++) await wait(5);
  assert.ok(session.pty, '假 PTY 已起');
}

test('撞写锁的屏幕字样：立即返回 DSH_LOCK_BUSY，不等满启动时限，也不刷 action-error', async t => {
  const h = harness(t);
  const ready = started(h.session);
  await spawned(h.session);
  const at = Date.now();
  h.pty.data('\x1b[31mError: session sid-A is locked by another process\x1b[0m\r\n');
  await assert.rejects(ready, e => e.code === 'DSH_LOCK_BUSY' && e.suspected === false && /locked/.test(e.lockText));
  assert.ok(Date.now() - at < 500);
  assert.deepEqual(h.errors, []);
});

// 黄区真机原文（DSH 0.2.1-rc.2 + dsh-tui 0.16.1，不 close 直接 resume，3 次里 3 次；约 5.6 秒后退出码 1）。
const REAL_LOCK_TEXT = 'dsh-tui startup failed: dsh-tui: cannot resume session "sid-A": session "sid-A" is already owned by an active write handle — the stored log is unreadable or corrupt; no fresh session was started instead. Drop --resume to start fresh, or repair the session log first.';

test('真机撞锁原文分两段到达再退出：归为 DSH_LOCK_BUSY，「startup failed」延时报错与退出码 1 都不覆盖原因', async t => {
  const h = harness(t);
  const ready = started(h.session);
  await spawned(h.session);
  h.session.observe({ type: 'ready' });
  h.pty.data('\x1b[31m' + REAL_LOCK_TEXT.slice(0, 40));
  h.pty.data(REAL_LOCK_TEXT.slice(40) + '\x1b[0m\r\n');
  await assert.rejects(ready, e => e.code === 'DSH_LOCK_BUSY' && e.suspected === false && /active write handle/.test(e.lockText));
  h.pty.exit({ exitCode: 1 });
  await wait(1700);
  assert.match(h.session.runtime.reason, /写入锁/);
  assert.deepEqual(h.errors, []);
});

test('ready 之后迟迟不 bound：按疑似撞锁快速返回 DSH_LOCK_BUSY', async t => {
  const h = harness(t, { boundAfterReadyMs: 80 });
  const ready = started(h.session);
  await spawned(h.session);
  h.pty.data('dsh starting');
  h.session.observe({ type: 'ready' });
  await assert.rejects(ready, e => e.code === 'DSH_LOCK_BUSY' && e.suspected === true);
  assert.deepEqual(h.errors, []);
});

test('就绪前退出：DSH_EXITED 带退出码；输出里有撞锁字样时归为 DSH_LOCK_BUSY', async t => {
  const h = harness(t);
  const ready = started(h.session);
  await spawned(h.session);
  h.pty.exit({ exitCode: 3 });
  await assert.rejects(ready, e => e.code === 'DSH_EXITED' && e.exitCode === 3);
  assert.deepEqual(h.errors, []);
  const h2 = harness(t);
  const ready2 = started(h2.session);
  await spawned(h2.session);
  h2.session.output = '会话正在被其他终端占用';
  h2.pty.exit({ exitCode: 2 });
  await assert.rejects(ready2, e => e.code === 'DSH_LOCK_BUSY' && e.exitCode === 2);
});

test('启动无进展：超过 launchStallMs 没有任何输出或事件即失败，不等满 150 秒', async t => {
  const h = harness(t, { launchStallMs: 100 });
  const ready = started(h.session);
  const at = Date.now();
  await assert.rejects(ready, { code: 'DSH_START_STALLED' });
  assert.ok(Date.now() - at < 5000);
  assert.deepEqual(h.errors, []);
});

test('首句保护：三个就绪信号到齐但开场动画还在刷，等画面静止后才就绪', async t => {
  const h = harness(t, { readyQuietMs: 200 });
  let readyAt = 0;
  const ready = started(h.session).then(() => { readyAt = Date.now(); });
  await spawned(h.session);
  h.session.observe({ type: 'ready' });
  h.servers('sid-A');
  h.pty.data('说点什么 ❯');
  h.bound();
  let lastData = 0;
  for (let i = 0; i < 8; i++) { await wait(30); h.pty.data('探'); lastData = Date.now(); }
  assert.equal(readyAt, 0, '动画还在刷时不就绪');
  await ready;
  assert.ok(readyAt - lastData >= 180, `静止 ${readyAt - lastData} ms 后才就绪`);
  assert.equal(h.session.runtime.connection, 'connected');
});

test('一直不静止时最多多等 readyQuietMaxMs，不卡死', async t => {
  const h = harness(t, { readyQuietMs: 10000, readyQuietMaxMs: 150 });
  const ready = started(h.session);
  await spawned(h.session);
  h.session.observe({ type: 'ready' });
  h.servers('sid-A');
  h.pty.data('❯');
  h.bound();
  const spinner = setInterval(() => h.pty.data('.'), 20);
  t.after(() => clearInterval(spinner));
  await ready;
  clearInterval(spinner);
});

test('接回的不是原会话：DSH_SESSION_MISMATCH，不当作就绪', async t => {
  const h = harness(t);
  const ready = started(h.session);
  await spawned(h.session);
  h.session.observe({ type: 'ready' });
  h.pty.data('❯');
  assert.throws(() => h.bound('sid-OTHER'), { code: 'DSH_SESSION_MISMATCH' });
  h.session.fail(Object.assign(new Error('DSH 恢复身份不一致，消息未发送'), { code: 'DSH_SESSION_MISMATCH' }));
  await assert.rejects(ready, { code: 'DSH_SESSION_MISMATCH' });
  assert.deepEqual(h.errors, []);
});

test('结束终端并确认进程退出；Hub 自己结束不刷 action-error', async t => {
  const h = harness(t);
  const ready = started(h.session);
  await spawned(h.session);
  const result = await h.session.killAndWait(1000);
  assert.equal(result.exited, true);
  assert.equal(result.pid, h.pty.pid);
  assert.equal(h.pty.killed, 1);
  await assert.rejects(ready);
  assert.deepEqual(h.errors, []);
});

test('managed=false：旧终端不做撞锁识别和画面静止，行为不变', async t => {
  const h = harness(t, { managedByChannel: false });
  const ready = started(h.session);
  await spawned(h.session);
  h.pty.data('session sid-A is locked by another process');
  h.session.observe({ type: 'ready' });
  h.servers('sid-A');
  h.pty.data('❯');
  h.bound();
  const spinner = setInterval(() => h.pty.data('.'), 20);
  t.after(() => clearInterval(spinner));
  await ready;
  clearInterval(spinner);
  assert.equal(h.session.runtime.connection, 'connected');
  h.session.kill();
  assert.equal(h.errors.length, 1, '旧终端被结束照旧报一次');
});

test('撞锁字样识别：常见中英文写法都认，普通输出不误认', () => {
  assert.ok(dshLockBusyText('Error: session abc is locked by pid 12'));
  assert.ok(dshLockBusyText('another writer holds the session lock'));
  assert.ok(dshLockBusyText('会话已被锁定'));
  assert.ok(dshLockBusyText(REAL_LOCK_TEXT));
  assert.equal(dshLockBusyText('说点什么 ❯ 探索代码之境'), '');
  assert.equal(dshLockBusyText('Loading 120 plugins… done'), '');
});

test('底层终端启动抛错，发一次退出信号，重复关闭不再发', async t => {
  const { session } = harness(t);
  const exits = [];
  session.on('exit', info => exits.push(info));
  ptyHost.spawnPty = () => { throw new Error('无法启动底层终端'); };
  await assert.rejects(session.start(), /无法启动底层终端/);
  session.kill();
  await Promise.resolve();
  assert.equal(exits.length, 1);
  assert.equal(exits[0].exitCode, 1);
  assert.ok(session.closed);
});

test('日志还在准备时关闭不遗留启动进程，不挡住关窗', async t => {
  const { session, pty } = harness(t);
  const exits = [];
  session.on('exit', info => exits.push(info));
  const pending = session.start();
  session.kill();
  await assert.rejects(pending, /关闭/);
  session.kill();
  await wait(10);
  assert.equal(exits.length, 1);
  assert.equal(pty.killed, 0);
  assert.ok(!session.pty);
});
