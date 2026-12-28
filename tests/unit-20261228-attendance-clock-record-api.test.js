'use strict';
// 2026-12-28 考勤打卡记录接口改名回归测试（只用 corp.example 假数据，零真实凭据）：
// 1. captureWithEdge 接住 applyClock/queryClockRecord 8 天数组（含周日 null 空行）— 旧码 f296d3c29 必败；
// 2. 旧接口 card/queryCardRecord 保持 100% 兼容；
// 3. CompanyAttendance Hub 窗口路径识别 queryClockRecord 且 browserOpts.clickUnless 命中它；
// 4. 未来改名接口经 looksLikeCardRecords 兜底识别，并严格拒绝假期/单据/员工/字典接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { captureWithEdge } = require('../main/company-attendance-edge');
const svcMod = require('../core/company-attendance/service');
const { CompanyAttendance } = svcMod;

const EIGHT_DAYS = [
  { attendanceDate: '2026-12-21', clockInDate: '2026-12-21', earlyClockInTime: '08:45', lateClockInTime: '19:10', earlyClockTag: '智,S', lateClockTag: '智,S' },
  { attendanceDate: '2026-12-22', clockInDate: '2026-12-22', earlyClockInTime: '08:50', lateClockInTime: '19:20', earlyClockTag: '智,S', lateClockTag: '智,S' },
  { attendanceDate: '2026-12-23', clockInDate: '2026-12-23', earlyClockInTime: '08:55', lateClockInTime: '20:05', earlyClockTag: '智,S', lateClockTag: '智,S' },
  { attendanceDate: '2026-12-24', clockInDate: '2026-12-24', earlyClockInTime: '08:40', lateClockInTime: '19:00', earlyClockTag: '智,S', lateClockTag: '智,S' },
  { attendanceDate: '2026-12-25', clockInDate: '2026-12-25', earlyClockInTime: '08:42', lateClockInTime: '18:30', earlyClockTag: '智,S', lateClockTag: '智,S' },
  { attendanceDate: '2026-12-26', clockInDate: '2026-12-26', earlyClockInTime: null, lateClockInTime: null, earlyClockTag: null, lateClockTag: null },
  { attendanceDate: '2026-12-27', clockInDate: '2026-12-27', earlyClockInTime: null, lateClockInTime: null, earlyClockTag: null, lateClockTag: null },
  { attendanceDate: '2026-12-28', clockInDate: '2026-12-28', earlyClockInTime: '08:38', lateClockInTime: '08:38', earlyClockTag: '智,S', lateClockTag: '智,S' },
];

const HOLIDAY_DATA = [{ holidayDate: '2026-10-01', holidayName: '国庆节' }];
const FORM_DATA = [{ attendanceDate: '2026-12-22', formType: 'leave', formStatus: 'approved' }];
const EMPLOYEE_DATA = { employeeNumber: '000001', name: 'Test User' };
const LOOKUP_DATA = [{ lookupCode: 'LEAVE', lookupName: '请假' }];

function fakeEdge(responses) {
  let onEvent = null, rid = 0;
  const bodies = new Map();
  const emit = (url, status, json) => {
    const id = String(++rid);
    bodies.set(id, JSON.stringify(json));
    onEvent({ method: 'Network.requestWillBeSent', params: { requestId: id, type: 'XHR', request: { url } } });
    onEvent({ method: 'Network.responseReceived', params: { requestId: id, response: { url, status, mimeType: 'application/json' } } });
    onEvent({ method: 'Network.loadingFinished', params: { requestId: id } });
  };
  return {
    find: () => 'msedge.exe',
    launch: async () => ({ port: 1, closed: false, close: async () => {} }),
    fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1/page' }],
    connect: async (_ws, o) => {
      onEvent = o.onEvent;
      return {
        closed: false,
        close() {},
        send: async (method, params) => {
          if (method === 'Network.getResponseBody') return { result: { body: bodies.get(params.requestId), base64Encoded: false } };
          if (method === 'Page.navigate') {
            setTimeout(() => {
              for (const [u, s, body] of responses) emit(u, s, body);
            }, 5);
            return { result: {} };
          }
          if (method === 'Runtime.evaluate') {
            const e = String(params.expression);
            if (e.includes('const words =')) return { result: { result: { value: { labels: ['打卡记录', '我的考勤'], titleWords: ['考勤'] } } } };
            if (e.includes('els[0].click()')) return { result: { result: { value: true } } };
            if (e.includes('prev-btn')) return { result: { result: { value: false } } };
            return { result: { result: { value: { host: 'hr.corp.example', path: '/apps/attendanceflow/#/myAttendance', title: '考勤', textLength: 500, hasCardTab: true } } } };
          }
          return { result: {} };
        },
      };
    },
  };
}

