'use strict';
// #3059：门户取数停在门户自己的域名上却报「停在登录页」。页面上只要有密码框（哪怕隐藏）就当没登录，不去问账号接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { runInEdge, LOGIN_GRACE_MS, PROBE_GAP_MS } = require('../main/company-edge-capture');
const { CompanyW3 } = require('../core/company-w3/service');
const { stepText } = require('../renderer/company-assistant-portal');

const PORTAL = 'https://w3.corp.example/next/indexa.html';
// 假的共享页面：PAGE_STATE 返回给定的页面状态，其余脚本按账号接口的结果回答。
function fakePage(state, login) {
  const seen = { probes: 0 };
  return { seen, closed: false, send: async (method, params) => {
    if (method !== 'Runtime.evaluate') return { result: {} };
    const value = params.expression.includes('hasPassword') ? { ready: 'complete', hasPassword: false, hasQr: false, ...state } : (seen.probes++, login() ? VALUE : { login: false });
    return { result: { result: { value } } };
  } };
}
const VALUE = { login: true, me: { uid: 't001', name: '测试' }, todo: { count: 0, apps: [] }, apply: { apps: [] }, docs: {}, calls: {} };
const onPortal = { host: 'w3.corp.example', href: PORTAL, hasPassword: true };
const onLogin = { host: 'login.corp.example', href: 'https://login.corp.example/', hasPassword: true };
const opts = { url: 'https://w3.corp.example/', readyUrl: /^https:\/\/w3\.corp\.example\/(next\/index\w*\.html)?$/, script: 'account()', accept: v => !!v?.login,
  pollMs: 5, loginGraceMs: 120, timeoutMs: 3000 };

