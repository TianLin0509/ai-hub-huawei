'use strict';
// 卡片会话历史攒批写库（2026-12-23）：数据目录在机械盘上时，流式输出逐段强制落盘会把主线程卡住几十秒。
// 守住两头：流式输出不再逐段落盘；发送登记、收到确认、终态、关闭这些关键点仍立即写完并强制落盘。
const child = process.argv[2] === 'stream-child';
const test = child ? () => {} : require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { AcpSession } = require('../core/acp-session');
const { AcpHistoryStore, STREAM_FLUSH_MS } = require('../core/acp-history-store');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeClient extends EventEmitter {
  constructor() { super(); this.closed = false; this.incoming = new Set(); }
  async start() { return { agentCapabilities: { loadSession: true } }; }
  async request(method) {
    if (method === 'session/new' || method === 'session/load') return { sessionId: 'n1', configOptions: [] };
    if (method === 'session/prompt') { this.onPrompt?.(); return new Promise((resolve, reject) => { this.prompt = { resolve, reject }; }); }
    return {};
  }
  async notify(method) { (this.notified ||= []).push(method); }
  async respond() {}
  fail(error) {
    if (this.closed) return; this.closed = true;
    const failure = Object.assign(new Error(error.message), { uncertain: true, processExited: error.processExited === true });
    this.prompt?.reject(failure); this.emit('disconnect', failure);
  }
  close() { this.fail(new Error('ACP 连接已关闭')); }
  exit() { this.fail(Object.assign(new Error('ACP 进程退出 (3)'), { processExited: true })); }
  update(update) { this.emit('notification', { method: 'session/update', params: { sessionId: 'n1', update } }); }
  text(text, messageId = 'm') { this.update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } }); }
}
// 先关库再删目录：Windows 上库还开着时删不掉。
function tempDir(t, close = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-batch-'));
  t.after(() => { try { close(); } catch { /* 已关 */ } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return dir;
}
async function open(t, extra = {}) {
  const client = new FakeClient(), errors = [];
  let s;
  const storeDir = tempDir(t, () => s.kill());
  s = new AcpSession({ id: 'batch', kind: 'hermes', cwd: os.tmpdir(), storeDir, clientFactory: () => client, ...extra });
  s.on('action-error', message => errors.push(message));
  await s.start();
  return { s, client, storeDir, errors, file: s.storePath + '.sqlite' };
}
// 另开一个连接读盘上已提交的内容，和重启后的 Hub 看到的一样。
function saved(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return { meta: JSON.parse(db.prepare('SELECT value FROM metadata').get()?.value || 'null'),
      turns: db.prepare('SELECT value FROM turns ORDER BY ordinal').all().map(row => JSON.parse(row.value)),
      items: db.prepare('SELECT ordinal,value FROM items ORDER BY turn_id,ordinal').all().map(row => ({ ordinal: row.ordinal, ...JSON.parse(row.value) })),
      schema: db.prepare("SELECT sql FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.sql.replace(/\s+/g, ' ')) };
  } finally { db.close(); }
}
const answer = data => data.items.filter(item => item.type === 'agentMessage').map(item => item.text).join('');
// 数历史库的提交：full 是要等硬盘的那种。
function countCommits(t, match) {
  const native = DatabaseSync.prototype.exec, seen = { full: 0, light: 0 };
  DatabaseSync.prototype.exec = function exec(sql) {
    if (/^\s*COMMIT/i.test(sql) && this.location().endsWith(match)) seen[this.prepare('PRAGMA synchronous').get().synchronous >= 2 ? 'full' : 'light']++;
    return native.call(this, sql);
  };
  t.after(() => { DatabaseSync.prototype.exec = native; });
  return seen;
}

test('流式输出攒批：200 段输出期间不逐段强制落盘，答完后全文和条目顺序完整', async t => {
  const { s, client, file } = await open(t);
  s.send('hello').catch(() => {});
  await wait(10);
  client.text('0;');
  const seen = countCommits(t, path.basename(file));
  for (let i = 1; i < 200; i++) {
    if (i === 100) client.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'read', kind: 'read', status: 'completed', content: [] });
    client.text(i + ';', i < 100 ? 'm' : 'm2');
    if (i % 20 === 0) await wait(5);
  }
  assert.equal(seen.full, 0, '流式输出期间不等硬盘落盘');
  assert.ok(seen.light <= 10, '同一批只写一次，实际 ' + seen.light);
  client.prompt.resolve({ stopReason: 'end_turn' });
  await wait(10);
  assert.ok(seen.full >= 1, '答完要强制落盘');
  const data = saved(file);
  assert.equal(answer(data), Array.from({ length: 200 }, (_, i) => i + ';').join(''));
  assert.deepEqual(data.items.map(item => item.type), ['userMessage', 'agentMessage', 'acpTool', 'agentMessage']);
  assert.deepEqual(data.items.map(item => item.ordinal), [0, 1, 2, 3]);
  assert.equal(data.turns[0].status, 'completed');
});

test('发送登记先于发给后端落盘；收到第一段输出时确认记录已落盘', async t => {
  const { s, client, file } = await open(t);
  const seen = countCommits(t, path.basename(file));
  let atPrompt;
  client.onPrompt = () => { atPrompt = { ...saved(file), full: seen.full }; };
  s.send('只发一次', { clientSubmissionId: 'once' }).catch(() => {});
  await wait(10);
  assert.equal(atPrompt.meta.submission.id, 'once');
  assert.equal(atPrompt.meta.submission.status, 'submitting');
  assert.equal(atPrompt.items[0].clientId, 'once');
  assert.ok(atPrompt.full >= 1);
  const before = seen.full;
  client.text('好');
  assert.equal(seen.full, before + 1);
  assert.deepEqual(saved(file).meta.receipts.map(([id]) => id), ['once']);
});

test('没到批次时间就出错或关闭：已收到的正文立即写完', async t => {
  await t.test('后端退出', async t => {
    const { s, client, file } = await open(t);
    s.send('hello').catch(() => {});
    await wait(10);
    client.text('第一段'); client.text('第二段');
    client.exit();
    const data = saved(file);
    assert.match(answer(data), /^第一段第二段/);
    assert.equal(data.turns[0].status, 'failed');
    assert.equal(data.meta.submission.status, 'unknown');
  });
  await t.test('关闭会话（退出 Hub 走同一条）', async t => {
    const { s, client, file } = await open(t);
    s.send('hello').catch(() => {});
    await wait(10);
    client.text('第一段'); client.text('第二段');
    s.kill();
    assert.equal(answer(saved(file)), '第一段第二段');
  });
});

test('上下文用量随批写入，不单独强制落盘', async t => {
  const { s, client, file } = await open(t);
  s.send('hello').catch(() => {});
  await wait(10);
  client.text('a');
  const seen = countCommits(t, path.basename(file));
  for (let i = 1; i <= 20; i++) client.update({ sessionUpdate: 'usage_update', used: i, size: 100 });
  assert.equal(seen.full + seen.light, 0);
  await wait(STREAM_FLUSH_MS + 100);
  assert.deepEqual([seen.full, seen.light], [0, 1]);
  assert.deepEqual(saved(file).turns[0].contextUsage, { used: 20, size: 100 });
});

test('工具卡的开始和结束当场进库（连同之前攒着的正文），中途的进度仍攒批', async t => {
  const { s, client, file } = await open(t);
  s.send('hello').catch(() => {});
  await wait(10);
  client.text('先说一句');
  const seen = countCommits(t, path.basename(file)), tool = extra => client.update({ toolCallId: 'a', title: 'edit', kind: 'edit', ...extra });
  const row = () => saved(file).items.find(item => item.type === 'acpTool');
  tool({ sessionUpdate: 'tool_call', status: 'pending' });
  assert.equal(row().hubRunningAt, undefined);
  tool({ sessionUpdate: 'tool_call_update', status: 'in_progress', rawInput: { path: 'a.js' } });
  assert.ok(row().hubRunningAt, '授权后真正开始执行也当场进库');
  assert.deepEqual(row().rawInput, { path: 'a.js' });
  assert.equal(answer(saved(file)), '先说一句');
  for (let i = 0; i < 20; i++) tool({ sessionUpdate: 'tool_call_update', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: '进度' + i } }] });
  assert.equal(seen.light, 2);
  tool({ sessionUpdate: 'tool_call_update', status: 'completed' });
  assert.equal(row().status, 'completed');
  assert.deepEqual([seen.full, seen.light], [0, 3]);
});

