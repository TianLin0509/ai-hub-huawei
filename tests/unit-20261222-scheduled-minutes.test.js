'use strict';
// 定时发送「每隔 N 分钟」（core/scheduled-prompts.js，#2850：用户要每 30 分钟查一次）。
// 口径（2026-12-22）：最短 5 分钟；这条任务上一次还没跑完就跳过、不叠加；会话在忙别的照旧排队合并成一次；电脑睡眠醒来只补一次；Hub 没开着错过的仍不补发。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const sp = require('../core/scheduled-prompts');
const MIN = 60000, START = new Date(2026, 11, 1, 10, 0).getTime(), TICK = 10000;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-min-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = { clock: START, busy: false, open: true, sent: [], groups: [], notices: [], dir };
  const deps = { sessionInfo: () => ({ open: h.open, busy: h.busy, title: '巡检会话', finishedAt: h.finishedAt || 0 }), resumeSession: async () => { h.open = true; },
    sendPrompt: async () => { if (h.fail) return { ok: false, error: '没发进去' }; h.sent.push((h.clock - START) / MIN); if (h.autoBusy) h.busy = true; return { ok: true }; },
    meetingInfo: () => ({ busy: false, title: '周报群' }), sendMeeting: () => new Promise(r => { h.groups.push((h.clock - START) / MIN); h.groupDone = () => r({ status: 'completed' }); }), onNotice: n => h.notices.push(n) };
  h.make = () => { h.svc = sp.createScheduledPromptsService({ dataDir: dir, deps, now: () => h.clock, tickMs: 0, logger: { warn() {} } }); };
  h.make();
  h.tick = async () => { await h.svc.tick(); for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r)); };
  h.run = async min => { const end = h.clock + min * MIN; while (h.clock < end) { h.clock += TICK; await h.tick(); } }; // 和正式一样每 10 秒巡检
  h.add = (everyMinutes, type = 'session') => h.svc.create({ target: { type, id: 'x' }, text: '查一次', spec: { kind: 'minutes', everyMinutes } });
  h.row = () => h.svc.list()[0];
  return h;
}

test('每 30 分钟：按时发、不漂移；最短 5 分钟、只收整数', async t => {
  const h = setup(t), row = h.add(30); assert.equal(row.frequency, '每隔 30 分钟'); assert.equal(row.nextRunText, '今天 10:30');
  await h.run(121); assert.deepEqual(h.sent, [30, 60, 90, 120]);
  for (const bad of [4, 0, 7.5, 1441, 'x', undefined]) assert.throws(() => sp.normalizeSpec({ kind: 'minutes', everyMinutes: bad }, START), /5 到 1440/);
  assert.equal(sp.normalizeSpec({ kind: 'minutes', everyMinutes: 5 }, START).everyMinutes, 5);
});

test('上一次还没跑完：跳过这次，不叠加也不排队；跑完后按原来的节奏继续', async t => {
  const h = setup(t); h.add(5); h.autoBusy = true;
  await h.run(17); assert.deepEqual(h.sent, [5]); assert.equal(h.row().skippedTotal, 2); assert.equal(h.row().lastResult.status, 'skipped'); assert.equal(h.row().pending, null);
  h.busy = false; h.autoBusy = false; await h.run(2); assert.deepEqual(h.sent, [5], '跑完那一刻不补发跳过的'); await h.run(2); assert.deepEqual(h.sent, [5, 20]);
});

test('会话在忙别的：照旧排队，空闲后只发一次', async t => {
  const h = setup(t); h.add(5); h.busy = true; await h.run(16); assert.deepEqual(h.sent, []); assert.equal(h.row().lastResult.status, 'waiting'); assert.equal(h.row().mergedTotal, 2); assert.equal(h.row().skippedTotal, undefined);
  h.busy = false; await h.run(1); assert.equal(h.sent.length, 1);
  // 上一次已跑完、之后本人又在用这个会话：算忙别的，排队而不是跳过
  await h.run(1); h.busy = true; await h.run(3); assert.equal(h.row().skippedTotal, undefined); h.busy = false; await h.run(1); assert.equal(h.sent.length, 2);
});

