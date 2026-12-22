'use strict';
// 会话里 agent 自己跑 npm 装内网包遇代理 504（2026-12-22 用户反馈：按官方说明 npm 安装，前后重试 4 次）。
// 公司版、且用户 npm 确实配了代理时，会话环境只补 npm_config_noproxy（用户 .npmrc / 环境已有条目 + 内网免代理表 + 公司域名），
// 不新增 NO_PROXY / no_proxy；npm 没配代理时会话环境逐字不变。走真实 SessionManager.createSession，只把 node-pty 换成假 PTY 截获环境。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sess-npm-noproxy-'));
process.env.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR || path.join(TEMP, 'data');
fs.mkdirSync(process.env.CLAUDE_HUB_DATA_DIR, { recursive: true });
process.on('exit', () => { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {} });
const net = require('../core/company-network-env');
const ptyHost = require('../core/pty-host');
const wait = ms => new Promise(r => setTimeout(r, ms));

let nextPid = 5_200_000;
class FakePty extends EventEmitter {
  constructor(env, args) { super(); this.pid = nextPid++; this.env = env; this.args = args; }
  onData(cb) { this.on('d', cb); return { dispose() {} }; }
  onExit(cb) { this.on('x', cb); return { dispose() {} }; }
  write() {} resize() {} kill() { setTimeout(() => this.emit('x', { exitCode: 0 }), 5); }
}

// 环境变量快照：只改测试要的几项，用完还原
function withEnv(t, patch) {
  const saved = {};
  for (const k of Object.keys(process.env)) if (/^(npm_config_(userconfig|noproxy|proxy|https_proxy)|https?_proxy|no_proxy)$/i.test(k)) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, patch);
  t.after(() => { for (const k of Object.keys(patch)) delete process.env[k]; Object.assign(process.env, saved); });
}
async function spawnEnv(t, kind, opts = {}) {
  const spawned = [];
  const orig = ptyHost.spawnPty;
  ptyHost.spawnPty = (_m, _cmd, args, o) => { const p = new FakePty(o.env, args); spawned.push(p); return p; };
  t.after(() => { ptyHost.spawnPty = orig; });
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  sm.on('session-notice', () => {});
  const cwd = fs.mkdtempSync(path.join(TEMP, 'cwd-'));
  let created;
  try { created = await sm.createSession(kind, { cwd, title: 't', ...opts }); } catch (e) { return { error: e.message }; }
  for (let i = 0; i < 400 && !spawned.length; i++) await wait(5);
  t.after(() => { try { sm.dispose(); } catch {} });
  return { env: spawned[0]?.env, id: created?.id };
}

// 汇合点截获：createSession 把定稿的会话环境交给各驱动前调 applySessionNpmNoProxy，记下调用前后的环境（就是随后交给驱动的那份）
function spyChoke(t) {
  const seen = [];
  const orig = net.applySessionNpmNoProxy;
  net.applySessionNpmNoProxy = (env, o) => { const before = JSON.stringify(env); const r = orig(env, o); seen.push({ env, before: JSON.parse(before), after: JSON.stringify(env) }); return r; };
  t.after(() => { net.applySessionNpmNoProxy = orig; });
  return seen;
}
function stubDsh(t) {
  const companyApi = require('../core/company-api-config');
  const orig = companyApi.assertLaunchConfigured;
  companyApi.assertLaunchConfigured = () => {};
  t.after(() => { companyApi.assertLaunchConfigured = orig; });
}
const FAKE_CODEAGENT = path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent.cmd');
// claude / codex 也用替身（2026-12-22）：绿区等没装任何 CLI 的机器上，建会话前的「CLI 装了没有」检查会直接拦下，
// 走不到汇合点；本机装了才过不算数。PTY 已换成假的，替身只需让检查找得到命令，不会真的被运行。
const FAKE_BIN = fs.mkdtempSync(path.join(TEMP, 'fake-cli-'));
for (const name of ['claude', 'codex']) {
  if (process.platform === 'win32') fs.writeFileSync(path.join(FAKE_BIN, name + '.cmd'), '@echo off\r\nexit /b 0\r\n');
  else { fs.writeFileSync(path.join(FAKE_BIN, name), '#!/bin/sh\nexit 0\n'); fs.chmodSync(path.join(FAKE_BIN, name), 0o755); }
}
function withFakeCli(t) {
  const key = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const saved = process.env[key];
  process.env[key] = FAKE_BIN + path.delimiter + (saved || '');
  t.after(() => { process.env[key] = saved; });
}
const KINDS = ['claude', 'codeagent', 'codex', 'deepseek-acp'];

