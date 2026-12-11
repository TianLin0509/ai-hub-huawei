'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const MODULE_PATH = require.resolve('../core/codeagent-capabilities');
const CLI_CAPS_PATH = require.resolve('../core/cli-capabilities');
const HELP_V1 = 'Usage: codeagent\n  --model <id>\n  --resume [id]\n';
const HELP_V2 = 'Usage: codeagent\n  --model <id>\n  --resume [id]\n  --effort <level>\n';
const FULL = ['--model', 'm', '--disable-update', '--effort', 'high'];

function tempDir(t, prefix = 'caps-disk-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeCli(t, content = 'cli-v1', name = 'codeagent.cmd') {
  const dir = tempDir(t, 'caps-cli-');
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

function fakeExec(outputs, calls = [], { hold = false } = {}) {
  const releases = [];
  const exec = (file, args, opts, callback) => {
    const flag = String(args.at(-1)).split(' ').at(-1);
    calls.push({ file, args, flag, windowsHide: opts.windowsHide });
    const child = new EventEmitter();
    child.pid = 5151;
    const reply = () => {
      const out = outputs[flag];
      if (out === undefined) callback(Object.assign(new Error('fail'), { code: 1 }), '', '');
      else callback(null, out, '');
    };
    if (hold) releases.push(reply); else setImmediate(reply);
    return child;
  };
  return { exec, releases };
}

function freshModules(t) {
  delete require.cache[MODULE_PATH];
  delete require.cache[CLI_CAPS_PATH];
  const caps = require('../core/codeagent-capabilities');
  const cliCaps = require('../core/cli-capabilities');
  t.after(() => {
    delete require.cache[MODULE_PATH];
    delete require.cache[CLI_CAPS_PATH];
  });
  return { caps, cliCaps };
}

function withHubDataDir(t, dataDir) {
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  if (dataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
  else process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = before;
  });
}

test('落盘后重新 require（模拟 Hub 重启）：同 stamp 立即命中、不调用 exec', async t => {
  const dataDir = tempDir(t);
  const command = fakeCli(t, 'codeagent-v1');
  withHubDataDir(t, dataDir);

  const first = freshModules(t).caps;
  const calls1 = [];
  await first.prepare(command, {
    exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }, calls1).exec,
    platform: 'win32',
    now: () => 10_000,
  });
  assert.equal(calls1.length, 2);

  const cacheFile = path.join(dataDir, 'cache', 'codeagent-capabilities.json');
  assert.equal(fs.existsSync(cacheFile), true, '应写入 <数据目录>/cache/codeagent-capabilities.json');
  const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.entries[command].version, '1.2605.05.01');
  assert.equal(saved.entries[command].text, HELP_V1);
  assert.equal(saved.entries[command].file, command);
  assert.ok(saved.entries[command].stamp);

  // 模拟 Hub 重启：重新 require 模块
  const restarted = freshModules(t).caps;
  const calls2 = [];
  const neverExec = (...args) => {
    calls2.push(args);
    assert.fail('同 stamp 命中落盘缓存时不应调用 exec');
  };
  await restarted.prepare(command, { exec: neverExec, platform: 'win32', now: () => 20_000 });
  assert.equal(calls2.length, 0);
  assert.equal(restarted.readHelp(command, { exec: neverExec, platform: 'win32', now: () => 20_000 }), HELP_V1);
  assert.equal(restarted.cachedVersion(command), '1.2605.05.01');
  assert.deepEqual(restarted.filterArgs(FULL, restarted.readHelp(command, { exec: neverExec, now: () => 20_000 })).args, ['--model', 'm']);
});

