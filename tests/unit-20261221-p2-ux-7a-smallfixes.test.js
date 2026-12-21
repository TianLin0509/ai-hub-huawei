'use strict';
// 包 P2（7-A 公司版裁服务器监控 + 小修 S1–S4、S6–S10；S5 由 27084e13d 在 381 车上负责）回归测试（2026-12-21）。
// 包含 Codex R1 审查 P1-5/P1-6/P1-7/P1-8/P1-9 行为级回归验证。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('7-A（含 Codex P1-9）：公司版过滤「服务器监控」；非公司版即使停在别的页签（display:none）也保留', () => {
  const html = read('renderer/index.html');
  assert.match(html, /id="config-operations-server-card"/);
  const trim = read('renderer/edition-trim.js');
  assert.match(trim, /target === 'company'[\s\S]*#config-operations-server-card/);
  assert.doesNotMatch(trim, /hide\.push\([^)]*'\.config-operations-card'/);

  const item = { id: 'server', name: '工作台服务器状态', where: '设置 → 性能与组件 → 服务器监控',
    steps: [{ click: '#options-settings' }, { highlight: '#cfg-aliyun-enabled' }] };

  const runSearch = target => {
    const sandbox = {
      require: m => (m === '../core/distribution' ? { target } : require(path.join(ROOT, 'renderer', m))),
      module: { exports: {} }, exports: {}, console,
    };
    vm.runInNewContext(read('renderer/feature-search.js'), sandbox, { filename: 'feature-search.js' });
    return sandbox.module.exports;
  };

  // 非公司版：卡片 hidden=false，但因当前停在别的设置页签而 getComputedStyle.display === 'none'
  const nonCompanyView = { getComputedStyle: el => ({ display: el.id === 'config-operations-server-card' ? 'none' : 'block' }) };
  const nonCompanyDoc = {
    defaultView: nonCompanyView,
    documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} },
    querySelector: sel => (sel === '#options-settings' ? { id: 'options-settings', hidden: false, style: {}, ownerDocument: nonCompanyDoc } : null),
    getElementById: id => (id === 'config-operations-server-card' ? { id, hidden: false, style: {}, ownerDocument: nonCompanyDoc } : null),
  };
  assert.equal(runSearch('personal').availability(nonCompanyDoc, nonCompanyView, item), 'go', '非公司版未选中页签不误过滤');
  assert.equal(runSearch('company').availability(nonCompanyDoc, nonCompanyView, item), null, '公司版始终过滤');
});

test('S1：侧栏计数全 0（含 0 会话空态）返回空串，不再画「都处理完了」', () => {
  const { radarChipsHtml } = require('../renderer/sidebar-radar-bar');
  assert.equal(radarChipsHtml({ run: 0, wait: 0, unread: 0, error: 0 }, null), '');
  assert.match(radarChipsHtml({ run: 2, wait: 0, unread: 0, error: 0 }, null), /data-radar-filter="run"/);
});

