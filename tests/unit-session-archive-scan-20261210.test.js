'use strict';
// 恢复页读历史（2026-12-10 审查 P1-2、P1-3）：并发上限、按文件缓存摘要、Claude / CodeAgent 分槽缓存、
// 「重新扫描」真的重读、DeepSeek 不占 Claude 名额、同一会话多份副本只留一份、大文件只读头尾。
// 用临时主目录隔离（本进程把 USERPROFILE / HOME 指过去），不碰真实 ~/.claude。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'hub-archive-scan-'));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
// 在 Hub 会话里跑时环境带着真实数据目录，订阅账号目录会从真实配置读出来；指到临时目录，确保只扫本测试造的记录。
process.env.CLAUDE_HUB_DATA_DIR = path.join(HOME, 'hub-data');
process.env.AI_HUB_CODEAGENT_CONFIG_DIR = path.join(HOME, '.cac');
const archive = require('../core/session-archive.js');

function line(obj) { return JSON.stringify(obj) + '\n'; }
function writeSession(root, bucket, id, { cwd = 'D:\\work', prompt = '你好', model = 'claude-opus-5-5', turns = 2, mtime = Date.now(), pad = 0 } = {}) {
  const dir = path.join(HOME, root, 'projects', bucket);
  fs.mkdirSync(dir, { recursive: true });
  let body = line({ type: 'system', cwd, slug: 'slug-' + id });
  for (let i = 0; i < turns; i++) {
    body += line({ type: 'user', cwd, message: { role: 'user', content: i === 0 ? prompt : `第 ${i + 1} 轮` } });
    body += line({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text: 'x'.repeat(pad) }] } });
  }
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, body);
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

test.after(() => { fs.rmSync(HOME, { recursive: true, force: true }); });

test('同一会话两个桶里各有一份：只留最新那份', async () => {
  archive.invalidateCache();
  const now = Date.now();
  writeSession('.claude', 'D--old', 'dup-1', { mtime: now - 60e3, prompt: '旧副本' });
  writeSession('.claude', 'D--new', 'dup-1', { mtime: now - 1e3, prompt: '新副本' });
  const items = await archive.listRecent(200, { provider: 'claude', force: true });
  const dups = items.filter(i => i.sessionId === 'dup-1');
  assert.equal(dups.length, 1);
  assert.equal(dups[0].firstUserMessage, '新副本');
});

test('添加的多个 CodeAgent 账号的记录也列出来，并带上账号 id；移出登记的不列', async () => {
  archive.invalidateCache();
  const pool = path.join('hub-data', 'codeagent-pool');
  writeSession('.cac', 'D--p', 'own-1', { prompt: '个人账号' });
  writeSession(path.join(pool, 'accounts', 'abc123'), 'D--p', 'pool-1', { prompt: '账号一' });
  writeSession(path.join(pool, 'accounts', 'gone99'), 'D--p', 'pool-2', { prompt: '已移出' });
  fs.writeFileSync(path.join(HOME, pool, 'pool.json'), JSON.stringify({ accounts: [{ id: 'abc123' }] }));
  // 卡片方式的记录只在卡片独立目录里
  const card = require('../core/codeagent-card-home').cardHistoryRoots(path.join(HOME, pool, 'accounts', 'abc123'), { dataDir: path.join(HOME, 'hub-data'), all: true })[0];
  writeSession(path.relative(HOME, path.dirname(card)), 'D--p', 'pool-card', { prompt: '卡片会话' });
  const items = await archive.listRecent(500, { provider: 'codeagent', force: true });
  const of = id => items.find(i => i.sessionId === id);
  assert.equal(of('pool-1')?.poolAccount, 'abc123');
  assert.equal(of('pool-card')?.poolAccount, 'abc123');
  assert.equal(of('own-1')?.poolAccount, undefined);
  assert.equal(of('pool-2'), undefined);
  assert.equal((await archive.listRecent(500, { provider: 'claude', force: true })).some(i => i.sessionId === 'pool-1'), false);
});

test('DeepSeek 目录的记录不读进 Claude 列表，不占名额', async () => {
  archive.invalidateCache();
  writeSession('.claude-deepseek', 'D--ds', 'ds-1', { mtime: Date.now() + 5e3 });
  const items = await archive.listRecent(1, { provider: 'claude', force: true });
  assert.equal(items.length, 1);
  assert.notEqual(items[0].sessionId, 'ds-1');
});

