'use strict';
// 启动中心 F1 · 连接管理视图：三类来源的成功 / 失败终态、粘贴识别后调用的 IPC 参数、同一时间只跑一趟领取、点击立刻有可见变化。
// 项目没有 jsdom：用假宿主元素（只记 innerHTML、按选择器返回桩）和假 ipcRenderer，断言渲染出的 HTML 与调用参数。
const test = require('node:test');
const assert = require('node:assert/strict');
const realClaim = require('../renderer/api-gateway-claim');
const { createConnView, CLAIM_FAIL, QUOTA_TEXT } = require('../renderer/launch-f1-conn');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');

const GW = DEFAULT_BASE_URL.replace(/\/+$/, '');
const KEY = ['sk', 'Ab3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1f'].join('-'); // 假 key，运行时拼接（防公开审计误报）
const flush = () => new Promise(r => setImmediate(r));
const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };

function fakeIpc(handlers = {}) {
  const calls = [], listeners = {};
  return {
    calls, listeners,
    async invoke(channel, req) {
      calls.push({ channel, req });
      const h = handlers[channel];
      if (!h) return { ok: false, error: 'no handler ' + channel };
      return typeof h === 'function' ? h(req) : h;
    },
    on(ch, fn) { (listeners[ch] ||= []).push(fn); },
    removeListener(ch, fn) { listeners[ch] = (listeners[ch] || []).filter(f => f !== fn); },
    emit(ch, payload) { for (const fn of [...(listeners[ch] || [])]) fn({}, payload); },
    count(ch) { return calls.filter(c => c.channel === ch).length; },
    last(ch) { return [...calls].reverse().find(c => c.channel === ch)?.req; },
  };
}
function fakeHost() {
  const handlers = {}, stubs = {};
  const stub = sel => (stubs[sel] ||= { value: '', textContent: '', innerHTML: '', className: '', focus() {}, setSelectionRange() {}, querySelectorAll: () => [] });
  return {
    innerHTML: '', hidden: true, stubs, handlers,
    addEventListener(t, f) { handlers[t] = f; }, removeEventListener(t) { delete handlers[t]; },
    contains: () => true, querySelector: sel => stub(sel), querySelectorAll: () => [],
  };
}
function button(act, id) {
  const b = { dataset: { cn: act, ...(id ? { id } : {}) }, disabled: false, textContent: '' };
  b.closest = () => b;
  return b;
}
function setup({ handlers = {}, claimAvailable = true, sources, gateway, extra = {} } = {}) {
  // 主进程状态：任何返回里带 gateway 的调用（领取、保存）都更新它，之后的 api-gateway:get 读到新值。
  const cur = { gw: gateway || { keySet: false, baseURL: GW, models: [], model: '' } };
  const base = {
    'api-gateway:get': () => ({ ok: true, gateway: cur.gw, sources: sources || [] }),
    'api-sources:list': () => ({ ok: true, sources: sources || [] }),
    'api-gateway:detect': { ok: true, found: [] },
    ...handlers,
  };
  const ipc = fakeIpc(Object.fromEntries(Object.entries(base).map(([ch, h]) => [ch, async req => {
    const r = await (typeof h === 'function' ? h(req) : h);
    if (ch !== 'api-gateway:get' && r?.gateway) cur.gw = r.gateway;
    return r;
  }])));
  const host = fakeHost();
  const toasts = [], picked = [], statuses = [], sites = [];
  const claimUi = { ...realClaim, claimAvailable: () => claimAvailable, openSite: () => sites.push(1) };
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, escapeHtml: null,
    toast: t => toasts.push(t), onPicked: p => picked.push(p), onStatus: s => statuses.push(s), claimUi, defaultBaseURL: DEFAULT_BASE_URL, ...extra });
  view.mount(host);
  const click = (act, id) => { const b = button(act, id); host.handlers.click({ target: b }); return b; };
  const input = (field, value) => host.handlers.input({ target: { value, matches: s => s === '[data-cn-' + field + ']' } });
  return { ipc, host, view, toasts, picked, statuses, sites, click, input };
}

test('未配置：三张卡都是可选或一键获取，status 为 none', async () => {
  const t = setup();
  await t.view.open(); await settle();
  assert.equal(t.host.hidden, false);
  const html = t.host.innerHTML;
  assert.match(html, /连接管理/); assert.match(html, /‹ 返回/);
  assert.match(html, /免费模型（W3 身份认证）/); assert.match(html, /data-cn="claim"[^>]*>一键获取/);
  assert.match(html, /部门 API Key/); assert.match(html, /自建服务/);
  assert.match(html, /添加来源/); assert.match(html, /打开 Token 页 ›/); assert.match(html, /CodeAgent 账号位于 Token 页/); assert.doesNotMatch(html, /「账号」页/);
  assert.deepEqual(t.view.status(), { free: 'none', dept: false, own: false, text: '未配置模型来源', claim: { phase: 'idle', text: '', seconds: 0, code: '', error: '' } });
  assert.equal(t.ipc.count('api-gateway:test'), 0, '没 key 不测');
});

test('非公司版：免费卡只给说明，不出一键获取', async () => {
  const t = setup({ claimAvailable: false });
  await t.view.open(); await settle();
  assert.doesNotMatch(t.host.innerHTML, /data-cn="claim"/);
  assert.match(t.host.innerHTML, /仅公司版可用/);
});

test('免费领取成功：四阶段进度、秒数、成功终态，回调选中模型；点下去立刻变「正在获取…」', async () => {
  let resolve;
  const t = setup({ handlers: { 'api-gateway:claim-free': () => new Promise(r => { resolve = r; }) } });
  await t.view.open(); await settle();
  const b = t.click('claim');
  assert.equal(b.textContent, '正在获取…'); assert.equal(b.disabled, true, '按钮同步变化');
  assert.match(t.host.innerHTML, /启动后台浏览器/); assert.match(t.host.innerHTML, /已用 <span data-cn-sec>0<\/span> 秒/);
  assert.match(t.host.innerHTML, /验证并保存/);
  assert.equal(t.view.status().free, 'run');
  assert.deepEqual(t.ipc.last('api-gateway:claim-free'), { useFor: ['claude', 'codex', 'deepseek-acp'] }, '默认源没 key：三种会话一起切到网关');
  t.ipc.emit('api-gateway:claim-progress', { text: '正在用 W3 登录并领取免费 key…' });
  t.click('claim'); t.view.claim();
  await settle();
  assert.equal(t.ipc.count('api-gateway:claim-free'), 1, '同一时间只跑一趟');
  resolve({ ok: true, target: 'default', checkin: { done: true, already: false }, gateway: { keySet: true, group: 'free', baseURL: GW, models: ['GLM-5.2-WX', 'DeepSeek-V3.2'], model: 'GLM-5.2-WX' } });
  await settle();
  assert.equal(t.view.status().free, 'ok');
  assert.match(t.host.innerHTML, /已就绪 · 已签到/);
  assert.match(t.host.innerHTML, /重新获取 \/ 签到/);
  assert.deepEqual(t.picked[0], { source: 'gateway', gatewayId: 'default', model: 'GLM-5.2-WX' });
  assert.ok(t.toasts.includes('免费模型配置完成'));
  assert.equal((t.ipc.listeners['api-gateway:claim-progress'] || []).length, 0, '进度监听已摘除');
});

