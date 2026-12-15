'use strict';
// #2670 返工：「最近修改」只回最新 200 条后，按类型筛选（文档/图片…）必须在主进程截断之前做，
// 否则最新 200 个文件全是代码时，筛「文档」会误报「没有匹配文件」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function scanHandler(dir) {
  const handlers = new Map();
  require('../main/ipc/file-manager-handlers').registerFileManagerIpc({ handle: (name, fn) => handlers.set(name, fn) },
    { electron: {}, dataDir: dir, folderActivity: { lookup: () => ({ ok: true }) } });
  return handlers.get('file-manager:scan');
}

test('主进程：最新 250 个文件都是代码时，「最近修改」筛「文档」仍回出较旧的文档，且按修改时间排序', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2670-type-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  for (let i = 0; i < 250; i++) { const f = path.join(dir, `code-${i}.js`); fs.writeFileSync(f, ''); const at = new Date(now - i * 1000); fs.utimesSync(f, at, at); }
  const docs = [];
  for (let i = 0; i < 3; i++) { const f = path.join(dir, `doc-${i}.md`); fs.writeFileSync(f, ''); const at = new Date(now - 86400000 - i * 1000); fs.utimesSync(f, at, at); docs.push(f); }
  const old = new Date(now - 2 * 86400000); const hiddenDoc = path.join(dir, '.secret.md'); fs.writeFileSync(hiddenDoc, ''); fs.utimesSync(hiddenDoc, old, old);
  const scan = scanHandler(dir);
  const features = require('../renderer/file-manager-features');
  const r = await scan({}, features.scanPayload('recent', dir, '', { type: 'document', showHidden: false }));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.entries.map(e => e.path), docs, '筛「文档」应回 3 个文档（不含隐藏项），实际 ' + r.entries.length + ' 条');
  // 「全部」类型照旧：只回最新 200 条，隐藏项开着时也算。
  const all = await scan({}, features.scanPayload('recent', dir, '', { type: 'all', showHidden: true }));
  assert.equal(all.entries.length, 200);
  assert.equal(all.entries[0].path, path.join(dir, 'code-0.js'));
});

test('界面：类型判定只有一份——视图选项与主进程用同一张分类表；其他页签请求不带类型', () => {
  const shared = require('../core/file-type-groups');
  assert.equal(require('../renderer/file-manager-view-options').TYPE_GROUPS, shared.TYPE_GROUPS);
  const features = require('../renderer/file-manager-features');
  assert.deepEqual(features.scanPayload('search', 'D:/work', 'abc', { type: 'document', showHidden: false }), { root: 'D:/work', query: 'abc', recent: false });
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'file-manager-features.js'), 'utf8');
  assert.match(src, /next\.mode === 'recent' && \(next\.type !== before\.type \|\| next\.showHidden !== before\.showHidden\)/, '最近修改页签里切换类型或隐藏项要重新扫描');
});
