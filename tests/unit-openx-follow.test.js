'use strict';
// 「同时关注 AI HUB」（2026-12-08）：已关注不再调关注接口、没关注才关注、失败不抛不影响反馈、取消勾选不调、
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOpenxFollow, stateUrl, followUrl } = require('../core/openx-follow');
const { createOpenxFollowService, mockBaseUrl } = require('../main/openx-follow-service');

const STATE = stateUrl();
const FOLLOW = followUrl();

function fakeGetJson(script) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, acquire: !!(opts && opts.acquire) });
    const h = script[url];
    const v = Array.isArray(h) ? h.shift() : h;
    if (v instanceof Error) throw v;
    return v || { ok: false, reason: 'no route' };
  };
  fn.calls = calls;
  return fn;
}
const stateBody = followed => ({ ok: true, body: { code: '0', data: { id: 7938, followed } } });

test('接口地址与探路结论一致', () => {
  const origin = new URL(require('../core/app-update/openx-config').api).origin;
  assert.equal(STATE, origin + '/openxApi/project/query/project-name/' + new URL(require('../core/app-update/openx-config').projectPage).pathname.slice(1) + '?type=1');
  assert.equal(FOLLOW, origin + '/openxApi/project/follow/7938');
});

test('已关注：只查一次，不调关注接口', async () => {
  const getJson = fakeGetJson({ [STATE]: stateBody(true) });
  const r = await createOpenxFollow({ getJson }).followIfNeeded();
  assert.deepEqual([r.ok, r.action], [true, 'already']);
  assert.equal(getJson.calls.filter(c => c.url === FOLLOW).length, 0);
});

test('没关注：调关注接口，再复查确认；之后再调直接返回、不发请求', async () => {
  const getJson = fakeGetJson({ [STATE]: [stateBody(false), stateBody(true)], [FOLLOW]: { ok: true, body: { code: '0', data: null } } });
  const f = createOpenxFollow({ getJson });
  const r = await f.followIfNeeded();
  assert.deepEqual([r.ok, r.action, r.confirmed], [true, 'followed', true]);
  assert.deepEqual(getJson.calls.map(c => c.url), [STATE, FOLLOW, STATE]);
  assert.equal(getJson.calls[0].acquire, true, '提交后的关注没有口令要去取');
  const again = await f.followIfNeeded();
  assert.equal(again.action, 'already');
  assert.equal(getJson.calls.length, 3);
});

test('关注接口失败 / 返回非 0 / 抛异常：不抛，返回原因', async () => {
  for (const followRes of [{ ok: false, reason: 'HTTP 500' }, { ok: true, body: { code: '1', msg: '服务忙' } }, new Error('boom')]) {
    const getJson = fakeGetJson({ [STATE]: stateBody(false), [FOLLOW]: followRes });
    const r = await createOpenxFollow({ getJson }).followIfNeeded();
    assert.equal(r.ok, false);
    assert.equal(r.action, 'failed');
    assert.ok(r.reason, '要有原因写日志');
  }
});

test('关注返回成功但复查仍未关注：算失败', async () => {
  const getJson = fakeGetJson({ [STATE]: [stateBody(false), stateBody(false)], [FOLLOW]: { ok: true, body: { code: '0' } } });
  const r = await createOpenxFollow({ getJson }).followIfNeeded();
  assert.deepEqual([r.ok, r.action], [false, 'failed']);
});

test('查状态返回的不是 AI HUB 项目：不关注', async () => {
  const getJson = fakeGetJson({ [STATE]: { ok: true, body: { code: '0', data: { id: 1, followed: false } } } });
  const r = await createOpenxFollow({ getJson }).followIfNeeded();
  assert.equal(r.ok, false);
  assert.equal(getJson.calls.filter(c => c.url === FOLLOW).length, 0);
});

test('打开窗口查状态：只用已有口令（acquire=false）；没开启时不查', async () => {
  const getJson = fakeGetJson({ [STATE]: { ok: false, noToken: true } });
  const st = await createOpenxFollow({ getJson }).state();
  assert.deepEqual(st, { enabled: true, followed: null });
  assert.equal(getJson.calls[0].acquire, false);
  const off = fakeGetJson({});
  assert.deepEqual(await createOpenxFollow({ getJson: off, enabled: () => false }).state(), { enabled: false, followed: null });
  const r = await createOpenxFollow({ getJson: off, enabled: () => false }).followIfNeeded();
  assert.equal(r.action, 'skipped');
  assert.equal(off.calls.length, 0);
});

