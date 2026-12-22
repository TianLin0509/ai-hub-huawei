'use strict';
// 官方市场组件 / 技能安装遇代理 504（2026-12-22 用户反馈）：用户 .npmrc 配了外网代理、没写 noproxy，
// npm 把内网源也送去代理，约 24 秒后回 E504。这里用本地假代理（一律回 504）+ 本地假源，跑真实 npm：
// 旧代码的子进程环境不带内网免代理表 → E504；新代码并入免代理表 → 直连假源拿到版本号。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const cloud = require('../core/skill-plaza/agentcenter-cloud');
const { createCompanyNetworkEnv } = require('../core/company-network-env');

const listen = handler => new Promise(resolve => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const npmCmd = () => {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter);
  for (const d of [path.dirname(process.execPath), ...dirs]) for (const n of process.platform === 'win32' ? ['npm.cmd'] : ['npm']) {
    const f = path.join(d, n); if (d && fs.existsSync(f)) return f;
  }
  return '';
};
function npmView(npm, registry, env) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const args = ['view', 'demo-agc-pkg', 'version', '--registry=' + registry, '--fetch-retries=0', '--fetch-timeout=8000', '--cache=' + path.join(env.__root, 'cache')];
    const opts = { env, windowsHide: true, timeout: 30000, shell: process.platform === 'win32' };
    execFile(process.platform === 'win32' ? `"${npm}"` : npm, args, opts, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, out: String(stdout).trim(), err: String(stderr), ms: Date.now() - t0 }));
  });
}

test('用户 .npmrc 配了外网代理：子进程并入内网免代理表后，真实 npm 直连内网源，不再 E504；用户写的 noproxy 保留', { timeout: 90000 }, async t => {
  const npm = npmCmd();
  if (!npm) return t.skip('本机没有 npm');
  let proxyHits = 0;
  const proxy = await listen((req, res) => { proxyHits++; res.writeHead(504, { 'content-type': 'text/plain' }); res.end('Gateway Timeout'); });
  const registry = await listen((req, res) => {
    if (!/demo-agc-pkg/.test(req.url)) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'demo-agc-pkg', 'dist-tags': { latest: '1.3.8' }, versions: { '1.3.8': { name: 'demo-agc-pkg', version: '1.3.8', dist: { tarball: 'http://127.0.0.1/x.tgz' } } } }));
  });
  t.after(() => { proxy.close(); registry.close(); });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agc-noproxy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pp = `http://127.0.0.1:${proxy.address().port}/`;
  const npmrc = path.join(root, '.npmrc');
  fs.writeFileSync(npmrc, `proxy=${pp}\nhttps-proxy=${pp}\nnoproxy=keep.example.invalid\n`);
  const base = { ...process.env, npm_config_userconfig: npmrc, __root: root };
  for (const k of Object.keys(base)) if (/^(no_proxy|npm_config_noproxy|https?_proxy|all_proxy|npm_config_(https_)?proxy)$/i.test(k)) delete base[k];
  const reg = `http://127.0.0.1:${registry.address().port}/`;

  // 改动前的子进程环境：只补 Node 目录和系统证书 → npm 走用户 .npmrc 的代理 → E504
  const before = await npmView(npm, reg, { ...cloud.nodeRunEnv(base), NODE_USE_SYSTEM_CA: '1' });
  assert.notEqual(before.code, 0, '改动前应当失败');
  assert.match(before.err, /E504|504/);
  assert.ok(proxyHits >= 1, '改动前请求应当被送去代理');

  // 改动后：截获装官方市场组件时实际传给 npm 的子进程环境（生产路径 prepareComponent，公司版免代理表含 127.0.0.1），拿它跑真实 npm
  const captured = [];
  const inst = new cloud.AgcInstaller({ env: base, homeDir: root, domain: () => 'corp.example', nodeDir: () => '',
    findAgc: () => '', findNpm: () => 'npm', refreshNodeDirs: async () => {},
    run: async (cmd, args, opts) => { captured.push(opts.env); return { code: 1, out: '', err: 'npm error code E404' }; } });
  await inst.prepareComponent();
  assert.equal(captured.length, 1);
  const env = { ...captured[0], __root: root };
  const hitsBefore = proxyHits;
  const after = await npmView(npm, reg, env);
  assert.equal(after.code, 0, after.err.slice(-400));
  assert.equal(after.out, '1.3.8');
  assert.equal(proxyHits, hitsBefore, '改动后不应再经过代理');
  for (const k of ['NO_PROXY', 'no_proxy', 'npm_config_noproxy']) {
    const list = env[k].split(',');
    assert.ok(list.includes('keep.example.invalid'), k + ' 保留用户 .npmrc 里的 noproxy');
    assert.ok(list.includes('.corp.example'), k + ' 含公司域名');
    assert.ok(list.includes('127.0.0.1'));
  }
  // 只对子进程生效：用户 .npmrc 原样不动
  assert.equal(fs.readFileSync(npmrc, 'utf8'), `proxy=${pp}\nhttps-proxy=${pp}\nnoproxy=keep.example.invalid\n`);
});

test('环境变量里用户自己写的 NO_PROXY（大小写不一）保留，并入后三个键一致', () => {
  const out = cloud.withCompanyNoProxy({ No_Proxy: 'a.example,B.example', PATH: 'x' }, { homeDir: '', domain: 'corp.example', apply: () => null });
  for (const k of ['NO_PROXY', 'no_proxy', 'npm_config_noproxy']) assert.equal(out[k], 'a.example,B.example,.corp.example');
  assert.equal(out.No_Proxy, undefined);
  assert.equal(out.PATH, 'x');
});

