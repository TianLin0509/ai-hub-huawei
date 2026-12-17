'use strict';
// 2026-12-17 考勤读取失败：「Edge：考勤页没有出现「打卡记录」」。黄区实测（读取记录与 w3 登录日志）：
//   12-15 10:07、12-17 10:07 / 10:52 三次失败都走 w3 登录中心临时页，页面开满 90 秒，既不是登录页（没密码框）也没出现「打卡记录」；
//   登录中心这种失败不算「要登录」，旧代码不会退回「复制本机 Edge 登录态」那条路，直接报失败，原因里也看不出页面停在哪。
// 假页面的接口顺序取自绿区 12-17 真机只读探针（去敏：域名换成 corp.example，不含姓名工号）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { captureWithEdge } = require('../main/company-attendance-edge');
const route = require('../main/w3-login-route');
const { CompanyAttendance } = require('../core/company-attendance/service');

const B = 'https://hr.corp.example/eks/attendanceDocument/attendanceDocument/services/v1/attendance/';
// 真机上首页加载时的接口（绿区 12-17 探针）：微前端清单 403、员工信息、统计……打卡记录接口没来。
const PAGE_APIS = [
  ['https://kwe.corp.example/micro/micro/searchappdata', 403],
  [B + 'employeeController/queryEmployeeIsResignation', 200],
  [B + 'homePage/getCountData', 200],
  [B + 'employeeController/queryEmployeeInfo', 200],
];

// 假无头 Edge：导航后发出 PAGE_APIS；页面状态由 state() 决定；cardBody 给了才在页面里出现打卡记录接口。
function fakeEdge({ state, cardBody = null, labels = ['我的考勤', '考勤', '公告'], titleWords = ['考勤'], extraApis = [] } = {}) {
  let onEvent = null, rid = 0;
  const bodies = new Map();
  const emit = (url, status, json) => {
    const id = String(++rid);
    bodies.set(id, JSON.stringify(json || {}));
    onEvent({ method: 'Network.requestWillBeSent', params: { requestId: id, type: 'XHR', request: { url } } });
    onEvent({ method: 'Network.responseReceived', params: { requestId: id, response: { url, status, mimeType: 'application/json' } } });
    onEvent({ method: 'Network.loadingFinished', params: { requestId: id } });
  };
  return {
    find: () => 'msedge.exe',
    launch: async () => ({ port: 1, closed: false, close: async () => {} }),
    fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://x' }],
    connect: async (_ws, o) => { onEvent = o.onEvent; return { closed: false, close() {}, send: async (method, params) => {
      if (method === 'Network.getResponseBody') return { result: { body: bodies.get(params.requestId), base64Encoded: false } };
      if (method === 'Page.navigate') {
        setTimeout(() => {
          for (const [u, s] of PAGE_APIS) emit(u, s, { status: 200, data: {} });
          for (const [u, err] of extraApis) { const id = String(++rid); onEvent({ method: 'Network.requestWillBeSent', params: { requestId: id, type: 'XHR', request: { url: u } } }); onEvent({ method: 'Network.loadingFailed', params: { requestId: id, errorText: err } }); }
          if (cardBody) emit('https://hr.corp.example/attendanceCompanion/services/attendance/card/queryCardRecord', 200, cardBody);
        }, 5);
        return { result: {} };
      }
      if (method === 'Runtime.evaluate') {
        const e = String(params.expression);
        if (e.includes('const words =')) return { result: { result: { value: { labels, titleWords } } } };
        if (e.includes('els[0].click()')) return { result: { result: { value: false } } };
        if (e.includes('prev-btn')) return { result: { result: { value: false } } };
        return { result: { result: { value: state() } } };
      }
      return { result: {} };
    } }; },
  };
}

test('考勤页打开了但等满期限没出现「打卡记录」：标 pageMiss，失败原因带上页面停在哪和出错的接口', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/apps/attendanceflow/#/myAttendance', timeoutMs: 300, pollMs: 20, env: {},
    ...fakeEdge({ state: () => ({ host: 'hr.corp.example', path: '/apps/attendanceflow/#/myAttendance', title: '考勤', textLength: 300, hasCardTab: false }) }) });
  assert.equal(r.ok, false);
  assert.equal(r.needsLogin, false);
  assert.equal(r.pageMiss, true, '旧代码没有 pageMiss，登录中心失败后不会换路');
  assert.match(r.error, /考勤页没有出现「打卡记录」/);
  assert.match(r.error, /（hr \/apps\/attendanceflow#\/myAttendance/);
  assert.match(r.error, /标题含：考勤/);
  assert.match(r.error, /页面上有：我的考勤、考勤、公告/);
  assert.match(r.error, /出错的接口：kwe:micro\/searchappdata 403/);
});