// 2026-12-15（公司要求，后台不调会记浏览的接口）：local 时只看开关与内存，不发请求。
test('查状态 local：不连内源，只回本机已知的结论', async () => {
  const getJson = fakeGetJson({ [STATE]: stateBody(false) });
  const f = createOpenxFollow({ getJson });
  assert.deepEqual(await f.state({ local: true }), { enabled: true, followed: null });
  assert.equal(getJson.calls.length, 0);
});

// ---------- 主进程接线 ----------
function fakeCred(tokens) {
  const calls = [];
  return {
    calls,
    peek: () => (calls.push('peek'), ''),
    getToken: async opts => { calls.push(opts.force ? 'force' : 'get'); return tokens.shift() || null; },
    failure: () => ({ reason: 'Edge 里没登录上内源' }),
  };
}
function fakeFetch(routes) {
  const seen = [];
  const fn = async (url, init) => {
    seen.push({ url, auth: init && init.headers && init.headers.Authorization });
    const list = routes[url];
    const v = Array.isArray(list) ? list.shift() : list;
    if (!v) throw new Error('no route ' + url);
    return { ok: v.status === 200, status: v.status, text: async () => JSON.stringify(v.body) };
  };
  fn.seen = seen;
  return fn;
}
const tmpLogs = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-follow-test-'));
const readLog = dir => fs.readFileSync(path.join(dir, 'hub-follow.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('主进程：没关注 → 带口令关注成功，日志记 follow-ok；口令不进日志', async () => {
  const logsDir = tmpLogs();
  const fetchImpl = fakeFetch({
    [STATE]: [{ status: 200, body: { code: '0', data: { id: 7938, followed: false } } }, { status: 200, body: { code: '0', data: { id: 7938, followed: true } } }],
    [FOLLOW]: { status: 200, body: { code: '0', data: null } },
  });
  const cred = fakeCred(['tok-A', 'tok-A', 'tok-A']);
  const svc = createOpenxFollowService({ env: {}, logsDir, credential: cred, fetchImpl, logger: {} });
  const r = await svc.follow({ via: 'feedback' });
  assert.deepEqual(r, { ok: true, action: 'followed', followed: true });
  assert.ok(fetchImpl.seen.every(s => s.auth === 'Bearer tok-A'));
  const log = readLog(logsDir);
  assert.equal(log.at(-1).event, 'follow-ok');
  assert.equal(log.at(-1).via, 'feedback');
  assert.ok(!fs.readFileSync(path.join(logsDir, 'hub-follow.log'), 'utf8').includes('tok-A'));
});

test('主进程：拿不到口令 → follow-failed 记原因，不抛', async () => {
  const logsDir = tmpLogs();
  const svc = createOpenxFollowService({ env: {}, logsDir, credential: fakeCred([]), fetchImpl: fakeFetch({}), logger: {} });
  const r = await svc.follow({ via: 'survey' });
  assert.deepEqual({ ok: r.ok, action: r.action, followed: r.followed }, { ok: false, action: 'failed', followed: false });
  assert.equal(r.needLogin, true, '没口令要告诉界面，好给「去内源页关注」兜底');
  const last = readLog(logsDir).at(-1);
  assert.equal(last.event, 'follow-failed');
  assert.match(last.reason, /口令/);
});

test('主进程：已关注 → follow-already，不调关注接口', async () => {
  const logsDir = tmpLogs();
  const fetchImpl = fakeFetch({ [STATE]: { status: 200, body: { code: '0', data: { id: 7938, followed: true } } } });
  const svc = createOpenxFollowService({ env: {}, logsDir, credential: fakeCred(['t']), fetchImpl, logger: {} });
  const r = await svc.follow({ via: 'feedback' });
  assert.equal(r.action, 'already');
  assert.equal(fetchImpl.seen.filter(s => s.url === FOLLOW).length, 0);
  assert.equal(readLog(logsDir).at(-1).event, 'follow-already');
});

