'use strict';
// 任务 F（2026-12-11）：启动中心选中 CodeAgent 时预热卡片共享 serve。
// 预热与真实建会话取同一个 serve（不再 spawn）、60 秒空闲规则照旧回收、各类排除条件不预热、开关关闭不预热、
// 失败静默且不进终端兜底冷却、重复预热不叠加引用、Hub 退出一并收掉。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const prewarmMod = require('../core/codeagent-serve-prewarm');
const hostMod = require('../core/codeagent-serve-host');
const serve = require('../core/codeagent-serve');
const fallback = require('../core/codeagent-serve-fallback');

const GB = 1024 ** 3;
const OK_DECIDE = { config: { codeagentRunMode: 'serve' }, freeBytes: 8 * GB, tier: 'high', poolIsEmpty: true, cooling: false };
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-prewarm-f-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('判断：默认新用户（设置卡片、号池空、配置够）预热；各排除条件不预热', () => {
  const d = (over = {}, hints = {}) => prewarmMod.decide({ kind: 'codeagent', hints: { taskMode: 'standard', ...hints }, env: {}, ...OK_DECIDE, ...over }).reason || 'ok';
  assert.equal(d(), 'ok');
  assert.equal(d({}, { taskMode: 'lean' }), 'ok');
  // 原生档直接开终端（审查 P2-1）；界面没说任务档就算不准工具名单，不猜（审查 P1）
  assert.equal(d({}, { taskMode: 'native' }), 'native-mode');
  for (const taskMode of [undefined, '', 'x']) assert.equal(d({}, { taskMode }), 'task-mode-unknown', String(taskMode));
  assert.equal(prewarmMod.decide({ kind: 'claude', env: {}, ...OK_DECIDE }).reason, 'not-codeagent');
  // 开关
  for (const v of ['0', 'false', 'off', 'NO']) assert.equal(d({ env: { AI_HUB_CODEAGENT_PREWARM: v } }), 'env-off', v);
  assert.equal(d({ env: { AI_HUB_CODEAGENT_PREWARM: '1' } }), 'ok');
  // 终端偏好：设置写了终端；界面提示走终端（含组队成员、记住了守卫）
  assert.equal(d({ config: { codeagentRunMode: 'pty' } }), 'terminal-preference');
  assert.equal(d({}, { codeagentRunMode: 'pty' }), 'terminal-preference');
  assert.equal(d({ config: { codeagentRunMode: 'pty' } }, { codeagentRunMode: 'serve' }), 'ok', '界面这次明确选卡片：按界面');
  assert.equal(d({ config: {} }), 'ok', '没写设置：默认卡片');
  // 远程
  assert.equal(d({}, { codeagentRemote: true }), 'remote');
  // 排除用途（PPT、助理等）
  for (const purpose of ['company-assistant', 'hub-assistant', 'avatar-agent']) assert.equal(d({}, { purpose }), 'excluded-purpose', purpose);
  assert.equal(d({}, { featureAgent: 'ppt' }), 'excluded-purpose');
  // 号池：号池里有号且没说个人 → 拿不准不预热；明确个人号 → 预热；明确号池且号池空（必然落个人号）→ 预热
  assert.equal(d({ poolIsEmpty: false }), 'pool-uncertain');
  assert.equal(d({ poolIsEmpty: false }, { codeagentAccount: 'pool' }), 'pool-uncertain');
  assert.equal(d({ poolIsEmpty: false }, { codeagentAccount: 'personal' }), 'ok');
  assert.equal(d({ poolIsEmpty: true }, { codeagentAccount: 'pool' }), 'ok');
  assert.equal(d({}, { codeagentAccount: 'pool-manual' }), 'account-unknown');
  // 低内存档位
  assert.equal(d({ tier: 'light' }), 'low-tier');
  assert.equal(d({ tier: 'standard' }), 'ok');
  assert.equal(d({ freeBytes: 1.9 * GB }), 'low-memory');
  // 标准档门槛 = 档位内存底线 3.5 GB + 一台 serve 0.5 GB = 4 GB；高配仍 2 GB
  assert.equal(prewarmMod.minFreeBytesFor('standard'), 4 * GB);
  assert.equal(prewarmMod.minFreeBytesFor('high'), 2 * GB);
  assert.equal(d({ tier: 'standard', freeBytes: 3.9 * GB }), 'low-memory');
  assert.equal(d({ tier: 'standard', freeBytes: 4.1 * GB }), 'ok');
  assert.equal(d({ tier: 'high', freeBytes: 2.1 * GB }), 'ok');
  assert.equal(d({ freeBytes: NaN }), 'low-memory');
  assert.equal(d({ cooling: true }), 'cooldown');
});

