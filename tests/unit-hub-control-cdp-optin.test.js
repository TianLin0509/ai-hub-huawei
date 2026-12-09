'use strict';
// 调试端口（CDP）按需开启（2026-12-09，安全评审 P0-2）与控制文件字段（T7）；复审返工 P1-1/P1-2/P2-1/P2-2。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../core/hub-control');

const OFF = { enabled: false, append: false, argvPort: null, hasArg: false };
const mode = (argv, env = {}) => C.cdpMode({ argv: ['electron.exe', ...argv], env });

test('默认不开调试端口：普通启动不追加 remote-debugging-port，控制文件 cdpPort 为 null', () => {
  assert.deepStrictEqual(mode(['.']), OFF);
});

test('显式开启：CLAUDE_HUB_ENABLE_CDP=1 才追加自动分配端口；CLAUDE_HUB_NO_CDP=1 优先强制关；cmd 尾随空格照样认（P2-2）', () => {
  assert.deepStrictEqual(mode(['.'], { CLAUDE_HUB_ENABLE_CDP: '1' }), { enabled: true, append: true, argvPort: null, hasArg: false });
  assert.deepStrictEqual(mode(['.'], { CLAUDE_HUB_ENABLE_CDP: '1', CLAUDE_HUB_NO_CDP: '1' }), OFF);
  assert.strictEqual(mode([], { CLAUDE_HUB_ENABLE_CDP: 'true' }).enabled, false, '只认 1');
  assert.strictEqual(mode([], { CLAUDE_HUB_ENABLE_CDP: '1 ' }).enabled, true, 'set X=1 && … 的尾随空格');
  assert.strictEqual(mode(['--remote-debugging-port=9333'], { CLAUDE_HUB_NO_CDP: '1 ' }).enabled, false);
});

test('E2E 启动器自带端口：照常可用、不重复追加；强制关时 enabled=false 但 hasArg=true（main.js 据此 removeSwitch）', () => {
  assert.deepStrictEqual(mode(['.', '--remote-debugging-port=9333']), { enabled: true, append: false, argvPort: 9333, hasArg: true });
  assert.deepStrictEqual(mode(['--remote-debugging-port=0']), { enabled: true, append: false, argvPort: null, hasArg: true }, '0 = 自动分配，由 DevToolsActivePort 读');
  assert.deepStrictEqual(mode(['--remote-debugging-port=9333'], { CLAUDE_HUB_NO_CDP: '1' }), { ...OFF, hasArg: true });
  assert.strictEqual(mode(['--remote-debugging-pipe']).enabled, false, '管道模式不算端口');
});

test('argv 解析与 Chromium 一致（复审 P1-2，按审查实测矩阵）', () => {
  const win = process.platform === 'win32';
  if (win) {
    assert.deepStrictEqual(mode(['--REMOTE-DEBUGGING-PORT=19524']), { enabled: true, append: false, argvPort: 19524, hasArg: true }, 'Windows 开关名不分大小写');
    assert.strictEqual(mode(['/remote-debugging-port=19526']).argvPort, 19526, 'Windows 也认 / 前缀');
  }
  assert.strictEqual(mode(['--remote-debugging-port=19522', '--remote-debugging-port=19523']).argvPort, 19523, '重复时最后一个生效');
  assert.strictEqual(mode(['--remote-debugging-port=19505', '--remote-debugging-port=0']).argvPort, null, '最后一个是 0：随机端口，读文件');
  for (const bad of ['19525abc', '70000', '', '-1', ' 9333', '0']) {
    const m = mode([`--remote-debugging-port=${bad}`]);
    assert.deepStrictEqual([m.enabled, m.argvPort], [true, null], `非法/超范围/空值 ${JSON.stringify(bad)}：Chromium 回落随机端口，交给 DevToolsActivePort`);
  }
  assert.deepStrictEqual([mode(['--remote-debugging-port']).enabled, mode(['--remote-debugging-port']).argvPort], [true, null], '裸开关 = 随机端口');
  assert.deepStrictEqual(mode(['--', '--remote-debugging-port=19509']), OFF, '-- 之后不算开关');
  assert.deepStrictEqual(mode(['--remote-debugging-port-foo=9333']), OFF, '精确匹配开关名');
  assert.deepStrictEqual(mode(['--remote-debugging-port-foo=9333'], { CLAUDE_HUB_ENABLE_CDP: '1' }).append, true, '误匹配不再阻止追加');
  assert.deepStrictEqual(C.cdpMode({ argv: ['--remote-debugging-port=1'], env: {} }), OFF, 'argv[0] 是程序路径，不算开关');
  for (const p of ['1', '65535']) assert.strictEqual(C.portOf(p), Number(p));
});

