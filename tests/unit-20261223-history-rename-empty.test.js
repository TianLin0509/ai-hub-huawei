'use strict';
// 反馈 #3062：恢复历史会话里有很多空会话；/rename 改过的名字列表不显示、顶部搜索搜不到。
// 记录形状照绿区真实 CodeAgent 记录的类型和字段名（空会话只有 system/init 行；custom-title 带 customTitle、sessionId），内容为合成。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-3062-'));
Object.assign(process.env, { USERPROFILE: HOME, HOME, CLAUDE_HUB_DATA_DIR: path.join(HOME, 'hub-data'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(HOME, '.cac') });
const archive = require('../core/session-archive.js'), sources = require('../core/session-search-sources');
const { normalizeItems, filterItems } = require('../renderer/launch-f4-resume');
const ROOT = path.join(HOME, '.cac', 'projects');
const row = o => JSON.stringify(o) + '\n';
const init = id => row({ type: 'system', subtype: 'init', cwd: 'D:\\work', sessionId: id });
const user = (id, text) => row({ type: 'user', cwd: 'D:\\work', sessionId: id, message: { role: 'user', content: text } });
const renamed = (id, name) => row({ type: 'custom-title', customTitle: name, sessionId: id });
function write(id, body, ageS = 0) {
  const file = path.join(ROOT, 'D--work', id + '.jsonl'); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body); const at = Date.now() / 1000 - ageS; fs.utimesSync(file, at, at); return file;
}
test.beforeEach(() => { fs.rmSync(ROOT, { recursive: true, force: true }); archive.invalidateCache(); });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const list = limit => archive.listRecent(limit, { provider: 'codeagent', force: true });

test('没问过一句的空会话不列，也不挤掉更早的真实会话', async () => {
  for (let i = 0; i < 12; i++) write('empty-' + i, init('empty-' + i), i);
  write('real-1', init('real-1') + user('real-1', '看下调度日志'), 100); write('real-2', init('real-2') + user('real-2', '改一下配置'), 200);
  assert.deepEqual((await list(2)).map(x => x.sessionId), ['real-1', 'real-2']);
});
test('只发过图片、没有文字的会话照样列出', async () => {
  write('img', init('img') + row({ type: 'user', message: { role: 'user', content: [{ type: 'image', source: {} }] } }));
  assert.equal((await list(10)).length, 1);
});
test('/rename 的名字：列表显示最后一次的，按新名字和第一句都筛得到', async () => {
  write('r', init('r') + user('r', '看下调度日志') + renamed('r', '旧名字') + renamed('r', '上行功控排查'));
  const items = normalizeItems({ codeagent: await list(10) });
  assert.equal(items[0].title, '上行功控排查');
  assert.equal(filterItems(items, { query: '功控' }).length, 1); assert.equal(filterItems(items, { query: '调度日志' }).length, 1);
});
for (const pad of [0, 1, 7, 40]) test(`大文件里的 /rename 名字也读得到，正文里引用的不算（错位 ${pad}）`, async () => {
  const filler = user('b', '填充'.repeat(100)), head = init('b') + user('b', '第一句' + 'x'.repeat(pad)), big = 1024 * 1024;
  let body = head; while (Buffer.byteLength(body) < big - 60) body += filler;
  body += renamed('b', '跨块的名字'); while (Buffer.byteLength(body) < 2.5 * big) body += filler;
  write('b', body + user('b', '引用 {"type":"custom-title","customTitle":"假名字"}'));
  const [it] = await list(10); assert.equal(it.customTitle, '跨块的名字'); assert.equal(it.turnCount, body.split('"type":"user"').length);
});
test('顶部搜索：没绑定 Hub 的会话用新名字当标题；Hub 另有名字时两个都能搜', () => {
  const filePath = write('s', init('s') + user('s', '看下调度日志') + renamed('s', '上行功控排查'));
  const base = { type: 'claude', key: 'k', signature: 'x', filePath, provider: 'codeagent', nativeSessionId: 's', mtime: 1 };
  const free = sources.parseSourceDescriptor({ ...base, hubSession: null }, {}, {});
  assert.equal(free.session.title, '上行功控排查'); assert.equal(free.docs[0].text, '上行功控排查');
  const bound = sources.parseSourceDescriptor({ ...base, hubSession: { id: 'h', title: 'Hub 里的名字' } }, {}, {});
  assert.equal(bound.session.title, 'Hub 里的名字'); assert.match(bound.docs[0].text, /Hub 里的名字.*上行功控排查/);
});
test('顶部搜索真正入库后：Hub 里开着的会话改名，按两个名字都搜得到；再改 Hub 名也不丢', async t => {
  const { SessionSearchEngine } = require('../core/session-search-engine');
  const transcriptPath = write('q', init('q') + user('q', '看下调度日志') + renamed('q', '上行功控排查'));
  const engine = new SessionSearchEngine({ databasePath: path.join(HOME, 'q.sqlite'), claudeRoots: [ROOT], codeagentRoots: [ROOT], prewarmOnOpen: false });
  t.after(() => engine.close());
  const hits = query => engine.index.search({ query, scopes: ['title'], timeRange: 'all' }).totalSessions;
  const bind = title => engine.refresh({ sessions: [{ hubId: 'h', kind: 'codeagent', ccSessionId: 'q', transcriptPath, cwd: 'D:\\work', title }] }, { immediate: true });
  await bind('甲侧会话'); assert.equal(hits('功控排查'), 1); assert.equal(hits('甲侧会话'), 1);
  await bind('乙侧会话'); assert.equal(hits('功控排查'), 1); assert.equal(hits('乙侧会话'), 1); assert.equal(hits('甲侧会话'), 0);
  fs.appendFileSync(transcriptPath, renamed('q', '下行波束')); await bind('乙侧会话'); assert.equal(hits('下行波束'), 1); assert.equal(hits('功控排查'), 0);
});
