'use strict';
// 会话记录库的日志整理挪到停笔后（2026-12-23）：流式提交时不搬日志，慢盘上不为它多等两次落盘；始终只用写库的那一个连接。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { trackCheckpoints, IDLE_BYTES, MAX_PAGES } = require('../core/sqlite-checkpointer');
const { AcpHistoryStore } = require('../core/acp-history-store');
const { CodexBackstageStore } = require('../core/codex-backstage-store');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}
// 日志索引头里的总页数与已搬回主库的页数。
function wal(file) { const head = fs.readFileSync(file + '-shm').subarray(0, 100); return { frames: head.readUInt32LE(16), done: head.readUInt32LE(96) }; }
// 只记整理时刻的替身连接。
function fakeDb() { const db = { runs: [], fail: false, exec(sql) { if (/wal_checkpoint/.test(sql)) { db.runs.push(performance.now()); if (db.fail) throw new Error('locked'); } } }; return db; }

test('写得少不整理；攒够且停笔才整理；别的会话还在写就往后推；关库后不再触发', async () => {
  const a = fakeDb(), b = fakeDb(), opts = { idleMs: 60, gapMs: 1 };
  const ta = trackCheckpoints(a, 'a.db', opts), tb = trackCheckpoints(b, 'b.db', opts);
  ta.wrote(1000); await wait(120);
  assert.equal(a.runs.length, 0, '写得少');
  ta.wrote(IDLE_BYTES);
  const until = performance.now() + 250; let last = 0;
  while (performance.now() < until) { tb.wrote(10); last = performance.now(); await wait(15); }
  assert.equal(a.runs.length, 0, '另一个会话还在输出，不去卡它');
  await wait(200);
  assert.equal(a.runs.length, 1);
  assert.ok(a.runs[0] - last >= 55, '等所有会话都停笔');
  ta.wrote(IDLE_BYTES); ta.close(); await wait(150);
  assert.equal(a.runs.length, 1, '关库后不再触发');
  tb.close();
});

test('几个库同时到点：隔开做，不连着卡', async () => {
  const dbs = [fakeDb(), fakeDb(), fakeDb()], tracks = dbs.map((db, i) => trackCheckpoints(db, i + '.db', { idleMs: 40, gapMs: 80 }));
  for (const track of tracks) track.wrote(IDLE_BYTES);
  await wait(500);
  const at = dbs.map(db => db.runs[0]).sort((x, y) => x - y);
  assert.deepEqual(dbs.map(db => db.runs.length), [1, 1, 1]);
  assert.ok(at[1] - at[0] >= 75 && at[2] - at[1] >= 75, JSON.stringify(at));
});

test('整理失败只提示，之后还会再试', async t => {
  const warn = console.warn, warnings = []; console.warn = (...args) => warnings.push(args.join(' ')); t.after(() => { console.warn = warn; });
  const db = fakeDb(), track = trackCheckpoints(db, 'x.db', { idleMs: 20, gapMs: 1 });
  db.fail = true; track.wrote(IDLE_BYTES); await wait(100);
  assert.equal(warnings.length, 1);
  db.fail = false; track.wrote(10); await wait(100);
  assert.equal(db.runs.length, 2, '失败后再有一次写入就会再试，不用重新攒满');
  track.close();
});

