'use strict';
// 做页研发图形（2026-12-12）：漏斗、调换弯箭头、台阶、二维坐标区、曲线不画刻度、说明框贴节点、竖向时间轴。
// 每个组件锁：形状数量、不出界、文字不溢出、颜色跟主题；写错时报人话错误；老页面生成结果逐字节不变。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const engine = require('../core/company-assistant/ppt-make-engine');
const { PPT_MAKE_INSTRUCTIONS } = require('../core/company-assistant/ppt-instructions');

const EMU = 9525;
const THEME = { accent: '0F9D58', secondary: '6A1B9A' };
const slide = (spec, opts) => engine.buildSlide(spec, opts || {});
const page = (body, extra) => Object.assign({ title: '示意：一句结论', col: [body] }, extra || {});
const count = (xml, name) => (xml.match(new RegExp(`name="${name} \\d+"`, 'g')) || []).length;
// 所有形状与连线的外框（px）
// 只取标题线之后的正文形状
const boxes = xml => [...xml.slice(xml.indexOf('</p:cxnSp>')).matchAll(/<a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/g)]
  .map(m => ({ x: m[1] / EMU, y: m[2] / EMU, w: m[3] / EMU, h: m[4] / EMU }))
  .filter(b => b.w || b.h);
// 正文区：左右各 30px 边距，标题线以下到底部 14px
const inBody = b => b.x >= 29 && b.y >= 70 && b.x + b.w <= 1251 && b.y + b.h <= 707;
const noOverflow = r => assert.ok(!r.warnings.some(w => /放不下|太挤|挤在一起/.test(w)), r.warnings.join('|'));

const SAMPLES = {
  funnel: { type: 'funnel', items: [{ t: '层一', note: '一句旁注' }, { t: '层二', note: '一句旁注' }, '层三', { t: '目标', sub: '一句话', hl: true, note: '收敛到 {r:XX}' }] },
  swap: { type: 'flow', size: 150, swap: { from: 2, to: 3, label: '调换环节二与环节三' }, nodes: ['输入', '环节一', '环节二', '环节三', '输出'] },
  steps: { type: 'steps', now: 1, items: [{ t: '级别一', sub: '目标 XX' }, { t: '级别二', sub: '目标 XX' }, { t: '级别三', sub: '目标 XX' }, { t: '级别四', sub: '目标 XX' }] },
  quadrant: { type: 'quadrant', x: '维度二', y: '维度一', quads: ['象限一', { t: '象限二', hl: true }, '象限三', { t: '象限四', sub: '暂不投入' }],
    bubbles: [{ x: 0.2, y: 0.8, t: '对象甲' }, { x: 0.75, y: 0.7, t: '对象乙', size: 1, hl: true }, { x: 0.3, y: 0.2, t: '对象丙' }] },
  ticks: { type: 'curve', ticks: false, xlabels: ['一', '二', '三', '四'], series: [{ color: 'red', points: [3, 1, 4, 6] }] },
  callouts: { type: 'curve', ticks: false, xlabels: ['一', '二', '三', '四', '五'], series: [{ color: 'red', w: 3, points: [3, 1, 2.6, 4.2, 7] }],
    callouts: [{ at: 0, t: '起点\n做了什么' }, { at: 1, t: '低谷\n卡点' }, { at: 2, t: '优化一\n做了什么' }, { at: 3, t: '优化二\n做了什么' }, { at: 4, t: '终点\n达成 XX', hl: true }] },
  vtimeline: { type: 'vtimeline', now: 1, nodes: [{ label: '阶段一', t: '一句说明' }, { label: '阶段二', t: '一句说明' }, { label: '阶段三', t: '一句说明' }] },
};

