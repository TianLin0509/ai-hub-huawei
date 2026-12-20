'use strict';
// #2222 追问：个人选项「下班后加班时段」（默认关）。固定班次 08:30–18:00、休息 12:00–13:30：
// 打开后 18:00–19:00 不计、19:00–21:00 计、21:00 以后不计；关闭时一切数字与 v5.6.345 相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const A = require('../core/attendance-calc');
const X = require('../core/company-attendance/extras');
const { CompanyAttendance } = require('../core/company-attendance/service');

const card = (d, a, b = a) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });
const day = (days, d) => days.find((x) => x.date === d);
const FIXED = X.parseShift({ data: { shiftInformationDTO: {
  shiftCode: 'FIX', shiftName: 'China/Fix,Work:08:30-18:00,Rest:12:00-13:30', shiftDuration: 8,
  standardStartTime: '08:30', standardEndTime: '18:00', restStartTime: '12:00', restEndTime: '13:30', shiftType: '固定班次', shiftTypeCode: '0' } } });
const FLXG = X.parseShift({ data: { shiftInformationDTO: {
  shiftCode: 'FLXG', shiftName: 'China/Flex,Work:08:00-17:30,Rest:12:30-14:00/17:30-18:00,Core:09:00-17:30,Card: 05:00-04:59', shiftDuration: 8,
  standardStartTime: '08:00', standardEndTime: '17:30', workCoreTimeStart: '09:00', workCoreTimeEnd: '17:30', restStartTime: '12:30', restEndTime: '14:00',
  shiftType: '弹性班次', shiftTypeCode: '1' } } });
const on = (s) => A.calcRules(A.rulesFromShift(s, { otWindow: true }));
const off = (s) => A.calcRules(A.rulesFromShift(s));

// 一个月的混合数据：早到、准点、晚走到 19 点前后、21 点前后、跨零点、单次打卡、周末、请假单据。
const RECS = [
  card('2026-12-01', '08:12', '18:10'), card('2026-12-02', '08:30', '18:40'), card('2026-12-03', '08:25', '19:30'),
  card('2026-12-04', '08:40', '21:10'), card('2026-12-07', '08:20', '23:30'), card('2026-12-08', '08:30', '01:20'),
  card('2026-12-09', '08:31'), card('2026-12-10', '09:00', '20:00'), card('2026-12-12', '10:00', '22:00'), card('2026-12-11', '08:30', '12:00'),
];
const FORMS = { '2026-12-11': [{ label: '请假', from: '13:30', to: '18:00', allDay: false }] };

test('打开：用户口径 18–19 不计、19–21 计、21 后不计', () => {
  const r = on(FIXED);
  const w = (a, b) => day(A.buildDays([card('2026-12-04', a, b)], { rules: r }), '2026-12-04');
  assert.equal(w('08:30', '18:50').worked, 480, '18:50 走：下班后 1 小时内不计，无加班');
  assert.equal(w('08:30', '20:00').worked, 540, '20:00 走：只算 19–20 一小时');
  assert.equal(w('08:30', '21:10').worked, 600, '21:10 走：19–21 两小时，21:00–21:10 不计');
  assert.equal(w('08:30', '21:10').ot, 120);
  assert.equal(w('08:10', '23:59').worked, 600, '早到、超晚走都只算班内 + 19–21');
  // 跨零点：08:30 到、次日 01:20 走，同样封到 21:00。
  assert.equal(day(A.buildDays([card('2026-12-08', '08:30', '01:20')], { rules: r }), '2026-12-08').worked, 600);
  // 周末加班与工作日口径一致（#2222 追问确认）：10:00–22:00 扣 12:00–13:30、18:00–19:00 且 21:00 截止 = 510 分钟（关选项为 630 分钟）。
  const sat = (rr) => day(A.buildDays([card('2026-12-12', '10:00', '22:00')], { rules: rr }), '2026-12-12').ot;
  assert.equal(sat(r), 510);
  assert.equal(sat(off(FIXED)), 630);
});

test('打开：其他班次不出怪结果', () => {
  const shift = (end) => ({ start: '09:00', end, duration: 8, rests: [['12:00', '13:00']], flexible: false });
  const late = A.rulesFromShift(shift('19:30'), { otWindow: true });
  assert.deepEqual(late.breaks, [[720, 780], [1170, 1230]], '19:30 下班：19:30–20:30 不计，20:30–21:00 计');
  assert.equal(late.workTo, 1260);
  const night = A.rulesFromShift({ start: '13:00', end: '22:00', duration: 8, rests: [], flexible: false }, { otWindow: true });
  assert.equal(night.workTo, undefined, '下班不早于 21:00 的班次不生效');
  assert.deepEqual(night, A.rulesFromShift({ start: '13:00', end: '22:00', duration: 8, rests: [], flexible: false }));
  assert.deepEqual(A.rulesFromShift(FLXG, { otWindow: true }), A.rulesFromShift(FLXG), '弹性班次不生效');
  // 已有晚饭休息段与不计段重叠时合并，不重复扣。
  const dinner = A.rulesFromShift({ start: '08:30', end: '17:30', duration: 8, rests: [['12:00', '13:00'], ['17:30', '18:00']], flexible: false }, { otWindow: true });
  assert.deepEqual(dinner.breaks, [[720, 780], [1050, 1110]]);
});