test('1. captureWithEdge 接收新接口 applyClock/queryClockRecord 的 8 天数组（含周日 null 空行）', async () => {
  const r = await captureWithEdge({
    url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance',
    timeoutMs: 400,
    pollMs: 20,
    env: {},
    ...fakeEdge([
      ['https://hr.corp.example/attendanceDocument/homePage/queryHolidayCalendarDetails', 200, HOLIDAY_DATA],
      ['https://hr.corp.example/attendanceCompanion/services/attendance/applyClock/queryClockRecord', 200, EIGHT_DAYS],
    ]),
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.records.length, 8);
  assert.equal(r.records[6].attendanceDate, '2026-12-27');
  assert.equal(r.records[6].earlyClockInTime, null);
  assert.equal(r.holidays.length, 1);
});

test('2. 旧接口 card/queryCardRecord 仍保持 100% 兼容', async () => {
  const r = await captureWithEdge({
    url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance',
    timeoutMs: 400,
    pollMs: 20,
    env: {},
    ...fakeEdge([
      ['https://hr.corp.example/attendanceCompanion/services/attendance/card/queryCardRecord', 200, EIGHT_DAYS],
    ]),
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.records.length, 8);
});

test('3. CompanyAttendance Hub 窗口路径识别 queryClockRecord 且 clickUnless 命中该接口', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-clock-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let capturedReq = null;
  const svc = new CompanyAttendance({
    dataDir: dir,
    noTimer: true,
    now: () => new Date('2026-12-28T11:30:00'),
    accountEmail: () => 'demo@corp.example',
    browser: {
      capture: async (req) => {
        capturedReq = req;
        return {
          json: [
            { url: 'https://hr.corp.example/attendanceDocument/homePage/queryHolidayCalendarDetails', json: HOLIDAY_DATA },
            { url: 'https://hr.corp.example/attendanceCompanion/services/attendance/applyClock/queryClockRecord', json: EIGHT_DAYS },
          ],
        };
      },
    },
  });
  const res = await svc.sync({ reason: 'manual' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.via, 'hub');
  assert.equal(res.page, 'attendance');
  assert.equal(res.got, 8);
  assert.ok(capturedReq.clickUnless instanceof RegExp);
  assert.equal(capturedReq.clickUnless.test('https://hr.corp.example/attendanceCompanion/services/attendance/applyClock/queryClockRecord'), true);
  assert.equal(capturedReq.clickUnless.test('https://hr.corp.example/attendanceCompanion/services/attendance/card/queryCardRecord'), true);
});

test('4. 未来改名接口经 looksLikeCardRecords 兜底识别，并严格拒绝非打卡接口', async t => {
  assert.equal(typeof svcMod.looksLikeCardRecords, 'function', 'service 应导出 looksLikeCardRecords');
  const { looksLikeCardRecords } = svcMod;

  // 正常 8 天与全周休假（全 null）均应识别
  assert.equal(looksLikeCardRecords(EIGHT_DAYS), true);
  const fullRestWeek = [
    { attendanceDate: '2026-12-26', earlyClockInTime: null, lateClockInTime: null },
    { attendanceDate: '2026-12-27', earlyClockInTime: null, lateClockInTime: null },
  ];
  assert.equal(looksLikeCardRecords(fullRestWeek), true, '全周休假全 null 时按属性存在性识别');

  // 严格拒绝非打卡接口数据结构
  assert.equal(looksLikeCardRecords(HOLIDAY_DATA), false, '拒绝 queryHolidayCalendarDetails');
  assert.equal(looksLikeCardRecords([{ attendanceDate: '2026-12-26', holidayDate: '2026-12-26', earlyClockInTime: null }]), false, '含 holidayDate 必须拒绝');
  assert.equal(looksLikeCardRecords(FORM_DATA), false, '拒绝 queryFormTypeByMonth');
  assert.equal(looksLikeCardRecords(EMPLOYEE_DATA), false, '拒绝 queryEmployeeInfo');
  assert.equal(looksLikeCardRecords(LOOKUP_DATA), false, '拒绝 queryLookupByEmployee');
  assert.equal(looksLikeCardRecords([]), false, '拒绝空数组');
  assert.equal(looksLikeCardRecords([{ attendanceDate: 'invalid', earlyClockInTime: '09:00' }]), false, '拒绝非法日期格式');

  // captureWithEdge 兜底识别未来改名接口，且不被前面的干扰接口误触发
  const edgeRes = await captureWithEdge({
    url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance',
    timeoutMs: 400,
    pollMs: 20,
    env: {},
    ...fakeEdge([
      ['https://hr.corp.example/attendanceDocument/homePage/queryHolidayCalendarDetails', 200, HOLIDAY_DATA],
      ['https://hr.corp.example/attendanceDocument/services/v1/attendance/queryFormTypeByMonth', 200, FORM_DATA],
      ['https://hr.corp.example/attendanceDocument/services/v1/attendance/queryEmployeeInfo', 200, EMPLOYEE_DATA],
      ['https://hr.corp.example/attendanceDocument/services/v1/attendance/queryLookupByEmployee', 200, LOOKUP_DATA],
      ['https://hr.corp.example/attendanceCompanion/services/attendance/clockV2/listDaily', 200, { data: EIGHT_DAYS }],
    ]),
  });
  assert.equal(edgeRes.ok, true, edgeRes.error);
  assert.equal(edgeRes.records.length, 8);

  // CompanyAttendance Hub 窗口路径同样支持兜底识别未来改名接口
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-clock-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const svc = new CompanyAttendance({
    dataDir: dir,
    noTimer: true,
    now: () => new Date('2026-12-28T11:30:00'),
    accountEmail: () => 'demo@corp.example',
    browser: {
      capture: async () => ({
        json: [
          { url: 'https://hr.corp.example/attendanceDocument/homePage/queryHolidayCalendarDetails', json: HOLIDAY_DATA },
          { url: 'https://hr.corp.example/attendanceDocument/services/v1/attendance/queryFormTypeByMonth', json: FORM_DATA },
          { url: 'https://hr.corp.example/attendanceDocument/services/v1/attendance/queryEmployeeInfo', json: EMPLOYEE_DATA },
          { url: 'https://hr.corp.example/attendanceDocument/services/v1/attendance/queryLookupByEmployee', json: LOOKUP_DATA },
          { url: 'https://hr.corp.example/attendanceCompanion/services/attendance/clockV2/listDaily', json: EIGHT_DAYS },
        ],
      }),
    },
  });
  const hubRes = await svc.sync({ reason: 'manual' });
  assert.equal(hubRes.ok, true, hubRes.error);
  assert.equal(hubRes.page, 'attendance');
  assert.equal(hubRes.got, 8);
});

test('5. 审查中危 1 回归：业务失败包不误记成功且 65 分钟后可常规重试；先败后成仍取 8 天；合法空数组仍成功；CARD_API 边界防误伤', async t => {
  const { CARD_API } = svcMod;
  const CLOCK_URL = 'https://hr.corp.example/attendanceCompanion/services/attendance/applyClock/queryClockRecord';
  const BAD_BODY = { ok: false, status: 500, data: [] };

  // 5a. CARD_API 边界匹配：兼容路径与查询串，拒绝 queryClockRecordException
  assert.equal(CARD_API.test('queryCardRecord'), true);
  assert.equal(CARD_API.test('/queryCardRecord'), true);
  assert.equal(CARD_API.test(`${CLOCK_URL}?page=1`), true);
  assert.equal(CARD_API.test('https://hr.corp.example/attendanceCompanion/services/attendance/applyClock/queryClockRecordException'), false);

  // 5b. Edge 路径单独收到业务失败包：失败且记录出错接口，不写 lastSuccessDay，65 分钟后 shouldRun() 为 true
  const edgeFail = await captureWithEdge({
    url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance',
    timeoutMs: 250,
    pollMs: 20,
    env: {},
    ...fakeEdge([[CLOCK_URL, 200, BAD_BODY]]),
  });
  assert.equal(edgeFail.ok, false);
  assert.match(edgeFail.error, /返回无数据（500）/);

  const dirEdge = fs.mkdtempSync(path.join(os.tmpdir(), 'att-err-edge-'));
  t.after(() => fs.rmSync(dirEdge, { recursive: true, force: true }));
  let nowEdge = new Date('2026-12-28T11:30:00');
  const svcEdge = new CompanyAttendance({
    dataDir: dirEdge, noTimer: true, now: () => nowEdge, accountEmail: () => 'demo@corp.example',
    edgeCapture: async () => edgeFail,
  });
  const syncEdge = await svcEdge.sync({ reason: 'daily' });
  assert.equal(syncEdge.ok, false);
  assert.equal(svcEdge.read('state', {}).lastSuccessDay, undefined);
  nowEdge = new Date('2026-12-28T12:35:00');
  assert.equal(svcEdge.shouldRun(), true, 'Edge 遇业务失败包 65 分钟后允许常规重试');

  // 5c. Hub 窗口路径单独收到业务失败包：失败且不写 lastSuccessDay，65 分钟后 shouldRun() 为 true
  const dirHub = fs.mkdtempSync(path.join(os.tmpdir(), 'att-err-hub-'));
  t.after(() => fs.rmSync(dirHub, { recursive: true, force: true }));
  let nowHub = new Date('2026-12-28T11:30:00');
  const svcHub = new CompanyAttendance({
    dataDir: dirHub, noTimer: true, now: () => nowHub, accountEmail: () => 'demo@corp.example',
    browser: { capture: async () => ({ json: [{ url: CLOCK_URL, status: 200, json: BAD_BODY }] }) },
  });
  const syncHub = await svcHub.sync({ reason: 'daily' });
  assert.equal(syncHub.ok, false);
  assert.equal(svcHub.read('state', {}).lastSuccessDay, undefined);
  nowHub = new Date('2026-12-28T12:35:00');
  assert.equal(svcHub.shouldRun(), true, 'Hub 窗口遇业务失败包 65 分钟后允许常规重试');

  // 5d. 先收失败包、再收真实 8 天数组，两条路径均正常拿到 8 天
  const edgeRecover = await captureWithEdge({
    url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance',
    timeoutMs: 400,
    pollMs: 20,
    env: {},
    ...fakeEdge([
      [CLOCK_URL, 200, BAD_BODY],
      [CLOCK_URL, 200, EIGHT_DAYS],
    ]),
  });
  assert.equal(edgeRecover.ok, true, edgeRecover.error);
  assert.equal(edgeRecover.records.length, 8);

  const dirRec = fs.mkdtempSync(path.join(os.tmpdir(), 'att-err-rec-'));
  t.after(() => fs.rmSync(dirRec, { recursive: true, force: true }));
  const svcRec = new CompanyAttendance({
    dataDir: dirRec, noTimer: true, now: () => new Date('2026-12-28T11:30:00'), accountEmail: () => 'demo@corp.example',
    browser: {
      capture: async () => ({
        json: [
          { url: CLOCK_URL, status: 500, json: EIGHT_DAYS },
          { url: CLOCK_URL, status: 200, json: BAD_BODY },
          { url: CLOCK_URL, status: 200, json: EIGHT_DAYS },
        ],
      }),
    },
  });
  const recRes = await svcRec.sync({ reason: 'manual' });
  assert.equal(recRes.ok, true, recRes.error);
  assert.equal(recRes.got, 8);

  // 5e. 合法空数组 [] 与 { ok: true, status: 200, data: [] } 仍正常成功
  for (const okEmpty of [[], { ok: true, status: 200, data: [] }]) {
    const eOk = await captureWithEdge({
      url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance',
      timeoutMs: 400,
      pollMs: 20,
      env: {},
      ...fakeEdge([[CLOCK_URL, 200, okEmpty]]),
    });
    assert.equal(eOk.ok, true, eOk.error);
    assert.deepEqual(eOk.records, []);

    const dirEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'att-ok-empty-'));
    t.after(() => fs.rmSync(dirEmpty, { recursive: true, force: true }));
    const svcEmpty = new CompanyAttendance({
      dataDir: dirEmpty, noTimer: true, now: () => new Date('2026-12-28T11:30:00'), accountEmail: () => 'demo@corp.example',
      browser: { capture: async () => ({ json: [{ url: CLOCK_URL, status: 200, json: okEmpty }] }) },
    });
    const hOk = await svcEmpty.sync({ reason: 'manual' });
    assert.equal(hOk.ok, true, hOk.error);
    assert.equal(hOk.got, 0);
  }
});
