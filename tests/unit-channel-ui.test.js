'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelUi } = require('../renderer/channel-ui.js');

class Node {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.parentNode = null; this.listeners = {};
    this.dataset = {}; this.attrs = {}; this.className = ''; this._text = ''; this.disabled = false; this.hidden = false;
  }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.isRoot === true; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  click() { return this.listeners.click?.({ stopPropagation() {} }); }
  _detach(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; }
  append(...items) { for (const item of items) this.appendChild(item); }
  appendChild(item) { if (item.parentNode) item.parentNode._detach(item); item.parentNode = this; this.children.push(item); return item; }
  insertBefore(item, ref) {
    if (!ref) return this.appendChild(item);
    if (item.parentNode) item.parentNode._detach(item);
    const i = this.children.indexOf(ref);
    if (i < 0) throw new Error('NotFoundError');
    item.parentNode = this; this.children.splice(i, 0, item); return item;
  }
  replaceChildren(...items) { for (const c of [...this.children]) this._detach(c); this.append(...items); }
  remove() { if (this.parentNode) this.parentNode._detach(this); }
  get lastElementChild() { return this.children.at(-1) || null; }
  get nextElementSibling() { if (!this.parentNode) return null; const s = this.parentNode.children; return s[s.indexOf(this) + 1] || null; }
  hasClass(c) { return this.className.split(/\s+/).includes(c); }
  _all(pred, deep, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); if (deep) c._all(pred, deep, out); } return out; }
  querySelectorAll(sel) {
    const scope = sel.startsWith(':scope > ');
    const body = scope ? sel.slice(9) : sel;
    const m = /^\.([\w-]+)(?:\[data-action="([\w-]+)"\])?$/.exec(body);
    if (!m) throw new Error('unsupported selector ' + sel);
    return this._all(n => n.hasClass(m[1]) && (!m[2] || n.dataset.action === m[2]), !scope);
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
const doc = { createElement: tag => new Node(tag) };

function setup({ invoke = async () => ({ ok: true }) } = {}) {
  const overlay = new Node('div'); overlay.isRoot = true;
  const listeners = {};
  const calls = [];
  const toasts = [];
  const changes = [];
  let active = 's1';
  const ipcRenderer = {
    on: (name, fn) => { listeners[name] = fn; },
    invoke: async (name, payload) => { calls.push([name, payload]); return invoke(name, payload); },
  };
  const ui = createChannelUi({ document: doc, ipcRenderer, getActiveSessionId: () => active, getOverlay: () => overlay, getSession: () => ({ channelPrimary: 'structured' }),
    onChange: id => changes.push(id), showToast: (m, l) => toasts.push([m, l]) });
  const emit = payload => listeners['channel-state']({}, payload);
  return { ui, overlay, emit, calls, toasts, changes, setActive: id => { active = id; } };
}
const card = (text) => { const n = new Node('div'); n.className = 'turn-card'; n._text = text; return n; };
const flush = () => new Promise(r => setImmediate(r));

test('channel-state 事件进入存储并通知界面重画', () => {
  const { ui, emit, changes } = setup();
  emit({ sessionId: 's1', channel: 'pty', phase: 'active', fence: 3 });
  assert.equal(ui.store.get('s1').channel, 'pty');
  assert.deepEqual(changes, ['s1']);
  assert.equal(ui.statusFor({ id: 's1', channelPrimary: 'structured' }).text, '真实终端已打开');
  assert.equal(ui.statusFor({ id: 's1' }).channel, null, 'HUB-H：非结构化会话不显示通道信息');
});

test('结果不明卡插在最后一张卡片下、工作中指示之前；点「已核对，继续」调 resolve-unknown 并变灰', async () => {
  const { ui, overlay, emit, calls } = setup();
  overlay.append(card('a'), card('b'));
  const indicator = new Node('span'); indicator.className = 'streaming-indicator'; overlay.append(indicator);
  emit({ sessionId: 's1', channel: 'pty', unknownTool: { id: 't1', name: 'Bash' }, fence: 1 });
  const stack = overlay.querySelector(':scope > .channel-decisions');
  assert.ok(stack, '决策卡已画出');
  assert.equal(stack.nextElementSibling, indicator);
  assert.match(stack.textContent, /上一步结果不明：Bash 可能执行了一半/);
  const buttons = stack.querySelectorAll('.channel-decision-actions')[0].children;
  assert.deepEqual(buttons.map(b => b.textContent), ['已核对，继续', '放弃这一步']);
  assert.equal(calls.length, 0, '绝不自动继续');
  buttons[0].click();
  await flush();
  assert.deepEqual(calls, [['channel:resolve-unknown', { sessionId: 's1', unknownId: 't1', epoch: null, action: 'continue' }]]);
  const after = overlay.querySelector(':scope > .channel-decisions');
  assert.match(after.textContent, /✓ 已核对 · 要不要让它继续由你在输入框里说/);
  assert.equal(after.querySelector('.channel-decision-actions'), null);
});

test('主进程拒绝时提示原因，卡片保持可点', async () => {
  const { overlay, emit, toasts } = setup({ invoke: async () => ({ ok: false, error: 'fence 不匹配' }) });
  emit({ sessionId: 's1', channel: 'structured', unknownTool: { id: 't1', name: 'Edit' }, fence: 1 });
  overlay.querySelector('.channel-decision-actions').children[1].click();
  await flush();
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][0], /fence 不匹配/);
  assert.ok(overlay.querySelector('.channel-decision-actions'), '仍可再次选择');
});