test('号池：直读登记文件，只有文件不存在才算空；有号、读错、损坏都按拿不准处理', t => {
  const dataDir = tmp(t);
  const reason = () => prewarmMod.decide({ kind: 'codeagent', hints: { taskMode: 'standard' }, env: {}, dataDir, ...OK_DECIDE, poolIsEmpty: undefined }).reason || 'ok';
  assert.equal(reason(), 'ok', '空数据目录：号池空');
  const poolDir = path.join(dataDir, 'codeagent-pool');
  fs.mkdirSync(poolDir, { recursive: true });
  const file = path.join(poolDir, 'pool.json');
  fs.writeFileSync(file, JSON.stringify({ accounts: [{ id: 'acct01' }] }));
  assert.equal(require('../core/codeagent-pool').listAccounts(dataDir).length, 1, '前提：写的是真实登记位置、合法编号');
  assert.equal(reason(), 'pool-uncertain', '号池有号');
  fs.writeFileSync(file, JSON.stringify({ accounts: [] }));
  assert.equal(reason(), 'ok', '登记文件在、一个号也没有');
  fs.writeFileSync(file, '{ 损坏');
  assert.equal(require('../core/codeagent-pool').listAccounts(dataDir).length, 0, '前提：listAccounts 把损坏吞成空列表');
  assert.equal(reason(), 'pool-uncertain', '登记文件损坏：拿不准');
  fs.writeFileSync(file, JSON.stringify({ accounts: 'x' }));
  assert.equal(reason(), 'pool-uncertain', '结构不对：拿不准');
  fs.rmSync(file); fs.mkdirSync(file);
  assert.equal(reason(), 'pool-uncertain', '读文件出错（不是不存在）：拿不准');
});

test('会话级附加环境：只问无副作用的只读探测，不跑 extraMcpProvider 整条链；共享 serve 本来会清掉的变量不算', () => {
  let providerCalls = 0;
  const extraMcpProvider = () => { providerCalls += 1; return { env: { HUB_SESSION_TEST_PASS: 'x' } }; };
  assert.equal(prewarmMod.sessionPlanAddsEnv(null), false);
  assert.equal(prewarmMod.sessionPlanAddsEnv({ extraMcpProvider }), false, '没注册只读探测：不碰提供者链');
  assert.equal(providerCalls, 0, '提供者链一次也没跑（不签通行证、不起本机接口、不解包）');
  assert.equal(prewarmMod.sessionPlanAddsEnv({ extraMcpProvider, sessionEnvProbe: () => [] }), false);
  assert.equal(prewarmMod.sessionPlanAddsEnv({ extraMcpProvider, sessionEnvProbe: () => null }), false);
  assert.equal(prewarmMod.sessionPlanAddsEnv({ extraMcpProvider, sessionEnvProbe: () => ['HUB_BRIDGE_TEST_SESSION'] }), true, '共享 serve 不清的会话变量：不预热（换用 serveEnv 不清的 HUB_BRIDGE_*）');
  assert.equal(prewarmMod.sessionPlanAddsEnv({ sessionEnvProbe: () => ['CLAUDE_HUB_SESSION_ID', 'CODEAGENT_HUB_X'] }), false, 'serveEnv 会清掉的会话变量不算');
  assert.equal(prewarmMod.sessionPlanAddsEnv({ sessionEnvProbe: () => { throw new Error('x'); } }), true, '探测出错：不预热');
  assert.equal(providerCalls, 0);
  // 会被 serveEnv 清掉的变量（如以后按名单清的会话 MCP 变量）：替换 serveEnv 模拟清名单，不算
  const saved = serve.serveEnv;
  serve.serveEnv = (env, o) => { const e = saved(env, o); delete e.HUB_SESSION_TEST_PASS; return e; };
  try { assert.equal(prewarmMod.sessionPlanAddsEnv({ sessionEnvProbe: () => ['HUB_SESSION_TEST_PASS'] }), false); } finally { serve.serveEnv = saved; }
});