test('E502/E503/E504：自动再试一次，仍失败给人话（代理或源暂时不通），不说「没装上，请重试」', async () => {
  const calls = [];
  const r504 = { code: 1, out: '', err: 'npm error code E504\nnpm error 504 Gateway Timeout - GET http://x/y' };
  const inst = new cloud.AgcInstaller({ env: {}, homeDir: '', domain: () => 'corp.example', nodeDir: () => '', netEnv: e => e,
    run: async (cmd, args) => { calls.push(args[0]); return calls.length === 1 ? r504 : { code: 0, out: 'ok', err: '' }; } });
  const ok = await inst.runRetry('npm', ['install'], {});
  assert.equal(ok.code, 0);
  assert.equal(calls.length, 2, '遇 E504 自动再试一次');
  const again = new cloud.AgcInstaller({ env: {}, homeDir: '', domain: () => 'corp.example', nodeDir: () => '', netEnv: e => e, run: async () => { calls.push('x'); return r504; } });
  calls.length = 0;
  const bad = await again.runRetry('npm', ['install'], {});
  assert.equal(calls.length, 2, '只重试一次');
  assert.equal(cloud.gatewayFailure(bad), 'E504');
  assert.equal(cloud.gatewayFailure({ code: 1, err: 'npm error code E503' }), 'E503');
  assert.equal(cloud.gatewayFailure({ code: 1, err: '502 Bad Gateway' }), 'E502');
  assert.equal(cloud.gatewayFailure({ code: 1, err: 'npm error code E404' }), '');
  assert.equal(cloud.gatewayFailure({ code: 0, err: 'E504' }), '');
});

test('装官方市场组件遇 E504：重试一次后仍失败，提示写明代理或源暂时不通', async () => {
  let n = 0;
  const inst = new cloud.AgcInstaller({ env: {}, homeDir: '', domain: () => 'corp.example', nodeDir: () => '', netEnv: e => e,
    findAgc: () => '', findNpm: () => 'npm', refreshNodeDirs: async () => {},
    run: async () => { n++; return { code: 1, out: '', err: 'npm error code E504\nnpm error 504 Gateway Timeout' }; } });
  const r = await inst.prepareComponent();
  assert.equal(r.ok, false);
  assert.equal(n, 2);
  assert.match(r.error, /E504/);
  assert.match(r.error, /代理或源服务器没有响应/);
  assert.doesNotMatch(r.error, /请重试，仍失败/);
});

test('并免代理表时不顺带改下载源；非公司版又没给域名时子进程环境原样不动', () => {
  const { withNpmNoProxy } = require('../core/company-network-env');
  const applyWithMirror = (e, o) => { e.NPM_CONFIG_REGISTRY = 'http://mirror.invalid/'; e.NO_PROXY = [...(o.preserve || []), '.corp.example'].filter(Boolean).join(','); return { source: 'remote' }; };
  const out = withNpmNoProxy({ PATH: 'x' }, { homeDir: '', apply: applyWithMirror });
  assert.equal(out.NPM_CONFIG_REGISTRY, undefined);
  assert.equal(out.npm_config_noproxy, '.corp.example');
  const same = withNpmNoProxy({ PATH: 'x', NO_PROXY: 'a' }, { homeDir: '', apply: () => null });
  assert.deepEqual(same, { PATH: 'x', NO_PROXY: 'a' });
});

test('DSH / pi 走的 npm（npm-fallback.runNpm）同样经 withNpmNoProxy 并入免代理表', async () => {
  const seen = [];
  const exec = (file, args, opts, cb) => { seen.push(opts.env); cb(null, '1.0.0', ''); return { on() {} }; };
  const nf = require('../core/cli-tools/npm-fallback');
  const net = require('../core/company-network-env');
  const orig = net.withNpmNoProxy;
  net.withNpmNoProxy = (env, o) => ({ ...env, npm_config_noproxy: '.corp.example', __home: o.homeDir });
  try {
    await nf.runNpm(['view', 'x', 'version'], { env: { PATH: process.env.PATH, USERPROFILE: 'C:\\u' }, exec, timeoutMs: 5000 });
  } finally { net.withNpmNoProxy = orig; }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].npm_config_noproxy, '.corp.example');
  assert.equal(seen[0].__home, 'C:\\u');
});

test('用户 .npmrc 完全没写 noproxy：照样并入免代理表', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agc-noproxy-'));
  try {
    fs.writeFileSync(path.join(root, '.npmrc'), 'proxy=http://127.0.0.1:9/\n');
    const out = require('../core/company-network-env').withNpmNoProxy({ PATH: 'x' }, { homeDir: root, domain: 'corp.example', apply: () => null });
    assert.equal(out.npm_config_noproxy, '.corp.example');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('.npmrc 的 noproxy 数组写法与行尾注释都按用户本意读出', () => {
  const { npmrcNoProxy } = require('../core/company-network-env');
  const fsImpl = { readFileSync: () => 'noproxy[]=a.example\nnoproxy[]=b.example\nno-proxy=kept.example # 注释\nnoproxy = "q.example" ; x\n' };
  assert.deepEqual(npmrcNoProxy({}, 'C:\\h', fsImpl), ['a.example', 'b.example', 'kept.example', 'q.example']);
});

test('用户取消安装后命令回 E504：不再自动重试', async () => {
  let n = 0;
  const inst = new cloud.AgcInstaller({ env: {}, homeDir: '', domain: () => 'corp.example', nodeDir: () => '', netEnv: e => e,
    run: async () => { n++; return { code: 1, out: '', err: 'npm error code E504' }; } });
  const task = { cancelled: true };
  await inst.runRetry('agentcenter', ['skill', 'add', 'x'], { isCancelled: () => !!task.cancelled });
  assert.equal(n, 1);
});
