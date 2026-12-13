'use strict';
// 做页默认风格（2026-12-12）：三类语义色调色板、{y:} 兼容、交付模式去空图框、审美体检三条提醒。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const engine = require('../core/company-assistant/ppt-make-engine');
const { PPT_MAKE_INSTRUCTIONS } = require('../core/company-assistant/ppt-instructions');

const SK_DIR = path.join(__dirname, '../core/company-assistant/ppt-make-skeletons');
const slide = (spec, opts) => engine.buildSlide(spec, opts || {});
const colorsOf = xml => new Set([...xml.matchAll(/srgbClr val="([0-9A-F]{6})"/g)].map(m => m[1]));
// 取名为 name 的形状的宽（px）
const shapeW = (xml, name) => { const m = xml.match(new RegExp(`name="${name} \\d+"[\\s\\S]*?<a:ext cx="(\\d+)"`)); return m ? Number(m[1]) / 9525 : null; };

test('调色板：默认强调红、{b:} 深蓝，不再出现旧深红与纯蓝', () => {
  const { xml } = slide({ title: '现状：时延偏高', col: [{ type: 'text', items: ['时延 {r:XX} ms', '方案 {b:A → B}'] }] });
  const cs = colorsOf(xml);
  assert.ok(cs.has('C7000B'));
  assert.ok(cs.has('1F4E79'));
  assert.ok(!cs.has('C00000'));
  assert.ok(!cs.has('0000FF'));
});

test('{y:} 兼容：老页面照常生成，按红字加粗、不画黄底，也不报错', () => {
  const { xml, report } = slide({ title: '现状：时延偏高', col: [{ type: 'text', items: ['提升 {y:XX}'] }] });
  assert.doesNotMatch(xml, /<a:highlight>/);
  assert.doesNotMatch(xml, /FFFF00/);
  assert.match(xml, /b="1" dirty="0"><a:solidFill><a:srgbClr val="C7000B"\/><\/a:solidFill>[^]*?<a:t>XX<\/a:t>/);
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
});

test('交付模式：没贴图的图位不画灰框，同一行的文字拿到让出来的空间；图位仍记进待贴图位', () => {
  const spec = { title: '现状：时延偏高', row: [{ type: 'image', placeholder: '时延曲线' }, { type: 'text', items: ['要点一'] }] };
  const draft = slide(spec), out = slide(spec, { delivery: true });
  assert.match(draft.xml, /贴图：时延曲线/);
  assert.doesNotMatch(out.xml, /贴图：|FAFAFA|图位（待贴图）/);
  assert.ok(shapeW(out.xml, '要点') > shapeW(draft.xml, '要点') * 1.8, '文字占满整行');
  assert.deepEqual(out.report.imageSlots, ['时延曲线']);
  assert.equal(out.report.notices.length, 1);
  assert.match(out.report.notices[0], /1 处图位没贴图（时延曲线）/);
  // 空图位提醒不进 warnings：warnings 会回给 AI 自动修改，AI 会删掉图位
  assert.equal(out.report.warnings.length, 0);
  assert.equal(draft.report.notices.length, 0);
});

test('交付模式：卡片里的图位、只装空图位的行列一并去掉；贴了图的不受影响', () => {
  const spec = { title: '现状：时延偏高', row: [
    { type: 'card', title: '卡片', items: ['要点'], image: { placeholder: '卡片配图' } },
    { col: [{ type: 'image', placeholder: '甲' }, { type: 'image', placeholder: '乙' }] },
  ] };
  const out = slide(spec, { delivery: true });
  assert.doesNotMatch(out.xml, /贴图：/);
  assert.deepEqual(out.report.imageSlots.sort(), ['乙', '卡片配图', '甲'].sort());
  // 卡片独占整行（第二列整列都是空图位，被移除）
  assert.ok(shapeW(out.xml, '卡片框') > 1100);
});

