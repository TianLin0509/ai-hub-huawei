'use strict';
// 12-21 决策 1-B「API 来源 4 套合一」回归：老弹窗、Token 页部门 API 表单、免费 API 页、启动中心连接管理
// 合成一个「连接管理」（renderer/launch-f1-conn.js 为唯一实现，renderer/conn-dialog.js 为统一窗口）。
// 这些用例在合并前的代码上会失败：旧组件没有总览三段 / 删除 / 嵌入模式，老弹窗独立弹出，免费页有两个自动签到开关。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const realClaim = require('../renderer/api-gateway-claim');
const { createConnView } = require('../renderer/launch-f1-conn');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');

const GW = DEFAULT_BASE_URL.replace(/\/+$/, '');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function fakeIpc(handlers) {
  const calls = [];
  return {
    calls,
    async invoke(channel, req) { calls.push({ channel, req }); const h = handlers[channel]; return typeof h === 'function' ? h(req) : (h ?? { ok: false }); },
    on() {}, removeListener() {},
    count: ch => calls.filter(c => c.channel === ch).length,
    last: ch => [...calls].reverse().find(c => c.channel === ch)?.req,
  };
}
function fakeHost() {
  const handlers = {};
  const stub = () => ({ value: '', textContent: '', focus() {}, setSelectionRange() {}, querySelectorAll: () => [] });
  return { innerHTML: '', hidden: true, handlers, addEventListener(t, f) { handlers[t] = f; }, removeEventListener(t) { delete handlers[t]; },
    contains: () => true, querySelector: stub, querySelectorAll: () => [] };
}
const DEPT = { id: 'default', label: 'default', baseURL: GW, keySet: true, models: ['m1', 'm2'], enabledModels: ['m1'], model: 'm1' };
const OWN = { id: 'src_own00001', label: '自建服务', baseURL: 'https://llm.example.test/v1', keySet: true, models: ['x'], model: 'x' };
const PROVIDERS = {
  claude: { backend: 'api', baseURL: 'https://llm.example.test', apiKeySet: true },
  codex: { backend: 'proxy', upstream: 'gateway', model: 'm1' },
  'deepseek-acp': null,
};
function setup({ mode = 'dialog', sources = [DEPT, OWN], handlers = {}, extra = {} } = {}) {
  let list = sources.slice();
  const ipc = fakeIpc({
    'api-gateway:get': () => ({ ok: true, gateway: { keySet: list.some(s => s.id === 'default'), baseURL: GW, models: [] }, sources: list }),
    'api-sources:list': () => ({ ok: true, sources: list }),
    'api-gateway:detect': { ok: true, found: [] },
    'company-api:get': { ok: true, providers: PROVIDERS },
    'api-sources:remove': req => { list = list.filter(s => s.id !== req.sourceId); return { ok: true, sources: list }; },
    'api-sources:add': req => { const s = { id: 'src_new00001', baseURL: req.baseURL, keySet: true, model: 'model-a' }; list = [...list, s]; return { ok: true, sourceId: s.id, model: 'model-a', sources: list }; },
    ...handlers,
  });
  const host = fakeHost(), saved = [], toasts = [], tools = [], adds = [];
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, toast: t => toasts.push(t),
    claimUi: { ...realClaim, claimAvailable: () => false }, defaultBaseURL: DEFAULT_BASE_URL, company: true, mode,
    onSaved: r => saved.push(r), openTool: (kind, opts) => { tools.push([kind, opts]); return true; }, onAdd: () => adds.push(1), ...extra });
  view.mount(host);
  const click = (act, data = {}) => { const b = { dataset: { cn: act, ...data }, disabled: false, textContent: '' }; b.closest = () => b; host.handlers.click({ target: b }); };
  const input = (field, value) => host.handlers.input({ target: { value, matches: s => s === '[data-cn-' + field + ']' } });
  return { ipc, host, view, saved, toasts, tools, adds, click, input };
}