test('没有工作中指示时决策卡在最后；后续插入的卡片不会跑到它下面以外（重画时归位）', () => {
  const { ui, overlay, emit } = setup();
  overlay.append(card('a'));
  emit({ sessionId: 's1', channel: 'structured', fence: 1, uncertainSends: [{ id: 'o1', text: '跑一下测试' }] });
  const stack = overlay.querySelector(':scope > .channel-decisions');
  assert.equal(overlay.lastElementChild, stack);
  overlay.append(card('c'));
  ui.paintDecisions('s1');
  assert.equal(overlay.lastElementChild, stack);
});

test('会话警告：工具中断与多条未确认消息只展示一张，关闭和翻看不代操作', () => {
  const { ui, overlay, emit, calls } = setup();
  const state = { sessionId: 's1', channel: 'structured', fence: 1, unknownTool: { id: 't1', name: 'Edit' },
    uncertainSends: [{ id: 'm1', text: '检查一' }, { id: 'm2', text: '检查二' }] };
  emit(state);
  assert.equal(overlay.querySelectorAll('.channel-decision').length, 1);
  assert.match(overlay.querySelector('.channel-decision-title').textContent, /Edit/);
  ui.setWarningVisible('s1', true);
  assert.equal(ui.hasWarning('s1'), true, '有更高优先级的警告时，静默行仍须让位');
  assert.equal(overlay.querySelectorAll('.channel-decision').length, 0);
  ui.setWarningVisible('s1', false);
  assert.equal(ui.hasWarning('s1'), true);
  overlay.querySelector('.channel-decision-x').click();
  emit(state);
  assert.equal(overlay.querySelectorAll('.channel-decision').length, 0);
  for (const title of ['Edit', '检查一', '检查二']) {
    overlay.querySelector('.channel-records').click();
    assert.equal(overlay.querySelectorAll('.channel-decision').length, 1);
    assert.ok(overlay.querySelector('.channel-decision').textContent.includes(title));
  }
  ui.foldDecisions('s1');
  assert.equal(ui.hasWarning('s1'), false);
  assert.equal(overlay.querySelectorAll('.channel-decision').length, 0);
  assert.equal(ui.store.get('s1').uncertainSends.length, 2);
  assert.equal(calls.length, 0);
});

test('会话警告：展开上一条未发送的原文、收到确认、再有需要决定的事，同步让出提示位置', () => {
  const { ui, overlay, emit, calls } = setup();
  const foldToggle = doc.createElement('button');
  const strip = require('../renderer/composer-resend-strip').createResendStrip(doc, doc.createElement('div'), {
    foldToggle, onWarningChange: visible => ui.setWarningVisible('s1', visible),
  });
  strip.show({ text: '检查项目', uncertain: true, submissionId: 'a' });
  strip.fold();
  const silent = doc.createElement('div');
  silent.className = 'live-silence-line';
  silent.dataset = { sessionId: 's1', stuck: '1' };
  overlay.append(silent);
  emit({ sessionId: 's1', channel: 'structured', fence: 1, uncertainSends: [{ id: 'b', text: '查看结果' }] });
  const count = () => Number(strip.isShown()) + overlay.querySelectorAll('.channel-decision').length + Number(silent.isConnected);
  assert.equal(count(), 1);
  foldToggle.click();
  assert.equal(strip.isShown(), true);
  assert.equal(count(), 1, '不等下一次状态刷新');
  strip.clearIfSubmission('a');
  assert.equal(strip.isShown(), false);
  assert.equal(count(), 1);
  assert.deepEqual(calls, []);
});

