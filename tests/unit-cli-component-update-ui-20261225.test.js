'use strict';
// 组件中心「更新 / 切回」的界面（2026-12-25）：在 vm 里跑真实的 renderer/env-check.js，点真实按钮，不启动 Electron。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const view = require('../renderer/harness-view');

function stub() { return { textContent: '', innerHTML: '', hidden: false, disabled: false, dataset: {}, classList: { toggle() {} }, setAttribute() {}, querySelector: () => null, scrollIntoView() {} }; }
function page({ items, cli, inventory = [], invoke = async () => ({}), setPath }) {
  const parts = new Map(), calls = [], on = {};
  const dialog = { open: false, listeners: {}, setAttribute() {}, showModal() { this.open = true; }, close() { this.open = false; }, addEventListener(n, f) { this.listeners[n] = f; }, set innerHTML(_v) {},
    querySelector(s) { if (!parts.has(s)) parts.set(s, stub()); return parts.get(s); }, querySelectorAll: () => [] };
  const document = { readyState: 'complete', head: { append() {} }, body: { appendChild() {} }, createElement: t => (t === 'dialog' ? dialog : stub()), getElementById: () => null, querySelector: () => null, addEventListener() {} };
  const st = { items, cli };
  const ipcRenderer = { on: (n, f) => { on[n] = f; }, invoke: async (name, args) => {
    calls.push([name, args]);
    if (name === 'env-check:run') return { items: st.items, counts: {}, report: 'x' };
    if (name === 'cli-tools:state') return st.cli;
    if (name === 'components:state') return { doctor: null };
    if (name === 'components:uninstall-inventory') return { ok: true, components: inventory };
    return invoke(name, args, st);
  } };
  const harness = { missing: false, onChange: () => () => {}, setPath: async (id, file) => { calls.push(['setPath', id, file]); return { value: setPath(id, file, st) }; } };
  const load = n => n === 'electron' ? { ipcRenderer } : n === './harness-client' ? { createHarnessClient: () => harness, copyText: async () => {} }
    : n === './download-source-view' ? { slotHtml: () => '', fill: async () => [] } : n === './download-progress-view' ? { html: s => `<i class="bar">${s.phase}</i>`, subscribe: () => () => {} }
    : n.startsWith('../core/') || n.startsWith('./') ? require(path.join(__dirname, '../renderer', n)) : require(n);
  const window = { addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/env-check.js'), 'utf8'), { document, window, require: load, console, localStorage: { getItem: () => '', setItem() {} }, navigator: {}, setInterval, clearInterval, setTimeout });
  const click = async attrs => {
    const node = { dataset: {}, getAttribute: k => attrs[k] };
    for (const [k, v] of Object.entries(attrs)) node.dataset[k.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    dialog.listeners.click({ target: { closest: s => { const m = /^\[([\w-]+)\]$/.exec(s); return m && m[1] in attrs ? node : null; } }, preventDefault() {}, stopPropagation() {} });
  };
  return { st, calls, on, click, open: () => window.__envCheck.open({ tab: 'components' }), list: () => dialog.querySelector('[data-ec="list"]').innerHTML, msg: () => dialog.querySelector('[data-ec="msg"]').textContent };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const dsh = (version, tui, extra = {}) => { const chosen = { path: `D:\\hub\\dsh\\${version}\\bin.js`, source: 'hub-managed', sourceLabel: 'Hub 一键安装的', version, dsh: { tuiVersion: tui }, verdict: 'ok' };
  return { id: 'dsh', label: 'DSH', verdict: 'ok', reason: '能用', chosen, candidates: [chosen], checked: [], fixes: [], ...extra }; };
const row = loc => ({ id: loc.id, name: loc.label, status: 'ok', detail: '', fixes: [], extra: { locate: loc } });
const LATEST = { dsh: { version: '0.3.0-rc.4+tui.0.21.3', bytes: 220 * 1048576 }, kimi: { version: '2.11.0', bytes: 57 * 1048576 } };

test('能用但有新版：状态仍是正常，只多一个「更新到 vX」；悬停写全称和大小；点下去立刻变成取消和进度，完成后按钮消失', async () => {
  let finish;
  const p = page({ items: [row(dsh('0.2.1-rc.2', '0.16.1'))], cli: { available: true, tools: {}, installed: { dsh: { version: '0.2.1-rc.2+tui.0.16.1' } }, latest: LATEST },
    invoke: (name, args, st) => name === 'cli-tools:install' ? new Promise(r => { finish = () => { st.items = [row(dsh('0.3.0-rc.4', '0.21.3'))]; st.cli = { ...st.cli, busy: null, tools: { dsh: { phase: 'done' } }, installed: { dsh: { version: LATEST.dsh.version } } }; r({ ok: true, state: st.cli }); }; }) : {} });
  await p.open(); await settle();
  assert.match(p.list(), /class="ec-item ec-ok hx-row"/);
  assert.match(p.list(), /data-ec-update="dsh" title="0\.2\.1-rc\.2\+tui\.0\.16\.1 → 0\.3\.0-rc\.4\+tui\.0\.21\.3 · 约 220 MB">更新到 v0\.3\.0-rc\.4<\/button>/);
  await p.click({ 'data-ec-update': 'dsh' });
  assert.match(p.list(), /data-ec-cancel="dsh">取消</, '点击当下就变');
  assert.deepEqual(JSON.parse(JSON.stringify(p.calls.find(c => c[0] === 'cli-tools:install')[1])), { id: 'dsh', update: true });
  p.on['cli-tools:state']({}, { ...p.st.cli, busy: 'dsh', tools: { dsh: { phase: 'downloading', received: 1, total: 2 } } });
  assert.match(p.list(), /class="bar">downloading/);
  finish(); await settle();
  assert.doesNotMatch(p.list(), /data-ec-update|data-ec-cancel/);
  assert.match(p.msg(), /^更新好了/);
  assert.doesNotMatch(p.list(), /class="bar"/, '更新完不留「100% 安装完成」');
  assert.match(p.list(), /class="hx-title">DSH<\/span>/, '名字单独一段，不被按钮挤折行');
});

test('更新失败：说明原因、仍用原版本，按钮变「重试更新」；装好却没切过去时不报「更新好了」', async () => {
  let result = st => ({ ok: false, error: '公司内源连不上', state: { ...st.cli, tools: { dsh: { phase: 'error', error: '公司内源连不上' } } } });
  const p = page({ items: [row(dsh('0.2.1-rc.2', '0.16.1'))], cli: { available: true, tools: {}, installed: {}, latest: LATEST }, invoke: async (name, _a, st) => name === 'cli-tools:install' ? result(st) : {} });
  await p.open(); await settle();
  await p.click({ 'data-ec-update': 'dsh' }); await settle();
  assert.match(p.msg(), /没更新成，仍用原来的版本：公司内源连不上/); assert.match(p.list(), />重试更新</);
  result = st => ({ ok: true, state: { ...st.cli, tools: { dsh: { phase: 'done' } } } });
  await p.click({ 'data-ec-update': 'dsh' }); await settle();
  assert.match(p.msg(), /没能切换过去，仍用原来的版本/);
});

test('详情里列出保留的上一版，点「切回此版」经定位中心试跑后切换；试跑没过说明原设置没变', async () => {
  const prev = { path: 'D:\\hub\\dsh\\old\\bin.js', source: 'hub-previous', sourceLabel: 'Hub 保留的上一版', version: '0.2.1-rc.2+tui.0.16.1' };
  const now = dsh('0.3.0-rc.4', '0.21.3', { alternates: [prev] });
  let ok = false;
  const p = page({ items: [row(now)], cli: { available: true, tools: {}, installed: {}, latest: LATEST }, setPath: (_id, file, st) => {
    if (!ok) return { ...now, verdict: 'broken', reason: '试跑没有反应' };
    const chosen = { path: file, source: 'manual', version: '0.2.1-rc.2', verdict: 'ok' }; const loc = { ...now, chosen, candidates: [chosen], alternates: [] }; st.items = [row(loc)]; return loc; } });
  await p.open(); await settle(); await p.click({ 'data-ec-toggle': 'dsh' });
  assert.match(p.list(), /Hub 保留的上一版 · v0\.2\.1-rc\.2\+tui\.0\.16\.1<\/span><button[^>]*data-hx-act="use"[^>]*>切回此版</);
  await p.click({ 'data-hx-act': 'use', 'data-hx-id': 'dsh', 'data-hx-path': prev.path });
  assert.match(p.list(), /disabled>切换中…</);
  await settle(); assert.match(p.msg(), /原来的设置没有改动/);
  ok = true;
  await p.click({ 'data-hx-act': 'use', 'data-hx-id': 'dsh', 'data-hx-path': prev.path }); await settle();
  assert.deepEqual(p.calls.filter(c => c[0] === 'setPath').pop(), ['setPath', 'dsh', prev.path]);
  assert.match(p.msg(), /已切换到 v0\.2\.1-rc\.2，新建会话生效/);
});

test('Kimi 这类附加行：更新和「切回 vX」直接在行上', async () => {
  const p = page({ items: [row(dsh('0.3.0-rc.4', '0.21.3'))], cli: { available: true, tools: {}, installed: { kimi: { version: '2.9.1', previous: '2.8.0' } }, latest: LATEST },
    inventory: [{ id: 'kimi', name: 'Kimi Code', hub: true, version: '2.9.1', programs: ['D:\\hub\\kimi'], others: [], credentials: [] }],
    invoke: async (name, _a, st) => { if (name === 'cli-tools:restore-previous') { st.cli = { ...st.cli, installed: { kimi: { version: '2.8.0', previous: '2.9.1' } } }; return { ok: true, state: st.cli }; } return {}; } });
  await p.open(); await settle();
  assert.match(p.list(), /data-ec-update="kimi"[^>]*>更新到 v2\.11\.0</); assert.match(p.list(), /data-ec-restore="kimi">切回 v2\.8\.0</);
  await p.click({ 'data-ec-restore': 'kimi' }); await settle();
  assert.match(p.msg(), /已切换到 v2\.8\.0/);
});

test('面板：没被选中的可用候选给「改用这个」；CodeAgent 有自己的版本选择器，不给', () => {
  const a = { path: 'a', source: 'path', version: '2.0.0', verdict: 'ok' }, b = { path: 'b', source: 'npm-prefix', version: '1.0.0', verdict: 'ok' }, c = { path: 'c', source: 'nvm', verdict: 'broken', reason: 'x' };
  const html = view.panelHtml({ id: 'claude', verdict: 'ok', chosen: a, candidates: [a, b, c], checked: [], fixes: [] });
  assert.equal((html.match(/data-hx-act="use"/g) || []).length, 1); assert.match(html, /data-hx-path="b"/);
  assert.doesNotMatch(view.panelHtml({ id: 'codeagent', verdict: 'ok', chosen: a, candidates: [a, b], checked: [], fixes: [] }), /data-hx-act="use"/);
});