test('没装 CodeAgent、个人号没登录不预热（只读本地文件，不起子进程）', t => {
  const dir = tmp(t);
  const configDir = path.join(dir, 'acct'); fs.mkdirSync(configDir, { recursive: true });
  const env = { PATH: dir, Path: dir, PATHEXT: '.CMD;.EXE' };
  assert.equal(prewarmMod.installedAndLoggedIn({ command: 'codeagent-not-here-xyz', configDir }, env), 'not-installed');
  fs.writeFileSync(path.join(dir, 'fakecli.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(dir, 'fakecli'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(prewarmMod.installedAndLoggedIn({ command: 'fakecli', configDir }, env), 'not-logged-in', '装了但 configDir 没有凭证');
  const pool = require('../core/codeagent-pool');
  const saved = pool.readCredentials;
  pool.readCredentials = () => ({ present: true, authMaterialPresent: true });
  try { assert.equal(prewarmMod.installedAndLoggedIn({ command: 'fakecli', configDir }, env), '', '凭证 ready'); }
  finally { pool.readCredentials = saved; }
  pool.readCredentials = () => ({ present: true, authMaterialPresent: false });
  try { assert.equal(prewarmMod.installedAndLoggedIn({ command: 'fakecli', configDir }, env), 'not-logged-in', '没有登录材料（只有继承的令牌也不算）'); }
  finally { pool.readCredentials = saved; }
});

// 2026-12-15 审查 P1：预热曾只取资源页禁用名单、直接借普通共享后台，正式会话却合并精简档禁用名单、经工具按需网关取镜像后台，
// 预热白起一套（标准档）或提前加载本该关的外接工具（精简档）。四种常见情况逐项比对预热与正式会话取的是不是同一台后台。
function parityCase(t, name) {
  const out = path.join(tmp(t), 'parity-' + name + '.json');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'fixtures', 'serve-prewarm-parity-capture.js'), out, name], { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}
const PARITY = {
  'lean-off': { via: 'shared', off: ['demo-fs', 'demo-web', 'm1', 'm2'], note: '精简默认不加载外接工具：本机工具全进禁用名单，借普通共享后台' },
  'standard-on': { via: 'mirror:lazymcp', off: ['m1', 'm2'], note: '标准加载外接工具：经工具按需网关的镜像后台' },
  'standard-off': { via: 'shared', off: ['demo-fs', 'demo-web', 'm1', 'm2'], note: '标准手动关外接工具：同精简' },
  'no-mcp': { via: 'shared', off: ['m1', 'm2'], note: '没配外接工具：普通共享后台，只带资源页名单' },
};
for (const [name, want] of Object.entries(PARITY)) {
  test(`取用参数与真实建卡片会话逐项相同（${name}：${want.note}）：后台种类、登记名、叠加设置、禁用名单、独立配置目录、serve 实际环境`, t => {
    const { captured, warmCaptured, prewarm, real, warm } = parityCase(t, name);
    assert.equal(captured, 1, '真实建会话走到了取共享后台');
    assert.equal(warmCaptured, 1, '预热也走到了取后台');
    assert.equal(prewarm.status, 'failed', '取后台被替身拦下（不起真实 CLI）');
    assert.equal(real.via, want.via);
    for (const n of want.off) assert.ok(real.disabledMcp.includes(n), n);
    if (want.via === 'shared') assert.ok(!real.disabledMcp.includes('read-KIA'));
    assert.ok(real.key.includes(want.via === 'shared' ? '|mcp-off:' : 'lazymcp'), real.key);
    assert.ok(real.settingsFile, '共享 serve 叠加 PowerPoint 拦截设置');
    assert.equal(real.cardHome, true, '独立配置目录参数一致带上');
    assert.deepEqual(warm, real);
    assert.ok(real.serveEnv.CLAUDE_HUB_CLI, 'hub 命令入口留在 serve 环境里');
    assert.equal(real.serveEnv.CLAUDE_HUB_SESSION_ID, undefined);
  });
}
test('原生档（直接开 CodeAgent 终端）不预热、不碰后台（审查 P2-1）', t => {
  const { warmCaptured, prewarm } = parityCase(t, 'native');
  assert.equal(warmCaptured, 0);
  assert.deepEqual(prewarm, { status: 'skipped', reason: 'native-mode' });
});

// 真实 ServeHost：端口、健康检查、进程用替身；spawnServe 计数。
function fakeServe(t, { failStart = false } = {}) {
  const saved = { freePort: serve.freePort, request: serve.request, killTree: serve.killTree, killByToken: serve.killByToken, spawnServe: serve.spawnServe,
    serveDisabledMcpSupported: serve.serveDisabledMcpSupported, killServeSync: serve.killServeSync, finishTokensSync: serve.finishTokensSync };
  const state = { spawns: 0, killed: [], failStart };
  serve.freePort = async () => 4321;
  serve.request = async () => ({ status: state.failStart ? 0 : 200 });
  serve.killTree = async () => {};
  serve.killByToken = async () => [];
  serve.serveDisabledMcpSupported = async () => true;
  serve.killServeSync = (pid, port, opts) => { state.killed.push(opts && opts.token); };
  serve.finishTokensSync = () => {};
  serve.spawnServe = () => { state.spawns += 1; const proc = new EventEmitter(); proc.pid = 0; if (state.failStart) setImmediate(() => proc.emit('exit', 1)); return proc; };
  t.after(() => Object.assign(serve, saved));
  return state;
}
function prewarmOptions(t, extra = {}) {
  const dir = tmp(t);
  return { command: 'codeagent', configDir: path.join(dir, 'acct'), configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: path.join(dir, 'acct'), env: {}, disabledMcp: ['m1'],
    settingsFile: path.join(dir, 's.json'), settingsOptional: true, jobQos: () => null, readyTimeoutMs: 1500, ...extra };
}
async function runPrewarm(options, extra = {}) {
  const logs = [];
  // 工具按需网关不在这里测（替身直接退回普通共享后台）：env 为空时它会去读本机真实用户目录的 .cac.json。
  const result = await prewarmMod.prewarm({ kind: 'codeagent', hints: { taskMode: 'standard' }, sessionManager: null, env: {}, dataDir: os.tmpdir(), decideOverrides: OK_DECIDE,
    log: m => logs.push(m), acquireHost: o => hostMod.acquireHost({ ...o, ...options }), acquireLazyMcpHost: o => o.shared(), readiness: () => '', ...extra });
  return { result, logs };
}
const cleanupHosts = t => t.after(() => { for (const h of hostMod.listHosts()) { h.host.stopped = true; clearTimeout(h.host.idleTimer); } hostMod.shutdownHosts(); prewarmMod.resetForTest(); });

test('预热命中：预热起 1 次，之后真实会话按同样参数取用 → 同一个 host、spawn 仍是 1 次；会话放手后照常空闲回收', async t => {
  cleanupHosts(t);
  const state = fakeServe(t);
  const options = prewarmOptions(t, { idleCloseMs: 80 });
  const { result, logs } = await runPrewarm(options);
  assert.equal(result.status, 'warmed');
  assert.equal(state.spawns, 1);
  assert.match(logs[0], /预热共享后台：已就绪/);
  const key = hostMod.sharedHostKey(options.configDir, options.disabledMcp);
  const warmHost = hostMod.listHosts().find(h => h.key === key).host;
  assert.equal(warmHost.refs, 0, '预热放手：不占引用');
  assert.ok(warmHost.running);
  // 真实建会话（session-manager createCodeAgentServeDriver 同一行参数）
  const sessionHost = hostMod.acquireHost({ command: options.command, configDir: options.configDir, configDirEnv: options.configDirEnv, cwd: options.cwd, env: {},
    disabledMcp: options.disabledMcp, settingsFile: options.settingsFile, settingsOptional: true });
  assert.equal(sessionHost, warmHost, '复用同一个 serve');
  await sessionHost.ensure();
  assert.equal(state.spawns, 1, '不再 spawn');
  sessionHost.release();
  await new Promise(r => setTimeout(r, 200));
  assert.equal(warmHost.stopped, true, '最后一个放手后按空闲规则关');
});

test('60 秒没人用自动关：预热参数不改空闲时长（用默认 60 秒）；预热完不留引用、空闲计时已挂上', async t => {
  cleanupHosts(t);
  fakeServe(t);
  assert.equal(hostMod.IDLE_CLOSE_MS, 60_000);
  const options = prewarmOptions(t);
  await runPrewarm(options);
  const host = hostMod.listHosts().find(h => h.key === hostMod.sharedHostKey(options.configDir, options.disabledMcp)).host;
  assert.equal(host.idleCloseMs, 60_000);
  assert.equal(host.refs, 0);
  assert.ok(host.idleTimer, '空闲计时在走');
  const src = fs.readFileSync(path.join(ROOT, 'core', 'codeagent-serve-prewarm.js'), 'utf8');
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ''), /idleCloseMs/, '预热不改空闲时长');
});

