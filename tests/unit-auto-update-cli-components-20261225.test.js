'use strict';
// 每周自动跟版（2026-12-25，scripts/auto-update-cli-components.js）：坏包只影响自己、目录里保留旧条目；
// 全坏不重签；底目录不可信就停；冒烟用真实子进程验（退出码、版本号、ACP 握手、超时）。联网和 npm 打包换成本地造的包。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const auto = require('../scripts/auto-update-cli-components');
const build = require('../scripts/build-cli-components');
const catalogLib = require('../core/cli-tools/catalog');
const tar = require('../core/cli-tools/tar');

function setup(t, versions) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-auto-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const key = path.join(out, 'k.pem'); fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const base = path.join(out, 'base.json');
  const comps = Object.entries(versions).map(([id, version]) => ({ id, name: id, version, kind: 'tgz', license: 't', extraField: '原样保留', files: [{ name: `${id}.tgz`, bytes: 5, sha256: 'a'.repeat(64), url: `${id}/${version}/${id}.tgz` }], install: { versionArgs: ['--version'] } }));
  fs.writeFileSync(base, JSON.stringify(catalogLib.sign({ schema: 1, publishedAt: '2026-12-01T00:00:00Z', components: comps }, privateKey)));
  const o = { out, key, base, basePublicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('hex'), report: path.join(out, 'auto-update-report.json'), nodeLine: '24', allowMajor: auto.ORDER };
  return { out, o, comps, publicKey, read: () => JSON.parse(fs.readFileSync(path.join(out, 'components', 'components.json'), 'utf8')) };
}
// 用 Node 脚本造一个 qwen 包：entry 是 cli.js 的内容。
const QWEN = '@qwen-code/qwen-code';
function fakeDeps(sources, upstream) {
  return {
    resolveOptions: async id => { if (upstream[id] instanceof Error) throw upstream[id]; return {}; },
    plan: async id => ({ id, name: id, version: upstream[id], mirror: true, official: [], file: `${id}.tgz` }),
    nodeExe: async (_tag, exe) => { fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.copyFileSync(process.execPath, exe); },
    buildComponent: async (p, _staging, o) => {
      if (sources[p.id] instanceof Error) throw sources[p.id];
      const file = path.join(o.out || sources.out, 'components', p.id, p.version, p.file);
      await tar.packTgz([{ name: `node_modules/${QWEN}/cli.js`, data: sources[p.id] }], file);
      const buf = fs.readFileSync(file);
      return { file, entry: { id: p.id, name: p.id, version: p.version, kind: 'tgz', license: 't', files: [{ name: p.file, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), url: `${p.id}/${p.version}/${p.file}` }],
        install: { versionArgs: ['--version'], check: [`node_modules/${QWEN}/cli.js`] } } };
    },
  };
}
const GOOD = v => `if (process.argv.includes('--version')) console.log('${v}'); else process.stdin.once('data', d => { const m = JSON.parse(d); console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })); });`;

test('一个组件更新成功、三种坏包各自隔离：旧条目逐字节保留，坏包不留在要上传的目录里，报告写清原因', async t => {
  const s = setup(t, { node: '24.24.0', codex: '0.167.0', pi: '1.5.2', qwen: '0.29.6', kimi: '2.9.1', claude: '2.1.319' });
  const deps = fakeDeps({ out: s.out, qwen: GOOD('0.31.1'), pi: "console.error('Cannot find package'); process.exit(1)", codex: new Error('下载失败：HTTP 502') },
    { node: '24.24.0', qwen: '0.31.1', pi: '1.11.0', codex: '0.180.0', kimi: new Error('清单读不到'), claude: '2.1.300' });
  const r = await auto.autoUpdate({ ...s.o, only: ['node', 'claude', 'codex', 'pi', 'kimi', 'qwen'] }, deps);
  assert.deepEqual(r.updated.map(u => [u.id, u.from, u.to]), [['qwen', '0.29.6', '0.31.1']]);
  assert.deepEqual(r.updated[0].checks.map(c => c.name), ['Node 版本够用', '--version', '--acp']);
  assert.deepEqual(r.unchanged.map(u => u.id), ['node', 'claude'], '上游比目录旧的也不动');
  const failed = Object.fromEntries(r.failed.map(f => [f.id, f]));
  assert.match(failed.codex.error, /502/); assert.equal(failed.codex.stage, '打包'); assert.equal(failed.codex.keep, '0.167.0');
  assert.match(failed.pi.error, /Cannot find package/); assert.equal(failed.pi.stage, '冒烟');
  assert.match(failed.kimi.error, /清单读不到/);
  const cat = s.read();
  catalogLib.validateCatalog(cat, { key: s.publicKey });
  for (const id of ['node', 'codex', 'pi', 'kimi', 'claude']) assert.deepEqual(cat.components.find(c => c.id === id), s.comps.find(c => c.id === id), id);
  assert.equal(cat.components.find(c => c.id === 'qwen').version, '0.31.1');
  assert.equal(fs.existsSync(path.join(s.out, 'components', 'pi', '1.11.0')), false); assert.ok(fs.existsSync(path.join(s.out, 'components', 'qwen', '0.31.1', 'qwen.tgz')));
  assert.deepEqual(JSON.parse(fs.readFileSync(s.o.report, 'utf8')).failed.length, 3);
});

