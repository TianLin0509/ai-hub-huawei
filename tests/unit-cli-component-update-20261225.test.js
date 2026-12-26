'use strict';
// 组件中心一键更新（2026-12-25）：复合版本号比较、可更新判定、更新后盖过自己装的旧版、保留上一版并能切回、再切回新版。
// 用真实的安装器、安装登记、定位中心和 DSH 启动查找；只有「起进程」换成读包里的版本号，下载走本机 http。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const catalogLib = require('../core/cli-tools/catalog');
const tar = require('../core/cli-tools/tar');
const registry = require('../core/cli-tools/registry');
const { compareVersions, isNewer, shortVersion } = require('../core/cli-tools/versions');
const { updateFor } = require('../core/cli-tools/updates');
const { createCliInstaller } = require('../core/cli-tools/installer');
const { activateHubCopy } = require('../core/cli-tools/activate');
const harness = require('../core/harness-locator');
const { HarnessLocator } = require('../core/harness-locator/locator');
const envCheck = require('../core/env-check');

const KEYS = crypto.generateKeyPairSync('ed25519');
const MZ = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(1500)]);

test('版本比较：核心版本先比，再比 +tui.；预发布、构建号、Git 的 windows 段按数字比；读不懂就说比不出', () => {
  const less = [['0.2.1-rc.2+tui.0.16.1', '0.3.0-rc.4+tui.0.21.3'], ['0.3.0-rc.4+tui.0.9.1', '0.3.0-rc.4+tui.0.21.3'], ['0.3.0-rc.4', '0.3.0-rc.10'], ['0.3.0-rc.4', '0.3.0'],
    ['4.2.0-9', '4.2.0-53'], ['4.2.0-53', '4.2.1-56'], ['2.56.0+windows.4', '2.56.0+windows.10'], ['2.56.0.windows.4', '2.56.1+windows.1'], ['2.1.99', '2.1.358'], ['v24.14.0', '24.24.0']];
  for (const [a, b] of less) { assert.equal(compareVersions(a, b), -1, `${a} < ${b}`); assert.equal(compareVersions(b, a), 1, `${b} > ${a}`); }
  assert.equal(compareVersions('2.56.0.windows.4', '2.56.0+windows.4'), 0);
  assert.equal(compareVersions('0.3.0-rc.4', '0.3.0-rc.4+tui.0.21.3'), 0, '只读到核心版本时不硬说谁新');
  for (const bad of ['', null, 'latest', 'abc 1.x']) { assert.equal(compareVersions(bad, '1.0.0'), null); assert.equal(isNewer('1.0.0', bad), false); }
  assert.equal(shortVersion('0.3.0-rc.4+tui.0.21.3'), '0.3.0-rc.4');
});

test('可更新判定：能用且更旧才提示；桌面客户端、写死的位置、跑不起来的都不提示', () => {
  const component = { version: '0.3.0-rc.4+tui.0.21.3', bytes: 1000 };
  const chosen = { path: 'C:\\x', source: 'path', version: '0.2.1-rc.2', dsh: { tuiVersion: '0.16.1' } };
  const loc = (c, verdict = 'ok') => ({ verdict, chosen: { ...chosen, ...c } });
  assert.deepEqual(updateFor('dsh', { locate: loc({}), component }), { currentVersion: '0.2.1-rc.2+tui.0.16.1', latestVersion: '0.3.0-rc.4+tui.0.21.3', bytes: 1000 });
  assert.ok(updateFor('dsh', { locate: loc({ version: '0.3.0-rc.4', dsh: { tuiVersion: '0.21.2' } }), component }), '只差界面包也算有新版');
  assert.equal(updateFor('dsh', { locate: loc({ version: '0.3.0-rc.4', dsh: { tuiVersion: '0.21.3' } }), component }), null);
  assert.equal(updateFor('dsh', { locate: loc({ cardOnly: true, dsh: undefined }), component }), null, '借用的桌面客户端不说成更新');
  for (const source of ['env-override', 'setting']) assert.equal(updateFor('dsh', { locate: loc({ source }), component }), null);
  assert.equal(updateFor('dsh', { locate: loc({}, 'broken'), component }), null);
  assert.deepEqual(updateFor('dsh', { locate: loc({}), managed: { version: component.version }, component }),
    { currentVersion: '0.2.1-rc.2+tui.0.16.1', latestVersion: component.version, bytes: 0, ready: true }, '新版已在本机：不用下载');
  assert.deepEqual(updateFor('kimi', { managed: { version: '2.9.1' }, component: { version: '2.11.0', bytes: 5 } }), { currentVersion: '2.9.1', latestVersion: '2.11.0', bytes: 5 });
  assert.equal(updateFor('git', { managed: { version: '2.0.0' }, component: { version: '2.56.0', bytes: 5 } }), null);
});

