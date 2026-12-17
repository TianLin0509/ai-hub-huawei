'use strict';
// 定时任务编辑 + 一天多个时刻（core/scheduled-prompts.js，2026-12-17）。
// 覆盖：每天/每周多个时刻的下次时间与错过计数、单时刻存盘格式与老版本逐字相同、老任务（只有 time）原样可读可跑、
// 编辑保留已发/错过次数、编辑失败不留下改了一半的任务、只改文字不挪「每隔 N 小时」的起点。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sp = require('../core/scheduled-prompts');

const HOUR = 3600000, MIN = 60000;
const local = (y, mo, d, h = 0, m = 0) => new Date(y, mo - 1, d, h, m, 0, 0).getTime();

function harness(t, { start = local(2026, 12, 1, 10, 0), table = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-edit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (table) fs.writeFileSync(path.join(dir, 'scheduled-prompts.json'), table);
  const h = { clock: start, sent: [] };
  h.deps = {
    sessionInfo: id => (id === 's1' ? { open: true, busy: !!h.busy, title: '代码会话' } : null),
    sendPrompt: async (id, text) => { h.sent.push({ id, text, at: h.clock }); return { ok: true }; },
  };
  h.make = () => sp.createScheduledPromptsService({ dataDir: dir, deps: h.deps, now: () => h.clock, tickMs: 0, logger: { warn() {} } });
  h.svc = h.make();
  h.flush = async () => { await h.svc.tick(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
  h.file = path.join(dir, 'scheduled-prompts.json');
  return h;
}

test('每天多个时刻：取之后最近的一个，当天都过了跳到次日第一个；错过计数按时刻数算', () => {
  const spec = sp.normalizeSpec({ kind: 'daily', times: ['18:00', '09:00', '12:30'] });
  assert.deepEqual(spec, { kind: 'daily', time: '09:00', times: ['09:00', '12:30', '18:00'] });
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 8, 0)), local(2026, 12, 1, 9, 0));
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 9, 0)), local(2026, 12, 1, 12, 30), '正好到点不算');
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 18, 0)), local(2026, 12, 2, 9, 0));
  assert.equal(sp.countRuns(spec, local(2026, 12, 1, 0, 0), local(2026, 12, 2, 23, 59)), 6, '两天 × 3 个时刻');
  assert.equal(sp.describeSpec(spec), '每天 09:00、12:30、18:00');
});

test('每周多个时刻：只落在勾选的星期', () => {
  const spec = sp.normalizeSpec({ kind: 'weekly', times: ['08:00', '20:00'], weekdays: [1, 5] }); // 周一、周五；2026-12-01 是周二
  assert.equal(sp.nextRun(spec, local(2026, 12, 1, 12)), local(2026, 12, 4, 8));
  assert.equal(sp.nextRun(spec, local(2026, 12, 4, 8)), local(2026, 12, 4, 20));
  assert.equal(sp.nextRun(spec, local(2026, 12, 4, 20)), local(2026, 12, 7, 8));
  assert.equal(sp.describeSpec(spec), '每周一、五 08:00、20:00');
});

test('时刻：去重排序；一个时刻时存盘格式与老版本逐字相同；上限 12 个；坏值报白话', () => {
  assert.deepEqual(sp.normalizeSpec({ kind: 'daily', times: ['9:05', '09:05'] }), { kind: 'daily', time: '09:05' }, '去重后只剩一个：不写 times');
  assert.deepEqual(sp.normalizeSpec({ kind: 'daily', time: '09:30' }), { kind: 'daily', time: '09:30' }, '老调用方式不变');
  assert.deepEqual(sp.normalizeSpec({ kind: 'weekly', time: '18:00', weekdays: [5, 1] }), { kind: 'weekly', time: '18:00', weekdays: [1, 5] });
  assert.deepEqual(sp.normalizeSpec({ kind: 'daily', time: '07:00', times: [] }), { kind: 'daily', time: '07:00' }, '空列表退回 time');
  const thirteen = Array.from({ length: 13 }, (_, i) => `${String(i + 6).padStart(2, '0')}:00`);
  assert.throws(() => sp.normalizeSpec({ kind: 'daily', times: thirteen }), /最多 12 个/);
  assert.equal(sp.normalizeSpec({ kind: 'daily', times: thirteen.slice(0, 12) }).times.length, 12);
  assert.throws(() => sp.normalizeSpec({ kind: 'daily', times: ['09:00', '25:00'] }), /24 小时制/);
});