test('重复预热不叠加引用、不重复起：同时打开两次只 spawn 1 次、refs 回到 0；已在跑再预热只重算空闲计时', async t => {
  cleanupHosts(t);
  const state = fakeServe(t);
  const options = prewarmOptions(t);
  const [a, b] = await Promise.all([runPrewarm(options), runPrewarm(options)]);
  assert.equal(a.result.status, 'warmed');
  assert.equal(b.result.status, 'warmed');
  assert.equal(state.spawns, 1);
  const host = hostMod.listHosts().find(h => h.key === hostMod.sharedHostKey(options.configDir, options.disabledMcp)).host;
  assert.equal(host.refs, 0);
  const again = await runPrewarm(options);
  assert.equal(again.result.reason, 'already-running');
  assert.equal(state.spawns, 1);
  assert.equal(host.refs, 0);
  assert.equal(prewarmMod.status().inflight, 0);
});

test('预热失败静默：不抛错、不进 30 分钟终端兜底冷却；之后真实会话照原逻辑重新起', async t => {
  cleanupHosts(t);
  fallback.resetForTest();
  const state = fakeServe(t, { failStart: true });
  const options = prewarmOptions(t);
  const { result, logs } = await runPrewarm(options);
  assert.equal(result.status, 'failed');
  assert.match(logs[0], /预热没成/);
  assert.equal(fallback.isCoolingDown(options.configDir).cooling, false, '不记冷却');
  assert.equal(fallback.status().length, 0);
  assert.equal(prewarmMod.status().inflight, 0);
  const spawnsAfterWarm = state.spawns;
  state.failStart = false;
  const host = hostMod.acquireHost({ ...options });
  await host.ensure();
  assert.ok(host.running);
  assert.ok(state.spawns > spawnsAfterWarm, '真实会话自己起');
  host.release();
});

