'use strict';
// 定时发送（core/scheduled-prompts.js，Issue #18 #27）。
// 覆盖：四种频率的下次时间（跨天、跨月、每周、每隔 N 小时、本机时区含夏令时切换）、错过不补发只记次数、
// 忙时挂起到空闲再发且不叠加、休眠会话先恢复再发、会话已删跳过并记原因、群聊走派发入口、持久化升级不丢。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sp = require('../core/scheduled-prompts');

const HOUR = 3600000, MIN = 60000;
const local = (y, mo, d, h = 0, m = 0) => new Date(y, mo - 1, d, h, m, 0, 0).getTime();

test('每天：今天没过就今天，过了就明天；跨月跨年', () => {
  const spec = { kind: 'daily', time: '09:30' };
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 8, 0)), local(2026, 12, 1, 9, 30));
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 9, 30)), local(2026, 12, 2, 9, 30), '正好到点不算「之后」');
  assert.equal(sp.nextRun(spec, local(2026, 12, 31, 23, 0)), local(2027, 1, 1, 9, 30));
  assert.equal(sp.nextRun({ kind: 'daily', time: '00:05' }, local(2026, 11, 30, 23, 59)), local(2026, 12, 1, 0, 5));
});

test('每周：只落在勾选的星期，跨周回到下周', () => {
  const spec = sp.normalizeSpec({ kind: 'weekly', time: '18:00', weekdays: [1, 5] }); // 周一、周五
  // 2026-12-01 是周二
  assert.equal(new Date(local(2026, 12, 1)).getDay(), 2);
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 12)), local(2026, 12, 4, 18), '周二 → 周五');
  assert.equal(sp.nextRun(spec, local(2026, 12, 4, 18)), local(2026, 12, 7, 18), '周五到点后 → 下周一');
  assert.throws(() => sp.normalizeSpec({ kind: 'weekly', time: '18:00', weekdays: [] }), /至少勾一天/);
});

test('每隔 N 小时：从保存时起算，按固定步长推，不因晚到漂移', () => {
  const now = local(2026, 12, 1, 10, 7);
  const spec = sp.normalizeSpec({ kind: 'interval', everyHours: 3 }, now);
  assert.equal(spec.startAt, now + 3 * HOUR);
  assert.equal(sp.nextRun(spec, now), now + 3 * HOUR);
  assert.equal(sp.nextRun(spec, now + 3 * HOUR + 5 * MIN), now + 6 * HOUR, '晚到 5 分钟，下一次仍在原步长上');
  assert.equal(sp.countRuns(spec, now + 3 * HOUR, now + 12 * HOUR), 4);
  assert.throws(() => sp.normalizeSpec({ kind: 'interval', everyHours: 0 }, now), /1 到 168/);
});

test('一次：过去的时间不让建；到点后不再有下一次', () => {
  const now = local(2026, 12, 1, 10, 0);
  assert.throws(() => sp.normalizeSpec({ kind: 'once', date: '2026-12-01', time: '09:59' }, now), /过去/);
  const spec = sp.normalizeSpec({ kind: 'once', date: '2026-12-01', time: '10:01' }, now);
  assert.equal(spec.at, local(2026, 12, 1, 10, 1));
  assert.equal(sp.nextRun(spec, spec.at), null);
  assert.throws(() => sp.normalizeSpec({ kind: 'once', date: '2026-02-30', time: '10:00' }, now), /没有这一天/);
});

test('按本机系统时区计算（子进程分别设上海、纽约；纽约跨夏令时结束日仍是当地 09:00）', () => {
  const script = `const sp=require(${JSON.stringify(path.resolve(__dirname, '../core/scheduled-prompts'))});
    const after=new Date(2026,10,1,0,30).getTime(); // 当地 11-01 00:30
    const t=sp.nextRun({kind:'daily',time:'09:00'},after), t2=sp.nextRun({kind:'daily',time:'09:00'},t);
    const d=new Date(t), d2=new Date(t2);
    console.log(JSON.stringify({h:d.getHours(),m:d.getMinutes(),date:d.getDate(),h2:d2.getHours(),gap:(t2-t)/3600000}));`;
  const run = tz => JSON.parse(spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz }, encoding: 'utf8', windowsHide: true }).stdout);
  const sh = run('Asia/Shanghai'), ny = run('America/New_York');
  assert.deepEqual([sh.h, sh.m, sh.date, sh.h2, sh.gap], [9, 0, 1, 9, 24]);
  // 2026-11-01 是美国夏令时结束日：两次 09:00 之间实际隔 24 小时（11-01 → 11-02 都在冬令时）；当地钟面始终 09:00
  assert.deepEqual([ny.h, ny.m, ny.date, ny.h2], [9, 0, 1, 9]);
});