test('老任务（只有 time）原样可读、到点照发；新版存回去格式不变', async t => {
  const old = { version: 1, tasks: [{ id: 'old-1', target: { type: 'session', id: 's1', title: '代码会话' }, text: '老任务', spec: { kind: 'daily', time: '10:30' }, enabled: true, createdAt: local(2026, 11, 1), nextRunAt: local(2026, 12, 1, 10, 30), lastResult: null, pending: null, runs: 7, missedTotal: 2 }] };
  const h = harness(t, { table: JSON.stringify(old) });
  const [task] = h.svc.list();
  assert.equal(task.frequency, '每天 10:30');
  assert.equal(task.runs, 7);
  h.clock = local(2026, 12, 1, 10, 31);
  await h.flush();
  assert.equal(h.sent.length, 1);
  const saved = JSON.parse(fs.readFileSync(h.file, 'utf8')).tasks[0];
  assert.deepEqual(saved.spec, { kind: 'daily', time: '10:30' }, '没编辑过的老任务 spec 一个字不变');
  assert.equal(saved.runs, 8);
  assert.equal(saved.nextRunAt, local(2026, 12, 2, 10, 30));
});

test('编辑：改文字和时刻，保留已发次数、错过次数；多个时刻到点都发；重启后仍在', async t => {
  const h = harness(t);
  const created = h.svc.create({ target: { type: 'session', id: 's1' }, text: '写日报', spec: { kind: 'daily', time: '11:00' } });
  h.clock = local(2026, 12, 1, 11, 1); await h.flush();
  assert.equal(h.sent.length, 1);
  const edited = h.svc.update(created.id, { text: '写日报并提交', spec: { kind: 'daily', times: ['09:00', '14:00', '17:30'] } });
  assert.equal(edited.text, '写日报并提交');
  assert.equal(edited.frequency, '每天 09:00、14:00、17:30');
  assert.equal(edited.runs, 1, '已发次数保留');
  assert.equal(edited.nextRunAt, local(2026, 12, 1, 14, 0));
  h.clock = local(2026, 12, 1, 14, 1); await h.flush();
  h.clock = local(2026, 12, 1, 17, 31); await h.flush();
  assert.deepEqual(h.sent.slice(1).map(s => s.text), ['写日报并提交', '写日报并提交']);
  // 重启（新服务实例读同一文件）
  const again = h.make().list()[0];
  assert.deepEqual(again.spec.times, ['09:00', '14:00', '17:30']);
  assert.equal(again.spec.time, '09:00', '旧版本降级读 time 仍能按第一个时刻跑');
  assert.equal(again.runs, 3);
  assert.equal(again.nextRunAt, local(2026, 12, 2, 9, 0));
});

test('编辑失败不留下改了一半的任务：时间已过时文字也不变', t => {
  const h = harness(t);
  const created = h.svc.create({ target: { type: 'session', id: 's1' }, text: '原文', spec: { kind: 'once', date: '2026-12-01', time: '12:00' } });
  assert.throws(() => h.svc.update(created.id, { text: '新文', spec: { kind: 'once', date: '2026-12-01', time: '09:00' } }), /过去/);
  const t1 = h.svc.list()[0];
  assert.equal(t1.text, '原文');
  assert.equal(t1.nextRunAt, local(2026, 12, 1, 12, 0));
  assert.throws(() => h.svc.update(created.id, { text: '  ' }), /请写要发送的指令/);
  assert.equal(h.svc.list()[0].text, '原文');
});

test('编辑：只改文字不挪「每隔 N 小时」的起点；暂停中的任务编辑后仍暂停', t => {
  const h = harness(t);
  const c = h.svc.create({ target: { type: 'session', id: 's1' }, text: '巡检', spec: { kind: 'interval', everyHours: 3 } });
  const startAt = c.spec.startAt;
  h.clock += 2 * HOUR;
  const e = h.svc.update(c.id, { text: '巡检并汇报' });
  assert.equal(e.spec.startAt, startAt);
  assert.equal(e.nextRunAt, startAt);
  h.svc.update(c.id, { enabled: false });
  const p = h.svc.update(c.id, { spec: { kind: 'daily', times: ['08:00', '20:00'] } });
  assert.equal(p.enabled, false);
  assert.equal(p.nextRunText, '已暂停');
});

test('已跑完的一次性任务：改到以后的时间并启用，重新排上', async t => {
  const h = harness(t);
  const c = h.svc.create({ target: { type: 'session', id: 's1' }, text: '提醒', spec: { kind: 'once', date: '2026-12-01', time: '10:30' } });
  h.clock = local(2026, 12, 1, 10, 31); await h.flush();
  assert.equal(h.svc.list()[0].done, true);
  const e = h.svc.update(c.id, { spec: { kind: 'once', date: '2026-12-02', time: '08:00' }, enabled: true });
  assert.equal(e.done, false);
  assert.equal(e.enabled, true);
  assert.equal(e.nextRunAt, local(2026, 12, 2, 8, 0));
  assert.equal(e.runs, 1);
  h.clock += 10 * MIN; // 仍在原状态
});

