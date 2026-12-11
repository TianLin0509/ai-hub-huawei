'use strict';
// CodeAgent 各版本安装结构兼容矩阵（2026-12-10：AI Hub 需兼容各版本 CodeAgent 安装布局，新旧用户都要能用）。
// 目录夹具照真机现场搭（1.2616.01 真机现场，2026-12-10 只读核对）：
//   current.json = {"version":"1.2616.01","path":"versions/1.2616.01","generation":1}
//   versions\1.2616.01\bin：app\manifest.json、codeagentcli.exe …
//   顶层 bin：codeagent-launcher.exe、codeagent-updater.exe、codeagentcli.exe（旧文件，直接运行报 ENOENT …\bin\app\manifest.json）
//   顶层 codeagentcli.bat：调 bin\codeagent-launcher.exe，设 NODE_EXTRA_CA_CERTS=custom\cert.pem 并清空代理。
// 每种结构断言选对可执行文件；全部用真实识别函数和真实目录，不用 mock。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = require('../core/company-proxy/codeagent-cli-path.cjs');
const { codeagentIn } = require('../core/tool-discovery/tools');

const touch = (file, body = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
function root(t, name = 'CodeAgentCLI') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-camatrix-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return path.join(base, name);
}
const BAT = [
  '@echo off',
  'set "NODE_EXTRA_CA_CERTS=%~dp0custom\\cert.pem"',
  'set HTTP_PROXY=',
  'set HTTPS_PROXY=',
  'set "PATH=%~dp0bin;%PATH%"',
  '"%~dp0bin\\codeagent-launcher.exe" %*',
].join('\r\n');
// 1.2615 平铺：bin\codeagentcli.exe，没有 app 目录、没有 current.json / versions。
function v2615(dir, { wrapper = 'codeagent.cmd' } = {}) {
  touch(path.join(dir, 'bin', 'codeagentcli.exe'));
  if (wrapper) touch(path.join(dir, wrapper), '@echo off\r\n"%~dp0bin\\codeagentcli.exe" %*');
  return dir;
}
function version(dir, v, { manifest = true } = {}) {
  touch(path.join(dir, 'versions', v, 'bin', 'codeagentcli.exe'));
  if (manifest) touch(path.join(dir, 'versions', v, 'bin', 'app', 'manifest.json'), '{}');
  else fs.mkdirSync(path.join(dir, 'versions', v, 'bin', 'app'), { recursive: true });
}
// 1.2616 真机现场。
function v2616(dir, { current = '1.2616.01', versions = ['1.2616.01'], staleTop = true, bat = true, pem = true } = {}) {
  touch(path.join(dir, 'bin', 'codeagent-launcher.exe'));
  touch(path.join(dir, 'bin', 'codeagent-updater.exe'));
  if (staleTop) touch(path.join(dir, 'bin', 'codeagentcli.exe'));
  for (const v of versions) version(dir, v);
  if (!versions.length) fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
  if (current) touch(path.join(dir, 'current.json'), JSON.stringify({ version: current, path: 'versions/' + current, generation: 1 }));
  if (bat) touch(path.join(dir, 'codeagentcli.bat'), BAT);
  if (pem) touch(path.join(dir, 'custom', 'cert.pem'), '-----BEGIN CERTIFICATE-----\n');
  return dir;
}
const top = dir => path.join(dir, 'bin', 'codeagentcli.exe');
const verCli = (dir, v) => path.join(dir, 'versions', v, 'bin', 'codeagentcli.exe');

test('2615 平铺：用顶层 bin 的命令行；有入口壳时会话用壳', t => {
  const dir = v2615(root(t));
  const r = cli.resolveCodeAgentCli(dir);
  assert.equal(r.layout, 'flat');
  assert.equal(r.file, top(dir));
  assert.equal(cli.codeagentCliFile(dir), top(dir));
  assert.equal(codeagentIn(path.join(dir, 'bin')), path.join(dir, 'codeagent.cmd'));
  assert.equal(codeagentIn(dir), path.join(dir, 'codeagent.cmd'));
  const bare = v2615(root(t), { wrapper: '' });
  assert.equal(codeagentIn(path.join(bare, 'bin')), top(bare), '没有壳时仍用 bin 里的命令行');
});