function harness(t, { start = local(2026, 12, 1, 10, 0) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-prompts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = { clock: start, sessions: new Map(), meetings: new Map(), sent: [], resumed: [], meetingSent: [], notices: [], sendResult: () => ({ ok: true }) };
  h.sessions.set('s1', { open: true, busy: false, title: '代码会话' });
  h.sessions.set('sleepy', { open: false, busy: false, title: '休眠的会话' });
  h.meetings.set('m1', { busy: false, title: '周报群' });
  h.deps = {
    sessionInfo: id => h.sessions.get(id) || null,
    resumeSession: async id => { h.resumed.push(id); h.sessions.get(id).open = true; },
    sendPrompt: async (id, text) => { h.sent.push({ id, text, at: h.clock }); return h.sendResult(id); },
    meetingInfo: id => h.meetings.get(id) || null,
    sendMeeting: async (id, text) => { h.meetingSent.push({ id, text }); return { status: 'completed' }; },
    onNotice: n => h.notices.push(n),
  };
  h.make = () => sp.createScheduledPromptsService({ dataDir: dir, deps: h.deps, now: () => h.clock, tickMs: 0, logger: { warn() {} } });
  h.svc = h.make();
  h.flush = async () => { await h.svc.tick(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
  h.dir = dir;
  return h;
}

test('到点发到会话；一次性任务发完即完成', async t => {
  const h = harness(t);
  const task = h.svc.create({ target: { type: 'session', id: 's1' }, text: '/compact', spec: { kind: 'once', date: '2026-12-01', time: '10:01' } });
  assert.equal(task.nextRunText, '今天 10:01');
  h.clock += 30000; await h.flush();
  assert.equal(h.sent.length, 0, '没到点不发');
  h.clock = local(2026, 12, 1, 10, 1, 5); await h.flush();
  assert.deepEqual(h.sent.map(s => s.text), ['/compact'], '原文发送，不加前缀（斜杠命令照样生效）');
  const row = h.svc.list()[0];
  assert.equal(row.lastResult.status, 'sent'); assert.equal(row.enabled, false); assert.equal(row.nextRunText, '已完成');
});

test('会话正忙：挂起到空闲再发；忙期间又到点只合并成一次', async t => {
  const h = harness(t);
  h.sessions.get('s1').busy = true;
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '汇总一下进展', spec: { kind: 'interval', everyHours: 1 } });
  h.clock += HOUR; await h.flush();
  assert.equal(h.sent.length, 0);
  assert.equal(h.svc.list()[0].lastResult.status, 'waiting');
  h.clock += HOUR; await h.flush();
  assert.equal(h.sent.length, 0);
  h.sessions.get('s1').busy = false; await h.flush();
  assert.equal(h.sent.length, 1, '空闲后只发一次，不把忙期间的两次都补上');
  assert.equal(h.svc.list()[0].mergedTotal, 1);
});

test('Hub 关着错过的：不补发，只提示错过 N 次并按下次时间继续', async t => {
  const h = harness(t);
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '日报', spec: { kind: 'daily', time: '09:00' } });
  // 模拟 Hub 关了 3 天：12-02、12-03、12-04 的 09:00 都错过，12-04 10:00 重新打开
  h.clock = local(2026, 12, 4, 10, 0);
  const reopened = h.make(); h.svc = reopened; await h.flush();
  assert.equal(h.sent.length, 0, '不补发');
  const row = h.svc.list()[0];
  assert.equal(row.lastResult.status, 'missed'); assert.equal(row.lastResult.missed, 3);
  assert.match(h.notices[0].message, /错过 3 次/);
  assert.equal(row.nextRunAt, local(2026, 12, 5, 9, 0), '按下一次时间继续');
  h.clock = local(2026, 12, 5, 9, 0, 3); await h.flush();
  assert.equal(h.sent.length, 1);
});

