'use strict';
// #3168：刚开始用考勤的人，本月首屏只有最近几天；更早的日子补在日历里，补失败时页面上一个字都没有。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { viewModel, monthGap } = require('../renderer/company-attendance-page');
const { CompanyAttendance } = require('../core/company-attendance/service');
const { registerCompanyAttendanceIpc } = require('../main/ipc/company-attendance-handlers');

const rec = d => ({ date: '2026-12-' + d, first: '09:00', last: '20:00' });
const base = { today: '2026-12-25', records: ['17', '18', '21', '22', '23', '24'].map(rec), holidays: {}, forms: {}, lastResult: { ok: true },
  hicampus: { on: true, days: {}, lastResult: { ok: true } } };
const gap = patch => { const s = { ...base, ...patch }; return monthGap(s, viewModel(s)); };
const early = {}; for (const d of ['01', '02', '03', '04', '07', '08', '09', '10', '11', '14', '15', '16']) early['2026-12-' + d] = { first: '09:30', last: '20:00' };

test('补齐了：说清本月有几天在日历里，不报失败', () => {
  assert.deepEqual(gap({ hicampus: { on: true, days: early, lastResult: { ok: true } } }), { est: 12, blank: 0, fail: '' });
});
test('门禁没补上：说清缺几个工作日和原因', () => {
  assert.equal(gap({ hicampus: { on: true, days: {}, lastResult: { ok: false, error: '园区门户没有发出通行记录查询' } } }).fail, '本月有 12 个工作日没补上：园区门户没有发出通行记录查询');
  assert.match(gap({ hicampus: { on: true, days: {}, lastResult: { ok: false, needsLogin: true, error: 'x' } } }).fail, /需要登录 w3/);
});
test('考勤页读到一半被打断：给人话（含带通道/页名前缀的真实报错）；登录、域名失败另有提示，不重复', () => {
  assert.equal(gap({ lastResult: { ok: false, error: '临时页面未能完成操作' } }).fail, '上次读取考勤没成功：读到一半被打断了');
  assert.equal(gap({ lastResult: { ok: false, error: 'Edge：临时页面未能完成操作' } }).fail, '上次读取考勤没成功：读到一半被打断了');
  assert.equal(gap({ lastResult: { ok: false, error: '员工考勤页：Edge：临时页面未能完成操作；OD 考勤页：Edge：登录中心查询失败' } }).fail, '上次读取考勤没成功：读到一半被打断了');
  assert.equal(gap({ lastResult: { ok: false, error: 'Edge：临时页面未能完成操作；Hub 窗口：没截到打卡记录' } }).fail, '上次读取考勤没成功：Edge：临时页面未能完成操作；Hub 窗口：没截到打卡记录');
  assert.equal(gap({ lastResult: { ok: false, needsLogin: true, error: '需要登录' } }).fail, '');
  assert.equal(gap({ lastResult: { ok: false, dnsFail: true, error: '解析不到' } }).fail, '');
});
test('不打扰：正在读、关掉门禁估算、有单据的日子都不提示', () => {
  assert.equal(gap({ syncing: true, lastResult: { ok: false, error: 'x' } }).fail, '');
  assert.equal(gap({ hicampus: { on: false, days: {}, lastResult: { ok: false, error: 'x' } } }).fail, '');
  assert.equal(gap({ hicampus: { on: true, days: early, lastResult: { ok: false, error: 'x' } } }).fail, '');
});