test('落盘缓存超过 6 小时（同 stamp）：立即放行建会话，同时后台静默刷新', async t => {
  const dataDir = tempDir(t);
  const command = fakeCli(t, 'codeagent-v1');
  withHubDataDir(t, dataDir);

  const t0 = 10_000;
  const first = freshModules(t).caps;
  await first.prepare(command, {
    exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }).exec,
    platform: 'win32',
    now: () => t0,
  });

  // 模拟隔夜重启（> 6 小时）
  const restarted = freshModules(t).caps;
  const t1 = t0 + 7 * 3600 * 1000;
  const calls = [];
  const held = fakeExec({ '--version': '1.2615.0.0\n', '--help': HELP_V2 }, calls, { hold: true });

  // prepare 必须立即放行，不等待 held 探测完成
  let prepared = false;
  await restarted.prepare(command, { exec: held.exec, platform: 'win32', now: () => t1 });
  prepared = true;
  assert.equal(prepared, true);
  assert.equal(held.releases.length, 2, '应在后台同时发起一次刷新探测');

  // 建会话读取帮助时立即拿到落盘结果，且不重复触发第二次后台探测
  assert.equal(restarted.readHelp(command, { exec: held.exec, platform: 'win32', now: () => t1 }), HELP_V1);
  assert.equal(restarted.cachedVersion(command), '1.2605.05.01');
  assert.equal(calls.length, 2, '同一 stamp 并发刷新只跑一次');

  // 放行后台刷新后，内存与磁盘更新为新结果
  held.releases.shift()();
  held.releases.shift()();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(restarted.readHelp(command, { exec: () => assert.fail('刷新后 6 小时内不应再探'), now: () => t1 + 1000 }), HELP_V2);
  assert.equal(restarted.cachedVersion(command), '1.2615.0.0');

  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'cache', 'codeagent-capabilities.json'), 'utf8'));
  assert.equal(saved.entries[command].version, '1.2615.0.0');
  assert.equal(saved.entries[command].text, HELP_V2);
  assert.equal(saved.entries[command].at, t1);
});

test('程序文件升级（stamp 变化）或被删除后：重启不命中并重新探测', async t => {
  const dataDir = tempDir(t);
  const command = fakeCli(t, 'codeagent-v1');
  withHubDataDir(t, dataDir);

  const first = freshModules(t).caps;
  await first.prepare(command, {
    exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }).exec,
    platform: 'win32',
    now: () => 10_000,
  });

  // 升级程序文件（改变大小和内容）
  fs.writeFileSync(command, 'codeagent-v2-upgraded-binary');
  const upgraded = freshModules(t).caps;
  assert.equal(upgraded.readHelp(command, { now: () => 20_000 }), '', 'stamp 变化后同步读取不命中');
  assert.equal(upgraded.cachedVersion(command), '', 'stamp 变化后不返回旧版本号');

  const calls = [];
  await upgraded.prepare(command, {
    exec: fakeExec({ '--version': '1.2615.02.01\n', '--help': HELP_V2 }, calls).exec,
    platform: 'win32',
    now: () => 20_000,
  });
  assert.deepEqual(calls.map(c => c.flag), ['--version', '--help']);
  assert.equal(upgraded.readHelp(command, { now: () => 20_000 }), HELP_V2);
  assert.equal(upgraded.cachedVersion(command), '1.2615.02.01');

  // 删除程序文件（文件不在）
  fs.rmSync(command, { force: true });
  const deleted = freshModules(t).caps;
  assert.equal(deleted.readHelp(command, { now: () => 30_000 }), '', '文件不在时当作没缓存');
  assert.equal(deleted.cachedVersion(command), '', '文件不在时不返回旧版本号');
  const callsAfterDelete = [];
  await deleted.prepare(command, { exec: fakeExec({}, callsAfterDelete).exec, platform: 'win32', now: () => 30_000 });
  assert.equal(callsAfterDelete.length, 2, '文件不在时照旧走探测流程');
});