test('休眠会话先恢复再发；会话被删则跳过并记原因', async t => {
  const h = harness(t);
  h.svc.create({ target: { type: 'session', id: 'sleepy' }, text: 'A', spec: { kind: 'once', date: '2026-12-01', time: '10:05' } });
  h.svc.create({ target: { type: 'session', id: 's1' }, text: 'B', spec: { kind: 'once', date: '2026-12-01', time: '10:05' } });
  h.sessions.delete('s1');
  h.clock = local(2026, 12, 1, 10, 5); await h.flush();
  assert.deepEqual(h.resumed, ['sleepy']);
  assert.deepEqual(h.sent.map(s => s.text), ['A']);
  const rows = Object.fromEntries(h.svc.list().map(r => [r.text, r.lastResult]));
  assert.match(rows.A.message, /已恢复并发送/);
  assert.equal(rows.B.status, 'failed'); assert.match(rows.B.message, /不在/);
});

test('送不进去：重试 3 次后记失败并提示', async t => {
  const h = harness(t);
  h.sendResult = () => ({ ok: false, notSent: true, message: 'CLI 没就绪' });
  h.svc.create({ target: { type: 'session', id: 's1' }, text: 'X', spec: { kind: 'once', date: '2026-12-01', time: '10:02' } });
  h.clock = local(2026, 12, 1, 10, 2);
  for (let i = 0; i < 3; i++) await h.flush();
  const row = h.svc.list()[0];
  assert.equal(row.lastResult.status, 'failed'); assert.match(row.lastResult.message, /CLI 没就绪/);
  assert.equal(h.sent.length, 3);
  assert.match(h.notices.at(-1).message, /没发出去/);
});

test('群聊：走群聊派发入口；群聊在回答时等空闲', async t => {
  const h = harness(t);
  h.meetings.get('m1').busy = true;
  h.svc.create({ target: { type: 'meeting', id: 'm1' }, text: '各位汇报今天进展', spec: { kind: 'daily', time: '10:30' } });
  h.clock = local(2026, 12, 1, 10, 30); await h.flush();
  assert.equal(h.meetingSent.length, 0);
  h.meetings.get('m1').busy = false; await h.flush();
  assert.deepEqual(h.meetingSent, [{ id: 'm1', text: '各位汇报今天进展' }]);
  assert.equal(h.svc.list()[0].lastResult.status, 'sent');
  assert.equal(h.svc.list()[0].enabled, true, '每天的任务继续');
});

test('暂停、启用、删除；全新数据目录直接能建；重启后任务还在', async t => {
  const h = harness(t);
  assert.deepEqual(h.svc.list(), [], '什么都没配也能读');
  const a = h.svc.create({ target: { type: 'session', id: 's1' }, text: '每天提醒', spec: { kind: 'daily', time: '11:00' } });
  h.svc.update(a.id, { enabled: false });
  h.clock = local(2026, 12, 1, 11, 0); await h.flush();
  assert.equal(h.sent.length, 0, '暂停的不发');
  h.svc.update(a.id, { enabled: true });
  assert.equal(h.svc.list()[0].nextRunAt, local(2026, 12, 2, 11, 0), '重新启用从下一次算，不补');
  const again = h.make().list();
  assert.equal(again.length, 1); assert.equal(again[0].text, '每天提醒');
  assert.ok(fs.existsSync(path.join(h.dir, 'scheduled-prompts.json')));
  h.svc.remove(a.id);
  assert.equal(h.make().list().length, 0);
  assert.throws(() => h.svc.create({ target: { type: 'session', id: 'nope' }, text: 'x', spec: { kind: 'daily', time: '09:00' } }), /找不到/);
  assert.throws(() => h.svc.create({ target: { type: 'session', id: 's1' }, text: '  ', spec: { kind: 'daily', time: '09:00' } }), /请写/);
});

test('返工 r1：群聊一轮跑得比间隔还长，发送中又到点要另排一次，不能记成「合并」', async t => {
  const h = harness(t);
  let release;
  h.deps.sendMeeting = (id, text) => { h.meetingSent.push({ id, text }); return new Promise(r => { release = r; }); };
  h.deps.meetingInfo = id => h.meetings.has(id) ? { busy: !!release, title: '周报群' } : null;
  h.svc.create({ target: { type: 'meeting', id: 'm1' }, text: '每小时汇报', spec: { kind: 'interval', everyHours: 1 } });
  h.clock += HOUR; await h.flush();
  assert.equal(h.meetingSent.length, 1, '第一次已发出');
  assert.equal(h.svc.list()[0].pending, null, '发出去那一刻就不再是「等待」');
  h.clock += 70 * MIN - HOUR + HOUR; await h.flush(); // 这一轮跑了 70 分钟，第二次已到点
  const mid = h.svc.list()[0];
  assert.ok(mid.pending, '第二次排成新的待发');
  assert.ok(!mid.mergedTotal, '没有被记成合并');
  const r = release; release = null; r({ status: 'completed' }); await h.flush(); await h.flush();
  assert.equal(h.meetingSent.length, 2, '第一轮答完后，第二次照常发出');
  release({ status: 'completed' }); release = null; await h.flush();
  const done = h.svc.list()[0];
  assert.equal(done.runs, 2); assert.equal(done.lastResult.status, 'sent'); assert.ok(!done.mergedTotal);
});

