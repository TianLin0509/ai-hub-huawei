'use strict';
// 一键领取网关免费 key（main/ascend-free-key.js + api-gateway:claim-free）：页面脚本按网关真实接口形状模拟，
// 覆盖「未登录发起 W3 单点登录 → 已登录建令牌取 key 签到」「已有令牌取不回 key 时删掉重建」「限流」「两趟兜底」和 IPC 落盘分支。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const free = require('../main/ascend-free-key');
const KEY = 'K3l' + 'a'.repeat(45);
// 页面脚本按假网关地址生成：父域 example.test，单点登录只放行 *.example.test 的 https 地址。
const S = name => free.buildClaimScript(name, { origin: 'https://models.example.test' });

// 一个最小的网关：refresh 看是否已登录；令牌表在内存里；reveal 的返回可按用例改。
function fakeGateway({ loggedIn = true, tokens = [], revealStatus = 200, stateBody = null, refreshStatus = null } = {}) {
  const calls = [];
  const db = { tokens: tokens.map(t => ({ ...t })), nextId: 500 };
  const json = (status, body) => ({ status, json: async () => body });
  const fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const u = new URL(url, 'https://models.example.test');
    calls.push(method + ' ' + u.pathname + (u.search || ''));
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (u.pathname === '/api/user/auth/refresh') {
      if (refreshStatus) return json(refreshStatus, {});
      return loggedIn ? json(200, { data: { access_token: 'at', token_type: 'Bearer', user: { id: 7, group: 'default' } } }) : json(401, { success: false });
    }
    if (u.pathname === '/api/status') return json(200, { data: { custom_oauth_providers: [{ name: '企业 W3', slug: 'corp', client_id: 'cid', authorization_endpoint: 'https://sso.example.test/authorize', scopes: 'base.profile' }] } });
    if (u.pathname === '/api/oauth/state') {
      calls.push('state-body ' + JSON.stringify(body));
      return json(200, stateBody || { success: true, data: { flow_token: 'ft', authorization_url: 'https://sso.example.test/authorize?x=1' } });
    }
    assert.equal(opts.headers.Authorization, 'Bearer at', '已登录后的接口都带访问令牌');
    assert.equal(opts.headers['New-Api-User'], '7');
    if (u.pathname === '/api/token/search') {
      const kw = u.searchParams.get('keyword');
      return json(200, { data: { items: db.tokens.filter(t => t.name.includes(kw)) } });
    }
    if (u.pathname === '/api/token/' && method === 'POST') {
      db.tokens.push({ id: db.nextId++, name: body.name, group: body.group, status: 1, unlimited_quota: body.unlimited_quota, key: 'K3l*********' });
      return json(200, { success: true, message: '' });
    }
    const reveal = u.pathname.match(/^\/api\/token\/(\d+)\/key$/);
    if (reveal) return revealStatus === 200 ? json(200, { success: true, data: { key: KEY } }) : json(revealStatus, { success: false, message: 'nope' });
    const del = u.pathname.match(/^\/api\/token\/(\d+)\/$/);
    if (del && method === 'DELETE') { db.tokens = db.tokens.filter(t => String(t.id) !== del[1]); return json(200, { success: true }); }
    if (u.pathname === '/api/user/checkin' && method === 'GET') return json(200, { data: { enabled: true, stats: { checked_in_today: false } } });
    if (u.pathname === '/api/user/checkin' && method === 'POST') return json(200, { success: true, data: { quota_awarded: 2000000 } });
    return json(404, {});
  };
  return { fetch, calls, db };
}

async function runScript(script, gw, { session = new Map() } = {}) {
  const location = { origin: 'https://models.example.test', href: 'https://models.example.test/' };
  const timers = [];
  const ctx = vm.createContext({
    fetch: gw.fetch, location, URL, AbortController, JSON, String, Number, Object, Array, encodeURIComponent,
    sessionStorage: { getItem: k => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)) },
    setTimeout: (fn, ms) => { timers.push(fn); return 0; },
  });
  const value = JSON.parse(JSON.stringify(await vm.runInContext(script, ctx))); // 跨 vm 上下文的对象先转成本上下文的普通对象
  for (const fn of timers) { try { fn(); } catch { /* abort 定时器等 */ } }
  return { value, location };
}