test('免费领取：已有部门 Key 时另存，不切线路', async () => {
  const t = setup({ gateway: { keySet: true, baseURL: GW, models: ['m1'], model: 'm1', group: 'default' }, handlers: {
    'api-gateway:test': { ok: true, ms: 80, models: ['m1'] },
    'api-gateway:claim-free': { ok: true, target: 'source', sourceId: 'free1', sources: [{ id: 'free1', label: '免费模型（W3 领取）', keySet: true, models: ['f1'], model: 'f1', baseURL: GW }] } } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  assert.deepEqual(t.ipc.last('api-gateway:claim-free'), { useFor: [] });
  assert.match(t.host.innerHTML, /原有 API Key 保持不变/);
  assert.equal(t.picked[0].gatewayId, 'free1');
});

for (const [code, f] of Object.entries(CLAIM_FAIL)) {
  test(`免费领取失败终态：${code}`, async () => {
    const t = setup({ handlers: { 'api-gateway:claim-free': { ok: false, code, error: 'x' } } });
    await t.view.open(); await settle();
    t.click('claim'); await settle();
    const html = t.host.innerHTML;
    assert.ok(html.includes(f.text), html);
    assert.equal(t.view.status().free, 'bad');
    if (f.actions.includes('w3')) assert.match(html, /data-cn="w3"[^>]*>打开 W3 登录/);
    if (f.actions.includes('site')) assert.match(html, /data-cn="site"/);
    if (f.actions.includes('claim')) assert.match(html, /data-cn="claim"[^>]*>重试/);
    assert.doesNotMatch(html, /你|吧|啦/, '正式口吻');
  });
}

test('未知失败码落到 failed 终态', async () => {
  const t = setup({ handlers: { 'api-gateway:claim-free': { ok: false, code: 'weird' } } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  assert.ok(t.host.innerHTML.includes(CLAIM_FAIL.failed.text));
});

test('Edge 未登录 W3：打开 W3 登录 → 等待 → 登录成功后自动重试领取', async () => {
  let n = 0;
  const t = setup({ handlers: {
    'api-gateway:claim-free': () => (++n === 1 ? { ok: false, code: 'needs_login' } : { ok: true, target: 'default', gateway: { keySet: true, group: 'free', baseURL: GW, models: ['g'], model: 'g' } }),
    'w3-login:login': { state: 'logging-in', enabled: true } } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  t.click('w3'); await settle();
  assert.match(t.host.innerHTML, /等待 W3 登录…/);
  assert.equal(t.ipc.count('w3-login:login'), 1);
  t.ipc.emit('w3-login:state', { state: 'logging-in' }); await settle();
  assert.equal(n, 1, '登录中不重试');
  t.ipc.emit('w3-login:state', { state: 'ok' }); await settle();
  assert.equal(n, 2, '登录成功自动重试');
  assert.equal(t.view.status().free, 'ok');
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0);
});

test('Edge 未登录 W3：「手动登录」不置灰、可连点，走 w3-login:manual，登好后自动重试领取', async () => {
  let n = 0;
  const t = setup({ handlers: {
    'api-gateway:claim-free': () => (++n === 1 ? { ok: false, code: 'needs_login' } : { ok: true, target: 'default', gateway: { keySet: true, group: 'free', baseURL: GW, models: ['g'], model: 'g' } }),
    'w3-login:manual': { state: 'logging-in', enabled: true } } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  assert.match(t.host.innerHTML, /data-cn="w3"[^>]*>打开 W3 登录<\/button><button type="button" class="lc-f1-conn-btn" data-cn="manual">手动登录</, '紧跟「打开 W3 登录」、次要样式');
  t.click('manual'); await settle();
  assert.equal(t.ipc.count('w3-login:manual'), 1);
  assert.ok(t.toasts.some(x => /正在打开登录页/.test(x)), '点了立刻有提示');
  assert.ok(!t.toasts.some(x => /已在默认浏览器打开/.test(x)), '真正打开前不说已打开（复审 Codex P1-4）');
  assert.match(t.host.innerHTML, /等待 W3 登录…/);
  assert.doesNotMatch(t.host.innerHTML, /data-cn="manual"[^>]*disabled/, '等待中「手动登录」仍可点');
  t.click('manual'); await settle();
  assert.equal(t.ipc.count('w3-login:manual'), 2, '可连点，每次都交给主进程重开');
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 1, '只挂一个监听');
  t.ipc.emit('w3-login:state', { state: 'ok' }); await settle();
  assert.equal(n, 2, '登录成功自动重试');
  assert.equal(t.view.status().free, 'ok');
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0);
});

async function manualCase(manualHandler, extraHandlers = {}) {
  const t = setup({ handlers: { 'api-gateway:claim-free': { ok: false, code: 'needs_login' }, 'w3-login:manual': manualHandler, ...extraHandlers } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  t.click('manual'); await settle();
  return t;
}
test('手动登录：IPC 抛异常时立即结束等待并清理监听', async () => {
  const t = await manualCase(() => { throw new Error('boom'); });
  assert.equal(t.view._state.w3Wait, false, '不再显示等待');
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0, '不残留监听');
  assert.ok(t.toasts.some(x => /W3 登录未完成：w3 登录入口没有响应/.test(x)), t.toasts.join(' | '));
  assert.doesNotMatch(t.host.innerHTML, /等待 W3 登录…/);
});
test('手动登录：主进程返回已暂停（不是 logging-in）时立即结束并说原因', async () => {
  const paused = { state: 'need-login', paused: true, reason: 'signed-out', enabled: true };
  const t = await manualCase(paused, { 'w3-login:status': paused });
  assert.equal(t.view._state.w3Wait, false);
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0);
  assert.ok(t.toasts.some(x => /W3 登录未完成：已退出 w3 登录/.test(x)), t.toasts.join(' | '));
});
test('手动登录：Edge 不支持登录通道（pipe-unsupported、enabled:false）就地说明，不打开模型网关网站', async () => {
  const pipe = { state: 'error', reason: 'pipe-unsupported', enabled: false, pipeUnsupported: true };
  const t = await manualCase(pipe, { 'w3-login:status': pipe });
  assert.equal(t.sites.length, 0, '不另开网站');
  assert.equal(t.view._state.w3Wait, false);
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0);
  assert.ok(t.toasts.some(x => /Edge 不支持 HUB-H 的登录通道，HUB-H 没法保存 w3 登录/.test(x)), t.toasts.join(' | '));
});
test('手动登录：失败推送先于 IPC 旧回复到达时以推送为准，结束等待；浏览器等待时才说去浏览器里登', async () => {
  let t;
  const manual = () => {
    t.ipc.emit('w3-login:state', { state: 'logging-in', reason: 'browser-waiting', enabled: true });
    t.ipc.emit('w3-login:state', { state: 'error', reason: 'no-edge', parked: true, enabled: true });
    return { state: 'logging-in', reason: 'browser-waiting', enabled: true }; // 返回那一刻生成的旧状态
  };
  t = setup({ handlers: { 'api-gateway:claim-free': { ok: false, code: 'needs_login' }, 'w3-login:manual': () => manual(),
    'w3-login:status': { state: 'error', reason: 'no-edge', parked: true, enabled: true } } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  t.click('manual'); await settle();
  assert.ok(t.toasts.some(x => /请在浏览器里完成 w3 登录/.test(x)), t.toasts.join(' | '));
  assert.equal(t.view._state.w3Wait, false, '旧回复不把界面拉回等待');
  assert.ok(t.toasts.some(x => /W3 登录未完成：本机没有找到 Edge/.test(x) && /重新确认/.test(x)), t.toasts.join(' | '));
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0);
  assert.equal(t.sites.length, 0);
});

test('W3 登录中心不可用：退回打开网站并提示', async () => {
  const t = setup({ handlers: { 'api-gateway:claim-free': { ok: false, code: 'needs_login' }, 'w3-login:login': { enabled: false } } });
  await t.view.open(); await settle();
  t.click('claim'); await settle();
  t.click('w3'); await settle();
  assert.equal(t.sites.length, 1);
  assert.ok(t.toasts.some(x => /W3 登录入口不可用/.test(x)));
});

test('免费额度用尽：写明重置时间，签到与改用其他免费模型', async () => {
  const t = setup({ gateway: { keySet: true, group: 'free', baseURL: GW, models: ['DeepSeek-V3.2', 'GLM-5.2-WX'], model: 'DeepSeek-V3.2' }, handlers: {
    'api-gateway:test': { ok: false, code: 'quota', error: '额度不足' } } });
  await t.view.open(); await settle();
  assert.ok(t.host.innerHTML.includes(QUOTA_TEXT));
  assert.equal(t.view.status().free, 'bad');
  assert.match(t.host.innerHTML, /data-cn="swap"[^>]*>改用其他免费模型/);
  t.click('swap');
  assert.deepEqual(t.picked.at(-1), { source: 'gateway', gatewayId: 'default', model: 'GLM-5.2-WX' });
});

test('部门 Key 已保存：打开时只查列表，明确点击才测试对话；测试连接与更换', async () => {
  const t = setup({ gateway: { keySet: true, group: 'default', baseURL: GW, models: ['GLM-5.2-WX'], model: 'GLM-5.2-WX' }, handlers: {
    'api-gateway:test': { ok: true, ms: 120, models: ['GLM-5.2-WX'] } } });
  await t.view.open(); await settle();
  assert.equal(t.ipc.count('api-gateway:test'), 1);
  assert.deepEqual(t.ipc.last('api-gateway:test'), { sourceId: 'default' });
  assert.match(t.host.innerHTML, /已保存 · 已找到模型 · GLM-5.2-WX/);
  assert.doesNotMatch(t.host.innerHTML, /已收到模型回复|连接正常/);
  assert.match(t.host.innerHTML, /data-cn="test-dept"/); assert.match(t.host.innerHTML, /data-cn="replace"[^>]*>更换/);
  assert.deepEqual({ ...t.view.status(), claim: undefined }, { free: 'none', dept: true, own: false, text: '部门 API Key 已保存', claim: undefined });
  const b = t.click('test-dept');
  assert.equal(b.textContent, '正在测试…');
  await settle();
  assert.equal(t.ipc.count('api-gateway:test'), 2);
  assert.equal(t.ipc.last('api-gateway:test').verifyChat, true);
  assert.ok(t.toasts.includes('已收到模型回复'));
});

test('部门 Key 连接失败：红字原因，status.text 写连接异常', async () => {
  const t = setup({ gateway: { keySet: true, group: 'default', baseURL: GW, models: ['m'], model: 'm' }, handlers: {
    'api-gateway:test': { ok: false, code: 'unreachable', error: '连不上网关' } } });
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /未取得模型列表：连不上网关/);
  assert.match(t.view.status().text, /部门 API Key 连接异常/);
});

const found = [{ id: 'f1', source: 'Claude Code' }, { id: 'f2', source: 'OpenCode' }];
const choice = { id: 'handle1', source: 'Claude Code', masked: '…1f2e', baseURL: 'https://team.example/prefix/v1', model: 'm', protocol: 'chat' };
const other = { ...choice, id: 'handle2', masked: '…5678', baseURL: 'https://other.example/v1' };

function setupImports({ handlers = {}, ...options } = {}) {
  return setup({ ...options, handlers: {
    'api-gateway:detect': { ok: true, found },
    'api-gateway:preview': { ok: true, choices: [choice] },
    'api-gateway:adopt': { ok: true, sourceId: 'dept', source: { id: 'dept', model: 'current' } },
    'api-gateway:discard': { ok: true },
    ...handlers,
  } });
}

test('启动只读 HUB 状态；打开只列工具；只允许所点来源预览，验证前不发请求', async () => {
  const t = setupImports();
  await t.view.load();
  assert.equal(t.ipc.count('api-gateway:detect'), 0);
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /发现本机配置/);
  assert.match(t.host.innerHTML, /Claude Code/);
  assert.match(t.host.innerHTML, /OpenCode/);
  assert.doesNotMatch(t.host.innerHTML, /team\.example|…1f2e/);
  t.click('adopt', 'f1');
  t.click('allow', 'not-found');
  assert.equal(t.ipc.count('api-gateway:preview'), 0);
  assert.equal(t.ipc.count('api-gateway:adopt'), 0);
  t.click('allow', 'f1');
  assert.match(t.host.innerHTML, /正在读取/);
  t.click('allow', 'f2'); await settle();
  assert.equal(t.ipc.count('api-gateway:preview'), 1);
  assert.deepEqual(t.ipc.last('api-gateway:preview'), { id: 'f1' });
  assert.equal(t.ipc.count('api-gateway:adopt') + t.ipc.count('api-gateway:test') + t.ipc.count('api-sources:add'), 0);
  assert.ok(t.host.innerHTML.includes(choice.baseURL));
  assert.match(t.host.innerHTML, /…1f2e/);
  assert.doesNotMatch(t.host.innerHTML, /data-cn-url|data-cn-key/);
  assert.equal(t.host.querySelector('[data-cn-model]').value, 'm');
  t.input('url', other.baseURL);
  t.input('model', 'new');
  t.input('protocol', 'anthropic');
  assert.equal(t.view._state.importFlow.url, choice.baseURL);
  t.click('adopt'); await settle();
  const { requestId, ...args } = t.ipc.last('api-gateway:adopt');
  assert.ok(requestId);
  assert.deepEqual(args, { id: 'handle1', model: 'new', protocol: 'anthropic' });
  assert.deepEqual(t.picked[0], { source: 'gateway', gatewayId: 'dept', model: 'current', protocol: 'anthropic' });
  assert.deepEqual(t.ipc.last('api-gateway:discard'), { ids: ['handle1'] });
  assert.equal(t.view._state.importFlow, null);
});

test('已有默认免费来源时，选中导入返回的命名来源，不携带默认线路参数', async () => {
  const t = setupImports({ gateway: { keySet: true, group: 'free', baseURL: GW, model: 'free' } });
  await t.view.open(); await settle();
  t.click('allow', 'f1'); await settle();
  t.click('adopt'); await settle();
  assert.deepEqual(t.picked[0], { source: 'gateway', gatewayId: 'dept', model: 'current' });
  assert.equal('useFor' in t.ipc.last('api-gateway:adopt'), false);
});

test('多组配置必须明确选择，支持重新选择，验证只带最后一次选中的引用', async () => {
  const t = setupImports({ handlers: { 'api-gateway:preview': { ok: true, choices: [choice, other] } } });
  await t.view.open(); t.click('allow', 'f1'); await settle();
  assert.match(t.host.innerHTML, /确认钥匙发往哪里/);
  assert.doesNotMatch(t.host.innerHTML, /data-cn="adopt"/);
  t.click('adopt'); t.click('choose-import', '0');
  assert.ok(t.host.innerHTML.includes(choice.baseURL));
  assert.ok(!t.host.innerHTML.includes(other.baseURL));
  t.input('model', 'old');
  t.click('reselect'); t.click('choose-import', '1');
  assert.ok(!t.host.innerHTML.includes(choice.baseURL));
  assert.ok(t.host.innerHTML.includes(other.baseURL));
  assert.equal(t.ipc.count('api-gateway:adopt') + t.ipc.count('api-gateway:test'), 0);
  t.click('adopt'); await settle();
  assert.equal(t.ipc.last('api-gateway:adopt').id, 'handle2');
  assert.equal(t.ipc.last('api-gateway:adopt').model, other.model);
  assert.deepEqual(t.ipc.last('api-gateway:discard'), { ids: ['handle1', 'handle2'] });
});

test('放弃预览和关闭均释放同一来源的全部引用，不污染手填草稿', async () => {
  const t = setupImports({ handlers: { 'api-gateway:preview': { ok: true, choices: [choice, other] } } });
  await t.view.open();
  t.click('manual-entry');
  t.input('url', GW); t.input('key', KEY);
  t.click('imports'); await settle(); t.click('allow', 'f1'); await settle();
  t.click('choose-import', '1'); t.click('discard');
  assert.equal(t.view._state.paste.url, GW);
  assert.equal(t.view._state.paste.key, KEY);
  assert.deepEqual(t.ipc.last('api-gateway:discard'), { ids: ['handle1', 'handle2'] });
  t.click('imports'); await settle(); t.click('allow', 'f1'); await settle();
  t.view.close();
  assert.equal(t.ipc.count('api-gateway:discard'), 2);
  assert.equal(t.ipc.count('api-gateway:adopt'), 0);
  assert.equal(t.view._state.paste.key, '');
});

test('迟到的发现不打断手填，迟到的预览只释放不回显', async () => {
  let detect, preview;
  const t = setupImports({ handlers: {
    'api-gateway:detect': () => new Promise(r => { detect = r; }),
    'api-gateway:preview': () => new Promise(r => { preview = r; }),
  } });
  const opening = t.view.open();
  t.input('key', KEY);
  detect({ ok: true, found }); await opening;
  assert.match(t.host.innerHTML, /data-cn-key/);
  assert.equal(t.host.querySelector('[data-cn-key]').value, KEY);
  t.click('imports'); detect({ ok: true, found }); await settle(); t.click('allow', 'f2'); t.view.close();
  preview({ ok: true, choices: [choice, other] }); await settle();
  assert.deepEqual(t.ipc.last('api-gateway:discard'), { ids: ['handle1', 'handle2'] });
  assert.equal(t.view._state.importFlow, null);
  assert.doesNotMatch(t.host.innerHTML, /team\.example|…1f2e/);
});

test('未配对地址和钥匙或者读取异常时可转手填，不回显底层异常路径', async () => {
  for (const response of [{ ok: true, choices: [] }, { ok: true, choices: [{ ...choice, baseURL: 'https://bad.example?key=private' }] },
    () => { throw new Error('private-file-path'); }]) {
    const t = setupImports({ handlers: { 'api-gateway:preview': response } });
    await t.view.open(); t.click('allow', 'f1'); await settle();
    assert.match(t.host.innerHTML, /手动填写/);
    assert.doesNotMatch(t.host.innerHTML, /private|data-cn="adopt"/);
    t.click('manual-entry');
    assert.match(t.host.innerHTML, /data-cn-url/);
    assert.equal(t.ipc.count('api-gateway:adopt'), 0);
  }
});

test('一次性导入失败不能复用旧引用；再次授权、取消后丢弃迟到的成功', async () => {
  let n = 0, done;
  const t = setupImports({ handlers: {
    'api-gateway:detect': () => ({ ok: true, found: [{ id: 'f' + (++n), source: 'Claude Code' }] }),
    'api-gateway:preview': req => ({ ok: true, choices: [req.id === 'f1' ? choice : other] }),
    'api-gateway:adopt': req => req.id === 'handle1' ? { ok: false, code: 'model_needed' } : new Promise(r => { done = r; }),
  } });
  await t.view.open(); t.click('allow', 'f1'); await settle();
  t.click('adopt'); await settle();
  assert.match(t.host.innerHTML, /补充模型名/);
  t.click('adopt');
  assert.equal(t.ipc.count('api-gateway:adopt'), 1);
  assert.equal(t.ipc.count('api-gateway:detect'), 2);
  t.click('allow', 'f2'); await settle();
  assert.deepEqual(t.ipc.last('api-gateway:preview'), { id: 'f2' });
  t.input('model', 'chat-b');
  t.click('adopt');
  const req = t.ipc.last('api-gateway:adopt');
  assert.equal(req.id, 'handle2');
  assert.equal(req.model, 'chat-b');
  t.click('cancel');
  assert.deepEqual(t.ipc.last('api-gateway:cancel'), { requestId: req.requestId });
  assert.deepEqual(t.ipc.last('api-gateway:discard'), { ids: ['handle2'] });
  done({ ok: true, sourceId: 'old' }); await settle();
  assert.deepEqual(t.picked, []);
  assert.match(t.host.innerHTML, /需要重新授权/);
});

test('自建服务：列出非网关来源，测试连接走 api-gateway:test，用于新会话回调负责人', async () => {
  const sources = [{ id: 'default', keySet: false, baseURL: GW }, { id: 's1', label: '团队 Qwen', keySet: true, enabled: true, baseURL: 'https://qwen.team.example/v1', models: ['qwen3-coder-plus'], model: 'qwen3-coder-plus' }];
  let fail = false;
  const t = setup({ sources, handlers: { 'api-gateway:test': () => (fail ? { ok: false, error: '接口返回 401' } : { ok: true, sources }) } });
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /团队 Qwen/); assert.match(t.host.innerHTML, /qwen3-coder-plus/);
  assert.deepEqual({ ...t.view.status(), claim: undefined }, { free: 'none', dept: false, own: true, text: '自建服务 1 个', claim: undefined });
  t.click('test-own', 's1'); await settle();
  assert.equal(t.ipc.last('api-gateway:test').sourceId, 's1');
  assert.equal(t.ipc.last('api-gateway:test').verifyChat, true);
  assert.match(t.host.innerHTML, /已收到模型回复/);
  fail = true; t.click('test-own', 's1'); await settle();
  assert.match(t.host.innerHTML, /连接测试失败：接口返回 401/);
  t.click('setdef', 's1');
  assert.deepEqual(t.picked.at(-1), { source: 'gateway', gatewayId: 's1', model: 'qwen3-coder-plus' });
});

test('粘贴部门通知：本机预览，确认后另存，不改任何工具默认线路', async () => {
  const t = setup({ handlers: { 'api-sources:add': req => ({ ok: true, sourceId: 'd1', source: { keySet: true, baseURL: req.baseURL, models: ['GLM-5.2-WX', 'x'], model: req.model } }) } });
  await t.view.open(); await settle();
  t.click('paste');
  t.input('paste', `部门 API 已开通：\n地址：${GW}\nkey：${KEY}\n推荐模型 GLM-5.2-WX`);
  t.click('preview');
  assert.equal(t.ipc.count('api-sources:add'), 0);
  assert.ok(!t.host.innerHTML.includes(KEY), '完整 key 不进 HTML');
  assert.equal(t.host.querySelector('[data-cn-key]').value, KEY);
  t.click('connect'); await settle();
  const { requestId, ...options } = t.ipc.last('api-sources:add');
  assert.ok(requestId);
  assert.deepEqual(options, { baseURL: GW, apiKey: KEY, label: '部门 API Key', model: 'GLM-5.2-WX', protocol: 'auto', headerAuth: null });
  assert.equal(t.ipc.count('api-gateway:save'), 0);
  assert.match(t.host.innerHTML, /已收到模型回复/);
  assert.match(t.host.innerHTML, /已加密保存至本机/);
  assert.deepEqual(t.picked[0], { source: 'gateway', gatewayId: 'd1', model: 'GLM-5.2-WX' });
  assert.ok(!JSON.stringify(t.view._state).includes(KEY));
});

// 12-20 用户：只粘裸 Key 时公司版回退到部门模型网关，并写明已填入；仍须用户点「验证并使用」才发送。非公司版照旧报缺地址。
test('公司版只粘贴 sk- 钥匙时填入部门网关并说明，点击验证才发送；非公司版仍须明确选择', async () => {
  const t = setup({ extra: { company: true } });
  await t.view.open();
  t.view.preview(KEY);
  assert.match(t.host.innerHTML, /原文没写地址，已填入部门模型网关/);
  assert.equal(t.ipc.count('api-sources:add'), 0);
  await t.view.connect();
  assert.equal(t.ipc.last('api-sources:add').baseURL, GW);

  const o = setup({ extra: { company: false } });
  await o.view.open();
  o.view.preview(KEY);
  await o.view.connect();
  assert.match(o.host.innerHTML, /还缺接口地址/);
  o.click('gateway');
  assert.equal(o.ipc.count('api-sources:add'), 0);
  await o.view.connect();
  assert.equal(o.ipc.last('api-sources:add').baseURL, GW);
});

test('多地址须选择后确认，遇到多把钥匙不自动取第一把', async () => {
  const t = setup();
  await t.view.open();
  t.view.preview(`https://docs.example/help\nhttps://api.example/v1\n${KEY}`);
  assert.match(t.host.innerHTML, /多个地址/);
  await t.view.connect();
  t.click('choose', '1');
  assert.equal(t.ipc.count('api-sources:add'), 0);
  await t.view.connect();
  assert.equal(t.ipc.last('api-sources:add').baseURL, 'https://api.example/v1');
  t.view.preview(`https://docs.example/help\n${KEY}\n${KEY}b`);
  await t.view.connect();
  assert.match(t.host.innerHTML, /多把钥匙/);
  assert.equal(t.ipc.count('api-sources:add'), 1);
});

test('地址与钥匙分栏，缺模型保留输入，补填模型后按返回协议和最终来源选中', async () => {
  let n = 0;
  const t = setup({ handlers: { 'api-sources:add': req => ++n === 1 ? { ok: false, code: 'model_needed' }
    : { ok: true, sourceId: 's9', source: { id: 's9', label: req.label, model: req.model, protocol: 'anthropic' } } } });
  await t.view.open();
  t.input('url', 'https://qwen.team.example/v1');
  t.input('key', KEY);
  await t.view.connect();
  assert.equal(t.ipc.last('api-sources:add').label, '自建服务 · qwen.team.example');
  assert.match(t.host.innerHTML, /未取得模型列表/);
  assert.match(t.host.innerHTML, /data-cn-model/);
  t.input('model', 'qwen3-coder-plus');
  await t.view.connect();
  assert.equal(t.ipc.last('api-sources:add').apiKey, KEY);
  assert.equal(t.ipc.count('api-gateway:save'), 0);
  assert.match(t.host.innerHTML, /仅可用于 Claude Code/);
  assert.deepEqual(t.picked[0], { source: 'gateway', gatewayId: 's9', model: 'qwen3-coder-plus', protocol: 'anthropic' });
});

test('默认源是免费 Key，粘贴部门 Key 时另存，不覆盖', async () => {
  const t = setup({ gateway: { keySet: true, group: 'free', baseURL: GW, models: ['f'], model: 'f' }, handlers: {
    'api-gateway:test': { ok: true, ms: 50 }, 'api-sources:add': { ok: true, sourceId: 'd2', source: { id: 'd2', models: ['m'], model: 'm' } } } });
  await t.view.open(); await settle();
  t.view.preview(`${GW}\n${KEY}`);
  await t.view.connect();
  assert.equal(t.ipc.count('api-gateway:save'), 0);
  assert.equal(t.ipc.last('api-sources:add').label, '部门 API Key');
});

test('打码的 Key：就地红字 + 重新粘贴，不发请求', async () => {
  const t = setup();
  await t.view.open(); await settle();
  t.view.preview('已保存 · sk-…8f2a');
  assert.match(t.host.innerHTML, /API Key 显示不完整/);
  assert.match(t.host.innerHTML, /data-cn="repaste"/);
  assert.equal(t.ipc.count('api-gateway:save') + t.ipc.count('api-sources:add'), 0);
});

test('连接失败：可重试、更换地址、改用免费模型，换地址不带旧凭据', async () => {
  const extra = 'only-for-first-endpoint';
  const t = setup({ handlers: { 'api-sources:add': { ok: false, code: 'bad_key', error: `接口拒绝了 ${extra}` } } });
  await t.view.open();
  t.view.preview(`地址 https://bad.team.example/v1\nkey ${KEY}`);
  t.click('options');
  t.input('header', 'X-codehub-token');
  t.input('mode', 'extra');
  await t.view.connect();
  assert.equal(t.ipc.count('api-sources:add'), 0);
  t.input('extra', extra);
  await t.view.connect();
  assert.deepEqual(t.ipc.last('api-sources:add').headerAuth, { name: 'X-codehub-token', mode: 'extra', value: extra });
  assert.ok(!t.host.innerHTML.includes(extra));
  assert.match(t.host.innerHTML, /连接失败/);
  assert.match(t.host.innerHTML, /data-cn="repaste"/); assert.match(t.host.innerHTML, /data-cn="editheader"/); assert.match(t.host.innerHTML, /data-cn="usefree"/);
  t.click('editheader');
  t.input('url', 'https://good.team.example/v1');
  assert.equal(t.view._state.paste.key, '');
  assert.equal(t.view._state.paste.extra, '');
  await t.view.connect();
  assert.equal(t.ipc.count('api-sources:add'), 1);
  t.input('key', 'new-key');
  t.input('mode', 'replace');
  t.input('protocol', 'chat');
  await t.view.connect();
  assert.equal(t.ipc.last('api-sources:add').protocol, 'chat');
  assert.deepEqual(t.ipc.last('api-sources:add').headerAuth, { name: 'X-codehub-token', mode: 'replace' });
  assert.equal(t.ipc.last('api-sources:add').baseURL, 'https://good.team.example/v1');
});

test('粘贴事件不自动验证，取消和关闭后迟到的成功回复不会选中旧来源', async () => {
  let done;
  const t = setup({ handlers: { 'api-sources:add': () => new Promise(r => { done = r; }) } });
  await t.view.open();
  t.click('paste');
  t.input('paste', `${GW}\n${KEY}`);
  await settle();
  assert.equal(t.ipc.count('api-sources:add'), 0);
  t.click('preview'); t.click('connect');
  assert.match(t.host.innerHTML, /取消验证/);
  t.click('cancel');
  assert.deepEqual(t.ipc.last('api-gateway:cancel'), { requestId: t.ipc.last('api-sources:add').requestId });
  const old = done;
  t.click('connect');
  old({ ok: true, sourceId: 's1', model: 'm' });
  await settle();
  assert.match(t.host.innerHTML, /取消验证/);
  t.view.close();
  done({ ok: true, sourceId: 's2', model: 'm' });
  await settle();
  assert.equal(t.ipc.count('api-gateway:cancel'), 2);
  assert.deepEqual(t.picked, []);
  assert.ok(!JSON.stringify(t.view._state).includes(KEY));
  assert.equal(t.host.querySelector('[data-cn-key]').value, '');
});

test('返回：关闭视图并回调 onBack；高级设置不可用时提示', async () => {
  let back = 0;
  const ipc = fakeIpc({ 'api-gateway:get': { ok: true, gateway: { keySet: false } }, 'api-sources:list': { ok: true, sources: [] } });
  const host = fakeHost(), toasts = [];
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, escapeHtml: null, toast: x => toasts.push(x), onBack: () => back++, claimUi: { ...realClaim, claimAvailable: () => true } });
  view.mount(host); await view.open(); await settle();
  host.handlers.click({ target: button('advanced') });
  assert.ok(toasts.some(x => /高级设置暂不可用/.test(x)));
  host.handlers.click({ target: button('back') });
  assert.equal(back, 1); assert.equal(host.hidden, true); assert.equal(view.isOpen, false);
});

