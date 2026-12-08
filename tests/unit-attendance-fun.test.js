'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc.js');
const F = require('../core/attendance-fun.js');

const rec = (d, a, b) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智', lateClockTag: '智' });
// 2026-11（11-28 为月末周六）与 2026-10 的几天。
const RAW = [
  rec('2026-10-27', '09:00', '18:30'), rec('2026-10-28', '09:00', '19:00'),
  rec('2026-11-02', '08:20', '19:10'), rec('2026-11-03', '08:50', '22:40'), rec('2026-11-04', '09:10', '20:00'),
  rec('2026-11-05', '08:40', '21:30'), rec('2026-11-06', '09:00', '19:00'), rec('2026-11-07', '10:00', '15:00'),
  rec('2026-11-09', '08:55', '20:30'), rec('2026-11-10', '08:30', '23:30'), rec('2026-11-11', '09:00', '09:00'),
  rec('2026-11-12', '09:00', '19:20'), rec('2026-11-30', '09:00', '18:00'),
];
const opts = {};
const days = A.buildDays(RAW, opts);

test('月度之最：最早到、最晚走、最长一天，今天不计入', () => {
  const h = F.monthHighlights(days, '2026-11', '2026-11-30', opts);
  assert.deepEqual(h.earliest, { date: '2026-11-02', arrive: 500 });
  assert.deepEqual(h.latest, { date: '2026-11-10', leave: 23 * 60 + 30 });
  assert.equal(h.longest.date, '2026-11-10');
  assert.equal(h.longest.span, 15 * 60);
  // 11-30 是 todayKey，不计入：11 月有 11-02..11-12 共 10 条
  assert.equal(h.totalSpan, days.filter((x) => x.date >= '2026-11-01' && x.date < '2026-11-30').reduce((a, x) => a + x.span, 0));
  assert.ok(h.tag && h.tag.title && h.tag.desc);
  assert.doesNotMatch(h.tag.title + h.tag.desc, /卷/);
});

test('准点 streak：22 点后走打断，缺卡日跳过，周末不计', () => {
  const h = F.monthHighlights(days, '2026-11', '2026-12-01', opts);
  // 11-04,05,06,09 连续 4 个工作日 22 点前（11-07 周六不计），11-10 打断；11-11 缺卡跳过；11-12、11-30 再 2 天
  assert.equal(h.onTimeStreak, 4);
});

test('周几最拼：至少 2 天才算', () => {
  const h = F.monthHighlights(days, '2026-11', '2026-12-01', opts);
  assert.equal(h.busiestWeekday.name, '周二'); // 11-03 22:40、11-10 23:30
  assert.equal(h.busiestWeekday.avgLeave, Math.round((22 * 60 + 40 + 23 * 60 + 30) / 2));
});

test('下班时间分布：整点分桶、连续不缺桶', () => {
  const h = F.monthHighlights(days, '2026-11', '2026-12-01', opts);
  const hours = h.leaveHistogram.map((b) => b.hour);
  assert.equal(hours[0], 18);
  assert.equal(hours[hours.length - 1], 23);
  assert.equal(hours.length, 6);
  assert.equal(h.leaveHistogram.reduce((a, b) => a + b.count, 0), 9); // 工作日有两次打卡的 9 天（11-11 缺卡不算）
});

test('比上月：给出本月、上月净加班和差值；上月没数据时 null', () => {
  const h = F.monthHighlights(days, '2026-11', '2026-12-01', opts);
  assert.ok(h.vsLastMonth);
  assert.equal(h.vsLastMonth.diff, h.vsLastMonth.net - h.vsLastMonth.lastNet);
  const o = F.monthHighlights(days, '2026-10', '2026-12-01', opts);
  assert.equal(o.vsLastMonth, null);
});

test('空月份：各字段给 null，不抛错', () => {
  const h = F.monthHighlights(days, '2026-05', '2026-12-01', opts);
  assert.equal(h.earliest, null); assert.equal(h.latest, null); assert.equal(h.longest, null);
  assert.equal(h.onTimeStreak, null); assert.equal(h.busiestWeekday, null); assert.equal(h.totalSpan, null);
  assert.equal(h.vsLastMonth, null); assert.deepEqual(h.leaveHistogram, []); assert.equal(h.tag, null);
});

test('年度之最与年度对比', () => {
  const y = F.yearHighlights(days, 2026, '2026-12-01', opts);
  assert.equal(y.year, 2026);
  assert.equal(y.latest.date, '2026-11-10');
  assert.equal(y.vsLastMonth, null);
  assert.equal(y.vsLastYear, null);
});