test('可能没送到：重发 / 不发 走 resolve-outbox', async () => {
  const { overlay, emit, calls } = setup();
  emit({ sessionId: 's1', channel: 'structured', fence: 1, uncertainSends: [{ id: 'o1', text: '跑一下测试' }] });
  const btns = overlay.querySelector('.channel-decision-actions').children;
  assert.deepEqual(btns.map(b => b.textContent), ['重发', '不发']);
  btns[0].click();
  await flush();
  assert.deepEqual(calls, [['channel:resolve-outbox', { sessionId: 's1', id: 'o1', action: 'resend' }]]);
  assert.match(overlay.textContent, /✓ 已重发/);
});

test('需要在终端里做：发送结果 needsTerminal 插卡，一键接管调 takeover(pty)', async () => {
  const { ui, overlay, calls } = setup();
  assert.equal(ui.handleSubmitResult('s1', { ok: true }), false);
  assert.equal(ui.handleSubmitResult('s1', { ok: false, needsTerminal: true }, '/login now'), true);
  assert.equal(ui.store.get('s1').needsTerminal.command, '/login');
  ui.paintDecisions('s1');
  assert.match(overlay.textContent, /这条需要在终端里做/);
  overlay.querySelector('.channel-decision-actions').children[0].click();
  await flush();
  assert.deepEqual(calls, [['channel:takeover', { sessionId: 's1', to: 'pty' }], ['channel:resolve-needs-terminal', { sessionId: 's1', action: 'takeover' }]]);
  assert.match(overlay.textContent, /✓ 已在真实终端打开/);
});

test('切换会话时清掉别的会话的决策卡', () => {
  const { ui, overlay, emit, setActive } = setup();
  emit({ sessionId: 's1', channel: 'pty', unknownTool: { id: 't', name: 'Bash' }, fence: 1 });
  assert.ok(overlay.querySelector(':scope > .channel-decisions'));
  setActive('s2');
  ui.paintDecisions('s2');
  assert.equal(overlay.querySelector(':scope > .channel-decisions'), null);
  setActive('s1');
  ui.paintDecisions('s1');
  assert.equal(overlay.querySelector(':scope > .channel-decisions').dataset.sessionId, 's1');
});

test('接管请求在途时不重复发起，结束后放开', async () => {
  let release;
  const { ui, calls } = setup({ invoke: () => new Promise(r => { release = r; }) });
  const first = ui.takeover('s1', 'pty');
  assert.equal(ui.isTakeoverBusy('s1', 'pty'), true);
  assert.deepEqual(await ui.takeover('s1', 'pty'), { ok: false, error: 'busy' });
  release({ ok: true });
  await first;
  assert.equal(ui.isTakeoverBusy('s1', 'pty'), false);
  assert.equal(calls.length, 1);
});

test('打开会话时拉一次 channel:get-state 补上状态', async () => {
  const { ui } = setup({ invoke: async () => ({ channel: 'pty-attached', phase: 'active', fence: 2 }) });
  await ui.refreshState('s9');
  assert.equal(ui.store.get('s9').channel, 'pty-attached');
});

// 后台视图顶部按钮
class BElement {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.listeners = {}; this.style = { setProperty() {} }; this.dataset = {};
    this.textContent = ''; this.scrollTop = this.scrollHeight = this.clientHeight = 0; this.isConnected = true;
    this.hidden = false; this.className = ''; this.classList = { add() {}, remove() {}, toggle() {} };
  }
  append(...items) { this.children.push(...items); }
  setAttribute() {}
  addEventListener(name, fn) { this.listeners[name] = fn; }
  removeEventListener() {}
  replaceChildren(...items) { this.children = items; }
  get lastElementChild() { return this.children.at(-1); }
  getBoundingClientRect() { return { top: 0, bottom: 0 }; }
  querySelector(selector) {
    for (const node of this.children) {
      if (node.className?.split(' ').includes(selector.slice(1))) return node;
      const found = node.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }
  remove() {}
  click() { return this.listeners.click?.({ stopPropagation() {} }); }
}

