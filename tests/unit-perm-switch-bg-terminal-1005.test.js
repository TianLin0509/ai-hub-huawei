'use strict';
// Issue #1005（v5.6.308）：CodeAgent 卡片会话切权限档时报「后台终端开着时不能换权限档：先关掉后台终端再切」，
// 用户不知道后台终端在哪、怎么关。修复：保温中且空闲的后台终端直接收掉再切；用户正看着或终端里有命令在跑时，
// 选择框里就地给一键「关掉后台终端并切换」（只关这个会话自己的终端），点下即「切换中…」，成功自动切好，失败有人话。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { mountPermissionChip } = require('../renderer/composer-permission.js');

function fakeServe({ terminal = true, warm = false, busy = false, commandBusy = false, abortStatus = 200 } = {}) {
  const s = Object.create(CodeAgentServeSession.prototype);
  s.options = { permissionMode: 'default' };
  s.aborts = 0;
  s.client = { permissionMode: 'default', busyWithoutPrompt: busy, lastEventAt: Date.now(), sessionId: 'ses1', query: '',
    call: async (method, url) => { if (method === 'POST' && /\/abort/.test(url)) s.aborts += 1; return { status: abortStatus }; } };
  s.killed = 0;
  s.terminal = terminal ? { kill: () => { s.killed += 1; } } : null;
  s.terminalStarting = null;
  s.terminalCommandBusy = commandBusy;
  s.terminalTimer = warm ? setTimeout(() => {}, 60000) : null;
  s.emit = () => true;
  return s;
}

test('后端：正看着后台终端时不静默关，报 terminal-open；点一键后关掉这个会话的终端并切好', async () => {
  const s = fakeServe();
  await assert.rejects(s.setPermissionMode('acceptEdits'), e => e.code === 'terminal-open' && /关掉后台终端并切换/.test(e.message));
  assert.equal(s.killed, 0);
  assert.equal(s.client.permissionMode, 'default', '没切成不改档');
  const r = await s.setPermissionMode('acceptEdits', { closeTerminal: true });
  assert.deepEqual(r, { permissionMode: 'acceptEdits', appliesOn: 'next-turn', terminalClosed: true });
  assert.equal(s.killed, 1);
  assert.equal(s.terminal, null);
  assert.equal(s.client.permissionMode, 'acceptEdits');
  assert.equal(s.aborts, 0, '终端空闲不用停 serve');
});

test('后端：切回卡片后保温中的空闲终端直接收掉再切，不用用户动手', async () => {
  const s = fakeServe({ warm: true });
  const r = await s.setPermissionMode('plan');
  assert.equal(r.terminalClosed, true);
  assert.equal(s.killed, 1);
  assert.equal(s.terminalTimer, null);
  assert.equal(s.options.permissionMode, 'plan');
});

test('后端：保温终端里有命令在跑（serve 忙或卡片正代输入斜杠命令）不自动关，提示会中断', async () => {
  for (const opts of [{ busy: true }, { commandBusy: true }]) {
    const s = fakeServe({ warm: true, ...opts });
    await assert.rejects(s.setPermissionMode('plan'), e => e.code === 'terminal-open' && /命令在跑/.test(e.message), JSON.stringify(opts));
    assert.equal(s.killed, 0);
    clearTimeout(s.terminalTimer);
  }
});

test('后端：终端里的一轮在共享 serve 里跑，一键切换先请 serve 停下再关终端；停不下就不切', async () => {
  const s = fakeServe({ busy: true });
  const r = await s.setPermissionMode('plan', { closeTerminal: true });
  assert.equal(s.aborts, 1, '发了一次停止');
  assert.equal(r.terminalClosed, true);
  const bad = fakeServe({ busy: true, abortStatus: 500 });
  await assert.rejects(bad.setPermissionMode('plan', { closeTerminal: true }), /没能停下，权限档没有改/);
  assert.equal(bad.killed, 0, '停不下就不关终端');
  assert.equal(bad.client.permissionMode, 'default');
});

test('后端：终端正在启动且启动失败，不误报「已关掉后台终端」', async () => {
  const s = fakeServe({ terminal: false });
  s.terminalStarting = Promise.reject(new Error('起不来')).finally(() => { s.terminalStarting = null; });
  s.terminalStarting.catch(() => {});
  const r = await s.setPermissionMode('acceptEdits', { closeTerminal: true });
  assert.deepEqual(r, { permissionMode: 'acceptEdits', appliesOn: 'next-turn' });
});