test('读取失败：给出原因，不留空白', async () => {
  const t = setup({ handlers: { 'api-gateway:get': () => { throw new Error('boom'); }, 'api-sources:list': () => { throw new Error('boom'); } } });
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /连接状态读取失败/);
});

test('onStatus 只在状态变化时回调', async () => {
  const t = setup();
  await t.view.open(); await settle();
  const n = t.statuses.length;
  t.view.refresh(); await settle();
  assert.equal(t.statuses.length, n);
});

test('负责人接口：claim() 返回 Promise，已在跑返回同一个；status().claim 带进度、秒数与终态；onStatus 每次变化都回调', async () => {
  let resolve;
  const t = setup({ handlers: { 'api-gateway:claim-free': () => new Promise(r => { resolve = r; }) } });
  await t.view.open(); await settle();
  const p1 = t.view.claim({ auto: true }), p2 = t.view.claim();
  assert.equal(p1, p2, '同一趟');
  assert.equal(t.view.status().claim.phase, 'run');
  const before = t.statuses.length;
  t.ipc.emit('api-gateway:claim-progress', { text: '正在打开模型网关…' });
  assert.ok(t.statuses.length > before, '进度变化回调 onStatus');
  assert.equal(t.statuses.at(-1).claim.text, '正在打开模型网关…');
  resolve({ ok: true, target: 'source', sourceId: 'free1', sources: [{ id: 'free1', label: '免费模型（W3 领取）', keySet: true, baseURL: GW, models: ['f1'], model: 'f1' }] });
  const r = await p1;
  assert.deepEqual(r, { ok: true, pick: { source: 'gateway', gatewayId: 'free1', model: 'f1' } });
  assert.equal(t.statuses.at(-1).free, 'ok');
  assert.equal(t.view.status().claim.phase, 'ok');
});

