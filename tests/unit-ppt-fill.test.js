'use strict';
// 按模板填（2026-12-12）：在代码现场生成的合成模板上，用真实的读包、写包、预览解析核对——
// 表格减行拉匀、增行加续页（续页带图片关系）、段落增删、并排两栏分组、固定文字不交模型、其余页字节不变、原稿不动、写入字体为雅黑；
// 以及做页任务流（提交、超长回炉、历史）和助理工具入口。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const F = require('../core/company-assistant/ppt-fill');
const { buildFixture, zipCustom, crc32 } = require('./helpers/ppt-fill-fixture');
const { openZip, readEntry, parseXml, buildSlideScene } = require('../core/company-assistant/ppt-slide-preview');
const { PptMake } = require('../core/company-assistant/ppt-make');
const { TOOLSETS } = require('../core/company-assistant/mcp');
const TL = require('../core/company-assistant/toolloop-job');

const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-fill-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const sha = file => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
function template(t, opts) { const dir = tmp(t), file = path.join(dir, '示例模板.pptx'); fs.writeFileSync(file, buildFixture(opts)); return { dir, file }; }
function entry(file, name) { const b = readEntry(openZip(file), name, 1e9); return b ? b.toString('utf8') : null; }
function slideParts(file) {
  const pres = entry(file, 'ppt/presentation.xml'), rels = entry(file, 'ppt/_rels/presentation.xml.rels');
  return [...pres.matchAll(/<p:sldId [^>]*r:id="([^"]+)"/g)].map(m => 'ppt/' + rels.match(new RegExp(`Id="${m[1]}"[^>]*Target="([^"]+)"`))[1]);
}
const texts = xml => [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]);
const rowsOf = xml => [...xml.matchAll(/<a:tr h="(\d+)">([\s\S]*?)<\/a:tr>/g)].map(m => ({ h: Number(m[1]), cells: texts(m[2]) }));
const plan = obj => F.normalizePlan(obj);

test('读模板：文本框按段、表格按行列给出容量；固定页脚和 LOGO 占位不交模型；并排两栏标成同一列表', t => {
  const { file } = template(t);
  const d = F.describe(file, [1, 2, 3]);
  const text = d.pages.map(p => p.text).join('\n');
  assert.doesNotMatch(text, /示例模板页脚文字/, '三页以上都有的页脚不交模型');
  assert.doesNotMatch(text, /"LOGO"/, 'LOGO 占位不交模型');
  assert.ok(d.fixedKept.some(x => x.text === 'LOGO') && d.fixedKept.some(x => x.text === '示例模板页脚文字'));
  assert.match(text, /T1｜表格 4 列｜表头：\["序号","项目名称","负责人","当前进展"\]｜示例行 3 行/);
  assert.match(text, /S2、S3 是同一个列表并排的 2 栏/);
  const p3 = d.pages.find(p => p.page === 3);
  assert.equal(p3.items.S2.texts.length, 3);
  assert.ok(p3.items.S2.cap >= 3 && p3.items.S2.limits.every(n => n > 5), '容量按框宽和字号算出');
  assert.equal(d.pages.find(p => p.page === 2).pictures.length, 1);
  assert.throws(() => F.describe(file, [9]), /只有 4 页/);
  assert.throws(() => F.describe(file, []), /勾选要填的页/);
});

test('表格减行：剩下的行拉匀铺满原表高；其余页字节不变；原稿不动；写入的文字是微软雅黑', t => {
  const { dir, file } = template(t);
  const before = sha(file);
  const out = path.join(dir, 'out.pptx');
  const r = F.writeFilled({ source: file, out, pages: [2], plan: plan({ 2: { S1: ['本季度项目一览'], T1: { rows: [['1', '甲项目', 'XX', '已上线'], ['2', '乙项目', 'XX', '联调中']] } } }) });
  assert.equal(sha(file), before, '原稿一个字节没动');
  assert.equal(r.report.sourceUnchanged, true);
  assert.equal(r.report.slidesAfter, 4);
  assert.equal(r.report.otherPagesSame, 3);
  const parts = slideParts(out);
  for (const p of [parts[0], parts[2], parts[3]]) assert.equal(entry(out, p), entry(file, p), `${p} 与原稿一致`);
  const xml = entry(out, parts[1]);
  const rows = rowsOf(xml);
  assert.equal(rows.length, 3, '表头 + 2 行');
  assert.deepEqual(rows[1].cells, ['1', '甲项目', 'XX', '已上线']);
  assert.equal(rows[1].h, rows[2].h);
  assert.equal(rows[1].h + rows[2].h, 3 * 30 * 12700, '两行拉匀铺满原来三行的高度');
  assert.match(xml, /<a:t>本季度项目一览<\/a:t>/);
  assert.match(xml, /<a:latin typeface="微软雅黑"\/><a:ea typeface="微软雅黑"\/>/);
  assert.ok(texts(xml).includes('序号'), '表头不动');
  // 新文件能被预览解析读回
  for (let p = 1; p <= 4; p++) assert.ok(buildSlideScene(out, p).items.length > 0);
});

test('表格增行：放不下的行复制本页接着填，续页标题加「（续）」、保持原行高，图片关系一并带上', t => {
  const { dir, file } = template(t);
  const out = path.join(dir, 'out.pptx');
  const rows = Array.from({ length: 7 }, (_, i) => [String(i + 1), `项目${i + 1}`, 'XX', `进展${i + 1}`]);
  const r = F.writeFilled({ source: file, out, pages: [2], plan: plan({ 2: { T1: { rows } } }) });
  assert.equal(r.report.continued, 2);
  assert.equal(r.report.slidesAfter, 6);
  assert.deepEqual(r.report.filledPages, [2, 3, 4]);
  const parts = slideParts(out);
  assert.equal(new Set(parts).size, 6, '每页各是一份部件');
  const cells = parts.slice(1, 4).map(p => rowsOf(entry(out, p)).slice(1).map(x => x.cells[0]));
  assert.deepEqual(cells, [['1', '2', '3'], ['4', '5', '6'], ['7']]);
  for (const p of parts.slice(2, 4)) {
    const xml = entry(out, p);
    assert.match(xml, /项目进展一览（续）/);
    assert.ok(rowsOf(xml).slice(1).every(x => x.h === 30 * 12700), '续页保持原行高');
    const embed = xml.match(/r:embed="([^"]+)"/)[1];
    const rels = entry(out, p.replace('slides/', 'slides/_rels/') + '.rels');
    assert.match(rels, new RegExp(`Id="${embed}"[^>]*Target="\\.\\./media/image1\\.png"`), '续页的图片引用能找到图片');
    assert.match(entry(out, '[Content_Types].xml'), new RegExp(`PartName="/${p}"`));
  }
  assert.doesNotMatch(entry(out, parts[1]), /（续）/, '第一页标题不加续');
  // 原来的第 3、4 页往后挪到第 5、6 页，内容不变
  assert.equal(entry(out, parts[4]), entry(file, slideParts(file)[2]));
  assert.equal(r.report.otherPagesSame, 3);
  for (let p = 1; p <= 6; p++) assert.ok(buildSlideScene(out, p).items.length > 0, `第 ${p} 页能读回`);
});

test('一页两张表都溢出：续页上两张表各接着填、填完的表不重复；带「节」的文稿新页进同一节；纵向合并不越界', t => {
  const dir = tmp(t), file = path.join(dir, '两表模板.pptx');
  fs.writeFileSync(file, buildFixture({ twoTables: true, sections: true }));
  const out = path.join(dir, 'out.pptx');
  const big = Array.from({ length: 5 }, (_, i) => [String(i + 1), `项目${i + 1}`, 'XX', `进展${i + 1}`]);
  const small = Array.from({ length: 5 }, (_, i) => [`指标${i + 1}`, String(i)]);
  const r = F.writeFilled({ source: file, out, pages: [2], plan: plan({ 2: { T1: { rows: big }, T2: { rows: small } } }) });
  // T1 每页 3 行（5 行 → 本页 + 1 张续页），T2 每页 2 行（5 行 → 本页 + 2 张续页）
  assert.equal(r.report.continued, 2);
  const parts = slideParts(out);
  const tables = p => [...entry(out, p).matchAll(/<a:tbl>([\s\S]*?)<\/a:tbl>/g)].map(m => rowsOf(m[1]).slice(1).map(x => x.cells[0]));
  assert.deepEqual(tables(parts[1]), [['1', '2', '3'], ['指标1', '指标2']]);
  assert.deepEqual(tables(parts[2]), [['4', '5'], ['指标3', '指标4']]);
  assert.deepEqual(tables(parts[3]), [[], ['指标5']], '第一张表填完了，续页上不再重复');
  const pres = entry(out, 'ppt/presentation.xml');
  const ids = [...pres.match(/<p:sldIdLst>([\s\S]*?)<\/p:sldIdLst>/)[1].matchAll(/id="(\d+)"/g)].map(m => m[1]);
  const sec1 = [...pres.match(/name="甲"[\s\S]*?<\/p14:sldIdLst>/)[0].matchAll(/id="(\d+)"/g)].map(m => m[1]);
  assert.deepEqual(sec1, ids.slice(0, 4), '续页插在源页所在的节里，顺序与页序一致');
  for (let p = 1; p <= 6; p++) assert.ok(buildSlideScene(out, p).items.length > 0);
});

test('段落增删：多的段按最后一段的格式补，少的删；空数组清成一个空段；保持模板原字体开关生效', t => {
  const { dir, file } = template(t);
  const out = path.join(dir, 'out.pptx');
  F.writeFilled({ source: file, out, pages: [3, 4], keepFont: true, plan: plan({
    3: { S1: ['年度重点'], S2: ['要点甲', '要点乙', '要点丙', '要点丁', '要点戊'], S3: [] },
    4: { S1: ['补充说明'], S2: ['第一段', '第二段', '第三段'] },
  }) });
  const parts = slideParts(out);
  const x3 = entry(out, parts[2]);
  const boxes = [...x3.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g)].map(m => m[1]);
  const left = boxes.find(b => /name="左栏"/.test(b)), right = boxes.find(b => /name="右栏"/.test(b));
  assert.deepEqual(texts(left), ['要点甲', '要点乙', '要点丙', '要点丁', '要点戊']);
  assert.equal((left.match(/<a:p>/g) || []).length, 5);
  assert.match(left, /sz="1600"/, '补的段沿用原段字号');
  assert.equal((right.match(/<a:p>/g) || []).length, 1, '右栏清成一个空段');
  assert.deepEqual(texts(right).filter(Boolean), []);
  assert.match(x3, /示例模板页脚文字/, '页脚原样');
  assert.doesNotMatch(x3, /微软雅黑/, '保持原字体时不改字体');
  assert.deepEqual(texts(entry(out, parts[3])).filter(s => /段/.test(s)), ['第一段', '第二段', '第三段']);
});

test('核对：超长条目列出来；没换掉的示例原文、模板原图、没放下的材料都写进报告；报告是句子不是字段', t => {
  const { dir, file } = template(t);
  const d = F.describe(file, [2, 3]);
  const long = '这是一条特别特别长的说明文字，'.repeat(6);
  const p = plan({ 2: { S1: ['项目一览'], T1: { rows: [['1', long, 'XX', '短']] } }, 3: { S2: ['示例要点一的说明文字', '新要点'] }, 未放下: ['第七条材料'] });
  const check = F.checkPlan(d, p);
  assert.equal(check.tooLong.length, 1);
  assert.equal(check.tooLong[0].col, 1);
  assert.match(F.reminderText(check)[0], /第 2 页 T1 第 1 行第 2 列：最多 \d+ 字/);
  const r = F.writeFilled({ source: file, out: path.join(dir, 'o.pptx'), pages: [2, 3], plan: p });
  assert.ok(!r.report.leftExample.some(x => x.text === '示例要点一的说明文字'), '模型在方案里原样写回的文字是有意保留，不算没换');
  assert.ok(r.report.untouched.some(x => /示例要点四/.test(x.text)), '没写的位置保留模板原文');
  assert.deepEqual(r.report.notPlaced, ['第七条材料']);
  assert.equal(r.report.pictures[0].count, 1);
  const lines = F.reportLines(r.report);
  assert.ok(lines.some(l => /其余 2 页与原稿逐字节一致/.test(l)));
  assert.ok(lines.some(l => /没放下/.test(l)) && lines.some(l => /模板原图/.test(l)));
  assert.ok(lines.every(l => !/[{}[\]]|leftExample|notPlaced/.test(l)), '不出现 JSON 或字段名');
});

test('输出文件名：原名-已填写-MMDD-HHmm，写在原稿旁边，重名加序号', t => {
  const { dir, file } = template(t);
  const now = new Date(2026, 11, 12, 9, 5);
  assert.equal(F.outputName(file, now), '示例模板-已填写-1212-0905.pptx');
  const a = F.pickOutput(file, path.join(dir, 'fb'), { now });
  assert.equal(a.path, path.join(dir, '示例模板-已填写-1212-0905.pptx'));
  assert.equal(a.fallback, false);
  fs.writeFileSync(a.path, 'x');
  assert.equal(F.pickOutput(file, path.join(dir, 'fb'), { now }).path, path.join(dir, '示例模板-已填写-1212-0905-2.pptx'));
  assert.equal(F.pickOutput(file, path.join(dir, 'fb'), { now, reuse: a.path }).path, a.path, '同一任务再交一版覆盖自己上一版');
});

// ---- 做页任务流：假的助理只记下提问，提交由测试代替模型
function fixture(t) {
  const dir = tmp(t), asks = [], chats = [];
  const a = { dir, now: () => Date.now(), changed() {}, chat: () => chats, settings: () => ({}),
    ask(text, options) { const item = { id: 'chat-' + (chats.length + 1), sessionId: 'sess-' + (chats.length + 1), q: text, state: 'queued' }; chats.push(item); ppt.activeChat = item.id; asks.push({ text, options }); return item; } };
  const ppt = { a, deps: { openPpt: async () => '', showPptInFolder: async () => {} }, previewScene: async (file, page) => buildSlideScene(file, page) };
  const make = new PptMake(ppt); ppt.make = make;
  return { dir, a, ppt, make, asks, chats };
}

test('任务流：发起 → 提问带材料、位置与规则 → 提交超长回炉 → 缩写后交付，进历史、重启后还在', t => {
  const f = fixture(t);
  const { file } = template(t);
  const { job } = f.make.startFill({ filePath: file, pages: [2], material: '甲项目已上线；乙项目联调中', keepFont: false });
  assert.equal(job.kind, 'fill');
  assert.equal(job.state, 'waiting_agent');
  const q = f.asks[0];
  assert.equal(q.options.featureAgent, 'pptMake');
  assert.match(q.text, new RegExp(`jobId=${job.id}`));
  assert.match(q.text, /甲项目已上线/);
  assert.match(q.text, /T1｜表格 4 列/);
  assert.match(q.text, /ppt_fill\(jobId, plan\)/);
  const sid = f.chats[0].sessionId;
  assert.throws(() => f.make.submitFill({ jobId: job.id, plan: {} }, { sessionId: 'sess-别的' }), /只有当前助理会话/);
  const long = '甲项目已经完成全部开发并且顺利上线运行，用户反馈良好，后续继续优化体验和性能';
  const r1 = f.make.fillTool({ jobId: job.id, plan: { 2: { T1: { rows: [['1', '甲项目', 'XX', long], ['2', '乙项目', 'XX', '联调中']] } } } }, { sessionId: sid });
  assert.ok(r1.tooLong.length >= 1 && /缩写/.test(r1.note));
  assert.equal(f.make.status(job.id).state, 'revising');
  assert.match(f.make.status(job.id).waiting, /助理正在缩写/);
  assert.ok(fs.existsSync(r1.path), '第一版已经写出来');
  // 缩写途中关掉 Hub：运行中的实例里不列（还在缩写），重启后的新实例能在历史里找到这一版
  assert.ok(!f.make.history().items.some(i => i.id === job.id));
  assert.equal(new PptMake(f.ppt).history().items.find(i => i.id === job.id)?.path, r1.path);
  const r2 = f.make.fillTool({ jobId: job.id, plan: JSON.stringify({ 2: { T1: { rows: [['1', '甲项目', 'XX', '已上线'], ['2', '乙项目', 'XX', '联调中']] } } }) }, { sessionId: sid });
  assert.equal(r2.tooLong, undefined);
  assert.equal(r2.path, r1.path, '同一任务覆盖自己上一版');
  const done = f.make.status(job.id);
  assert.equal(done.state, 'done');
  assert.match(path.basename(done.path), /^示例模板-已填写-\d{4}-\d{4}\.pptx$/);
  assert.ok(done.fillLines.length && done.previewPage === 2);
  assert.throws(() => f.make.fillTool({ jobId: job.id, plan: {} }, { sessionId: sid }), /已经结束/);
  const his = f.make.history().items;
  assert.equal(his[0].kind, 'fill');
  // 重启 Hub：新的实例从登记表里找回
  const g = new PptMake(f.ppt);
  assert.equal(g.history().items.find(i => i.id === job.id)?.kind, 'fill');
  assert.equal(g.job(job.id).path, done.path);
});

test('任务流：助理收工没交方案算失败，提示可重试；材料和页码不合法当场说人话', t => {
  const f = fixture(t);
  const { file } = template(t);
  assert.throws(() => f.make.startFill({ filePath: file, pages: [2], material: '  ' }), /贴上要填的材料/);
  assert.throws(() => f.make.startFill({ filePath: file, pages: [], material: '材料' }), /勾选要填的页/);
  assert.throws(() => f.make.startFill({ filePath: 'relative.pptx', pages: [1], material: '材料' }), /绝对路径/);
  const { job } = f.make.startFill({ filePath: file, pages: [2], material: '材料' });
  f.chats[0].state = 'done';
  const s = f.make.status(job.id);
  assert.equal(s.state, 'error');
  assert.match(s.error, /没有交填写方案.*重试/);
});

test('助理对话入口：不带 jobId 发起返回位置描述，带 jobId 提交；工具挂在 PPT 工具集，素材助理按模板填时放宽步数', t => {
  const f = fixture(t);
  const { file } = template(t);
  const other = path.join(path.dirname(file), '别的稿子.pptx');
  fs.copyFileSync(file, other);
  f.a.ask(`按 ${file.replace(/\\/g, '/')} 第 4 页填，材料：一段说明`, { entry: 'ppt' });
  const sid = f.chats[0].sessionId;
  assert.throws(() => f.make.fillTool({ file, pages: [4], material: '一段说明' }, { sessionId: 'sess-x' }), /当前 PPT 助理会话/);
  // 只能填用户这一问里给出路径的那份文件（防止读到的外部内容指使去读写别处的文件）
  assert.throws(() => f.make.fillTool({ file: other, pages: [4], material: 'x' }, { sessionId: sid }), /用户在这一问里给出完整路径/);
  const r = f.make.fillTool({ file, pages: [4], material: '一段说明' }, { sessionId: sid });
  assert.throws(() => f.make.fillTool({ file, pages: [4], material: '再来一次' }, { sessionId: sid }), /已经发起过一次/);
  // 按模板填任务不接受 ppt_make 提交
  assert.throws(() => f.make.submit({ jobId: r.jobId, spec: { title: 'x', col: [] } }, { sessionId: sid }), /ppt_fill/);
  assert.ok(r.jobId && /S2｜文本框/.test(r.task) && /ppt_fill\(jobId, plan\)/.test(r.task));
  const s = f.make.fillTool({ jobId: r.jobId, plan: { 4: { S2: ['填好的说明'] } } }, { sessionId: sid });
  assert.ok(fs.existsSync(s.path) && Array.isArray(s.report));
  assert.ok(TOOLSETS.ppt.includes('ppt_fill'));
  assert.ok(TL.FEATURE_TOOLS.pptFind.includes('ppt_fill') && TL.FEATURE_TOOLS.pptMake.includes('ppt_fill'));
  assert.equal(TL.loopLimits('pptFind', '按 D:\\资料\\模板.pptx 第 5、9 页，用下面材料填').maxSteps, 6);
  assert.equal(TL.loopLimits('pptFind', '找一页讲覆盖增强的').maxSteps, TL.MAX_STEPS.pptFind);
  assert.equal(TL.sideEffectOf('ppt_fill', {}), 'action', '发起算动作：读过外部内容后要用户确认');
  assert.equal(TL.sideEffectOf('ppt_fill', { jobId: 'x' }), 'none');
  assert.ok(TL.READS_EXTERNAL.has('ppt_fill'));
  assert.match(TL.describeAction('ppt_fill', { filePath: 'D:\\资料\\模板.pptx', pages: [2, 3] }), /「模板\.pptx」第 2、3 页/, '确认卡文案认 filePath');
});

test('助理对话入口的路径：没盘符、带「..」、只是提问里某个更长路径的一截，都拒绝', t => {
  const f = fixture(t);
  const { file } = template(t);
  const noDrive = file.slice(2);                         // \…\示例模板.pptx
  const slashRoot = file.slice(2).replace(/\\/g, '/');   // /…/示例模板.pptx
  const dotdot = path.join(path.dirname(file), 'x') + '\\..\\' + path.basename(file);
  const cases = [
    [`按 ${file} 第 2 页填`, noDrive],
    [`按 ${file} 第 2 页填`, slashRoot],
    [`按 ${file}.bak 第 2 页填`, file],
    [`按 X${file} 第 2 页填`, file],
    [`按 ${dotdot} 第 2 页填`, dotdot],
  ];
  for (const [q, want] of cases) {
    f.a.ask(q, { entry: 'ppt' });
    const sid = f.chats[f.chats.length - 1].sessionId;
    assert.throws(() => f.make.fillTool({ file: want, pages: [2], material: 'x' }, { sessionId: sid }), /完整路径/, `${q} → ${want}`);
  }
  if (process.platform === 'win32') {
    assert.throws(() => f.make.inspectPptxPages(noDrive), /本机绝对路径/);
    assert.throws(() => f.make.inspectPptxPages(slashRoot), /本机绝对路径/);
  }
  assert.throws(() => f.make.inspectPptxPages(dotdot), /本机绝对路径/);
  // 路径后面紧跟中文、空格、引号、句号都算完整
  f.a.ask(`按「${file}」。第 2 页填`, { entry: 'ppt' });
  assert.ok(f.make.fillTool({ file, pages: [2], material: 'x' }, { sessionId: f.chats[f.chats.length - 1].sessionId }).jobId);
});

test('选模板时就查体积上限；按模板填的成品不接受按页面说明重画', t => {
  const f = fixture(t);
  const { dir, file } = template(t);
  assert.equal(f.make.inspectFillTemplate(file).totalPages, 4);
  const big = path.join(dir, '超大.pptx');
  fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 201 * 1024 * 1024);
  t.after(() => fs.rmSync(big, { force: true }));
  assert.throws(() => f.make.inspectFillTemplate(big), /超过 200 MB/);
  const { job } = f.make.startFill({ filePath: file, pages: [2], material: '一段材料' });
  assert.throws(() => f.make.rerender(job.id, { title: 'x' }), /按模板填的成品不能/);
});

test('做页任务里（提问由 Hub 生成）不能另行发起按模板填', t => {
  const f = fixture(t);
  const { file } = template(t);
  f.a.ask(`做页任务 ${file}`, { entry: 'ppt', featureAgent: 'pptMake' });
  f.chats[0].featureAgent = 'pptMake';
  assert.throws(() => f.make.fillTool({ file, pages: [2], material: 'x' }, { sessionId: f.chats[0].sessionId }), /做页任务里不能另行发起/);
});

test('页码严格校验：负数、小数、0、乱写都明确报错，不悄悄改成别的页', t => {
  const { file } = template(t);
  for (const bad of ['-2', '1.5', [-1, 2], [0], ['二']]) assert.throws(() => F.describe(file, bad), /页码只能是 1 起的整数/, String(bad));
  assert.deepEqual(F.describe(file, '2，3').pageNos, [2, 3]);
  assert.deepEqual(F.describe(file, ['3', 2]).pageNos, [2, 3]);
});

test('拿填过、续过页的稿子再填：关系编号不重复；没改动的部件原样透传（压缩字节都一样）；部件名大小写不同也能写进去', t => {
  const { dir, file } = template(t);
  const rows = n => Array.from({ length: n }, (_, i) => [String(i + 1), `项目${i + 1}`, 'XX', 'OK']);
  const once = path.join(dir, 'once.pptx'), twice = path.join(dir, 'twice.pptx');
  F.writeFilled({ source: file, out: once, pages: [2], plan: plan({ 2: { T1: { rows: rows(5) } } }) });
  F.writeFilled({ source: once, out: twice, pages: [2], plan: plan({ 2: { T1: { rows: rows(5) } } }) });
  const ids = [...entry(twice, 'ppt/_rels/presentation.xml.rels').matchAll(/Id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length, '关系编号不重复：' + ids.join(','));
  const sld = [...entry(twice, 'ppt/presentation.xml').matchAll(/<p:sldId id="(\d+)"/g)].map(m => m[1]);
  assert.equal(new Set(sld).size, sld.length);
  assert.equal(slideParts(twice).length, 6);
  // 原样透传：图片条目的压缩字节和原稿一模一样
  const rawOf = (f, name) => { const z = openZip(f), e = z.entries.get(name); const b = fs.readFileSync(f); const n = b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28); return b.subarray(e.offset + 30 + n, e.offset + 30 + n + e.comp).toString('hex'); };
  assert.equal(rawOf(twice, 'ppt/media/image1.png'), rawOf(file, 'ppt/media/image1.png'));
  // 部件名大小写与关系不一致（OPC 允许）：改动仍写进去
  const JSZ = require('../core/company-assistant/ppt-make-engine');
  const files = []; const z = openZip(file);
  for (const e of z.entries.values()) files.push({ name: e.name === 'ppt/slides/slide2.xml' ? 'ppt/slides/Slide2.xml' : e.name, data: readEntry(z, e.name, 1e9) });
  const mixed = path.join(dir, 'mixed.pptx'); fs.writeFileSync(mixed, JSZ.zip(files));
  const out = path.join(dir, 'mixed-out.pptx');
  F.writeFilled({ source: mixed, out, pages: [2], plan: plan({ 2: { S1: ['大小写也能改'] } }) });
  assert.match(readEntry(openZip(out), 'ppt/slides/Slide2.xml', 1e9).toString('utf8'), /大小写也能改/);
});

test('特殊压缩写法的模板：条目级大文件扩展字段、反斜杠条目名、大文件扩展目录都能填，其余条目逐个长度与 CRC 和原稿一致', t => {
  const { dir, file } = template(t);
  const z = openZip(file), files = [];
  for (const e of z.entries.values()) files.push({ name: e.name, data: readEntry(z, e.name, 1e9) });
  const variants = {
    zip64: { zip64: n => /slide2\.xml$|image1\.png$|Content_Types|presentation\.xml$/.test(n) },
    backslash: { backslash: n => /^ppt\/(slides|media|slideLayouts)\//.test(n) },
    both: { zip64: n => /slide\d\.xml$/.test(n), backslash: n => /media|slide1\.xml$/.test(n), zip64Eocd: true },
  };
  for (const [kind, opt] of Object.entries(variants)) {
    const src = path.join(dir, `${kind}.pptx`), out = path.join(dir, `${kind}-out.pptx`);
    fs.writeFileSync(src, zipCustom(files, opt));
    F.writeFilled({ source: src, out, pages: [2, 3], plan: plan({ 2: { S1: ['新填的表题'] }, 3: { S2: ['甲', '乙'], S3: ['丙', '丁'] } }) });
    const a = openZip(src), b = openZip(out);
    assert.equal(b.entries.size, a.entries.size, kind);
    for (const [k, e] of a.entries) {
      assert.ok(b.entries.has(k), `${kind}：${k} 不见了`);
      assert.ok(!b.entries.get(k).name.includes('\\'), `${kind}：写出名 ${b.entries.get(k).name} 还带反斜杠`);
      if (/slides\/slide[23]\.xml$/.test(k)) continue;
      const x = readEntry(a, k, 1e9), y = readEntry(b, k, 1e9);
      assert.ok(y && y.length === x.length && crc32(y) === crc32(x), `${kind}：${k} 长度或 CRC 变了`);
    }
    assert.match(entry(out, 'ppt/slides/slide2.xml'), /新填的表题/);
    assert.match(entry(out, 'ppt/slides/slide3.xml'), /丁/);
    // 写出的是普通 32 位格式，条目大小如实写在目录里（不是 0xFFFFFFFF 占位）
    for (const e of b.entries.values()) assert.ok(e.comp < 0xffffffff && e.raw < 0xffffffff);
  }
  // 该照搬却拿不到原字节、也没法解压的条目：直接报错，不写空数据
  assert.throws(() => F.writeZipRaw(file, [{ name: 'a.xml', raw: null }]), /读不出来/);
  assert.throws(() => F.writeZipRaw(file, [{ name: 'a.xml', raw: null, load: () => null }]), /读不出来/);
  assert.throws(() => F.writeZipRaw(file, [{ name: 'a.xml' }]), /没有内容/);
});

test('表头跨行合并的表格在续页清空时不留越界合并；模型把段落写成对象时取里面的文字', t => {
  const { dir, file } = template(t);
  assert.deepEqual(F.normalizePlan({ 2: { S1: [{ text: '对象里的字' }, { x: 1 }] } }).pages['2'].S1, ['对象里的字']);
  // 合成一份表头第一格跨两行（rowSpan=2）、第二行对应格 vMerge 的模板
  const z = openZip(file), files = [];
  for (const e of z.entries.values()) {
    let data = readEntry(z, e.name, 1e9);
    if (e.name === 'ppt/slides/slide2.xml') {
      let x = data.toString('utf8'), n = 0;
      x = x.replace(/<a:tc>/g, m => (++n === 1 ? '<a:tc rowSpan="2">' : n === 5 ? '<a:tc vMerge="1">' : m));
      data = Buffer.from(x, 'utf8');
    }
    files.push({ name: e.name, data });
  }
  const merged = path.join(dir, 'merged.pptx');
  fs.writeFileSync(merged, require('../core/company-assistant/ppt-make-engine').zip(files));
  assert.match(entry(merged, 'ppt/slides/slide2.xml'), /rowSpan="2"/);
  const out = path.join(dir, 'o.pptx');
  F.writeFilled({ source: merged, out, pages: [2], plan: plan({ 2: { T1: { rows: Array.from({ length: 4 }, (_, i) => [String(i), 'a', 'b', 'c']) } } }) });
  const parts = slideParts(out);
  assert.equal(parts.length, 5, '4 行放不下 3 行的表，续 1 页');
  // 续页只剩 1 行数据，表头的跨行合并不越过表尾；复制出来的数据行不带合并标记
  const cont = entry(out, parts[2]);
  const trCount = (cont.match(/<a:tr /g) || []).length;
  for (const m of cont.matchAll(/rowSpan="(\d+)"/g)) assert.ok(Number(m[1]) <= trCount, `rowSpan=${m[1]} 超过 ${trCount} 行`);
  assert.equal((entry(out, parts[1]).match(/vMerge="1"/g) || []).length <= 1, true);
});

test('XML 往返：解析后再序列化，文字里的特殊字符和属性保持', () => {
  const xml = '<a:p xmlns:a="x"><a:r><a:rPr lang="zh-CN" b="1"/><a:t xml:space="preserve"> A&amp;B &lt;1&gt; “引号” </a:t></a:r><a:endParaRPr sz="1200"/></a:p>';
  const back = F.serialize(parseXml(xml));
  assert.equal(back, xml.replace('<a:rPr lang="zh-CN" b="1"/>', '<a:rPr lang="zh-CN" b="1"/>'));
});