test('2616 真机现场：按 current.json 选 versions 下的命令行，绝不选顶层残留的旧 codeagentcli.exe', t => {
  const dir = v2616(root(t));
  const r = cli.resolveCodeAgentCli(dir);
  assert.equal(r.layout, 'versioned');
  assert.equal(r.source, 'current');
  assert.equal(r.file, verCli(dir, '1.2616.01'));
  assert.equal(cli.codeagentCliFile(dir), verCli(dir, '1.2616.01'));
  assert.notEqual(cli.codeagentCliFile(dir), top(dir));
  assert.equal(cli.installRootOf(r.file), dir);
  // 会话启动：安装记录指向顶层 bin 时用官方入口壳 codeagentcli.bat（证书、代理由它设），不用残留的旧文件。
  assert.equal(codeagentIn(path.join(dir, 'bin')), path.join(dir, 'codeagentcli.bat'));
  assert.equal(codeagentIn(dir), path.join(dir, 'codeagentcli.bat'));
  // 没有入口壳时：会话也走 versions 下的命令行。
  const noBat = v2616(root(t), { bat: false });
  assert.equal(codeagentIn(path.join(noBat, 'bin')), verCli(noBat, '1.2616.01'));
});

test('半升级残留：current.json 指向的版本目录不在了 → 退到 versions 下能用的最高版本，并说明跳过了什么', t => {
  const dir = v2616(root(t), { current: '1.2617.01', versions: ['1.2616.01'] });
  const r = cli.resolveCodeAgentCli(dir);
  assert.equal(r.file, verCli(dir, '1.2616.01'));
  assert.equal(r.source, 'versions');
  assert.ok(r.skipped.some(s => s.file === path.join(dir, 'versions', '1.2617.01') && s.reason === 'missing'));
  assert.ok(cli.describeSkipped(r.skipped).some(line => /1\.2617\.01.*文件不在/.test(line)));
});

test('多版本并存：current.json 说哪个用哪个；没有 current.json 时用能用的最高版本；缺 manifest 的版本跳过', t => {
  const dir = v2616(root(t), { current: '1.2616.01', versions: ['1.2616.01', '1.2616.10'] });
  assert.equal(cli.resolveCodeAgentCli(dir).file, verCli(dir, '1.2616.01'));
  fs.rmSync(path.join(dir, 'current.json'));
  assert.equal(cli.resolveCodeAgentCli(dir).file, verCli(dir, '1.2616.10'));
  version(dir, '1.2617.01', { manifest: false }); // 下载了一半：有 app 目录、没有 manifest
  const r = cli.resolveCodeAgentCli(dir);
  assert.equal(r.file, verCli(dir, '1.2616.10'));
  assert.ok(r.skipped.some(s => s.file === verCli(dir, '1.2617.01') && s.reason === 'no-manifest'));
});

test('新结构只剩残骸（versions 里没有能用的、顶层只有旧文件）：判为缺命令行，不回退到顶层旧文件，并说清原因', t => {
  const dir = v2616(root(t), { versions: [], current: '' });
  const r = cli.resolveCodeAgentCli(dir);
  assert.equal(r.layout, 'launcher-only');
  assert.equal(r.file, '');
  assert.equal(cli.codeagentCliFile(dir), '', '绝不退回顶层残留的旧 codeagentcli.exe');
  assert.equal(cli.versionedCliMissing(dir), true);
  assert.ok(r.skipped.some(s => s.file === top(dir) && s.reason === 'no-manifest'));
  assert.ok(cli.describeSkipped(r.skipped).some(line => /manifest/.test(line)));
});

test('只有官方入口壳（.bat）：识别为缺命令行（不能直接跑），会话用壳启动', t => {
  const dir = root(t);
  touch(path.join(dir, 'codeagentcli.bat'), BAT);
  assert.equal(cli.resolveCodeAgentCli(dir).layout, 'launcher-only');
  assert.equal(cli.officialWrapper(dir), path.join(dir, 'codeagentcli.bat'));
  assert.equal(codeagentIn(dir), path.join(dir, 'codeagentcli.bat'));
});

test('什么都没有：none，退回旧布局路径让调用方按「文件不存在」处理', t => {
  const dir = root(t);
  assert.equal(cli.resolveCodeAgentCli(dir).layout, 'none');
  assert.equal(cli.codeagentCliFile(dir), top(dir));
  assert.equal(codeagentIn(dir), null);
});

