'use strict';
// PPT 找页（工具循环）回喂瘦身：检索一次给 20 个精简候选并顺带读出前 8 页；正文截到 600 字；
// 同一轮已给过原文的页不重复回喂；核验报告表格不回喂模型；默认最多 4 步。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const TL = require('../core/company-assistant/toolloop-job');

const ref = i => ({ index_id: 1, file_id: i, page: i, page_hash: 'h'.repeat(40), content_hash: 'c'.repeat(40), path: `D:/很长的目录/方案${i}.pptx`, name: `方案${i}.pptx`, indexed_at: 1, size: 123456, mtime: 1, source_id: 's' });
function hub() {
  const calls = [];
  const invoke = async r => {
    calls.push(r);
    if (r.name === 'ppt_find') return { ok: true, unique_candidates: 37, truncated: true, errors: [], queries: [{ query: 'x', hits: 3 }], scope: { big: 'x'.repeat(500) }, coverage: '…',
      candidates: Array.from({ length: r.arguments.limit }, (_, i) => ({ id: `s:${i}:${i}`, ref: ref(i), snippet: '摘录'.repeat(100), retrieval_score: 0.123456, matched_queries: ['吞吐', '增益'], duplicate_refs: [], thumbnail: null })) };
    if (r.name === 'ppt_read') return { ok: true, missing: [], pages: r.arguments.ids.flatMap(id => [{ id, ref: ref(1), text: '正文'.repeat(500), source_state: 'unchanged', thumbnail: null },
      ...(r.arguments.neighbors ? [{ id: id + 'n', ref: ref(2), text: '邻页', neighbor_of: id }] : [])]) };
    if (r.name === 'ppt_library') return { ok: true, report: '|表格|'.repeat(2000), recommendations: [{ id: 's:0:0' }] };
    return { ok: true };
  };
  const tools = TL.buildTools({ feature: 'pptFind', hubTools: { invoke }, callerId: 'c' });
  return { calls, t: n => tools.find(x => x.name === n) };
}

test('检索一次给 20 个精简候选，并顺带读出前 8 页（正文截到 600 字）；回喂远小于原始结果', async () => {
  const { calls, t } = hub();
  const out = await t('ppt_find').run({ question: '吞吐增益', queries: ['吞吐', '增益', 'MU'], limit: 5 }, {});
  assert.equal(calls[0].arguments.limit, 60, '多取一些，再按文稿轮流挑 20 个');
  assert.equal(out.candidates.length, 20);
  assert.deepEqual(Object.keys(out.candidates[0]).sort(), ['file', 'hits', 'id', 'page', 'score', 'snippet']);
  assert.equal(out.candidates[0].file, '很长的目录/方案0.pptx', '带上级目录，同名文稿分得清');
  assert.equal(out.candidates[0].score, 0.1235, '得分保留 4 位有效数字');
  assert.equal(out.candidates[0].snippet.length, 120);
  assert.equal(out.total, 37);
  assert.equal(calls[1].name, 'ppt_read');
  assert.deepEqual(calls[1].arguments.ids, out.candidates.slice(0, 8).map(c => c.id));
  assert.equal(out.pages.length, 8);
  assert.equal(out.pages[0].text.length, 600);
  assert.equal(out.pages[0].text_cut, true);
  assert.ok(JSON.stringify(out).length < 12000, '不会被底座截断（12000 字）');
  assert.match(t('ppt_find').description, /自动读出前 8 页/);
});

