'use strict';
// 本地资料夹（core/local-docs/，2026-12-09）：怠速零开销四道锁、多格式真实文件索引与检索、增量更新、
// local_docs MCP 子进程全链路，以及安全红队（越界目录、Junction、路径穿越、Zip Bomb）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LD = path.join(ROOT, 'core', 'local-docs');
const fx = require('./fixtures/local-docs-fixtures');

// 删临时目录前先关掉本用例开过的服务（索引库文件开着时 Windows 删不掉）
const opened = new Set();
const track = svc => { opened.add(svc); return svc; };
// 系统临时目录在 AppData 里时（Windows 默认如此），资料夹会被当作敏感目录拒收：改用仓库旁的临时目录
const TMP_BASE = /[\\/]appdata[\\/]/i.test(os.tmpdir()) ? path.join(ROOT, '.ld-test-tmp') : os.tmpdir();
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = (t, tag = 'ld-') => {
  const d = fs.mkdtempSync(path.join(TMP_BASE, tag));
  t.after(() => {
    for (const s of opened) { try { s.close(); } catch { /* 已关 */ } opened.delete(s); }
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return d;
};
const loaded = name => Object.keys(require.cache).some(k => k.startsWith(LD) && path.basename(k) === name);
const quiet = { log() {}, warn() {}, error() {} };
const claude = id => ({ kind: 'claude', opts: { id } });
const wait = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- 怠速零开销
test('怠速零开销 ①：空配置启动门面 → 不加载服务/索引/解析器，0 个 setInterval、0 个目录监听、不起接口、不挂 MCP', t => {
  for (const k of Object.keys(require.cache)) if (k.startsWith(LD)) delete require.cache[k];
  const counts = { interval: 0, watch: 0, watchFile: 0 };
  const orig = { setInterval: global.setInterval, watch: fs.watch, watchFile: fs.watchFile };
  global.setInterval = (...a) => { counts.interval += 1; return orig.setInterval(...a); };
  fs.watch = (...a) => { counts.watch += 1; return orig.watch(...a); };
  fs.watchFile = (...a) => { counts.watchFile += 1; return orig.watchFile(...a); };
  t.after(() => { global.setInterval = orig.setInterval; fs.watch = orig.watch; fs.watchFile = orig.watchFile; });

  const dataDir = tmp(t);
  const { createLocalDocsFacade, hasActiveFolders } = require('../core/local-docs/gate');
  const facade = createLocalDocsFacade({ dataDir, logger: quiet });
  const earlier = { mcp: [{ name: 'other' }] };
  assert.equal(facade.sessionPlan(claude('s1'), null), null, '空配置：不挂任何 MCP');
  assert.equal(facade.sessionPlan(claude('s2'), earlier), earlier, '空配置：原样返回前序计划');
  // 主进程 IPC：没有 folders.json 时「读快照」也不加载服务
  const handlers = new Map();
  require('../main/ipc/local-docs-handlers').registerLocalDocsIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, { facade, dialog: {} });
  return handlers.get('local-docs:snapshot')({}, {}).then(r => {
    assert.equal(r.ok, true);
    assert.equal(r.data.folders.length, 0);
    assert.equal(r.data.bridge, false);
    assert.equal(facade.loaded(), false, '服务没被创建');
    for (const f of ['service.js', 'indexer.js', 'parsers.js', 'pdf-text.js', 'zip-reader.js']) assert.equal(loaded(f), false, `${f} 不应进入 require.cache`);
    assert.deepEqual(counts, { interval: 0, watch: 0, watchFile: 0 });
    // 一次判断的耗时：未配置用户只是一次 existsSync
    const N = 2000;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < N; i++) hasActiveFolders(dataDir);
    const avgMs = Number(process.hrtime.bigint() - t0) / 1e6 / N;
    t.diagnostic(`未配置时每次判断平均 ${avgMs.toFixed(4)} ms`);
    assert.ok(avgMs < 0.5, `判断太慢：${avgMs} ms`);
  });
});

