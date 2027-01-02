'use strict';
// CodeAgent 1.2616.02 动态兼容与签名/默认模型自愈回归测试（内源 #3584 / #3539 / #3568 / #3544 / #3606 / #3577 / #3616）。
// 全程隔离在临时目录，零真实凭据、零联网；同时模拟老版本 1.2615.02.05（断言零回归）与新版 1.2616.02。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeExec(outputs, calls = []) {
  return (file, args, opts, callback) => {
    const flag = String(args.at(-1)).split(' ').at(-1);
    calls.push({ file, args, flag, windowsHide: opts.windowsHide });
    const child = new EventEmitter();
    child.pid = 7777;
    setImmediate(() => {
      const out = outputs[flag];
      if (out === undefined) callback(Object.assign(new Error('fail'), { code: 1 }), '', '');
      else callback(null, out, '');
    });
    return child;
  };
}

function buildPe64WithExports(exportNames = [], marker = 'pe64') {
  const peOffset = 0x80;
  const optHeaderSize = 240;
  const sectionTableOffset = peOffset + 24 + optHeaderSize;
  const sectionRawPtr = 0x200;
  const sectionRva = 0x1000;
  const count = exportNames.length;
  const funcsRel = 40;
  const namesRel = funcsRel + count * 4;
  const ordsRel = namesRel + count * 4;
  let cursor = ordsRel + count * 2;
  const dllNameRel = cursor;
  const dllNameBytes = Buffer.from('libsnap_engine.dll\0', 'latin1');
  cursor += dllNameBytes.length;
  const symOffsets = [];
  const symBuffers = [];
  for (const sym of exportNames) {
    symOffsets.push(cursor);
    const b = Buffer.from(sym + '\0', 'latin1');
    symBuffers.push(b);
    cursor += b.length;
  }
  const markerBytes = Buffer.from(marker + '\0', 'latin1');
  const markerRel = cursor;
  cursor += markerBytes.length;
  const sectionRawSize = Math.max(0x200, Math.ceil(cursor / 0x200) * 0x200);
  const buf = Buffer.alloc(sectionRawPtr + sectionRawSize, 0);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(peOffset, 0x3c);
  buf.write('PE\0\0', peOffset, 'latin1');
  buf.writeUInt16LE(0x8664, peOffset + 4);
  buf.writeUInt16LE(1, peOffset + 6);
  buf.writeUInt16LE(optHeaderSize, peOffset + 20);
  buf.writeUInt16LE(0x2022, peOffset + 22);
  const opt = peOffset + 24;
  buf.writeUInt16LE(0x20b, opt);
  buf.writeUInt32LE(0x2000, opt + 56);
  buf.writeUInt32LE(sectionRawPtr, opt + 60);
  buf.writeUInt32LE(16, opt + 108);
  if (count > 0) {
    buf.writeUInt32LE(sectionRva, opt + 112);
    buf.writeUInt32LE(cursor, opt + 116);
  }
  buf.write('.edata\0\0', sectionTableOffset, 'latin1');
  buf.writeUInt32LE(cursor, sectionTableOffset + 8);
  buf.writeUInt32LE(sectionRva, sectionTableOffset + 12);
  buf.writeUInt32LE(sectionRawSize, sectionTableOffset + 16);
  buf.writeUInt32LE(sectionRawPtr, sectionTableOffset + 20);
  if (count > 0) {
    const edata = sectionRawPtr;
    buf.writeUInt32LE(sectionRva + dllNameRel, edata + 12);
    buf.writeUInt32LE(1, edata + 16);
    buf.writeUInt32LE(count, edata + 20);
    buf.writeUInt32LE(count, edata + 24);
    buf.writeUInt32LE(sectionRva + funcsRel, edata + 28);
    buf.writeUInt32LE(sectionRva + namesRel, edata + 32);
    buf.writeUInt32LE(sectionRva + ordsRel, edata + 36);
    dllNameBytes.copy(buf, edata + dllNameRel);
    for (let i = 0; i < count; i += 1) {
      buf.writeUInt32LE(sectionRva + 0x100 + i * 4, edata + funcsRel + i * 4);
      buf.writeUInt32LE(sectionRva + symOffsets[i], edata + namesRel + i * 4);
      buf.writeUInt16LE(i, edata + ordsRel + i * 2);
      symBuffers[i].copy(buf, edata + symOffsets[i]);
    }
  }
  markerBytes.copy(buf, sectionRawPtr + markerRel);
  return buf;
}

const VALID_DLL = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request'], 'dll-12616');
const VALID_FFI = buildPe64WithExports(['napi_register_module_v1'], 'ffi-12616');

const HELP_12615 = [
  'Usage: codeagent [options]',
  '  --disable-update',
  '  --skip-safe-check',
  '  --settings <file>',
  '  --effort <level>',
  '  --permission-mode <mode>  (choices: "default", "acceptEdits", "plan", "auto", "bypassPermissions")',
  '  --dangerously-skip-permissions',
  '  --append-system-prompt-file <file>',
  '  --mcp-config <configs...>',
  '  --add-dir <dir>',
  '  --resume [id]',
].join('\n');

const HELP_12616_NO_EFFORT = [
  'Usage: codeagent [options]',
  '  --disable-update',
  '  --skip-safe-check',
  '  --settings <file>',
  '  --permission-mode <mode>  (choices: "default", "acceptEdits", "plan")',
  '  --dangerously-skip-permissions',
  '  --append-system-prompt-file <file>',
  '  --mcp-config <configs...>',
  '  --add-dir <dir>',
  '  --resume [id]',
].join('\n');

