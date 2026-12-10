'use strict';
// 负责人 #1269（绿区真机）：讨论群只读成员的「详细配置」写着「只读（讨论群）」，同一处却还列着「完全放开」等权限档，
// 看着像已放开。只读时只显示只读和「允许改文件」的开关；可写时才列真实权限档。
// 用真实 createMemberDetailModal 渲染（选项来自真实 WorkspaceController.memberLaunchFields），看弹窗里实际画出的内容。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');

function loadController(config = {}) {
  const store = new Map();
  const ipcRenderer = { invoke: async ch => ch === 'get-hub-config' ? config : ch === 'codeagent-pool:list' ? { ok: true, usable: 0, accounts: [], personal: {} }
    : ch === 'company-api:get' ? { ok: true, providers: {}, proxy: { state: 'running' } } : {}, on() {}, removeListener() {}, send() {} };
  const el = () => new Proxy({}, { get: (_t, p) => (p === 'addEventListener' ? () => {} : undefined) });
  const saved = { window: global.window, document: global.document, localStorage: global.localStorage, CSS: global.CSS };
  global.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: el, body: el(), defaultView: null };
  global.window = global;
  global.CSS = { escape: s => s };
  const originalLoad = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? { ipcRenderer } : originalLoad.call(this, req, ...rest); };
  const file = path.join(ROOT, 'renderer/workspace-controller.js');
  try { delete require.cache[file]; require(file); return { wc: global.window.WorkspaceController, restore: () => Object.assign(global, saved) }; }
  finally { Module._load = originalLoad; }
}

// 只够驱动真实 createMemberDetailModal 的小型 DOM（与 unit-groupchat-readonly-writable-20261209 同一份）。
function makeMiniDom() {
  class El {
    constructor(tag = 'div') {
      this.tag = tag; this.id = ''; this.className = ''; this.hidden = false;
      this.disabled = false; this.textContent = ''; this.dataset = {};
      this.attributes = {}; this.children = []; this.listeners = {};
      this.type = ''; this.checked = false; this.value = ''; this.parentElement = null;
      this.isConnected = true;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    click() { for (const fn of this.listeners.click || []) fn({ target: this }); }
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
    set innerHTML(html) {
      this._html = String(html);
      this.children = [];
      // 对 mdm-dialog 建出必须交互节点，对 mdm-body 建出 checkbox/select 控件
      if (this._html.includes('mdm-dialog')) {
        const make = (cls, id = '') => { const e = new El('div'); e.className = cls; e.id = id; this.appendChild(e); return e; };
        this._bySel = {
          '#mdm-title': make('mdm-title', 'mdm-title'),
          '#mdm-subtitle': make('mdm-subtitle', 'mdm-subtitle'),
          '.mdm-tabs': make('mdm-tabs'),
          '.mdm-body': make('mdm-body'),
          '.mdm-status': make('mdm-status'),
          '.mdm-close': make('mdm-close'),
          '.mdm-cancel': make('mdm-cancel'),
          '.mdm-save': make('mdm-save'),
        };
      }
      if (this.className === 'mdm-body') {
        // 解析 data-key 控件
        const re = /<(input|select)[^>]*data-key="([^"]+)"[^>]*>/g;
        let m;
        while ((m = re.exec(this._html))) {
          const tag = m[1], key = m[2], raw = m[0];
          const ctrl = new El(tag);
          ctrl.dataset.key = key;
          ctrl.disabled = /\bdisabled\b/.test(raw);
          if (tag === 'input' && /type="checkbox"/.test(raw)) {
            ctrl.type = 'checkbox';
            ctrl.checked = /\bchecked\b/.test(raw);
          } else if (tag === 'select') {
            ctrl.type = 'select-one';
            const tail = this._html.slice(m.index + raw.length);
            const end = tail.indexOf('</select>');
            const opts = end >= 0 ? tail.slice(0, end) : '';
            const sel = /<option value="([^"]*)"[^>]*selected/.exec(opts);
            ctrl.value = sel ? sel[1] : '';
          }
          this.appendChild(ctrl);
        }
      }
    }
    get innerHTML() { return this._html || ''; }
    querySelector(sel) {
      if (this._bySel && this._bySel[sel]) return this._bySel[sel];
      if (this.className === 'mdm-body') {
        const m = /\[data-key="([^"]+)"\]/.exec(sel);
        if (m) return this.children.find(c => c.dataset.key === m[1]) || null;
      }
      return null;
    }
    querySelectorAll(sel) {
      if (sel === '.mdm-body [data-key]:not(:disabled)') {
        const body = this.querySelector('.mdm-body');
        return body ? body.children.filter(c => c.dataset.key && !c.disabled) : [];
      }
      if (sel === '.mdm-body select, .mdm-body input') {
        const body = this.querySelector('.mdm-body');
        return body ? body.children.slice() : [];
      }
      return [];
    }
    contains(node) { return this === node || this.children.includes(node); }
    focus() {}
  }
  const body = new El('body');
  const win = { addEventListener() {}, removeEventListener() {} };
  const doc = {
    body, defaultView: win,
    createElement: tag => new El(tag),
  };
  return { doc, win };
}