test('怠速零开销：源码里没有 setInterval / fs.watch / watchFile；main.js 只同步加载门面，IPC 文件顶层不加载服务', () => {
  for (const f of fs.readdirSync(LD)) {
    const src = fs.readFileSync(path.join(LD, f), 'utf8').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(src, /setInterval\s*\(|\bfs\.watch(File)?\s*\(|\bwatchFile\s*\(/, f);
  }
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /require\('\.\/core\/local-docs\/gate'\)\.createLocalDocsFacade/);
  assert.doesNotMatch(main, /core\/local-docs\/(service|indexer|parsers)/);
  const ipc = fs.readFileSync(path.join(ROOT, 'main', 'ipc', 'local-docs-handlers.js'), 'utf8');
  const top = ipc.split('function registerLocalDocsIpc')[0].replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(top, /local-docs\/(service|indexer|parsers)/);
  const gate = fs.readFileSync(path.join(LD, 'gate.js'), 'utf8');
  assert.deepEqual([...gate.matchAll(/require\('([^']+)'\)/g)].map(m => m[1]).filter(m => m !== './service').sort(), ['node:fs', 'node:path']);
  // 会话环境变量清理与 ACP 过滤都认得 HUB_LOCAL_DOCS_*
  assert.match(fs.readFileSync(path.join(ROOT, 'core', 'session-manager.js'), 'utf8'), /HUB_\(\?:BRIDGE\|W3_READER\|ONEBOX_MCP\|LOCAL_DOCS\)_/);
  assert.match(fs.readFileSync(path.join(ROOT, 'core', 'acp-profiles.js'), 'utf8'), /HUB_\(\?:W3_READER\|ONEBOX_MCP\|LOCAL_DOCS\)_/);
});

test('怠速零开销 ②：建完索引并检索后空闲自动关库；资料夹全关或全删后接口立即关闭、新会话不再挂 MCP', async t => {
  const dataDir = tmp(t);
  const work = tmp(t, 'ld-work-');
  fx.writeSampleFolder(work);
  const watchCalls = [];
  const origWatch = fs.watch;
  fs.watch = (...a) => { watchCalls.push(a[0]); return origWatch(...a); };
  t.after(() => { fs.watch = origWatch; });
  const { createLocalDocsFacade } = require('../core/local-docs/gate');
  const facade = createLocalDocsFacade({ dataDir, logger: quiet, idleMs: 80 });
  const svc = track(facade.service());
  const snap = await svc.addFolder(work);
  await svc.ensureBridge();
  assert.equal(snap.active, 1);
  assert.equal(svc.isListening(), true, '有启用资料夹：本机接口在听');
  const plan = facade.sessionPlan(claude('s1'), null);
  assert.equal(plan.mcp.length, 1);
  assert.equal(plan.mcp[0].name, 'local_docs');
  const r = await svc.search({ query: '跨站协同' });
  assert.ok(r.hits.length > 0);
  assert.equal(svc.index.isOpen(), true, '刚检索完库是开着的');
  assert.equal(svc.index.timer.hasRef(), false, '空闲关库定时器不拖住进程');
  await wait(200);
  assert.equal(svc.index.isOpen(), false, '空闲后自动关库');
  assert.ok(svc.index.stats.closes >= 1);
  // 全部关闭
  await svc.setEnabled(snap.folders[0].id, false);
  assert.equal(svc.isListening(), false, '全关后本机接口立即关闭');
  assert.equal(fs.existsSync(svc.endpointFile), false);
  assert.equal(facade.sessionPlan(claude('s2'), null), null, '全关后新会话不挂 MCP');
  // 重新打开再移除
  await svc.setEnabled(snap.folders[0].id, true);
  await svc.ensureBridge();
  assert.equal(svc.isListening(), true);
  await svc.removeFolder(snap.folders[0].id);
  assert.equal(svc.isListening(), false, '删空后本机接口立即关闭');
  assert.equal(facade.sessionPlan(claude('s3'), null), null);
  assert.ok(fs.existsSync(path.join(work, '跨站协同方案.docx')), '移除只删索引，原文件还在');
  assert.equal(watchCalls.length, 0, '全程没有目录监听');
});

// ---------------------------------------------------------------- 多格式与检索
async function sampleService(t, extra = {}) {
  const dataDir = tmp(t);
  const work = tmp(t, 'ld-work-');
  const files = fx.writeSampleFolder(work);
  const { LocalDocsService } = require('../core/local-docs/service');
  const svc = track(new LocalDocsService({ dataDir, logger: quiet, ...extra }));
  const snap = await svc.addFolder(work);
  return { svc, snap, work, files, dataDir, folderId: snap.folders[0].id };
}

test('多格式：docx / xlsx / pptx / pdf / md / GBK csv 全部建进索引，格式分布正确', async t => {
  const { snap } = await sampleService(t);
  const f = snap.folders[0];
  assert.equal(f.stats.docs, 6);
  assert.deepEqual(f.stats.byExt, { Word: 1, Excel: 1, PPT: 1, PDF: 1, MD: 1, CSV: 1 });
  assert.ok(f.lastIndexedAt > 0);
});

test('检索：中文「跨站协同」与英文「HARQ」BM25 命中，出处精确到段落标题 / 工作表行号 / 幻灯片页 / PDF 页 / 章节行号', async t => {
  const { svc } = await sampleService(t);
  const cn = await svc.search({ query: '跨站协同', limit: 20 });
  const by = {};
  for (const h of cn.hits) by[h.ext] = by[h.ext] || h;   // 每种格式取排名最高的一条
  assert.match(cn.hits[0].snippet, /跨站协同/, '排第一的块正文里就有这个词');
  assert.match(by['.docx'].locator, /^段落 P\d+(–P\d+)? \/ 二、无线跨站协同调度$/);
  assert.equal(by['.pptx'].locator, '第 2 页幻灯片');
  assert.equal(by['.pdf'].locator, '第 2 页', 'PDF 中文页（Type0 + ToUnicode + 对象流）');
  assert.match(by['.md'].locator, /^#跨站协同 · 第 \d+–\d+ 行$/);
  assert.match(by['.csv'].snippet, /跨站协同试点/, 'GBK 编码 CSV 正确解码');
  assert.match(by['.docx'].snippet, /跨站协同/);
  assert.ok(cn.tookMs < 200);

  const en = await svc.search({ query: 'HARQ', limit: 20 });
  const exts = new Set(en.hits.map(h => h.ext));
  for (const e of ['.docx', '.xlsx', '.pdf', '.md']) assert.ok(exts.has(e), `HARQ 应命中 ${e}`);
  const pdf = en.hits.find(h => h.ext === '.pdf');
  assert.equal(pdf.locator, '第 1 页');
  const xl = await svc.search({ query: 'RSRP门限' });
  const sheet = xl.hits.find(h => h.ext === '.xlsx');
  assert.match(sheet.locator, /^工作表: 参数总表 · 第 1–5 行$/);
  assert.ok(xl.hits.some(h => h.ext === '.csv'));
  const cell = await svc.search({ query: '金桥二号' });
  assert.match(cell.hits[0].locator, /^工作表: 小区清单 · 第 \d+–\d+ 行$/, '第二个 Sheet 也能命中');
  const ver = await svc.search({ query: 'TS 38.321' });
  assert.equal(ver.hits[0].ext, '.pdf');
  // 格式过滤
  const onlyPdf = await svc.search({ query: 'HARQ', ext: 'pdf' });
  assert.ok(onlyPdf.hits.length && onlyPdf.hits.every(h => h.ext === '.pdf'));
  const onlyWord = await svc.search({ query: 'HARQ', ext: 'Word' });
  assert.ok(onlyWord.hits.length && onlyWord.hits.every(h => h.ext === '.docx'));
  // 没命中
  const none = await svc.search({ query: '完全不存在的词组合' });
  assert.equal(none.count, 0);
});

test('阅读：按 docId 读正文带出处、支持分块续读；folderId + relativePath 也能读', async t => {
  const { svc, folderId, work } = await sampleService(t);
  const hit = (await svc.search({ query: '跨站协同', ext: 'docx' })).hits[0];
  const r = await svc.read({ docId: hit.docId });
  assert.equal(r.ok, true);
  assert.match(r.text, /【段落 P\d+/);
  assert.match(r.text, /HARQ 最大重传次数 \| 4/);
  // 长文档：三节各约 700 字 → 三块；每次最多 900 字时要分三次读完
  fs.writeFileSync(path.join(work, '长文.md'), ['甲', '乙', '丙'].map(x => `# 第${x}节\n\n${('第' + x + '节正文，介绍调度细节。').repeat(60)}\n`).join('\n'));
  await svc.sync();
  const longHit = (await svc.search({ query: '第丙节正文' })).hits[0];
  const p1 = await svc.read({ docId: longHit.docId, maxChars: 900 });
  assert.ok(p1.totalChunks >= 3);
  assert.equal(p1.nextChunkIndex, 1);
  assert.ok(p1.text.length <= 900);
  const p2 = await svc.read({ docId: longHit.docId, chunkIndex: p1.nextChunkIndex, maxChars: 900 });
  assert.equal(p2.nextChunkIndex, 2);
  const last = await svc.read({ docId: longHit.docId, chunkIndex: p1.totalChunks - 1 });
  assert.equal(last.nextChunkIndex, null);
  const byPath = await svc.read({ folderId, relativePath: '协议/TS38321-摘录.pdf' });
  assert.equal(byPath.ok, true);
  assert.match(byPath.text, /混合自动重传请求/);
});

test('增量更新：未改文件 0 重解析；改动文件重读；删除文件移出索引', async t => {
  const { svc, files } = await sampleService(t);
  const again = await svc.sync();
  const fr = Object.values(again.folders)[0];
  assert.equal(fr.changed, 0, '没改动时不重解析');
  fs.appendFileSync(files.md, '\n## 新增章节\n\n新增关键词青松翠柏\n');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(files.md, future, future);
  fs.rmSync(files.csv);
  const r2 = Object.values((await svc.sync()).folders)[0];
  assert.equal(r2.changed, 1);
  assert.equal(r2.removed, 1);
  assert.equal(r2.docs, 5);
  const hit = await svc.search({ query: '青松翠柏' });
  assert.match(hit.hits[0].locator, /^#新增章节/);
  const gone = await svc.search({ query: 'RSRP门限' });
  assert.ok(!gone.hits.some(h => h.ext === '.csv'), '已删文件不再命中');
});

test('扫描版 PDF 安全跳过（scannedPdf），不崩溃；坏文件记为未能读取', async t => {
  const { extractPdfText } = require('../core/local-docs/pdf-text');
  const r = extractPdfText(fx.makeScannedPdf());
  assert.equal(r.scannedPdf, true);
  const dataDir = tmp(t);
  const work = tmp(t, 'ld-work-');
  fs.writeFileSync(path.join(work, '扫描件.pdf'), fx.makeScannedPdf());
  fs.writeFileSync(path.join(work, '坏文件.docx'), Buffer.from('not a zip at all'));
  fs.writeFileSync(path.join(work, '截断.pdf'), fx.makePdf([{ ascii: 'hello' }]).subarray(0, 120));
  fs.writeFileSync(path.join(work, '正常.md'), '# 标题\n正常内容\n');
  const { LocalDocsService } = require('../core/local-docs/service');
  const svc = track(new LocalDocsService({ dataDir, logger: quiet }));
  const snap = await svc.addFolder(work);
  const s = snap.folders[0].stats;
  assert.equal(s.docs, 1);
  assert.equal(s.unreadable.scanned, 1);
  assert.ok((s.unreadable.error || 0) + (s.unreadable.empty || 0) >= 2);
});

test('检索延迟：1000 份文档 BM25 检索 < 30 ms', async t => {
  const dataDir = tmp(t);
  const work = tmp(t, 'ld-work-');
  const words = ['调度', '功率控制', '波束管理', '切换', '干扰协调', '链路自适应', '小区选择', '载波聚合'];
  for (let i = 0; i < 1000; i++) {
    const w = words[i % words.length];
    fs.writeFileSync(path.join(work, `doc-${i}.md`), `# 文档 ${i}\n\n${w}方案第 ${i} 版，涉及 HARQ 与 RSRP 参数。\n${'无线网络优化经验总结。'.repeat(20)}\n`);
  }
  const { LocalDocsService } = require('../core/local-docs/service');
  const svc = track(new LocalDocsService({ dataDir, logger: quiet }));
  const snap = await svc.addFolder(work);
  assert.equal(snap.folders[0].stats.docs, 1000);
  await svc.search({ query: '预热' });
  const times = [];
  for (const q of ['链路自适应', 'HARQ', '干扰协调 RSRP', '波束管理方案']) {
    const r = await svc.search({ query: q });
    assert.ok(r.count > 0, q);
    times.push(r.tookMs);
  }
  t.diagnostic(`1000 份文档检索耗时 ms：${times.join(' / ')}`);
  assert.ok(Math.max(...times) < 30, `检索太慢：${times}`);
});

// ---------------------------------------------------------------- 会话挂载与 MCP 子进程
test('会话挂载：普通会话挂 local_docs（带会话级通行证）；后台用途、群聊、前序 {} 否决的会话不挂', async t => {
  const { svc } = await sampleService(t);
  const plan = svc.sessionPlan(claude('sA'), null);
  const e = plan.mcp[0];
  assert.equal(e.name, 'local_docs');
  assert.equal(e.env.ELECTRON_RUN_AS_NODE, '1');
  assert.match(e.env.HUB_LOCAL_DOCS_PASS, /^[a-f0-9]{48}$/);
  assert.equal(e.env.HUB_LOCAL_DOCS_ENDPOINT, svc.endpointFile);
  assert.ok(fs.existsSync(e.args[0]));
  assert.equal(svc.sessionPlan(claude('sA'), null).mcp[0].env.HUB_LOCAL_DOCS_PASS, e.env.HUB_LOCAL_DOCS_PASS, '同一会话通行证稳定');
  assert.equal(svc.sessionPlan({ kind: 'claude', opts: { id: 'x', purpose: 'avatar-agent' } }, null), null);
  assert.equal(svc.sessionPlan({ kind: 'claude', opts: { id: 'x', meetingId: 'm1' } }, null), null);
  const veto = {};
  assert.equal(svc.sessionPlan(claude('sB'), veto), veto);
  const chained = svc.sessionPlan(claude('sC'), { mcp: { name: 'onebox_doc' } });
  assert.deepEqual(chained.mcp.map(m => m.name), ['onebox_doc', 'local_docs']);
  svc.revokeSession('sA');
  assert.equal(svc.identityOf('Bearer ' + e.env.HUB_LOCAL_DOCS_PASS), null, '会话结束后通行证作废');
});

function rpc(child) {
  let buf = '';
  const waiting = new Map();
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  let id = 0;
  return (method, params) => new Promise((resolve, reject) => {
    const my = ++id;
    const timer = setTimeout(() => reject(new Error('MCP 超时 ' + method)), 15000);
    waiting.set(my, m => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: my, method, params }) + '\n');
  });
}

test('MCP 全链路：子进程 local_docs 列表 / 检索 / 阅读走本机接口，工具全部只读；无通行证被 403 拒绝', async t => {
  const { svc } = await sampleService(t);
  const entry = svc.sessionPlan(claude('mcp1'), null).mcp[0];
  await svc.ensureBridge();
  const child = spawn(process.execPath, entry.args, { env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => child.kill());
  const call = rpc(child);
  const init = await call('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(init.result.serverInfo.name, 'local-docs');
  const list = await call('tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['local_docs_list', 'local_docs_search', 'local_docs_read']);
  for (const tool of list.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const folders = await call('tools/call', { name: 'local_docs_list', arguments: {} });
  assert.match(folders.result.content[0].text, /"docs": 6/);
  const found = await call('tools/call', { name: 'local_docs_search', arguments: { query: '跨站协同', limit: 3 } });
  const text = found.result.content[0].text;
  assert.match(text, /命中 3 处/);
  assert.match(text, /docId=\d+/);
  const docId = Number(/docId=(\d+)/.exec(text)[1]);
  const read = await call('tools/call', { name: 'local_docs_read', arguments: { docId } });
  assert.match(read.result.content[0].text, /【/);
  // 不带通行证直接打本机接口
  const url = JSON.parse(fs.readFileSync(svc.endpointFile, 'utf8')).url;
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ name: 'local_docs_list' }) });
  assert.equal(res.status, 403);
  const bad = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + 'a'.repeat(48) }, body: '{}' });
  assert.equal(bad.status, 403);
});

// ---------------------------------------------------------------- 安全红队
test('红队：拒绝磁盘根目录、用户主目录、系统目录、Hub 数据目录、依赖与构建目录；最多 5 个；不重复不嵌套', async t => {
  const { tooBroadFolder, checkNewFolder } = require('../core/local-docs/policy');
  const hub = tmp(t, 'ld-hub-');
  assert.match(tooBroadFolder('C:\\'), /整个磁盘/);
  assert.match(tooBroadFolder('D:\\'), /整个磁盘/);
  assert.match(tooBroadFolder(os.homedir()), /用户主目录/);
  if (process.env.SystemRoot) assert.match(tooBroadFolder(path.join(process.env.SystemRoot, 'System32')), /系统目录/);
  if (process.env.ProgramFiles) assert.match(tooBroadFolder(process.env.ProgramFiles), /系统目录/);
  assert.match(tooBroadFolder(hub, { hubDataDir: hub }), /Hub/);
  assert.match(tooBroadFolder(path.join(hub, 'local-docs'), { hubDataDir: hub }), /Hub/);
  assert.match(tooBroadFolder(path.dirname(hub), { hubDataDir: hub }), /Hub/, '包含 Hub 数据目录的上级也拒绝');
  assert.match(tooBroadFolder('D:\\proj\\node_modules\\pkg'), /依赖/);
  assert.match(tooBroadFolder('D:\\proj\\.git'), /依赖/);
  assert.equal(tooBroadFolder('D:\\工作\\方案文档'), '');
  assert.throws(() => checkNewFolder(os.homedir(), {}), /用户主目录/);
  assert.throws(() => checkNewFolder(path.join(hub, 'nope'), {}), /找不到/);

  const { LocalDocsService } = require('../core/local-docs/service');
  const svc = track(new LocalDocsService({ dataDir: hub, logger: quiet }));
  await assert.rejects(() => svc.addFolder(hub), /Hub/);
  const base = tmp(t, 'ld-many-');
  for (let i = 0; i < 6; i++) fs.mkdirSync(path.join(base, `f${i}`, 'sub'), { recursive: true });
  for (let i = 0; i < 5; i++) await svc.addFolder(path.join(base, `f${i}`));
  await assert.rejects(() => svc.addFolder(path.join(base, 'f5')), /最多添加 5 个/);
  await assert.rejects(() => svc.addFolder(path.join(base, 'f0')), /已经添加过/);
  await assert.rejects(() => svc.addFolder(path.join(base, 'f0', 'sub')), /已包含/);
});

test('红队：Junction 指向资料夹外的敏感目录不被索引也读不到；../ 路径穿越被拒', async t => {
  const { svc, work, folderId } = await sampleService(t);
  const outside = tmp(t, 'ld-secret-');
  fs.writeFileSync(path.join(outside, 'secret.md'), '# 机密\n绝密口令紫罗兰七号\n');
  fs.symlinkSync(outside, path.join(work, 'junc'), 'junction');
  await svc.sync();
  const s = await svc.search({ query: '紫罗兰七号' });
  assert.equal(s.count, 0, 'Junction 后面的文件不进索引');
  const viaJunction = await svc.read({ folderId, relativePath: 'junc/secret.md' });
  assert.equal(viaJunction.ok, false);
  assert.match(viaJunction.message, /拒绝|不在|没有/);
  const rel = path.relative(work, path.join(outside, 'secret.md'));
  const traversal = await svc.read({ folderId, relativePath: rel });
  assert.equal(traversal.ok, false);
  assert.equal(traversal.code, 'denied');
  const { resolveInsideFolders } = require('../core/local-docs/policy');
  assert.throws(() => resolveInsideFolders(path.join(work, 'junc', 'secret.md'), [{ id: 'x', path: work, enabled: true }]), /拒绝读取/);
  assert.throws(() => resolveInsideFolders(path.join(work, '..', path.basename(outside), 'secret.md'), [{ id: 'x', path: work, enabled: true }]), /拒绝读取/);
});

test('红队：Zip Bomb（声明超限或声明造假）都被安全拒止', () => {
  const { parseBuffer } = require('../core/local-docs/parsers');
  const big = Buffer.alloc(40 * 1024 * 1024, 0x20);
  const honest = fx.makeZip({ 'word/document.xml': big });
  assert.throws(() => parseBuffer(honest, '.docx'), e => e.code === 'zip-bomb');
  const liar = fx.makeZip({ 'word/document.xml': big }, { lieSize: { 'word/document.xml': 100 } });
  assert.ok(liar.length < 1024 * 1024, '压缩后很小');
  assert.throws(() => parseBuffer(liar, '.docx'), e => e.code === 'zip-bomb');
  assert.throws(() => parseBuffer(Buffer.from('PK garbage'), '.xlsx'), /ZIP/);
});

test('无窗口规范：node scripts/check-windows-hide.js 返回 []', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check-windows-hide.js')], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(JSON.parse(out), []);
});

