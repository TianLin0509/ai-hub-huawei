'use strict';
// 2026-12-01：
// A. 命令行组件目录上内源 Pages：内源生效时匿名读 Pages 上的签名目录，同一把公钥验签，比程序自带快照新才用；
//    签名被改、超时、404、网页确认页、不比快照新都静默用快照；环境变量覆盖与写 0 关闭；内源生效时没配外网源也能一键安装。
// B. 历史组件下载量补记：只补本机真实由 Hub 装好、留有落盘凭据的组件；Pages 上精确对上版本名才补（含分片取 .000）；
//    已记过或在队列里的跳过；队列快满停；Edge 没记上就停；补完 done 不再跑；环境变量关闭。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const catalogLib = require('../core/cli-tools/catalog');
const { createCliInstaller, cliCatalogUrl } = require('../core/cli-tools/installer');
const openxConfig = require('../core/app-update/openx-config');
const cb = require('../main/openx-component-backfill');

const { publicKey: TEST_PUB, privateKey: TEST_KEY } = crypto.generateKeyPairSync('ed25519');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pages-cli-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const HEX = 'a'.repeat(64);

// ---------- A. Pages 组件目录 ----------
const comp = (id, version) => ({ id, name: id, version, kind: 'tgz', license: 'test',
  files: [{ name: `${id}-${version}.tgz`, bytes: 10, sha256: HEX, url: `${id}/${version}/${id}-${version}.tgz` }], install: {} });
const signedCat = (publishedAt, version) => catalogLib.sign({ schema: 1, publishedAt, components: [comp('codex', version)] }, TEST_KEY);
const SNAP = signedCat('2026-11-20T00:00:00Z', '1.0.0');
const PAGES_URL = 'http://127.0.0.1:9/cli-components.json';

function respond(body, { status = 200, type = 'application/json' } = {}) {
  return { ok: status >= 200 && status < 300, status, headers: { get: k => (k.toLowerCase() === 'content-type' ? type : null) }, text: async () => body };
}
function makeInstaller(t, { fetchImpl, env = {}, snap = SNAP } = {}) {
  const calls = [];
  const wrapped = async (url, opts) => { calls.push({ url, opts }); return fetchImpl(url, opts); };
  const inst = createCliInstaller({ sources: [], fetchImpl: wrapped, key: TEST_PUB, logger: {},
    env: { AI_HUB_OPENX: '1', AI_HUB_CLI_TOOLS_DIR: tmp(t), AI_HUB_OPENX_CLI_CATALOG_URL: PAGES_URL, PATH: '', ...env },
    bundled: validate => { try { return snap ? validate(snap) : null; } catch { return null; } } });
  return { inst, calls };
}

test('正式配置：Pages 组件目录地址是内源域名的 https；环境变量可覆盖，写 0 关闭', () => {
  const expectedUrl = new URL('cli-components.json', openxConfig.pagesIndexUrl).href;
  assert.equal(openxConfig.cliCatalogPagesUrl, expectedUrl);
  assert.equal(cliCatalogUrl({}), openxConfig.cliCatalogPagesUrl);
  assert.equal(cliCatalogUrl({ AI_HUB_OPENX_CLI_CATALOG_URL: '0' }), '');
  assert.equal(cliCatalogUrl({ AI_HUB_OPENX_CLI_CATALOG_URL: 'http://127.0.0.1:5/x.json' }), 'http://127.0.0.1:5/x.json');
  assert.equal(cliCatalogUrl({ AI_HUB_OPENX_CLI_CATALOG_URL: 'file:///c:/x.json' }), '', '只认 http(s)');
});

test('Pages 目录验签通过且比自带快照新：采用 Pages 目录；请求不跟随跳转、不走缓存', async t => {
  const { inst, calls } = makeInstaller(t, { fetchImpl: async () => respond(JSON.stringify(signedCat('2026-11-30T00:00:00Z', '2.0.0'))) });
  const cat = await inst.loadCatalog();
  assert.equal(cat.components[0].version, '2.0.0');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, PAGES_URL);
  assert.equal(calls[0].opts.redirect, 'error');
  assert.equal(calls[0].opts.cache, 'no-store');
  assert.ok(calls[0].opts.signal, '带超时信号');
  await inst.loadCatalog();
  assert.equal(calls.length, 1, '10 分钟内用缓存，不重复读');
});

