'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc.js');

/* 2026-10-31 至 11-07 的 8 天打卡（形状与考勤系统返回一致） */
const RAW = [
  ['2026-11-07', '16:03', '22:26', '智,S', '智,S'], ['2026-11-06', '08:53', '19:36', '智,S', '智,S'],
  ['2026-11-05', '08:47', '22:54', '智,S', '手,S'], ['2026-11-04', '08:43', '20:54', '智,S', '智,S'],
  ['2026-11-03', '09:29', '23:03', '手,S', '手,S'], ['2026-11-02', '08:42', '22:41', '智,S', '智,S'],
  ['2026-11-01', '01:29', '01:51', '手,S', '智,S'], ['2026-10-31', '08:42', '19:20', '智,S', '智,S'],
].map(([d, a, b, ta, tb]) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: ta, lateClockTag: tb }));

test('月末周六按工作日，普通周六按周末', () => {
  assert.equal(A.dayKind('2026-10-31'), 'lastSaturday');
  assert.equal(A.dayKind('2026-11-07'), 'weekend');
  assert.equal(A.lastSaturday(2026, 10), '2026-11-28');
});

test('05:00 前的打卡归前一天，中间离开的空档不算', () => {
  const days = A.buildDays(RAW);
  assert.equal(days.find((x) => x.date === '2026-11-01'), undefined);
  const d = days.find((x) => x.date === '2026-10-31');
  assert.equal(d.segs.length, 2);
  assert.equal(d.nightReturn, true);
  assert.equal(d.otAm, 18);
  assert.equal(d.otPm, 80 + 22);
  assert.equal(d.leave, 1440 + 111);
});

test('逐日加班与 11 月净加班', () => {
  const days = A.buildDays(RAW);
  const by = Object.fromEntries(days.map((x) => [x.date, x]));
  assert.equal(by['2026-11-02'].ot, 18 + 281);
  assert.equal(by['2026-11-03'].ot, 303);
  assert.equal(by['2026-11-07'].ot, 383 - 30); // 周六 16:03–22:26，扣晚饭 17:30–18:00
  assert.equal(by['2026-11-07'].owe, 0);
  assert.equal(by['2026-11-05'].manual, true);
  const m = A.monthReport(days, '2026-11', '2026-11-08');
  assert.equal(m.gross, 1556);
  assert.equal(m.owe, 150);
  assert.equal(m.net, 1406);
  assert.equal(m.workdays, 5);
  assert.equal(m.monthWorkdays, 22);
  assert.equal(m.leftWorkdays, 17);
  assert.equal(m.late22, 3);
  assert.ok(m.willExceed);
  assert.equal(Math.round(m.projected / 60), 103);
  assert.equal(A.fmtClock(m.leaveBy), '21:39');
});

test('合并：同一天以新抓到的为准，并统计新增与更新', () => {
  const morning = [{ attendanceDate: '2026-11-06', earlyClockInTime: '08:53', lateClockInTime: '08:53', earlyClockTag: '智', lateClockTag: '智' }];
  const r1 = A.mergeRecords([], morning, 't1');
  assert.equal(r1.added, 1);
  const r2 = A.mergeRecords(r1.list, RAW, 't2');
  assert.equal(r2.updated, 1);
  assert.equal(r2.added, 7);
  assert.equal(r2.list.find((x) => x.date === '2026-11-06').last, '19:36');
  const r3 = A.mergeRecords(r2.list, RAW, 't3');
  assert.equal(r3.added + r3.updated, 0);
});

test('坏数据被跳过，不抛错', () => {
  const r = A.mergeRecords([], [null, {}, { attendanceDate: 'x' }, { attendanceDate: '2026-11-01' }], 't');
  assert.equal(r.list.length, 0);
});

test('节假日在岗算加班（扣午休）', () => {
  const days = A.buildDays([{ attendanceDate: '2026-10-02', earlyClockInTime: '10:00', lateClockInTime: '15:00' }], { holidays: { '2026-10-02': true } });
  assert.equal(days[0].kind, 'holiday');
  assert.equal(days[0].ot, 300 - 60); // 10:00–15:00 扣午休 12:30–13:30
  assert.equal(days[0].owe, 0);
});

