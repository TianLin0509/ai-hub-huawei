'use strict';
// Issue #850：CodeAgent 1.2616.01 起按版本分目录安装（<安装目录>\versions/<版本>/bin\codeagentcli.exe，顶层 bin 只剩启动器），
// Hub 各处写死 <安装目录>\bin\codeagentcli.exe，反代首次签名初始化起不来程序，用户看到误导性的「Windows 没能建立安全的后台运行环境」。
// 这里用临时目录模拟新旧两种布局，覆盖反代找安装目录、读版本、签名探测、签名运行库、首次准备、会话侧找安装目录。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const repo = path.join(__dirname, '..');
const proxyDir = path.join(repo, 'core', 'company-proxy');
const load = name => import(pathToFileURL(path.join(proxyDir, name)).href);

function touch(file, body = 'x') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); }
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-850-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
// 旧布局（1.2615）：bin\codeagentcli.exe。
function oldLayout(root) {
  const dir = path.join(root, 'CodeAgentCLI');
  touch(path.join(dir, 'bin', 'codeagentcli.exe'));
  return dir;
}
// 新布局（1.2616.01）：顶层 bin 只有启动器和更新器，命令行在 versions/<版本>/bin 下；旧版本目录残留但缺命令行。
function newLayout(root, { withCli = true } = {}) {
  const dir = path.join(root, 'CodeAgentCLI');
  touch(path.join(dir, 'bin', 'codeagent-launcher.exe'));
  touch(path.join(dir, 'bin', 'codeagent-updater.exe'));
  fs.mkdirSync(path.join(dir, 'versions', '1.2615.02.05', 'bin'), { recursive: true });
  if (withCli) {
    touch(path.join(dir, 'versions', '1.2616.01', 'bin', 'codeagentcli.exe'));
    touch(path.join(dir, 'versions', '1.2616.01', 'bin', 'libsnap_engine.dll'));
    touch(path.join(dir, 'versions', '1.2616.01', 'bin', 'koffi.node'));
    touch(path.join(dir, 'versions', '1.2610.9', 'bin', 'codeagentcli.exe'));
  } else fs.mkdirSync(path.join(dir, 'versions', '1.2616.01', 'bin'), { recursive: true });
  return dir;
}
const newCli = dir => path.join(dir, 'versions', '1.2616.01', 'bin', 'codeagentcli.exe');

test('共用函数：旧布局用顶层 bin，新布局取 versions 下最高版本，只剩启动器时标为新版布局缺命令行', t => {
  const cli = require(path.join(proxyDir, 'codeagent-cli-path.cjs'));
  const oldDir = oldLayout(path.join(tempRoot(t), 'a'));
  assert.deepEqual(cli.resolveCodeAgentCli(oldDir), { file: path.join(oldDir, 'bin', 'codeagentcli.exe'), home: oldDir, layout: 'flat', version: '', source: 'flat', skipped: [] });
  const newDir = newLayout(path.join(tempRoot(t), 'b'));
  const r = cli.resolveCodeAgentCli(newDir);
  assert.equal(r.file, newCli(newDir));
  assert.equal(r.layout, 'versioned');
  assert.equal(r.version, '1.2616.01');
  assert.equal(cli.codeagentCliBin(newDir), path.dirname(newCli(newDir)));
  const bare = newLayout(path.join(tempRoot(t), 'c'), { withCli: false });
  assert.equal(cli.resolveCodeAgentCli(bare).layout, 'launcher-only');
  assert.equal(cli.versionedCliMissing(bare), true);
  assert.equal(cli.hasCodeAgentCli(bare), false);
  assert.equal(cli.resolveCodeAgentCli(path.join(tempRoot(t), 'nothing')).layout, 'none');
  assert.ok(cli.compareVersionsDesc('1.2616.01', '1.2615.02.05') < 0);
  assert.ok(cli.compareVersionsDesc('1.2616.10', '1.2616.9') < 0);
});

test('反代找安装目录：新布局的安装目录也认（不再判成没装），旧布局照常', async t => {
  const { findCodeAgentDir } = await load('upstream-profile.mjs');
  const newDir = newLayout(tempRoot(t));
  assert.equal(await findCodeAgentDir({ env: {}, registry: async () => [], fallback: newDir }), newDir);
  const oldDir = oldLayout(tempRoot(t));
  assert.equal(await findCodeAgentDir({ env: {}, registry: async () => [], fallback: oldDir }), oldDir);
});