test('shim 指向的 npm 包变更或 invocation 身份变更时，重启不命中落盘缓存', async t => {
  const dataDir = tempDir(t);
  withHubDataDir(t, dataDir);

  // 1) shim package 变更
  const shimCmd = fakeCli(t, '@echo off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
  const pkgFile = path.join(path.dirname(shimCmd), 'node_modules', '@anthropic-ai', 'claude-code', 'package.json');
  fs.mkdirSync(path.dirname(pkgFile), { recursive: true });
  fs.writeFileSync(pkgFile, '{"version":"2.1.50"}');

  const m1 = freshModules(t).caps;
  await m1.prepare(shimCmd, { exec: fakeExec({ '--version': '2.1.50', '--help': HELP_V1 }).exec, now: () => 10_000 });

  // 同大小改版本号并保持 mtime 不变（测试 shimPackageStamp）
  const stat = fs.statSync(pkgFile);
  fs.writeFileSync(pkgFile, '{"version":"2.1.51"}');
  fs.utimesSync(pkgFile, stat.atime, stat.mtime);

  const m2 = freshModules(t).caps;
  assert.equal(m2.readHelp(shimCmd, { now: () => 20_000 }), '', 'shim 包版本变了应不命中');
  const shimCalls = [];
  await m2.prepare(shimCmd, { exec: fakeExec({ '--version': '2.1.51', '--help': HELP_V2 }, shimCalls).exec, now: () => 20_000 });
  assert.equal(shimCalls.length, 2);

  // 2) invocation 身份（如 DSH 的 node.exe + package.json）
  const dshDir = tempDir(t, 'caps-dsh-');
  const entryPath = path.join(dshDir, 'bin.js');
  const nodePath = path.join(dshDir, 'node.exe');
  const dshPkg = path.join(dshDir, 'package.json');
  fs.writeFileSync(entryPath, 'entry');
  fs.writeFileSync(nodePath, 'node-v1');
  fs.writeFileSync(dshPkg, '{"version":"1.2.3"}');
  const invocation = { file: nodePath, args: [entryPath], identityFiles: [dshPkg] };

  const m3 = freshModules(t).caps;
  await m3.prepare(entryPath, { invocation, exec: fakeExec({ '--version': '1.2.3', '--help': HELP_V1 }).exec, now: () => 30_000 });

  // 重启后同 invocation 命中
  const m4 = freshModules(t).caps;
  await m4.prepare(entryPath, { invocation, exec: () => assert.fail('同 invocation 应直接命中'), now: () => 40_000 });
  assert.equal(m4.readHelp(entryPath, { invocation, now: () => 40_000 }), HELP_V1);
  assert.equal(m4.cachedVersion(entryPath, { invocation }), '1.2.3');

  // 修改 invocation 里的 node.exe → 立即失效
  fs.writeFileSync(nodePath, 'node-v2-upgraded');
  const m5 = freshModules(t).caps;
  assert.equal(m5.readHelp(entryPath, { invocation, now: () => 50_000 }), '');
  assert.equal(m5.cachedVersion(entryPath, { invocation }), '');
  const dshCalls = [];
  await m5.prepare(entryPath, { invocation, exec: fakeExec({ '--version': '1.2.4', '--help': HELP_V2 }, dshCalls).exec, now: () => 50_000 });
  assert.equal(dshCalls.length, 2);
});

for (const [label, setup] of [
  ['JSON 损坏', file => fs.writeFileSync(file, '{not-valid-json', 'utf8')],
  ['顶层非对象', file => fs.writeFileSync(file, '[]', 'utf8')],
  ['顶层版本字段不是 1', file => fs.writeFileSync(file, JSON.stringify({ version: 99, entries: {} }), 'utf8')],
  ['顶层版本字段类型异常', file => fs.writeFileSync(file, JSON.stringify({ version: '1', entries: {} }), 'utf8')],
  ['条目版本字段非法', (file, cmd) => {
    const s = fs.statSync(cmd);
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      entries: { [cmd]: { version: 'not-a-version', text: HELP_V1, file: cmd, stamp: `${s.size}:${s.mtimeMs}`, at: 1000 } },
    }), 'utf8');
  }],
  ['条目版本字段为数字', (file, cmd) => {
    const s = fs.statSync(cmd);
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      entries: { [cmd]: { version: 12615, text: HELP_V1, file: cmd, stamp: `${s.size}:${s.mtimeMs}`, at: 1000 } },
    }), 'utf8');
  }],
  ['缓存路径是目录（不可读）', file => fs.mkdirSync(file, { recursive: true })],
]) {
  test(`异常落盘缓存静默忽略、不抛错：${label}`, async t => {
    const dataDir = tempDir(t);
    const command = fakeCli(t, 'codeagent-v1');
    const cacheFile = path.join(dataDir, 'cache', 'codeagent-capabilities.json');
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    setup(cacheFile, command);
    withHubDataDir(t, dataDir);

    const caps = freshModules(t).caps;
    assert.equal(caps.readHelp(command, { now: () => 2000 }), '');
    assert.equal(caps.cachedVersion(command), '');

    const calls = [];
    await caps.prepare(command, {
      exec: fakeExec({ '--version': '1.2615.0.0\n', '--help': HELP_V2 }, calls).exec,
      platform: 'win32',
      now: () => 2000,
    });
    assert.equal(calls.length, 2, '忽略损坏缓存后应正常探测');
    assert.equal(caps.readHelp(command, { now: () => 2000 }), HELP_V2);
  });
}

