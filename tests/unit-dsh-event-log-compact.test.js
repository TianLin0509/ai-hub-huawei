'use strict';
// DSH 事件日志瘦身（core/dsh-event-log-compact.js）：删掉逐字流式帧后，休眠回放与原来逐条一致；活日志、刚写过的日志不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const compact = require('../core/dsh-event-log-compact');
const { readDshCliTranscript } = require('../core/dsh-cli-session');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-log-compact-')); }

function writeLog(file, { streamRows = 2000 } = {}) {
  const sid = 's1';
  const rows = [{ type: 'ready' },
    { type: 'bound', sessionId: sid, cwd: path.join(os.tmpdir(), 'w'), model: 'm', events: [] },
    { type: 'event', sessionId: sid, event: { seq: 1, time: '2026-12-06T00:00:00Z', type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } } }];
  for (let i = 0; i < streamRows; i++) rows.push({ type: 'stream', sessionId: sid, frame: { type: 'chunk', attemptId: 'a', chunk: { type: 'text-delta', index: 0, text: 'x'.repeat(400) } } });
  rows.push({ type: 'event', sessionId: sid, event: { seq: 2, time: '2026-12-06T00:00:01Z', type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '你好，有什么要做的？' }] } } } });
  rows.push({ type: 'status', sessionId: sid, status: 'idle' });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

test('删掉 stream 行，体积明显变小，休眠回放结果不变', async () => {
  const dir = tmpDir(), file = path.join(dir, 'a.jsonl');
  writeLog(file);
  const replayBefore = JSON.stringify(readDshCliTranscript(file, { limit: 50 }));
  const result = await compact.compactEventLog(file, { minBytes: 1 });
  assert.equal(result.compacted, true);
  assert.equal(result.dropped, 2000);
  assert.ok(result.after < result.before / 20, `${result.before} → ${result.after}`);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(r => r.type), ['ready', 'bound', 'event', 'event', 'status']);
  assert.equal(JSON.stringify(readDshCliTranscript(file, { limit: 50 })), replayBefore);
  assert.deepEqual(fs.readdirSync(dir), ['a.jsonl'], '不留临时文件');
});

test('本进程登记为活日志的不压缩；小文件不压缩', async () => {
  const dir = tmpDir(), file = path.join(dir, 'live.jsonl');
  writeLog(file);
  compact.markActive(file);
  try {
    const size = fs.statSync(file).size;
    assert.equal((await compact.compactEventLog(file, { minBytes: 1 })).reason, 'active');
    assert.equal(fs.statSync(file).size, size);
  } finally { compact.markInactive(file); }
  const small = path.join(dir, 'small.jsonl');
  writeLog(small, { streamRows: 1 });
  assert.equal((await compact.compactEventLog(small)).reason, 'small');
});

test('扫描只处理闲置够久的旧日志，跳过当前会话的日志', async () => {
  const dir = tmpDir();
  const old = path.join(dir, 'old.jsonl'), recent = path.join(dir, 'recent.jsonl'), mine = path.join(dir, 'mine.jsonl');
  for (const f of [old, recent, mine]) writeLog(f);
  const past = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(old, past, past); fs.utimesSync(mine, past, past);
  const sizes = Object.fromEntries([recent, mine].map(f => [f, fs.statSync(f).size]));
  const results = await compact.sweepEventLogs(dir, { skip: mine, minBytes: 1 });
  assert.deepEqual(results.map(r => path.basename(r.file)), ['old.jsonl']);
  assert.equal(results[0].compacted, true);
  for (const f of [recent, mine]) assert.equal(fs.statSync(f).size, sizes[f], path.basename(f) + ' 不动');
});

test('没有 stream 行时不重写文件', async () => {
  const dir = tmpDir(), file = path.join(dir, 'plain.jsonl');
  writeLog(file, { streamRows: 0 });
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal((await compact.compactEventLog(file, { minBytes: 1 })).reason, 'nothing_to_drop');
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.deepEqual(fs.readdirSync(dir), ['plain.jsonl']);
});

test('已瘦身过的旧日志再次扫描不整份重读；崩溃残留的临时文件超过 1 小时才删', async () => {
  const dir = tmpDir(), file = path.join(dir, 'old.jsonl');
  writeLog(file);
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(file, past, past);
  const first = await compact.sweepEventLogs(dir, { minBytes: 1 });
  assert.equal(first[0].compacted, true);
  fs.utimesSync(file, past, past);
  assert.deepEqual(await compact.sweepEventLogs(dir, { minBytes: 1 }), [], '本进程记过：直接跳过');
  // 模拟重启（内存记录没了）：头尾抽样没有流式帧，同样跳过
  const plain = path.join(dir, 'plain.jsonl');
  writeLog(plain, { streamRows: 0 }); fs.utimesSync(plain, past, past);
  assert.deepEqual(await compact.sweepEventLogs(dir, { minBytes: 1 }), []);
  const { randomUUID } = require('node:crypto');
  const staleTmp = path.join(dir, `x.jsonl.compact-${randomUUID()}`), freshTmp = path.join(dir, `y.jsonl.compact-${randomUUID()}`);
  fs.writeFileSync(staleTmp, 'a'); fs.writeFileSync(freshTmp, 'b'); fs.utimesSync(staleTmp, past, past);
  await compact.sweepEventLogs(dir, { minBytes: 1 });
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);
});

