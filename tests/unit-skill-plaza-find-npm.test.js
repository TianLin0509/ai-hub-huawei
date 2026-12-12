'use strict';
// #1109 装技能报「没有 Node.js」：本机装了 Node，但不在 Hub 启动时的 PATH 上（Program Files 装完没重启、nvm、volta 等）。
// 技能广场找 npm / agentcenter 改用和 DSH、pi 同一份 Node 清单。夹具全部自造的空文件，不起真进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cloudMod = require('../core/skill-plaza/agentcenter-cloud');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plaza-npm-'));
const touch = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); return file; };
// 一份只含夹具目录的环境：PATH 里没有 Node。
function bareEnv(root) {
  return { PATH: path.join(root, 'empty'), APPDATA: path.join(root, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    USERPROFILE: path.join(root, 'home'), ProgramFiles: path.join(root, 'pf'), AI_HUB_CLI_TOOLS_DIR: path.join(root, 'tools') };
}

test('#1109 Node 装在 Program Files 但不在 Hub 的 PATH 上：仍找到 npm', { skip: process.platform !== 'win32' }, () => {
  const root = tmp();
  const env = bareEnv(root);
  const dir = path.join(env.ProgramFiles, 'nodejs');
  touch(path.join(dir, 'node.exe'));
  const npm = touch(path.join(dir, 'npm.cmd'));
  assert.equal(cloudMod.findNpm({ env }).toLowerCase(), npm.toLowerCase());
});

test('#1109 nvm 管理的 Node：找到 npm，装好的 agentcenter 也在同一目录里找到', { skip: process.platform !== 'win32' }, () => {
  const root = tmp();
  const env = { ...bareEnv(root), NVM_HOME: path.join(root, 'nvm') };
  const dir = path.join(env.NVM_HOME, 'v20.11.1');
  touch(path.join(dir, 'node.exe'));
  const npm = touch(path.join(dir, 'npm.cmd'));
  assert.equal(cloudMod.findNpm({ env }).toLowerCase(), npm.toLowerCase());
  assert.equal(cloudMod.findAgc({ env }), '');
  const agc = touch(path.join(dir, 'agentcenter.cmd'));
  assert.equal(cloudMod.findAgc({ env }).toLowerCase(), agc.toLowerCase());
});

test('#1109 老用户不变：PATH 上已有 npm 时优先用 PATH 上那份', { skip: process.platform !== 'win32' }, () => {
  const root = tmp();
  const env = bareEnv(root);
  touch(path.join(env.ProgramFiles, 'nodejs', 'node.exe'));
  touch(path.join(env.ProgramFiles, 'nodejs', 'npm.cmd'));
  const onPath = path.join(root, 'mynode');
  touch(path.join(onPath, 'node.exe'));
  const npm = touch(path.join(onPath, 'npm.cmd'));
  env.PATH = onPath;
  assert.equal(cloudMod.findNpm({ env }).toLowerCase(), npm.toLowerCase());
  assert.equal(cloudMod.nodeRunEnv(env).PATH, onPath, 'PATH 上已有 node 时不改 PATH');
});

test('#1109 setup：先刷新注册表里最新的 PATH；npm 不在 PATH 上时把 Node 目录补进子进程 PATH（agentcenter.cmd 要靠它找 node）', async () => {
  const root = tmp();
  const env = bareEnv(root);
  const dir = path.join(root, 'fresh-node');
  const runs = [];
  let refreshed = 0, agc = '';
  const inst = new cloudMod.AgcInstaller({ homeDir: root, env, domain: () => 'example.com',
    refreshNodeDirs: async () => { refreshed++; },
    findNpm: () => path.join(dir, 'npm.cmd'), findAgc: () => agc, nodeDir: () => dir,
    run: async (cmd, a, opts) => { runs.push({ cmd, env: opts.env }); agc = path.join(dir, 'agentcenter.cmd'); return { code: 0, out: '', err: '' }; } });
  const r = await inst.setup();
  assert.equal(r.ok, true);
  assert.equal(refreshed, 1);
  assert.equal(runs[0].env.NODE_USE_SYSTEM_CA, '1');
  assert.equal(runs[0].env.PATH.split(path.delimiter)[0], dir);
});

test('#1109 真没有 Node：提示写清找过哪里和下一步，不再只说「没有 Node.js」', async () => {
  const inst = new cloudMod.AgcInstaller({ homeDir: tmp(), env: {}, domain: () => 'example.com', refreshNodeDirs: async () => {}, findNpm: () => '', findAgc: () => '' });
  const r = await inst.setup();
  assert.equal(r.ok, false);
  assert.match(r.error, /注册表/);
  assert.match(r.error, /nvm/);
  assert.match(r.error, /不用重启 Hub/);
});

// #2242 已找到 npm 但执行失败。末行只有日志位置，不能覆盖真正的错误原因。
test('官方市场首次安装失败保留可行动的原因，界面不回显路径、地址或原始日志', async () => {
  for (const [code, why] of [
    ['ETIMEDOUT', /超时/], ['ENOTFOUND', /网络/], ['ECONNRESET', /网络/],
    ['EACCES', /写入/], ['EPERM', /写入/], ['ENOSPC', /空间/],
    ['E403', /权限/], ['E404', /找不到/], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /证书/],
    ['EBADENGINE', /版本/], ['ENOTCACHED', /离线/],
    ['ERR_SOCKET_TIMEOUT', /超时/], ['DEPTH_ZERO_SELF_SIGNED_CERT', /证书/],
    ['EPROTO', /网络/], ['EINTEGRITY', /校验/],
  ]) {
    const inst = new cloudMod.AgcInstaller({ findNpm: () => 'npm.cmd', findAgc: () => '', env: {},
      refreshNodeDirs: async () => {}, domain: () => 'example.com',
      run: async () => ({ code: 1, out: '', err: 'npm warn something\nnpm error code ' + code +
        '\nnpm error fetch https://example.com/hidden\nnpm error A complete log is at C:/private/cache/debug.log' }) });
    const r = await inst.setup();
    assert.equal(r.ok, false);
    assert.match(r.error, why);
    assert.match(r.error, new RegExp(code));
    assert.doesNotMatch(r.error, /private|example\.com|hidden|debug\.log/);
  }
});

