'use strict';

// 文件库的表与查询：翻页、分面、中文 1~2 字、trigram、短英文、路径分隔符、拼写不全、固定与打开次数。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SqliteSessionSearchIndex } = require('../core/session-search-sqlite-index');
const { finalizeFileOps } = require('../core/filelib-extract');
const { FILES_VERSION } = require('../core/filelib-store');

const ROOT = process.platform === 'win32' ? 'D:\\Work' : '/work';
const p = (...parts) => path.join(ROOT, ...parts);

function openIndex(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-filelib-store-'));
  const index = new SqliteSessionSearchIndex(path.join(dir, 'idx.sqlite'));
  t.after(() => { index.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return index;
}

function addSource(index, key, title, ops, extra = {}) {
  index.replaceSource({ key, signature: `sig-${key}`, session: { key, provider: extra.provider || 'claude', title, updatedAt: 1, hubSessionId: extra.hubId || null }, docs: [] });
  const raw = ops.map((op, i) => ({ rawPath: op.path, op: op.op || 'modify', ts: op.ts || 1000 + i, tool: 'Write', callId: `${key}-${i}` }));
  index.writeFileOps(key, { sessionKey: key, sessionTitle: title, provider: extra.provider || 'claude', agentLabel: extra.label || 'Claude Opus', hubSessionId: extra.hubId || null }, finalizeFileOps(raw));
}

test('列表按最近排序、每页 10 条，类型与会话分面计数，版本数与最近时间由操作推出', t => {
  const index = openIndex(t);
  const ops = [];
  for (let i = 0; i < 23; i += 1) ops.push({ path: p('proj', `file-${String(i).padStart(2, '0')}.md`), ts: 10_000 + i });
  ops.push({ path: p('proj', 'file-00.md'), ts: 99_999 }, { path: p('proj', '表格.xlsx'), ts: 50 });
  addSource(index, 's1', '整理文档', ops);
  addSource(index, 's2', '做表', [{ path: p('proj', '表格.xlsx'), ts: 60 }], { provider: 'codex', label: 'Codex' });
  const store = index.filelib;
  const first = store.list({ page: 1, pageSize: 10 });
  assert.equal(first.total, 24);
  assert.equal(first.items.length, 10);
  assert.equal(first.items[0].name, 'file-00.md');
  assert.equal(first.items[0].versions, 2);
  assert.equal(first.items[0].ts, 99_999);
  const third = store.list({ page: 3, pageSize: 10 });
  assert.equal(third.items.length, 4);
  assert.equal(first.facets.kinds.all, 24);
  assert.equal(first.facets.kinds.sheet, 1);
  assert.equal(first.facets.kinds.doc, 23);
  assert.deepEqual(first.facets.sessions.map(s => [s.key, s.count]).sort(), [['s1', 24], ['s2', 1]]);
  const sheet = store.list({ kind: 'sheet' });
  assert.equal(sheet.total, 1);
  assert.equal(sheet.items[0].versions, 2);
  assert.equal(sheet.items[0].provider, 'codex', '最近一次操作来自 s2');
  assert.equal(store.list({ sessionKey: 's2' }).total, 1);
  assert.equal(store.list({ sessionKey: 's2' }).items[0].sessionTitle, '做表');
});

test('查询：中文单字与两字、三字以上 trigram、短英文子串、路径分隔符两种写法、拼写不全', t => {
  const index = openIndex(t);
  addSource(index, 's1', 'a', [
    { path: p('季度', 'Q3经营分析报告.docx') }, { path: p('code', 'session-search-engine.js') },
    { path: p('code', 'ui', 'main.ts') }, { path: p('图', '架构图.png') }, { path: p('code', 'filelib-store.js') },
  ]);
  const names = q => index.filelib.list({ q }).items.map(i => i.name);
  assert.deepEqual(names('报'), ['Q3经营分析报告.docx']);
  assert.deepEqual(names('报告'), ['Q3经营分析报告.docx']);
  assert.deepEqual(names('经营分析'), ['Q3经营分析报告.docx']);
  assert.deepEqual(names('季度'), ['Q3经营分析报告.docx'], '目录名里的词也能搜到');
  assert.deepEqual(names('q3'), ['Q3经营分析报告.docx']);
  assert.deepEqual(names('ts'), ['main.ts']);
  assert.deepEqual(names('search engine'), ['session-search-engine.js']);
  assert.deepEqual(names('code/ui'), ['main.ts']);
  assert.deepEqual(names('code\\ui'), ['main.ts']);
  assert.ok(names('flstore').includes('filelib-store.js'), '少打字母也能按顺序认出');
  assert.equal(index.filelib.list({ q: 'flstore' }).fuzzy, true);
  addSource(index, 's2', 'b', [{ path: p('code', 'core', 'unisearch.js') }]);
  assert.ok(names('unisrch').includes('unisearch.js'), 'unisrch → unisearch.js');
  assert.deepEqual(names('不存在的词'), []);
});

test('固定（含没被 Agent 改过的文件）、只看固定、常用排序、打开计数、历史', t => {
  const index = openIndex(t);
  addSource(index, 's1', '会话一', [{ path: p('a.md'), op: 'create', ts: 100 }, { path: p('a.md'), ts: 200 }, { path: p('b.md'), ts: 300 }], { hubId: 'h1' });
  const store = index.filelib;
  store.setPinned(p('手动', '合同.pdf'), true, 5000);
  store.recordOpen(p('a.md'));
  store.recordOpen(p('a.md'));
  assert.deepEqual(store.list({ pinnedOnly: true }).items.map(i => [i.name, i.pinned, i.provider]), [['合同.pdf', true, 'pinned']]);
  assert.deepEqual(store.list({ sort: 'frequent' }).items.map(i => i.name), ['合同.pdf', 'a.md']);
  assert.equal(store.list({ q: 'a.md' }).items[0].openCount, 2);
  const history = store.history(p('a.md'));
  assert.deepEqual(history.map(h => [h.op, h.ts, h.sessionTitle, h.hubSessionId]), [['modify', 200, '会话一', 'h1'], ['create', 100, '会话一', 'h1']]);
  store.setPinned(p('手动', '合同.pdf'), false);
  assert.equal(store.list({ pinnedOnly: true }).total, 0);
  assert.throws(() => store.setPinned('相对/路径.md', true), /完整路径/);
});

test('来源被清理后它的文件操作和无主的文件行一起删；固定过的文件保留', t => {
  const index = openIndex(t);
  addSource(index, 's1', 'a', [{ path: p('x.md') }, { path: p('keep.md') }]);
  index.filelib.setPinned(p('keep.md'), true);
  index.pruneSources(new Set());
  const pruned = index.filelib.pruneOrphanOps();
  assert.equal(pruned.ops, 2);
  assert.equal(pruned.files, 1);
  assert.deepEqual(index.filelib.list({}).items.map(i => [i.name, i.versions]), [['keep.md', 0]]);
  assert.equal(index.filelib.list({ q: 'x.md' }).total, 0);
});

test('同一来源重解析：没变的操作不动，新增的只插一条，少了的删掉', t => {
  const index = openIndex(t);
  addSource(index, 's1', 'a', [{ path: p('x.md'), ts: 1 }, { path: p('y.md'), ts: 2 }]);
  const before = index.db.prepare('SELECT id FROM file_ops ORDER BY id').all().map(r => r.id);
  const raw = [{ rawPath: p('x.md'), op: 'modify', ts: 1, callId: 's1-0' }, { rawPath: p('z.md'), op: 'create', ts: 3, callId: 's1-2' }];
  const result = index.writeFileOps('s1', { sessionKey: 's1', sessionTitle: 'a' }, finalizeFileOps(raw));
  assert.deepEqual(result, { inserted: 1, deleted: 1 });
  const after = index.db.prepare('SELECT id FROM file_ops ORDER BY id').all().map(r => r.id);
  assert.equal(after[0], before[0], '没变的那条 rowid 不变');
  assert.equal(index.db.prepare("SELECT files_v FROM sources WHERE key='s1'").get().files_v, FILES_VERSION);
});

test('写连接 mmap 不超过 256MB', t => {
  const index = openIndex(t);
  const mmap = Number(Object.values(index.db.prepare('PRAGMA mmap_size').get())[0]);
  assert.ok(mmap > 0 && mmap <= 256 * 1024 * 1024, String(mmap));
});

// P1-4（2026-12-12 审查修复）：模糊匹配先在 SQL 里用 GLOB 预筛再 LIMIT，召回与改前的全表 JS 扫描一致；不需要分面时不算分面。
function fuzzyOracle(store, compact) {
  // 全表扫描的参照实现（2026-12-12 起：最短窗口、忽略分隔符）：整表读进 JS，逐个起点、逐个终点暴力找含全部字符的最短子串。
  const SEP = /[-_.()[\]/+,\s]/;
  const chars = Array.from(compact);
  if (chars.length < 3) return [];
  const want = chars.filter(ch => !SEP.test(ch));
  const isSubseq = (text, i, j) => { let k = 0; for (let x = i; x <= j && k < want.length; x += 1) if (text[x] === want[k]) k += 1; return k === want.length; };
  const rows = store.db.prepare('SELECT f.id, f.name_norm, MAX(f.last_ts, f.pinned_at) AS sort_ts FROM files f WHERE (f.versions > 0 OR f.pinned = 1)').all();
  const hits = [];
  for (const row of rows) {
    const text = Array.from(String(row.name_norm || '')).filter(ch => !SEP.test(ch));
    let best = -1;
    for (let i = 0; i < text.length; i += 1) for (let j = i; j < text.length; j += 1) {
      if ((best < 0 || j - i + 1 < best) && isSubseq(text, i, j)) { best = j - i + 1; break; }
    }
    if (best < 0) continue;
    const span = best + (chars.length - want.length);
    if (span > chars.length * 3 + 4) continue;
    hits.push({ id: Number(row.id), gap: span - chars.length, ts: Number(row.sort_ts) || 0 });
  }
  hits.sort((a, b) => a.gap - b.gap || b.ts - a.ts);
  return hits.slice(0, 200).map(hit => hit.id);
}

test('拼写不全：GLOB 预筛与全表暴力扫描（最短窗口、忽略分隔符）的模糊命中逐条一致（1500 个文件、含 * ? [ 等特殊字符）', t => {
  const index = openIndex(t);
  const words = ['unisearch', 'session', 'search', 'engine', 'filelib', 'store', 'preview', 'report', 'q3', 'plan', 'a*b', 'x?y', '[draft]', 'srs', 'align', '季度', '报告', '架构'];
  const exts = ['.js', '.md', '.docx', '.py', '.xlsx'];
  const ops = [{ path: p('code', 'unisearch.js'), ts: 5 }];
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 1500; i += 1) {
    const name = `${words[rnd(words.length)]}-${words[rnd(words.length)]}${rnd(3) ? '' : '_' + words[rnd(words.length)]}${exts[rnd(exts.length)]}`;
    ops.push({ path: p('d' + (i % 37), name), ts: 1000 + i });
  }
  addSource(index, 's1', 'a', ops);
  const store = index.filelib;
  assert.equal(store.list({ q: 'unisrch' }).fuzzy, true);
  for (const q of ['unisrch', 'sesion', 'flstore', 'rprt', 'srsalign', 'a*b', 'x?y', '[drft', 'q3pln', '季报', 'engn', 'pview', 'uns', 'xyzzy']) {
    const compact = q;
    const got = store._fuzzyIds(compact, ['(f.versions > 0 OR f.pinned = 1)'], [], new Set());
    assert.deepEqual(got, fuzzyOracle(store, compact), `查询 ${q} 的模糊命中与全表暴力扫描一致`);
  }
});

test('includeFacets:false 不算分面，条目与总数不变', t => {
  const index = openIndex(t);
  addSource(index, 's1', '整理文档', [{ path: p('proj', 'a.md') }, { path: p('proj', 'b.xlsx') }]);
  const full = index.filelib.list({ page: 1, pageSize: 10 });
  const lean = index.filelib.list({ page: 1, pageSize: 10, includeFacets: false });
  assert.equal(lean.facets, null);
  assert.ok(full.facets && full.facets.kinds.all === 2);
  assert.deepEqual(lean.items, full.items);
  assert.equal(lean.total, full.total);
});

// ── 排序（2026-12-12）：词边界、最短窗口、打开过/固定过加权 ─────────────────────
test('词边界命中优先：查 rip，以 RIP 起头的词排在 strip、transcript 这类词中间命中的前面（越新越前也压不过）', t => {
  const index = openIndex(t);
  const ops = [{ path: p('a', '20261125-m10-RIP变体臂基线.md'), ts: 1 }];
  for (let i = 0; i < 25; i += 1) ops.push({ path: p('b', `transcript-${i}.js`), ts: 100 + i }, { path: p('c', `strip_${i}.py`), ts: 200 + i });
  addSource(index, 's1', 'a', ops);
  const list = index.filelib.list({ q: 'rip', page: 1, pageSize: 10 });
  assert.equal(list.items[0].name, '20261125-m10-RIP变体臂基线.md');
  // 查询词自带分隔符时也按词比：m2_stats 对上 m2-stats.py 的词边界
  addSource(index, 's2', 'b', [{ path: p('x', 'old-m2-stats.py'), ts: 1 }, { path: p('x', 'om2-statsx.py'), ts: 999 }]);
  assert.equal(index.filelib.list({ q: 'm2-stats' }).items[0].name, 'old-m2-stats.py');
});

test('拼写不全取最短窗口、忽略分隔符：查 msg43，m5-msg-43.txt 排在 msg843.md 前面', t => {
  const index = openIndex(t);
  addSource(index, 's1', 'a', [{ path: p('a', 'm5-msg-43.txt'), ts: 1 }, { path: p('a', 'msg843.md'), ts: 9 }, { path: p('a', 'm-s-g-x-4-y-3.md'), ts: 5 }]);
  const list = index.filelib.list({ q: 'msg43' });
  assert.equal(list.fuzzy, true);
  assert.deepEqual(list.items.map(i => i.name).slice(0, 2), ['m5-msg-43.txt', 'msg843.md']);
});

test('打开过或固定过的同档文件往前排一档', t => {
  const index = openIndex(t);
  addSource(index, 's1', 'a', [{ path: p('a', '进展卡-1.md'), ts: 1 }, { path: p('b', '进展卡-2.md'), ts: 2 }, { path: p('c', '进展卡-3.md'), ts: 3 }]);
  assert.equal(index.filelib.list({ q: '进展' }).items[0].name, '进展卡-3.md');
  index.filelib.recordOpen(p('a', '进展卡-1.md'));
  assert.equal(index.filelib.list({ q: '进展' }).items[0].name, '进展卡-1.md');
  index.filelib.setPinned(p('b', '进展卡-2.md'), true, 0);
  assert.deepEqual(index.filelib.list({ q: '进展' }).items.map(i => i.name), ['进展卡-2.md', '进展卡-1.md', '进展卡-3.md']);
});

test('name_tok：旧库没有这一列，开库时补列并一条 UPDATE 补齐旧行，与新写入的切法一致', t => {
  const index = openIndex(t);
  addSource(index, 's1', 'a', [{ path: p('a', 'Q3_report-v2(final).pptx') }, { path: p('a', '季度[汇报].md') }]);
  const fresh = index.db.prepare('SELECT id, name_tok FROM files ORDER BY id').all();
  index.db.exec('ALTER TABLE files DROP COLUMN name_tok');
  const { ensureFilelibSchema } = require('../core/filelib-store');
  ensureFilelibSchema(index.db);
  assert.deepEqual(index.db.prepare('SELECT id, name_tok FROM files ORDER BY id').all(), fresh);
  assert.equal(fresh[0].name_tok, ' q3 report v2 final  pptx');
  assert.equal(index.filelib.list({ q: 'final' }).items[0].name, 'Q3_report-v2(final).pptx');
});