test('打开：月报、年报、守住 80 小时口径一致', () => {
  const r = on(FIXED);
  const opts = { rules: r, forms: FORMS };
  const days = A.buildDays(RECS, opts);
  const m = A.monthReport(days, '2026-12', '2026-12-31', opts);
  const y = A.yearReport(days, 2026, '2026-12-31', opts);
  const sumNet = days.reduce((s, x) => s + x.net, 0);
  assert.equal(m.net, sumNet);
  assert.equal(y.net, m.net);
  assert.equal(y.months[11].net, m.net);
  // 请假单据照常计入。
  assert.equal(day(days, '2026-12-11').worked, 210 + 270);
  // 守线推算：截止后再晚走也不计，最晚离开不超过 21:00；在截止前时按跳过 18–19 推。
  const today = [card('2026-12-01', '08:30', '20:00'), card('2026-12-02', '08:30', '20:00'), card('2026-12-15', '08:30', '09:00')];
  const big = A.monthReport(A.buildDays(today, { rules: r }), '2026-12', '2026-12-15', { rules: r });
  assert.equal(big.leaveBy, null, '额度在 21:00 前凑不够：不给「几点前离开」');
  assert.equal(big.workdayCapped, true);
  const tight = { ...r, monthCap: 120 + big.leftWorkdays * 30 };   // 已净加班 2h，剩下每个工作日 30 分钟
  const t2 = A.monthReport(A.buildDays(today, { rules: tight }), '2026-12', '2026-12-15', { rules: tight });
  assert.equal(t2.perDayAllowance, 30);
  assert.equal(t2.leaveBy, 19 * 60 + 30, '08:30 到：8h 到 18:00，跳过 18–19，再 30 分钟 = 19:30');
});

// 关闭时与 v5.6.345 逐字段一致：取基线版本的 attendance-calc.js 跑同一份数据比较。
function baseline() {
  try {
    const src = execFileSync('git', ['show', 'v5.6.345:core/attendance-calc.js'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'att-base-')), 'attendance-calc-base.js');
    fs.writeFileSync(f, src);
    return require(f);
  } catch { return null; }
}

test('关闭（默认）：规则、逐日、月报、年报与 v5.6.345 完全一致', (t) => {
  const B = baseline();
  if (!B) { t.skip('取不到 v5.6.345 基线'); return; }
  for (const s of [FIXED, FLXG]) {
    assert.deepEqual(A.rulesFromShift(s), B.rulesFromShift(s));
    assert.deepEqual(A.rulesFromShift(s, { otWindow: false }), B.rulesFromShift(s));
    const optsNew = { rules: A.calcRules(A.rulesFromShift(s, { otWindow: false })), forms: FORMS };
    const optsOld = { rules: B.calcRules(B.rulesFromShift(s)), forms: FORMS };
    const dn = A.buildDays(RECS, optsNew), dold = B.buildDays(RECS, optsOld);
    assert.deepEqual(dn, dold);
    for (const today of ['2026-12-31', '2026-12-08']) {
      assert.deepEqual(A.monthReport(dn, '2026-12', today, optsNew), B.monthReport(dold, '2026-12', today, optsOld));
      assert.deepEqual(A.yearReport(dn, 2026, today, optsNew), B.yearReport(dold, 2026, today, optsOld));
    }
  }
  // 打开后确实不同（防止选项没接上）。
  assert.notDeepEqual(A.buildDays(RECS, { rules: on(FIXED), forms: FORMS }), B.buildDays(RECS, { rules: B.calcRules(B.rulesFromShift(FIXED)), forms: FORMS }));
});

test('设置：默认关，保存后口径跟着变，undefined 不覆盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-otw-'));
  const svc = new CompanyAttendance({ dataDir: dir, noTimer: true });
  assert.equal(svc.settings().otWindow, false);
  assert.equal(svc.rules(svc.settings(), FIXED).workTo, undefined);
  svc.setSettings({ otWindow: true });
  assert.equal(svc.settings().otWindow, true);
  assert.equal(svc.rules(svc.settings(), FIXED).workTo, 1260);
  svc.setSettings({ otWindow: undefined, autoDaily: false });
  assert.equal(svc.settings().otWindow, true);
  svc.setSettings({ otWindow: false });
  assert.deepEqual(svc.rules(svc.settings(), FIXED), A.rulesFromShift(FIXED));
});

