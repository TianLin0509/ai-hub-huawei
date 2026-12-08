'use strict';
// 考勤按公司班次与请假公干单据计算（2026-12-08）。样例取自公司考勤页 12-08 真机只读实测的字段形状，数值为本人真实例子：
//   班次 FLXG：标准 8 小时，休息 12:30–14:00、17:30–18:00，必在 09:00–17:30；
//   11-13 打卡 08:00–21:48 → 官方算法 11h48，余 +3h48（11-17 对账同值）；
//   11-03 打卡 09:29 起，另有 09:00–09:29 请假单 → 满 8 小时、不算晚到；
//   11-17～11-20 整天公干。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../core/attendance-calc');
const X = require('../core/company-attendance/extras');
const { CompanyAttendance, shiftModeOf } = require('../core/company-attendance/service');
const { captureWithEdge } = require('../main/company-attendance-edge');

const SHIFT_JSON = { status: 200, data: { hrId: 1, lastName: '某人', employeeNumber: '000', departmentDTO: { departmentChineseName: '某部' }, shiftInformationDTO: {
  shiftCode: 'FLXG', shiftName: 'China/Flex,Work:08:00-17:30,Rest:12:30-14:00/17:30-18:00,Core:09:00-17:30,Card: 05:00-04:59', shiftDuration: 8,
  standardStartTime: '08:00', standardEndTime: '17:30', workCoreTimeStart: '09:00', workCoreTimeEnd: '17:30', restStartTime: '12:30', restEndTime: '14:00',
  shiftType: '弹性班次', shiftTypeCode: '1', scheduling: false } }, ok: true };
const form = (date, cat, name, s, e, status = '已生效') => ({ date, formTypes: [{ formId: null, attendanceCategory: cat, attendanceCategoryName: name, startDateTime: s, endDateTime: e, restStartTime: null, restEndTime: null, statusDescription: status }] });
const FORMS_NOV = { status: 200, data: [
  form('2026-11-03', 'Leave', '请假', '2026-11-03 09:00', '2026-11-03 09:29'),
  ...['17', '18', '19', '20'].map((d) => form(`2026-11-${d}`, 'BusinessTrip', '外出公干', '2026-11-17', '2026-11-20')),
], ok: true };
const STATS_NOV = { status: 200, data: { leaveDays: 0.2208, overtimeHours: 8.0, businessTripDays: 4.0, remoteWorkDays: 0, forgotClockCardTimes: 0, oweHours: 0 }, ok: true };
const card = (d, a, b = a) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });

test('班次：结构化字段 + 班次名里的第二段休息都读出来，不留姓名工号部门', () => {
  const s = X.parseShift(SHIFT_JSON);
  assert.deepEqual(s.rests, [['12:30', '14:00'], ['17:30', '18:00']]);
  assert.equal(s.duration, 8); assert.equal(s.flexible, true); assert.equal(s.code, 'FLXG');
  assert.equal(s.coreStart, '09:00'); assert.equal(s.coreEnd, '17:30');
  assert.ok(!JSON.stringify(s).includes('某人') && !JSON.stringify(s).includes('某部'));
  assert.equal(X.parseShift({ data: { shiftInformationDTO: { shiftDuration: 'x' } } }), null, '读不出关键字段返回 null');
});

test('单据：按时段的保留时刻，只有日期的算整天，撤销的不算', () => {
  const f = X.parseForms({ data: [...FORMS_NOV.data, form('2026-11-26', 'Leave', '请假', '2026-11-26 14:00', '2026-11-26 17:30', '已撤销')] });
  assert.deepEqual(f['2026-11-03'], [{ cat: 'Leave', label: '请假', from: '09:00', to: '09:29', allDay: false, status: '已生效' }]);
  assert.equal(f['2026-11-18'][0].allDay, true);
  assert.equal(f['2026-11-26'], undefined);
});