test('令牌名按电脑区分：固定前缀 + 6 位机器码，只留字母数字', () => {
  assert.match(free.machineTag(), /^[0-9a-f]{6}$/);
  assert.equal(free.tokenNameFor('ab12cd'), 'AI HUB-H · ab12cd');
  assert.equal(free.tokenNameFor('a b/c'), 'AI HUB-H · abc');
});

test('未登录：按网关前端同样的请求发起 W3 单点登录，跳到服务端给的地址；同一标签页只发起一次', async () => {
  const gw = fakeGateway({ loggedIn: false });
  const session = new Map();
  const script = S('AI HUB-H · t1');
  const first = await runScript(script, gw, { session });
  assert.deepEqual(first.value, { stage: 'login' });
  assert.equal(first.location.href, 'https://sso.example.test/authorize?x=1');
  assert.ok(gw.calls.includes('state-body {"provider":"corp","intent":"login"}'));
  const second = await runScript(script, gw, { session });
  assert.deepEqual(second.value, { stage: 'login-wait' }, '回跳后等前端换完会话，不重复发起登录');
});

test('未登录且服务端只给 state：按 OAuth 惯例拼跳转地址', async () => {
  const gw = fakeGateway({ loggedIn: false, stateBody: { success: true, data: 'st-1' } });
  const { value, location } = await runScript(S('AI HUB-H · t1'), gw);
  assert.equal(value.stage, 'login');
  const u = new URL(location.href);
  assert.equal(u.origin + u.pathname, 'https://sso.example.test/authorize');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://models.example.test/oauth/corp');
  assert.equal(u.searchParams.get('state'), 'st-1');
});

test('已登录、还没有令牌：建一把 free 分组不限额令牌，取完整 key（补 sk- 前缀），顺手签到', async () => {
  const gw = fakeGateway();
  const { value } = await runScript(S('AI HUB-H · t1'), gw);
  assert.equal(value.stage, 'done'); assert.equal(value.ok, true);
  assert.equal(value.key, 'sk-' + KEY);
  assert.equal(value.created, true);
  assert.deepEqual(value.checkin, { done: true, quota: 2000000 });
  const t = gw.db.tokens[0];
  assert.equal(t.name, 'AI HUB-H · t1'); assert.equal(t.group, 'free'); assert.equal(t.unlimited_quota, true);
});

test('已有本机令牌：直接取 key，不重复建', async () => {
  const gw = fakeGateway({ tokens: [{ id: 9, name: 'AI HUB-H · t1', group: 'free', status: 1 }, { id: 10, name: 'AI HUB-H · other', group: 'free', status: 1 }] });
  const { value } = await runScript(S('AI HUB-H · t1'), gw);
  assert.equal(value.ok, true); assert.equal(value.created, false);
  assert.equal(gw.db.tokens.length, 2);
  assert.ok(gw.calls.includes('POST /api/token/9/key'));
  assert.ok(!gw.calls.some(c => c.startsWith('DELETE')), '别的电脑的令牌不动');
});

test('已有本机令牌但网关只给打码值（200）或 404：只删掉这一把再重建', async () => {
  for (const status of [200, 404]) {
    const gw = fakeGateway({ tokens: [{ id: 9, name: 'AI HUB-H · t1', group: 'free', status: 1 }, { id: 10, name: 'AI HUB-H · other', group: 'free', status: 1 }] });
    const inner = gw.fetch;
    gw.fetch = async (url, opts) => {
      if (/\/api\/token\/9\/key$/.test(url)) return { status, json: async () => (status === 200 ? { success: true, data: { key: 'K3l*****' } } : { success: false }) };
      return inner(url, opts);
    };
    const { value } = await runScript(S('AI HUB-H · t1'), gw);
    assert.equal(value.ok, true, 'status ' + status); assert.equal(value.created, true);
    assert.deepEqual(gw.db.tokens.map(t => t.id).sort(), [10, 500]);
  }
});