test('列表缓存分来源两槽互不冲掉；force 跳过缓存读到新写的会话', async () => {
  archive.invalidateCache();
  writeSession('.cac', 'D--ca', 'ca-1');
  const c1 = await archive.listRecent(200, { provider: 'claude' });
  const a1 = await archive.listRecent(200, { provider: 'codeagent' });
  assert.ok(a1.some(i => i.sessionId === 'ca-1'));
  assert.ok(!c1.some(i => i.sessionId === 'ca-1'));
  // 两槽都还在：再读 Claude 拿到同一个缓存对象
  assert.equal(await archive.listRecent(200, { provider: 'claude' }), c1);
  writeSession('.claude', 'D--fresh', 'fresh-1');
  const cached = await archive.listRecent(200, { provider: 'claude' });
  assert.ok(!cached.some(i => i.sessionId === 'fresh-1'), '30 秒内不带 force 走缓存');
  const forced = await archive.listRecent(200, { provider: 'claude', force: true });
  assert.ok(forced.some(i => i.sessionId === 'fresh-1'), '重新扫描读到刚写的会话');
});

test('大文件只读头尾：第一句提问、文件夹、最后模型、轮数都对', async () => {
  archive.invalidateCache();
  const file = writeSession('.claude', 'D--big', 'big-1', { prompt: '大文件的第一问', cwd: 'D:\\大 文件', turns: 40, pad: 80 * 1024, model: 'claude-sonnet-5-5' });
  const size = fs.statSync(file).size;
  assert.ok(size > archive.BIG_FILE_BYTES, `造的文件要超过轻扫门限（实际 ${size}）`);
  const meta = await archive.scanBigSessionMetadata(file, size);
  const full = await archive.scanSessionMetadata(file);
  assert.equal(meta.firstUserMessage, '大文件的第一问');
  assert.equal(meta.cwd, 'D:\\大 文件');
  assert.equal(meta.model, 'claude-sonnet-5-5');
  assert.equal(meta.turnCount, full.turnCount);
  assert.equal(meta.turnCount, 40);
});

test('同时读的文件不超过并发上限', async () => {
  archive.invalidateCache();
  for (let i = 0; i < 30; i++) writeSession('.claude', 'D--many', `many-${i}`);
  const realOpen = fs.createReadStream;
  let live = 0, peak = 0;
  fs.createReadStream = function (...args) {
    const s = realOpen.apply(this, args);
    live++; peak = Math.max(peak, live);
    s.once('close', () => { live--; });
    return s;
  };
  try { await archive.listRecent(200, { provider: 'claude', force: true }); }
  finally { fs.createReadStream = realOpen; }
  assert.ok(peak <= archive.SCAN_CONCURRENCY, `峰值 ${peak} 超过上限 ${archive.SCAN_CONCURRENCY}`);
  assert.ok(peak >= 2, '确实是并发读');
});

test('文件没变不重读：第二次 force 扫描复用摘要缓存', async () => {
  archive.invalidateCache();
  await archive.listRecent(200, { provider: 'claude', force: true });
  const realOpen = fs.createReadStream;
  let opened = 0;
  fs.createReadStream = function (...args) { opened++; return realOpen.apply(this, args); };
  try { await archive.listRecent(200, { provider: 'claude', force: true }); }
  finally { fs.createReadStream = realOpen; }
  assert.equal(opened, 0);
});

// ── 第三轮审查 P2（2026-12-10）──
test('Claude、CodeAgent 两类同时读：合计同时打开的文件也不超过上限', async () => {
  archive.invalidateCache();
  for (let i = 0; i < 20; i++) { writeSession('.claude', 'D--both', `both-c-${i}`); writeSession('.cac', 'D--both', `both-a-${i}`); }
  const realOpen = fs.createReadStream;
  let live = 0, peak = 0;
  fs.createReadStream = function (...args) {
    const s = realOpen.apply(this, args);
    live++; peak = Math.max(peak, live);
    s.once('close', () => { live--; });
    return s;
  };
  try { await Promise.all([archive.listRecent(200, { provider: 'claude', force: true }), archive.listRecent(200, { provider: 'codeagent', force: true })]); }
  finally { fs.createReadStream = realOpen; }
  assert.ok(peak <= archive.SCAN_CONCURRENCY, `两类合计峰值 ${peak} 超过上限 ${archive.SCAN_CONCURRENCY}`);
});