test('返工 r1：会话发送失败放回等待重试；发送中途又到点的那次和它合并（两次都没发出去）', async t => {
  const h = harness(t);
  let calls = 0;
  h.sendResult = () => (++calls === 1 ? { ok: false, notSent: true, message: 'CLI 没就绪' } : { ok: true });
  h.svc.create({ target: { type: 'session', id: 's1' }, text: 'R', spec: { kind: 'interval', everyHours: 1 } });
  h.clock += HOUR; await h.flush();
  const row = h.svc.list()[0];
  assert.equal(row.lastResult.status, 'retrying'); assert.ok(row.pending, '放回等待');
  await h.flush();
  assert.equal(h.svc.list()[0].lastResult.status, 'sent');
  assert.equal(h.sent.length, 2);
});

function corruptHarness(t, main, bak) {
  const h = harness(t);
  const f = path.join(h.dir, 'scheduled-prompts.json');
  if (main !== undefined) fs.writeFileSync(f, main);
  if (bak !== undefined) fs.writeFileSync(f + '.bak', bak);
  h.svc = h.make();
  h.file = f;
  return h;
}
const goodTable = JSON.stringify({ version: 1, tasks: [{ id: 'keep-1', target: { type: 'session', id: 's1', title: '代码会话' }, text: '老任务', spec: { kind: 'daily', time: '09:00' }, enabled: true, nextRunAt: local(2026, 12, 2, 9, 0), pending: null }] });

test('返工 r1：主文件坏了先从 .bak 恢复，坏文件改名留存，.bak 不被覆盖', t => {
  const h = corruptHarness(t, '{"version":1,"tasks":[{"id":', goodTable);
  const rows = h.svc.list();
  assert.deepEqual(rows.map(r => r.id), ['keep-1'], '从备份恢复出老任务');
  const kept = fs.readdirSync(h.dir).filter(n => n.startsWith('scheduled-prompts.json.corrupt-'));
  assert.equal(kept.length, 1, '坏文件留存');
  assert.equal(fs.readFileSync(path.join(h.dir, kept[0]), 'utf8'), '{"version":1,"tasks":[{"id":');
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '新任务', spec: { kind: 'daily', time: '10:00' } });
  assert.equal(fs.readFileSync(h.file + '.bak', 'utf8'), goodTable, '第一次保存不覆盖好的 .bak');
  assert.equal(JSON.parse(fs.readFileSync(h.file, 'utf8')).tasks.length, 2);
  assert.match(h.notices[0].message, /已从备份恢复 1 条/);
});

test('返工 r1：主文件和 .bak 都坏：两份都改名留存，从空表开始也能新建', t => {
  const h = corruptHarness(t, 'not json', '{"tasks": "oops"}');
  assert.deepEqual(h.svc.list(), []);
  const names = fs.readdirSync(h.dir);
  assert.equal(names.filter(n => n.startsWith('scheduled-prompts.json.corrupt-')).length, 1);
  assert.equal(names.filter(n => n.startsWith('scheduled-prompts.json.bak.corrupt-bak-')).length, 1);
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '新任务', spec: { kind: 'daily', time: '10:00' } });
  assert.ok(!fs.existsSync(h.file + '.bak'), '空表的第一次保存不生成覆盖性的 .bak');
  assert.match(h.notices[0].message, /没有可用备份/);
});

test('返工 r1：tasks 不是数组也按损坏处理，不静默变空表', t => {
  const h = corruptHarness(t, JSON.stringify({ version: 1, tasks: { a: 1 } }), goodTable);
  assert.deepEqual(h.svc.list().map(r => r.id), ['keep-1']);
});

test('返工 r1：Hub 在发送中关闭，重开后不卡在「发送中」，记为结果不明', t => {
  const table = JSON.parse(goodTable);
  table.tasks[0].sending = { dueAt: local(2026, 12, 1, 9, 0), at: local(2026, 12, 1, 9, 0) };
  const h = corruptHarness(t, JSON.stringify(table));
  const row = h.svc.list()[0];
  assert.equal(row.sending, null); assert.equal(row.lastResult.status, 'interrupted');
});

