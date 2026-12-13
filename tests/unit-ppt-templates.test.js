'use strict';
// PPT 模板库（2026-12-12）：清单校验、逐文件核验失败不换上、路径穿越拒绝、内源失败就停；做页能取库里模板；挑模板解析。
// 下载走本机 http 服务（内源不生效的测试情形），解压用真实的解压脚本。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), crypto = require('node:crypto');
const T = require('../core/company-assistant/ppt-templates');
const { build } = require('../scripts/build-ppt-templates');
const { PptMake } = require('../core/company-assistant/ppt-make');
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-tpl-'));
// 两个通用占位模板（单页 pptx 用做页引擎现生成，预览图用最小 PNG 头）。
function sourceDir() {
  const dir = tmp();
  for (const d of ['specs', 'templates', 'cards', 'previews']) fs.mkdirSync(path.join(dir, d));
  const engine = require('../core/company-assistant/ppt-make-engine');
  const png = Buffer.alloc(33); png.writeUInt32BE(0x89504e47, 0); png.write('IHDR', 12, 'latin1'); png.writeUInt32BE(1280, 16); png.writeUInt32BE(720, 20);
  const templates = [
    { id: 'X01', name: '要点页：三张卡', category: '通用', when_to_use: '一个主题拆成三个并列要点', when_to_switch: '要点超过四个时换别的', argument_chain: '总述 → 三要点 → 结论', keywords: ['要点'] },
    { id: 'X02', name: '对比页：现状到目标', category: '原理与方案', when_to_use: '新旧做法逐条对比', when_to_switch: '', argument_chain: '现状 → 目标', keywords: ['对比'] },
  ];
  for (const t of templates) {
    const spec = { title: `${t.name}示例标题`, col: [{ type: 'text', items: ['一句话写要点'] }, { type: 'bar', t: '结论一句话' }] };
    fs.writeFileSync(path.join(dir, 'specs', t.id + '.json'), JSON.stringify(spec));
    fs.writeFileSync(path.join(dir, 'templates', t.id + '.pptx'), engine.build([spec], { materials: () => null, allowedImageDirs: [] }).buffer || engine.zip([{ name: 'a.xml', data: '<a/>' }]));
    fs.writeFileSync(path.join(dir, 'cards', t.id + '.json'), JSON.stringify({ id: t.id, name: t.name }));
    fs.writeFileSync(path.join(dir, 'previews', t.id + '.png'), png);
  }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ name: '测试库', version: '0.1.0', templates }));
  return dir;
}
// 本机文件服务：/component.json 与 /component.zip，可随时换内容。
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
const pack = (src, version = '1.0.0') => { const { manifest, archive } = build({ src, version }); return { manifest, archive, files: { 'component.json': Buffer.from(JSON.stringify(manifest)), 'component.zip': archive } }; };

test('清单校验：种类、版本、哈希、index.json、路径穿越、要求更高的 Hub 都拒绝', () => {
  const { manifest } = pack(sourceDir());
  assert.equal(T.validManifest(manifest).version, '1.0.0');
  const bad = patch => () => T.validManifest({ ...manifest, ...patch });
  assert.throws(bad({ kind: 'materials' }), /格式不对/);
  assert.throws(bad({ version: '1.0' }), /格式不对/);
  assert.throws(bad({ archive: { ...manifest.archive, hash: 'abc' } }), /完整包校验值/);
  assert.throws(bad({ files: {} }), /没有文件列表/);
  const { 'index.json': _drop, ...noIndex } = manifest.files;
  assert.throws(bad({ files: noIndex }), /index\.json/);
  for (const evil of ['../evil.json', 'specs/../../x.json', 'C:/x.json', '/abs.json', 'specs\\x.json', '.hidden', 'specs/.x', 'a//b']) {
    assert.throws(bad({ files: { ...manifest.files, [evil]: { hash: 'a'.repeat(64) } } }), /非法路径/, evil);
  }
  assert.throws(() => T.validManifest({ ...manifest, minHub: '99.0.0' }, { appVersion: '5.6.321' }), /需要 Hub 99\.0\.0/);
  assert.equal(T.validManifest({ ...manifest, minHub: '5.6.300' }, { appVersion: '5.6.321' }).version, '1.0.0');
});

