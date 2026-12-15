'use strict';
// #2222：「按公司班次自动算」的固定班次，公司考勤系统对早于班次上班时间的到岗不计工时。
// 用户实例：班次 08:30–18:00、休息 12:00–13:30，08:12 / 08:10 到、18:00 走，公司系统无加班；旧代码从首次打卡算起，多出 18 / 20 分钟。
// 弹性班次（唯一真机对账样例 FLXG：08:00–21:48 → 11h48）和「自己设定」口径的数字都不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc');
const X = require('../core/company-attendance/extras');

const card = (d, a, b = a) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });
const day = (days, d) => days.find((x) => x.date === d);
const FIXED = X.parseShift({ data: { shiftInformationDTO: {
  shiftCode: 'FIX', shiftName: 'China/Fix,Work:08:30-18:00,Rest:12:00-13:30', shiftDuration: 8,
  standardStartTime: '08:30', standardEndTime: '18:00', restStartTime: '12:00', restEndTime: '13:30', shiftType: '固定班次', shiftTypeCode: '0' } } });
const FLXG = X.parseShift({ data: { shiftInformationDTO: {
  shiftCode: 'FLXG', shiftName: 'China/Flex,Work:08:00-17:30,Rest:12:30-14:00/17:30-18:00,Core:09:00-17:30,Card: 05:00-04:59', shiftDuration: 8,
  standardStartTime: '08:00', standardEndTime: '17:30', workCoreTimeStart: '09:00', workCoreTimeEnd: '17:30', restStartTime: '12:30', restEndTime: '14:00',
  shiftType: '弹性班次', shiftTypeCode: '1' } } });
const shiftRules = (s) => A.calcRules(A.rulesFromShift(s));

test('固定班次：早于 08:30 到岗的部分不计，08:12/08:10–18:00 两天都是 8 小时、无加班', () => {
  assert.equal(FIXED.flexible, false);
  const days = A.buildDays([card('2026-12-09', '08:12', '18:00'), card('2026-12-10', '08:10', '18:00')], { rules: shiftRules(FIXED) });
  for (const d of ['2026-12-09', '2026-12-10']) {
    const x = day(days, d);
    assert.equal(x.worked, 480, `${d} 计工时应为 480 分钟（旧代码 498 / 500）`);
    assert.equal(x.ot, 0, `${d} 无加班`);
  }
  // 晚走部分不变：08:12–20:00 → 08:30 起算 11h30 − 午休 1h30 = 10h，加班 2h。
  assert.equal(day(A.buildDays([card('2026-12-11', '08:12', '20:00')], { rules: shiftRules(FIXED) }), '2026-12-11').worked, 600);
  // 到岗显示、晚到判定照旧用实际打卡。
  const late = day(A.buildDays([card('2026-12-14', '08:40', '18:10')], { rules: shiftRules(FIXED) }), '2026-12-14');
  assert.equal(late.worked, 480);
});

test('固定班次 + 按时段单据：合并段同样从班次上班时间起算', () => {
  const forms = { '2026-12-09': [{ label: '请假', from: '14:00', to: '18:00', allDay: false }] };
  const d = day(A.buildDays([card('2026-12-09', '08:12', '12:00')], { rules: shiftRules(FIXED), forms }), '2026-12-09');
  assert.equal(d.worked, 210 + 240, '08:30–12:00 + 14:00–18:00，旧代码 468');
});

test('弹性班次不变：FLXG 11-13 08:00–21:48 仍 708 分钟；07:40 到岗仍从打卡算', () => {
  const r = shiftRules(FLXG);
  assert.equal(day(A.buildDays([card('2026-11-13', '08:00', '21:48')], { rules: r }), '2026-11-13').worked, 708);
  assert.equal(day(A.buildDays([card('2026-11-12', '07:40', '17:30')], { rules: r }), '2026-11-12').worked, 500);
});

test('自己设定口径数字不变（同一天 08:12–18:00）', () => {
  const manual = day(A.buildDays([card('2026-12-09', '08:12', '18:00')], { rules: A.calcRules(A.rulesFromWorkTime({})) }), '2026-12-09');
  assert.equal(manual.ot, 48); assert.equal(manual.net, 18);
  const manualFlex = day(A.buildDays([card('2026-12-09', '08:12', '18:00')], { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) }), '2026-12-09');
  assert.equal(manualFlex.worked, 498); assert.equal(manualFlex.ot, 18);
});

// 审查 P1：首页「守住 80 小时」的最晚离开时刻也要从 max(到岗, 班次上班时间) 倒推。
// 班次 08:30 开始、午休 90 分钟，08:12 到、每天可净加班 60 分钟：08:30 + 480 + 90 + 60 分钟 = 19:00（旧代码从 08:12 倒推得 18:42）。
const TODAY = '2026-12-29';
const capFor = (rules) => ({ ...rules, monthCap: 60 * A.remainingWorkdays(TODAY) }); // 本月已净加班 0，剩余每天可净加班 60 分钟
const leaveByOf = (records, rules) => A.monthReport(A.buildDays(records, { rules }), TODAY.slice(0, 7), TODAY, { rules }).leaveBy;
const PAST = [card('2026-12-28', '08:10', '18:00'), card('2026-12-25', '08:14', '18:00')]; // 两天平均 08:12 到、各 480 分钟，净加班 0

test('固定班次守线时刻：今天 08:12 上班卡 → 19:00 前离开（不是 18:42）', () => {
  const rules = capFor(shiftRules(FIXED));
  assert.equal(A.fmtClock(leaveByOf([...PAST, card(TODAY, '08:12')], rules)), '19:00');
});

test('固定班次守线时刻：今天没卡、按本月平均到岗 08:12 → 19:00 前离开', () => {
  const rules = capFor(shiftRules(FIXED));
  const m = A.monthReport(A.buildDays(PAST, { rules }), TODAY.slice(0, 7), TODAY, { rules });
  assert.equal(A.fmtClock(m.avgArrive), '08:12', '平均到岗显示仍是实际打卡');
  assert.equal(A.fmtClock(m.leaveBy), '19:00');
});

test('弹性班次与自己设定口径的守线时刻不变：07:40 到仍从 07:40 倒推', () => {
  for (const rules of [capFor(shiftRules(FLXG)), capFor(A.calcRules(A.rulesFromWorkTime({}, { on: true })))]) {
    const m = A.monthReport(A.buildDays([...PAST, card(TODAY, '07:40')], { rules }), TODAY.slice(0, 7), TODAY, { rules });
    assert.ok(m.perDayAllowance >= 0);
    assert.equal(m.leaveBy, A.leaveAfterCounted(460, rules.dailyRequired + m.perDayAllowance, rules.breaks));
  }
});
