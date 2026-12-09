'use strict';
// 园区门禁估算（2026-12-10，第一版 A 历史回填 + B 今日首卡）：双源优先级、HR 覆盖、红线与提醒排除估算、
// 今日首卡推算满工时、回填联动年度与趣味统计、按需取数不重复。数据全部是虚构的，不含任何真实刷卡明细。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../core/attendance-calc');
const F = require('../core/attendance-fun');
const H = require('../core/company-attendance/hicampus');
const { CompanyAttendance } = require('../core/company-attendance/service');

const card = (d, a, b) => ({ attendanceDate: d, earlyClockInTime: a, lateClockInTime: b, earlyClockTag: '智,S', lateClockTag: '智,S' });
const swipe = (t, ok = 1) => ({ createTime: t, passingResult: ok });

function make({ now = '2026-12-10T09:30:00', edge = null, publish = null, settings = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-hc-'));
  let t = new Date(now);
  const calls = [];
  const svc = new CompanyAttendance({
    dataDir, noTimer: true, now: () => t, accountEmail: () => 'someone@corp.example', publish,
    edgeCapture: edge ? async (req) => { calls.push(req); return edge(req); } : null,
  });
  if (settings) svc.write('settings', settings);
  return { svc, dataDir, calls, setNow: (v) => { t = new Date(v); }, done: () => { svc.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test('门禁汇总：只算通行成功的；05:00 前的刷卡归前一天；只有凌晨卡的日子丢掉', () => {
  const m = H.dayMapOf([swipe('2026-03-02 08:51:10'), swipe('2026-03-02 12:00:00'), swipe('2026-03-03 01:20:00'),
    swipe('2026-03-03 09:02:00', 0), swipe('2026-03-03 09:05:00'), swipe('2026-03-05 02:00:00')]);
  assert.deepEqual(m['2026-03-02'], { first: '08:51', last: '01:20', n: 3 });
  assert.deepEqual(m['2026-03-03'], { first: '09:05', last: '09:05', n: 1 });
  assert.equal(m['2026-03-04'], undefined);
  // buildDays 把 last < first 当作次日：08:51 → 次日 01:20
  const d = A.buildDays([{ date: '2026-03-02', ...m['2026-03-02'], source: 'hicampus' }], {})[0];
  assert.equal(d.leave, 1440 + 80);
  assert.equal(d.estimated, true);
});

test('双源优先级：HR 已有的日子园区绝不覆盖，只补 HR 没有的', () => {
  const hr = [card('2026-12-08', '09:00', '20:00')];
  const hc = { '2026-12-08': { first: '07:00', last: '23:00' }, '2026-03-02': { first: '08:50', last: '21:10' }, '2026-12-10': { first: '08:40', last: '09:00' } };
  const list = A.withEstimates(hr, hc, { before: '2026-12-10' });
  assert.deepEqual(list.map((r) => r.date), ['2026-03-02', '2026-12-08']);
  const days = A.buildDays(list, {});
  const hrDay = days.find((x) => x.date === '2026-12-08');
  assert.equal(hrDay.arrive, 540);
  assert.equal(hrDay.estimated, undefined);
  assert.equal(days.find((x) => x.date === '2026-03-02').estimated, true);
});

test('回填联动：年度热力图、趣味统计用上估算日；有估算日的月份不判超红线', () => {
  const hc = {};
  // 3 月：20 个工作日每天 08:30–23:30，净加班远超 80 小时
  for (let d = 2; d <= 31; d += 1) { const k = `2026-03-${String(d).padStart(2, '0')}`; if (A.isWorkKind(A.dayKind(k, {}))) hc[k] = { first: '08:30', last: '23:30' }; }
  const days = A.buildDays(A.withEstimates([card('2026-12-08', '09:00', '18:30')], hc), {});
  const y = A.yearReport(days, 2026, '2026-12-10', {});
  const mar = y.months[2];
  assert.ok(mar.hasData && mar.net > 80 * 60 && mar.estDays > 15);
  assert.equal(mar.over, false, '估算月份不判超红线');
  assert.equal(y.overMonths, 0);
  assert.ok(y.estimatedDays > 15);
  const heat = F.yearHeatmap(days, 2026, { todayKey: '2026-12-10' });
  assert.equal(heat.find((c) => c.date === '2026-03-02').level, 4);
  const f = F.yearHighlights(days, 2026, '2026-12-10', {});
  assert.equal(f.latest.leave, 23 * 60 + 30);
  assert.ok(f.busiestWeekday);
});

test('今日首卡推算满工时：标准工时制 08:40 到 → 扣午休与晚饭段后 18:10 满 8 小时；HR 有今天就不给', () => {
  const rules = A.rulesFromWorkTime({});
  const t = H.todayEstimate({ date: '2026-12-10', first: '08:40', last: '12:05', at: 'x' }, rules, '2026-12-10');
  assert.equal(t.arrive, 520);
  assert.equal(t.fullAt, 18 * 60 + 10);
  assert.equal(t.need, 480);
  assert.equal(t.last, 12 * 60 + 5);
  assert.equal(H.todayEstimate({ date: '2026-12-10', first: '08:40' }, rules, '2026-12-10', true), null);
  assert.equal(H.todayEstimate({ date: '2026-12-09', first: '08:40' }, rules, '2026-12-10'), null);
  // 公司班次：标准 8 小时、休息 12:00–13:30 → 09:00 到，18:30 满
  const shift = A.rulesFromShift({ start: '09:00', end: '18:00', duration: 8, rests: [['12:00', '13:30']] });
  assert.equal(H.todayEstimate({ date: '2026-12-10', first: '09:00' }, shift, '2026-12-10').fullAt, 18 * 60 + 30);
});

test('要拉哪些月份：新装用户补齐今年；拉过的旧月份不再拉；HR 覆盖的最近几天不算空白', () => {
  const hr = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09'];
  assert.equal(H.monthsToFetch({}, hr, '2026-12-10', {}).length, 11, '1–11 月都空白，12 月被 HR 覆盖');
  const hc = { months: {}, days: {} };
  for (let m = 1; m <= 11; m += 1) hc.months[`2026-${String(m).padStart(2, '0')}`] = H.monthEnd(`2026-${String(m).padStart(2, '0')}`);
  assert.deepEqual(H.monthsToFetch(hc, hr, '2026-12-10', {}), []);
  // 隔了很多天没读 HR：12 月出现空白才补 12 月这一个月
  assert.deepEqual(H.monthsToFetch(hc, hr.slice(0, 3), '2026-12-10', {}), ['2026-12']);
  assert.deepEqual(H.rangesOf(['2026-01', '2026-02', '2026-04'], '2026-12-10'), [{ from: '2026-01-01', to: '2026-02-28' }, { from: '2026-04-01', to: '2026-04-30' }]);
});

test('服务：HR 读成功时同一次取数顺路补园区（历史一次 + 今日首卡），只调一次取数；第二次打开不再取', async () => {
  const hcReqs = [];
  const env = make({
    edge: async (req) => {
      if (req.hicampus) {
        const days = { '2026-03-02': { first: '08:50', last: '21:10', n: 6 } };
        return { ok: true, days, ranges: req.hicampus.ranges.map((r) => ({ ...r, ok: true, total: 9, n: 9 })) };
      }
      const hr = { ok: true, records: [card('2026-12-08', '09:00', '20:00'), card('2026-12-09', '09:00', '21:00')] };
      const want = req.alsoHicampus ? await req.alsoHicampus(hr) : null;
      if (want) {
        hcReqs.push(want);
        const days = { '2026-03-02': { first: '08:50', last: '21:10', n: 6 }, '2026-12-08': { first: '09:30', last: '20:00', n: 4 }, '2026-12-10': { first: '08:40', last: '09:10', n: 2 } };
        hr.hicampus = { ok: true, days, ranges: want.ranges.map((r) => ({ ...r, ok: true, total: 9, n: 9 })) };
      }
      return hr;
    },
  });
  try {
    const { svc, calls } = env;
    const entry = await svc.sync({ reason: 'daily' });
    assert.equal(entry.ok, true);
    assert.equal(calls.length, 1, '一次同步只起一次取数（HR 与门禁共用同一个 Edge）');
    assert.equal(hcReqs.length, 1);
    assert.ok(hcReqs[0].url.startsWith('https://access.hicampus.roma.corp.example/'), '园区地址由公司域名拼出');
    assert.ok(hcReqs[0].ranges.some((r) => r.from === '2026-01-01'));
    assert.ok(hcReqs[0].ranges.some((r) => r.to === '2026-12-10'), '今天也在查询时段里');
    const st = svc.status();
    assert.deepEqual(Object.keys(st.hicampus.days), ['2026-03-02'], 'HR 有的 12-08 不出现在估算里');
    assert.equal(st.hicampus.today.arrive, 520);
    assert.deepEqual(st.records.map((r) => r.date), ['2026-12-08', '2026-12-09'], 'records 仍只有 HR');
    // 再打开页面：历史已拉过（空月份第一次不记，再确认一次），今天首卡已缓存
    await svc.hicampusSync({ reason: 'open' });
    const again = calls.length;
    await svc.hicampusSync({ reason: 'open' });
    assert.equal(calls.length, again, '第三次打开：什么都不缺，不再取');
    assert.ok(calls.length <= 2);
  } finally { env.done(); }
});

test('服务：HR 已含今天、历史也拉过时，同步不顺路取门禁', async () => {
  let want = 'unset';
  const env = make({ edge: async (req) => {
    const hr = { ok: true, records: [card('2026-12-10', '08:30', '08:30')] };
    if (req.alsoHicampus) want = await req.alsoHicampus(hr);
    return hr;
  } });
  try {
    const { svc, calls } = env;
    const months = {};
    for (let m = 1; m <= 12; m += 1) months['2026-' + String(m).padStart(2, '0')] = '2026-12-09';
    svc.write('hicampus', { v: 1, days: {}, months });
    svc.write('records', ['01', '02', '03', '04', '07', '08', '09'].map((d) => ({ date: '2026-12-' + d, first: '09:00', last: '20:00' })));
    await svc.sync({ reason: 'daily' });
    assert.equal(calls.length, 1);
    assert.equal(want, null, '什么都不缺：不让 Edge 顺路去园区');
  } finally { env.done(); }
});

test('无头 Edge：一次 captureWithEdge 读完 HR 顺路读园区门禁，Edge 只起 1 次、HR 结果不受门禁影响', async () => {
  const { captureWithEdge } = require('../main/company-attendance-edge');
  let launches = 0, closes = 0, onEvent = null, rid = 0;
  const navs = [];
  const SWIPE = 'https://access.hicampus.roma.corp.example/service/accesscontrol__Interface/1.0.0/queryHisSwipeRecord_HWAndNoEmp';
  const CARD = 'https://hr.corp.example/attendanceCompanion/services/attendance/card/queryCardRecord';
  const val = (value) => ({ result: { result: { value } } });
  const fake = {
    launch: async () => { launches += 1; return { port: 1, closed: false, close: async () => { closes += 1; } }; },
    fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://x' }],
    connect: async (_ws, o) => { onEvent = o.onEvent; return { closed: false, close() {}, send: async (method, params) => {
      if (method === 'Network.getResponseBody') return { result: { body: JSON.stringify([card('2026-12-09', '09:00', '20:00')]), base64Encoded: false } };
      if (method === 'Page.navigate') {
        navs.push(params.url);
        if (/hicampus/.test(params.url)) setTimeout(() => onEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'h', request: { url: SWIPE, method: 'POST', headers: { 'csrf-token': 'x' } } } }), 5);
        return { result: {} };
      }
      if (method === 'Runtime.evaluate') {
        const e = String(params.expression);
        if (e.includes('els[0].click()')) {
          setTimeout(() => {
            const id = String(++rid);
            onEvent({ method: 'Network.requestWillBeSent', params: { requestId: id, request: { url: CARD } } });
            onEvent({ method: 'Network.responseReceived', params: { requestId: id, response: { url: CARD, mimeType: 'application/json' } } });
            onEvent({ method: 'Network.loadingFinished', params: { requestId: id } });
          }, 5);
          return val(true);
        }
        if (e.includes('queryHisSwipeRecord')) return val({ rows: [['2026-03-02 08:50:00', 1], ['2026-03-02 21:10:00', 1]], total: 2, pages: 1 });
        if (e.includes('hasCardTab')) return val({ host: 'hr.corp.example', hasCardTab: true });
        return val({ host: 'access.hicampus.roma.corp.example' });
      }
      return { result: {} };
    } }; },
  };
  const base = { url: 'https://hr.corp.example/x', timeoutMs: 20000, pollMs: 20, env: {}, find: () => 'msedge.exe', ...fake };
  const asked = [];
  const r = await captureWithEdge({ ...base, alsoHicampus: (hr) => { asked.push(hr.records.length); return { url: 'https://access.hicampus.roma.corp.example/portal', ranges: [{ from: '2026-03-01', to: '2026-03-31' }] }; } });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.records.length, 1);
  assert.deepEqual(asked, [1], 'HR 读到后才问要不要顺路取');
  assert.equal(launches, 1, '只起 1 次 Edge');
  assert.equal(closes, 1);
  assert.equal(navs.length, 2, '同一个页面先 HR 后园区');
  assert.equal(r.hicampus.ok, true, r.hicampus.error);
  assert.deepEqual(r.hicampus.days['2026-03-02'], { first: '08:50', last: '21:10', n: 2 });
  // 不需要门禁时：不导航园区，照常关
  launches = 0; navs.length = 0;
  const r2 = await captureWithEdge({ ...base, alsoHicampus: () => null });
  assert.equal(r2.ok, true);
  assert.equal(launches, 1);
  assert.equal(navs.length, 1);
  assert.equal(r2.hicampus, undefined);
});