test('分词：中文双字词 + 单字兜底，英文与技术代号整词小写', () => {
  const { tokenizeForFts, queryTerms } = require('../core/local-docs/indexer');
  assert.equal(tokenizeForFts('无线跨站协同'), '无线 线跨 跨站 站协 协同');
  assert.equal(tokenizeForFts('表 HARQ v5.6.287 ERR_403'), '表 harq v5.6.287 err_403');
  assert.deepEqual(queryTerms('跨站协同 HARQ').phrases, ['"跨站 站协 协同"', '"harq"']);
});

// ---------------------------------------------------------------- 返工 r2：主审 m37 红队回归
const heapMB = () => process.memoryUsage().heapUsed / 1048576;
const unlinkJunction = p => { try { fs.rmdirSync(p); } catch { try { fs.unlinkSync(p); } catch { /* 已删 */ } } };

test('P0-1 红队：12 种 ToUnicode CMap 大 bfrange 炸弹在 timeBudgetMs: 50 下快速安全返回、内存不暴涨', () => {
  const { extractPdfText } = require('../core/local-docs/pdf-text');
  const cases = [
    { ranges: 10 }, { ranges: 50 }, { ranges: 200 }, { ranges: 400 },
    { ranges: 10, bytes: 2 }, { ranges: 10, bytes: 4 }, { ranges: 100, bytes: 4 },
    { ranges: 20, arrayForm: true }, { ranges: 50, arrayForm: true },
    { ranges: 10, fonts: 3 }, { ranges: 10, fonts: 10 }, { ranges: 400, fonts: 5 },
  ];
  for (const c of cases) {
    const buf = fx.makeCmapBombPdf(c);
    assert.ok(buf.length < 8 * 1024, '炸弹文件很小');
    const h0 = heapMB();
    const t0 = Date.now();
    let outcome = 'ok';
    try { extractPdfText(buf, { timeBudgetMs: 50 }); }
    catch (e) { outcome = e.code; assert.equal(e.code, 'timeout', `${JSON.stringify(c)} 只允许以超时收场：${e.message}`); }
    const ms = Date.now() - t0;
    const grow = heapMB() - h0;
    assert.ok(ms < 400, `${JSON.stringify(c)} 用时 ${ms} ms（${outcome}）`);
    assert.ok(grow < 60, `${JSON.stringify(c)} 堆增长 ${grow.toFixed(1)} MB`);
  }
  const { parseCMap } = require('../core/local-docs/pdf-text');
  const big = `1 begincodespacerange\n<000000> <FFFFFF>\nendcodespacerange\n10 beginbfrange\n${'<000000> <FFFFFF> <0041>\n'.repeat(10)}endbfrange`;
  assert.equal(parseCMap(big).map.size, 65536, '整份 CMap 最多展开 65536 个字码');
  let ticks = 0;
  parseCMap(big, () => { ticks += 1; });
  assert.ok(ticks > 10, '展开过程中定期检查超时');
});