test('已有本机令牌取 key 遇 401、5xx 或网络错误：绝不删令牌，直接报失败', async () => {
  for (const status of [401, 500, 503, 0]) {
    const gw = fakeGateway({ tokens: [{ id: 9, name: 'AI HUB-H · t1', group: 'free', status: 1 }] });
    const inner = gw.fetch;
    gw.fetch = async (url, opts) => {
      if (/\/api\/token\/9\/key$/.test(url)) { if (status === 0) throw new Error('network down'); return { status, json: async () => ({ success: false }) }; }
      return inner(url, opts);
    };
    const { value } = await runScript(S('AI HUB-H · t1'), gw);
    assert.equal(value.ok, false); assert.equal(value.code, 'key_failed'); assert.equal(value.http, status);
    assert.ok(!gw.calls.some(c => c.startsWith('DELETE')), 'status ' + status + ' 不删令牌');
    assert.equal(gw.db.tokens.length, 1);
  }
});

test('令牌 id 不是纯数字的记录不认（不拼进删除或取 key 的地址）', async () => {
  const gw = fakeGateway({ tokens: [{ id: '9/../../user', name: 'AI HUB-H · t1', group: 'free', status: 1 }] });
  const { value } = await runScript(S('AI HUB-H · t1'), gw);
  assert.equal(value.ok, true); assert.equal(value.created, true);
  assert.ok(!gw.calls.some(c => c.includes('..')));
});

test('单点登录跳转只放行网关同一父域的 https 地址：外域、http、javascript:、带账号密码、非 443 端口都拒绝', async () => {
  const bad = ['https://evil.attacker.invalid/authorize', 'http://sso.example.test/authorize', 'javascript:alert(1)//', 'https://user:pass@sso.example.test/authorize',
    'https://sso.example.test:8443/authorize', 'https://example.test.evil.invalid/x', 'https://notexample.test/x'];
  for (const url of bad) {
    const viaUrl = fakeGateway({ loggedIn: false, stateBody: { success: true, data: { flow_token: 'ft', authorization_url: url } } });
    const r1 = await runScript(S('n'), viaUrl);
    assert.deepEqual(r1.value, { stage: 'done', ok: false, code: 'no_sso', why: 'bad_redirect' }, url);
    assert.equal(r1.location.href, 'https://models.example.test/', '不跳转：' + url);
  }
  // 旧版只给 state 时，拼出来的地址同样要过校验（authorization_endpoint 是外域就拒绝）
  const gw = fakeGateway({ loggedIn: false, stateBody: { success: true, data: 'st-1' } });
  const inner = gw.fetch;
  gw.fetch = async (url, opts) => (String(url).includes('/api/status')
    ? { status: 200, json: async () => ({ data: { custom_oauth_providers: [{ name: 'W3', slug: 'corp', client_id: 'c', authorization_endpoint: 'https://evil.attacker.invalid/authorize' }] } }) }
    : inner(url, opts));
  const r2 = await runScript(S('n'), gw);
  assert.equal(r2.value.why, 'bad_redirect');
  // 同父域的子域、显式 443 端口放行
  for (const ok of ['https://sso.example.test/authorize?x=1', 'https://a.b.example.test:443/authorize']) {
    const g = fakeGateway({ loggedIn: false, stateBody: { success: true, data: { flow_token: 'ft', authorization_url: ok } } });
    const r = await runScript(S('n'), g);
    assert.equal(r.value.stage, 'login', ok);
  }
});

test('父域从网关地址动态取：末尾两级，取不出就为空', () => {
  assert.equal(free.parentDomainOf('https://models.example.test'), 'example.test');
  assert.equal(free.parentDomainOf('https://localhost'), '');
  assert.equal(free.parentDomainOf('not a url'), '');
  assert.ok(free.parentDomainOf(free.ORIGIN).includes('.'));
});

