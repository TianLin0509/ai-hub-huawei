'use strict';
// #2733 返工（审查 P1）：①地址框填好后点主按钮「识别并连接」要带上地址；②地址框里的无协议、非法地址就地拦下，
// 完整接口地址剥掉 /chat/completions 尾巴；③「非法地址 + 裸 Key」提示改地址时要展开并聚焦地址框。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createConnView } = require('../renderer/launch-f1-conn');
const { PROBLEM_TEXT } = require('../renderer/launch-f1-paste');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');

const GW = DEFAULT_BASE_URL.replace(/\/+$/, '');
const BARE = ['Ab3dE5fG7hI9jK1lM3nO5', 'pQ7rS9tU1vW3xY5zA7bC9dE1f'].join('');
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function setup() {
  const calls = [];
  const handlers = { 'api-gateway:get': { ok: true, gateway: { keySet: false, baseURL: GW, models: [] }, sources: [] }, 'api-sources:list': { ok: true, sources: [] },
    'api-gateway:detect': { ok: true, found: [] }, 'api-sources:add': { ok: true, sourceId: 's7', source: { id: 's7', models: ['m'], model: 'm' } } };
  const ipc = { async invoke(ch, req) { calls.push({ ch, req }); return handlers[ch] || { ok: false }; }, on() {}, removeListener() {} };
  const stubs = {}, stub = sel => (stubs[sel] ||= { value: '', focus() { stub.focused = sel; }, setSelectionRange() {}, querySelectorAll: () => [] });
  const host = { innerHTML: '', hidden: true, handlers: {}, addEventListener(t, f) { this.handlers[t] = f; }, removeEventListener() {}, contains: () => true, querySelector: stub, querySelectorAll: () => [] };
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, toast() {}, onPicked() {}, onStatus() {}, defaultBaseURL: DEFAULT_BASE_URL,
    claimUi: { ...require('../renderer/api-gateway-claim'), claimAvailable: () => false } });
  view.mount(host);
  const click = act => { const b = { dataset: { cn: act }, disabled: false, textContent: '' }; b.closest = () => b; host.handlers.click({ target: b }); };
  const sent = () => calls.filter(c => c.ch === 'api-gateway:save' || c.ch === 'api-sources:add');
  return { view, host, stubs, stub, click, sent };
}

test('P1-1：地址框填好后点「识别并连接」/ Ctrl+Enter，带上已填地址一起连接', async () => {
  for (const how of ['click', 'ctrl-enter']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.connect(BARE);
    t.stubs['[data-cn-paste]'] = { ...t.stub('[data-cn-paste]'), value: BARE };
    t.stubs['[data-cn-url]'].value = 'https://maas.team.example/v1';
    if (how === 'click') t.click('connect');
    else t.host.handlers.keydown({ key: 'Enter', ctrlKey: true, preventDefault() {}, target: { value: BARE, matches: s => s === '[data-cn-paste]' } });
    await settle();
    assert.equal(t.sent().length, 1, how);
    assert.equal(t.sent()[0].req.baseURL, 'https://maas.team.example/v1', how);
    assert.match(t.host.innerHTML, /连接成功/, how);
  }
});

test('P1-2：地址框填无协议或非法地址，就地提示格式不对、保留输入、不发请求；完整接口地址剥掉尾巴', async () => {
  for (const bad of ['maas.team.example/v1', 'abc', 'ftp://maas.team.example/v1']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.connect(BARE);
    t.stubs['[data-cn-url]'].value = bad;
    t.click('retry-url'); await settle();
    assert.equal(t.sent().length, 0, bad);
    assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.url_invalid)), bad);
    assert.match(t.host.innerHTML, new RegExp(`data-cn-url value="${esc(bad)}"`), '保留刚填的地址');
  }
  const t = setup();
  await t.view.open(); await settle();
  await t.view.connect(BARE);
  t.stubs['[data-cn-url]'].value = 'https://maas.team.example/v1/chat/completions';
  t.click('retry-url'); await settle();
  assert.equal(t.sent()[0].req.baseURL, 'https://maas.team.example/v1');
});

test('P1-3：粘贴「非法地址 + 裸 Key」：提示地址格式不对，并展开、聚焦地址框，不发请求', async () => {
  const t = setup();
  await t.view.open(); await settle();
  await t.view.connect(`http://bad:port/v1\n${BARE}`);
  assert.equal(t.sent().length, 0);
  assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.url_invalid)));
  assert.match(t.host.innerHTML, /data-cn-url/);
  assert.equal(t.stub.focused, '[data-cn-url]');
});