test('全部失败或都没新版：不重签、不写目录', async t => {
  const s = setup(t, { node: '24.24.0', qwen: '0.29.6' });
  const r = await auto.autoUpdate({ ...s.o, only: ['node', 'qwen'] }, fakeDeps({ out: s.out, qwen: "console.log('9.9.9')" }, { node: '24.24.0', qwen: '0.31.1' }));
  assert.match(r.failed[0].error, /版本号对不上/); assert.equal(r.catalog, null);
  assert.equal(fs.existsSync(path.join(s.out, 'components', 'components.json')), false);
});

test('组件要的 Node 比目录里的新：不放行', async t => {
  const s = setup(t, { node: '22.23.4', qwen: '0.29.6' });
  const deps = fakeDeps({ out: s.out, qwen: GOOD('0.31.1') }, { qwen: '0.31.1' });
  const pack = deps.buildComponent;
  deps.buildComponent = async (...a) => { const b = await pack(...a); b.entry.install.minNodeVersion = '24.22.3'; return b; };
  const r = await auto.autoUpdate({ ...s.o, only: ['qwen'] }, deps);
  assert.match(r.failed[0].error, /要 Node 24\.22\.3，目录里的 Node 是 22\.23\.4/);
});

test('底目录签名不对直接停；--dry-run 只出计划', async t => {
  const s = setup(t, { node: '24.24.0', qwen: '0.29.6' });
  await assert.rejects(auto.autoUpdate({ ...s.o, basePublicKey: undefined, only: ['qwen'] }, fakeDeps({}, { qwen: '1.0.0' })), /签名不正确/);
  const r = await auto.autoUpdate({ ...s.o, dryRun: true, only: ['qwen'] }, fakeDeps({}, { qwen: '1.0.0' }));
  assert.deepEqual(r.planned, [{ id: 'qwen', from: '0.29.6', to: '1.0.0' }]);
});

test('冒烟环境不带本机令牌和代理；版本号要完整匹配；ACP 不应答按时结束', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-auto-env-')); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.ANTHROPIC_API_KEY = 'x'; process.env.HTTPS_PROXY = 'http://x'; t.after(() => { delete process.env.ANTHROPIC_API_KEY; delete process.env.HTTPS_PROXY; });
  const env = auto.smokeEnv(home);
  assert.deepEqual(Object.keys(env).filter(k => /KEY|TOKEN|PROXY|SECRET/i.test(k)), []); assert.ok(env.USERPROFILE === home);
  assert.ok(auto.hasVersion('2.1.358 (Claude Code)', '2.1.358')); assert.ok(auto.hasVersion('codex-cli 0.180.0', '0.180.0')); assert.ok(auto.hasVersion('0.3.0-rc.4', '0.3.0-rc.4+tui.0.21.3'));
  // zcode 先报外壳版本、再报运行时版本：只认外壳那一行，外壳不对就不过。
  assert.ok(auto.hasVersion('zcode-app-cli 4.2.1-56\nzcode-runtime 0.18.4', '4.2.1-56')); assert.equal(auto.hasVersion('zcode-app-cli 4.2.0-53\nzcode-runtime 0.18.4', '4.2.1-56'), false);
  assert.equal(auto.hasVersion('2.1.3580', '2.1.358'), false); assert.equal(auto.hasVersion('12.1.358', '2.1.358'), false); assert.equal(auto.hasVersion('0.3.0-rc.40', '0.3.0-rc.4'), false);
  await assert.rejects(auto.acpHandshake(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env, cwd: home, timeoutMs: 500 }), /没有应答/);
  await assert.rejects(auto.acpHandshake(process.execPath, ['-e', 'process.exit(5)'], { env, cwd: home }), /退出码 5/);
});

test('hermes 最新版：只取正式版，撤回的不算', async () => {
  const f = async () => ({ ok: true, json: async () => ({ versions: ['0.9.0', '0.18.2', '0.19.0', '0.20.0', '0.21.0rc1'], files: [{ filename: 'hermes_agent-0.18.2-py3-none-any.whl' }, { filename: 'hermes_agent-0.19.0.tar.gz' }, { filename: 'hermes_agent-0.20.0.tar.gz', yanked: '坏包' }, { filename: 'hermes_agent-0.9.0.tar.gz' }] }) });
  assert.equal(await auto.latestHermes(f), '0.19.0');
});

