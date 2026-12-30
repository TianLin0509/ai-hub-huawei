'use strict';
// v5.6.423 回归单测（零外部依赖，在基线 770c41c1d 上必失败）：
//   1. 左侧栏「更多」新增「网页」入口（支持固定/取消固定、完整侧栏、6 大类及独立工作区页互斥）；
//   2. 非全屏态网页圆桌「版式」菜单顶部「并排对照」「清透阅读」点不动根因修复（原生层同步让位、
//      防 1 秒退避阻塞、防 morphChildren 重建吞点击、顶栏折行定位、no-drag 防标题栏拖拽劫持、退出全屏重算、停靠兜底强隐藏）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

// 最小零依赖 DOM，支持基础 selector、属性、事件冒泡、closest、dataset 与 classList。
function createMiniDom() {
  const matchSimple = (el, sel) => {
    const s = sel.trim();
    if (!s || el.nodeType !== 1) return false;
    if (s.includes(',')) return s.split(',').some(part => matchSimple(el, part));
    if (/\s+>\s+|\s+/.test(s)) {
      const tokens = s.replace(/\s*>\s*/g, ' > ').split(/\s+/);
      const last = tokens.pop();
      if (!matchSimple(el, last)) return false;
      let p = el.parentElement;
      for (let i = tokens.length - 1; i >= 0; i--) {
        if (tokens[i] === '>') {
          const parentSel = tokens[--i];
          if (!p || !matchSimple(p, parentSel)) return false;
          p = p.parentElement;
          continue;
        }
        while (p && !matchSimple(p, tokens[i])) p = p.parentElement;
        if (!p) return false;
        p = p.parentElement;
      }
      return true;
    }
    const tokens = s.match(/(:not\([^)]+\)|[#.][^\s#.[\]:]+|\[[^\]]+\]|^[a-zA-Z0-9_-]+)/g) || [];
    if (!tokens.length) return false;
    for (const tok of tokens) {
      if (tok.startsWith(':not(') && tok.endsWith(')')) {
        if (matchSimple(el, tok.slice(5, -1))) return false;
      } else if (tok.startsWith('#')) { if (el.id !== tok.slice(1)) return false; }
      else if (tok.startsWith('.')) { if (!el.classList.contains(tok.slice(1))) return false; }
      else if (tok.startsWith('[')) {
        const m = tok.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (!m) return false;
        const val = el.getAttribute(m[1]);
        if (val === null) return false;
        if (m[2] !== undefined && val !== m[2]) return false;
      } else {
        if (el.tagName !== tok.toUpperCase()) return false;
      }
    }
    return true;
  };

  class El {
    constructor(tag = 'div', ownerDocument = null) {
      this.nodeType = 1;
      this.nodeName = tag.toUpperCase();
      this.tagName = this.nodeName;
      this.ownerDocument = ownerDocument;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.listeners = new Map();
      this._text = '';
      this._html = '';
      this._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      this._rects = [];
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      const self = this;
      this.dataset = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          const attr = 'data-' + prop.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
          return self.attrs.has(attr) ? self.attrs.get(attr) : undefined;
        },
        set(_t, prop, value) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
          self.attrs.set(attr, String(value));
          return true;
        },
        deleteProperty(_t, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
          self.attrs.delete(attr);
          return true;
        },
        has(_t, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
          return self.attrs.has(attr);
        },
      });
      this.classList = {
        _set() { return new Set(String(self.attrs.get('class') || '').split(/\s+/).filter(Boolean)); },
        _save(set) { self.attrs.set('class', [...set].join(' ')); },
        contains(c) { return this._set().has(c); },
        add(...cs) { const s = this._set(); for (const c of cs) if (c) s.add(c); this._save(s); },
        remove(...cs) { const s = this._set(); for (const c of cs) s.delete(c); this._save(s); },
        toggle(c, force) { const s = this._set(); const on = force === undefined ? !s.has(c) : !!force; if (on) s.add(c); else s.delete(c); this._save(s); return on; },
        [Symbol.iterator]() { return this._set()[Symbol.iterator](); },
      };
    }
    get isConnected() { return this === this.ownerDocument?.documentElement || !!this.parentElement?.isConnected; }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v)); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v)); }
    get title() { return this.attrs.get('title') || ''; }
    set title(v) { this.attrs.set('title', String(v)); }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join('');
      return this._text;
    }
    set textContent(v) { this.children = []; this._text = String(v ?? ''); this._html = ''; }
    get innerHTML() { return this._html; }
    set innerHTML(html) {
      this._html = String(html ?? '');
      this.children = [];
      // 极简解析 button/div/section/span/h1/h2/p/strong/small 用于交互断言
      const stack = [this];
      const re = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
      let m;
      while ((m = re.exec(this._html))) {
        if (m[4]) {
          const txt = m[4].trim();
          if (txt && stack.length) stack.at(-1)._text += txt;
          continue;
        }
        const [, closing, tag, attrStr] = m;
        if (closing) {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const node = new El(tag, this.ownerDocument);
        for (const am of attrStr.matchAll(/([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g)) {
          node.attrs.set(am[1], am[2] ?? '');
          if (am[1] === 'hidden') node.hidden = true;
          if (am[1] === 'disabled') node.disabled = true;
        }
        stack.at(-1).append(node);
        if (!/\/\s*$/.test(attrStr) && !['input', 'hr', 'img', 'br'].includes(tag.toLowerCase())) stack.push(node);
      }
    }
    get attributes() { return [...this.attrs.entries()].map(([name, value]) => ({ name, value })); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'hidden') this.hidden = true; }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false; }
    hasAttribute(k) { return this.attrs.has(k); }
    toggleAttribute(k, force) {
      const on = force === undefined ? !this.attrs.has(k) : !!force;
      if (on) this.attrs.set(k, ''); else this.attrs.delete(k);
      return on;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.children.push(n);
      }
    }
    insertBefore(node, ref) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    cloneNode(deep = false) {
      const copy = new El(this.tagName.toLowerCase(), this.ownerDocument);
      for (const [k, v] of this.attrs) copy.attrs.set(k, v);
      copy.hidden = this.hidden;
      copy.disabled = this.disabled;
      copy._text = this._text;
      if (deep) for (const c of this.children) copy.append(c.cloneNode(true));
      return copy;
    }
    isEqualNode(other) {
      if (!other || this.tagName !== other.tagName) return false;
      if (this.attrs.size !== other.attrs.size) return false;
      for (const [k, v] of this.attrs) if (other.attrs.get(k) !== v) return false;
      if (this.children.length !== other.children.length) return false;
      if (!this.children.length && this._text !== other._text) return false;
      return this.children.every((c, i) => c.isEqualNode(other.children[i]));
    }
    matches(sel) { return matchSimple(this, sel); }
    closest(sel) {
      for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n;
      return null;
    }
    contains(node) {
      for (let n = node; n; n = n.parentElement) if (n === this) return true;
      return false;
    }
    all() { return this.children.flatMap(c => [c, ...c.all()]); }
    querySelector(sel) { return this.all().find(n => n.matches(sel)) || null; }
    querySelectorAll(sel) { return this.all().filter(n => n.matches(sel)); }
    getBoundingClientRect() { return this._rect; }
    getClientRects() { return this._rects; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    click() {
      let stopped = false;
      const ev = { target: this, stopPropagation() { stopped = true; }, preventDefault() {} };
      if (this.ownerDocument) {
        for (const item of [...(this.ownerDocument.listeners.get('click') || [])]) {
          if (item.capture && !stopped) item.fn(ev);
        }
      }
      for (let n = this; n && !stopped; n = n.parentElement) {
        for (const fn of [...(n.listeners.get('click') || [])]) fn(ev);
      }
      if (!stopped && this.ownerDocument) {
        for (const item of [...(this.ownerDocument.listeners.get('click') || [])]) {
          if (!item.capture && !stopped) item.fn(ev);
        }
      }
    }
  }

  const doc = {
    hidden: false,
    listeners: new Map(),
    createElement(tag) { return new El(tag, doc); },
    getElementById(id) { return doc.documentElement.querySelector('#' + id); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn, capture = false) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push({ fn, capture: !!capture });
    },
    removeEventListener(type, fn, capture = false) {
      const list = doc.listeners.get(type);
      if (!list) return;
      const cap = !!capture;
      const idx = list.findIndex(item => item.fn === fn && item.capture === cap);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const item of [...(doc.listeners.get(ev.type) || [])]) item.fn(ev);
    },
    elementFromPoint: () => null,
  };
  doc.documentElement = new El('html', doc);
  doc.head = new El('head', doc);
  doc.body = new El('body', doc);
  doc.documentElement.append(doc.head, doc.body);

  const store = new Map();
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    getComputedStyle: el => ({
      display: el.hidden || el.style.display === 'none' ? 'none' : 'flex',
      visibility: 'visible',
      position: el.matches('.wrt-menu, [role="menu"]') ? 'absolute' : 'static',
    }),
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: () => 0,
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } },
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
    ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
  };
  doc.defaultView = win;
  return { doc, win, store, El };
}

