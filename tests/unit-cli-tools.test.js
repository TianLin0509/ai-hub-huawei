'use strict';
// CLI 一键安装（core/cli-tools）：组件目录校验与签名、tgz 解压、下载 + 校验 + 原子安装（本机 http 服务当下载源）、
// 检测能看到 Hub 装的工具、会话 PATH 注入、启动中心弹窗的进度文字。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const catalogLib = require('../core/cli-tools/catalog');
const tar = require('../core/cli-tools/tar');
const registry = require('../core/cli-tools/registry');
const { createCliInstaller, retryBusy, READY_MARK } = require('../core/cli-tools/installer');
const view = require('../renderer/cli-install-view');

const { publicKey: TEST_PUB, privateKey: TEST_KEY } = crypto.generateKeyPairSync('ed25519');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function tempDir(t, prefix = 'cli-tools-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function tgz(t, entries) {
  const file = path.join(tempDir(t, 'cli-tgz-'), 'p.tgz');
  await tar.packTgz(entries, file);
  return fs.readFileSync(file);
}
function component(id, version, buf, extra = {}) {
  const name = `${id}-${version}.tgz`;
  return { id, name: id, version, kind: 'tgz', license: 'test',
    files: [{ name, bytes: buf.length, sha256: sha256(buf), url: `${id}/${version}/${name}`, ...(extra.official ? { official: extra.official } : {}) }],
    install: extra.install || {}, ...(extra.preferOfficial ? { preferOfficial: true } : {}) };
}
const signed = components => catalogLib.sign({ schema: 1, publishedAt: '2026-11-07T00:00:00Z', components }, TEST_KEY);

// 本机下载源：routes 是 { 路径: Buffer | (req,res)=>void }。
async function server(t, routes) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    hits.push(url);
    const r = routes[url];
    if (typeof r === 'function') return r(req, res);
    if (!r) { res.writeHead(404); res.end('nf'); return; }
    res.writeHead(200, { 'content-type': url.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'content-length': r.length });
    res.end(r);
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, hits, routes, manifest: `${base}/hub-update/components/components.json` };
}
function publish(srv, catalog, files) {
  srv.routes['/hub-update/components/components.json'] = Buffer.from(JSON.stringify(catalog));
  for (const [rel, buf] of Object.entries(files)) srv.routes['/hub-update/components/' + rel] = buf;
}
function makeInstaller(srv, root, opts = {}) {
  const states = [];
  const runs = [];
  const installer = createCliInstaller({ sources: [{ id: 'aliyun', name: '阿里云', manifest: srv.manifest }], fetchImpl: globalThis.fetch,
    env: { AI_HUB_CLI_TOOLS_DIR: root, PATH: '' }, key: TEST_PUB, onState: s => states.push(s),
    run: opts.run || (async (file, args) => { runs.push([file, args]); return 'v-test'; }),
    nodeUsable: opts.nodeUsable || (async () => ({ ok: true })), processLines: async () => [], connectTimeoutMs: 3000, idleTimeoutMs: 3000, logger: { warn() {} }, ...opts.extra });
  return { installer, states, runs };
}

// ---------- 组件目录 ----------
test('catalog: a signed catalog validates; tampering, missing signature and bad fields are rejected', () => {
  const buf = Buffer.from('x'.repeat(2000));
  const good = signed([component('codex', '0.167.0', buf, { install: { strip: 'package/vendor', bin: 'bin/codex.exe', pathDirs: ['bin', 'codex-path'], versionArgs: ['--version'] } }),
    { id: 'future-tool', version: '1.0.0' }]);
  const checked = catalogLib.validateCatalog(good, { key: TEST_PUB });
  assert.deepEqual(checked.components.map(c => c.id), ['codex'], 'unknown future ids are skipped, not fatal');
  assert.deepEqual(checked.components[0].install, { strip: 'package/vendor', bin: 'bin/codex.exe', pathDirs: ['bin', 'codex-path'], versionArgs: ['--version'] });
  const tampered = JSON.parse(JSON.stringify(good)); tampered.components[0].files[0].sha256 = 'a'.repeat(64);
  assert.throws(() => catalogLib.validateCatalog(tampered, { key: TEST_PUB }), /签名不正确/);
  const { signature, ...unsigned } = good;
  assert.throws(() => catalogLib.validateCatalog(unsigned, { key: TEST_PUB }), /签名不正确/);
  assert.throws(() => catalogLib.validateCatalog(good), /签名不正确/, 'the built-in release key does not accept a test-signed catalog');
  const bad = patch => { const c = component('codex', '0.167.0', buf); patch(c); return () => catalogLib.validateCatalog({ schema: 1, components: [c] }, { key: null }); };
  assert.throws(bad(c => { c.files[0].url = '../escape.tgz'; }), /自家地址不合规/);
  assert.throws(bad(c => { delete c.files[0].url; }), /没有任何下载地址/);
  assert.throws(bad(c => { c.files[0].official = ['http://plain.example/x.tgz']; }), /https/);
  assert.throws(bad(c => { c.kind = 'msi'; }), /包类型/);
  assert.throws(bad(c => { c.files.push({ ...c.files[0] }); }), /文件清单/);
  assert.throws(bad(c => { c.version = 'latest'; }), /版本号/);
  assert.throws(bad(c => { c.install = { bin: '../../evil.exe' }; }), /路径不合规/);
  assert.throws(bad(c => { c.install = { versionArgs: ['; rm -rf'] }; }), /版本参数/);
  assert.throws(bad(c => { c.kind = 'exe'; c.install = {}; }), /缺少程序文件名/);
  assert.equal(catalogLib.validateCatalog({ schema: 1, components: [component('dsh', '0.2.1-rc.2+tui.0.16.1', buf)] }, { key: null }).components[0].version, '0.2.1-rc.2+tui.0.16.1');
});

test('catalog: the URL is derived from the update sources (own host only), with an env override for tests', () => {
  const config = { sources: [
    { id: 'aliyun', name: '阿里云', manifest: 'https://mirror.example.cn/hub-update/m-test/latest.json', files: 'https://mirror.example.cn/hub-update/m-test/v{version}/' },
    { id: 'github', name: 'GitHub', manifest: 'https://github.com/owner/repo/releases/latest/download/latest.json' },
    { id: 'plain', name: 'plain', manifest: 'http://insecure.example/latest.json' }] };
  assert.deepEqual(catalogLib.catalogSources({ config, env: {} }), [{ id: 'aliyun', name: '阿里云', manifest: 'https://mirror.example.cn/hub-update/components/components.json' }]);
  const local = catalogLib.catalogSources({ config, env: { AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'local', name: '本机', manifest: 'http://127.0.0.1:9/latest.json' }]) } });
  assert.equal(local[0].manifest, 'http://127.0.0.1:9/hub-update/components/components.json');
  const direct = catalogLib.catalogSources({ config, env: { AI_HUB_CLI_COMPONENTS_SOURCES: JSON.stringify([{ id: 'x', manifest: 'http://127.0.0.1:9/c.json' }]) } });
  assert.deepEqual(direct, [{ id: 'x', name: 'x', manifest: 'http://127.0.0.1:9/c.json' }]);
  assert.deepEqual(catalogLib.catalogSources({ config: null, env: {} }), []);
});