test('主进程：口令被拒（401）→ 作废重取一次再查', async () => {
  const fetchImpl = fakeFetch({
    [STATE]: [{ status: 401, body: { code: '401' } }, { status: 200, body: { code: '0', data: { id: 7938, followed: true } } }],
  });
  const cred = fakeCred(['old', 'new']);
  const svc = createOpenxFollowService({ env: {}, logsDir: tmpLogs(), credential: cred, fetchImpl, logger: {} });
  const r = await svc.follow({});
  assert.equal(r.action, 'already');
  assert.deepEqual(cred.calls, ['get', 'force']);
  assert.deepEqual(fetchImpl.seen.map(s => s.auth), ['Bearer old', 'Bearer new']);
});

test('主进程：打开窗口查状态不取口令（不开 Edge）', async () => {
  const cred = fakeCred(['t']);
  const svc = createOpenxFollowService({ env: {}, logsDir: tmpLogs(), credential: cred, fetchImpl: fakeFetch({}), logger: {} });
  assert.deepEqual(await svc.state(), { enabled: true, followed: null });
  assert.deepEqual(cred.calls, ['peek']);
});

test('测试桩地址只认本机回环', () => {
  assert.equal(mockBaseUrl({ AI_HUB_OPENX_FOLLOW_MOCK_URL: 'http://127.0.0.1:5678/' }), 'http://127.0.0.1:5678');
  assert.equal(mockBaseUrl({ AI_HUB_OPENX_FOLLOW_MOCK_URL: 'https://example.com' }), '');
});

// ---------- 界面勾选框 ----------
function fakeRoot() {
  const box = { hidden: true };
  const input = { checked: false, dataset: {}, listeners: {}, addEventListener(ev, fn) { this.listeners[ev] = fn; } };
  return { box, input, ownerDocument: { getElementById: () => ({}) }, querySelector: sel => (sel === '[data-hub-follow]' ? box : sel === '[data-hub-follow-input]' ? input : null) };
}
function withStorage(fn) {
  const store = new Map();
  global.window = { localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) } };
  return Promise.resolve(fn(store)).finally(() => { delete global.window; });
}
function fakeIpc(replies) {
  const calls = [];
  return { calls, invoke: async (ch, payload) => { calls.push([ch, payload]); return replies[ch]; } };
}

// 2026-12-15（公司要求）：「同时关注 AI HUB」默认不勾；用户自己勾上（本机记 hub:followAiHub:checked=1）才在提交后关注。
const CHECKED_KEY = 'hub:followAiHub:checked';
test('勾选框：默认不勾；没勾就不关注；用户勾上后提交才调关注，成功后收起并记住', () => withStorage(async store => {
  const FB = require('../renderer/hub-follow-box');
  // 2026-12-10：勾选框旁注明用哪个账号关注
  assert.match(FB.boxHtml(), /同时关注 AI HUB 项目<\/span><span class="hub-follow-hint">会用你的内源账号关注项目<\/span>/);
  const ipc = fakeIpc({ 'hub-follow:state': { enabled: true, followed: false }, 'hub-follow:follow': { ok: true, followed: true } });
  FB._setIpc(ipc);
  const root = fakeRoot();
  FB.mount(root);
  await FB.refresh(root);
  assert.equal(root.input.checked, false, '默认不勾');
  assert.equal(root.box.hidden, false);
  const r0 = await FB.afterSubmit(root, 'feedback');
  assert.equal(r0.skipped, true);
  assert.equal(ipc.calls.filter(c => c[0] === 'hub-follow:follow').length, 0, '没勾不关注');
  root.input.checked = true;
  root.input.listeners.change();
  assert.equal(store.get(CHECKED_KEY), '1');
  await FB.afterSubmit(root, 'feedback');
  assert.deepEqual(ipc.calls.at(-1), ['hub-follow:follow', { via: 'feedback' }]);
  assert.equal(root.box.hidden, true);
  assert.equal(store.get(FB.DONE_KEY), '1');
  FB._setIpc(null);
}));