function makeSyncIpc(t, { settings = {}, edgeCapture = null, edgeBrowser = null, browser = null, failedAgoMin = 10, initialHicampus = undefined, initialRecords = undefined } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-3168-sync-'));
  const now = new Date('2026-12-25T10:30:00.000Z');
  const prevAt = new Date(now.getTime() - failedAgoMin * 60 * 1000).toISOString();
  const svc = new CompanyAttendance({
    dataDir, noTimer: true, now: () => now, accountEmail: () => 'someone@corp.example',
    edgeCapture, edgeBrowser, browser,
  });
  svc.write('settings', { hicampus: true, ...settings });
  svc.write('records', initialRecords || ['17', '18', '21', '22', '23', '24'].map(rec));
  if (initialHicampus !== null) {
    svc.write('hicampus', initialHicampus || { v: 1, days: {}, months: {}, lastResult: { at: prevAt, reason: 'open', ok: false, error: '园区门户没有发出通行记录查询' } });
  }
  const handlers = new Map();
  registerCompanyAttendanceIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, () => svc, { dataDir });
  t.after(() => { svc.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { svc, sync: () => handlers.get('company-attendance:sync')(null, {}) };
}

test('P1 回归：OD 考勤页与 Hub 窗口兜底手动 sync 时，门禁上次失败未满 1 小时也补读一次并清掉缺口提示', async t => {
  // 1) OD 考勤页走通用 edgeBrowser，不顺路查门禁；手动点「重新读取」后应补调 hicampusSync(manual) 绕过 1 小时冷却。
  let odHcCalls = 0;
  const od = makeSyncIpc(t, {
    settings: { page: 'servicetime' },
    edgeBrowser: {
      capture: async () => ({
        json: [{ url: 'https://hr.corp.example/servicetime/v1/queryMyServiceTime', json: { data: { list: [
          { workDate: '2026-12-24', firstCardTime: '2026-12-24 09:00:00', lastCardTime: '2026-12-24 20:00:00' },
        ] } } }],
      }),
    },
    edgeCapture: async (req) => {
      if (req.hicampus) {
        odHcCalls += 1;
        return { ok: true, days: early, ranges: req.hicampus.ranges.map(r => ({ ...r, ok: true, total: 12, n: 12 })) };
      }
      return { ok: false, error: '不应走员工页' };
    },
  });
  const odStatus = await od.sync();
  assert.equal(odHcCalls, 1, 'OD 考勤页手动 sync 应补读 1 次门禁');
  assert.equal(odStatus.hicampus.lastResult.ok, true);
  assert.equal(monthGap(odStatus, viewModel(odStatus, new Date('2026-12-25T10:30:00.000Z'))).fail, '', '补读成功后缺口失败条消失');

  // 2) Hub 窗口兜底路径（员工页 Edge 不可用，退回 Hub 窗口读到打卡）：同样不顺路查门禁，手动 sync 后应补调一次门禁。
  let hubHcCalls = 0;
  const hub = makeSyncIpc(t, {
    edgeCapture: async (req) => {
      if (req.hicampus) {
        hubHcCalls += 1;
        return { ok: true, days: early, ranges: req.hicampus.ranges.map(r => ({ ...r, ok: true, total: 12, n: 12 })) };
      }
      return { ok: false, unavailable: true, error: 'Edge 临时失败' };
    },
    browser: {
      capture: async () => ({
        json: [{ url: 'https://hr.corp.example/attendanceCompanion/services/attendance/card/queryCardRecord', json: [
          { attendanceDate: '2026-12-24', earlyClockInTime: '09:00', lateClockInTime: '20:00' },
        ] }],
      }),
    },
  });
  const hubStatus = await hub.sync();
  assert.equal(hubHcCalls, 1, 'Hub 窗口兜底手动 sync 应补读 1 次门禁');
  assert.equal(hubStatus.hicampus.lastResult.ok, true);

  // 3) 员工页正常顺路已读过门禁（即便本次顺路读门禁再次失败）：lastAt >= startedAt，不再二次拉起 Edge。
  let piggyCalls = 0, extraHcCalls = 0;
  const piggy = makeSyncIpc(t, {
    edgeCapture: async (req) => {
      if (req.hicampus) { extraHcCalls += 1; return { ok: true, days: {}, ranges: [] }; }
      const hr = { ok: true, records: [{ attendanceDate: '2026-12-24', earlyClockInTime: '09:00', lateClockInTime: '20:00' }] };
      const want = req.alsoHicampus ? await req.alsoHicampus(hr) : null;
      if (want) { piggyCalls += 1; hr.hicampus = { ok: false, error: '门禁本次仍失败' }; }
      return hr;
    },
  });
  await piggy.sync();
  assert.equal(piggyCalls, 1, '员工页顺路读了 1 次门禁');
  assert.equal(extraHcCalls, 0, '本轮已顺路读过门禁，不得再二次起 Edge');

  // 4) 考勤读取本身停在登录页或域名解析失败：不再白起一次门禁 Edge。
  let blockedHcCalls = 0;
  const blocked = makeSyncIpc(t, {
    edgeCapture: async (req) => {
      if (req.hicampus) { blockedHcCalls += 1; return { ok: true, days: {}, ranges: [] }; }
      return { ok: false, needsLogin: true, error: '需要登录' };
    },
  });
  await blocked.sync();
  assert.equal(blockedHcCalls, 0, '考勤需登录时不白起门禁 Edge');
});

test('P1-4（旧码必败）：手动刷新按本次是否已尝试去重，覆盖首次未读、昨日成功、昨日失败、当次已读、HR 需登录、数据已齐与开关关闭', async t => {
  const odCapture = {
    capture: async () => ({
      json: [{ url: 'https://hr.corp.example/servicetime/v1/queryMyServiceTime', json: { data: { list: [
        { workDate: '2026-12-24', firstCardTime: '2026-12-24 09:00:00', lastCardTime: '2026-12-24 20:00:00' },
      ] } } }],
    }),
  };

  // 1) 首次从未读过门禁（initialHicampus: null）-> 必须补读 1 次
  let firstCalls = 0;
  const firstRun = makeSyncIpc(t, {
    settings: { page: 'servicetime' },
    initialHicampus: null,
    edgeBrowser: odCapture,
    edgeCapture: async req => {
      if (req.hicampus) { firstCalls += 1; return { ok: true, days: early, ranges: req.hicampus.ranges.map(r => ({ ...r, ok: true, total: 12, n: 12 })) }; }
      return { ok: false, error: '不应走员工页' };
    },
  });
  const firstStatus = await firstRun.sync();
  assert.equal(firstCalls, 1, '首次未读门禁时手动刷新应补读 1 次');
  assert.equal(firstStatus.hicampus.lastResult.ok, true);

  // 2) 昨日成功但今日无首卡/历史仍缺 -> 必须补读 1 次
  let yestOkCalls = 0;
  const yestOk = makeSyncIpc(t, {
    settings: { page: 'servicetime' },
    initialHicampus: { v: 1, days: {}, months: {}, lastResult: { at: '2026-12-24T10:30:00.000Z', reason: 'open', ok: true, days: 0 } },
    edgeBrowser: odCapture,
    edgeCapture: async req => {
      if (req.hicampus) { yestOkCalls += 1; return { ok: true, days: early, ranges: req.hicampus.ranges.map(r => ({ ...r, ok: true, total: 12, n: 12 })) }; }
      return { ok: false, error: '不应走员工页' };
    },
  });
  await yestOk.sync();
  assert.equal(yestOkCalls, 1, '昨日成功但仍缺数据时手动刷新应补读 1 次');

  // 3) 昨日失败 -> 补读 1 次
  let yestFailCalls = 0;
  const yestFail = makeSyncIpc(t, {
    settings: { page: 'servicetime' },
    failedAgoMin: 24 * 60,
    edgeBrowser: odCapture,
    edgeCapture: async req => {
      if (req.hicampus) { yestFailCalls += 1; return { ok: true, days: early, ranges: req.hicampus.ranges.map(r => ({ ...r, ok: true, total: 12, n: 12 })) }; }
      return { ok: false, error: '不应走员工页' };
    },
  });
  await yestFail.sync();
  assert.equal(yestFailCalls, 1, '昨日失败时手动刷新应补读 1 次');

  // 4) 当次已顺路尝试（即使成功或失败，lastAt >= startedAt）-> 不额外再读
  let piggyCnt = 0, extraCnt = 0;
  const piggyDone = makeSyncIpc(t, {
    initialHicampus: null,
    edgeCapture: async req => {
      if (req.hicampus) { extraCnt += 1; return { ok: true, days: {}, ranges: [] }; }
      const hr = { ok: true, records: [{ attendanceDate: '2026-12-24', earlyClockInTime: '09:00', lateClockInTime: '20:00' }] };
      const want = req.alsoHicampus ? await req.alsoHicampus(hr) : null;
      if (want) { piggyCnt += 1; hr.hicampus = { ok: true, days: early, ranges: want.ranges.map(r => ({ ...r, ok: true, total: 12, n: 12 })) }; }
      return hr;
    },
  });
  await piggyDone.sync();
  assert.equal(piggyCnt, 1);
  assert.equal(extraCnt, 0, '当次已顺路尝试门禁时绝不二次访问');

  // 5) HR 需登录阻断 -> 0 次门禁访问
  let loginBlockedCalls = 0;
  const loginBlocked = makeSyncIpc(t, {
    initialHicampus: null,
    edgeCapture: async req => {
      if (req.hicampus) { loginBlockedCalls += 1; return { ok: true, days: {}, ranges: [] }; }
      return { ok: false, needsLogin: true, error: '需要登录' };
    },
  });
  await loginBlocked.sync();
  assert.equal(loginBlockedCalls, 0, 'HR 需登录时不访问门禁');

  // 6) 数据已齐（历史各月均已拉完 + HR 已有当天记录）-> 0 次额外门禁访问
  let fullDataCalls = 0;
  const allWorkdays = ['01', '02', '03', '04', '07', '08', '09', '10', '11', '14', '15', '16', '17', '18', '21', '22', '23', '24', '25'].map(rec);
  const fullMonths = {};
  for (let m = 1; m <= 11; m++) fullMonths[`2026-${String(m).padStart(2, '0')}`] = `2026-${String(m).padStart(2, '0')}-31`;
  fullMonths['2026-12'] = '2026-12-24';
  const fullData = makeSyncIpc(t, {
    settings: { page: 'servicetime' },
    initialRecords: allWorkdays,
    initialHicampus: { v: 1, days: early, months: fullMonths, lastResult: { at: '2026-12-24T10:00:00.000Z', reason: 'open', ok: true, days: 12 } },
    edgeBrowser: {
      capture: async () => ({
        json: [{ url: 'https://hr.corp.example/servicetime/v1/queryMyServiceTime', json: { data: { list: [
          { workDate: '2026-12-25', firstCardTime: '2026-12-25 09:00:00', lastCardTime: '2026-12-25 18:00:00' },
        ] } } }],
      }),
    },
    edgeCapture: async req => {
      if (req.hicampus) { fullDataCalls += 1; return { ok: true, days: {}, ranges: [] }; }
      return { ok: false, error: '不应走员工页' };
    },
  });
  await fullData.sync();
  assert.equal(fullDataCalls, 0, '数据已齐且 HR 已有当天记录时不额外访问门禁');

  // 7) 门禁开关关闭 -> 0 次访问
  let offCalls = 0;
  const hcOff = makeSyncIpc(t, {
    settings: { page: 'servicetime', hicampus: false },
    initialHicampus: null,
    edgeBrowser: odCapture,
    edgeCapture: async req => {
      if (req.hicampus) { offCalls += 1; return { ok: true, days: {}, ranges: [] }; }
      return { ok: false, error: '不应走员工页' };
    },
  });
  await hcOff.sync();
  assert.equal(offCalls, 0, '开关关闭时不访问门禁');
});
