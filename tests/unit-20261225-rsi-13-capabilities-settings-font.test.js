'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('R2-2a：能力 › 资源页拍平为单层 4 页签，主导航有「技能」页时收口资源页 AI 市场与社区广场 Skill 角重复分身', async () => {
  const { createHubWorkspaces } = require('../renderer/hub-workspaces.js');
  const { createCapabilityPanel } = require('../renderer/capability-panel.js');

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.className = '';
      this.hidden = false;
      this.dataset = {};
      this.attrs = {};
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this._html = '';
      this._text = '';
      this.listeners = {};
      const self = this;
      this.classList = {
        add(...names) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); names.forEach(n => s.add(n)); self.className = [...s].join(' '); },
        remove(...names) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); names.forEach(n => s.delete(n)); self.className = [...s].join(' '); },
        toggle(n, on) { const has = this.contains(n); const next = on === undefined ? !has : !!on; if (next) this.add(n); else this.remove(n); return next; },
        contains(n) { return self.className.split(/\s+/).includes(n); },
      };
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
    appendChild(child) {
      if (child.parentNode) {
        const i = child.parentNode.children.indexOf(child);
        if (i >= 0) child.parentNode.children.splice(i, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) {
        const i = child.parentNode.children.indexOf(child);
        if (i >= 0) child.parentNode.children.splice(i, 1);
      }
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx < 0) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    set innerHTML(v) { this._html = String(v); }
    get innerHTML() { return this._html; }
    set textContent(v) { this._text = String(v); }
    get textContent() { return this._text; }
    querySelector(sel) {
      if (sel === 'h1') return (this._h1 = this._h1 || new FakeEl('h1'));
      if (sel === '.hw-head p') return (this._p = this._p || new FakeEl('p'));
      if (sel === '.hw-tabs') return (this._tabs = this._tabs || new FakeEl('nav'));
      if (sel === '.hw-context-tabs') return (this._ctx = this._ctx || new FakeEl('nav'));
      if (sel === '.hw-content') return (this._content = this._content || new FakeEl('div'));
      return null;
    }
  }

  const byId = new Map();
  const body = new FakeEl('body');
  for (const id of ['memory-page', 'capability-page', 'memo-panel', 'search-modal', 'btn-skill-plaza', 'btn-rail-capabilities', 'btn-rail-memo']) {
    const el = new FakeEl('div');
    el.id = id;
    byId.set(id, el);
    body.appendChild(el);
  }
  const htmlEl = new FakeEl('html');
  htmlEl.style.setProperty = (k, v) => { htmlEl.style[k] = v; };
  const doc = {
    documentElement: htmlEl,
    body,
    createElement: tag => new FakeEl(tag),
    getElementById: id => byId.get(id) || null,
    addEventListener() {},
  };
  let lastCapTab = '';
  const capabilities = { open: (opts = {}) => { lastCapTab = opts.tab || ''; return Promise.resolve(); }, close() {} };
  const hw = createHubWorkspaces({
    document: doc,
    window: { localStorage: { getItem: () => null }, addEventListener() {} },
    memory: { open: () => Promise.resolve(), close() {} },
    capabilities,
    memo: { open() {}, close() {} },
    search: { open() {}, close() {} },
  });

  hw.open('resources', 'tools');
  const root = body.children.find(c => c.id === 'hub-workspace');
  assert.ok(root, '挂载 #hub-workspace');
  const tabsHtml = root.querySelector('.hw-tabs').innerHTML;
  assert.match(tabsHtml, /本机已装能力/);
  assert.match(tabsHtml, /AI 覆盖对比/);
  assert.match(tabsHtml, /记忆/);
  assert.match(tabsHtml, /当前会话回执/);
  assert.equal(root.querySelector('.hw-context-tabs').hidden, true, '不再叠第二行当前会话子标签栏');
  assert.equal(lastCapTab, 'catalog');
  assert.doesNotMatch(tabsHtml,/我装的/);
  capabilities.hasUnifiedTools=true;
  hw.open('resources','unified');
  assert.match(root.querySelector('.hw-tabs').innerHTML,/data-hw-tab="unified"[^>]*>我装的/);
  assert.equal(lastCapTab,'unified');

  hw.open('resources', 'coverage');
  assert.equal(lastCapTab, 'coverage', '点「AI 覆盖对比」直接切换内层覆盖矩阵视图');
  hw.open('resources', 'context');
  assert.equal(lastCapTab, 'runtime', '点「当前会话回执」直接切换内层实时回执视图');

  // 验证主导航存在 #btn-skill-plaza 时，capability-panel 不再重复探测或渲染 AI 市场页签，社区广场默认隐藏重复 Skill 角
  assert.equal(typeof createCapabilityPanel, 'function');
  const capSrc = read('renderer/capability-panel.js');
  assert.match(capSrc, /hasTopSkillPlaza/);
  const sqSrc = read('renderer/community-square.js');
  assert.match(sqSrc, /hideDupSkillCorner/, '社区广场存在顶层技能入口时默认隐藏重复 Skill 角');
});

