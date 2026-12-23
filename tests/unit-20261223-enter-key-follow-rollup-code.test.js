'use strict';
// 同事反馈两条（2026-12-23）：设成「回车换行」后，会话输入框旁仍写「Enter 发送」；阶段汇报里展开的代码块黑底深字看不清。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const keys = require('../renderer/composer-enter-key');

test('回车键设成换行：输入框旁的提示跟着变；改设置时已打开的会话立刻更新', () => {
  assert.equal(keys.hintFor('newline').text, 'Ctrl+Enter 发送'); assert.equal(keys.hintFor('send').text, 'Enter 发送');
  assert.match(keys.sendTitle({ getItem: () => 'newline' }), /Ctrl\+Enter/); assert.match(keys.sendTitle({ getItem: () => null }), /^发送 \(Enter\)/);
  const hint = { textContent: 'Enter 发送', title: '' }, on = {}, store = new Map();
  const select = { value: '', addEventListener: (n, fn) => { on[n] = fn; } };
  const doc = { getElementById: () => select, querySelectorAll: s => (s === '.composer-hint' ? [hint] : []) };
  keys.bindSetting({ document: doc, storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } });
  select.value = 'newline'; on.change();
  assert.equal(hint.textContent, 'Ctrl+Enter 发送'); assert.match(hint.title, /Enter 换行/);
});
test('新会话的提示、启动窗口初始指令、助理和队友页都按同一个设置走', () => {
  assert.doesNotMatch(read('renderer/renderer.js'), /sendHint\.textContent = 'Enter 发送'/);
  assert.match(read('renderer/launch-f1.js'), /if \(inPrompt && !keys\.isSendKey\(event, keys\.readMode\(storage\)\)\) return;/);
  assert.match(read('renderer/teammates-page.js'), /isSendKey\(e, enterMode\(\)\)/);
  assert.match(read('renderer/company-assistant-page.js'), /input\.addEventListener\('focus', paintKeys\)/);
});
test('阶段汇报展开的代码块、表格和正文用同一套配色规则', () => {
  const light = read('renderer/styles/light-surfaces.css').split('\n').filter(l => l.includes('.turn-body,') && /pre|\.token/.test(l));
  assert.ok(light.length >= 9); for (const l of light) assert.match(l, /\.stage-rollup-full/);
  assert.match(read('renderer/styles/card-view.css'), /:is\(\.turn-body, \.stage-rollup-full\) table \{/);
  assert.match(read('renderer/card-stage-rollup.js'), /className = 'stage-rollup-full'/);
});
test('w3 失效：胶囊写「重新登录」、点一下就去登录；已暂停、浏览器已登好待确认的不自动登录；顶栏不带小箭头', () => {
  const src = read('renderer/w3-login-pill.js');
  assert.match(src, /canRelogin\(\) \? 'w3 已失效 · 重新登录' : 'w3 已失效'/);
  assert.match(src, /tone\(\) === 'expired' && status\.state === 'need-login' && !status\.paused && !status\.parked && !status\.pipeHandoff/);
  assert.match(src, /if \(relogin\) void run\('login'/);
  assert.match(read('renderer/styles/w3-login.css'), /:root\[data-hw-shell\] \.w3-pill-car \{ display: none; \}/);
});
test('文案里写死的「Enter 发送 / 启动」清零：群聊、启动窗口、命令列表、桌宠都按设置写', () => {
  assert.equal(keys.sendKeyName({ getItem: () => 'newline' }), 'Ctrl+Enter'); assert.equal(keys.sendKeyName(null), 'Enter');
  for (const p of ['renderer/meeting-room.js', 'renderer/launch-f1.js', 'renderer/composer-slash-picker.js', 'renderer/renderer.js']) {
    const bad = read(p).split('\n').filter(l => !/^\s*\/\//.test(l) && /(?<!Ctrl\+)Enter\)? ?(发送|启动|原样发送|· 工作中)/.test(l));
    assert.deepEqual(bad, [], p);
  }
  assert.match(read('renderer/hub-pet/pet.js'), /newlineMode\(\) \? e\.ctrlKey : !e\.shiftKey/);
});
// 快审补的两处（2026-12-23）：改设置后，已打开会话的发送按钮、启动窗口的主按钮也要跟着换键名。
test('改设置时已打开会话的发送按钮悬停说明当场换；启动按钮按设置写键名', () => {
  const newline = { getItem: () => 'newline' }, send = { getItem: () => null };
  const button = title => ({ title }), after = (title, storage) => { const b = button(title); keys.repaintSendTitle(b, storage); return b.title; };
  assert.equal(after(keys.sendTitle(send), newline), keys.sendTitle(newline)); assert.equal(after(keys.sendTitle(newline), send), keys.sendTitle(send));
  assert.equal(after('补充消息 (Enter) · 工作中也可发送', newline), '补充消息 (Ctrl+Enter) · 工作中也可发送');
  assert.equal(after('加入待发送队列 · 当前轮结束后发送', newline), '加入待发送队列 · 当前轮结束后发送');
  const launch = read('renderer/launch-f1.js'); assert.doesNotMatch(launch, /启动 <small>Enter/); assert.match(launch, /`启动 <small>\$\{keyName\(\)\}<\/small>`/);
});
test('命令列表开着时按 Ctrl+Enter：列表收起、按键交给输入框发送，不留在屏幕上', async () => {
  const picker = require('../renderer/composer-slash-picker'), text = '/没有这个命令';
  const node = () => { const on = {}, kids = {}; return { on, style: { setProperty() {} }, dataset: {}, hidden: false, addEventListener: (n, f) => { on[n] = f; }, removeEventListener() {}, appendChild() {}, append() {}, setAttribute() {}, remove() {},
    contains: () => true, querySelector: s => (s === '[aria-selected=true]' ? null : (kids[s] ||= node())), querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 500, left: 0, top: 500 }) }; };
  const made = [], input = node();
  const document = { ...node(), head: node(), body: node(), getElementById: () => null, createElement: () => { const n = node(); made.push(n); return n; }, createRange: () => ({ selectNodeContents() {}, setEnd() {}, toString: () => text }) };
  const window = { ...node(), innerWidth: 1200, innerHeight: 800, getSelection: () => ({ isCollapsed: true, rangeCount: 1, getRangeAt: () => ({ startContainer: input, startOffset: 0 }) }) };
  const api = picker.mountSlashPicker({ document, window, input, sessionId: 's', getSession: () => ({ kind: 'claude' }), ipcRenderer: { invoke: async () => ({ ok: true, items: [] }) }, readText: () => text, replaceText() {}, storage: null });
  const pop = made.find(n => n.className === 'hub-slash-pop');
  input.on.input(); await new Promise(r => setImmediate(r)); assert.equal(pop.hidden, false, '列表开着');
  assert.equal(api.onKeyDown({ key: 'Enter', ctrlKey: true, preventDefault() {} }), false); assert.equal(pop.hidden, true, '列表收起');
});