test('结果不明卡绑定 unknownId + epoch：提交时带上；状态已换成新的一次时旧卡按钮失效', async () => {
  const { overlay, emit, calls, toasts } = setup();
  emit({ sessionId: 's1', channel: 'pty', unknownTool: { id: 'toolu_9', name: 'Bash', unknownId: 'u-1', epoch: 4 }, fence: 1 });
  const oldButton = overlay.querySelector('.channel-decision-actions').children[0];
  // 主进程换成了另一次不明（新 epoch），旧卡在重画前被点
  emit({ sessionId: 's1', channel: 'pty', unknownTool: { id: 'toolu_9', name: 'Bash', unknownId: 'u-2', epoch: 5 }, fence: 2 });
  oldButton.click();
  await flush();
  assert.equal(calls.length, 0, '旧卡不发请求');
  assert.match(toasts[0][0], /已过期/);
  overlay.querySelector('.channel-decision-actions').children[1].click();
  await flush();
  assert.deepEqual(calls, [['channel:resolve-unknown', { sessionId: 's1', unknownId: 'u-2', epoch: 5, action: 'discard' }]]);
});

test('结构化会话的后台读不到记录：文案指向「后台」按钮，不跳到隐藏的原终端视图', async () => {
  global.localStorage = { getItem: () => null, setItem() {} };
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = () => 0;
  global.cancelAnimationFrame = () => {};
  const bdoc = { hidden: false, createElement: tag => new BElement(tag), createTextNode: t => ({ textContent: t }),
    addEventListener() {}, removeEventListener() {} };
  const { createCodexBackstage } = require('../renderer/codex-backstage');
  const ui = createCodexBackstage({ document: bdoc, sessionId: 'k7', getSession: () => ({ kind: 'claude', runtimeBackend: 'claude-stream-json' }),
    ipcRenderer: { invoke: async () => ({ unsupported: true, message: '当前会话没有原生后台记录；可切换“原终端”查看兼容输出' }), on() {} },
    focusComposer() {}, renderProse: t => t });
  ui.setChannel({ channel: 'structured', takeoverLabel: '打开真实终端', takeoverTo: 'pty' });
  ui.mount(new BElement('div'));
  ui.setVisible(true);
  const notice = () => ui.root.querySelector('.cb-notice');
  const deadline = Date.now() + 1500;
  while (!/真实终端/.test(notice()?.textContent || '') && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.equal(notice().textContent, '当前会话没有原生后台记录；可以点「后台」直接看真实终端。');
  assert.equal(ui.stats().mode, 'readable', '不跳到隐藏的原终端视图');
  ui.dispose();
});

// ---- HUB-H 专属 ----

test('HUB-H 后台记录视图 setChannel：结构化时无「原终端」页签；真实终端开着时切到终端画面并写状态；收起后回到原视图', () => {
  global.localStorage = { getItem: () => null, setItem() {} };
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = () => 0;
  global.cancelAnimationFrame = () => {};
  const bdoc = { hidden: false, createElement: tag => new BElement(tag), createTextNode: t => ({ textContent: t }),
    addEventListener() {}, removeEventListener() {} };
  const { createCodexBackstage } = require('../renderer/codex-backstage');
  const ui = createCodexBackstage({ document: bdoc, sessionId: 'h1', getSession: () => ({ kind: 'claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured' }),
    ipcRenderer: { invoke: async () => ({ entries: [] }), on() {} }, focusComposer() {}, renderProse: t => t });
  const legacyTab = ui.root.children[0].children.find(n => n.className === 'cb-tabs').children[2];
  assert.equal(legacyTab.hidden, false, '没调 setChannel 的会话（纯终端 / 旧试点）保持原样');
  ui.setChannel({ channel: 'structured' });
  assert.equal(legacyTab.hidden, true);
  assert.equal(ui.root.dataset.channel, 'structured');
  assert.equal(ui.stats().mode, 'readable');
  ui.setChannel({ channel: 'pty-attached', text: '真实终端已打开 · 卡片同步' });
  assert.equal(ui.root.dataset.channel, 'pty');
  assert.equal(ui.stats().mode, 'legacy');
  assert.equal(ui.root.querySelector('.cb-channel-label').textContent, '真实终端已打开 · 卡片同步');
  assert.equal(ui.root.querySelector('.cb-channel-label').hidden, false);
  ui.setChannel({ channel: 'structured', busy: true });
  assert.equal(ui.stats().mode, 'legacy', '交接中先不切回');
  ui.setChannel({ channel: 'structured' });
  assert.equal(ui.stats().mode, 'readable');
  assert.equal(ui.root.querySelector('.cb-channel-label').hidden, true);
  ui.dispose();
});

test('HUB-H 排队气泡：终端这一轮在跑 = 撤回 + 打断并发送；CodeAgent 服务端正忙 = 已排队 · 上一轮结束后执行，只给打断并发送', async () => {
  const { ui, calls, emit } = setup();
  const bubble = () => { const c = card('q'); const head = new Node('div'); head.className = 'turn-head'; c.append(head); return c; };
  const a = bubble();
  ui.markQueued('s1', a, { ok: true, queued: true, holdReason: 'terminal-turn', outboxId: 'o1' });
  assert.equal(a.querySelector('.channel-queued-chip').textContent, '排队中 · 这一轮结束后发送');
  assert.deepEqual(a.querySelectorAll('.channel-queued-action').map(b => b.textContent), ['撤回', '打断并发送']);
  const b = bubble();
  ui.markQueued('s1', b, { ok: true, queued: true, holdReason: 'serve-busy' });
  assert.equal(b.querySelector('.channel-queued-chip').textContent, '已排队 · 上一轮结束后执行');
  assert.deepEqual(b.querySelectorAll('.channel-queued-action').map(n => n.textContent), ['打断并发送'], '已交给服务端，不给撤回');
  b.querySelectorAll('.channel-queued-action')[0].click();
  await flush();
  assert.deepEqual(calls.at(-1), ['channel:send-queued-now', { sessionId: 's1' }]);
  // 待发箱清空：终端排队的那条去掉标记；服务端排队的等主进程报 serverQueued=0 才去掉
  emit({ sessionId: 's1', channel: 'structured', outboxPending: 0 });
  assert.equal(a.querySelector('.channel-queued-chip'), null);
  assert.ok(b.querySelector('.channel-queued-chip'), '没报 serverQueued 时保留');
  emit({ sessionId: 's1', channel: 'structured', outboxPending: 0, serverQueued: 1 });
  assert.ok(b.querySelector('.channel-queued-chip'));
  emit({ sessionId: 's1', channel: 'structured', outboxPending: 0, serverQueued: 0 });
  assert.equal(b.querySelector('.channel-queued-chip'), null);
  assert.equal(b.querySelector('.channel-queued-action'), null);
});

test('窄审 A15：撤回 / 打断并发送按主进程真实结果写气泡，撤不回不承诺「随后发出」', async () => {
  const replies = [];
  const { ui } = setup({ invoke: async () => replies.shift() || { ok: true } });
  const bubble = () => { const c = card('q'); const head = new Node('div'); head.className = 'turn-head'; c.append(head); return c; };
  const a = bubble();
  ui.markSteered('s1', a, { clientSubmissionId: 'x1' });
  replies.push({ ok: false, outcome: 'read', error: 'Claude 已经读到这句' });
  a.querySelectorAll('.channel-queued-action')[1].click();
  await flush();
  assert.match(a.querySelector('.channel-queued-chip').textContent, /已读到/);
  assert.doesNotMatch(a.querySelector('.channel-queued-chip').textContent, /随后|接着/);
  assert.equal(a.querySelector('.channel-queued-action'), null);
  const b = bubble();
  ui.markSteered('s1', b, { clientSubmissionId: 'x2' });
  replies.push({ ok: false, outcome: 'read', error: 'Claude 已经读到这句' });
  b.querySelectorAll('.channel-queued-action')[0].click();
  await flush();
  assert.match(b.querySelector('.channel-queued-chip').textContent, /已读到/, '撤回被拒');
  const c = bubble();
  ui.markSteered('s1', c, { clientSubmissionId: 'x3' });
  replies.push({ ok: true, outcome: 'requeued' });
  c.querySelectorAll('.channel-queued-action')[1].click();
  await flush();
  assert.match(c.querySelector('.channel-queued-chip').textContent, /下一句发出/);
});

test('A15 回合中卡片发话（插话）：气泡写「排队中」带撤回 / 打断并发送，待发箱清空也不去掉', async () => {
  const { ui, calls, emit } = setup({ invoke: async (_n, p) => (p?.action === 'send-now' ? { ok: true, outcome: 'requeued' } : { ok: true }) });
  const bubble = () => { const c = card('q'); const head = new Node('div'); head.className = 'turn-head'; c.append(head); return c; };
  const a = bubble();
  assert.equal(ui.markSteered('s1', a, { clientSubmissionId: 'cs1', text: '第二句' }), true);
  assert.match(a.querySelector('.channel-queued-chip').textContent, /^排队中/);
  assert.deepEqual(a.querySelectorAll('.channel-queued-action').map(b => b.textContent), ['撤回', '打断并发送']);
  emit({ sessionId: 's1', channel: 'structured', outboxPending: 0 });
  assert.ok(a.querySelector('.channel-queued-chip'), '不在待发箱里，状态变化不去掉');
  a.querySelectorAll('.channel-queued-action')[1].click();
  await flush();
  assert.deepEqual(calls.at(-1), ['claude-native:steer-action', { sessionId: 's1', clientSubmissionId: 'cs1', action: 'send-now' }]);
  assert.match(a.querySelector('.channel-queued-chip').textContent, /打断/);
  assert.equal(a.querySelector('.channel-queued-action'), null);
  const b = bubble();
  ui.markSteered('s1', b, { clientSubmissionId: 'cs2', text: '第三句' });
  b.querySelectorAll('.channel-queued-action')[0].click();
  await flush();
  assert.deepEqual(calls.at(-1), ['claude-native:steer-action', { sessionId: 's1', clientSubmissionId: 'cs2', action: 'withdraw' }]);
  assert.equal(ui.markSteered('s1', bubble(), {}), false, '没有回执号不画');
});

test('HUB-H 需要终端卡：按钮写「打开真实终端」，说明原文已放回输入框', () => {
  const { ui, overlay } = setup();
  ui.handleSubmitResult('s1', { ok: false, needsTerminal: true, command: '/login' }, '/login');
  const cardEl = overlay.querySelector('.channel-decision');
  assert.equal(cardEl.dataset.kind, 'needs-terminal');
  assert.match(overlay.querySelector('.channel-decision-desc').textContent, /原文已放回输入框/);
  assert.deepEqual(overlay.querySelector('.channel-decision-actions').children.map(b => b.textContent), ['打开真实终端', '不用了']);
});

test('决策卡「打开真实终端」交给 onTakeover（切视图 + 秒表），没给回调时才直接调 takeover', async () => {
  const listeners = {};
  const calls = [];
  const overlay = new Node('div'); overlay.isRoot = true;
  const ui = createChannelUi({ document: doc, ipcRenderer: { on: (n, fn) => { listeners[n] = fn; }, invoke: async (n, p) => { calls.push([n, p]); return { ok: true }; } },
    getActiveSessionId: () => 's1', getOverlay: () => overlay, getSession: () => ({ channelPrimary: 'structured' }),
    onTakeover: async (id, to) => { calls.push(['onTakeover', id, to]); return { ok: true }; } });
  ui.handleSubmitResult('s1', { ok: false, needsTerminal: true }, '/login');
  ui.paintDecisions('s1');
  overlay.querySelector('.channel-decision-actions').children[0].click();
  await flush();
  assert.deepEqual(calls[0], ['onTakeover', 's1', 'pty']);
  assert.ok(!calls.some(c => c[0] === 'channel:takeover'), '不绕过渲染端的切视图与秒表');
});

test('决策卡只在结构化会话挂（含卡片位置守护）；非结构化会话清掉', () => {
  const overlay = new Node('div'); overlay.isRoot = true;
  let session = { channelPrimary: 'structured' };
  const ui = createChannelUi({ document: doc, ipcRenderer: { on() {}, invoke: async () => ({ ok: true }) },
    getActiveSessionId: () => 's1', getOverlay: () => overlay, getSession: () => session });
  ui.handleSubmitResult('s1', { ok: false, needsTerminal: true }, '/login');
  assert.ok(ui.paintDecisions('s1'));
  session = { kind: 'claude' };
  assert.equal(ui.paintDecisions('s1'), null);
  assert.equal(overlay.querySelector('.channel-decisions'), null);
  const src = require('fs').readFileSync(require('path').join(__dirname, '../renderer/claude-native-controls.js'), 'utf8');
  assert.doesNotMatch(src, /window\.addEventListener\('hub:card-perm-changed'/, '不再每个输入框挂一个全局监听');
});