// 在加载任何产品代码之前换掉数据库和线程的构造函数，再走真实的两个存储：建库、停笔整理、写过自动整理上限、关库、重开。
// 时间放快 500 倍，等满 10 秒停笔只要 20 毫秒。extra 是故意多开连接的反例，用来证明这个检查真的拦得住。
function connections(dir, extra = '') {
  const script = `
    const sqlite = require('node:sqlite'), threads = require('node:worker_threads'), child = require('node:child_process'), path = require('node:path');
    const real = performance.now.bind(performance), native = setTimeout;
    performance.now = () => real() * 500; global.setTimeout = (fn, ms, ...rest) => native(fn, (ms || 0) / 500, ...rest);
    const open = new Map(), peak = {}, checkpoints = {}; let workers = 0;
    const Db = sqlite.DatabaseSync;
    sqlite.DatabaseSync = class extends Db {
      constructor(file, ...args) { super(file, ...args); this.at = path.basename(String(file)); const n = (open.get(this.at) || 0) + 1; open.set(this.at, n); peak[this.at] = Math.max(peak[this.at] || 0, n); }
      exec(sql) { if (/wal_checkpoint/.test(sql)) checkpoints[this.at] = (checkpoints[this.at] || 0) + 1; return super.exec(sql); }
      close() { super.close(); open.set(this.at, open.get(this.at) - 1); }
    };
    threads.Worker = class { constructor() { workers++; } on() {} unref() {} postMessage() {} terminate() { return Promise.resolve(); } };
    for (const name of ['fork', 'spawn', 'execFile', 'exec']) child[name] = () => { workers++; return { on() {}, unref() {}, send() {}, stdout: { on() {} }, stderr: { on() {} } }; };
    ${extra}
    const { AcpHistoryStore } = require(${JSON.stringify(path.join(__dirname, '../core/acp-history-store'))});
    const { CodexBackstageStore } = require(${JSON.stringify(path.join(__dirname, '../core/codex-backstage-store'))});
    const { MAX_PAGES } = require(${JSON.stringify(path.join(__dirname, '../core/sqlite-checkpointer'))});
    const dir = ${JSON.stringify(dir)}, wait = ms => new Promise(r => native(r, ms)), body = i => String.fromCharCode(97 + i % 26).repeat(400000) + i;
    (async () => {
      const make = () => { const h = new AcpHistoryStore(path.join(dir, 'h.json')); h.read(); return h; };
      let h = make(); h.sync({ kind: 'k', turns: [{ id: 't', status: 'inProgress', items: [] }] });
      const b = new CodexBackstageStore(path.join(dir, 'b.sqlite'));
      const write = n => { for (let i = 0; i < n; i++) { h.saveItem('t', { id: 'a', type: 'agentMessage', text: body(i) }); b.append('e' + i, 'text', body(i)); b.flush(); } };
      write(14); await wait(400);
      const idle = { ...checkpoints };
      write(Math.ceil(MAX_PAGES * 4096 / 400000) + 5);
      h.close(); h = make(); write(14); await wait(400); h.close(); b.close();
      console.log(JSON.stringify({ peak, idle, workers }));
    })();`;
  const run = require('node:child_process').spawnSync(process.execPath, ['--no-warnings', '-e', script], { encoding: 'utf8', windowsHide: true, timeout: 50_000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

test('写库和整理始终只有一个连接，不起线程或子进程（SQLite 3.51.3 之前两个连接同时写和整理可能损坏库）', t => {
  const dir = tempDir(t), seen = connections(dir);
  assert.deepEqual(seen, { peak: { 'h.json.sqlite': 1, 'b.sqlite': 1 }, idle: { 'h.json.sqlite': 1, 'b.sqlite': 1 }, workers: 0 });
});

test('上面的检查拦得住：整理时另开连接（构造函数在文件顶部就取走）或另起线程都会被数出来', t => {
  // 把整理模块换成会违反约定的写法：顶部解构取走构造函数，整理时另开连接。
  const target = path.join(__dirname, '../core/sqlite-checkpointer.js');
  const swap = body => `require.cache[require.resolve(${JSON.stringify(target)})] = { exports: (() => { const { DatabaseSync } = require('node:sqlite'), { Worker } = require('node:worker_threads'); ${body} })() };`;
  const second = connections(tempDir(t), swap('return { MAX_PAGES: 4096, trackCheckpoints: (db, file) => ({ wrote() { const other = new DatabaseSync(file); other.exec("PRAGMA wal_checkpoint(PASSIVE)"); other.close(); }, close() {} }) };'));
  assert.equal(second.peak['h.json.sqlite'], 2); assert.equal(second.peak['b.sqlite'], 2);
  const thread = connections(tempDir(t), swap('return { MAX_PAGES: 4096, trackCheckpoints: () => ({ wrote() { new Worker("x"); }, close() {} }) };'));
  assert.ok(thread.workers > 0);
});

test('历史库、后台记录库写过 SQLite 默认阈值时，提交途中不搬日志；到上限仍会搬；内容完整', t => {
  const dir = tempDir(t), body = i => String.fromCharCode(97 + i % 26).repeat(200_000) + i; // 每次内容不同：没变的页 SQLite 不写日志
  const history = new AcpHistoryStore(path.join(dir, 'h.json')); history.read();
  history.sync({ kind: 'k', turns: [{ id: 't', status: 'inProgress', items: [] }] });
  for (let i = 0; i < 30; i++) history.saveItem('t', { id: 'a', type: 'agentMessage', text: body(i) });
  assert.ok(wal(history.file).frames > 1000, '已超过默认的 1000 页');
  assert.equal(wal(history.file).done, 0, '提交时没有搬回主库');
  for (let i = 0; i < 150 && !wal(history.file).done; i++) history.saveItem('t', { id: 'a', type: 'agentMessage', text: body(i) });
  assert.ok(wal(history.file).done > 0, '到上限由提交搬回');
  assert.ok(fs.statSync(history.file + '-wal').size < MAX_PAGES * 4120 + 2 * 1024 * 1024, '日志不无限涨');
  history.saveItem('t', { id: 'b', type: 'agentMessage', text: '搬回之后继续写' });
  assert.equal(history.readTurn('t').items[1].text, '搬回之后继续写');
  history.close();
  const again = new AcpHistoryStore(path.join(dir, 'h.json'));
  assert.equal(again.read().turns[0].items.length, 2); again.close();
  const backstage = new CodexBackstageStore(path.join(dir, 'b.sqlite'));
  for (let i = 0; i < 60; i++) { backstage.append('e', 'text', body(i).slice(0, 100_000)); backstage.flush(); }
  assert.ok(wal(path.join(dir, 'b.sqlite')).frames > 1000);
  assert.equal(wal(path.join(dir, 'b.sqlite')).done, 0);
  assert.equal(backstage.read().entries[0].fields.text.length, 6_000_000);
  backstage.close();
});

test('退回开关：保持 SQLite 默认阈值，不安排停笔整理', async t => {
  process.env.AI_HUB_SQLITE_IDLE_CHECKPOINT = '0'; t.after(() => { delete process.env.AI_HUB_SQLITE_IDLE_CHECKPOINT; });
  const calls = [], track = trackCheckpoints({ exec: sql => calls.push(sql) }, 'x.db', { idleMs: 10, gapMs: 1 });
  track.wrote(IDLE_BYTES * 3); await wait(60); track.close();
  assert.deepEqual(calls, []);
});