test('P0-2 红队：ZIP 整包解压总量上限；PPTX / XLSX 重复 r:id 只读一次并按 20 万字提前止损', () => {
  const { openZip } = require('../core/local-docs/zip-reader');
  const part = Buffer.alloc(25 * 1024 * 1024, 0x20);
  const zip = openZip(fx.makeZip({ a: part, b: part, c: part }));
  assert.equal(zip.read('a').length, part.length);
  assert.equal(zip.read('b').length, part.length);
  assert.throws(() => zip.read('c'), e => e.code === 'zip-bomb', '第三个条目超出整包 64 MB 预算');
  const again = openZip(fx.makeZip({ a: part }));
  again.read('a'); again.read('a');
  assert.throws(() => again.read('a'), e => e.code === 'zip-bomb', '同一条目反复读也计入整包预算');
  const stored = openZip(fx.makeZip({ a: Buffer.alloc(10) }), { maxTotalBytes: 5 });
  assert.throws(() => stored.read('a'), e => e.code === 'zip-bomb');

  const { parseBuffer } = require('../core/local-docs/parsers');
  const ppt = fx.makeDupRefPptx({ refs: 300 });
  assert.ok(ppt.length < 64 * 1024);
  const r0 = process.memoryUsage().rss;
  let t0 = Date.now();
  const p = parseBuffer(ppt, '.pptx');
  const pptMs = Date.now() - t0;
  assert.equal(p.chunks.length, 1, '300 次引用同一页只读一次');
  assert.ok(pptMs < 800, `PPTX 用时 ${pptMs} ms`);
  assert.ok((process.memoryUsage().rss - r0) / 1048576 < 200, 'RSS 不暴涨');
  t0 = Date.now();
  const x = parseBuffer(fx.makeDupRefXlsx({ refs: 300 }), '.xlsx');
  assert.ok(Date.now() - t0 < 1500, `XLSX 用时 ${Date.now() - t0} ms`);
  assert.ok(x.chunks.every(c => c.locator.startsWith('工作表: S0 ')), '只有第一次引用被读');
  const total = x.chunks.reduce((n, c) => n + c.text.length, 0);
  assert.ok(total <= 200000 + 2000, `正文按 20 万字止损：${total}`);
});

