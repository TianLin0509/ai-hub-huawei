'use strict';
// 2026-12-02 免密登录改走后台 Edge：审查返工（1 个 P0 + 6 个 P1）各配一条回归测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loginHint } = require('../core/company-xgate');
const { CompanyAttendance } = require('../core/company-attendance/service');
const { CompanyForum } = require('../core/company-forum/service');
const { captureWithEdge, edgeReady } = require('../main/company-attendance-edge');
const { createElapsedTicker } = require('../renderer/elapsed-ticker');

const card = (d) => ({ attendanceDate: d, earlyClockInTime: '08:50', lateClockInTime: '19:30', earlyClockTag: '智,S', lateClockTag: '智,S' });
const cardJson = (d) => ({ needsLogin: false, json: [{ url: 'https://x/attendanceCompanion/services/attendance/card/queryCardRecord', json: [card(d)] }] });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function make({ hub, edge, edgeBrowser, edgeReady: ready, hubLogin } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-edge-review-'));
  const calls = { hub: 0, hubLogin: 0, edge: 0, edgeBrowser: 0 };
  const svc = new CompanyAttendance({
    dataDir, noTimer: true, now: () => new Date('2026-12-02T09:00:00'), accountEmail: () => 'someone@corp.example',
    browser: { capture: async (req) => { calls.hub += 1; return hub ? hub(req) : { needsLogin: true, json: [] }; },
      login: async () => { calls.hubLogin += 1; return hubLogin ? hubLogin() : { ok: true }; } },
    edgeCapture: edge ? async (o) => { calls.edge += 1; return edge(o); } : null,
    edgeBrowser: edgeBrowser ? { capture: async (o) => { calls.edgeBrowser += 1; return edgeBrowser(o); } } : null,
    edgeReady: ready || null,
    diagnoseLogin: async () => loginHint('running'),
  });
  return { svc, calls, dataDir };
}

// ---- P0 ----
test('P0：Edge 打开了正式员工页但没有打卡记录、Hub 窗口停在登录页时，不算「要登录」，继续换 OD 考勤页读到', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '考勤页没有出现「打卡记录」' }),
    hub: async () => ({ needsLogin: true, json: [] }), edgeBrowser: async () => cardJson('2026-12-01') });
  const r = await svc.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.page, 'servicetime');
  assert.equal(calls.edgeBrowser, 1);
});

test('P0：Edge 断网（ERR_INTERNET_DISCONNECTED）报网络原因，不被说成「要登录」，也不再陪着试 Hub 窗口', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '考勤页没有打开（停在 Edge 的错误页，ERR_INTERNET_DISCONNECTED）' }),
    hub: async () => ({ needsLogin: true, json: [] }), edgeBrowser: async () => ({ needsLogin: false, json: [] }) });
  const r = await svc.sync();
  assert.equal(r.ok, false); assert.equal(r.needsLogin, false); assert.equal(r.netFail, true);
  assert.match(r.error, /ERR_INTERNET_DISCONNECTED/);
  assert.equal(calls.hub, 0);
  assert.equal(r.loginHint, undefined);
});

// ---- P1-1 ----
test('P1-1：本机没有 Edge 用户资料时，考勤「登录」退回原来的 Hub 登录窗口，登好后读一次', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '本机没有 Edge 用户资料', unavailable: true }),
    edgeReady: () => ({ ok: false, reason: '本机没有 Edge 用户资料' }),
    hub: async () => (calls.hubLogin ? cardJson('2026-12-01') : { needsLogin: true, json: [] }) });
  const r = await svc.login();
  assert.equal(calls.hubLogin, 1);
  assert.equal(r.ok, true); assert.equal(r.viaWindow, true); assert.equal(r.entry.via, 'hub');
  // 登过 Hub 窗口：之后 Edge 停在登录页时也会再试 Hub 窗口里这份登录。
  assert.equal(svc.hubKnown(), true);
});

test('P1-1：Edge 这次根本没起来、Hub 窗口停在登录页时，「登录」也退回 Hub 登录窗口', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '无头 Edge 没有启动', unavailable: true }), hub: async () => ({ needsLogin: true, json: [] }) });
  const r = await svc.login();
  assert.equal(calls.hubLogin, 1);
  assert.equal(r.viaWindow, true);
  const last = svc.status().lastResult;
  assert.equal(last.edgeUnavailable, true);
});

