'use strict';
// 用一个极简的假 DOM（只实现被测代码用到的部分），不起 Electron。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeDocument() {
  const byId = new Map();
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null; this.attrs = {};
      this.dataset = {}; this.style = {}; this.listeners = {}; this.hidden = false; this.disabled = false; this._text = '';
      this.className = ''; this.title = ''; this.type = ''; this.open = false;
    }
    set id(v) { this._id = v; byId.set(v, this); } get id() { return this._id; }
    set textContent(v) { this._text = String(v); this.children = []; } get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
    get innerText() { return this.textContent; }
    set innerHTML(v) { this._html = v; this.children = []; this._text = ''; } get innerHTML() { return this._html || ''; }
    get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc.body || p === doc.head; }
    get classList() { const el = this; return { contains: c => el.className.split(/\s+/).includes(c), toggle() {}, add(c) { el.className += ' ' + c; } }; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = v; } getAttribute(k) { return this.attrs[k] ?? null; } hasAttribute(k) { return k in this.attrs; }
    append(...nodes) { for (const n of nodes) { if (n == null) continue; if (typeof n === 'string') { this._text += n; continue; } n.remove(); n.parentNode = this; this.children.push(n); } }
    appendChild(n) { this.append(n); return n; }
    prepend(n) { n.remove(); n.parentNode = this; this.children.unshift(n); }
    insertBefore(n, ref) { n.remove(); n.parentNode = this; const i = this.children.indexOf(ref); if (i < 0) this.children.push(n); else this.children.splice(i, 0, n); return n; }
    before(n) { if (this.parentNode) this.parentNode.insertBefore(n, this); }
    insertAdjacentHTML() {}
    remove() { if (this.parentNode) { const a = this.parentNode.children; const i = a.indexOf(this); if (i >= 0) a.splice(i, 1); this.parentNode = null; } }
    get firstChild() { return this.children[0] || null; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); }
    dispatch(type, init = {}) {
      const event = { type, target: this, key: init.key, isComposing: false, defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; } };
      for (let n = this; n && !event.propagationStopped; n = n.parentNode) for (const fn of [...(n.listeners[type] || [])]) fn.call(n, event);
      return event;
    }
    click() { if (!this.disabled) this.dispatch('click'); }
    focus() {} showModal() { this.open = true; } close() { this.open = false; for (const fn of this.listeners.close || []) fn(); }
    closest(sel) { for (let n = this; n; n = n.parentNode) if (n.matches && n.matches(sel)) return n; return null; }
    matches(sel) { return sel.split(',').some(s => match(this, s.trim())); }
    querySelectorAll(sel) { const out = []; const walk = n => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } }; walk(this); return out; }
    // innerHTML 不解析：被测代码在 innerHTML 写出的子元素上取按钮/输入框时，给一个占位元素。
    querySelector(sel) { return this.querySelectorAll(sel)[0] || (this._html && /data-edn/.test(sel) ? new El('input') : null); }
    getBoundingClientRect() { return { width: 100, height: 34, top: 0, left: 0, right: 100, bottom: 34 }; }
    getClientRects() { return [1]; }
  }
  function match(el, sel) {
    const m = /^([a-z]*)((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/i.exec(sel);
    if (!m) return false;
    if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
    const classes = m[2].split('.').filter(Boolean);
    if (!classes.every(c => el.className.split(/\s+/).includes(c))) return false;
    for (const a of m[3].match(/\[[^\]]+\]/g) || []) {
      const [, k, v] = /^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/.exec(a) || [];
      if (!k) return false;
      const dk = k.startsWith('data-') ? k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : null;
      const val = dk ? el.dataset[dk] : el.attrs[k];
      if (val === undefined || (v !== undefined && String(val) !== v)) return false;
    }
    return true;
  }
  const doc = { createElement: tag => new El(tag), getElementById: id => { const el = byId.get(id); return el && el.isConnected ? el : null; },
    listeners: {}, addEventListener() {}, removeEventListener() {}, activeElement: null, readyState: 'complete' };
  doc.body = new El('body'); doc.head = new El('head');
  doc.querySelector = sel => doc.body.querySelector(sel);
  doc.querySelectorAll = sel => doc.body.querySelectorAll(sel);
  return doc;
}
const memStorage = () => { const m = new Map(); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), map: m }; };
const buttons = el => el.querySelectorAll('button');
const byText = (el, text) => buttons(el).find(b => b.textContent.trim() === text);