test('统计：月份取自请求体，数值原样保留', () => {
  const s = X.parseStats(STATS_NOV, JSON.stringify({ startDate: '2026-11-01', endDate: '2026-11-30' }));
  assert.deepEqual(s, { month: '2026-11', leaveDays: 0.2208, overtimeHours: 8, businessTripDays: 4, remoteWorkDays: 0, forgotClockCardTimes: 0, oweHours: 0 });
  assert.equal(X.parseStats(STATS_NOV, '{}'), null, '不知道是哪个月就不存');
});

test('单据合并：同一个月重新读到时整月替换（撤销的单据会消失），别的月份保留', () => {
  const old = { '2026-10-09': [{ label: '请假' }], '2026-11-05': [{ label: '请假' }] };
  const m = X.mergeForms(old, [{ range: ['2026-11-01', '2026-11-30'], days: { '2026-11-03': [{ label: '请假' }] } }]);
  assert.deepEqual(Object.keys(m).sort(), ['2026-10-09', '2026-11-03']);
});

function shiftOpts(extra = {}) {
  const rules = A.rulesFromShift(X.parseShift(SHIFT_JSON));
  return { rules: A.calcRules(rules), forms: X.parseForms(FORMS_NOV), ...extra };
}
const day = (days, d) => days.find((x) => x.date === d);

test('按公司班次：11-13 打卡 08:00–21:48 → 计工时 11h48、净 +3h48（和官方算法手算一致）', () => {
  const d = day(A.buildDays([card('2026-11-13', '08:00', '21:48')], shiftOpts()), '2026-11-13');
  assert.equal(d.worked, 11 * 60 + 48); assert.equal(d.net, 3 * 60 + 48);
  // 旧口径（午休 1 小时）会多算半小时：这正是 11-17 对账「每个工作日固定差 0.5 小时」的来源。
  const old = day(A.buildDays([card('2026-11-13', '08:00', '21:48')], { rules: A.calcRules(A.rulesFromWorkTime({}, { on: true })) }), '2026-11-13');
  assert.equal(old.net - d.net, 30);
});

test('请假单补上了晚到的那段：11-03 09:29 才打卡、09:00–09:29 请假 → 满 8 小时、不标晚到', () => {
  const d = day(A.buildDays([card('2026-11-03', '09:29', '19:00')], shiftOpts()), '2026-11-03');
  assert.equal(d.worked, 8 * 60); assert.equal(d.net, 0);
  assert.equal(d.coreLate, false); assert.deepEqual(d.forms, ['请假']);
  const noForm = day(A.buildDays([card('2026-11-03', '09:29', '19:00')], shiftOpts({ forms: {} })), '2026-11-03');
  assert.equal(noForm.net, -29); assert.equal(noForm.coreLate, true);
});

test('整天公干：只打了一次卡也按满标准工时，不标缺卡、不扣', () => {
  const d = day(A.buildDays([card('2026-11-17', '10:00')], shiftOpts()), '2026-11-17');
  assert.equal(d.singlePunch, false); assert.equal(d.worked, 480); assert.equal(d.net, 0); assert.equal(d.formFull, true);
  const m = A.summarize(A.buildDays([card('2026-11-17', '10:00'), card('2026-11-13', '08:00', '21:48')], shiftOpts()));
  assert.equal(m.formDays, 1); assert.equal(m.singlePunchDays, 0);
});

test('半天假：上午打卡、下午请假，合起来再扣休息段', () => {
  const forms = { '2026-11-24': [{ label: '请假', from: '14:00', to: '17:30', allDay: false }] };
  const d = day(A.buildDays([card('2026-11-24', '08:30', '12:30')], shiftOpts({ forms })), '2026-11-24');
  assert.equal(d.worked, 4 * 60 + 3.5 * 60); assert.equal(d.net, -30);
});