test('负责人接口：claim() 失败返回 code 与 error，status().claim 为 bad', async () => {
  const t = setup({ handlers: { 'api-gateway:claim-free': { ok: false, code: 'unreachable' } } });
  await t.view.open(); await settle();
  const r = await t.view.claim();
  assert.equal(r.ok, false); assert.equal(r.code, 'unreachable'); assert.equal(r.error, CLAIM_FAIL.unreachable.text);
  assert.deepEqual(t.view.status().claim, { phase: 'bad', text: CLAIM_FAIL.unreachable.text, seconds: 0, code: 'unreachable', error: CLAIM_FAIL.unreachable.text });
});

test('负责人接口：auto 领取在非公司版静默返回，不弹提示、不发请求', async () => {
  const t = setup({ claimAvailable: false });
  await t.view.open(); await settle();
  const r = await t.view.claim({ auto: true });
  assert.equal(r.ok, false); assert.equal(r.code, 'unavailable');
  assert.equal(t.toasts.length, 0); assert.equal(t.ipc.count('api-gateway:claim-free'), 0);
});

test('free 判据：领取写进默认源（网关目录没推出 free 分组）也算 ok，不算部门 Key', async () => {
  const t = setup({ handlers: { 'api-gateway:test': { ok: true, ms: 10 }, 'api-gateway:claim-free': { ok: true, target: 'default', gateway: { keySet: true, group: '', baseURL: GW, models: ['m'], model: 'm' } } } });
  await t.view.open(); await settle();
  await t.view.claim(); await settle();
  const st = t.view.status();
  assert.equal(st.free, 'ok'); assert.equal(st.dept, false);
});

