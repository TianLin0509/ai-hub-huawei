'use strict';
// 会议按天统计（Issue #2223 第 1 期）：按天聚合、跨零点拆分、日程与录制去重、空数据。
const test = require('node:test');
const assert = require('node:assert');
const D = require('../core/company-assistant/data');
const { computeStats, meetingStats } = require('../core/company-assistant/meeting-stats');

const MIN = 60000;
const at = (day, hm) => D.zonedAt(day, hm + ':00');
const rec = (id, day, hm, minutes, extra = {}) => ({ id, title: '周例会', startedAt: at(day, hm), state: 'ended', durationMs: minutes * MIN, ...extra });
const cal = (id, day, hm, minutes, subject = '项目评审') => ({ sourceId: 'cal:' + id, id, subject, start: at(day, hm), end: at(day, hm) + minutes * MIN });
const NOW = at('2026-12-10', '20:00');

test('按天聚合：场次、总时长、按小时分布', () => {
  const s = computeStats({
    recordings: [rec('a', '2026-12-10', '09:00', 30), rec('b', '2026-12-10', '14:30', 60), rec('c', '2026-12-08', '10:00', 45)],
    endDay: '2026-12-10', days: 7, now: NOW,
  });
  assert.strictEqual(s.days.length, 7);
  assert.strictEqual(s.days[6].day, '2026-12-10');
  const d10 = s.days[6], d08 = s.days[4];
  assert.strictEqual(d10.count, 2); assert.strictEqual(d10.totalMinutes, 90);
  assert.strictEqual(d08.count, 1); assert.strictEqual(d08.totalMinutes, 45);
  assert.strictEqual(d10.hours[9], 30); assert.strictEqual(d10.hours[14], 30); assert.strictEqual(d10.hours[15], 30);
  assert.strictEqual(s.count, 3); assert.strictEqual(s.totalMinutes, 135); assert.strictEqual(s.empty, false);
});

test('跨零点：按天切开，两天各算一场、各算各的分钟', () => {
  const s = computeStats({ recordings: [rec('n', '2026-12-08', '23:30', 90)], endDay: '2026-12-10', days: 3, now: NOW });
  const [d8, d9] = s.days;
  assert.strictEqual(d8.count, 1); assert.strictEqual(d8.totalMinutes, 30); assert.strictEqual(d8.hours[23], 30);
  assert.strictEqual(d9.count, 1); assert.strictEqual(d9.totalMinutes, 60); assert.strictEqual(d9.hours[0], 60);
  assert.ok(d8.meetings[0].toNextDay); assert.ok(d9.meetings[0].fromPrevDay);
});

test('日程与录制去重：同一时段算一场，时长用录制，来源两边都标', () => {
  const snap = { meetings: [{ ...cal('m1', '2026-12-10', '10:00', 60), sourceId: 'meeting:m1' }], calendar: [cal('c1', '2026-12-10', '10:00', 60)] };
  const s = computeStats({ recordings: [rec('r1', '2026-12-10', '10:05', 50, { title: '未命名会议' })], snapshots: [snap, snap], endDay: '2026-12-10', days: 1, now: NOW });
  const d = s.days[0];
  assert.strictEqual(d.count, 1, 'WeLink 会议 + 日历 + 录制是同一场');
  assert.strictEqual(d.totalMinutes, 50);
  assert.deepStrictEqual(d.meetings[0].sources, ['record', 'meeting', 'calendar']);
  assert.strictEqual(d.meetings[0].title, '项目评审', '录制没名字时用日程主题');
});

test('日程与录制只沾一点边：不合并，分别计', () => {
  const snap = { calendar: [cal('c2', '2026-12-10', '10:00', 60, '架构讨论')] };
  const s = computeStats({ recordings: [rec('r2', '2026-12-10', '10:50', 60)], snapshots: [snap], endDay: '2026-12-10', days: 1, now: NOW });
  assert.strictEqual(s.days[0].count, 2);
  assert.strictEqual(s.days[0].totalMinutes, 120);
});