test('答完后本人马上追问、巡检没赶上空闲：下次到点排队，不误跳过', async t => {
  const h = setup(t); h.add(5); h.autoBusy = true; await h.run(5); assert.equal(h.sent.length, 1); await h.run(1); h.finishedAt = h.clock - 5000; h.autoBusy = false; // 一直显示忙
  await h.run(5); assert.equal(h.row().skippedTotal, undefined); assert.equal(h.row().lastResult.status, 'waiting'); h.busy = false; await h.run(1); assert.equal(h.sent.length, 2);
});

test('每小时的任务回答途中改成每 5 分钟：同一次还没答完就跳过', async t => {
  const h = setup(t), row = h.svc.create({ target: { type: 'session', id: 'x' }, text: 'a', spec: { kind: 'interval', everyHours: 1 } }); h.autoBusy = true; await h.run(61); assert.equal(h.sent.length, 1);
  h.svc.update(row.id, { spec: { kind: 'minutes', everyMinutes: 5 } }); await h.run(6); assert.equal(h.row().skippedTotal, 1); assert.equal(h.row().pending, null);
});

test('已经在排队时电脑睡了 48 小时：醒来空闲后仍补一次', async t => {
  const h = setup(t); h.add(30); h.busy = true; await h.run(31); assert.ok(h.row().pending); h.clock += 48 * 60 * MIN; await h.tick(); h.busy = false; await h.run(1); assert.equal(h.sent.length, 1); assert.equal(h.notices.length, 0);
});

test('群聊一轮还没答完：跳过；答完后照常', async t => {
  const h = setup(t); h.add(5, 'meeting'); await h.run(16); assert.deepEqual(h.groups, [5]); assert.equal(h.row().skippedTotal, 2); assert.equal(h.row().pending, null);
  h.groupDone(); await h.run(5); assert.deepEqual(h.groups, [5, 20]);
});

test('电脑睡眠 3 小时醒来：只补一次，之后回到原来的节奏；Hub 关了再开：不补发', async t => {
  for (const every of [30, 5]) {
    const h = setup(t); h.add(every); await h.run(1); h.clock = START + 200 * MIN; await h.tick(); await h.tick();
    assert.equal(h.sent.length, 1, `每 ${every} 分钟：只补一次`); assert.equal(h.row().missedTotal, 200 / every - (200 % every) / every - 1); assert.equal(h.notices.length, 0, '补上了，不弹提示');
    await h.run(every); assert.equal(h.sent.length, 2);
  }
  const h = setup(t); h.add(30); await h.run(1); h.clock = START + 200 * MIN; h.make(); await h.tick(); assert.deepEqual(h.sent, []); assert.match(h.row().lastResult.message, /没开着，错过 6 次/); assert.equal(h.notices.length, 1);
  await h.run(11); assert.deepEqual(h.sent, [210]);
});

test('没发出去照常重试；存盘后重开仍是分钟任务；原来的「每隔 N 小时」仍排队合并、不跳过', async t => {
  const h = setup(t); h.add(5); h.fail = true; await h.run(5); assert.equal(h.row().lastResult.status, 'retrying'); h.fail = false; await h.run(1); assert.equal(h.sent.length, 1); assert.equal(h.row().skippedTotal, undefined);
  h.make(); assert.equal(h.row().frequency, '每隔 5 分钟');
  const k = setup(t); k.svc.create({ target: { type: 'session', id: 'x' }, text: 'a', spec: { kind: 'interval', everyHours: 1 } }); k.autoBusy = true; await k.run(121); assert.equal(k.sent.length, 1); assert.equal(k.row().lastResult.status, 'waiting'); assert.equal(k.row().skippedTotal, undefined);
});