test('等满期限仍停在单点登录主机（没有密码框，免密没走完）：连续停够登录宽限期才按「要登录」报', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, loginGraceMs: 100, env: {},
    ...fakeEdge({ state: () => ({ host: 'login.corp.example', path: '/login1/', title: '登录', textLength: 50, hasPassword: false }) }) });
  assert.equal(r.ok, false);
  assert.equal(r.needsLogin, true);
  assert.equal(r.pageMiss, undefined);
  assert.match(r.error, /需要登录（停在 login\.corp\.example/);
});

test('打卡记录接口照常来：仍然成功，不受诊断影响', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 2000, pollMs: 20, env: {},
    ...fakeEdge({ state: () => ({ host: 'hr.corp.example', hasCardTab: true }), cardBody: [{ attendanceDate: '2026-12-17', earlyClockInTime: '08:30', lateClockInTime: '08:30' }] }) });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.records.length, 1);
});

test('登录中心临时页 pageMiss（只读）→ 换复制本机 Edge 登录态再读一次', async () => {
  const center = { enabled: () => true, closeIdle: async () => true, status: () => ({}) };
  let legacyCalls = 0;
  const r = await route.routeW3({ center, feature: 'attendance', readOnly: true, dataDir: '',
    shared: async () => ({ ok: false, needsLogin: false, pageMiss: true, error: '考勤页没有出现「打卡记录」' }),
    legacy: async () => { legacyCalls += 1; return { ok: true, records: [{}] }; } });
  assert.equal(legacyCalls, 1, '旧代码不换路，直接报失败');
  assert.equal(r.ok, true);
  // 写操作不因 pageMiss 重发。
  assert.equal(route.canFallback({ ok: false, pageMiss: true, writePhaseEntered: false }, { readOnly: false }), false);
});

test('兜底那趟停在登录页：报登录中心那次（页面停在哪），不误报成「要登录」', async () => {
  const center = { enabled: () => true, closeIdle: async () => true, status: () => ({}) };
  const r = await route.routeW3({ center, feature: 'attendance', readOnly: true, dataDir: '',
    shared: async () => ({ ok: false, needsLogin: false, pageMiss: true, error: '考勤页没有出现「打卡记录」（hr.corp.example）' }),
    legacy: async () => ({ ok: false, needsLogin: true, error: '需要登录' }) });
  assert.equal(r.pageMiss, true);
  assert.equal(r.needsLogin, false);
});