test('catalog: download order is our mirror then official, or official first when preferOfficial', () => {
  const buf = Buffer.alloc(1500);
  const official = ['https://registry.npmmirror.com/@x/y/-/y-1.tgz', 'https://registry.npmjs.org/@x/y/-/y-1.tgz'];
  const list = [{ id: 'aliyun', name: '阿里云', manifest: 'https://m.example/hub-update/components/components.json' }];
  const mirrorFirst = catalogLib.validateCatalog({ schema: 1, components: [component('codex', '1.0.0', buf, { official })] }, { key: null }).components[0];
  assert.deepEqual(catalogLib.fileSources(mirrorFirst, mirrorFirst.files[0], list).map(s => s.name), ['阿里云', 'npm 国内镜像', 'npm 官方源']);
  assert.equal(catalogLib.fileSources(mirrorFirst, mirrorFirst.files[0], list)[0].url, 'https://m.example/hub-update/components/codex/1.0.0/codex-1.0.0.tgz');
  const claude = component('claude', '2.1.0', buf, { official, preferOfficial: true });
  delete claude.files[0].url;
  const c = catalogLib.validateCatalog({ schema: 1, components: [claude] }, { key: null }).components[0];
  assert.deepEqual(catalogLib.fileSources(c, c.files[0], list).map(s => s.name), ['npm 国内镜像', 'npm 官方源'], 'not on our mirror: official only');
});

// ---------- tgz ----------
function rawTar(name, type = '0', data = Buffer.alloc(0)) {
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.fill(32, 148, 156); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return zlib.gzipSync(Buffer.concat([h, data, pad, Buffer.alloc(1024)]));
}

test('tgz: long names, nested dirs, strip prefix and empty files survive a round trip', async t => {
  const dir = tempDir(t);
  const long = 'node_modules/@scope/' + 'very-long-package-name-'.repeat(6) + '/lib/文件.js';
  const file = path.join(dir, 'a.tgz');
  await tar.packTgz([{ name: 'package/' + long, data: 'hello' }, { name: 'package/empty.txt', data: '' }, { name: 'package/bin/x.exe', data: Buffer.alloc(70000, 7) }, { name: 'outside.txt', data: 'no' }], file);
  const seen = [];
  const r = await tar.extractTgz(file, path.join(dir, 'out'), { strip: 'package', onEntry: e => seen.push(e.files) });
  assert.deepEqual(r, { files: 3, bytes: 70005 });
  assert.equal(fs.readFileSync(path.join(dir, 'out', ...long.split('/')), 'utf8'), 'hello');
  assert.equal(fs.statSync(path.join(dir, 'out', 'empty.txt')).size, 0);
  assert.equal(fs.statSync(path.join(dir, 'out', 'bin', 'x.exe')).size, 70000);
  assert.equal(fs.existsSync(path.join(dir, 'out', 'outside.txt')), false, 'entries outside the strip prefix are skipped');
  assert.equal(seen.at(-1), 3);
  const again = path.join(dir, 'b.tgz');
  await tar.packTgz([{ name: 'package/bin/x.exe', data: Buffer.alloc(70000, 7) }, { name: 'outside.txt', data: 'no' }, { name: 'package/' + long, data: 'hello' }, { name: 'package/empty.txt', data: '' }], again);
  assert.equal(sha256(fs.readFileSync(again)), sha256(fs.readFileSync(file)), 'packing is deterministic regardless of input order');
});

test('tgz: path traversal, absolute paths, links and corrupt archives are refused', async t => {
  const dir = tempDir(t);
  const cases = [['../evil.txt', '0', /不安全的路径/], ['/abs.txt', '0', /不安全的路径/], ['C:/abs.txt', '0', /不安全的路径/], ['ok/link', '2', /不支持的条目类型/], ['ok/hard', '1', /硬链接指向不存在的文件/]];
  for (const [i, [name, type, re]] of cases.entries()) {
    const file = path.join(dir, `bad${i}.tgz`);
    fs.writeFileSync(file, rawTar(name, type, Buffer.from('x')));
    await assert.rejects(tar.extractTgz(file, path.join(dir, 'out' + i)), re, name);
  }
  assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
  fs.writeFileSync(path.join(dir, 'junk.tgz'), Buffer.from('<html>blocked</html>'));
  await assert.rejects(tar.extractTgz(path.join(dir, 'junk.tgz'), path.join(dir, 'junk')), /不是有效的 tgz/);
  const good = await tgz(t, [{ name: 'a.txt', data: Buffer.alloc(5000, 1) }]);
  fs.writeFileSync(path.join(dir, 'cut.tgz'), good.subarray(0, good.length - 40));
  await assert.rejects(tar.extractTgz(path.join(dir, 'cut.tgz'), path.join(dir, 'cut')));
});

// ---------- 下载 + 校验 + 原子安装 ----------
test('install: download, verify, extract straight into tools/<id>/<version>, probe, mark ready and record installed.json', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(4096, 3) }, { name: 'package/README.md', data: 'r' }]);
  const c = component('claude', '2.1.319', pkg, { install: { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const { installer, states, runs } = makeInstaller(srv, root);
  const result = await installer.install('claude');
  assert.equal(result.tools.claude.phase, 'done', result.tools.claude.error);
  const phases = [...new Set(states.map(s => s.tools.claude.phase))];
  for (const p of ['checking', 'downloading', 'verifying', 'installing', 'probing', 'done']) assert.ok(phases.includes(p), `phase ${p} in ${phases}`);
  const exe = path.join(root, 'claude', '2.1.319', 'claude.exe');
  assert.equal(fs.statSync(exe).size, 4096);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0][1], ['--version']);
  assert.equal(runs[0][0], exe, 'the probe runs in the version folder itself (no directory rename afterwards)');
  const ready = JSON.parse(fs.readFileSync(path.join(root, 'claude', '2.1.319', READY_MARK), 'utf8'));
  assert.deepEqual([ready.version, ready.sha256], ['2.1.319', c.files[0].sha256]);
  const installed = JSON.parse(fs.readFileSync(path.join(root, 'installed.json'), 'utf8'));
  assert.equal(installed.tools.claude.version, '2.1.319');
  assert.equal(installed.tools.claude.dir, 'claude/2.1.319');
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')), ['2.1.319'], 'no temp dir left behind');
  assert.equal(fs.existsSync(path.join(root, '.staging')) && fs.readdirSync(path.join(root, '.staging')).length, 0);
  assert.equal(registry.managedBin('claude', { AI_HUB_CLI_TOOLS_DIR: root }), exe);
  assert.equal(result.installed.claude.version, '2.1.319');
});

test('install: clicking install again for the same component waits for the running install instead of returning a half-done snapshot (2026-12-02)', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(4096, 3) }]);
  const c = component('claude', '2.1.319', pkg, { install: { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const { installer } = makeInstaller(srv, root);
  const first = installer.install('claude');
  const second = installer.install('claude');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.tools.claude.phase, 'done', a.tools.claude.error);
  assert.equal(b.tools.claude.phase, 'done', 'the second click sees the final result too');
});