test('年度统计', () => {
  const y = A.yearReport(A.buildDays(RAW), 2026, '2026-11-08');
  assert.equal(y.monthsWithData, 2);
  assert.equal(y.months[10].net, 1406);
  assert.equal(y.months[9].net, 120 - 30);
  assert.equal(y.overMonths, 0);
  assert.equal(y.peakMonth.month, 11);
});

test('公司假期日历把周末也列进来时：周末仍按周末 / 月末周六规则，只有工作日上的才算法定假', () => {
  const holidays = { '2026-10-31': '休息日', '2026-11-07': '休息日', '2026-10-01': '法定假 国庆' };
  assert.equal(A.dayKind('2026-10-31', { holidays }), 'lastSaturday');
  assert.equal(A.dayKind('2026-11-07', { holidays }), 'weekend');
  assert.equal(A.dayKind('2026-10-01', { holidays }), 'holiday');
});

test('法定调休补班日按工作日算：2026-09-20（周日）、2026-10-10（周六）正常上班，不按周末全天算加班', () => {
  // 公司假期日历只列休息日，可能把补班的周末也列成「休息日」；补班日照样按工作日。
  const holidays = { '2026-09-20': '休息日', '2026-10-10': '休息日' };
  for (const k of ['2026-09-20', '2026-10-10']) {
    assert.equal(A.dayKind(k), 'workday', k);
    assert.equal(A.dayKind(k, { holidays }), 'workday', k);
  }
  // 09:00–18:00 在岗：工作日没有加班、扣 0.5 小时；按周末算会是 7.5 小时加班
  const days = A.buildDays([card('2026-09-20', '09:00', '18:00'), card('2026-10-10', '09:00', '18:00')], { holidays });
  assert.deepEqual(days.map(x => [x.kind, x.ot, x.owe]), [['workday', 0, 30], ['workday', 0, 30]]);
  // 当月应出勤天数也把补班日算进去：9 月 = 22 个周一到周五 + 月末周六 9/26 + 补班 9/20；普通周末不受影响
  assert.equal(A.monthWorkdays(2026, 8), 24);
  assert.equal(A.monthWorkdays(2026, 9), 24);
  assert.equal(A.dayKind('2026-09-19'), 'weekend');
  assert.equal(A.dayKind('2026-10-11'), 'weekend');
  // 2027 年安排已公布（国办发明电〔2026〕10号）
  for (const k of ['2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09']) assert.equal(A.dayKind(k), 'workday', k);
});

test('核心工作时间可自定义：默认口径不变，改时间后扣时与加班起点跟着变', () => {
  const def = A.rulesFromWorkTime({});
  assert.deepEqual([def.amEnd, def.pmStart, def.owePerWorkday, def.ratedMinutes], [540, 1080, 30, 450]);
  // 08:30–12:00、13:00–17:30 = 8 小时：不扣；晚上默认跟着下班后 30 分钟
  const r = A.rulesFromWorkTime({ amStart: '08:30', amEnd: '12:00', pmStart: '13:00', pmEnd: '17:30' });
  assert.deepEqual([r.amEnd, r.pmStart, r.owePerWorkday], [510, 1080, 0]);
  const late = A.rulesFromWorkTime({ amStart: '10:00', amEnd: '12:30', pmStart: '13:30', pmEnd: '19:00' });
  assert.equal(late.pmStart, 19 * 60 + 30);
  const days = A.buildDays([{ attendanceDate: '2026-11-04', earlyClockInTime: '08:00', lateClockInTime: '20:00' }], { rules: late });
  assert.equal(days[0].otAm, 120);
  assert.equal(days[0].otPm, 30);
  assert.equal(days[0].owe, late.owePerWorkday);
  // 不合理的时间给出说明，不静默乱算
  assert.equal(A.normalizeWorkTime({ amStart: '12:00', amEnd: '09:00' }).ok, false);
  assert.match(A.normalizeWorkTime({ pmEnd: '18:00', eveningFrom: '17:00' }).error, /晚上加班/);
  assert.equal(A.rulesFromWorkTime({ amStart: '12:00', amEnd: '09:00' }).amEnd, 540);
});

const card = (date, first, last = first) => ({ attendanceDate: date, earlyClockInTime: first, lateClockInTime: last });