test('随程序带的清单快照本身能通过校验，附件名带组件名和版本', () => {
  const m = T.bundledManifest();
  assert.equal(m.kind, 'ppt-templates');
  assert.ok(m.files['index.json'] && Object.keys(m.files).some(f => f.startsWith('specs/')), '包里带做页引擎的页面说明');
  assert.equal(T.openxFile(m.version), `hubh-ppt-templates-${m.version}.zip`);
  assert.equal(T.releaseOf(m.version), `ppt-templates-${m.version}`);
});

test('一键下载：下载 → 逐文件核验 → 换上；做页列表并入库模板，ppt_make_skeleton 取得到；没装时只有内置骨架', async () => {
  const src = sourceDir(), p = pack(src), srv = await serve(p.files), a = assistant();
  const events = [];
  const tpl = new T.PptTemplates(a, { openx: false, urls: [srv.url], bus: { emit: (_k, e) => events.push(e.phase) } });
  const make = new PptMake({ a, templates: tpl, deps: {} });
  try {
    const builtIn = make.listSkeletons();
    assert.ok(builtIn.length >= 20 && builtIn.every(s => !s.library), '没装库时目录只含内置骨架');
    assert.equal(tpl.status().installed, null);
    const r = await tpl.install();
    assert.deepEqual([r.version, r.count], ['1.0.0', 2]);
    assert.ok(events.includes('downloading') && events.includes('verifying') && events.at(-1) === 'done', events.join(','));
    const st = tpl.status();
    assert.deepEqual(st.installed, { version: '1.0.0', count: 2 });
    const all = make.listSkeletons();
    assert.equal(all.length, builtIn.length + 2, '库模板排在内置骨架后面');
    assert.deepEqual(all.slice(0, builtIn.length).map(s => s.id), builtIn.map(s => s.id), '内置骨架顺序不变');
    const lib = all.filter(s => s.library);
    assert.deepEqual(lib.map(s => s.id), ['X01', 'X02']);
    assert.ok(fs.existsSync(lib[0].preview));
    const guide = make.skeletonGuide('X02');
    assert.equal(guide.name, '对比页：现状到目标'); assert.equal(guide.spec.title, '对比页：现状到目标示例标题');
    // 自动出 3 版的目录也只给精简三列。
    assert.match(T.catalogLines(all).join('\n'), /X01｜要点页：三张卡｜一个主题拆成三个并列要点/);
    assert.ok(!fs.readdirSync(a.dir).some(n => n.startsWith('.hub-templates-')), '临时目录已清掉');
  } finally { await srv.close(); }
});

test('逐文件核验失败：整批拒绝，已装的旧库原样保留', async () => {
  const src = sourceDir(), v1 = pack(src, '1.0.0'), srv = await serve(v1.files), a = assistant();
  const tpl = new T.PptTemplates(a, { openx: false, urls: [srv.url], bus: { emit() {} } });
  try {
    await tpl.install();
    // v2：包里某个文件内容与清单不符（清单逐文件哈希被改，整包哈希照实）。
    fs.writeFileSync(path.join(src, 'specs', 'X01.json'), JSON.stringify({ title: '改过的', col: [] }));
    const v2 = pack(src, '1.1.0');
    v2.manifest.files['specs/X01.json'].hash = 'f'.repeat(64);
    srv.files['component.json'] = Buffer.from(JSON.stringify(v2.manifest)); srv.files['component.zip'] = v2.archive;
    await assert.rejects(tpl.install(), /模板库文件校验失败：specs\/x01\.json/);
    assert.equal(tpl.status().installed.version, '1.0.0', '旧库还在');
    assert.equal(tpl.status().progress.phase, 'error');
    // 包里多出清单之外的文件也拒绝。
    const v3 = pack(src, '1.2.0');
    delete v3.manifest.files['cards/X02.json'];
    srv.files['component.json'] = Buffer.from(JSON.stringify(v3.manifest)); srv.files['component.zip'] = v3.archive;
    await assert.rejects(tpl.install(), /清单之外的文件：cards\/x02\.json/);
    assert.equal(tpl.status().installed.version, '1.0.0');
    // 整包哈希对不上（被改写）：下载器就拒绝。
    const v4 = pack(src, '1.3.0');
    v4.manifest.archive.hash = '0'.repeat(64);
    srv.files['component.json'] = Buffer.from(JSON.stringify(v4.manifest)); srv.files['component.zip'] = v4.archive;
    await assert.rejects(tpl.install(), /模板库下载失败/);
    assert.equal(tpl.status().installed.version, '1.0.0');
  } finally { await srv.close(); }
});

