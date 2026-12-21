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
  const address = value => host.handlers.input({ target: { value, matches: s => s === '[data-cn-url]' } });
  const click = act => { const b = { dataset: { cn: act }, disabled: false, textContent: '' }; b.closest = () => b; host.handlers.click({ target: b }); };
  const sent = () => calls.filter(c => c.ch === 'api-gateway:save' || c.ch === 'api-sources:add');
  return { view, host, address, stubs, stub, click, sent };
}


// 第二家（Codex）审查返工：Key 不能被发到别的地址；截断 Key、少斜杠地址、写错的地址都就地拦下；首次自建服务选对模型。
const SK = 'sk-' + ['Zq8wE4rT6yU2iO0p', 'A9sD7fG5hJ3kL1'].join('');

test('二审 P1-1：地址框是给旧 Key 填的，换成新 Key 后点主按钮 / Ctrl+Enter 不带旧地址', async () => {
  for (const how of ['click', 'ctrl-enter']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview(BARE);
    t.address('https://maas.team.example/v1');
    t.click('paste');
    t.host.handlers.input({ target: { value: SK, matches: s => s === '[data-cn-paste]' } });
    if (how === 'click') t.click('preview');
    else t.host.handlers.keydown({ key: 'Enter', ctrlKey: true, preventDefault() {}, target: { value: SK, matches: s => s === '[data-cn-paste]' } });
    await settle();
    // 12-20：公司版无地址的新 Key 改为填入部门网关（明示、须用户点验证），但绝不沿用旧 Key 的地址。
    assert.ok(t.sent().every(c => c.req.baseURL !== 'https://maas.team.example/v1'), how);
    assert.notEqual(t.stub('[data-cn-url]').value, 'https://maas.team.example/v1', '新 Key 不能发到旧 Key 的地址');
    if (!t.sent().length) assert.match(t.host.innerHTML, /原文没写地址，已填入部门模型网关/);
  }
});

test('二审 P1-2：截断的 Key 在地址框里重试，仍报 Key 不完整、不发请求', async () => {
  const t = setup();
  await t.view.open(); await settle();
  await t.view.preview('sk-abc123');
  t.address('https://maas.team.example/v1');
  t.click('connect'); await settle();
  assert.equal(t.sent().length, 0);
  assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.key_short)));
});

test('二审 P1-3：地址少写一个斜杠（https:/host），粘贴和地址框里都拦下、不发请求', async () => {
  const t = setup();
  await t.view.open(); await settle();
  await t.view.preview(BARE);
  t.address('https:/maas.team.example/v1');
  t.click('connect'); await settle();
  assert.equal(t.sent().length, 0);
  assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.url_invalid)));
  const t2 = setup();
  await t2.view.open(); await settle();
  await t2.view.preview('https:/maas.team.example/v1' + String.fromCharCode(10) + BARE);
  assert.equal(t2.sent().length, 0);
});

test('二审 P1-4：sk- Key 配写错的地址（非法端口），不回落部门网关，就地要地址', async () => {
  const t = setup();
  await t.view.open(); await settle();
  await t.view.preview('https://maas.team.example:99999/v1' + String.fromCharCode(10) + SK);
  assert.equal(t.sent().length, 0);
  assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.url_invalid)));
  assert.match(t.host.innerHTML, /data-cn-url/);
});

test('二审 P1-5：首次自建服务占用默认来源时，按本次返回的来源选模型，不读旧网关的', async () => {
  const t = setup();
  const picked = [];
  const ipc = { async invoke(ch) {
    if (ch === 'api-sources:add') return { ok: true, sourceId: 'default', source: { id: 'default', models: ['own-m'], model: 'own-m' } };
    if (ch === 'api-gateway:get') return { ok: true, gateway: { keySet: true, baseURL: GW, models: ['gw-m'], model: 'gw-m' }, sources: [] };
    return { ok: true, sources: [], found: [] };
  }, on() {}, removeListener() {} };
  const { createConnView } = require('../renderer/launch-f1-conn');
  const view = createConnView({ document: { activeElement: null, defaultView: {} }, ipcRenderer: ipc, toast() {}, onPicked: x => picked.push(x), onStatus() {}, defaultBaseURL: DEFAULT_BASE_URL,
    claimUi: { ...require('../renderer/api-gateway-claim'), claimAvailable: () => false } });
  view.mount(t.host);
  await view.open(); await settle();
  view.preview('https://maas.team.example/v1' + String.fromCharCode(10) + BARE);
  await view.connect();
  assert.equal(picked.at(-1)?.model, 'own-m');
});