// ---- 返工 12-10（两家审查 P1-4 / P1-6 / P1-7）----
test('部门卡测试连接：部门 Key 另存为来源时按来源 id 测，不测默认源里的免费 Key', async () => {
  const sources = [{ id: 'd2', label: '部门 API Key', keySet: true, baseURL: GW, models: ['m'], model: 'm' }];
  const t = setup({ sources, gateway: { keySet: true, origin: 'ascend-free', baseURL: GW, models: ['f'], model: 'f' }, handlers: {
    'api-gateway:test': { ok: true, ms: 9 }, 'api-sources:refresh': { ok: true, sources } } });
  await t.view.open(); await settle();
  const before = t.ipc.count('api-gateway:test');
  t.click('test-dept'); await settle();
  assert.equal(t.ipc.last('api-gateway:test').sourceId, 'd2');
  assert.equal(t.ipc.last('api-gateway:test').verifyChat, true);
  assert.equal(t.ipc.count('api-gateway:test'), before + 1);
});

test('没有部门 Key、默认源是免费 Key：打开时的自动检测失败不显示在部门卡上', async () => {
  const t = setup({ gateway: { keySet: true, origin: 'ascend-free', baseURL: GW, models: ['f'], model: 'f' }, handlers: {
    'api-gateway:test': { ok: false, code: 'unreachable', error: '连不上网关' } } });
  await t.view.open(); await settle();
  assert.doesNotMatch(t.host.innerHTML, /连不上网关/);
  assert.equal(t.view.status().dept, false);
});