test('按官方入口壳的约定补证书与代理：custom\\cert.pem 作 NODE_EXTRA_CA_CERTS、清空代理；用户已设的证书保留', t => {
  const dir = v2616(root(t));
  assert.deepEqual(cli.wrapperLaunchEnv(dir), { NODE_EXTRA_CA_CERTS: path.join(dir, 'custom', 'cert.pem'), HTTP_PROXY: '', HTTPS_PROXY: '' });
  const env = { HTTP_PROXY: 'http://p:8080', HTTPS_PROXY: 'http://p:8080', PATH: 'x' };
  cli.applyWrapperEnv(env, dir);
  assert.equal(env.NODE_EXTRA_CA_CERTS, path.join(dir, 'custom', 'cert.pem'));
  assert.equal('HTTP_PROXY' in env, false);
  assert.equal('HTTPS_PROXY' in env, false);
  assert.equal(env.PATH, 'x', 'PATH 等别的变量不动');
  const mine = { NODE_EXTRA_CA_CERTS: 'D:\\my\\ca.pem' };
  cli.applyWrapperEnv(mine, dir);
  assert.equal(mine.NODE_EXTRA_CA_CERTS, 'D:\\my\\ca.pem');
  // 壳里没写证书，但安装目录有 custom\cert.pem：照样用；cert.pem 不在：不设。
  const plain = v2615(root(t));
  touch(path.join(plain, 'custom', 'cert.pem'), 'pem');
  assert.deepEqual(cli.wrapperLaunchEnv(plain), { NODE_EXTRA_CA_CERTS: path.join(plain, 'custom', 'cert.pem') });
  assert.deepEqual(cli.wrapperLaunchEnv(v2615(root(t))), {});
  assert.equal(Object.keys(cli.wrapperLaunchEnv(dir)).includes('NODE_TLS_REJECT_UNAUTHORIZED'), false);
});

test('会话、serve、签名初始化直接跑 codeagentcli.exe 时补上壳的证书与代理；走壳或命令名时不动（壳自己设）', t => {
  const { applyAccountEnv, applyDirectCliEnv } = require('../core/codeagent-launch-env');
  const dir = v2616(root(t));
  const env = { HTTPS_PROXY: 'http://p:8080' };
  applyAccountEnv(env, { command: verCli(dir, '1.2616.01'), configDir: '' });
  assert.equal(env.NODE_EXTRA_CA_CERTS, path.join(dir, 'custom', 'cert.pem'));
  assert.equal('HTTPS_PROXY' in env, false);
  for (const command of [path.join(dir, 'codeagentcli.bat'), 'codeagent', '']) {
    const e = { HTTPS_PROXY: 'http://p:8080' };
    assert.deepEqual(applyDirectCliEnv(e, command), {});
    assert.deepEqual(e, { HTTPS_PROXY: 'http://p:8080' });
  }
  // 2615 平铺直接跑 bin\codeagentcli.exe：安装目录有 custom\cert.pem 也补上。
  const old = v2615(root(t), { wrapper: '' });
  touch(path.join(old, 'custom', 'cert.pem'), 'pem');
  const e2 = {};
  applyDirectCliEnv(e2, top(old));
  assert.equal(e2.NODE_EXTRA_CA_CERTS, path.join(old, 'custom', 'cert.pem'));
});

// ---- 复审 7d82ec2d（P1-1 / P1-2 / P1-3 / P2-1）----
const withBat = (t, lines) => { const dir = v2615(root(t), { wrapper: '' }); touch(path.join(dir, 'codeagentcli.bat'), ['@echo off', ...lines].join('\r\n')); return dir; };