test('内源生效时只用程序自带快照、只从内源下；内源失败就停，给出原因，不换别的源', async () => {
  const a = assistant(), calls = [];
  let fetched = 0;
  const tpl = new T.PptTemplates(a, {
    env: { AI_HUB_OPENX: '1' }, urls: ['http://127.0.0.1:9/'], bus: { emit() {} },
    fetchImpl: async () => { fetched++; throw new Error('不该联网读清单'); },
    openx: { prewarm: false },
    download: async args => { calls.push(args); return { ok: false, attempts: [{ id: 'openx', name: '公司内源', reason: '连不上公司内源，请确认电脑连着公司网络（公司内网或 VPN）后重试' }] }; },
  });
  // prewarm 会真去探测内源：测试里换成空函数。
  const openx = require('../core/app-update/openx-source'), prewarm = openx.prewarm;
  openx.prewarm = () => {};
  try {
    await assert.rejects(tpl.install(), /模板库下载失败：.*公司网络/);
  } finally { openx.prewarm = prewarm; }
  assert.equal(fetched, 0, '没有联网读清单');
  assert.equal(calls.length, 1, '只试了一次统一取件');
  const snap = T.bundledManifest();
  assert.equal(calls[0].openx.release, `ppt-templates-${snap.version}`);
  assert.deepEqual(calls[0].expect, { file: `hubh-ppt-templates-${snap.version}.zip`, bytes: snap.archive.size, sha256: snap.archive.hash });
  assert.equal(tpl.status().installed, null);
  assert.equal(tpl.status().progress.phase, 'error');
});

test('内源生效但程序没带快照：直接说升级 Hub，不去别处读', async () => {
  const tpl = new T.PptTemplates(assistant(), { env: { AI_HUB_OPENX: '1' }, snapshotFile: path.join(tmp(), 'none.json'), bus: { emit() {} }, download: async () => assert.fail('不该下载') });
  const openx = require('../core/app-update/openx-source'), prewarm = openx.prewarm;
  openx.prewarm = () => {};
  try { await assert.rejects(tpl.install(), /还没带上模板库，升级 Hub 后再试/); } finally { openx.prewarm = prewarm; }
});

test('读库：坏的单条跳过，没有 installed.json 不算装好', () => {
  const dir = sourceDir();
  assert.equal(T.readLibrary(dir), null);
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'specs', 'X02.json'), '{坏的');
  const lib = T.readLibrary(dir);
  assert.deepEqual(lib.items.map(s => s.id), ['X01']);
  assert.equal(lib.items[0].fit, '一个主题拆成三个并列要点');
});

test('挑模板解析：容忍代码块包裹，去掉目录外编号与重复，最多 3 个；一个都不对才算失败', () => {
  const ids = ['R03', 'R05', 'U01', 'U04'];
  const r = T.parsePick('好的\n```json\n{"picks":[{"id":"R05","why":"有痛点排序"},{"id":"Z99","why":"x"},{"id":"R05","why":"重复"},{"id":"U04","why":"四宫格"},{"id":"R03","why":"a"},{"id":"U01","why":"b"}],"exact":false,"note":"没有正好对口的"}\n```', ids);
  assert.deepEqual(r.picks.map(p => p.id), ['R05', 'U04', 'R03']);
  assert.equal(r.exact, false); assert.equal(r.note, '没有正好对口的');
  assert.throws(() => T.parsePick('{"picks":[{"id":"Z99"}]}', ids), /都没有/);
  assert.throws(() => T.parsePick('我觉得 R03 最好', ids), /没按格式/);
  const prompt = T.pickPrompt([{ id: 'R03', name: '问题页', fit: '讲目标与难关' }], '帮我做一页');
  assert.match(prompt, /R03｜问题页｜讲目标与难关/); assert.match(prompt, /「帮我做一页」/);
  assert.ok(!prompt.includes(T.SAME_LAYOUT_HINT), '目录里没有库模板时不加同款提示');
});