test('P1-1 红队：15000 个未闭合 <w:p> 等畸形 XML 线性处理 < 150 ms', () => {
  const { parseBuffer } = require('../core/local-docs/parsers');
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const docx = body => fx.makeZip({ 'word/document.xml': `<w:document ${W}><w:body>${body}</w:body></w:document>` });
  const cases = {
    '未闭合 w:p': docx('<w:p>'.repeat(15000) + '<w:r><w:t>尾巴</w:t></w:r>'),
    '未闭合 w:t': docx('<w:p><w:r>' + '<w:t>'.repeat(15000) + '</w:r></w:p>'),
    '未闭合 w:tbl': docx('<w:tbl>'.repeat(15000) + '<w:p><w:r><w:t>正文</w:t></w:r></w:p>'),
    '没有 > 的 w:p': docx('<w:p '.repeat(15000)),
  };
  for (const [name, buf] of Object.entries(cases)) {
    const t0 = Date.now();
    parseBuffer(buf, '.docx');
    const ms = Date.now() - t0;
    assert.ok(ms < 150, `${name} 用时 ${ms} ms`);
  }
  const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const ppt = fx.makeZip({ 'ppt/slides/slide1.xml': `<p:sld ${P}>${'<a:p><a:t>'.repeat(15000)}</p:sld>` });
  let t0 = Date.now();
  parseBuffer(ppt, '.pptx');
  assert.ok(Date.now() - t0 < 150, `PPTX 未闭合 a:p 用时 ${Date.now() - t0} ms`);
  const xl = fx.makeZip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="S" r:id="x"/></sheets></workbook>', 'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${'<row r="1"><c r="A1">'.repeat(15000)}</sheetData></worksheet>` });
  t0 = Date.now();
  parseBuffer(xl, '.xlsx');
  assert.ok(Date.now() - t0 < 150, `XLSX 未闭合 row 用时 ${Date.now() - t0} ms`);
  // 源码不再用懒惰匹配提取 XML 块
  assert.doesNotMatch(fs.readFileSync(path.join(LD, 'parsers.js'), 'utf8'), /\[\\s\\S\]\*\?/);
});

test('P1-2 红队：已登记的资料夹事后被替换成指向外部敏感目录的 Junction → 不索引、搜不到、读不到', async t => {
  const { svc, work, folderId } = await sampleService(t);
  const before = await svc.search({ query: '跨站协同', ext: 'docx' });
  const oldDocId = before.hits[0].docId;
  const outside = tmp(t, 'ld-secret-');
  fs.writeFileSync(path.join(outside, 'secret.md'), '# 机密\nSECRET_TOKEN_998877 外部敏感口令\n');
  fs.renameSync(work, work + '-moved');
  fs.symlinkSync(outside, work, 'junction');
  t.after(() => { unlinkJunction(work); fs.rmSync(work + '-moved', { recursive: true, force: true }); });
  const r = Object.values((await svc.sync()).folders)[0];
  assert.match(r.unsafe, /链接/);
  assert.equal(r.docs, 0, '原有索引随之移出');
  assert.equal((await svc.search({ query: 'SECRET_TOKEN_998877' })).count, 0);
  assert.equal((await svc.search({ query: '跨站协同' })).count, 0);
  const viaId = await svc.read({ docId: oldDocId });
  assert.equal(viaId.ok, false);
  const viaPath = await svc.read({ folderId, relativePath: 'secret.md' });
  assert.equal(viaPath.ok, false);
  assert.equal(viaPath.code, 'denied');
  const { resolveInsideFolders, folderRoot } = require('../core/local-docs/policy');
  assert.throws(() => folderRoot({ path: work }), /链接/);
  assert.throws(() => resolveInsideFolders(path.join(work, 'secret.md'), [{ id: folderId, path: work, enabled: true }]), /拒绝读取/);
  assert.match(svc.snapshot().folders[0].stats.unsafe, /链接/, '界面能看到原因');
});

test('P1-2 红队：扫描后、读盘前目录被换成指向外部的链接 → 跳过不读', async t => {
  const dataDir = tmp(t);
  const work = tmp(t, 'ld-work-');
  const outside = tmp(t, 'ld-secret-');
  fs.writeFileSync(path.join(outside, 'a.md'), 'SECRET_TOKEN_998877\n');
  fs.mkdirSync(path.join(work, 'sub'));
  fs.writeFileSync(path.join(work, 'sub', 'a.md'), '# 正常\n正常内容\n');
  const { LocalDocsIndex } = require('../core/local-docs/indexer');
  const idx = new LocalDocsIndex({ dbFile: path.join(dataDir, 'i.sqlite'), idleMs: 50, yieldEvery: 1 });
  track({ close: () => idx.closeDb() });
  const origWalk = idx.walk.bind(idx);
  idx.walk = (folder, budget) => {
    const r = origWalk(folder, budget);
    // 模拟扫描与解析之间目录被调包
    fs.rmSync(path.join(work, 'sub'), { recursive: true });
    fs.symlinkSync(outside, path.join(work, 'sub'), 'junction');
    return r;
  };
  t.after(() => unlinkJunction(path.join(work, 'sub')));
  const r = await idx.sync([{ id: 'f', path: fs.realpathSync.native(work), enabled: true }]);
  assert.equal(r.folders.f.docs, 0);
  assert.equal(r.folders.f.failed.length, 1);
  assert.match(r.folders.f.failed[0].note, /不在资料夹里/);
  const s = await idx.search({ query: 'SECRET_TOKEN_998877', folderIds: ['f'] });
  assert.equal(s.hits.length, 0);
});

test('P1-3 红队：拒绝用户主目录的上级（C:\\Users）与 .ssh / AppData；链接与 8.3 短路径归一化后照样拦住', t => {
  const { tooBroadFolder } = require('../core/local-docs/policy');
  const home = os.homedir();
  assert.match(tooBroadFolder(path.dirname(home), { hubDataDir: 'D:\\AIHubData' }), /主目录或它的上级/);
  if (process.platform === 'win32') assert.match(tooBroadFolder('C:\\Users', { hubDataDir: 'D:\\AIHubData' }), /主目录或它的上级/);
  assert.match(tooBroadFolder(home), /主目录/);
  assert.match(tooBroadFolder(path.join(home, '.ssh')), /敏感/);
  assert.match(tooBroadFolder(path.join(home, 'AppData', 'Roaming', 'x')), /敏感/);
  assert.equal(tooBroadFolder(path.join(home, 'Documents', '方案')), '', '主目录下的普通工作文件夹照常可加');
  // 链接：指向 Hub 数据目录的 Junction 归一化后被拦
  const hub = tmp(t, 'ld-hub-');
  const base = tmp(t, 'ld-link-');
  const link = path.join(base, 'to-hub');
  fs.symlinkSync(hub, link, 'junction');
  t.after(() => unlinkJunction(link));
  assert.match(tooBroadFolder(link, { hubDataDir: hub }), /Hub/);
  // 8.3 短路径：用短名写的系统目录 / 主目录展开成真实路径后照样拦住（本机没开短名就跳过）
  if (process.platform === 'win32') {
    const shortOf = p => { try { return execFileSync('cmd.exe', [`/d /c for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).trim(); } catch { return ''; } };
    let checked = 0;
    for (const [long, why] of [[process.env.ProgramFiles, /系统目录/], [home, /主目录/]]) {
      const short = long ? shortOf(long) : '';
      if (!short || short.toLowerCase() === long.toLowerCase()) continue;
      assert.match(tooBroadFolder(short), why, `${short} → ${long}`);
      checked += 1;
    }
    t.diagnostic(`8.3 短名断言 ${checked} 条`);
  }
});