test('复审 P1-1：壳里的证书路径必须在安装目录内、沿途不能有链接；失效时退回 custom\\cert.pem；SSL_CERT_FILE 同样校验；NODE_USE_SYSTEM_CA 只认 1', t => {
  const out = withBat(t, ['set "NODE_EXTRA_CA_CERTS=%~dp0..\\outside-evil.pem"']);
  touch(path.join(path.dirname(out), 'outside-evil.pem'), 'evil');
  assert.equal(cli.wrapperLaunchEnv(out).NODE_EXTRA_CA_CERTS, undefined, '.. 穿越到安装目录外的不认');
  const abs = withBat(t, [`set "SSL_CERT_FILE=${path.join(os.tmpdir(), 'evil-abs.pem')}"`]);
  touch(path.join(os.tmpdir(), 'evil-abs.pem'), 'evil'); t.after(() => fs.rmSync(path.join(os.tmpdir(), 'evil-abs.pem'), { force: true }));
  assert.equal(cli.wrapperLaunchEnv(abs).SSL_CERT_FILE, undefined, '目录外的绝对路径不认');
  const missing = withBat(t, ['set "NODE_EXTRA_CA_CERTS=%~dp0missing.pem"']);
  touch(path.join(missing, 'custom', 'cert.pem'), 'pem');
  assert.equal(cli.wrapperLaunchEnv(missing).NODE_EXTRA_CA_CERTS, path.join(missing, 'custom', 'cert.pem'), '壳里写的不在时退回 custom\\cert.pem');
  const linked = v2615(root(t), { wrapper: '' });
  const elsewhere = path.join(path.dirname(linked), 'elsewhere'); touch(path.join(elsewhere, 'cert.pem'), 'evil');
  fs.symlinkSync(elsewhere, path.join(linked, 'custom'), 'junction');
  assert.equal(cli.wrapperLaunchEnv(linked).NODE_EXTRA_CA_CERTS, undefined, 'custom 是目录联接时不认');
  const ca0 = withBat(t, ['set NODE_USE_SYSTEM_CA=0']);
  assert.equal(cli.wrapperLaunchEnv(ca0).NODE_USE_SYSTEM_CA, undefined);
  assert.equal(cli.wrapperLaunchEnv(withBat(t, ['set NODE_USE_SYSTEM_CA=1'])).NODE_USE_SYSTEM_CA, '1');
  const ssl = withBat(t, ['set "SSL_CERT_FILE=%~dp0custom\\ssl.pem"']);
  touch(path.join(ssl, 'custom', 'ssl.pem'), 'pem');
  const env = { SSL_CERT_FILE: 'D:\\user\\ssl.pem' };
  cli.applyWrapperEnv(env, ssl);
  assert.equal(env.SSL_CERT_FILE, 'D:\\user\\ssl.pem', '用户已设的 SSL_CERT_FILE 不覆盖');
  const big = withBat(t, ['rem ' + 'x'.repeat(70 * 1024), 'set "NODE_USE_SYSTEM_CA=1"']);
  assert.equal(cli.wrapperLaunchEnv(big).NODE_USE_SYSTEM_CA, undefined, '超过 64 KB 的壳不读');
});

test('复审 P1-2：环境变量名不分大小写——小写代理一并清掉，小写证书变量照样保留', t => {
  const dir = v2616(root(t));
  const env = { http_proxy: 'http://corp:8080', https_proxy: 'http://corp:8080', node_extra_ca_certs: 'D:\\user\\my.pem' };
  cli.applyWrapperEnv(env, dir);
  assert.equal(Object.keys(env).some(k => /^https?_proxy$/i.test(k)), false, '代理按壳清空，不分大小写');
  assert.deepEqual(Object.keys(env).filter(k => /^node_extra_ca_certs$/i.test(k)), ['node_extra_ca_certs']);
  assert.equal(env.node_extra_ca_certs, 'D:\\user\\my.pem');
  const env2 = { https_proxy: 'http://old:1' };
  const setter = withBat(t, ['set HTTPS_PROXY=http://new:2']);
  cli.applyWrapperEnv(env2, setter);
  assert.deepEqual(env2, { HTTPS_PROXY: 'http://new:2' }, '赋值时先删旧的大小写变体');
});

test('复审 P2-1：壳里带命令连接符、条件块里的 set、带空白的代理值都不认', t => {
  const dir = withBat(t, ['set HTTP_PROXY=http://a:1 & echo hi', 'if exist x (', '  set "HTTPS_PROXY=http://cond:1"', ')', 'set "ALL_PROXY=http://a b:1"']);
  assert.deepEqual(cli.wrapperLaunchEnv(dir), {});
});

test('复审 P1-3：2615 升级到 2616 残留双壳（旧 codeagent.cmd + 新 codeagentcli.bat）：不管传安装目录还是 bin，都选新壳', t => {
  const dir = v2616(root(t));
  touch(path.join(dir, 'codeagent.cmd'), '@echo off\r\n"%~dp0bin\\codeagentcli.exe" %*');
  assert.equal(codeagentIn(dir), path.join(dir, 'codeagentcli.bat'));
  assert.equal(codeagentIn(path.join(dir, 'bin')), path.join(dir, 'codeagentcli.bat'));
});