test('勾选框：勾过的下次仍勾；取消勾选后下次不勾；旧版「取消过勾选」的记录被清掉', () => withStorage(async store => {
  const FB = require('../renderer/hub-follow-box');
  const ipc = fakeIpc({ 'hub-follow:state': { enabled: true, followed: null } });
  FB._setIpc(ipc);
  store.set(FB.OPT_OUT_KEY, '1');
  const root = fakeRoot();
  FB.mount(root);
  await FB.refresh(root);
  assert.equal(root.input.checked, false);
  assert.equal(store.has(FB.OPT_OUT_KEY), false, '旧键已清理');
  store.set(CHECKED_KEY, '1');
  const root2 = fakeRoot();
  FB.mount(root2);
  await FB.refresh(root2);
  assert.equal(root2.input.checked, true, '用户勾过就记住');
  root2.input.checked = false;
  root2.input.listeners.change();
  assert.equal(store.has(CHECKED_KEY), false);
  const r = await FB.afterSubmit(root2, 'survey');
  assert.equal(r.skipped, true);
  assert.equal(ipc.calls.filter(c => c[0] === 'hub-follow:follow').length, 0);
  const root3 = fakeRoot();
  await FB.refresh(root3);
  assert.equal(root3.input.checked, false);
  FB._setIpc(null);
}));

test('勾选框：已关注或非公司版不显示，也不调关注', () => withStorage(async () => {
  const FB = require('../renderer/hub-follow-box');
  for (const st of [{ enabled: true, followed: true }, { enabled: false, followed: null }]) {
    const ipc = fakeIpc({ 'hub-follow:state': st });
    FB._setIpc(ipc);
    const root = fakeRoot();
    await FB.refresh(root);
    assert.equal(root.box.hidden, true);
    await FB.afterSubmit(root, 'feedback');
    assert.equal(ipc.calls.filter(c => c[0] === 'hub-follow:follow').length, 0);
  }
  FB._setIpc(null);
}));

test('关注失败不影响反馈：afterSubmit 吞掉异常', () => withStorage(async () => {
  const FB = require('../renderer/hub-follow-box');
  FB._setIpc({ invoke: async ch => { if (ch === 'hub-follow:state') return { enabled: true, followed: false }; throw new Error('ipc down'); } });
  const root = fakeRoot();
  await FB.refresh(root);
  root.input.checked = true;   // 12-15 起默认不勾：用户勾上后提交
  const r = await FB.afterSubmit(root, 'feedback');
  assert.equal(r.ok, false);
  assert.equal(root.box.hidden, false);
  FB._setIpc(null);
}));

// ---- 底栏「☆ 关注内源」（2026-12-09，renderer/footer-openx-follow.js）
function fakeTimers() {
  const pending = [];
  return { pending,
    setTimeout: (fn, ms) => { const t = { fn, ms }; pending.push(t); return t; }, clearTimeout: t => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); },
    setInterval: () => ({ iv: true }), clearInterval: () => {},
    fire(ms) { for (const t of pending.filter(x => x.ms === ms)) { pending.splice(pending.indexOf(t), 1); t.fn(); } } };
}

test('底栏关注：没关注 → 显示「☆ 关注内源」；点击立即变「关注中…」，成功变「✓ 已关注内源」，2.5 秒后收起并记住', () => withStorage(async store => {
  const { createFooterOpenxFollow, DONE_KEY, DONE_SHOW_MS } = require('../renderer/footer-openx-follow');
  let release;
  const gate = new Promise(r => { release = r; });
  const calls = [];
  const ipc = { invoke: async (ch, p) => { calls.push([ch, p]); if (ch === 'hub-follow:state') return { enabled: true, followed: false }; if (ch === 'hub-follow:follow') { await gate; return { ok: true, followed: true }; } } };
  const timers = fakeTimers();
  const seen = [];
  const f = createFooterOpenxFollow({ ipcRenderer: ipc, timers, doc: null, onChange: () => seen.push(f.view() && f.view().text) });
  assert.equal(f.view(), null, '查到状态前不显示');
  await f.refresh();
  assert.deepEqual(calls.find(c => c[0] === 'hub-follow:state')[1], { local: true }, '12-15：底栏只问本机，不连内源');
  assert.equal(f.view().text, '☆ 关注内源');
  const pending = f.click();
  assert.equal(f.view().text, '关注中…', '点下去立刻有变化');
  assert.equal(f.view().disabled, true);
  release();
  await pending;
  assert.equal(f.view().text, '✓ 已关注内源');
  assert.equal(store.get(DONE_KEY), '1');
  assert.deepEqual(calls.find(c => c[0] === 'hub-follow:follow')[1], { via: 'footer' });
  timers.fire(DONE_SHOW_MS);
  assert.equal(f.view(), null, '2.5 秒后收起');
  assert.deepEqual(seen.slice(0, 3), ['☆ 关注内源', '关注中…', '✓ 已关注内源']);
  // 本机记过已关注：下次启动连问都不问
  const calls2 = [];
  const f2 = createFooterOpenxFollow({ ipcRenderer: { invoke: async ch => { calls2.push(ch); return { enabled: true, followed: false }; } }, timers: fakeTimers(), doc: null });
  await f2.refresh();
  assert.equal(f2.view(), null);
  assert.equal(calls2.length, 0);
}));