test('P2-1：多块 Excel 的后续块首行带上表头', () => {
  const { parseBuffer } = require('../core/local-docs/parsers');
  const rows = [['参数名', '默认值', '说明']];
  for (let i = 0; i < 60; i++) rows.push([`参数${i}`, i, '这是一段比较长的说明文字用于把块撑大'.repeat(2)]);
  const r = parseBuffer(fx.makeXlsx([{ name: '参数总表', rows }]), '.xlsx');
  assert.ok(r.chunks.length >= 3);
  assert.equal(r.chunks[0].text.split('\n')[0], '参数名 | 默认值 | 说明');
  for (const c of r.chunks.slice(1)) assert.equal(c.text.split('\n')[0], '表头: 参数名 | 默认值 | 说明');
});

test('P2-2：PDF 嵌套 10 万层不栈溢出；解压总量默认收紧到 64 MB', () => {
  const { extractPdfText } = require('../core/local-docs/pdf-text');
  assert.doesNotThrow(() => extractPdfText(fx.makeDeepNestPdf(100000)));
  assert.match(fs.readFileSync(path.join(LD, 'pdf-text.js'), 'utf8'), /maxInflateTotal: 64 \* 1024 \* 1024/);
});

test('P2-3：本机接口超大请求体回 413 且服务不受影响；请求超时 30 秒', async t => {
  const { svc } = await sampleService(t);
  const pass = svc.sessionPlan(claude('big'), null).mcp[0].env.HUB_LOCAL_DOCS_PASS;
  await svc.ensureBridge();
  assert.equal(svc.server.requestTimeout, 30000);
  const url = svc.bridgeUrl;
  const auth = { Authorization: 'Bearer ' + pass };
  let status = 0;
  try { status = (await fetch(url, { method: 'POST', headers: auth, body: 'x'.repeat(200 * 1024) })).status; }
  catch { status = 413; }   // 服务端提前断开时客户端可能直接报错
  assert.equal(status, 413);
  const ok = await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'local_docs_list', arguments: {} }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.folders.length, 1);
});

test('P2-4：关掉最后一个资料夹立即关库；删空时删掉索引文件；写配置后门面缓存立即失效', async t => {
  const { svc, folderId, dataDir } = await sampleService(t);
  const { hasActiveFolders } = require('../core/local-docs/gate');
  await svc.search({ query: '跨站协同' });
  assert.equal(svc.index.isOpen(), true);
  await svc.setEnabled(folderId, false);
  assert.equal(svc.index.isOpen(), false, '全关后立刻释放 SQLite');
  assert.equal(hasActiveFolders(dataDir), false);
  await svc.setEnabled(folderId, true);
  assert.equal(hasActiveFolders(dataDir), true, '改回启用后门面马上看到');
  assert.ok(fs.existsSync(svc.dbFile));
  await svc.removeFolder(folderId);
  assert.equal(fs.existsSync(svc.dbFile), false, '删空后索引文件被清理');
  assert.equal(svc.index.isOpen(), false);
});