test('有 app.commandLine 时以 Chromium 自己的解析为准', () => {
  const cl = (has, value) => ({ hasSwitch: n => has && n === 'remote-debugging-port', getSwitchValue: () => value });
  assert.deepStrictEqual(C.cdpMode({ commandLine: cl(true, '19523'), env: {} }), { enabled: true, append: false, argvPort: 19523, hasArg: true });
  assert.deepStrictEqual(C.cdpMode({ commandLine: cl(true, 'abc'), env: {} }).argvPort, null);
  assert.deepStrictEqual(C.cdpMode({ commandLine: cl(false, ''), argv: ['x', '--remote-debugging-port=1'], env: {} }), OFF, '有 commandLine 就不看 argv');
  assert.deepStrictEqual(C.cdpMode({ commandLine: cl(true, '9333'), env: { CLAUDE_HUB_NO_CDP: '1' } }), { ...OFF, hasArg: true });
});

test('main.js：只经 cdpMode 开端口；不开时 whenReady 前 removeSwitch 撤回命令行开关（复审 P1-1）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const appends = src.match(/appendSwitch\(\s*'remote-debugging-port'/g) || [];
  assert.strictEqual(appends.length, 1);
  assert.match(src, /if \(_cdpMode\.append\) \{\s*app\.commandLine\.appendSwitch\('remote-debugging-port', '0'\);/);
  assert.match(src, /cdpMode\(\{ commandLine: app\.commandLine \}\)/);
  const head = src.slice(0, src.indexOf('if (_cdpMode.append)'));
  assert.match(head, /if \(!_cdpMode\.enabled && [^\n]*hasSwitch\('remote-debugging-port'\)\) \{\s*app\.commandLine\.removeSwitch\('remote-debugging-port'\);/);
  assert.ok(src.indexOf("removeSwitch('remote-debugging-port')") < src.indexOf('app.whenReady().then('), '在 whenReady 之前');
});

test('控制文件：写入 sessionExclusiveVersion（以前传了没写）、cdpPort 缺省为 null，其余字段照写', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubctl-'));
  try {
    const file = C.writeControlFile({ pid: 4242, hookPort: 3456, token: 't', dataDir: dir, startedAt: 1, nativeOwnershipVersion: 1, sessionExclusiveVersion: 1 });
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(data, { pid: 4242, hookPort: 3456, cdpPort: null, token: 't', dataDir: dir, startedAt: 1, nativeOwnershipVersion: 1, sessionExclusiveVersion: 1 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('没开调试端口时删掉陈旧的 DevToolsActivePort；共享 userData 的另一个存活 Hub 开着端口时不删（复审 P2-1）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubdtap-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hubdata-'));
  try {
    const dtap = path.join(dir, 'DevToolsActivePort');
    fs.writeFileSync(dtap, ['9222', '/devtools/browser/x'].join('\n'));
    assert.strictEqual(C.removeStaleDevToolsActivePort(dir), true);
    assert.strictEqual(fs.existsSync(dtap), false);
    assert.strictEqual(C.removeStaleDevToolsActivePort(dir), false, '没有文件时静默');
    assert.strictEqual(C.removeStaleDevToolsActivePort(''), false);
    fs.writeFileSync(dtap, '9222');
    C.writeControlFile({ pid: process.ppid, hookPort: 1, cdpPort: 9222, token: 't', dataDir: data, startedAt: 1 });
    assert.strictEqual(C.removeStaleDevToolsActivePort(dir, fs, { dataDir: data, selfPid: process.pid }), false, '另一个存活 Hub 开着端口：保留');
    assert.strictEqual(fs.existsSync(dtap), true);
    C.writeControlFile({ pid: 2147480000, hookPort: 1, cdpPort: 9222, token: 't', dataDir: data, startedAt: 1 });
    fs.unlinkSync(C.controlFilePath(data, process.ppid));
    assert.strictEqual(C.removeStaleDevToolsActivePort(dir, fs, { dataDir: data, selfPid: process.pid }), true, '开端口的那个已经死了：照删');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }); }
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /if \(!_cdpMode\.enabled\) \{\s*if \(hubControl\.removeStaleDevToolsActivePort\(app\.getPath\('userData'\), undefined, \{ dataDir \}\)\)/);
  const head = src.slice(0, src.indexOf('if (_cdpMode.append)'));
  assert.match(head, /removeStaleDevToolsActivePort\(app\.getPath\('userData'\), undefined, \{ dataDir: /, '启动时、追加端口之前先删陈旧文件');
});

test('强制关优先于显式开启（含命令行自带端口）', () => {
  for (const argv of [['.'], ['--remote-debugging-port=9333']]) {
    const m = mode(argv, { CLAUDE_HUB_ENABLE_CDP: '1', CLAUDE_HUB_NO_CDP: '1' });
    assert.deepStrictEqual([m.enabled, m.append, m.argvPort], [false, false, null]);
  }
});