test('showHubAlert：已知问题的一键修复是主按钮，原因与建议在「查看技术详情」里，问问 Agent / 一键反馈是安静小按钮，不弹模态框', () => {
  const document = fakeDocument();
  globalThis.window = { __hubFeedback: { open() {} } };
  try {
    const { showHubAlert } = require('../renderer/ui-feedback');
    const message = '公司模型暂时用不了：CodeAgent 未收到签名初始化所需的测试输入，在生成签名日志前退出了。\n请点「重新启动模型通道」重试，仍未恢复时点「一键反馈」附带诊断。';
    showHubAlert(message, { area: 'company-proxy', document, detail: 'signer log tail' });
    const card = document.querySelector('.hub-notice');
    assert.ok(card, '右下角小提示');
    assert.equal(document.querySelector('dialog'), null, '没有模态框');
    assert.equal(card.dataset.hubErrArea, 'company-proxy', '报错上下文挂在卡片上，给全局委托取现象与原文');
    const fix = card.querySelector('[data-hub-err-act="known:proxy-restart"]');
    assert.ok(fix, '一键修复按钮');
    assert.ok(fix.className.includes('hub-button-primary'), '一键修复是主按钮');
    const feedback = card.querySelector('[data-hub-err-assist="feedback"]');
    assert.ok(feedback && feedback.className.includes('hub-button-quiet'), '一键反馈是安静小按钮');
    assert.ok(card.querySelector('[data-hub-err-assist="ask"]'), '问问 Agent');
    const details = card.querySelector('.hub-notice-details');
    assert.ok(details && details.querySelector('.hub-notice-hint'), '已知解法在详情里');
    assert.equal(details.querySelector('pre').hasAttribute('data-i18n-skip'), true, '原始报错不翻译');
    assert.equal(card.dataset.knownIssue ? 'yes' : 'no', 'yes');
  } finally { delete globalThis.window; }
});

test('showHubAlert：认不出对症动作的报错只给原因与求助按钮；普通提示不挂求助', () => {
  const document = fakeDocument();
  globalThis.window = { __hubFeedback: { open() {} } };
  try {
    const { showHubAlert } = require('../renderer/ui-feedback');
    showHubAlert('会话信息未保存：EPERM: operation not permitted', { document });
    const card = document.querySelector('.hub-notice');
    assert.equal(card.querySelector('[data-hub-err-act]'), null, '没有对症动作');
    assert.ok(card.querySelector('[data-hub-err-assist="feedback"]'), '仍可一键反馈');
    const d2 = fakeDocument();
    showHubAlert('已复制到剪贴板', { document: d2 });
    assert.equal(d2.querySelector('[data-hub-err-assist]'), null, '普通提示不挂求助按钮');
  } finally { delete globalThis.window; }
});

test('offerPasteRecovery：照原样粘贴后右下角提示；能定位时给「恢复中文并替换」，「不再检测」持久', async () => {
  const document = fakeDocument();
  const storage = memStorage();
  const { offerPasteRecovery, pasteDetectionEnabled } = require('../renderer/paste-text-encoding');
  let replaced = 0, copied = 0;
  const handle = offerPasteRecovery({ original: 'x', restored: '恢复后的中文' }, { document, storage, replace: () => { replaced++; }, copy: () => { copied++; } });
  const card = handle.element;
  assert.ok(byText(card, '恢复中文并替换输入框内容').className.includes('hub-button-primary'));
  assert.ok(byText(card, '复制恢复后的中文'));
  assert.match(card.textContent, /已按原样粘贴/);
  byText(card, '恢复中文并替换输入框内容').click();
  await new Promise(r => setImmediate(r));
  assert.equal(replaced, 1);
  assert.equal(card.isConnected, false, '点了就收起');
  // 只有复制（终端里）：复制是主按钮
  const h2 = offerPasteRecovery({ original: 'x', restored: 'y' }, { document, storage, copy: () => { copied++; } });
  assert.ok(byText(h2.element, '复制恢复后的中文').className.includes('hub-button-primary'));
  byText(h2.element, '不再检测').click();
  assert.equal(pasteDetectionEnabled(storage), false, '不再检测：持久记下');
  assert.equal(offerPasteRecovery({ original: 'x', restored: 'y' }, { document, storage }), null, '静音后不再出现');
  assert.equal(offerPasteRecovery(null, { document, storage }), null);
});