test('自带快照缺失时：Pages 目录验签通过就用它', async t => {
  const { inst } = makeInstaller(t, { snap: null, fetchImpl: async () => respond(JSON.stringify(signedCat('2026-11-01T00:00:00Z', '0.9.0'))) });
  assert.equal((await inst.loadCatalog()).components[0].version, '0.9.0');
});

test('Pages 目录不比快照新：用快照', async t => {
  const { inst } = makeInstaller(t, { fetchImpl: async () => respond(JSON.stringify(signedCat('2026-11-10T00:00:00Z', '0.5.0'))) });
  assert.equal((await inst.loadCatalog()).components[0].version, '1.0.0');
});

test('签名被改：拒收，回落快照；别人的钥匙签的也拒收', async t => {
  const tampered = signedCat('2026-11-30T00:00:00Z', '2.0.0');
  tampered.components[0].version = '6.6.6';
  const forged = catalogLib.sign({ schema: 1, publishedAt: '2026-11-30T00:00:00Z', components: [comp('codex', '3.0.0')] }, crypto.generateKeyPairSync('ed25519').privateKey);
  for (const body of [tampered, forged]) {
    const { inst } = makeInstaller(t, { fetchImpl: async () => respond(JSON.stringify(body)) });
    assert.equal((await inst.loadCatalog()).components[0].version, '1.0.0');
  }
});

test('404、网页确认页、不是 JSON、跳转、网络错误：都静默回落快照，并 2 分钟内不再去读', async t => {
  const cases = [
    async () => respond('not found', { status: 404 }),
    async () => respond('<html>请确认</html>', { type: 'text/html' }),
    async () => respond('{oops'),
    async () => respond('', { status: 302 }),
    async () => { throw new TypeError('fetch failed'); },
  ];
  for (const fetchImpl of cases) {
    const { inst, calls } = makeInstaller(t, { fetchImpl });
    assert.equal((await inst.loadCatalog()).components[0].version, '1.0.0');
    assert.equal(calls.length, 1);
  }
});