test('限流：refresh 或取 key 返回 429 时直接给出限流结论', async () => {
  assert.equal((await runScript(S('n'), fakeGateway({ refreshStatus: 429 }))).value.code, 'rate_limited');
  const gw = fakeGateway({ tokens: [{ id: 9, name: 'n', group: 'free', status: 1 }], revealStatus: 429 });
  assert.equal((await runScript(S('n'), gw)).value.code, 'rate_limited');
  assert.ok(!gw.calls.some(c => c.startsWith('DELETE')), '限流时不删令牌');
});

test('interpret：成功只认 sk- 开头的 key；失败给一句人话，detail 不带 key', () => {
  const ok = free.interpret({ ok: true, value: { stage: 'done', ok: true, key: 'sk-' + KEY, created: true, group: 'free', checkin: { done: true } } });
  assert.equal(ok.ok, true); assert.equal(ok.key, 'sk-' + KEY);
  assert.equal(free.interpret({ ok: true, value: { stage: 'done', ok: true, key: 'short' } }).ok, false);
  const bad = free.interpret({ ok: true, value: { stage: 'done', ok: false, code: 'key_failed', http: 500, why: 'new' } });
  assert.equal(bad.code, 'key_failed'); assert.match(bad.message, /打开网站/); assert.equal(bad.detail, 'new 500');
  assert.equal(free.interpret({ ok: true, value: { stage: 'done', ok: false, code: 'weird' } }).code, 'failed');
  assert.equal(free.interpret({ ok: false, needsLogin: true }).code, 'needs_login');
  assert.equal(free.interpret({ ok: false, error: '本机没有找到 Edge' }).code, 'no_edge');
  assert.equal(free.interpret({ ok: false, netError: 'ERR_NAME_NOT_RESOLVED' }).code, 'unreachable');
  for (const code of Object.keys(free.MESSAGES)) assert.doesNotMatch(free.MESSAGES[code], /sk-/, '提示文字不带 key');
});