function bootEditionNotice() {
  const document = fakeDocument();
  const localStorage = memStorage();
  const feedback = require('../renderer/ui-feedback');
  const win = {};
  const context = {
    console, document, localStorage, window: win, setTimeout: () => 0, clearTimeout() {},
    require(k) {
      if (k === '../core/distribution') return { target: 'company' };
      if (k === 'electron') return { ipcRenderer: { invoke: () => Promise.resolve(null), on() {} } };
      if (k === './ui-feedback') return { ...feedback, showHubNotice: opts => feedback.showHubNotice({ ...opts, document, storage: localStorage }) };
      if (k === './groupchat-fork-ui.js') return { showForkToast() {} };
      throw new Error('unexpected require ' + k);
    },
  };
  const file = path.join(__dirname, '..', 'renderer', 'edition-notice.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  return { document, localStorage, api: win.__editionNotice };
}
const SNOOZE = 'hub:editionSwitchSnooze';

test('口令提示：只有点「以后再说」才记 3 天不提示', () => {
  const { localStorage, api } = bootEditionNotice();
  const card = api.showNotice(false).element;
  byText(card, '以后再说').click();
  assert.ok(Number(localStorage.getItem(SNOOZE)) > Date.now() + 2 * 24 * 3600 * 1000, '记了约 3 天');
});

test('口令提示：点「输入口令」打开口令框，不顺带记 3 天静默', async () => {
  const { document, localStorage, api } = bootEditionNotice();
  const card = api.showNotice(false).element;
  byText(card, '输入口令').click();
  await new Promise(r => setImmediate(r));
  assert.ok(document.body.querySelector('dialog.edn-dialog'), '打开了口令框');
  assert.equal(localStorage.getItem(SNOOZE), null);
});

test('口令提示：ESC 或 × 关掉只管这一次，不记静默', () => {
  const a = bootEditionNotice();
  const card = a.api.showNotice(true).element;
  card.dispatch('keydown', { key: 'Escape' });
  assert.equal(card.isConnected, false, 'ESC 关掉');
  assert.equal(a.localStorage.getItem(SNOOZE), null);
  const b = bootEditionNotice();
  const card2 = b.api.showNotice(false).element;
  card2.querySelector('.hub-notice-close').click();
  assert.equal(card2.isConnected, false, '× 关掉');
  assert.equal(b.localStorage.getItem(SNOOZE), null);
});

test('重发条：焦点在条内按 ESC 等同 ×（只收起这一条，不重发）', () => {
  const document = fakeDocument();
  const host = document.createElement('div'); document.body.append(host);
  let resent = 0;
  const strip = require('../renderer/composer-resend-strip').createResendStrip(document, host, { resend: () => { resent++; } });
  strip.show({ text: '第一条', reason: 'x' });
  strip.show({ text: '第二条', reason: 'x' });
  const el = host.querySelector('.composer-resend-strip');
  assert.equal(el.hidden, false);
  el.querySelector('.composer-resend-msg').dispatch('keydown', { key: 'Escape' });
  assert.match(el.querySelector('.composer-resend-msg').textContent, /消息没发出去/);
  el.dispatch('keydown', { key: 'Escape' });
  assert.equal(el.hidden, true, '两条都收起');
  assert.equal(resent, 0, 'ESC 不重发');
});

test('会话栏内存细条：焦点在条内按 ESC 等同 ×，再按一次收起「本次不再显示」那一行', () => {
  const document = fakeDocument();
  const list = document.createElement('div'); list.id = 'session-list';
  const side = document.createElement('div'); side.append(list); document.body.append(side);
  let pushed = null;
  const ipcRenderer = { on: (ch, fn) => { if (ch === 'memory-pressure:changed') pushed = fn; }, invoke: () => Promise.resolve(null) };
  const win = { localStorage: memStorage(), setTimeout, clearTimeout };
  require('../renderer/memory-pressure-bar').mountMemoryPressureBar({ document, window: win, ipcRenderer });
  pushed(null, { tight: true, usage: 0.92, freeBytes: 1.3 * 1024 ** 3, idleCount: 2, idleBytes: 1024 ** 3, busyCount: 0, liveCount: 2, lowOverheadOn: false });
  const el = document.getElementById('mp-bar-sidebar');
  assert.equal(el.hidden, false);
  el.dispatch('keydown', { key: 'Escape' });
  assert.match(el.innerHTML, /本次启动不再显示/, '先给一行「以后都不提示」的机会');
  el.dispatch('keydown', { key: 'Escape' });
  assert.equal(el.hidden, true, '再按 ESC 直接收起');
  pushed(null, { tight: true, usage: 0.95, freeBytes: 1024 ** 3, idleCount: 2, idleBytes: 1024 ** 3, busyCount: 0, liveCount: 2, lowOverheadOn: false });
  assert.equal(el.hidden, true, '本次启动内不再出');
  assert.equal(win.localStorage.getItem('hub:memoryPressureBar:muted'), null, 'ESC 不是持久静音');
});

test('「没确认收到」卡：焦点在卡内 ESC 等同 ×（只隐藏，不替你选）；用户原话不翻译', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'channel-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /el\.addEventListener\('keydown', event => \{\n\s+if \(event\.key !== 'Escape' \|\| event\.isComposing\) return;[\s\S]{0,160}close\.click\(\);/);
  assert.match(src, /quote\.setAttribute\('data-i18n-skip', ''\)/);
  const { createChannelStateStore, deriveChannelDecisions } = require('../renderer/channel-status');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', uncertainSends: [{ id: 'o1', text: '取消', why: 'not-started' }] });
  const card = deriveChannelDecisions(store.get('s'))[0];
  assert.equal(card.quote, '「取消」', '原话单独放，界面上标 data-i18n-skip，英文界面不会把「取消」译成 Cancel');
  assert.ok(!card.desc.includes('取消'));
});