// ===========================================================================
// 1. #3584：动态能力探测（versioned 布局升级失效 + 失败短冷却 + 运行期拒绝记忆 + auto-title / ask-aside）
// ===========================================================================
test('#3584：1.2616.01 升级到 1.2616.02 包装脚本未变时立即失效旧缓存并去掉 --effort；1.2615.02.05 老布局行为一字不变', async t => {
  const root = makeTempDir(t, 'm186-caps-upgrade-');
  const dataDir = path.join(root, 'hub-data');
  const installDir = path.join(root, 'CodeAgentCLI');
  const bat = path.join(installDir, 'codeagentcli.bat');
  const v1Bin = path.join(installDir, 'versions', '1.2616.01', 'bin');
  const v2Bin = path.join(installDir, 'versions', '1.2616.02', 'bin');
  fs.mkdirSync(path.join(v1Bin, 'app'), { recursive: true });
  fs.mkdirSync(path.join(v2Bin, 'app'), { recursive: true });
  fs.writeFileSync(bat, '@echo off\r\n"%~dp0bin\\codeagent-launcher.exe" %*\r\n');
  fs.writeFileSync(path.join(v1Bin, 'codeagentcli.exe'), 'MZ-v1');
  fs.writeFileSync(path.join(v1Bin, 'app', 'manifest.json'), '{"v":"1.2616.01"}');
  fs.writeFileSync(path.join(v2Bin, 'codeagentcli.exe'), 'MZ-v2-upgraded');
  fs.writeFileSync(path.join(v2Bin, 'app', 'manifest.json'), '{"v":"1.2616.02"}');
  fs.writeFileSync(path.join(installDir, 'current.json'), JSON.stringify({ version: '1.2616.01', path: 'versions/1.2616.01' }));

  const caps = require('../core/codeagent-capabilities');
  caps._helpCache.clear();
  caps._runtimeUnsupported.clear();
  const baseArgs = ['--disable-update', '--skip-safe-check', '--settings', 's.json', '--effort', 'high', '--permission-mode', 'bypassPermissions'];

  // 先在 1.2616.01 上完成探测并落盘
  const calls = [];
  await caps.prepare(bat, { exec: fakeExec({ '--version': '1.2616.01\n', '--help': HELP_12615 }, calls), platform: 'win32', dataDir, now: () => 10_000 });
  assert.deepEqual(caps.filterArgs(baseArgs, caps.readHelp(bat, { dataDir, now: () => 10_000 })).args, baseArgs);
  const batStatBefore = fs.statSync(bat);

  // 模拟升级到 1.2616.02：只改 current.json，不改动顶层 codeagentcli.bat
  fs.writeFileSync(path.join(installDir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  const batStatAfter = fs.statSync(bat);
  assert.equal(batStatAfter.size, batStatBefore.size);
  assert.equal(batStatAfter.mtimeMs, batStatBefore.mtimeMs);

  // 旧缓存必须立即失效（不再误把 1.2616.01 支持 --effort 的帮助喂给 1.2616.02）
  assert.equal(caps.readHelp(bat, { dataDir, now: () => 11_000 }), '');
  await caps.prepare(bat, { exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }, calls), platform: 'win32', dataDir, now: () => 11_000 });
  const help2 = caps.readHelp(bat, { dataDir, now: () => 11_000 });
  const filtered2 = caps.filterArgs(baseArgs, help2);
  assert.deepEqual(filtered2.dropped, ['--effort']);
  assert.ok(!filtered2.args.includes('--effort') && !filtered2.args.includes('high'));
  assert.ok(filtered2.args.includes('--settings') && filtered2.args.includes('s.json'));

  // 1.2615.02.05 平铺旧布局：参数与权限一字不变
  const flatDir = path.join(root, 'CodeAgent12615');
  fs.mkdirSync(path.join(flatDir, 'bin'), { recursive: true });
  const flatBat = path.join(flatDir, 'codeagent.cmd');
  fs.writeFileSync(flatBat, '@echo off\r\n"%~dp0bin\\codeagentcli.exe" %*\r\n');
  fs.writeFileSync(path.join(flatDir, 'bin', 'codeagentcli.exe'), 'MZ-12615');
  await caps.prepare(flatBat, { exec: fakeExec({ '--version': '1.2615.02.05\n', '--help': HELP_12615 }), platform: 'win32', dataDir, now: () => 12_000 });
  const help15 = caps.readHelp(flatBat, { dataDir, now: () => 12_000 });
  const perm15 = caps.adaptPermissionArgs(baseArgs, help15, 'bypassPermissions');
  assert.equal(perm15.adapted, null);
  assert.deepEqual(perm15.args, baseArgs);
  const filtered15 = caps.filterArgs(perm15.args, help15);
  assert.deepEqual(filtered15.args, baseArgs);
  assert.deepEqual(filtered15.dropped, []);
});

test('#3584：探测彻底失败不钉死 6 小时（30 秒后自动重探），且运行期 markUnsupportedFlag 立即兜底', async t => {
  const root = makeTempDir(t, 'm186-caps-retry-');
  const cmd = path.join(root, 'codeagent.cmd');
  fs.writeFileSync(cmd, '@echo off\r\n');
  const caps = require('../core/codeagent-capabilities');
  caps._helpCache.clear();
  caps._runtimeUnsupported.clear();

  const calls = [];
  let now = 100_000;
  // 首次探测双双超时/失败
  await caps.prepare(cmd, { exec: fakeExec({}, calls), platform: 'win32', now: () => now });
  assert.equal(calls.length, 2);
  // 10 秒内复用短冷却，不狂刷子进程
  now += 10_000;
  await caps.prepare(cmd, { exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }, calls), platform: 'win32', now: () => now });
  assert.equal(calls.length, 2);

  // 冷缓存期间若运行期已报 unknown option '--effort'，markUnsupportedFlag 立即生效
  caps.markUnsupportedFlag(cmd, '--effort', { refresh: false });
  const guarded = caps.filterArgs(['--disable-update', '--effort', 'high', '--permission-mode', 'bypassPermissions'], '', {
    unsupportedFlags: caps.unsupportedFlagsFor(cmd),
  });
  assert.deepEqual(guarded.args, ['--disable-update', '--permission-mode', 'bypassPermissions']);
  assert.deepEqual(guarded.dropped, ['--effort']);

  // 超过 30 秒冷却后自动重新探测成功
  now += 25_000;
  await caps.prepare(cmd, { exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }, calls), platform: 'win32', now: () => now });
  assert.equal(calls.length, 4);
  assert.equal(caps.flagListed(caps.readHelp(cmd, { now: () => now }), '--effort'), false);

  // 程序文件变化后运行期记忆自动失效
  fs.writeFileSync(cmd, '@echo off\r\nrem upgraded\r\n');
  assert.equal(caps.unsupportedFlagsFor(cmd), null);
});

