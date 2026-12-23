'use strict';
// 群聊流式展示内容合并着存（2026-12-23）：以前成员每来一批新内容就整份重写群状态，长群里会占满主线程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const groupchat = require('../core/group-chat-orchestrator');
const { createLatestOnly } = require('../renderer/latest-only');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const MEETING = '11111111-1111-4111-8111-111111111111';

function setup(t, status = 'running') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-save-'));
  const orch = new groupchat._private.GroupChatOrchestrator(dir, MEETING);
  t.after(() => { orch.cancelPendingSave?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  orch.state.attempts.a1 = { attemptId: 'a1', sid: 's1', status, turnNum: 1 };
  orch._saveState('init');
  const file = groupchat.groupChatStatePath(dir, MEETING), native = fs.renameSync, seen = { writes: 0 };
  fs.renameSync = (from, to) => { if (to === file) seen.writes++; return native(from, to); };
  t.after(() => { fs.renameSync = native; });
  return { dir, orch, file, seen, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
const say = text => [{ id: 'x', text }];

test('流式期间不逐次整份存盘；内存和版本号立即更新；停笔后盘上是最新一份', async t => {
  const { orch, seen, saved } = setup(t);
  const from = orch.state.revision;
  for (let i = 1; i <= 50; i++) {
    assert.equal(orch.recordDisplayMessages('a1', say('正文' + i)), true);
    assert.equal(orch.state.revision, from + i);
    assert.equal(orch.getState().displayMessagesByAttempt.a1[0].text, '正文' + i);
  }
  assert.equal(orch.recordDisplayMessages('a1', say('正文50')), false, '没变化不算更新');
  assert.equal(seen.writes, 0);
  await wait(700);
  assert.equal(seen.writes, 1);
  assert.equal(saved().displayMessagesByAttempt.a1[0].text, '正文50');
  assert.equal(saved().revision, orch.state.revision);
});

test('其他保存立即写，并带上还没存的展示内容；之后不再多写一次', async t => {
  const { orch, seen, saved } = setup(t);
  orch.recordDisplayMessages('a1', say('攒着'));
  orch._saveState('attempt_result_persisted', { attemptId: 'a1' });
  assert.equal(saved().displayMessagesByAttempt.a1[0].text, '攒着');
  await wait(700);
  assert.equal(seen.writes, 1);
});

test('已结算的成员补记内容仍立即存', t => {
  const { orch, seen } = setup(t, 'completed');
  orch.recordDisplayMessages('a1', say('补记'));
  assert.equal(seen.writes, 1);
});

test('存盘一直失败：间隔逐次放宽，同样的日志只记一次；恢复后存进去的是最新内容，间隔回到正常', async t => {
  const { orch, file, saved } = setup(t);
  const rename = fs.renameSync, warn = console.warn, logs = []; let failures = 0, broken = true, reason = 'ENOSPC';
  console.warn = (...args) => { logs.push(args.join(' ')); }; t.after(() => { console.warn = warn; });
  fs.renameSync = (from, to) => { if (broken && to === file) { failures++; throw Object.assign(new Error('disk ' + reason), { code: reason }); } return rename(from, to); };
  t.after(() => { fs.renameSync = rename; });
  orch._saveCostMs = 0; // 起始间隔固定成最短，不受这台机器快慢影响
  const delays = [], native = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return native(fn, Math.min(ms, 5), ...rest); };
  t.after(() => { global.setTimeout = native; });
  const until = async check => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => native(r, 5)); assert.ok(check()); };
  orch.recordDisplayMessages('a1', say('第一段'));
  await until(() => failures >= 9);
  const retry = delays.filter(ms => ms >= 500).slice(0, 9);
  assert.deepEqual(retry, [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(logs.length, 1, '同样的失败只记一次');
  // 存盘本来就慢的大群：重试从它的正常间隔起翻倍，不会比正常间隔更密。
  assert.deepEqual([0, 1, 2, 3].map(n => { const o = Object.create(orch, { _saveTimer: { value: null, writable: true }, _saveCostMs: { value: 300 }, _saveFailures: { value: n } }); delays.length = 0; o._scheduleSave(); clearTimeout(o._saveTimer); return delays[0]; }), [3000, 6000, 12000, 24000]);
  reason = 'EPERM';
  const at = failures; await until(() => failures > at);
  assert.equal(logs.length, 2, '换了原因再记一次');
  orch.recordDisplayMessages('a1', say('第一段加上后来的'));
  assert.notEqual(saved().displayMessagesByAttempt?.a1?.[0]?.text, '第一段加上后来的');
  broken = false;
  await until(() => saved().displayMessagesByAttempt?.a1?.[0]?.text === '第一段加上后来的');
  assert.equal(saved().revision, orch.state.revision);
  assert.match(logs.at(-1), /已恢复保存.*失败 \d+ 次/);
  delays.length = 0;
  orch.recordDisplayMessages('a1', say('再来一段'));
  assert.ok(delays.some(ms => ms >= 500 && ms <= 5000) && !delays.some(ms => ms > 5000), '恢复后回到正常间隔');
});

test('退回每次都存时，写盘失败后同样的内容能再存', t => {
  process.env.AI_HUB_GROUP_STREAM_SAVE = '0'; t.after(() => { delete process.env.AI_HUB_GROUP_STREAM_SAVE; });
  const { orch, saved } = setup(t), write = orch._writeState;
  orch._writeState = () => { throw new Error('disk full'); };
  assert.throws(() => orch.recordDisplayMessages('a1', say('同一段')), /disk full/);
  orch._writeState = write;
  assert.equal(orch.recordDisplayMessages('a1', say('同一段')), true);
  assert.equal(saved().displayMessagesByAttempt.a1[0].text, '同一段');
});

test('退出 Hub 前写完，临时写不进去会再试；进回收站前可单独写完；删群后不把文件写回来', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-save-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = groupchat.getOrchestrator(dir, MEETING), file = groupchat.groupChatStatePath(dir, MEETING);
  orch.state.attempts.a1 = { attemptId: 'a1', sid: 's1', status: 'running', turnNum: 1 };
  orch.recordDisplayMessages('a1', say('退出前'));
  const write = orch._writeState; let failures = 0;
  orch._writeState = function () { if (failures++ < 2) throw new Error('busy'); return write.call(this); };
  await groupchat.flushPendingSaves();
  delete orch._writeState;
  assert.equal(failures, 3);
  const text = () => JSON.parse(fs.readFileSync(file, 'utf8')).displayMessagesByAttempt.a1[0].text;
  assert.equal(text(), '退出前');
  orch.recordDisplayMessages('a1', say('进回收站前'));
  groupchat.flushPendingSave(dir, MEETING);
  assert.equal(text(), '进回收站前');
  orch.recordDisplayMessages('a1', say('删群前'));
  groupchat.cleanup(dir, MEETING);
  await wait(700);
  assert.equal(fs.existsSync(file), false);
});

test('界面回拉：同一个群只有一个请求在途，途中更新合并、不漏；不同群互不等待；出错后还能继续', async () => {
  const runs = [], errors = []; let release, flaky = 0;
  const request = createLatestOnly(async (key, items) => {
    runs.push([key, [...items]]);
    if (key === 'g1' && runs.length === 1) await new Promise(resolve => { release = resolve; });
    if (items.has('bad')) throw new Error('x');
    if (items.has('flaky') && !flaky++) return false;
  }, { onError: error => errors.push(error.message), retries: 1, retryMs: 5 });
  const first = request('g1', 'a');
  request('g1', 'b'); request('g1', 'c'); request('g1', 'b');
  await request('g2', 'z');
  assert.deepEqual(runs, [['g1', ['a']], ['g2', ['z']]]);
  release(); await first;
  assert.deepEqual(runs[2], ['g1', ['b', 'c']]);
  const lost = request('g1', 'flaky'); request('g1', 'e'); await lost;
  assert.deepEqual(runs.at(-1)[1].sort(), ['e', 'flaky'], '没取到的成员和新来的一起再取');
  await request('g1', 'bad'); await request('g1', 'd');
  assert.deepEqual(errors, ['x', 'x'], '一直失败也会停下');
  assert.deepEqual(runs.at(-1), ['g1', ['d']]);
});