test('服务：HR 出了今天的正式记录后，今日门禁估算自动让位', async () => {
  const env = make({ edge: async () => ({ ok: true, records: [] }) });
  try {
    const { svc } = env;
    svc.write('records', [{ date: '2026-12-09', first: '09:00', last: '20:00' }]);
    svc.write('hicampus', { v: 1, days: {}, months: {}, today: { date: '2026-12-10', first: '08:40', last: '09:00', n: 2, at: '2026-12-10T01:00:00Z' } });
    assert.equal(svc.status().hicampus.today.arrive, 520);
    svc.write('records', [{ date: '2026-12-09', first: '09:00', last: '20:00' }, { date: '2026-12-10', first: '08:35', last: '08:35' }]);
    assert.equal(svc.status().hicampus.today, null);
    // HR 有今天 → 不再为今天去取
    assert.equal(svc.hicampusPlan({ reason: 'manual' }).needToday, false);
  } finally { env.done(); }
});

test('红线与提醒只认 HR：估算日再夸张也不触发红线和缺卡提醒', () => {
  const told = [];
  const env = make({ now: '2026-12-10T10:00:00', publish: (n) => told.push(n) });
  try {
    const { svc } = env;
    // HR：本月 2 个正常工作日；估算：本月其余工作日天天到 23:30、昨天只有一次刷卡
    svc.write('records', [{ date: '2026-12-01', first: '09:00', last: '18:30' }, { date: '2026-12-02', first: '09:00', last: '18:30' }]);
    const days = {};
    for (const k of ['2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08']) days[k] = { first: '08:00', last: '23:30', n: 6 };
    days['2026-12-09'] = { first: '09:00', last: '09:00', n: 1 };
    svc.write('hicampus', { v: 1, days, months: {} });
    assert.equal(svc.redLine(), null);
    assert.deepEqual(svc.dailyReminders(), []);
    assert.equal(told.length, 0);
    // 同样的数据若是 HR 正式记录，红线会响（证明上面没响是因为排除了估算，而不是数据不够）
    svc.write('records', [{ date: '2026-12-01', first: '08:00', last: '23:30' }, { date: '2026-12-02', first: '08:00', last: '23:30' }, ...Object.entries(days).slice(0, 4).map(([date, v]) => ({ date, first: v.first, last: v.last }))]);
    assert.ok(svc.redLine());
  } finally { env.done(); }
});