// 第二轮核对（Codex）返工：地址框的重试和回车也要核对 Key 绑定；协议写坏的整段粘贴、写错地址后地址框留空重试都不能回落部门网关。
test('二审核对 P1-1：换成新 Key 后在地址框点「重新测试连接」或回车，不带旧地址', async () => {
  for (const how of ['retry', 'enter']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview(BARE);
    t.address('https://maas.team.example/v1');
    t.click('paste');
    t.host.handlers.input({ target: { value: SK, matches: s => s === '[data-cn-paste]' } });
    t.click('preview');
    if (how === 'retry') t.click('connect');
    else t.host.handlers.keydown({ key: 'Enter', preventDefault() {}, target: { value: 'https://maas.team.example/v1', matches: s => s === '[data-cn-url]' } });
    await settle();
    // 12-20：公司版无地址的新 Key 改为填入部门网关（明示、须用户点验证），但绝不沿用旧 Key 的地址。
    assert.ok(t.sent().every(c => c.req.baseURL !== 'https://maas.team.example/v1'), how);
    assert.notEqual(t.stub('[data-cn-url]').value, 'https://maas.team.example/v1', '新 Key 不能发到旧 Key 的地址');
    if (!t.sent().length) assert.match(t.host.innerHTML, /原文没写地址，已填入部门模型网关/);
  }
});

test('二审核对 P1-4a：整段粘贴里协议写坏（https:/、https:、带变量名）配 sk- Key，不发请求、报地址错', async () => {
  const NL = String.fromCharCode(10);
  for (const bad of ['https:/maas.team.example/v1', 'https:maas.team.example/v1', 'OPENAI_BASE_URL=https:/maas.team.example/v1']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview(bad + NL + SK);
    assert.equal(t.sent().length, 0, bad);
    assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.url_invalid)), bad);
  }
});

test('二审核对 P1-4b：写错地址后地址框留空，点重试或回车仍要地址，不回落部门网关', async () => {
  for (const how of ['retry', 'enter']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview('https://maas.team.example:99999/v1' + String.fromCharCode(10) + SK);
    t.address('');
    if (how === 'retry') t.click('connect');
    else t.host.handlers.keydown({ key: 'Enter', preventDefault() {}, target: { value: '', matches: s => s === '[data-cn-url]' } });
    await settle();
    assert.equal(t.sent().length, 0, how);
    assert.match(t.host.innerHTML, /接口地址/, how);
  }
});

test('二审核对：正常用法不受影响——裸 Key 后在地址框重试 / 回车，带上地址连到自建服务', async () => {
  for (const how of ['retry', 'enter']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview(BARE);
    t.address('https://maas.team.example/v1');
    if (how === 'retry') t.click('connect');
    else t.host.handlers.keydown({ key: 'Enter', preventDefault() {}, target: { value: 'https://maas.team.example/v1', matches: s => s === '[data-cn-url]' } });
    await settle();
    if (how === 'enter') {
      assert.equal(t.sent().length, 0, '回车不会在未确认时提交');
      t.click('connect'); await settle();
    }
    assert.equal(t.sent().length, 1, how);
    assert.equal(t.sent()[0].req.baseURL, 'https://maas.team.example/v1', how);
  }
});

test('三轮核对：通知里的「启用 HTTPS：是」不当坏地址，sk- Key 需选择部门网关、带标签的无协议地址照常识别', async () => {
  const NL = String.fromCharCode(10);
  const t = setup();
  await t.view.open(); await settle();
  await t.view.preview('启用 HTTPS：是' + NL + 'Key：' + SK);
  assert.equal(t.sent().length, 0);
  t.click('gateway'); t.click('connect'); await settle();
  assert.equal(t.sent().length, 1);
  assert.equal(t.sent()[0].req.baseURL, GW);
  const t2 = setup();
  await t2.view.open(); await settle();
  await t2.view.preview('启用 HTTPS：开启' + NL + '地址：maas.team.example/v1' + NL + 'Key：' + SK);
  await t2.view.connect();
  assert.equal(t2.sent().length, 1);
  assert.equal(t2.sent()[0].req.baseURL, 'https://maas.team.example/v1');
});

test('四轮核对：localhost、内网短主机名的地址少一个斜杠配 sk- Key，同样拦下、不发请求', async () => {
  const NL = String.fromCharCode(10);
  for (const bad of ['https:/localhost:8000/v1', 'http:/gpu01:8000/v1', 'http:gpu01/v1', 'OPENAI_BASE_URL=http:/localhost:11434/v1']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview(bad + NL + SK);
    assert.equal(t.sent().length, 0, bad);
    assert.match(t.host.innerHTML, new RegExp(esc(PROBLEM_TEXT.url_invalid)), bad);
  }
  // 正常通知照常：HTTPS 开关类文字不当地址。
  for (const ok of ['启用 HTTPS：是', 'HTTPS: enabled', 'https:开启']) {
    const t = setup();
    await t.view.open(); await settle();
    await t.view.preview(ok + NL + 'Key：' + SK);
    assert.equal(t.sent().length, 0, ok);
    assert.match(t.host.innerHTML, /原文没写地址，已填入部门模型网关/); // 12-20：公司版回退部门网关并明示
  }
});
