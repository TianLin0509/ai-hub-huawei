'use strict';
// 屋顶栏头「团队素材款」（2026-12-14）：装了团队素材第二期时，默认配色页上不带编号的屋顶栏头换成团队素材第一期那款的
// 浅灰渐变底、无描边；几何、宽度、位置、文字、字号都是原生的。不开时与 v5.6.334 逐项相同（金标准固定从 git 取旧版生成）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const engine = require('../core/company-assistant/ppt-make-engine');
const { PptMake } = require('../core/company-assistant/ppt-make');
const { PptMaterialsPack2 } = require('../core/company-assistant/ppt-materials-pack2');
const G = require('./fixtures/ppt-make-teamstyle/gen-golden');
const GOLDEN = require('./fixtures/ppt-make-teamstyle/golden-v5.6.334.json');

const SK = G.baseSkeletons();
const SAME_ZLIB = process.versions.zlib === GOLDEN.zlib;
const noBytes = d => { const { bytes, ...rest } = d; return rest; };
const slides = built => { const e = G.entries(built.buffer); return Object.keys(e).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]).map(n => e[n].toString('utf8')); };
const shapesOf = xml => xml.split(/(?=<p:sp>|<p:cxnSp>|<p:graphicFrame>|<p:pic>|<p:grpSp>)/).slice(1);
const prOf = s => (s.match(/<p:spPr>[\s\S]*?<\/p:spPr>/) || [''])[0];
const on = (spec, opts = {}) => engine.build(spec, { delivery: true, ...opts, teamRoof: true });
const off = (spec, opts = {}) => engine.build(spec, { delivery: true, ...opts });
// 团队素材款的填充和描边（引擎写出的样子）
const TEAM_LOOK = '<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:srgbClr val="D0D0D0"></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"></a:srgbClr></a:gs></a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill><a:ln><a:noFill/></a:ln>';
// 页面说明里预计换上的个数：页面是默认配色（没写主题）时，不带编号的屋顶栏头
function expected(spec) {
  if (spec.theme) return 0;
  let n = 0;
  const walk = x => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== 'object') return;
    if (x.type === 'panel' && x.head && typeof x.head === 'object' && x.head.style === 'roof' && x.head.num == null) n++;
    Object.values(x).forEach(walk);
  };
  walk(spec);
  return n;
}
// 开关前后逐形状比：只有屋顶栏头的 spPr 里填充和描边变成团队素材款，其余（几何、位置、编号、名字、文字）逐字节相同
function onlyRoofLook(a, b) {
  const sa = slides(a), sb = slides(b); assert.equal(sa.length, sb.length);
  let changed = 0;
  sa.forEach((xml, p) => {
    const x = shapesOf(xml), y = shapesOf(sb[p]); assert.equal(x.length, y.length, `第 ${p + 1} 页形状个数`);
    x.forEach((s, i) => {
      if (s === y[i]) return;
      changed++;
      assert.match(y[i], /name="屋顶栏头 /, '只有屋顶栏头变了');
      assert.equal(s.replace(prOf(s), ''), y[i].replace(prOf(y[i]), ''), 'spPr 以外逐字节相同');
      const geo = v => prOf(v).match(/<a:xfrm>[\s\S]*?<\/a:prstGeom>/)[0];
      assert.equal(geo(s), geo(y[i]), '位置、尺寸、几何相同');
      assert.equal(prOf(y[i]), `<p:spPr>${geo(y[i])}${TEAM_LOOK}</p:spPr>`, '填充和描边是团队素材款');
    });
  });
  return changed;
}

// ---------- 不开：与 v5.6.334 逐项相同 ----------
// ---------- 出处：不用 git 的部分任何地方都跑；要 git 的部分只在带历史的检出里跑 ----------
test('出处：固化骨架 23 个，每个文件内容摘要与记下的相同；来源提交与金标准一致', () => {
  const rec = G.skeletonRecord();
  assert.equal(rec.commit, GOLDEN.commit); assert.equal(rec.commit, '2bb390efe9a647e1bb83f3cab7e7dfd3c75e9519'); assert.equal(rec.tag, 'v5.6.334');
  assert.equal(Object.keys(rec.files).length, 23); assert.equal(rec.count, 23); assert.equal(GOLDEN.skeletons, 23);
  assert.equal(rec.dir, G.SKDIR);
  for (const [n, f] of Object.entries(rec.files)) assert.equal(G.sha(Buffer.from(f.text, 'utf8')), f.sha256, n);
});

// git 探测都在用例里做（模块加载期一次 git 都不调）；取不到就跳过，取到了但不一致必须失败。
test('出处（要 git）：git 里的旧引擎摘要与金标准相同，固化骨架与 git 里的原文逐字相同，v5.6.334 标签（在的话）对应金标准的提交', t => {
  const rec = G.skeletonRecord(), full = rec.commit;
  const engineSrc = G.gitQuiet(['show', `${full}:${G.ENGINE}`]);
  if (engineSrc === null) { t.skip('取不到 v5.6.334 的旧引擎（没有 git 历史，例如公开版导出树、公开库克隆），出处核对只在带历史的检出里跑'); return; }
  const list = G.gitQuiet(['ls-tree', '--name-only', `${full}:${G.SKDIR}`]);
  if (list === null) { t.skip('取不到 v5.6.334 的全部骨架（对象不全，例如部分克隆），出处核对跳过'); return; }
  assert.deepEqual(list.toString('utf8').split(/\r?\n/).filter(n => n.endsWith('.json')).sort(), Object.keys(rec.files).sort(), 'git 里骨架目录的文件名与固化记录的不同');
  const bufs = Object.keys(rec.files).map(n => [n, G.gitQuiet(['show', `${full}:${G.SKDIR}/${n}`])]);
  if (bufs.some(([, b]) => b === null)) { t.skip('取不到 v5.6.334 的全部骨架（对象不全，例如部分克隆），出处核对跳过'); return; }
  assert.equal(G.sha(engineSrc), GOLDEN.engineSha256, 'git 里旧引擎的摘要与金标准记的不同');
  for (const [n, b] of bufs) { assert.equal(G.sha(b), rec.files[n].sha256, n); assert.equal(b.toString('utf8'), rec.files[n].text, n); }
  const tagged = G.gitQuiet(['rev-parse', '--verify', '--quiet', `${G.TAG}^{commit}`]);
  if (tagged === null) t.diagnostic('这个检出里没有 v5.6.334 标签（例如只拉了部分标签的构建机），标签核对跳过，其余已核');
  else assert.equal(tagged.toString().trim(), GOLDEN.commit, 'v5.6.334 标签指向的提交与金标准记的不同');
});

test('零回归：不开团队素材款时 50 个用例（23 骨架 × 示意/交付、23 页整套、旧写法、主题混排）整包内容和全部报告与 v5.6.334 相同', () => {
  assert.equal(GOLDEN.commit, '2bb390efe9a647e1bb83f3cab7e7dfd3c75e9519');
  const cases = G.cases(SK);
  assert.equal(Object.keys(cases).length, Object.keys(GOLDEN.golden).length);
  for (const [k, [spec, opts]] of Object.entries(cases)) assert.deepEqual(noBytes(G.digest(engine.build(spec, opts))), noBytes(GOLDEN.golden[k]), k);
  assert.deepEqual(noBytes(G.digest(engine.build(G.PURE, G.PURE_OPTS()))), noBytes(GOLDEN.pure));
});

test('零回归：整份 pptx 字节与 v5.6.334 相同（50 个用例和只有手选素材的页）', { skip: SAME_ZLIB ? false : `压缩库版本 ${process.versions.zlib} 与生成金标准时的 ${GOLDEN.zlib} 不同，整份字节比较这次没跑` }, () => {
  for (const [k, [spec, opts]] of Object.entries(G.cases(SK))) assert.equal(G.digest(engine.build(spec, opts)).bytes, GOLDEN.golden[k].bytes, k);
  assert.equal(G.digest(engine.build(G.PURE, G.PURE_OPTS())).bytes, GOLDEN.pure.bytes);
});

// ---------- 打开：23 骨架 × 示意/交付 ----------
test('打开后 23 骨架 × 示意/交付：只有默认配色页上不带编号的屋顶栏头换成团队素材款，个数等于预计；其余形状、警告、报告逐字节相同', () => {
  let total = 0;
  for (const [id, spec] of Object.entries(SK)) for (const delivery of [false, true]) {
    const a = off(spec, { delivery }), b = on(spec, { delivery }), n = expected(spec);
    assert.equal(onlyRoofLook(a, b), n, `${id} ${delivery ? '交付' : '示意'}`);
    assert.deepEqual(b.reports, a.reports, id + ' 报告（含警告、素材名单）相同');
    total += n;
  }
  assert.ok(total >= 10, '真有命中：' + total);
});

test('打开后不换的：带主题（浅色、深色）、带编号（含 0 和空串）、别的栏头样式——与不开时逐字节相同；多页里只有默认配色页换', () => {
  const roofs = [undefined, 0, '', 2].map(num => ({ type: 'panel', head: { text: '栏', style: 'roof', ...(num === undefined ? {} : { num }) }, body: { type: 'text', items: ['x'] } }));
  const others = ['fade-gray', 'pill', 'left', 'solid-red', 'line', 'bar'].map(style => ({ type: 'panel', head: { text: '栏', style }, body: { type: 'text', items: ['x'] } }));
  for (const theme of [{ bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' }, { bg: '0B1B2B', accent: 'E0B040' }]) {
    const spec = { title: '主题', theme, row: roofs };
    assert.ok(on(spec).buffer.equals(off(spec).buffer), JSON.stringify(theme));
  }
  const numbered = { title: '编号', row: roofs.slice(1) };
  assert.ok(on(numbered).buffer.equals(off(numbered).buffer));
  const other = { title: '别的', row: others };
  assert.ok(on(other).buffer.equals(off(other).buffer));
  const page = { title: '页', col: [roofs[0]] }, themed = { ...page, theme: { bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' } };
  const a = off([page, themed, page]), b = on([page, themed, page]);
  assert.equal(onlyRoofLook(a, b), 2); assert.equal(slides(b)[1], slides(a)[1]);
});

test('体检：团队素材款按放行名单不报「文字下垫浅色底」；它若落在别的浅色底上照报；不登记素材名', () => {
  const spec = { title: '体检', col: [{ type: 'panel', head: { text: '方案', style: 'roof' }, body: { type: 'text', items: ['正文'] } }] };
  assert.deepEqual(on(spec).reports, off(spec).reports);
  assert.deepEqual(on(spec).reports[0].materials, []);
  const src = fs.readFileSync(require.resolve('../core/company-assistant/ppt-make-engine'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /const AUDIT_PASS = new Map\(\[\n\s+\['teamRoof', '[^']{10,}'\],\n(?:\s+\['teamBandGray', '[^']{10,}'\],\n)?\]\);/, '放行名单里屋顶款这一条写明原因（另一条灰色梯形标题带见两端渐隐栏头的单测）');
  // 外层有浅色底、内层是屋顶栏头：外层的浅色底照报，警告里点到栏名，开关前后一样
  const soft = { title: '浅底', col: [{ type: 'panel', frame: 'soft', body: { type: 'panel', head: { text: '方案栏', style: 'roof' }, body: { type: 'text', items: ['正文'] } } }] };
  const w = on(soft).reports[0].warnings;
  assert.ok(w.some(x => /浅色底/.test(x) && /方案栏/.test(x)), w.join(' | '));
  assert.deepEqual(w, off(soft).reports[0].warnings);
  // 栏头文字为空时这款也不登记成浅色底区域：叠在上面的别的文字不会因此多报
  const empty = { title: '示例', body: { gap: -28, col: [{ type: 'panel', size: 28, head: { style: 'roof', text: '' } }, { type: 'panel', head: { style: 'roof', text: '方案' } }] } };
  assert.deepEqual(on(empty).reports, off(empty).reports);
});

test('两遍排版（正文统一字号）的第二遍同样用团队素材款', () => {
  // 左栏正文多、要缩到 14pt，右栏本来 16pt：第二遍统一成 14pt（右栏也是 14pt 就说明第二遍确实跑了）
  const spec = { title: '两遍', row: [{ type: 'panel', head: { text: '方案', style: 'roof' }, body: { type: 'text', items: Array.from({ length: 12 }, (_, i) => `第${i}条要点说明文字较长需要换行展示内容`) } }, { type: 'panel', head: { text: '对照', style: 'roof' }, body: { type: 'text', items: ['短句一', '短句二'] } }] };
  const b = on(spec);
  const sizes = shapesOf(slides(b)[0]).filter(s => /name="要点 /.test(s)).map(s => [...new Set([...s.matchAll(/ sz="(\d+)"/g)].map(m => m[1]))].join('/'));
  assert.deepEqual(sizes, ['1400', '1400'], '两栏正文统一到 14pt');
  assert.equal(onlyRoofLook(off(spec), b), 2);
});

test('选项：只认 teamRoof === true；读取抛错、已撤销的代理、继承来的选项都不出错，主题页和普通页与不传时逐字节相同，继承的交付标志照常生效', () => {
  const themed = { title: '主题', theme: { bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' }, col: [{ type: 'panel', head: { text: '方案', style: 'roof' }, body: { type: 'text', items: ['正文'] } }] };
  const plain = { title: '普通', col: [{ type: 'text', items: ['正文'] }, { type: 'image', slot: '图一' }] };
  const roof = { title: '屋顶', col: [{ type: 'panel', head: { text: '方案', style: 'roof' }, body: { type: 'text', items: ['正文'] } }] };
  for (const v of [1, 'true', {}, 'yes']) assert.ok(engine.build(roof, { delivery: true, teamRoof: v }).buffer.equals(off(roof).buffer), String(v));
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  const traps = {
    '读取抛错': () => { const o = { delivery: true }; Object.defineProperty(o, 'teamRoof', { get() { throw new Error('坏'); }, enumerable: true }); return o; },
    '开关值是已撤销的代理': () => ({ delivery: true, teamRoof: revoked.proxy }),
  };
  for (const spec of [themed, plain, roof]) {
    const ref = off(spec);
    for (const [why, make] of Object.entries(traps)) {
      let b;
      assert.doesNotThrow(() => { b = engine.build(spec, make()); }, why);
      assert.ok(b.buffer.equals(ref.buffer), `${spec.title} ${why}`); assert.deepEqual(b.reports, ref.reports);
    }
  }
  // 交付标志从原型上继承、自己只带 teamRoof：原选项不被展开，交付标志照常生效
  for (const spec of [themed, plain]) {
    const inh = Object.create({ delivery: true }); inh.teamRoof = true;
    assert.ok(engine.build(spec, inh).buffer.equals(engine.build(spec, Object.create({ delivery: true })).buffer), spec.title);
  }
  assert.notDeepEqual(engine.build(plain, Object.create({ delivery: true })).reports, engine.build(plain, {}).reports, '继承的交付标志确实生效');
  const inhRoof = Object.create({ delivery: true }); inhRoof.teamRoof = true;
  assert.equal(onlyRoofLook(off(roof), engine.build(roof, inhRoof)), 1, '继承交付标志时开关照常生效');
});

// ---------- 服务层 ----------
// installed：true 装好、false 没装（包文件在、没有安装记录）、'broken' 安装记录坏了。第二期用真实的第二期入口，只把查找目录指到临时目录
function fixture(t, { installed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-teamstyle-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d2 = path.join(dir, 'ppt-team-materials2'); fs.mkdirSync(d2);
  fs.writeFileSync(path.join(d2, 'team-materials.pptx'), '不读');
  if (installed) fs.writeFileSync(path.join(d2, 'installed.json'), installed === 'broken' ? '{坏' : JSON.stringify({ version: '1.0.0', count: 3 }));
  const env = G.fakePpt(dir);
  env.ppt.materials2 = new PptMaterialsPack2(env.ppt.a, {}); env.ppt.materials2.roots = () => [dir];
  const make = new PptMake(env.ppt); env.ppt.make = make;
  return { make, asks: env.asks, dir, d2 };
}
const BASE = ['materials', 'allowedImageDirs'];

test('服务层：第二期装好才带 teamRoof；没装（包文件残留也算）、安装记录损坏、读状态抛错都不带，键与 v5.6.334 相同；不读素材包文件', t => {
  const reads = []; const read = fs.readFileSync;
  const on2 = fixture(t);
  t.mock.method(fs, 'readFileSync', (p, ...rest) => { if (/team-materials\.pptx$/.test(String(p))) reads.push(p); return read(p, ...rest); });
  assert.deepEqual(Object.keys(on2.make.buildOptions()), [...BASE, 'teamRoof', 'teamBand']); assert.equal(on2.make.buildOptions().teamRoof, true);
  const none = fixture(t, { installed: false });
  assert.equal(none.make.ppt.materials2.status().installed, null);
  assert.deepEqual(Object.keys(none.make.buildOptions()), BASE);
  const broken = fixture(t, { installed: 'broken' });
  assert.equal(broken.make.ppt.materials2.status().broken, true);
  assert.deepEqual(Object.keys(broken.make.buildOptions()), BASE);
  const boom = fixture(t); boom.make.ppt.materials2.status = () => { throw new Error('坏'); };
  assert.deepEqual(Object.keys(boom.make.buildOptions()), BASE);
  const missing = fixture(t); missing.make.ppt.materials2 = undefined;
  assert.deepEqual(Object.keys(missing.make.buildOptions()), BASE);
  assert.deepEqual(reads, [], '不读素材包文件');
});

test('服务层：23 个骨架的提问、取骨架工具、自动出 3 版的提问，装没装第二期都与 v5.6.334 逐字相同；交付成品屋顶栏头是团队素材款、不登记素材名', t => {
  const a = fixture(t), b = fixture(t, { installed: false });
  assert.equal(Object.keys(GOLDEN.prompts).length, Object.keys(SK).length * 2 + 1);
  assert.deepEqual(G.prompts(a.make, a.asks, Object.keys(SK)), GOLDEN.prompts, '装了第二期');
  assert.deepEqual(G.prompts(b.make, b.asks, Object.keys(SK)), GOLDEN.prompts, '没装第二期');
  const spec = a.make.skeleton('gain-steps').spec;
  const r1 = a.make.render(spec, { name: '虚构' }), r2 = b.make.render(spec, { name: '虚构' });
  assert.deepEqual(r1.reports, r2.reports);
  assert.equal(onlyRoofLook({ buffer: fs.readFileSync(r2.path) }, { buffer: fs.readFileSync(r1.path) }), expected(spec));
});