// 返工（审查 P1-1）：每天额度 ≥ 2 小时时，旧提交把最晚离开截成 21:00，首页和桌宠误报「21:00 前离开」。
test('返工 P1-1：额度在截止前凑不够时不给离开时刻，红线提醒不误报', (t) => {
  const r = on(FIXED);
  const recs = [card('2026-12-01', '08:30', '20:00'), card('2026-12-02', '08:30', '20:00')];
  const m = A.monthReport(A.buildDays(recs, { rules: r }), '2026-12', '2026-12-15', { rules: r });
  assert.ok(m.perDayAllowance >= 120, `每天额度 ${m.perDayAllowance} 分钟`);
  assert.equal(m.leaveBy, null, '旧提交给 1260（21:00）');
  assert.equal(m.workdayCapped, true);
  // 晚于 21:00 才到岗也不给早于到岗的离开时刻。
  const lateRecs = [...recs, card('2026-12-15', '21:30')];
  assert.equal(A.monthReport(A.buildDays(lateRecs, { rules: r }), '2026-12', '2026-12-15', { rules: r }).leaveBy, null);
  // 关闭时没有 workdayCapped 键。
  assert.equal('workdayCapped' in A.monthReport(A.buildDays(recs, { rules: off(FIXED) }), '2026-12', '2026-12-15', { rules: off(FIXED) }), false);
  // 服务端红线提醒：周末加班多导致预计超红线，工作日额度 ≥ 2 小时 → 不说「21:00 前走」，也不说「已超过红线」。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'att-otw-red-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = new Date(2026, 11, 15, 9, 0);
  const told = [];
  const svc = new CompanyAttendance({ dataDir: root, noTimer: true, now: () => now, publish: (n) => { told.push(n); return true; }, accountEmail: () => 'someone@example.com' });
  const dir = path.join(root, 'company-attendance');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (date, first, last) => ({ date, first, last, firstTag: '', lastTag: '' });
  const wd = ['01', '02', '03', '04', '07', '08', '09', '10', '11', '14'].map((d) => rec(`2026-12-${d}`, '08:30', '21:00'));
  fs.writeFileSync(path.join(dir, 'records.json'), JSON.stringify([...wd, rec('2026-12-05', '08:00', '23:00'), rec('2026-12-06', '08:00', '23:00')]));
  fs.writeFileSync(path.join(dir, 'shift.json'), JSON.stringify(FIXED));
  svc.setSettings({ otWindow: true });
  const n = svc.redLine();
  assert.ok(n, '预计超红线，早上照常说一次');
  assert.doesNotMatch(n.text, /21:00 前走|已超过红线/);
  assert.match(n.text, /不会再超/);
  now = new Date(2026, 11, 15, 20, 45);
  assert.equal(svc.redLine(), null, '不在 20:40 前后弹「该准备走了」');
});

// 返工（审查 P1-2）：满工时提醒与门禁预计跳过了 18–19 点却没套 21:00 截止，晚到后报「21:30 满 8 小时」。
test('返工 P1-2：截止前满不了，满工时提醒与门禁预计都不报', () => {
  const R = require('../core/company-attendance/reminders');
  const H = require('../core/company-attendance/hicampus');
  const full = A.rulesFromShift(FIXED, { otWindow: true });
  assert.equal(R.fullTimeOf({ arrive: 11 * 60 }, full), null, '11:00 到：到 21:00 只能计 7.5 小时，旧提交给 21:30');
  assert.deepEqual(R.fullTimeOf({ arrive: 9 * 60 }, full), { at: 19 * 60 + 30, need: 480 }, '09:00 到：18:00 前 7.5h，跳过 18–19，19:30 满');
  assert.deepEqual(R.fullTimeOf({ arrive: 11 * 60 }, A.rulesFromShift(FIXED)), { at: 20 * 60 + 30, need: 480 }, '关闭时照旧（不跳 18–19、不截止）');
  const notices = R.dueNotices(null, new Date(2026, 11, 15, 21, 40), { records: [card('2026-12-15', '11:00')], rules: full, holidays: {}, forms: {} }).notices;
  assert.equal(notices.filter((x) => x.id.startsWith('attendance-full')).length, 0);
  const est = H.todayEstimate({ date: '2026-12-15', first: '11:00' }, full, '2026-12-15');
  assert.equal(est.fullAt, null);
  assert.equal(est.need, 480);
});