for (const kind of KINDS) {
  test(`${kind} 会话：用户 npm 配了代理 → 只补 npm_config_noproxy（保留 .npmrc 里的 noproxy，并入内网表），NO_PROXY 不新增`, { timeout: 30000 }, async t => {
    const npmrc = path.join(TEMP, 'npmrc-proxy-' + kind);
    fs.writeFileSync(npmrc, 'proxy=http://127.0.0.1:9/\nnoproxy=keep.example.invalid\n');
    withEnv(t, { npm_config_userconfig: npmrc, AI_HUB_CODEAGENT_COMMAND: FAKE_CODEAGENT });
    withFakeCli(t);
    if (kind === 'deepseek-acp') stubDsh(t);
    const seen = spyChoke(t);
    const r = await spawnEnv(t, kind);
    assert.ok(seen.length >= 1, `${kind} 会话环境要经过汇合点（${r.error || ''}）`);
    const { env, before } = seen[0];
    const list = String(env.npm_config_noproxy || '').split(',');
    assert.ok(list.includes('keep.example.invalid'), '保留用户 .npmrc 里的 noproxy');
    assert.ok(list.includes('127.0.0.1') && list.some(x => /^\.[a-z0-9-]+\.[a-z]/i.test(x)), '并入内网免代理表与公司域名');
    assert.equal(env.NO_PROXY, before.NO_PROXY, 'NO_PROXY 不变');
    assert.equal(env.no_proxy, before.no_proxy, 'no_proxy 不变');
    for (const k of Object.keys(env)) if (k !== 'npm_config_noproxy') assert.deepEqual(env[k], before[k], '其余变量不变：' + k);
  });
  test(`${kind} 会话：用户 npm 没配代理 → 会话环境逐字不变`, { timeout: 30000 }, async t => {
    const npmrc = path.join(TEMP, 'npmrc-plain-' + kind);
    fs.writeFileSync(npmrc, 'registry=https://registry.example.invalid/\n');
    withEnv(t, { npm_config_userconfig: npmrc, AI_HUB_CODEAGENT_COMMAND: FAKE_CODEAGENT });
    withFakeCli(t);
    if (kind === 'deepseek-acp') stubDsh(t);
    const seen = spyChoke(t);
    await spawnEnv(t, kind);
    assert.ok(seen.length >= 1);
    assert.equal(seen[0].after, JSON.stringify(seen[0].before));
  });
}

test('已配 Hub 代理的会话：npm_config_noproxy 不再顶掉用户 .npmrc 里的 noproxy', () => {
  const home = fs.mkdtempSync(path.join(TEMP, 'home-'));
  fs.writeFileSync(path.join(home, '.npmrc'), 'noproxy=keep.example.invalid\n');
  const env = { HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost,127.0.0.1', USERPROFILE: home };
  net.applyCompanyNoProxy(env); // 与 applyProxyEnv 一样先并公司表
  assert.equal(net.applySessionNpmNoProxy(env, { homeDir: home }), true);
  assert.ok(env.npm_config_noproxy.split(',').includes('keep.example.invalid'));
});

test('真实 npm：会话里配了代理的 npm 改动前经代理回 504，改动后直连内网源', { timeout: 90000 }, async t => {
  const npmPath = [path.dirname(process.execPath), ...String(process.env.PATH || process.env.Path || '').split(path.delimiter)].map(d => d && path.join(d, process.platform === 'win32' ? 'npm.cmd' : 'npm')).find(f => f && fs.existsSync(f));
  if (!npmPath) return t.skip('本机没有 npm');
  let proxyHits = 0;
  const listen = h => new Promise(res => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => res(s)); });
  const proxy = await listen((q, a) => { proxyHits++; a.writeHead(504); a.end('Gateway Timeout'); });
  const reg = await listen((q, a) => { a.writeHead(200, { 'content-type': 'application/json' }); a.end(JSON.stringify({ name: 'demo-agc-pkg', 'dist-tags': { latest: '1.3.8' }, versions: { '1.3.8': { name: 'demo-agc-pkg', version: '1.3.8', dist: { tarball: 'http://127.0.0.1/x.tgz' } } } })); });
  t.after(() => { proxy.close(); reg.close(); });
  const npmrc = path.join(TEMP, 'npmrc-real');
  fs.writeFileSync(npmrc, `proxy=http://127.0.0.1:${proxy.address().port}/\nhttps-proxy=http://127.0.0.1:${proxy.address().port}/\n`);
  withEnv(t, { npm_config_userconfig: npmrc });
  withFakeCli(t);
  const seen = spyChoke(t);
  await spawnEnv(t, 'claude');
  assert.ok(seen.length >= 1);
  const view = env => new Promise(res => execFile(`"${npmPath}"`, ['view', 'demo-agc-pkg', 'version', `--registry=http://127.0.0.1:${reg.address().port}/`, '--fetch-retries=0', '--fetch-timeout=20000', '--cache=' + path.join(TEMP, 'npm-cache')],
    { env, shell: process.platform === 'win32', windowsHide: true, timeout: 30000 }, (e, out, err) => res({ code: e ? (e.code ?? 1) : 0, out: String(out).trim(), err: String(err) })));
  const before = await view(seen[0].before);
  assert.notEqual(before.code, 0); assert.match(before.err, /504/); assert.ok(proxyHits >= 1);
  const hits = proxyHits;
  const after = await view(seen[0].env);
  assert.equal(after.code, 0, after.err.slice(-300)); assert.equal(after.out, '1.3.8'); assert.equal(proxyHits, hits);
});

