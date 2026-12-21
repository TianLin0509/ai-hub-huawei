'use strict';
// 12-20 用户：Token 页「添加 API Key」就地弹窗，不再跳启动中心；地址预填部门网关、裸 Key 回退网关、只有 DEEPSEEK_API_KEY 时可一键使用。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const realClaim = require('../renderer/api-gateway-claim');
const { createConnView } = require('../renderer/launch-f1-conn');
const { parsePastedSource } = require('../renderer/launch-f1-paste');
const { createDetector } = require('../core/api-gateway-detect');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');

const GW = DEFAULT_BASE_URL.replace(/\/+$/, '');
const KEY = ['sk', 'Zx3cV5bN7mQ9wE1rT3yU5iO7pA9sD1fG3hJ5kL7zX9cV1b'].join('-'); // 假 key，运行时拼接
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
const root = path.join(__dirname, '..');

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
  const handlers = {}, stubs = {};
  const stub = sel => (stubs[sel] ||= { value: '', textContent: '', focus() {}, setSelectionRange() {}, querySelectorAll: () => [] });
  return { innerHTML: '', hidden: true, handlers, addEventListener(t, f) { handlers[t] = f; }, removeEventListener(t) { delete handlers[t]; },
    contains: () => true, querySelector: stub, querySelectorAll: () => [] };
}
const okSource = req => ({ ok: true, sourceId: 'src-1', model: 'model-a', sources: [{ id: 'src-1', baseURL: req?.baseURL || GW, keySet: true, model: 'model-a' }] });
function setup({ handlers = {}, extra = {} } = {}) {
  const ipc = fakeIpc({
    'api-gateway:get': { ok: true, gateway: { keySet: false, baseURL: GW, models: [] }, sources: [] },
    'api-sources:list': { ok: true, sources: [] },
    'api-gateway:detect': { ok: true, found: [] },
    'api-sources:add': okSource,
    ...handlers,
  });
  const host = fakeHost(), saved = [], toasts = [], backs = [];
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, toast: t => toasts.push(t),
    claimUi: { ...realClaim, claimAvailable: () => true }, defaultBaseURL: DEFAULT_BASE_URL, company: true,
    mode: 'dialog', onSaved: r => saved.push(r), onBack: () => backs.push(1), ...extra });
  view.mount(host);
  const click = (act, id) => { const b = { dataset: { cn: act, ...(id ? { id } : {}) }, disabled: false, textContent: '' }; b.closest = () => b; host.handlers.click({ target: b }); };
  const input = (field, value) => host.handlers.input({ target: { value, matches: s => s === '[data-cn-' + field + ']' } });
  return { ipc, host, view, saved, toasts, backs, click, input };
}