async function renderDetail(spec, { lockPermission = false } = {}) {
  const { wc, restore } = loadController({ memberRunMode: 'card', codeagentRunMode: 'pty' });
  try {
    await wc.loadSessionDefaults();
    const { doc } = makeMiniDom();
    const ipcRenderer = { invoke: async () => ({ ok: true }) };
    const modal = require('../renderer/member-detail-modal').createMemberDetailModal({ document: doc, ipcRenderer, controller: wc });
    const opened = modal.open({ kind: 'codeagent', spec: { kind: 'codeagent', ...spec }, mode: 'edit', meetingId: 'g1', index: 0, lockPermission });
    await new Promise(r => setTimeout(r, 20));
    const overlay = doc.body.children[0];
    const html = overlay.querySelector('.mdm-body').innerHTML;
    modal.close();
    await opened;
    return html;
  } finally { restore(); }
}

const permissionBlock = html => {
  const i = html.indexOf('data-field="permissionMode"');
  assert.ok(i >= 0, '有权限一栏');
  return html.slice(i, html.indexOf('</div>', i));
};

for (const [name, spec, lockPermission] of [
  ['普通讨论群、卡片成员', { sessionLine: { discussionGroup: true, memberReadOnly: true } }, false],
  ['休眠读不到会话', { sessionLine: { discussionGroup: true } }, false],
  ['回落终端的只读成员', { detail: { codeagentRunMode: 'pty' }, sessionLine: { memberReadOnly: true, codeagentRunMode: 'pty' } }, 'terminal'],
  ['小队 / 工作流讨论群（按自动流程锁权限）', { sessionLine: { discussionGroup: true, memberReadOnly: true } }, true],
]) {
  test(`#1269 只读成员的详细配置（${name}）：只显示只读和「允许改文件」开关，不出现完全放开 / Bypass`, async () => {
    const html = await renderDetail(spec, { lockPermission });
    const block = permissionBlock(html);
    assert.match(block, /只读（讨论群）/);
    assert.doesNotMatch(html, /完全放开|Bypass/i, '整个弹窗里都不出现完全放开 / Bypass');
    assert.equal((block.match(/<option /g) || []).length, 1, '下拉里只有「只读」一项');
    assert.match(html, /data-key="memberWritable"(?![^>]*checked)/, '「允许改文件」开关在、没勾');
    assert.match(html, /在讨论群里允许改文件与运行命令/);
  });
}

test('#1269 讨论群里已放开可写的成员：照旧列出真实权限档', async () => {
  const html = await renderDetail({ sessionLine: { discussionGroup: true }, detail: { memberWritable: true } });
  const block = permissionBlock(html);
  assert.match(block, /可写（讨论群里已单独放开）/);
  assert.match(block, /完全放开/);
  assert.ok((block.match(/<option /g) || []).length > 1);
  assert.match(html, /data-key="memberWritable"[^>]*checked/);
});
