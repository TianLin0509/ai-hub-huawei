'use strict';
// Token 页后端第 1 步：模型网关签到 / 余额页面脚本、每日自动静默签到调度、default 分组令牌一键建（IPC，真实落盘）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const free = require('../main/ascend-free-key');
const daily = require('../main/ascend-daily-checkin');
const KEY = 'K3l' + 'b'.repeat(45);

// ---- 页面脚本（account 模式）----
function fakeGateway({ loggedIn = true, checkedToday = false, enabled = true, selfStatus = 200, checkinPost = null } = {}) {
  const calls = [];
  const json = (status, body) => ({ status, json: async () => body });
  const fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const u = new URL(url, 'https://models.example.test');
    calls.push(method + ' ' + u.pathname);
    if (u.pathname === '/api/user/auth/refresh') return loggedIn ? json(200, { data: { access_token: 'at', user: { id: 7, group: 'default' } } }) : json(401, {});
    if (u.pathname === '/api/status') return json(200, { data: { custom_oauth_providers: [{ name: 'W3', slug: 'w3', client_id: 'c', authorization_endpoint: 'https://sso.example.test/a' }] } });
    if (u.pathname === '/api/oauth/state') return json(200, { success: true, data: { authorization_url: 'https://sso.example.test/a?x=1' } });
    assert.equal(opts.headers.Authorization, 'Bearer at');
    if (u.pathname === '/api/user/checkin' && method === 'GET') return json(200, { data: { enabled, stats: { checked_in_today: checkedToday } } });
    if (u.pathname === '/api/user/checkin' && method === 'POST') return checkinPost || json(200, { success: true, data: { quota_awarded: 1_250_000 } });
    if (u.pathname === '/api/user/self') return selfStatus === 200 ? json(200, { data: { quota: 61_500_000, used_quota: 1_000_000, group: 'default' } }) : json(selfStatus, {});
    if (/^\/api\/token/.test(u.pathname)) throw new Error('account 模式不该碰令牌');
    return json(404, {});
  };
  return { fetch, calls };
}
async function runScript(script, gw) {
  const ctx = vm.createContext({ fetch: gw.fetch, location: { origin: 'https://models.example.test', href: 'https://models.example.test/' }, URL, AbortController, JSON, String, Number, Object, Array, encodeURIComponent,
    sessionStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 0 });
  return JSON.parse(JSON.stringify(await vm.runInContext(script, ctx)));
}
const A = opts => free.buildAccountScript({ origin: 'https://models.example.test', ...opts });

test('account 脚本：没签过就签到，读余额；不碰令牌接口', async () => {
  const gw = fakeGateway();
  const v = await runScript(A(), gw);
  assert.equal(v.ok, true); assert.equal(v.mode, 'account');
  assert.deepEqual(v.checkin, { done: true, quota: 1_250_000 });
  assert.deepEqual(v.account, { quota: 61_500_000, usedQuota: 1_000_000, group: 'default' });
  assert.deepEqual(gw.calls.filter(c => /checkin|self/.test(c)), ['GET /api/user/checkin', 'POST /api/user/checkin', 'GET /api/user/self']);
  const r = free.interpret({ ok: true, value: v });
  assert.equal(r.ok, true); assert.equal(free.quotaToUsd(r.account.quota), 123);
});

test('account 脚本：今天已签过不再 POST；checkin=false 只读余额', async () => {
  const gw = fakeGateway({ checkedToday: true });
  const v = await runScript(A(), gw);
  assert.deepEqual(v.checkin, { done: true, already: true });
  assert.ok(!gw.calls.includes('POST /api/user/checkin'));
  const gw2 = fakeGateway();
  const v2 = await runScript(A({ checkin: false }), gw2);
  assert.equal(v2.checkin, null); assert.ok(!gw2.calls.some(c => /checkin/.test(c)));
});

test('account 脚本：签到被限流直接给限流结论；「已签到」提示按已签处理', async () => {
  const limited = await runScript(A(), fakeGateway({ checkinPost: { status: 429, json: async () => ({}) } }));
  assert.equal(limited.ok, false); assert.equal(limited.code, 'rate_limited');
  const dup = await runScript(A(), fakeGateway({ checkinPost: { status: 200, json: async () => ({ success: false, message: '今日已签到' }) } }));
  assert.deepEqual(dup.checkin, { done: true, already: true });
});

test('account 脚本：没登录时发起一次 W3 单点登录（与领取同一流程）', async () => {
  const v = await runScript(A(), fakeGateway({ loggedIn: false }));
  assert.equal(v.stage, 'login');
});

