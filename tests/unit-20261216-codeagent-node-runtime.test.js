'use strict';
// 同事反馈（2026-12-16，v5.6.343）：CodeAgent 装在 D 盘自定义目录，Hub 建 CodeAgent 会话时起的是
// `& 'D:\Code_Agent\CodeAgentCLI\codeagent-node.exe'`——进了 Node 的交互界面，卡片报「CodeAgent serve 未能就绪」。
// 根因：codeagent-node.exe 是安装包自带的 Node 运行时（codeagent.bat 首次运行时建的、指向 node\node.exe 的链接），
// 手动指定程序时选中了它；试跑 --version 回的是 Node 自己的「v24.18.1」，被当成 CodeAgent 的版本号放行并保存。
// 这里按官方安装包的真实目录结构造一份（绿区 CodeAgentCLI 实际文件清单，codeagent.bat 原文照抄），旧代码选错、新代码选对。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MZ = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);
// 官方安装包里的 codeagent.bat 原文（绿区 C:\Program Files\CodeAgentCLI）。
const CODEAGENT_BAT = [
  '@echo off',
  'set "NODE_EXTRA_CA_CERTS=%~dp0custom\\cert.pem"',
  'set "SSL_CERT_FILE=%~dp0custom\\cert.pem"',
  'set http_proxy=', 'set https_proxy=', 'set HTTP_PROXY=', 'set HTTPS_PROXY=', '',
  'REM Create codeagent-node.exe symlink if not exists (requires admin)',
  'if exist "%~dp0codeagent-node.exe" goto skip_node_link',
  '    powershell -Command "Start-Process cmd -ArgumentList \'/c mklink \\"%~dp0codeagent-node.exe\\" \\"%~dp0node\\node.exe\\"\' -Verb RunAs -WindowStyle Hidden"',
  ':skip_node_link', '',
  'set "EXE_PATH=%~dp0bin\\codeagentcli.exe"',
  '"%EXE_PATH%" %*', '',
].join('\r\n');
const CODEAGENTCLI_BAT = '@echo off\r\nset NODE_EXTRA_CA_CERTS=%~dp0custom\\cert.pem\r\nset SSL_CERT_FILE=%~dp0custom\\cert.pem\r\nset http_proxy=\r\nset https_proxy=\r\nset HTTP_PROXY=\r\nset HTTPS_PROXY=\r\n"%~dp0bin\\codeagentcli.exe" %*\r\n';