test('P1-1：帖子在本机没有 Edge 资料时，「登录」弹原来的 Hub 登录窗口', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-edge-review-'));
  let windows = 0;
  const forum = new CompanyForum({ dataDir, noTimer: true, noCollect: true, accountEmail: () => 'user@corp.example',
    browser: { capture: async (a) => ({ finalUrl: a.url, text: '请输入账号', textLength: 5, needsLogin: true, json: [] }), login: async () => { windows += 1; return { ok: false, error: '登录窗口被关掉了' }; } },
    edgeBrowser: { capture: async () => { throw new Error('本机没有 Edge 用户资料'); } },
    edgeReady: () => ({ ok: false }), diagnoseLogin: async () => loginHint('running') });
  forum.setSettings({ summarize: 0 });
  const r = await forum.login('jx');
  assert.equal(r.viaWindow, true);
  for (let i = 0; i < 200 && forum.status().sites.find((s) => s.id === 'jx').login === 'waiting'; i += 1) await tick();
  assert.equal(windows, 1);
  assert.match(forum.status().sites.find((s) => s.id === 'jx').loginError, /关掉/);
});

test('P1-1：edgeReady 认得出没装 Edge、没有 Edge 资料', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ready-'));
  assert.equal(edgeReady({ LOCALAPPDATA: tmp }, () => '').ok, false);
  assert.equal(edgeReady({ LOCALAPPDATA: tmp }, () => 'msedge.exe').reason, '本机没有 Edge 用户资料');
  fs.mkdirSync(path.join(tmp, 'Microsoft', 'Edge', 'User Data'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'Microsoft', 'Edge', 'User Data', 'Local State'), '{}');
  assert.equal(edgeReady({ LOCALAPPDATA: tmp }, () => 'msedge.exe').ok, true);
});

// ---- P1-2 ----
function fakeEdge({ navError = '', state = {} } = {}) {
  let closed = 0;
  return {
    closed: () => closed,
    launch: async () => ({ port: 1, closed: false, close: async () => { closed += 1; } }),
    fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://x' }],
    connect: async () => ({ closed: false, close() {}, send: async (method) => {
      if (method === 'Page.navigate') return { result: navError ? { errorText: navError } : {} };
      if (method === 'Runtime.evaluate') return { result: { result: { value: state } } };
      return { result: {} };
    } }),
  };
}

test('P1-2：断网时无头 Edge 停在错误页，几秒内报网络原因，不再空等 90 秒', async () => {
  const f = fakeEdge({ navError: 'net::ERR_INTERNET_DISCONNECTED', state: { host: 'chromewebdata', errorPage: true, netError: 'ERR_INTERNET_DISCONNECTED' } });
  const t0 = Date.now();
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', timeoutMs: 90000, pollMs: 10, errorPageMs: 50, env: {}, find: () => 'msedge.exe', ...f });
  assert.ok(Date.now() - t0 < 3000, `用了 ${Date.now() - t0} ms`);
  assert.equal(r.ok, false); assert.equal(r.needsLogin, false); assert.equal(r.unavailable, false);
  assert.match(r.error, /ERR_INTERNET_DISCONNECTED/);
  assert.equal(f.closed(), 1);
});

test('P1-2：Edge 起不来（启动前就失败）标为「没用上」', async () => {
  const r = await captureWithEdge({ url: 'https://x', env: {}, find: () => 'msedge.exe', launch: async () => { throw new Error('复制 Edge 登录状态失败'); } });
  assert.equal(r.unavailable, true);
  const r2 = await captureWithEdge({ url: 'https://x', env: {}, find: () => '' });
  assert.equal(r2.unavailable, true);
});

