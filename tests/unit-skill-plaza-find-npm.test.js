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