test('帮我挑模板：只发精简目录走一次模型接口；失败给人话并提示重试', async () => {
  const tpl = new T.PptTemplates(assistant(), { bus: { emit() {} } });
  const list = [{ id: 'three-cards', name: '三要点页', fit: '三个并列要点', category: '方案与原理', spec: { big: 'x'.repeat(5000) } },
    { id: 'R05', name: '原因分析页', fit: '痛点排序', category: '问题与价值', library: true, preview: 'C:/p/R05.png', spec: {} }];
  let sent = null;
  const rt = { runInterface: async o => { sent = o; return { ok: true, model: 'fast-model', text: '{"picks":[{"id":"R05","why":"讲清主要矛盾"},{"id":"three-cards","why":"并列要点"}],"exact":true,"note":""}' }; } };
  const r = await tpl.pick({ brief: '故障主要来自配置变更', list, runtime: rt });
  assert.equal(sent.feature, 'pptMake'); assert.equal(sent.thinking, false);
  assert.ok(!sent.messages[0].content.includes('xxxxx'), '不把页面说明发给模型');
  assert.deepEqual(r.picks.map(p => [p.id, p.library, p.preview]), [['R05', true, 'C:/p/R05.png'], ['three-cards', false, '']]);
  assert.equal(r.model, 'fast-model');
  await assert.rejects(tpl.pick({ brief: '', list, runtime: rt }), /先在「这页要讲什么」里写一句话/);
  await assert.rejects(tpl.pick({ brief: 'x', list, runtime: { runInterface: async () => ({ ok: false, failure: { kind: 'timeout', message: '等了 45 秒没回' } }) } }), /没答上（等了 45 秒没回）.*重试/);
  await assert.rejects(tpl.pick({ brief: 'x', list, runtime: { runInterface: async () => ({ ok: true, text: '不知道' }) } }), /回答没法用.*重试/);
  await assert.rejects(tpl.pick({ brief: 'x', list, runtime: null }), /接口还没接上/);
});

// ---- 返工 r2（审查 P4）
test('r2 清单：大小写重复路径、files 是数组、哈希不是字符串、minHub 写歪，都拒绝', () => {
  const { manifest } = pack(sourceDir());
  const h = manifest.files['index.json'].hash;
  assert.throws(() => T.validManifest({ ...manifest, files: { ...manifest.files, 'INDEX.JSON': { hash: h } } }), /重复路径：INDEX\.JSON/);
  assert.throws(() => T.validManifest({ ...manifest, files: { ...manifest.files, 'SPECS/X01.json': { hash: h } } }), /重复路径/);
  const arr = Object.assign([{ hash: h }], { 'index.json': { hash: h } });
  assert.throws(() => T.validManifest({ ...manifest, files: arr }), /没有文件列表/);
  assert.throws(() => T.validManifest({ ...manifest, files: { ...manifest.files, 'specs/X01.json': { hash: [h] } } }), /非法哈希/);
  assert.throws(() => T.validManifest({ ...manifest, archive: { ...manifest.archive, hash: [manifest.archive.hash] } }), /完整包校验值/);
  for (const bad of ['v99.0.0', '5.8', 5]) assert.throws(() => T.validManifest({ ...manifest, minHub: bad }, { appVersion: '5.6.321' }), /最低 Hub 版本格式不对/, String(bad));
  assert.throws(() => build({ src: sourceDir(), version: '1.0.0', minHub: '5.8' }), /最低 Hub 版本格式不对|三段式/);
});

