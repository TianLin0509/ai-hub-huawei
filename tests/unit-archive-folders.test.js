'use strict';
// Archive keeps the original folder: grouping, deleted-folder memory, restore cleanup, survival across reload.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createSidebarFolderStore } = require('../core/sidebar-folders');
const { groupArchiveHits } = require('../renderer/global-session-search');
const { createSidebarFoldersController } = require('../renderer/sidebar-folders');

function tempDir(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-folders-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

test('归档按项目过滤，索引更新时沿用预备结果，正式分页不漏掉已翻出的标题', () => {
  const { archivedTerminalTitles, filterSearchEntries, mergeArchivePage } = require('../renderer/global-session-search');
  const { buildTitleIndex } = require('../core/title-index');
  const entries = buildTitleIndex(['D:/值班/周一', 'D:/值班/周二', 'D:/值班记录'].map((cwd, i) => ({
    provider: 'powershell', hubSessionId: 'ps' + i, title: '值班终端' + i, archived: true, cwd,
  })));
  const req = { scope: 'dormant', timeRange: 'all', scopes: ['title'], query: '值班',
    projectFilter: { roots: ['D:/值班'], excludedRoots: ['D:/值班/周二'] }, sort: 'title', direction: 'asc' };
  const titles = archivedTerminalTitles(filterSearchEntries(entries, req), req.scope, req);
  assert.deepEqual(titles.map(t => t.hubSessionId), ['ps0']);
  const pending = { results: [], indexing: true };
  assert.equal(mergeArchivePage(pending, titles, req, 50), pending);
  const results = Array.from({ length: 51 }, (_, n) => ({ hubSessionId: 'a' + n, title: '值班记录' + n }));
  const first = mergeArchivePage({ results: results.slice(0, 50), totalSessions: 51, nextPageCursor: 'p2' }, titles, req, 50);
  assert.equal(first.results.length, 50);
  assert.equal(first.totalSessions, 52);
  assert.equal(first.nextPageCursor, 'p2');
  const all = mergeArchivePage({ results, totalSessions: 51 }, titles, req, 100);
  assert.equal(all.moreArchiveTitles, false);
  assert.deepEqual(all.results.slice(0, 50), first.results);
  assert.equal(new Set(all.results.map(h => h.hubSessionId)).size, 52);
});

test('归档中只补没有全文索引的终端标题，不带入输出、其他目录或日常搜索', () => {
  const { buildTitleIndex } = require('../core/title-index');
  const { archivedTerminalTitles, filterSearchEntries } = require('../renderer/global-session-search');
  const entries = buildTitleIndex([
    { hubSessionId: 'ps', provider: 'powershell', title: '值班终端-自查', archived: true, lastOutputPreview: '私有输出', updatedAt: 100 },
    { hubSessionId: 'active', provider: 'powershell', title: '周报草稿', archived: false },
    { hubSessionId: 'ai', provider: 'claude', title: '值班日报-核对', archived: true },
  ]);
  const find = (query, scope = 'dormant', providers = [], timeRange = 'all') => {
    const opts = { query, scope, providers, timeRange, scopes: ['title','user','assistant'] };
    return archivedTerminalTitles(filterSearchEntries(entries, opts), scope, opts);
  };
  for (const q of ['', '自查', '值班', '值班 自查']) {
    const hits = find(q);
    assert.deepEqual(hits.map(h => h.hubSessionId), ['ps']);
    assert.equal(hits[0].titleOnly, true);
    assert.equal(hits[0].bestMatch.scope, 'title');
    assert.ok(!JSON.stringify(hits).includes('私有输出'));
  }
  assert.equal(find('值班','dormant',['other']).length, 1);
  assert.deepEqual(find('值班','dormant',['claude']), []);
  for (const q of ['周报', '日报', '私有输出']) assert.deepEqual(find(q), []);
  for (const scope of ['all','dialogue','title','pinned']) assert.deepEqual(find('', scope), []);
  assert.deepEqual(find('', 'dormant', [], '7d'), []);
});

test('归档标题遵循排序和页长，翻页、折叠重绘不重复计数，不修改全文结果', () => {
  const { mergeArchivePage } = require('../renderer/global-session-search');
  const ai = { hubSessionId: 'a', title: 'A', sessionKey: 'a', lastConversationAt: 10 };
  const ps = { hubSessionId: 'b', title: 'B', sessionKey: 'b', lastConversationAt: 20, provider: 'powershell' };
  const page = { results: [ai], totalSessions: 1, totalMatches: 3, facets: { providers: { claude: 1 } } };
  const opts = { sort: 'conversationTime', direction: 'desc' };
  const first = mergeArchivePage(page, [ps], opts, 1);
  assert.deepEqual(first.results, [ps]);
  assert.equal(first.moreArchiveTitles, true);
  assert.equal(first.totalSessions, 2);
  assert.equal(first.totalMatches, 4);
  assert.deepEqual(first.facets.providers, { claude: 1, powershell: 1 });
  const visible = mergeArchivePage(page, [ps], opts, 2);
  assert.deepEqual(visible.results, [ps, ai]);
  assert.equal(visible.moreArchiveTitles, false);
  assert.deepEqual(mergeArchivePage(page, [ps], { sort: 'title', direction: 'asc' }, 2).results, [ai, ps]);
  assert.equal(mergeArchivePage(visible, [ps], opts, 2), visible);
  assert.equal(mergeArchivePage(page, [], opts, 2), page);
  assert.deepEqual(page.results, [ai]);
  assert.equal(page.totalSessions, 1);
  assert.deepEqual(page.facets.providers, { claude: 1 });
});

test('deleting a folder remembers its name only for archived entries; reassign or forget clears it; survives reload', async t => {
  const dataDir = tempDir(t), store = createSidebarFolderStore({ dataDir });
  const id = (await store.create('接口项目')).folders[0].id;
  await store.assign('session:archived-1', id); await store.assign('session:active-1', id); await store.assign('meeting:archived-2', id);
  let state = await store.remove(id, ['session:archived-1', 'meeting:archived-2', 'session:unrelated']);
  assert.deepEqual(state.assignments, {});
  assert.deepEqual(Object.keys(state.removed).sort(), ['meeting:archived-2', 'session:archived-1']);
  assert.equal(state.removed['session:archived-1'].name, '接口项目');
  state = await createSidebarFolderStore({ dataDir }).list();
  assert.equal(state.removed['meeting:archived-2'].name, '接口项目', 'record survives restart');
  const other = (await store.create('新目录')).folders[0].id;
  state = await store.assign('meeting:archived-2', other);
  assert.equal(state.removed['meeting:archived-2'], undefined, 'moving to a folder drops the old-folder memory');
  state = await store.forget(['session:archived-1']);
  assert.deepEqual(state.removed, {});
});

test('old data without removed records stays valid; a bad removed record is rejected without touching disk', async t => {
  const dataDir = tempDir(t), file = path.join(dataDir, 'sidebar-folders.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, folders: [], assignments: {} }));
  assert.deepEqual(await createSidebarFolderStore({ dataDir }).list(), { version: 1, folders: [], assignments: {} });
  fs.writeFileSync(file, JSON.stringify({ version: 1, folders: [], assignments: {}, removed: { 'session:x': { name: '' } } }));
  await assert.rejects(createSidebarFolderStore({ dataDir }).list(), /原目录记录/);
});

test('archive hits group by live folder order, then deleted folders, then unclassified; empty groups never appear', () => {
  const origins = {
    'session:a': { id: 'folder-b', name: '乙', deleted: false },
    'session:b': { id: 'folder-a', name: '甲', deleted: false },
    'session:c': { id: null, name: '旧目录', deleted: true },
    'session:d': { id: null, name: '未分类', deleted: false },
    'session:e': { id: 'folder-b', name: '乙', deleted: false },
  };
  const hits = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ hubSessionId: id }));
  const groups = groupArchiveHits(hits, {
    folderKeyOf: hit => hit.hubSessionId === 'f' ? null : 'session:' + hit.hubSessionId,
    originOf: key => origins[key],
    folderOrder: ['folder-a', 'folder-b', 'folder-empty'],
  });
  assert.deepEqual(groups.map(g => [g.name, g.deleted, g.hits.map(h => h.hubSessionId).join('')]),
    [['甲', false, 'b'], ['乙', false, 'ae'], ['旧目录', true, 'c'], ['未分类', false, 'df']]);
});

test('renderer controller reports live folder, remembered deleted folder, or unclassified', () => {
  const listeners = new Map();
  const controller = createSidebarFoldersController({ document: {}, storage: { getItem: () => null, setItem() {} },
    ipcRenderer: { invoke: async () => ({ ok: true }), on: (name, fn) => listeners.set(name, fn) } });
  listeners.get('sidebar-folders:changed')(null, { state: { version: 1, folders: [{ id: 'folder-x', name: '项目' }],
    assignments: { 'session:a': 'folder-x' }, removed: { 'session:b': { name: '旧目录', at: 1 } } } });
  assert.deepEqual(controller.originOf('session:a'), { id: 'folder-x', name: '项目', deleted: false });
  assert.deepEqual(controller.originOf('session:b'), { id: null, name: '旧目录', deleted: true });
  assert.deepEqual(controller.originOf('session:c'), { id: null, name: '未分类', deleted: false });
  assert.equal(controller.removedOrigin('session:b'), '旧目录');
});