test('install: a corrupt mirror copy falls back to the official URL; all sources failing keeps the old version', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const v1 = await tgz(t, [{ name: 'package/vendor/bin/codex.exe', data: Buffer.alloc(3000, 1) }]);
  const v2 = await tgz(t, [{ name: 'package/vendor/bin/codex.exe', data: Buffer.alloc(3000, 2) }, { name: 'package/vendor/codex-path/rg.exe', data: 'rg' }]);
  const install = { strip: 'package/vendor', bin: 'bin/codex.exe', pathDirs: ['bin', 'codex-path'] };
  const c1 = component('codex', '1.0.0', v1, { install });
  publish(srv, signed([c1]), { [c1.files[0].url]: v1 });
  const first = makeInstaller(srv, root);
  assert.equal((await first.installer.install('codex')).tools.codex.phase, 'done');
  // v2：自家源上的文件被换了（sha 对不上），官方地址是对的。
  srv.routes['/official/codex-2.0.0.tgz'] = v2;
  const c2 = component('codex', '2.0.0', v2, { install });
  publish(srv, signed([c2]), { [c2.files[0].url]: Buffer.alloc(v2.length, 9) });
  // 目录里的官方地址必须是 https；单测里在下载顺序末尾补一个本机 http 地址充当「官方源」。
  const second = makeInstaller(srv, root);
  const origFileSources = catalogLib.fileSources;
  catalogLib.fileSources = (comp, file, list) => [...origFileSources(comp, file, list), { id: 'official-0', name: 'npm 官方源', url: srv.base + '/official/codex-2.0.0.tgz' }];
  t.after(() => { catalogLib.fileSources = origFileSources; });
  const ok = await second.installer.install('codex');
  assert.equal(ok.tools.codex.phase, 'done', ok.tools.codex.error);
  assert.ok(srv.hits.includes('/official/codex-2.0.0.tgz'), 'fell back to the official URL');
  const attempts = second.states.map(s => s.tools.codex.attempts).filter(a => a && a.length).at(-1);
  assert.deepEqual(attempts.map(a => [a.name, a.status]), [['阿里云', 'failed'], ['npm 官方源', 'ok']]);
  assert.match(attempts[0].reason, /校验不一致/);
  const rec = registry.readInstalled(root).tools.codex;
  assert.equal(rec.version, '2.0.0');
  assert.equal(rec.previous, '1.0.0');
  assert.deepEqual(fs.readdirSync(path.join(root, 'codex')).sort(), ['1.0.0', '2.0.0'], 'the previous version is kept');
  // v3：所有源都坏了 → 报错，2.0.0 原样可用。
  const v3 = await tgz(t, [{ name: 'package/vendor/bin/codex.exe', data: Buffer.alloc(3000, 3) }]);
  const c3 = component('codex', '3.0.0', v3, { install });
  publish(srv, signed([c3]), {});
  catalogLib.fileSources = origFileSources;
  const third = makeInstaller(srv, root);
  const failed = await third.installer.install('codex');
  assert.equal(failed.tools.codex.phase, 'error');
  assert.match(failed.tools.codex.error, /没下载成功.*HTTP 404/);
  assert.equal(registry.readInstalled(root).tools.codex.version, '2.0.0');
  assert.equal(registry.managedBin('codex', { AI_HUB_CLI_TOOLS_DIR: root }), path.join(root, 'codex', '2.0.0', 'bin', 'codex.exe'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'codex')).sort(), ['1.0.0', '2.0.0']);
  // v3 修好后再装：只留 3.0.0 和上一版 2.0.0，1.0.0 清掉。
  publish(srv, signed([c3]), { [c3.files[0].url]: v3 });
  assert.equal((await makeInstaller(srv, root).installer.install('codex')).tools.codex.phase, 'done');
  assert.deepEqual(fs.readdirSync(path.join(root, 'codex')).sort(), ['2.0.0', '3.0.0']);
});

test('install: a failing probe, a missing main program or a bad signature installs nothing', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 5) }]);
  const c = component('claude', '1.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe', versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const probeFail = makeInstaller(srv, root, { run: async () => { throw Object.assign(new Error('blocked by policy'), { killed: false }); } });
  const r1 = await probeFail.installer.install('claude');
  assert.equal(r1.tools.claude.phase, 'error');
  assert.match(r1.tools.claude.error, /试运行没有通过.*blocked by policy/);
  assert.equal(fs.existsSync(path.join(root, 'claude', '1.0.0')), false);
  assert.equal(registry.managed('claude', { AI_HUB_CLI_TOOLS_DIR: root }), null);
  const missing = component('claude', '1.0.0', pkg, { install: { strip: 'package', bin: 'bin/claude.exe' } });
  publish(srv, signed([missing]), { [missing.files[0].url]: pkg });
  const r2 = await makeInstaller(srv, root).installer.install('claude');
  assert.match(r2.tools.claude.error, /缺少 bin\/claude\.exe/);
  const forged = catalogLib.sign({ schema: 1, components: [c] }, crypto.generateKeyPairSync('ed25519').privateKey);
  publish(srv, forged, { [c.files[0].url]: pkg });
  const r3 = await makeInstaller(srv, root).installer.install('claude');
  assert.match(r3.tools.claude.error, /读不到组件目录.*签名不正确/);
  assert.equal(fs.existsSync(path.join(root, 'claude')) ? fs.readdirSync(path.join(root, 'claude')).length : 0, 0, 'no leftovers');
});

test('install: DSH brings its own Node only when the machine has none that is new enough', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const nodePkg = await tgz(t, [{ name: 'node.exe', data: Buffer.alloc(3000, 4) }]);
  const dshPkg = await tgz(t, [{ name: 'node_modules/@deepseek-ai/dsh/lib/bin.js', data: 'bin' }, { name: 'node_modules/@deepseek-harness-tui/dsh-tui/package.json', data: '{}' }]);
  const node = component('node', '22.23.4', nodePkg, { install: { bin: 'node.exe', pathDirs: ['.'] } });
  const dsh = component('dsh', '0.2.1-rc.2+tui.0.16.1', dshPkg, { install: { requires: ['node'], minNode: 22, versionArgs: ['--version'] } });
  publish(srv, signed([dsh, node]), { [node.files[0].url]: nodePkg, [dsh.files[0].url]: dshPkg });
  const asked = [];
  const { installer, states, runs } = makeInstaller(srv, root, { nodeUsable: async min => { asked.push(min); return { ok: false, reason: '本机没有 Node.js' }; } });
  const r = await installer.install('dsh');
  assert.equal(r.tools.dsh.phase, 'done', r.tools.dsh.error);
  // DSH 的试运行用 Hub 刚装好的 node 跑入口脚本。
  assert.equal(runs.length, 1);
  assert.equal(runs[0][0], path.join(root, 'node', '22.23.4', 'node.exe'));
  assert.ok(runs[0][1][0].endsWith(path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), runs[0][1][0]);
  assert.equal(path.basename(path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(runs[0][1][0])))))), '0.2.1-rc.2+tui.0.16.1', 'probed in the version folder');
  assert.deepEqual(runs[0][1].slice(1), ['--version']);
  assert.deepEqual(asked, [22]);
  const steps = [...new Set(states.map(s => s.tools.dsh.step && `${s.tools.dsh.step.index}/${s.tools.dsh.step.count} ${s.tools.dsh.step.name}`).filter(Boolean))];
  assert.deepEqual(steps, ['1/2 node', '2/2 dsh']);
  assert.equal(states.find(s => s.tools.dsh.phase === 'downloading').tools.dsh.total, nodePkg.length + dshPkg.length, 'one progress bar over both downloads');
  const env = { AI_HUB_CLI_TOOLS_DIR: root };
  assert.equal(registry.managedDshRoot(env), path.join(root, 'dsh', '0.2.1-rc.2+tui.0.16.1'));
  assert.equal(registry.managedBin('node', env), path.join(root, 'node', '22.23.4', 'node.exe'));
  // 再装一次 DSH：Node 已经有了，不再问本机、不再下载 Node。
  asked.length = 0;
  const before = srv.hits.filter(h => h.includes('node-22')).length;
  await installer.install('dsh');
  assert.deepEqual(asked, []);
  assert.equal(srv.hits.filter(h => h.includes('node-22')).length, before);
});

// ---------- r31：目标被占用（安全软件扫描新 exe）----------
const busyError = msg => Object.assign(new Error(msg), { code: 'EBUSY' });
function fakeSleep() { const waits = []; return { waits, busyRetry: { sleep: async ms => { waits.push(ms); } } }; }

test('busy retry: exponential back-off 250ms doubling, capped at 8s per wait, about 60s in total', async () => {
  const { waits, busyRetry } = fakeSleep();
  let calls = 0;
  await assert.rejects(retryBusy(async () => { calls++; throw busyError('busy'); }, busyRetry), /busy/);
  assert.deepEqual(waits, [250, 500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000, 4250]);
  assert.equal(waits.reduce((a, b) => a + b, 0), 60000);
  assert.equal(calls, waits.length + 1);
  const other = fakeSleep();
  await assert.rejects(retryBusy(async () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); }, other.busyRetry), /nope/);
  assert.deepEqual(other.waits, [], 'only "file in use" errors are retried');
});