function put(file, content = '') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; }
// 同事的自定义安装目录：<root>\Code_Agent\CodeAgentCLI（不在 Program Files 下）。顶层同时有 codeagent-node.exe 和官方入口壳。
function colleagueInstall(t, { wrappers = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-node-同事 目录-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Code_Agent', 'CodeAgentCLI');
  const f = {
    root, dir,
    node: put(path.join(dir, 'codeagent-node.exe'), MZ),
    rawNode: put(path.join(dir, 'node', 'node.exe'), MZ),
    cli: put(path.join(dir, 'bin', 'codeagentcli.exe'), MZ),
    uninstall: put(path.join(dir, 'Uninstall.exe'), MZ),
    sevenZip: put(path.join(dir, '7za.exe'), MZ),
    cacu: put(path.join(dir, 'cacu.bat'), '@echo off\r\n'),
  };
  put(path.join(dir, 'bin', 'app', 'manifest.json'), '{}');
  put(path.join(dir, 'custom', 'cert.pem'), '');
  put(path.join(dir, 'codeagent'), '#!/bin/bash\n"$dp0/bin/codeagentcli.exe" "$@"\n');
  if (wrappers) {
    f.bat = put(path.join(dir, 'codeagent.bat'), CODEAGENT_BAT);
    f.cliBat = put(path.join(dir, 'codeagentcli.bat'), CODEAGENTCLI_BAT);
  }
  return f;
}

// 定位中心：假的起进程（按命令路径给输出），记下跑过什么。
function locatorFor(f, { onManual } = {}) {
  const { HarnessLocator } = require('../core/harness-locator/locator');
  const calls = [];
  const out = {
    [f.node.toLowerCase()]: 'v24.18.1\n', [f.rawNode.toLowerCase()]: 'v24.18.1\n',
    ...(f.bat ? { [f.bat.toLowerCase()]: '1.2616.01.00\n', [f.cliBat.toLowerCase()]: '1.2616.01.00\n' } : {}),
    [f.cli.toLowerCase()]: '1.2616.01.00\n',
  };
  const run = async spec => {
    calls.push(spec.command);
    const stdout = out[path.resolve(spec.command).toLowerCase()];
    if (stdout === undefined) return { code: 1, errno: '', error: '', stdout: '', stderr: 'unexpected', ms: 5, timedOut: false };
    return { code: 0, errno: '', error: '', stdout, stderr: '', ms: 20, timedOut: false };
  };
  const env = { USERPROFILE: path.join(f.root, 'home'), LOCALAPPDATA: path.join(f.root, 'home', 'Local'), ProgramFiles: path.join(f.root, 'Program Files'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD', PATH: '', AI_HUB_CLI_TOOLS_DIR: path.join(f.root, 'hub-tools'), ComSpec: 'cmd.exe' };
  const loc = new HarnessLocator({ env, platform: 'win32', run, dataDir: path.join(f.root, 'hub-data'), isCompany: () => true, sleep: async () => {},
    readRegistryPath: async () => [], readCodeagentInstalls: async () => [], hubManaged: () => null, readConfig: () => ({}), tmpDir: f.root });
  const synced = [];
  loc.onManual = onManual || ((id, file) => synced.push([id, file]));
  return { loc, calls, synced };
}
const ran = (calls, file) => calls.some(c => path.resolve(c).toLowerCase() === file.toLowerCase());

test('手动选中 codeagent-node.exe：不拿 Node 试跑、不保存它，自动改用同目录的官方入口壳并说清换了什么', { skip: process.platform !== 'win32' }, async t => {
  const f = colleagueInstall(t);
  const { loc, calls, synced } = locatorFor(f);
  const r = await loc.setManualPath('codeagent', f.node);
  assert.equal(r.verdict, 'ok', r.reason);
  assert.notEqual(r.chosen.path.toLowerCase(), f.node.toLowerCase(), '不能把 Node 运行时当 CodeAgent 选上');
  assert.equal(r.chosen.path, f.bat, '改用同目录的官方入口壳（和自动发现同一顺序）');
  assert.equal(r.chosen.version, '1.2616.01.00');
  assert.equal(loc.state.manual.codeagent, f.bat, '保存的是入口壳');
  assert.deepEqual(synced, [['codeagent', f.bat]], '同步给 CodeAgent 启动配置的是入口壳');
  assert.match(r.manualNotice, /codeagent-node\.exe 是 Node 运行时.*已自动改用.*codeagent\.bat/);
  assert.ok(!ran(calls, f.node), 'Node 运行时一次都不跑');
  const view = require('../renderer/harness-view');
  assert.match(view.pickMessage(r).text, /已自动改用/);
  assert.equal(view.pickMessage(r).bad, false);
});

test('手动选中卸载程序 / 7za / node\\node.exe：一律不试跑；同一安装里有入口就换过去，没有就说该选哪个', { skip: process.platform !== 'win32' }, async t => {
  const f = colleagueInstall(t);
  for (const file of [f.uninstall, f.sevenZip, f.cacu, f.rawNode]) {
    const { loc, calls } = locatorFor(f);
    const r = await loc.setManualPath('codeagent', file);
    assert.equal(r.chosen && r.chosen.path, f.bat, path.basename(file));
    assert.ok(!ran(calls, file), `${path.basename(file)} 不能被试跑（卸载程序会弹界面）`);
  }
  const bare = colleagueInstall(t, { wrappers: false });
  fs.rmSync(bare.cli); // 连 bin\codeagentcli.exe 都没有：找不到任何入口
  const { loc, calls } = locatorFor(bare);
  const r = await loc.setManualPath('codeagent', bare.node);
  assert.equal(r.reasonCode, 'manual-path-failed');
  assert.match(r.reason, /Node 运行时.*请改选.*codeagentcli\.bat 或 codeagent\.bat/);
  assert.equal(loc.state.manual.codeagent, undefined, '不保存');
  assert.equal(calls.length, 0);
});

test('老用户升级：定位中心存着 codeagent-node.exe → 首次查找就自动改成入口壳并写回、同步启动配置', { skip: process.platform !== 'win32' }, async t => {
  const f = colleagueInstall(t);
  put(path.join(f.root, 'hub-data', 'harness-locator', 'state.json'), JSON.stringify({ manual: { codeagent: f.node }, nodePins: {},
    results: { codeagent: { id: 'codeagent', verdict: 'ok', chosen: { path: f.node, version: '24.18.1', source: 'manual' }, candidates: [] } } }));
  const { loc, calls, synced } = locatorFor(f);
  const quick = loc.quickAll('codeagent');
  assert.ok(!quick.some(c => c.path.toLowerCase() === f.node.toLowerCase()), '旧缓存里的 Node 运行时不再顶到最前');
  const r = await loc.locate('codeagent', { fresh: true });
  assert.equal(r.verdict, 'ok', r.reason);
  assert.equal(r.chosen.path, f.bat);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'hub-data', 'harness-locator', 'state.json'), 'utf8')).manual.codeagent, f.bat, '写回磁盘');
  assert.deepEqual(synced[0], ['codeagent', f.bat]);
  assert.ok(!ran(calls, f.node));
});