test('统一窗口总览三段：已接的来源 → 添加来源（已有来源时收成一行）→ 各工具用哪个来源；没有「原表单」', async () => {
  const t = setup();
  await t.view.open();
  await settle();
  const h = t.host.innerHTML;
  const at = s => h.indexOf(s);
  assert.ok(at('已接的来源') > 0 && at('添加来源') > at('已接的来源') && at('各工具用哪个来源') > at('添加来源'), '三段顺序');
  assert.match(h, /data-cn-src="default"/);
  assert.match(h, /部门 API Key/, '部门网关来源按「部门 API Key」显示');
  assert.match(h, /data-cn-src="src_own00001"/);
  assert.match(h, /data-cn="add-open"[^>]*>\+ 添加来源/, '已有来源时添加表单收成一行');
  assert.doesNotMatch(h, /data-cn-url/, '收起时不画地址输入框');
  assert.match(h, /data-cn-tool="claude"[\s\S]*自有接口/);
  assert.match(h, /data-cn-tool="codex"[\s\S]*API 网关/);
  assert.match(h, /data-cn-tool="deepseek-acp"[\s\S]*未配置/);
  assert.doesNotMatch(h, /原表单/);
  assert.equal(t.ipc.count('company-api:get'), 1, '总览读各工具接入配置（同时触发老配置迁移）');
  t.click('add-open');
  assert.match(t.host.innerHTML, /data-cn-url/, '点「+ 添加来源」展开表单');
});

test('全新用户打开统一窗口：直接展开添加表单，不出空的来源段', async () => {
  const t = setup({ sources: [] });
  await t.view.open();
  await settle();
  assert.match(t.host.innerHTML, /data-cn-url/);
  assert.doesNotMatch(t.host.innerHTML, /已接的来源/);
});

test('删除要点两次：第一次只提示，第二次才调 api-sources:remove，列表随之刷新并回调', async () => {
  const t = setup();
  await t.view.open();
  await settle();
  t.click('src-remove', { id: 'src_own00001' });
  await settle();
  assert.equal(t.ipc.count('api-sources:remove'), 0, '第一次不删');
  assert.match(t.host.innerHTML, /确认删除/);
  assert.match(t.host.innerHTML, /再点一次「确认删除」/);
  t.click('src-remove', { id: 'src_own00001' });
  await settle();
  assert.equal(t.ipc.count('api-sources:remove'), 1);
  assert.deepEqual(t.ipc.last('api-sources:remove'), { sourceId: 'src_own00001' });
  assert.doesNotMatch(t.host.innerHTML, /data-cn-src="src_own00001"/);
  assert.match(t.host.innerHTML, /已删除。/);
  assert.deepEqual(t.saved.at(-1), { removed: 'src_own00001' });
});

test('各工具的来源摘要显示已选名称和模型，来源停用后不显示过期名称', async () => {
  const source = { id: OWN.id, label: '模型区 <一>', model: 'x', models: [{ id: 'x' }, { id: 'y' }] };
  for (const active of [true, false]) {
    const codex = { ...PROVIDERS.codex, launchPick: { gatewayId: source.id, model: 'y' }, apiSources: active ? [source] : [] };
    const t = setup({ mode: 'embed', handlers: { 'company-api:get': { ok: true, providers: { ...PROVIDERS, codex } } } });
    await t.view.open();
    await settle();
    const row = t.host.innerHTML.split('data-cn-tool="codex"')[1].split('data-cn-tool=')[0];
    if (active) assert.match(row, /模型区 &lt;一&gt; · y/);
    else assert.match(row, /API 网关 · m1/);
    assert.doesNotMatch(row, /模型区 <一>/);
  }
});

test('「管理」「设置」在同一窗口展开细项：分别以 gateway+sourceId 与工具名调用 openTool', async () => {
  const t = setup();
  await t.view.open();
  await settle();
  t.click('src-manage', { id: 'src_own00001' });
  t.click('tool-set', { kind: 'codex' });
  assert.deepEqual(t.tools, [['claude', { mode: 'gateway', sourceId: 'src_own00001' }], ['codex', { forTool: true }]]);
  const none = setup({ extra: { openTool: () => false } });
  await none.view.open();
  await settle();
  none.click('tool-set', { kind: 'claude' });
  assert.match(none.toasts.at(-1), /设置模块尚未加载/, '细项模块没加载时给人话提示，不静默');
});