test('r2 换入新目录：被占用（EBUSY）时短暂重试，首次安装也能装上；取消则停下', async () => {
  const root = tmp(), staged = path.join(root, 'staged'), target = path.join(root, 'ppt-templates');
  fs.mkdirSync(staged); fs.writeFileSync(path.join(staged, 'a.txt'), 'x');
  const real = fs.renameSync; let busy = 3, waits = 0;
  fs.renameSync = (from, to) => { if (from === staged && busy > 0) { busy--; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } return real(from, to); };
  try { await T.swapIn(staged, target, { stepMs: 10, onWait: () => waits++ }); } finally { fs.renameSync = real; }
  assert.ok(fs.existsSync(path.join(target, 'a.txt'))); assert.equal(waits, 3);
  // 更新时一直被占用并取消：旧库回滚原样保留。
  const staged2 = path.join(root, 'staged2'); fs.mkdirSync(staged2); fs.writeFileSync(path.join(staged2, 'b.txt'), 'y');
  const ac = new AbortController();
  fs.renameSync = (from, to) => { if (from === staged2) { ac.abort(); throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } return real(from, to); };
  try { await assert.rejects(T.swapIn(staged2, target, { stepMs: 10, signal: ac.signal }), /已取消/); } finally { fs.renameSync = real; }
  assert.ok(fs.existsSync(path.join(target, 'a.txt')), '旧库回滚');
});

test('r2 安装记录版本号缺失或写坏：status/cancel 不抛错，提示重新下载', () => {
  const a = assistant(), dir = path.join(a.dir, 'ppt-templates'), src = sourceDir();
  fs.cpSync(src, dir, { recursive: true });
  for (const rec of [{}, { version: '不是版本' }]) {
    fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify(rec));
    const tpl = new T.PptTemplates(a, { bus: { emit() {} } });
    const st = tpl.status();
    assert.equal(st.broken, true); assert.equal(st.update, true); assert.match(st.note, /安装记录损坏.*重新下载/);
    assert.equal(st.installed.count, 2);
    assert.doesNotThrow(() => tpl.cancel());
  }
});

test('r2 同款提示只在目录里有库模板时加；没装库时「AI 出 3 版」目录与原来同格式', () => {
  const builtIn = [{ id: 'four-grid', name: '四宫格页', fit: '四个方面' }];
  assert.ok(!T.pickPrompt(builtIn, 'x').includes(T.SAME_LAYOUT_HINT));
  assert.ok(T.pickPrompt([...builtIn, { id: 'U04', name: '四宫格页', fit: '四个方面', library: true }], 'x').includes(T.SAME_LAYOUT_HINT));
  const prompts = [];
  const a = { ...assistant(), ask: q => { prompts.push(q); return { id: 'c' + prompts.length }; } };
  const make = new PptMake({ a, deps: {} });
  make.startAuto({ brief: '一句话', count: 3 });
  assert.match(prompts[0], /【骨架目录】编号｜名称｜适用｜论证链\n/);
  assert.ok(!prompts[0].includes(T.SAME_LAYOUT_HINT));
  const sk = make.listSkeletons()[0];
  assert.ok(prompts[0].includes(`${sk.id}｜${sk.name}｜${sk.fit}｜${sk.chain}`));
  const withLib = new PptMake({ a, templates: { list: () => [{ id: 'U04', name: '四宫格页', fit: '四个方面', chain: 'x', category: '通用', library: true, spec: {} }] }, deps: {} });
  withLib.startAuto({ brief: '一句话', count: 3 });
  assert.ok(prompts[1].includes(T.SAME_LAYOUT_HINT)); assert.match(prompts[1], /U04｜四宫格页｜四个方面/);
});

test('r2 挑模板整次总时限：模型一直不回也会到点落终态', async () => {
  const tpl = new T.PptTemplates(assistant(), { bus: { emit() {} }, pickTimeoutMs: 1000 });
  let seen = null;
  const rt = { runInterface: o => { seen = o.signal; return new Promise(() => {}); } };
  const t0 = Date.now();
  await assert.rejects(tpl.pick({ brief: 'x', list: [{ id: 'U04', name: 'a', fit: 'b' }], runtime: rt }), /等了 1 秒没回.*重试/);
  assert.ok(Date.now() - t0 < 3000); assert.equal(seen.aborted, true, '到点同时取消模型请求');
});