test('取用同步抛错：静默失败，不留在途记录', async t => {
  cleanupHosts(t);
  const { result } = await runPrewarm({}, { acquireHost: () => { throw new Error('boom'); } });
  assert.equal(result.status, 'failed');
  assert.equal(prewarmMod.status().inflight, 0);
});

test('不预热的情况不碰 serve：开关关闭、号池拿不准、远程', async t => {
  cleanupHosts(t);
  const state = fakeServe(t);
  const options = prewarmOptions(t);
  const env = await runPrewarm(options, { env: { AI_HUB_CODEAGENT_PREWARM: '0' } });
  assert.equal(env.result.reason, 'env-off');
  const pool = await runPrewarm(options, { decideOverrides: { ...OK_DECIDE, poolIsEmpty: false } });
  assert.equal(pool.result.reason, 'pool-uncertain');
  const remote = await runPrewarm(options, { hints: { codeagentRemote: true } });
  assert.equal(remote.result.reason, 'remote');
  const plan = await runPrewarm(options, { sessionManager: { sessionEnvProbe: () => ['HUB_BRIDGE_TEST_SESSION'] } });
  assert.equal(plan.result.reason, 'session-env');
  const notInstalled = await runPrewarm(options, { readiness: () => 'not-installed' });
  assert.equal(notInstalled.result.reason, 'not-installed');
  const notLogged = await runPrewarm(options, { readiness: () => 'not-logged-in' });
  assert.equal(notLogged.result.reason, 'not-logged-in');
  for (const flag of ['_isShuttingDown', 'restartPending']) {
    let probed = 0;
    const closing = await runPrewarm(options, { sessionManager: { [flag]: true, sessionEnvProbe: () => { probed += 1; return []; } } });
    assert.equal(closing.result.reason, 'shutting-down', flag);
    assert.equal(probed, 0, 'Hub 关闭中：什么都不判、直接短路');
  }
  assert.match(notLogged.logs.join('\n'), /预热跳过：not-logged-in/);
  assert.equal(state.spawns, 0);
  assert.equal(hostMod.listHosts().length, 0);
});