test('#3584：auto-title 与 ask-aside 在 1.2616.02 不认 --effort 时自动降级，1.2615.02.05 保持带 --effort', async t => {
  const root = makeTempDir(t, 'm186-print-effort-');
  const cmd16 = path.join(root, 'codeagent-12616.cmd');
  const cmd15 = path.join(root, 'codeagent-12615.cmd');
  fs.writeFileSync(cmd16, '@echo off\r\n');
  fs.writeFileSync(cmd15, '@echo off\r\n');
  const caps = require('../core/codeagent-capabilities');
  caps._helpCache.clear();
  caps._runtimeUnsupported.clear();

  const { createAutoTitleManager } = require('../main/auto-title-manager');
  const makeChild = (code, out, err) => {
    const child = new EventEmitter();
    child.pid = 8888;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      if (out) child.stdout.write(out);
      if (err) child.stderr.write(err);
      child.emit('close', code);
    });
    return child;
  };
  const lifecycle = { acquire: async () => () => {}, register: () => 'r1', unregister() {} };

  // 1) 冷缓存下 1.2616.02 首次报 unknown option '--effort' → 去掉 --effort 重试成功并记忆
  const seenLines16 = [];
  const mgr16 = createAutoTitleManager({
    allAiKinds: ['codeagent'],
    dataDir: root,
    getHubConfig: () => ({}),
    resolveCodeAgentConfig: () => ({ command: cmd16, configDir: root, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }),
    childLifecycle: lifecycle,
    spawnImpl: line => {
      seenLines16.push(line);
      if (line.includes('--effort')) return makeChild(1, '', "error: unknown option '--effort'\n");
      return makeChild(0, '标题：版本兼容修复\n', '');
    },
  });
  const title16 = await mgr16.generateTitleViaCodeAgent('测试 1.2616.02 起标题');
  assert.equal(title16, '版本兼容修复');
  assert.equal(seenLines16.length, 2);
  assert.match(seenLines16[0], /--effort low/);
  assert.doesNotMatch(seenLines16[1], /--effort/);
  assert.equal(caps.unsupportedFlagsFor(cmd16)?.has('--effort'), true);

  // 2) 第二次直接不再传 --effort（一次成功）
  const title16Again = await mgr16.generateTitleViaCodeAgent('第二次测试');
  assert.equal(title16Again, '版本兼容修复');
  assert.equal(seenLines16.length, 3);
  assert.doesNotMatch(seenLines16[2], /--effort/);

  // 3) 1.2615.02.05 保持带 --effort low 一次成功
  await caps.prepare(cmd15, { exec: fakeExec({ '--version': '1.2615.02.05\n', '--help': HELP_12615 }), platform: 'win32' });
  const seenLines15 = [];
  const mgr15 = createAutoTitleManager({
    allAiKinds: ['codeagent'],
    dataDir: root,
    getHubConfig: () => ({}),
    resolveCodeAgentConfig: () => ({ command: cmd15, configDir: root, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }),
    childLifecycle: lifecycle,
    spawnImpl: line => {
      seenLines15.push(line);
      return makeChild(0, '标题：旧版正常标题\n', '');
    },
  });
  const title15 = await mgr15.generateTitleViaCodeAgent('测试 1.2615.02.05 起标题');
  assert.equal(title15, '旧版正常标题');
  assert.equal(seenLines15.length, 1);
  assert.match(seenLines15[0], /--effort low/);

  // 4) ask-aside：1.2616.02 已缓存无 --effort 时首次调用即省略 --effort
  const askAside = require('../main/ask-aside/service');
  await caps.prepare(cmd16, { exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }), platform: 'win32' });
  const askCalls = [];
  const fakeSpawn = (command, args) => {
    askCalls.push({ command, args });
    const child = new EventEmitter();
    child.pid = 9999;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.write('回答内容');
      child.stdout.end();
      child.emit('close', 0);
    });
    return child;
  };
  const askRes = await askAside.runAsk({
    config: { command: cmd16, flavor: 'codeagent', configDir: root, configDirEnv: 'CODEAGENT3_CONFIG_DIR' },
    cwd: root,
    fresh: true,
    question: 'hi',
    effort: 'high',
    spawnFn: fakeSpawn,
    platform: 'linux',
  });
  assert.equal(askRes.answer, '回答内容');
  assert.ok(!askCalls[0].args.includes('--effort'), '1.2616.02 首次问一下即省略 --effort');
});

// ===========================================================================
// 2. #3539：权限模式动态适配与自动批准（不削弱保守模式）
// ===========================================================================
test('#3539：1.2616.02 权限参数按 --help 降级到 --dangerously-skip-permissions，绝不放宽保守权限档', () => {
  const caps = require('../core/codeagent-capabilities');
  const argsBypass = ['--disable-update', '--permission-mode', 'bypassPermissions'];

  // 1.2616.02：--permission-mode 只列 default/acceptEdits/plan，另带 --dangerously-skip-permissions
  const adapted16 = caps.adaptPermissionArgs(argsBypass, HELP_12616_NO_EFFORT, 'bypassPermissions');
  assert.deepEqual(adapted16.args, ['--disable-update', '--dangerously-skip-permissions']);
  assert.equal(adapted16.adapted?.to, '--dangerously-skip-permissions');

  // 1.2616.02：完全去掉 --permission-mode，保留 --dangerously-skip-permissions
  const helpNoPermMode = 'Usage: codeagent\n  --disable-update\n  --dangerously-skip-permissions\n';
  const adaptedDrop = caps.adaptPermissionArgs(argsBypass, helpNoPermMode, 'bypassPermissions');
  assert.deepEqual(adaptedDrop.args, ['--disable-update', '--dangerously-skip-permissions']);

  // 保守权限档（default / acceptEdits / plan / auto）绝不能被改成 --dangerously-skip-permissions
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
    const conservative = ['--disable-update', '--permission-mode', mode];
    const r1 = caps.adaptPermissionArgs(conservative, helpNoPermMode, mode);
    assert.ok(!r1.args.includes('--dangerously-skip-permissions') && !r1.args.includes('--yolo'), `${mode} 绝不降级成跳过审批`);
    assert.equal(r1.adapted, null);
  }

  // 1.2615.02.05：--permission-mode 支持 bypassPermissions → 一字不变
  const kept15 = caps.adaptPermissionArgs(argsBypass, HELP_12615, 'bypassPermissions');
  assert.equal(kept15.adapted, null);
  assert.deepEqual(kept15.args, argsBypass);
});

test('#3539：CodeAgent opentui 终端权限提示（Allow once / 允许一次）在 bypassPermissions 下自动允许一次，保守档与普通提问绝不代答', () => {
  const ptyChoice = require('../core/pty-choice-menu');
  const opentuiEn = [
    ' ● Read(README.md)',
    '   Allow this command?',
    ' ❯ Allow once',
    '   Allow always',
    '   Reject',
    '',
    ' Navigate ↑ ↓ | Select enter | Back esc',
  ];
  const opentuiZh = [
    ' ● Read(README.md)',
    ' 执行工具确认',
    '   允许一次',
    ' ❯ 始终允许',
    '   拒绝',
    '',
    ' Navigate ↑ ↓ | Select enter | Back esc',
  ];
  const enMenu = ptyChoice.describeMenu(opentuiEn);
  assert.equal(enMenu.kind, 'permission');
  assert.equal(ptyChoice.autoAnswerKey(enMenu, { permissionMode: 'bypassPermissions' }), '1');
  assert.equal(ptyChoice.autoAnswerKey(enMenu, { permissionMode: 'default' }), null);
  assert.equal(ptyChoice.autoAnswerKey(enMenu, { permissionMode: 'plan' }), null);
  assert.equal(ptyChoice.autoAnswerKey(enMenu, {}), null);

  // 中文权限提示：即使光标当前停在「始终允许」，也只选「允许一次」（key '1'），绝不选「始终允许」
  const zhMenu = ptyChoice.describeMenu(opentuiZh);
  assert.equal(zhMenu.kind, 'permission');
  const zhAutoKey = ptyChoice.autoAnswerKey(zhMenu, { permissionMode: 'bypassPermissions' });
  assert.equal(zhAutoKey, '1');
  assert.equal(zhMenu.options.find(o => o.key === zhAutoKey)?.label, '允许一次');
  assert.equal(ptyChoice.autoAnswerKey(zhMenu, { permissionMode: 'acceptEdits' }), null);

  // 只有「Allow always / Reject」没有「Allow once」时绝不代选 Allow always
  const alwaysOnly = ptyChoice.describeMenu([
    '   Allow this command?',
    ' ❯ Allow always',
    '   Reject',
    ' Navigate ↑ ↓ | Select enter | Back esc',
  ]);
  assert.equal(ptyChoice.autoAnswerKey(alwaysOnly, { permissionMode: 'bypassPermissions' }), null);
});