test('周末加班扣的是本人班次的休息段：休息 12:30–13:30 + 17:30–18:00 的班次，09:06–18:08 → 7h32（和 WePunch 的 7.533 一致）', () => {
  const sh = X.parseShift({ data: { shiftInformationDTO: { ...SHIFT_JSON.data.shiftInformationDTO, restEndTime: '13:30', shiftName: 'X,Rest:12:30-13:30/17:30-18:00' } } });
  const d = day(A.buildDays([card('2026-11-15', '09:06', '18:08'), card('2026-11-14', '08:54', '19:12')], { rules: A.calcRules(A.rulesFromShift(sh)) }), '2026-11-15');
  assert.equal(d.kind, 'weekend'); assert.equal(d.ot, 7 * 60 + 32);
  const d2 = day(A.buildDays([card('2026-11-14', '08:54', '19:12')], { rules: A.calcRules(A.rulesFromShift(sh)) }), '2026-11-14');
  assert.equal(d2.ot, 8 * 60 + 48, '08:54–19:12 → 8.8 小时');
});

test('计算口径：没改过时间的默认按公司班次；改过时间或开过弹性制的保持自己设定', () => {
  assert.equal(shiftModeOf({}), 'auto');
  assert.equal(shiftModeOf({ workTime: { ...A.DEFAULT_WORK_TIME } }), 'auto', '只点过保存、存的是默认值');
  assert.equal(shiftModeOf({ workTime: { ...A.DEFAULT_WORK_TIME, amStart: '08:30' } }), 'manual');
  assert.equal(shiftModeOf({ flex: { on: true } }), 'manual');
  assert.equal(shiftModeOf({ shiftMode: 'auto', flex: { on: true } }), 'auto', '明确选过的以选的为准');
});

function svc() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-shift-'));
  return new CompanyAttendance({ dataDir, noTimer: true, now: () => new Date('2026-11-27T10:00:00'), accountEmail: () => 'someone@corp.example',
    edgeCapture: async () => ({ ok: true, via: 'edge', records: [card('2026-11-13', '08:00', '21:48')], holidays: [],
      extras: { shift: X.parseShift(SHIFT_JSON), forms: [{ range: ['2026-11-01', '2026-11-30'], days: X.parseForms(FORMS_NOV) }], stats: [X.parseStats(STATS_NOV, { startDate: '2026-11-01' })] } }) });
}

test('服务：读到班次、单据、统计后存本机，状态里的口径自动换成公司班次；手动时仍用自己设定', async () => {
  const s = svc();
  assert.equal(s.status().rules.company, undefined, '没读到班次前用原来的设置');
  const r = await s.sync();
  assert.equal(r.ok, true);
  const st = s.status();
  assert.equal(st.rules.company, true); assert.equal(st.rules.dailyRequired, 480);
  assert.equal(st.shift.code, 'FLXG'); assert.ok(st.shift.fetchedAt);
  assert.equal(st.forms['2026-11-03'][0].label, '请假');
  assert.equal(st.companyStats['2026-11'].businessTripDays, 4);
  s.setSettings({ shiftMode: 'manual' });
  assert.equal(s.status().rules.company, undefined);
});

// 假的无头 Edge：导航后依次「发出」班次、单据、统计请求；点「打卡记录」后给打卡；点「上个月」后给上个月的单据与统计。
function fakeEdge() {
  let onEvent = null, rid = 0;
  const bodies = new Map();
  const emit = (url, json, post) => {
    const id = String(++rid);
    bodies.set(id, JSON.stringify(json));
    onEvent({ method: 'Network.requestWillBeSent', params: { requestId: id, request: { url, postData: post ? JSON.stringify(post) : undefined } } });
    onEvent({ method: 'Network.responseReceived', params: { requestId: id, response: { url, mimeType: 'application/json' } } });
    onEvent({ method: 'Network.loadingFinished', params: { requestId: id } });
  };
  const B = 'https://hr.corp.example/eks/attendanceDocument/attendanceDocument/services/v1/attendance/';
  return {
    launch: async () => ({ port: 1, closed: false, close: async () => {} }),
    fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://x' }],
    connect: async (_ws, o) => { onEvent = o.onEvent; return { closed: false, close() {}, send: async (method, params) => {
      if (method === 'Network.getResponseBody') return { result: { body: bodies.get(params.requestId), base64Encoded: false } };
      if (method === 'Page.navigate') {
        setTimeout(() => { emit(B + 'employeeController/queryEmployeeInfo', SHIFT_JSON, { locale: 'zh' }); emit(B + 'homePage/getAttendanceStatistics', { data: { ...STATS_NOV.data, oweHours: 0 } }, { startDate: '2026-12-01', endDate: '2026-12-31' }); emit(B + 'mobileController/queryFormTypeByMonth', { data: [] }, { startDate: '2026-12-01', endDate: '2026-12-31' }); }, 5);
        return { result: {} };
      }
      if (method === 'Runtime.evaluate') {
        const e = String(params.expression);
        if (e.includes('els[0].click()')) { setTimeout(() => emit('https://hr.corp.example/attendanceCompanion/services/attendance/card/queryCardRecord', [card('2026-12-07', '08:10', '20:00')]), 5); return { result: { result: { value: true } } }; }
        if (e.includes('prev-btn')) { setTimeout(() => { emit(B + 'homePage/getAttendanceStatistics', STATS_NOV, { startDate: '2026-11-01', endDate: '2026-11-30' }); emit(B + 'mobileController/queryFormTypeByMonth', FORMS_NOV, { startDate: '2026-11-01', endDate: '2026-11-30' }); }, 20); return { result: { result: { value: true } } }; }
        return { result: { result: { value: { host: 'hr.corp.example', hasCardTab: true } } } };
      }
      return { result: {} };
    } }; },
  };
}