test('网关地址取自默认网关、登录页走 https，代码里不另写内网域名', () => {
  const gateway = require('../core/api-gateway');
  assert.equal(free.ORIGIN, new URL(gateway.DEFAULT_BASE_URL).origin.replace(/^http:/, 'https:'));
  assert.match(free.ORIGIN, /^https:\/\//);
  assert.equal(require('../renderer/api-gateway-claim').SITE_URL, free.ORIGIN + '/');
});

test('claimFreeKey：先复制登录态，没登上再用全新配置；进度转成人话；同时只跑一趟', async () => {
  const opts = [];
  const stages = [];
  const runInEdge = async o => {
    opts.push({ copy: o.copyLoginState, url: o.url, ready: o.readyUrl.test(free.ORIGIN + '/x') && !o.readyUrl.test('https://evil.example/?' + free.ORIGIN + '/') });
    o.onStage('launching-edge');
    await new Promise(r => setTimeout(r, 20));
    if (o.copyLoginState) return { ok: false, needsLogin: true, error: '需要登录' };
    assert.equal(o.accept({ stage: 'login' }), false);
    assert.equal(o.accept({ stage: 'done', ok: false }), true);
    return { ok: true, value: { stage: 'done', ok: true, key: 'sk-' + KEY, created: false, group: 'free' } };
  };
  const quiet = { info() {} };
  const a = free.claimFreeKey({ runInEdge, logger: quiet, tag: 'abc123', onStage: s => stages.push(s.text) });
  const b = free.claimFreeKey({ runInEdge, logger: quiet });
  assert.equal(a, b, '重复点等同一趟');
  const r = await a;
  assert.equal(r.ok, true); assert.equal(r.key, 'sk-' + KEY);
  assert.deepEqual(opts.map(o => o.copy), [true, false]);
  assert.ok(opts.every(o => o.ready && o.url === free.ORIGIN + '/'));
  assert.ok(stages.includes('正在启动后台浏览器…'));
  // 限流这类确定的结论不再跑第二趟
  opts.length = 0;
  const limited = await free.claimFreeKey({ runInEdge: async o => { opts.push(o.copyLoginState); return { ok: true, value: { stage: 'done', ok: false, code: 'rate_limited' } }; }, logger: quiet });
  assert.equal(limited.code, 'rate_limited'); assert.deepEqual(opts, [true]);
});

test('claimFreeKey：排队等后台浏览器名额最多 45 秒（不是默认 10 分钟），排满给「正被占用」的终态、不再跑第二趟', async () => {
  const quiet = { info() {} };
  const seen = [];
  const r = await free.claimFreeKey({ logger: quiet, runInEdge: async o => {
    seen.push({ copy: o.copyLoginState, wait: o.edgeWaitMs });
    return { ok: false, error: '后台浏览器正被别的功能占用，排队超过 1 分钟，稍后自动重试' };
  } });
  assert.ok(seen[0].wait > 0 && seen[0].wait <= 45000, '排队上限 ' + seen[0].wait);
  assert.equal(r.ok, false); assert.equal(r.code, 'busy');
  assert.match(r.message, /重试/);
  assert.deepEqual(seen.map(x => x.copy), [true], '占用时不再跑第二趟');
  assert.equal(free.interpret({ ok: false, error: '电脑可用内存只剩 0.8 GB，这次先不开后台浏览器，稍后自动重试' }).code, 'low_memory');
});

test('claimFreeKey：拿到名额后内存紧张也只再等 15 秒；w3 登录中心那一趟的占用、正在登录、内存不足同样给 busy / low_memory 终态', async () => {
  const quiet = { info() {} };
  const seen = [];
  await free.claimFreeKey({ logger: quiet, runInEdge: async o => { seen.push(o.edgeMemWaitMs); return { ok: false, error: '电脑可用内存不足，暂时打不开登录用的浏览器' }; } });
  assert.ok(seen[0] > 0 && seen[0] <= 15000, '内存等待上限 ' + seen[0]);
  assert.equal(free.interpret({ ok: false, error: '后台浏览器正被别的功能（如帖子同步）占用，这次没查成' }).code, 'busy');
  assert.equal(free.interpret({ ok: false, busy: true, error: '正在登录 w3，请完成登录后重试' }).code, 'busy');
  assert.equal(free.interpret({ ok: false, error: '电脑可用内存不足，暂时打不开登录用的浏览器' }).code, 'low_memory');
});

// ---- IPC：api-gateway:claim-free ----
function registerWithTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-free-key-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev == null) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const handlers = new Map();
  const sent = [];
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} },
    { companyProxyService: { applyGatewayChange: async () => ({ state: 'running' }), status: () => ({ state: 'stopped' }) }, clearSessionManagerConfigCache() {}, sendToRenderer: (ch, p) => sent.push([ch, p]) });
  return { call: request => handlers.get('api-gateway:claim-free')({}, request), sent };
}

