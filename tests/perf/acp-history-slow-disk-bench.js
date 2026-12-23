'use strict';
// 卡片会话历史写库压测：真实 AcpSession + 假连接回放流式输出，量主线程卡顿、强制落盘次数、写入字节。
// 慢盘替身：每次「强制落盘」（FULL 提交、WAL 检查点）在主线程原地等 --fsync 毫秒，和机械盘上同步提交的表现一致。
// 只等落盘，不等写进系统缓存的部分。检查点看日志索引（-shm）里的已回写页数：本次提交里涨了，就是主线程做了检查点
// （日志、库各落盘一次）；日志从头重用时文件头再落盘一次。结论以真机械盘为准，这里只做前后对照。
// 用法：node tests/perf/acp-history-slow-disk-bench.js --sessions 4 --chunks 400 --chars 24 --interval 15 --fsync 30 [--root <另一份代码目录>] [--dir <数据目录>]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const sqlite = require('node:sqlite');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const root = path.resolve(arg('root', path.join(__dirname, '..', '..')));
const sessions = Number(arg('sessions', 1)), chunks = Number(arg('chunks', 400)), chars = Number(arg('chars', 24));
const interval = Number(arg('interval', 15)), fsyncMs = Number(arg('fsync', 0)), prefill = Number(arg('prefill', 0));
const label = arg('label', path.basename(root));

const stats = { commits: 0, fsyncs: 0, checkpoints: 0, walBytes: 0, blockedMs: 0, commitMs: [], checkpointMs: {} };
const cell = new Int32Array(new SharedArrayBuffer(4));
const stall = n => { stats.fsyncs += n; if (fsyncMs > 0 && n > 0) { Atomics.wait(cell, 0, 0, fsyncMs * n); } };
// 日志索引头：mxFrame 在 16 字节处，nBackfill 在 96 字节处（SQLite WAL 格式）。
function walIndex(file) {
  try {
    const fd = fs.openSync(file + '-shm', 'r');
    try { const head = Buffer.alloc(100); fs.readSync(fd, head, 0, 100, 0); return { frames: head.readUInt32LE(16), backfill: head.readUInt32LE(96) }; }
    finally { fs.closeSync(fd); }
  } catch { return { frames: 0, backfill: 0 }; }
}
const { DatabaseSync } = sqlite;
const nativeExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function exec(sql) {
  if (!/^\s*COMMIT\s*;?\s*$/i.test(sql)) return nativeExec.call(this, sql);
  const file = this.location(), which = file.includes('backstage') ? '后台记录' : '历史';
  const changed = this.prepare('SELECT total_changes() AS n').get().n !== this.__benchChanges;
  const full = this.prepare('PRAGMA synchronous').get().synchronous >= 2;
  const before = walIndex(file), start = performance.now();
  const result = nativeExec.call(this, sql);
  const after = walIndex(file);
  this.__benchChanges = this.prepare('SELECT total_changes() AS n').get().n;
  const restarted = after.frames < before.frames, own = after.backfill > (restarted ? 0 : before.backfill);
  stats.commits++;
  stats.walBytes += (restarted ? after.frames : after.frames - before.frames) * 4120;
  stall((own ? 2 : 0) + (restarted ? 1 : 0) + (changed && full ? 1 : 0));
  const spent = performance.now() - start;
  stats.blockedMs += spent; stats.commitMs.push(spent);
  if (own) { stats.checkpoints++; (stats.checkpointMs[which] ||= []).push(Math.round(spent)); }
  return result;
};