test('claim 脚本 default 分组：令牌按 default 分组建，名字带后缀；claimFreeKey 拒绝未知分组', async () => {
  const s = free.buildClaimScript('AI HUB-H · abc123 · default', { origin: 'https://models.example.test', group: 'default' });
  assert.match(s, /GROUP = "default"/);
  const names = [];
  const r = await free.claimFreeKey({ group: 'default', tag: 'abc123', logger: { info() {} }, runInEdge: async o => { names.push(/NAME = ("[^"]*")/.exec(o.script)[1]); return { ok: true, value: { stage: 'done', ok: true, key: 'sk-' + KEY, group: 'default' } }; } });
  assert.equal(r.ok, true); assert.equal(r.group, 'default');
  assert.deepEqual(names, ['"AI HUB-H · abc123 · default"']);
  const bad = await free.claimFreeKey({ group: 'max', runInEdge: async () => { throw new Error('不该跑'); } });
  assert.equal(bad.ok, false);
});

test('无头 Edge 同一时间只开一个：领取和签到排队依次跑', async () => {
  let active = 0, peak = 0;
  const runInEdge = async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 20)); active--; return { ok: true, value: { stage: 'done', ok: true, mode: 'account', account: { quota: 1, usedQuota: 0 }, checkin: null } }; };
  const quiet = { info() {} };
  await Promise.all([free.accountCheckin({ runInEdge, logger: quiet, checkin: false }), free.accountCheckin({ runInEdge, logger: quiet, checkin: true }),
    free.claimFreeKey({ runInEdge: async o => runInEdge(o).then(() => ({ ok: true, value: { stage: 'done', ok: true, key: 'sk-' + KEY } })), logger: quiet, tag: 'x' })]);
  assert.equal(peak, 1);
});

// ---- 调度 ----
function tmpDir(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-tok-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
function clock(start = new Date(2026, 11, 9, 9, 0, 0).getTime()) { let t = start; return { now: () => t, add: ms => { t += ms; }, set: v => { t = v; } }; }
function sched(t, over = {}) {
  const dir = tmpDir(t), c = clock(), runs = [], changes = [];
  let reach = true, owns = true;
  const result = over.result || (() => ({ ok: true, account: { quota: 50_000_000, usedQuota: 0 }, checkin: { done: true, quota: 2_000_000 } }));
  const s = daily.createAscendCheckin({ dataDir: dir, now: c.now, hasAccount: () => owns, reachable: async () => reach,
    account: async o => { runs.push(o); return result(o); }, onChange: v => changes.push(v), logger: { info() {}, warn() {} },
    setTimer: () => 0, clearTimer() {} });
  return { s, dir, c, runs, changes, setReach: v => { reach = v; }, setOwns: v => { owns = v; } };
}

test('自动签到：当天首次连通时签一次，记下奖励与余额；同一天再拍不再签', async t => {
  const x = sched(t);
  assert.deepEqual(await x.s.tick(), { ran: true });
  const v = x.s.view();
  assert.equal(v.today, true); assert.equal(v.awardedUsd, 4); assert.equal(v.balanceUsd, 100); assert.equal(v.auto, true);
  assert.deepEqual(x.runs, [{ checkin: true }]);
  x.c.add(3 * 3600_000);
  assert.deepEqual(await x.s.tick(), { ran: false, skipped: 'done' });
  // 第二天自然日：再签一次
  x.c.add(24 * 3600_000);
  assert.equal(x.s.view().today, false); assert.equal(x.s.view().awardedUsd, null, '昨天的奖励不算今天');
  assert.deepEqual(await x.s.tick(), { ran: true });
  assert.equal(x.runs.length, 2);
  const saved = JSON.parse(fs.readFileSync(daily.stateFile(x.dir), 'utf8'));
  assert.equal(saved.lastCheckinDate, daily.localDate(x.c.now()));
  assert.doesNotMatch(JSON.stringify(saved), /sk-|cookie|token/i, '状态文件不含 key、cookie、令牌');
});

test('自动签到：没在用网关、内网不通、关了开关都不开 Edge；内网不通不算一次尝试', async t => {
  const x = sched(t);
  x.setOwns(false);
  assert.equal((await x.s.tick()).skipped, 'no_account');
  x.setOwns(true); x.setReach(false);
  assert.equal((await x.s.tick()).skipped, 'offline');
  assert.equal(x.s.view().triesToday, 0);
  x.s.setAuto(false);
  x.setReach(true);
  assert.equal((await x.s.tick()).skipped, 'off');
  assert.equal(x.runs.length, 0);
  x.s.setAuto(true);
  assert.equal((await x.s.tick()).ran, true);
});

test('自动签到：失败静默退避——两次之间至少隔 45 分钟，每天最多 2 次', async t => {
  const x = sched(t, { result: () => ({ ok: false, code: 'rate_limited' }) });
  assert.equal((await x.s.tick()).ran, true);
  assert.equal(x.s.view().code, 'rate_limited'); assert.equal(x.s.view().today, false);
  x.c.add(10 * 60_000);
  assert.equal((await x.s.tick()).skipped, 'backoff');
  x.c.add(40 * 60_000);
  assert.equal((await x.s.tick()).ran, true);
  x.c.add(2 * 3600_000);
  assert.equal((await x.s.tick()).skipped, 'exhausted');
  assert.equal(x.runs.length, 2);
});

test('立即签到：不受每日次数限制，但 1 分钟内连点只回状态；签到关闭的网关当作今天已处理', async t => {
  const x = sched(t, { result: () => ({ ok: true, account: { quota: 500_000, usedQuota: 0 }, checkin: { done: false, enabled: false } }) });
  const r = await x.s.checkinNow();
  assert.equal(r.ok, true); assert.equal(r.today, true); assert.equal(r.balanceUsd, 1);
  const again = await x.s.checkinNow();
  assert.equal(again.code, 'cooldown');
  assert.equal(x.runs.length, 1);
});

test('刷新余额：10 分钟内用缓存；force 至少隔 1 分钟', async t => {
  const x = sched(t);
  assert.equal((await x.s.refreshBalance()).ok, true);
  assert.deepEqual(x.runs, [{ checkin: false }]);
  x.c.add(30_000);
  assert.equal((await x.s.refreshBalance({ force: true })).cached, true);
  x.c.add(40_000);
  await x.s.refreshBalance({ force: true });
  assert.equal(x.runs.length, 2);
});

// ---- IPC：claim-default 与汇总状态（真实落盘）----
function realStorage(t) {
  const electronPath = require.resolve('electron');
  const saved = require.cache[electronPath];
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: v => Buffer.from('enc:' + v), decryptString: b => String(b).replace(/^enc:/, '') };
  require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { safeStorage } };
  t.after(() => { if (saved) require.cache[electronPath] = saved; else delete require.cache[electronPath]; });
  t.mock.method(globalThis, 'fetch', async url => {
    if (/\/models$/.test(String(url))) return new Response(JSON.stringify({ data: ['minimax-h3', 'qwen-image-2.1', 'deepseek-v4.1-flash'].map(id => ({ id })) }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  });
  return safeStorage;
}
function register(t, { company = true } = {}) {
  const dir = tmpDir(t);
  const handlers = new Map(), sent = [];
  let changed = 0;
  const x = sched(t);
  const api = require('../main/ipc/token-channels-handlers').registerTokenChannelsIpc({ handle: (n, f) => handlers.set(n, f) }, {
    dataDir: () => dir, checkin: x.s, sendToRenderer: (ch, p) => sent.push([ch, p]), onSourcesChanged: async () => { changed++; }, isCompany: () => company });
  return { call: (n, req) => handlers.get(n)({}, req), dir, sent, api, changedCount: () => changed, x };
}

test('IPC：非公司版通道为 unavailable；公司版没 key 为 none 并给出余额与签到字段', async t => {
  const pub = register(t, { company: false });
  const s1 = await pub.call('token-channels:status', {});
  assert.equal(s1.channels[0].id, 'ascend'); assert.equal(s1.channels[0].state, 'unavailable');
  const co = register(t);
  const s2 = await co.call('token-channels:status', {});
  assert.equal(s2.channels[0].state, 'none');
  assert.equal(s2.channels[0].checkin.auto, true);
});

test('IPC（真实落盘）：default 分组令牌另存命名源、不占空着的默认源；再点幂等；汇总状态列出两把令牌与模型', async t => {
  const safe = realStorage(t);
  const x = register(t);
  t.mock.method(free, 'claimFreeKey', async ({ group }) => { assert.equal(group, 'default'); return { ok: true, key: 'sk-' + KEY, group, created: true, tookMs: 5 }; });
  const r = await x.call('token-channels:claim-default');
  assert.equal(r.ok, true, JSON.stringify(r));
  const gw = require('../core/api-gateway');
  assert.equal(gw.read(x.dir).keySet, false, '默认源保持空：1 倍率令牌不成为默认线路');
  const src = require('../core/api-sources').list(x.dir).find(s => s.label === '免费模型 · 主力/生图（W3 领取）');
  assert.ok(src && src.keySet); assert.equal(gw.decryptKey(gw.scope(x.dir, src.id), safe), 'sk-' + KEY);
  assert.equal(x.changedCount(), 1);
  const again = await x.call('token-channels:claim-default');
  assert.equal(again.already, true); assert.equal(again.sourceId, src.id);
  const st = (await x.call('token-channels:status', {})).channels[0];
  assert.equal(st.state, 'ready'); assert.equal(st.hasDefaultGroup, true);
  assert.deepEqual(st.sources.map(s => s.group), ['default']);
  assert.ok(st.models.some(m => m.id === 'qwen-image-2.1' && m.caps.includes('image-gen')));
  assert.doesNotMatch(JSON.stringify(st), /sk-/, '状态里没有 key');
});

test('IPC：claim-default 失败原样回原因，不落盘；立即签到与开关走调度', async t => {
  const x = register(t);
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: false, code: 'needs_login', message: free.MESSAGES.needs_login, tookMs: 2 }));
  const r = await x.call('token-channels:claim-default');
  assert.equal(r.ok, false); assert.equal(r.code, 'needs_login');
  assert.equal(require('../core/api-sources').list(x.dir).length, 1);
  const off = await x.call('token-channels:set-auto-checkin', { enabled: false });
  assert.equal(off.enabled, false);
  const c = await x.call('token-channels:checkin', { id: 'ascend' });
  assert.equal(c.ok, true); assert.equal(c.awardedUsd, 4);
  assert.ok(x.sent.some(([ch]) => ch === 'token-channels:changed'));
});