for (const [label, last] of [['只有上班卡', '08:40'], ['已有离开卡', '22:30']]) {
  test(`今天${label}：月报、年报及明细都只统计昨天以前`, () => {
    const records = [card('2026-11-09', '08:40', '20:00'), card('2026-11-10', '08:40', last)];
    const days = A.buildDays(records);
    const expected = A.summarize(days.filter(x => x.date < '2026-11-10'));
    const m = A.monthReport(days, '2026-11', '2026-11-10');
    const y = A.yearReport(days, 2026, '2026-11-10');
    for (const r of [m, y]) for (const key of ['workdays', 'span', 'gross', 'owe', 'net', 'avgLeave', 'avgArrive', 'convertedDaily', 'late22']) {
      assert.equal(r[key], expected[key], key);
    }
    assert.equal(y.months[10].net, expected.net);
    assert.equal(y.latestLeave.date, '2026-11-09');
    assert.deepEqual(m.days.map(x => x.date), ['2026-11-09']);
    const { viewModel } = require('../renderer/company-attendance-page');
    const vm = viewModel({ records, today: '2026-11-10' });
    assert.deepEqual(vm.days.map(x => x.date), ['2026-11-09']);
    assert.equal(A.summarize(vm.days).net, m.net);
    assert.equal(records.length, 2); // 原始打卡不删除，第二天可以补全。
  });
}

test('工作日今天尚未结算：剩余天数和红线预测包含今天', () => {
  const m = A.monthReport(A.buildDays([card('2026-11-09', '09:00', '20:00')]), '2026-11', '2026-11-10');
  assert.equal(m.leftWorkdays, 16);
  assert.equal(m.projected, 90 + 90 * 16);
  assert.equal(m.perDayAllowance, (4800 - 90) / 16);
});

test('月末工作日今天仍有预算，次日自动结算；未传今天时仍可统计历史全集', () => {
  const days = A.buildDays([card('2026-11-30', '08:40', '20:00')]);
  const current = A.monthReport(days, '2026-11', '2026-11-30');
  assert.equal(current.workdays, 0);
  assert.equal(current.leftWorkdays, 1);
  assert.equal(A.monthReport(days, '2026-11', '2026-12-01').net, 110);
  assert.equal(A.monthReport(days, '2026-11').net, 110);
  assert.equal(A.yearReport(days, 2026).net, 110);
});

test('今天是周末、节假日或月末周六：不结算，历史分类和加班不变', () => {
  const cases = [
    ['2026-11-07', {}, 'weekend', 240],
    ['2026-10-02', { holidays: { '2026-10-02': true } }, 'holiday', 240],
    ['2026-10-31', {}, 'lastSaturday', -30],
  ];
  for (const [today, opts, kind, net] of cases) {
    const days = A.buildDays([card(today, '10:00', '15:00')], opts);
    assert.equal(days[0].kind, kind);
    assert.equal(A.monthReport(days, today.slice(0, 7), today, opts).net, 0);
    const past = A.monthReport(days, today.slice(0, 7), A.shiftDay(today, 1), opts);
    assert.equal(past.net, net);
  }
});

test('周一凌晨跨零点打卡仍归周日，周一上班卡不进入汇总', () => {
  const days = A.buildDays([card('2026-11-08', '22:00', '01:00'), card('2026-11-09', '02:00', '03:00'), card('2026-11-09', '08:40')]);
  const m = A.monthReport(days, '2026-11', '2026-11-09');
  assert.deepEqual(m.days.map(x => x.date), ['2026-11-08']);
  assert.equal(m.rest, 240);
  assert.equal(m.owe, 0);
  assert.equal(m.days[0].leave, 1620);
});

test('只有今天或未来记录：年度不产生已出勤月份、峰值和最晚离开', () => {
  const days = A.buildDays([card('2026-01-01', '09:00', '23:00'), card('2026-01-02', '09:00', '23:00')]);
  const y = A.yearReport(days, 2026, '2026-01-01');
  assert.equal(y.monthsWithData, 0);
  assert.equal(y.peakMonth, null);
  assert.equal(y.latestLeave, null);
  assert.equal(y.firstDate, null);
});