test('攒批写库失败：连接停下并报错，不再接收新消息，已落盘的内容不丢', async t => {
  const { s, client, file, errors } = await open(t);
  s.send('hello').catch(() => {});
  await wait(10);
  client.text('已落盘'); await wait(STREAM_FLUSH_MS + 100);
  s._historyStore.setItem = { run() { throw new Error('disk I/O error'); } };
  client.text('写不进去');
  await wait(STREAM_FLUSH_MS + 100);
  assert.equal(client.closed, true);
  assert.equal(s.runtime.connection, 'disconnected');
  assert.ok(errors.some(message => /disk I\/O error/.test(message)));
  await assert.rejects(s.send('下一条'), /ACP 历史保存失败/);
  assert.equal(answer(saved(file)), '已落盘');
});

// 单次磁盘写失败：正文已攒着、还没到批次时间，此时停止、翻旧历史、关闭，都不能让失败改变原来的行为。
const breakDisk = s => { s._historyStore.setItem = { run() { throw new Error('disk I/O error'); } }; };
async function streaming(t, extra) {
  const opened = await open(t, extra);
  opened.s.send('hello').catch(() => {});
  await wait(10);
  opened.client.text('已确认'); await wait(STREAM_FLUSH_MS + 100);
  breakDisk(opened.s);
  opened.client.text('还攒着');
  return opened;
}
test('写库失败时点停止：取消请求仍发到后端，随后停下连接', async t => {
  const { s, client } = await streaming(t);
  await assert.rejects(s.interrupt(), /disk I\/O error/);
  assert.deepEqual(client.notified, ['session/cancel']);
  assert.equal(client.closed, true);
  assert.equal(s.runtime.connection, 'disconnected');
});
test('写库失败时翻旧历史：照常返回已落盘的内容，失败仍报出并停下连接', async t => {
  const { s, client, errors } = await streaming(t);
  assert.equal(s._historyStore.readTurn(s.active.turnId).items.at(-1).text, '已确认');
  await wait(10);
  assert.equal(client.closed, true);
  assert.ok(errors.some(message => /disk I\/O error/.test(message)));
});
test('写库失败时关闭：会话照样关掉、只退出一次、报出原因', async t => {
  const { s, errors } = await streaming(t);
  let exits = 0; s.on('exit', () => exits++);
  s.kill(); s.kill();
  assert.equal(exits, 1);
  assert.equal(s._historyStore, null);
  assert.ok(errors.some(message => /disk I\/O error/.test(message)));
});
test('终端里的 Martty 会话：攒批写库失败也断开并报错', () => {
  const { MarttyCliSession } = require('../core/martty-cli-session');
  const calls = [];
  const fake = { closed: false, fail: error => calls.push(error.message) };
  MarttyCliSession.prototype.streamSaveFailed.call(fake, new Error('disk I/O error'));
  assert.deepEqual(calls, ['disk I/O error']);
  assert.equal(fake.storageError.message, 'disk I/O error');
});