test('体检：调色板以外的颜色给提醒，自带主题的页面不查', () => {
  const r1 = slide({ title: '现状：时延偏高', col: [{ type: 'text', items: ['状态 {g:正常}'] }] }).report;
  assert.ok(r1.warnings.some(w => /调色板以外的颜色（绿 #00B050）/.test(w)), r1.warnings.join('|'));
  const r2 = slide({ title: '现状：时延偏高', col: [{ type: 'tag', t: '方向', color: 'teal' }, { type: 'text', items: ['要点'] }] }).report;
  assert.ok(!r2.warnings.some(w => /调色板/.test(w)), '旧写法 teal 胶囊已收进深蓝');
  const r3 = slide({ title: '现状：时延偏高', theme: { accent: '00B050' }, col: [{ type: 'text', items: ['状态 {g:正常}'] }] }).report;
  assert.ok(!r3.warnings.some(w => /调色板|浅色底/.test(w)));
});

test('体检：显式浅色底照画但给提醒；默认面板是细线框、不提醒', () => {
  const body = { type: 'text', items: ['要点一', '要点二'] };
  const soft = slide({ title: '现状：时延偏高', row: [{ type: 'panel', head: { text: '栏', style: 'roof' }, frame: 'soft', body }] });
  assert.ok(soft.report.warnings.some(w => /文字下面垫了浅色底/.test(w)), soft.report.warnings.join('|'));
  assert.match(soft.xml, /F2F2F2/, '用户显式写的 soft 照画');
  const def = slide({ title: '现状：时延偏高', row: [{ type: 'panel', head: { text: '栏', style: 'roof' }, body }] });
  assert.ok(!def.report.warnings.some(w => /浅色底/.test(w)), def.report.warnings.join('|'));
  assert.match(def.xml, /name="面板框 \d+"/);
  const flow = slide({ title: '现状：时延偏高', col: [{ type: 'flow', nodes: ['甲', { t: '乙', hl: 'yellow' }, { t: '丙', hl: 'red' }] }] });
  assert.ok(!flow.report.warnings.some(w => /浅色底|调色板/.test(w)), flow.report.warnings.join('|'));
});

test('写法规则第④条：不再提黄底，改为红、深蓝、不用底色', () => {
  const line = PPT_MAKE_INSTRUCTIONS.split('\n').find(l => l.startsWith('④'));
  assert.doesNotMatch(line, /黄底|\{y:/);
  assert.match(line, /\{r:…\} 标红/);
  assert.match(line, /\{b:…\} 标深蓝/);
  assert.match(line, /不用底色/);
});

test('23 个内置骨架：示意页和交付版都没有黄底、纯蓝、旧深红，也不触发调色板和浅色底提醒', () => {
  const files = fs.readdirSync(SK_DIR).filter(f => f.endsWith('.json'));
  assert.ok(files.length >= 23);
  for (const f of files) {
    const spec = JSON.parse(fs.readFileSync(path.join(SK_DIR, f), 'utf8'));
    for (const delivery of [false, true]) {
      const { xml, report } = slide(spec, { delivery });
      for (const bad of ['FFFF00', '0000FF', 'C00000', 'FFF2CC']) assert.ok(!xml.includes(`val="${bad}"`), `${f} ${bad}`);
      assert.ok(!report.warnings.some(w => /调色板|浅色底/.test(w)), `${f}: ${report.warnings.join('|')}`);
      if (delivery) assert.doesNotMatch(xml, /贴图：/, f);
    }
  }
});

// ---------- 返工 r1（2026-12-12）：审查 M1–M4、L1、L2 与调色板跟随主题 ----------
const os = require('node:os');
const shapeHs = (xml, name) => [...xml.matchAll(new RegExp(`name="${name} \\d+"[\\s\\S]*?<a:ext cx="\\d+" cy="(\\d+)"`, 'g'))].map(m => Number(m[1]) / 9525);
// 形状自身填充段（<p:spPr> 到线条定义之前）
const fillsOf = (xml, name) => [...xml.matchAll(new RegExp(`name="${name} \\d+"[\\s\\S]*?<p:spPr>([\\s\\S]*?)(?:<a:ln|</p:spPr>)`, 'g'))].map(m => m[1]);
// 1×1 PNG
const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('交付模式：贴了合法图的图位照常嵌图，不进待贴图位、不触发重排', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-style-img-'));
  try {
    const p = path.join(dir, 'a.png'); fs.writeFileSync(p, PNG1);
    const spec = { title: '现状：时延偏高', row: [{ type: 'image', path: p, placeholder: '时延曲线' }, { type: 'text', items: ['要点一'] }] };
    const opts = { allowedImageDirs: [dir] };
    const draft = slide(spec, opts), out = slide(spec, Object.assign({ delivery: true }, opts));
    assert.match(out.xml, /<p:pic>/);
    assert.deepEqual(out.report.imageSlots, []);
    assert.equal(out.report.notices.length, 0);
    assert.equal(out.report.warnings.length, 0, out.report.warnings.join('|'));
    assert.equal(shapeW(out.xml, '要点'), shapeW(draft.xml, '要点'), '有图时文字宽度不变');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('交付模式：只装空图位的面板、纯图卡片整块去掉，不留空壳框', () => {
  const spec = { title: '现状：时延偏高', row: [
    { type: 'panel', head: '架构图', body: { type: 'image', placeholder: '架构' } },
    { type: 'card', image: { placeholder: '配图' } },
    { type: 'panel', head: '要点栏', body: { type: 'text', items: ['要点一'] } },
  ] };
  const draft = slide(spec), out = slide(spec, { delivery: true });
  assert.equal((draft.xml.match(/name="面板框 \d+"/g) || []).length, 2);
  assert.equal((out.xml.match(/name="面板框 \d+"/g) || []).length, 1);
  assert.doesNotMatch(out.xml, /name="卡片框 \d+"|架构图/);
  assert.ok(shapeW(out.xml, '面板框') > 1100, '文字面板占满整行');
  assert.deepEqual(out.report.imageSlots, ['架构', '配图']);
});

test('交付模式：待贴图位顺序与版面顺序一致', () => {
  const spec = { title: '现状：时延偏高', row: [
    { type: 'panel', head: '左', body: { col: [{ type: 'text', items: ['要点'] }, { type: 'image', placeholder: '左图' }] } },
    { type: 'image', placeholder: '右图' },
  ] };
  assert.deepEqual(slide(spec).report.imageSlots, ['左图', '右图']);
  assert.deepEqual(slide(spec, { delivery: true }).report.imageSlots, ['左图', '右图']);
});

test('交付模式：竖排里去掉空图位的块按比例让出高度；横排夹箭头也照让', () => {
  const imgPanel = t => ({ type: 'panel', head: t, body: { col: [{ type: 'image', placeholder: t + '图' }, { type: 'text', items: ['要点'] }] } });
  const spec = { title: '现状：时延偏高', col: [
    { row: [imgPanel('甲'), { type: 'arrow' }, imgPanel('乙')] },
    { type: 'panel', head: '丙', body: { type: 'text', items: ['要点'] } },
  ] };
  const d = shapeHs(slide(spec).xml, '面板框'), o = shapeHs(slide(spec, { delivery: true }).xml, '面板框');
  assert.equal(d.length, 3); assert.equal(o.length, 3);
  assert.ok(Math.abs(d[0] - d[2]) < 20, `示意页两排接近等高：${d.map(Math.round)}`);
  assert.ok(o[0] < o[2] * 0.8, `交付版空图排让高：${o.map(Math.round)}`);
});

test('交付模式：越界路径的提示不说「已保留占位框」', () => {
  const out = slide({ title: '现状：时延偏高', row: [{ type: 'panel', head: '图', body: { type: 'image', path: 'C:/not-allowed/x.png' } }, { type: 'text', items: ['要点'] }] }, { delivery: true });
  assert.ok(out.report.warnings.length >= 1);
  assert.ok(out.report.warnings.every(w => !/已保留待贴图占位框/.test(w)), out.report.warnings.join('|'));
});

test('体检：深色表头、深灰表头、结论红条不误报浅色底或调色板', () => {
  const r = slide({ title: '现状：时延偏高', col: [
    { type: 'table', headStyle: 'dark', head: ['项', '值'], rows: [['甲', '1'], ['乙', '2']] },
    { type: 'table', head: ['项', '值'], rows: [['甲', '1']] },
    { type: 'bar', t: '结论：时延下降' },
  ] }).report;
  assert.ok(!r.warnings.some(w => /浅色底|调色板/.test(w)), r.warnings.join('|'));
});

test('深色主题：燕尾、流程、路线格保留卡片底，字色跟调色板，不出现默认深字', () => {
  const theme = { bg: '0F223D', accent: 'E60012' };
  const { xml } = slide({ title: '现状：时延偏高', theme, col: [
    { type: 'chevrons', items: ['一', '二', '三'], now: 1 },
    { type: 'flow', nodes: ['甲', { t: '乙', hl: 'red' }, '丙'] },
    { type: 'grid', cols: ['一', '二'], rows: [{ head: '行', cells: ['**标题**\n说明', '格'] }], now: 0 },
  ] });
  assert.ok(!xml.includes('val="262626"'), '默认深字不应出现在深色底上');
  assert.ok(!xml.includes('val="C7000B"'), '强调色跟主题');
  for (const name of ['燕尾进程条', '格']) {
    const fs1 = fillsOf(xml, name);
    assert.ok(fs1.length && fs1.every(s => /solidFill/.test(s)), `${name} 保留卡片底`);
  }
  const flowFills = fillsOf(xml, '流程块');
  assert.equal(flowFills.filter(s => /solidFill/.test(s)).length, 2, '普通流程块保留卡片底');
});

test('默认白底：燕尾、流程、路线格仍是细线框、不垫底', () => {
  const { xml } = slide({ title: '现状：时延偏高', col: [
    { type: 'chevrons', items: ['一', '二'], now: 0 },
    { type: 'flow', nodes: ['甲', '乙'] },
    { type: 'grid', cols: ['一', '二'], rows: [{ head: '行', cells: ['格', '格'] }] },
  ] });
  assert.ok(fillsOf(xml, '流程块').every(s => /noFill/.test(s)));
  assert.ok(fillsOf(xml, '格').every(s => /noFill/.test(s)));
  const ch = fillsOf(xml, '燕尾进程条'); assert.equal(ch.filter(s => /solidFill/.test(s)).length, 1, '只有当前步垫红底'); assert.equal(ch.length, 4);
});

test('强调色跟主题：时间轴、大数字、路线格、公式、箭头不写死红色；箭头纯色、公式用雅黑', () => {
  const { xml } = slide({ title: '现状：时延偏高', theme: { accent: '2E8B57' }, col: [
    { type: 'timeline', nodes: [{ label: '一', t: '甲' }, { label: '二', t: '乙' }], now: 1 },
    { row: [{ type: 'bignum', value: '30%', label: '提升' }, { type: 'arrow', color: 'red' }, { type: 'text', items: ['要点'] }] },
    { type: 'grid', cols: ['一', '二'], rows: [{ head: '行', cells: ['★格', '格'] }], sub: ['甲', '乙'] },
    { type: 'formula', parts: ['y = ', { t: 'a·x', n: 1, label: '增益' }] },
  ] });
  assert.ok(!xml.includes('val="C7000B"'), '不应出现默认红');
  assert.ok(xml.includes('val="2E8B57"'));
  assert.doesNotMatch(xml, /Cambria Math/);
  const arrows = [...xml.matchAll(/name="(?:尖角|下箭头) \d+"[\s\S]*?<\/p:spPr>/g)].map(x => x[0]);
  assert.ok(arrows.length && arrows.every(s => !/gradFill/.test(s) && /2E8B57/.test(s)), '箭头纯色且跟强调色');
});

// 带主题时普通流程块靠卡片底色区分；显式写了与背景亮度接近的 fill（如白块落在白底）时要留细框，否则块的边界看不出来（2026-12-12）
test('流程链：带主题且 fill 与背景接近时普通块留细框；其余写法与改前逐字节一致', () => {
  const crypto = require('node:crypto'), h = b => crypto.createHash('sha256').update(b).digest('hex');
  const nodes = ['输入', { t: '环节', hl: 'red' }, '输出'];
  const themed = { accent: 'C7000B', secondary: '1F4E79' };
  const { xml } = slide({ title: '方案：三步流程', theme: themed, col: [{ type: 'flow', fill: 'FFFFFF', nodes }] });
  const blocks = [...xml.matchAll(/name="流程块 \d+"[\s\S]*?<\/p:spPr>/g)].map(m => m[0]);
  assert.equal(blocks.length, 3);
  [0, 2].forEach(i => assert.match(blocks[i], /<a:solidFill><a:srgbClr val="FFFFFF"\/><\/a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="BFBFBF"\/>/, '普通块白底加细框'));
  assert.match(slide({ title: '方案：三步流程', theme: themed, col: [{ type: 'flow', fill: 'F2F2F2', nodes }] }).xml, /name="流程块 \d+"[\s\S]*?<a:srgbClr val="F2F2F2"\/><\/a:solidFill><a:ln w="9525">/, '接近白底的浅灰也留框');
  // 以下三种与 d8bb80820 逐字节一致：不带主题；带主题没写 fill（卡片底色）；深色底上的白块（本来就看得清）
  assert.equal(h(engine.build({ title: '方案：三步流程', col: [{ type: 'flow', fill: 'FFFFFF', nodes }] }).buffer), 'c539fa47885f84cb56e5a2ca277f630ea43f66c8f37a6c47727ed18629c0b45d');
  assert.equal(h(engine.build({ title: '方案：三步流程', theme: themed, col: [{ type: 'flow', nodes }] }).buffer), '474dafd3bbc4131d70e1232cf7fa31749d6e6a494618cb47acca263693d60994');
  assert.equal(h(engine.build({ title: '方案：三步流程', theme: { bg: '0B1F33', accent: 'F2A900' }, col: [{ type: 'flow', fill: 'FFFFFF', nodes }] }).buffer), 'd3562b1ef6c3aa425253428c4eeeb151a11f52f3f8dcd9275df8a7fa5f6f9a55');
});
