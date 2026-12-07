'use strict';
// 牛皮癣第三轮 R3B：横条与红字「恢复后自动收起」。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const sticky = require('../renderer/sticky-notice');
const infoNotes = require('../renderer/session-info-notes');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function documentFixture() {
  const elements = new Map();
  const make = tag => ({ tagName: tag, dataset: {}, style: {}, children: [], listeners: {}, attrs: {},
    set textContent(value) { this.text = value; this.children = []; }, get textContent() { return this.text || ''; },
    classList: { toggle() {} }, setAttribute(k, v) { this.attrs[k] = v; }, querySelector() { return null; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    appendChild(child) { child.parent = this; this.children.push(child); if (child.id) elements.set(child.id, child); return child; },
    append(...children) { children.forEach(child => this.appendChild(child)); },
    remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); },
  });
  return { createElement: make, body: make('body'), getElementById: id => elements.get(id) || null };
}

function loadNoticeHandler({ sessions = new Map(), timers = [] } = {}) {
  const document = documentFixture(), listeners = new Map();
  const context = { document, sessions,
    ipcRenderer: { on: (name, fn) => listeners.set(name, fn), invoke: async () => ({ ok: true }) },
    require: name => require(name.startsWith('../') ? path.join(__dirname, '..', 'renderer', name) : '../renderer/' + name.replace(/^\.\//, '')),
    selectSession: async () => {}, applyViewMode: () => {}, showToast: () => {}, scheduleFloatingBarState: () => {},
    noticeGateAllows: () => true, setTimeout: (fn, ms) => timers.push({ fn, ms }) };
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n\/\/ ---- session-notice 处理结束/)[0], context);
  return { document, notify: listeners.get('session-notice'), created: listeners.get('session-created'), timers };
}

test('B04 号池共享暂停的提示条：恢复时按 dismissKey 自动收起，别的提示不动', () => {
  const { document, notify } = loadNoticeHandler();
  notify(null, { persistent: true, level: 'warning', noticeKind: 'blocking', noticeKey: 'lan-pool:host-error', message: '号池内网共享暂停：端口被占用。' });
  notify(null, { persistent: true, level: 'warning', noticeKind: 'blocking', message: '另一条要处理的提示' });
  const stack = document.getElementById(sticky.STACK_ID);
  assert.equal(stack.children.length, 2);
  notify(null, { persistent: false, level: 'info', noticeKind: 'auto', dismissKey: 'lan-pool:host-error', message: '号池内网共享已自动恢复。' });
  assert.equal(stack.children.length, 1);
  assert.equal(stack.children[0].dataset.text, '另一条要处理的提示');
  assert.equal(sticky.dismissStickyNotice(document, 'lan-pool:host-error'), 0, '已收过的再收是空操作');
});

test('B04 主进程把 noticeKey / dismissKey 原样转给界面', () => {
  const main = read('main.js');
  assert.match(main, /notice\.noticeKey \? \{ noticeKey: notice\.noticeKey, reasonKey: notice\.noticeKey \}/);
  assert.match(main, /notice\.dismissKey \? \{ dismissKey: notice\.dismissKey \}/);
});

test('B04 同类故障换了原因：先收掉旧原因那条再出新文字；同 key 新文字就地更新', () => {
  const { document, notify } = loadNoticeHandler();
  notify(null, { persistent: true, level: 'warning', noticeKind: 'blocking', noticeKey: 'lan-pool:host-error:EADDRINUSE', dismissKey: 'lan-pool:host-error', message: '号池内网共享暂停：端口被占用。' });
  notify(null, { persistent: true, level: 'warning', noticeKind: 'blocking', noticeKey: 'lan-pool:host-error:NO_LAN', dismissKey: 'lan-pool:host-error', message: '号池内网共享暂停：没有内网网卡。' });
  const stack = document.getElementById(sticky.STACK_ID);
  assert.deepEqual(stack.children.map(e => e.dataset.text), ['号池内网共享暂停：没有内网网卡。']);
  sticky.showStickyNotice(document, '号池内网共享暂停：没有内网网卡（细节变了）。', 'warning', { key: 'lan-pool:host-error:NO_LAN', keepVisible: true });
  assert.equal(stack.children.length, 1);
  assert.equal(stack.children[0].dataset.text, '号池内网共享暂停：没有内网网卡（细节变了）。');
  assert.equal(stack.children[0].children[0].children[0].textContent, '号池内网共享暂停：没有内网网卡（细节变了）。');
});

