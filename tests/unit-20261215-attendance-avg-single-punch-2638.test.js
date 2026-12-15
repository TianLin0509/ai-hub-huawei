'use strict';
// #2638：「折算日均工时」「平均离开」把缺卡日（只打了一次卡、页面写「缺卡未计」）也算进分母，漏打一次卡平均值就被拉低；
// 折算日均写死「8 小时 + 日均净加班」，班次标准工时不是 8 小时的会偏。
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc');

const card = (d, a, b = a) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });
const shiftRules = (shift) => A.calcRules(A.rulesFromShift(shift));

test('缺卡日不进平均：4 天 08:30–21:00 + 1 天只打了上班卡', () => {
  const rules = shiftRules({ start: '08:30', end: '18:00', duration: 8, rests: [['12:00', '13:30'], ['18:00', '19:00']] });
  const recs = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((d) => card(d, '08:30', '21:00'));
  recs.push(card('2026-12-07', '08:30'));
  const m = A.monthReport(A.buildDays(recs, { rules }), '2026-12', '2026-12-10', { rules });
  assert.equal(m.workdays, 5, '出勤天数仍含缺卡日');
  assert.equal(m.singlePunchDays, 1);
  assert.equal(m.net, 4 * 120, '每天 12h30 − 休息 2h30 − 标准 8h = +2h');
  assert.equal(m.avgNetPerWorkday, 120);
  assert.equal(m.convertedDaily, 600, '折算日均 10.00 小时（旧代码 9.60）');
  assert.equal(m.avgLeave, 21 * 60, '平均离开 21:00（旧代码 18:30）');
  assert.equal(m.avgArrive, 8 * 60 + 30);
});

test('折算日均按班次标准工时：7.5 小时班次准点下班 = 7.50 小时', () => {
  const rules = shiftRules({ start: '08:30', end: '17:30', duration: 7.5, rests: [['12:00', '13:30']] });
  const m = A.monthReport(A.buildDays([card('2026-12-01', '08:30', '17:30')], { rules }), '2026-12', '2026-12-10', { rules });
  assert.equal(m.net, 0);
  assert.equal(m.convertedDaily, 450, '旧代码写死 8 小时得 480');
  const y = A.yearReport(A.buildDays([card('2026-12-01', '08:30', '17:30')], { rules }), 2026, '2026-12-10', { rules });
  assert.equal(y.convertedDaily, 450, '年度统计与月报同口径');
});

test('标准工时制（非弹性）口径不变：仍按 8 小时 + 日均净加班', () => {
  const rules = A.calcRules(A.rulesFromWorkTime({}, { on: false }));
  const m = A.monthReport(A.buildDays([card('2026-12-01', '08:30', '20:00')], { rules }), '2026-12', '2026-12-10', { rules });
  assert.equal(m.convertedDaily, 480 + m.net);
});