test('反代读版本：注册表没有时运行的是 versions 下的命令行', async t => {
  const { installedVersion } = await load('upstream-profile.mjs');
  for (const [dir, expected] of [[newLayout(tempRoot(t)), null], [oldLayout(tempRoot(t)), null]]) {
    const ran = [];
    const run = async file => { ran.push(file); return { stdout: '1.2616.01\n', stderr: '' }; };
    assert.equal(await installedVersion(dir, { registry: async () => '', run }), '1.2616.01');
    assert.equal(ran[0], expected || require(path.join(proxyDir, 'codeagent-cli-path.cjs')).codeagentCliFile(dir));
    assert.ok(fs.existsSync(ran[0]), '运行的命令行文件确实存在：' + ran[0]);
  }
});

function nativeProfile(dir) {
  return { signerMode: 'native', codeagentDir: dir, codeagentVersion: '1.2616.01', signerCacheEnv: 'FAKE_AUTH_DIR_850',
    signerInit: { needed: true, reason: 'missing' } };
}

test('首次签名初始化：新布局下探测启动的是 versions 下的命令行', async t => {
  const { loadSigner } = await load('upstream-profile.mjs');
  const root = tempRoot(t);
  const dir = newLayout(root);
  const calls = [];
  const stampProbe = async options => { calls.push(options); return { ok: false, report: { ran: true, cliStarted: false, stoppedBy: 'start-failed', logExists: false, error: 'CLI_START_FAILED' } }; };
  await assert.rejects(loadSigner(nativeProfile(dir), { workDir: path.join(root, 'work'), stampProbe, timeoutMs: 30000 }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cliExe, newCli(dir));
});

test('新版布局里找不到命令行：报「找不到 CodeAgent 命令行（新版安装布局）」，不再说 Windows 后台环境，也不去启动程序', async t => {
  const { loadSigner } = await load('upstream-profile.mjs');
  const root = tempRoot(t);
  const dir = newLayout(root, { withCli: false });
  const calls = [];
  const stampProbe = async options => { calls.push(options); return { ok: false, report: { ran: true, cliStarted: false, stoppedBy: 'start-failed', launchFailure: 'private-desktop', logExists: false, error: 'CLI_START_FAILED' } }; };
  const error = await loadSigner(nativeProfile(dir), { workDir: path.join(root, 'work'), stampProbe, timeoutMs: 30000 }).catch(e => e);
  assert.ok(error instanceof Error);
  assert.match(error.message, /找不到 CodeAgent 命令行（新版安装布局）/);
  assert.doesNotMatch(error.message, /Windows 没能建立安全的后台运行环境/);
  assert.equal(calls.length, 0);
});

test('反代配置：默认目录是新版布局但缺命令行时，说清是新版安装布局', async t => {
  const { upstreamFailureText } = await load('upstream-profile.mjs').then(m => ({ upstreamFailureText: m.codeagentMissingText }));
  const dir = newLayout(tempRoot(t), { withCli: false });
  assert.equal(typeof upstreamFailureText, 'function');
  assert.match(upstreamFailureText(dir), /找不到 CodeAgent 命令行（新版安装布局）/);
});

test('签名运行库：新布局在 versions 下命令行旁边找 DLL；签名器自检认 versions 下的命令行', async t => {
  const { findNativeRuntime } = await load('native-signer.mjs');
  const dir = newLayout(tempRoot(t));
  const hit = await findNativeRuntime({ codeagentDir: dir });
  assert.ok(hit, '应找到签名运行库');
  assert.equal(path.dirname(hit.dll), path.dirname(newCli(dir)));
});

test('签名器只放行一个命令行：新布局放行的是 versions 下那一个', () => {
  const src = fs.readFileSync(path.join(proxyDir, 'signer-init.mjs'), 'utf8');
  assert.ok(!/win32\.join\(codeagentDir, 'bin', 'codeagentcli\.exe'\)/.test(src), '不应再写死顶层 bin 的命令行路径');
  const nsrc = fs.readFileSync(path.join(proxyDir, 'native-signer.mjs'), 'utf8');
  assert.ok(!/join\(codeagentDir, 'bin', 'codeagentcli\.exe'\)/.test(nsrc), '不应再写死顶层 bin 的命令行路径');
});

test('首次准备和会话侧：新布局的命令行能找到，安装目录指回顶层', t => {
  const config = require(path.join(repo, 'core', 'codeagent-config.js'));
  const root = tempRoot(t);
  const dir = newLayout(root);
  // 会话命令是顶层 bin 里的启动器（PATH 指向顶层 bin）。
  const launcher = path.join(dir, 'bin', 'codeagent-launcher.exe');
  const env = { AI_HUB_CODEAGENT_COMMAND: launcher, PATH: path.join(dir, 'bin') };
  const found = config.codeagentInstallDir(env);
  assert.equal(found, dir);
  const src = fs.readFileSync(path.join(repo, 'main', 'ipc', 'first-run-handlers.js'), 'utf8');
  assert.ok(!/path\.join\(root, 'bin', 'codeagentcli\.exe'\)/.test(src), '不应再写死顶层 bin 的命令行路径');
});

test('主定位中心：新布局的 versions/<版本>/bin 也进候选目录（审查 P1-2）', t => {
  const { codeagentDirs } = require(path.join(repo, 'core', 'harness-locator', 'sources.js'));
  const root = tempRoot(t);
  const dir = newLayout(root);
  const viaInstall = codeagentDirs({ env: {}, fs, codeagentInstalls: [dir] }).map(d => d.path);
  assert.ok(viaInstall.includes(path.dirname(newCli(dir))), viaInstall.join('\n'));
  const pf = path.join(root, 'pf');
  const known = newLayout(pf);
  const viaKnown = codeagentDirs({ env: { ProgramFiles: pf }, fs, codeagentInstalls: [] }).map(d => d.path);
  assert.ok(viaKnown.includes(path.dirname(newCli(known))), viaKnown.join('\n'));
  // 旧布局不多出版本目录。
  const old = oldLayout(path.join(root, 'old'));
  assert.deepEqual(codeagentDirs({ env: {}, fs, codeagentInstalls: [old] }).map(d => d.path), [old, path.join(old, 'bin')]);
});

test('安装目录归一：命令行文件、bin、versions/<版本>/bin 都归到顶层安装目录（审查 P1-3）', () => {
  const cli = require(path.join(proxyDir, 'codeagent-cli-path.cjs'));
  const top = path.join(os.tmpdir(), 'Program Files', 'CodeAgentCLI');
  for (const p of [top, path.join(top, 'bin'), path.join(top, 'bin', 'codeagentcli.exe'), path.join(top, 'versions', '1.2616.01'),
    path.join(top, 'versions', '1.2616.01', 'bin'), path.join(top, 'versions', '1.2616.01', 'bin', 'codeagentcli.exe')]) assert.equal(cli.installRootOf(p), top, p);
  const src = fs.readFileSync(path.join(proxyDir, 'native-stamp.mjs'), 'utf8');
  assert.ok(!/codeagentDir: dirname\(dirname\(cliExe\)\)/.test(src), '签名运行库保留要用顶层安装目录');
  assert.ok(/codeagentDir: installRootOf\(cliExe\)/.test(src));
});

test('版本目录：名字不像版本号的不认，指向别处的符号链接不认（审查 P2-2）', t => {
  const cli = require(path.join(proxyDir, 'codeagent-cli-path.cjs'));
  const dir = path.join(tempRoot(t), 'CodeAgentCLI');
  touch(path.join(dir, 'bin', 'codeagent-launcher.exe'));
  touch(path.join(dir, 'versions', '9 evil&x', 'bin', 'codeagentcli.exe'));
  assert.equal(cli.resolveCodeAgentCli(dir).layout, 'launcher-only');
  const outside = path.join(path.dirname(dir), 'outside');
  touch(path.join(outside, 'bin', 'codeagentcli.exe'));
  let linked = true;
  try { fs.symlinkSync(outside, path.join(dir, 'versions', '1.2617.01'), 'junction'); } catch { linked = false; }
  if (linked) assert.equal(cli.resolveCodeAgentCli(dir).layout, 'launcher-only');
});

test('读配置：upstream.json 指定的目录是新版布局但缺命令行，提示同样说清新版安装布局', async t => {
  const { resolveUpstreamProfile } = await load('upstream-profile.mjs');
  const root = tempRoot(t);
  const dir = newLayout(root, { withCli: false });
  const dataDir = path.join(root, 'data');
  touch(path.join(dataDir, 'company-model-proxy', 'upstream.json'), JSON.stringify({ codeagentDir: dir }));
  const error = await resolveUpstreamProfile({ dataDir, env: { USERPROFILE: path.join(root, 'home') }, versionReader: async () => '',
    zoneDetector: async () => ({ zone: null, tried: [] }), packageFinder: async () => '', dirFinder: async () => '' }).catch(e => e);
  assert.ok(error instanceof Error, '应报缺信息');
  assert.match(error.message, /找不到 CodeAgent 命令行（新版安装布局）/);
  assert.doesNotMatch(error.message, /没有报出版本号/);
});

// 绿区真机（ce9b3fb7a 合批，2026-12-10）：新布局首次签名初始化报 SIGNER_NATIVE_FILES_MISSING。
// 部分 CodeAgent 把运行库解到「自己所在安装目录\temp\codeagent」；新布局下命令行的安装目录是 versions\<版本>，
// 以前只放行顶层 temp\codeagent，CLI 实际加载的那一对被拒收。
test('签名运行库保留：新布局下 CLI 加载的是 versions/<版本>/temp/codeagent 里的那一对，也能保留；别的版本目录、顶层以外仍拒收', async t => {
  const { retainNativeRuntime } = await load('native-signer.mjs');
  const root = tempRoot(t);
  const dir = newLayout(root);
  for (const name of ['libsnap_engine.dll', 'koffi.node']) fs.rmSync(path.join(dir, 'versions', '1.2616.01', 'bin', name));
  const pairAt = base => {
    const d = path.join(base, 'signer-x64-win32-live');
    touch(path.join(d, 'libsnap_engine.dll'), 'live-pair'); touch(path.join(d, 'koffi.node'), 'live-pair');
    return { dll: path.join(d, 'libsnap_engine.dll'), ffi: path.join(d, 'koffi.node') };
  };
  const live = pairAt(path.join(dir, 'versions', '1.2616.01', 'temp', 'codeagent'));
  const saved = path.join(root, 'saved');
  await retainNativeRuntime('', saved, { codeagentDir: dir, loadRuntime: async () => live });
  assert.equal(fs.readFileSync(path.join(saved, 'koffi.node'), 'utf8'), 'live-pair');
  // 旧版本目录（不是当前命令行所在）里的、安装目录外的，照旧不认。
  const stale = pairAt(path.join(dir, 'versions', '1.2610.9', 'temp', 'codeagent'));
  const outside = pairAt(path.join(root, 'elsewhere', 'temp', 'codeagent'));
  for (const files of [stale, outside]) {
    await assert.rejects(retainNativeRuntime('', path.join(root, 'no-' + Math.random()), { codeagentDir: dir, loadRuntime: async () => files }),
      { code: 'SIGNER_NATIVE_FILES_MISSING' });
  }
});

// 复审 P1-1（636a64d9）：versions 这一层本身是目录联接时，以前照样认版本、照样收运行库。
test('versions 本身是目录联接（junction）：不认版本、不收运行库（复审 P1-1）', async t => {
  const cliPath = require(path.join(proxyDir, 'codeagent-cli-path.cjs'));
  const { retainNativeRuntime } = await load('native-signer.mjs');
  const root = tempRoot(t);
  const real = path.join(root, 'elsewhere', 'versions');
  touch(path.join(real, '1.2616.01', 'bin', 'codeagentcli.exe'));
  const d = path.join(real, '1.2616.01', 'temp', 'codeagent', 'signer-x64-win32-live');
  touch(path.join(d, 'libsnap_engine.dll'), 'live-pair'); touch(path.join(d, 'koffi.node'), 'live-pair');
  const dir = path.join(root, 'CodeAgentCLI');
  touch(path.join(dir, 'bin', 'codeagent-launcher.exe'));
  fs.symlinkSync(real, path.join(dir, 'versions'), 'junction');
  assert.notEqual(cliPath.resolveCodeAgentCli(dir).layout, 'versioned');
  assert.equal(cliPath.hasCodeAgentCli(dir), false);
  const viaLink = path.join(dir, 'versions', '1.2616.01', 'temp', 'codeagent', 'signer-x64-win32-live');
  await assert.rejects(retainNativeRuntime('', path.join(root, 'saved'), { codeagentDir: dir,
    loadRuntime: async () => ({ dll: path.join(viaLink, 'libsnap_engine.dll'), ffi: path.join(viaLink, 'koffi.node') }) }),
  { code: 'SIGNER_NATIVE_FILES_MISSING' });
  assert.equal(fs.existsSync(path.join(root, 'saved')), false);
});