/* 弹性工作制（2026-11-20）：默认关；开启后工作日按「在岗 − 午休 − 晚饭段 − 规定工时」算 */
test('弹性工作制默认关：口径与原来完全一致', () => {
  const r = A.rulesFromWorkTime({});
  assert.equal(r.flex, undefined);
  assert.deepEqual(A.calcRules(r), { amEnd: 540, pmStart: 1080, owePerWorkday: 30, restBreaks: [[750, 810], [1050, 1080]] });
  assert.deepEqual(A.rulesFromWorkTime({}, { on: false, coreStart: '08:00' }), r);
});

test('弹性工作制：按在岗时长算，准点上班的人结果与固定制相同，晚到的人不再白得加班', () => {
  const fixed = { rules: A.calcRules(A.rulesFromWorkTime({})) };
  const flex = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) };
  const net = (o, a, b) => A.buildDays([card('2026-11-16', a, b)], o)[0].net;
  assert.equal(net(fixed, '09:00', '20:00'), 90);
  assert.equal(net(flex, '09:00', '20:00'), 90);            // 660 − 午休 60 − 晚饭 30 − 480
  assert.equal(net(fixed, '08:00', '17:00'), 30);           // 固定制：08–09 算早上加班
  assert.equal(net(flex, '08:00', '17:00'), 0);             // 弹性：正好 8 小时
  assert.equal(net(fixed, '10:00', '19:30'), 60);           // 固定制：晚到 1 小时不扣，18 点后照算
  assert.equal(net(flex, '10:00', '19:30'), 0);
  const noDinner = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true, dinnerBreak: false })) };
  assert.equal(net(noDinner, '10:00', '19:00'), 0);         // 不扣晚饭段时 10–19 正好 8 小时
  const d = A.buildDays([card('2026-11-16', '10:30', '15:00')], flex)[0];
  assert.equal(d.coreLate, true); assert.equal(d.coreEarly, true); assert.equal(d.net, -270);
});

test('弹性工作制：只有一次打卡标缺卡不扣，周末仍整段算加班', () => {
  const flex = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) };
  const one = A.buildDays([card('2026-11-16', '09:00')], flex)[0];
  assert.equal(one.singlePunch, true); assert.equal(one.net, 0); assert.equal(one.owe, 0);
  const sat = A.buildDays([card('2026-11-21', '10:00', '14:00')], flex)[0];
  assert.equal(sat.kind, 'weekend'); assert.equal(sat.net, 180); assert.equal(sat.flex, undefined); // 10–14 扣午休 1 小时
  const s = A.summarize(A.buildDays([card('2026-11-16', '09:00'), card('2026-11-17', '10:30', '20:00')], flex));
  assert.equal(s.singlePunchDays, 1); assert.equal(s.coreMiss, 1);
});

test('弹性工作制：几点能走按今天上班卡累计工时并跳过休息段', () => {
  assert.equal(A.leaveAfterCounted(600, 480, [[750, 810], [1050, 1080]]), 1170);
  assert.equal(A.leaveAfterCounted(800, 60, [[750, 810]]), 870);
  const flex = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) };
  const days = A.buildDays([card('2026-11-16', '09:00', '18:00'), card('2026-11-17', '10:00')], flex);
  const m = A.monthReport(days, '2026-11', '2026-11-17', flex);
  // 今天 10:00 到；每天可加班 = (80h − 已净加班) / 剩余工作日，走的时间 = 10:00 起累计 8h + 可加班
  assert.equal(m.leaveBy, A.leaveAfterCounted(600, 480 + m.perDayAllowance, flex.rules.breaks));
});

test('弹性工作制设置校验', () => {
  assert.equal(A.normalizeFlex({ on: true, coreStart: '16:00', coreEnd: '10:00' }).ok, false);
  assert.equal(A.normalizeFlex({ dailyHours: 0 }).ok, false);
  assert.deepEqual(A.normalizeFlex(undefined).flex, { ...A.DEFAULT_FLEX });
  assert.equal(A.normalizeFlex({ on: true, dailyHours: '7.5' }).flex.dailyHours, 7.5);
});