test('Token 页嵌入（embed）：只有来源与工具两段，不画添加表单；「添加 API Key」交给 onAdd，不做本机探测', async () => {
  const t = setup({ mode: 'embed' });
  await t.view.open();
  await settle();
  const h = t.host.innerHTML;
  assert.match(h, /data-cn-mode="embed"/);
  assert.match(h, /已接的来源/);
  assert.match(h, /各工具用哪个来源/);
  assert.doesNotMatch(h, /data-cn-url|<h2>连接管理<\/h2>/);
  t.click('add-open');
  assert.equal(t.adds.length, 1);
  assert.equal(t.ipc.count('api-gateway:detect'), 0, '嵌入不扫描本机配置（授权导入在统一窗口里逐来源问）');
  const empty = setup({ mode: 'embed', sources: [] });
  await empty.view.open();
  await settle();
  assert.match(empty.host.innerHTML, /还没有接入来源/);
});

test('从总览添加（非「添加 API Key」入口）：验证通过后留在总览、新来源立刻出现', async () => {
  const t = setup({ extra: { closeOnSave: () => false } });
  await t.view.open();
  await settle();
  t.click('add-open');
  t.input('url', 'https://llm2.example.test/v1');
  t.input('key', ['sk', 'Qw1Er2Ty3Ui4Op5As6Df7Gh8Jk9Lz0Xc1Vb2'].join('-'));
  t.click('connect');
  await settle();
  await settle();
  assert.equal(t.view.isOpen, true, '没有关窗');
  assert.equal(t.saved.length, 1);
  assert.match(t.host.innerHTML, /data-cn-src="src_new00001"/);
  assert.match(t.host.innerHTML, /已收到模型回复/);
});

// ---------- 统一窗口与老弹窗面板 ----------
function fakeDocument() {
  const byId = new Map();
  const make = tag => {
    const el = { tagName: tag.toUpperCase(), children: [], parent: null, dataset: {}, attrs: {}, listeners: {}, innerHTML: '', hidden: false, open: false, id: '', className: '',
      get isConnected() { return !!this.parent; },
      append(...kids) { for (const k of kids) { this.children.push(k); k.parent = this; if (k.id) byId.set(k.id, k); } },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; },
      setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter(x => x !== f); },
      dispatchEvent(ev) { for (const f of this.listeners[ev.type] || []) f(ev); return true; },
      querySelector(sel) {
        if (sel === '[data-conn-dialog-host]') return this.children.find(c => c.dataset.connDialogHost) || null;
        if (sel.startsWith('#')) return this.children.find(c => c.id === sel.slice(1)) || null;
        return { value: '', focus() {}, setSelectionRange() {}, querySelectorAll: () => [] };
      },
      querySelectorAll: () => [], contains: () => true,
      showModal() { this.open = true; }, close() { this.open = false; },
      fire(t, ev = {}) { for (const f of this.listeners[t] || []) f({ preventDefault() {}, target: this, ...ev }); } };
    return el;
  };
  const doc = { head: make('head'), body: make('body'), activeElement: null, defaultView: { Event: class { constructor(type) { this.type = type; } } },
    createElement: make, getElementById: id => byId.get(id) || null };
  doc.body.parent = doc;
  return doc;
}