test('install lands even when no directory under tools/ can ever be renamed; old .tmp-*, *.old and half-finished folders are cleared', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(3000, 7) }, { name: 'package/lib/a.dll', data: 'dll' }]);
  const c = component('claude', '2.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  // 以前的版本留下的垃圾：改名方案的临时目录、挪开的旧目录、以及同版本的半成品（没有「装好了」标记）。
  for (const d of ['.tmp-deadbeef', '1.0.0.abcd1234.old', '2.0.0']) { fs.mkdirSync(path.join(root, 'claude', d), { recursive: true }); fs.writeFileSync(path.join(root, 'claude', d, 'x'), 'x'); }
  const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const denied = [];
  const origRename = fs.promises.rename, origRenameSync = fs.renameSync;
  t.mock.method(fs.promises, 'rename', async (a, b) => { if (isDir(a)) { denied.push(a); throw Object.assign(new Error(`EPERM: operation not permitted, rename ${a}`), { code: 'EPERM' }); } return origRename(a, b); });
  t.mock.method(fs, 'renameSync', (a, b) => { if (isDir(a)) { denied.push(a); throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } return origRenameSync(a, b); });
  const { installer, runs } = makeInstaller(srv, root);
  const r = await installer.install('claude');
  assert.equal(r.tools.claude.phase, 'done', r.tools.claude.error);
  assert.deepEqual(denied, [], 'no directory rename was even attempted');
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')), ['2.0.0'], 'leftovers cleared');
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude', '2.0.0')).sort(), [READY_MARK, 'claude.exe', 'lib'], 'the half-finished copy was replaced, not merged');
  assert.equal(runs[0][0], path.join(root, 'claude', '2.0.0', 'claude.exe'));
  assert.equal(registry.managedBin('claude', { AI_HUB_CLI_TOOLS_DIR: root }), path.join(root, 'claude', '2.0.0', 'claude.exe'));
});

test('occupied for a while, then released: the probe waits with back-off and the install succeeds', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 8) }]);
  const c = component('claude', '1.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe', versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const { waits, busyRetry } = fakeSleep();
  let tries = 0;
  const { installer } = makeInstaller(srv, root, { run: async () => { if (++tries <= 3) throw busyError('spawn EBUSY'); return '1.0.0'; }, extra: { busyRetry } });
  const r = await installer.install('claude');
  assert.equal(r.tools.claude.phase, 'done', r.tools.claude.error);
  assert.equal(tries, 4);
  assert.deepEqual(waits, [250, 500, 1000]);
  assert.equal(registry.readInstalled(root).tools.claude.dir, 'claude/1.0.0');
});

test('occupied the whole time: gives up after about 60s, says why, removes only its own folder and keeps the old version', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const v1 = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 1) }]);
  const v2 = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 2) }]);
  const install = { strip: 'package', bin: 'claude.exe', versionArgs: ['--version'] };
  const c1 = component('claude', '1.0.0', v1, { install });
  publish(srv, signed([c1]), { [c1.files[0].url]: v1 });
  assert.equal((await makeInstaller(srv, root).installer.install('claude')).tools.claude.phase, 'done');
  const c2 = component('claude', '2.0.0', v2, { install });
  publish(srv, signed([c2]), { [c2.files[0].url]: v2 });
  const { waits, busyRetry } = fakeSleep();
  const { installer } = makeInstaller(srv, root, { run: async () => { throw busyError('spawn EBUSY'); }, extra: { busyRetry } });
  const r = await installer.install('claude');
  assert.equal(r.tools.claude.phase, 'error');
  assert.match(r.tools.claude.error, /试运行没有通过.*EBUSY.*安全软件/);
  assert.equal(waits.reduce((a, b) => a + b, 0), 60000);
  assert.equal(registry.readInstalled(root).tools.claude.version, '1.0.0');
  assert.equal(registry.managedBin('claude', { AI_HUB_CLI_TOOLS_DIR: root }), path.join(root, 'claude', '1.0.0', 'claude.exe'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')), ['1.0.0'], 'the failed 2.0.0 folder is removed');
});

test('some files occupied: a half-finished folder that cannot be fully deleted is side-stepped, then cleaned on a later install', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 9) }]);
  const c = component('claude', '2.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe', versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const half = path.join(root, 'claude', '2.0.0');
  fs.mkdirSync(half, { recursive: true });
  fs.writeFileSync(path.join(half, 'a.txt'), 'a');
  fs.writeFileSync(path.join(half, 'claude.exe'), 'locked');
  // 替身：删这个半成品时，a.txt 能删，claude.exe 被占着删不掉。
  const origRm = fs.promises.rm;
  const rmMock = t.mock.method(fs.promises, 'rm', async (target, opts) => {
    if (path.resolve(target) === half) { fs.rmSync(path.join(half, 'a.txt'), { force: true }); throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); }
    return origRm(target, opts);
  });
  const r = await makeInstaller(srv, root).installer.install('claude');
  assert.equal(r.tools.claude.phase, 'done', r.tools.claude.error);
  const rec = registry.readInstalled(root).tools.claude;
  assert.match(rec.dir, /^claude\/~[0-9a-f]{6}$/);
  const bin = registry.managedBin('claude', { AI_HUB_CLI_TOOLS_DIR: root });
  assert.equal(bin, path.join(root, ...rec.dir.split('/'), 'claude.exe'));
  assert.equal(fs.readFileSync(bin).length, 2000, 'the new copy, not the locked stale file');
  assert.deepEqual(fs.readdirSync(half), ['claude.exe'], 'the locked leftover stays until it is released');
  // 占用解除后再装一次（同一版修复）：半成品被清掉，回到正常目录名，上一次的 ~ 目录也清掉。
  rmMock.mock.restore();
  const again = await makeInstaller(srv, root).installer.install('claude');
  assert.equal(again.tools.claude.phase, 'done', again.tools.claude.error);
  assert.equal(registry.readInstalled(root).tools.claude.dir, 'claude/2.0.0');
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')), ['2.0.0']);
  assert.equal(fs.readFileSync(path.join(half, 'claude.exe')).length, 2000);
});

test('repairing the same version never touches the folder in use: it installs beside it and switches over', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 4) }]);
  const c = component('claude', '3.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe' } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  assert.equal((await makeInstaller(srv, root).installer.install('claude')).tools.claude.phase, 'done');
  const seen = [];
  const origRm = fs.promises.rm;
  t.mock.method(fs.promises, 'rm', async (target, opts) => { seen.push(path.resolve(target)); return origRm(target, opts); });
  const recBefore = registry.readInstalled(root).tools.claude;
  assert.equal((await makeInstaller(srv, root).installer.install('claude')).tools.claude.phase, 'done');
  const rec = registry.readInstalled(root).tools.claude;
  assert.equal(recBefore.dir, 'claude/3.0.0');
  assert.match(rec.dir, /^claude\/~[0-9a-f]{6}$/);
  const inUse = path.join(root, 'claude', '3.0.0');
  assert.equal(seen.filter(p => p === inUse).length, 1, 'the old folder is removed only once, after the switch');
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')), [rec.dir.split('/')[1]]);
});