test('B03 会话说明比 session-created 早到：挂起，等该会话登记后进 ⓘ，不出右上角浮条', async () => {
  const sessions = new Map();
  const { document, notify, created } = loadNoticeHandler({ sessions });
  const message = 'Claude 连接说明（演示）';
  notify(null, { sessionId: 'r3b-early', persistent: true, level: 'warning', message });
  assert.equal(document.getElementById(sticky.STACK_ID), null, '先不出浮条');
  created(null, { session: { id: 'r3b-other' } });
  await Promise.resolve();
  assert.equal(infoNotes.getSessionInfoNotes('r3b-early').length, 0, '别的会话登记不放行');
  created(null, { session: { id: 'r3b-early' } });
  sessions.set('r3b-early', { title: '新会话' }); // 真实 session-created 处理同步登记；放行排在微任务里
  await Promise.resolve(); await Promise.resolve();
  assert.equal(document.getElementById(sticky.STACK_ID), null);
  assert.deepEqual(infoNotes.getSessionInfoNotes('r3b-early').map(n => n.message), [message]);
  infoNotes.clearSessionInfoNotes('r3b-early');
});

test('B03 一直等不到会话（已关闭、创建失败）：30 秒兜底照旧走浮条，说明不丢；要动手的提示不等', () => {
  const { document, notify, timers } = loadNoticeHandler();
  notify(null, { sessionId: 'r3b-gone', persistent: true, level: 'warning', message: '会话说明 X' });
  notify(null, { sessionId: 'r3b-gone', persistent: true, level: 'warning', message: '会话说明 Y' });
  assert.deepEqual(timers.map(t => t.ms), [30000], '同一会话只排一个兜底');
  timers.shift().fn();
  assert.equal(document.getElementById(sticky.STACK_ID).children.length, 2);
  notify(null, { sessionId: 'r3b-gone', persistent: true, level: 'warning', action: 'codeagent-login', message: '请先登录' });
  assert.equal(timers.length, 0, '带按钮的立即显示');
  assert.equal(document.getElementById(sticky.STACK_ID).children.length, 3);
});

