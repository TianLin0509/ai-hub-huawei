'use strict';
// 两端渐隐栏头「团队素材款」（2026-12-14）：装了团队素材第二期时，默认配色页上的两端渐隐栏头（灰、蓝、红，带不带编号都换）
// 换成团队素材第二期的灰 / 蓝 / 红梯形标题带：梯形、纵向渐变、无描边、引擎现成的轻阴影；灰款字色深灰，蓝、红款白字。
// 框的位置、宽高、文字、字号、对齐都不变。不开时与上一版（只有屋顶栏头团队素材款）逐字节相同，两个都不开时与 v5.6.334 相同。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const engine = require('../core/company-assistant/ppt-make-engine');
const { PptMake } = require('../core/company-assistant/ppt-make');
const { PptMaterialsPack2 } = require('../core/company-assistant/ppt-materials-pack2');
const G = require('./fixtures/ppt-make-teamstyle/gen-golden');
const GOLDEN = require('./fixtures/ppt-make-teamstyle/golden-v5.6.334.json');
// 固化的金标准（生成时用 git 取旧引擎，运行时只读文件；重新生成见 gen-golden-band.js）
const { SOURCES } = require('./fixtures/ppt-make-teamstyle/gen-golden-band');
const ROOF1 = require('./fixtures/ppt-make-teamstyle/golden-teamroof-80b6bbb01.json');   // 屋顶栏头第一批交付，teamRoof 打开
const BAND1 = require('./fixtures/ppt-make-teamstyle/golden-teamband-009a9ec1e.json');   // 梯形标题带审过的那一版，teamBand 打开（teamRoof 关、开）

const SK = G.baseSkeletons();
const SAME_ZLIB = process.versions.zlib === GOLDEN.zlib;
const noBytes = d => { const { bytes, ...rest } = d; return rest; };
const slides = built => { const e = G.entries(built.buffer); return Object.keys(e).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]).map(n => e[n].toString('utf8')); };
const shapesOf = xml => xml.split(/(?=<p:sp>|<p:cxnSp>|<p:graphicFrame>|<p:pic>|<p:grpSp>)/).slice(1);
const prOf = s => (s.match(/<p:spPr>[\s\S]*?<\/p:spPr>/) || [''])[0];
const xfrmOf = s => prOf(s).match(/<a:xfrm>[\s\S]*?<\/a:xfrm>/)[0];
const build = (spec, opts = {}) => engine.build(spec, { delivery: true, ...opts });
const on = (spec, opts = {}) => build(spec, { ...opts, teamBand: true });
const off = (spec, opts = {}) => build(spec, opts);
const FADES = ['fade-gray', 'fade-blue', 'fade-red'];

// 与固化的金标准比：内容摘要和报告摘要逐项相同；压缩库版本与生成时相同才再比整份字节
function sameAsGolden(record, variant, extra) {
  const v = record.variants[variant];
  assert.deepEqual(v.options, extra, variant + ' 的开关');
  const cases = G.cases(SK);
  assert.equal(Object.keys(cases).length, record.cases); assert.equal(Object.keys(v.golden).length, record.cases);
  const sameZlib = process.versions.zlib === record.zlib;
  for (const [k, [spec, opts]] of Object.entries(cases)) {
    const d = G.digest(engine.build(spec, { ...opts, ...extra }));
    assert.deepEqual(noBytes(d), noBytes(v.golden[k]), `${variant} ${k}`);
    if (sameZlib) assert.equal(d.bytes, v.golden[k].bytes, `${variant} ${k} 整份字节`);
  }
  const p = G.digest(engine.build(G.PURE, { ...G.PURE_OPTS(), ...extra }));
  assert.deepEqual(noBytes(p), noBytes(v.pure), variant + ' 只有手选素材的页');
  if (sameZlib) assert.equal(p.bytes, v.pure.bytes);
}

