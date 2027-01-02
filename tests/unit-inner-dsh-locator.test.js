'use strict';
// 自动识别用户自己装的内源 DSH（2026-12-24）：同事装过 DSH，Hub 却报没装、或要求再装一份。
// 每种装法造一份真机上看到的目录结构（绿区实测 0.3.0-rc.4）：客户端默认位置、客户端自选目录、压缩包、源码。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const api = require('../core/harness-locator');
const profile = require('../core/dsh-cli-profile');

const MZ = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);
const VERSION = '0.3.0-rc.4';
const CMD = '@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n'
  + '"%~dp0..\\..\\..\\..\\DSH Inner Source.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*\r\nexit /b %errorlevel%\r\n';

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-dsh 同事-'));
  t.after(() => { api.reset(); fs.rmSync(root, { recursive: true, force: true }); });
  const home = path.join(root, 'Users', '张 三');
  t.mock.method(os, 'homedir', () => home);
  const nodeDir = path.join(root, 'Program Files', 'nodejs');
  const env = { USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), ProgramData: path.join(root, 'ProgramData'),
    ProgramFiles: path.join(root, 'Program Files'), PATHEXT: '.COM;.EXE;.BAT;.CMD', PATH: nodeDir, AI_HUB_CLI_TOOLS_DIR: path.join(root, 'hub-tools'), ComSpec: 'cmd.exe' };
  const s = { root, home, env, calls: [], reads: 0, records: { dirs: [], drives: [], ok: true }, hub: {}, versions: new Map(), nodeVersion: '24.14.1', acpWorks: true };
  s.file = (file, content = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
  s.node = s.file(path.join(nodeDir, 'node.exe'), MZ);
  s.desktop = (dir, version = VERSION) => {
    s.file(path.join(dir, 'DSH Inner Source.exe'), MZ);
    s.file(path.join(dir, 'resources', 'app.asar'), 'asar');
    s.versions.set(path.join(dir, 'DSH Inner Source.exe').toLowerCase(), version);
    return s.file(path.join(dir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'), CMD);
  };
  s.checkout = (dir, { version = VERSION, built = true, store = path.join(env.LOCALAPPDATA, 'pnpm', 'store') } = {}) => {
    s.file(path.join(dir, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' }, engines: { node: '^24.22.3 || >=26.13.1' },
      dependencies: { '@deepseek-ai/dsh-acp-app': 'workspace:*', '@deepseek-ai/dsh-base': 'workspace:*' } }));
    const entry = path.join(dir, 'apps', 'cli', 'lib', 'bin.js');
    if (built) { s.file(entry, '#!/usr/bin/env node\n'); s.versions.set(entry.toLowerCase(), version); }
    const projects = path.join(store, 'v11', 'projects');
    fs.mkdirSync(projects, { recursive: true });
    fs.symlinkSync(dir, path.join(projects, 'h' + fs.readdirSync(projects).length), 'junction');
    return entry;
  };
  s.run = async spec => {
    s.calls.push({ command: spec.command, args: [...spec.args], env: spec.env || {}, shell: spec.shell || '' });
    const reply = (code, stdout, stderr = '') => ({ code, stdout, stderr, errno: '', error: '', ms: 20, timedOut: false });
    if (spec.command === s.node && spec.args[0] === '--version') return reply(0, 'v' + s.nodeVersion);
    // 客户端程序只有带了 ELECTRON_RUN_AS_NODE 才是命令行；经 cmd 跑壳也一样得到版本号（旧代码走这条）。
    const target = spec.shell === 'cmd' ? path.resolve(path.dirname(spec.command), '..', '..', '..', '..', 'DSH Inner Source.exe') : /DSH Inner Source\.exe$/.test(spec.command) ? spec.command : spec.args[0];
    if (/DSH Inner Source\.exe$/.test(spec.command) && spec.env.ELECTRON_RUN_AS_NODE !== '1') return reply(1, '', '打开了客户端窗口');
    const version = s.versions.get(String(target).toLowerCase());
    if (!version) return { ...reply(null, ''), errno: 'ENOENT', error: 'spawn ENOENT' };
    if (spec.args.includes('--dump-config')) {
      assert.ok(spec.env.DSH_HOME.startsWith(root) && !spec.env.DSH_HOME.startsWith(path.join(home, '.dsh')), '试组装只能用临时主目录');
      return s.acpWorks ? reply(0, '# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-acp-app\n') : reply(1, '', "Cannot find package '@deepseek-ai/dsh-acp-app'");
    }
    return reply(0, version + '\n');
  };
  s.start = (extra = {}) => api.configure({ env, platform: 'win32', run: s.run, dataDir: path.join(root, 'hub-data'), isCompany: () => true, sleep: async () => {}, tmpDir: root,
    readRegistryPath: async () => [], readCodeagentInstalls: async () => [], readDshInstalls: async () => { s.reads++; return s.records; }, hubManaged: id => s.hub[id] || null, readConfig: () => ({}), ...extra });
  s.build = (opts = {}) => profile.buildDshCliOptions('deepseek-acp', { id: 'sess-1', cwd: home, ...opts },
    { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'http://127.0.0.1:9/v1', dshApiKey: 'x', dshApiModel: 'mock-1', acp: { providers: {} } }, path.join(root, 'hub-data'), env);
  s.shortcut = () => s.file(path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'DSH Inner Source.lnk'), 'x');
  return s;
}
const locate = (reason = 'startup') => api.locate('dsh', { fresh: true, reason });