test('同步：页面认不出打卡记录时，最近一次读取先给一句人话和下一步，原话放进「详情」', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-miss-'));
  try {
    const s = new CompanyAttendance({ dataDir: dir, noTimer: true,
      edgeCapture: async () => ({ ok: false, needsLogin: false, pageMiss: true, error: '考勤页没有出现「打卡记录」（hr.corp.example）' }),
      browser: { capture: async () => ({ needsLogin: true, finalUrl: 'https://login.corp.example/', json: [] }) } });
    s.setSettings({ domain: 'corp.example', page: 'attendance' });
    await s.sync({ reason: 'manual' });
    const e = s.read('state', {}).lastResult;
    assert.equal(e.ok, false);
    assert.equal(e.needsLogin, false);
    assert.match(e.error, /^考勤页打开了，但一直没出现打卡记录/);
    assert.match(e.error, /详情：.*考勤页没有出现「打卡记录」/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('「只用正式员工考勤页」保存后只试这一页，不再去试 OD 页', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-one-'));
  try {
    const urls = [];
    const s = new CompanyAttendance({ dataDir: dir, noTimer: true,
      edgeCapture: async ({ url }) => { urls.push(url); return { ok: false, needsLogin: false, pageMiss: true, error: 'x' }; },
      edgeBrowser: { capture: async (o) => { urls.push(o.url); return { json: [] }; } } });
    s.setSettings({ domain: 'corp.example', page: 'attendance' });
    await s.sync({ reason: 'manual' });
    assert.deepEqual(urls.map((u) => /servicetime/.test(u) ? 'od' : 'formal'), ['formal']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 审查 r1（Codex）返工回归 ----
test('审查 P0：诊断不带页面原文——姓名、工号、路径里的票据、动态接口段都不进失败原因', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, env: {},
    ...fakeEdge({ labels: ['张三的请假', '考勤'], titleWords: ['张三的考勤'],
      extraApis: [['https://hr.corp.example/api/employee/a12345678', 'net::ERR_FAILED']],
      state: () => ({ host: 'hr.corp.example', path: '/apps/attendanceflow/#/callback?ticket=SECRETTOKEN&id=123', title: '张三的考勤', textLength: 300, hasCardTab: false }) }) });
  assert.equal(r.pageMiss, true);
  for (const bad of ['张三', 'SECRETTOKEN', 'ticket', '12345678', 'a12345678']) assert.ok(!r.error.includes(bad) && !JSON.stringify(r.diag).includes(bad), bad);
  assert.match(r.error, /\/apps\/attendanceflow#\/\*/);
  assert.match(r.error, /hr:employee\/\* failed/);
});

test('审查 P1：子请求网络错误不被当成整页断网——Hub 窗口照试、能读到就成功', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, env: {},
    ...fakeEdge({ extraApis: [['https://kwe.corp.example/micro/app/x', 'net::ERR_CONNECTION_RESET']], state: () => ({ host: 'hr.corp.example', path: '/apps/attendanceflow/', textLength: 300 }) }) });
  assert.equal(r.pageMiss, true);
  assert.ok(!/ERR_CONNECTION_RESET/.test(r.error), r.error);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-sub-'));
  try {
    let hubTried = 0;
    const s = new CompanyAttendance({ dataDir: dir, noTimer: true, edgeCapture: async () => r,
      browser: { capture: async () => { hubTried += 1; return { json: [{ url: 'https://hr.corp.example/card/queryCardRecord', json: [{ attendanceDate: '2026-12-17', earlyClockInTime: '08:30', lateClockInTime: '18:00' }] }] }; } } });
    s.setSettings({ domain: 'corp.example', page: 'attendance' });
    await s.sync({ reason: 'manual' });
    assert.equal(hubTried, 1);
    assert.equal(s.read('state', {}).lastResult.ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('审查 P1：临近期限才跳到登录主机（没停够宽限期）不算要登录，按页面认不出处理、可兜底', async () => {
  let n = 0;
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, loginGraceMs: 5000, env: {},
    ...fakeEdge({ state: () => (++n < 8 ? { host: 'hr.corp.example', textLength: 10 } : { host: 'sso.corp.example', textLength: 10 }) }) });
  assert.equal(r.needsLogin, false);
  assert.equal(r.pageMiss, true);
});

test('审查 P2：别的功能（非考勤、或写操作）带 pageMiss 也不换路，行为同原来', async () => {
  assert.equal(route.canFallback({ ok: false, pageMiss: true, writePhaseEntered: false }, { readOnly: true }), false, '没显式开启不认 pageMiss');
  const center = { enabled: () => true, closeIdle: async () => true, status: () => ({}) };
  let legacyCalls = 0;
  await route.routeW3({ center, feature: 'posts', readOnly: true, dataDir: '',
    shared: async () => ({ ok: false, pageMiss: true, error: 'x' }), legacy: async () => { legacyCalls += 1; return { ok: true }; } });
  assert.equal(legacyCalls, 0);
});

test('审查 P2：自动模式下正式员工页认不出、OD 页停在登录页：不改口报「要登录」，两页原话都在详情', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-auto-'));
  try {
    const s = new CompanyAttendance({ dataDir: dir, noTimer: true,
      edgeCapture: async () => ({ ok: false, needsLogin: false, pageMiss: true, error: '考勤页没有出现「打卡记录」' }),
      edgeBrowser: { capture: async () => ({ needsLogin: true, finalUrl: 'https://login.corp.example/', json: [] }) } });
    s.setSettings({ domain: 'corp.example' });
    await s.sync({ reason: 'manual' });
    const e = s.read('state', {}).lastResult;
    assert.equal(e.needsLogin, false);
    assert.match(e.error, /^考勤页打开了，但一直没出现打卡记录/);
    assert.match(e.error, /正式员工考勤页：.*OD 考勤页：/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 审查 r1（Antigravity）返工回归 ----
test('审查 P1-2：期限前不足 8 秒才落到 Edge 错误页，仍报网络原因、不算页面认不出', async () => {
  let n = 0;
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, errorPageMs: 8000, env: {},
    ...fakeEdge({ state: () => (++n < 8 ? { host: 'hr.corp.example', textLength: 10 } : { host: 'chromewebdata', errorPage: true, netError: 'ERR_TIMED_OUT' }) }) });
  assert.equal(r.pageMiss, undefined);
  assert.equal(r.netError, 'ERR_TIMED_OUT');
  assert.match(r.error, /停在 Edge 的错误页/);
});

test('审查 P1-3：pageMiss 兜底那趟限时 45 秒', async () => {
  const center = { enabled: () => true, closeIdle: async () => true, status: () => ({}) };
  let got = null;
  await route.routeW3({ center, feature: 'attendance', readOnly: true, dataDir: '',
    shared: async () => ({ ok: false, pageMiss: true, error: 'x' }), legacy: async (o) => { got = o; return { ok: true }; } });
  assert.deepEqual(got, { timeoutMs: 45000 });
});

test('审查 P1-4：登录中心要登录、兜底那趟登上了却认不出：报兜底那次，不误报要登录', async () => {
  const center = { enabled: () => true, closeIdle: async () => true, status: () => ({}) };
  const r = await route.routeW3({ center, feature: 'attendance', readOnly: true, dataDir: '',
    shared: async () => ({ ok: false, needsLogin: true, writePhaseEntered: false, error: '需要登录' }),
    legacy: async () => ({ ok: false, needsLogin: false, pageMiss: true, error: '考勤页没有出现「打卡记录」' }) });
  assert.equal(r.needsLogin, false);
  assert.equal(r.pageMiss, true);
});

test('审查 P2-1：单点登录主机返回 5xx 页面时不算要登录，按页面出错报', async () => {
  let onEv = null;
  const f = fakeEdge({ state: () => ({ host: 'sso.corp.example', textLength: 20 }) });
  const conn = f.connect;
  f.connect = async (ws, o) => { onEv = o.onEvent; const c = await conn(ws, o); return { ...c, send: async (m, p) => {
    if (m === 'Page.navigate') setTimeout(() => onEv({ method: 'Network.responseReceived', params: { requestId: 'd1', type: 'Document', response: { url: 'https://sso.corp.example/', status: 502 } } }), 1);
    return c.send(m, p); } }; };
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, loginGraceMs: 50, env: {}, ...f });
  assert.equal(r.needsLogin, false);
  assert.equal(r.pageMiss, true);
  assert.match(r.error, /页面返回 502/);
});

// ---- 复核 r2（Codex）返工回归 ----
test('复核 P0：纯字母的姓名拼音、令牌不进诊断（路径与接口都过 maskPath）', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, env: {},
    ...fakeEdge({ extraApis: [['https://hr.corp.example/api/employee/zhangsan', 'net::ERR_FAILED'], ['https://hr.corp.example/session/AbCdEfGhIjKl', 'net::ERR_FAILED'], ['https://hr.corp.example/foo/wangwu', 'net::ERR_FAILED']],
      state: () => ({ host: 'hr.corp.example', path: '/apps/attendanceflow/#/profile/wangwu', textLength: 300 }) }) });
  for (const bad of ['zhangsan', 'AbCdEfGhIjKl', 'wangwu']) assert.ok(!r.error.includes(bad) && !JSON.stringify(r.diag).includes(bad), bad);
  assert.match(r.error, /#\/profile\/\*/);
});

test('复核 P1：单点登录主机返回 200 的维护页，不算要登录，按系统出错报', async () => {
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, loginGraceMs: 50, env: {},
    ...fakeEdge({ labels: ['系统维护', '稍后'], titleWords: [], state: () => ({ host: 'sso.corp.example', textLength: 30 }) }) });
  assert.equal(r.needsLogin, false);
  assert.equal(r.pageMiss, true);
  assert.match(r.error, /页面上有：系统维护、稍后/);
});

// ---- 复核 r3（Codex）返工回归 ----
for (const labels of [['验证码', '稍后'], ['验证码', '错误']]) {
  test(`复核 r3：二次验证页（${labels.join('、')}）停够宽限期仍按要登录报，不当系统故障`, async () => {
    const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 300, pollMs: 20, loginGraceMs: 50, env: {},
      ...fakeEdge({ labels, titleWords: [], state: () => ({ host: 'login.corp.example', textLength: 30 }) }) });
    assert.equal(r.needsLogin, true);
    assert.equal(r.pageMiss, undefined);
  });
}