// ---------- 一台「同事电脑」 ----------
const json = v => Buffer.from(JSON.stringify(v));
const dshEntries = (version, tui) => [
  { name: 'node_modules/@deepseek-ai/dsh/package.json', data: json({ name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' } }) },
  { name: 'node_modules/@deepseek-ai/dsh/lib/bin.js', data: '// dsh' },
  { name: 'node_modules/@deepseek-harness-tui/dsh-tui/package.json', data: json({ name: '@deepseek-harness-tui/dsh-tui', version: tui }) }];
function writeEntries(root, entries) { for (const e of entries) { const f = path.join(root, e.name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, e.data); } }

async function machine(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-up-'));
  t.after(() => { harness.reset(); fs.rmSync(root, { recursive: true, force: true }); });
  const home = path.join(root, 'home');
  t.mock.method(os, 'homedir', () => home);
  const nodeDir = path.join(root, 'node'), tools = path.join(root, 'tools');
  fs.mkdirSync(nodeDir, { recursive: true }); fs.writeFileSync(path.join(nodeDir, 'node.exe'), MZ);
  const env = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), PATH: nodeDir, PATHEXT: '.EXE;.CMD', AI_HUB_CLI_TOOLS_DIR: tools };
  const broken = new Set();
  // 起进程的替身：exe 的版本写在同目录 version.txt，JS 入口读它自己包的 package.json。
  const versionOf = (command, args) => {
    const script = args.find(a => /\.js$/.test(a));
    const target = script || command;
    if ([...broken].some(b => [target, command].some(f => path.resolve(f).startsWith(path.resolve(b))))) throw new Error('程序坏了');
    if (/node\.exe$/i.test(command) && !script) return 'v24.24.0';
    return script ? JSON.parse(fs.readFileSync(path.join(path.dirname(script), '..', 'package.json'), 'utf8')).version : fs.readFileSync(path.join(path.dirname(command), 'version.txt'), 'utf8');
  };
  const run = async spec => {
    if (spec.args.includes('--dump-config')) return { code: 0, stdout: '# == dsh-base', stderr: '', ms: 1, errno: '', error: '', timedOut: false };
    try { return { code: 0, stdout: versionOf(spec.command, spec.args), stderr: '', ms: 1, errno: '', error: '', timedOut: false }; }
    catch (e) { return { code: 1, stdout: '', stderr: e.message, ms: 1, errno: '', error: '', timedOut: false }; }
  };
  const locator = harness.configure({ env, platform: 'win32', run, dataDir: path.join(root, 'data'), isCompany: () => true, readRegistryPath: async () => [], readCodeagentInstalls: async () => [], readDshInstalls: async () => ({ dirs: [], drives: [], ok: false }), readConfig: () => ({}), tmpDir: root, sleep: async () => {} });
  const files = {}, hits = [];
  const srv = http.createServer((q, r) => { hits.push(q.url); const b = files[decodeURIComponent(q.url)]; if (!b) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-length': b.length, 'content-type': q.url.endsWith('.json') ? 'application/json' : 'application/octet-stream' }); r.end(b); });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  let day = 1;
  const make = () => createCliInstaller({ sources: [{ id: 's', name: '测试源', manifest: `${base}/c/components.json` }], fetchImpl: fetch, env, key: KEYS.publicKey, logger: { warn() {} },
    run: async (file, args) => versionOf(file, args), nodeUsable: async min => m.nodeCheck(min), processLines: async () => [],
    activate: id => activateHubCopy(id, { env, locator, run: async (file, args) => versionOf(file, args) }), inUsePath: id => locator.manualPath(id), onState: s => { m.messages.push(...Object.values(s.tools).map(x => x.message).filter(Boolean)); if (harness.IDS) harness.noteInstallState(s); } });
  const m = { root, home, env, tools, locator, broken, hits, messages: [], nodeCheck: () => ({ ok: true }),
    // 上游发新版：换目录；新的安装器实例等于下次打开 Hub（目录缓存清空）。
    async release(id, version, entries, install, others = []) {
      const file = path.join(root, `${id}-${version}.tgz`); await tar.packTgz(entries, file);
      const buf = fs.readFileSync(file), name = `${id}.tgz`, url = `${id}/${version}/${name}`;
      files['/c/' + url] = buf;
      files['/c/components.json'] = json(catalogLib.sign({ schema: 1, publishedAt: `2026-12-0${day++}T00:00:00Z`, components: [{ id, name: id, version, kind: 'tgz', license: 't',
        files: [{ name, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), url }], install }, ...others] }, KEYS.privateKey));
      m.installer = make();
    },
    async install(id, options) { const s = await m.installer.install(id, options); assert.equal(s.tools[id].phase, 'done', s.tools[id].error); return s; },
    downloads: () => hits.filter(h => /\.tgz$/.test(h)).length,
    // 体检里这一行（真实 runEnvCheck 的条目）。
    async row(id) {
      const cat = await m.installer.loadCatalog();
      const probe = envCheck.probeList({ env, platform: 'win32', locator, isCompany: true, kindAllowed: () => true, cliLatest: () => m.installer.latestVersions(), locateRound: {} }).find(p => p.id === id);
      assert.ok(cat); return probe.run();
    } };
  return m;
}
const CODEX = { bin: 'bin/codex.exe', pathDirs: ['bin', 'codex-path'], versionArgs: ['--version'] };
const codexEntries = v => [{ name: 'bin/codex.exe', data: MZ }, { name: 'bin/version.txt', data: v }, { name: 'codex-path/rg.exe', data: MZ }];
const DSH = { requires: ['node'], minNode: 22, versionArgs: ['--version'] };

test('Codex：自己装的旧版排在前面时，更新后立即用新版；切回上一版、再切回新版都不下载；会话 PATH 跟着走', async t => {
  const m = await machine(t);
  await m.release('codex', '1.0.0', codexEntries('1.0.0'), CODEX);
  await m.install('codex');
  // 别处又装了一份更旧的，排在 Hub 前面（npmFirst / PATH）。
  const own = path.join(m.home, 'own'); writeEntries(own, [{ name: 'codex.exe', data: MZ }, { name: 'version.txt', data: '0.9.0' }]);
  m.env.PATH = own + path.delimiter + m.env.PATH;
  assert.equal((await m.locator.refresh('codex')).chosen.version, '0.9.0', '前提：默认顺序选中自己装的旧版');
  await m.release('codex', '2.0.0', codexEntries('2.0.0'), CODEX);

  const before = await m.row('codex');
  assert.equal(before.status, 'ok', '旧版能用，状态仍是正常');
  assert.equal(before.updateAvailable.currentVersion, '0.9.0'); assert.equal(before.updateAvailable.latestVersion, '2.0.0'); assert.ok(before.updateAvailable.bytes > 0);

  const state = await m.install('codex', { update: true });
  assert.equal(state.installed.codex.previous, '1.0.0');
  assert.ok(fs.existsSync(path.join(m.tools, 'codex', '1.0.0', 'bin', 'codex.exe')), '上一版的文件还在');
  const now = m.locator.peek('codex');
  assert.equal(now.chosen.version, '2.0.0'); assert.equal(now.chosen.source, 'hub-managed');
  assert.equal((await m.row('codex')).updateAvailable, undefined);
  const { resolveWindowsCodex } = require('../main/codex-windows-command');
  assert.match(resolveWindowsCodex(m.env).command, /codex[\\/]2\.0\.0[\\/]bin/);
  const session = { ...m.env }; registry.applySessionPath(session, { platform: 'win32' });
  assert.match(session.PATH, /^[^;]*codex[\\/]2\.0\.0[\\/]bin/, '终端里直接输入 codex 也是新版');

  const n = m.downloads(), old = now.alternates.find(a => a.source === 'hub-previous');
  assert.equal(old.version, '1.0.0');
  const back = await m.locator.setManualPath('codex', old.path);
  assert.equal(back.verdict, 'ok'); assert.equal(back.chosen.version, '1.0.0'); assert.equal(back.chosen.sourceLabel, 'Hub 保留的上一版');
  const launch = resolveWindowsCodex(m.env);
  assert.match(launch.command, /codex[\\/]1\.0\.0[\\/]bin/);
  assert.match(launch.env.PATH, /codex[\\/]1\.0\.0[\\/]codex-path/, '配的是上一版自带的工具目录');
  assert.deepEqual(back.alternates.map(a => [a.source, a.version]).sort(), [['hub-managed', '2.0.0'], ['path', '0.9.0']]);
  const ready = (await m.row('codex')).updateAvailable;
  assert.equal(ready.ready, true); assert.equal(ready.bytes, 0);

  const again = await m.locator.setManualPath('codex', back.alternates.find(a => a.source === 'hub-managed').path);
  assert.equal(again.switched, true); assert.equal(again.chosen.version, '2.0.0');
  assert.equal(m.locator.manualPath('codex'), '', '换回新版不写死路径，以后更新跟着走');
  assert.equal(m.downloads(), n, '来回切都没有重新下载');
});

test('切回旧版后点「更新」：新版已在本机就只切换；再出更新的版本时，留下的是用户在用的那版', async t => {
  const m = await machine(t);
  for (const v of ['1.0.0', '2.0.0']) { await m.release('codex', v, codexEntries(v), CODEX); await m.install('codex', { update: true }); }
  const prev = () => m.locator.peek('codex').alternates.find(a => a.source === 'hub-previous');
  await m.locator.relocate('codex', 'open');
  await m.locator.setManualPath('codex', prev().path);
  const n = m.downloads();
  await m.install('codex', { update: true });
  assert.equal(m.locator.peek('codex').chosen.version, '2.0.0'); assert.equal(m.downloads(), n);

  await m.locator.setManualPath('codex', prev().path);
  await m.release('codex', '3.0.0', codexEntries('3.0.0'), CODEX);
  const s = await m.install('codex', { update: true });
  assert.equal(m.locator.peek('codex').chosen.version, '3.0.0');
  assert.equal(s.installed.codex.previous, '1.0.0', '留的是他切回去在用的 1.0.0，不是他弃用的 2.0.0');
  assert.deepEqual(fs.readdirSync(path.join(m.tools, 'codex')).sort(), ['1.0.0', '3.0.0']);
});

test('DSH：全局 npm 里的旧版不再盖住更新后的 Hub 版，真正启动用的运行环境与界面一致；切回、换回也一致', async t => {
  const m = await machine(t);
  const profile = require('../core/dsh-cli-profile');
  writeEntries(path.join(m.env.APPDATA, 'npm'), dshEntries('0.1.0', '0.15.0'));
  await m.release('dsh', '0.2.1-rc.2+tui.0.16.1', dshEntries('0.2.1-rc.2', '0.16.1'), DSH); await m.install('dsh');
  await m.release('dsh', '0.3.0-rc.4+tui.0.21.3', dshEntries('0.3.0-rc.4', '0.21.3'), DSH); await m.install('dsh', { update: true });
  const runtime = () => JSON.parse(fs.readFileSync(path.join(profile.resolveDshCliRuntime({}, m.env).modules, '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version;
  assert.equal(m.locator.peek('dsh').chosen.version, '0.3.0-rc.4'); assert.equal(runtime(), '0.3.0-rc.4');
  const old = m.locator.peek('dsh').alternates.find(a => a.source === 'hub-previous');
  assert.equal(old.version, '0.2.1-rc.2+tui.0.16.1');
  assert.equal((await m.locator.setManualPath('dsh', old.path)).verdict, 'ok'); assert.equal(runtime(), '0.2.1-rc.2');
  await m.locator.clearManualPath('dsh'); assert.equal(runtime(), '0.3.0-rc.4', '改回自动查找后仍是更新后的新版');
});

test('自己装的更新时不抢；后来自己升到更新的版本，自动让回去', async t => {
  const m = await machine(t);
  const own = path.join(m.home, 'own'); writeEntries(own, [{ name: 'codex.exe', data: MZ }, { name: 'version.txt', data: '9.0.0' }]);
  m.env.PATH = own + path.delimiter + m.env.PATH;
  await m.release('codex', '2.0.0', codexEntries('2.0.0'), CODEX); await m.install('codex');
  assert.equal(m.locator.peek('codex').chosen.version, '9.0.0');
  fs.writeFileSync(path.join(own, 'version.txt'), '1.0.0');
  await m.install('codex', { update: true });
  assert.equal(m.locator.peek('codex').chosen.version, '2.0.0'); assert.ok(registry.preferredManaged('codex', m.env));
  fs.writeFileSync(path.join(own, 'version.txt'), '3.0.0');
  assert.equal((await m.locator.refresh('codex')).chosen.version, '3.0.0'); assert.equal(registry.preferredManaged('codex', m.env), null);
});

test('更新前手动指定过一份：更新后换到新版，那一份列出来能一键换回；上一版被清掉后不报「不在了」', async t => {
  const m = await machine(t);
  const own = path.join(m.home, 'portable'); writeEntries(own, [{ name: 'codex.exe', data: MZ }, { name: 'version.txt', data: '1.5.0' }]);
  await m.locator.setManualPath('codex', path.join(own, 'codex.exe'));
  for (const v of ['1.0.0', '2.0.0']) { await m.release('codex', v, codexEntries(v), CODEX); await m.install('codex', { update: true }); }
  const r = m.locator.peek('codex');
  assert.equal(r.chosen.version, '2.0.0');
  assert.deepEqual(r.alternates.find(a => a.source === 'manual-before'), { path: path.join(own, 'codex.exe'), source: 'manual-before', sourceLabel: '更新前你指定的那份', version: '1.5.0' });
  await m.locator.setManualPath('codex', r.alternates.find(a => a.source === 'hub-previous').path);
  fs.rmSync(path.join(m.tools, 'codex', '1.0.0'), { recursive: true });
  const after = await m.locator.refresh('codex');
  assert.equal(after.verdict, 'ok'); assert.equal(after.chosen.version, '2.0.0');
});

test('新版在这台电脑上跑不起来：留着能用的旧版，不切过去；切回时试跑没过也不动', async t => {
  const m = await machine(t);
  const own = path.join(m.home, 'own'); writeEntries(own, [{ name: 'codex.exe', data: MZ }, { name: 'version.txt', data: '0.9.0' }]);
  m.env.PATH = own + path.delimiter + m.env.PATH;
  await m.release('codex', '1.0.0', codexEntries('1.0.0'), CODEX); await m.install('codex');
  await m.release('codex', '2.0.0', codexEntries('2.0.0'), CODEX);
  m.broken.add(path.join(m.tools, 'codex', '2.0.0'));
  const s = await m.installer.install('codex', { update: true });
  assert.equal(s.tools.codex.phase, 'error'); assert.equal(m.locator.peek('codex').chosen.version, '1.0.0');
  assert.equal(registry.managed('codex', m.env).version, '1.0.0', '登记没变');
});

test('Qwen 这类没有结论卡的组件：更新盖过自己装的旧版；切回上一版先试跑，再更新直接换回不下载', async t => {
  const m = await machine(t);
  const qwen = require('../core/qwen-acp-profile');
  const entries = v => [{ name: 'node_modules/@qwen-code/qwen-code/package.json', data: json({ name: '@qwen-code/qwen-code', version: v }) }, { name: 'node_modules/@qwen-code/qwen-code/cli.js', data: '//' }];
  const install = { versionArgs: ['--version'], check: ['node_modules/@qwen-code/qwen-code/cli.js'] };
  // 起进程的替身按「入口的上一级目录」读包信息，qwen 的入口就在包根目录，给它放一份。
  const withMeta = v => [...entries(v), { name: 'node_modules/@qwen-code/package.json', data: json({ version: v }) }];
  t.mock.method(qwen, 'nodeFor', () => path.join(m.root, 'node', 'node.exe'));
  writeEntries(path.join(m.env.APPDATA, 'npm'), entries('0.1.0'));
  for (const v of ['0.29.6', '0.31.1']) { await m.release('qwen', v, withMeta(v), install); await m.install('qwen', { update: true }); }
  assert.equal(qwen.resolveQwenRuntime(m.env).version, '0.31.1');
  const n = m.downloads();
  assert.equal((await m.installer.restorePrevious('qwen')).installed.qwen.version, '0.29.6');
  assert.equal(qwen.resolveQwenRuntime(m.env).version, '0.29.6');
  await m.install('qwen', { update: true });
  assert.equal(qwen.resolveQwenRuntime(m.env).version, '0.31.1'); assert.equal(m.downloads(), n);
  m.broken.add(path.join(m.tools, 'qwen', '0.29.6'));
  await assert.rejects(m.installer.restorePrevious('qwen'), /没切回去，仍用现在这版/);
  assert.equal(qwen.resolveQwenRuntime(m.env).version, '0.31.1');
});

test('组件要求的完整 Node 版本：只差小版本也要补装；目录里的 Node 不够新就在下载前说清楚', async t => {
  const m = await machine(t);
  const { requiredNode } = require('../core/cli-tools/installer');
  const checked = catalogLib.validateCatalog({ schema: 1, components: [{ id: 'dsh', version: '0.3.0-rc.4+tui.0.21.3', kind: 'tgz', files: [{ name: 'a.tgz', bytes: 1, sha256: 'a'.repeat(64), url: 'a.tgz' }], install: { minNode: 24, minNodeVersion: '24.22.3' } }] }, { key: null }).components[0];
  assert.equal(requiredNode(checked), '24.22.3');
  const asked = [];
  m.nodeCheck = min => { asked.push(min); return { ok: false, reason: '本机 Node.js 版本是 24.14.0' }; };
  await m.release('dsh', '0.3.0-rc.4+tui.0.21.3', dshEntries('0.3.0-rc.4', '0.21.3'), { ...DSH, minNode: 24, minNodeVersion: '24.22.3' },
    [{ id: 'node', name: 'Node.js', version: '22.23.4', kind: 'tgz', files: [{ name: 'n.tgz', bytes: 9, sha256: 'a'.repeat(64), url: 'n.tgz' }], install: { bin: 'node.exe' } }]);
  const s = await m.installer.install('dsh', { update: true });
  assert.deepEqual(asked, ['24.22.3']);
  assert.match(s.tools.dsh.error, /组件目录里的 Node\.js 是 22\.23\.4，也不够新/); assert.equal(m.downloads(), 0);
});

test('打开组件中心不联网：可更新判定只看内存里的目录', async t => {
  const m = await machine(t);
  await m.release('codex', '1.0.0', codexEntries('1.0.0'), CODEX);
  const n = m.hits.length;
  m.installer.snapshot(); m.installer.latestVersions();
  assert.equal(m.hits.length, n);
});

test('DSH：更新后改用自己 npm 装的那份（选中的是 dsh.cmd 命令壳），新会话真的用它；改回自动查找又是新版', async t => {
  const m = await machine(t);
  const profile = require('../core/dsh-cli-profile');
  const npm = path.join(m.env.APPDATA, 'npm'), shim = path.join(npm, 'dsh.cmd');
  writeEntries(npm, [...dshEntries('0.1.0', '0.15.0'), { name: 'dsh.cmd', data: '@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n' }]);
  await m.release('dsh', '0.3.0-rc.4+tui.0.21.3', dshEntries('0.3.0-rc.4', '0.21.3'), DSH); await m.install('dsh', { update: true });
  assert.ok(registry.preferredManaged('dsh', m.env), '前提：更新后优先用 Hub 这份'); assert.notEqual(profile.resolveDshCliRuntime({}, m.env).root, npm);
  const own = m.locator.peek('dsh').candidates.find(a => a.path.toLowerCase() === shim.toLowerCase());
  assert.ok(own, '详情里列出的是命令壳');
  const r = await m.locator.setManualPath('dsh', own.path);
  assert.equal(r.chosen.version, '0.1.0');
  assert.equal(path.resolve(profile.resolveDshCliRuntime({}, m.env).root), path.resolve(npm), '真正启动用的和界面选中的是同一份');
  await m.locator.clearManualPath('dsh');
  assert.notEqual(profile.resolveDshCliRuntime({}, m.env).root, npm);
});

test('换过工作文件根目录：上一版在旧目录也能切回，来回切都对得上，「优先用 Hub 的」跟着走', t => {
  const roots = require('../core/work-file-root');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-roots-'));
  t.after(() => { roots.configure(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const data = path.join(tmp, 'data'), work = path.join(tmp, 'D'), env = { CLAUDE_HUB_DATA_DIR: data };
  const oldRoot = path.join(data, 'tools'), newRoot = path.join(work, 'tools');
  fs.mkdirSync(work, { recursive: true }); roots.configure(work);
  const put = (root, v) => writeEntries(path.join(root, 'kimi', v), [{ name: 'kimi.exe', data: MZ }]);
  put(oldRoot, '0.9.0'); put(oldRoot, '1.0.0'); put(newRoot, '2.0.0');
  // 旧目录那份自己还留着更早的一版：切过去之后「上一版」应是刚换下来的 2.0.0，不是 0.9.0。
  registry.writeInstalled(oldRoot, { tools: { kimi: { version: '1.0.0', dir: 'kimi/1.0.0', bin: 'kimi.exe', installedAt: '2026-12-01T00:00:00Z', previous: '0.9.0', previousDir: 'kimi/0.9.0' } } });
  registry.writeInstalled(newRoot, { tools: { kimi: { version: '2.0.0', dir: 'kimi/2.0.0', bin: 'kimi.exe', installedAt: new Date().toISOString(), prefer: true } } });
  assert.equal(registry.previousOf('kimi', env).version, '1.0.0', '前提：界面显示「切回 v1.0.0」');
  for (const [now, back] of [['1.0.0', '2.0.0'], ['2.0.0', '1.0.0'], ['1.0.0', '2.0.0']]) {
    assert.equal(registry.swapPrevious('kimi', env)?.version, now);
    assert.equal(registry.managed('kimi', env).version, now); assert.equal(registry.previousOf('kimi', env).version, back);
    assert.ok(registry.preferredManaged('kimi', env), '切换后仍优先用 Hub 装的');
  }
  for (const [root, v] of [[oldRoot, '0.9.0'], [oldRoot, '1.0.0'], [newRoot, '2.0.0']]) assert.ok(fs.existsSync(path.join(root, 'kimi', v, 'kimi.exe')), '文件一个没动');
});

test('Hub 自管的 Node 太旧、本机另有够新的：DSH 更新用够新的那份试跑；首次安装不提「切换」', async t => {
  const m = await machine(t);
  writeEntries(path.join(m.tools, 'node', '22.23.4'), [{ name: 'node.exe', data: MZ }]);
  registry.writeInstalled(m.tools, { tools: { node: { version: '22.23.4', dir: 'node/22.23.4', bin: 'node.exe', installedAt: '2026-12-01T00:00:00Z' } } });
  const asked = [], fresh = path.join(m.root, 'node', 'node.exe');
  t.mock.method(require('../core/local-node'), 'findNode', ({ minVersion }) => { asked.push(minVersion); return fresh; });
  // 用旧的那份跑 DSH 会失败。
  m.broken.add(path.join(m.tools, 'node', '22.23.4'));
  // 目录只写了大版本，完整要求在包自己的 engines 里。
  const entries = v => dshEntries(v, '0.21.3').map(e => /dsh\/package\.json$/.test(e.name) ? { ...e, data: json({ ...JSON.parse(e.data), engines: { node: '^24.22.3 || >=26.13.1' } }) } : e);
  await m.release('dsh', '0.3.0-rc.3+tui.0.21.3', entries('0.3.0-rc.3'), { ...DSH, minNode: 24 });
  await m.install('dsh');
  assert.ok(asked.includes('24.22.3'), '按包里写的完整版本找'); assert.ok(!m.messages.includes('正在切换到新版…'));
  await m.release('dsh', '0.3.0-rc.4+tui.0.21.3', entries('0.3.0-rc.4'), { ...DSH, minNode: 24 });
  await m.install('dsh', { update: true });
  assert.equal(registry.managed('dsh', m.env).version, '0.3.0-rc.4+tui.0.21.3'); assert.ok(m.messages.includes('正在切换到新版…'));
});

test('Kimi、千问、opencode、Hermes：用户后来把自己那份升得比 Hub 的新，就撤掉「优先用 Hub 装的」；更旧、读不出版本、写死位置时不动', t => {
  const cp = require('node:child_process'), exe = process.platform === 'win32' ? '.exe' : '';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-own-newer-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, data = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file; };
  let own = '';   // 单个 exe 报的版本；空 = 跑不起来
  t.mock.method(cp, 'execFileSync', () => { if (!own) throw new Error('跑不起来'); return own; });
  const qwen = require('../core/qwen-acp-profile'), opencode = require('../core/opencode-cli-profile'), hermes = require('../core/hermes-cli-profile'), kimi = require('../core/kimi-acp-profile');
  const qwenRoot = (dir, version) => { put(path.join(dir, 'node_modules', ...qwen.QWEN_ENTRY.split('/'))); put(path.join(dir, 'node_modules', qwen.QWEN_PACKAGE, 'package.json'), JSON.stringify({ version })); };
  const cases = {
    kimi: { resolve: kimi.resolveKimiRuntime, explicit: 'AI_HUB_KIMI_PATH', own: (home, v) => { own = v; return put(path.join(home, '.kimi-code', 'bin', 'kimi' + exe), 'own ' + v); } },
    opencode: { resolve: opencode.resolveOpencodeRuntime, explicit: 'AI_HUB_OPENCODE_PATH', own: (home, v) => { own = v; return put(path.join(home, '.opencode', 'bin', 'opencode' + exe), 'own ' + v); } },
    qwen: { resolve: qwen.resolveQwenRuntime, explicit: 'AI_HUB_QWEN_PATH', own: (home, v) => { const dir = path.join(home, 'npm'); qwenRoot(dir, v); return path.join(dir, 'node_modules', ...qwen.QWEN_ENTRY.split('/')); } },
    hermes: { resolve: hermes.resolveHermesRuntime, explicit: 'AI_HUB_HERMES_PYTHON', own: (home, v) => { const venv = path.join(home, 'hermes', 'hermes-agent', 'venv'), lib = path.join(venv, 'Lib', 'site-packages');
      fs.mkdirSync(path.join(lib, 'acp_adapter'), { recursive: true }); if (v) fs.mkdirSync(path.join(lib, `hermes_agent-${v}.dist-info`), { recursive: true }); return put(path.join(venv, 'Scripts', 'python.exe')); } },
  };
  for (const [id, c] of Object.entries(cases)) {
    for (const [version, wantOwn] of [['1.9.9', false], ['2.0.1', true], ['', false]]) {
      const home = fs.mkdtempSync(path.join(root, id + '-')), tools = path.join(home, 'tools');
      const env = { AI_HUB_CLI_TOOLS_DIR: tools, USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home, PATH: '' };
      const bin = `${id}${exe}`; put(path.join(tools, id, '2.0.0', bin));
      if (id === 'qwen') qwenRoot(path.join(tools, id, '2.0.0'), '2.0.0');
      registry.writeInstalled(tools, { tools: { [id]: { version: '2.0.0', dir: `${id}/2.0.0`, bin, installedAt: new Date().toISOString(), prefer: true } } });
      const file = c.own(home, version), label = `${id} 自己装的 ${version || '读不出'}`;
      assert.equal(c.resolve({ ...env, [c.explicit]: file })?.source, 'user', label + '：写死位置照用');
      assert.ok(registry.managed(id, env).prefer, label + '：写死位置不改优先记录');
      assert.equal(c.resolve(env).source, wantOwn ? 'user' : 'hub', label);
      assert.equal(!!registry.managed(id, env).prefer, !wantOwn, label + '：优先记录');
    }
  }
});

test('自己装的 Kimi、opencode 损坏：反复查找只试跑一次，不每次卡住界面；文件变了再试', t => {
  const cp = require('node:child_process'), exe = process.platform === 'win32' ? '.exe' : '';
  for (const [id, rel, resolve] of [['kimi', ['.kimi-code', 'bin'], require('../core/kimi-acp-profile').resolveKimiRuntime], ['opencode', ['.opencode', 'bin'], require('../core/opencode-cli-profile').resolveOpencodeRuntime]]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-broken-')), tools = path.join(home, 'tools'); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { AI_HUB_CLI_TOOLS_DIR: tools, USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home, PATH: '' }, bin = id + exe, own = path.join(home, ...rel, bin);
    for (const f of [path.join(tools, id, '2.0.0', bin), own]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
    registry.writeInstalled(tools, { tools: { [id]: { version: '2.0.0', dir: `${id}/2.0.0`, bin, installedAt: new Date().toISOString(), prefer: true } } });
    const runs = []; const m = t.mock.method(cp, 'execFileSync', (_f, _a, o) => { runs.push(o.timeout); throw new Error('坏的'); });
    for (let i = 0; i < 3; i++) assert.equal(resolve(env).source, 'hub');
    assert.equal(runs.length, 1, id); assert.ok(runs[0] <= 3000, `${id} 最多等 ${runs[0]} 毫秒`);
    fs.writeFileSync(own, '换了新文件'); resolve(env); assert.equal(runs.length, 2, id + ' 文件变了再试一次'); m.mock.restore();
  }
});