// ---- 返工 r2（第二轮复审）----

test('返工 r2：会话交出指令前先把「发送中」落盘；交出途中 Hub 崩溃，重开不会再发一遍', async t => {
  const h = harness(t);
  let seenOnDisk = null;
  h.deps.sendPrompt = async (id, text) => {
    seenOnDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'scheduled-prompts.json'), 'utf8')).tasks[0];
    h.sent.push({ id, text });
    return new Promise(() => {}); // 模拟提交确认还没回来时 Hub 就退出了
  };
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '只发一次', spec: { kind: 'once', date: '2026-12-01', time: '10:03' } });
  h.clock = local(2026, 12, 1, 10, 3); await h.flush();
  assert.equal(h.sent.length, 1);
  assert.equal(seenOnDisk.pending, null, '交出前盘上已经没有待发');
  assert.ok(seenOnDisk.sending, '交出前盘上记着「发送中」');
  // 「重启」：新实例读同一份文件
  h.deps.sendPrompt = async (id, text) => { h.sent.push({ id, text }); return { ok: true }; };
  h.clock += 30000; h.svc = h.make(); await h.flush(); await h.flush();
  assert.equal(h.sent.length, 1, '重开后没有重发');
  assert.equal(h.svc.list()[0].lastResult.status, 'interrupted');
});

test('返工 r2：恢复休眠会话期间被暂停，不再发送；发送失败时已暂停的任务不会被重试复活', async t => {
  const h = harness(t);
  let unblock;
  h.deps.resumeSession = id => new Promise(r => { unblock = () => { h.sessions.get(id).open = true; r(); }; });
  const a = h.svc.create({ target: { type: 'session', id: 'sleepy' }, text: 'A', spec: { kind: 'interval', everyHours: 1 } });
  h.clock += HOUR; await h.flush();
  h.svc.update(a.id, { enabled: false });
  unblock(); await h.flush(); await h.flush();
  assert.equal(h.sent.length, 0, '暂停后不发');
  // 第二种：发送失败进入重试的过程中被暂停
  h.sendResult = () => ({ ok: false, notSent: true, message: 'CLI 没就绪' });
  let release;
  h.deps.sendPrompt = (id, text) => { h.sent.push({ id, text }); return new Promise(r => { release = () => r(h.sendResult()); }); };
  const b = h.svc.create({ target: { type: 'session', id: 's1' }, text: 'B', spec: { kind: 'interval', everyHours: 1 } });
  h.clock += HOUR; await h.flush();
  assert.equal(h.sent.length, 1);
  h.svc.update(b.id, { enabled: false });
  release(); await h.flush();
  const row = h.svc.list().find(r => r.id === b.id);
  assert.equal(row.pending, null, '失败后没有把待发写回已暂停的任务');
  for (let i = 0; i < 3; i++) await h.flush();
  assert.equal(h.sent.length, 1, '之后巡检也不再重试');
});

test('返工 r2：删除任务后，进行中的恢复结束也不会再发', async t => {
  const h = harness(t);
  let unblock;
  h.deps.resumeSession = id => new Promise(r => { unblock = () => { h.sessions.get(id).open = true; r(); }; });
  const a = h.svc.create({ target: { type: 'session', id: 'sleepy' }, text: 'A', spec: { kind: 'daily', time: '10:10' } });
  h.clock = local(2026, 12, 1, 10, 10); await h.flush();
  h.svc.remove(a.id);
  unblock(); await h.flush();
  assert.equal(h.sent.length, 0);
});

test('返工 r2：群聊到点先唤醒再发；唤醒失败按重试处理，不算已发', async t => {
  const h = harness(t);
  const woke = [];
  let failWake = true;
  h.deps.prepareMeeting = async id => { woke.push(id); if (failWake) throw Error('成员都没能唤醒'); return '已唤醒 2 位休眠成员'; };
  h.svc.create({ target: { type: 'meeting', id: 'm1' }, text: '周报', spec: { kind: 'daily', time: '10:20' } });
  h.clock = local(2026, 12, 1, 10, 20); await h.flush();
  assert.deepEqual(woke, ['m1']); assert.equal(h.meetingSent.length, 0);
  assert.equal(h.svc.list()[0].lastResult.status, 'retrying');
  failWake = false; await h.flush();
  assert.equal(h.meetingSent.length, 1);
  assert.match(h.svc.list()[0].lastResult.message, /已唤醒 2 位休眠成员/);
});