function service(page) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-3059-'));
  fs.mkdirSync(path.join(dataDir, 'company-w3'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-w3', 'settings.json'), JSON.stringify({ domain: 'corp.example' }));
  const svc = new CompanyW3({ dataDir, noTimer: true, diagnoseLogin: async () => ({ text: '' }),
    edgeRun: o => runInEdge({ ...o, page: page(), pollMs: 5, loginGraceMs: 120, timeoutMs: 3000 }) });
  return { svc, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

test('#3059 门户已登上、页面上有密码框：照常问账号接口并读到，不报停在登录页', async () => {
  const { svc, done } = service(() => fakePage(onPortal, () => true));
  try {
    const entry = await svc.sync();
    assert.equal(entry.ok, true, JSON.stringify(entry));
  } finally { done(); }
});

test('#3059 到了门户首页但账号接口没返回账号：仍报需要登录，步骤码能和真登录页分开', async () => {
  const a = service(() => fakePage(onPortal, () => false)), b = service(() => fakePage(onLogin, () => true));
  try {
    const atPortal = await a.svc.sync(), atLogin = await b.svc.sync();
    assert.equal(atPortal.needsLogin, true);
    assert.match(atPortal.step, /L1P-B0:L1P$/);
    assert.match(stepText(atPortal), /到了门户首页，但没查到登录账号 → .*到了门户首页但没查到登录账号/);
    assert.doesNotMatch(stepText(atPortal), /停在登录页/);
    assert.equal(atLogin.needsLogin, true);
    assert.match(atLogin.step, /L1-B0:L1$/);
    assert.match(stepText(atLogin), /门户停在登录页 → .*仍停在登录页/);
  } finally { a.done(); b.done(); }
});

test('#3059 真登录页上不执行取数脚本；没开 probeOnTarget 或带写脚本的调用方行为不变', async () => {
  const login = fakePage(onLogin, () => true);
  assert.equal((await runInEdge({ ...opts, probeOnTarget: true, page: login })).needsLogin, true);
  const plain = fakePage(onPortal, () => true);
  assert.equal((await runInEdge({ ...opts, page: plain })).needsLogin, true);
  const writes = fakePage(onPortal, () => true);
  assert.equal((await runInEdge({ ...opts, probeOnTarget: true, writeScript: 'post()', page: writes })).needsLogin, true);
  assert.deepEqual([login.seen.probes, plain.seen.probes, writes.seen.probes], [0, 0, 0]);
});

test('#3059 首页有密码框时查询超时或断开：照实报原因，不报需要登录', async () => {
  for (const [reply, error] of [[{ timeout: true }, /查询超时/], [{ closed: true }, /连接断了/]]) {
    const page = { closed: false, send: async (method, params) => (method !== 'Runtime.evaluate' ? { result: {} }
      : params.expression.includes('hasPassword') ? { result: { result: { value: { ready: 'complete', ...onPortal } } } } : reply) };
    const r = await runInEdge({ ...opts, probeOnTarget: true, page });
    assert.equal(r.needsLogin, false);
    assert.match(r.error, error);
  }
});

test('#3059 首页有密码框且没登录：先查一次，之后按间隔查，整段不超过约 10 次', async () => {
  assert.equal(PROBE_GAP_MS, 5000);
  assert.ok(LOGIN_GRACE_MS / PROBE_GAP_MS <= 9);
  const at = [];
  const page = fakePage(onPortal, () => { at.push(Date.now()); return false; });
  // 与正式值同比例缩短 45 倍：45 秒 / 5 秒 / 0.7 秒 → 1000 / 111 / 15 毫秒。
  const r = await runInEdge({ ...opts, probeOnTarget: true, probeGapMs: 111, loginGraceMs: 1000, pollMs: 15, page });
  assert.equal(r.needsLogin, true);
  assert.ok(at.length >= 2 && at.length <= 10, '查了 ' + at.length + ' 次');
  assert.ok(at.slice(1).every((t, i) => t - at[i] >= 105), at.map(t => t - at[0]).join(','));
});

test('#3059 密码框还在时登录成功：下一次间隔到点就认出来', async () => {
  let okAt = 0;
  const page = fakePage(onPortal, () => { okAt = okAt || Date.now() + 150; return Date.now() >= okAt; });
  const r = await runInEdge({ ...opts, probeOnTarget: true, probeGapMs: 200, loginGraceMs: 2000, pollMs: 15, page });
  assert.equal(r.ok, true);
  assert.equal(page.seen.probes, 2);
});

test('#3059 没有密码框时前三次照旧按轮询间隔查，单点登录补完马上认出来', async () => {
  let n = 0;
  const page = fakePage({ ...onPortal, hasPassword: false }, () => ++n >= 3);
  const r = await runInEdge({ ...opts, probeOnTarget: true, page });
  assert.equal(r.ok, true);
  assert.ok(r.tookMs < 2000, String(r.tookMs)); // 正式间隔 5 秒没有插进来
});

test('#3059 没有密码框、账号一直没返回：三次之后也按间隔查，不再每 0.7 秒一次', async () => {
  const page = fakePage({ ...onPortal, hasPassword: false }, () => false);
  const r = await runInEdge({ ...opts, probeOnTarget: true, probeGapMs: 100, timeoutMs: 1000, page });
  assert.equal(r.needsLogin, false);
  assert.ok(page.seen.probes >= 4 && page.seen.probes <= 13, String(page.seen.probes));
});

// 页面状态随时间变化：moves = [[从第几毫秒起, 页面状态]…]
function movingPage(moves, answer) {
  const t0 = Date.now(), page = { closed: false, probes: 0 };
  page.send = async (method, params) => {
    if (method !== 'Runtime.evaluate') return { result: {} };
    const now = Date.now() - t0;
    if (params.expression.includes('hasPassword')) return { result: { result: { value: { ready: 'complete', hasQr: false, ...moves.filter(m => m[0] <= now).at(-1)[1] } } } };
    page.probes += 1;
    return answer(now, page);
  };
  return page;
}
const value = v => ({ result: { result: { value: v } } });

test('#3059 在登录页停了很久才跳回带密码框的门户：重新计时并去查账号，不沿用旧计时直接判没登录', async () => {
  const page = movingPage([[0, onLogin], [270, onPortal]], now => value(now >= 400 ? VALUE : { login: false }));
  const r = await runInEdge({ ...opts, probeOnTarget: true, probeGapMs: 60, loginGraceMs: 300, page });
  assert.equal(r.ok, true, r.error);
});

test('#3059 门户首页有密码框时：等下一次查询期间断开、取消，或脚本一直出错，都照实报原因', async () => {
  const cut = movingPage([[0, onPortal]], (_now, p) => { setTimeout(() => { p.closed = true; }, 40); return value({ login: false }); });
  const a = await runInEdge({ ...opts, probeOnTarget: true, loginGraceMs: 600, page: cut });
  assert.equal(a.needsLogin, false); assert.match(a.error, /连接断了/);

  const ac = new AbortController();
  const b = await runInEdge({ ...opts, probeOnTarget: true, loginGraceMs: 600, signal: ac.signal,
    page: movingPage([[0, onPortal]], () => { setTimeout(() => ac.abort(), 40); return value({ login: false }); }) });
  assert.equal(b.needsLogin, false); assert.match(b.error, /已取消/);

  const c = await runInEdge({ ...opts, probeOnTarget: true, probeGapMs: 40, loginGraceMs: 200,
    page: movingPage([[0, onPortal]], () => ({ result: { exceptionDetails: { text: 'boom' } } })) });
  assert.equal(c.needsLogin, false); assert.match(c.error, /查询出错：boom/);
});