test('启动命令兜底：自动发现结果、Hub 设置、环境变量里存的是 codeagent-node.exe 时，建会话用的命令换成入口壳', () => {
  const t = { after: fn => process.on('exit', fn) };
  const f = colleagueInstall(t);
  const config = require('../core/codeagent-config');
  const env = { PATH: '', USERPROFILE: path.join(f.root, 'home') };
  assert.equal(config.resolveCodeAgentConfig(env, {}, { decision: null, discovered: f.node }).command, f.bat, '自动发现 / 手动选择存的');
  assert.equal(config.resolveCodeAgentConfig(env, { command: f.node }, { decision: null, discovered: null }).command, f.bat, 'Hub 设置 providers.codeagent.command');
  assert.equal(config.resolveCodeAgentConfig({ ...env, AI_HUB_CODEAGENT_COMMAND: f.node }, {}, { decision: null, discovered: null }).command, f.bat, '环境变量');
  assert.doesNotMatch(config.commandHead(config.resolveCodeAgentConfig(env, {}, { decision: null, discovered: f.node }).command), /-node\.exe/);
  // 找不到入口的 Node（别处的 nodejs\node.exe）：当没指定，回到命令名
  const stray = put(path.join(f.root, 'nodejs', 'node.exe'), MZ);
  assert.equal(config.resolveCodeAgentConfig(env, {}, { decision: null, discovered: stray }).command, 'codeagent');
});

test('审查 P1：环境变量 / Hub 设置只写命令名（codeagent-node、cacu.bat）且安装目录在 PATH 上——不交给命令行，换成入口或当没设', { skip: process.platform !== 'win32' }, async t => {
  const f = colleagueInstall(t);
  const config = require('../core/codeagent-config');
  config.clearCommandCache();
  const env = { PATH: f.dir, USERPROFILE: path.join(f.root, 'home') };
  for (const name of ['codeagent-node.exe', 'codeagent-node', 'node', 'cacu.bat', 'cacu', 'Uninstall.exe', '7za'])
    for (const [label, e, p] of [['环境变量', { ...env, AI_HUB_CODEAGENT_COMMAND: name }, {}], ['Hub 设置', env, { command: name }]]) {
      const cmd = config.resolveCodeAgentConfig(e, p, { decision: null, discovered: null }).command;
      assert.ok(!require('../core/codeagent-entry').isNonEntry(cmd), `${label} 填 ${name} → 实际命令 ${cmd}`);
    }
  assert.equal(config.resolveCodeAgentConfig({ ...env, AI_HUB_CODEAGENT_COMMAND: 'codeagent-node' }, {}, { decision: null, discovered: null }).command, f.bat);
  // 定位中心：环境变量指定完整路径 / Hub 设置指定命令名，都换成入口、不试跑 Node 与卸载程序
  for (const [label, setup] of [['环境变量完整路径', (sb) => { sb.env.AI_HUB_CODEAGENT_COMMAND = f.node; }], ['设置命令名', (sb) => { sb.env.PATH = f.dir; sb.config = { providers: { codeagent: { command: 'cacu' } } }; }]]) {
    const { loc, calls } = locatorFor(f);
    const sb = { env: loc.env, config: {} };
    setup(sb);
    loc.readConfig = () => sb.config;
    const r = await loc.locate('codeagent', { fresh: true });
    assert.ok(!r.chosen || !require('../core/codeagent-entry').isNonEntry(r.chosen.path), `${label}：${r.chosen && r.chosen.path}`);
    for (const bad of [f.node, f.cacu, f.uninstall]) assert.ok(!ran(calls, bad), `${label}：不试跑 ${path.basename(bad)}`);
    for (const c of loc.quickAll('codeagent')) assert.ok(!require('../core/codeagent-entry').isNonEntry(c.path), `${label} quickAll：${c.path}`);
  }
});

test('审查：磁盘上旧结论选中 Node 运行时的，加载时就不给界面（首检前不再显示 v24.x 能用）', { skip: process.platform !== 'win32' }, t => {
  const f = colleagueInstall(t);
  put(path.join(f.root, 'hub-data', 'harness-locator', 'state.json'), JSON.stringify({ manual: {}, nodePins: {},
    results: { codeagent: { id: 'codeagent', verdict: 'ok', chosen: { path: f.node, version: '24.18.1' }, candidates: [] } } }));
  const { loc } = locatorFor(f);
  assert.equal(loc.peek('codeagent'), null);
});