// ---------- r31b：退避期间取消、只清自己的目录、旁装目录名不加长 ----------
// 在「等占用解除」时点取消：不再继续试、不切换版本，旧版原样可用，这次新建的目录清掉。三处等待（试跑、复制、写 installed.json）都要管。
for (const where of ['probe', 'copy', 'registry']) test(`cancel during the busy back-off (${where}) stops the install: old version kept, new folder removed, phase cancelled`, async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const v1 = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 1) }]);
  const install = { strip: 'package', bin: 'claude.exe', versionArgs: ['--version'] };
  const c1 = component('claude', '1.0.0', v1, { install });
  publish(srv, signed([c1]), { [c1.files[0].url]: v1 });
  assert.equal((await makeInstaller(srv, root).installer.install('claude')).tools.claude.phase, 'done');
  const exe = Buffer.alloc(2000, 2);
  const c2 = where === 'copy' ? { ...component('claude', '2.0.0', exe, { install: { bin: 'claude.exe' } }), kind: 'exe' } : component('claude', '2.0.0', v1, { install });
  if (where === 'copy') c2.files[0].name = 'claude.exe';
  publish(srv, signed([c2]), { [c2.files[0].url]: where === 'copy' ? exe : v1 });
  let installer, waits = 0, calls = 0;
  const busyRetry = { sleep: async () => { waits++; installer.cancel(); } };
  const busyOnce = () => { if (++calls === 1) throw busyError('EBUSY: resource busy or locked'); };
  if (where === 'copy') { const orig = fs.promises.copyFile; t.mock.method(fs.promises, 'copyFile', async (...a) => { busyOnce(); return orig(...a); }); }
  if (where === 'registry') { const orig = registry.writeInstalled; t.mock.method(registry, 'writeInstalled', (...a) => { busyOnce(); return orig(...a); }); }
  const run = async () => { if (where === 'probe') busyOnce(); return 'v'; };
  ({ installer } = makeInstaller(srv, root, { run, extra: { busyRetry } }));
  const r = await installer.install('claude');
  assert.equal(waits, 1, 'it was waiting when cancel was pressed');
  assert.equal(calls, 1, 'no further attempt after cancel');
  assert.equal(r.tools.claude.phase, 'cancelled', r.tools.claude.error);
  assert.equal(registry.readInstalled(root).tools.claude.version, '1.0.0');
  assert.equal(registry.managedBin('claude', { AI_HUB_CLI_TOOLS_DIR: root }), path.join(root, 'claude', '1.0.0', 'claude.exe'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')), ['1.0.0'], 'the new 2.0.0 folder is removed');
});

test('busy retry: the real wait wakes up as soon as cancel is pressed and throws a cancel error', async () => {
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 30);
  let calls = 0;
  await assert.rejects(retryBusy(async () => { calls++; throw busyError('busy'); }, { signal: ac.signal, firstMs: 20000, totalMs: 60000 }), e => e.cancelled === true);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 5000, 'did not sit out the 20 s wait');
  await assert.rejects(retryBusy(async () => 'never', { signal: ac.signal }), e => e.cancelled === true, 'already cancelled: not even one attempt');
});

test('cleanup removes only installer-owned folders and keeps folders still used by a running session', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2000, 5) }]);
  const c = component('claude', '2.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe' } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const owned = ['0.8.0', '0.9.0', '.tmp-deadbeef', '0.7.0.abcd1234.old', '~a1b2c3', '1.5.0~0f0f0f'];
  const foreign = ['paired-0123456789ab', 'paired-0123456789ab.tmp-12345678', 'user-npm', 'my-notes'];
  for (const d of [...owned, ...foreign]) { fs.mkdirSync(path.join(root, 'claude', d), { recursive: true }); fs.writeFileSync(path.join(root, 'claude', d, 'x'), 'x'); }
  // 一个正在运行的会话还在用 0.9.0（DSH 那样的 node 脚本，删掉也不会报占用）。
  const lines = [`"C:\\Program Files\\nodejs\\node.exe" "${path.join(root, 'claude', '0.9.0', 'x')}" --tui`];
  const { installer } = makeInstaller(srv, root, { extra: { processLines: async () => lines } });
  assert.equal((await installer.install('claude')).tools.claude.phase, 'done');
  assert.deepEqual(fs.readdirSync(path.join(root, 'claude')).sort(), ['0.9.0', '2.0.0', ...foreign].sort());
  // 查不到正在运行的程序时，这次一个都不删（留到下次）。
  fs.mkdirSync(path.join(root, 'claude', '0.1.0'));
  const again = makeInstaller(srv, root, { extra: { processLines: async () => null } }).installer;
  assert.equal((await again.install('claude')).tools.claude.phase, 'done');
  assert.ok(fs.existsSync(path.join(root, 'claude', '0.1.0')));
  for (const d of foreign) assert.ok(fs.existsSync(path.join(root, 'claude', d)), d);
});

test('the side-by-side folder name is a short fixed prefix plus a short random part, no longer than the old .tmp-xxxxxxxx', () => {
  const { ownedName } = require('../core/cli-tools/installer');
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'cli-tools', 'installer.js'), 'utf8');
  assert.match(src, /const alt = `\$\{SIDE_PREFIX\}\$\{crypto\.randomBytes\(3\)\.toString\('hex'\)\}`/);
  assert.ok('~a1b2c3'.length <= '.tmp-deadbeef'.length);
  for (const n of ['2.1.319', '0.2.1-rc.2+tui.0.16.1', '2.56.0+windows.4', '~a1b2c3', '.tmp-deadbeef', '1.0.0.abcd1234.old']) assert.ok(ownedName(n), n);
  for (const n of ['paired-0123456789ab', 'paired-0123456789ab.tmp-12345678', 'paired-0123456789ab.old-12345678', 'user-npm', 'notes', '.staging']) assert.ok(!ownedName(n), n);
});

test('install: a proxy block page is reported as an error with the blocked URL (no auto-unblock since R35)', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(200000, 6) }]);
  const c = component('claude', '1.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe' } });
  publish(srv, signed([c]), {});
  srv.routes['/hub-update/components/' + c.files[0].url] = (req, res) => {
    const page = Buffer.from('<!doctype html><html>风险提醒</html>');
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': page.length }); res.end(page);
  };
  const blocked = await makeInstaller(srv, root).installer.install('claude');
  assert.equal(blocked.tools.claude.phase, 'error');
  assert.ok(blocked.tools.claude.blocked.startsWith(srv.base), 'the blocked URL is reported');
});

test('install: one install at a time, cancel works, and node is not installable on its own', async t => {
  const root = tempDir(t);
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: crypto.randomBytes(300000) }]);
  const c = component('claude', '1.0.0', pkg, { install: { strip: 'package', bin: 'claude.exe' } });
  publish(srv, signed([c]), {});
  srv.routes['/hub-update/components/' + c.files[0].url] = (req, res) => {
    res.writeHead(200, { 'content-length': pkg.length });
    res.write(pkg.subarray(0, 1000)); // 然后一直不发，等取消
  };
  const { installer } = makeInstaller(srv, root);
  const running = installer.install('claude');
  await new Promise(resolve => setTimeout(resolve, 300));
  await assert.rejects(installer.install('codex'), /正在安装 Claude Code/);
  await assert.rejects(installer.install('node'), /不认识的组件/);
  installer.cancel();
  const r = await running;
  assert.equal(r.tools.claude.phase, 'cancelled');
  assert.equal(r.busy, null);
  assert.equal(registry.managed('claude', { AI_HUB_CLI_TOOLS_DIR: root }), null);
});