test('关掉或没有取数通道时：不取园区、不起定时器', async () => {
  const env = make({ edge: async () => assert.fail('关掉后不该取园区'), settings: { hicampus: false } });
  try {
    assert.equal(await env.svc.hicampusSync({ reason: 'manual' }), null);
    assert.equal(env.svc.timers.length, 0);
    assert.equal(env.svc.status().hicampus.on, false);
  } finally { env.done(); }
  const none = make();
  try { assert.equal(await none.svc.hicampusSync({ reason: 'manual' }), null); } finally { none.done(); }
});

test('取数失败 1 小时内不自动重试；手动刷新照样去取', async () => {
  const env = make({ edge: async () => ({ ok: false, needsLogin: true, error: '需要登录（停在 login）' }) });
  try {
    const { svc, calls } = env;
    const r = await svc.hicampusSync({ reason: 'open' });
    assert.equal(r.ok, false);
    assert.equal(r.needsLogin, true);
    await svc.hicampusSync({ reason: 'open' });
    assert.equal(calls.length, 1);
    await svc.hicampusSync({ reason: 'manual' });
    assert.equal(calls.length, 2);
  } finally { env.done(); }
});

test('本机对照：HR 与门禁都有的日子 ≥3 天时用本机误差，不够时用绿区实测数', () => {
  const hr = [card('2026-12-01', '08:30', '20:00'), card('2026-12-02', '08:20', '21:00'), card('2026-12-03', '08:40', '19:00')];
  const hc = { '2026-12-01': { first: '09:00', last: '19:55' }, '2026-12-02': { first: '08:50', last: '20:50' }, '2026-12-03': { first: '09:20', last: '18:56' } };
  const c = H.calibrate(hr, hc);
  assert.equal(c.n, 3);
  assert.equal(c.inMedian, 30);
  assert.equal(c.outMedian, -5);
  assert.equal(c.probe, false);
  assert.equal(H.calibrate(hr.slice(0, 2), hc).probe, true);
});

