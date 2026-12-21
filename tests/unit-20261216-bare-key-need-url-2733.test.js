'use strict';
// #2733 需求：只粘了一串看不出归属的 Key（不是 sk- 开头、没带地址）时，就地要接口地址，不再静默当部门网关 Key 去连。
// 所有无地址的 Key 均须确认接收地址，sk- 前缀不代表归属。
const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePastedSource, kindOf } = require('../renderer/launch-f1-paste');
const { createConnView } = require('../renderer/launch-f1-conn');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');

const GW = DEFAULT_BASE_URL.replace(/\/+$/, '');
const SK = ['sk', 'Ab3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1f'].join('-'); // 假 key，运行时拼接
const BARE = ['Ab3dE5fG7hI9jK1lM3nO5', 'pQ7rS9tU1vW3xY5zA7bC9dE1f'].join('');
const codes = r => r.problems.map(p => p.code);

test('裸 Key（非 sk-、无地址）：识别出 Key，但归属待定并提示补地址', () => {
  for (const text of [BARE, `key: ${BARE}`, `{"api_key": "${BARE}"}`, `Authorization: Bearer ${BARE}`]) {
    const r = parsePastedSource(text);
    assert.equal(r.key, BARE, text);
    assert.equal(r.kind, null, text);
    assert.equal(codes(r)[0], 'need_url', text);
    assert.match(r.problems[0].message, /接口地址/);
  }
});

test('sk- Key 不带地址需补地址；带地址按地址判；打码、截断、没 Key 照旧', () => {
  assert.equal(parsePastedSource(SK).kind, null);
  assert.deepEqual(codes(parsePastedSource(SK)), ['need_url']);
  assert.equal(parsePastedSource(`部门 key 发一下：${SK}，模型用 DeepSeek-V3.2`).kind, null);
  assert.equal(parsePastedSource(`${GW}\n${BARE}`).kind, 'dept', '写了部门网关地址的裸 Key 照旧归部门');
  assert.equal(parsePastedSource(`https://maas.team.example/v1\n${BARE}`).kind, 'own');
  assert.deepEqual(codes(parsePastedSource('key: sk-Ab3d****************xY5z')), ['key_masked']);
  assert.ok(codes(parsePastedSource('key: sk-abc123')).includes('key_short'));
  assert.deepEqual(codes(parsePastedSource('部门 API 已开通，地址稍后发')), ['no_key']);
  assert.equal(kindOf(SK, ''), null); assert.equal(kindOf(BARE, ''), null); assert.equal(kindOf('', GW), null);
});

// 假宿主（同 unit-launch-f1-conn.test.js 的写法）
function setup(handlers = {}) {
  const calls = [];
  const ipc = { async invoke(ch, req) { calls.push({ ch, req }); const h = { 'api-gateway:get': { ok: true, gateway: { keySet: false, baseURL: GW, models: [] }, sources: [] }, 'api-sources:list': { ok: true, sources: [] }, 'api-gateway:detect': { ok: true, found: [] }, ...handlers }[ch]; return h ? (typeof h === 'function' ? h(req) : h) : { ok: false }; }, on() {}, removeListener() {} };
  const stubs = {}, stub = sel => (stubs[sel] ||= { value: '', focus() { stub.focused = sel; }, setSelectionRange() {}, querySelectorAll: () => [] });
  const host = { innerHTML: '', hidden: true, handlers: {}, addEventListener(t, f) { this.handlers[t] = f; }, removeEventListener() {}, contains: () => true, querySelector: stub, querySelectorAll: () => [] };
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, toast() {}, onPicked() {}, onStatus() {}, defaultBaseURL: DEFAULT_BASE_URL,
    claimUi: { ...require('../renderer/api-gateway-claim'), claimAvailable: () => false } });
  view.mount(host);
  const address = value => host.handlers.input({ target: { value, matches: s => s === '[data-cn-url]' } });
  const click = act => { const b = { dataset: { cn: act }, disabled: false, textContent: '' }; b.closest = () => b; host.handlers.click({ target: b }); };
  return { view, host, address, stubs, stub, calls, click, n: ch => calls.filter(c => c.ch === ch).length, last: ch => [...calls].reverse().find(c => c.ch === ch)?.req };
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };

test('界面：裸 Key 不发请求、就地出地址输入框；填上地址后按自建服务连接', async () => {
  const t = setup({ 'api-sources:add': req => ({ ok: true, sourceId: 's7', source: { id: 's7', models: ['m'], model: 'm' } }) });
  await t.view.open(); await settle();
  await t.view.preview(BARE);
  assert.equal(t.n('api-gateway:save') + t.n('api-sources:add'), 0, '不再静默当部门网关去连');
  // 12-20 用户：公司版裸 Key 先填入部门网关并写明，仍须点「验证并使用」才发；改成自己的地址时钥匙保留。
  assert.match(t.host.innerHTML, /原文没写地址，已填入部门模型网关/);
  assert.match(t.host.innerHTML, /data-cn-url/);
  assert.equal(t.stub.focused, '[data-cn-url]', '光标直接落在地址框');
  t.address('https://maas.team.example/v1');
  t.click('connect'); await settle();
  assert.deepEqual(t.last('api-sources:add'), { label: '自建服务 · maas.team.example', baseURL: 'https://maas.team.example/v1', apiKey: BARE, model: '', protocol: 'auto', headerAuth: null, requestId: t.last('api-sources:add').requestId });
  assert.match(t.host.innerHTML, /已收到模型回复/);
});

test('界面：地址框留空再点连接仍然要地址，不回落到部门网关；sk- Key 也需明确选择网关', async () => {
  const t = setup({ 'api-gateway:save': { ok: true, gateway: { keySet: true, baseURL: GW, models: ['m'], model: 'm' } } });
  await t.view.open(); await settle();
  await t.view.preview(BARE);
  t.address('  ');
  t.click('connect'); await settle();
  assert.equal(t.n('api-gateway:save') + t.n('api-sources:add'), 0);
  assert.match(t.host.innerHTML, /还缺接口地址/);
  await t.view.preview(SK);
  assert.equal(t.n('api-gateway:save') + t.n('api-sources:add'), 0);
  t.click('gateway'); t.click('connect'); await settle();
  assert.equal(t.last('api-sources:add').baseURL, GW);
});