test('R2-2b：设置保持左侧 6 大类不变，「性能与组件」合并同源运行负载与后台功能，旧路径别名平滑兼容', () => {
  const nav = require('../renderer/settings-navigation.js');
  assert.deepEqual(
    nav.GROUPS.map(g => g.label),
    ['界面与侧栏', '会话与文件', '通知与桌宠', '模型与账号', '性能与组件', '更新与帮助'],
    '设置左侧 6 大类 100% 保持不变'
  );
  const sysGroup = nav.GROUPS.find(g => g.id === 'system');
  assert.ok(!('background' in sysGroup.pages), '去掉人为拆出的「后台功能」独立子页签');
  assert.equal(sysGroup.pages.resources, '运行负载');
  assert.equal(sysGroup.pages.components, '功能与组件');
  assert.equal(nav.pathFor('resources'), '设置 → 性能与组件 → 运行负载');
  assert.equal(nav.pathFor('background'), '设置 → 性能与组件 → 运行负载', '旧 background 路径自动归并到运行负载');

  const css = read('renderer/styles/settings-workspace.css');
  assert.doesNotMatch(css, /\[data-settings-page=resources\] #cfg-background-section table\s*,/, '不再把同源实时占用表在运行负载页隐藏');
  assert.doesNotMatch(css, /\[data-settings-page=background\] #cfg-background-section/, '不再保留拆分后台功能页的隐藏规则');
});

test('R2-2c：卡片正文字号单源化（--card-content-font-size 与 --display-reading-font 同源同步，顶栏样式面板含正文字号档位）', () => {
  const { applyCardDisplaySettings } = require('../renderer/card-display-settings.js');
  const vars = new Map();
  const fakeDoc = {
    documentElement: {
      dataset: {},
      style: { setProperty: (k, v) => vars.set(k, v) },
    },
  };
  applyCardDisplaySettings(fakeDoc, { cardFontSize: 17, cardFontFamily: 'system' });
  assert.equal(vars.get('--card-content-font-size'), '17px');
  assert.equal(vars.get('--display-reading-font'), '17px', '阅读字号变量与卡片正文字号同源同步');
  assert.equal(fakeDoc.documentElement.dataset.cardFontSize, '17');

  const stylePanelSrc = read('renderer/toolbar-style-panel.js');
  assert.match(stylePanelSrc, /正文字号/, '顶栏样式面板提供同源正文字号快速切换');
});

test('工具栏同值刷新不替换样式菜单，真实布局变化仍更新可用操作', () => {
  const { installToolbarStylePanel } = require('../renderer/toolbar-style-panel');
  let observer, paints = 0;
  const watched = [];
  class Observer {
    constructor(cb) { observer = cb; }
    observe(target, opts) { watched.push([target, opts]); }
  }
  const make = () => ({
    dataset: {}, attrs: {}, style: {}, hidden: false,
    classList: { add() {}, remove() {} }, closest: () => null, contains: () => false,
    getAttribute(name) { return this.attrs[name] ?? null; },
    setAttribute(name, value) { this.attrs[name] = value; },
    getBoundingClientRect: () => ({ right: 408, bottom: 38, width: 230 }),
    addEventListener() {}, append() {}, remove() {}, replaceChildren() { paints++; },
  });
  const bar = make(), width = make(), one = make(), two = make();
  const ids = { 'app-toolbar': bar, 'card-width-switch': width };
  const document = {
    body: make(), createElement: make, getElementById: id => ids[id] || null,
    addEventListener() {}, querySelector: s => s.includes('data-session-layout=') ? (s.includes('"two"') ? two : one) : null,
  };
  const window = { addEventListener() {}, innerWidth: 1440, MutationObserver: Observer };
  one.setAttribute('aria-pressed', 'true');
  two.setAttribute('aria-pressed', 'false');
  const ui = installToolbarStylePanel({ document, window });
  ui.open();
  assert.equal(paints, 1);
  const record = (t, n, old) => ({ type: 'attributes', target: t, attributeName: n, oldValue: old });
  observer([record(one,'aria-pressed','true'), record(two,'aria-pressed','false'), record(bar,'hidden',null)]);
  assert.equal(paints, 1, '同值写入保留按下的控件');
  two.setAttribute('aria-pressed','true');
  observer([record(bar,'hidden',null),record(two,'aria-pressed','false')]);
  assert.equal(paints, 2, '批次内只要有真实变化就重画');
  width.setAttribute('aria-pressed','true');
  observer([record(width,'aria-pressed',null)]);
  assert.equal(paints, 3);
  assert.equal(watched.length, 2);
  assert.ok(watched.every(([,opts])=>opts.attributeOldValue));
  ui.close();
});