// ---------- 检测与会话 PATH ----------
function fakeTools(t) {
  const root = tempDir(t, 'cli-managed-');
  const put = (rel, data = 'x') => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  put('claude/2.1.319/claude.exe');
  put('codex/0.167.0/bin/codex.exe'); put('codex/0.167.0/codex-path/rg.exe');
  put('dsh/0.2.1/node_modules/@deepseek-ai/dsh/lib/bin.js'); put('dsh/0.2.1/node_modules/@deepseek-harness-tui/dsh-tui/package.json', '{}');
  put('node/22.23.4/node.exe');
  registry.writeInstalled(root, { tools: {
    claude: { version: '2.1.319', dir: 'claude/2.1.319', bin: 'claude.exe', pathDirs: ['.'] },
    codex: { version: '0.167.0', dir: 'codex/0.167.0', bin: 'bin/codex.exe', pathDirs: ['bin', 'codex-path'] },
    dsh: { version: '0.2.1', dir: 'dsh/0.2.1' },
    node: { version: '22.23.4', dir: 'node/22.23.4', bin: 'node.exe', pathDirs: ['.'] } } });
  const home = tempDir(t, 'cli-home-');
  return { root, home, env: { AI_HUB_CLI_TOOLS_DIR: root, USERPROFILE: home, PATH: '' } };
}

test('detection: every lookup sees Hub-installed tools, but a user install on PATH still wins', t => {
  const { root, home, env } = fakeTools(t);
  const setup = require('../core/community-setup');
  const codexCmd = require('../main/codex-windows-command');
  const { resolveClaudeExe } = require('../core/account-adapters');
  assert.equal(setup.findCommand('claude', env, 'win32'), path.join(root, 'claude', '2.1.319', 'claude.exe'));
  assert.deepEqual(codexCmd.locateWindowsCodex(env), { kind: 'native', command: path.join(root, 'codex', '0.167.0', 'bin', 'codex.exe'), source: 'hub-tools' });
  assert.equal(setup.findCommand('codex', env, 'win32'), path.join(root, 'codex', '0.167.0', 'bin', 'codex.exe'));
  assert.equal(resolveClaudeExe(env), path.join(root, 'claude', '2.1.319', 'claude.exe'));
  const launch = codexCmd.resolveWindowsCodex(env);
  assert.ok(launch.env.PATH.split(path.delimiter).includes(path.join(root, 'codex', '0.167.0', 'codex-path')), 'Hub Codex gets its bundled tool folder');
  const savedProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home; // resolveDshCliRuntime 读 ~/.dsh/hub-cli-runtime.json，指到空目录
  t.after(() => { process.env.USERPROFILE = savedProfile; });
  const dsh = require('../core/dsh-cli-profile').resolveDshCliRuntime({}, env);
  assert.equal(dsh.root, path.join(root, 'dsh', '0.2.1'));
  // 用户自己的安装优先。
  const userBin = tempDir(t, 'cli-user-');
  fs.writeFileSync(path.join(userBin, 'claude.exe'), 'u'); fs.writeFileSync(path.join(userBin, 'codex.exe'), 'u');
  const withUser = { ...env, PATH: userBin };
  assert.equal(setup.findCommand('claude', withUser, 'win32'), path.join(userBin, 'claude.exe'));
  assert.equal(resolveClaudeExe(withUser), path.join(userBin, 'claude.exe'));
  assert.equal(codexCmd.locateWindowsCodex(withUser).source, 'PATH');
  const local = path.join(home, '.local', 'bin'); fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'claude.exe'), 'l');
  assert.equal(resolveClaudeExe(env), path.join(local, 'claude.exe'), 'the official installer location beats the Hub copy');
  // 记录还在但文件被删了：当没装，不报一个启动不了的路径。
  fs.rmSync(path.join(root, 'codex', '0.167.0', 'bin', 'codex.exe'));
  assert.equal(codexCmd.locateWindowsCodex({ ...env, PATH: '' }), null);
});

test('session PATH: Hub tool folders go first only when the user has no install of their own', t => {
  const { root, home, env } = fakeTools(t);
  const { PATH: _unused, ...withoutPath } = env;
  const sessionEnv = { ...withoutPath, Path: 'C:\\Windows\\System32' };
  const added = registry.applySessionPath(sessionEnv, { platform: 'win32' });
  const claudeDir = path.join(root, 'claude', '2.1.319');
  const codexDirs = [path.join(root, 'codex', '0.167.0', 'bin'), path.join(root, 'codex', '0.167.0', 'codex-path')];
  assert.deepEqual(added, [claudeDir, ...codexDirs]);
  assert.deepEqual(sessionEnv.Path.split(path.delimiter), [...codexDirs, claudeDir, 'C:\\Windows\\System32'], 'the existing PATH key is reused');
  assert.equal('PATH' in sessionEnv, false, 'no second PATH key is invented');
  assert.deepEqual(registry.applySessionPath(sessionEnv, { platform: 'win32' }), [], 'idempotent');
  assert.deepEqual(registry.applySessionPath({ ...env }, { platform: 'linux' }), []);
  // 用户自己装了（npm 全局的 claude.cmd、PATH 上的 codex.cmd）：一个目录都不加。
  const appData = tempDir(t, 'cli-appdata-');
  fs.mkdirSync(path.join(appData, 'npm')); fs.writeFileSync(path.join(appData, 'npm', 'claude.cmd'), '');
  const userBin = tempDir(t, 'cli-user-'); fs.writeFileSync(path.join(userBin, 'codex.cmd'), '');
  const own = { AI_HUB_CLI_TOOLS_DIR: root, USERPROFILE: home, APPDATA: appData, PATH: userBin };
  assert.deepEqual(registry.applySessionPath(own, { platform: 'win32' }), []);
  assert.equal(own.PATH, userBin);
  // 没有 Hub 装的工具：PATH 原样不动。
  const none = { AI_HUB_CLI_TOOLS_DIR: tempDir(t), PATH: 'X' };
  assert.deepEqual(registry.applySessionPath(none, { platform: 'win32' }), []);
  assert.equal(none.PATH, 'X');
  const source = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const at = source.indexOf("require(" + "'./cli-tools/registry').applySessionPath(sessionEnv)");
  assert.ok(at > 0 && at > source.indexOf('const sessionEnv = { ...process.env };'), 'every new session env goes through applySessionPath');
});

test('DSH company route uses the Hub Node when one was installed', t => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'core', 'acp-profiles.js'), 'utf8');
  assert.match(source, /managedBin\('node', baseEnv\)/);
  assert.match(source, /hubNode \|\| localNode\.findNode\(\{ env: baseEnv \}\)/);
});