test('同一轮已给过原文的页不再回喂；邻页照常给；重复的检索不再调 PPT Doctor', async () => {
  const { calls, t } = hub();
  const f = await t('ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  const ids = f.candidates.map(c => c.id);
  const r = await t('ppt_read').run({ ids: ids.slice(6, 12) }, {});
  assert.deepEqual(calls[2].arguments.ids, ids.slice(8, 12), '只读没给过的');
  assert.deepEqual(r.already_given, ids.slice(6, 8));
  assert.equal(r.pages.length, 4);
  const nb = await t('ppt_read').run({ ids: [ids[12]], neighbors: 1 }, {});
  assert.equal(nb.pages.length, 2);
  assert.equal(nb.pages[1].neighbor_of, ids[12]);
  const again = await t('ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  assert.equal(calls.filter(c => c.name === 'ppt_find').length, 1);
  assert.equal(again.cached, true);
  assert.equal(again.pages.length, 0, '重复检索不重复回喂原文');
});

test('核验报告：表格显示给用户，不回喂模型；默认最多 4 步、整轮 120 秒', async () => {
  const { t } = hub();
  const out = await t('ppt_library').run({ op: 'report', decision: {} }, {});
  assert.equal(out.report, undefined);
  assert.equal(out.report_shown, true);
  assert.equal(out.recommendations.length, 1);
  assert.equal(TL.MAX_STEPS.pptFind, 4);
  assert.equal(TL.TIMEOUT_MS.pptFind, 120000);
  assert.match(TL.systemFor('pptFind'), /最多 4 步/);
});

test('候选按文稿轮流取：同一份文稿的页再多，也先让每份文稿出一页', async () => {
  const invoke = async r => r.name === 'ppt_find'
    ? { ok: true, candidates: Array.from({ length: 60 }, (_, i) => ({ id: `s:${i}:${i}`, ref: { ...ref(i), path: i < 50 ? `D:/周报${i % 3}.pptx` : `D:/方案${i}.pptx`, name: i < 50 ? `周报${i % 3}.pptx` : `方案${i}.pptx` }, snippet: '', retrieval_score: 1 - i / 100 })) }
    : { ok: true, pages: [] };
  const tools = TL.buildTools({ feature: 'pptFind', hubTools: { invoke }, callerId: 'c' });
  const out = await tools.find(x => x.name === 'ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  assert.equal(out.candidates.length, 20);
  assert.deepEqual(out.candidates.slice(0, 13).map(c => c.file), ['周报0.pptx', '周报1.pptx', '周报2.pptx', ...Array.from({ length: 10 }, (_, i) => `方案${50 + i}.pptx`)], '排在后面的 10 份方案也都进了候选');
});

test('得分在 0.01 量级时仍保留排序差别', async () => {
  const invoke = async r => r.name === 'ppt_find'
    ? { ok: true, candidates: [0.01634, 0.01587, 0.01549].map((v, i) => ({ id: `s:${i}:${i}`, ref: ref(i), snippet: '', retrieval_score: v })) }
    : { ok: true, pages: [] };
  const tools = TL.buildTools({ feature: 'pptFind', hubTools: { invoke }, callerId: 'c' });
  const out = await tools.find(x => x.name === 'ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  assert.deepEqual(out.candidates.map(c => c.score), [0.01634, 0.01587, 0.01549]);
});

test('检索带读页超时：在途读页回来也不记「已给过」，之后 ppt_read 同样的页照常给正文', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const calls = [];
  const invoke = async r => {
    calls.push(r);
    if (r.name === 'ppt_find') return { ok: true, candidates: Array.from({ length: 3 }, (_, i) => ({ id: `s:${i}:${i}`, ref: ref(i), snippet: '', retrieval_score: 1 })) };
    if (calls.filter(c => c.name === 'ppt_read').length === 1) await gate;
    return { ok: true, missing: [], pages: r.arguments.ids.map(id => ({ id, ref: ref(1), text: '原文' + id })) };
  };
  const tools = TL.buildTools({ feature: 'pptFind', hubTools: { invoke }, callerId: 'c' });
  const ctrl = new AbortController();
  const pending = tools.find(x => x.name === 'ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, { signal: ctrl.signal });
  await new Promise(r => setImmediate(r));
  ctrl.abort(); // 底座的单工具限时到了
  release();
  const timedOut = await pending;
  assert.equal(timedOut.ok, false);
  const r = await tools.find(x => x.name === 'ppt_read').run({ ids: ['s:0:0', 's:1:1'] }, {});
  assert.equal(r.already_given, undefined, '模型没收到过这些页，不能说已给过');
  assert.deepEqual(r.pages.map(p => p.text), ['原文s:0:0', '原文s:1:1']);
  const again = await tools.find(x => x.name === 'ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  assert.equal(again.cached, undefined, '超时的那次检索没进缓存');
});

test('只作用于 PPT 找页：电脑助理和做页的工具不变', () => {
  const desk = TL.buildTools({ feature: 'pptMake', hubTools: { invoke: async () => ({}) }, callerId: 'c' });
  assert.doesNotMatch(desk.find(x => x.name === 'ppt_materials').description, /自动读出/);
});

test('对已自动读过的页要相邻页：照常去读，只回喂没给过的相邻页', async () => {
  const { calls, t } = hub();
  const f = await t('ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  const id = f.pages[0].id;
  const r = await t('ppt_read').run({ ids: [id], neighbors: 1 }, {});
  const last = calls.at(-1);
  assert.equal(last.name, 'ppt_read');
  assert.deepEqual(last.arguments.ids, [id]);
  assert.equal(last.arguments.neighbors, 1);
  assert.deepEqual(r.pages.map(p => p.id), [id + 'n'], '主页面不重复，相邻页照常给');
  assert.equal(r.pages[0].neighbor_of, id);
});

test('检索顺带读页单独限时：读页超时先交候选并附 read_error，这些页不记已给过', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  let readCount = 0;
  const invoke = async r => {
    calls.push(r);
    if (r.name === 'ppt_find') return { ok: true, candidates: Array.from({ length: 3 }, (_, i) => ({ id: `s:${i}:${i}`, ref: ref(i), snippet: '', retrieval_score: 1 })) };
    readCount += 1;
    if (readCount === 1) return new Promise(() => {}); // 第一次读页卡住
    return { ok: true, missing: [], pages: r.arguments.ids.map(id => ({ id, ref: ref(1), text: '原文' + id })) };
  };
  const tools = TL.buildTools({ feature: 'pptFind', hubTools: { invoke }, callerId: 'c' });
  const pending = tools.find(x => x.name === 'ppt_find').run({ question: 'q', queries: ['a', 'b', 'c'] }, {});
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
  t.mock.timers.tick(20000);
  const out = await pending;
  assert.equal(out.ok, true);
  assert.equal(out.candidates.length, 3, '候选照常交');
  assert.equal(out.pages.length, 0);
  assert.match(out.read_error, /20 秒/);
  const r = await tools.find(x => x.name === 'ppt_read').run({ ids: ['s:0:0'] }, {});
  assert.deepEqual(r.pages.map(p => p.text), ['原文s:0:0']);
});