/* 2026-11-20 反馈：加班日 09:06–18:08，公司考勤系统算 7.53 小时，Hub 算成 9h02（没扣午休和晚饭）。 */
test('周末、节假日加班扣午休和晚饭，和公司考勤系统一致', () => {
  const sun = (a, b, o) => A.buildDays([card('2026-11-15', a, b)], o)[0];
  const def = { rules: A.calcRules(A.rulesFromWorkTime({})) };
  const d = sun('09:06', '18:08', def);
  assert.equal(d.kind, 'weekend');
  assert.equal(d.span, 542);
  assert.equal(d.ot, 452);
  assert.equal((d.ot / 60).toFixed(2), '7.53');
  assert.equal(sun('09:06', '18:08').ot, 452);                                   // 不传口径时用默认休息段
  assert.equal(sun('09:06', '18:08', { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) }).ot, 452); // 弹性制同样扣
  assert.equal(sun('14:00', '17:00', def).ot, 180);                              // 不碰休息段不扣
  // 休息段跟着核心工作时间走：午休 12:00–13:00、下班 17:00、晚上 18:00 起算 → 扣 1h + 1h
  const own = { rules: A.calcRules(A.rulesFromWorkTime({ amStart: '08:30', amEnd: '12:00', pmStart: '13:00', pmEnd: '17:00', eveningFrom: '18:00' })) };
  assert.equal(sun('09:00', '19:00', own).ot, 600 - 120);
  // 法定假日同样扣
  const hol = A.buildDays([card('2026-10-02', '09:06', '18:08')], { ...def, holidays: { '2026-10-02': true } })[0];
  assert.equal(hol.kind, 'holiday'); assert.equal(hol.ot, 452);
});

/* 2026-11-23 复查「每天工时像被取了绝对值」：v5.6.74 起每天的净加班带符号，计算、格式化、月合计都不取绝对值 */
test('早走的工作日净加班为负：逐日、格式化和月合计都保留负号', () => {
  const fixed = { rules: A.calcRules(A.rulesFromWorkTime({})) };
  const flex = { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) };
  const recs = [card('2026-11-16', '09:00', '18:10'), card('2026-11-17', '09:00', '17:00'), card('2026-11-19', '10:00', '16:00')];
  const nets = o => A.buildDays(recs, o).map(d => [d.date.slice(5), d.net]);
  assert.deepEqual(nets(fixed), [['11-19', -30], ['11-17', -30], ['11-16', -20]]);
  assert.deepEqual(nets(flex), [['11-19', -180], ['11-17', -60], ['11-16', -20]]);
  assert.equal(A.fmtHm(-20), '−0h20'); assert.equal(A.fmtHm(-180), '−3h00'); assert.equal(A.fmtHm(90), '1h30');
  assert.equal(A.monthReport(A.buildDays(recs, flex), '2026-11', '2026-11-23', flex).net, -260);
  assert.equal(A.fmtHours(-260), '-4.3');
});

test('考勤页每天卡片和时间轴都显示带符号的净加班，不再用扣除前的加班', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../renderer/company-attendance-page.js'), 'utf8');
  assert.ok(!/'\+' \+ hm\(x\.ot\)/.test(src), 'v5.6.73 的写法：固定制每天显示「+扣除前加班」，早走也是正数');
  assert.ok(!/Math\.abs\([^)]*\.net\b/.test(src), '净加班不取绝对值');
  assert.equal((src.match(/signedNet\(x\)/g) || []).length, 2, '每天卡片、时间轴两处');
});

test('#184 考勤设置：标准工时制与弹性工作制分组分隔，「核心时段」改叫「弹性制必在时段」并带说明，界面不再出现旧名', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/company-attendance-page.js'), 'utf8');
  assert.doesNotMatch(src, /核心时段/);
  // 12-08 起最上面多了「计算口径」一组（按公司班次 / 自己设定），标准工时制随之加分隔线。
  assert.match(src, /<h3 class="att-group">计算口径<\/h3>/);
  assert.match(src, /<h3 class="att-group att-group-sep">标准工时制<\/h3>/);
  assert.match(src, /<h3 class="att-group att-group-sep">弹性工作制（可选/);
  assert.match(src, /弹性制必在时段\$\{[^}]*iconHintHtml\('弹性制必在时段/, '名字旁带 ⓘ 说明');
  assert.ok(src.includes('只在勾选弹性工作制后使用') && src.includes('不参与加班计算、不另扣时间'), '说明写清用途');
  const calc = require('../core/attendance-calc');
  const bad = calc.normalizeFlex({ on: true, coreStart: '16:00', coreEnd: '10:00', dailyHours: 8 });
  assert.equal(bad.ok, false); assert.match(bad.error, /弹性制必在时段/);
});