test('老弹窗细项改为统一窗口内面板：展开时总览隐藏，「返回」移除面板、派发 close、总览重画', async () => {
  const cd = require('../renderer/conn-dialog');
  const doc = fakeDocument();
  const ipc = fakeIpc({ 'api-gateway:get': { ok: true, gateway: { keySet: false, baseURL: GW } }, 'api-sources:list': { ok: true, sources: [] }, 'api-gateway:detect': { ok: true, found: [] }, 'company-api:get': { ok: true, providers: PROVIDERS } });
  const panel = cd.openConnPanel({ document: doc, ipcRenderer: ipc });
  await settle();
  const dialog = doc.getElementById(cd.DIALOG_ID);
  assert.equal(dialog.open, true, '没开窗时先打开统一窗口');
  assert.equal(panel.id, 'company-api-dialog');
  assert.match(panel.className, /is-embedded/);
  assert.equal(panel.open, true);
  const host = dialog.querySelector('[data-conn-dialog-host]');
  assert.equal(host.hidden, true, '面板展开时总览隐藏');
  assert.equal(cd.openConnPanel({ document: doc }), panel, '再次打开复用同一面板');
  let closed = 0;
  panel.addEventListener('close', () => closed++);
  const listsBefore = ipc.count('api-sources:list');
  panel.close();
  await settle();
  assert.equal(closed, 1);
  assert.equal(panel.open, false);
  assert.equal(host.hidden, false, '回到总览');
  assert.ok(ipc.count('api-sources:list') > listsBefore, '返回后刷新总览（面板里改过的来源立刻可见）');
  assert.equal(dialog.open, true, '返回不关窗');
  cd.openConnPanel({ document: doc });
  cd.closeConnDialog();
  assert.equal(dialog.open, false);
  assert.equal(dialog.querySelector('#company-api-dialog'), null, '关窗时先收起面板');
});

test('老弹窗入口（__companyApiOpen）不再单独弹出：默认挂进统一窗口面板，返回按钮与标题随之变化；CLI 安装说明仍独立', () => {
  const src = read('renderer/company-api-settings.js');
  assert.match(src, /openConnPanel\(\{ document \}\)/);
  assert.match(src, /makeDialog\(\{ standalone: true \}\)/, 'CLI 安装说明保持独立弹窗');
  assert.match(src, /‹ 返回连接管理/);
  assert.match(src, /连接管理 · 详细设置/);
  assert.match(src, /options\?\.adding === true && connPanel\(\)\) \{ connPanel\(\)\.openConnDialog\(\{ document, focus: 'add' \}\)/, '要新增来源时走统一添加表单');
  assert.match(src, /if \(embedded\) \{ gwSrc\.adding = false; close\(\); connPanel\(\)\?\.focusAdd\?\.\(\); return; \}/, '面板里「+ 添加 API 源」回到统一添加');
});