test('B41 设置页的地址变化只留一行小字，不再是醒目横条；错误随状态恢复消失', () => {
  const view = require('../renderer/lan-pool-view');
  const base = { host: { enabled: true, port: 18766, bindAddress: '10.9.8.8', interfaces: ['10.9.8.8'], addresses: ['http://10.9.8.8:18766'], members: [] }, gateway: { running: true }, stats: null };
  const changed = view.hostPanel({ ...base, health: { phase: 'serving', error: '', addressChanged: { from: '10.9.8.7', to: '10.9.8.8' } } });
  assert.match(changed, /<p class="lp-sub" data-lan-address-changed>本机地址从/);
  assert.doesNotMatch(changed, /lp-banner lp-warn">本机地址从/);
  const failing = view.hostPanel({ ...base, gateway: { running: false }, health: { phase: 'error', error: '共享端口已被其他程序占用', retrySeconds: 30 } });
  assert.match(failing, /自动重试/);
  const recovered = view.hostPanel({ ...base, health: { phase: 'serving', error: '' } });
  assert.doesNotMatch(recovered, /自动重试/);
});

test('B35/B36/B40 红字改用统一状态色；重发成功只收掉这张卡片的红字', () => {
  assert.match(read('renderer/styles.css'), /\.native-card-send-error \{ color: var\(--status-danger\);/);
  assert.match(read('renderer/conversation-stream.css'), /\.card-detail-error \{[^}]*color: var\(--status-danger\);/);
  // 2026-12-07：Claude 操作区报错改成一行细条，红色在「出错了」标签上（styles/native-strip.css），仍用统一状态色。
  assert.match(read('renderer/claude-native-controls.js'), /errorRow\.className = 'native-strip is-error/);
  assert.match(read('renderer/styles/native-strip.css'), /\.native-strip\.is-error \.native-strip-tag \{ color: var\(--status-danger/);
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /重发成功[^\n]*\r?\n\s*error\.remove\(\);\r?\n\s*\}\)/);
});

test('B36 卡片详情：复制成功只清同一条工具结果里复制留下的红字；别的工具行、别的操作、全局那条不动', async () => {
  const { createCardDetailControls } = require('../renderer/card-detail-controls');
  const makeHost = () => {
    const errors = [];
    return { errors, querySelectorAll: sel => (sel === '.card-detail-error' ? errors.slice() : []),
      add(op) { const el = { dataset: { op }, remove: () => errors.splice(errors.indexOf(el), 1) }; errors.push(el); return el; } };
  };
  const wrapA = makeHost(), wrapB = makeHost();
  wrapA.add('copy'); const imageError = wrapA.add('image'); const otherRow = wrapB.add('copy');
  const rowA = { dataset: { activityId: 'a' }, querySelector: sel => (sel === '.tc-result-wrap' ? wrapA : null) };
  const rowB = { dataset: { activityId: 'b' }, querySelector: sel => (sel === '.tc-result-wrap' ? wrapB : null) };
  let globalRemoved = false;
  const card = { dataset: { turnId: 't1' }, querySelectorAll: sel => (sel === '[data-activity-id]' ? [rowA, rowB] : []), querySelector: () => null };
  const button = { textContent: '', dataset: { action: 'tc-copy-result' },
    closest: sel => (sel === '.turn-card' ? card : sel === '[data-activity-id]' ? rowA : sel.includes('tc-copy-result') ? button : null) };
  const handlers = {};
  const doc = { querySelectorAll: sel => (sel === '.turn-card' ? [card] : []), body: { querySelector: () => ({ remove() { globalRemoved = true; } }) },
    addEventListener: (type, fn) => { handlers[type] = fn; }, removeEventListener() {} };
  createCardDetailControls({ document: doc, window: {}, clipboard: { writeText: async () => {} }, resolveTurn: () => null, resolveResult: async () => '全文' });
  handlers.click({ target: button, preventDefault() {}, stopPropagation() {} });
  await new Promise(r => setImmediate(r));
  assert.equal(button.textContent, '已复制全文');
  assert.deepEqual(wrapA.errors, [imageError], '同一条工具结果里只清复制留下的');
  assert.deepEqual(wrapB.errors, [otherRow], '别的工具行不动');
  assert.equal(globalRemoved, false, '全局那条不动');
});

test('B03 兜底到点仍没有会话：说明记进该会话 ⓘ 列表，浮条被闸门拦下也不丢', () => {
  const document = documentFixture(), listeners = new Map(), timers = [];
  const context = { document, sessions: new Map(),
    ipcRenderer: { on: (name, fn) => listeners.set(name, fn), invoke: async () => ({ ok: true }) },
    require: name => require(name.startsWith('../') ? path.join(__dirname, '..', 'renderer', name) : '../renderer/' + name.replace(/^\.\//, '')),
    selectSession: async () => {}, applyViewMode: () => {}, showToast: () => {}, scheduleFloatingBarState: () => {},
    noticeGateAllows: () => false, setTimeout: (fn, ms) => timers.push({ fn, ms }) };
  vm.runInNewContext(read('renderer/renderer.js').match(/ipcRenderer.on\('session-notice',[\s\S]*?\n\/\/ ---- session-notice 处理结束/)[0], context);
  listeners.get('session-notice')(null, { sessionId: 'r3b-late', persistent: true, level: 'warning', message: '连接说明 Z' });
  timers.shift().fn();
  assert.deepEqual(infoNotes.getSessionInfoNotes('r3b-late').map(n => n.message), ['连接说明 Z']);
  infoNotes.clearSessionInfoNotes('r3b-late');
});

test('B04 提示闸门：forget 支持按前缀忘掉同一类的各个错误码', () => {
  const gate = require('../core/notice-gate').createNoticeGate();
  const n = code => ({ level: 'warning', noticeKind: 'blocking', reasonKey: 'lan-pool:host-error:' + code, message: '号池内网共享暂停：' + code });
  assert.equal(gate.decide(n('EADDRINUSE')).show, true);
  assert.equal(gate.decide(n('EADDRINUSE')).show, false, '30 分钟内重复照旧拦');
  gate.forget(undefined, 'lan-pool:host-error:');
  assert.equal(gate.decide(n('EADDRINUSE')).show, true, '恢复后复发能再提示');
});

test('B41 账号页内网共享卡片：地址变化也只留一行小字', () => {
  const view = require('../renderer/lan-pool-view');
  const html = view.accountCard({ host: { enabled: true, port: 18766, bindAddress: '10.9.8.8', interfaces: ['10.9.8.8'], addresses: ['http://10.9.8.8:18766'], members: [] }, gateway: { running: true }, stats: null,
    health: { phase: 'serving', error: '', addressChanged: { from: '10.9.8.7', to: '10.9.8.8' } } });
  assert.match(html, /<p class="lp-sub" data-lan-address-changed>地址已从/);
  assert.doesNotMatch(html, /lp-banner lp-warn">地址已从/);
});