test('官方市场旧版 npm、超时和未知错误只给安全摘要和下一步', async () => {
  for (const [err, out, why] of [
    ['npm ERR! code EAI_AGAIN', '', /网络/], ['npm warn warning', 'npm error code ENOSPC', /空间/],
    ['超时', '', /超时/], ['unrecognized payload', 'private details', /退出码 19/],
  ]) {
    const inst = new cloudMod.AgcInstaller({ domain: () => 'example.com', findNpm: () => 'npm.cmd',
      env: {}, findAgc: () => '', refreshNodeDirs: async () => {}, run: async () => ({ code: 19, out, err }) });
    const r = await inst.setup();
    assert.equal(r.ok, false); assert.match(r.error, why);
    assert.match(r.error, /重试|反馈/);
    assert.doesNotMatch(r.error, /payload|private/);
  }
});

test('npm 没有启动时区分路径与启动失败，不能提示退出码 -1', async () => {
  for (const [err, why] of [['命令路径包含不允许的字符', /特殊字符/], ['spawn C:/private/npm.cmd ENOENT', /ENOENT/], ['private', /无法启动/]]) {
    const inst = new cloudMod.AgcInstaller({ domain: () => 'example.com', findNpm: () => 'npm.cmd',
      env: {}, findAgc: () => '', refreshNodeDirs: async () => {}, run: async () => ({ code: -1, err }) });
    const r = await inst.setup();
    assert.equal(r.ok, false); assert.match(r.error, why); assert.doesNotMatch(r.error, /-1|private/);
  }
});

test('技能页和社区同时首次安装只准备一次，失败后用户重试可继续', async () => {
  let calls = 0, present = false;
  const inst = new cloudMod.AgcInstaller({ env: {}, domain: () => 'example.com', findNpm: () => 'npm.cmd',
    findAgc: () => present ? 'agentcenter.cmd' : '', refreshNodeDirs: async () => {},
    run: async () => { calls++; if (calls === 1) return { code: 1, err: 'npm error code ECONNRESET' };
      present = true; return { code: 0 }; } });
  const both = await Promise.all([inst.setup(), inst.setup()]);
  assert.equal(calls, 1);
  assert.deepEqual(both.map(r => r.ok), [false, false]);
  assert.equal((await inst.setup()).ok, true);
  assert.equal(calls, 2);
});

test('重试时重新发现已装好的官方组件，不依赖 npm 也不重复安装', async () => {
  let refreshed = false;
  const inst = new cloudMod.AgcInstaller({ refreshNodeDirs: async () => { refreshed = true; },
    findAgc: () => refreshed ? 'agentcenter.cmd' : '', findNpm: () => assert.fail('组件已就绪') });
  assert.deepEqual(await inst.setup(), { ok: true });
});