test('账号在冷却期：不预热（真实会话也会直接走终端）', async t => {
  cleanupHosts(t);
  fallback.resetForTest();
  t.after(() => fallback.resetForTest());
  const state = fakeServe(t);
  const dir = tmp(t);
  const env = { AI_HUB_CODEAGENT_COMMAND: 'codeagent', AI_HUB_CODEAGENT_CONFIG_DIR: path.join(dir, 'acct'), USERPROFILE: dir, HOME: dir };
  const { cooling, ...noCooling } = OK_DECIDE; void cooling;
  const run = () => runPrewarm({}, { env, dataDir: dir, decideOverrides: noCooling, acquireHost: o => hostMod.acquireHost({ ...o, jobQos: () => null }) });
  const before = await run();
  assert.equal(before.result.status, 'warmed', '不在冷却：按真实参数（真实冷却账本）预热');
  assert.equal(state.spawns, 1);
  for (const h of hostMod.listHosts()) await h.host.stop();
  fallback.recordFailure(path.join(dir, 'acct'), 'test');
  const r = await run();
  assert.equal(r.result.reason, 'cooldown');
  assert.equal(state.spawns, 1);
});

test('Hub 退出：预热起的 serve 在共享登记表里，shutdownHosts 一并同步结束', async t => {
  cleanupHosts(t);
  const state = fakeServe(t);
  const options = prewarmOptions(t);
  await runPrewarm(options);
  const host = hostMod.listHosts()[0].host;
  host.proc.pid = 777; // 让同步结束走到按进程号收
  const token = host.token;
  assert.equal(hostMod.shutdownHosts(), 1);
  assert.deepEqual(state.killed, [token]);
  assert.equal(hostMod.listHosts().length, 0);
});

