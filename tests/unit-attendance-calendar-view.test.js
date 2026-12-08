'use strict';
// 考勤日历页、年度热力图兜底与导出 CSV 的纯函数（renderer/attendance-calendar-view.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc');
const C = require('../renderer/attendance-calendar-view');
const F = require('../core/attendance-fun');

const rec = (date, first, last, tag = '智') => ({ attendanceDate: date, clockInDate: date, earlyClockInTime: first, lateClockInTime: last, earlyClockTag: tag, lateClockTag: tag });

test('addMonths 跨年', () => {
  assert.equal(C.addMonths('2026-12', 1), '2027-01');
  assert.equal(C.addMonths('2026-01', -1), '2025-12');
  assert.equal(C.addMonths('2026-03', 0), '2026-03');
});

test('netLevel 分 0–4 级，负数和缺值都是 0', () => {
  assert.deepEqual([-30, 0, null, 1, 59, 60, 119, 120, 179, 180, 600].map(C.netLevel), [0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
});

test('calLevel 日历只分 4 档：≤0、<1.5h、<3h、≥3h', () => {
  assert.deepEqual([-5, 0, null, 1, 89, 90, 179, 180, 500].map(C.calLevel), [0, 0, 0, 1, 1, 2, 2, 3, 3]);
});

test('formMarks 请假→假、公干/出差→差，去重', () => {
  assert.deepEqual(C.formMarks(['年假 · 整天', '外出公干', '事假']), ['假', '差']);
  assert.deepEqual(C.formMarks(['加班单']), ['单']);
  assert.deepEqual(C.formMarks(undefined), []);
});

test('monthGrid：周一开头、整周补齐，2026-12 是 5 行，1 号落在周二', () => {
  const g = C.monthGrid('2026-12', [], {}, '2026-12-09');
  assert.equal(g.length, 5);
  assert.ok(g.every(w => w.length === 7));
  assert.equal(g[0][0].date, '2026-11-30');
  assert.equal(g[0][0].inMonth, false);
  assert.equal(g[0][1].date, '2026-12-01');
  assert.equal(g[4][6].date, '2027-01-03');
  const today = g.flat().find(x => x.today);
  assert.equal(today.date, '2026-12-09');
  assert.equal(today.future, true);
});

test('monthGrid：6 行的月份（2026-08 1 号周六）', () => {
  assert.equal(C.monthGrid('2026-08', [], {}, '').length, 6);
});

test('monthGrid：已结算的天给净加班与深浅，今天及以后不显示加班，缺卡单独标', () => {
  const opts = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true, coreStart: '10:00', coreEnd: '16:00', dailyHours: 8, dinnerBreak: true })) };
  const days = A.buildDays([rec('2026-12-01', '08:30', '21:00'), rec('2026-12-02', '09:00', '09:00'), rec('2026-12-09', '08:00', '22:00')], opts);
  const cells = C.monthGrid('2026-12', days, opts, '2026-12-09').flat();
  const d1 = cells.find(x => x.date === '2026-12-01');
  assert.ok(d1.rec && d1.net > 0, '12-01 有加班');
  assert.equal(d1.level, C.netLevel(d1.net));
  const d2 = cells.find(x => x.date === '2026-12-02');
  assert.equal(d2.missing, true);
  assert.equal(d2.net, null);
  assert.equal(d2.level, 0);
  const d9 = cells.find(x => x.date === '2026-12-09');
  assert.equal(d9.future, true);
  assert.equal(d9.net, null);
  assert.equal(d9.level, 0);
});