test('核对后换掉的正文不会被攒着的旧正文写回', t => {
  let store;
  store = new AcpHistoryStore(path.join(tempDir(t, () => store.close()), 'x.json'));
  store.read();
  const turn = { id: 't', status: 'inProgress', items: [{ id: 'u', type: 'userMessage' }] };
  store.sync({ kind: 'k', turns: [turn] });
  store.deferItem('t', { id: 'old', type: 'agentMessage', text: '旧' });
  store.replaceTurnItems('t', [turn.items[0], { id: 'new', type: 'agentMessage', text: '新' }]);
  assert.deepEqual(store.readTurn('t').items.map(item => item.id), ['u', 'new']);
  store.deferItem('t', { id: 'late', type: 'agentMessage', text: '后来' });
  assert.deepEqual(store.readTurn('t').items.map(item => item.id), ['u', 'new', 'late'], '同一连接读到攒着的内容');
  assert.throws(() => store.deferItem('没有这一轮', { id: 'z' }), /缺少所属轮次/);
  store.close();
});

test('库结构不变，旧版 Hub 能直接读；设为 0 时退回逐段立即落盘', t => {
  let store;
  const file = path.join(tempDir(t, () => store.close()), 'x.json');
  store = new AcpHistoryStore(file, { flushMs: 0 });
  store.read();
  store.sync({ kind: 'k', turns: [{ id: 't', status: 'inProgress', items: [] }] });
  store.deferItem('t', { id: 'a', type: 'agentMessage', text: '立即' });
  const data = saved(file + '.sqlite');
  assert.equal(answer(data), '立即');
  assert.deepEqual(data.schema, [
    'CREATE TABLE items (turn_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(turn_id,id), UNIQUE(turn_id,ordinal))',
    'CREATE TABLE metadata (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)',
    'CREATE TABLE migration (id INTEGER PRIMARY KEY CHECK(id=1), source TEXT NOT NULL)',
    'CREATE TABLE turns (id TEXT PRIMARY KEY, ordinal INTEGER UNIQUE NOT NULL, value TEXT NOT NULL)']);
  store.close();
});