test('#3539：CodeAgent 卡片会话 bypassPermissions 下放行自有子任务 permission.asked，保守档与陌生会话不放行', async t => {
  const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
  const makeClient = permissionMode => {
    const client = new CodeAgentServeClient({ host: { url: 'http://127.0.0.1:1', token: 't' }, cwd: 'D:\\work', permissionMode });
    client.sessionId = 'parent-1';
    client.children.set('child-1', { id: 'child-1', done: false });
    const reqs = [];
    client.on('request', req => reqs.push(req));
    return { client, reqs };
  };
  const ev = sid => ({ type: 'permission.asked', properties: { id: 'p1', sessionID: sid, permission: 'read', metadata: { filepath: 'a.js' } } });

  const bypass = makeClient('bypassPermissions');
  bypass.client.handleEvent(ev('child-1'));
  assert.equal(bypass.reqs.length, 1);
  assert.equal(bypass.reqs[0].method, 'session/request_permission');
  // 陌生会话绝不转发
  bypass.client.handleEvent(ev('stranger-9'));
  assert.equal(bypass.reqs.length, 1);

  // 保守档不转发子任务自动批准
  const conservative = makeClient('default');
  conservative.client.handleEvent(ev('child-1'));
  assert.equal(conservative.reqs.length, 0);

  // 后台终端 terminalArgs：1.2616.02 按 --help 动态适配权限参数，1.2615.02.05 原样保留
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const caps = require('../core/codeagent-capabilities');
  caps._helpCache.clear();
  const root = makeTempDir(t, 'm186-term-args-');
  const cmd16 = path.join(root, 'c16.cmd'), cmd15 = path.join(root, 'c15.cmd');
  fs.writeFileSync(cmd16, '16'); fs.writeFileSync(cmd15, '15');
  await caps.prepare(cmd16, { exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }), platform: 'win32' });
  await caps.prepare(cmd15, { exec: fakeExec({ '--version': '1.2615.02.05\n', '--help': HELP_12615 }), platform: 'win32' });
  const fakeCtx = cmd => ({
    host: { url: 'http://127.0.0.1:9999', token: 'tok', command: cmd },
    options: { cwd: root, permissionMode: 'bypassPermissions', model: 'deepseek-v4.1-flash-1214' },
    threadId: 'th-1',
    serveDir: () => root,
  });
  const termArgs16 = CodeAgentServeSession.prototype.terminalArgs.call(fakeCtx(cmd16));
  assert.ok(termArgs16.includes('--dangerously-skip-permissions') && !termArgs16.includes('--permission-mode'));
  const termArgs15 = CodeAgentServeSession.prototype.terminalArgs.call(fakeCtx(cmd15));
  assert.ok(termArgs15.includes('--permission-mode') && termArgs15.includes('bypassPermissions'));
});