test('需求1：index.html、hw-shell.css、page-shell.css 与 rail-categories 接入「网页」入口且不破坏默认精简侧栏与年度徽章', () => {
  const html = read('renderer/index.html');
  assert.match(html, /id="btn-web-workspace"[\s\S]{0,400}<span class="btn-label">网页<\/span>/);
  assert.match(html, /styles\/web-workspace-page\.css/);

  const hwCss = read('renderer/styles/hw-shell.css');
  assert.match(hwCss, /--shell-ico-web:\s*url\("data:image\/svg\+xml,/);
  assert.match(hwCss, /#btn-web-workspace\s*\{\s*--ico:\s*var\(--shell-ico-web\)/);

  const pageShellCss = read('renderer/styles/page-shell.css');
  assert.match(pageShellCss, /#web-workspace-page/);

  const { DEFAULT_PINS } = require('../renderer/rail-mode');
  assert.ok(!DEFAULT_PINS.includes('btn-web-workspace'), '精简侧栏默认不自动固定网页，保持默认图标数不变');

  const { CATS } = require('../renderer/rail-categories');
  assert.equal(CATS.filter(c => !c.seasonal).length, 6, '保持 6 大类数量不变');
  const ability = CATS.find(c => c.id === 'ability');
  assert.ok(ability.items.includes('btn-web-workspace'), '6 大类模式中「网页」归入能力大类');
  const badges = CATS.find(c => c.id === 'annual-badges');
  assert.deepEqual(badges.items, ['btn-annual-badges'], '年度徽章限定入口定位不受影响');
});

test('需求1：精简侧栏「更多」包含「网页」且支持固定/取消固定到侧栏，点击进入网页页签', async () => {
  const { doc, win, store } = createMiniDom();
  const app = doc.createElement('div'); app.id = 'app-container';
  const rail = doc.createElement('nav'); rail.id = 'scene-rail';
  const nav = doc.createElement('div'); nav.className = 'rail-navigation';
  const mkNav = (id, label) => {
    const b = doc.createElement('button'); b.id = id; b.className = 'btn-shell-nav';
    const ic = doc.createElement('span'); ic.className = 'btn-icon';
    const lb = doc.createElement('span'); lb.className = 'btn-label'; lb.textContent = label;
    b.append(ic, lb);
    return b;
  };
  const btnHome = mkNav('btn-home', '主页');
  const btnBadges = mkNav('btn-annual-badges', '年度徽章');
  const btnAssist = mkNav('btn-company-assistant', '助理');
  const btnWeb = mkNav('btn-web-workspace', '网页');
  nav.append(btnHome, btnBadges, btnAssist, btnWeb);
  rail.append(nav); app.append(rail); doc.body.append(app);

  const layoutUi = require('../renderer/hub-layout');
  const hidden = layoutUi.hiddenEntries(doc, 'full', { compact: true }).map(e => e.id);
  assert.ok(hidden.includes('btn-web-workspace'), '精简侧栏默认把「网页」收进「更多」');
  assert.ok(!hidden.includes('btn-annual-badges'), '年度徽章保持独立可见，不进「更多」');

  let webClicks = 0;
  btnWeb.addEventListener('click', () => { webClicks += 1; });

  layoutUi.mount({
    document: doc,
    window: win,
    distribution: { target: 'company' },
    ipcRenderer: { on() {}, invoke: async () => null },
    isOldUser: async () => false,
    notice() {},
  });
  await new Promise(r => setImmediate(r));

  const moreBtn = doc.getElementById('btn-hub-more');
  assert.ok(moreBtn, '生成「更多」按钮');
  moreBtn.click();

  const pop = doc.querySelector('.hub-more-pop');
  assert.ok(pop, '弹出「更多」菜单');
  const webEntry = pop.querySelector('.hub-more-item[data-entry-id="btn-web-workspace"]');
  const pinBtn = pop.querySelector('.hub-rail-pin[data-pin="btn-web-workspace"]');
  assert.ok(webEntry, '「更多」菜单列出「网页」入口');
  assert.ok(pinBtn, '「网页」入口带有固定/取消固定按钮');
  assert.equal(pinBtn.getAttribute('aria-checked'), 'false');

  // 固定到左侧栏
  pinBtn.click();
  assert.equal(pinBtn.getAttribute('aria-checked'), 'true');
  assert.equal(btnWeb.hasAttribute('data-hub-pinned'), true);
  assert.ok(JSON.parse(store.get('hub.compactRail.v1')).pins.includes('btn-web-workspace'));

  // 取消固定
  pinBtn.click();
  assert.equal(pinBtn.getAttribute('aria-checked'), 'false');
  assert.equal(btnWeb.hasAttribute('data-hub-pinned'), false);

  // 点击「更多」里的「网页」进入网页工作区
  webEntry.click();
  assert.equal(webClicks, 1);
});

test('需求1：网页工作区页打开/关闭、直达圆桌与常用网站、互斥切换与冷白外壳高亮', () => {
  const { doc, win } = createMiniDom();
  const app = doc.createElement('div'); app.id = 'app-container';
  const rail = doc.createElement('nav'); rail.id = 'scene-rail';
  const nav = doc.createElement('div'); nav.className = 'rail-navigation';
  const btnHome = doc.createElement('button'); btnHome.id = 'btn-home'; btnHome.className = 'btn-shell-nav';
  const btnWeb = doc.createElement('button'); btnWeb.id = 'btn-web-workspace'; btnWeb.className = 'btn-shell-nav';
  nav.append(btnHome, btnWeb); rail.append(nav); app.append(rail); doc.body.append(app);

  // 用自定义可触发 MutationObserver 测试 coldwhite-shell 高亮同步（兼容多观察者同监听 doc.body）
  const bodyObsCbs = [];
  win.MutationObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(target) { if (target === doc.body) bodyObsCbs.push(this.cb); }
    disconnect() {}
  };
  const triggerBodyObs = () => { for (const cb of bodyObsCbs) cb(); };
  const { installColdwhiteShell } = require('../renderer/coldwhite-shell');
  installColdwhiteShell(doc);

  const calls = [];
  win.LaunchF3Web = { select: site => calls.push(['select', site]) };
  const webUi = {
    state: () => ({
      sites: [
        { key: 'deepseek', name: 'DeepSeek', logo: 'deepseek' },
        { key: 'chatgpt', name: 'ChatGPT', logo: 'codex' },
      ],
      items: [{ id: 'w1', site: 'deepseek', siteName: 'DeepSeek', title: '独立会话', status: 'ready' }],
    }),
    open: async (id, opts) => calls.push(['webOpen', id, opts]),
    launchApi: { subscribe: () => () => {} },
  };
  const roundtableUi = {
    state: () => ({
      tables: [{ id: 't1', title: '测试圆桌', busy: false, members: ['m1', 'm2'], memberInfo: [{ id: 'm1', name: 'DeepSeek', logo: 'deepseek' }] }],
    }),
    open: async opts => calls.push(['rtOpen', opts]),
    subscribe: () => () => {},
  };
  const launchCenter = { open: tab => calls.push(['launch', tab]) };

  const { createWebWorkspacePage } = require('../renderer/web-workspace-page');
  const page = createWebWorkspacePage({
    document: doc,
    window: win,
    webUi,
    roundtableUi,
    launchCenter,
    closeOtherPanels: () => calls.push(['closeOthers']),
    onShow: () => calls.push(['onShow']),
    onClose: () => calls.push(['onClose']),
  });

  page.open();
  assert.equal(page.isOpen(), true);
  assert.equal(doc.body.classList.contains('web-workspace-page-open'), true);
  assert.deepEqual(calls.slice(0, 2), [['closeOthers'], ['onShow']]);
  assert.ok(page.element.querySelector('[data-wwp-table="t1"]'), '展示进行中的网页圆桌');
  assert.ok(page.element.querySelector('[data-wwp-web="w1"]'), '展示进行中的独立网页');
  assert.ok(page.element.querySelector('[data-wwp-site="deepseek"]'), '展示常用 AI 官网卡片');

  triggerBodyObs();
  assert.equal(btnWeb.classList.contains('cw-current'), true, '打开网页工作区时左侧栏「网页」高亮');
  assert.equal(btnHome.classList.contains('cw-current'), false);

  // 点击常用网站 -> 打开启动中心并预选对应网站
  page.element.querySelector('[data-wwp-site="chatgpt"]').click();
  assert.deepEqual(calls.slice(-2), [['launch', 'web'], ['select', 'chatgpt']]);

  // 点击已有圆桌 -> 关闭工作区页并打开该圆桌
  page.element.querySelector('[data-wwp-table="t1"]').click();
  assert.equal(page.isOpen(), false);
  assert.equal(doc.body.classList.contains('web-workspace-page-open'), false);
  assert.deepEqual(calls.at(-1), ['rtOpen', { tableId: 't1' }]);

  // 网页圆桌打开态下，左栏高亮仍落在「网页」
  doc.body.classList.add('web-roundtable-open');
  triggerBodyObs();
  assert.equal(btnWeb.classList.contains('cw-current'), true);

  // 切回主页互斥清除后恢复高亮主页
  doc.body.classList.remove('web-roundtable-open');
  triggerBodyObs();
  assert.equal(btnHome.classList.contains('cw-current'), true);
  assert.equal(btnWeb.classList.contains('cw-current'), false);

  // 核对 renderer.js 全量互斥接线
  const rendererSrc = read('renderer/renderer.js');
  assert.match(rendererSrc, /window\.__webWorkspaceHide = \(\) => webWorkspacePage\?\.close\(\)/);
  assert.match(rendererSrc, /document\.getElementById\('btn-web-workspace'\)\?\.addEventListener\('click'/);
  assert.match(rendererSrc, /\['web-workspace-page', 'AI 网页'\]/);
  page.dispose();
});

test('需求2：web-roundtable-native.syncNow 同步让位原生层且不被 1 秒错误退避阻塞，关闭菜单立即恢复', async () => {
  const { doc, win } = createMiniDom();
  const root = doc.createElement('div');
  root._rects = [{ width: 900, height: 600 }];
  const box = doc.createElement('div');
  box.className = 'wrt-native';
  box.dataset.wrtNative = 'w1';
  box.dataset.wrtScale = '80';
  box.offsetWidth = 400;
  box.offsetHeight = 400;
  box._rect = { left: 100, top: 100, right: 500, bottom: 500, width: 400, height: 400 };
  root.append(box);
  doc.body.append(root);
  doc.elementFromPoint = () => box;

  const rafQueue = [];
  win.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
  win.cancelAnimationFrame = () => {};

  const ipcCalls = [];
  let failNextLayout = false;
  const { createNativePages } = require('../renderer/web-roundtable-native');
  const native = createNativePages({
    window: win,
    document: doc,
    root,
    slot: 'primary',
    currentTable: () => ({ id: 't1' }),
    report: () => {},
    call: async (ch, payload) => {
      ipcCalls.push({ ch, payload });
      if (ch === 'web-sessions:layout' && failNextLayout) {
        failNextLayout = false;
        throw new Error('transient dock error');
      }
      return { ok: true, shots: [] };
    },
  });

  native.start();
  try {
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(ipcCalls.at(-1).ch, 'web-sessions:layout');
    assert.equal(ipcCalls.at(-1).payload.covered, false);

    // 打开「版式」菜单，并制造一次 covered:true 的瞬态失败写入 1 秒 retryAt
    const menu = doc.createElement('div');
    menu.className = 'wrt-menu wrt-view-menu';
    menu.setAttribute('role', 'menu');
    menu._rects = [{ width: 290, height: 156 }];
    root.append(menu);
    failNextLayout = true;

    assert.equal(typeof native.syncNow, 'function');
    native.syncNow();
    assert.equal(rafQueue.length, 0, 'syncNow 必须同步执行，不等下一帧 rAF');
    assert.equal(ipcCalls.at(-1).ch, 'web-sessions:layout');
    assert.equal(ipcCalls.at(-1).payload.covered, true);
    await new Promise(r => setImmediate(r));

    // 1 秒退避期内再次 syncNow：菜单让位不得被 retryAt 吞掉
    const beforeRetry = ipcCalls.length;
    native.syncNow();
    assert.ok(ipcCalls.length > beforeRetry, '菜单打开让位不得被 1 秒错误退避阻塞');
    assert.equal(ipcCalls.at(-1).payload.covered, true);

    // 关闭菜单并 syncNow：立即恢复原生层 covered:false
    menu.remove();
    native.syncNow();
    assert.equal(ipcCalls.at(-1).ch, 'web-sessions:layout');
    assert.equal(ipcCalls.at(-1).payload.covered, false);
  } finally {
    native.stop();
  }
});

test('需求2：非全屏「版式」菜单 morphChildren 节点稳定不销毁、折行不压顶栏、4 版式可点、退出全屏重算位置与 CSS/dock 防护', () => {
  const uiSrc = read('renderer/web-roundtable-ui.js');
  const cssSrc = read('renderer/styles/web-sessions.css');
  const dockSrc = read('main/web-dock.js');

  // 1) 真实执行 web-roundtable-ui 的 nodeKey + morphChildren，验证后台轮询刷新顶栏（兄弟节点变化）时不销毁 .wrt-view-menu 与顶部两项按钮！
  const cut = (from, to) => {
    const i = uiSrc.indexOf(from), j = uiSrc.indexOf(to, i);
    assert.ok(i > 0 && j > i, `未找到代码段 ${from}`);
    return uiSrc.slice(i, j);
  };
  const morphCode = cut('function nodeKey(n)', 'function syncFields(el)');
  const { nodeKey, morphChildren } = new Function(`${morphCode}\nreturn { nodeKey, morphChildren };`)();

  const { doc } = createMiniDom();
  const bar = doc.createElement('header');
  bar.innerHTML = `<strong class="wrt-caption">测试圆桌</strong><button data-wrt="toggle-view">版式</button>`
    + `<div class="wrt-menu wrt-view-menu" data-wrt-menu="view" role="menu">`
    + `<button data-wrt-view="side">并排对照</button>`
    + `<button data-wrt-view="read">清透阅读</button>`
    + `<button data-wrt-view="list">左名册右正文</button>`
    + `<button data-wrt-view="chat">群聊</button></div>`;
  const menuBefore = bar.querySelector('.wrt-view-menu');
  const sideBefore = bar.querySelector('[data-wrt-view="side"]');
  const readBefore = bar.querySelector('[data-wrt-view="read"]');
  assert.equal(nodeKey(menuBefore), 'DIV|data-wrt-menu=view');

  // 模拟后台刷新导致菜单前面多出一个新的状态/缩放兄弟节点
  const nextBox = doc.createElement('div');
  nextBox.innerHTML = `<strong class="wrt-caption">测试圆桌</strong><span class="wrt-handoff-err">状态变化</span><button data-wrt="toggle-view">版式</button>`
    + `<div class="wrt-menu wrt-view-menu" data-wrt-menu="view" role="menu">`
    + `<button data-wrt-view="side">并排对照</button>`
    + `<button data-wrt-view="read">清透阅读</button>`
    + `<button data-wrt-view="list">左名册右正文</button>`
    + `<button data-wrt-view="chat">群聊</button></div>`;
  morphChildren(bar, nextBox);
  assert.equal(bar.querySelector('.wrt-view-menu'), menuBefore, '后台刷新不得销毁打开中的版式菜单节点');
  assert.equal(bar.querySelector('[data-wrt-view="side"]'), sideBefore, '「并排对照」按钮节点保持原对象，不吞点击');
  assert.equal(bar.querySelector('[data-wrt-view="read"]'), readBefore, '「清透阅读」按钮节点保持原对象，不吞点击');

  // 2) 真实执行 positionBarMenu，验证非全屏窄窗顶栏折成两行（高 90px）时菜单落在整条顶栏下方且水平夹紧在面板内
  const posCode = cut('    function positionBarMenu() {', '    function paint() {');
  const surface = doc.createElement('div');
  surface._rect = { left: 304, top: 52, right: 1124, bottom: 792, width: 820, height: 740 };
  bar._rect = { left: 304, top: 52, right: 1124, bottom: 142, width: 820, height: 90 };
  const toggleBtn = bar.querySelector('[data-wrt="toggle-view"]');
  toggleBtn._rect = { left: 930, top: 59, right: 998, bottom: 91, width: 68, height: 32 };
  menuBefore.offsetWidth = 290;
  new Function('menuOpen', 'barEl', 'root', `${posCode}\npositionBarMenu();`)('view', bar, surface);
  assert.equal(menuBefore.style.top, '94px', '顶栏折成两行 90px 时，菜单落在 94px，绝不压住第二行或顶栏');
  assert.equal(menuBefore.style.right, '126px', '菜单右缘对齐版式按钮并留在面板内');
  assert.equal(menuBefore.style.left, 'auto');

  // 3) 静态契约：菜单带 data-wrt-menu、toggle-view 单次 paint 无闪烁、syncOverlayNow 同步调 native.syncNow、退出全屏安全判空与重算 place()、fallback 识别 #session-sidebar 与 #scene-rail 右缘下限
  assert.match(uiSrc, /<div class="wrt-menu wrt-view-menu" data-wrt-menu="view" role="menu"/);
  assert.match(uiSrc, /if \(act === 'toggle-view'\) \{ menuOpen = hadMenu === 'view' \? '' : 'view'; modeMenu = false; paint\(\); return; \}/);
  assert.match(uiSrc, /if \(!host\.hidden && view !== 'chat' && \(hasMenuOverlay \|\| hadOverlay\)\) native\.syncNow\(\);/);
  assert.match(uiSrc, /if \(!on && !disposed && !host\.hidden && typeof onExitFullscreen === 'function'\) onExitFullscreen\(\);/);
  assert.match(uiSrc, /onExitFullscreen:\s*\(\) => place\(\)/);
  assert.match(uiSrc, /document\.getElementById\('session-sidebar'\) \|\| document\.getElementById\('sidebar'\)/);
  assert.match(uiSrc, /Math\.max\(side\?\.getBoundingClientRect\(\)\.right \|\| 0, rail\?\.getBoundingClientRect\(\)\.right \|\| 0\)/);

  // 4) CSS 契约：非全屏面板/顶栏/菜单全部声明 no-drag，面板 z-index 抬升到 115，菜单默认 top: calc(100% + 4px)，清爽视图代理层 z-index 抬至 900
  assert.match(cssSrc, /\.web-roundtable-panel\s*\{[^}]*z-index:\s*115;[^}]*-webkit-app-region:\s*no-drag;/);
  assert.match(cssSrc, /\.wrt-menu\s*\{[^}]*z-index:\s*30;[^}]*-webkit-app-region:\s*no-drag;/);
  assert.match(cssSrc, /\.wrt-menu > \*\s*\{\s*-webkit-app-region:\s*no-drag;\s*\}/);
  assert.match(cssSrc, /\.wrt-bar > \.wrt-menu\s*\{\s*right:\s*12px;\s*top:\s*calc\(100% \+ 4px\);\s*\}/);
  assert.match(cssSrc, /\.wrt-bar\s*\{[^}]*z-index:\s*20;[^}]*-webkit-app-region:\s*no-drag;/);
  const cleanPaperCss = read('renderer/styles/clean-paper.css');
  assert.match(cleanPaperCss, /body\.cp-footer-peek #app-container #hub-system-footer\s*\{[^}]*z-index:\s*900 !important;/);
  assert.match(cleanPaperCss, /body\.cp-rail-proxy #app-container #scene-rail\s*\{[^}]*z-index:\s*900 !important;/);

  // 5) main/web-dock.js 与 main/web-sessions.js：park() 支持透传 keepOffscreen 且兜底走 hide(id, { keepOffscreen, force: true })
  assert.match(dockSrc, /function park\(id, \{ keepOffscreen = false \} = \{\}\)[\s\S]{0,220}return hide\(id, \{ keepOffscreen, force: true \}\);/);
  assert.match(dockSrc, /function hide\(id, \{ keepOffscreen = false, force = false \} = \{\}\)/);
  const webSessionsSrc = read('main/web-sessions.js');
  assert.match(webSessionsSrc, /dockApi\(\)\.park\?\.\(item\.id, \{ keepOffscreen: automated\.has\(item\.id\) \}\);/);
  assert.match(webSessionsSrc, /dockApi\(\)\.park\(otherId, \{ keepOffscreen: automated\.has\(otherId\) \}\);/);
});

test('需求1（P1-1）：从「网页」切往助理 / PPT / WeLink / 投研自动收起且高亮切到目标页，不误关「更多」/固定开关，dispose 正确解绑', () => {
  const { doc, win } = createMiniDom();
  const app = doc.createElement('div'); app.id = 'app-container';
  const rail = doc.createElement('nav'); rail.id = 'scene-rail';
  const nav = doc.createElement('div'); nav.className = 'rail-navigation';
  const mkBtn = (id, cls = 'btn-shell-nav') => {
    const b = doc.createElement('button');
    if (id) b.id = id;
    b.className = cls;
    return b;
  };
  const btnHome = mkBtn('btn-home');
  const btnWeb = mkBtn('btn-web-workspace');
  const btnAssist = mkBtn('btn-company-assistant');
  const btnPpt = mkBtn('btn-company-ppt');
  const btnWelink = mkBtn('btn-welink-blackboard');
  const btnResearch = mkBtn('btn-research');
  const btnMore = mkBtn('btn-hub-more');
  const btnPin = mkBtn('', 'hub-rail-pin');
  const btnCat = mkBtn('', 'rail-cat');
  const btnOptions = mkBtn('btn-options');
  const btnTheme = mkBtn('btn-theme');
  const btnRailPin = mkBtn('rail-pin');
  const btnGroup = mkBtn('btn-group-more');
  btnGroup.dataset.railGroupTrigger = '1';
  const optionsMenu = doc.createElement('div'); optionsMenu.id = 'options-menu';
  const optChild = mkBtn('opt-inner', 'opt-btn');
  optionsMenu.append(optChild);
  nav.append(btnHome, btnWeb, btnAssist, btnPpt, btnWelink, btnResearch, btnMore, btnPin, btnCat, btnOptions, btnTheme, btnRailPin, btnGroup, optionsMenu);
  rail.append(nav); app.append(rail);

  const researchPanel = doc.createElement('section');
  researchPanel.id = 'xresearch-panel';
  researchPanel.hidden = true;
  doc.body.append(app, researchPanel);

  // 可控 MutationObserver：记录全部观察者并支持按目标触发
  const observers = [];
  win.MutationObserver = class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.disconnected = false;
      this.targets.add(target);
    }
    disconnect() {
      this.targets.clear();
      this.disconnected = true;
    }
  };
  const notifyTarget = target => {
    for (const obs of observers) {
      if (!obs.disconnected && obs.targets.has(target)) obs.cb([{ target }]);
    }
  };

  const { installColdwhiteShell } = require('../renderer/coldwhite-shell');
  installColdwhiteShell(doc);

  const webUi = {
    state: () => ({ sites: [{ key: 'deepseek', name: 'DeepSeek', logo: 'deepseek' }], items: [] }),
    open: async () => {},
    launchApi: { subscribe: () => () => {} },
  };
  const { createWebWorkspacePage } = require('../renderer/web-workspace-page');
  const page = createWebWorkspacePage({ document: doc, window: win, webUi });

  const openWebAndAssert = () => {
    doc.body.classList.remove('company-assistant-page-open', 'company-ppt-page-open', 'welink-blackboard-page-open');
    researchPanel.hidden = true;
    page.open();
    notifyTarget(doc.body);
    assert.equal(page.isOpen(), true);
    assert.equal(btnWeb.classList.contains('cw-current'), true);
  };

  // 1) 点排除控件（「更多」、固定开关、6 大类按钮、设置/主题/侧栏固定/分组触发器、#options-menu 内部按钮）不误关「网页」
  openWebAndAssert();
  for (const el of [btnWeb, btnMore, btnPin, btnCat, btnOptions, btnTheme, btnRailPin, btnGroup, optChild]) {
    el.click();
    assert.equal(page.isOpen(), true, `点击排除元素 ${el.id || el.className} 不应误关网页工作区`);
  }

  // 2) 从「网页」切往「助理」（模拟侧栏按钮点击，点击本身先由捕获守卫收起网页工作区，随后助理页挂 body class）
  btnAssist.addEventListener('click', () => { doc.body.classList.add('company-assistant-page-open'); });
  btnAssist.click();
  assert.equal(page.isOpen(), false, '切往助理后 #web-workspace-page 应自动收起');
  assert.equal(doc.body.classList.contains('web-workspace-page-open'), false);
  notifyTarget(doc.body);
  assert.equal(btnAssist.classList.contains('cw-current'), true, '切往助理后左栏高亮切到助理');
  assert.equal(btnWeb.classList.contains('cw-current'), false);

  // 3) 从「网页」切往「PPT」（通过 body class 变化触发 MutationObserver 自动收起，覆盖快捷键/命令入口）
  openWebAndAssert();
  doc.body.classList.add('company-ppt-page-open');
  notifyTarget(doc.body);
  assert.equal(page.isOpen(), false, '切往 PPT 时 body class 守卫应自动收起网页工作区');
  assert.equal(doc.body.classList.contains('web-workspace-page-open'), false);
  notifyTarget(doc.body);
  assert.equal(btnPpt.classList.contains('cw-current'), true, '切往 PPT 后左栏高亮切到 PPT');
  assert.equal(btnWeb.classList.contains('cw-current'), false);

  // 4) 从「网页」切往「WeLink」（点击侧栏按钮收起网页工作区，随后挂 welink-blackboard-page-open）
  openWebAndAssert();
  btnWelink.addEventListener('click', () => { doc.body.classList.add('welink-blackboard-page-open'); });
  btnWelink.click();
  assert.equal(page.isOpen(), false, '切往 WeLink 后网页工作区应自动收起');
  assert.equal(doc.body.classList.contains('web-workspace-page-open'), false);
  notifyTarget(doc.body);
  assert.equal(btnWelink.classList.contains('cw-current'), true, '切往 WeLink 后左栏高亮切到 WeLink');
  assert.equal(btnWeb.classList.contains('cw-current'), false);

  // 5) 从「网页」切往「投研」（非 body class 面板 #xresearch-panel 由 hidden 变为可见，panelWatch 触发自动收起）
  openWebAndAssert();
  researchPanel.hidden = false;
  notifyTarget(researchPanel);
  assert.equal(page.isOpen(), false, '投研面板变为可见时 panelWatch 应自动收起网页工作区');
  assert.equal(doc.body.classList.contains('web-workspace-page-open'), false);
  notifyTarget(doc.body);
  assert.equal(btnResearch.classList.contains('cw-current'), true, '切往投研后左栏高亮切到投研');
  assert.equal(btnWeb.classList.contains('cw-current'), false);

  // 6) 核对跨页同步补全：community-page / welink-blackboard-page / qingzhou-page（存在时）/ renderer.getReadingSurface()
  assert.match(read('renderer/community-page.js'), /__webWorkspaceHide/);
  assert.match(read('renderer/welink-blackboard-page.js'), /__webWorkspaceHide/);
  if (fs.existsSync(path.join(ROOT, 'renderer/qingzhou-page.js'))) {
    assert.match(read('renderer/qingzhou-page.js'), /'web-workspace-page'/);
  }
  const rendererSrc = read('renderer/renderer.js');
  const readingFn = rendererSrc.slice(rendererSrc.indexOf('function getReadingSurface()'), rendererSrc.indexOf('function getReadingIdentity()'));
  assert.match(readingFn, /'web-workspace-page'/);

  // 7) dispose() 正确解绑 document 捕获 click 与两个 MutationObserver
  const clickListenersBeforeDispose = (doc.listeners.get('click') || []).filter(item => item.capture).length;
  assert.ok(clickListenersBeforeDispose >= 1, '挂载时已注册 document 捕获点击守卫');
  page.dispose();
  const clickListenersAfterDispose = (doc.listeners.get('click') || []).filter(item => item.capture).length;
  assert.equal(clickListenersAfterDispose, clickListenersBeforeDispose - 1, 'dispose 后应解绑 document 捕获点击守卫');
  const workspaceObs = observers.slice(-2);
  assert.ok(workspaceObs.every(o => o.disconnected), 'dispose 后应断开 body 与主区面板 MutationObserver');
});

test('Opus5.5 中危3回归：6大类模式下处于网页会话/圆桌时，点击「能力 → 网页」或「能力」大类应真正点击 btn-web-workspace 回到网页工作区', () => {
  const { doc, win, store } = createMiniDom();
  const { RAIL_MODE_KEY } = require('../renderer/rail-mode');
  const { installRailCategories, KEY } = require('../renderer/rail-categories');
  store.set(RAIL_MODE_KEY, JSON.stringify({ mode: 'groups', told: true }));
  store.set(KEY, JSON.stringify({ classic: false, last: { ability: 'btn-web-workspace' }, order: [], told: true }));

  let now = 10_000;
  win.Date = { now: () => now };
  win.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
  win.requestAnimationFrame = cb => { cb(); return 1; };
  win.MutationObserver = class { observe() {} disconnect() {} };
  const addBefore = node => {
    if (typeof node.before !== 'function') {
      node.before = (...nodes) => {
        const p = node.parentElement;
        if (!p) return;
        const idx = p.children.indexOf(node);
        for (const n of nodes) {
          n.parentElement = p;
          p.children.splice(idx < 0 ? p.children.length : idx, 0, n);
        }
      };
    }
    if (typeof node.insertBefore !== 'function') {
      node.insertBefore = (n, ref) => {
        if (n.parentElement) {
          const old = n.parentElement.children.indexOf(n);
          if (old >= 0) n.parentElement.children.splice(old, 1);
        }
        n.parentElement = node;
        const idx = ref ? node.children.indexOf(ref) : -1;
        if (idx >= 0) node.children.splice(idx, 0, n);
        else node.children.push(n);
        return n;
      };
    }
    if (!('firstChild' in node)) Object.defineProperty(node, 'firstChild', { get() { return this.children[0] || null; }, configurable: true });
    if (typeof node.toggleAttribute !== 'function') {
      node.toggleAttribute = (k, force) => {
        const has = node.hasAttribute(k);
        const want = force === undefined ? !has : !!force;
        if (want) node.setAttribute(k, ''); else node.removeAttribute(k);
        return want;
      };
    }
  };
  addBefore(doc.documentElement);
  addBefore(doc.body);
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = tag => { const n = origCreate(tag); addBefore(n); return n; };

  const rail = doc.createElement('nav'); rail.id = 'scene-rail';
  const list = doc.createElement('div'); list.className = 'rail-navigation';
  const btnHome = doc.createElement('button'); btnHome.id = 'btn-home'; btnHome.className = 'btn-shell-nav';
  const btnWeb = doc.createElement('button'); btnWeb.id = 'btn-web-workspace'; btnWeb.className = 'btn-shell-nav';
  btnWeb.setAttribute('aria-label', '网页');
  const btnSkill = doc.createElement('button'); btnSkill.id = 'btn-skill-plaza'; btnSkill.className = 'btn-shell-nav';
  btnSkill.setAttribute('aria-label', '技能');
  list.append(btnHome, btnWeb, btnSkill);
  rail.append(list);

  const bar = doc.createElement('div'); bar.id = 'app-toolbar';
  const crumb = doc.createElement('div'); crumb.id = 'toolbar-crumb';
  bar.append(crumb);
  doc.body.append(rail, bar);

  let webClicks = 0;
  btnWeb.addEventListener('click', () => { webClicks += 1; });

  const api = installRailCategories(doc, { target: 'company' });
  assert.ok(api, '6大类模式安装成功');

  // 模拟用户在网页圆桌/AI 网页会话中：按钮高亮 cw-current、nav-current=btn-web-workspace，但 body 只有 web-session-open 没有 web-workspace-page-open
  doc.body.classList.add('web-session-open');
  btnWeb.classList.add('cw-current');
  doc.dispatchEvent(new win.CustomEvent('hub:nav-current', { detail: 'btn-web-workspace' }));
  now += 2000;

  const tabsBox = bar.children.find(n => n.id === 'cat-tabs');
  const navBox = rail.children.find(n => n.id === 'rail-cats');
  const webTab = tabsBox.children.find(n => n.dataset.key === 'btn-web-workspace');
  const abilityCat = navBox.children.find(n => n.dataset.key === 'ability');
  assert.ok(webTab, '6大类顶栏页签应渲染「网页」');
  assert.ok(abilityCat, '6大类侧栏应渲染「能力」大类');
  webTab.click();
  assert.equal(webClicks, 1, '处于 web-session-open 时点击「网页」页签应触发 btn-web-workspace.click() 回到工作区');

  // 切到 web-roundtable-open 时点击「能力」大类同样应能点回网页工作区
  doc.body.classList.remove('web-session-open');
  doc.body.classList.add('web-roundtable-open');
  now += 2000;
  abilityCat.click();
  assert.equal(webClicks, 2, '处于 web-roundtable-open 时点击「能力」大类同样应触发 btn-web-workspace.click()');

  // 已打开网页工作区页（web-workspace-page-open）时再点不再重复点击（避免误关）
  doc.body.classList.remove('web-roundtable-open');
  doc.body.classList.add('web-workspace-page-open');
  now += 2000;
  webTab.click();
  abilityCat.click();
  assert.equal(webClicks, 2, '已处于 web-workspace-page-open 时再点「网页」页签或「能力」大类不应重复触发关闭');
});