test('漏斗：每层一个预设梯形（上下翻转）加一个文字框，有旁注的层带虚线引线；不出界、不溢出', () => {
  const { xml, report } = slide(page(SAMPLES.funnel));
  assert.equal(count(xml, '漏斗层'), 4);
  assert.equal(count(xml, '漏斗层文字'), 4);
  assert.equal(count(xml, '漏斗说明'), 3);
  assert.equal((xml.match(/prst="trapezoid"/g) || []).length, 4);
  assert.equal((xml.match(/flipV="1"><a:off[^>]*\/><a:ext[^>]*\/><\/a:xfrm><a:prstGeom prst="trapezoid"/g) || []).length, 4);
  // 自上而下逐层收窄
  const ws = [...xml.matchAll(/name="漏斗层 \d+"[\s\S]*?<a:ext cx="(\d+)"/g)].map(m => Number(m[1]));
  assert.ok(ws.every((w, i) => !i || w < ws[i - 1]), ws.join(','));
  assert.ok(boxes(xml).every(inBody));
  noOverflow(report);
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
});

test('调换弯箭头：流程链上方一个预设弧形，两端带箭头，落在两个环节之间；说明文字在弧上方', () => {
  const { xml, report } = slide(page(SAMPLES.swap));
  assert.equal(count(xml, '调换弯箭头'), 1);
  assert.match(xml, /prst="arc"><a:avLst><a:gd name="adj1" fmla="val 10800000"\/><a:gd name="adj2" fmla="val 0"\/>/);
  assert.match(xml, /name="调换弯箭头[\s\S]*?<a:headEnd type="triangle"\/><a:tailEnd type="triangle"/);
  assert.equal(count(xml, '调换说明'), 1);
  assert.equal(count(xml, '流程块'), 5);
  const am = xml.match(/name="调换弯箭头 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)"/), arc = { x: am[1] / EMU, y: am[2] / EMU, w: am[3] / EMU };
  const nodes = [...xml.matchAll(/name="流程块 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)"/g)].map(m => ({ x: m[1] / EMU, y: m[2] / EMU, w: m[3] / EMU }));
  assert.ok(Math.abs(arc.x - (nodes[2].x + nodes[2].w / 2)) < 1 && Math.abs(arc.x + arc.w - (nodes[3].x + nodes[3].w / 2)) < 1, '两端在两个环节中点');
  assert.ok(arc.y < nodes[2].y, '弧在流程链上方');
  assert.ok(boxes(xml).every(inBody));
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
  // 序号写成数组也行，顺序无关
  assert.equal(count(slide(page({ type: 'flow', swap: [3, 1], nodes: ['甲', '乙', '丙', '丁'] })).xml, '调换弯箭头'), 1);
});

test('台阶：逐级升高，当前级强调色、之后虚线框，上方一条带箭头的连线且不压台阶', () => {
  const { xml, report } = slide(page(SAMPLES.steps));
  assert.equal(count(xml, '台阶'), 4);
  assert.equal(count(xml, '台阶文字'), 4);
  const st = [...xml.matchAll(/name="台阶 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"/g)].map(m => ({ x: m[1] / EMU, y: m[2] / EMU, w: m[3] / EMU, h: m[4] / EMU }));
  assert.ok(st.every((s, i) => !i || (s.h > st[i - 1].h && s.y < st[i - 1].y)), '逐级升高');
  assert.ok(st.every(s => Math.abs(s.y + s.h - (st[0].y + st[0].h)) < 0.5), '底边对齐');
  const blocks = [...xml.matchAll(/name="台阶 \d+"[\s\S]*?<\/p:sp>/g)].map(m => m[0]);
  assert.match(blocks[0], /<a:solidFill><a:srgbClr val="1F4E79"/);
  assert.match(blocks[1], /<a:solidFill><a:srgbClr val="C7000B"/);
  assert.match(blocks[2], /<a:noFill\/><a:ln[^>]*><a:solidFill><a:srgbClr val="1F4E79"\/><\/a:solidFill><a:prstDash val="dash"/);
  // 连线：最后一条连接线带箭头，整条在各级顶边之上
  const ln = [...xml.matchAll(/<p:cxnSp>[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>[\s\S]*?<\/p:cxnSp>/g)].pop();
  assert.match(ln[0], /tailEnd type="triangle"/);
  const x1 = ln[1] / EMU, y2 = ln[2] / EMU, w = ln[3] / EMU, y1 = y2 + ln[4] / EMU; // 由左下到右上
  st.forEach(s => { const yAt = x => y1 + (y2 - y1) * (x - x1) / w; const x = Math.max(x1, Math.min(x1 + w, s.x)); assert.ok(yAt(x) < s.y, '连线在台阶上方'); });
  assert.ok(boxes(xml).every(inBody));
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
});

test('二维坐标区：两条带箭头的轴、轴名、象限虚线与象限名、气泡与标签都在区内', () => {
  const { xml, report } = slide(page(SAMPLES.quadrant));
  const lines = (xml.match(/<p:cxnSp>/g) || []).length;
  assert.equal(lines, 1 + 2 + 2, '标题线 + 两条轴 + 两条象限分隔');
  assert.equal((xml.match(/prstDash val="dash"/g) || []).length, 2);
  assert.equal((xml.match(/tailEnd type="triangle"/g) || []).length, 2);
  assert.equal(count(xml, '纵轴名'), 1);
  assert.equal(count(xml, '横轴名'), 1);
  assert.equal(count(xml, '象限名'), 4);
  assert.equal(count(xml, '气泡'), 3);
  assert.equal(count(xml, '气泡标签'), 3);
  assert.match(xml, /name="气泡 \d+"[\s\S]*?<a:srgbClr val="C7000B"><a:alpha val="80000"\/>/, '重点气泡用强调色');
  const bub = [...xml.matchAll(/name="气泡 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)"/g)].map(m => ({ x: m[1] / EMU + m[3] / EMU / 2, y: m[2] / EMU + m[3] / EMU / 2 }));
  assert.ok(bub[0].x < bub[1].x && bub[0].y < bub[2].y, '坐标 0–1 换算：x 越大越右，y 越大越上');
  assert.ok(boxes(xml).every(inBody));
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
  // 不写象限时只画轴和气泡
  const plain = slide(page({ type: 'quadrant', x: '横', y: '纵', bubbles: [{ x: 0.5, y: 0.5, t: '点' }] })).xml;
  assert.equal(count(plain, '象限名'), 0);
  assert.equal((plain.match(/prstDash val="dash"/g) || []).length, 0);
});

test('曲线 ticks:false：不画网格和刻度数字，只留两条轴；默认仍画刻度', () => {
  const off = slide(page(SAMPLES.ticks)), on = slide(page(Object.assign({}, SAMPLES.ticks, { ticks: undefined })));
  assert.equal((off.xml.match(/E7E6E6/g) || []).length, 0, '没有网格线');
  assert.equal((on.xml.match(/E7E6E6/g) || []).length, 4);
  const nums = x => [...x.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]).filter(t => /\d/.test(t));
  assert.deepEqual(nums(off.xml), []);
  assert.equal(nums(on.xml).length, 5);
  assert.ok(boxes(off.xml).filter(b => b.w < 200).every(b => b.x >= 0 && b.x + b.w <= 1280));
  assert.equal(off.report.warnings.length, 0);
});

test('说明框贴节点：每个说明框带一条引线连到节点，框不出图、互不重叠、不压曲线点', () => {
  const { xml, report } = slide(page(SAMPLES.callouts));
  assert.equal(count(xml, '说明框'), 5);
  assert.equal(count(xml, '说明文字'), 5);
  const cs = [...xml.matchAll(/name="说明框 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"/g)].map(m => ({ x: m[1] / EMU, y: m[2] / EMU, w: m[3] / EMU, h: m[4] / EMU }));
  const dots = [...xml.matchAll(/name="点 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)"/g)].map(m => ({ x: m[1] / EMU, y: m[2] / EMU, w: m[3] / EMU, h: m[3] / EMU }));
  const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  cs.forEach((a, i) => cs.forEach((b, j) => i < j && assert.ok(!hit(a, b), `说明框 ${i} 与 ${j} 重叠`)));
  cs.forEach(a => dots.forEach(d => assert.ok(!hit(a, d), '说明框压到曲线点')));
  assert.ok(cs.every(inBody));
  // 引线：一头在节点上，另一头在说明框边上，长度不超过 60px
  const leads = [...xml.matchAll(/<p:cxnSp>[\s\S]*?<a:ext cx="(\d+)" cy="(\d+)"\/>[\s\S]*?<\/p:cxnSp>/g)].slice(-5).map(m => Math.hypot(m[1] / EMU, m[2] / EMU));
  assert.ok(leads.every(l => l > 0 && l < 60), leads.join(','));
  assert.match(xml, /name="说明框 \d+"[\s\S]*?<a:ln w="15875"><a:solidFill><a:srgbClr val="C7000B"/, '重点说明框红框');
  noOverflow(report);
  // 挤在一起时提醒，而不是悄悄叠在一起
  const crowded = slide(page({ type: 'curve', ticks: false, size: 160, series: [{ points: [1, 1.05, 1.1] }], callouts: [0, 1, 2, 1, 0].map(at => ({ at, t: '一段比较长的说明文字放在这里\n第二行也写长一点' })) }));
  assert.ok(crowded.report.warnings.some(w => /太挤/.test(w)), crowded.report.warnings.join('|'));
});

test('竖向时间轴：一条竖线、每个节点一个圆点，当前节点强调色且更大；both 时节点名在线左侧', () => {
  const { xml, report } = slide(page(SAMPLES.vtimeline));
  assert.equal(count(xml, '时间轴节点'), 3);
  assert.equal(count(xml, '节点名'), 3);
  assert.equal(count(xml, '节点说明'), 3);
  const dots = [...xml.matchAll(/name="时间轴节点 \d+"[\s\S]*?<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)"[\s\S]*?<\/p:sp>/g)];
  assert.equal(Number(dots[1][3]) / EMU, 16);
  assert.match(dots[1][0], /<a:solidFill><a:srgbClr val="C7000B"/);
  assert.match(dots[2][0], /<a:solidFill><a:srgbClr val="FFFFFF"/, '之后的节点空心');
  const xs = dots.map(m => Number(m[1]) / EMU + Number(m[3]) / EMU / 2);
  assert.ok(xs.every(x => Math.abs(x - xs[0]) < 0.5), '节点在同一条竖线上');
  assert.ok(boxes(xml).every(inBody));
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
  const both = slide(page(Object.assign({}, SAMPLES.vtimeline, { side: 'both' }))).xml;
  const nameX = Number(both.match(/name="节点名 \d+"[\s\S]*?<a:off x="(\d+)"/)[1]) / EMU, dotX = Number(both.match(/name="时间轴节点 \d+"[\s\S]*?<a:off x="(\d+)"/)[1]) / EMU;
  assert.ok(nameX < dotX, '节点名在线左侧');
  assert.match(both, /name="节点名 \d+"[\s\S]*?algn="r"/);
});

test('颜色跟主题：7 个组件换主题后只用主题的强调色和第二色，不再出现默认红蓝', () => {
  for (const [k, body] of Object.entries(SAMPLES)) {
    const { xml } = slide(page(body, { theme: THEME }));
    assert.ok(!/C7000B|1F4E79/.test(xml), k + ' 仍有默认红蓝');
    if (!['ticks', 'swap', 'callouts'].includes(k)) assert.match(xml, /6A1B9A/, k + ' 用了第二色');
    if (!['ticks', 'vtimeline'].includes(k)) assert.match(xml, /0F9D58/, k + ' 用了强调色');
  }
  // 默认调色板下体检不报调色板外颜色、浅色底
  for (const [k, body] of Object.entries(SAMPLES)) assert.ok(!slide(page(body)).report.warnings.some(w => /调色板以外|浅色底/.test(w)), k);
});

test('字体只用微软雅黑；文字多时自动缩字，缩到最小仍放不下就提醒', () => {
  for (const body of Object.values(SAMPLES)) {
    const { xml } = slide(page(body));
    const faces = new Set([...xml.matchAll(/typeface="([^"]+)"/g)].map(m => m[1]).filter(f => !['Wingdings', 'Arial', '+mj-lt'].includes(f)));
    assert.deepEqual([...faces], ['微软雅黑']);
  }
  const long = '很长的一段文字'.repeat(4);
  const shrink = slide({ title: '示意：一句结论', row: [{ type: 'funnel', w: 1, items: Array.from({ length: 8 }, () => '一段二十来个字的层名写在这里看看会不会缩') }, { type: 'gap', w: 4 }] });
  assert.ok(shrink.report.minFont < 16 && shrink.report.minFont >= 10, String(shrink.report.minFont));
  const over = slide(page({ type: 'funnel', size: 120, items: [long.repeat(3), long.repeat(3), long.repeat(3)] }));
  assert.ok(over.report.warnings.some(w => /漏斗层放不下（已缩到 10pt）/.test(w)), over.report.warnings.join('|'));
});

test('写错时报人话错误、不生成文件：缺数组、序号越界、坐标不在 0–1、取值不认识', () => {
  const cases = [
    [{ type: 'funnel', items: '层一' }, /漏斗 funnel 的 items 要写成数组/],
    [{ type: 'funnel', items: ['只有一层'] }, /至少要 2 项/],
    [{ type: 'funnel', items: ['甲', { x: 1 }] }, /第 2 项要写成文字/],
    [{ type: 'steps', items: ['一', '二'], now: 2 }, /台阶 steps 的 now 是当前项的序号，从 0 数到 1/],
    [{ type: 'quadrant', quads: ['一', '二', '三'] }, /至少要 4 项|正好 4 个/],
    [{ type: 'quadrant', bubbles: [{ x: 1.5, y: 0.2 }] }, /第 1 个气泡：x 要写 0–1 之间的数/],
    [{ type: 'quadrant', bubbles: [{ x: 0.5 }] }, /y 要写 0–1 之间的数/],
    [{ type: 'flow', nodes: ['甲', '乙'], swap: [0, 5] }, /swap 要写两个不同的环节序号，从 0 数到 1/],
    [{ type: 'flow', nodes: ['甲', '乙'], swap: 'a' }, /swap 写成 \[2,3\]/],
    [{ type: 'curve', series: [{ points: [1, 2] }], callouts: [{ at: 3, t: '说明' }] }, /callouts 第 1 个：at 是贴在第几个点，从 0 数到 1/],
    [{ type: 'curve', series: [{ points: [1, 2] }], callouts: [{ at: 0, series: 2, t: '说明' }] }, /series 是第几条曲线/],
    [{ type: 'vtimeline', nodes: ['一', '二'], side: 'left' }, /side 只能写/],
    [{ type: 'vtimeline', nodes: Array.from({ length: 40 }, (_, i) => '节点' + i) }, /请减少节点/],
  ];
  for (const [body, re] of cases) {
    assert.throws(() => engine.build(page(body)), err => { assert.match(err.message, re); assert.ok(err.human); return true; }, JSON.stringify(body));
  }
  // 竖排流程链写了 swap：照常生成，只提醒
  const v = slide(page({ type: 'flow', dir: 'v', nodes: ['甲', '乙'], swap: [0, 1] }));
  assert.equal(count(v.xml, '调换弯箭头'), 0);
  assert.ok(v.report.warnings.some(w => /swap 只用于横排/.test(w)));
});

test('做页入口：新组件写错时 Hub 把人话错误原样带给 AI，不落盘', () => {
  const { PptMake } = require('../core/company-assistant/ppt-make');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-shapes-'));
  try {
    const mk = Object.create(PptMake.prototype);
    mk.buildOptions = () => ({});
    assert.throws(() => mk.render(page({ type: 'steps', items: ['一'] }), { workDir: dir }), /页面说明的结构不对（台阶 steps 的 items 至少要 2 项/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Hub 预览能解析新图形：梯形、弧形、圆点进预览场景', () => {
  const { buildSlideScene } = require('../core/company-assistant/ppt-slide-preview');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-shapes-'));
  try {
    const file = path.join(dir, 'shapes.pptx');
    fs.writeFileSync(file, engine.build(Object.values(SAMPLES).map(page)).buffer);
    const prst = new Set();
    for (let p = 1; p <= Object.keys(SAMPLES).length; p++) buildSlideScene(file, p, { mediaDir: '' }).items.forEach(it => it.prst && prst.add(it.prst));
    for (const k of ['trapezoid', 'arc', 'ellipse']) assert.ok(prst.has(k), k);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('给模型的写法说明：新组件各有一段可直接照抄的 JSON，整条不超过 420 字', () => {
  const line = PPT_MAKE_INSTRUCTIONS.split('\n').find(l => l.includes('"funnel"'));
  assert.ok(line && line.length <= 420, String(line && line.length));
  for (const k of ['"funnel"', '"steps"', '"vtimeline"', '"quadrant"', '"swap"', '"ticks":false', '"callouts"']) assert.ok(line.includes(k), k);
  for (const m of line.matchAll(/\{"type"[^；（]*?\}(?=；|（|$)/g)) assert.doesNotThrow(() => JSON.parse(m[0]), m[0]);
});

test('老页面说明逐字节不变：23 个内置骨架、流程链、曲线、深色主题（含交付模式）与改前一致', () => {
  const want = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/ppt-make-old-pages.sha256.json'), 'utf8'));
  const skDir = path.join(__dirname, '../core/company-assistant/ppt-make-skeletons');
  const specs = {};
  for (const f of fs.readdirSync(skDir).filter(f => f.endsWith('.json')).sort()) {
    specs['skeleton:' + f.slice(0, -5)] = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(skDir, f), 'utf8'))).filter(([k]) => !k.startsWith('_')));
  }
  Object.assign(specs, require('./fixtures/ppt-make-old-pages'));
  const h = b => crypto.createHash('sha256').update(b).digest('hex');
  let n = 0;
  for (const [k, spec] of Object.entries(specs)) {
    assert.equal(h(engine.build(spec).buffer), want[k], k); n++;
    assert.equal(h(engine.build(spec, { delivery: true }).buffer), want[k + ':delivery'], k + ' 交付模式');
  }
  assert.equal(h(engine.build(Object.keys(specs).filter(k => k.startsWith('skeleton:')).map(k => specs[k])).buffer), want['all-skeletons-one-deck']);
  assert.ok(n >= 28, String(n));
});

// ---------- 审查 r1（异构审查 M1–M4、L1–L3 的复现输入）：挤不下就缩字、夹紧并提醒，结构放不下就人话报错 ----------
const named = (xml, name) => [...xml.matchAll(new RegExp(`name="${name} \\d+"[\\s\\S]*?<a:off x="(-?\\d+)" y="(-?\\d+)"\\/><a:ext cx="(\\d+)" cy="(\\d+)"`, 'g'))]
  .map(m => ({ x: m[1] / EMU, y: m[2] / EMU, w: m[3] / EMU, h: m[4] / EMU }));
const within = (r, b) => r.x >= b.x - 0.5 && r.y >= b.y - 0.5 && r.x + r.w <= b.x + b.w + 0.5 && r.y + r.h <= b.y + b.h + 0.5;

test('审查 M1：曲线容器矮、说明文字长时，说明框封顶在曲线区内，不穿出到下方模块，并提醒', () => {
  const long = Array.from({ length: 12 }, (_, i) => '第' + '一二三四五六七八九十'[i % 10] + '行说明文字写得比较长').join('\n');
  const { xml, report } = slide({ title: '示意：一句结论', col: [
    { type: 'curve', size: 220, ticks: false, series: [{ points: [1, 3, 2, 5] }], callouts: [{ at: 1, t: long }, { at: 2, t: long }, { at: 3, t: long }] },
    { type: 'bar', t: '结论：一句话' }] });
  const cb = { x: 30, y: 78, w: 1220, h: 220 };
  const cs = named(xml, '说明框');
  assert.equal(cs.length, 3);
  cs.forEach(r => assert.ok(within(r, cb), JSON.stringify(r)));
  assert.ok(report.warnings.some(w => /说明框放不下|太挤/.test(w)), report.warnings.join('|'));
});

test('审查 M2：窄栏右边缘的大气泡配长标签，标签夹紧在绘图区内并提醒', () => {
  const { xml, report } = slide({ title: '示意：一句结论', row: [{ type: 'gap', w: 5 }, { type: 'quadrant', w: 1, x: '横', y: '纵', bubbles: [{ x: 1, y: 0.9, t: '核心目标对象甲乙丙丁', size: 1 }] }] });
  const lab = named(xml, '气泡标签')[0];
  assert.ok(lab.x >= 30 && lab.x + lab.w <= 1250, JSON.stringify(lab));
  assert.ok(report.warnings.some(w => /气泡标签/.test(w)), report.warnings.join('|'));
});

test('审查 M3：调换说明夹紧在流程链宽度内；容器太矮放不下弯箭头时报错并写清要多高', () => {
  const { xml } = slide({ title: '示意：一句结论', row: [{ type: 'flow', w: 1, swap: { from: 0, to: 1, label: '很长的调换说明文字' }, nodes: ['一', '二', '三', '四', '五'] }, { type: 'gap', w: 3.7 }] });
  const lab = named(xml, '调换说明')[0];
  const fb = named(xml, '流程块'), left = fb[0].x, right = fb[fb.length - 1].x + fb[fb.length - 1].w;
  assert.ok(lab.x >= left - 0.5 && lab.x + lab.w <= right + 0.5, JSON.stringify({ lab, left, right }));
  assert.throws(() => engine.build({ title: '示意：一句结论', col: [{ type: 'flow', size: 60, swap: { from: 0, to: 1, label: '调换' }, nodes: ['甲', '乙', '丙'] }, { type: 'bar', t: '结论：一句话' }] }),
    /流程链 flow 带调换弯箭头时高度不够：至少要 74px（现在 60px）/);
});

test('审查 M4：只有竖向时间轴能只写 label；序号写成空串、布尔、数组、小数一律报错', () => {
  assert.throws(() => engine.build(page({ type: 'steps', items: [{ label: '阶段一' }, { label: '阶段二' }] })), /台阶 steps 的 items 第 1 项要写成文字或 \{"t":"文字"\}（文字放在 t 里，不用 label）/);
  assert.throws(() => engine.build(page({ type: 'funnel', items: [{ label: '层一' }, { label: '层二' }] })), /漏斗 funnel 的 items 第 1 项/);
  assert.throws(() => engine.build(page({ type: 'quadrant', quads: [{ label: '一' }, '二', '三', '四'] })), /quads 第 1 项/);
  assert.throws(() => engine.build(page({ type: 'curve', series: [{ points: [1, 2] }], callouts: [{ at: 0, label: '说明' }] })), /callouts 第 1 项/);
  for (const now of ['', false, true, [1], 1.5, -1]) assert.throws(() => engine.build(page({ type: 'steps', now, items: ['一', '二'] })), /now 是当前项的序号/, JSON.stringify(now));
  assert.throws(() => engine.build(page({ type: 'vtimeline', now: '', nodes: ['一', '二'] })), /now 是当前项的序号/);
  assert.throws(() => engine.build(page({ type: 'flow', swap: ['', true], nodes: ['甲', '乙', '丙'] })), /swap 要写两个不同的环节序号/);
  for (const at of ['', false, [0]]) assert.throws(() => engine.build(page({ type: 'curve', series: [{ points: [1, 2] }], callouts: [{ at, t: '说明' }] })), /at 是贴在第几个点/, JSON.stringify(at));
  assert.throws(() => engine.build(page({ type: 'curve', series: [{ points: [1, 2] }], callouts: [{ at: 0, series: true, t: '说明' }] })), /series 是第几条曲线/);
  // 数字字符串仍然认；竖向时间轴可以只写数字 label
  assert.equal(count(slide(page({ type: 'steps', now: '1', items: ['一', '二'] })).xml, '台阶'), 2);
  const vt = slide(page({ type: 'vtimeline', nodes: [{ label: 2025 }, { label: 2026 }] }));
  assert.equal(count(vt.xml, '节点名'), 2);
});

test('审查 L1：台阶 gap 写成负数按 0 算，不出 NaN、不出界', () => {
  const { xml, report } = slide(page({ type: 'steps', gap: -1220, items: ['一', '二', '三'] }));
  assert.doesNotMatch(xml, /NaN/);
  const st = named(xml, '台阶');
  assert.equal(st.length, 3);
  st.forEach(r => assert.ok(r.h > 40 && inBody(r), JSON.stringify(r)));
  assert.equal(report.warnings.length, 0, report.warnings.join('|'));
});

test('审查 L2：说明框与缺测点、曲线标题、calloutSz 下限', () => {
  // 缺测点与曲线一样按纵轴下限画：引线一头落在圆点中心
  const a = slide(page({ type: 'curve', min: 90, max: 130, series: [{ points: [100, 'N/A', 120] }], callouts: [{ at: 1, t: '缺测' }] })).xml;
  const dot = named(a, '点')[1], cx = dot.x + dot.w / 2, cy = dot.y + dot.h / 2;
  const lead = [...a.matchAll(/<p:cxnSp>[\s\S]*?<a:xfrm( flipH="1")?( flipV="1")?><a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"/g)].pop();
  const lx = lead[3] / EMU + (lead[1] ? lead[5] / EMU : 0), ly = lead[4] / EMU + (lead[2] ? lead[6] / EMU : 0);
  assert.ok(Math.abs(lx - cx) < 1 && Math.abs(ly - cy) < 1, JSON.stringify({ lx, ly, cx, cy }));
  named(a, '说明框').forEach(r => assert.ok(inBody(r)));
  // 有曲线标题时，说明框不压标题
  const t = slide(page({ type: 'curve', title: '走势', series: [{ points: [1, 2, 9] }], callouts: [{ at: 2, t: '顶点\n做了什么' }] })).xml;
  named(t, '说明框').forEach(r => assert.ok(r.y >= 78 + 20, JSON.stringify(r)));
  // calloutSz 过小按 10pt 算，框有正常高度、文字还在
  const z = slide(page({ type: 'curve', calloutSz: -5, series: [{ points: [1, 2] }], callouts: [{ at: 0, t: '说明' }] })).xml;
  assert.ok(named(z, '说明框')[0].h > 10);
  assert.equal(count(z, '说明文字'), 1);
});

test('审查 L3：漏斗窄栏放不下旁注时报错；竖向时间轴节点名不越出右界', () => {
  assert.throws(() => engine.build({ title: '示意：一句结论', row: [{ type: 'funnel', w: 1, funnelW: 0.8, items: [{ t: '甲', note: '旁注' }, { t: '乙', note: '旁注' }] }, { type: 'gap', w: 15 }] }),
    /漏斗 funnel 带旁注时太窄：旁注只剩 -?\d+px 宽/);
  const { xml } = slide({ title: '示意：一句结论', row: [{ type: 'vtimeline', w: 1, nodes: ['阶段一很长的名字', '阶段二'] }, { type: 'gap', w: 6 }] });
  const right = 30 + (1220 - 14) / 7;
  named(xml, '节点名').forEach(r => assert.ok(r.x + r.w <= right + 0.5, JSON.stringify({ r, right })));
  assert.throws(() => engine.build({ title: '示意：一句结论', row: [{ type: 'vtimeline', w: 1, nodes: [{ label: '阶段一', t: '说明' }, { label: '阶段二', t: '说明' }] }, { type: 'gap', w: 30 }] }), /竖向时间轴 vtimeline 太窄/);
});