// ---------- 启动中心弹窗 ----------
test('install dialog: plain-words progress for every phase, retry on failure, nothing when unavailable', () => {
  assert.equal(view.installBlockHtml('claude', { available: false }), '');
  assert.equal(view.installBlockHtml('claude', null), '');
  const base = { available: true, busy: null, tools: {}, git: { bash: 'C:\\Git\\bin\\bash.exe', source: 'user' }, catalog: [{ id: 'claude', bytes: 160447830 }, { id: 'dsh', bytes: 200 * 1024 * 1024 }] };
  const idle = view.installBlockHtml('claude', base);
  assert.match(idle, /data-cli-action="install"[^>]*>一键安装</);
  assert.match(idle, /约 153 MB/);
  assert.match(idle, /不需要管理员权限/);
  assert.match(view.installBlockHtml('deepseek-acp', base), /没有 Node\.js 时另加约 30 MB/);
  const at = tool => view.installBlockHtml('claude', { ...base, busy: tool.phase === 'done' || tool.phase === 'error' ? null : 'claude', tools: { claude: tool } });
  assert.match(at({ phase: 'checking' }), /正在读取组件目录/);
  const dl = at({ phase: 'downloading', received: 1024 * 1024, total: 4 * 1024 * 1024, sourceName: '127.0.0.1', step: { index: 1, count: 2, name: 'Node.js 运行环境' } });
  // r59：统一进度条——标题带第几项，数字行「已下 / 总量 · 速度」，来源单独一个标签。
  assert.match(dl, /安装 Claude Code · 第 1\/2 项：Node\.js 运行环境/);
  assert.match(dl, /1\.0 MB \/ 4\.0 MB · 测速中/);
  assert.match(dl, /来源 <b>127\.0\.0\.1<\/b>/);
  const fast = at({ phase: 'downloading', received: 2 * 1024 * 1024, total: 4 * 1024 * 1024, speed: 1024 * 1024, etaSec: 2, sourceId: 'openx', sourceName: '公司内源' });
  assert.match(fast, /2\.0 MB \/ 4\.0 MB · 1\.0 MB\/s · 还要 2 秒/);
  assert.match(fast, /data-kind="internal">来源 <b>公司内源<\/b>/);
  assert.match(dl, /aria-valuenow="25"/);
  assert.match(dl, /data-cli-action="cancel"/);
  assert.doesNotMatch(dl, /data-cli-action="install"/);
  assert.match(at({ phase: 'verifying', received: 4, total: 4 }), /正在校验文件/);
  assert.match(at({ phase: 'installing', files: 1200 }), /正在安装（已解压 1200 个文件）/);
  assert.match(at({ phase: 'probing' }), /正在试运行/);
  const done = at({ phase: 'done', received: 4, total: 4 });
  assert.match(done, /安装完成/);
  assert.doesNotMatch(done, /data-cli-action/);
  const err = at({ phase: 'error', error: '公司内源：连接超时 <b>', blocked: 'https://m.example/x.tgz' });
  assert.match(err, /安装没有成功：公司内源：连接超时 &lt;b&gt;/);
  assert.match(err, />重试</);
  assert.doesNotMatch(err, /open-pass|放行/, '下载只走内源（R35），不再有「打开放行页」');
  assert.match(at({ phase: 'cancelled' }), /已取消，可以重新安装/);
  const other = view.installBlockHtml('codex', { ...base, busy: 'claude', tools: { claude: { phase: 'downloading' } } });
  assert.match(other, /data-cli-action="install" disabled/);
  assert.match(other, /正在安装Claude Code，装完再装这个/);
  const advice = view.installBlockHtml('codex', { ...base, tools: { codex: { phase: 'done' } }, advice: { codex: '某条提醒' } });
  assert.match(advice, /某条提醒/);
  // 本机找到了 Git Bash：Claude 区块里不出 Git 小节。
  assert.doesNotMatch(view.installBlockHtml('claude', base), /install-git/);
  // 没找到：Claude 区块下面出「一键安装 Git for Windows」，原来那句提醒不再重复。
  const noGit = view.installBlockHtml('claude', { ...base, git: null, tools: { claude: { phase: 'done' } }, advice: { claude: '没找到 Git for Windows' },
    catalog: [...base.catalog, { id: 'git', bytes: 120 * 1024 * 1024 }] });
  assert.match(noGit, /data-cli-action="install-git"[^>]*>一键安装 Git for Windows</);
  assert.match(noGit, /改用 PowerShell/);
  assert.match(noGit, /约 120 MB/);
  assert.match(noGit, /全局找一遍/);
  assert.doesNotMatch(noGit, /cli-install-note">没找到 Git for Windows/);
  const gitAt = tool => view.installBlockHtml('claude', { ...base, git: null, busy: ['done', 'error'].includes(tool.phase) ? null : 'git', tools: { git: tool } });
  assert.match(gitAt({ phase: 'checking' }), /正在全局查找本机的 Git/);
  assert.match(gitAt({ phase: 'checking' }), /data-cli-action="install" disabled/, 'Claude 的按钮在装 Git 时不能点');
  assert.match(gitAt({ phase: 'downloading', received: 1024 * 1024, total: 2 * 1024 * 1024 }), /1\.0 MB \/ 2\.0 MB/);
  assert.match(gitAt({ phase: 'error', error: '超时' }), /重试安装 Git/);
  assert.match(view.installBlockHtml('claude', { ...base, tools: { git: { phase: 'done', found: 'D:\\PortableGit\\bin\\bash.exe' } } }), /已经有 Git Bash（D:\\PortableGit\\bin\\bash\.exe），不用重复安装/);
  assert.match(view.installBlockHtml('claude', { ...base, tools: { git: { phase: 'done' } } }), /Git for Windows 已装好/);
  assert.equal(view.gitBlockHtml({ available: false }), '');
});

test('install dialog wiring: one click installs, progress events re-render, success re-detects without restart', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-api-settings.js'), 'utf8');
  assert.match(source, /require\('\.\/cli-install-view'\)/);
  assert.match(source, /ipcRenderer\.invoke\('cli-tools:install', \{ id \}\)/);
  assert.match(source, /ipcRenderer\.on\('cli-tools:state'/);
  assert.match(source, /data-cli-install="\$\{kind\}"/);
  const run = source.slice(source.indexOf('async function runInstall'), source.indexOf('function showInstall'));
  assert.ok(run.search(/await detectInstalled\(kind\)/) > run.indexOf("invoke('cli-tools:install'"), 're-detect after installing');
  assert.match(run, /async function detectInstalled[\s\S]*?refreshInstall\(\{ fresh: true \}\)/, 're-detect bypasses the cache');
  for (const kind of ['deepseek-acp', 'claude']) assert.ok(source.includes(kind === 'claude' ? 'heading(`安装 ${LABELS[kind]}`' : "heading('安装 DSH 运行环境'"));
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'main', 'cli-tools-ipc.js'), 'utf8');
  for (const channel of ['cli-tools:state', 'cli-tools:install', 'cli-tools:cancel']) assert.ok(ipc.includes(`'${channel}'`), channel);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /registerCliToolsIpc\(ipcMain, \{ installer: cliToolsInstallerRef \}\)/);
});

test('install IPC: no installer means a plain "not available" answer, never a throw', async () => {
  const handlers = {};
  require('../main/cli-tools-ipc').registerCliToolsIpc({ handle: (name, fn) => { handlers[name] = fn; } }, { installer: null });
  assert.equal((await handlers['cli-tools:state']()).available, false);
  const r = await handlers['cli-tools:install']({}, { id: 'claude' });
  assert.equal(r.ok, false);
  assert.match(r.error, /暂不支持一键安装/);
});

test('packaging script: arguments parse, unknown components are refused', () => {
  const { parseArgs } = require('../scripts/build-cli-components');
  const o = parseArgs(['--only', 'codex,dsh', '--dsh-version', '0.2.1-rc.2', '--dry-run']);
  assert.deepEqual(o.only, ['codex', 'dsh']);
  assert.equal(o.dsh, '0.2.1-rc.2');
  assert.equal(o.dryRun, true);
  assert.equal(o.registry, 'https://registry.npmmirror.com');
  assert.throws(() => parseArgs(['--only', 'gemini']), /不认识的组件/);
  assert.throws(() => parseArgs(['--upload']), /不认识的参数/);
});

test('install: the fast mirror lagging behind (older catalog) does not win; the newer catalog and its host go first', async t => {
  const root = tempDir(t);
  const fast = await server(t, {}), old = await server(t, {});
  const pkgOld = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(1024, 1) }]);
  const pkgNew = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2048, 2) }]);
  const install = { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] };
  const cOld = component('claude', '2.1.300', pkgOld, { install }), cNew = component('claude', '2.1.319', pkgNew, { install });
  publish(fast, catalogLib.sign({ schema: 1, publishedAt: '2026-11-06T00:00:00Z', components: [cOld] }, TEST_KEY), { [cOld.files[0].url]: pkgOld });
  publish(old, catalogLib.sign({ schema: 1, publishedAt: '2026-11-07T00:00:00Z', components: [cNew] }, TEST_KEY), { [cNew.files[0].url]: pkgNew });
  const { installer } = makeInstaller(fast, root, { extra: { sources: [
    { id: 'aliyun-fast', name: '阿里云高速', manifest: fast.manifest }, { id: 'aliyun', name: '阿里云', manifest: old.manifest }] } });
  const result = await installer.install('claude');
  assert.equal(result.tools.claude.phase, 'done', result.tools.claude.error);
  assert.equal(result.installed.claude.version, '2.1.319');
  assert.ok(old.hits.includes('/hub-update/components/' + cNew.files[0].url), 'downloaded from the host whose catalog is newest');
  assert.ok(!fast.hits.some(h => h.endsWith('.tgz')), 'the lagging mirror was not asked for the file');
});

