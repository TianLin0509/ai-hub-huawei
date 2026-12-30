'use strict';
// 启动中心的无界面挂载：最小 DOM + ipcRenderer 替身，直接运行真实的 renderer/workspace-controller.js。
// 按钮、下拉、模型卡都能点，单测可以按用户的顺序操作。不联网、不读凭据。

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');

function createSelectorMatcher(el) {
  return function matches(sel) {
    if (!sel || el.nodeType !== 1) return false;
    return sel.split(',').some(raw => {
      const s = raw.trim();
      if (!s) return false;
      if (s === ':hover' || s === ':active') return false;
      // 支持 tag / #id / .class / [attr="val"] / [attr] 组合
      let rest = s;
      const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
      if (idMatch && el.id !== idMatch[1]) return false;
      rest = rest.replace(/#[A-Za-z0-9_-]+/g, '');
      const attrRe = /\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g;
      let am;
      while ((am = attrRe.exec(rest)) !== null) {
        const attrName = am[1];
        const actual = attrName.startsWith('data-')
          ? el.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] ?? el.getAttribute(attrName)
          : el.getAttribute(attrName);
        if (am[2] !== undefined) {
          if (String(actual ?? '') !== am[2]) return false;
        } else if (actual === null || actual === undefined) {
          return false;
        }
      }
      rest = rest.replace(attrRe, '');
      const classes = rest.match(/\.[A-Za-z0-9_-]+/g) || [];
      for (const c of classes) {
        if (!el.classList.contains(c.slice(1))) return false;
      }
      rest = rest.replace(/\.[A-Za-z0-9_-]+/g, '').trim();
      if (rest && rest !== '*' && el.tagName.toLowerCase() !== rest.toLowerCase()) return false;
      return true;
    });
  };
}

