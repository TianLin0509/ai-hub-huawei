'use strict';
// #2670：文件面板「最近修改」页签不能不限条数——界面请求带上限；主进程限时扫完整个目录，只回按修改时间最新的 N 条。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('界面：「最近修改」请求带条数上限，「搜索」「目录树」等其他页签请求不变', () => {
  const features = require('../renderer/file-manager-features');
  assert.equal(typeof features.scanPayload, 'function', '最近修改的扫描请求要有条数上限');
  const recent = features.scanPayload('recent', 'D:/work', '');
  assert.equal(recent.recent, true);
  assert.ok(Number.isInteger(recent.limit) && recent.limit > 0 && recent.limit <= 500, 'limit=' + recent.limit);
  assert.deepEqual(features.scanPayload('search', 'D:/work', 'abc'), { root: 'D:/work', query: 'abc', recent: false }, '搜索页签请求与原来一样');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'file-manager-features.js'), 'utf8');
  assert.match(src, /invoke\('scan', scanPayload\(view\.mode, root, query, view\)\)/, 'scan() 用 scanPayload 组请求');
});

test('主进程：工作目录超过 1 万个文件时，「最近修改」仍找到真正最新的文件，只回 limit 条且不标「结果不完整」', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2670-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 根目录先遍历：10050 个旧文件（旧代码数到 1 万个就停，后面子目录里的新文件看不到）。
  const old = new Date(Date.now() - 86400000);
  for (let i = 0; i < 10050; i++) { const f = path.join(dir, `old-${i}.txt`); fs.writeFileSync(f, ''); fs.utimesSync(f, old, old); }
  fs.mkdirSync(path.join(dir, 'zz-new'));
  const newest = [];
  for (let i = 0; i < 5; i++) { const f = path.join(dir, 'zz-new', `new-${i}.txt`); fs.writeFileSync(f, 'x'); const at = new Date(Date.now() - i * 1000); fs.utimesSync(f, at, at); newest.push(f); }
  const handlers = new Map();
  require('../main/ipc/file-manager-handlers').registerFileManagerIpc({ handle: (name, fn) => handlers.set(name, fn) },
    { electron: {}, dataDir: dir, folderActivity: { lookup: () => ({ ok: true }) } });
  const started = Date.now();
  const r = await handlers.get('file-manager:scan')({}, { root: dir, query: '', recent: true, limit: 200 });
  const tookMs = Date.now() - started;
  assert.equal(r.ok, true, r.error);
  assert.equal(r.entries.length, 200);
  assert.deepEqual(r.entries.slice(0, 5).map(e => e.path), newest, '前 5 条是真正最新修改的文件');
  assert.equal(r.truncated, false, '只截条数、目录已扫完，不提示「扫描达到上限」');
  assert.ok(tookMs < 10000, 'tookMs=' + tookMs);
  // 「本会话改动」（带 since）沿用原来的路径：结果被 limit 截断时照旧标 truncated。
  const s = await handlers.get('file-manager:scan')({}, { root: dir, query: '', recent: true, since: 1, limit: 50 });
  assert.equal(s.entries.length, 50); assert.equal(s.truncated, true);
});