test('Token 页「部门 API」用同一组件：嵌入 createConnView(embed)，旧来源列表与「原表单」入口已删除', () => {
  const page = read('renderer/codeagent-accounts-page.js');
  assert.match(page, /createConnView\(\{[\s\S]{0,200}mode: 'embed'/);
  assert.match(page, /openConnDialog\(\{[\s\S]{0,80}focus: 'add'/);
  assert.doesNotMatch(page, /src-legacy|openApiDialog/);
  const V = require('../renderer/token-page-view');
  const dept = V.deptHtml({ view: 'dept', wiz: { steps: [] }, channels: [], deptLoaded: true, deptSources: [DEPT] });
  assert.match(dept, /data-tk-conn-slot/);
  assert.doesNotMatch(dept, /原表单|data-tk="src-test"|data-tk="src-remove"/);
});

test('免费 API 页：每日自动签到开关只剩页头一个；W3 未登录就地给「登录 W3 并继续」', () => {
  const V = require('../renderer/token-page-view');
  const steps = [{ id: 'w3', st: 'fail', code: 'needs_login', msg: '本机 Edge 未登录 W3' }, { id: 'key', st: 'wait' }, { id: 'def', st: 'wait' }];
  const m = { view: 'free', wiz: { steps, running: false, fails: [] }, channels: [{ id: 'ascend', state: 'ready', sources: [{ sourceId: 'a', group: 'free' }], checkin: { auto: true }, models: [] }], deptSources: [] };
  const page = V.headHtml(m) + V.freeHtml(m);
  assert.equal((page.match(/data-tk="auto"/g) || []).length, 1, '自动签到开关只有一个');
  const needLogin = { ...m, channels: [{ id: 'ascend', state: 'none', sources: [], models: [] }] };
  assert.match(V.freeHtml(needLogin), /data-tk="w3-login"[^>]*>登录 W3 并继续/);
  assert.match(V.freeHtml({ ...needLogin, w3Wait: true }), /等待 W3 登录…/);
  assert.match(read('renderer/codeagent-accounts-page.js'), /invoke\('w3-login:login'/);
});

// ---------- 第一轮异构审查（Codex）修复的回归 ----------
test('审查修复：Token 页嵌入与统一窗口打开时不对已存来源静默发请求（只在点「测试连接」时发）', async () => {
  for (const mode of ['embed', 'dialog']) {
    const t = setup({ mode, sources: [DEPT, { ...OWN, enabled: false }] });
    await t.view.open();
    await settle();
    const sent = t.ipc.calls.filter(c => /test|probe/.test(c.channel)).map(c => c.channel);
    assert.deepEqual(sent, [], mode + ' 打开时不测试');
  }
});

test('审查修复：一键配齐领了 free、default 两组免费令牌时，统一窗口两条都列出并保留各自名称', async () => {
  const FREE_A = { id: 'src_free0001', label: '免费模型（W3 领取）', origin: 'ascend-free', baseURL: GW, keySet: true, models: ['f'] };
  const FREE_B = { id: 'src_free0002', label: '免费模型 · 主力/生图（W3 领取）', origin: 'ascend-free', baseURL: GW, keySet: true, models: ['d'] };
  const t = setup({ sources: [FREE_A, FREE_B] });
  await t.view.open();
  await settle();
  assert.match(t.host.innerHTML, /data-cn-src="src_free0001"/);
  assert.match(t.host.innerHTML, /data-cn-src="src_free0002"/);
  assert.match(t.host.innerHTML, /免费模型 · 主力\/生图（W3 领取）/);
});

test('审查修复：统一窗口里「一键获取」免费模型只新增来源，不改各工具的接入方式', async () => {
  const seen = [];
  const t = setup({ sources: [OWN], extra: { claimUi: { ...realClaim, claimAvailable: () => true, runClaim: async o => { seen.push(o.useFor); return { ok: false, code: 'failed', error: 'x' }; } } } });
  await t.view.open();
  await settle();
  assert.match(t.host.innerHTML, /data-cn="claim"/);
  t.click('claim');
  await settle();
  assert.deepEqual(seen, [[]]);
});

test('审查修复：删掉部门来源 A 后，同网关的 B 不继承 A 的测试结果', async () => {
  const A = { ...DEPT, id: 'src_deptA001', label: '部门 A' }, B = { ...DEPT, id: 'src_deptB001', label: '部门 B' };
  const t = setup({ sources: [A, B], handlers: { 'api-gateway:test': { ok: true, ms: 321, model: 'm1' }, 'api-sources:test': { ok: true, ms: 321, model: 'm1' } } });
  await t.view.open();
  await settle();
  t.click('src-test', { id: 'src_deptA001' });
  await settle();
  t.click('src-remove', { id: 'src_deptA001' });
  t.click('src-remove', { id: 'src_deptA001' });
  await settle();
  assert.match(t.host.innerHTML, /data-cn-src="src_deptB001"/);
  assert.doesNotMatch(t.host.innerHTML, /321 ms/, 'B 行没有 A 的耗时');
});

test('审查修复：从「添加 API Key」进来删掉一条旧来源不关窗；点遮罩要按下松开都在框外；安装说明关闭只清自己的节点', () => {
  const cd = read('renderer/conn-dialog.js');
  assert.match(cd, /focus === 'add' && !result\?\.removed\) finish\(\)/);
  assert.match(cd, /bindBackdropDismiss\(dialog/);
  const cas = read('renderer/company-api-settings.js');
  assert.match(cas, /if \(dialog === self\) \{ cancelVerification\(\); dialog = null; \}\r?\n\s+self\.remove\(\);/);
  assert.match(cas, /clearButton\.dataset\.armed !== '1'/, '默认来源「删除 key」也要点两次');
});

test('审查修复：自有接口改了地址、Key 留空保存时不沿用旧 Key（单个接口与多账号两条路径）', t => {
  t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => require('./helpers/fake-safe-storage'));
  const api = require('../core/company-api-config');
  const profiles = require('../core/cli-api-profiles');
  let raw = profiles.withProfile({}, { kind: 'claude', profileAction: 'save', label: '甲', baseURL: 'http://a.test/v1', apiKey: 'ka', model: 'glm-a' });
  const id = raw.providers.claude.selected_api_profile;
  assert.throws(() => profiles.withProfile(raw, { kind: 'claude', profileAction: 'save', profileId: id, label: '甲', baseURL: 'http://evil.test/v1', apiKey: '', model: 'glm-a' }), /重新填写 API Key/);
  const same = profiles.withProfile(raw, { kind: 'claude', profileAction: 'save', profileId: id, label: '甲', baseURL: 'http://a.test/v1/', apiKey: '', model: 'glm-a2' });
  assert.equal(same.providers.claude.api_profiles[0].model, 'glm-a2', '地址没变（仅尾部斜杠不同）时照旧沿用');
  assert.throws(() => profiles.withProfile(raw, { kind: 'claude', profileAction: 'save', profileId: id, label: '甲', baseURL: 'http://a.test/V1', apiKey: '', model: 'glm-a' }), /重新填写 API Key/, '路径大小写不同算改了地址');
  assert.equal(api.sameAddress('HTTP://A.TEST/v1/', 'http://a.test/v1'), true, '协议与主机名不分大小写');
  let single = api.withSettings({}, { kind: 'codex', baseURL: 'http://a.test/v1', apiKey: 'ka', model: 'm' });
  assert.throws(() => api.withSettings(single, { kind: 'codex', baseURL: 'http://evil.test/v1', apiKey: '', model: 'm' }), /重新填写 API Key/);
  single = api.withSettings(single, { kind: 'codex', baseURL: 'http://a.test/v1', apiKey: '', model: 'm2' });
  assert.equal(api.connection(single, 'codex').model, 'm2');
});

test('审查修复：「登录 W3 并继续」调用失败立即给终态，不谎报已打开登录窗口', () => {
  const src = read('renderer/codeagent-accounts-page.js');
  const body = src.slice(src.indexOf('async function loginW3AndRetry'), src.indexOf('// 忙碌态至少显示'));
  assert.ok(body.indexOf("ipcRenderer.on('w3-login:state'") < body.indexOf("invoke('w3-login:login')"), '先挂监听和超时再发起登录');
  assert.match(body, /catch \(error\) \{ done\(false, '没能打开 W3 登录窗口/);
  assert.match(body, /if \(finished\) return;/);
});

// ---------- 第一轮异构审查（Gemini）补充修复的回归 ----------
test('审查修复（Gemini）：首页、欢迎卡、账号中心的「添加 API Key」也走添加入口（保存即关窗、展开添加）', () => {
  for (const f of ['renderer/home-connect-hint.js', 'renderer/api-gateway-welcome.js', 'renderer/account-center-panel.js']) {
    assert.match(read(f), /openConnDialog\(\{[^}]*focus: 'add'/, f);
  }
});

test('审查修复（Gemini）：W3 登录直接回失败状态时立即给终态；页面销毁时摘掉等待监听', () => {
  const src = read('renderer/codeagent-accounts-page.js');
  assert.match(src, /r\.state && !\['logging-in', 'checking', 'unknown'\]\.includes\(r\.state\)/);
  assert.match(src, /destroy\(\) \{\r?\n\s+disposed = true; close\(\); if \(w3Watch\) \{ ipcRenderer\.removeListener\('w3-login:state', w3Watch\.fn\)/);
});

test('审查修复（Gemini）：统一窗口里每次进面板重读来源列表、按调用意图复位工具模式', () => {
  const src = read('renderer/company-api-settings.js');
  assert.match(src, /if \(connPanel\(\) && profileId === undefined && !options\?\.mode\) delete viewMode\[kind\];/);
  assert.match(src, /const needList = !!connPanel\(\) \|\|/);
});