function createMiniDom() {
  const byId = new Map();

  class MiniElement {
    constructor(tag = 'div', id = '') {
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this._id = '';
      this.children = [];
      this.parentElement = null;
      this.style = { display: '' };
      this.dataset = {};
      this.attrs = {};
      this.listeners = new Map();
      this._classes = new Set();
      this._innerHTML = '';
      this._textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this._value = '';
      this.title = '';
      this.placeholder = '';
      this.matches = createSelectorMatcher(this);
      const self = this;
      this.classList = {
        add(...names) { names.forEach(n => n && self._classes.add(n)); },
        remove(...names) { names.forEach(n => self._classes.delete(n)); },
        toggle(name, force) {
          const on = force === undefined ? !self._classes.has(name) : !!force;
          if (on) self._classes.add(name); else self._classes.delete(name);
          return on;
        },
        contains(name) { return self._classes.has(name); },
      };
      if (id) this.id = id;
    }
    get id() { return this._id; }
    set id(v) {
      if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      this._id = String(v || '');
      if (this._id) byId.set(this._id, this);
    }
    get className() { return [...this._classes].join(' '); }
    set className(v) {
      this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get firstElementChild() { return this.children[0] || null; }
    get options() {
      return this.children.filter(c => c.tagName === 'OPTION');
    }
    get selectedOptions() {
      const opts = this.options;
      const hit = opts.find(o => o.value === this._value) || opts[0];
      return hit ? [hit] : [];
    }
    get value() {
      if (this.tagName === 'SELECT') {
        const opts = this.options;
        if (!opts.length) return '';
        if (opts.some(o => o.value === this._value)) return this._value;
        return opts[0].value;
      }
      return this._value;
    }
    set value(v) {
      this._value = String(v ?? '');
    }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join('');
      return this._textContent;
    }
    set textContent(v) {
      this.children = [];
      this._innerHTML = '';
      this._textContent = String(v ?? '');
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(html) {
      this._innerHTML = String(html ?? '');
      this._textContent = this._innerHTML.replace(/<[^>]+>/g, '');
      this.children = [];
      // 轻量通用 HTML 解析器：构建完整 MiniElement 子树（支持嵌套标签、void 标签、id/class/data-*/hidden/disabled/value/selected）
      const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source', 'col', 'area']);
      const tokenRe = /<!--[\s\S]*?-->|<\/([A-Za-z0-9:-]+)\s*>|<([A-Za-z0-9:-]+)([^>]*?)(\/?)>|([^<]+)/g;
      const stack = [this];
      let tok;
      while ((tok = tokenRe.exec(this._innerHTML)) !== null) {
        if (tok[1]) {
          // 闭合标签
          const closeTag = tok[1].toUpperCase();
          for (let i = stack.length - 1; i > 0; i -= 1) {
            if (stack[i].tagName === closeTag) {
              stack.length = i;
              break;
            }
          }
        } else if (tok[2]) {
          const tag = tok[2].toLowerCase();
          const attrs = tok[3] || '';
          const selfClose = !!tok[4] || VOID_TAGS.has(tag);
          const child = new MiniElement(tag);
          const attrPairRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
          let ap;
          while ((ap = attrPairRe.exec(attrs)) !== null) {
            const name = ap[1];
            const val = ap[2] ?? ap[3] ?? ap[4] ?? '';
            if (name === 'id') child.id = val;
            else if (name === 'class') child.className = val;
            else if (name === 'hidden') child.hidden = true;
            else if (name === 'disabled') child.disabled = true;
            else if (name === 'checked') child.checked = true;
            else if (name === 'value') child._value = val;
            else if (name === 'title') { child.title = val; child.attrs.title = val; }
            else if (name === 'placeholder') { child.placeholder = val; child.attrs.placeholder = val; }
            else if (name === 'selected' && tag === 'option') {
              const parentSel = stack[stack.length - 1];
              if (parentSel && parentSel.tagName === 'SELECT') parentSel._pendingSelectedOpt = child;
            } else {
              child.setAttribute(name, val);
            }
          }
          const parent = stack[stack.length - 1];
          parent.appendChild(child);
          if (tag === 'option' && parent.tagName === 'SELECT' && parent._pendingSelectedOpt === child) {
            parent._value = child._value;
            delete parent._pendingSelectedOpt;
          }
          if (!selfClose) stack.push(child);
        } else if (tok[5]) {
          const top = stack[stack.length - 1];
          if (top && top !== this) {
            top._textContent += tok[5];
            if (top.tagName === 'OPTION' && !Object.hasOwn(top.attrs, 'value') && !top._value) {
              top._value = top._textContent;
            }
          }
        }
      }
    }
    setAttribute(name, val) {
      const s = String(val ?? '');
      this.attrs[name] = s;
      if (name === 'id') this.id = s;
      else if (name === 'class') this.className = s;
      else if (name.startsWith('data-')) {
        const prop = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[prop] = s;
      }
    }
    getAttribute(name) {
      if (name === 'id') return this._id || null;
      if (name === 'class') return this.className || null;
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
    }
    removeAttribute(name) { delete this.attrs[name]; }
    hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) { nodes.forEach(n => typeof n === 'object' && this.appendChild(n)); }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this._innerHTML = '';
      this._textContent = '';
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    replaceWith(node) {
      if (!this.parentElement || !node) return;
      const p = this.parentElement;
      const idx = p.children.indexOf(this);
      if (idx < 0) return;
      if (node.parentElement) node.remove();
      this.parentElement = null;
      node.parentElement = p;
      p.children.splice(idx, 1, node);
    }
    insertBefore(node, ref) {
      if (!ref) return this.appendChild(node);
      if (node.parentElement) {
        const old = node.parentElement.children.indexOf(node);
        if (old >= 0) node.parentElement.children.splice(old, 1);
      }
      const idx = this.children.indexOf(ref);
      node.parentElement = this;
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    querySelectorAll(sel) {
      // 支持简单的父子空格选择（如 '.session-kind-grid .new-session-option'）或单层选择
      const parts = sel.trim().split(/\s+/);
      let roots = [this];
      for (const part of parts) {
        const next = [];
        const walk = node => {
          for (const c of node.children) {
            if (c.matches(part)) next.push(c);
            walk(c);
          }
        };
        for (const r of roots) walk(r);
        roots = [...new Set(next)];
      }
      return roots;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    dispatchEvent(event) {
      const ev = event || {};
      ev.target = ev.target || this;
      ev.currentTarget = this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      const arr = this.listeners.get(ev.type) || [];
      for (const fn of [...arr]) fn(ev);
      if (this.parentElement && ev.bubbles !== false) {
        let p = this.parentElement;
        while (p) {
          const pArr = p.listeners.get(ev.type) || [];
          ev.currentTarget = p;
          for (const fn of [...pArr]) fn(ev);
          p = p.parentElement;
        }
      }
      return true;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 32, width: 200, height: 32 }; }
  }

  const body = new MiniElement('body');
  const documentElement = new MiniElement('html');
  documentElement.appendChild(body);

  // 构建启动中心核心节点
  const menu = new MiniElement('div', 'new-session-menu');
  menu.style.display = 'none';
  const grid = new MiniElement('div');
  grid.className = 'session-kind-grid';
  for (const kind of ['codeagent', 'deepseek', 'claude', 'codex', 'qwen', 'kimi', 'gemini', 'pi', 'opencode', 'hermes', 'powershell']) {
    const btn = new MiniElement('button');
    btn.className = 'new-session-option' + (kind === 'claude' ? ' selected' : '');
    btn.dataset.kind = kind;
    btn.attrs['data-kind'] = kind;
    grid.appendChild(btn);
  }
  menu.appendChild(grid);

  const selectIds = [
    'new-session-model', 'new-session-effort', 'new-session-mcp',
    'new-session-codex-tier', 'new-session-account', 'new-session-permission',
    'new-session-deepseek-route', 'new-session-codeagent-account',
  ];
  for (const id of selectIds) menu.appendChild(new MiniElement('select', id));

  const cardsOuterWrap = new MiniElement('div', 'new-session-model-cards-wrap');
  cardsOuterWrap.hidden = true;
  const cardsWrap = new MiniElement('div', 'new-session-model-cards');
  cardsOuterWrap.appendChild(cardsWrap);
  menu.appendChild(cardsOuterWrap);

  const submitBtn = new MiniElement('button', 'create-session');
  menu.appendChild(submitBtn);
  body.appendChild(menu);

  const docListeners = new Map();
  const document = {
    body,
    documentElement,
    activeElement: body,
    createElement: tag => new MiniElement(tag),
    createComment: () => new MiniElement('comment'),
    getElementById(id) {
      if (!byId.has(id)) {
        const tag = id.includes('select') ? 'select' : id.includes('input') ? 'input' : 'div';
        const el = new MiniElement(tag, id);
        menu.appendChild(el);
      }
      return byId.get(id);
    },
    querySelector: sel => documentElement.querySelector(sel),
    querySelectorAll: sel => documentElement.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(ev) {
      for (const fn of docListeners.get(ev.type) || []) fn(ev);
    },
  };

  MiniElement.prototype.ownerDocument = document;

  return { document, MiniElement, byId };
}

function mountWorkspaceController({ ipcHandlers = {} } = {}) {
  const { document } = createMiniDom();
  const storageMap = new Map();
  const localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };

  const ipcListeners = new Map();
  const ipcCalls = [];
  const createdSessions = [];

  const ipcRenderer = {
    on(ch, fn) {
      if (!ipcListeners.has(ch)) ipcListeners.set(ch, []);
      ipcListeners.get(ch).push(fn);
    },
    removeListener(ch, fn) {
      const arr = ipcListeners.get(ch) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    send(ch, payload) { ipcCalls.push({ type: 'send', ch, payload }); },
    emit(ch, ev, payload) {
      for (const fn of ipcListeners.get(ch) || []) fn(ev, payload);
    },
    async invoke(ch, payload) {
      ipcCalls.push({ type: 'invoke', ch, payload });
      if (Object.hasOwn(ipcHandlers, ch)) return await ipcHandlers[ch](payload);
      if (ch === 'get-hub-config') return { defaultModels: {} };
      if (ch === 'workspace:list-recent') return { recent: [], recommended: [], defaultWorkspaceRoot: 'D:\\AIWork', scratchRoot: 'D:\\AIWork' };
      if (ch === 'workspace:prepare-default') return { ok: true, workspace: 'D:\\AIWork\\demo' };
      if (ch === 'session:preflight-memory') return { ok: true };
      if (ch === 'codeagent:detect' || ch === 'codeagent:available') return { installed: true };
      if (ch === 'codeagent-pool:list') return { usable: 0, accounts: [], personal: { state: 'ready' } };
      if (ch === 'codeagent:models') return { models: [], unavailable: [], defaultModel: '' };
      if (ch === 'claude-account:list' || ch === 'codex-account:list' || ch === 'antigravity-account:list') return { accounts: [], activeId: 'default' };
      if (ch === 'claude-account:launch-ranking') return { ranking: [] };
      if (ch === 'claude:models' || ch === 'codex:models' || ch === 'gemini:models') return { models: [] };
      if (ch === 'pi:status' || ch === 'opencode:status' || ch === 'hermes:status' || ch === 'kimi:status' || ch === 'qwen:status' || ch === 'zcode:status') {
        return { installed: true, models: [] };
      }
      return { ok: true };
    },
  };

  class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const winListeners = new Map();
  const window = {
    document,
    localStorage,
    CustomEvent,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
      return true;
    },
    requestAnimationFrame: fn => setTimeout(fn, 0),
    WorkspaceControllerContext: {
      escapeHtml: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      showToast() {},
      getActiveSession: () => null,
      getActiveMeeting: () => null,
      getSessions: () => [],
      createSessionRecord: async (workspace, kind, opts) => {
        const rec = { id: 'sess-' + (createdSessions.length + 1), workspace, kind, opts };
        createdSessions.push(rec);
        return rec;
      },
    },
  };

  // 清除与 renderer 状态相关的 require 缓存，保证每次挂载独立
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(path.join(REPO, 'renderer') + path.sep)) delete require.cache[key];
  }

  const origLoad = Module._load;
  const prevWin = global.window;
  const prevDoc = global.document;
  const prevStorage = global.localStorage;
  const prevCustomEvent = global.CustomEvent;

  global.window = window;
  global.document = document;
  global.localStorage = localStorage;
  global.CustomEvent = CustomEvent;

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return { ipcRenderer };
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const wcPath = path.join(REPO, 'renderer/workspace-controller.js');
    const code = fs.readFileSync(wcPath, 'utf8');
    const fn = vm.compileFunction(code, ['require', '__filename', '__dirname', 'window', 'document', 'localStorage', 'CustomEvent'], {
      filename: wcPath,
    });
    const localRequire = Module.createRequire(wcPath);
    fn(localRequire, wcPath, path.dirname(wcPath), window, document, localStorage, CustomEvent);
  } finally {
    // 保留 patched electron 供运行期延迟 require('electron') 使用；提供 cleanup 恢复
  }

  function cleanup() {
    try { window.WorkspaceController?.closeNewSessionModal?.(); } catch {}
    Module._load = origLoad;
    global.window = prevWin;
    global.document = prevDoc;
    global.localStorage = prevStorage;
    global.CustomEvent = prevCustomEvent;
  }

  return { window, document, localStorage, ipcRenderer, ipcCalls, createdSessions, wc: window.WorkspaceController, cleanup };
}

module.exports = { mountWorkspaceController, REPO };