test('后端：没有后台终端照常切，返回值与以前一致', async () => {
  const s = fakeServe({ terminal: false });
  assert.deepEqual(await s.setPermissionMode('acceptEdits'), { permissionMode: 'acceptEdits', appliesOn: 'next-turn' });
});

function ipcHarness(native) {
  const handlers = new Map();
  const card = { id: 'sv1', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };
  const sessions = new Map([[card.id, card]]);
  const manager = new Proxy({
    getSession: id => sessions.get(id) || null,
    getNativeSession: id => (id === card.id ? native : null),
    getNativeClaude: () => null,
    updateSessionMeta: (id, patch) => { const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false, isAgentTurnActive: () => false, on() {}, emit() {},
  }, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
    sessionManager: manager, sendToRenderer: () => {}, permissionRestartReady: async () => true, permissionRestartReadyMs: 50 });
  return { card, invoke: req => handlers.get('session:set-permission-mode')(null, req) };
}

test('主进程（真实注册的处理器）：terminal-open 原样回界面；一键请求带 closeTerminal 下去并回报 terminalClosed', async () => {
  const s = fakeServe();
  const h = ipcHarness(s);
  const first = await h.invoke({ sessionId: 'sv1', mode: 'acceptEdits' });
  assert.equal(first.ok, false);
  assert.equal(first.error, 'terminal-open');
  assert.match(first.message, /关掉后台终端并切换/);
  assert.equal(h.card.permissionMode, 'default');
  const second = await h.invoke({ sessionId: 'sv1', mode: 'acceptEdits', closeTerminal: true });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.terminalClosed, true);
  assert.equal(h.card.permissionMode, 'acceptEdits', '记进会话信息');
  // 没有后台终端：照常切，不带 terminalClosed
  const third = await ipcHarness(fakeServe({ terminal: false })).invoke({ sessionId: 'sv1', mode: 'plan' });
  assert.equal(third.ok, true);
  assert.equal(third.terminalClosed, undefined);
});

test('界面：切档后台终端被关掉时退出后台视图、忘掉已接的终端，再点「后台」按新权限重开', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /if \(result\?\.ok && result\.terminalClosed\) serveTerminalClosedBySwitch\(sessionId\);/);
  const fn = src.slice(src.indexOf('function serveTerminalClosedBySwitch'), src.indexOf('// 报错卡「重启会话」一键修'));
  assert.match(fn, /serveTerminalSession = null;/);
  assert.match(fn, /sessionSplit\.leaveBackstage\(\)/);
  assert.match(fn, /applyViewMode\('card'\)/);
});

class El {
  constructor(tag, doc) {
    this.tagName = tag; this.ownerDocument = doc; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.hidden = false;
    this.className = ''; this.textContent = ''; this.innerHTML = ''; this.value = ''; this.clientWidth = 1200; this.listeners = {};
    this.style = { setProperty() {}, display: '' };
    const self = this;
    this.classList = {
      toggle(name, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); const want = on === undefined ? !set.has(name) : !!on; if (want) set.add(name); else set.delete(name); self.className = [...set].join(' '); return want; },
      contains(name) { return self.className.split(/\s+/).includes(name); },
    };
  }
  append(...kids) { for (const k of kids) { k.parent = this; this.children.push(k); } }
  prepend(...kids) { for (const k of kids) k.parent = this; this.children.unshift(...kids); }
  before(node) { if (this.parent) { const i = this.parent.children.indexOf(this); this.parent.children.splice(i, 0, node); node.parent = this.parent; } }
  insertBefore(node, ref) { const i = this.children.indexOf(ref); node.parent = this; this.children.splice(i < 0 ? this.children.length : i, 0, node); }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  setAttribute(k, v) { this.attrs[k] = v; }
  getBoundingClientRect() { return { left: 0, width: this.clientWidth }; }
  querySelector(sel) {
    const match = el => sel.startsWith('.') ? el.classList.contains(sel.slice(1)) : (/^\[data-session-layout="(\w+)"\]$/.exec(sel) || [])[1] === el.dataset.sessionLayout;
    for (const k of this.children) { if (match(k)) return k; const d = k.querySelector(sel); if (d) return d; }
    return null;
  }
}
const makeDoc = () => { const doc = { createElement: tag => new El(tag, doc), addEventListener() {}, removeEventListener() {} }; return doc; };