test('只有日程：取消、全天、还没开始的不计；还没开始的单独报个数', () => {
  const day = '2026-12-10';
  const snap = { calendar: [cal('ok', day, '09:00', 30, '晨会'), { ...cal('x', day, '11:00', 30, '已取消的会'), cancelled: true }, { ...cal('all', day, '00:00', 1440, '年假'), allDay: true }, cal('later', day, '21:00', 60, '晚间同步')] };
  const s = computeStats({ snapshots: [snap], endDay: day, days: 1, now: NOW });
  assert.strictEqual(s.days[0].count, 1); assert.strictEqual(s.days[0].totalMinutes, 30);
  assert.deepStrictEqual(s.days[0].meetings[0].sources, ['calendar']);
  assert.strictEqual(s.upcomingToday, 1);
});

test('空数据：每天 0 场，empty 为真；坏数据不抛', () => {
  const s = computeStats({ recordings: [null, { id: 'z', startedAt: 'x' }, rec('short', '2026-12-10', '09:00', 0)], snapshots: [null, { calendar: 'bad' }], endDay: '2026-12-10', days: 7, now: NOW });
  assert.strictEqual(s.empty, true); assert.strictEqual(s.count, 0);
  assert.ok(s.days.every(d => d.count === 0 && d.hours.every(h => h === 0)));
});

test('取数：只有 snapshot() 的旧接口照常可用（外扩一天），读不到的天如实列出', async () => {
  const asked = [];
  const manager = {
    now: () => NOW,
    list: () => [rec('a', '2026-12-10', '09:00', 30)],
    a: { snapshot: day => { asked.push(day); if (day === '2026-12-09') throw new Error('坏文件'); return day === '2026-12-10' ? { calendar: [cal('c', '2026-12-10', '15:00', 30)] } : null; } },
  };
  const s = await meetingStats(manager, { endDay: '2026-12-10', days: 2 });
  assert.deepStrictEqual(asked, ['2026-12-08', '2026-12-09', '2026-12-10']);
  assert.strictEqual(s.days[1].count, 2);
  assert.deepStrictEqual(s.agendaMissingDays, []);
  assert.deepStrictEqual(s.agendaCorruptDays, ['2026-12-09'], '读的时候出错算读不了，不当成没有日程');
});

// ---- 复审返工（P1-1 读盘、P1-2 改期/取消、P1-3 翻周、P2-1） ----
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { agendaItems } = require('../core/company-assistant/meeting-stats');
const { rangeTarget } = require('../renderer/company-meeting-stats');

function rawDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-stats-raw-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const listing = dir => fs.readdirSync(dir).map(f => [f, fs.statSync(path.join(dir, f)).mtimeMs, fs.statSync(path.join(dir, f)).size].join('|')).sort();

test('P1-1 读盘：异步只读 raw 文件、不调 snapshot()、不写任何文件；缺失与损坏/超限分开报', async () => {
  const dir = rawDir({
    'raw-2026-12-10.json': JSON.stringify({ calendar: [cal('c', '2026-12-10', '15:00', 30)], messages: { x: [{ text: '很长的消息' }] } }),
    'raw-2026-12-09.json': '{坏文件',
    'raw-2026-12-08.json': JSON.stringify({ calendar: [cal('big', '2026-12-08', '10:00', 30)], pad: 'x'.repeat(4096) }),
  });
  const before = listing(dir);
  let snapshotCalls = 0;
  const manager = { now: () => NOW, list: () => [], a: { file: name => path.join(dir, name), settings: () => ({}), snapshot: () => { snapshotCalls++; return null; } } };
  const pending = meetingStats(manager, { endDay: '2026-12-10', days: 3, maxBytes: 2048 });
  assert.ok(pending && typeof pending.then === 'function', '统计取数应是异步的，不阻塞主进程');
  const s = await pending;
  assert.strictEqual(snapshotCalls, 0, '不走 service.snapshot()（会同步读整包并可能回写）');
  assert.strictEqual(s.days[2].count, 1);
  assert.deepStrictEqual(s.agendaCorruptDays, ['2026-12-08', '2026-12-09'], '损坏与超限的天单独列出');
  assert.deepStrictEqual(s.agendaMissingDays, [], '窗口外扩的那天（12-07）没有文件不算缺失');
  assert.deepStrictEqual(listing(dir), before, '统计全程不写文件');
});