// 子进程边输出边报告「已收到多少段、什么时候收到的」，父进程直接结束它，再从盘上读。
async function killMidStream(storeDir) {
  const proc = spawn(process.execPath, ['--no-warnings', __filename, 'stream-child', storeDir], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  let out = '';
  proc.stdout.on('data', chunk => { out += chunk; });
  while (out.split('\n').length < 80) await wait(10);
  proc.kill('SIGKILL');
  await once(proc, 'close');
  const rows = out.trim().split('\n').slice(1).map(line => line.split(' ').map(Number)).filter(row => row.length === 2);
  return { file: out.split('\n')[0], rows };
}
test('强杀 Hub 进程：最多丢最后一批流式正文，前面的一段不少，重开后本轮标为结果不明且不重发', async t => {
  const storeDir = tempDir(t);
  const { file, rows } = await killMidStream(storeDir);
  const kept = answer(saved(file)).split(';').length - 1;
  const [received, at] = rows.at(-1);
  const lostMs = kept >= received ? 0 : at - rows.find(([n]) => n === kept + 1)[1];
  t.diagnostic(`收到 ${received} 段，盘上 ${kept} 段，丢失跨度 ${lostMs} 毫秒`);
  assert.ok(kept > 0);
  assert.equal(answer(saved(file)), Array.from({ length: kept }, (_, i) => i + 1 + ';').join(''));
  assert.ok(lostMs <= STREAM_FLUSH_MS * 3, '丢失跨度 ' + lostMs + ' 毫秒');
  const client = new FakeClient(); let prompts = 0; client.onPrompt = () => prompts++;
  const again = new AcpSession({ id: 'child', kind: 'hermes', cwd: os.tmpdir(), storeDir, clientFactory: () => client });
  await again.start();
  assert.equal(again.runtime.submission.id, 'once');
  assert.equal(again.runtime.submission.status, 'unknown');
  await assert.rejects(again.send('hello', { clientSubmissionId: 'once' }), /不会自动重发/);
  assert.equal(prompts, 0);
  again.kill();
});

if (child) (async () => {
  const client = new FakeClient();
  const s = new AcpSession({ id: 'child', kind: 'hermes', cwd: os.tmpdir(), storeDir: process.argv[3], clientFactory: () => client });
  await s.start();
  fs.writeSync(1, s.storePath + '.sqlite\n');
  s.send('hello', { clientSubmissionId: 'once' }).catch(() => {});
  await wait(10);
  for (let i = 1; i < 2000; i++) { client.text(i + ';'); fs.writeSync(1, i + ' ' + Date.now() + '\n'); await wait(8); }
})();
