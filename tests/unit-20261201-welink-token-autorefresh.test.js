'use strict';
// Issue #21（2026-12-01）：「已经登录了，但还显示登录已失效或尚未登录」。
// 根因：welink-cli 1.0.20 的用户令牌只有约 30 分钟，过期后 auth status 输出（exe 字符串核实）：
//   User Token:   EXPIRED
//   Hint:         Token will auto-refresh on next command.
// 登录其实还在（下一条命令自动续），Hub 却判成过期、提示扫码，还去跑扫码登录（auth login）。
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../core/company-assistant/welink');
const { AuthKeeper } = require('../core/company-assistant/auth-keeper');
const { connectionState } = require('../renderer/company-assistant-connection');

const EXPIRED_AUTO = 'Configuration:\n  Environment:  pro\n\nCredentials:\n  User Token:   EXPIRED\n  Hint:         Token will auto-refresh on next command.\n  UID: u1\n';
const VALID = 'Configuration:\n  Environment:  pro\n\nCredentials:\n  User Token:   valid (expires in 29m50s)\n  UID: u1\n';
const NOT_AUTH = 'Credentials:\n  Status:       not authenticated\n';

test('#21 解析：EXPIRED + 自动续提示 → refreshable（不是过期）；真实在线、真没登录照旧', () => {
  assert.deepEqual(W.loginState(EXPIRED_AUTO), { ok: false, reason: 'refreshable', refreshable: true, uid: 'u1' });
  assert.deepEqual(W.loginState(VALID), { ok: true, uid: 'u1' });
  assert.equal(W.loginState(NOT_AUTH).reason, 'expired');
  assert.equal(W.loginState('User Token:   EXPIRED\nUID: u1\n').reason, 'expired', '没有自动续提示仍按过期');
  assert.equal(W.loginState(EXPIRED_AUTO + 'Token expired and refresh token invalid. Please run: welink-cli auth login\n').reason, 'expired');
});

function keeper(script) {
  const calls = [];
  let store = {};
  const a = {
    read: (_n, d) => store.auth || d, write: (_n, v) => { store.auth = v; }, changed() {}, now: () => 1_000_000,
    publish: () => true, loginFlow: null, refresh: async () => ({}), accountMismatch: () => null, unknownRetryMs: 0,
    rawWelink: async args => { calls.push(args.join(' ')); return script(args, calls); },
  };
  return { k: new AuthKeeper(a), calls };
}

test('#21 令牌到期：先跑一条只读查询让 CLI 自己续，复核为在线；不跑扫码登录', async () => {
  let refreshed = false;
  const { k, calls } = keeper(args => {
    if (args[0] === 'auth' && args[1] === 'status') return { code: 0, stdout: refreshed ? VALID : EXPIRED_AUTO, stderr: '' };
    if (args[0] === 'im') { refreshed = true; return { code: 0, stdout: 'Token expired, refreshing...\nToken refreshed successfully\n{"code":0,"data":[]}', stderr: '' }; }
    if (args[1] === 'login') throw new Error('不应跑扫码登录');
    return { code: 0, stdout: '', stderr: '' };
  });
  const st = await k.check({ force: true, refresh: false });
  assert.equal(st.state, 'online');
  assert.equal(st.login.ok, true);
  assert.deepEqual(calls, ['auth status', 'im query-recent-conversation --count 1', 'auth status']);
  assert.equal(connectionState({ cliFound: true, auth: st }).kind, 'online', '界面显示已连接');
});