// 梯形标题带三种颜色写出来的 spPr（位置照搬原形状）：梯形（常规栏头 60000）、纵向渐变、无描边、引擎现成的轻阴影
const BAND = { 'fade-gray': ['E3E3E3', 'A6A6A6', '262626'], 'fade-blue': ['3A6EA5', '163A5C', 'FFFFFF'], 'fade-red': ['E0323C', '8E0008', 'FFFFFF'] };
const SHADOW = '<a:effectLst><a:outerShdw blurRad="101600" dist="25400" dir="5400000" algn="t" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="16000"/></a:srgbClr></a:outerShdw></a:effectLst>';
const bandPr = (xfrm, hs, adj = 60000) => `<p:spPr>${xfrm}<a:prstGeom prst="trapezoid"><a:avLst><a:gd name="adj" fmla="val ${adj}"/></a:avLst></a:prstGeom><a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:srgbClr val="${BAND[hs][0]}"></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="${BAND[hs][1]}"></a:srgbClr></a:gs></a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill><a:ln><a:noFill/></a:ln>${SHADOW}</p:spPr>`;
// 原生两端渐隐的中段颜色认颜色
const colorOf = s => /val="595959"/.test(prOf(s)) ? 'fade-gray' : /val="1F4E79"/.test(prOf(s)) ? 'fade-blue' : /val="C7000B"/.test(prOf(s)) ? 'fade-red' : null;