// ---- 怠速零开销（12-09 全队红线）：没在用 / 关了开关时不挂任何定时器；在用时只挂一个一次性定时器 ----
function armedSched(t, { owns = true, auto = true } = {}) {
  const dir = tmpDir(t), c = clock(), timers = [];
  let own = owns;
  const s = daily.createAscendCheckin({ dataDir: dir, now: c.now, hasAccount: () => own, reachable: async () => true,
    account: async () => ({ ok: true, account: { quota: 1, usedQuota: 0 }, checkin: { done: true, quota: 500_000 } }), logger: { info() {}, warn() {} },
    setTimer: (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h; }, clearTimer: h => { if (h) h.cleared = true; } });
  if (!auto) s.setAuto(false);
  const live = () => timers.filter(h => !h.cleared);
  return { s, c, timers, live, setOwns: v => { own = v; } };
}

test('怠速：本机没在用网关 key 时，启动后不挂任何定时器、不探网', async t => {
  const x = armedSched(t, { owns: false });
  assert.equal(x.s.start(), null);
  assert.equal(x.live().length, 0);
  assert.equal(x.s.nudge('w3-login-ok'), null, 'W3 登录成功也不挂');
  assert.equal(x.live().length, 0);
  // 领到 key 后 poke：才挂一个一次性定时器
  x.setOwns(true);
  assert.equal(daily.poke('claim-free'), 3_000);
  assert.equal(x.live().length, 1);
});