test('压缩后保留原修改时间：DSH 卡片会话据此判断的「已被终端历史覆盖」边界不变，之后的卡片轮次不被隐藏', async () => {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  const dir = tmpDir(), file = path.join(dir, 'term.jsonl');
  writeLog(file);
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(file, past, past);
  const mtimeBefore = fs.statSync(file).mtimeMs;
  assert.equal((await compact.compactEventLog(file, { minBytes: 1 })).compacted, true);
  assert.equal(fs.statSync(file).mtimeMs, mtimeBefore);
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => ({}), idleCloseMs: 10 });
  const session = new DshCardSession({ id: 'hub-compact', kind: 'deepseek-acp', cwd: os.tmpdir(), host,
    permissionPolicy: 'bypass', defaultMode: null, terminalLog: file });
  session.loadHistory();
  assert.equal(session.coveredBefore, mtimeBefore);
  // 回到卡片后、压缩前开始的一轮（时间晚于终端日志最后写入）：照常显示
  session.history.set('after', { id: 'after', status: 'completed', hubStartedAt: mtimeBefore + 60 * 1000, items: [] });
  session.history.set('covered', { id: 'covered', status: 'completed', hubStartedAt: mtimeBefore - 60 * 1000, items: [] });
  assert.deepEqual(session.withVisibleHistory(() => [...session.history.keys()]), ['after']);
  host.stop?.();
});

test('同一文件并发压缩只跑一次，不撞临时文件', async () => {
  const dir = tmpDir(), file = path.join(dir, 'dup.jsonl');
  writeLog(file);
  const [a, b] = await Promise.all([compact.compactEventLog(file, { minBytes: 1 }), compact.compactEventLog(file, { minBytes: 1 })]);
  assert.deepEqual([a.compacted, b.reason], [true, 'in_flight']);
  assert.deepEqual(fs.readdirSync(dir), ['dup.jsonl']);
});

test('写临时文件出错（如盘满）只返回失败原因，不抛未处理错误，原日志不动', async () => {
  const dir = tmpDir(), file = path.join(dir, 'full.jsonl');
  writeLog(file);
  const size = fs.statSync(file).size;
  const fakeFs = { ...fs, createWriteStream: (p, o) => {
    const ws = fs.createWriteStream(p, o);
    const write = ws.write.bind(ws); let n = 0;
    ws.write = (chunk, ...rest) => { if (++n === 2) { process.nextTick(() => ws.destroy(Object.assign(new Error('no space'), { code: 'ENOSPC' }))); return false; } return write(chunk, ...rest); };
    return ws;
  } };
  const result = await compact.compactEventLog(file, { minBytes: 1, fsModule: fakeFs });
  assert.equal(result.compacted, false);
  assert.equal(result.reason, 'ENOSPC');
  assert.equal(fs.statSync(file).size, size);
  assert.deepEqual(fs.readdirSync(dir), ['full.jsonl']);
});

test('收尾那次写入出错（end 回调带 ENOSPC、先于 error 事件）：不替换，原日志完整，不留临时文件', async () => {
  const dir = tmpDir(), file = path.join(dir, 'tail.jsonl');
  writeLog(file);
  const original = fs.readFileSync(file, 'utf8');
  const fakeFs = { ...fs, createWriteStream: (p, o) => {
    const ws = fs.createWriteStream(p, o);
    ws.end = cb => { process.nextTick(() => cb && cb(Object.assign(new Error('no space'), { code: 'ENOSPC' }))); return ws; };
    return ws;
  } };
  const result = await compact.compactEventLog(file, { minBytes: 1, fsModule: fakeFs });
  assert.equal(result.compacted, false);
  assert.equal(result.reason, 'ENOSPC');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(fs.readdirSync(dir), ['tail.jsonl']);
});

test('临时文件还原不了修改时间：放弃这次压缩，原日志与修改时间都不变', async () => {
  const dir = tmpDir(), file = path.join(dir, 'mtime.jsonl');
  writeLog(file);
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(file, past, past);
  const original = fs.readFileSync(file, 'utf8'), mtime = fs.statSync(file).mtimeMs;
  const fakeFs = { ...fs, utimesSync: () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); } };
  const result = await compact.compactEventLog(file, { minBytes: 1, fsModule: fakeFs });
  assert.equal(result.compacted, false);
  assert.equal(result.reason, 'EPERM');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.deepEqual(fs.readdirSync(dir), ['mtime.jsonl']);
});