test('版本选择器（tool-discovery）：记住的 codeagent-node.exe 升级后自动纠正；手选它时换成入口并给提示；Node 运行时不试跑', { skip: process.platform !== 'win32' }, async t => {
  const f = colleagueInstall(t);
  const dataDir = path.join(f.root, 'hub-data');
  put(path.join(dataDir, 'tool-discovery.json'), JSON.stringify({ choices: { codeagent: f.node }, last: { codeagent: f.node } }));
  const { ToolDiscovery } = require('../core/tool-discovery');
  const tools = require('../core/tool-discovery/tools');
  const config = require('../core/codeagent-config');
  const before = config.getDiscoveredCommand();
  t.after(() => config.setDiscoveredCommand(before || ''));
  const discovery = new ToolDiscovery({ dataDir });
  const real = tools.codeagentAdapter(discovery.store, { env: { PATH: '' }, providerConfig: () => ({}), registryDirs: async () => [], registryInstalls: async () => [] });
  const probed = [];
  const adapter = { ...real, probe: async file => { probed.push(file); return { ok: true, version: '1.2616.01.00' }; } };
  discovery.register('codeagent', adapter);
  assert.equal(config.getDiscoveredCommand(), f.bat, '启动时用上次选择：已换成入口壳');
  assert.equal(discovery.store.last('codeagent'), f.bat);
  assert.equal(adapter.getConfigured(), f.bat, '记住的选择写回成入口壳');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'tool-discovery.json'), 'utf8')).choices.codeagent, f.bat);
  const summary = await discovery.use('codeagent', f.node);
  assert.equal(summary.current.path, f.bat);
  assert.match(summary.notice, /Node 运行时.*已自动改用/);
  assert.ok(!probed.some(p => p.toLowerCase() === f.node.toLowerCase()), '没试跑 Node 运行时');
  const direct = await real.probe(f.node);
  assert.equal(direct.ok, false);
  assert.match(direct.reason, /Node 运行时/);
  assert.ok(!(await real.list()).some(c => c.path.toLowerCase() === f.node.toLowerCase()), '候选里没有 Node 运行时');
});

test('命令壳解析：壳里唯一的 .exe 是改了名的 Node 运行时时，不当成转发目标拿 Node 裸跑', { skip: process.platform !== 'win32' }, t => {
  const f = colleagueInstall(t);
  const { resolveFile } = require('../core/harness-locator/shim');
  const real = resolveFile(f.bat, { fs, platform: 'win32' });
  assert.notEqual(String(real.exe || '').toLowerCase(), f.node.toLowerCase());
  const variant = put(path.join(f.dir, 'codeagent-old.cmd'), '@echo off\r\nif exist "%~dp0codeagent-node.exe" goto run\r\n:run\r\ncall %~dp0bin\\codeagentcli.exe %*\r\n');
  const form = resolveFile(variant, { fs, platform: 'win32' });
  assert.equal(form.kind, 'cmd', JSON.stringify(form));
  assert.notEqual(String(form.exe || '').toLowerCase(), f.node.toLowerCase());
});

test('审查 P1-2：2616 新布局里选 versions\\<版本>\\bin 下的 Node / 更新器，换成顶层官方入口壳，不锁在那个版本；seven-za\\7za.exe 也能换', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-2616-'));
  process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  put(path.join(root, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  for (const v of ['1.2616.01', '1.2616.02']) { put(path.join(root, 'versions', v, 'bin', 'codeagentcli.exe'), MZ); put(path.join(root, 'versions', v, 'bin', 'app', 'manifest.json'), '{}'); }
  put(path.join(root, 'bin', 'codeagent-launcher.exe'), MZ);
  const wrapper = put(path.join(root, 'codeagentcli.bat'), '@echo off\r\n"%~dp0bin\\codeagent-launcher.exe" %*\r\n');
  const { correctEntry } = require('../core/codeagent-entry');
  for (const rel of [['versions', '1.2616.01', 'bin', 'codeagent-updater.exe'], ['versions', '1.2616.01', 'bin', 'node.exe'], ['bin', 'codeagent-updater.exe'], ['seven-za', '7za.exe']])
    assert.equal(correctEntry(put(path.join(root, ...rel), MZ)).file, wrapper, rel.join('\\'));
});

test('识别规则：入口壳和命令行不误伤，运行时与辅助程序都认出', () => {
  const { nonEntryKind } = require('../core/codeagent-entry');
  for (const ok of ['codeagent.bat', 'codeagentcli.bat', 'codeagent.cmd', 'codeagent.exe', 'codeagentcli.exe', 'cac.cmd', 'codeagent-launcher.exe', 'codeagent'])
    assert.equal(nonEntryKind('D:\\x\\' + ok), '', ok);
  for (const bad of ['codeagent-node.exe', 'node.exe', 'CodeAgent_Node.EXE']) assert.equal(nonEntryKind('D:\\x\\' + bad), 'runtime', bad);
  for (const bad of ['7za.exe', 'Uninstall.exe', 'cacu.bat', 'codeagent-updater.exe', 'unins000.exe']) assert.equal(nonEntryKind('D:\\x\\' + bad), 'helper', bad);
});