test('超时：约 4 秒内放弃并用快照，不拖住安装', async t => {
  const { inst } = makeInstaller(t, { fetchImpl: (url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  const t0 = Date.now();
  assert.equal((await inst.loadCatalog()).components[0].version, '1.0.0');
  const ms = Date.now() - t0;
  assert.ok(ms >= 3500 && ms < 6000, `用时 ${ms}ms`);
});

test('写 0 关闭：不去读 Pages，直接用快照', async t => {
  const { inst, calls } = makeInstaller(t, { env: { AI_HUB_OPENX_CLI_CATALOG_URL: '0' }, fetchImpl: async () => respond(JSON.stringify(signedCat('2026-11-30T00:00:00Z', '2.0.0'))) });
  assert.equal((await inst.loadCatalog()).components[0].version, '1.0.0');
  assert.equal(calls.length, 0);
});

test('内源生效时没配外网源也算可以一键安装；不生效又没有源时不可用', t => {
  const on = makeInstaller(t, { fetchImpl: async () => respond('') }).inst;
  assert.equal(on.snapshot().available, true);
  const off = createCliInstaller({ sources: [], env: { AI_HUB_OPENX: '0', AI_HUB_CLI_TOOLS_DIR: tmp(t), PATH: '' }, logger: {} });
  assert.equal(off.snapshot().available, false);
});

// ---------- B. 历史组件补记 ----------
const T0 = Date.UTC(2026, 10, 20);
const DAY = 24 * 3600 * 1000;
function pages(list) {
  const records = [], details = new Map();
  for (const [id, version, time, pkgs] of list) { records.push({ id, version, releaseTime: new Date(time).toISOString() }); details.set(String(id), pkgs); }
  return { records, details };
}
function fakeRecorder({ recorded = [], pending = [], failEdgeAt = null, pendingCount = 0, enabled = true, skipAt = null } = {}) {
  const calls = [], done = new Set(recorded.map(v => v.toLowerCase())), queued = new Set(pending.map(v => v.toLowerCase()));
  return {
    calls,
    isEnabled: () => enabled,
    diagnostics: () => ({ pendingCount }),
    // 和记账器同一个去重键：kind=component 时按 releaseVersion（小写）。
    statusFor: t => {
      assert.equal(t.kind, 'component');
      const k = String(t.releaseVersion).toLowerCase();
      return done.has(k) ? { status: 'recorded' } : queued.has(k) ? { status: 'pending' } : null;
    },
    record: async t => {
      calls.push(t);
      if (t.releaseVersion === skipAt) return { status: 'skipped' };
      if (t.releaseVersion === failEdgeAt) return { status: 'failed', ranEdge: true };
      done.add(t.releaseVersion.toLowerCase()); return { status: 'recorded' };
    },
  };
}
const PROJECT_SLUG = new URL(openxConfig.projectPage).pathname.replace(/^\/+|\/+$/g, '');
const source = pg => ({ loadPages: async () => pg, projectName: () => PROJECT_SLUG });

function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); }
// 造一台「装过东西」的电脑：CLI（openx 下的 codex、npm 兜底的 pi、目录被删的 claude）、会议室、转写包、素材包、识别组件、PPT Doctor。
function fakeMachine(t) {
  const base = tmp(t);
  const dataDir = path.join(base, 'data'), tools = path.join(base, 'tools'), assistant = path.join(base, 'assistant'), work = path.join(base, 'ppt'), doctor = path.join(base, 'doctor');
  const at = new Date(T0 + 5 * DAY).toISOString();
  writeJson(path.join(tools, 'installed.json'), { schema: 1, tools: {
    codex: { version: '0.120.0', dir: 'codex/0.120.0', sha256: HEX, installedAt: at },
    pi: { version: '0.5.0', dir: 'pi/user-npm', installedAt: at },             // npm 兜底，不是内源下载
    claude: { version: '2.1.0', dir: 'claude/2.1.0', sha256: HEX, installedAt: at },   // 目录被删了
    dsh: { version: '0.3.0', dir: 'dsh/~abc123', sha256: HEX, installedAt: at },
  } });
  writeJson(path.join(tools, 'codex', '0.120.0', '.aihub-ready.json'), { id: 'codex', version: '0.120.0' });
  writeJson(path.join(tools, 'dsh', '~abc123', '.aihub-ready.json'), { id: 'dsh', version: '0.3.0' });
  fs.mkdirSync(path.join(tools, 'pi', 'user-npm'), { recursive: true });
  const baseline = { version: '2.1.0', exe: { file: 'room.exe', size: 5, sha256: 'b'.repeat(64) } };
  fs.mkdirSync(path.join(assistant, 'room-runtime', baseline.exe.sha256), { recursive: true });
  fs.writeFileSync(path.join(assistant, 'room-runtime', baseline.exe.sha256, 'room.exe'), '12345');
  writeJson(path.join(assistant, 'meeting-speech', 'sv', 'sv1-20261107', 'ready.json'), { ok: true });
  fs.mkdirSync(path.join(assistant, 'meeting-speech', 'sv', 'sv0-half'), { recursive: true });   // 没装完
  writeJson(path.join(work, 'ppt-team-materials', 'installed.json'), { version: '1.2.0', items: 3, installedAt: T0 + 5 * DAY });
  fs.writeFileSync(path.join(work, 'ppt-team-materials', 'team-materials.pptx'), 'x');
  writeJson(path.join(doctor, 'ocr', 'component.json'), { version: '1.0.3', assistApiVersion: 1, archive_hash: HEX });
  const app = path.join(dataDir, 'tools', 'ppt-doctor', 'install-0123abcd-0000-4000-8000-000000000000', 'app', 'PPT Doctor');
  writeJson(path.join(app, 'manifest.json'), { version: '2.1.30', full: { version: '2.1.23', sha256: HEX } });
  fs.writeFileSync(path.join(app, 'PPT-Doctor.exe'), 'exe');
  const scan = () => cb.scanInstalled({ dataDir, cliRoots: [tools], assistantDir: assistant, roomBaseline: baseline, pptWorkDirs: [work], teamPackFile: 'team-materials.pptx', doctorDir: doctor });
  return { dataDir, scan };
}

test('扫描：只认 Hub 真装好、留有凭据的组件，未装或非内源下载的不算', t => {
  const { scan } = fakeMachine(t);
  const got = scan().map(x => x.release).sort();
  assert.deepEqual(got, ['cli-codex-0.120.0', 'cli-dsh-0.3.0', 'meeting-asr-sv1-20261107', 'ocr-1.0.3', 'ppt-doctor-2.1.23', 'ppt-materials-1.2.0', 'room-runtime-2.1.0']);
  assert.deepEqual(cb.scanInstalled({ dataDir: tmp(t) }), [], '什么都没装：一条不补');
});

test('精确匹配发布与附件编号：带说明的版本名照认，分片取 .000，找不到的不猜', () => {
  const pg = pages([
    [11, 'cli-dsh-0.3.0', T0, [{ id: 112, originalFileName: 'dsh-0.3.0.tgz.001' }, { id: 111, originalFileName: 'dsh-0.3.0.tgz.000' }]],
    [12, 'ppt-materials-1.2.0 素材包', T0, [{ id: 121, originalFileName: 'pptutor-materials-1.2.0.zip' }]],
    [13, 'cli-dsh-0.3.01', T0, [{ id: 131, originalFileName: 'x.tgz' }]],
  ]);
  const a = cb.matchRelease(pg, 'cli-dsh-0.3.0');
  assert.equal(a.releaseId, 11); assert.equal(a.packageId, 111); assert.equal(a.releaseVersion, 'cli-dsh-0.3.0');
  const b = cb.matchRelease(pg, 'PPT-materials-1.2.0');
  assert.equal(b.releaseId, 12); assert.equal(b.packageId, 121); assert.equal(b.releaseVersion, 'ppt-materials-1.2.0 素材包');
  assert.equal(cb.matchRelease(pg, 'cli-dsh-0.3'), null, '前缀不完整不算');
  assert.equal(cb.matchRelease(pg, 'ocr-9.9.9'), null);
});

function fullPages() {
  const p = (id, v, pkgs) => [id, v, T0 + DAY, pkgs.map((n, i) => ({ id: id * 10 + i + 1, originalFileName: n }))];
  return pages([
    p(1, 'cli-codex-0.120.0', ['codex-0.120.0.tgz']),
    p(2, 'cli-dsh-0.3.0', ['dsh.tgz.000', 'dsh.tgz.001']),
    p(3, 'meeting-asr-sv1-20261107', ['runtime.zip.000', 'runtime.zip.001']),
    p(4, 'ocr-1.0.3', ['pptdoctor-ocr-1.0.3.zip']),
    p(5, 'ppt-doctor-2.1.23', ['PPT-Doctor-2.1.23.zip.000']),
    p(6, 'ppt-materials-1.2.0', ['pptutor-materials-1.2.0.zip']),
    // room-runtime-2.1.0 在内源上没有：不补
  ]);
}

test('补记：只补对得上的，已记过/在队列里的跳过，kind=component、带发布与附件编号；补完 done 不再跑', async t => {
  const { dataDir, scan } = fakeMachine(t);
  const rec = fakeRecorder({ recorded: ['CLI-CODEX-0.120.0'], pending: ['ocr-1.0.3'] });
  const r = await cb.backfillComponents({ recorder: rec, openxSource: source(fullPages()), dataDir, scan, env: {}, logger: {} });
  assert.equal(r.status, 'finished');
  assert.deepEqual(rec.calls.map(c => c.releaseVersion).sort(), ['cli-dsh-0.3.0', 'meeting-asr-sv1-20261107', 'ppt-doctor-2.1.23', 'ppt-materials-1.2.0']);
  for (const c of rec.calls) { assert.equal(c.kind, 'component'); assert.ok(c.releaseId > 0 && c.packageId > 0); assert.equal(c.aliases, undefined); assert.equal(c.release, undefined); }
  const dsh = rec.calls.find(c => c.releaseVersion === 'cli-dsh-0.3.0');
  assert.equal(dsh.packageId, 21); assert.equal(dsh.file, 'dsh.tgz.000');
  const st = JSON.parse(fs.readFileSync(path.join(dataDir, cb.STATE_FILE), 'utf8'));
  assert.equal(st.done, true);
  assert.ok(st.skipped.some(s => s.release === 'room-runtime-2.1.0' && s.why === 'not-on-openx'));
  const again = await cb.backfillComponents({ recorder: rec, openxSource: source(fullPages()), dataDir, scan, env: {}, logger: {} });
  assert.equal(again.status, 'skipped');
  assert.equal(rec.calls.length, 4, '不重跑');
});

test('本地落盘早于该版本在内源发布一天以上：那次安装不是从内源下的，不补', async t => {
  const { dataDir, scan } = fakeMachine(t);
  const late = fullPages();
  for (const r of late.records) r.releaseTime = new Date(T0 + 30 * DAY).toISOString();
  const rec = fakeRecorder();
  await cb.backfillComponents({ recorder: rec, openxSource: source(late), dataDir, scan: () => scan().map(x => ({ ...x, at: T0 + 5 * DAY })), env: {}, logger: {} });
  assert.equal(rec.calls.length, 0);
});

test('队列快满就停、Edge 没记上就停，剩下的下次启动接着补', async t => {
  const { dataDir, scan } = fakeMachine(t);
  const full = fakeRecorder({ pendingCount: cb.QUEUE_ROOM });
  const r1 = await cb.backfillComponents({ recorder: full, openxSource: source(fullPages()), dataDir, scan, env: {}, logger: {} });
  assert.equal(r1.status, 'partial'); assert.equal(full.calls.length, 0);

  const rec = fakeRecorder({ failEdgeAt: 'cli-dsh-0.3.0' });
  const r2 = await cb.backfillComponents({ recorder: rec, openxSource: source(fullPages()), dataDir, scan, env: {}, logger: {} });
  assert.equal(r2.status, 'partial');
  assert.deepEqual(rec.calls.map(c => c.releaseVersion), ['cli-codex-0.120.0', 'cli-dsh-0.3.0'], 'Edge 失败后不连开浏览器');
  const ok = fakeRecorder({ recorded: ['cli-codex-0.120.0'], pending: ['cli-dsh-0.3.0'] });   // 失败的那条已在记账器队列里
  const r3 = await cb.backfillComponents({ recorder: ok, openxSource: { loadPages: async () => { throw new Error('不该再读索引'); } }, dataDir, scan, env: {}, logger: {} });
  assert.equal(r3.status, 'finished');
  assert.ok(!ok.calls.some(c => /^cli-(codex|dsh)-/.test(c.releaseVersion)), '已补和在队列里的不再记');
  assert.equal(ok.calls.length, 4);
});

test('记账器返回 skipped（退出中）就停；记账关闭、环境变量关闭、索引读不到都不动', async t => {
  const { dataDir, scan } = fakeMachine(t);
  const rec = fakeRecorder({ skipAt: 'cli-dsh-0.3.0' });
  const r = await cb.backfillComponents({ recorder: rec, openxSource: source(fullPages()), dataDir, scan, env: {}, logger: {} });
  assert.equal(r.status, 'partial'); assert.equal(rec.calls.length, 2);
  const st = JSON.parse(fs.readFileSync(path.join(dataDir, cb.STATE_FILE), 'utf8'));
  assert.equal(st.todo[0].releaseVersion, 'cli-dsh-0.3.0', 'skipped 的那条留着');

  const m2 = fakeMachine(t);
  assert.equal((await cb.backfillComponents({ recorder: fakeRecorder({ enabled: false }), openxSource: source(fullPages()), dataDir: m2.dataDir, scan: m2.scan, env: {}, logger: {} })).status, 'skipped');
  assert.equal((await cb.backfillComponents({ recorder: fakeRecorder(), openxSource: source(fullPages()), dataDir: m2.dataDir, scan: m2.scan, env: { AI_HUB_OPENX_COMPONENT_BACKFILL: '0' }, logger: {} })).reason, '已用环境变量关闭');
  const broken = await cb.backfillComponents({ recorder: fakeRecorder(), openxSource: { loadPages: async () => { throw new Error('HTTP 500'); } }, dataDir: m2.dataDir, scan: m2.scan, env: {}, logger: {} });
  assert.equal(broken.status, 'skipped');
  assert.ok(!fs.existsSync(path.join(m2.dataDir, cb.STATE_FILE)), '索引读不到：不落 done，下次启动再试');
});

test('什么都没装：直接记 done，以后不再扫', async t => {
  const dataDir = tmp(t);
  const rec = fakeRecorder();
  const r = await cb.backfillComponents({ recorder: rec, openxSource: source(fullPages()), dataDir, scan: () => [], env: {}, logger: {} });
  assert.equal(r.status, 'skipped');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, cb.STATE_FILE), 'utf8')).done, true);
});