test('P1-2：Hub 窗口以前读成功过（旧版留下的记录），Edge 停在登录页时仍用 Hub 窗口里的旧登录读', async () => {
  const { svc, calls, dataDir } = make({ edge: async () => ({ ok: false, needsLogin: true, error: '需要登录' }), hub: async () => cardJson('2026-12-01') });
  fs.mkdirSync(path.join(dataDir, 'company-attendance'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-attendance', 'state.json'), JSON.stringify({ log: [{ at: '2026-11-30T09:00:00.000Z', ok: true, via: 'hub', got: 8 }] }));
  const r = await svc.sync();
  assert.equal(r.ok, true); assert.equal(r.via, 'hub'); assert.equal(calls.hub, 1);
});

test('P1-2：Hub 窗口里的旧登录也失效了：记为失效，下次 Edge 停在登录页时不再白等 Hub 窗口', async () => {
  const { svc, calls, dataDir } = make({ edge: async () => ({ ok: false, needsLogin: true, error: '需要登录' }), hub: async () => ({ needsLogin: true, json: [] }) });
  fs.mkdirSync(path.join(dataDir, 'company-attendance'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-attendance', 'state.json'), JSON.stringify({ hubOkAt: '2026-11-30T09:00:00.000Z', log: [{ at: '2026-11-30T09:00:00.000Z', ok: true, via: 'hub' }] }));
  const r = await svc.sync();
  assert.equal(r.needsLogin, true); assert.equal(calls.hub, 1);
  assert.equal(svc.hubKnown(), false);
  await svc.sync();
  assert.equal(calls.hub, 1);
});

// ---- P1-3 ----
test('P1-3：考勤自己建的无头 Edge 实例有名字，Hub 退出时同步、异步都收掉', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /companyAttendanceEdge = require\('\.\/main\/company-edge-browser'\)\.createEdgeBrowser/);
  assert.match(src, /companyAttendanceEdge\.closeSync\(\)/);
  assert.match(src, /captureAsync\('company-attendance-edge', \(\) => companyAttendanceEdge\?\.close\(\)\)/);
  assert.doesNotMatch(src, /\|\| require\('\.\/main\/company-edge-browser'\)\.createEdgeBrowser\(\{ logger: console \}\)\)/);
});

// ---- P1-4 ----
test('P1-4：自动读取进行中连点两次「登录」：只多跑一轮新的读取，不拿点之前开始的旧结果当登录结果', async () => {
  let release, n = 0;
  const gate = new Promise((r) => { release = r; });
  const { svc, calls } = make({ edge: async () => { n += 1; if (n === 1) { await gate; return { ok: false, needsLogin: true, error: '需要登录' }; } return { ok: true, via: 'edge', records: [card('2026-12-01')] }; } });
  const auto = svc.sync({ reason: 'auto' });
  await tick();
  const a = svc.login(), b = svc.login();
  assert.equal(a, b);
  release();
  const [ra, rb, rauto] = await Promise.all([a, b, auto]);
  assert.equal(rauto.ok, false);
  assert.equal(ra.ok, true); assert.equal(rb.ok, true); assert.equal(ra.entry.reason, 'login');
  assert.equal(calls.edge, 2);
});

// ---- P1-5 ----
function fakeTimers() {
  const live = new Map(); let id = 0;
  return { live, setInterval: (fn) => { id += 1; live.set(id, fn); return id; }, clearInterval: (i) => { live.delete(i); }, fire() { for (const fn of [...live.values()]) fn(); } };
}
test('P1-5：「已用 X 秒」计时器：已在进行中时重画就走秒、只有一个、结束自停、关页面即停', () => {
  const timers = fakeTimers();
  let busy = true, ticks = 0;
  const t = createElapsedTicker({ active: () => busy, tick: () => { ticks += 1; }, timers });
  t.sync(); t.sync(); t.sync();
  assert.equal(timers.live.size, 1);
  timers.fire();
  assert.equal(ticks, 1);
  busy = false; timers.fire();
  assert.equal(timers.live.size, 0); assert.equal(ticks, 1);
  busy = true; t.sync(); t.stop();
  assert.equal(timers.live.size, 0);
});

test('P1-5：三个页面都用同一个计时器，并在关页面时停掉', () => {
  for (const f of ['company-attendance-page.js', 'company-forum-page.js', 'company-w3-page.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', f), 'utf8');
    assert.match(src, /createElapsedTicker/, f);
    assert.match(src, /ticker\.stop\(\)/, f);
    assert.match(src, /ticker\.sync\(\)/, f);
    assert.doesNotMatch(src, /const tick = setInterval/, f);
  }
});

// ---- P1-6 ----
test('P1-6：帖子之后的同步有了新提示时，旧的登录失败原因不再盖住它', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-edge-review-'));
  const forum = new CompanyForum({ dataDir, noTimer: true, noCollect: true, accountEmail: () => 'user@corp.example',
    browser: null, edgeBrowser: { capture: async (a) => ({ finalUrl: a.url, text: '请输入账号', textLength: 5, needsLogin: true, json: [] }) },
    diagnoseLogin: async () => loginHint('absent') });
  forum.setSettings({ summarize: 0 });
  forum.loginErrors.jx = '上次登录留下的旧原因';
  await forum.sync({ sites: ['jx'], reason: 'manual' });
  const site = forum.status().sites.find((s) => s.id === 'jx');
  assert.equal(site.loginError, '');
  const entry = forum.status().snapshot.sites.find((s) => s.id === 'jx');
  assert.match(entry.error, /没检测到 xGate/);
});

// ---- 复审第二轮 ----
test('复审 P1：不在内网时，导航给的 ERR_NAME_NOT_RESOLVED 优先于错误页的 DNS_PROBE，当场报出，不等 8 秒', async () => {
  const f = fakeEdge({ navError: 'net::ERR_NAME_NOT_RESOLVED', state: { host: 'chromewebdata', errorPage: true, netError: 'DNS_PROBE_FINISHED_NXDOMAIN' } });
  const t0 = Date.now();
  const r = await captureWithEdge({ url: 'https://hr.corp.example/x', pollMs: 10, errorPageMs: 8000, env: {}, find: () => 'msedge.exe', ...f });
  assert.ok(Date.now() - t0 < 1000, `用了 ${Date.now() - t0} ms`);
  assert.equal(r.netError, 'ERR_NAME_NOT_RESOLVED');
  assert.match(r.error, /ERR_NAME_NOT_RESOLVED/);
});