test('IPC：prepare-launch-auth 选 CodeAgent 时后台预热、带上界面提示；其他种类不预热；预热出错不影响回复', async () => {
  const handlers = new Map();
  const calls = [];
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn), on() {}, removeHandler() {} };
  const sessionManager = new EventEmitter();
  Object.assign(sessionManager, { setPresentationTheme() {}, getSession() { return null; }, getAllSessions() { return []; } });
  require('../main/ipc/session-handlers').registerSessionIpc(ipcMain, { sendToRenderer() {}, sessionManager, prepareLaunchAuth: async () => {},
    codeagentServePrewarm: options => { calls.push(options); return Promise.reject(new Error('x')); } });
  const h = handlers.get('session:prepare-launch-auth');
  assert.deepEqual(await h(null, { kind: 'codeagent', codeagentHints: { codeagentRunMode: 'serve' } }), { ok: true });
  assert.deepEqual(await h(null, { kind: 'codex' }), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'codeagent');
  assert.deepEqual(calls[0].hints, { codeagentRunMode: 'serve' });
  assert.equal(calls[0].sessionManager, sessionManager);
});

test('界面：启动中心选 CodeAgent 时 prepare-launch-auth 带上 5 个预热提示（运行方式、账号选择、是否远程、任务档、外接工具），其他种类不带', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'workspace-controller.js'), 'utf8');
  const body = src.slice(src.indexOf('function prepareLaunchAuth()'), src.indexOf('function openNewSessionModal('));
  assert.match(body, /selectedKind === 'codeagent' \? \{ codeagentHints: \{ codeagentRunMode: prewarmRunModeHint\(\), codeagentAccount, codeagentRemote: codeagentRemoteSelected\(\),\s*taskMode: currentTaskMode\(\), codeagentTools: codeagentToolsValue\(\) \} \} : \{\}/);
  // 设置没读到前：占位的 serve 不算数，传 undefined 交主进程读真实设置；走终端、这次明确选卡片照传
  const hint = src.slice(src.indexOf('const prewarmRunModeHint'), src.indexOf('const codeagentRemoteSelected'));
  assert.match(hint, /codeagentRunModeLoaded \|\| mode === 'pty' \|\| codeagentCardOnce \? mode : undefined/);
  assert.match(src, /codeagentRunModeExplicit = config\?\.codeagentRunModeExplicit === true;\s*codeagentRunModeLoaded = true;/);
  assert.equal((src.match(/let codeagentRunModeLoaded = false;/g) || []).length, 1);
});

test('在途或冷却时不跑附加环境探测（检查放在 inflight / cooldown 之后）', async t => {
  cleanupHosts(t);
  fakeServe(t);
  const options = prewarmOptions(t);
  let probed = 0;
  const sessionManager = { sessionEnvProbe: () => { probed += 1; return []; } };
  const cooling = await runPrewarm(options, { sessionManager, decideOverrides: { ...OK_DECIDE, cooling: true } });
  assert.equal(cooling.result.reason, 'cooldown');
  assert.equal(probed, 0, '冷却：不探测');
  // 取用替身：就绪要 50 ms，保证第二次进来时第一次还在途
  let acquired = 0;
  const slowHost = () => { acquired += 1; return { running: false, ensure: () => new Promise(r => setTimeout(r, 50)), release() {} }; };
  const [a, b] = await Promise.all([runPrewarm(options, { sessionManager, acquireHost: slowHost }), runPrewarm(options, { sessionManager, acquireHost: slowHost })]);
  assert.equal(acquired, 1, '第二次复用在途那一次');
  assert.equal(a.result.status, 'warmed'); assert.equal(b.result.status, 'warmed');
  assert.equal(probed, 1, '第二次命中在途：不再探测');
});