test('界面：后台终端开着时选择框就地给「关掉后台终端并切换」，点下即切换中，成功自动切好', async () => {
  const doc = makeDoc();
  const composer = doc.createElement('div'), tuning = doc.createElement('div');
  const session = { id: 'perm-1005', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };
  const calls = [], notes = [];
  let release;
  const chip = mountPermissionChip({ composer, tuningControls: tuning, getSession: () => session, sessionId: session.id, ipcRenderer: null,
    storage: { getItem: () => null, setItem() {} }, notify: (text, tone) => notes.push({ text, tone }), setTimer: () => 0, clearTimer() {},
    invokeSwitch: req => {
      calls.push(req);
      if (!req.closeTerminal) return Promise.resolve({ ok: false, error: 'terminal-open', message: '这个会话的后台终端正开着' });
      return new Promise(r => { release = r; });
    } });
  const menu = composer.children.find(c => String(c.className).includes('composer-permission-popover'));
  await chip.apply('acceptEdits');
  assert.equal(menu.hidden, false, '选择框就地展开');
  assert.match(menu.innerHTML, /关掉后台终端并切换/);
  assert.match(menu.innerHTML, /data-close-terminal="acceptEdits"/);
  assert.equal(notes.length, 0, '不额外弹错误');
  menu.listeners.click[0]({ target: { closest: sel => sel === '[data-close-terminal]' ? { getAttribute: () => 'acceptEdits' } : null } });
  assert.match(chip.element.textContent, /切换中/, '点下当拍即有反馈');
  await new Promise(r => setImmediate(r)); // 请求在下一拍才发出（runBusy 用 Promise.resolve().then(work) 兜同步异常）
  assert.deepEqual(calls[1], { sessionId: 'perm-1005', mode: 'acceptEdits', closeTerminal: true });
  assert.match(chip.element.textContent, /切换中/, '点下即有反馈');
  session.permissionMode = 'acceptEdits';
  release({ ok: true, mode: 'acceptEdits', route: 'live-serve', appliesOn: 'next-turn', terminalClosed: true });
  await new Promise(r => setImmediate(r));
  assert.doesNotMatch(chip.element.textContent, /切换中/);
  assert.equal(notes.at(-1).tone, 'success');
  assert.match(notes.at(-1).text, /已关掉后台终端，权限已切到/);
  chip.dispose();
});

test('界面：一键后仍失败给人话终态，不再循环弹确认', async () => {
  const doc = makeDoc();
  const composer = doc.createElement('div'), tuning = doc.createElement('div');
  const session = { id: 'perm-1005b', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };
  const notes = [];
  const chip = mountPermissionChip({ composer, tuningControls: tuning, getSession: () => session, sessionId: session.id, ipcRenderer: null,
    storage: { getItem: () => null, setItem() {} }, notify: (text, tone) => notes.push({ text, tone }), setTimer: () => 0, clearTimer() {},
    invokeSwitch: async () => ({ ok: false, error: 'switch-failed', message: '后台终端没能关掉，权限档没有改，请再试一次' }) });
  await chip.apply('plan', { closeTerminal: true });
  assert.equal(notes.at(-1).tone, 'error');
  assert.match(notes.at(-1).text, /权限没有切换：后台终端没能关掉/);
  chip.dispose();
});

test('界面：选择框已拆掉（输入栏重建、切会话）后迟到的 terminal-open 不再展开确认框', async () => {
  const doc = makeDoc();
  const composer = doc.createElement('div'), tuning = doc.createElement('div');
  const session = { id: 'perm-1005c', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };
  let release;
  const chip = mountPermissionChip({ composer, tuningControls: tuning, getSession: () => session, sessionId: session.id, ipcRenderer: null,
    storage: { getItem: () => null, setItem() {} }, notify() {}, setTimer: () => 0, clearTimer() {},
    invokeSwitch: () => new Promise(r => { release = r; }) });
  const menu = composer.children.find(c => String(c.className).includes('composer-permission-popover'));
  const pending = chip.apply('plan');
  chip.dispose();
  await new Promise(r => setImmediate(r)); // 等请求真正发出
  release({ ok: false, error: 'terminal-open', message: '后台终端正开着' });
  await pending;
  assert.equal(menu.hidden, true);
});