test('怠速：关掉自动签到后不挂定时器，已挂的也撤掉', async t => {
  const x = armedSched(t);
  assert.equal(x.s.start(), daily.FIRST_DELAY_MS);
  assert.equal(x.live().length, 1);
  x.s.setAuto(false);
  assert.equal(x.live().length, 0);
  assert.equal(x.s.start(), null);
  assert.equal(x.live().length, 0);
});

test('怠速：今天签完后只挂一个指向次日早上的一次性定时器，不轮询', async t => {
  const x = armedSched(t);
  x.s.start();
  const first = x.live()[0];
  first.cleared = true; // 一次性定时器触发后即失效
  await first.fn();
  assert.equal(x.s.view().today, true);
  const live = x.live();
  assert.equal(live.length, 1, '始终最多一个定时器');
  const d = new Date(x.c.now()); d.setHours(24 + 8, 5, 0, 0);
  const late = live[0].ms - (d.getTime() - x.c.now()); assert.ok(late >= 0 && late < 30 * 60_000, '下一次在次日 08:05–08:35');
  assert.ok(live[0].ms > 10 * 3600_000);
});

test('default 分组源挂来源标记 origin=ascend-free（启动中心据此认出免费来源）', async t => {
  realStorage(t);
  const x = register(t);
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: true, key: 'sk-' + KEY, group: 'default', created: true, tookMs: 5 }));
  await x.call('token-channels:claim-default');
  const src = require('../core/api-sources').list(x.dir).find(s => s.label === '免费模型 · 主力/生图（W3 领取）');
  assert.equal(src.origin, 'ascend-free');
});