test('S2：资源页 MCP 条目「查看账号与权限」受 featureEnabled("accounts") 保护，公司版不误跳 Token 页', () => {
  const src = read('renderer/capability-panel.js');
  assert.match(src, /r\.type==='mcp'&&require\('\.\.\/core\/distribution'\)\.featureEnabled\('accounts'\)\?button\('查看账号与权限'/);
});

test('S3：报错卡不重复画两个「一键反馈」，求助按钮常显不藏在悬停后', () => {
  const card = require('../renderer/hub-error-card');
  const ENV = { feedback: true, ask: { ok: true }, askHub: true };
  const unknownHtml = card.html({ title: '未知错误', details: 'weird error xyz' }, ENV);
  assert.doesNotMatch(unknownHtml, /data-hub-err-assist="feedback"/, '底行已有反馈按钮时右上角不重复');
  assert.equal((unknownHtml.match(/<button[^>]*>[^<]*一键反馈/g) || []).length, 1, '同卡只出现 1 个一键反馈按钮');
  assert.match(unknownHtml, /data-hub-err-assist="ask"/, '仍保留问问 Agent');

  const customHtml = card.html({ title: '目录错误', actions: [{ label: '重新选择', act: 'pick' }] }, ENV);
  assert.equal((customHtml.match(/<button[^>]*>[^<]*一键反馈/g) || []).length, 1);

  const assistNoFb = card.assistHtml({ title: '超时' }, { ...ENV, askHub: false, hideFeedback: true });
  assert.doesNotMatch(assistNoFb, /一键反馈/);
  assert.match(assistNoFb, /问问 Agent/);

  const turnSrc = read('renderer/turn-error-help.js');
  assert.match(turnSrc, /hideFeedback:\s*Array\.isArray\(info\.actions\)\s*&&\s*info\.actions\.includes\('feedback'\)/);
  assert.doesNotMatch(turnSrc, /设置 → 自有 API/);

  const css = read('renderer/styles/hub-error-card.css');
  assert.match(css, /\.hub-err-card > \.hub-err-assist\s*\{[^}]*opacity:\s*\.82/);
  assert.match(css, /\.turn-error-help > \.hub-err-assist-host \.hub-err-assist\s*\{[^}]*opacity:\s*\.82/);
});

test('S4：「问一下」快捷问题即点即发，且接入主输入框回车发送规则', () => {
  const src = read('renderer/ask-aside-ui.js');
  assert.match(src, /composer-enter-key/);
  assert.match(src, /if \(!sending && state\?\.supported !== false\) void ask\(\)/);
  assert.match(src, /enterKey\.isSendKey\(event,\s*enterMode\(\)\)/);
});

test('S6（12-21 新口径）：业务页「后台」按钮无论健康、报错、等待还是卡住均一步直达真实终端', async () => {
  const bs = require('../renderer/backstage-jump');
  bs._reset();
  const opened = [];
  let clickHandler = null;
  const doc = {
    body: { append() {} }, hidden: false,
    addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
    getElementById: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ id: '', className: '', innerHTML: '', style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, remove() {} }),
  };
  const states = {
    's-ok': { state: 'running', lastOutputAt: Date.now() - 1000 },
    's-err': { state: 'failed', lastOutputAt: Date.now() - 5000 },
    's-wait': { state: 'waiting', lastOutputAt: Date.now() - 5000 },
    's-stuck': { state: 'running', lastOutputAt: Date.now() - 180000 },
  };
  const win = {
    innerWidth: 1440, innerHeight: 900, setInterval: () => 1, clearInterval() {},
    __hubSessionRuntime: id => states[id] || null,
    __hubOpenBackstage: async id => { opened.push(id); return { ok: true }; },
  };
  bs.installBackstageJump({ document: doc, window: win });
  bs.registerBackstageSource('assistant', { label: '助理', reopen() {}, diagnose: () => ({ error: 'mock error', capability: { codeagent: true, api: false } }) });
  for (const sid of ['s-ok', 's-err', 's-wait', 's-stuck']) {
    const btn = { dataset: { hubBackstage: sid, hubBackstageFrom: 'assistant' }, isConnected: true, getBoundingClientRect: () => ({ top: 40, bottom: 64, right: 900 }) };
    clickHandler({ target: { closest: sel => (sel === '[data-hub-backstage]' ? btn : null) }, preventDefault() {}, stopPropagation() {} });
  }
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(opened, ['s-ok', 's-err', 's-wait', 's-stuck'], '健康/报错/等待/卡住四态全部点一次直接进真实终端，不弹拦截窗');
  bs._reset();
});