// 真实临时数据目录 + 假的系统加密 + 假网关（只答 /models），不 mock 存储层，看实际落盘结果。
function realStorage(t) {
  const electronPath = require.resolve('electron');
  const saved = require.cache[electronPath];
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: v => Buffer.from('enc:' + v), decryptString: b => String(b).replace(/^enc:/, '') };
  require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { safeStorage } };
  t.after(() => { if (saved) require.cache[electronPath] = saved; else delete require.cache[electronPath]; });
  t.mock.method(globalThis, 'fetch', async url => {
    const u = String(url);
    if (/\/models$/.test(u)) return new Response(JSON.stringify({ data: ['deepseek-v4.1-flash', 'glm-5.3-flash'].map(id => ({ id })) }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  });
  return safeStorage;
}

test('IPC（真实落盘）：默认源改过地址但没存 key → 写进默认源、地址回到公司默认网关、按 useFor 切线路，进度推给界面', async t => {
  const gateway = require('../core/api-gateway');
  const safeStorage = realStorage(t);
  t.mock.method(free, 'claimFreeKey', async ({ onStage }) => { onStage({ stage: 'navigating', text: '正在打开模型网关…', elapsedMs: 900 }); return { ok: true, key: 'sk-' + KEY, checkin: { done: true }, tookMs: 8000 }; });
  const { call, sent } = registerWithTemp(t);
  const dir = process.env.CLAUDE_HUB_DATA_DIR;
  gateway.writeRaw(dir, { baseURL: 'https://other-gateway.example/v1' });
  const r = await call({ useFor: ['claude'] });
  assert.equal(r.ok, true, r.error); assert.equal(r.target, 'default');
  const view = gateway.read(dir);
  assert.equal(view.baseURL, gateway.DEFAULT_BASE_URL); assert.equal(view.keySet, true);
  assert.equal(gateway.decryptKey(dir, safeStorage), 'sk-' + KEY);
  assert.deepEqual(r.switched, ['claude']);
  assert.deepEqual(sent.filter(([ch]) => ch === 'api-gateway:claim-progress').map(([, p]) => p.stage), ['navigating', 'saving']);
});

test('IPC（真实落盘）：默认源已有别的 key → 新建独立「免费模型」源，默认源的地址和 key 原样不动', async t => {
  const gateway = require('../core/api-gateway');
  const apiSources = require('../core/api-sources');
  const safeStorage = realStorage(t);
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: true, key: 'sk-' + KEY, tookMs: 5 }));
  const { call } = registerWithTemp(t);
  const dir = process.env.CLAUDE_HUB_DATA_DIR;
  const old = await gateway.save(dir, { baseURL: gateway.DEFAULT_BASE_URL, apiKey: 'sk-old-department-key-0001' }, { safeStorage });
  assert.equal(old.ok, true, old.message);
  const r = await call({});
  assert.equal(r.ok, true, r.error); assert.equal(r.target, 'source');
  assert.notEqual(r.sourceId, apiSources.DEFAULT_ID);
  const src = apiSources.get(dir, r.sourceId);
  assert.equal(src.label, free.FREE_SOURCE_LABEL);
  assert.equal(gateway.decryptKey(gateway.scope(dir, r.sourceId), safeStorage), 'sk-' + KEY);
  assert.equal(gateway.read(dir).baseURL, gateway.DEFAULT_BASE_URL);
  assert.equal(gateway.decryptKey(dir, safeStorage), 'sk-old-department-key-0001', '原 key 不动');
  // 再领一次：更新同一个源，不重复新建
  const again = await call({});
  assert.equal(again.sourceId, r.sourceId);
  assert.equal(apiSources.list(dir).filter(x => x.label === free.FREE_SOURCE_LABEL).length, 1);
});

test('IPC：两个入口同时点只跑一趟（领取 + 验证 + 写盘全程互斥），结果共用', async t => {
  realStorage(t);
  let n = 0;
  t.mock.method(free, 'claimFreeKey', async () => { n += 1; await new Promise(r => setTimeout(r, 30)); return { ok: true, key: 'sk-' + KEY, tookMs: 30 }; });
  const { call } = registerWithTemp(t);
  const [a, b] = await Promise.all([call({ useFor: [] }), call({ useFor: [] })]);
  assert.equal(n, 1); assert.equal(a.ok, true, a.error); assert.deepEqual(a, b);
  const c = await call({ useFor: [] });
  assert.equal(n, 2, '上一趟结束后可以再领');
  assert.equal(c.ok, true);
});

test('IPC：没领到时原样回原因，不碰任何配置', async t => {
  const gateway = require('../core/api-gateway');
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: false, code: 'needs_login', message: free.MESSAGES.needs_login, tookMs: 3 }));
  const saveCalls = [];
  t.mock.method(gateway, 'save', async () => { saveCalls.push(1); return { ok: true }; });
  const { call } = registerWithTemp(t);
  const r = await call({});
  assert.equal(r.ok, false); assert.equal(r.code, 'needs_login'); assert.match(r.error, /W3/);
  assert.equal(saveCalls.length, 0);
});