test('#21 刷新令牌也失效（真过期）：照原来走续期，界面提示扫码并给「重新检查」', async () => {
  const { k, calls } = keeper(args => {
    if (args[0] === 'auth' && args[1] === 'status') return { code: 0, stdout: EXPIRED_AUTO, stderr: '' };
    if (args[0] === 'im') return { code: 1, stdout: '', stderr: 'Token expired and refresh token invalid. Please run: welink-cli auth login' };
    if (args[1] === 'login') return { code: 1, stdout: '请使用 WeLink 扫码登录\n█▀▀▀▀▀█ ▄▄ █▀▀▀▀▀█\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'expired');
  assert.ok(calls.includes('auth login'), '真过期才去续期（扫码登录）');
  const c = connectionState({ cliFound: true, auth: st });
  assert.equal(c.kind, 'login');
  assert.equal(c.action, 'login');
  assert.equal(c.alt, 'refresh');
});

test('#21 返工 r1：认不出原因的续期失败连续 3 次 → 按过期显示扫码；中间续上过一次就重新计数', async () => {
  let mode = 'fail';
  const { k } = keeper(args => {
    if (args[0] === 'auth' && args[1] === 'status') return { code: 0, stdout: mode === 'ok' ? VALID : EXPIRED_AUTO, stderr: '' };
    if (args[0] === 'im') return { code: 1, stdout: '', stderr: 'something odd happened' };
    if (args[1] === 'login') return { code: 1, stdout: '请使用 WeLink 扫码登录\n█▀▀▀▀▀█ ▄▄ █▀▀▀▀▀█\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  let st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'error'); assert.equal(st.refreshFails, 1);
  st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'error'); assert.equal(st.refreshFails, 2);
  assert.notEqual(connectionState({ cliFound: true, auth: st }).kind, 'login', '前两次不叫人扫码');
  mode = 'ok';
  st = await k.check({ force: true, refresh: false });
  assert.equal(st.state, 'online'); assert.equal(st.refreshFails, 0, '续上后清零');
  mode = 'fail';
  for (let i = 0; i < 2; i++) st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'error', '清零后又只失败了 2 次');
  st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'expired', '连续第 3 次按过期处理');
  const c = connectionState({ cliFound: true, auth: st });
  assert.equal(c.kind, 'login'); assert.equal(c.action, 'login');
});

test('#21 续期时网络一时不通：不叫人扫码，显示稍后自动重查', async () => {
  const { k, calls } = keeper(args => {
    if (args[0] === 'auth' && args[1] === 'status') return { code: 0, stdout: EXPIRED_AUTO, stderr: '' };
    if (args[0] === 'im') return { code: 1, stdout: '', stderr: 'connect ECONNRESET 10.0.0.1:443' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const st = await k.check({ force: true, refresh: false });
  assert.equal(st.state, 'unknown');
  assert.ok(!calls.includes('auth login'));
  assert.notEqual(connectionState({ cliFound: true, auth: st }).kind, 'login');
});

test('#21 返工 r2（M3）：正常续期的进度行「Token expired, refreshing...」不算登录失效；真失效照旧认', () => {
  assert.equal(W.authFailed('Token expired, refreshing...\nToken refreshed successfully\n{"code":0,"data":[]}'), false, '续期成功的查询不触发复核重放');
  assert.equal(W.authFailed('Token expired, refreshing...\nconnect ECONNRESET 10.0.0.1:443'), false, '续期时网络闪断不是真过期');
  assert.equal(W.authFailed('Token expired, refreshing...\nToken expired and refresh token invalid. Please run: welink-cli auth login'), true);
  assert.equal(W.authFailed('Not logged in. Please run: welink-cli auth login'), true);
});

test('#21 返工 r2（M3）：续期输出带进度行再遇网络闪断，先按「稍后重查」计次，不立刻叫人扫码', async () => {
  const { k, calls } = keeper(args => {
    if (args[0] === 'auth' && args[1] === 'status') return { code: 0, stdout: EXPIRED_AUTO, stderr: '' };
    if (args[0] === 'im') return { code: 1, stdout: 'Token expired, refreshing...\n', stderr: 'connect ECONNRESET 10.0.0.1:443' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'error');
  assert.equal(st.refreshFails, 1);
  assert.ok(!calls.includes('auth login'));
});

test('#21 返工 r2（M4）：环境体检遇到「到期待自动续」只读报已登录，不替它续期、不登录，只跑 --version 与 auth status', async () => {
  const envCheck = require('../core/env-check');
  const ran = [];
  let checked = 0;
  const assistant = { cli: () => 'C:\w\welink-cli.exe', auth: { status: () => ({ state: 'unknown' }), check: async () => { checked++; return {}; } },
    rawWelink: async args => { ran.push(args.join(' ')); return args[0] === '--version' ? { code: 0, stdout: 'welink-cli 1.0.20' } : { code: 0, stdout: EXPIRED_AUTO, stderr: '' }; },
    findCli: async () => ({ state: 'notfound' }), ppt: { doctor: { status: async () => ({ state: 'missing' }) } } };
  const started = Date.now();
  const r = await envCheck.runEnvCheck({ platform: 'linux', kindAllowed: () => false, setup: { findCommand: () => null, findGitBash: () => null }, assistant: () => assistant });
  const item = r.items.find(i => i.id === 'welink');
  assert.equal(item.status, 'ok');
  assert.match(item.detail, /自动续期/);
  assert.deepEqual(ran.sort(), ['--version', 'auth status']);
  assert.equal(checked, 0, '体检不调用续期');
  assert.ok(Date.now() - started < 8000);
});