// ---- 审查返工（P0-1 / P0-2 / P1-1 / P2-2）----
const tfs = require('../core/token-free-source');

test('P0-1：同网关的部门付费 key（无来源标记）不算免费来源——通道为 none、不触发每日签到；领取的 key 带 origin 才算', async t => {
  const safe = realStorage(t);
  const x = register(t);
  const gw = require('../core/api-gateway');
  await gw.save(x.dir, { baseURL: gw.DEFAULT_BASE_URL, apiKey: 'sk-' + 'd'.repeat(40) }, { safeStorage: safe });
  assert.equal(gw.read(x.dir).origin, '');
  assert.equal(tfs.hasFreeSourceOnDisk(x.dir), false, '部门 key 不拉去签到');
  assert.equal((await x.call('token-channels:status', {})).channels[0].state, 'none');
  // 一键领取写进默认源：带 origin
  await gw.save(x.dir, { baseURL: gw.DEFAULT_BASE_URL, apiKey: 'sk-' + KEY, origin: 'ascend-free' }, { safeStorage: safe });
  assert.equal(gw.read(x.dir).origin, 'ascend-free');
  assert.equal(tfs.hasFreeSourceOnDisk(x.dir), true);
  assert.equal(require('../core/api-sources').list(x.dir)[0].origin, 'ascend-free', 'api-sources 视图透出 origin');
  assert.equal((await x.call('token-channels:status', {})).channels[0].state, 'ready');
  // 用户在同一源贴回自己的部门 key：免费标记随旧 key 一起清掉
  await gw.save(x.dir, { baseURL: gw.DEFAULT_BASE_URL, apiKey: 'sk-' + 'e'.repeat(40) }, { safeStorage: safe });
  assert.equal(gw.read(x.dir).origin, '');
  assert.equal(tfs.hasFreeSourceOnDisk(x.dir), false);
});

test('P0-1：老数据兼容——标签以「（W3 领取）」结尾的源仍算免费；其他标签不算', () => {
  assert.equal(tfs.isFreeSource({ label: '免费模型（W3 领取）' }), true);
  assert.equal(tfs.isFreeSource({ label: 'API 网关' }), false);
  assert.equal(tfs.isFreeSource({ label: 'API 网关', origin: 'ascend-free' }), true);
});

test('P0-2：status 带 refresh 也秒回缓存、不开无头浏览器；余额只由 refresh-balance 显式触发，失败给原因', async t => {
  const dir = tmpDir(t), c = clock(), runs = [];
  const s = daily.createAscendCheckin({ dataDir: dir, now: c.now, hasAccount: () => true, reachable: async () => true,
    account: async o => { runs.push(o); return { ok: false, code: 'unreachable' }; }, logger: { info() {}, warn() {} }, setTimer: () => 0, clearTimer() {} });
  const handlers = new Map();
  const api = require('../main/ipc/token-channels-handlers');
  api.registerTokenChannelsIpc({ handle: (n, f) => handlers.set(n, f) }, { dataDir: () => dir, checkin: () => s, isCompany: () => true });
  const r = handlers.get('token-channels:status')({}, { refresh: true, force: true });
  assert.equal(typeof r.then, 'undefined', 'status 同步返回，不等任何网络');
  assert.equal(runs.length, 0, '没开浏览器');
  // 没有免费 key：refresh-balance 直接给原因
  const none = await handlers.get('token-channels:refresh-balance')({}, {});
  assert.equal(none.code, 'no_key');
});

test('P2-2：刷新余额失败记 balanceCode、状态里带人话原因；10 分钟内再点回 cached', async t => {
  const x = sched(t, { result: o => (o.checkin ? { ok: true, account: { quota: 1, usedQuota: 0 }, checkin: { done: true } } : { ok: false, code: 'unreachable' }) });
  const bad = await x.s.refreshBalance();
  assert.equal(bad.ok, false); assert.equal(bad.code, 'unreachable'); assert.equal(bad.balanceCode, 'unreachable');
  assert.ok(bad.message);
  await x.s.checkinNow();
  assert.equal(x.s.view().balanceCode, '', '读到余额后清掉错误');
  const cached = await x.s.refreshBalance();
  assert.equal(cached.cached, true);
});