test('免费来源判据复用 core/token-free-source：origin 标记即算免费', async () => {
  const t = setup({ gateway: { keySet: true, origin: 'ascend-free', label: 'API 网关', baseURL: GW, models: ['f'], model: 'f' }, handlers: { 'api-gateway:test': { ok: true } } });
  await t.view.open(); await settle();
  assert.equal(t.view.status().free, 'ok');
});

test('非公司版点「一键获取」：按钮不卡在「正在获取…」，给出原因', async () => {
  const t = setup({ claimAvailable: false });
  await t.view.open(); await settle();
  const r = await t.view.claim({ auto: false });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unavailable');
  assert.doesNotMatch(t.host.innerHTML, /正在获取…/);
  assert.ok(t.toasts.some(x => /仅公司版可用/.test(x)));
});

test('关掉连接管理：摘掉等待 W3 登录的监听，之后登录成功也不在后台领取', async () => {
  const t = setup({ handlers: { 'w3-login:login': { state: 'logging-in' }, 'api-gateway:claim-free': { ok: false, code: 'needs_login', error: 'x' } } });
  await t.view.open(); await settle();
  t.click('w3'); await settle();
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 1);
  t.view.close();
  assert.equal((t.ipc.listeners['w3-login:state'] || []).length, 0);
  t.ipc.emit('w3-login:state', { state: 'ok' }); await settle();
  assert.equal(t.ipc.count('api-gateway:claim-free'), 0);
});