test('返工 r2：排队等空闲时 Hub 关了，重开已超过宽限的不补发，记错过', async t => {
  const h = harness(t);
  h.sessions.get('s1').busy = true;
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '旧指令', spec: { kind: 'daily', time: '10:30' } });
  h.clock = local(2026, 12, 1, 10, 30); await h.flush();
  assert.ok(h.svc.list()[0].pending);
  h.sessions.get('s1').busy = false;
  h.clock = local(2026, 12, 1, 18, 30); h.svc = h.make(); await h.flush();
  assert.equal(h.sent.length, 0, '8 小时前的旧指令不补发');
  const row = h.svc.list()[0];
  assert.equal(row.lastResult.status, 'missed'); assert.equal(row.pending, null);
  assert.equal(row.nextRunAt, local(2026, 12, 2, 10, 30));
});

test('返工 r2：一次性任务排队等空闲时仍可暂停（不提前标成已完成）', async t => {
  const h = harness(t);
  h.sessions.get('s1').busy = true;
  const a = h.svc.create({ target: { type: 'session', id: 's1' }, text: 'X', spec: { kind: 'once', date: '2026-12-01', time: '10:40' } });
  h.clock = local(2026, 12, 1, 10, 40); await h.flush();
  const row = h.svc.list()[0];
  assert.ok(!row.done); assert.equal(row.nextRunText, '等待发送');
  h.svc.update(a.id, { enabled: false });
  h.sessions.get('s1').busy = false; await h.flush();
  assert.equal(h.sent.length, 0);
});

test('返工 r2：群聊一轮挂死超过 6 小时，放开这条任务，之后到点照常发', async t => {
  const h = harness(t);
  let calls = 0;
  h.deps.sendMeeting = (id, text) => { calls++; h.meetingSent.push({ id, text }); return calls === 1 ? new Promise(() => {}) : Promise.resolve({ status: 'completed' }); };
  h.svc.create({ target: { type: 'meeting', id: 'm1' }, text: '日报', spec: { kind: 'daily', time: '10:50' } });
  h.clock = local(2026, 12, 1, 10, 50); await h.flush();
  h.clock += 6 * HOUR + MIN; await h.flush();
  assert.equal(h.svc.list()[0].lastResult.status, 'interrupted');
  h.clock = local(2026, 12, 2, 10, 50); await h.flush(); await h.flush();
  assert.equal(h.meetingSent.length, 2);
  assert.equal(h.svc.list()[0].lastResult.status, 'sent');
});

test('返工 r2：主进程唤醒休眠群聊——状态改回空闲，按会话记录恢复全部休眠成员，部分失败带着醒的发', async t => {
  const { createScheduledPromptsMain } = require('../main/scheduled-prompts-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = new Map([['a1', { id: 'a1', kind: 'codeagent', status: 'idle' }]]);
  const metas = { b2: { hubId: 'b2', title: '成员B', kind: 'codeagent' }, c3: { hubId: 'c3', title: '成员C', kind: 'codeagent' } };
  const resumed = [], idle = [];
  const svc = createScheduledPromptsMain({
    ipcMain: { handle() {} }, dataDir: dir, startDelayMs: 3600000, logger: { log() {}, warn() {} },
    sessionManager: { getSession: id => live.get(id), getAllSessions: () => [...live.values()], isAgentTurnActive: () => false },
    listKnownSessions: () => [], loadSessionMeta: id => metas[id] || null,
    resumeSession: async meta => { resumed.push(meta); return meta.hubId === 'b2'; },
    submitPrompt: async () => ({ ok: true }),
    getMeeting: id => id === 'm1' ? { id, groupChat: true, status: 'dormant', subSessions: ['a1', 'b2', 'c3'] } : null,
    listMeetings: () => [], isMeetingBusy: () => false, dispatchMeetingTurn: async () => ({ status: 'completed' }),
    setMeetingIdle: id => idle.push(id), sendToRenderer() {},
  });
  t.after(() => svc.stop());
  const note = await svc.prepareMeeting('m1');
  assert.deepEqual(idle, ['m1'], '群聊状态改回空闲');
  assert.deepEqual(resumed.map(m => [m.hubId, m.meetingId]), [['b2', 'm1'], ['c3', 'm1']], '只恢复休眠成员，带上所属群聊');
  assert.match(note, /已唤醒 1 位休眠成员，1 位没唤醒：成员C/);
});