test('底栏关注：非公司版、已关注、IPC 不通 → 不显示', () => withStorage(async () => {
  const { createFooterOpenxFollow } = require('../renderer/footer-openx-follow');
  for (const invoke of [async () => ({ enabled: false, followed: null }), async () => ({ enabled: true, followed: true }), async () => { throw new Error('no handler'); }]) {
    const f = createFooterOpenxFollow({ ipcRenderer: { invoke }, timers: fakeTimers(), doc: null });
    await f.refresh();
    assert.equal(f.view(), null);
  }
}));

test('底栏关注：没口令 → 「去内源页关注」，再点打开项目页后收起；其他失败回到可重试并给原因', () => withStorage(async () => {
  const { createFooterOpenxFollow, buttonHtml } = require('../renderer/footer-openx-follow');
  const toasts = [], calls = [];
  const ipc = { invoke: async ch => { calls.push(ch); if (ch === 'hub-follow:state') return { enabled: true, followed: null };
    if (ch === 'hub-follow:follow') return { ok: false, action: 'failed', followed: false, reason: '还没拿到内源登录口令', needLogin: true, canOpenPage: true };
    if (ch === 'hub-follow:open-page') return { ok: true }; } };
  const f = createFooterOpenxFollow({ ipcRenderer: ipc, timers: fakeTimers(), doc: null, toast: m => toasts.push(m) });
  await f.refresh();
  assert.equal(f.view().text, '☆ 关注内源', '查不到（没口令）照常显示');
  await f.click();
  assert.equal(f.view().text, '去内源页关注');
  assert.match(toasts.pop(), /内源登录口令/);
  assert.match(buttonHtml(f.view()), /data-follow-phase="login"/);
  await f.click();
  assert.ok(calls.includes('hub-follow:open-page'));
  assert.equal(f.view(), null);

  const f2 = createFooterOpenxFollow({ ipcRenderer: { invoke: async ch => ch === 'hub-follow:state' ? { enabled: true, followed: false } : { ok: false, followed: false, reason: 'HTTP 500' } }, timers: fakeTimers(), doc: null, toast: m => toasts.push(m) });
  await f2.refresh();
  await f2.click();
  assert.equal(f2.view().text, '☆ 关注内源');
  assert.match(f2.view().title, /HTTP 500/);
  assert.match(toasts.pop(), /关注没成功：HTTP 500/);
}));

test('主进程：没口令时 follow 返回 needLogin 与原因（不含口令）；open-page 只打开内源配置里的项目页', async () => {
  const cred = { peek: () => '', getToken: async () => '', failure: () => ({ reason: '用户没登录' }) };
  const svc = createOpenxFollowService({ env: {}, credential: cred, fetchImpl: async () => { throw new Error('不该发请求'); }, logger: { info() {} } });
  const r = await svc.follow({ via: 'footer' });
  assert.equal(r.ok, false);
  assert.equal(r.needLogin, true);
  assert.match(r.reason, /内源登录口令/);
  const opened = [];
  const o = await svc.openPage({ openExternal: async url => { opened.push(url); } });
  assert.equal(o.ok, true);
  assert.equal(opened[0], require('../core/openx-follow').PROJECT_PAGE);
  assert.match(opened[0], /^https:\/\//);
});