test('取数模块：旁路记下门户自己发的查询，在页面里重放，只交回按天汇总', async () => {
  const { captureHicampus } = require('../main/company-attendance-hicampus');
  let onEvent = null;
  const evals = [];
  const r = await captureHicampus({
    url: H.portalUrl('corp.example'), ranges: [{ from: '2026-03-01', to: '2026-03-31' }], pollMs: 5, timeoutMs: 3000,
    find: () => 'edge', fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'x' }],
    launch: async () => ({ port: 1, closed: false, close: async () => {} }),
    connect: async (_u, o) => { onEvent = o.onEvent; return { closed: false, close() {}, send: async (method, params) => {
      if (method === 'Page.navigate') setTimeout(() => onEvent({ method: 'Network.requestWillBeSent', params: { request: { url: 'https://access.hicampus.roma.corp.example/service/accesscontrol__Interface/1.0.0/queryHisSwipeRecord_HWAndNoEmp', method: 'POST', headers: { 'csrf-token': 't', Cookie: 'c' } } } }), 5);
      if (method === 'Runtime.evaluate' && params.awaitPromise) { evals.push(params.expression); return { result: { result: { value: { rows: [['2026-03-02 08:50:00', 1], ['2026-03-02 21:10:00', 1]], total: 2, pages: 1 } } } }; }
      if (method === 'Runtime.evaluate') return { result: { result: { value: { host: 'access' } } } };
      return { result: {} };
    } }; },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.days, { '2026-03-02': { first: '08:50', last: '21:10', n: 2 } });
  assert.equal(evals.length, 1);
  assert.ok(evals[0].includes('2026-03-01 00:00:00') && evals[0].includes('2026-03-31 23:59:59'));
  assert.ok(evals[0].includes('csrf-token') && !/Cookie/.test(evals[0]), '重放带 csrf-token，不手动带 Cookie');
});