// ---------- 本机 Node 与用户自装 DSH 的查找（2026-11-12，原 unit-local-node-discovery） ----------
{
// 本机 Node 与用户自装 DSH 的查找（2026-11-12）。
// 现场：黄区电脑 Node 装在 Program Files\nodejs、CodeAgent 自带 Node 24，但都不在 PATH；
// Hub 只看 PATH，DSH 报「需要本机的 Node.js」。同事也希望 Hub 认出自己装好的 DSH，不必在 Hub 里重装。
const localNode = require('../core/local-node');
const dshProfile = require('../core/dsh-cli-profile');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-local-node-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(file, data = 'x') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file; }
const EXE = process.platform === 'win32' ? 'node.exe' : 'node';
const versions = map => file => map[file] || '';

test('Node 不在 PATH 时，从 Program Files\nodejs 找到', { skip: process.platform !== 'win32' }, t => {
  const root = tempDir(t);
  const node = put(path.join(root, 'PF', 'nodejs', EXE));
  const env = { PATH: path.join(root, 'empty'), ProgramFiles: path.join(root, 'PF') };
  assert.equal(localNode.findNode({ env, run: versions({ [node]: 'v24.14.0' }) }), node);
});

test('PATH 上的 Node 优先；版本太旧的跳过，换下一个够版本的', { skip: process.platform !== 'win32' }, t => {
  const root = tempDir(t);
  const old = put(path.join(root, 'bin', EXE));
  const good = put(path.join(root, 'PF', 'nodejs', EXE));
  const env = { PATH: path.join(root, 'bin'), ProgramFiles: path.join(root, 'PF') };
  assert.equal(localNode.findNode({ env, run: versions({ [old]: 'v24.0.0', [good]: 'v24.1.0' }) }), old);
  assert.equal(localNode.findNode({ env, run: versions({ [old]: 'v18.20.0', [good]: 'v24.1.0' }) }), good);
});

test('只有 CodeAgent 自带的 Node 时也能用，多个版本取最新', { skip: process.platform !== 'win32' }, t => {
  const root = tempDir(t);
  const pf = path.join(root, 'PF');
  const older = put(path.join(pf, 'CodeAgentCLI', 'node-v24.12.0', EXE));
  const newer = put(path.join(pf, 'CodeAgentCLI', 'node-v24.18.1-win-x64', EXE));
  const env = { PATH: '', ProgramFiles: pf };
  assert.equal(localNode.findNode({ env, run: versions({ [older]: 'v24.12.0', [newer]: 'v24.18.1' }) }), newer);
});

test('哪里都没有时返回空，不去看测试环境之外的真实目录', t => {
  const root = tempDir(t);
  assert.equal(localNode.findNode({ env: { PATH: path.join(root, 'none') }, run: () => 'v24.0.0' }), '');
});

function runtimeAt(root) {
  put(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  put(path.join(root, 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'package.json'), '{}');
  return root;
}

test('用户自装 DSH：改过的 npm 全局目录（.npmrc prefix）能认出', t => {
  const root = tempDir(t);
  const home = path.join(root, 'home');
  const prefix = runtimeAt(path.join(root, 'node_global'));
  put(path.join(home, '.npmrc'), `registry=https://example.org/\nprefix=${prefix}\n`);
  const roots = dshProfile.userInstalledRoots({ PATH: '', USERPROFILE: home });
  assert.ok(roots.includes(prefix), roots.join(' | '));
});

test('用户自装 DSH：PATH 上有 dsh 命令时，从命令所在目录认出', t => {
  const root = tempDir(t);
  const prefix = runtimeAt(path.join(root, 'custom-npm'));
  put(path.join(prefix, 'dsh.cmd'), '@echo off');
  const roots = dshProfile.userInstalledRoots({ PATH: prefix });
  assert.ok(roots.includes(prefix));
});

test('启动 DSH 的报错写明找过哪些位置', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'core', 'acp-profiles.js'), 'utf8');
  assert.match(source, /localNode\.SEARCHED_HINT/);
  assert.match(localNode.SEARCHED_HINT, /CodeAgent/);
});
}

test('install: with a work files root on another disk, a real install lands in <root>/tools and is found there; an older copy in the data dir stays put', async t => {
  const workRoots = require('../core/work-file-root');
  t.after(() => workRoots.configure());
  const base = tempDir(t);
  const data = path.join(base, 'data'), root = path.join(base, 'D');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(root, { recursive: true });
  workRoots.configure(root);
  const env = { CLAUDE_HUB_DATA_DIR: data, PATH: '' };
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(2048, 5) }]);
  const c = component('claude', '2.2.0', pkg, { install: { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const { installer } = makeInstaller(srv, null, { extra: { env } });
  const result = await installer.install('claude');
  assert.equal(result.tools.claude.phase, 'done', result.tools.claude.error);
  const exe = path.join(root, 'tools', 'claude', '2.2.0', 'claude.exe');
  assert.equal(fs.statSync(exe).size, 2048);
  assert.equal(fs.existsSync(path.join(data, 'tools', 'claude')), false, 'nothing new written to the data dir');
  assert.equal(registry.managedBin('claude', env), exe);
});

test('install: upgrading into <root>/tools never deletes the old copy elsewhere (in-use detection is unreliable for DSH/Git Bash); the newer one is picked', async t => {
  const workRoots = require('../core/work-file-root');
  t.after(() => workRoots.configure());
  const base = tempDir(t);
  const data = path.join(base, 'data'), root = path.join(base, 'D');
  fs.mkdirSync(root, { recursive: true });
  const oldTools = path.join(data, 'tools'), oldDir = path.join(oldTools, 'claude', '1.0.0');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'claude.exe'), 'old');
  registry.writeInstalled(oldTools, { tools: { claude: { version: '1.0.0', dir: 'claude/1.0.0', bin: 'claude.exe', installedAt: '2026-11-01T00:00:00.000Z' } } });
  workRoots.configure(root);
  const env = { CLAUDE_HUB_DATA_DIR: data, PATH: '' };
  const srv = await server(t, {});
  const pkg = await tgz(t, [{ name: 'package/claude.exe', data: Buffer.alloc(1024, 7) }]);
  const c = component('claude', '1.1.0', pkg, { install: { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] } });
  publish(srv, signed([c]), { [c.files[0].url]: pkg });
  const { installer } = makeInstaller(srv, null, { extra: { env, processLines: async () => [] } });
  const result = await installer.install('claude');
  assert.equal(result.tools.claude.phase, 'done', result.tools.claude.error);
  assert.equal(registry.managedBin('claude', env), path.join(root, 'tools', 'claude', '1.1.0', 'claude.exe'));
  assert.equal(fs.readFileSync(path.join(oldDir, 'claude.exe'), 'utf8'), 'old', 'old copy untouched');
  assert.equal(registry.readInstalled(oldTools).tools.claude.version, '1.0.0');
});

test('registry: readInstalled hands out copies, so a failed write cannot leave a mutated cache behind', t => {
  const dir = tempDir(t);
  registry.writeInstalled(dir, { tools: { git: { version: '1', dir: 'git/1' } } });
  const a = registry.readInstalled(dir);
  delete a.tools.git;
  assert.equal(registry.readInstalled(dir).tools.git.version, '1');
  assert.equal(registry.readInstalled(dir.toUpperCase()).tools.git.version, '1', 'same folder in other letter case');
});
