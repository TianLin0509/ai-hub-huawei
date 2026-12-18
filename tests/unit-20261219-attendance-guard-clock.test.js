'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc');
const { CompanyAttendance } = require('../core/company-attendance/service');
const { viewModel } = require('../renderer/company-attendance-page');

// 18 个工作日每天 3.5 小时，已累计 63 小时。剩 6 天，日均可用 170 分钟。
function exercise(first, late = '21:30') {
  const day = n => '2026-12-' + String(n).padStart(2, '0');
  const card = (n, a, b = a) => ({ attendanceDate: day(n), earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });
  const records = [];
  for (let n = 1; n < 25; n++) if (A.isWorkKind(A.dayKind(day(n)))) records.push(card(n, '08:30', late));
  records.push(card(25, first));
  const rules = A.rulesFromShift({ duration: 8, start: '08:30', end: '18:00', rests: [['12:00', '13:30']], flexible: true });
  const status = { records, today: day(25), rules };
  const sent = [];
  let state = {};
  const service = Object.assign(Object.create(CompanyAttendance.prototype), {
    deps: { publish: notice => sent.push(notice) }, status: () => status, read: () => state,
    write: (_, value) => { state = value; }, now: () => new Date('2026-12-25T' + first + ':00'),
  });
  const month = viewModel(status).month;
  const notice = service.redLine();
  assert.equal(notice, sent[0]);
  assert.equal(service.redLine(), null);
  assert.equal(sent.length, 1);
  return { month, notice, service };
}

test('同日离开时刻与月度余额保持原有口径', () => {
  const { month, notice } = exercise('09:00');
  assert.equal(month.net, 63 * 60);
  assert.equal(month.budget, 17 * 60);
  assert.equal(month.leftWorkdays, 6);
  assert.equal(month.perDayAllowance, 170);
  assert.equal(month.leaveBy, 21 * 60 + 20);
  assert.match(notice.text, /今天约 21:20 前走/);
});

test('下午才到岗，跨零点后不能再叫今天凌晨', () => {
  for (const [arrival, text] of [['13:30', '00:20'], ['18:09', '04:59']]) {
    const { month, notice } = exercise(arrival);
    assert.ok(month.leaveBy >= 1440 && month.leaveBy < 1740);
    assert.ok(notice.text.includes('次日' + text), notice.text);
    assert.doesNotMatch(notice.text, /今天/);
  }
});

test('超过考勤日边界时保留预计超线提示，不给过期时刻或误称已超', () => {
  for (const first of ['18:10', '19:00']) {
    const { month, notice } = exercise(first);
    assert.ok(month.leaveBy >= 1740);
    assert.ok(month.willExceed && !month.over);
    assert.match(notice.title, /预计/);
    assert.doesNotMatch(notice.text, /\d\d:\d\d|已超过/);
    assert.match(notice.text, /剩 6 个工作日/);
  }
});

test('本月已经超线仍提醒已超', () => {
  const { month, notice } = exercise('09:00', '23:00');
  assert.ok(month.over);
  assert.match(notice.text, /已超过/);
});

test('临近午夜时二次提醒的标题和正文指向同一天', () => {
  const { service } = exercise('13:30', '21:33');
  service.now = () => new Date('2026-12-25T23:53:00');
  const notice = service.redLine();
  assert.match(notice.title, /次日00:11/);
  assert.doesNotMatch(notice.text, /今天离开/);
  assert.equal(service.redLine(), null);
});