test('复审 P1：导航没给错误码、错误页只写 DNS_PROBE_FINISHED_NXDOMAIN 时，也按「解析不到」处理：不陪试 Hub、不换 OD 页', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, error: '考勤页没有打开（停在 Edge 的错误页，DNS_PROBE_FINISHED_NXDOMAIN）' }),
    hub: async () => ({ needsLogin: true, json: [] }), edgeBrowser: async () => cardJson('2026-12-01') });
  const r = await svc.sync();
  assert.equal(r.ok, false); assert.equal(r.needsLogin, false); assert.equal(r.dnsFail, true);
  assert.equal(calls.hub, 0); assert.equal(calls.edgeBrowser, 0);
});

test('复审 P2：考勤 Edge 偶发没起来（排队等名额超时）先再试一次 Edge，成功就不弹登录窗口', async () => {
  let n = 0;
  const { svc, calls } = make({ edge: async () => { n += 1; return n === 1 ? { ok: false, unavailable: true, error: '后台浏览器正被别的功能占用，排队超过 3 分钟，稍后自动重试' } : { ok: true, via: 'edge', records: [card('2026-12-01')] }; },
    hub: async () => ({ needsLogin: true, json: [] }) });
  const r = await svc.login();
  assert.equal(r.ok, true); assert.equal(calls.edge, 2); assert.equal(calls.hubLogin, 0);
});

test('复审 P2：考勤 Edge 连着两次偶发没起来，才退回 Hub 登录窗口', async () => {
  const { svc, calls } = make({ edge: async () => ({ ok: false, unavailable: true, error: '电脑可用内存只剩 0.5 GB，这次先不开后台浏览器，稍后自动重试' }),
    hub: async () => ({ needsLogin: true, json: [] }) });
  const r = await svc.login();
  // 登录前 Edge 试了 2 次；登录窗口登好后照常再读一轮（又先问一次 Edge），共 3 次。
  assert.equal(calls.edge, 3); assert.equal(calls.hubLogin, 1); assert.equal(r.viaWindow, true);
});

function forumWith({ edge, hub, login }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-edge-review-'));
  const counts = { window: 0, edge: 0 };
  const forum = new CompanyForum({ dataDir, noTimer: true, noCollect: true, accountEmail: () => 'user@corp.example',
    browser: { capture: hub, login: async () => { counts.window += 1; return login ? login() : { ok: false, error: '登录窗口被关掉了' }; } },
    edgeBrowser: { capture: async (a) => { counts.edge += 1; return edge(a, counts.edge); } }, diagnoseLogin: async () => loginHint('running') });
  forum.setSettings({ summarize: 0 });
  return { forum, counts };
}
async function forumSettled(forum, id) { for (let i = 0; i < 400; i += 1) { const s = forum.status().sites.find((x) => x.id === id); if (s.login !== 'waiting') return s; await tick(); } return forum.status().sites.find((x) => x.id === id); }
const hubAtLogin = async (a) => ({ finalUrl: a.url, text: '请输入账号', textLength: 5, needsLogin: true, json: [] });

test('复审 P2：帖子 Edge 这次没起来、Hub 窗口停在登录页：提示说明是 Edge 没起来（不指向 xGate），「登录」退回 Hub 登录窗口', async () => {
  const { forum, counts } = forumWith({ edge: async () => { throw new Error('无头 Edge 没有启动'); }, hub: hubAtLogin });
  await forum.sync({ sites: ['jx'], reason: 'manual' });
  const entry = forum.status().snapshot.sites.find((s) => s.id === 'jx');
  assert.match(entry.error, /Edge 这次没起来/); assert.doesNotMatch(entry.error, /xGate/);
  await forum.login('jx');
  const site = await forumSettled(forum, 'jx');
  assert.equal(counts.window, 1);
  assert.match(site.loginError, /关掉/);
});

test('复审 P2：帖子 Edge 偶发没起来（排队超时）先再试一次 Edge，成功就不弹登录窗口', async () => {
  const { forum, counts } = forumWith({ hub: hubAtLogin,
    edge: async (a, n) => { if (n === 1) throw new Error('后台浏览器正被别的功能占用，排队超过 3 分钟，稍后自动重试'); return okPageOf(a); } });
  await forum.login('jx');
  const site = await forumSettled(forum, 'jx');
  assert.ok(counts.edge >= 2); assert.equal(counts.window, 0);
  assert.equal(site.login, 'ok');
});
function okPageOf(a) { let u = a.url; try { u = new URL(a.url).searchParams.get('redirect') || a.url; } catch { /* 原样 */ } return { finalUrl: u, text: '论坛正常内容 '.repeat(20), textLength: 140, needsLogin: false, json: [], sections: [], links: [] }; }