test('打包脚本原有的参数和默认值不变', () => {
  const o = build.parseArgs(['--only', 'pi', '--pi-version', '1.2.3']);
  assert.deepEqual([o.only, o.pi, o.node, o.dsh], [['pi'], '1.2.3', '22', '0.2.1-rc.2']);
});

test('新版要的 Node 小版本高于旧客户端能补装的：打包、冒烟过了也不进目录，记进 held；点名放行才更新', async t => {
  const run = async extra => {
    const s = setup(t, { node: '24.24.0', qwen: '0.29.6' });
    const deps = fakeDeps({ out: s.out, qwen: GOOD('0.31.1') }, { qwen: '0.31.1' }), pack = deps.buildComponent;
    deps.buildComponent = async (...a) => { const b = await pack(...a); Object.assign(b.entry.install, { minNode: 24, minNodeVersion: '24.22.3' }); return b; };
    return { s, r: await auto.autoUpdate({ ...s.o, only: ['qwen'], ...extra }, deps) };
  };
  const { s, r } = await run();
  assert.deepEqual(r.held, [{ id: 'qwen', version: '0.29.6', upstream: '0.31.1', reason: 'node-minor', nodeFrom: '22.0.0', nodeNeed: '24.22.3' }]);
  assert.deepEqual([r.updated, r.failed, r.catalog], [[], [], null]);
  assert.equal(fs.existsSync(path.join(s.out, 'components', 'qwen', '0.31.1')), false);
  const text = require('../scripts/publish-cli-components').brief({ headline: 'x', report: r });
  assert.match(text, /要求的 Node 小版本（24\.22\.3）高于旧版客户端能自动补装的门槛，需先确认客户端覆盖或用 --allow-node-minor 放行/);
  assert.deepEqual((await run({ allowNodeMinor: ['qwen'] })).r.updated.map(u => u.to), ['0.31.1']);
});

test('Node 小版本门槛：整数门槛、没变高、pi 写死在旧客户端里的 22.19 都不拦', () => {
  const gap = (id, before, need) => auto.nodeMinorGap(id, before, { minNode: Number(need.split('.')[0]), minNodeVersion: need });
  assert.deepEqual(gap('dsh', { minNode: 22 }, '24.22.3'), { from: '22.0.0', need: '24.22.3' });
  assert.deepEqual(gap('dsh', { minNode: 24, minNodeVersion: '24.22.3' }, '24.23.0'), { from: '24.22.3', need: '24.23.0' });
  assert.equal(gap('dsh', { minNode: 24, minNodeVersion: '24.22.3' }, '24.22.3'), null);
  assert.equal(gap('dsh', { minNode: 22 }, '24.0.0'), null); assert.equal(gap('qwen', { minNode: 22 }, '22.0.0'), null);
  assert.equal(gap('pi', { minNode: 22 }, '22.19.0'), null); assert.ok(gap('pi', { minNode: 22 }, '22.20.0'));
  assert.equal(auto.nodeMinorGap('claude', {}, {}), null);
});

test('排除名单：不查上游、保留旧条目、简报说明；发布配置里的 exclude 能读到，写错编号就停', async t => {
  const s = setup(t, { node: '24.24.0', dsh: '0.2.1', qwen: '0.29.6' }), asked = [];
  const deps = fakeDeps({ out: s.out, qwen: GOOD('0.31.1') }, { dsh: '0.3.0', qwen: '0.31.1' }), resolve = deps.resolveOptions;
  deps.resolveOptions = async id => { asked.push(id); return resolve(id); };
  const config = path.join(s.out, 'publish.json'); fs.writeFileSync(config, '\uFEFF' + JSON.stringify({ exclude: ['dsh'] }));
  const { exclude } = auto.parseArgs(['--out', s.out, '--key', s.o.key, '--base', s.o.base, '--config', config]);
  assert.deepEqual(exclude, ['dsh']);
  const r = await auto.autoUpdate({ ...s.o, only: ['dsh', 'qwen'], exclude }, deps);
  assert.deepEqual(asked, ['qwen']); assert.deepEqual(r.updated.map(u => u.id), ['qwen']);
  assert.deepEqual(r.held, [{ id: 'dsh', version: '0.2.1', upstream: null, reason: 'excluded' }]);
  assert.deepEqual(s.read().components.find(c => c.id === 'dsh'), s.comps.find(c => c.id === 'dsh'));
  assert.match(require('../scripts/publish-cli-components').brief({ headline: 'x', report: r }), /DSH：留在 0\.2\.1。发布设置里暂停了它的自动更新/);
  fs.writeFileSync(config, JSON.stringify({ exclude: ['dhs'] }));
  assert.throws(() => auto.parseArgs(['--out', s.out, '--key', s.o.key, '--base', s.o.base, '--config', config]), /不认识的组件：dhs/);
});