function proxiedHome(t, extra = '') {
  const home = fs.mkdtempSync(path.join(TEMP, 'home-'));
  fs.writeFileSync(path.join(home, '.npmrc'), 'proxy=http://127.0.0.1:9/\nnoproxy=npm-only.example.invalid\n' + extra);
  withEnv(t, {});
  return home;
}

test('CodeAgent 原生终端（独立环境，新建 / 重开 / 恢复都经 nativeTerminal）：同样补 npm_config_noproxy，NO_PROXY 不新增', t => {
  const home = proxiedHome(t);
  const config = { resolveCodeAgentConfig: () => ({ command: 'codeagent' }), commandFile: () => 'C:\\x\\codeagent.cmd', DEFAULT_CONFIG_ENV: 'CODEAGENT_CONFIG_DIR',
    configDirSource: () => 'default', commandHead: f => `& '${f}'` };
  const { opts } = require('../core/codeagent-native-terminal').nativeTerminal({ cwd: TEMP }, { PATH: 'x', USERPROFILE: home }, config);
  const env = opts[require('../core/codeagent-native-terminal').NATIVE_TERMINAL].env;
  assert.ok(String(env.npm_config_noproxy || '').split(',').includes('npm-only.example.invalid'));
  assert.equal(env.NO_PROXY, undefined);
});

test('CodeAgent 卡片预热的共享后台环境：同样补 npm_config_noproxy', t => {
  const home = proxiedHome(t);
  const env = require('../core/codeagent-serve-prewarm').sharedServeEnv({ config: { configDirEnv: 'CODEAGENT_CONFIG_DIR', configDir: path.join(TEMP, 'cac') }, baseEnv: { PATH: 'x', USERPROFILE: home } });
  assert.ok(String(env.npm_config_noproxy || '').split(',').includes('npm-only.example.invalid'));
});

test('之后再走通用免代理合并（DSH / Kimi / Qwen / zcode 驱动）：npm 专用条目不扩散到 NO_PROXY / no_proxy', t => {
  const home = proxiedHome(t);
  const env = { PATH: 'x', USERPROFILE: home, NO_PROXY: 'own.example' };
  assert.equal(net.applySessionNpmNoProxy(env), true);
  require('../core/company-model-proxy').applyNoProxy(env);
  assert.ok(env.npm_config_noproxy.split(',').includes('npm-only.example.invalid'), 'npm 仍带');
  assert.ok(!env.NO_PROXY.split(',').includes('npm-only.example.invalid'), 'NO_PROXY 不带 npm 专用条目');
  assert.ok(!env.no_proxy.split(',').includes('npm-only.example.invalid'));
  assert.ok(env.NO_PROXY.split(',').includes('own.example'));
});

test('.npmrc 里 proxy 是空值或只有注释：不算配了代理，环境不变', t => {
  const home = fs.mkdtempSync(path.join(TEMP, 'home-'));
  fs.writeFileSync(path.join(home, '.npmrc'), 'proxy=\nhttps-proxy= # 不用\nregistry=https://r.example.invalid/\n');
  withEnv(t, {});
  const env = { PATH: 'x', USERPROFILE: home };
  assert.equal(net.applySessionNpmNoProxy(env), false);
  assert.deepEqual(env, { PATH: 'x', USERPROFILE: home });
});
test('.npmrc 带 UTF-8 BOM：首行的代理与 noproxy 照样认出', t => {
  const home = fs.mkdtempSync(path.join(TEMP, 'home-'));
  fs.writeFileSync(path.join(home, '.npmrc'), '\uFEFFproxy=http://127.0.0.1:9/\n');
  withEnv(t, {});
  const env = { PATH: 'x', USERPROFILE: home };
  assert.equal(net.applySessionNpmNoProxy(env), true);
  fs.writeFileSync(path.join(home, '.npmrc'), '\uFEFFnoproxy=bom.example.invalid\nproxy=http://127.0.0.1:9/\n');
  const env2 = { PATH: 'x', USERPROFILE: home };
  net.applySessionNpmNoProxy(env2);
  assert.ok(env2.npm_config_noproxy.split(',').includes('bom.example.invalid'));
});

test.after(() => setTimeout(() => process.exit(process.exitCode || 0), 200).unref());
