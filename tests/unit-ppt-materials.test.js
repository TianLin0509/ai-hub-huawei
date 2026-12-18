'use strict';
// PPT 页「素材」Tab（2026-11-10）：读 PPT Doctor 素材库与团队素材包、筛选分页数据、插入调用、AI 查素材工具，以及素材预览要用到的形状细节。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');
const { PptMaterials, readPack, readDoctorLibrary, MARKER, TEAM_PACK_FILE } = require('../core/company-assistant/ppt-materials');
const { buildSlideScene } = require('../core/company-assistant/ppt-slide-preview');
const { sceneSvg, presetPoints } = require('../renderer/ppt-slide-svg');
const { TOOLSETS, toolsFor } = require('../core/company-assistant/mcp');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function writeZip(file, parts) {
  const locals = [], centrals = []; let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const raw = Buffer.from(text, 'utf8'), data = zlib.deflateRawSync(raw), nameBuf = Buffer.from(name), crc = crc32(raw);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, cd, end]));
}
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const rel = (id, type, target) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const rels = (...items) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
const para = text => `<a:p><a:r><a:t>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')}</a:t></a:r></a:p>`;
const notesXml = paras => `<?xml version="1.0"?><p:notes ${NS}><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:fld id="{1}" type="slidenum"><a:t>3</a:t></a:fld></a:p></p:txBody></p:sp><p:sp><p:txBody><a:bodyPr/>${paras.map(para).join('')}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
const SHAPES = {
  // 自定义形状：屋顶形轮廓 + 两色线性渐变（90°，上到下）
  cust: '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Roof"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1270000" y="1270000"/><a:ext cx="2540000" cy="1270000"/></a:xfrm><a:custGeom><a:pathLst><a:path w="200" h="100"><a:moveTo><a:pt x="0" y="100"/></a:moveTo><a:lnTo><a:pt x="20" y="0"/></a:lnTo><a:lnTo><a:pt x="180" y="0"/></a:lnTo><a:cubicBezTo><a:pt x="190" y="0"/><a:pt x="200" y="50"/><a:pt x="200" y="100"/></a:cubicBezTo><a:close/></a:path></a:pathLst></a:custGeom><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="F2F2F2"/></a:gs><a:gs pos="100000"><a:srgbClr val="BFBFBF"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill></p:spPr></p:sp>',
  hex: '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Hex"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm flipH="1"><a:off x="5080000" y="1270000"/><a:ext cx="1270000" cy="1270000"/></a:xfrm><a:prstGeom prst="hexagon"><a:avLst><a:gd name="adj" fmla="val 30000"/><a:gd name="vf" fmla="val 115470"/></a:avLst></a:prstGeom><a:solidFill><a:srgbClr val="C7000B"/></a:solidFill></p:spPr></p:sp>',
  formula: '<p:sp><p:nvSpPr><p:cNvPr id="4" name="F"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="635000" cy="635000"/></a:xfrm><a:custGeom><a:pathLst><a:path w="10" h="10"><a:moveTo><a:pt x="l" y="t"/></a:moveTo><a:lnTo><a:pt x="10" y="10"/></a:lnTo></a:path></a:pathLst></a:custGeom><a:solidFill><a:srgbClr val="333333"/></a:solidFill></p:spPr></p:sp>',
};
function makePack(file, slides) {
  const parts = {
    'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation ${NS}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels(...slides.map((_, i) => rel(`rId${i + 2}`, 'slide', `slides/slide${i + 1}.xml`))),
  };
  slides.forEach((s, i) => {
    parts[`ppt/slides/slide${i + 1}.xml`] = `<?xml version="1.0"?><p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${s.shapes || ''}</p:spTree></p:cSld></p:sld>`;
    if (s.notes) {
      parts[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = rels(rel('rId9', 'notesSlide', `../notesSlides/notesSlide${i + 1}.xml`));
      parts[`ppt/notesSlides/notesSlide${i + 1}.xml`] = notesXml(s.notes);
    }
  });
  writeZip(file, parts);
}
const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-materials-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const meta = obj => [MARKER, JSON.stringify(obj)];

test('素材包：按备注标记逐页取名称与分类；页码占位符在前也认；没标记、JSON 坏的页不算素材', t => {
  const dir = tmp(t), file = path.join(dir, '20261110-团队素材包.pptx');
  makePack(file, [
    { shapes: SHAPES.cust, notes: meta({ id: 'a1', name: '灰渐变屋顶栏头', category: '栏头与标题条' }) },
    { shapes: SHAPES.hex, notes: ['普通备注，不是素材'] },
    { shapes: SHAPES.hex, notes: [MARKER, '{坏的 JSON'] },
    { shapes: SHAPES.hex, notes: meta({ id: 'a4', name: '红色六边形' }) },
  ]);
  const items = readPack(file);
  assert.deepEqual(items.map(i => [i.name, i.category, i.page, i.source]), [['灰渐变屋顶栏头', '栏头与标题条', 1, 'pack'], ['红色六边形', '未分类', 4, 'pack']]);
  assert.ok(items.every(i => i.pptx === path.resolve(file) && /^p:[0-9a-f]{16}:\d+$/.test(i.id)));
});

test('Doctor 素材库：读 item.json；回收站、缺 material.pptx、坏 JSON 跳过；有 preview.png 就带上', t => {
  const dir = tmp(t);
  const put = (name, item, files = ['material.pptx']) => { const d = path.join(dir, name); fs.mkdirSync(d, { recursive: true }); if (item) fs.writeFileSync(path.join(d, 'item.json'), typeof item === 'string' ? item : JSON.stringify(item)); for (const f of files) fs.writeFileSync(path.join(d, f), 'x'); };
  put('aaa', { id: 'aaa', name: '蓝色胶囊', category: '编号·标签·胶囊', created: 5 }, ['material.pptx', 'preview.png']);
  put('bbb', { id: 'bbb', name: '没有文件' }, []);
  put('ccc', '{坏');
  put('.trash', { id: 'zzz', name: '已删除' });
  const items = readDoctorLibrary(dir);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'd:aaa');
  assert.equal(items[0].preview, path.join(dir, 'aaa', 'preview.png'));
  assert.deepEqual(readDoctorLibrary(path.join(dir, '不存在')), []);
});

function fixture(t, { doctor = [], packs = [] } = {}) {
  const dir = tmp(t), lib = path.join(dir, 'materials'), settings = { ppt: {} }, calls = [];
  for (const m of doctor) { const d = path.join(lib, m.id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'item.json'), JSON.stringify(m)); fs.writeFileSync(path.join(d, 'material.pptx'), 'x'); }
  const library = { config: () => settings.ppt, a: { dir: path.join(dir, 'assistant'), setSettings: patch => { settings.ppt = { ...settings.ppt, ...patch.ppt }; } }, previewScene: async (file, page) => ({ w: 960, h: 540, items: [], file, page }) };
  const materials = new PptMaterials(library, { builtinIcons: false, pptEnv: { PPTX_FINDER_DATA_DIR: dir }, pptMaterialTransfer: async (file, page, mode) => { calls.push({ file, page, mode }); return { ok: true, mode, target: '目标.pptx', page: 3, count: 1 }; } });
  const packFiles = packs.map((slides, i) => { const f = path.join(dir, `pack${i}.pptx`); makePack(f, slides); return f; });
  return { dir, lib, settings, materials, calls, packFiles };
}

test('素材库合并：Doctor 优先、素材包补齐（同分类同名去重）；分类计数；按名称和分类筛；分页偏移', async t => {
  const f = fixture(t, {
    doctor: [{ id: 'd1', name: '灰渐变屋顶栏头', category: '栏头与标题条' }, { id: 'd2', name: '红色箭头', category: '箭头与流程' }],
    packs: [[
      { shapes: SHAPES.cust, notes: meta({ name: '灰渐变屋顶栏头', category: '栏头与标题条' }) },
      { shapes: SHAPES.hex, notes: meta({ name: '蓝色光带', category: '光带·托板·展台' }) },
      { shapes: SHAPES.hex, notes: meta({ name: '三段箭头', category: '箭头与流程' }) },
    ]],
  });
  assert.equal(f.materials.list().library.total, 2, '没打开素材包时只有 Doctor 素材');
  const added = f.materials.addPack(f.packFiles[0]);
  assert.equal(added.added, 3);
  assert.deepEqual(f.settings.ppt.materialPacks, [path.resolve(f.packFiles[0])], '打开过的素材包记进设置，下次启动还在');
  const all = f.materials.list();
  assert.equal(all.total, 4, '重复的屋顶栏头只留 Doctor 那份');
  assert.deepEqual(all.categories.find(c => c.name === '箭头与流程'), { name: '箭头与流程', count: 2 });
  assert.equal(all.library.doctorCount, 2);
  assert.deepEqual(f.materials.list({ category: '箭头与流程' }).items.map(i => i.name).sort(), ['三段箭头', '红色箭头']);
  assert.deepEqual(f.materials.list({ query: '光带' }).items.map(i => i.name), ['蓝色光带'], '名称或分类里含词即命中');
  assert.deepEqual(f.materials.list({ query: '箭头 三段' }).items.map(i => i.name), ['三段箭头'], '多个词都要命中');
  assert.equal(f.materials.list({ offset: 3, limit: 2 }).items.length, 1);
  assert.throws(() => f.materials.addPack(path.join(f.dir, 'nope.pptx')), /团队素材包/);
  const plain = path.join(f.dir, 'plain.pptx'); makePack(plain, [{ shapes: SHAPES.hex, notes: ['普通备注'] }]);
  assert.throws(() => f.materials.addPack(plain), /不是团队素材包/);
});

test('插入与复制：只接受素材库里的编号，按素材文件和页码交给 PowerPoint；同时只处理一个', async t => {
  const f = fixture(t, { packs: [[{ shapes: SHAPES.hex, notes: meta({ name: 'A', category: 'X' }) }, { shapes: SHAPES.hex, notes: meta({ name: 'B', category: 'X' }) }]] });
  f.materials.addPack(f.packFiles[0]);
  const b = f.materials.list({ query: 'B' }).items[0];
  const r = await f.materials.transfer(b.id, 'insert');
  assert.equal(r.target, '目标.pptx');
  assert.deepEqual(f.calls, [{ file: path.resolve(f.packFiles[0]), page: 2, mode: 'insert' }]);
  await assert.rejects(f.materials.transfer('p:不存在:1', 'copy'), /不在素材库/);
  let release;
  f.materials.deps.pptMaterialTransfer = () => new Promise(resolve => { release = resolve; });
  const first = f.materials.transfer(b.id, 'copy');
  await assert.rejects(f.materials.transfer(b.id, 'copy'), /上一个素材还在处理/);
  release({ ok: true }); await first;
  const preview = await f.materials.preview(b.id);
  assert.deepEqual([preview.scene.file, preview.scene.page], [path.resolve(f.packFiles[0]), 2]);
});

test('AI 联动：PPT 素材助理的工具集里有 ppt_materials，只读', () => {
  assert.ok(TOOLSETS.ppt.includes('ppt_materials'));
  const tool = toolsFor('ppt').find(x => x.name === 'ppt_materials');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['category', 'limit', 'offset', 'query']);
  assert.ok(!TOOLSETS.desk.includes('ppt_materials'), '电脑助理不挂素材工具');
});

test('素材预览细节：自定义形状轮廓、渐变、预置六边形调整值与翻转；公式点读不出时退回矩形；fit 只框住形状', t => {
  const dir = tmp(t), file = path.join(dir, 'shapes.pptx');
  makePack(file, [{ shapes: SHAPES.cust + SHAPES.hex + SHAPES.formula, notes: meta({ name: 'x' }) }]);
  const scene = buildSlideScene(file, 1);
  const [roof, hex, formula] = scene.items;
  assert.equal(roof.path.length, 1);
  assert.match(roof.path[0].d, /^M0 100L20 0L180 0C190 0 200 50 200 100Z$/, '路径坐标按形状大小换成磅（200×100 磅）');
  assert.deepEqual(roof.grad, { stops: [[0, '#F2F2F2'], [1, '#BFBFBF']], ang: 90 });
  assert.equal(roof.fill, '#BFBFBF', '老渲染仍有中间色可用');
  assert.equal(hex.prst, 'hexagon');
  assert.deepEqual(hex.adj, [0.3, 1.1547]);
  assert.equal(hex.flipH, true);
  assert.equal(formula.path, undefined, '路径里有公式名时不硬画');
  const svg = sceneSvg(scene, { fit: true });
  assert.match(svg, /<linearGradient id="g[^"]+" x1="0.5" y1="0" x2="0.5" y2="1"><stop offset="0" stop-color="#F2F2F2"\/><stop offset="1" stop-color="#BFBFBF"\/>/);
  assert.match(svg, /<path d="M0 100L20 0L180 0C190 0 200 50 200 100Z" fill="url\(#g/);
  assert.match(svg, /translate\(100 0\) scale\(-1 1\)/, '水平翻转绕形状自身');
  const vb = svg.match(/viewBox="([^"]+)"/)[1].split(' ').map(Number);
  assert.ok(vb[2] < 700 && vb[3] < 300 && vb[0] < 0, 'fit 视口只框住形状并留边：' + vb.join(' '));
  assert.match(sceneSvg(scene), /viewBox="0 0 960 540"/, '不 fit 时仍是整页');
  assert.deepEqual(presetPoints('hexagon', 100, 100, [0.3]).map(p => p.map(Math.round)), [[30, 0], [70, 0], [100, 50], [70, 100], [30, 100], [0, 50]]);
  assert.deepEqual(presetPoints('downArrow', 50, 100, null).map(p => p.map(Math.round))[3], [25, 100], '下箭头尖在底边中点');
  assert.equal(presetPoints('cloud', 10, 10, null), null);
});

test('同一个素材包里同分类同名的两个变体都保留（只和 Doctor 素材去重）', t => {
  const f = fixture(t, { packs: [[{ shapes: SHAPES.hex, notes: meta({ name: '光带', category: '光带·托板·展台' }) }, { shapes: SHAPES.cust, notes: meta({ name: '光带', category: '光带·托板·展台' }) }]] });
  f.materials.addPack(f.packFiles[0]);
  assert.equal(f.materials.list({ query: '光带' }).total, 2);
});

test('fit 只框幻灯片自己的形状，母版装饰不把预览缩小', () => {
  const scene = { w: 960, h: 540, slideItems: 1, items: [{ t: 'box', x: 0, y: 500, w: 960, h: 40, fill: '#C7000B' }, { t: 'box', x: 400, y: 200, w: 100, h: 50, fill: '#3478F6' }] };
  const vb = sceneSvg(scene, { fit: true }).match(/viewBox="([^"]+)"/)[1].split(' ').map(Number);
  assert.ok(vb[2] < 200 && vb[1] > 150, vb.join(' '));
});

test('团队素材包一键下载：换源、两层校验、装好即出现；与手动打开的素材包并存；有新版时提示更新并可升级', async t => {
  const crypto = require('node:crypto'), sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
  const f = fixture(t, { packs: [[{ shapes: SHAPES.hex, notes: meta({ name: '我自己的卡片', category: '容器与卡片' }) }]] });
  const publish = (version, slides) => {
    const pptx = path.join(f.dir, `team-${version}.pptx`), zip = path.join(f.dir, `team-${version}.zip`);
    makePack(pptx, slides); writeZip(zip, { [TEAM_PACK_FILE]: fs.readFileSync(pptx) });
    const archive = fs.readFileSync(zip);
    return { archive, manifest: { version, kind: 'materials', files: { [TEAM_PACK_FILE]: { hash: sha(fs.readFileSync(pptx)) } }, archive: { name: 'component.zip', hash: sha(archive) } } };
  };
  let live = publish('1.0.0', [{ shapes: SHAPES.cust, notes: meta({ name: '灰渐变屋顶栏头', category: '栏头与标题条' }) }, { shapes: SHAPES.hex, notes: meta({ name: '蓝色光带', category: '光带·托板·展台' }) }]);
  let tamper = false;
  const asked = [];
  f.materials.deps.pptTeamPackUrls = ['https://bad.example/m/', 'https://good.example/m/'];
  f.materials.deps.pptDownloadFetch = async url => {
    asked.push(url);
    if (url.startsWith('https://bad.example/')) return new Response('<html>拦截页</html>', { status: 200 });
    if (url.endsWith('component.json')) return new Response(JSON.stringify(live.manifest));
    return new Response(tamper ? Buffer.concat([live.archive, Buffer.from('x')]) : live.archive);
  };
  assert.equal(f.materials.list().library.teamPack.installed, null);
  tamper = true;
  await assert.rejects(f.materials.installTeamPack(), /校验不一致/);
  assert.equal(f.materials.list({ force: true }).library.total, 0, '校验不过时什么都不落地');
  tamper = false;
  const r = await f.materials.installTeamPack();
  assert.deepEqual({ version: r.version, items: r.items }, { version: '1.0.0', items: 2 });
  assert.ok(asked.includes('https://bad.example/m/component.json') && asked.includes('https://good.example/m/component.zip'), '第一个源给拦截页时换下一个源');
  assert.deepEqual(fs.readdirSync(f.materials.teamPackDir()).sort(), ['installed.json', TEAM_PACK_FILE], '不留下载临时文件');
  f.materials.addPack(f.packFiles[0]);
  const all = f.materials.list();
  assert.equal(all.library.total, 3, '团队素材包 + 手动打开的素材包');
  assert.deepEqual(f.settings.ppt.materialPacks, [f.packFiles[0]], '设置里只记用户手动打开的素材包');
  assert.equal((await f.materials.checkTeamPack()).update, false);
  // 发布新版：重新查到后提示更新，升级后内容整体替换
  live = publish('1.1.0', [{ shapes: SHAPES.hex, notes: meta({ name: '新编号圆', category: '编号·标签·胶囊' }) }]);
  f.materials.latest = null;
  const check = await f.materials.checkTeamPack();
  assert.deepEqual({ installed: check.installed, latest: check.latest, update: check.update }, { installed: '1.0.0', latest: '1.1.0', update: true });
  await f.materials.installTeamPack();
  const after = f.materials.list();
  assert.deepEqual(after.items.map(i => i.name).sort(), ['我自己的卡片', '新编号圆']);
  assert.equal(after.library.teamPack.update, false);
});

test('团队素材包：GitHub 清单有效但包文件 404 时换到阿里云下包（2026-11-16 审查返工）', async t => {
  const crypto = require('node:crypto'), sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
  const f = fixture(t, { packs: [] });
  const pptx = path.join(f.dir, 'team-2.0.0.pptx'), zip = path.join(f.dir, 'team-2.0.0.zip');
  makePack(pptx, [{ shapes: SHAPES.hex, notes: meta({ name: '蓝色光带', category: '光带·托板·展台' }) }]);
  writeZip(zip, { [TEAM_PACK_FILE]: fs.readFileSync(pptx) });
  const archive = fs.readFileSync(zip);
  const manifest = { version: '2.0.0', kind: 'materials', files: { [TEAM_PACK_FILE]: { hash: sha(fs.readFileSync(pptx)) } }, archive: { name: 'component.zip', hash: sha(archive) } };
  const asked = [];
  f.materials.deps.openx = false;
  f.materials.deps.pptTeamPackUrls = ['https://github.example/m/', 'https://aliyun.example/m/'];
  f.materials.deps.pptDownloadFetch = async url => {
    asked.push(url);
    if (url.endsWith('component.json')) return new Response(JSON.stringify(manifest));
    if (url.startsWith('https://github.example/')) return new Response('nf', { status: 404 });
    return new Response(archive);
  };
  const r = await f.materials.installTeamPack();
  assert.deepEqual({ version: r.version, items: r.items }, { version: '2.0.0', items: 1 });
  assert.deepEqual(asked, ['https://github.example/m/component.json', 'https://github.example/m/component.zip', 'https://aliyun.example/m/component.zip']);
});

// ---- 第二期联动（2026-12-13）：备注读综合分；列表在收藏置顶之后按综合分稳定降序；ppt_materials 输出带 score 和 role
test('综合分：备注里的 score/grade/role/origin 读进来，写坏的字段不带', t => {
  const dir = tmp(t), file = path.join(dir, 'p.pptx');
  makePack(file, [
    { shapes: SHAPES.hex, notes: meta({ name: 'A', category: 'X', score: 88.46, grade: 'S', role: '栏间箭头', origin: '真实稿' }) },
    { shapes: SHAPES.hex, notes: meta({ name: 'B', category: 'X', score: '61.2', grade: 'Z' }) },
    { shapes: SHAPES.hex, notes: meta({ name: 'C', category: 'X', score: 130 }) },
    { shapes: SHAPES.hex, notes: meta({ name: 'D', category: 'X' }) },
  ]);
  const items = readPack(file);
  assert.deepEqual(items.map(i => [i.name, i.score, i.grade, i.role, i.origin]), [
    ['A', 88.5, 'S', '栏间箭头', '真实稿'], ['B', 61.2, undefined, undefined, undefined], ['C', undefined, undefined, undefined, undefined], ['D', undefined, undefined, undefined, undefined]]);
  assert.ok(!('score' in items[3]), '没有分数时不带 score 字段');
});

test('排序：收藏置顶之后按综合分稳定降序；同分保持原顺序；全无分数时顺序和改前逐条一致', t => {
  const plain = fixture(t, { doctor: [{ id: 'd1', name: '甲', category: 'X' }, { id: 'd2', name: '乙', category: 'Y' }],
    packs: [[{ shapes: SHAPES.hex, notes: meta({ name: '丙', category: 'X' }) }, { shapes: SHAPES.hex, notes: meta({ name: '丁', category: 'Z' }) }]] });
  plain.materials.addPack(plain.packFiles[0]);
  const before = plain.materials.load({ force: true }).items.map(i => i.name);
  assert.deepEqual(plain.materials.list().items.map(i => i.name), before, '全无分数：和 load() 的原顺序逐条一致');
  assert.deepEqual(before, ['甲', '乙', '丙', '丁']);

  const f = fixture(t, { doctor: [{ id: 'd1', name: '无分甲', category: 'X' }],
    packs: [[
      { shapes: SHAPES.hex, notes: meta({ name: '低分', category: 'X', score: 40 }) },
      { shapes: SHAPES.hex, notes: meta({ name: '同分一', category: 'X', score: 70 }) },
      { shapes: SHAPES.hex, notes: meta({ name: '无分乙', category: 'X' }) },
      { shapes: SHAPES.hex, notes: meta({ name: '高分', category: 'X', score: 95 }) },
      { shapes: SHAPES.hex, notes: meta({ name: '同分二', category: 'X', score: 70 }) },
    ]] });
  f.materials.addPack(f.packFiles[0]);
  assert.deepEqual(f.materials.list().items.map(i => i.name), ['高分', '同分一', '同分二', '低分', '无分甲', '无分乙']);
  // 收藏两个（一个低分、一个无分）：收藏组在最前，组内也按分数；其余照旧按分数
  const low = f.materials.list({ query: '低分' }).items[0].id, none = f.materials.list({ query: '无分乙' }).items[0].id;
  f.materials.toggleFavorite(none); f.materials.toggleFavorite(low);
  const fav = f.materials.list();
  assert.deepEqual(fav.items.map(i => [i.name, Boolean(i.favorite)]), [['低分', true], ['无分乙', true], ['高分', false], ['同分一', false], ['同分二', false], ['无分甲', false]]);
  // 分页切片在排序之后
  assert.deepEqual(f.materials.list({ offset: 2, limit: 2 }).items.map(i => i.name), ['高分', '同分一']);
});

test('ppt_materials 工具输出：每条带 score 和 role（有才带），note 说明已按综合分排序', async t => {
  const f = fixture(t, { packs: [[
    { shapes: SHAPES.hex, notes: meta({ name: '无分', category: 'X' }) },
    { shapes: SHAPES.hex, notes: meta({ name: '高分', category: 'X', score: 91.5, role: '流程箭头' }) },
  ]] });
  f.materials.addPack(f.packFiles[0]);
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const assistantStub = { dir: f.dir, now: Date.now, changed() {}, toolsetFor: () => 'ppt', state: () => ({}), ppt: { materials: f.materials, traceEvent() {} } };
  const tools = new HubTools(assistantStub);
  const r = await tools.invoke({ name: 'ppt_materials', arguments: {}, callerSessionId: 's1' });
  assert.deepEqual(r.items.map(i => [i.name, i.score, i.role]), [['高分', 91.5, '流程箭头'], ['无分', undefined, undefined]]);
  assert.ok(!('score' in r.items[1]) && !('role' in r.items[1]));
  assert.match(r.note, /已按综合分 score/);
  assert.match(r.note, /第二期素材可在素材页「管理来源」里选装/);
});

test('综合分字段类型校验：对象、数组、布尔、数字等非法类型按缺失处理，不写出脏字符串', t => {
  const dir = tmp(t), file = path.join(dir, 'p.pptx');
  makePack(file, [
    { shapes: SHAPES.hex, notes: meta({ name: 'A', category: 'X', score: { v: 1 }, grade: ['S'], role: { bad: 1 }, origin: [1, 2], aes: 'x', badge: 3 }) },
    { shapes: SHAPES.hex, notes: meta({ name: 'B', category: 'X', score: true, grade: true, role: true, origin: 99 }) },
    { shapes: SHAPES.hex, notes: meta({ name: 'C', category: 'X', score: NaN, grade: 'A', role: '编号标', origin: '原创补充' }) },
    { shapes: SHAPES.hex, notes: meta({ name: 'D', category: 'X', score: -1 }) },
  ]);
  const items = readPack(file);
  for (const i of items.slice(0, 2)) for (const k of ['score', 'grade', 'role', 'origin']) assert.ok(!(k in i), `${i.name} 不该带 ${k}`);
  assert.deepEqual([items[2].score, items[2].grade, items[2].role, items[2].origin], [undefined, 'A', '编号标', '原创补充']);
  assert.ok(!('score' in items[3]));
});

test('做页按名字取素材：有 60 条名字里带同一个词的高分素材时，精确名字的低分素材仍能取到', t => {
  const slides = [];
  for (let i = 0; i < 60; i++) slides.push({ shapes: SHAPES.hex, notes: meta({ name: `红色箭头${i}`, category: '箭头与流程', score: 90 }) });
  slides.push({ shapes: SHAPES.hex, notes: meta({ name: '箭头', category: '箭头与流程', score: 10 }) });
  const f = fixture(t, { packs: [slides] });
  f.materials.addPack(f.packFiles[0]);
  assert.equal(f.materials.list({ query: '箭头', limit: 50 }).items.some(i => i.name === '箭头'), false, '模糊筛选前 50 条里确实没有它');
  assert.equal(f.materials.findByName('箭头').name, '箭头');
  assert.equal(f.materials.findByName('不存在的素材'), null);
  const { PptMake } = require('../core/company-assistant/ppt-make');
  const make = new PptMake({ a: { dir: f.dir }, materials: f.materials, deps: {} });
  assert.ok(make.material('箭头'), '做页取得到');
});

test('内置现代图标（Lucide 开源）：开箱即用 160 条原生矢量、圆头线条预览、双语关键词检索、独立「现代图标」置顶与 OOXML 完整校验', async t => {
  const dir = tmp(t);
  const settings = { ppt: {} };
  const calls = [];
  const lib = {
    config: () => settings.ppt,
    a: { dir: path.join(dir, 'assistant'), setSettings: patch => { settings.ppt = { ...settings.ppt, ...patch.ppt }; } },
    previewScene: async (file, page) => buildSlideScene(file, page),
  };
  // 默认开启 builtinIcons，验证全新空库开箱即用
  const mats = new PptMaterials(lib, {
    pptEnv: { PPTX_FINDER_DATA_DIR: path.join(dir, 'no-doctor') },
    pptMaterialTransfer: async (file, page, mode) => { calls.push({ file, page, mode }); return { ok: true, mode, target: 'demo.pptx', page: 1, count: 1 }; },
  });

  const listed = mats.list({ limit: 500 });
  assert.equal(listed.total, 160, '默认内置 160 个 Lucide 现代矢量图标');
  assert.deepEqual(listed.categories, [{ name: '现代图标', count: 160 }]);
  assert.equal(listed.library.builtinIcons.source, 'Lucide');
  assert.equal(listed.library.builtinIcons.count, 160);
  assert.equal(listed.items[0].id, 'lucide:check');
  assert.equal(listed.items[0].name, '对勾');
  assert.equal(listed.items[0].mono, true);
  assert.equal(listed.items[0].removable, false);
  assert.equal(listed.items[0].source, 'builtin-lucide');
  assert.equal(listed.items[0].sourceLabel, '内置现代图标（Lucide 开源）');

  // 中英文双语关键词检索 & 做页按名取用
  assert.ok(mats.list({ query: 'trending' }).items.some(i => i.id === 'lucide:trending-up' && i.name === '趋势上升'));
  assert.ok(mats.list({ query: '增长' }).items.some(i => i.id === 'lucide:trending-up'));
  assert.ok(mats.list({ query: 'wifi' }).items.some(i => i.id === 'lucide:wifi'));
  assert.equal(mats.findByName('趋势上升')?.id, 'lucide:trending-up');

  // 收藏与改名基于稳定 lucide:* 编号持久化；只读图标禁止单条删除
  mats.toggleFavorite('lucide:trending-up');
  mats.renameItem('lucide:check', '通过打勾');
  const mats2 = new PptMaterials(lib, { pptEnv: { PPTX_FINDER_DATA_DIR: path.join(dir, 'no-doctor') } });
  const after = mats2.list({ limit: 10 });
  assert.equal(after.items[0].id, 'lucide:trending-up', '收藏的现代图标应置顶第一位');
  assert.equal(after.items.find(i => i.id === 'lucide:check')?.name, '通过打勾', '重命名应持久保留');
  assert.throws(() => mats2.deleteItem('lucide:check'), /不支持单个删除/);

  // 并入用户素材包时：默认左侧「现代图标」排首位，全部列表中用户素材排在内置图标前；自定义分类排序后按用户顺序
  const userPack = path.join(dir, 'user-pack.pptx');
  makePack(userPack, [{ shapes: SHAPES.hex, notes: meta({ name: '用户自制箭头', category: '箭头与流程' }) }]);
  mats.addPack(userPack);
  const merged = mats.list({ force: true, limit: 500 });
  assert.equal(merged.total, 161);
  assert.equal(merged.categories[0].name, '现代图标', '未自定义排序时「现代图标」置顶方便找到');
  assert.equal(merged.items.find(i => !i.favorite)?.name, '用户自制箭头', '用户导入素材在全部中排在内置图标前');
  mats.setCategoryOrder(['箭头与流程', '现代图标']);
  assert.equal(mats.list({ force: true }).categories[0].name, '箭头与流程', '用户手动排序优先');

  // packsInfo 暴露内置现代图标来源
  const pinfo = mats.packsInfo();
  assert.equal(pinfo.builtinIcons?.count, 160);

  // 真实插入调用指向缓存的真实磁盘 .pptx 与准确页码
  const tr = await mats.transfer('lucide:check', 'insert');
  assert.equal(tr.ok, true);
  assert.equal(calls.length, 1);
  assert.ok(fs.existsSync(calls[0].file) && /\.pptx$/i.test(calls[0].file));
  assert.equal(calls[0].page, 1);

  // 全量 160 页 OOXML 与圆头线条 SVG 预览校验（含微点路径 wifi / triangle-alert 与多弧齿轮 settings）
  const { openZip, readEntry } = require('../core/company-assistant/ppt-slide-preview');
  const z = openZip(calls[0].file);
  for (const part of ['ppt/notesMasters/notesMaster1.xml', 'ppt/presProps.xml', 'ppt/viewProps.xml', 'ppt/tableStyles.xml', 'docProps/core.xml', 'docProps/app.xml']) {
    assert.ok(readEntry(z, part), `内置图标包必须包含标准 Office 部件 ${part}`);
  }
  for (let p = 1; p <= 160; p++) {
    const sxml = readEntry(z, `ppt/slides/slide${p}.xml`).toString('utf8');
    assert.match(sxml, /<a:custGeom><a:avLst\/><a:gdLst\/><a:ahLst\/><a:cxnLst\/><a:rect l="l" t="t" r="r" b="b"\/><a:pathLst><a:path w="24000" h="24000" fill="none" stroke="1">/, `第 ${p} 页 custGeom 子元素顺序必须严格合规`);
    assert.match(sxml, /<a:noFill\/><a:ln w="50800" cap="rnd"><a:solidFill><a:srgbClr val="1F2329"\/><\/a:solidFill><a:round\/><\/a:ln>/);
    assert.doesNotMatch(sxml, /NaN|Infinity/);
  }
  for (const slug of ['lucide:check', 'lucide:triangle-alert', 'lucide:wifi', 'lucide:settings']) {
    const pv = await mats.preview(slug);
    assert.equal(pv.scene.items.length, 1);
    assert.equal(pv.scene.items[0].cap, 'round');
    assert.equal(pv.scene.items[0].join, 'round');
    const svg = sceneSvg(pv.scene, { fit: true, transparent: true });
    assert.match(svg, /stroke-linecap="round"/, `${slug} 预览 SVG 必须带圆头线端`);
    assert.match(svg, /stroke-linejoin="round"/, `${slug} 预览 SVG 必须带圆角折点`);
    assert.match(svg, /<path d="M/);
  }
});

test('PowerPoint 可打开素材：内置图标和单页兜底分别为备注母版、幻灯片母版分配主题部件', t => {
  const { openZip, readEntry } = require('../core/company-assistant/ppt-slide-preview');
  const { ensureLucidePackFile } = require('../core/company-assistant/ppt-lucide-pack');
  const { extractSingleSlideTempPack } = require('../core/company-assistant/ppt-material-extract');
  const dir = tmp(t), file = ensureLucidePackFile(dir);
  const first = fs.readFileSync(file);
  const icon = readPack(file).find(item => item.metaId === 'lucide:trending-up');
  assert.ok(icon);
  const single = extractSingleSlideTempPack(file, icon.page, dir);
  const issues = [];
  for (const [name, doc] of [['单页', single], ['内置', file]]) {
    const z = openZip(doc), xml = part => readEntry(z, part).toString('utf8');
    const targets = ['slideMaster', 'notesMaster'].map(type => {
      const rel = xml('ppt/' + type + 's/_rels/' + type + '1.xml.rels');
      const target = rel.match(/Type="[^"]+\/theme" Target="([^"]+)"/)[1];
      const theme = path.posix.join('ppt', type + 's', target);
      assert.ok(xml(theme).includes('<a:theme '), name);
      assert.ok(xml('[Content_Types].xml').includes('PartName="/' + theme + '" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"'), name);
      return theme;
    });
    if (targets[0] === targets[1]) issues.push(name);
  }
  assert.deepEqual(issues, [], '共享同一主题部件会让 PowerPoint 打开时报 E_FAIL');
  assert.deepEqual(fs.readFileSync(file), first, '拆单页不改源文件');
  assert.match(readEntry(openZip(single), 'ppt/slides/slide1.xml').toString('utf8'), /Lucide trending-up/);
});

test('PowerPoint 可打开素材：旧版自导入包首调即取对页，原包不变，新包仍走直传', async t => {
  const { openZip, readEntry } = require('../core/company-assistant/ppt-slide-preview');
  const { ensureLucidePackFile } = require('../core/company-assistant/ppt-lucide-pack');
  const f = fixture(t), filePath = ensureLucidePackFile(f.dir), exDir = path.join(f.dir, 'extracted');
  f.materials.deps.extractDir = () => exDir;
  const picks = readPack(filePath).filter(i => ['lucide:check', 'lucide:trending-up'].includes(i.metaId));
  const selections = picks.map((i, n) => ({ page: i.page, elementIndex: 0, name: '旧素材' + n }));
  const { file, added } = f.materials.importFromPptx({ filePath, selections });
  assert.equal(added, 2);
  const item = f.materials.list().items.find(i => f.materials.get(i.id).page === 2);
  const newest = openZip(file), original = readEntry(newest, 'ppt/slides/slide2.xml');
  assert.match(original.toString(), /Lucide trending-up/);
  await f.materials.transfer(item.id, 'insert');
  assert.deepEqual(f.calls, [{ file, page: 2, mode: 'insert' }]);

  // 还原旧版生成器的两处关系与部件声明。保留原文件名、索引、页码和备注。
  const parts = {};
  for (const { name } of newest.entries.values()) {
    if (name === 'ppt/theme/theme2.xml') continue;
    const data = readEntry(newest, name);
    if (name === '[Content_Types].xml') parts[name] = data.toString().replace(/<Override PartName="\/ppt\/theme\/theme2\.xml"[^>]*\/>/, '');
    else if (name === 'ppt/notesMasters/_rels/notesMaster1.xml.rels') parts[name] = data.toString().replace('theme2.xml', 'theme1.xml');
    else parts[name] = data;
  }
  writeZip(file, parts);
  const before = fs.readFileSync(file), calls = [];
  f.materials.deps.pptMaterialTransfer = async (doc, page, mode) => {
    calls.push({ doc, page, mode });
    const pack = openZip(doc);
    assert.ok(pack.entries.has('ppt/theme/theme2.xml'));
    assert.deepEqual(readEntry(pack, 'ppt/slides/slide1.xml'), original);
    return { ok: true };
  };
  assert.equal((await f.materials.transfer(item.id, 'copy')).ok, true);
  assert.equal(calls.length, 1, '避免让 PowerPoint 先打开已知不兼容的整包');
  assert.equal(calls[0].page, 1);
  assert.equal(calls[0].mode, 'copy');
  assert.notEqual(calls[0].doc, file);
  assert.equal(fs.existsSync(calls[0].doc), false);
  assert.deepEqual(fs.readFileSync(file), before);
  let failures = 0;
  f.materials.deps.pptMaterialTransfer = async () => { failures++; throw new Error('请先打开 PowerPoint'); };
  await assert.rejects(f.materials.transfer(item.id, 'insert'), /请先打开 PowerPoint/);
  assert.equal(failures, 1);
  assert.deepEqual(fs.readdirSync(path.join(exDir, '.single-tmp')), []);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('PowerPoint 复制无更新时不报成功、不粘贴旧内容；剪贴板正常时一次完成', { skip: process.platform !== 'win32' }, () => {
  // 真机复现：Office 16.0 的 Range.Copy() 正常返回，Windows 序号没变，Paste 报 0x80048240。
  // 保留真实分支与顺序，仅隔离 COM 对象和 Win32 取数，不启动桌面程序或访问系统剪贴板。
  const { buildTransferMaterialScript } = require('../core/company-assistant/ppt-materials');
  const { spawnSync } = require('node:child_process');
  const cases = [];
  for (const mode of ['copy', 'insert']) {
    const script = buildTransferMaterialScript(mode);
    const tail = script.slice(script.indexOf('if ($shapes.Count -lt 1)'))
      .replace(/^.*Add-Type .*HubPptClipboard.*$/gm, 'if($script:limited){throw "compile disabled"}')
      .replace(/^.*Add-Type -AssemblyName System.Windows.Forms.*$/gm, '')
      .replace(/^.*\$locked=.*Get-Process.+$/gm, '$locked=$script:locked')
      .replace(/\[System.Windows.Forms.Clipboard\]::GetDataObject\(\)/g, '$script:data')
      .replace(/exit 1/g, 'return');
    assert.match(tail, /\$shapes\.Range\(\)\.Copy\(\)/);
    assert.doesNotMatch(tail, /GetActiveObject|New-Object -Com|user32|Add-Type|System.Windows.Forms.Clipboard|Get-Process/);
    cases.push('function Test-' + mode + ' { try {' + '\n' + tail + '\n}');
  }
  const driver = [
    '$ErrorActionPreference="Stop"; [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)',
    'class HubPptClipboard {',
    '  static [uint32] $seq=12',
    '  static [uint32] GetClipboardSequenceNumber(){return [HubPptClipboard]::seq}',
    '  static [int] CountClipboardFormats(){return 4}',
    '}',
    '$src=$null; $target=@{Name="Test"}; $slide=@{SlideIndex=1}; $shapes=[pscustomobject]@{Count=1}',
    '$shapes | Add-Member ScriptMethod Range {return $this}',
    '$script:data=[pscustomobject]@{Names=@("PowerPoint 12.0 Slides","EnhancedMetafile")}',
    '$script:data | Add-Member ScriptMethod GetFormats {return $this.Names}',
    '$shapes | Add-Member ScriptMethod Copy {if($script:denied){throw [Runtime.InteropServices.COMException]::new("automation failed",-2147221040)};if($script:changed){[HubPptClipboard]::seq++}}',
    '$shapes | Add-Member ScriptMethod Paste {$script:pastes++;return $this}',
    '$slide.Shapes=$shapes',
    ...cases,
    'foreach ($script:changed in @($false,$true)) { $script:pastes=0; Test-copy; Test-insert; Write-Output $script:pastes }',
    '$script:denied=$true; Test-copy; $script:denied=$false',
    '$script:limited=$true; $script:locked=$false; $script:pastes=0; Test-copy; Test-insert; Write-Output $script:pastes',
    '$script:locked=$true; $script:pastes=0; Test-copy; Test-insert; Write-Output $script:pastes',
    '$script:locked=$false; $script:data.Names=@(); $script:pastes=0; Test-copy; Test-insert; Write-Output $script:pastes',
    '$script:data.Names=@("Text","UnicodeText","HTML Format"); $script:pastes=0; Test-copy; Test-insert; Write-Output $script:pastes',
  ].join('\n');
  const proc = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
    '-EncodedCommand', Buffer.from(driver, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(proc.status, 0, proc.stderr.slice(0, 240));
  const rows = proc.stdout.trim().split(/\r?\n/).map(s => JSON.parse(s));
  assert.equal(rows.length, 19);
  assert.deepEqual(rows.map(x => typeof x === 'number' ? x : x.ok), [
    false, false, 0, true, true, 1, false, true, true, 1, false, false, 0, false, false, 0, false, false, 0,
  ]);
  for (const r of rows.filter(x => x.ok === false)) assert.match(r.error, /剪贴板/);
});

test('PowerPoint 复制未写入剪贴板时给出操作提示，不重复打开素材包', async t => {
  const f = fixture(t, { packs: [[{ shapes: SHAPES.hex, notes: meta({ id: 'private-check', name: '紫色标记', category: '形状' }) }]] });
  f.materials.addPack(f.packFiles[0]);
  const calls = [];
  f.materials.deps.pptMaterialTransfer = async doc => { calls.push(doc); throw new Error('剪贴板没有收到素材。请先解锁桌面或关闭占用剪贴板的程序，再重试。'); };
  await assert.rejects(f.materials.transfer(f.materials.list().items[0].id, 'copy'), /剪贴板没有收到素材/);
  assert.deepEqual(calls, [f.packFiles[0]]);
  assert.equal(f.materials.busy, false);
});

test('内置现代图标许可证：ISC 与 Feather MIT 全文随程序附带，数据里的版本与声明一致', () => {
  const dir = path.join(__dirname, '../core/company-assistant');
  const lic = fs.readFileSync(path.join(dir, 'ppt-lucide-LICENSE.txt'), 'utf8');
  assert.match(lic, /ISC License/);
  assert.match(lic, /Lucide Icons and Contributors/);
  assert.match(lic, /The MIT License/);
  assert.match(lic, /Cole Bemis/);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'ppt-lucide-icons.json'), 'utf8'));
  assert.equal(data.source, 'Lucide');
  assert.match(data.license, /ISC/);
});

// 2026-12-17 快审补：内置图标不能挤占用户素材上限、不能挡住用户导入同名素材
function lucideFixture(t) {
  const dir = tmp(t), settings = { ppt: {} };
  const library = { config: () => settings.ppt, a: { dir: path.join(dir, 'assistant'), setSettings: patch => { settings.ppt = { ...settings.ppt, ...patch.ppt }; } }, previewScene: async () => ({ w: 960, h: 540, items: [] }) };
  return { dir, settings, materials: new PptMaterials(library, { pptEnv: { PPTX_FINDER_DATA_DIR: path.join(dir, 'no-doctor') } }) };
}

test('内置现代图标：用户素材满 2000 条时 160 个图标照样全在，来源计数与可见条数一致', t => {
  const f = lucideFixture(t), file = path.join(f.dir, '20261217-大素材包.pptx');
  makePack(file, Array.from({ length: 2000 }, (_, i) => ({ shapes: SHAPES.hex, notes: meta({ id: 'big' + i, name: '素材' + i, category: '大包' }) })));
  assert.equal(f.materials.addPack(file).added, 2000);
  const all = f.materials.list({ limit: 2200 });
  assert.equal(all.total, 2160);
  assert.deepEqual(all.categories.find(c => c.name === '现代图标'), { name: '现代图标', count: 160 });
  assert.equal(all.library.builtinIcons.count, 160);
  assert.equal(all.items.filter(i => i.source === 'builtin-lucide').length, 160);
  assert.equal(all.items[0].category, '大包', '用户素材仍排在内置图标前面');
});

test('内置现代图标：用户导入同分类同名（现代图标/对勾）的自制素材不被当成重复，且用户那份优先', t => {
  const f = lucideFixture(t), file = path.join(f.dir, '20261217-自制图标.pptx');
  makePack(file, [{ shapes: SHAPES.hex, notes: meta({ id: 'mine-check', name: '对勾', category: '现代图标' }) }]);
  assert.equal(f.materials.addPack(file).added, 1);
  const icons = f.materials.list({ category: '现代图标', limit: 500 });
  const checks = icons.items.filter(i => i.name === '对勾');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].source, 'pack');
  assert.equal(icons.total, 160, '用户 1 个 + 内置 159 个');
});