test('回归：Token 页「添加 API Key」走就地弹窗，不再调用启动中心 openConn', () => {
  const src = fs.readFileSync(path.join(root, 'renderer/codeagent-accounts-page.js'), 'utf8');
  const branch = src.split('\n').filter(line => /action === 'src-add'/.test(line));
  assert.ok(branch.length > 0, '仍有 src-add 分支');
  for (const line of branch) assert.doesNotMatch(line, /\.openConn\(/, line);
  assert.match(src, /require\('\.\/conn-dialog'\)\.openConnDialog/);
  // 在页面内点击的同类入口也不再跳启动中心；启动中心内部的两处（模型卡、就地配置）保持原样。
  for (const file of ['renderer/home-connect-hint.js', 'renderer/api-gateway-welcome.js', 'renderer/account-center-panel.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /\.openConn\b(?!Dialog)/, file);
  }
  for (const file of ['renderer/workspace-controller.js', 'renderer/api-gateway-inline.js']) {
    assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /LaunchF1\.openConn/, file);
  }
});

test('弹窗模式：只留添加来源，地址已预填部门网关；只粘 Key 点一次验证即保存、关窗并回调', async () => {
  const t = setup();
  await t.view.open(); await settle();
  const html = t.host.innerHTML;
  assert.match(html, /data-cn-mode="dialog"/);
  assert.match(html, /<h2>添加 API Key<\/h2>/);
  assert.match(html, /data-cn="back"[^>]*>关闭/);
  assert.doesNotMatch(html, /返回新建会话|打开 Token 页|免费模型（W3 身份认证）/);
  assert.doesNotMatch(html, /data-cn="gateway"/, '已是部门网关地址，不再显示「使用部门模型网关」');
  assert.equal(t.view._state.paste.url, DEFAULT_BASE_URL);
  t.input('key', KEY);
  t.click('connect'); await settle();
  assert.equal(t.ipc.count('api-sources:add'), 1);
  assert.equal(t.ipc.last('api-sources:add').baseURL, GW);
  assert.equal(t.saved.length, 1);
  assert.equal(t.saved[0].sourceId, 'src-1');
  assert.equal(t.view.isOpen, false);
  assert.match(t.toasts.join(), /已收到模型回复/);
  assert.ok(!t.toasts.join().includes(KEY), '提示里不出现钥匙');
});

test('弹窗模式：关闭按钮收起并回调；「原表单」走 openAdvanced 不跳页', async () => {
  const opened = [];
  const t = setup({ extra: { openAdvanced: () => { opened.push(1); return true; } } });
  await t.view.open(); await settle();
  t.click('advanced');
  assert.equal(opened.length, 1);
  t.click('back');
  assert.equal(t.backs.length, 1);
  assert.equal(t.view.isOpen, false);
});

test('只有 DEEPSEEK_API_KEY：显示「检测到…一键使用」，点一次即读取并验证（发往部门网关）', async () => {
  const t = setup({ handlers: {
    'api-gateway:detect': { ok: true, found: [{ id: 'ds', source: 'DEEPSEEK_API_KEY 环境变量', gateway: true }] },
    'api-gateway:preview': { ok: true, choices: [{ id: 'g1', baseURL: GW, masked: '••••9c1b', model: '', protocol: 'auto' }] },
    'api-gateway:adopt': () => okSource(),
  } });
  await t.view.open(); await settle();
  assert.match(t.host.innerHTML, /检测到 DEEPSEEK_API_KEY 环境变量，发往部门模型网关/);
  assert.match(t.host.innerHTML, /data-cn="quick"[^>]*>一键使用/);
  assert.equal(t.ipc.count('api-gateway:preview'), 0, '点之前不读');
  t.click('quick', 'ds'); await settle();
  assert.equal(t.ipc.count('api-gateway:preview'), 1);
  assert.equal(t.ipc.count('api-gateway:adopt'), 1);
  assert.equal(t.saved.length, 1);
});

test('一键使用读出的地址不是部门网关时，停在预览让用户核对，不直接发送', async () => {
  const t = setup({ handlers: {
    'api-gateway:detect': { ok: true, found: [{ id: 'ds', source: 'DEEPSEEK_API_KEY 环境变量', gateway: true }] },
    'api-gateway:preview': { ok: true, choices: [{ id: 'g1', baseURL: 'https://other.example.invalid/v1', masked: '••••9c1b', model: '', protocol: 'auto' }] },
  } });
  await t.view.open(); await settle();
  t.click('quick', 'ds'); await settle();
  assert.equal(t.ipc.count('api-gateway:adopt'), 0);
  assert.equal(t.view._state.importFlow.phase, 'preview');
  assert.match(t.host.innerHTML, /other\.example\.invalid/);
});

test('整段粘贴裸 Key：传入默认地址时回退并标记，原文有地址或无效地址时不回退', () => {
  const r = parsePastedSource(KEY, { defaultURL: DEFAULT_BASE_URL });
  assert.equal(r.url, GW); assert.equal(r.assumedUrl, true); assert.deepEqual(r.problems, []);
  const none = parsePastedSource(KEY);
  assert.equal(none.url, ''); assert.equal(none.problems[0].code, 'need_url');
  const own = parsePastedSource(`https://own.example.invalid/v1 ${KEY}`, { defaultURL: DEFAULT_BASE_URL });
  assert.equal(own.url, 'https://own.example.invalid/v1'); assert.equal(own.assumedUrl, false);
  const bad = parsePastedSource(`https:/bad.example ${KEY}`, { defaultURL: DEFAULT_BASE_URL });
  assert.notEqual(bad.url, GW);
});

test('识别：只有 DEEPSEEK_API_KEY 时公司版按部门网关给出一条（点了才读），其他版本不给', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-inplace-'));
  try {
    const env = { DEEPSEEK_API_KEY: KEY };
    const ev = { sender: { id: 7 } };
    const company = createDetector({ env, home, appData: home, fallbackURL: DEFAULT_BASE_URL });
    const found = company.detect(ev);
    assert.equal(found.length, 1);
    assert.equal(found[0].gateway, true);
    assert.ok(!JSON.stringify(found).includes(KEY), '发现结果不含钥匙');
    const pv = company.preview(ev, found[0].id);
    assert.equal(pv.ok, true);
    assert.equal(pv.choices[0].baseURL, GW);
    assert.ok(!JSON.stringify(pv).includes(KEY), '预览不含钥匙');
    assert.equal(company.take(ev, pv.choices[0].id).key, KEY);
    assert.deepEqual(createDetector({ env, home, appData: home }).detect(ev), []);
    // 发现阶段只看变量名、不读值（审查 H1）：用计数 getter 证明 detect 读值 0 次；空值在用户点了之后才说明。
    let reads = 0;
    const counted = {}; Object.defineProperty(counted, 'DEEPSEEK_API_KEY', { enumerable: true, get() { reads++; return ''; } });
    const empty = createDetector({ env: counted, home, appData: home, fallbackURL: DEFAULT_BASE_URL });
    const fe = empty.detect(ev);
    assert.equal(reads, 0, '发现阶段不读钥匙值');
    assert.equal(fe.length, 1);
    const pe = empty.preview(ev, fe[0].id);
    assert.equal(pe.ok, false); assert.match(pe.error, /DEEPSEEK_API_KEY 环境变量是空的/);
    // 写了地址的照旧按原地址，不改成网关。
    const both = createDetector({ env: { ...env, DEEPSEEK_BASE_URL: 'https://api.example.invalid/v1' }, home, appData: home, fallbackURL: DEFAULT_BASE_URL });
    const f2 = both.detect(ev);
    assert.equal(f2.length, 1); assert.equal(f2[0].gateway, undefined);
    assert.equal(both.preview(ev, f2[0].id).choices[0].baseURL, 'https://api.example.invalid/v1');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// 极简假 DOM：只覆盖 conn-dialog 用到的接口。
function fakeDocument() {
  const byId = new Map();
  const make = tag => {
    const el = { tagName: tag.toUpperCase(), children: [], dataset: {}, attrs: {}, listeners: {}, innerHTML: '', hidden: false, open: false, id: '',
      append(...kids) { for (const k of kids) { this.children.push(k); if (k.id) byId.set(k.id, k); } },
      setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter(x => x !== f); },
      querySelector(sel) { if (sel === '[data-conn-dialog-host]') return this.children.find(c => c.dataset.connDialogHost); return { value: '', focus() {}, setSelectionRange() {}, querySelectorAll: () => [] }; },
      querySelectorAll: () => [], contains: () => true,
      showModal() { this.open = true; }, close() { this.open = false; },
      fire(t, ev = {}) { for (const f of this.listeners[t] || []) f({ preventDefault() {}, target: this, ...ev }); } };
    return el;
  };
  const doc = { head: make('head'), body: make('body'), activeElement: null, defaultView: {},
    createElement: make, getElementById: id => byId.get(id) || null };
  const origAppend = doc.body.append.bind(doc.body);
  doc.body.append = (...kids) => { origAppend(...kids); for (const k of kids) if (k.id) byId.set(k.id, k); };
  doc.head.append = (...kids) => { for (const k of kids) if (k.id) byId.set(k.id, k); };
  return doc;
}

test('conn-dialog：在当前页弹出模态窗，不调用启动中心；Esc 关窗后再开换新实例', async () => {
  const { openConnDialog, isOpen, DIALOG_ID } = require('../renderer/conn-dialog');
  const doc = fakeDocument();
  let launched = 0;
  doc.defaultView.LaunchF1 = { hasConn: () => true, openConn: () => { launched++; } };
  const ipc = fakeIpc({ 'api-gateway:get': { ok: true, gateway: { keySet: false, baseURL: GW } }, 'api-sources:list': { ok: true, sources: [] }, 'api-gateway:detect': { ok: true, found: [] } });
  const v1 = openConnDialog({ document: doc, ipcRenderer: ipc });
  await settle();
  const dialog = doc.getElementById(DIALOG_ID);
  assert.ok(dialog && dialog.open, '弹窗已打开');
  assert.equal(isOpen(), true);
  assert.equal(launched, 0, '没有跳启动中心');
  const host = dialog.querySelector('[data-conn-dialog-host]');
  assert.match(host.innerHTML, /添加 API Key/);
  dialog.fire('cancel');
  assert.equal(dialog.open, false);
  assert.equal(v1.isOpen, false);
  const v2 = openConnDialog({ document: doc, ipcRenderer: ipc });
  await settle();
  assert.notEqual(v1, v2);
  assert.equal(dialog.open, true);
  require('../renderer/conn-dialog').closeConnDialog();
  assert.equal(dialog.open, false);
});

test('裸 Key 回退到部门网关后改成自己的服务地址：钥匙保留，连到新地址', async () => {
  const t = setup({ extra: { mode: 'page' } });
  await t.view.open(); await settle();
  t.view.preview(KEY);
  assert.equal(t.view._state.paste.url, GW);
  t.input('url', 'https://own.example.invalid/v1');
  assert.equal(t.view._state.paste.key, KEY);
  t.click('connect'); await settle();
  assert.equal(t.ipc.last('api-sources:add').baseURL, 'https://own.example.invalid/v1');
});

test('弹窗不提供 CodeMate（启用依赖启动中心草稿）；启动中心照旧提供', async () => {
  const t = setup();
  await t.view.open(); await settle();
  assert.doesNotMatch(t.host.innerHTML, /CodeMate/);
  t.click('codemate');
  assert.notEqual(t.view._state.paste.tab, 'codemate');
  const page = setup({ extra: { mode: 'page' } });
  await page.view.open(); await settle();
  assert.match(page.host.innerHTML, /data-cn="codemate"/);
});

test('弹窗不对已存来源做静默探测；地址改离网关时「使用部门模型网关」当场出现', async () => {
  const src = [{ id: 'default', baseURL: GW, keySet: true, model: 'm' }];
  const t = setup({ handlers: { 'api-gateway:get': { ok: true, gateway: { keySet: true, baseURL: GW }, sources: src }, 'api-sources:list': { ok: true, sources: src }, 'api-gateway:test': { ok: true, models: ['m'] } } });
  await t.view.open(); await settle();
  assert.equal(t.ipc.count('api-gateway:test'), 0);
  assert.doesNotMatch(t.host.innerHTML, /data-cn="gateway"/);
  t.input('url', 'https://own.example.invalid/v1');
  assert.match(t.host.innerHTML, /data-cn="gateway"/);
});

test('公司版示例「只有一串 Key」与实际识别一致：显示已填部门网关', () => {
  const { describeExample, EXAMPLES } = require('../renderer/launch-f1-paste-examples');
  const keyOnly = EXAMPLES.find(e => { const r = describeExample(e.id, { defaultHost: new URL(DEFAULT_BASE_URL).host }); return r.key && !r.url; });
  assert.ok(keyOnly, '存在只有 Key 的示例');
  assert.equal(describeExample(keyOnly.id, { defaultHost: new URL(DEFAULT_BASE_URL).host, defaultURL: DEFAULT_BASE_URL }).url, GW);
});

test('「使用部门模型网关」按完整地址判断：同主机改路径也出现，改回即隐藏', async () => {
  const t = setup();
  await t.view.open(); await settle();
  assert.doesNotMatch(t.host.innerHTML, /data-cn="gateway"/);
  t.input('url', DEFAULT_BASE_URL.replace(/\/v1$/, '/v2'));
  assert.match(t.host.innerHTML, /data-cn="gateway"/);
  t.input('url', DEFAULT_BASE_URL);
  assert.doesNotMatch(t.host.innerHTML, /data-cn="gateway"/);
});