test('S7（Codex P1-5）：问问 Hub 就地登录成功不抛 win is not defined，正确挂焦点监听并保留原问题', async () => {
  const helpSrc = read('renderer/help-ask-ui.js');
  assert.doesNotMatch(helpSrc, /\bwin\?\.(?:add|remove)EventListener/, '不再引用未声明的 win 变量');
  assert.match(helpSrc, /const view = doc\.defaultView;/);

  // 真实执行 attachHelpAsk 的登录回调
  class Node {
    constructor(tag) { this.tagName = tag; this.className = ''; this.id = ''; this.textContent = ''; this._html = ''; this.children = []; this.dataset = {}; this.style = { setProperty() {} }; this.listeners = {}; this.isConnected = true; this.disabled = false; this.value = ''; }
    get innerHTML() { return this._html; }
    set innerHTML(v) { this._html = String(v || ''); if (v) this.children = [new Node('svg')]; else this.children = []; }
    get firstChild() { return this.children[0] || new Node('span'); }
    append(...xs) { this.children.push(...xs.filter(Boolean)); }
    appendChild(x) { if (x) this.children.push(x); return x; }
    replaceChildren(...xs) { this.children = xs.filter(Boolean); }
    setAttribute() {}
    remove() {}
    focus() {}
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
    querySelector(sel) {
      const walk = n => { for (const c of n.children || []) { if (c.className === sel.slice(1) || c.id === sel.slice(1)) return c; const r = walk(c); if (r) return r; } return null; };
      return walk(this);
    }
    querySelectorAll() { return []; }
  }
  const focusListeners = [];
  const view = {
    innerHeight: 900,
    addEventListener: (t, fn) => { if (t === 'focus') focusListeners.push(fn); },
    removeEventListener: (t, fn) => { const i = focusListeners.indexOf(fn); if (i >= 0) focusListeners.splice(i, 1); },
    __companyApiOpen: () => {},
  };
  const body = new Node('body');
  const doc = {
    defaultView: view, body, head: new Node('head'),
    createElement: tag => new Node(tag),
    createTextNode: txt => ({ textContent: txt }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
  };
  const ipcCalls = [];
  const ipcRenderer = {
    on() {},
    invoke: async ch => {
      ipcCalls.push(ch);
      if (ch === 'help-ask:state') return { available: true, engine: 'codeagent', engineLabel: 'CodeAgent', totalSeconds: 60 };
      if (ch === 'help-ask:ask') return { ok: false, error: '账号未登录', needLogin: true };
      if (ch === 'codeagent-pool:personal-login') return { ok: true };
      return { ok: true };
    },
  };
  const ui = require('../renderer/help-ask-ui').attachHelpAsk({ document: doc, ipcRenderer, openFeedback: () => {} });
  ui.ask('怎么改回车？');
  await new Promise(r => setTimeout(r, 40));
  // 找到「登录 CodeAgent」按钮并点击
  const findBtn = (node, label) => {
    if (!node || typeof node !== 'object') return null;
    if (node.tagName === 'button' && node.textContent === label) return node;
    for (const c of node.children || []) { const r = findBtn(c, label); if (r) return r; }
    return null;
  };
  const loginBtn = findBtn(body, '登录 CodeAgent');
  assert.ok(loginBtn, '渲染了登录 CodeAgent 按钮');
  await loginBtn.listeners.click[0]({ stopPropagation() {} });
  const textAll = (n => {
    const acc = [];
    const walk = x => { if (!x) return; if (x.textContent) acc.push(x.textContent); for (const c of x.children || []) walk(c); };
    walk(n); return acc.join('\n');
  })(body);
  assert.doesNotMatch(textAll, /win is not defined/, '登录成功不抛 ReferenceError');
  assert.match(textAll, /已打开 CodeAgent 登录/);
  assert.equal(focusListeners.length, 1, '在 doc.defaultView 注册了回焦点刷新监听');
});

test('S7（Codex P1-6）：体检页去配 API / 更新 / company-proxy 不关体检窗，且子弹窗 close 时自动复检', () => {
  const envSrc = read('renderer/env-check.js');
  assert.match(envSrc, /function openSubDialogAndRecheck\(opener, selector\)/);
  assert.match(envSrc, /sub\.addEventListener\('close', \(\) => \{ if \(dialog\?\.open\) void run\(\); \}, \{ once: true \}\)/);
  assert.match(envSrc, /if \(act === 'open-company-api'\) \{ openSubDialogAndRecheck/);
  assert.match(envSrc, /if \(act === 'open-update'\) \{ openSubDialogAndRecheck/);
  assert.doesNotMatch(envSrc, /if \(id === 'company-proxy'[^}]*dialog\.close\(\)/, 'company-proxy 不再强关体检窗');
});

test('S8（Codex P1-7）：安装完成与「重新检测」按钮状态完全一致，主按钮统一「去登录 CodeAgent」且独立保留重装按钮', async () => {
  const setupSrc = read('renderer/codeagent-setup.js');
  assert.doesNotMatch(setupSrc, /无需访问代码仓库/);
  assert.match(setupSrc, /data-setup="reinstall"/);
  assert.match(setupSrc, /btn\.textContent = '去登录 CodeAgent';\s*\r?\n\s*(?:if \(btn\.dataset\) )?btn\.dataset\.setupReady = 'login';/);
  // 确保 paintInstallButton 统一收敛状态，重新检测不会把文字改回「重新安装 / 升级」却留下 setupReady='login'
  assert.doesNotMatch(setupSrc, /const installIdleLabel = \(\) => current\?\.installed \? '重新安装 \/ 升级'/);
});

test('S9（Codex P1-8 + P1-2）：功能 Agent 浮层点开不被同一次点击冒泡关掉，子 API 弹窗点关闭按钮不误关底层浮层且关闭后刷新', async () => {
  const docListeners = {};
  const created = [];
  let apiDialog = null;
  let loadCount = 0;

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.id = '';
      this.dataset = {};
      this.style = {};
      this.textContent = '';
      this.innerHTML = '';
      this.children = [];
      this.listeners = {};
      this.open = false;
    }
    setAttribute() {}
    append(...xs) { this.children.push(...xs); }
    remove() { const i = body.children.indexOf(this); if (i >= 0) body.children.splice(i, 1); }
    contains(target) { return target === this || this.children.includes(target); }
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
    querySelector(sel) {
      if (sel === '[data-fa-close]') return { focus() {} };
      if (sel === '[data-fa-body]') return { textContent: '', innerHTML: '', querySelector: () => null };
      return null;
    }
  }
  const body = new FakeEl('body');
  const doc = {
    body,
    head: new FakeEl('head'),
    getElementById: id => (id === 'company-api-dialog' ? apiDialog : null),
    querySelector: sel => (sel === 'dialog[open]' ? (apiDialog && apiDialog.open ? apiDialog : null) : null),
    querySelectorAll: () => [],
    createElement: tag => { const n = new FakeEl(tag); created.push(n); return n; },
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); },
  };
  const win = {
    innerHeight: 900,
    innerWidth: 1440,
    MutationObserver: class { observe() {} },
    __companyApiOpen: () => {
      apiDialog = new FakeEl('dialog');
      apiDialog.id = 'company-api-dialog';
      apiDialog.open = true;
    },
  };
  const ipcRenderer = {
    on() {},
    invoke: async ch => {
      if (ch === 'feature-agents:get') { loadCount += 1; return { ok: true, features: [], backends: [], presets: [] }; }
      return { ok: true };
    },
  };
  const sandbox = {
    document: doc,
    window: win,
    MutationObserver: win.MutationObserver,
    console,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    Date,
    require: m => {
      if (m === 'electron') return { ipcRenderer };
      if (m === '../core/distribution') return { target: 'company', featureEnabled: () => true };
      return require(path.join(ROOT, 'renderer', m));
    },
  };
  vm.runInNewContext(read('renderer/feature-agent-settings.js'), sandbox, { filename: 'feature-agent-settings.js' });

  // 1) Codex P1-2：程序化调用 __featureAgents.open 后同一点击事件冒泡到 document → 浮层必须保持打开！
  const triggerBtn = { getBoundingClientRect: () => ({ bottom: 100, left: 200 }), closest: () => null };
  void win.__featureAgents.open(['avatar'], triggerBtn);
  assert.equal(body.children.some(c => c.className === 'fa-popup'), true, '打开后浮层存在');
  for (const fn of docListeners.click || []) fn({ target: triggerBtn, composedPath: () => [triggerBtn, body] });
  assert.equal(body.children.some(c => c.className === 'fa-popup'), true, '同一点击冒泡后浮层仍存在');

  // 等 microtask 结束，模拟点击「配置部门 API」打开 #company-api-dialog
  await new Promise(r => setTimeout(r, 20));
  const openGwBtn = { closest: sel => (sel === '[data-fa-open-gateway]' ? {} : null) };
  for (const fn of docListeners.click || []) fn({ target: openGwBtn, composedPath: () => [openGwBtn] });
  assert.ok(apiDialog && apiDialog.open, 'API 子弹窗已打开');
  const loadsBeforeClose = loadCount;

  // 2) Codex P1-8：点子弹窗关闭按钮先同步 dialog.close() 再冒泡到 document → 底层浮层不能关闭！
  apiDialog.open = false;
  const closeBtnInDialog = { closest: sel => (sel === 'dialog' ? apiDialog : null) };
  for (const fn of docListeners.click || []) fn({ target: closeBtnInDialog, composedPath: () => [closeBtnInDialog, apiDialog, body] });
  assert.equal(body.children.some(c => c.className === 'fa-popup'), true, '子弹窗关闭点击冒泡后底层浮层保持打开');

  // 触发子弹窗 close 事件 → 自动重新读取刷新
  for (const fn of apiDialog.listeners.close || []) fn();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(loadCount > loadsBeforeClose, '子弹窗关闭后自动重新加载刷新选项');
});

test('S10：PPT 文案「返回找页」与在跑一览空态缩为一行无机制说明', () => {
  assert.doesNotMatch(read('renderer/company-ppt-page.js'), /返回素材/);
  assert.match(read('renderer/company-ppt-page.js'), /data-ppt="search-mode">返回找页</);
  const roSrc = read('renderer/running-overview.js');
  assert.match(roSrc, /data-ro-all-empty/);
  assert.doesNotMatch(roSrc, /按会话状态和进展卡生成，不经过模型/);
});