test('P1-1：启动轻量判断——没免费 key、或关了自动签到时 shouldStart 为假；poke 走登记的工厂', async t => {
  const dir = tmpDir(t);
  assert.equal(daily.shouldStart(dir), false);
  fs.mkdirSync(path.join(dir, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'abc', origin: 'ascend-free' }));
  assert.equal(daily.shouldStart(dir), true);
  daily.writeState(dir, { ...daily.readState(dir), auto: false });
  assert.equal(daily.shouldStart(dir), false);
  let built = 0;
  tfs.setCheckinFactory(() => { built++; return { nudge: r => r }; });
  t.after(() => tfs.setCheckinFactory(null));
  assert.equal(tfs.pokeCheckin('claim-free'), 'claim-free');
  assert.equal(built, 1);
});

// ---- 复审 R2 P1-B：领 key 时顺手签到的结果入账，不再另起浏览器 ----
test('R2 P1-B：领取时已签到 → 直接入账（记首日金额），定时器指向次日，不开浏览器', async t => {
  const x = armedSched(t);
  const ms = x.s.recordCheckin({ done: true, quota: 1_500_000 });
  const v = x.s.view();
  assert.equal(v.today, true); assert.equal(v.awardedUsd, 3);
  assert.ok(ms > 10 * 3600_000, '下一次在次日');
  assert.equal(x.live().length, 1);
  // 今天已签过（already）也入账但不覆盖金额
  x.s.recordCheckin({ done: true, already: true });
  assert.equal(x.s.view().awardedUsd, 3);
});

test('R2 P1-B：领取时没签成 → 退回正常节奏（3 秒后再看），仍受每日次数限制', async t => {
  const x = armedSched(t);
  assert.equal(x.s.recordCheckin({ done: false, code: 'failed' }), 3_000);
  assert.equal(x.s.recordCheckin(null), 3_000);
});

test('R2 P1-B：IPC 领 default 分组带回的签到结果入账，状态里今天已签', async t => {
  realStorage(t);
  const x = register(t);
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: true, key: 'sk-' + KEY, group: 'default', created: true, tookMs: 5, checkin: { done: true, quota: 2_500_000 } }));
  await x.call('token-channels:claim-default');
  const st = (await x.call('token-channels:status', {})).channels[0];
  assert.equal(st.checkin.today, true); assert.equal(st.checkin.awardedUsd, 5);
});

test('老数据迁移：默认源里分组为 free 的 key（标记上线前领的）算免费来源', () => {
  assert.equal(tfs.isFreeSource({ label: 'API 网关', group: 'free' }), true);
  assert.equal(tfs.isFreeSource({ label: 'API 网关', group: 'default' }), false);
});

// ---- r3 审查 P2 ----
test('P2-1：默认位置换成没有目录接口的自建网关后，旧的 free 分组标识清掉，不再被当成免费来源', async t => {
  const safe = realStorage(t);
  const dir = tmpDir(t);
  const gw = require('../core/api-gateway');
  gw.writeRaw(dir, { ...gw.readRaw(dir), group: 'free', groupExact: true });
  await gw.save(dir, { baseURL: 'http://own-gw.example.test/v1', apiKey: 'sk-' + 'f'.repeat(40) }, { safeStorage: safe });
  assert.equal(gw.read(dir).group, '');
  assert.equal(tfs.isFreeSource(require('../core/api-sources').list(dir)[0]), false);
  assert.equal(tfs.hasFreeSourceOnDisk(dir), false);
});

test('P2-2：领 default 拿回同一把 key（早退分支）也把顺手签到入账', async t => {
  realStorage(t);
  const x = register(t);
  t.mock.method(free, 'claimFreeKey', async () => ({ ok: true, key: 'sk-' + KEY, group: 'default', tookMs: 5, checkin: null }));
  await x.call('token-channels:claim-default');
  free.claimFreeKey.mock.mockImplementation(async () => ({ ok: true, key: 'sk-' + KEY, group: 'default', tookMs: 5, checkin: { done: true, quota: 3_000_000 } }));
  const again = await x.call('token-channels:claim-default');
  assert.equal(again.already, true);
  const st = (await x.call('token-channels:status', {})).channels[0];
  assert.equal(st.checkin.today, true); assert.equal(st.checkin.awardedUsd, 6);
});