const { AcpSession } = require(path.join(root, 'core', 'acp-session.js'));
class ReplayClient extends EventEmitter {
  constructor() { super(); this.closed = false; this.incoming = new Set(); }
  async start() { return { agentCapabilities: { loadSession: true } }; }
  async request(method) {
    if (method === 'session/new' || method === 'session/load') return { sessionId: 'replay-1', configOptions: [] };
    if (method === 'session/prompt') return new Promise((resolve, reject) => { this.prompt = { resolve, reject }; });
    return {};
  }
  async notify() {}
  async respond() {}
  fail(error) { if (this.closed) return; this.closed = true; this.emit('disconnect', Object.assign(error, { uncertain: true })); }
  close() { this.fail(new Error('closed')); }
  update(update) { this.emit('notification', { method: 'session/update', params: { sessionId: 'replay-1', update } }); }
}
const quantile = (sorted, q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
const round = n => Math.round(n * 100) / 100;

(async () => {
  const dir = fs.mkdtempSync(path.join(arg('dir', os.tmpdir()), 'acp-slow-disk-'));
  const list = [];
  for (let i = 0; i < sessions; i++) {
    const client = new ReplayClient();
    const s = new AcpSession({ id: 'bench-' + i, kind: 'hermes', cwd: dir, storeDir: path.join(dir, 'acp-history'), clientFactory: () => client });
    s.on('action-error', message => { throw new Error(message); });
    await s.start();
    list.push({ s, client });
  }
  const text = '流式输出的一小段正文，用来量写库开销。'.repeat(8).slice(0, chars);
  // 事件循环卡顿：5 毫秒一次的打点，超出部分就是「点了没反应」的时间。
  const lags = []; let last = performance.now();
  const beat = setInterval(() => { const now = performance.now(); lags.push(Math.max(0, now - last - 5)); last = now; }, 5);
  const delay = monitorEventLoopDelay({ resolution: 5 }); delay.enable();
  const cpu = process.cpuUsage(), started = performance.now();
  Object.assign(stats, { commits: 0, fsyncs: 0, checkpoints: 0, walBytes: 0, blockedMs: 0, commitMs: [], checkpointMs: {} });
  await Promise.all(list.map(async ({ s, client }) => {
    s.send('hello').catch(() => {});
    while (!client.prompt) await new Promise(resolve => setTimeout(resolve, 2));
    if (prefill) client.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'x'.repeat(prefill) } });
    // 模型按固定节奏吐字，和 Hub 忙不忙无关：落后了就把欠的一次补上，对应子进程管道里排着的内容。
    await new Promise(resolve => {
      const begin = performance.now(); let sent = 0;
      const pump = () => {
        const due = Math.min(chunks, Math.floor((performance.now() - begin) / interval) + 1);
        const deadline = performance.now() + 8; // 与 AcpClient.drain 相同的让出节奏
        while (sent < due && performance.now() < deadline) {
          sent++;
          if (sent % 40 === 0) client.update({ sessionUpdate: 'tool_call', toolCallId: 't' + sent, title: 'read', kind: 'read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'r'.repeat(2000) } }] });
          else client.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text } });
        }
        if (sent >= chunks) return resolve();
        if (sent < due) setImmediate(pump); else setTimeout(pump, interval);
      };
      pump();
    });
    client.prompt.resolve({ stopReason: 'end_turn' });
    while (s.active) await new Promise(resolve => setTimeout(resolve, 2));
  }));
  const wall = performance.now() - started, used = process.cpuUsage(cpu);
  await new Promise(resolve => setTimeout(resolve, 20));
  clearInterval(beat); delay.disable();
  const result = { ...stats };
  const expected = list[0].s.finalText().length;
  const closing = performance.now();
  for (const { s } of list) s.kill();
  const closeMs = performance.now() - closing;
  const db = new DatabaseSync(path.join(dir, 'acp-history', fs.readdirSync(path.join(dir, 'acp-history')).find(n => n.endsWith('.json.sqlite') && !n.includes('backstage'))), { readOnly: true });
  const stored = db.prepare('SELECT value FROM items').all().map(r => JSON.parse(r.value)).filter(i => i.type === 'agentMessage').reduce((n, i) => n + i.text.length, 0);
  db.close();
  lags.sort((a, b) => a - b); result.commitMs.sort((a, b) => a - b);
  console.log(JSON.stringify({ label, sessions, chunks, interval, fsyncMs, idealMs: chunks * interval, wallMs: round(wall),
    lagMax: round(delay.max / 1e6), lagP95: round(quantile(lags, 0.95)), lagP99: round(quantile(lags, 0.99)),
    blockedMs: round(result.blockedMs), commits: result.commits, fsyncs: result.fsyncs, checkpoints: result.checkpoints, checkpointMs: result.checkpointMs,
    walKB: Math.round(result.walBytes / 1024), commitP50: round(quantile(result.commitMs, 0.5)), commitMax: round(result.commitMs.at(-1) || 0),
    cpuMs: Math.round((used.user + used.system) / 1000), rssMB: Math.round(process.memoryUsage().rss / 1048576), closeMs: round(closeMs), textOk: stored === expected }));
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