// 页面说明里预计换上的个数：默认配色页（没写主题）上的两端渐隐栏头，带不带编号都算
function expected(spec, styles = FADES) {
  if (spec.theme) return 0;
  let n = 0;
  const walk = x => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== 'object') return;
    if (x.type === 'panel' && x.head && typeof x.head === 'object' && styles.includes(x.head.style)) n++;
    Object.values(x).forEach(walk);
  };
  walk(spec);
  return n;
}
// 逐形状比：只有两端渐隐栏头变；变的只有几何、填充、阴影，灰款再加字色；名字、位置、宽高、文字、字号、对齐逐字节相同
const adjOf = s => +(prOf(s).match(/fmla="val (\d+)"/) || [0, NaN])[1];
function onlyBand(a, b, seen = {}, { adj = 60000 } = {}) {
  const sa = slides(a), sb = slides(b); assert.equal(sa.length, sb.length);
  let changed = 0;
  sa.forEach((xml, p) => {
    const x = shapesOf(xml), y = shapesOf(sb[p]); assert.equal(x.length, y.length, `第 ${p + 1} 页形状个数`);
    x.forEach((s, i) => {
      if (s === y[i]) return;
      changed++;
      assert.match(s, /name="两端渐隐色条 /, '只有两端渐隐栏头变了');
      const hs = colorOf(s); assert.ok(hs, '认得出原生颜色');
      seen[hs] = (seen[hs] || 0) + 1;
      assert.ok(xfrmOf(s) && /<a:off x="\d+" y="\d+"\/><a:ext cx="\d+" cy="\d+"\/>/.test(xfrmOf(s)), '换之前的位置和宽高非空');
      assert.equal(xfrmOf(y[i]), xfrmOf(s), '位置和宽高与换之前完全一致');
      const want = adj === 'any' ? adjOf(y[i]) : adj;
      assert.ok(want >= 0 && want <= 60000, '调节值在 0–60000');
      assert.equal(prOf(y[i]), bandPr(xfrmOf(s), hs, want), '几何、填充、阴影是梯形标题带（预期按换之前的坐标构造）');
      let rest = s.replace(prOf(s), '');
      if (hs === 'fade-gray') rest = rest.replace(/<a:solidFill><a:srgbClr val="FFFFFF"\/><\/a:solidFill>/g, '<a:solidFill><a:srgbClr val="262626"/></a:solidFill>');
      assert.equal(y[i].replace(prOf(y[i]), ''), rest, 'spPr 以外只有灰款字色变（FFFFFF→262626，含行内强调）');
    });
  });
  return changed;
}

// ---------- 不开：与上一版、v5.6.334 逐字节相同 ----------
test('金标准出处：两份固化金标准记的提交号、引擎摘要与生成脚本里写死的一致，用例数与现在的用例相同', () => {
  for (const [rec, src] of [[ROOF1, SOURCES.teamroof], [BAND1, SOURCES.teamband]]) {
    assert.equal(rec.commit, src.commit); assert.match(rec.commit, /^[0-9a-f]{40}$/);
    assert.equal(rec.engineSha256, src.engineSha256); assert.equal(rec.engineFile, G.ENGINE);
    assert.equal(rec.skeletonsFrom, G.COMMIT); assert.equal(rec.skeletons, Object.keys(SK).length);
    assert.ok(G.skeletonRecord().commit.startsWith(rec.skeletonsFrom), '金标准记的骨架来源与固化骨架对得上');
    assert.deepEqual(Object.keys(rec.variants), Object.keys(src.variants));
    for (const [name, opts] of Object.entries(src.variants)) assert.deepEqual(rec.variants[name].options, opts, name + ' 记录的开关值与生成脚本相同');
  }
});

test('零回归：不开 teamBand、开着 teamRoof 时，50 个用例和只有手选素材的页与屋顶栏头第一批交付的金标准相同', () => {
  sameAsGolden(ROOF1, 'teamRoof', { teamRoof: true });
});

test('零回归：两个开关都不开时与 v5.6.334 金标准相同（内容摘要；同一压缩库时再比整份字节）', () => {
  for (const [k, [spec, opts]] of Object.entries(G.cases(SK))) {
    const d = G.digest(engine.build(spec, opts));
    assert.deepEqual(noBytes(d), noBytes(GOLDEN.golden[k]), k);
    if (SAME_ZLIB) assert.equal(d.bytes, GOLDEN.golden[k].bytes, k);
  }
});

test('常规栏头不变：打开 teamBand（屋顶款关、开）时 50 个用例和只有手选素材的页，与梯形标题带审过那一版（调节值固定 60000）的金标准相同', () => {
  sameAsGolden(BAND1, 'teamBand', { teamBand: true });
  sameAsGolden(BAND1, 'teamRoofTeamBand', { teamRoof: true, teamBand: true });
});

// ---------- 打开：23 骨架 × 示意/交付 ----------
test('打开后 23 骨架 × 示意/交付：只有默认配色页上的两端渐隐栏头换成梯形标题带，个数等于预计，三种颜色都命中；报告逐项相同', () => {
  let total = 0; const seen = {};
  for (const [id, spec] of Object.entries(SK)) for (const delivery of [false, true]) {
    const a = off(spec, { delivery }), b = on(spec, { delivery }), n = expected(spec);
    assert.equal(onlyBand(a, b, seen), n, `${id} ${delivery ? '交付' : '示意'}`);
    assert.deepEqual(b.reports, a.reports, id + ' 报告（含警告、素材名单）相同');
    total += n;
  }
  assert.ok(total >= 6, '真有命中：' + total);
  for (const hs of FADES) assert.ok(seen[hs] > 0, '骨架里命中了 ' + hs);
});

test('三种颜色、带编号（含 0、空串、2、25）都换；字号和对齐不变；带主题（浅色、深色）、别的栏头样式与不开时逐字节相同；多页里只有默认配色页换', () => {
  const heads = (style, nums = [undefined, 0, '', 2, 25]) => nums.map(num => ({ type: 'panel', head: { text: '方案栏', style, ...(num === undefined ? {} : { num }) }, body: { type: 'text', items: ['正文'] } }));
  for (const hs of FADES) {
    const spec = { title: hs, row: heads(hs) }, seen = {};
    const a = off(spec), b = on(spec);
    assert.equal(onlyBand(a, b, seen), 5, hs); assert.deepEqual(seen, { [hs]: 5 });
    assert.deepEqual(b.reports, a.reports, hs);
    // 带编号的：0 写成「0 」、空串写成一个空格、2 是圈码、25 写成「25 」；编号和栏名同一个字色（灰款深灰、蓝红白字）
    const bands = shapesOf(slides(b)[0]).filter(s => /name="两端渐隐色条 /.test(s));
    const runsOf = s => [...s.matchAll(/<a:solidFill><a:srgbClr val="([0-9A-F]{6})"\/><\/a:solidFill>[\s\S]*?<a:t>([^<]*)<\/a:t>/g)].map(m => [m[1], m[2]]);
    const c = BAND[hs][2];
    assert.deepEqual(runsOf(bands[0]), [[c, '方案栏']]);
    assert.deepEqual(runsOf(bands[1]), [[c, '0 '], [c, '方案栏']]);
    assert.deepEqual(runsOf(bands[2]), [[c, ' '], [c, '方案栏']]);
    assert.deepEqual(runsOf(bands[3]), [[c, '② '], [c, '方案栏']]);
    assert.deepEqual(runsOf(bands[4]), [[c, '25 '], [c, '方案栏']]);
  }
  const all = FADES.flatMap(hs => heads(hs));
  for (const theme of [{ bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' }, { bg: '0B1B2B', accent: 'E0B040' }]) {
    const spec = { title: '主题', theme, row: all.slice(0, 6) };
    assert.ok(on(spec).buffer.equals(off(spec).buffer), JSON.stringify(theme));
  }
  const others = ['roof', 'pill', 'pill-red', 'left', 'solid-red', 'line', 'bar', 'gray'].map(style => ({ type: 'panel', head: { text: '栏', style }, body: { type: 'text', items: ['x'] } }));
  const other = { title: '别的', row: others };
  assert.ok(on(other).buffer.equals(off(other).buffer));
  const page = { title: '页', col: [heads('fade-red')[0]] }, themed = { ...page, theme: { bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' } }, dark = { ...page, theme: { bg: '0B1B2B', accent: 'E0B040' } };
  const a = off([page, themed, dark, page]), b = on([page, themed, dark, page]);
  assert.equal(onlyBand(a, b), 2); assert.equal(slides(b)[1], slides(a)[1]); assert.equal(slides(b)[2], slides(a)[2]);
});

// 都不开、只开屋顶款与旧版相同，由上面两条金标准管；这里核两个开关的变化互不影响
test('两个开关四种组合：各管各的——只开屋顶款时只有屋顶栏头变，只开梯形款时只有渐隐栏头变，两个都开时恰好是两者之和', () => {
  const spec = { title: '组合', row: [
    { type: 'panel', head: { text: '现状', style: 'roof' }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '方案', style: 'fade-gray' }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '效果', style: 'fade-red', num: 3 }, body: { type: 'text', items: ['正文'] } },
  ] };
  const specs = [spec, ...Object.values(SK)];
  for (const s of specs) for (const delivery of [false, true]) {
    const none = build(s, { delivery }), roof = build(s, { delivery, teamRoof: true }), band = build(s, { delivery, teamBand: true }), both = build(s, { delivery, teamRoof: true, teamBand: true });
    assert.equal(onlyBand(none, band), expected(s));
    assert.equal(onlyBand(roof, both), expected(s), '屋顶款开着时，梯形款的变化一样');
    // 两个都开：每个形状要么取自只开屋顶款的（屋顶栏头），要么取自只开梯形款的（渐隐栏头），其余三份相同
    const [n, r, d, w] = [none, roof, band, both].map(slides);
    n.forEach((xml, p) => {
      const sn = shapesOf(xml), sr = shapesOf(r[p]), sd = shapesOf(d[p]), sw = shapesOf(w[p]);
      sn.forEach((x, i) => {
        if (sr[i] !== x) { assert.equal(sd[i], x, '屋顶栏头不受梯形款影响'); assert.equal(sw[i], sr[i]); }
        else assert.equal(sw[i], sd[i]);
      });
    });
    for (const x of [roof, band, both]) assert.deepEqual(x.reports, none.reports);
  }
  const r = build(spec, { teamRoof: true }), b = build(spec, { teamBand: true }), w = build(spec, { teamRoof: true, teamBand: true });
  assert.equal(shapesOf(slides(w)[0]).filter(s => /name="两端渐隐色条 [\s\S]*prst="trapezoid"/.test(s)).length, 2);
  assert.ok(!r.buffer.equals(w.buffer) && !b.buffer.equals(w.buffer));
});

test('体检：放行名单只多灰色梯形标题带一条；灰款不报「文字下垫浅色底」，三种颜色落在别的浅色底上都照报；不登记素材名', () => {
  const src = fs.readFileSync(require.resolve('../core/company-assistant/ppt-make-engine'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /const AUDIT_PASS = new Map\(\[\n\s+\['teamRoof', '[^']{10,}'\],\n\s+\['teamBandGray', '[^']{10,}'\],\n\]\);/, '放行名单是屋顶款和灰色梯形标题带两条，各写明原因');
  assert.equal((src.match(/auditPass: /g) || []).length, 2, '只有屋顶款和梯形标题带两处用到放行');
  for (const hs of FADES) {
    const spec = { title: '体检', col: [{ type: 'panel', head: { text: '方案', style: hs }, body: { type: 'text', items: ['正文'] } }] };
    assert.deepEqual(on(spec).reports, off(spec).reports, hs);
    assert.deepEqual(on(spec).reports[0].materials, []);
    // 外层有浅色底、内层是梯形标题带：外层的浅色底照报，警告里点到栏名，开关前后一样
    const soft = { title: '浅底', col: [{ type: 'panel', frame: 'soft', body: { type: 'panel', head: { text: '方案栏', style: hs }, body: { type: 'text', items: ['正文'] } } }] };
    const w = on(soft).reports[0].warnings;
    assert.ok(w.some(x => /浅色底/.test(x) && /方案栏/.test(x)), hs + ' ' + w.join(' | '));
    assert.deepEqual(w, off(soft).reports[0].warnings);
    // 栏头文字为空时也不多报
    const empty = { title: '示例', body: { gap: -28, col: [{ type: 'panel', size: 28, head: { style: hs, text: '' } }, { type: 'panel', head: { style: hs, text: '方案' } }] } };
    assert.deepEqual(on(empty).reports, off(empty).reports, hs);
  }
});

test('两遍排版（正文统一字号）的第二遍同样换梯形标题带', () => {
  const spec = { title: '两遍', row: [{ type: 'panel', head: { text: '方案', style: 'fade-gray' }, body: { type: 'text', items: Array.from({ length: 12 }, (_, i) => `第${i}条要点说明文字较长需要换行展示内容`) } }, { type: 'panel', head: { text: '对照', style: 'fade-blue', num: 2 }, body: { type: 'text', items: ['短句一', '短句二'] } }] };
  const b = on(spec);
  const sizes = shapesOf(slides(b)[0]).filter(s => /name="要点 /.test(s)).map(s => [...new Set([...s.matchAll(/ sz="(\d+)"/g)].map(m => m[1]))].join('/'));
  assert.deepEqual(sizes, ['1400', '1400'], '两栏正文统一到 14pt');
  assert.equal(onlyBand(off(spec), b), 2);
});

test('选项：只认 teamBand === true；读取抛错、已撤销的代理不出错；和屋顶款一样只保证普通数据选项（原型上的值照普通读取生效）；页面说明里写同名字段不起作用', () => {
  const fade = { title: '渐隐', col: [{ type: 'panel', head: { text: '方案', style: 'fade-red' }, body: { type: 'text', items: ['正文'] } }] };
  const themed = { ...fade, theme: { bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' } };
  const plain = { title: '普通', col: [{ type: 'text', items: ['正文'] }, { type: 'image', slot: '图一' }] };
  for (const v of [1, 'true', {}, 'yes', [true]]) assert.ok(build(fade, { teamBand: v }).buffer.equals(off(fade).buffer), String(v));
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  const traps = {
    '读取抛错': () => { const o = { delivery: true }; Object.defineProperty(o, 'teamBand', { get() { throw new Error('坏'); }, enumerable: true }); return o; },
    '开关值是已撤销的代理': () => ({ delivery: true, teamBand: revoked.proxy }),
    '屋顶款开、梯形款读取抛错': () => { const o = { delivery: true, teamRoof: true }; Object.defineProperty(o, 'teamBand', { get() { throw new Error('坏'); }, enumerable: true }); return o; },
  };
  for (const spec of [themed, plain, fade]) for (const [why, make] of Object.entries(traps)) {
    const o = make(), ref = off(spec, o.teamRoof ? { teamRoof: true } : {});
    let b; assert.doesNotThrow(() => { b = engine.build(spec, o); }, why);
    assert.ok(b.buffer.equals(ref.buffer), `${spec.title} ${why}`); assert.deepEqual(b.reports, ref.reports);
  }
  // 读法同屋顶款（普通属性读取）：调用方自己的选项对象从原型带来的 teamBand 也算；用户能写的页面说明进不到这里（见下）
  const inhBoth = Object.create({ delivery: true, teamBand: true });
  assert.equal(onlyBand(off(fade), engine.build(fade, inhBoth)), expected(fade), '继承来的开关与屋顶款读法一致');
  const inh = Object.create({ delivery: true }); inh.teamBand = true;
  assert.equal(onlyBand(off(fade), engine.build(fade, inh)), 1, '继承交付标志时开关照常生效');
  assert.ok(engine.build(plain, inh).buffer.equals(engine.build(plain, Object.create({ delivery: true })).buffer));
  // 页面说明里写 teamBand / teamRoof（顶层、正文、栏头上）都不起作用
  const sneaky = { ...fade, teamBand: true, teamRoof: true, opts: { teamBand: true }, col: [{ type: 'panel', teamBand: true, head: { text: '方案', style: 'fade-red', teamBand: true }, body: { type: 'text', items: ['正文'] } }] };
  const clean = { ...fade, col: [{ type: 'panel', head: { text: '方案', style: 'fade-red' }, body: { type: 'text', items: ['正文'] } }] };
  assert.ok(off(sneaky).buffer.equals(off(clean).buffer), '页面说明里的同名字段被忽略');
  assert.ok(on(sneaky).buffer.equals(on(clean).buffer));
});

test('灰款行内强调（红、蓝、黄、绿、灰、粗体）一律压成深灰；蓝、红款全白；逐段核字色', () => {
  const text = '现状{r:红字}{b:蓝字}{y:黄}{g:绿}{k:灰}**粗**';
  for (const hs of FADES) {
    const spec = { title: hs, row: [{ type: 'panel', head: { text, style: hs, num: 3 }, body: { type: 'text', items: ['正文'] } }] };
    const a = off(spec), b = on(spec);
    assert.equal(onlyBand(a, b), 1, hs);
    const band = shapesOf(slides(b)[0]).find(s => /name="两端渐隐色条 /.test(s));
    const runs = [...band.matchAll(/<a:srgbClr val="([0-9A-F]{6})"\/><\/a:solidFill>[\s\S]*?<a:t>([^<]*)<\/a:t>/g)].map(m => [m[1], m[2]]);
    assert.deepEqual(runs.map(r => r[1]), ['③ ', '现状', '红字', '蓝字', '黄', '绿', '灰', '粗']);
    assert.ok(runs.every(r => r[0] === BAND[hs][2]), hs + ' ' + JSON.stringify(runs));
  }
});

// 斜边收进量的公式（与引擎同一写法）：每侧收进取 0.6 × min(宽, 高)、16.8 像素、栏宽 12% 三者最小；第一项最小时是 60000，其余向下取整
const bandFormula = (w, h) => {
  const ss = Math.min(w, h), full = ss * 0.6, inset = Math.min(full, 28 * 0.6, w * 0.12);
  return inset >= full ? 60000 : Math.floor(inset / ss * 100000);
};
const EMU = 9525;
const boxOf = s => { const m = xfrmOf(s).match(/cx="(\d+)" cy="(\d+)"/); return { w: m[1] / EMU, h: m[2] / EMU }; };
const bandPanel = (w, h, head = {}) => ({ type: 'panel', size: w, head: { text: '栏名', style: 'fade-red', ...(h == null ? {} : { h }), ...head }, body: { type: 'text', items: ['正文'] } });
const filler = { type: 'panel', size: 200, head: { text: '对照', style: 'line' }, body: { type: 'text', items: ['正文'] } };
const bandsOf = built => shapesOf(slides(built)[0]).filter(s => /name="两端渐隐色条 /.test(s));

test('斜边收进量按公式只看栏宽和栏头高：常规、窄高、很窄、很高、宽高相等等样本，调节值等于公式值，顶边不小于栏宽的 76%，每侧收进不超过 16.8', () => {
  const samples = [[500, 28], [365, 28], [573, 28], [1200, 28], [140, 28], [139, 28], [100, 80], [100, 28], [20, 28], [20, 80], [500, 80], [400, 300], [60, 60], [28, 28], [300, 300]];
  const seen = new Set();
  for (const [w, h] of samples) {
    const spec = { title: `${w}×${h}`, row: [bandPanel(w, h), filler] };
    const a = off(spec), b = on(spec);
    assert.equal(onlyBand(a, b, {}, { adj: 'any' }), 1);
    assert.deepEqual(b.reports, a.reports);
    const s = bandsOf(b)[0], box = boxOf(s), adj = adjOf(s);
    assert.deepEqual([box.w, box.h], [w, h], '样本的栏宽和栏头高');
    assert.equal(adj, bandFormula(w, h), `${w}×${h} 调节值等于公式值`);
    const inset = adj / 100000 * Math.min(w, h);
    assert.ok(w - 2 * inset >= 0.76 * w - 1e-9, `${w}×${h} 顶边 ${(w - 2 * inset).toFixed(2)} 不小于栏宽的 76%`);
    assert.ok(inset <= 28 * 0.6 + 1e-9, `${w}×${h} 每侧收进 ${inset.toFixed(2)} 不超过 16.8`);
    seen.add(adj === 60000 ? '常规' : inset === 28 * 0.6 || Math.abs(inset - 16.8) < 0.01 ? '封顶' : '按栏宽');
  }
  assert.deepEqual([...seen].sort(), ['封顶', '常规', '按栏宽'].sort(), '三项各自当过最小');
  // 几个直接写出的值：常规 60000；窄高 100×80 每侧 12 像素；高栏 500×80 每侧 16.8 像素
  const val = (w, h) => adjOf(bandsOf(on({ title: 'v', row: [bandPanel(w, h), filler] }))[0]);
  assert.equal(val(500, 28), 60000); assert.equal(val(100, 80), 15000); assert.equal(val(500, 80), 21000);
});

test('栏名、字号不影响斜边：20 万个换行、各种强调标记写法、字号写成字符串或乱值，开不开都不抛错；同一个框的调节值都相同', () => {
  const texts = ['甲\n'.repeat(200000) + '乙', '**{r:甲}**', '{r:**甲**}', '{b:{r:甲}}', '**', '{r:', '}{', '{y:{k:甲}}乙**丙', '', '⑳'.repeat(50)];
  const sizes = [undefined, '24', 'abc', NaN, Infinity, -3, 0, {}, 2, 200];
  const want = bandFormula(100, 80);
  for (const text of texts) for (const sz of sizes) {
    const spec = { title: '鲁棒', row: [bandPanel(100, 80, { text, ...(sz === undefined ? {} : { sz }) }), filler] };
    let a, b;
    assert.doesNotThrow(() => { a = off(spec); }, '不开');
    assert.doesNotThrow(() => { b = on(spec); }, '开');
    assert.equal(adjOf(bandsOf(b)[0]), want, `${JSON.stringify(text).slice(0, 20)} ${String(sz)}`);
    assert.deepEqual(b.reports, a.reports);
  }
});

test('面板自己写了底色时不换：深色底面板里灰、蓝、红渐隐栏头（宽 140、高 80、17 号字、六个字）开了与不开逐字节相同', () => {
  for (const hs of FADES) {
    const spec = { title: '深底', row: [{ type: 'panel', size: 140, frame: 'fill', fill: '262626', head: { text: '田田田田田田', style: hs, h: 80, sz: 17 }, body: { type: 'text', items: ['正文'] } }, filler] };
    const a = off(spec), b = on(spec);
    assert.ok(b.buffer.equals(a.buffer), hs); assert.deepEqual(b.reports, a.reports);
  }
});

test('底色按层记账：外层带底色时内层面板的栏头不换；同页不带底色的面板照常换；带底色的面板画完后，后面的面板不受影响；fill 写 none、空串、不写照常换，浅色也不换', () => {
  const fade = (text, extra = {}) => ({ type: 'panel', head: { text, style: 'fade-gray' }, body: { type: 'text', items: ['正文'] }, ...extra });
  const nested = (fill) => ({ type: 'panel', frame: 'fill', fill, body: { col: [fade('内层一'), { type: 'panel', body: fade('内层二') }] } });
  // 带底色的外层在前，不带底色的在后；再来一个带底色的外层
  const spec = { title: '嵌套', row: [nested('262626'), fade('后面的'), nested('1F4E79'), fade('最后的')] };
  const a = off(spec), b = on(spec);
  assert.equal(onlyBand(a, b), 2, '只有两个不带底色的面板换了');
  const changed = shapesOf(slides(b)[0]).filter(s => /prst="trapezoid"/.test(s) && /name="两端渐隐色条 /.test(s)).map(s => s.match(/<a:t>([^<]*)<\/a:t>/)[1]);
  assert.deepEqual(changed, ['后面的', '最后的']);
  assert.deepEqual(b.reports, a.reports);
  // fill 写 none、空串、不写：照常换；写浅色（F2F2F2）、深色：保守处理，不换
  for (const [fill, want] of [['none', 1], ['', 1], [undefined, 1], ['F2F2F2', 0], ['262626', 0]]) {
    const p = { title: 'fill', row: [{ ...fade('方案'), frame: 'fill', ...(fill === undefined ? {} : { fill }) }, filler] };
    const x = off(p), y = on(p);
    assert.equal(onlyBand(x, y), want, JSON.stringify(fill));
    if (!want) assert.ok(y.buffer.equals(x.buffer), JSON.stringify(fill));
  }
  // 别的框样式（线框、圆角、虚线、浅底、阴影）带了底色同样不换
  for (const frame of ['line', 'round', 'dash', 'soft', 'shadow']) {
    const p = { title: frame, row: [{ ...fade('方案'), frame, fill: '262626' }, filler] };
    assert.ok(on(p).buffer.equals(off(p).buffer), frame);
  }
});

// ---------- 服务层 ----------
function fixture(t, { installed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-teamstyle2-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d2 = path.join(dir, 'ppt-team-materials2'); fs.mkdirSync(d2);
  fs.writeFileSync(path.join(d2, 'team-materials.pptx'), '不读');
  if (installed) fs.writeFileSync(path.join(d2, 'installed.json'), installed === 'broken' ? '{坏' : JSON.stringify({ version: '1.0.0', count: 3 }));
  const env = G.fakePpt(dir);
  env.ppt.materials2 = new PptMaterialsPack2(env.ppt.a, {}); env.ppt.materials2.roots = () => [dir];
  const make = new PptMake(env.ppt); env.ppt.make = make;
  return { make, asks: env.asks, dir, d2 };
}
const BASE = ['materials', 'allowedImageDirs'];

test('服务层：第二期装好才同时带 teamRoof、teamBand；没装、安装记录损坏、读状态抛错、没有第二期入口都不带，键与 v5.6.334 相同', t => {
  const ok = fixture(t);
  assert.deepEqual(Object.keys(ok.make.buildOptions()), [...BASE, 'teamRoof', 'teamBand']);
  assert.equal(ok.make.buildOptions().teamBand, true); assert.equal(ok.make.buildOptions().teamRoof, true);
  const none = fixture(t, { installed: false }); assert.deepEqual(Object.keys(none.make.buildOptions()), BASE);
  const broken = fixture(t, { installed: 'broken' }); assert.equal(broken.make.ppt.materials2.status().broken, true);
  assert.deepEqual(Object.keys(broken.make.buildOptions()), BASE);
  const boom = fixture(t); boom.make.ppt.materials2.status = () => { throw new Error('坏'); };
  assert.deepEqual(Object.keys(boom.make.buildOptions()), BASE);
  const missing = fixture(t); missing.make.ppt.materials2 = undefined;
  assert.deepEqual(Object.keys(missing.make.buildOptions()), BASE);
  // 只装了模板库（第一期）、没装第二期：不带
  const only1 = fixture(t, { installed: false }); only1.make.ppt.materials = { status: () => ({ installed: { version: '1.0.0' } }) };
  assert.deepEqual(Object.keys(only1.make.buildOptions()), BASE);
});

test('服务层：一页同时有屋顶和渐隐栏头，装了第二期时渐隐栏头是梯形标题带、不带编号的屋顶栏头是团队素材款，没装时都是原生；报告相同', t => {
  const a = fixture(t), b = fixture(t, { installed: false });
  // 固定一页同时有屋顶栏头（不带编号 2 个、带编号 1 个）和三种颜色渐隐栏头的页
  const spec = { title: '混合', row: [
    { type: 'panel', head: { text: '现状', style: 'roof' }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '分析', style: 'roof', num: 2 }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '方案', style: 'roof' }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '问题', style: 'fade-gray' }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '对策', style: 'fade-blue', num: 1 }, body: { type: 'text', items: ['正文'] } },
    { type: 'panel', head: { text: '效果', style: 'fade-red' }, body: { type: 'text', items: ['正文'] } },
  ] };
  const r1 = a.make.render(spec, { name: '虚构' }), r2 = b.make.render(spec, { name: '虚构' });
  assert.deepEqual(r1.reports, r2.reports);
  const nat = { buffer: fs.readFileSync(r2.path) }, team = { buffer: fs.readFileSync(r1.path) };
  // 没装第二期 = 引擎两个开关都不开
  const want = engine.build(spec, { ...b.make.buildOptions(), delivery: true });
  assert.deepEqual(slides(nat), slides(want));
  const roofOnly = engine.build(spec, { ...b.make.buildOptions(), delivery: true, teamRoof: true });
  assert.equal(onlyBand(roofOnly, team), 3, '三个渐隐栏头都换');
  // 正向核屋顶：不带编号的 2 个是团队素材款（D0D0D0→FFFFFF），带编号的 1 个和没装时一样
  const roofs = x => shapesOf(slides(x)[0]).filter(s => /name="屋顶栏头 /.test(s));
  const TEAM = '<a:gsLst><a:gs pos="0"><a:srgbClr val="D0D0D0"></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"></a:srgbClr></a:gs></a:gsLst>';
  assert.equal(roofs(team).length, 3);
  assert.deepEqual(roofs(team).map(s => s.includes(TEAM)), [true, false, true]);
  assert.equal(roofs(team)[1], roofs(nat)[1]);
  assert.ok(roofs(nat).every(s => !s.includes(TEAM)));
});