test('客户端装在默认位置：能用，写明是哪一份和版本，直接起客户端程序', async t => {
  const s = sandbox(t); const dir = path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source'); s.desktop(dir);
  s.start(); const r = await locate();
  assert.equal(r.verdict, 'ok', r.reason);
  assert.equal(r.reason, `直接用你装的 DSH 客户端 v${VERSION}`);
  assert.equal(r.chosen.cardOnly, true);
  const { launch } = s.build({ dshCardAcp: true });
  assert.equal(launch.command, path.join(dir, 'DSH Inner Source.exe'));
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(launch.args[0], '--expose-internals');
  assert.ok(launch.args.includes(path.join(dir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')));
  assert.equal(launch.args[launch.args.indexOf('--profile') + 1], 'acp');
  assert.ok(launch.env.DSH_HOME.startsWith(path.join(s.root, 'hub-data')), '会话仍用 Hub 自己隔离的主目录');
  assert.ok(!fs.existsSync(path.join(s.home, '.dsh')), '不生成用户的 ~/.dsh');
  const patch = JSON.parse(fs.readFileSync(launch.args[launch.args.indexOf('--patch') + 1], 'utf8'));
  assert.ok(!patch.some(p => p.id === 'tools' && p.config?.mode), '0.3 的工具插件不收 mode 字段');
});

test('客户端装在自选目录（带中文和空格）：靠安装记录找到；下次启动直接用记下的位置，不再读注册表', async t => {
  const s = sandbox(t); const dir = path.join(s.root, 'E 盘', '自选 位置', 'DSH'); s.desktop(dir); s.shortcut(); s.records.dirs = [dir];
  s.start(); const r = await locate();
  assert.equal(r.verdict, 'ok', r.reason);
  assert.equal(r.chosen.path, path.join(dir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
  assert.equal(s.reads, 1);
  s.start(); assert.equal((await locate()).verdict, 'ok');
  assert.equal(s.reads, 1, '记下的位置还在，启动不再读注册表');
  // 换了目录重装：旧位置没了、开始菜单还有快捷方式 → 重读一次，认新位置。
  const next = path.join(s.root, 'F 盘', 'DSH'); fs.renameSync(dir, (fs.mkdirSync(path.dirname(next), { recursive: true }), next));
  s.versions.set(path.join(next, 'DSH Inner Source.exe').toLowerCase(), '0.3.0-rc.5'); s.records.dirs = [next];
  s.start(); const moved = await locate();
  assert.equal(moved.reason, '直接用你装的 DSH 客户端 v0.3.0-rc.5'); assert.equal(s.reads, 2);
});

test('压缩包解压到任意目录：靠 pnpm 的项目登记找到，用本机 Node 24.14 跑（安装说明要 24.9，包里写的 24.22 是构建用的）', async t => {
  const s = sandbox(t); const entry = s.checkout(path.join(s.root, '任意 目录', `dsh-inner-publish-${VERSION}`));
  s.start(); const r = await locate();
  assert.equal(r.verdict, 'ok', r.reason);
  assert.equal(r.reason, `直接用你装的 DSH v${VERSION}（压缩包或源码版）`);
  const { launch } = s.build({ dshCardAcp: true });
  assert.equal(launch.command, s.node); assert.ok(launch.args.includes(entry)); assert.equal(launch.env.ELECTRON_RUN_AS_NODE, undefined);
  // 只有 Node 22：不按版本号一刀切，试跑通过就用（绿区实测 22.20 能收到回复）；试跑不过才说 Node 要更新。
  s.nodeVersion = '22.20.0'; fs.utimesSync(s.node, new Date(), new Date(Date.now() + 5000));
  s.start({ dataDir: path.join(s.root, 'hub-data-2') }); assert.equal((await locate()).verdict, 'ok');
  assert.equal(s.build({ dshCardAcp: true }).launch.command, s.node);
  s.acpWorks = false; s.start({ dataDir: path.join(s.root, 'hub-data-3') }); const old = await locate();
  assert.equal(old.verdict, 'too-old'); assert.match(old.reason, /22\.20.*24\.9 以上/);
});

test('源码装在别的盘：pnpm 仓库在那个盘的根目录，也找得到；有新旧两份时用新的；没构建的不算', async t => {
  const s = sandbox(t); const drive = path.join(s.root, 'D 盘'); const store = path.join(drive, '.pnpm-store'); s.records.drives = [drive];
  s.checkout(path.join(drive, 'old'), { version: '0.3.0-rc.3', store }); s.checkout(path.join(drive, 'unbuilt'), { version: '0.3.0-rc.9', built: false, store });
  const entry = s.checkout(path.join(drive, 'src', 'Deepseek-Harness'), { version: '0.3.0-rc.10', store });
  s.start(); const r = await locate();
  assert.equal(r.chosen.path, entry); assert.equal(r.chosen.version, '0.3.0-rc.10');
});

test('没装 DSH：照旧报没找到；第一次读一遍安装记录，之后启动都不再起 PowerShell，主动检测时才重读', async t => {
  const s = sandbox(t);
  s.start(); assert.equal((await locate()).verdict, 'not-found'); assert.equal(s.reads, 1);
  s.start(); await locate(); await locate(); assert.equal(s.reads, 1);
  await locate('open'); assert.equal(s.reads, 2);
  assert.throws(() => s.build({ dshCardAcp: true }), /没找到 DSH/);
});

test('用着用着没了：卸载后新建会话说清原因；装到新位置，失败后的自动重查能找到；Hub 自管那份在就自动退回它', async t => {
  const s = sandbox(t); const dir = path.join(s.root, 'E 盘', 'DSH'); s.desktop(dir); s.records.dirs = [dir];
  s.start(); await locate(); assert.ok(s.build({ dshCardAcp: true }));
  const next = path.join(s.root, 'F 盘', 'DSH'); fs.mkdirSync(path.dirname(next)); fs.renameSync(dir, next); s.versions.set(path.join(next, 'DSH Inner Source.exe').toLowerCase(), VERSION); s.records.dirs = [next];
  assert.throws(() => s.build({ dshCardAcp: true }), /上次用的那份 DSH 不在了.*卸载或搬走/);
  await api.onSessionCreateFailed('deepseek-acp');
  assert.equal(s.build({ dshCardAcp: true }).launch.command, path.join(next, 'DSH Inner Source.exe'));
  fs.rmSync(next, { recursive: true });
  const mod = path.join(s.root, 'hub-tools', 'dsh-own', 'node_modules');
  s.file(path.join(mod, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2', bin: { dsh: 'lib/bin.js' } })); const own = s.file(path.join(mod, '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '');
  s.file(path.join(mod, '@deepseek-harness-tui', 'dsh-tui', 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.16.1' }));
  s.hub.dsh = { dir: path.dirname(mod), version: '0.2.2' };
  t.mock.method(require('../core/cli-tools/registry'), 'managedDshRoot', () => path.dirname(mod));
  assert.ok(s.build({ dshCardAcp: true }).launch.args.includes(own));
});

test('会话环境的 PATH 多了 Hub 的工具目录：安装位置和试跑结论照样用得上，自选目录的客户端开得了会话（审查 P1）', async t => {
  const s = sandbox(t); const dir = path.join(s.root, 'E 盘', 'DSH'); s.desktop(dir); s.records.dirs = [dir]; s.start(); await locate();
  s.env = { ...s.env, PATH: path.join(s.root, 'hub-bin') + ';' + s.env.PATH };
  const env = s.env; const runtime = profile.resolveDshCliRuntime({}, env, { card: true });
  assert.equal(runtime.inner.command, path.join(dir, 'DSH Inner Source.exe'));
});

test('多份 Node 并存：重启后还没试跑，也用上次试跑通过的那份，不拿 PATH 上第一份旧的（审查 P1）', async t => {
  const s = sandbox(t); s.checkout(path.join(s.root, 'dsh')); s.nodeVersion = '22.11.0';
  const good = s.file(path.join(s.env.APPDATA, 'nvm', 'v24.14.1', 'node.exe'), MZ);
  const run = s.run; s.run = async spec => (spec.command === good && spec.args[0] === '--version' ? { code: 0, stdout: 'v24.14.1', stderr: '', errno: '', error: '', ms: 1, timedOut: false } : run(spec));
  s.start(); assert.equal((await locate()).chosen.runtime.node, good);
  s.start(); assert.equal(s.build({ dshCardAcp: true }).launch.command, good, '刚启动');
  await locate(); assert.equal(s.build({ dshCardAcp: true }).launch.command, good, '启动首检沿用旧结论后');
});

test('设置里指定的目录只有自带 ACP 的核心：检测说能用，会话就真能开（审查 P1）', async t => {
  const s = sandbox(t); const dir = path.join(s.root, 'my-dsh'), pkg = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh');
  s.file(path.join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: VERSION, bin: { dsh: 'lib/bin.js' }, dependencies: { '@deepseek-ai/dsh-acp-app': '*' } }));
  const entry = s.file(path.join(pkg, 'lib', 'bin.js'), ''); s.versions.set(entry.toLowerCase(), VERSION);
  s.env.AI_HUB_DSH_CLI_ROOT = dir; s.start(); assert.equal((await locate()).verdict, 'ok');
  assert.ok(s.build({ dshCardAcp: true }).launch.args.includes(entry));
});

test('装坏的不误报：卸载残留（只剩命令壳）、缺核心文件、自带的 ACP 组装不起来，都不算能用', async t => {
  const s = sandbox(t); const dir = path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source'); s.desktop(dir);
  s.acpWorks = false; s.start(); const r = await locate();
  assert.equal(r.verdict, 'broken'); assert.throws(() => s.build({ dshCardAcp: true }), /请先安装 DSH/);
  s.acpWorks = true; fs.rmSync(path.join(dir, 'resources', 'app.asar'));
  s.start({ dataDir: path.join(s.root, 'd2') }); assert.notEqual((await locate()).verdict, 'ok');
  fs.rmSync(path.join(dir, 'DSH Inner Source.exe')); s.versions.clear();
  s.start({ dataDir: path.join(s.root, 'd3') }); assert.equal((await locate()).verdict, 'broken');
});

test('自动：卡片用已验证的新版，终端保留完整旧版', async t => {
  const s = sandbox(t); s.desktop(path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source'));
  const dir = path.join(s.root, 'hub-tools', 'dsh', 'x'), mod = path.join(dir, 'node_modules');
  s.file(path.join(mod, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2', bin: { dsh: 'lib/bin.js' } }));
  const entry = s.file(path.join(mod, '@deepseek-ai', 'dsh', 'lib', 'bin.js'), ''); s.versions.set(entry.toLowerCase(), '0.2.2');
  s.file(path.join(mod, '@deepseek-harness-tui', 'dsh-tui', 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.16.1' }));
  const run = s.run; s.run = async spec => (spec.args.includes('hub-cli') ? { code: 0, stdout: 'dsh-base', stderr: '', errno: '', error: '', ms: 1, timedOut: false } : run({ ...spec, args: spec.args[0] === '--require' ? spec.args.slice(2) : spec.args }));
  s.hub.dsh = { dir, version: '0.2.2' }; s.start(); const r = await locate();

  t.mock.method(require('../core/cli-tools/registry'), 'managedDshRoot', () => dir);
  assert.equal(s.build({ dshCardAcp: true }).launch.command, path.join(s.env.LOCALAPPDATA,'Programs','DSH Inner Source','DSH Inner Source.exe')); assert.equal(profile.resolveDshCliRuntime({},s.env).entryPath,entry);
  assert.equal(r.chosen.source, 'hub-managed');
  assert.equal(r.cardPreferred.version,VERSION);
  const html=require('../renderer/harness-view').candidatesHtml(r);
  assert.match(html,/卡片优先使用/);assert.match(html,/终端使用/);
  assert.doesNotMatch(html,/Hub 将用这个/);
});

test('终端方式和组队成员仍要终端界面包：只有内源 DSH 时说清楚，不冒充能用', async t => {
  const s = sandbox(t); s.desktop(path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source')); s.start(); await locate();
  let message = ''; try { s.build(); } catch (error) { message = error.message; }
  assert.match(message, /找到了你装的 DSH 客户端 v0\.3\.0-rc\.4，卡片会话直接用它；终端方式还缺/);
  const card = require('../core/known-issues').matchKnownIssue?.(message);
  if (card) assert.equal(card.title, '后台终端还缺配套的界面包');
  const row = require('../main/team/backends').listTeamBackends({ kinds: ['deepseek-acp'], deps: { locator: api, kindAllowed: () => true, readRaw: () => ({}) } })[0];
  assert.equal(row.installed, false); assert.match(row.unavailableReason, /组队成员还缺/);
  // 手动指定了自己的客户端、后来又补齐了 Hub 自管那份：组队按自管那份跑，算装好（审查 P1）。
  const after = require('../main/team/backends').listTeamBackends({ kinds: ['deepseek-acp'], deps: { locator: api, kindAllowed: () => true, readRaw: () => ({}), dshDiagnose: () => ({ runtime: {} }) } })[0];
  assert.equal(after.installed, true);
});

test('不打开客户端的 app.asar（Electron 里一读就一直占着，用户升级不了 DSH）', async t => {
  const s = sandbox(t); s.desktop(path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source'));
  const touched = [];
  for (const name of ['statSync', 'openSync', 'readFileSync', 'existsSync', 'realpathSync', 'readdirSync', 'accessSync']) {
    const real = fs[name]; const wrapped = t.mock.method(fs, name, function (p, ...rest) { if (/app\.asar(?:[\\/]|$)/i.test(String(p))) touched.push(name + ' ' + p); return real.call(fs, p, ...rest); });
    if (real.native) wrapped.native = real.native;
  }
  s.start(); assert.equal((await locate()).verdict, 'ok'); s.build({ dshCardAcp: true });
  assert.deepEqual(touched, []);
});

test('源码构建到一半（绿区实测：目录带空格时 DSH 的插件构建失败，入口却已生成）：不报可用，说清缺什么；有完整的一份就用完整的', async t => {
  const s = sandbox(t); const half = path.join(s.root, '源码 结构', 'dsh'); s.checkout(half);
  s.file(path.join(half, 'pnpm-workspace.yaml'), 'packages: []\n');
  s.file(path.join(half, 'plugins', 'dsh-market', 'package.json'), JSON.stringify({ name: 'inner-market', main: 'lib/index.js' }));
  s.start(); const r = await locate();
  assert.notEqual(r.verdict, 'ok'); assert.match(r.reason, /还没构建完整（缺 1 个内置插件）.*空格.*pnpm run build/);
  const good = s.checkout(path.join(s.root, 'good', 'dsh'), { version: '0.3.0-rc.3' });
  s.start(); const both = await locate();
  assert.equal(both.verdict, 'ok', both.reason); assert.equal(both.chosen.path, good);
  // 补完构建后，下次检测就认。
  s.file(path.join(half, 'plugins', 'dsh-market', 'lib', 'index.js'), ''); s.start();
  assert.equal((await locate()).chosen.path, path.join(half, 'apps', 'cli', 'lib', 'bin.js'));
});

function managed(s, t) {
  const dir = path.join(s.root, 'hub-tools', 'dsh', 'x'), mod = path.join(dir, 'node_modules');
  s.file(path.join(mod, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2', bin: { dsh: 'lib/bin.js' } }));
  const entry = s.file(path.join(mod, '@deepseek-ai', 'dsh', 'lib', 'bin.js'), ''); s.versions.set(entry.toLowerCase(), '0.2.2');
  s.file(path.join(mod, '@deepseek-harness-tui', 'dsh-tui', 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.16.1' }));
  const run = s.run; s.run = async spec => (spec.args.includes('hub-cli') ? { code: 0, stdout: 'dsh-base', stderr: '', errno: '', error: '', ms: 1, timedOut: false } : run({ ...spec, args: spec.args[0] === '--require' ? spec.args.slice(2) : spec.args }));
  s.hub.dsh = { dir, version: '0.2.2' };
  t.mock.method(require('../core/cli-tools/registry'), 'managedDshRoot', () => dir);
  return entry;
}

test('已有 Hub 那份、又手动指定自己的客户端：界面说换了，新建的卡片会话就真用它；改回自动仍用较新的那份（审查 P1）', async t => {
  const s = sandbox(t); const dir = path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source'); const cmd = s.desktop(dir); const entry = managed(s, t);
  s.start(); await locate(); assert.equal(s.build({ dshCardAcp: true }).launch.command,path.join(dir,'DSH Inner Source.exe'));
  const picked = await api.setManualPath('dsh', cmd); assert.equal(picked.verdict, 'ok', picked.reason);
  assert.equal(s.build({ dshCardAcp: true }).launch.command, path.join(dir, 'DSH Inner Source.exe'));
  assert.ok(profile.resolveDshCliRuntime({}, s.env).entryPath === entry, '终端方式仍用 Hub 那份');
  await api.clearManualPath('dsh'); await locate();
  assert.equal(s.build({ dshCardAcp: true }).launch.command,path.join(dir,'DSH Inner Source.exe'));
});

test('开始菜单里有别的 DeepSeek 快捷方式、没装客户端：注册表只读一次；新装了客户端再读（审查 P1）', async t => {
  const s = sandbox(t); s.file(path.join(s.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'DeepSeek 网页.lnk'), 'x');
  for (let i = 0; i < 3; i++) { s.start(); await locate(); }
  assert.equal(s.reads, 1);
  const dir = path.join(s.root, 'E 盘', 'DSH'); s.desktop(dir); s.shortcut(); s.records.dirs = [dir];
  s.start(); assert.equal((await locate()).verdict, 'ok'); assert.equal(s.reads, 2);
});

test('npm 全局里有一份坏的半套、又装了客户端：界面说用客户端，会话也用客户端', async t => {
  const s = sandbox(t); const dir = path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source'); s.desktop(dir);
  const mod = path.join(s.env.APPDATA, 'npm', 'node_modules');
  s.file(path.join(mod, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2', bin: { dsh: 'lib/bin.js' } })); s.file(path.join(mod, '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '');
  s.file(path.join(mod, '@deepseek-harness-tui', 'dsh-tui', 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.16.1', peerDependencies: { '@deepseek-ai/dsh-missing': '0.2.2' } }));
  s.start(); const r = await locate();
  assert.equal(profile.diagnoseDshRuntime({}, s.env).state, 'incomplete');
  assert.equal(r.chosen.cardOnly, true, r.reason);
  assert.equal(s.build({ dshCardAcp: true }).launch.command, path.join(dir, 'DSH Inner Source.exe'));
});

test('只装了自己那份内源 DSH：技能广场照样把 DSH 列为可装的目标', async t => {
  const s = sandbox(t); s.desktop(path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source')); s.start(); await locate();
  const keep = { ...process.env }; t.after(() => { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); });
  for (const k of Object.keys(process.env)) if (/^(path|userprofile|appdata|localappdata|programdata|programfiles|ai_hub_dsh.*|ai_hub_cli_tools_dir)$/i.test(k)) delete process.env[k];
  Object.assign(process.env, s.env);
  const [target] = require('../core/skill-plaza/dsh-target').dshTarget(path.join(s.root, 'hub-data'), s.home);
  assert.equal(target.present, true);
});

test('本机 PATH 没有 Node、借 CodeAgent 自带的那份跑通：会话环境 PATH 变了也照样用它（第 2 轮审查 P1）', async t => {
  const s = sandbox(t); s.checkout(path.join(s.root, 'dsh')); fs.rmSync(s.node);
  const own = path.join(s.root, 'E 盘', 'CodeAgent'), good = s.file(path.join(own, 'node.exe'), MZ);
  const run = s.run; s.run = async spec => (spec.command === good && spec.args[0] === '--version' ? { code: 0, stdout: 'v24.18.1', stderr: '', errno: '', error: '', ms: 1, timedOut: false } : run(spec));
  s.start({ readRegistryPath: async () => [own] }); const r = await locate();
  assert.equal(r.verdict, 'ok', r.reason); assert.equal(r.chosen.runtime.node, good);
  const env = { ...s.env, PATH: path.join(s.root, 'hub-bin') + ';' + s.env.PATH };
  assert.equal(profile.resolveDshCliRuntime({}, env, { card: true }).inner.command, good);
});

test('坏的半套加客户端：组队仍说缺界面包，不冒充装好（第 2 轮审查 P1）', async t => {
  const s = sandbox(t); s.desktop(path.join(s.env.LOCALAPPDATA, 'Programs', 'DSH Inner Source')); s.start(); await locate();
  for (const state of ['incomplete', 'mismatch']) {
    const row = require('../main/team/backends').listTeamBackends({ kinds: ['deepseek-acp'], deps: { locator: api, kindAllowed: () => true, readRaw: () => ({}), dshDiagnose: () => ({ state, runtime: {} }) } })[0];
    assert.equal(row.installed, false); assert.match(row.unavailableReason, /组队成员还缺/);
  }
});

test('启动窗口标题下面写明用的是哪一份 DSH：不等模型通道就绪；没用自己那份时照旧（绿区实测：初始化期间看不到）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('function paintTitle('), body = src.slice(start, src.indexOf('\n  }', start) + 4);
  const paint = ownCli => {
    const title = { dataset: {}, innerHTML: '' };
    new Function('selectedButton', 'KIND_META', 'esc', 'title', body + ';return paintTitle;')(() => ({ dataset: { kind: 'deepseek', ownCli }, querySelector: () => null }),
      { deepseek: { name: 'DSH', sub: 'DeepSeek CLI Agent' } }, String, title)({ kind: 'deepseek', modelState: 'busy' });
    return title.innerHTML;
  };
  assert.match(paint('直接用你装的 DSH 客户端 v0.3.0-rc.4'), /<small>直接用你装的 DSH 客户端 v0\.3\.0-rc\.4<\/small>/);
  assert.match(paint(''), /<small>DeepSeek CLI Agent<\/small>/);
});

test('识别结论晚于启动窗口打开才到：窗口跟着重画一次，结论没变就不再重画（核对审查 P1）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-api-settings.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('function paintLocated('), body = src.slice(start, src.indexOf('\n  }', start) + 4);
  const button = { dataset: {} }, located = {}, events = [];
  const paint = new Function('document', 'located', 'hxView', 'badgeOf', 'window', 'CustomEvent', body + ';return paintLocated;')(
    { querySelector: () => button, getElementById: () => ({}) }, located, { KIND_TO_ID: { deepseek: 'dsh' }, badge: () => ({ text: '', title: '' }) }, () => ({ dataset: {} }),
    { dispatchEvent: e => events.push([e.type, button.dataset.ownCli]) }, class { constructor(type) { this.type = type; } });
  assert.equal(paint('deepseek'), false); assert.equal(events.length, 0);
  const reason = `直接用你装的 DSH 客户端 v${VERSION}`;
  located.dsh = { verdict: 'ok', reason, chosen: { cardOnly: true } }; paint('deepseek'); paint('deepseek');
  assert.deepEqual(events, [['launch-center:painted', reason]]);
  located.dsh = { verdict: 'not-found', reason: '没找到' }; paint('deepseek');
  assert.deepEqual(events[1], ['launch-center:painted', '']);
});

test('只有完整旧版、手动配置旧版、环境指定和优先用 Hub 均不自动切换',async t=>{
  const s=sandbox(t),entry=managed(s,t),dir=s.hub.dsh.dir;
  s.start();await locate();
  const card=(opts={})=>profile.resolveDshCliRuntime(opts,s.env,{card:true});
  assert.equal(card().entryPath,entry);
  s.desktop(path.join(s.env.LOCALAPPDATA,'Programs','DSH Inner Source'),'0.4.0-rc.2');await locate();
  assert.ok(s.build({dshCardAcp:true,dshOneShot:true}).launch.args.includes(entry));
  assert.equal(card({cliRoot:dir}).entryPath,entry);
  s.env.AI_HUB_DSH_CLI_ROOT=dir;
  assert.equal(card().entryPath,entry);
  delete s.env.AI_HUB_DSH_CLI_ROOT;
  t.mock.method(require('../core/cli-tools/registry'),'preferredManaged',()=>s.hub.dsh);
  assert.equal(card().entryPath,entry);
});

test('新版初始化失败仅退回一次，多个卡片共用实际启动的完整版本',async t=>{
  const s=sandbox(t),entry=managed(s,t);
  s.desktop(path.join(s.env.LOCALAPPDATA,'Programs','DSH Inner Source'),'0.4.0-rc.2');
  s.start();await locate();
  const {DshCardHost}=require('../core/dsh-card-host');
  const calls=[];
  const host=new DshCardHost({createClient(opts){
    const c=new (require('node:events').EventEmitter)();
    c.close=()=>{};
    c.start=async()=>{
      calls.push(opts.command);
      if(!opts.args.includes(entry)){const e=new Error('start failed');c.emit('disconnect',e);throw e;}
      return {ok:true};
    };
    return c;
  }});
  t.after(()=>host.stop());
  host.setLaunch(s.build({dshCardAcp:true}).launch);
  await Promise.all([host.ensure(),host.ensure()]);
  await host.ensure();
  assert.equal(calls.length,2);
  assert.equal(calls[1],s.node);
  const member=new (require('../core/dsh-card-host').HostedAcpClient)(host);
  const result=await member.start();
  assert.deepEqual(result.agentCapabilities.dshVersionLabel,{version:'0.2.2',fallback:true});
});

test('相同作用域下选择另一个运行环境，不复用已打开卡片的宿主',t=>{
  const hosts=require('../core/dsh-card-host');
  const old=hosts.acquireDshCardHost('select-test',{runtimeKey:'old'});
  const next=hosts.acquireDshCardHost('select-test',{runtimeKey:'new'});
  t.after(()=>{old.stop();next.stop()});
  assert.notEqual(old,next);
  assert.equal(hosts.acquireDshCardHost('select-test',{runtimeKey:'old'}),old);
});

test('新版握手成功后首次建会话报错，完整安装接手，成功后不再切版',async t=>{
  const {DshCardHost}=require('../core/dsh-card-host');
  const attempts=[];
  const host=new DshCardHost({createClient(opts){
    const c=new (require('node:events').EventEmitter)();
    c.close=()=>{};
    c.start=async()=>{attempts.push([opts.command,opts.timeoutMs]);return {agentCapabilities:{}}};
    return c;
  }});
  t.after(()=>host.stop());
  host.retain();
  host.setLaunch({command:'new',dshFallback:()=>({command:'old'})});
  await host.ensure();
  assert.equal(host.canFallback(),true);
  assert.ok(attempts[0][1]<=45000);
  await host.useComplete();
  assert.equal(host.canFallback(),false);
  assert.deepEqual(attempts.map(x=>x[0]),['new','old']);
});