test('P1-1 读盘：关掉「收集会议」时不读日程，只统计录制', async () => {
  const dir = rawDir({ 'raw-2026-12-10.json': JSON.stringify({ calendar: [cal('c', '2026-12-10', '15:00', 30)] }) });
  const manager = { now: () => NOW, list: () => [rec('a', '2026-12-10', '09:00', 30)], a: { file: name => path.join(dir, name), settings: () => ({ collectMeetings: false }) } };
  const s = await meetingStats(manager, { endDay: '2026-12-10', days: 1 });
  assert.strictEqual(s.days[0].count, 1);
  assert.strictEqual(s.agendaOff, true);
});

test('P1-2 改期：较新的快照覆盖较旧的，按新时间计', () => {
  const old = { meetings: [{ sourceId: 'meeting:100', id: '100', subject: '方案讨论', start: at('2026-12-10', '10:00'), end: at('2026-12-10', '11:00') }] };
  const moved = { meetings: [{ sourceId: 'meeting:100', id: '100', subject: '方案讨论', start: at('2026-12-10', '14:00'), end: at('2026-12-10', '15:00') }] };
  const rows = agendaItems([old, moved]);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].start, at('2026-12-10', '14:00'));
});

test('P1-2 取消：旧快照正常、新快照取消（标记或标题），不计入', () => {
  const base = { sourceId: 'meeting:200', id: '200', subject: '方案讨论', start: at('2026-12-10', '10:00'), end: at('2026-12-10', '11:00') };
  assert.strictEqual(agendaItems([{ meetings: [base] }, { meetings: [{ ...base, cancelled: true }] }]).length, 0);
  assert.strictEqual(agendaItems([{ meetings: [base] }, { meetings: [{ ...base, subject: '已取消：方案讨论' }] }]).length, 0);
  const s = computeStats({ snapshots: [{ meetings: [base] }, { meetings: [{ ...base, cancelled: true }] }], endDay: '2026-12-10', days: 1, now: NOW });
  assert.strictEqual(s.count, 0);
});

test('P2-1 窗口不含今天：不报「今天还有 N 场日程」', () => {
  const snap = { calendar: [cal('later', '2026-12-10', '21:00', 60, '晚间同步')] };
  assert.strictEqual(computeStats({ snapshots: [snap], endDay: '2026-12-10', days: 1, now: NOW }).upcomingToday, 1);
  assert.strictEqual(computeStats({ snapshots: [snap], endDay: '2026-12-08', days: 1, now: NOW }).upcomingToday, 0);
});

test('P1-3 翻周：还没算出过（endDay 空）不翻；后 7 天不超过今天', () => {
  assert.strictEqual(rangeTarget('prev', '', '2026-12-13'), null);
  assert.strictEqual(rangeTarget('next', '', '2026-12-13'), null);
  assert.strictEqual(rangeTarget('prev', '2026-12-13', '2026-12-13'), '2026-12-06');
  assert.strictEqual(rangeTarget('next', '2026-12-10', '2026-12-13'), '2026-12-13');
  assert.strictEqual(rangeTarget('next', '2026-12-01', '2026-12-13'), '2026-12-08');
  assert.strictEqual(rangeTarget('next', '2026-12-13', '2026-12-13'), null, '已经到今天就不再往后');
});