test('粘贴示例：默认收起、只有一行「看示例」；点开才现场识别，点别的示例换结果；全程不发请求', async () => {
  const t = setup();
  await t.view.open(); await settle();
  const before = t.ipc.calls.length;
  assert.match(t.host.innerHTML, /地址和钥匙/);
  assert.match(t.host.innerHTML, /看示例 ▾/);
  assert.doesNotMatch(t.host.innerHTML, /data-cn-ex>/);
  assert.equal(t.view._state.paste.ex.res, null); // 收起时不预先计算
  t.click('examples');
  assert.match(t.host.innerHTML, /收起示例 ▴/);
  assert.match(t.host.innerHTML, /它会识别出：/);
  assert.match(t.host.innerHTML, /sk-…1234/);
  t.click('ex-pick', 'key');
  // 12-20：公司版「只有一串 Key」示例与实际识别一致，显示已填入部门网关；非公司版仍提示补地址。
  assert.match(t.host.innerHTML, new RegExp(GW.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
  t.click('ex-pick', 'curl');
  assert.match(t.host.innerHTML, /https:\/\/api\.example\.com\/v1/);
  assert.match(t.host.innerHTML, /deepseek-chat/);
  assert.match(t.host.innerHTML, /（自建服务）/);
  assert.match(t.host.innerHTML, /aria-pressed="true">curl 命令/);
  assert.equal(t.ipc.calls.length, before);
  assert.equal(t.view._state.paste.text, ''); // 不往粘贴框里填
  t.click('examples');
  assert.doesNotMatch(t.host.innerHTML, /data-cn-ex>/);
});

test('识别不出 Key：说人话 + 重新粘贴 / 看示例，点「看示例」就地展开', async () => {
  const t = setup();
  await t.view.open(); await settle();
  t.view.preview('这里没有 key，只有一句话');
  assert.match(t.host.innerHTML, /未识别到 API Key。请粘贴完整的 Key（通常以 sk- 开头）/);
  assert.match(t.host.innerHTML, /data-cn="repaste"/);
  assert.match(t.host.innerHTML, /data-cn="examples"[^>]*>看示例/);
  t.click('examples');
  assert.match(t.host.innerHTML, /它会识别出：/);
  assert.equal(t.ipc.count('api-gateway:save') + t.ipc.count('api-sources:add'), 0);
});

test('粘贴示例（复审 P2-2）：展开着切界面语言，示例原文跟着换；切完再打开也是新语言', async () => {
  let lang = 'zh'; const subs = [];
  const t = setup({ extra: { uiLang: () => lang, onLangChange: fn => { subs.push(fn); return () => {}; } } });
  await t.view.open(); await settle();
  assert.equal(subs.length, 0); // 没点过示例：不挂语言监听
  t.click('examples');
  assert.match(t.host.innerHTML, /各位好，部门 API 已开通/);
  assert.equal(subs.length, 1);
  lang = 'en'; subs[0]();
  assert.match(t.host.innerHTML, /Hi all, the department API is ready/);
  assert.match(t.host.innerHTML, /sk-…1234/);
  t.view.close(); lang = 'zh';
  subs[0](); // 关着时不重画
  assert.match(t.host.innerHTML, /Hi all/);
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /各位好，部门 API 已开通/);
  t.click('ex-pick', 'env'); t.click('ex-pick', 'notice');
  assert.equal(subs.length, 1); // 只挂一次
});

test('已存源测试缺模型，只给对应来源补模型，点击后可取消', async () => {
  let blocked = false, reply;
  const sources = ['a', 'b'].map(id => ({ id, keySet: true, baseURL: `https://${id}.example/v1` }));
  const t = setup({ sources, handlers: { 'api-gateway:test': () => blocked ? new Promise(r => { reply = r; }) : { ok: false, code: 'model_needed', error: '请提供模型名' } } });
  await t.view.open();
  for (const { id } of sources) {
    t.click('test-own', id); await settle();
    t.host.handlers.input({ target: { dataset: { id }, value: 'model-' + id, matches: s => s === '[data-cn-retry]' } });
  }
  blocked = true;
  t.click('test-own', 'b');
  const req = t.ipc.last('api-gateway:test');
  assert.equal(req.model, 'model-b');
  assert.equal(req.sourceId, 'b');
  assert.equal(req.verifyChat, true);
  t.click('cancel');
  assert.deepEqual(t.ipc.last('api-gateway:cancel'), { requestId: req.requestId });
  reply({ ok: true, model: 'model-b' });
  await settle();
  assert.doesNotMatch(t.host.innerHTML, /已收到模型回复/);
  assert.equal(t.picked.length, 0);
});

test('预览后换到另一份配置再切回，不沿用上次地址和钥匙', async () => {
  const t = setup();
  await t.view.open();
  t.view.preview(`${GW}\n${KEY}`);
  t.click('paste'); t.input('paste', '另一份配置'); t.click('fields');
  await t.view.connect();
  assert.equal(t.ipc.count('api-sources:add'), 0);
  // 新表单只回到预填的部门网关地址（12-20），钥匙不沿用。
  assert.equal(t.view._state.paste.url, DEFAULT_BASE_URL);
  assert.equal(t.view._state.paste.key, '');
});

test('全新用户只有应用自动生成的设置文件时，手填表单优先，仍保留导入', async () => {
  const t = setup({ handlers: { 'api-gateway:detect': { ok: true, found: [{ id: 'file', source: 'Claude Code 设置', hintOnly: true }] } } });
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /data-cn-url/);
  assert.match(t.host.innerHTML, /data-cn="imports"/);
  assert.equal(t.ipc.count('api-gateway:preview'), 0);
});
test('用户指定的原生对话或 Responses 完整路径必须原样交给主进程判别', async () => {
  for (const suffix of ['/messages', '/responses']) {
    const t = setup();
    await t.view.open(); await settle();
    const url = 'https://api.example.invalid/team/v1' + suffix;
    t.input('url', url); t.input('key', 'test-key-for-connection');
    t.click('connect'); await settle();
    assert.equal(t.ipc.last('api-sources:add').baseURL, url);
  }
});