test('读文件出错不进缓存：文件没变，重新扫描也会重读', async () => {
  archive.invalidateCache();
  const file = writeSession('.claude', 'D--err', 'err-1', { prompt: '读失败后能恢复' });
  const realOpen = fs.createReadStream;
  fs.createReadStream = function (p, ...rest) {
    if (String(p) === file) { const s = realOpen.call(this, path.join(HOME, 'no-such-file.jsonl'), ...rest); return s; }
    return realOpen.call(this, p, ...rest);
  };
  let first;
  try { first = await archive.listRecent(200, { provider: 'claude', force: true }); }
  finally { fs.createReadStream = realOpen; }
  const bad = first.find(i => i.sessionId === 'err-1');
  assert.ok(!bad || bad.firstUserMessage !== '读失败后能恢复', '第一次确实读失败');
  const second = await archive.listRecent(200, { provider: 'claude', force: true });
  assert.equal(second.find(i => i.sessionId === 'err-1')?.firstUserMessage, '读失败后能恢复');
});

test('大文件开头是一条超长记录（如大图）：继续往后读，拿到 cwd 和第一句', async () => {
  const dir = path.join(HOME, '.claude', 'projects', 'D--bigimg');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'bigimg-1.jsonl');
  const img = 'A'.repeat(3 * 1024 * 1024); // 3 MB 的一行，超过头部 512 KB
  let body = line({ type: 'system', message: { content: [{ type: 'image', data: img }] } });
  body += line({ type: 'user', cwd: 'D:\work 目录\带图', message: { role: 'user', content: '图后面的第一句' } });
  body += line({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] } });
  fs.writeFileSync(file, body);
  const meta = await archive.scanBigSessionMetadata(file, fs.statSync(file).size);
  assert.equal(meta.cwd, 'D:\work 目录\带图');
  assert.equal(meta.firstUserMessage, '图后面的第一句');
  assert.equal(meta.model, 'claude-opus-5-5');
});

test('记录里有 null 行或不是文字的 cwd：跳过坏行，其余照常列出', async () => {
  archive.invalidateCache();
  const file = writeSession('.claude', 'D--bad', 'bad-1', { prompt: '坏行之后' });
  fs.writeFileSync(file, 'null\n' + line({ type: 'system', cwd: 123 }) + fs.readFileSync(file, 'utf8'));
  const it = (await archive.listRecent(200, { provider: 'claude', force: true })).find(i => i.sessionId === 'bad-1');
  assert.equal(it.cwd, 'D:\\work');
  assert.equal(it.firstUserMessage, '坏行之后');
});

test('恢复会话：沿用记录里的模型和账号；原文件夹没了就不带它', async () => {
  // 只测发给主进程的参数，界面元素用什么都接得住的替身。
  const el = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? [][Symbol.iterator].bind([]) : k in t ? t[k] : (t[k] = el())), set: (t, k, v) => { t[k] = v; return true; }, apply: () => el() });
  const document = el();
  const sent = [];
  const ipcRenderer = { on() {}, invoke: async (ch, arg) => { if (ch === 'get-hub-config') return { defaultModels: { codeagent: 'GLM-5.2' } }; sent.push(arg.opts); return { id: 'n' }; } };
  const modals = require('../renderer/past-session-modals').createPastSessionModals({ document, window: { addEventListener() {} }, ipcRenderer, escapeHtml: String, getSessions: () => new Map() });
  await modals.resumePast({ sessionId: 'a', model: 'DeepSeek-V4.1', poolAccount: 'abc123', cwd: HOME }, 'codeagent');
  await modals.resumePast({ sessionId: 'b', cwd: path.join(HOME, 'gone') }, 'codeagent');
  assert.equal(sent[0].model, undefined);
  assert.equal(sent[0].codeagentPoolAccount, 'abc123');
  assert.equal(sent[0].cwd, HOME);
  assert.equal(sent[1].model, 'GLM-5.2');
  assert.equal(sent[1].cwd, undefined);
});
