'use strict';

// 文件库接进会话搜索引擎：Claude / Codex / Kimi / ACP 四家都收、旧库自动补抽、增量、清理、固定记录找回。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
// 测试路径都是虚构的：把「脚本产物还在」判为真（同进程时生效）。
require('../core/filelib-extract').setScriptPathProbe(() => true);
const { SessionSearchEngine } = require('../core/session-search-engine');
const C = require('./helpers/filelib-corpus');
const { FILES_VERSION } = require('../core/filelib-store');

const W = process.platform === 'win32' ? 'D:\\Work\\proj' : '/work/proj';
const w = (...parts) => path.join(W, ...parts);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-filelib-engine-'));
  const engines = [];
  t.after(async () => {
    for (const engine of engines) { try { await engine.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dirs = { claude: path.join(root, 'claude'), codex: path.join(root, 'codex'), kimi: path.join(root, 'kimi'), acp: path.join(root, 'acp'), meetings: path.join(root, 'meetings') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const open = (extra = {}) => {
    const engine = new SessionSearchEngine({
      databasePath: path.join(root, 'idx.sqlite'), claudeRoots: [dirs.claude], codexRoots: [dirs.codex], kimiRoots: [dirs.kimi],
      meetingDir: dirs.meetings, acpHistoryDir: dirs.acp, filelibUserStatePath: path.join(root, 'filelib-user.json'), ...extra,
    });
    engines.push(engine);
    return engine;
  };
  return { root, dirs, open };
}

const SNAPSHOT = { sessions: [{ id: 'hub-qwen-1', kind: 'qwen', title: '千问做幻灯片', cwd: W }], meetings: [] };

function writeAll(dirs) {
  C.writeClaude(dirs.claude, { sid: 'aaaaaaaa-0001', cwd: W, ops: [{ tool: 'Write', path: w('季度报告.md') }, { tool: 'Edit', path: w('季度报告.md') }, { tool: 'Write', path: 'src/app.js' }] });
  C.writeCodex(dirs.codex, { sid: 'bbbbbbbb-0000-0000-0000-000000000002', cwd: W, ops: [{ path: 'docs/设计方案.docx', add: true }, { path: w('src', 'app.js') }] });
  C.writeKimi(dirs.kimi, { sid: 'cccccccc-0003', ops: [{ path: w('数据.xlsx') }] });
  C.writeAcp(dirs.acp, { hubId: 'hub-qwen-1', cwd: W, ops: [{ path: w('幻灯片.pptx') }] });
}

test('四家的写文件操作都进文件库，同一文件跨会话合并版本，署名与会话标题正确', async t => {
  const { dirs, open } = fixture(t);
  writeAll(dirs);
  const engine = open();
  const status = await engine.refresh(SNAPSHOT, { force: true });
  assert.equal(status.filelib.state, 'ready');
  const list = engine.filelib('list', { page: 1, pageSize: 10 });
  const byName = Object.fromEntries(list.items.map(item => [item.name, item]));
  assert.deepEqual(Object.keys(byName).sort(), ['app.js', '数据.xlsx', '幻灯片.pptx', '季度报告.md', '设计方案.docx'].sort());
  assert.equal(byName['季度报告.md'].provider, 'claude');
  assert.equal(byName['季度报告.md'].versions, 2);
  assert.equal(byName['app.js'].versions, 2, 'Claude 的相对路径与 Codex 的绝对路径是同一个文件');
  assert.equal(byName['设计方案.docx'].provider, 'codex');
  assert.equal(byName['设计方案.docx'].op, 'create');
  assert.equal(byName['数据.xlsx'].provider, 'kimi');
  assert.equal(byName['幻灯片.pptx'].provider, 'qwen');
  assert.equal(byName['幻灯片.pptx'].sessionTitle, '千问做幻灯片');
  assert.equal(byName['幻灯片.pptx'].sessionKey, 'hub:hub-qwen-1');
  assert.equal(list.index.state, 'ready');
  assert.equal(list.index.searchable, 5);
  const history = engine.filelib('history', { path: w('src', 'app.js') });
  assert.deepEqual(history.entries.map(e => e.provider).sort(), ['claude', 'codex']);
});

test('增量：会话里新写一个文件只多一条；transcript 删掉后它独有的文件从库里消失', async t => {
  const { dirs, open } = fixture(t);
  writeAll(dirs);
  const engine = open();
  await engine.refresh(SNAPSHOT, { force: true });
  const file = C.writeKimi(dirs.kimi, { sid: 'cccccccc-0003', ops: [{ path: w('数据.xlsx') }, { path: w('新表.csv') }] });
  await engine.refresh(SNAPSHOT, { force: false, immediate: true });
  assert.equal(engine.filelib('list', { q: '新表' }).total, 1);
  fs.rmSync(path.dirname(path.dirname(path.dirname(file))), { recursive: true, force: true });
  await engine.refresh(SNAPSHOT, { force: false, immediate: true });
  assert.equal(engine.filelib('list', { q: '数据' }).total, 0);
  assert.equal(engine.filelib('list', {}).total, 4);
});

test('旧库自动迁移：升级前建好的索引不重建正文，只补抽文件操作', async t => {
  const { root, dirs, open } = fixture(t);
  writeAll(dirs);
  const first = open();
  await first.refresh(SNAPSHOT, { force: true });
  // 做成「升级前的库」：没有 files_v 列、没有文件表。
  first.index.db.exec(`DROP TABLE file_ops; DROP TABLE files; DROP TABLE files_fts; DROP TABLE files_cjk; DROP TABLE filelib_sources;
    ALTER TABLE sources DROP COLUMN files_v;`);
  const docIds = first.index.db.prepare('SELECT id FROM docs ORDER BY id').all().map(r => r.id);
  await first.close();
  first.index.db = null;

  const engine = open();
  assert.equal(engine.filelib('list', {}).total, 0, '补抽之前还没有文件');
  const status = await engine.refresh(SNAPSHOT, { force: false });
  assert.equal(status.parsedSources, 0, '会话正文一个都没重新解析写入');
  assert.equal(engine.filelib('list', {}).total, 5);
  assert.deepEqual(engine.index.db.prepare('SELECT id FROM docs ORDER BY id').all().map(r => r.id), docIds, '正文行原样保留');
  assert.equal(engine.index.db.prepare('SELECT count(*) AS c FROM sources WHERE files_v = ?').get(FILES_VERSION).c >= 3, true);
  // 再刷一次：已补抽过的不再动。
  const again = await engine.refresh(SNAPSHOT, { force: false, immediate: true });
  assert.equal(again.filelib.total, 0);
  assert.ok(fs.existsSync(root));
});

test('索引库被删后重建：固定与打开次数从备份文件找回', async t => {
  const { root, dirs, open } = fixture(t);
  writeAll(dirs);
  const first = open();
  await first.refresh(SNAPSHOT, { force: true });
  first.filelib('pin', { path: w('外部', '合同.pdf') });
  first.filelib('open', { path: w('季度报告.md') });
  await first.close();
  first.index.db = null;
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(root, `idx.sqlite${suffix}`), { force: true });
  const engine = open();
  assert.deepEqual(engine.filelib('list', { pinnedOnly: true }).items.map(i => i.name), ['合同.pdf']);
  await engine.refresh(SNAPSHOT, { force: true });
  assert.equal(engine.filelib('list', { q: '季度报告' }).items[0].openCount, 1);
});

test('用户打开文件库时还没有索引：立即开始建，状态报 building', async t => {
  const { dirs, open } = fixture(t);
  writeAll(dirs);
  const engine = open();
  const first = engine.filelib('list', {}, SNAPSHOT);
  assert.equal(first.total, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(engine.refreshPromise, '已经开始建');
  assert.equal(engine.filelibState().state, 'building');
  await engine.refreshPromise;
  assert.equal(engine.filelib('list', {}).total, 5);
  assert.equal(engine.filelibState().state, 'ready');
});

test('文件操作与会话正文同一个事务写：文件部分出错只回滚文件部分，会话照常可搜', async t => {
  const { dirs, open } = fixture(t);
  writeAll(dirs);
  const engine = open();
  const store = engine.index.filelib;
  const original = store.replaceSourceOps.bind(store);
  store.replaceSourceOps = (key, meta, ops) => {
    if (String(key).startsWith('kimi:')) throw new Error('模拟写入失败');
    return original(key, meta, ops);
  };
  const status = await engine.refresh(SNAPSHOT, { force: true });
  assert.equal(status.parsedSources >= 3, true);
  const names = engine.filelib('list', {}).items.map(item => item.name);
  assert.equal(names.includes('数据.xlsx'), false, 'Kimi 的文件部分已回滚');
  assert.equal(names.includes('季度报告.md'), true);
  const kimi = engine.index.db.prepare("SELECT files_v FROM sources WHERE key LIKE 'kimi:%'").get();
  assert.equal(kimi.files_v, 0, '失败的来源不记版本，下次刷新会补抽');
  assert.ok(engine.index.db.prepare("SELECT count(*) AS c FROM docs WHERE source_key LIKE 'kimi:%'").get().c > 0, 'Kimi 会话正文照常入库');
  assert.ok(String(status.lastError || '').includes('文件库写入失败') || (status.sourceErrors || []).some(e => e.includes('文件库写入失败')));
});

// P1-2（2026-12-12 审查修复）：老用户升级——旧库有会话、文件表是空的，刚刷过（TTL 内）也要立刻补抽；
// 首帧报 building 不报「就绪 · 0 个」；补抽完 ready 且有文件。主线程直写和后台写线程两种模式都覆盖。
for (const backgroundWriter of [false, true]) {
  test(`老用户升级：首次打开文件库先报 building，补抽完 ready 且计数 > 0（backgroundWriter=${backgroundWriter}）`, async t => {
    const { dirs, open } = fixture(t);
    writeAll(dirs);
    const first = open({ refreshTtlMs: 60 * 60 * 1000 });
    await first.refresh(SNAPSHOT, { force: true });
    first.index.db.exec(`DROP TABLE file_ops; DROP TABLE files; DROP TABLE files_fts; DROP TABLE files_cjk; DROP TABLE filelib_sources;
      ALTER TABLE sources DROP COLUMN files_v;`);
    await first.close();
    first.index.db = null;

    // 刚刷过（lastRefreshAt 在 TTL 内），旧逻辑下这里不会踢补抽。
    const engine = open({ refreshTtlMs: 60 * 60 * 1000, backgroundWriter });
    assert.equal(engine.statusValue.ready, true, '会话索引是就绪的');
    assert.equal(engine._fileBackfillPending, true);
    assert.notEqual(engine.filelibState().state, 'ready', '还没补抽，不能报就绪');
    const firstFrame = engine.filelib('list', {}, SNAPSHOT);
    assert.equal(firstFrame.total, 0);
    assert.equal(firstFrame.index.state, 'building', '首帧就是「索引建立中」');
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(engine.refreshPromise, '补抽已经开始');
    await engine.refreshPromise;
    assert.equal(engine._fileBackfillPending, false, '补抽完清零（写线程模式下主线程也清）');
    const after = engine.filelib('list', {});
    assert.equal(after.index.state, 'ready');
    assert.ok(after.index.searchable > 0, `可搜文件数 ${after.index.searchable}`);
    assert.equal(after.total, 5);
    // 清零后 TTL 内再打开不再重复踢刷新。
    engine.filelib('list', {}, SNAPSHOT);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(engine.refreshPromise, null);
  });
}

test('P2-4：add-pins 一个事务写完，部分失败不影响其余', async t => {
  const { open } = fixture(t);
  const engine = open();
  const result = engine.filelib('add-pins', { paths: [w('一.md'), w('二.md'), '相对.md'] });
  assert.deepEqual(result.added, [w('一.md'), w('二.md')]);
  assert.equal(result.errors.length, 1);
  assert.equal(engine.index.db.inTransaction ?? false, false, '事务已提交');
  assert.deepEqual(engine.filelib('list', { pinnedOnly: true }).items.map(i => i.name).sort(), ['一.md', '二.md'].sort());
});

test('脚本生成：Bash 命令和命令输出里的 PPT/表格/图片进文件库，标 script；rm 的不收；代码类不收', { skip: process.platform !== 'win32' }, async t => {
  const { dirs, open } = fixture(t);
  C.writeClaude(dirs.claude, { sid: 'dddddddd-0004', cwd: W, ops: [
    { tool: 'Bash', command: `python gen.py --out ${w('out', '季度汇报.pptx')}`, result: 'ok' },
    { tool: 'Bash', command: 'python export.py', result: `已导出 ${w('out', '销售明细.xlsx')}\n截图：${w('shots', 'ui.png')}` },
    { tool: 'Bash', command: `rm -f ${w('out', '旧图.png')}`, result: '' },
    { tool: 'Bash', command: `node ${w('tools', 'build.js')}`, result: '' },
  ] });
  const engine = open();
  await engine.refresh(SNAPSHOT, { force: true });
  const list = engine.filelib('list', { page: 1, pageSize: 10 });
  assert.deepEqual(list.items.map(i => i.name).sort(), ['季度汇报.pptx', '销售明细.xlsx', 'ui.png'].sort());
  assert.ok(list.items.every(i => i.op === 'script' && i.provider === 'claude'));
  assert.equal(engine.filelib('history', { path: w('out', '销售明细.xlsx') }).entries[0].op, 'script');
  assert.equal(engine.filelib('list', { q: '季度汇报' }).items[0].name, '季度汇报.pptx');
});

test('v1 库升级到 v2：会话正文不重写，只补抽文件表，脚本生成的文件补进来，原有文件与固定保留', { skip: process.platform !== 'win32' }, async t => {
  const { dirs, open } = fixture(t);
  writeAll(dirs);
  C.writeClaude(dirs.claude, { sid: 'eeeeeeee-0005', cwd: W, ops: [{ tool: 'Bash', command: 'python make.py', result: `saved ${w('汇报.pptx')}` }] });
  const first = open();
  await first.refresh(SNAPSHOT, { force: true });
  first.filelib('pin', { path: w('季度报告.md'), pinned: true });
  // 做成 v1 库：脚本生成的操作删掉、各来源记回 files_v = 1。
  first.index.db.exec("DELETE FROM file_ops WHERE op = 'script'; UPDATE sources SET files_v = 1; UPDATE filelib_sources SET files_v = 1;");
  first.index.db.exec("DELETE FROM files WHERE versions = 0 AND pinned = 0");
  const docIds = first.index.db.prepare('SELECT id FROM docs ORDER BY id').all().map(r => r.id);
  assert.equal(first.filelib('list', { q: '汇报' }).total, 0);
  await first.close();
  first.index.db = null;

  const engine = open();
  assert.equal(engine.filelibState().state, 'idle', '待补抽时不报就绪');
  const status = await engine.refresh(SNAPSHOT, { force: false });
  assert.equal(status.parsedSources, 0);
  assert.deepEqual(engine.index.db.prepare('SELECT id FROM docs ORDER BY id').all().map(r => r.id), docIds, '正文行原样保留');
  assert.equal(engine.filelib('list', { q: '汇报' }).items[0].name, '汇报.pptx');
  assert.equal(engine.filelib('list', {}).total, 6);
  assert.equal(engine.filelib('list', { pinnedOnly: true }).items[0].name, '季度报告.md');
  assert.equal(engine.filelibState().state, 'ready');
});

test('P2-4：升级后的补抽在后台按预算分轮做，没做完不报就绪；隔一会儿自动续上；用户打开文件库时一次补完', async t => {
  const { dirs, open } = fixture(t);
  writeAll(dirs);
  C.writeClaude(dirs.claude, { sid: 'ffffffff-0006', cwd: W, ops: [{ tool: 'Write', path: w('补充.md') }] });
  const first = open();
  await first.refresh(SNAPSHOT, { force: true });
  first.index.db.exec('DELETE FROM file_ops; DELETE FROM files; UPDATE sources SET files_v = 0;');
  await first.close();
  first.index.db = null;

  // 预算 0：每轮只补一个来源；续轮间隔拉长到测试期间不会自己触发。
  const engine = open({ fileBackfillBudgetMs: 0, fileBackfillIntervalMs: 600_000 });
  const round = await engine.refresh(SNAPSHOT, { force: false });
  assert.ok(round.fileBackfillRemaining >= 2, `还剩 ${round.fileBackfillRemaining} 个来源没补`);
  assert.equal(engine._fileBackfillPending, true);
  assert.equal(engine.filelibState().state, 'idle', '没补完不报就绪');
  assert.ok(engine._backfillTimer, '已安排下一轮');
  const partial = engine.filelib('list', {}).total;
  assert.ok(partial >= 1 && partial < 5);
  // 用户打开文件库：一次补完。
  engine.filelib('list', {}, SNAPSHOT);
  await new Promise(resolve => setTimeout(resolve, 20));
  await engine.refreshPromise;
  assert.equal(engine._fileBackfillPending, false);
  assert.equal(engine.filelib('list', {}).total, 6);
  assert.equal(engine.filelibState().state, 'ready');
});

test('ACP 历史库：execute 工具的命令和输出里的脚本产物也收（FILES_VERSION=2 不能把 ACP 来源空刷过去）', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-acp-exec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const W = path.join(dir, 'work');
  const deck = path.join(W, '周报.pptx');
  const shot = path.join(W, '截图.png');
  const file = C.writeAcp(path.join(dir, 'acp'), { hubId: 'hub-qwen-exec', cwd: W, ops: [
    { path: path.join(W, 'a.md') },
    { path: deck, item: { kind: 'execute', title: 'python make.py', locations: [], rawInput: { command: `python make.py --out "${deck}"` }, rawOutput: `saved ${shot}` } },
  ] });
  const { readAcpFileOps } = require('../core/filelib-acp');
  // 原始候选里同一路径可能出现两次（locations 与 rawInput），去重在 finalizeFileOps 里做。
  const got = [...new Set(readAcpFileOps(file).ops.map(op => `${path.basename(op.rawPath)}|${op.op}`))].map(v => v.split('|')).sort();
  assert.deepEqual(got, [['a.md', 'create'], ['周报.pptx', 'script'], ['截图.png', 'script']].sort());
});