test('写盘采用 tmp + rename 原子替换，且 rename 失败时不破坏原文件也不抛错', async t => {
  const dataDir = tempDir(t);
  const command = fakeCli(t, 'codeagent-v1');
  const cacheDir = path.join(dataDir, 'cache');
  const cacheFile = path.join(cacheDir, 'codeagent-capabilities.json');
  withHubDataDir(t, dataDir);

  const ops = [];
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  t.mock.method(fs, 'writeFileSync', (file, data, ...rest) => {
    if (String(file).startsWith(cacheDir)) ops.push({ op: 'write', file: String(file), text: String(data) });
    return origWrite.call(fs, file, data, ...rest);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === cacheFile) ops.push({ op: 'rename', from: String(from), to: String(to) });
    return origRename.call(fs, from, to);
  });

  const caps = freshModules(t).caps;
  await caps.prepare(command, {
    exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }).exec,
    platform: 'win32',
    now: () => 10_000,
  });

  assert.equal(ops.length, 2);
  assert.equal(ops[0].op, 'write');
  assert.notEqual(ops[0].file, cacheFile, '不应直接覆盖目标缓存文件');
  assert.match(ops[0].file, /\.tmp$/);
  assert.equal(path.dirname(ops[0].file), cacheDir, '临时文件应在同目录以保证同盘原子 rename');
  assert.equal(ops[1].op, 'rename');
  assert.equal(ops[1].from, ops[0].file);
  assert.equal(ops[1].to, cacheFile);
  assert.deepEqual(fs.readdirSync(cacheDir), ['codeagent-capabilities.json'], '原子写后不应残留临时文件');

  // 模拟 renameSync 失败：原文件内容保留、不抛错、临时文件清理
  const originalContent = fs.readFileSync(cacheFile, 'utf8');
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === cacheFile) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return origRename.call(fs, from, to);
  });
  fs.writeFileSync(command, 'codeagent-v2-upgrade');
  await caps.prepare(command, {
    exec: fakeExec({ '--version': '1.2615.0.0\n', '--help': HELP_V2 }).exec,
    platform: 'win32',
    now: () => 20_000,
  });
  assert.equal(fs.readFileSync(cacheFile, 'utf8'), originalContent, 'rename 失败时原文件不能被破坏');
  assert.deepEqual(fs.readdirSync(cacheDir), ['codeagent-capabilities.json'], '失败后也应清理临时文件');
});

test('新用户首次无缓存时行为不变；探测失败不落盘；多 command 共存且遵守大小上限', async t => {
  const dataDir = tempDir(t);
  const cmdA = fakeCli(t, 'cli-a', 'codeagent-a.cmd');
  const cmdB = fakeCli(t, 'cli-b', 'codeagent-b.cmd');
  const cacheFile = path.join(dataDir, 'cache', 'codeagent-capabilities.json');
  withHubDataDir(t, dataDir);

  const first = freshModules(t).caps;
  assert.equal(first.readHelp(cmdA, { now: () => 1000 }), '');
  assert.equal(fs.existsSync(cacheFile), false, '首次冷读取不应产生空缓存文件');

  // 探测失败（无有效 help）不落盘
  await first.prepare(cmdA, { exec: fakeExec({ '--version': '1.2605.05.01\n' }).exec, platform: 'win32', now: () => 1000 });
  assert.equal(fs.existsSync(cacheFile), false, '读不到有效 help 时不应落盘');

  // 两个命令先后探测成功，均落盘且互不覆盖
  await first.prepare(cmdA, { exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }).exec, platform: 'win32', now: () => 7 * 3600 * 1000 });
  await first.prepare(cmdB, { exec: fakeExec({ '--version': '1.2615.0.0\n', '--help': HELP_V2 }).exec, platform: 'win32', now: () => 7 * 3600 * 1000 + 100 });

  const restarted = freshModules(t).caps;
  const noExec = () => assert.fail('重启后两个命令都应命中落盘缓存');
  await restarted.prepare(cmdA, { exec: noExec, now: () => 7 * 3600 * 1000 + 500 });
  await restarted.prepare(cmdB, { exec: noExec, now: () => 7 * 3600 * 1000 + 500 });
  assert.equal(restarted.readHelp(cmdA, { exec: noExec, now: () => 7 * 3600 * 1000 + 500 }), HELP_V1);
  assert.equal(restarted.readHelp(cmdB, { exec: noExec, now: () => 7 * 3600 * 1000 + 500 }), HELP_V2);
  assert.ok(fs.statSync(cacheFile).size <= 96 * 1024);
});