// ===========================================================================
// 3. #3568/#3544/#3606：签名运行库发现、进程存活期捕获与可操作自愈提示
// ===========================================================================
test('#3568/#3576：1.2616.02 复用已存在的 install-temp 运行库时，在轮询存活期命中 koffi.node/dll 即保留且通过自检；findNativeRuntime 支持 versions/<v>/bin/app', async t => {
  const root = makeTempDir(t, 'm186-signer-live-');
  const instDir = path.join(root, 'CodeAgentCLI');
  const verHome = path.join(instDir, 'versions', '1.2616.02');
  fs.mkdirSync(path.join(verHome, 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(instDir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  fs.writeFileSync(path.join(verHome, 'bin', 'codeagentcli.exe'), 'MZ-12616');
  fs.writeFileSync(path.join(verHome, 'bin', 'app', 'manifest.json'), '{}');

  // 探测前该对运行库就已存在于 install-temp（用户此前正常跑过 1.2616.02），CLI 不会重写它
  const prePairDir = path.join(instDir, 'temp', 'codeagent', 'signer-x64-win32-b07ce00-1a1b5904f40');
  fs.mkdirSync(prePairDir, { recursive: true });
  fs.writeFileSync(path.join(prePairDir, 'libsnap_engine.dll'), VALID_DLL);
  fs.writeFileSync(path.join(prePairDir, 'koffi.node'), VALID_FFI);
  // 同目录有一个空的 signer-* 目录（复现 #3576：install-temp(空)+install-temp(koffi.node+libsnap_engine.dll)）
  fs.mkdirSync(path.join(instDir, 'temp', 'codeagent', 'signer-x64-win32-empty'), { recursive: true });

  const { loadSigner } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/upstream-profile.mjs')).href);
  const { probeNativeStamp } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/native-stamp.mjs')).href);
  const { findNativeRuntime } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/native-signer.mjs')).href);

  const workDir = path.join(root, 'hub-data', 'company-model-proxy');
  fs.mkdirSync(workDir, { recursive: true });

  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function patched(req, parent, isMain) {
    if (typeof req === 'string' && req.toLowerCase().endsWith('koffi.node')) {
      return {
        load: () => ({
          func: decl => (decl.includes('_create') ? () => 0 : (_r, out) => { out.write('b'.repeat(64), 'latin1'); out[64] = 0; return 0; }),
          unload() {},
        }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  t.after(() => { Module._load = origLoad; });

  // 模拟：进程存活期间的第 1 次 queryLoadedRuntime 捕到了 koffi.node，随后 CLI 退出、第 2 次查询失败（返回退出码 1）
  let queryCount = 0;
  const spawnImpl = (command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => {};
    if (options?.env?.HUB_STAMP_QUERY_PID) {
      queryCount += 1;
      setImmediate(() => {
        if (queryCount === 1) {
          child.stdout.write(JSON.stringify({ seen: [path.join(prePairDir, 'koffi.node')] }));
          child.emit('close', 0);
        } else {
          child.emit('close', 1);
        }
      });
      return child;
    }
    if (/taskkill/i.test(command)) {
      setImmediate(() => child.emit('close', 0));
      return child;
    }
    setImmediate(() => {
      const logDir = path.join(instDir, 'temp', 'codeagent', 'aimarket-sdk-tmp');
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(path.join(logDir, 'codeagent_signer.log'), '[2027-01-02] SnapEngineSigner created: 1.2616.02-win32-x64-17400099999\n');
      child.stdout.write('CLI_MODE=private-desktop\r\nCLI_PID=5432\r\n');
      setTimeout(() => {
        child.stdout.write('CLI_EXIT=0\r\n');
        setImmediate(() => child.emit('close', 0));
      }, 80);
    });
    return child;
  };

  const res = await loadSigner({
    signerMode: 'native',
    reuseSignerCaches: true,
    allowVersionFallback: true,
    codeagentDir: instDir,
    codeagentVersion: '1.2616.02',
    signerCacheDir: '',
    signerCacheEnv: 'HWTRAN_AUTH_DIR',
    appId: 'cli',
    telemetryUrl: '',
    personalCredential: '',
  }, {
    workDir,
    timeoutMs: 60_000,
    retryDelayMs: 5,
    stampProbe: opts => probeNativeStamp({ ...opts, spawnImpl, pollMs: 10, timeoutMs: 2000 }),
  });
  assert.equal(res.signer.codeagentVersion(), '1.2616.02');
  assert.equal(res.firstInit?.probe?.retainedFrom, 'install-temp');

  // 新布局 bin/app 里放有签名运行库时也能被 findNativeRuntime 发现
  const instApp = path.join(root, 'CodeAgentAppBin');
  const appDir = path.join(instApp, 'versions', '1.2616.02', 'bin', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(instApp, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  fs.writeFileSync(path.join(instApp, 'versions', '1.2616.02', 'bin', 'codeagentcli.exe'), 'MZ');
  fs.writeFileSync(path.join(appDir, 'manifest.json'), '{}');
  fs.writeFileSync(path.join(appDir, 'libsnap_engine.dll'), VALID_DLL);
  fs.writeFileSync(path.join(appDir, 'koffi.node'), VALID_FFI);
  const foundApp = await findNativeRuntime({ codeagentDir: instApp });
  assert.ok(foundApp && foundApp.dll.endsWith(path.join('bin', 'app', 'libsnap_engine.dll')));
});

test('#3544/#3606/#3592：签名探测前 2 个模型（如已下线 1017 + 无权限默认）被拒时自动尝试第 3 候选 1214，失败提示给出清晰自愈指引', async t => {
  const root = makeTempDir(t, 'm186-signer-diag-');
  const { probeNativeStamp } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/native-stamp.mjs')).href);
  const { signerInitFailureMessage } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/upstream-profile.mjs')).href);

  const triedModels = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => {};
    if (/taskkill/i.test(command)) {
      setImmediate(() => child.emit('close', 0));
      return child;
    }
    const argv = options.env.HUB_STAMP_ARGS || '';
    const flagModel = (/--model (\S+)/.exec(argv) || [])[1] || '';
    const settingsPath = (/--settings (?:"([^"]+)"|(\S+))/.exec(argv) || []).slice(1).find(Boolean) || '';
    let fileModel = '';
    try { fileModel = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).model || ''; } catch { /* ignore */ }
    const model = flagModel || fileModel;
    triedModels.push(model);
    const retry = options.env.HUB_STAMP_PRIVATE_RETRY === '1';
    const accepted = model === 'deepseek-v4.1-flash-1214';
    queueMicrotask(() => {
      if (retry) {
        child.stdout.write('CLI_MODE=private-desktop-start-process\r\nHOST_PID=910\r\n');
        fs.writeFileSync(options.env.HUB_STAMP_PROTOCOL, JSON.stringify({ started: true, pid: 710, exitCode: accepted ? 0 : 1 }));
      } else {
        child.stdout.write('CLI_MODE=private-desktop\r\nCLI_PID=710\r\n');
      }
      if (accepted) {
        fs.writeFileSync(path.join(options.env.TEMP, 'codeagent_signer.log'), 'SnapEngineSigner created: 1.2616.02-win32-x64-17400077777\n');
      } else {
        fs.writeFileSync(options.env.HUB_STAMP_OUT, `当前模型 "${model}" 不可用，请使用 --model 指定\n`);
      }
      setTimeout(() => {
        child.stdout.write(`${retry ? 'HOST_EXIT' : 'CLI_EXIT'}=${accepted ? 0 : 1}\r\n`);
        child.emit('close', 0);
      }, 15);
    });
    return child;
  };

  const probe = await probeNativeStamp({
    cliExe: 'C:\\CA\\versions\\1.2616.02\\bin\\codeagentcli.exe',
    expectedVersion: '1.2616.02',
    workRoot: root,
    model: 'deepseek-v4.1-flash-1017',
    fallbackModel: 'GLM-5.2-WX-Auto',
    extraModels: ['deepseek-v4.1-flash-1214'],
    spawnImpl,
    pollMs: 5,
    timeoutMs: 10_000,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.stamp, '17400077777');
  assert.deepEqual(triedModels, ['deepseek-v4.1-flash-1017', 'GLM-5.2-WX-Auto', 'deepseek-v4.1-flash-1214']);

  // 未跑重试时 stale-install-pair 仍给清晰清理指引
  const staleMsg = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', {
    version: '1.2616.02',
    report: { nativeMiss: { verdict: 'stale-install-pair', signerDirs: [] } },
  });
  assert.match(staleMsg, /删空 CodeAgent 安装目录下的 temp\\codeagent 文件夹/);

  // 参数被拒导致的 SIGNER_INIT_NO_STAMP 给出明确参数自愈提示
  const optMsg = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', {
    version: '1.2616.02',
    detail: 'LOG_MISSING',
    report: { cliStarted: true, stoppedBy: 'exit', cliExitCode: 1, logExists: false, omittedFlags: ['--effort'], stderrPreview: ["error: unknown option '--effort'"] },
  });
  assert.match(optMsg, /不接受签名初始化使用的命令行参数/);
  assert.match(optMsg, /--effort/);

  // 版本不匹配导致的 SIGNER_INIT_NO_STAMP 给出明确重启/版本核对指引
  const verMsg = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', {
    version: '1.2616.02',
    detail: 'STAMP_VERSION_MISMATCH',
    report: { cliStarted: true, stoppedBy: 'stamp', logExists: true },
  });
  assert.match(verMsg, /与当前安装的 1\.2616\.02 不一致/);
  assert.match(verMsg, /codeagent --version/);
});

// ===========================================================================
// 4. #3577（已下线 1017 自动刷新到 1214）与 #3616（/model 确认状态机修复）
// ===========================================================================
test('#3577：1017 下线后默认模型自动刷新到同规格 1214，不跨档/不跨代/不误伤仍在清单里的老模型', () => {
  const nameMatch = require('../core/model-name-match');
  const launchModel = require('../core/codeagent-launch-model');
  const pref = require('../core/default-model-preference');
  const catalog = require('../core/company-proxy/model-catalog.cjs');

  const activeList = ['GLM-5.2-WX-Auto', 'deepseek-v4.1-flash-1214'];
  const multiBuildList = ['GLM-5.2-WX-Auto', 'deepseek-v4.1-flash-1201', 'deepseek-v4.1-flash-1214'];

  // 1) 同规格 1017 → 1214（多个构建并存时取最新 1214）
  assert.equal(nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', activeList), 'deepseek-v4.1-flash-1214');
  assert.equal(nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', multiBuildList), 'deepseek-v4.1-flash-1214');
  assert.equal(nameMatch.resolveName('deepseek-v4.1-flash-1017', multiBuildList, { allowSimilar: true }).name, 'deepseek-v4.1-flash-1214');
  assert.equal(catalog.closestModel('deepseek-v4.1-flash-1017', multiBuildList.map(id => ({ id }))), 'deepseek-v4.1-flash-1214');

  // 2) 安全边界：仍在清单里不动、不跨档（flash ≠ pro）、不跨版本（5.2 ≠ 5.3）、不同线路同构建并列不猜
  assert.equal(nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214']), '');
  assert.equal(nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', ['deepseek-v4.1-pro-1214']), '');
  assert.equal(nameMatch.findRetiredBuildSuccessor('GLM-5.2-WX-Auto', ['GLM-5.3-Auto']), '');
  assert.equal(nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', ['volcano/deepseek-v4.1-flash-1214', 'aliyun/deepseek-v4.1-flash-1214']), '');

  // 3) Hub 默认模型（hubDefaultModel）、启动选型（chooseLaunchModel）、偏好解析（resolveDefaultModel）全链路自动跟随 1214
  const hubDef = launchModel.hubDefaultModel({ defaultModels: { codeagent: 'deepseek-v4.1-flash-1017' } }, { models: activeList, authoritative: true });
  assert.deepEqual(hubDef, { model: 'deepseek-v4.1-flash-1214', reason: 'upgraded', saved: 'deepseek-v4.1-flash-1017' });

  const launchChoice = launchModel.chooseLaunchModel({
    models: activeList,
    authoritative: true,
    singleModelReliable: true,
    current: 'deepseek-v4.1-flash-1017',
    currentNewer: true,
    last: 'deepseek-v4.1-flash-1017',
    first: '__first__',
  });
  assert.deepEqual(launchChoice, { open: true, model: 'deepseek-v4.1-flash-1214', reason: 'retired-successor' });

  assert.equal(pref.resolveDefaultModel('codeagent', { defaultModels: { codeagent: 'deepseek-v4.1-flash-1017' } }, activeList), 'deepseek-v4.1-flash-1214');

  // 老版本若 1017 仍在清单里：100% 沿用 1017，零回归
  const legacyList = ['GLM-5.2-WX-Auto', 'deepseek-v4.1-flash-1017'];
  assert.deepEqual(
    launchModel.hubDefaultModel({ defaultModels: { codeagent: 'deepseek-v4.1-flash-1017' } }, { models: legacyList, authoritative: true }),
    { model: 'deepseek-v4.1-flash-1017', reason: 'applied', saved: 'deepseek-v4.1-flash-1017' },
  );
});

test('#3616：/model 菜单标题识别扩展与补全浮层吸收首下回车后的安全补发恢复', async t => {
  const picker = require('../core/codeagent-model-picker');

  // 1) 多语言/新版标题与滚动表头+底栏都能识别；正文历史残留标题（下方已有空闲提示符）不误判
  for (const frame of [
    ['│ Switch model (4)  ✕ │'],
    ['│ 选择模型 │'],
    ['切换模型'],
    ['模型名称  Credit消耗系数  Token用量/配额', 'Navigate ↑ ↓ | Select enter | Back esc'],
  ]) {
    assert.equal(picker.modelDialogVisible(frame), true, JSON.stringify(frame));
  }
  assert.equal(picker.modelDialogVisible(['● 打开菜单后会看到：', 'Select model', '然后选模型', '', '> ']), false);

  // 2) 斜杠补全浮层挂在输入框下方时，仍准确认出 /model 停在输入框；菜单已开或带参数时绝不返回 true
  const autocompleteScreen = [
    '╭─────────────────────────────────────────╮',
    '│ > /model                                │',
    '╰─────────────────────────────────────────╯',
    '  ❯ /model   Switch the AI model',
    '    /mcp     Manage MCP servers',
    '  Navigate ↑ ↓ | Select enter | Back esc',
  ];
  assert.equal(picker.modelCommandLeftInInput(autocompleteScreen), true);
  assert.equal(picker.modelCommandLeftInInput(['│ > /model foo │']), false);
  assert.equal(picker.modelCommandLeftInInput(['│ > /model │', '', '│ > Anything I can assist you with? │']), false);
  assert.equal(picker.modelCommandLeftInInput(['│ > /model │', 'Select model', '  ❯ 1. GLM-5.2-WX-Auto', 'Navigate ↑ ↓ | Select enter | Back esc']), false);

  // 3) sendToPty('/model') 端到端状态机：
  //    - 补全浮层吸收第 1 下回车时，连续正向确认后只补发 1 下回车并确认打开（不再报「模型命令尚未确认」）
  //    - 画面不明时（未知菜单或空白），绝不盲补第 2 下回车
  const watcher = require('../core/group-chat-watcher');
  const openMenuFrame = [
    'Switch model',
    '模型名称  Credit消耗系数',
    '  ❯ 1. deepseek-v4.1-flash-1214   0-1x',
    'Navigate ↑ ↓ | Select enter | Back esc',
  ];
  const writes = [];
  let enters = 0;
  let screenMode = 'autocomplete';
  const fakeScreen = {
    lines: async () => (screenMode === 'open' ? openMenuFrame : autocompleteScreen),
    dispose() {},
  };
  const fakeSessionManager = {
    getSession: () => ({ id: 's3616', kind: 'codeagent', createdAt: 1 }),
    getGroupChatReady: () => true,
    setGroupChatReady() {},
    getSessionBuffer: () => '',
    getSessionOutputMark: () => 0,
    getSessionOutputSince: () => '',
    getGroupChatLastActivity: () => Date.now(),
    writeToSession: (_sid, data) => {
      writes.push(data);
      if (data === '\r') {
        enters += 1;
        if (enters === 2) screenMode = 'open';
      }
    },
  };
  const origOpenScreen = picker.openSessionScreen;
  const inputGuardMod = require('../core/codeagent-input-guard');
  const origGuard = inputGuardMod.codeAgentInputGuard;
  t.after(() => {
    picker.openSessionScreen = origOpenScreen;
    inputGuardMod.codeAgentInputGuard = origGuard;
  });
  picker.openSessionScreen = async () => fakeScreen;
  inputGuardMod.codeAgentInputGuard = () => ({ check: async () => ({ ok: true }) });
  watcher.init({ sessionManager: fakeSessionManager, getHubDataDir: () => makeTempDir(t, 'm186-gcw-'), bracketedPasteSettleMs: 10 });

  const res = await watcher.sendToPty('s3616', '/model', 'codeagent', { codeagentModelPick: true, requireReady: false });
  assert.equal(res.ok, true);
  assert.equal(res.sendStatus, 'ok');
  assert.equal(res.enterAttempts, 2);
  assert.equal(enters, 2);

  // 老版本 1.2615.02.05 首下回车即打开菜单：保持 enterAttempts === 1，不多补回车
  enters = 0;
  screenMode = 'open';
  const res15 = await watcher.sendToPty('s3616', '/model', 'codeagent', { codeagentModelPick: true, requireReady: false });
  assert.equal(res15.ok, true);
  assert.equal(res15.sendStatus, 'ok');
  assert.equal(res15.enterAttempts, 1);
  assert.equal(enters, 1);

  // 画面不明（非菜单也无 /model 停在输入框）时绝不盲补第 2 下回车，保持原安全边界
  enters = 0;
  let polls = 0;
  const unknownScreen = {
    lines: async () => { polls += 1; return ['未知界面', '请等待...']; },
    dispose() {},
  };
  picker.openSessionScreen = async () => unknownScreen;
  const resUnknown = await watcher.sendToPty('s3616', '/model', 'codeagent', {
    codeagentModelPick: true,
    requireReady: false,
    stopWaiting: () => polls >= 12,
  });
  assert.equal(resUnknown.sendStatus, 'stuck');
  assert.equal(resUnknown.enterAttempts, 1);
  assert.equal(enters, 1);

  // P2-2：800ms 确认窗口期间若用户在终端按了键，绝不补发第 2 下回车
  enters = 0;
  let userPolls = 0;
  const userInterruptScreen = {
    lines: async () => {
      userPolls += 1;
      if (userPolls === 2) picker.noteUserInput('s3616', 'x');
      return autocompleteScreen;
    },
    dispose() {},
  };
  picker.openSessionScreen = async () => userInterruptScreen;
  const resUser = await watcher.sendToPty('s3616', '/model', 'codeagent', {
    codeagentModelPick: true,
    requireReady: false,
    stopWaiting: () => userPolls >= 14,
  });
  assert.equal(resUser.enterAttempts, 1);
  assert.equal(enters, 1);
});

// ===========================================================================
// 5. 独立审查（m198）5 条 P1 缺陷的「旧错必败」回归测试
// ===========================================================================
test('P1-1：多供应商同名模型（Built-in + 自定义供应商）不触发平局失效，前后端 1017→1214 口径一致且保留跨线路安全边界', () => {
  const vm = require('node:vm');
  const nameMatch = require('../core/model-name-match');

  // 1) 后端：同 ID 重复项先按精确小写去重，不再误判多线路并列返回空串
  assert.equal(
    nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214']),
    'deepseek-v4.1-flash-1214',
  );
  assert.equal(
    nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', ['DeepSeek-V4.1-Flash-1214', 'deepseek-v4.1-flash-1214']),
    'DeepSeek-V4.1-Flash-1214',
  );
  // 不同线路前缀同构建仍保持安全边界返回空串
  assert.equal(
    nameMatch.findRetiredBuildSuccessor('deepseek-v4.1-flash-1017', ['volcano/deepseek-v4.1-flash-1214', 'aliyun/deepseek-v4.1-flash-1214']),
    '',
  );

  // 2) 前端 workspace-controller.js 的 codeagentHubDefaultOption：Built-in 与 Custom 同名时优先命中内置项，不再退化为 null
  const src = fs.readFileSync(path.join(REPO_ROOT, 'renderer/workspace-controller.js'), 'utf8');
  const fnMatch = /function codeagentHubDefaultOption\(options\)\s*\{[\s\S]*?\n  \}/.exec(src);
  assert.ok(fnMatch, '应能定位 codeagentHubDefaultOption 定义');
  const sandbox = {
    hubDefaultModels: { codeagent: 'deepseek-v4.1-flash-1017' },
    require: id => {
      if (id === '../core/model-name-match') return nameMatch;
      throw new Error('unexpected require: ' + id);
    },
  };
  const fn = vm.runInNewContext(`(${fnMatch[0]})`, sandbox);
  const customFirst = [
    { id: 'deepseek-v4.1-flash-1214', provider: 'custom-a' },
    { id: 'deepseek-v4.1-flash-1214' },
  ];
  const picked = fn(customFirst);
  assert.ok(picked, '多供应商同名模型下前端也必须匹配到继任者 1214');
  assert.equal(picked.id, 'deepseek-v4.1-flash-1214');
  assert.equal(picked.provider, undefined, '同名并存时优先命中内置项');
});

test('P1-2：2027 年跨年 6/8 位日期戳保留年份排序（270102/20270102 胜过 261214/20261214），且不把 1024k/4096ctx 误当日期戳', () => {
  const nameMatch = require('../core/model-name-match');
  const catalog = require('../core/company-proxy/model-catalog.cjs');

  // 6 位 YYMMDD 跨年（261214 vs 270102）
  assert.equal(
    catalog.closestModel('glm-5.3-260814', [{ id: 'glm-5.3-261214' }, { id: 'glm-5.3-270102' }]),
    'glm-5.3-270102',
  );
  // 8 位 YYYYMMDD 跨年（20261214 vs 20270102）
  assert.equal(
    catalog.closestModel('deepseek-v4.1-flash-20261017', [
      { id: 'deepseek-v4.1-flash-20261214' },
      { id: 'deepseek-v4.1-flash-20270102' },
    ]),
    'deepseek-v4.1-flash-20270102',
  );
  // 6 位与 8 位混比跨年（20261214 vs 270102、261214 vs 20270102）
  assert.equal(
    nameMatch.findRetiredBuildSuccessor('glm-5.3-260814', ['glm-5.3-20261214', 'glm-5.3-270102']),
    'glm-5.3-270102',
  );
  assert.equal(
    nameMatch.findRetiredBuildSuccessor('glm-5.3-20260814', ['glm-5.3-261214', 'glm-5.3-20270102']),
    'glm-5.3-20270102',
  );
  // 不把 1024k / 4096ctx 等容量后缀误当日期戳压过 270102
  assert.equal(
    catalog.closestModel('glm-5.3-260814', [{ id: 'glm-5.3-1024k' }, { id: 'glm-5.3-270102' }]),
    'glm-5.3-270102',
  );
  assert.equal(
    catalog.closestModel('glm-5.3-260814', [{ id: 'glm-5.3-270102' }, { id: 'glm-5.3-4096ctx' }]),
    'glm-5.3-270102',
  );
});

test('P1-3：optionValues 遇短选项/空行/章节头立即停行不串行（保护老版参数），且支持无引号 choices 枚举', () => {
  const caps = require('../core/codeagent-capabilities');
  const argsBypass = ['--disable-update', '--permission-mode', 'bypassPermissions'];

  // 1) 后续短选项带 (choices: ...) 不得串行吸进 --permission-mode
  const helpShortOption = [
    'Usage: codeagent [options]',
    '  --permission-mode <mode>  Permission mode',
    '  -f <fmt>                  Output format (choices: "text", "json")',
    '  --dangerously-skip-permissions',
  ].join('\n');
  assert.deepEqual(caps.optionValues(helpShortOption, '--permission-mode'), []);
  const keptShort = caps.adaptPermissionArgs(argsBypass, helpShortOption, 'bypassPermissions');
  assert.equal(keptShort.adapted, null);
  assert.deepEqual(keptShort.args, argsBypass);

  // 2) 空行与章节标题（Commands:）后的内容不得串行吸进 --permission-mode
  const helpSection = [
    'Usage: codeagent [options]',
    '  --permission-mode <mode>  Permission mode',
    '',
    'Commands:',
    '  run  Execute task (choices: "fast", "slow")',
    '  --dangerously-skip-permissions',
  ].join('\n');
  assert.deepEqual(caps.optionValues(helpSection, '--permission-mode'), []);
  assert.equal(caps.adaptPermissionArgs(argsBypass, helpSection, 'bypassPermissions').adapted, null);

  // 3) 不带引号的 (choices: default, acceptEdits, plan) 必须正确解析并触发降级适配
  const helpUnquotedChoices = [
    'Usage: codeagent [options]',
    '  --permission-mode <mode>  (choices: default, acceptEdits, plan)',
    '  --dangerously-skip-permissions',
  ].join('\n');
  assert.deepEqual(caps.optionValues(helpUnquotedChoices, '--permission-mode'), ['default', 'acceptEdits', 'plan']);
  const adaptedUnquoted = caps.adaptPermissionArgs(argsBypass, helpUnquotedChoices, 'bypassPermissions');
  assert.equal(adaptedUnquoted.adapted?.to, '--dangerously-skip-permissions');
  assert.deepEqual(adaptedUnquoted.args, ['--disable-update', '--dangerously-skip-permissions']);

  // 4) 合法多行缩进续行仍正常收集
  const helpWrapped = [
    'Usage: codeagent [options]',
    '  --permission-mode <mode>  Permission mode',
    '                            (choices: "default", "acceptEdits", "plan")',
    '  --dangerously-skip-permissions',
  ].join('\n');
  assert.deepEqual(caps.optionValues(helpWrapped, '--permission-mode'), ['default', 'acceptEdits', 'plan']);
});

test('P1-4：--version 命中而 --help 超时时，markUnsupportedFlag(refresh=true) 突破 6 小时 TTL 强制补探并受 30 秒冷却限流', async t => {
  const root = makeTempDir(t, 'm186-p1-4-refresh-');
  const cmd = path.join(root, 'codeagent.cmd');
  fs.writeFileSync(cmd, '@echo off\r\n');
  const caps = require('../core/codeagent-capabilities');
  caps._helpCache.clear();
  caps._runtimeUnsupported.clear();

  const calls = [];
  let now = 500_000;
  // 首次探测：--version 秒回 1.2616.02，--help 超时失败（缓存为 { version: '1.2616.02', text: '' }）
  await caps.prepare(cmd, { exec: fakeExec({ '--version': '1.2616.02\n' }, calls), platform: 'win32', now: () => now });
  assert.equal(calls.length, 2);
  assert.equal(caps.readHelp(cmd, { now: () => now }), '');

  // 运行期观测到 --effort 被拒 → 必须突破 6 小时 TTL 立刻触发补探并填回 --help
  now += 1000;
  caps.markUnsupportedFlag(cmd, '--effort', {
    refresh: true,
    exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }, calls),
    platform: 'win32',
    now: () => now,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(calls.length, 4, 'markUnsupportedFlag(refresh=true) 在帮助为空时必须触发补探');
  const refreshedHelp = caps.readHelp(cmd, { now: () => now });
  assert.ok(refreshedHelp.includes('--dangerously-skip-permissions'));
  assert.equal(
    caps.adaptPermissionArgs(['--permission-mode', 'bypassPermissions'], refreshedHelp, 'bypassPermissions').adapted?.to,
    '--dangerously-skip-permissions',
  );

  // 30 秒冷却内再次触发且缓存帮助仍矛盾时限流，不狂刷子进程；满 30 秒后再补探
  await caps.prepare(cmd, { exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12615 }, calls), platform: 'win32', now: () => now + 7 * 3600 * 1000 });
  const callsAfterStale = calls.length;
  assert.equal(caps.flagListed(caps.readHelp(cmd, { now: () => now + 7 * 3600 * 1000 }), '--effort'), true);
  // 距上次强制刷新已满 30s（+7h）→ 缓存帮助列有 --effort 与运行期拒绝矛盾，立即强制重探
  caps.markUnsupportedFlag(cmd, '--effort', {
    refresh: true,
    exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }, calls),
    platform: 'win32',
    now: () => now + 7 * 3600 * 1000 + 5000,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(calls.length, callsAfterStale + 2, '缓存帮助与运行期被拒参数矛盾时必须强制重探');
  assert.equal(caps.flagListed(caps.readHelp(cmd, { now: () => now + 7 * 3600 * 1000 + 5000 }), '--effort'), false);

  // 10 秒内再次标记另一参数（即使把 help 清空）应命中 30 秒冷却，不重复起进程
  const hit = caps._helpCache.get(cmd);
  hit.text = '';
  const callsBeforeThrottle = calls.length;
  caps.markUnsupportedFlag(cmd, '--tools', {
    refresh: true,
    exec: fakeExec({ '--version': '1.2616.02\n', '--help': HELP_12616_NO_EFFORT }, calls),
    platform: 'win32',
    now: () => now + 7 * 3600 * 1000 + 15_000,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(calls.length, callsBeforeThrottle, '30 秒短冷却内不得重复强制补探');
});

test('P1-5：signerInitFailureMessage 在首轮剔参后次轮 STAMP_VERSION_MISMATCH 或非参数错误时不误报参数被拒', async () => {
  const { signerInitFailureMessage } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/upstream-profile.mjs')).href);

  // 1) 首轮剔除 --tools，次轮成功写出签名日志（logExists: true）但因后台旧进程报 STAMP_VERSION_MISMATCH
  const verMsg = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', {
    version: '1.2616.02',
    detail: 'STAMP_VERSION_MISMATCH',
    report: { cliStarted: true, stoppedBy: 'stamp', logExists: true, omittedFlags: ['--tools'], stderrPreview: [] },
  });
  assert.match(verMsg, /与当前安装的 1\.2616\.02 不一致/);
  assert.match(verMsg, /codeagent --version/);
  assert.doesNotMatch(verMsg, /不接受签名初始化使用的命令行参数/);
  assert.doesNotMatch(verMsg, /未生成签名日志/);

  // 2) 首轮剔除 --tools，次轮无日志退出但最终 stderr 是鉴权失败（非未知参数错误）→ 不归因参数被拒
  const authMsg = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', {
    version: '1.2616.02',
    detail: 'LOG_MISSING',
    report: {
      cliStarted: true,
      stoppedBy: 'exit',
      cliExitCode: 1,
      logExists: false,
      minimalArgsFallback: true,
      omittedFlags: ['--tools'],
      stderrPreview: ['Error: authentication token expired'],
    },
  });
  assert.doesNotMatch(authMsg, /不接受签名初始化使用的命令行参数/);
  assert.match(authMsg, /重新登录|账号/);

  // 3) 首轮剔参 + 最小参数重试仍无日志且无其他 stderr 时，仍清晰归因参数被拒
  const minFallbackMsg = signerInitFailureMessage('SIGNER_INIT_NO_STAMP', {
    version: '1.2616.02',
    detail: 'LOG_MISSING',
    report: {
      cliStarted: true,
      stoppedBy: 'exit',
      cliExitCode: 1,
      logExists: false,
      minimalArgsFallback: true,
      omittedFlags: ['--tools'],
      stderrPreview: [],
    },
  });
  assert.match(minFallbackMsg, /不接受签名初始化使用的命令行参数/);
  assert.match(minFallbackMsg, /--tools/);
});