// 确认中切到「完全放行」（2026-12-14 体检）：主进程把代答了几项原样回界面，提示说清，不再说「从下一条消息起生效」。
test('主进程：切完全放行时后端代答了屏上的确认，回报 autoAllowed；没代答时不带这个字段', async () => {
  const s = fakeServe({ terminal: false });
  // 走真实的 AcpSession.reply（代答不经子类 reply 的「在途先挡」），只把 client.respond 换成记账。
  s.runtime = { epoch: 1, connection: 'connected', requests: [{ id: 'permission:p1', method: 'session/request_permission', params: { turnId: 'u1', toolCall: { title: 'Write · a.txt' }, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } },
    { id: 'question:q1', method: 'session/request_permission', params: { turnId: 'u1', toolCall: { title: 'CodeAgent 需要你的回答', _meta: { qwenQuestions: [{}] } }, options: [{ optionId: 'answer', kind: 'allow_once' }] } }] };
  s.active = { turnId: 'u1' }; s.threadId = 'ses1'; s.closed = false; s.options.kind = 'codeagent';
  s.cancelResponse = () => ({ outcome: { outcome: 'cancelled' } });
  s.apply = x => { if (x.type === 'resolved') s.runtime.requests = s.runtime.requests.filter(r => r.id !== x.requestId); };
  s.client.incoming = new Map([['permission:p1', { kind: 'permission', requestId: 'p1' }], ['question:q1', { kind: 'question', requestId: 'q1' }]]);
  const replied = [];
  s.client.respond = async (id, result, error, beforeWrite) => { const value = beforeWrite ? beforeWrite(result) : result; s.client.incoming.delete(id); replied.push({ id, option: value.outcome.optionId, epoch: s.runtime.epoch }); return { sent: true, reply: value.outcome.optionId }; };
  const r = await ipcHarness(s).invoke({ sessionId: 'sv1', mode: 'bypassPermissions' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.autoAllowed, 1);
  assert.deepEqual(replied, [{ id: 'permission:p1', option: 'once', epoch: 1 }], '只代答授权，提问不动');
  const plain = await ipcHarness(fakeServe({ terminal: false })).invoke({ sessionId: 'sv1', mode: 'bypassPermissions' });
  assert.equal(plain.ok, true);
  assert.equal(plain.autoAllowed, undefined);
});

test('界面：切完全放行时屏上的确认已代答，提示写「屏上 N 项确认已自动放行」', async () => {
  const doc = makeDoc();
  const composer = doc.createElement('div'), tuning = doc.createElement('div');
  const session = { id: 'perm-bp', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };
  const notes = [];
  const chip = mountPermissionChip({ composer, tuningControls: tuning, getSession: () => session, sessionId: session.id, ipcRenderer: null,
    storage: { getItem: () => '1', setItem() {} }, notify: (text, tone) => notes.push({ text, tone }), setTimer: () => 0, clearTimer() {},
    invokeSwitch: async () => { session.permissionMode = 'bypassPermissions'; return { ok: true, mode: 'bypassPermissions', route: 'live-serve', appliesOn: 'next-turn', autoAllowed: 1 }; } });
  await chip.apply('bypassPermissions');
  await new Promise(r => setImmediate(r));
  assert.equal(notes.at(-1).tone, 'success');
  assert.match(notes.at(-1).text, /权限已切到「完全放行」：屏上 1 项确认已自动放行，之后不再问/);
  chip.dispose();
  const notes2 = [];
  const chip2 = mountPermissionChip({ composer: doc.createElement('div'), tuningControls: doc.createElement('div'), getSession: () => ({ ...session, permissionMode: 'default' }), sessionId: session.id, ipcRenderer: null,
    storage: { getItem: () => '1', setItem() {} }, notify: (text, tone) => notes2.push({ text, tone }), setTimer: () => 0, clearTimer() {},
    invokeSwitch: async () => ({ ok: true, mode: 'bypassPermissions', route: 'live-serve', appliesOn: 'next-turn', autoAllowFailed: 1 }) });
  await chip2.apply('bypassPermissions');
  await new Promise(r => setImmediate(r));
  assert.match(notes2.at(-1).text, /权限已切到「完全放行」：1 项确认没送到，请在卡片上手点「允许」/, '没送到的如实说');
  chip2.dispose();
});