// —— 审查 r1（两家都报）：排队等空闲时改期，旧的那次不能再发 ——
test('P0 回归：一次性任务到点时会话正忙在排队，改到晚上后，会话空闲不提前发，到新时间只发 1 次', async t => {
  const h = harness(t, { start: local(2026, 12, 1, 8, 50) });
  const c = h.svc.create({ target: { type: 'session', id: 's1' }, text: '汇总日报', spec: { kind: 'once', date: '2026-12-01', time: '09:00' } });
  h.busy = true; h.clock = local(2026, 12, 1, 9, 0, 5); await h.flush();
  assert.ok(h.svc.list()[0].pending, '会话忙：排队等空闲');
  h.clock = local(2026, 12, 1, 9, 2);
  h.svc.update(c.id, { text: '提交日报', spec: { kind: 'once', date: '2026-12-01', time: '18:00' } });
  assert.equal(h.svc.list()[0].pending, null, '改期后旧的那次作废');
  h.busy = false; h.clock = local(2026, 12, 1, 9, 5); await h.flush();
  assert.equal(h.sent.length, 0, '会话空闲时不提前发');
  h.clock = local(2026, 12, 1, 18, 0, 30); await h.flush();
  assert.deepEqual(h.sent.map(s => s.text), ['提交日报'], '新时间只发 1 次');
  h.clock = local(2026, 12, 2, 9, 0); await h.flush();
  assert.equal(h.sent.length, 1);
});

test('P0 回归：只改文字不动排队中的那次（照常发新文字）', async t => {
  const h = harness(t, { start: local(2026, 12, 1, 8, 50) });
  const c = h.svc.create({ target: { type: 'session', id: 's1' }, text: '旧文字', spec: { kind: 'daily', time: '09:00' } });
  h.busy = true; h.clock = local(2026, 12, 1, 9, 0, 5); await h.flush();
  h.svc.update(c.id, { text: '新文字' });
  assert.ok(h.svc.list()[0].pending);
  h.busy = false; h.clock = local(2026, 12, 1, 9, 3); await h.flush();
  assert.deepEqual(h.sent.map(s => s.text), ['新文字']);
});

test('P1 回归：一天三个时刻，Hub 上午关着、12:01 打开：09:00 记错过，12:00 照常发', async t => {
  const h = harness(t, { start: local(2026, 12, 1, 8, 0) });
  h.svc.create({ target: { type: 'session', id: 's1' }, text: '巡检', spec: { kind: 'daily', times: ['09:00', '12:00', '18:00'] } });
  h.clock = local(2026, 12, 1, 12, 1); await h.flush();
  const x = h.svc.list()[0];
  assert.equal(x.missedTotal, 1, '只有 09:00 算错过');
  assert.equal(h.sent.length, 1, '12:00 还在 10 分钟宽限内，照常发');
  assert.equal(x.nextRunAt, local(2026, 12, 1, 18, 0));
});

test('P1 回归：时刻框没填完（空值）报错，不悄悄少一个时刻', () => {
  assert.throws(() => sp.normalizeSpec({ kind: 'daily', time: '09:00', times: ['09:00', ''] }), /24 小时制/);
});

// —— 核对 r2：改期只作废新计划里已没有的那次 ——
test('P0 回归（r2）：每天 09:00 到点排队中，编辑成 09:00 + 18:00，会话空闲后 09:00 照发、18:00 再发', async t => {
  const h = harness(t, { start: local(2026, 12, 1, 8, 50) });
  const c = h.svc.create({ target: { type: 'session', id: 's1' }, text: '日报', spec: { kind: 'daily', time: '09:00' } });
  h.busy = true; h.clock = local(2026, 12, 1, 9, 0); await h.flush();
  h.clock = local(2026, 12, 1, 9, 2);
  h.svc.update(c.id, { spec: { kind: 'daily', times: ['09:00', '18:00'] } });
  assert.ok(h.svc.list()[0].pending, '新计划仍有 09:00：排队的那次保留');
  h.busy = false; h.clock = local(2026, 12, 1, 9, 5); await h.flush();
  assert.equal(h.sent.length, 1, '09:00 那次照发');
  h.clock = local(2026, 12, 1, 18, 0, 30); await h.flush();
  assert.equal(h.sent.length, 2, '18:00 再发');
});

test('P0 回归（r2）：每天 09:00 排队中改成每天 14:00，09:00 那次作废', async t => {
  const h = harness(t, { start: local(2026, 12, 1, 8, 50) });
  const c = h.svc.create({ target: { type: 'session', id: 's1' }, text: '日报', spec: { kind: 'daily', time: '09:00' } });
  h.busy = true; h.clock = local(2026, 12, 1, 9, 0); await h.flush();
  h.svc.update(c.id, { spec: { kind: 'daily', time: '14:00' } });
  assert.equal(h.svc.list()[0].pending, null);
  h.busy = false; h.clock = local(2026, 12, 1, 9, 5); await h.flush();
  assert.equal(h.sent.length, 0);
});