// ---- IPC：api-gateway:login-and-claim（新手兜底链 v2 §4）----
test('IPC 登录并继续领取：包的是完整领取（验证、写盘），参数 forceLogin / userInitiated / onboarding / skipSilent / startStep 透传；登不上回 needs_login 并带 w3 状态', async t => {
  const gateway = require('../core/api-gateway');
  realStorage(t);
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: true, key: 'sk-' + KEY, checkin: { done: true }, tookMs: 5000 }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-login-claim-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev == null) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const calls = [];
  let mode = 'ok';
  const center = {
    enabled: () => true,
    status: () => ({ state: 'need-login', reason: 'browser-cancelled', chain: { nextStep: 'edge', active: false } }),
    loginAndContinue: async (feature, fn, opts) => { calls.push({ feature, opts }); return mode === 'ok' ? { ok: true, value: await fn() } : { ok: false, needsLogin: true, error: '已取消浏览器登录' }; },
  };
  const handlers = new Map();
  const deps = { companyProxyService: { applyGatewayChange: async () => ({ state: 'running' }), status: () => ({ state: 'stopped' }) }, clearSessionManagerConfigCache() {}, sendToRenderer() {}, getW3LoginCenter: () => center };
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, deps);
  const call = request => handlers.get('api-gateway:login-and-claim')({}, request);

  const r = await call({ useFor: ['claude'], skipSilent: true, startStep: 'edge' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(gateway.read(dir).keySet, true, '领到的 key 已写盘');
  assert.deepEqual(calls[0], { feature: 'ascend-free-key', opts: { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true, startStep: 'edge' } });

  mode = 'fail';
  const f = await call({ useFor: ['claude'] });
  assert.deepEqual([f.ok, f.code, f.w3.chain.nextStep], [false, 'needs_login', 'edge']);
  assert.equal(calls[1].opts.skipSilent, true, '默认跳过免密静默步');

  deps.getW3LoginCenter = () => null;
  handlers.clear();
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, deps);
  const u = await handlers.get('api-gateway:login-and-claim')({}, {});
  assert.equal(u.code, 'w3_unavailable');
});

test('IPC（真实落盘）：领到免费 key 一起切线路时，DSH 用 deepseek 系的免费模型（产品负责人 12-10 拍板：免费模型推荐 DSH）；Claude Code 仍用网关默认', async t => {
  const safeStorage = realStorage(t);
  void safeStorage;
  // 这一批免费模型里默认的不是 deepseek（排第一的是 glm），但有 deepseek 系的
  globalThis.fetch.mock.mockImplementation(async url => {
    if (/\/models$/.test(String(url))) return new Response(JSON.stringify({ data: ['glm-5.3-flash', 'deepseek-v4-pro'].map(id => ({ id })) }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  });
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: true, key: 'sk-' + KEY, tookMs: 1000 }));
  const { call } = registerWithTemp(t);
  const r = await call({ useFor: ['claude', 'codex', 'deepseek-acp'] });
  assert.equal(r.ok, true, r.error);
  const p = r.providers || {};
  assert.match(String(p['deepseek-acp'] && p['deepseek-acp'].model), /deepseek/i, 'DSH 默认 deepseek 系：' + JSON.stringify(p['deepseek-acp']));
  assert.equal(p.claude && p.claude.model, r.gateway && r.gateway.model, 'Claude Code 跟网关默认');
});

test('审查 P1-2：设置页给 DSH 明确选了模型（api-gateway:save 带 model）就原样保留，不换成 deepseek 系', async t => {
  realStorage(t);
  globalThis.fetch.mock.mockImplementation(async url => {
    if (/\/models$/.test(String(url))) return new Response(JSON.stringify({ data: ['glm-5.3-flash', 'deepseek-v4-pro'].map(id => ({ id })) }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: 'OK' } }] });
    return new Response('{}', { status: 404 });
  });
  const handlers = new Map();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-free-key-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev == null) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} },
    { companyProxyService: { applyGatewayChange: async () => ({ state: 'running' }), status: () => ({ state: 'stopped' }) }, clearSessionManagerConfigCache() {}, sendToRenderer() {} });
  const r = await handlers.get('api-gateway:save')({}, { baseURL: require('../core/api-gateway').DEFAULT_BASE_URL, apiKey: 'sk-' + KEY, model: 'glm-5.3-flash', useFor: ['deepseek-acp'] });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providers['deepseek-acp'].model, 'glm-5.3-flash', '用户选的模型原样保留');
});