test('monthGrid：节假日标「休」、补班日和月末周六标「班」、单据角标', () => {
  const opts = { holidays: { '2026-10-01': true }, forms: { '2026-10-09': [{ label: '年假', allDay: true }] } };
  const cells = C.monthGrid('2026-10', [], opts, '').flat();
  assert.equal(cells.find(x => x.date === '2026-10-01').mark, '休');
  assert.equal(cells.find(x => x.date === '2026-10-31').mark, '班', '月末周六正常上班');
  assert.equal(cells.find(x => x.date === '2026-10-24').mark, '', '普通周六不标');
  assert.equal(cells.find(x => x.date === '2026-10-24').rest, true);
  assert.deepEqual(cells.find(x => x.date === '2026-10-09').forms, ['假']);
});

test('monthRange：最早有数据的月份到本月', () => {
  assert.deepEqual(C.monthRange([{ date: '2026-09-03' }, { date: '2026-11-02' }], '2026-12-09'), { min: '2026-09', max: '2026-12' });
  assert.deepEqual(C.monthRange([], '2026-12-09'), { min: '2026-12', max: '2026-12' });
});

test('csvFor：带 BOM、按日期升序、列齐全、逗号和引号转义、缺卡留空', () => {
  const opts = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true, coreStart: '10:00', coreEnd: '16:00', dailyHours: 8, dinnerBreak: true })),
    forms: { '2026-12-03': [{ label: '事假,下午"半天"', from: '14:00', to: '18:00' }] } };
  const days = A.buildDays([rec('2026-12-03', '08:30', '14:00'), rec('2026-12-01', '08:30', '21:00'), rec('2026-12-02', '09:00', '09:00')], opts);
  const csv = C.csvFor(days);
  assert.equal(csv.charCodeAt(0), 0xFEFF);
  const lines = csv.slice(1).trim().split('\r\n');
  assert.equal(lines[0], '日期,星期,类型,首次,末次,在岗(小时),计工时(小时),净加班(小时),单据,备注');
  assert.equal(lines.length, 4);
  assert.match(lines[1], /^2026-12-01,周二,工作日,08:30,21:00,12\.50,/);
  assert.match(lines[2], /^2026-12-02,.*,,缺卡$/);
  assert.ok(lines[3].includes('"事假,下午""半天"""'), lines[3]);
  // 净加班列可以直接求和，和 summarize 的净加班一致（缺卡那天留空不计）
  const sum = lines.slice(1).map(l => l.split(',')[7]).filter(Boolean).map(Number).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - A.summarize(days).net / 60) < 0.02);
});

test('csvFor：单据名以 = + - @ 开头时防公式注入，负数净加班仍是数字', () => {
  const opts = { forms: { '2026-12-01': [{ label: '=HYPERLINK("x")', allDay: true }], '2026-12-02': [{ label: '@SUM(1)', allDay: true }] } };
  const days = A.buildDays([rec('2026-12-01', '09:00', '17:00'), rec('2026-12-02', '09:00', '17:00')], opts);
  const lines = C.csvFor(days).slice(1).trim().split('\r\n');
  assert.ok(lines[1].includes('"\'=HYPERLINK(""x"")'), lines[1]);
  assert.ok(lines[2].includes("'@SUM(1)"), lines[2]);
  assert.match(lines[1], /,-0\.50,/, '负数净加班不加引号');
});

test('csvFor：跨午夜离开标「次日」', () => {
  const days = A.buildDays([rec('2026-12-01', '09:00', '01:30')], {});
  assert.match(C.csvFor(days), /2026-12-01,周二,工作日,09:00,01:30 \(次日\)/);
});

test('heatWeeks：按周排成列，第一列从周一开始，每列 7 格', () => {
  const cols = C.heatWeeks(F.yearHeatmap([], 2026, {}));
  assert.ok(cols.length === 53);
  assert.ok(cols.every(c => c.length === 7));
  assert.equal(cols[0][3].date, '2026-01-01', '2026-01-01 是周四，排在第一列第 4 格');
  assert.equal(cols[0][0], null);
});

test('streakDays 兼容数字和对象', () => {
  assert.equal(C.streakDays(5), 5);
  assert.equal(C.streakDays({ days: 3 }), 3);
  assert.equal(C.streakDays(null), null);
});