test('无头 Edge 通道：顺带接住本月与上个月的班次、单据、统计（点一次日历「上个月」）', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 20000, pollMs: 20, env: {}, find: () => 'msedge.exe', ...fakeEdge() });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.records.length, 1);
  assert.equal(r.extras.shift.code, 'FLXG');
  assert.deepEqual(r.extras.forms.map((f) => f.range[0]), ['2026-12-01', '2026-11-01']);
  assert.deepEqual(r.extras.stats.map((s) => s.month), ['2026-12', '2026-11']);
  assert.equal(r.extras.forms[1].days['2026-11-03'][0].to, '09:29');
});

// ---- 审查 r1（Antigravity）必改点的回归 ----
test('审查必改 2：跨天按时段的请假不把夜里算成工时（中间日按整天，首尾两天裁到班次上下班）', () => {
  const f = X.parseForms({ data: ['10', '11', '12'].map((d) => form(`2026-11-${d}`, 'Leave', '请假', '2026-11-10 14:00', '2026-11-12 12:00')) });
  assert.equal(f['2026-11-11'][0].allDay, true);
  const days = A.buildDays([card('2026-11-10', '08:30', '12:30'), card('2026-11-11', '10:00'), card('2026-11-12', '14:00', '17:30')], shiftOpts({ forms: f }));
  // 10 日：08:30–12:30 打卡 + 14:00–17:30 请假 = 4h + 3.5h = 7.5h → −0.5h；11 日整天；12 日：08:00–12:00 请假 + 14:00–17:30 = 7.5h → −0.5h。
  assert.equal(day(days, '2026-11-10').net, -30);
  assert.equal(day(days, '2026-11-11').net, 0);
  assert.equal(day(days, '2026-11-12').net, -30);
  assert.ok(A.formsOfDay(f, '2026-11-12', [480, 1050]).segs.every(([a]) => a >= 480), '时间轴不画到 05:00 之前');
});

test('审查必改 3：只打一次卡 + 短时段单据，仍按缺卡不计不扣，不倒扣 8 小时', () => {
  const forms = { '2026-11-03': [{ label: '请假', from: '09:00', to: '09:29', allDay: false }], '2026-11-04': [{ label: '请假', from: '12:30', to: '13:30', allDay: false }] };
  const days = A.buildDays([card('2026-11-03', '09:29'), card('2026-11-04', '09:00')], shiftOpts({ forms }));
  for (const d of days) { assert.equal(d.singlePunch, true, d.date); assert.equal(d.net, 0, d.date); assert.equal(d.owe, 0, d.date); }
  // 单据自己就满 8 小时（例：请了一整个上班时段）的，照常按满算。
  const full = { '2026-11-05': [{ label: '请假', from: '08:00', to: '18:00', allDay: false }] };
  const d5 = day(A.buildDays([card('2026-11-05', '18:00')], shiftOpts({ forms: full })), '2026-11-05');
  assert.equal(d5.singlePunch, false); assert.equal(d5.net, 0);
});