test('经 cli-capabilities.prepareForKind / snapshot 跨重启复用落盘缓存', async t => {
  const dataDir = tempDir(t);
  const command = fakeCli(t, 'codeagent-v1');
  const env = { ...process.env, AI_HUB_CODEAGENT_COMMAND: command, CLAUDE_HUB_DATA_DIR: dataDir };

  const first = freshModules(t).cliCaps;
  const calls = [];
  await first.prepareForKind('codeagent', {
    env,
    platform: 'win32',
    exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }, calls).exec,
    now: () => 10_000,
  });
  assert.equal(calls.length, 2);

  // 模拟 Hub 重启
  const restarted = freshModules(t).cliCaps;
  const neverExec = () => assert.fail('重启后 prepareForKind 应直接命中落盘缓存');
  await restarted.prepareForKind('codeagent', { env, platform: 'win32', exec: neverExec, now: () => 20_000 });
  const snap = restarted.snapshot('codeagent', { env, platform: 'win32', exec: neverExec, now: () => 20_000 });
  assert.equal(snap.version, '1.2605.05.01');
  assert.equal(snap.help, HELP_V1);
  assert.deepEqual(restarted.filterArgs('codeagent', FULL, { env, platform: 'win32', exec: neverExec, now: () => 20_000 }).args, ['--model', 'm']);
});

test('超 6 小时直接 readHelp 先用旧缓存并后台刷新；若后台刷新彻底失败则保留原同 stamp 能力', async t => {
  const dataDir = tempDir(t);
  const command = fakeCli(t, 'codeagent-v1');
  withHubDataDir(t, dataDir);

  const t0 = 10_000;
  const first = freshModules(t).caps;
  await first.prepare(command, {
    exec: fakeExec({ '--version': '1.2605.05.01\n', '--help': HELP_V1 }).exec,
    platform: 'win32',
    now: () => t0,
  });

  const restarted = freshModules(t).caps;
  const t1 = t0 + 8 * 3600 * 1000;
  const calls = [];
  const heldFail = fakeExec({}, calls, { hold: true });
  assert.equal(restarted.readHelp(command, { exec: heldFail.exec, platform: 'win32', now: () => t1 }), HELP_V1);
  assert.equal(restarted.readHelp(command, { exec: heldFail.exec, platform: 'win32', now: () => t1 }), HELP_V1);
  await new Promise(setImmediate);
  assert.equal(calls.length, 2, '重复 readHelp 只触发一次后台刷新');

  heldFail.releases.shift()();
  heldFail.releases.shift()();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(restarted.readHelp(command, { exec: () => assert.fail('刷新后不应立即重探'), now: () => t1 + 1000 }), HELP_V1);
  assert.equal(restarted.cachedVersion(command), '1.2605.05.01');
});

test('多条目超过条目数与体积上限时自动裁剪，保持文件在几十 KB 内', async t => {
  const dataDir = tempDir(t);
  const cacheFile = path.join(dataDir, 'cache', 'codeagent-capabilities.json');
  withHubDataDir(t, dataDir);
  const caps = freshModules(t).caps;
  const largeHelp = 'Usage: cli\n' + Array.from({ length: 400 }, (_, i) => `  --flag-${i} <value> description`).join('\n') + '\n';
  for (let i = 0; i < 20; i++) {
    const cmd = fakeCli(t, `bin-${i}`, `cli-${i}.cmd`);
    await caps.prepare(cmd, {
      exec: fakeExec({ '--version': `1.0.${i}\n`, '--help': largeHelp }).exec,
      platform: 'win32',
      now: () => 10_000 + i * 1000,
    });
  }
  const stat = fs.statSync(cacheFile);
  assert.ok(stat.size <= 96 * 1024, `落盘文件应受体积上限约束，实际 ${stat.size} 字节`);
  const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.ok(Object.keys(parsed.entries).length <= 16, '条目数不应超过上限');
  assert.ok(Object.keys(parsed.entries).length >= 1, '应至少保留最新一条');
});