test('年度热力图：覆盖全年每一天，按净加班分档', () => {
  const hm = F.yearHeatmap(days, 2026, { todayKey: '2026-11-30' });
  assert.equal(hm.length, 365);
  assert.equal(hm[0].date, '2026-01-01');
  assert.equal(hm[364].date, '2026-12-31');
  const by = Object.fromEntries(hm.map((c) => [c.date, c]));
  assert.equal(by['2026-06-01'].level, 0);
  assert.equal(by['2026-06-01'].net, null);
  assert.equal(by['2026-11-10'].level, 4); // 23:30 走，加班远超 4 小时
  assert.ok(by['2026-11-11'].level >= 1); // 缺卡也算到过
  assert.equal(by['2026-11-28'].kind, 'lastSaturday');
  assert.equal(by['2026-11-30'].today, true);
  assert.equal(by['2026-12-01'].future, true);
  for (const c of hm) assert.ok(c.level >= 0 && c.level <= 4);
  assert.equal(F.levelOf(-30), 1); assert.equal(F.levelOf(60), 2); assert.equal(F.levelOf(150), 3); assert.equal(F.levelOf(240), 4);
});

test('趣味标签：夜行侠、早鸟、周X战神、稳如时钟按数据挑', () => {
  const mk = (list) => A.buildDays(list.map(([d, a, b]) => rec(d, a, b)));
  const owl = F.monthHighlights(mk([['2026-11-02', '09:00', '22:30'], ['2026-11-03', '09:00', '22:10'], ['2026-11-04', '09:00', '19:00']]), '2026-11', '2026-12-01');
  assert.equal(owl.tag.key, 'night-owl');
  const bird = F.monthHighlights(mk([['2026-11-02', '08:00', '18:00'], ['2026-11-03', '08:10', '18:30'], ['2026-11-04', '08:20', '19:00']]), '2026-11', '2026-12-01');
  assert.equal(bird.tag.key, 'early-bird');
  const wed = F.monthHighlights(mk([['2026-11-02', '09:00', '18:30'], ['2026-11-04', '09:00', '21:30'], ['2026-11-11', '09:00', '21:40'], ['2026-11-03', '09:00', '18:30'], ['2026-11-09', '09:00', '18:40'], ['2026-11-10', '09:00', '18:35']]), '2026-11', '2026-12-01');
  assert.equal(wed.tag.title, '周三战神');
  const clock = F.monthHighlights(mk([['2026-11-02', '09:00', '19:00'], ['2026-11-03', '09:00', '19:05'], ['2026-11-04', '09:00', '19:10'], ['2026-11-05', '09:00', '18:55'], ['2026-11-06', '09:00', '19:00']]), '2026-11', '2026-12-01');
  assert.equal(clock.tag.key, 'clockwork');
  for (const t of F.TAGS) assert.doesNotMatch(t.title, /卷/);
});

test('比上月按同期：本月统计到第 N 天，上月只取 1–N 号', () => {
  const mk = (list) => A.buildDays(list.map(([d, a, b]) => rec(d, a, b)));
  const ds = mk([
    ['2026-11-02', '09:00', '20:00'], ['2026-11-03', '09:00', '20:00'], ['2026-11-20', '09:00', '23:00'], ['2026-11-25', '09:00', '23:00'],
    ['2026-12-01', '09:00', '19:00'], ['2026-12-02', '09:00', '19:00'], ['2026-12-03', '09:00', '19:00'],
  ]);
  const h = F.monthHighlights(ds, '2026-12', '2026-12-04');
  assert.equal(h.vsLastMonth.basis, 'same-period');
  assert.equal(h.vsLastMonth.days, 3);
  const nov3 = A.summarize(ds.filter((x) => x.date >= '2026-11-01' && x.date <= '2026-11-03'));
  assert.equal(h.vsLastMonth.lastNet, nov3.net);
  assert.equal(h.vsLastMonth.lastSpan, nov3.span);
  // 往月按整月比
  const full = F.monthHighlights(ds, '2026-12', '2027-01-05');
  assert.equal(full.vsLastMonth.days, 31);
  assert.equal(full.vsLastMonth.lastNet, A.summarize(ds.filter((x) => x.date.startsWith('2026-11'))).net);
  // 当月 1 号：还没有统计日，不比
  assert.equal(F.monthHighlights(ds, '2026-12', '2026-12-01').vsLastMonth, null);
});

test('年度对比按同期：去年只取到同一个月日', () => {
  const mk = (list) => A.buildDays(list.map(([d, a, b]) => rec(d, a, b)));
  const ds = mk([['2025-03-02', '09:00', '20:00'], ['2025-11-03', '09:00', '23:00'], ['2026-03-02', '09:00', '19:00']]);
  const y = F.yearHighlights(ds, 2026, '2026-06-01');
  assert.equal(y.vsLastYear.basis, 'same-period');
  assert.equal(y.vsLastYear.lastNet, A.summarize(ds.filter((x) => x.date === '2025-03-02')).net);
  assert.equal(y.vsLastYear.days, 151);
});