test('审查必改 4：加班申请、补卡等单据不算工时；接口报错包不清空已存的单据与统计', () => {
  const f = X.parseForms({ data: [form('2026-11-06', 'Overtime', '加班', '2026-11-06 18:00', '2026-11-06 22:00'), { date: '2026-11-07', formTypes: [{ attendanceCategory: 'ForgotClockCard', attendanceCategoryName: '补卡', startDateTime: null, endDateTime: null, statusDescription: '已生效' }] }, form('2026-11-09', 'Leave', '请假', '2026-11-09 09:00', '2026-11-09 10:00', '草稿')] });
  assert.deepEqual(f, {});
  const acc = { forms: [], stats: [] };
  assert.equal(X.collect(acc, 'x/queryFormTypeByMonth', { status: 500, ok: false, data: [] }, { startDate: '2026-11-01', endDate: '2026-11-30' }), false);
  assert.equal(X.collect(acc, 'x/getAttendanceStatistics', { status: 500, ok: false, data: {} }, { startDate: '2026-11-01' }), false);
  assert.equal(X.parseShift({ ok: false, status: 500, data: SHIFT_JSON.data }), null);
  assert.deepEqual(X.mergeForms({ '2026-11-03': [{ label: '请假' }] }, acc.forms), { '2026-11-03': [{ label: '请假' }] });
});

test('审查建议 1：休息段有重叠时合并后只扣一次', () => {
  const r = A.rulesFromShift({ start: '08:00', end: '17:30', duration: 8, rests: [['12:30', '14:00'], ['12:30', '13:30'], ['17:30', '18:00']] });
  assert.deepEqual(r.breaks, [[750, 840], [1050, 1080]]);
  assert.equal(A.rulesFromShift({ start: '17:30', end: '08:00', duration: 8 }), null);
});

function edgeWith({ shift = true, card: giveCard = true, login = false, prevBtn = true } = {}) {
  const f = fakeEdge();
  const conn = f.connect;
  f.connect = async (ws, o) => {
    const c = await conn(ws, { onEvent: (m) => { if (!shift && /queryEmployeeInfo|getAttendanceStatistics|queryFormTypeByMonth/.test(m.params?.request?.url || m.params?.response?.url || '')) return; o.onEvent(m); } });
    const send = c.send;
    return { ...c, send: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        const e = String(params.expression);
        if (e.includes('els[0].click()') && !giveCard) return { result: { result: { value: true } } };
        if (e.includes('prev-btn') && !prevBtn) return { result: { result: { value: false } } };
        if (login && !e.includes('prev-btn') && !e.includes('els[0].click()')) return { result: { result: { value: { host: 'login.corp.example', hasPassword: true } } } };
      }
      return send(method, params);
    } };
  };
  return f;
}

test('审查必改 1：读到打卡但没读到补充数据时没有假报错；读到补充数据但停在登录页时仍报要登录', async () => {
  const ok = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 20000, pollMs: 20, env: {}, find: () => 'msedge.exe', ...edgeWith({ shift: false, prevBtn: false }) });
  assert.equal(ok.ok, true); assert.equal(ok.error, ''); assert.equal(ok.extras, undefined);
  const lg = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 20000, pollMs: 20, loginGraceMs: 100, env: {}, find: () => 'msedge.exe', ...edgeWith({ card: false, login: true }) });
  assert.equal(lg.ok, false); assert.equal(lg.needsLogin, true); assert.match(lg.error, /需要登录/);
  assert.equal(lg.extras.shift.code, 'FLXG', '已读到的班次照样带回');
});

test('审查必改 5：没有可用的「上个月」按钮时不多等', async () => {
  const t0 = Date.now();
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 20000, pollMs: 20, env: {}, find: () => 'msedge.exe', ...edgeWith({ prevBtn: false }) });
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 < 1500, `用了 ${Date.now() - t0} ms`);
});