test('CodeMate 先区分接口和账号，查看说明不取票、不发请求，手填另开空表单', async () => {
  const t = setup({ extra: { company: true } });
  await t.view.open(); await settle();
  t.input('url', GW); t.input('key', KEY);
  assert.match(t.host.innerHTML, /data-cn="codemate"/);
  t.click('codemate');
  assert.match(t.host.innerHTML, /接口地址和 API Key/);
  assert.match(t.host.innerHTML, /需要账号授权/);
  assert.doesNotMatch(t.host.innerHTML, /data-cn-key|data-cn-url|data-cn-paste/);
  t.click('account-info');
  assert.match(t.host.innerHTML, /勿粘贴密码或登录票据/);
  t.click('mate-fields');
  assert.match(t.host.innerHTML, /data-cn-url/);
  assert.equal(t.view._state.paste.url, DEFAULT_BASE_URL);
  assert.equal(t.view._state.paste.key, '');
  for (const name of ['api-sources:add','api-gateway:claim-free','api-gateway:preview','api-gateway:test','codeagent-pool:login']) {
    assert.equal(t.ipc.count(name), 0);
  }
  assert.equal(t.picked.length, 0);
});
test('其他版本不展示 CodeMate 授权指引', async () => {
  const t = setup({ extra: { company: false } });
  await t.view.open(); await settle();
  assert.doesNotMatch(t.host.innerHTML, /CodeMate/);
});

test('CodeMate 转入导入，再手填或放弃，均回空白地址表单', async () => {
  for (const action of ['manual-entry', 'discard']) {
    const t = setupImports({ extra: { company: true } });
    await t.view.open(); await settle();
    t.click('manual-entry'); t.input('url', GW); t.input('key', KEY);
    t.click('codemate'); t.click('imports'); await settle();
    if (action === 'discard') { t.click('allow', 'f1'); await settle(); }
    t.click(action);
    assert.equal(t.view._state.paste.tab, 'fields');
    assert.equal(t.view._state.paste.key, '');
    assert.match(t.host.innerHTML, /data-cn-url/);
    assert.equal(t.ipc.count('api-gateway:adopt'), 0);
    assert.equal(t.ipc.count('api-sources:add'), 0);
  }
});

test('个人账号由 CodeAgent 登录，目录查询与启用分开，只启用本人选定的模型', async () => {
  const used = [];
  const t = setup({ extra: { company: true, applyPersonal: (m, current) => { assert.ok(current()); used.push(m); return true; } },
    handlers: { 'codeagent-pool:personal-login': { ok: true }, 'company-proxy:personal-models': { ok: true, models: ['chat-a', 'chat-b'] } } });
  await t.view.open(); await settle(); t.click('codemate'); t.click('account-info');
  assert.equal(t.ipc.count('company-proxy:personal-models'), 0);
  t.click('mate-login'); await settle();
  assert.equal(t.ipc.count('codeagent-pool:personal-login'), 1);
  assert.equal(t.ipc.count('company-proxy:personal-models'), 0);
  t.click('mate-discover'); await settle();
  assert.match(t.host.innerHTML, /chat-b/); assert.deepEqual(used, []);
  t.input('account-model', 'chat-b'); t.click('mate-enable'); await settle();
  assert.deepEqual(used, ['chat-b']); assert.equal(t.ipc.count('api-sources:add'), 0);
});
test('个人目录刷新后按最新清单显示总数，第六项以后可启用', async () => {
  const used = [];
  const reply = { ok: true, models: ['old'] };
  const t = setup({ extra: { company: true, applyPersonal: m => { used.push(m); return true; } },
    handlers: { 'company-proxy:personal-models': () => reply } });
  await t.view.open(); await settle(); t.click('codemate'); t.click('account-info');
  t.click('mate-discover'); await settle();
  assert.match(t.host.innerHTML, /<b>1<\/b>/);
  reply.models = Array.from({ length: 9 }, (_, i) => 'extra-' + i);
  t.click('mate-discover'); await settle();
  assert.match(t.host.innerHTML, /<b>9<\/b>/);
  assert.doesNotMatch(t.host.innerHTML, />old<\/option>/);
  assert.equal((t.host.innerHTML.match(/<option[^>]*>extra-/g) || []).length, 9);
  assert.deepEqual(used, []);
  t.input('account-model', 'extra-8'); t.click('mate-enable'); await settle();
  assert.deepEqual(used, ['extra-8']);
});
test('个人账号过期、无权限、共享、空目录与请求异常不借用其他账号，不展示原始报错', async () => {
  for (const code of ['login', 'forbidden', 'shared', 'empty', 'failed', 'other']) {
    const t = setup({ extra: { company: true }, handlers: { 'company-proxy:personal-models': { ok: false, code, error: 'private detail', models: ['wrong'] } } });
    await t.view.open(); await settle(); t.click('codemate'); t.click('account-info'); t.click('mate-discover'); await settle();
    assert.match(t.host.innerHTML, /role="alert"/); assert.doesNotMatch(t.host.innerHTML, /private detail|wrong|data-cn="mate-enable"/);
    assert.equal(t.picked.length, 0);
  }
});
test('取消等待、切页或关闭后，迟到的个人目录不复活也不启用', async () => {
  for (const action of ['mate-cancel', 'fields', 'close']) {
    let finish;
    const t = setup({ extra: { company: true }, handlers: { 'company-proxy:personal-models': () => new Promise(resolve => { finish = resolve; }) } });
    await t.view.open(); await settle(); t.click('codemate'); t.click('account-info'); t.click('mate-discover'); t.click('mate-discover');
    assert.equal(t.ipc.count('company-proxy:personal-models'), 1);
    if (action === 'close') t.view.close(); else t.click(action);
    finish({ ok: true, models: ['late-model'] }); await settle();
    assert.doesNotMatch(t.host.innerHTML, /late-model|data-cn="mate-enable"/); assert.deepEqual(t.picked, []);
  }
});
