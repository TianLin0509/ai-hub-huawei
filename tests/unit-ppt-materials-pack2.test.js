'use strict';
// 团队素材库·第二期（2026-12-13）：清单校验、只从内源 8214 的 ppt-doctor-materials2-<版本> 取 component.zip（透传 projectId、限定版本不串版）、
// 失败就停给原因、逐文件核验失败不换上、取消、安装记录损坏不抛错；装好后并入素材列表并按综合分排序。
// 下载走本机 http 服务（内源不生效的测试情形）或注入的假内源 fetch，解压用真实的解压脚本。不联网。
const test = require('node:test'), assert = require('node:assert/strict'), { after } = require('node:test');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), crypto = require('node:crypto'), zlib = require('node:zlib');
const Pack2 = require('../core/company-assistant/ppt-materials-pack2');
const { PptMaterials, MARKER } = require('../core/company-assistant/ppt-materials');
const openx = require('../core/app-update/openx-source');
const downloader = require('../core/app-update/downloader');
const CONFIG = require('../core/app-update/openx-config');
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-m2-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// ---- 夹具：最小 pptx（一页一个形状，备注里写素材 JSON）与第二期三件套组件
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function zipBuffer(parts) {
  const locals = [], centrals = []; let offset = 0;
  for (const [name, body] of Object.entries(parts)) {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), data = zlib.deflateRawSync(raw), nameBuf = Buffer.from(name), crc = crc32(raw);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const rel = (id, type, target) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const rels = (...items) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
const para = text => `<a:p><a:r><a:t>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')}</a:t></a:r></a:p>`;
const SHAPE = '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Hex"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="5080000" y="1270000"/><a:ext cx="1270000" cy="1270000"/></a:xfrm><a:prstGeom prst="hexagon"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="C7000B"/></a:solidFill></p:spPr></p:sp>';
function pptxBuffer(metas) {
  const parts = {
    'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation ${NS}><p:sldIdLst>${metas.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels(...metas.map((_, i) => rel(`rId${i + 2}`, 'slide', `slides/slide${i + 1}.xml`))),
  };
  metas.forEach((m, i) => {
    parts[`ppt/slides/slide${i + 1}.xml`] = `<?xml version="1.0"?><p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${SHAPE}</p:spTree></p:cSld></p:sld>`;
    parts[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = rels(rel('rId9', 'notesSlide', `../notesSlides/notesSlide${i + 1}.xml`));
    parts[`ppt/notesSlides/notesSlide${i + 1}.xml`] = `<?xml version="1.0"?><p:notes ${NS}><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/>${[MARKER, JSON.stringify(m)].map(para).join('')}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
  });
  return zipBuffer(parts);
}
const ITEMS = [
  { id: 'm0000000000000a', name: '红底燕尾栏间箭头', category: '箭头与流程', score: 93.4, grade: 'S', role: '栏间箭头', origin: '真实稿' },
  { id: 'm0000000000000b', name: '灰框缺口标题卡', category: '容器与卡片', score: 71.2, grade: 'A', role: '容器卡片', origin: '真实稿' },
  { id: 'm0000000000000c', name: '浅灰编号胶囊', category: '编号·标签·胶囊', score: 52.0, grade: 'B', role: '编号标', origin: '配色变体' },
];
// 组件：component.json（kind=materials、pack=phase2、三件套逐文件 sha256）+ component.zip。
function component(version = '1.0.0', items = ITEMS) {
  const files = { 'team-materials.pptx': pptxBuffer(items), 'index.json': Buffer.from(JSON.stringify({ schema: 'ppt-doctor-materials-index/1', version, pack: 'phase2', items })), 'thumbs.zip': zipBuffer({ 'a.png': 'x' }) };
  const archive = zipBuffer(files);
  const manifest = { version, kind: 'materials', items: items.length, categories: {}, files: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, { hash: sha(b), size: b.length }])),
    archive: { name: 'component.zip', hash: sha(archive), size: archive.length }, pack: 'phase2', title: '团队素材库·第二期' };
  return { manifest, archive, files, served: { 'component.json': Buffer.from(JSON.stringify(manifest)), 'component.zip': archive } };
}
async function serve(files) {
  const server = http.createServer((req, res) => {
    const body = files[req.url.replace(/^\//, '')];
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-length': body.length }); res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, files, close: () => new Promise(resolve => server.close(resolve)) };
}
function assistant() { const dir = tmp(); return { dir, settings: () => ({}), deps: {}, changed() {}, now: Date.now }; }

// ---- 1. 清单
test('清单校验：kind/pack/版本/哈希/文件列表（多、少、路径穿越）都拒绝；随包快照本身能过', () => {
  const { manifest } = component();
  assert.equal(Pack2.validManifest(manifest).version, '1.0.0');
  const bad = patch => () => Pack2.validManifest({ ...manifest, ...patch });
  assert.throws(bad({ kind: 'ppt-templates' }), /格式不对/);
  assert.throws(bad({ pack: undefined }), /格式不对/, '第一期清单（没有 pack=phase2）不能当第二期用');
  assert.throws(bad({ version: '1.0.0-dev' }), /格式不对/);
  assert.throws(bad({ archive: { ...manifest.archive, hash: 'abc' } }), /完整包校验值/);
  assert.throws(bad({ archive: { ...manifest.archive, name: 'other.zip' } }), /完整包校验值/);
  for (const evil of ['../evil.pptx', 'C:/x.json', 'specs/x.json']) {
    assert.throws(bad({ files: { ...manifest.files, [evil]: { hash: 'a'.repeat(64) } } }), /文件列表不对/, evil);
  }
  const { 'thumbs.zip': _t, ...two } = manifest.files;
  assert.throws(bad({ files: two }), /文件列表不对/);
  assert.throws(bad({ files: { ...two, '../thumbs.zip': manifest.files['thumbs.zip'] } }), /文件列表不对/);
  assert.throws(bad({ files: { ...manifest.files, 'index.json': { hash: ['x'] } } }), /非法哈希/);
  const snap = Pack2.bundledManifest();
  assert.equal(snap.kind, 'materials'); assert.equal(snap.pack, 'phase2');
  assert.equal(Pack2.releaseOf(snap.version), `ppt-doctor-materials2-${snap.version}`);
  assert.equal(Pack2.openxFile(snap.version), 'component.zip');
  assert.equal(Pack2.PROJECT_ID, 8214);
});

// ---- 2. 内源：只从 8214、限定版本；失败就停
test('内源生效：只用随包快照，只从 8214 的 ppt-doctor-materials2-<版本> 取 component.zip；失败就停并给原因', async () => {
  const a = assistant(), calls = [], urls = [];
  const snapV = Pack2.bundledManifest().version;
  openx._reset({ localVersion: '5.6.330' });
  const m2 = new Pack2.PptMaterialsPack2(a, {
    env: { AI_HUB_OPENX: '1' }, urls: ['http://127.0.0.1:9/'], bus: { emit() {} },
    fetchImpl: fakeOpenx([rel2For(snapV)], {}, urls),
    download: async args => { calls.push(args); return { ok: false, openxOnly: true, attempts: [{ id: 'openx', name: '公司内源', status: 'failed', reason: '连不上公司内源，请确认电脑连着公司网络（公司内网或 VPN）后重试' }] }; },
  });
  try { await assert.rejects(m2.install(), /第二期素材库下载失败：.*公司网络/); } finally { openx._reset(); }
  assert.ok(!urls.some(u => /component\.json$/.test(u)), '没有联网读清单');
  assert.ok(!urls.some(u => u.startsWith(openx.DEFAULT_API)), '没有走内源老接口');
  assert.equal(calls.length, 1, '只试了一次统一取件，没有换源');
  const snap = Pack2.bundledManifest();
  assert.equal(calls[0].openx.release, `ppt-doctor-materials2-${snap.version}`);
  assert.equal(calls[0].openx.projectId, 8214);
  assert.equal(calls[0].openx.strict, true);
  assert.deepEqual(calls[0].expect, { file: 'component.zip', bytes: snap.archive.size, sha256: snap.archive.hash });
  const st = m2.status();
  assert.equal(st.installed, null); assert.equal(st.progress.phase, 'error'); assert.match(st.progress.error, /公司网络/);
});

test('内源生效但程序没带快照：直接说升级 Hub，不去别处读', async () => {
  const urls = [];
  const m2 = new Pack2.PptMaterialsPack2(assistant(), { env: { AI_HUB_OPENX: '1' }, snapshotFile: path.join(tmp(), 'none.json'), bus: { emit() {} }, fetchImpl: fakeOpenx([], {}, urls), download: async () => assert.fail('不该下载') });
  await assert.rejects(m2.install(), /还没带上第二期素材库，升级 Hub 后再试/);
  assert.deepEqual(urls, [], '一个请求都没发');
});

// 8214 透传实测：真实的 downloadWithFallback → openx-source.find，假内源 fetch。
const FILE = new URL('openx-file/file/', 'https://file.' + new URL(CONFIG.fileSite).hostname + '/').href;
const PAGES_8214 = CONFIG.pagesIndexUrlByProject[8214];
const PAGES_7938 = CONFIG.pagesIndexUrl;
const rel2For = v => ({ id: 15001, version: `ppt-doctor-materials2-${v}`, time: '2026-12-13T12:00:00+08:00', binaryPackages: [{ id: 2, originalFileName: 'component.json', url: `${FILE}m2.json` }, { id: 3, originalFileName: 'component.zip', url: `${FILE}m2.zip` }] });
const rel1 = { id: 12496, version: 'ppt-doctor-materials-1.2.0', time: '2026-11-25T12:00:00+08:00', binaryPackages: [{ id: 1, originalFileName: 'component.zip', url: `${FILE}m1.zip` }] };
// 主程序自己的 7938 Pages：有一个比本机新的程序版本 v5.6.335（查更新、探测走它）。
const HUB_PAGES = { schema: 1, projectId: 7938, releases: [{ id: 13001, version: 'v5.6.335', time: '2026-12-13T10:00:00+08:00', binaryPackages: [{ id: 9, originalFileName: 'latest.json', url: `${FILE}latest.json` }] }] };
function fakeOpenx(releases, bodies, calls) {
  return async url => {
    const u = String(url); calls.push(u);
    const json = o => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    // 8214 索引：去掉查询串再比（用户重试时会绕过缓存带 ?_= 再读）；releases 可以是函数，模拟索引中途刷新。
    if (u.split('?')[0] === PAGES_8214) return json({ schema: 1, projectId: 8214, releases: typeof releases === 'function' ? releases() : releases });
    if (u === PAGES_7938) return json(HUB_PAGES);
    if (bodies[u]) return new Response(bodies[u], { status: 200, headers: { 'content-length': String(bodies[u].length), 'content-type': 'application/octet-stream' } });
    if (u.startsWith(openx.DEFAULT_API)) return json({ code: '401', message: '未认证的请求', data: null });
    throw new Error('意外的请求：' + u);
  };
}
test('8214 透传：openx 的 release+projectId 原样到 find，Pages 命中第二期这一版的 component.zip，不碰第一期同名附件', async () => {
  const c = component();
  const rel1 = { id: 12496, version: 'ppt-doctor-materials-1.2.0', time: '2026-11-25T12:00:00+08:00', binaryPackages: [{ id: 1, originalFileName: 'component.zip', url: `${FILE}m1.zip` }] };
  const rel2 = { id: 15001, version: 'ppt-doctor-materials2-1.0.0', time: '2026-12-13T12:00:00+08:00', binaryPackages: [{ id: 2, originalFileName: 'component.json', url: `${FILE}m2.json` }, { id: 3, originalFileName: 'component.zip', url: `${FILE}m2.zip` }] };
  openx._reset({ localVersion: '5.6.330' });
  const dir = tmp(), calls = [], seen = [];
  const realFind = openx.find;
  openx.find = args => { seen.push({ ...args, fetchImpl: undefined, signal: undefined }); return realFind(args); };
  try {
    const r = await downloader.downloadWithFallback({ version: '1.0.0', sources: [],
      openx: { release: Pack2.releaseOf('1.0.0'), projectId: Pack2.PROJECT_ID, strict: true, env: { AI_HUB_OPENX: '1' } },
      expect: { file: 'component.zip', bytes: c.archive.length, sha256: c.manifest.archive.hash },
      dest: path.join(dir, 'component.zip'), fetchImpl: fakeOpenx([rel2, rel1], { [`${FILE}m2.zip`]: c.archive, [`${FILE}m1.zip`]: Buffer.from('phase1') }, calls) });
    assert.equal(r.ok, true, JSON.stringify(r.attempts));
    assert.deepEqual([seen[0].projectId, seen[0].release, seen[0].file, seen[0].strict], [8214, 'ppt-doctor-materials2-1.0.0', 'component.zip', true]);
    assert.deepEqual([r.openx.projectId, r.openx.releaseId, r.openx.packageId], [8214, 15001, 3]);
    assert.equal(sha(fs.readFileSync(path.join(dir, 'component.zip'))), c.manifest.archive.hash);
    assert.ok(!calls.includes(`${FILE}m1.zip`), '没有碰第一期的 component.zip');
  } finally { openx.find = realFind; openx._reset(); }
});

test('8214 透传：Pages 里还没有第二期时不串到第一期的同名 component.zip，停下并给原因', async () => {
  const c = component();
  const rel1 = { id: 12496, version: 'ppt-doctor-materials-1.2.0', time: '2026-11-25T12:00:00+08:00', binaryPackages: [{ id: 1, originalFileName: 'component.zip', url: `${FILE}m1.zip` }] };
  openx._reset({ localVersion: '5.6.330' });
  const calls = [];
  try {
    const r = await downloader.downloadWithFallback({ version: '1.0.0', sources: [],
      openx: { release: Pack2.releaseOf('1.0.0'), projectId: Pack2.PROJECT_ID, strict: true, env: { AI_HUB_OPENX: '1' }, timeoutMs: 300 },
      expect: { file: 'component.zip', bytes: c.archive.length, sha256: c.manifest.archive.hash },
      dest: path.join(tmp(), 'component.zip'), fetchImpl: fakeOpenx([rel1], { [`${FILE}m1.zip`]: Buffer.from('phase1') }, calls) });
    assert.equal(r.ok, false); assert.equal(r.openxOnly, true);
    assert.ok(!calls.includes(`${FILE}m1.zip`), '没有串到第一期');
    assert.ok(require('../core/app-update/bundled-catalog').onlyFailReason(r), '给了失败原因');
  } finally { openx._reset(); }
});

// ---- 3. 安装、校验、取消
test('一键下载：下载 → 逐文件核验 → 换上；进度依次 connecting/downloading/verifying/installing/done；装到 ppt-team-materials2', async () => {
  const c = component(), srv = await serve(c.served), a = assistant(), events = [];
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit: (k, e) => { assert.equal(k, 'ppt-materials2'); events.push(e.phase); } } });
  try {
    assert.equal(m2.status().installed, null);
    assert.equal(m2.packFile(), '');
    const r = await m2.install();
    assert.deepEqual([r.version, r.count], ['1.0.0', 3]);
    for (const ph of ['connecting', 'downloading', 'verifying', 'installing']) assert.ok(events.includes(ph), events.join(','));
    assert.equal(events.at(-1), 'done');
    assert.deepEqual(m2.status().installed, { version: '1.0.0', count: 3 });
    assert.equal(m2.packFile(), path.join(a.dir, 'ppt-team-materials2', 'team-materials.pptx'));
    assert.ok(!fs.existsSync(path.join(a.dir, 'ppt-team-materials')), '第一期目录不动');
    assert.ok(!fs.readdirSync(a.dir).some(n => n.startsWith('.hub-materials2-')), '临时目录已清掉');
  } finally { await srv.close(); }
});

test('逐文件核验失败或多出清单外文件：整批拒绝，已装的旧包原样保留', async () => {
  const v1 = component('1.0.0'), srv = await serve(v1.served), a = assistant();
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} } });
  try {
    await m2.install();
    const v2 = component('1.0.1');
    v2.manifest.files['index.json'].hash = 'f'.repeat(64);
    srv.files['component.json'] = Buffer.from(JSON.stringify(v2.manifest)); srv.files['component.zip'] = v2.archive;
    await assert.rejects(m2.install(), /文件校验失败：index\.json/);
    assert.equal(m2.status().installed.version, '1.0.0', '旧包还在');
    assert.equal(m2.status().progress.phase, 'error');
    // zip 里多出一个清单外的文件
    const v3 = component('1.0.2');
    const extra = zipBuffer({ ...v3.files, 'evil.txt': 'x' });
    v3.manifest.archive = { ...v3.manifest.archive, hash: sha(extra), size: extra.length };
    srv.files['component.json'] = Buffer.from(JSON.stringify(v3.manifest)); srv.files['component.zip'] = extra;
    await assert.rejects(m2.install(), /清单之外的文件：evil\.txt/);
    assert.equal(m2.status().installed.version, '1.0.0');
    // 整包哈希对不上：下载器就拒绝
    const v4 = component('1.0.3');
    v4.manifest.archive.hash = '0'.repeat(64);
    srv.files['component.json'] = Buffer.from(JSON.stringify(v4.manifest)); srv.files['component.zip'] = v4.archive;
    await assert.rejects(m2.install(), /第二期素材库下载失败/);
    assert.equal(m2.status().installed.version, '1.0.0');
  } finally { await srv.close(); }
});

test('取消：下载中点取消就停下，状态落到 cancelled，不留安装记录', async () => {
  const a = assistant(), events = [];
  let started;
  const begun = new Promise(resolve => { started = resolve; });
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: ['http://127.0.0.1:9/'], snapshotFile: Pack2.SNAPSHOT_FILE, bus: { emit: (_k, e) => events.push(e.phase) },
    fetchImpl: async () => new Response(JSON.stringify(Pack2.bundledManifest()), { status: 200 }),
    download: args => new Promise(resolve => { started(); args.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true, attempts: [] })); }) });
  const job = m2.install();
  await begun;
  assert.equal(m2.status().busy, true);
  m2.cancel();
  await assert.rejects(job, /已取消下载第二期素材库/);
  assert.equal(events.at(-1), 'cancelled');
  assert.equal(m2.status().installed, null); assert.equal(m2.status().busy, false);
});

test('换入时被占用（EBUSY）：短暂重试后装上', async () => {
  const c = component(), srv = await serve(c.served), a = assistant();
  const target = path.join(a.dir, 'ppt-team-materials2');
  const real = fs.renameSync; let busy = 2, waits = 0;
  fs.renameSync = (from, to) => { if (to === target && busy > 0) { busy--; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } return real(from, to); };
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit: (_k, e) => { if (/占用/.test(e.message || '')) waits++; } }, swap: { stepMs: 10 } });
  try { await m2.install(); } finally { fs.renameSync = real; await srv.close(); }
  assert.equal(m2.status().installed.version, '1.0.0'); assert.ok(waits >= 1);
});

test('安装记录损坏：status/cancel 不抛错，提示重新下载', () => {
  const a = assistant(), dir = path.join(a.dir, 'ppt-team-materials2');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'team-materials.pptx'), pptxBuffer(ITEMS));
  for (const rec of ['{坏的', JSON.stringify({}), JSON.stringify({ version: '不是版本' })]) {
    fs.writeFileSync(path.join(dir, 'installed.json'), rec);
    const m2 = new Pack2.PptMaterialsPack2(a, { bus: { emit() {} } });
    let st;
    assert.doesNotThrow(() => { st = m2.status(); });
    assert.equal(st.broken, true); assert.equal(st.update, true); assert.match(st.note, /安装记录损坏.*重新下载/);
    assert.doesNotThrow(() => m2.cancel());
  }
});

// ---- 4. 两期并存
function library(a, m2, settings = { ppt: {} }) {
  return { a: { ...a, setSettings: patch => { settings.ppt = { ...settings.ppt, ...patch.ppt }; } }, config: () => settings.ppt, materials2: m2, previewScene: async () => ({}) };
}
test('两期并存：都出现在 list()；第二期和第一期同名的去重；删掉第二期不影响第一期；第二期带 score/role 且排在前面', async () => {
  const a = assistant(), wd = a.dir;
  // 第一期：装在 ppt-team-materials/
  fs.mkdirSync(path.join(wd, 'ppt-team-materials'), { recursive: true });
  fs.writeFileSync(path.join(wd, 'ppt-team-materials', 'team-materials.pptx'), pptxBuffer([
    { id: 'p1a', name: '灰框缺口标题卡', category: '容器与卡片' }, { id: 'p1b', name: '第一期蓝色光带', category: '光带·托板·展台' }]));
  fs.writeFileSync(path.join(wd, 'ppt-team-materials', 'installed.json'), JSON.stringify({ version: '1.2.0', items: 2 }));
  const c = component(), srv = await serve(c.served);
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} } });
  const lib = library(a, m2);
  const mats = new PptMaterials(lib, { builtinIcons: false, pptEnv: { PPTX_FINDER_DATA_DIR: path.join(wd, 'no-doctor') } });
  lib.materials = mats;
  try {
    assert.deepEqual(mats.list().items.map(i => i.name), ['灰框缺口标题卡', '第一期蓝色光带'], '没装第二期时只有第一期，顺序不变');
    await m2.install();
    const all = mats.list({ force: true });
    assert.deepEqual(all.items.map(i => [i.name, i.source, i.score ?? null]), [
      ['红底燕尾栏间箭头', 'team2', 93.4], ['浅灰编号胶囊', 'team2', 52], ['灰框缺口标题卡', 'pack', null], ['第一期蓝色光带', 'pack', null]]);
    assert.equal(all.items[0].role, '栏间箭头'); assert.equal(all.items[0].sourceLabel, '团队素材库·第二期');
    assert.equal(all.items.filter(i => i.name === '灰框缺口标题卡').length, 1, '同名只留第一期那份（做页按名字取第一条命中）');
    assert.deepEqual(all.library.teamPack2, { installed: '1.0.0', items: 3, latest: Pack2.bundledManifest().version, broken: false });
    assert.equal(mats.packsInfo().teamPack2.installed, '1.0.0');
    // 删掉第二期：第一期原样
    fs.rmSync(path.join(wd, 'ppt-team-materials2'), { recursive: true, force: true });
    assert.deepEqual(mats.list({ force: true }).items.map(i => i.name), ['灰框缺口标题卡', '第一期蓝色光带']);
    // 重装第二期、删掉第一期：第二期原样
    await m2.install();
    fs.rmSync(path.join(wd, 'ppt-team-materials'), { recursive: true, force: true });
    assert.deepEqual(mats.list({ force: true }).items.map(i => i.name), ['红底燕尾栏间箭头', '灰框缺口标题卡', '浅灰编号胶囊']);
  } finally { await srv.close(); }
});

// ---- 5. 登记点
test('发版刷新快照：读 8214 Pages 索引里最高版本的 component.json；不串第一期；版本名和清单版本对不上就拒绝', async () => {
  const { materials2Manifest, MATERIALS2_FILE } = require('../scripts/refresh-bundled-manifests');
  const v100 = component('1.0.0'), v101 = component('1.0.1');
  const releases = [
    { id: 1, version: 'ppt-doctor-materials2-1.0.0', time: '2026-12-13T10:00:00+08:00', binaryPackages: [{ id: 11, originalFileName: 'component.json', url: `${FILE}a.json` }] },
    { id: 2, version: 'ppt-doctor-materials2-1.0.1', time: '2026-12-14T10:00:00+08:00', binaryPackages: [{ id: 21, originalFileName: 'component.json', url: `${FILE}b.json` }] },
    { id: 3, version: 'ppt-doctor-materials-1.2.0', time: '2026-11-25T10:00:00+08:00', binaryPackages: [{ id: 31, originalFileName: 'component.json', url: `${FILE}c.json` }] },
  ];
  openx._reset();
  try {
    const got = await materials2Manifest(path.resolve(__dirname, '..'), { env: {}, fetchImpl: fakeOpenx(releases, { [`${FILE}a.json`]: v100.served['component.json'], [`${FILE}b.json`]: v101.served['component.json'] }, []) });
    assert.equal(got.file, MATERIALS2_FILE);
    assert.equal(JSON.parse(got.content).version, '1.0.1', '取最高版本，不串第一期');
    openx._reset();
    const wrong = [{ ...releases[1], binaryPackages: [{ id: 21, originalFileName: 'component.json', url: `${FILE}a.json` }] }];
    await assert.rejects(materials2Manifest(path.resolve(__dirname, '..'), { env: {}, fetchImpl: fakeOpenx(wrong, { [`${FILE}a.json`]: v100.served['component.json'] }, []) }), /对不上/);
  } finally { openx._reset(); }
});

test('下载量补记扫描：装好的第二期按 ppt-doctor-materials2-<版本> 记；缺素材包或版本号不对不记', () => {
  const { scanPptMaterials2 } = require('../main/openx-component-backfill');
  const root = tmp(), dir = path.join(root, 'ppt-team-materials2');
  assert.deepEqual(scanPptMaterials2([root]), []);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: '1.0.0', installedAt: 1765600000000 }));
  assert.deepEqual(scanPptMaterials2([root]), [], '没有素材包文件不算装好');
  fs.writeFileSync(path.join(dir, 'team-materials.pptx'), 'x');
  assert.deepEqual(scanPptMaterials2([root]), [{ release: 'ppt-doctor-materials2-1.0.0', at: 1765600000000 }]);
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: '1.0.0-dev' }));
  assert.deepEqual(scanPptMaterials2([root]), []);
});

// ---- 6. 审查返工
// 真实取件链路装第二期：随包快照指向本测试造的组件，假内源同时有 8214 和主程序 7938 的 Pages。
async function installViaOpenx({ releases, c = component(), urls = [] } = {}) {
  const dir = tmp(), snap = path.join(dir, 'snap.json');
  fs.writeFileSync(snap, JSON.stringify(c.manifest));
  const a = assistant();
  const m2 = new Pack2.PptMaterialsPack2(a, { env: { AI_HUB_OPENX: '1' }, snapshotFile: snap, bus: { emit() {} },
    fetchImpl: fakeOpenx(releases || [rel2For(c.manifest.version), rel1], { [`${FILE}m2.zip`]: c.archive }, urls) });
  return { m2, a, urls };
}
const probeHub = urls => openx.probe({ version: '5.6.335', fetchImpl: fakeOpenx([], {}, urls), env: { AI_HUB_OPENX: '1' } });

test('装第二期不影响主程序查更新：先从 8214 装好第二期，再探测 7938 的程序版本，结果和没装时一样', async () => {
  openx._reset({ localVersion: '5.6.330' });
  const base = await probeHub([]);
  assert.equal(base.status, 'ok'); assert.equal(base.version, '5.6.335');
  openx._reset({ localVersion: '5.6.330' });
  try {
    const { m2, urls } = await installViaOpenx();
    const r = await m2.install();
    assert.equal(r.count, 3);
    assert.ok(!urls.some(u => u.startsWith(openx.DEFAULT_API)), '装第二期全程没走内源老接口');
    const after7938 = [];
    const p = await probeHub(after7938);
    assert.deepEqual([p.status, p.version], [base.status, base.version], '探测结果不受影响');
    assert.ok(after7938.includes(PAGES_7938), '探测读的是 7938 自己的 Pages');
  } finally { openx._reset(); }
});

test('8214 的 Pages 里还没有这一版：下载前就停、给原因，不进统一取件、不走老接口，主程序探测照常', async () => {
  openx._reset({ localVersion: '5.6.330' });
  try {
    const { m2, urls } = await installViaOpenx({ releases: [rel1] });
    await assert.rejects(m2.install(), /第二期素材库下载失败：公司内源上暂时没有「第二期素材库 v1\.0\.0」/);
    assert.ok(!urls.some(u => u.startsWith(openx.DEFAULT_API)), '没有走内源老接口');
    assert.ok(!urls.includes(`${FILE}m1.zip`) && !urls.includes(`${FILE}m2.zip`), '没有下载任何包');
    assert.equal(m2.status().installed, null);
    const p = await probeHub([]);
    assert.deepEqual([p.status, p.version], ['ok', '5.6.335']);
  } finally { openx._reset(); }
});

function manyItems(n) { return Array.from({ length: n }, (_, i) => ({ id: `m${String(i).padStart(14, '0')}`, name: `素材${i}`, category: '箭头与流程', score: 50 })); }
test('单包不超过 500 条：清单写 501 条直接拒绝；清单写得少、包里实际 501 条也拒绝，已装的旧包原样保留', async () => {
  const { manifest } = component();
  assert.throws(() => Pack2.validManifest({ ...manifest, items: 501 }), /条数不对（应为 1–500 条）/);
  assert.throws(() => Pack2.validManifest({ ...manifest, items: 0 }), /条数不对/);
  assert.throws(() => Pack2.validManifest({ ...manifest, items: '3' }), /条数不对/);
  assert.equal(Pack2.validManifest({ ...manifest, items: 500 }).items, 500);
  const v1 = component('1.0.0'), srv = await serve(v1.served), a = assistant();
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} } });
  try {
    await m2.install();
    const big = component('1.0.1', manyItems(501));
    big.manifest.items = 3;   // 清单谎报条数
    srv.files['component.json'] = Buffer.from(JSON.stringify(big.manifest)); srv.files['component.zip'] = big.archive;
    await assert.rejects(m2.install(), /条数不对（清单 3 条，实际 501 条），已拒绝/);
    assert.deepEqual(m2.status().installed, { version: '1.0.0', count: 3 }, '旧包原样保留');
    assert.equal(m2.status().progress.phase, 'error');
  } finally { await srv.close(); }
});

function flakyServer(c) {
  const ctl = { broken: false, breakOnce: false, hits: 0 };
  const server = http.createServer((req, res) => {
    const name = req.url.replace(/^\//, '');
    const body = c.served[name];
    if (!body) { res.writeHead(404); res.end(); return; }
    if (name === 'component.zip') ctl.hits++;
    if (name === 'component.zip' && ctl.breakOnce) { ctl.breakOnce = false; res.writeHead(200, { 'content-length': body.length }); res.write(body.subarray(0, Math.floor(body.length / 2))); setTimeout(() => res.destroy(), 20); return; }
    // 断流：头一次给一半就断，之后的续传请求一个字节都不给就断（连续没进展，自动续传会放弃）
    if (name === 'component.zip' && ctl.broken) {
      if (req.headers.range) { res.destroy(); return; }
      res.writeHead(200, { 'content-length': body.length }); res.write(body.subarray(0, Math.floor(body.length / 2))); setTimeout(() => res.destroy(), 20); return;
    }
    res.writeHead(200, { 'content-length': body.length }); res.end(body);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ ctl, url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(r => server.close(r)) })));
}
test('下载中途断开、自动续传也续不上：这一次落到失败终态并给原因，用户手动点重试后装好', async () => {
  const c = component(), a = assistant(), srv = await flakyServer(c);
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} }, resumeDelayMs: 10 });
  try {
    srv.ctl.broken = true;
    await assert.rejects(m2.install(), /第二期素材库下载失败：/);
    assert.ok(srv.ctl.hits >= 2, '下载器先自动续传过');
    assert.equal(m2.status().installed, null); assert.equal(m2.status().progress.phase, 'error');
    assert.ok(!fs.readdirSync(a.dir).some(n => n.startsWith('.hub-materials2-')), '失败后临时目录已清掉');
    srv.ctl.broken = false;
    const r = await m2.install();   // 用户点「重试」
    assert.deepEqual([r.version, r.count], ['1.0.0', 3]);
    assert.deepEqual(m2.status().installed, { version: '1.0.0', count: 3 });
  } finally { await srv.close(); }
});

test('下载中途断开一次：自动续传接上，一次就装好', async () => {
  const c = component(), a = assistant(), srv = await flakyServer(c);
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} }, resumeDelayMs: 10 });
  srv.ctl.breakOnce = true;
  try {
    const r = await m2.install();
    assert.deepEqual([r.version, r.count], ['1.0.0', 3]);
    assert.ok(srv.ctl.hits >= 2, '断开后自动续传了');
  } finally { await srv.close(); }
});

test('更新时旧包一直被占用（EBUSY）直到超时：报占用原因，旧包完整保留', async () => {
  const v1 = component('1.0.0'), srv = await serve(v1.served), a = assistant();
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} }, swap: { waitMs: 200, stepMs: 20 } });
  const target = path.join(a.dir, 'ppt-team-materials2');
  try {
    await m2.install();
    const before = fs.readFileSync(path.join(target, 'team-materials.pptx'));
    const v2 = component('1.0.1');
    srv.files['component.json'] = Buffer.from(JSON.stringify(v2.manifest)); srv.files['component.zip'] = v2.archive;
    const real = fs.renameSync;
    fs.renameSync = (from, to) => { if (from === target) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(from, to); };
    try { await assert.rejects(m2.install(), /旧第二期素材库正被别的程序占用.*关掉它后再点一次下载/); } finally { fs.renameSync = real; }
    assert.equal(m2.status().installed.version, '1.0.0');
    assert.ok(before.equals(fs.readFileSync(path.join(target, 'team-materials.pptx'))), '旧包文件一字节没变');
    assert.ok(!fs.readdirSync(a.dir).some(n => n.startsWith('ppt-team-materials2.old-')), '没留下挪开一半的目录');
  } finally { await srv.close(); }
});

test('上次被强杀留下的临时目录：下次下载时顺手清掉', async () => {
  const c = component(), srv = await serve(c.served), a = assistant();
  const stale = path.join(a.dir, '.hub-materials2-stale'); fs.mkdirSync(stale, { recursive: true }); fs.writeFileSync(path.join(stale, 'component.zip'), 'x');
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} } });
  try { await m2.install(); } finally { await srv.close(); }
  assert.ok(!fs.existsSync(stale));
});

test('装好立刻可见：按 ppt-library 的接线装第二期后，不强制刷新的素材清单、做页按名字取素材都能马上拿到', async () => {
  const c = component(), srv = await serve(c.served), a = assistant();
  const settings = { ppt: {} };
  const lib = { a: { ...a, setSettings: () => {} }, config: () => settings.ppt, previewScene: async () => ({}) };
  const mats = new PptMaterials(lib, { builtinIcons: false, pptEnv: { PPTX_FINDER_DATA_DIR: path.join(a.dir, 'none') } });
  lib.materials = mats;
  // 与 ppt-library.js 同样的接线：装好后清掉素材列表缓存
  lib.materials2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} }, onInstalled: () => { mats.cache = null; } });
  const { PptMake } = require('../core/company-assistant/ppt-make');
  const make = new PptMake(lib);
  try {
    assert.equal(mats.list().total, 0, '装前查过一次（缓存里是空的）');
    await lib.materials2.install();
    assert.equal(mats.list().total, 3, '不传 force 也马上看得到');
    assert.ok(make.material('灰框缺口标题卡'), '做页按名字取得到第二期素材');
  } finally { await srv.close(); }
});

test('ppt-library 的接线：第二期装好后会清掉素材列表缓存', () => {
  const src = fs.readFileSync(path.join(__dirname, '../core/company-assistant/ppt-library.js'), 'utf8');
  assert.match(src, /PptMaterialsPack2\)\(assistant, \{[^\n]*onInstalled: \(\) => \{ this\.materials\.cache = null; \}/);
});

test('两期备注里 id 相同也不冲突：内部编号按文件和页码生成，名字不同的都保留', async () => {
  const a = assistant(), wd = a.dir;
  fs.mkdirSync(path.join(wd, 'ppt-team-materials'), { recursive: true });
  fs.writeFileSync(path.join(wd, 'ppt-team-materials', 'team-materials.pptx'), pptxBuffer([{ id: 'm0000000000000a', name: '第一期同号素材', category: '箭头与流程' }]));
  fs.writeFileSync(path.join(wd, 'ppt-team-materials', 'installed.json'), JSON.stringify({ version: '1.2.0', items: 1 }));
  const c = component(), srv = await serve(c.served);
  const m2 = new Pack2.PptMaterialsPack2(a, { openx: false, urls: [srv.url], bus: { emit() {} } });
  const lib = library(a, m2), mats = new PptMaterials(lib, { pptEnv: { PPTX_FINDER_DATA_DIR: path.join(wd, 'none') } });
  try {
    await m2.install();
    const items = mats.list({ force: true }).items;
    const names = items.map(i => i.name);
    assert.ok(names.includes('第一期同号素材') && names.includes('红底燕尾栏间箭头'));
    assert.equal(new Set(items.map(i => i.id)).size, items.length, '内部编号互不相同');
  } finally { await srv.close(); }
});

// ---- 7. 复审返工：下载前核对和统一取件同一口径；重试时绕过 8214 索引的旧缓存
const relWith = (v, patchRel = {}, patchZip = {}) => ({ ...rel2For(v), ...patchRel, binaryPackages: [{ id: 3, originalFileName: 'component.zip', url: `${FILE}m2.zip`, ...patchZip }] });
for (const [label, rel] of [
  ['附件地址为空', relWith('1.0.0', {}, { url: '' })],
  ['附件地址不是内源域名', relWith('1.0.0', {}, { url: 'https://example.com/component.zip' })],
  ['附件地址是 http', relWith('1.0.0', {}, { url: `${FILE}m2.zip`.replace('https:', 'http:') })],
  ['版本名只差大小写', relWith('1.0.0', { version: 'PPT-Doctor-Materials2-1.0.0' })],
]) {
  test(`8214 索引里这一版${label}：下载前就停、给原因，不走老接口，主程序探测照常`, async () => {
    openx._reset({ localVersion: '5.6.330' });
    try {
      const { m2, urls } = await installViaOpenx({ releases: [rel, rel1] });
      await assert.rejects(m2.install(), /第二期素材库下载失败：公司内源上暂时没有「第二期素材库 v1\.0\.0」/);
      assert.ok(!urls.some(u => u.startsWith(openx.DEFAULT_API)), '没有走内源老接口');
      assert.ok(!urls.includes(`${FILE}m2.zip`), '没有开始下载');
      const p = await probeHub([]);
      assert.deepEqual([p.status, p.version], ['ok', '5.6.335'], '主程序探测不受影响');
    } finally { openx._reset(); }
  });
}

test('核对口径和统一取件一致：「<版本名> 后缀」、分片 .000、版本名前带 v 都算命中', () => {
  const pages = recs => ({ records: recs.map(r => ({ id: r.id, version: r.version })), details: new Map(recs.map(r => [String(r.id), r.binaryPackages])) });
  assert.equal(Pack2.hitOnPages(pages([relWith('1.0.0', { version: 'ppt-doctor-materials2-1.0.0 重发' })]), '1.0.0'), true);
  assert.equal(Pack2.hitOnPages(pages([relWith('1.0.0', {}, { originalFileName: 'component.zip.000' })]), '1.0.0'), true);
  assert.equal(Pack2.hitOnPages(pages([relWith('1.0.0', {}, { originalFileName: 'COMPONENT.ZIP' })]), '1.0.0'), true);
  assert.equal(Pack2.hitOnPages(pages([relWith('1.0.0', { version: 'ppt-doctor-materials2-1.0.01' })]), '1.0.0'), false);
  assert.equal(Pack2.hitOnPages(pages([rel1]), '1.0.0'), false);
});

test('8214 索引 10 分钟缓存里还没有这一版：用户点下载/重试时绕过缓存重读一次，读到就装好；主程序那份不碰', async () => {
  openx._reset({ localVersion: '5.6.330' });
  const c = component();
  let now = [rel1];   // 索引一开始没有第二期
  try {
    const { m2, urls } = await installViaOpenx({ releases: () => now, c });
    // 先让 8214 的旧索引进缓存（例如几分钟前点过一次下载）
    await openx.loadPages({ fetchImpl: fakeOpenx(() => now, {}, []), projectId: 8214, env: { AI_HUB_OPENX: '1' } });
    now = [rel2For('1.0.0'), rel1];   // 组件上了内源、索引已刷新
    const r = await m2.install();
    assert.equal(r.count, 3, '没等 10 分钟就装上了');
    assert.ok(urls.some(u => u.startsWith(PAGES_8214 + '?_=')), '绕过缓存重读了 8214 索引');
    assert.ok(!urls.some(u => u.startsWith(openx.DEFAULT_API)), '没有走内源老接口');
    const p = await probeHub([]);
    assert.deepEqual([p.status, p.version], ['ok', '5.6.335'], '主程序探测不受影响');
  } finally { openx._reset(); }
});

test('索引里真没有这一版：重读后仍没有，照样停下给原因（不会因为重读而放行）', async () => {
  openx._reset({ localVersion: '5.6.330' });
  try {
    const { m2, urls } = await installViaOpenx({ releases: [rel1] });
    await assert.rejects(m2.install(), /公司内源上暂时没有「第二期素材库 v1\.0\.0」/);
    assert.equal(urls.filter(u => u.split('?')[0] === PAGES_8214).length, 2, '原地址一次 + 绕过缓存一次');
    assert.ok(!urls.some(u => u.startsWith(openx.DEFAULT_API)));
  } finally { openx._reset(); }
});
