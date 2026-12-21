'use strict';
// 决策 2-A（2026-12-21，重档）：首启选第 3 张「我是老用户 / 想看全部功能」取消 21 行全屏准备页，
// 改后台静默检查；全通过或仅 warn/off/hold 时不打扰；仅出现真故障（status === 'bad'）时右下角出单行可关提示带主修复按钮；
// 回到窗口自动静默重查并收起，用户主动点 × 后不再复弹；不与首页 env-check-hint 重复提醒。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const onboardingUi = require('../renderer/onboarding');

class MiniEl {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.className = '';
    this.id = '';
    this.textContent = '';
    this.innerHTML = '';
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.title = '';
    this.listeners = {};
    this.classList = { add() {}, remove() {}, contains: () => false };
  }
  get isConnected() {
    let p = this;
    while (p.parent) p = p.parent;
    return p.tagName === 'BODY' || p.tagName === 'HEAD';
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') { this.textContent += n; continue; }
      if (!n) continue;
      if (n.parent) n.remove();
      n.parent = this;
      this.children.push(n);
    }
  }
  appendChild(n) { this.append(n); return n; }
  prepend(n) {
    if (!n) return;
    if (n.parent) n.remove();
    n.parent = this;
    this.children.unshift(n);
  }
  remove() {
    if (!this.parent) return;
    const i = this.parent.children.indexOf(this);
    if (i >= 0) this.parent.children.splice(i, 1);
    this.parent = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  matches(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
    if (sel.startsWith('[data-fr=')) return this.dataset.fr === sel.slice(10, -2);
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }
  querySelector(sel) {
    const parts = sel.trim().split(/\s+/);
    const find = (node, idx) => {
      for (const c of node.children) {
        if (c.matches(parts[idx])) {
          if (idx === parts.length - 1) return c;
          const sub = find(c, idx + 1);
          if (sub) return sub;
        }
        const deep = find(c, idx);
        if (deep) return deep;
      }
      return null;
    };
    return find(this, 0);
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function mountFirstRunPrep({ onboardingResult = { handled: false, silentPrep: true }, prepState = null, invoke = () => ({ ok: true }) } = {}) {
  const body = new MiniEl('body');
  const head = new MiniEl('head');
  const events = {};
  const winListeners = {};
  const calls = [];
  const doc = {
    readyState: 'complete',
    body,
    head,
    createElement: tag => new MiniEl(tag),
    getElementById: id => body.querySelector('#' + id) || head.querySelector('#' + id),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener() {},
    __envCheck: { openCalls: 0, open() { this.openCalls += 1; } },
  };
  const ipcRenderer = {
    on: (ch, fn) => { (events[ch] ||= []).push(fn); },
    emit(ch, ...args) { for (const fn of events[ch] || []) fn(...args); },
    invoke: async (ch, arg) => {
      calls.push([ch, arg]);
      if (ch === 'first-run:state') {
        return {
          mode: 'full',
          layout: [
            { name: '工具', rows: [{ id: 'codeagent', label: 'CodeAgent' }, { id: 'git-bash', label: 'Git Bash' }] },
            { name: '账号与区域', rows: [{ id: 'login', label: 'CodeAgent 登录' }, { id: 'w3', label: 'w3 免密登录（xGate）' }] },
            { name: '模型', rows: [{ id: 'proxy', label: '公司模型通道' }, { id: 'hello', label: '验证模型能否回答' }] },
          ],
        };
      }
      if (ch === 'first-run:start') return { ok: true };
      return invoke(ch, arg);
    },
  };
  const localRequire = name => {
    if (name === 'electron') return { ipcRenderer };
    if (name === './onboarding') return { begin: async () => onboardingResult };
    if (name === '../core/first-run-prep') return { ...require('../core/first-run-prep'), readState: () => prepState };
    if (name === '../core/data-dir') return { getHubDataDir: () => 'unused' };
    if (name === '../core/distribution') return { target: 'company', editionVersion: '5.6.379' };
    if (name === './download-progress-view') return { mount: () => () => {} };
    if (name === './codeagent-install-client') {
      // 每个挂载上下文使用独立 client 实例，避免跨用例共享单例
      const real = require('../renderer/codeagent-install-client');
      const inst = real.createCodeAgentInstallClient({ ipcRenderer });
      return { ...real, sharedClient: () => inst };
    }
    throw new Error('Unexpected require: ' + name);
  };
  const storage = new Map();
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'first-run-prep.js'), 'utf8');
  vm.runInNewContext(src, {
    document: doc,
    window: win,
    require: localRequire,
    console,
    queueMicrotask,
    localStorage: { getItem: k => storage.get(k) || '', setItem: (k, v) => storage.set(k, v) },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    Date,
  }, { filename: '../renderer/first-run-prep.js' });
  const emitEvent = (ch, ...args) => ipcRenderer.emit(ch, ...args);
  return { body, doc, win, events: { 'first-run:event': (...a) => emitEvent('first-run:event', ...a), 'codeagent-install:state': (...a) => emitEvent('codeagent-install:state', ...a) }, winListeners, calls, storage };
}

const flush = () => new Promise(r => setImmediate(r));

test('2-A onboarding.begin 与 pick(full) 返回 silentPrep: true（含首启选第3张与未落盘重开续静默）', async () => {
  // 1) 首启选第 3 张卡「我是老用户 / 想看全部功能」
  const body = new MiniEl('body');
  const head = new MiniEl('head');
  const doc = {
    body,
    head,
    createElement: tag => new MiniEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const ipc = {
    on() {},
    removeListener() {},
    invoke: async ch => {
      if (ch === 'onboarding:answer') return { ok: true, layout: 'full' };
      return {};
    },
  };
  const ui = onboardingUi.createUi({ doc, win: {}, ipcRenderer: ipc, isCompany: true, claim: false, sessions: 0, prepMode: 'full' });
  const pending = ui.run();
  await ui.pick('full');
  const res = await pending;
  assert.deepEqual(res, { handled: false, silentPrep: true });

  // 2) 上次选过 full 但后台检查没落盘前关闭窗口，重开时 onboarding:state 返回 answered=true, choice=full, prepMode=full
  const ipcResume = {
    invoke: async ch => {
      if (ch === 'get-sessions') return [];
      if (ch === 'onboarding:state') return { show: false, answered: true, choice: 'full', layout: 'full', prepMode: 'full', resume: '' };
      return {};
    },
  };
  const res2 = await onboardingUi.begin({ ipcRenderer: ipcResume, document: doc, window: {} });
  assert.deepEqual(res2, { handled: false, silentPrep: true });

  // 3) 非 full（或非首启 prepMode='none'）不误开 silentPrep
  const ipcNone = {
    invoke: async ch => {
      if (ch === 'get-sessions') return [];
      if (ch === 'onboarding:state') return { show: false, answered: true, choice: 'full', layout: 'full', prepMode: 'none', resume: '' };
      return {};
    },
  };
  const res3 = await onboardingUi.begin({ ipcRenderer: ipcNone, document: doc, window: {} });
  assert.deepEqual(res3, { handled: false, silentPrep: false });
});

test('2-A 静默模式：不弹 21 行全屏遮罩，全通过或仅 warn/off/hold 时完全静默不出提示条', async () => {
  const f = mountFirstRunPrep();
  await flush();
  assert.equal(f.body.querySelector('#first-run-prep'), null, '不创建全屏准备页');
  assert.equal(f.win.__firstRunPrep.isSilent(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(([ch]) => ch === 'first-run:start'))), [['first-run:start', { mode: 'full' }]]);

  // 推送 ok / off / warn（如 w3 超时提醒）
  f.events['first-run:event']({}, { type: 'row', row: { id: 'codeagent', status: 'ok', detail: '已找到' } });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'login', status: 'ok', detail: '已登录' } });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'w3', status: 'warn', detail: '8 秒内未能确认结果' } });
  f.events['first-run:event']({}, { type: 'done', problems: [], held: [] });

  assert.equal(f.body.querySelector('#first-run-prep'), null);
  assert.equal(f.body.querySelector('.fr-strip'), null, '无真故障时右下角不出任何条');
});

test('2-A 静默模式：发现真故障（CodeAgent 未登录）右下角出单行可关提示，一键登录后回焦点自动静默重查并收起', async () => {
  const f = mountFirstRunPrep();
  await flush();
  f.events['first-run:event']({}, {
    type: 'row',
    row: { id: 'login', status: 'bad', detail: '还没登录', fixes: [{ label: '一键登录', act: 'codeagent-login' }, { label: '重新检查', act: 'recheck' }] },
  });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'proxy', status: 'hold', detail: '等登录好' } });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'w3', status: 'warn', detail: '未开启免密' } });
  f.events['first-run:event']({}, { type: 'done', problems: ['login'], held: ['proxy'] });

  assert.equal(f.body.querySelector('#first-run-prep'), null, '仍不弹全屏页');
  const strip = f.body.querySelector('.fr-strip');
  assert.ok(strip, '右下角出紧凑故障条');
  assert.match(strip.className, /fr-strip-silent/);
  assert.equal(strip.querySelector('.fr-strip-title').textContent, 'CodeAgent 还没登录');
  const fixBtn = strip.querySelector('.fr-fix');
  assert.equal(fixBtn.textContent, '一键登录');
  assert.ok(strip.querySelector('.fr-strip-x'), '有关闭按钮 ×');

  // 点击「一键登录」→ 就地调个人登录接口，不弹全屏
  await fixBtn.onclick();
  assert.equal(f.calls.some(([ch]) => ch === 'codeagent-pool:personal-login'), true);
  assert.equal(f.body.querySelector('#first-run-prep'), null);
  assert.equal(strip.querySelector('.fr-strip-msg').hidden, false);

  // 回到窗口焦点 → 自动静默重查一次
  for (const fn of f.winListeners.focus || []) fn();
  for (const fn of f.winListeners.focus || []) fn();
  assert.equal(f.calls.filter(([ch]) => ch === 'first-run:start').length, 2, '只自动重查一次');
  assert.equal(f.body.querySelector('#first-run-prep'), null, '重查保持静默不弹全屏');

  // 重查结果：已登录，0 真故障 → 自动收起提示条
  f.events['first-run:event']({}, { type: 'start', groups: [] });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'login', status: 'ok', detail: '已登录' } });
  f.events['first-run:event']({}, { type: 'done', problems: [], held: [] });
  assert.equal(f.body.querySelector('.fr-strip'), null, '修好后自动收起提示条');
});

test('2-A 静默模式：多故障显示主根因+「另有 N 项」与「查看详情」，点 × 关闭后不再复弹', async () => {
  const f = mountFirstRunPrep();
  await flush();
  f.events['first-run:event']({}, { type: 'row', row: { id: 'git-bash', status: 'bad', detail: '没找到', fixes: [{ label: '一键安装', act: 'git-install' }] } });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'login', status: 'bad', detail: '还没登录', fixes: [{ label: '一键登录', act: 'codeagent-login' }] } });
  f.events['first-run:event']({}, { type: 'done', problems: ['git-bash', 'login'], held: [] });

  const strip = f.body.querySelector('.fr-strip');
  assert.equal(strip.querySelector('.fr-strip-title').textContent, 'CodeAgent 还没登录（另有 1 项）');
  assert.equal(strip.querySelector('.fr-fix').textContent, '一键登录');
  assert.equal(strip.querySelector('.fr-link').textContent, '查看详情');

  // 用户点 × 关闭 → 不再重弹
  strip.querySelector('.fr-strip-x').onclick();
  assert.equal(f.body.querySelector('.fr-strip'), null);
  f.events['first-run:event']({}, { type: 'done', problems: ['git-bash', 'login'], held: [] });
  assert.equal(f.body.querySelector('.fr-strip'), null, '用户主动关闭后同轮不再复弹');
});

test('2-A（Codex P1-1 R2 闭环）：缺少 CodeAgent 主按钮一键安装，等待下载时点「查看详情」不锁死按钮，正常推送 done 只重查一次', async () => {
  // 场景 A：一键安装 → 等待官方下载 → 点「查看详情」→ 详情页「已装，手动选择」按钮必须可点（不被 fixingRows 锁死）
  const savedPrep = {
    at: 1,
    problems: ['codeagent'],
    rows: {
      codeagent: {
        id: 'codeagent',
        status: 'bad',
        detail: '没找到 CodeAgent',
        fixes: [{ label: '已装，手动选择', act: 'open-codeagent' }, { label: '重新检查', act: 'recheck' }],
      },
    },
  };
  // 让 MiniEl 在 drawFull 里能渲染结构（h3/.fr-hint/.fr-list/.fr-sum/.fr-go/.fr-bar i）
  const origInner = Object.getOwnPropertyDescriptor(MiniEl.prototype, 'innerHTML');
  const fA = mountFirstRunPrep({
    prepState: savedPrep,
    invoke: async ch => {
      if (ch === 'codeagent-install:start') return { phase: 'need-download', downloadPage: 'https://example.invalid/download/' };
      if (ch === 'codeagent-install:open-official') return { ok: true };
      return { ok: true };
    },
  });
  // 让 drawFull 里的 #first-run-prep 支持 querySelector
  const origCreate = fA.doc.createElement;
  fA.doc.createElement = tag => {
    const n = origCreate(tag);
    Object.defineProperty(n, 'innerHTML', {
      set() {
        for (const cls of ['fr-card', 'fr-bar', 'fr-list', 'fr-foot', 'fr-sum', 'fr-go', 'fr-hint']) { const c = origCreate('div'); c.className = cls; n.append(c); }
        n.append(origCreate('h3'));
        n.querySelector('.fr-bar').append(origCreate('i'));
      },
      get() { return ''; },
    });
    return n;
  };
  await flush();
  fA.events['first-run:event']({}, {
    type: 'row',
    row: { id: 'codeagent', status: 'bad', detail: '没找到 CodeAgent', fixes: [{ label: '已装，手动选择', act: 'open-codeagent' }, { label: '手动指定', act: 'harness-pick' }, { label: '重新检查', act: 'recheck' }] },
  });
  fA.events['first-run:event']({}, { type: 'done', problems: ['codeagent'], held: ['login', 'models'] });

  const stripA = fA.body.querySelector('.fr-strip');
  assert.equal(stripA.querySelector('.fr-strip-title').textContent, '没找到 CodeAgent');
  assert.equal(stripA.querySelector('.fr-fix').textContent, '一键安装 CodeAgent');
  assert.equal(stripA.querySelector('.fr-link').textContent, '查看详情');

  const clickA = stripA.querySelector('.fr-fix').onclick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(fA.calls.some(([ch]) => ch === 'codeagent-install:start'), true);
  assert.equal(fA.calls.some(([ch]) => ch === 'codeagent-install:open-official'), true);
  // 正在等待下载时点「查看详情」
  stripA.querySelector('.fr-link').onclick();
  await clickA; // 必须立即解除等待，不挂死！
  const detailFixes = fA.body.querySelectorAll('.fr-fix');
  assert.ok(detailFixes.length >= 1, '详情页渲染了修复按钮');
  for (const b of detailFixes) {
    assert.equal(b.disabled, false, '查看详情后手动修复按钮绝不锁死');
    assert.notEqual(b.textContent, '处理中…');
  }

  // 场景 B：一键安装 → 等待官方下载 → 真实推送 codeagent-install:state done → first-run:start 总计只调 2 次（首查 1 + 复检 1，绝不重复 3 次）
  const fB = mountFirstRunPrep({
    invoke: async ch => {
      if (ch === 'codeagent-install:start') return { phase: 'need-download', downloadPage: 'https://example.invalid/download/' };
      if (ch === 'codeagent-install:open-official') return { ok: true };
      return { ok: true };
    },
  });
  await flush();
  fB.events['first-run:event']({}, { type: 'row', row: { id: 'codeagent', status: 'bad', detail: '没找到', fixes: [{ label: '已装，手动选择', act: 'open-codeagent' }] } });
  fB.events['first-run:event']({}, { type: 'done', problems: ['codeagent'], held: [] });
  const clickB = fB.body.querySelector('.fr-strip').querySelector('.fr-fix').onclick();
  await new Promise(r => setTimeout(r, 20));
  fB.events['codeagent-install:state']({}, { phase: 'done', message: 'CodeAgent 已安装完成' });
  await clickB;
  await new Promise(r => setTimeout(r, 10));
  assert.equal(fB.calls.filter(([ch]) => ch === 'first-run:start').length, 2, '安装完成后只触发一次复检（总计 2 次，不重复排入补跑）');
});

test('2-A（Claude 建议 #1/#2）：仅 warn 结束时同步记下本版 envCheck 标记，静默修复失败不提不存在的「跳过」', async () => {
  const f1 = mountFirstRunPrep();
  await flush();
  f1.events['first-run:event']({}, { type: 'row', row: { id: 'w3', status: 'warn', detail: '未开启免密' } });
  f1.events['first-run:event']({}, { type: 'done', problems: [], held: [] });
  assert.equal(f1.storage.get('hub:envCheck:hintVersion'), '5.6.379');

  const f2 = mountFirstRunPrep({ invoke: async () => ({ ok: false, error: '登录窗口被拦' }) });
  await flush();
  f2.events['first-run:event']({}, { type: 'row', row: { id: 'login', status: 'bad', detail: '还没登录', fixes: [{ label: '一键登录', act: 'codeagent-login' }] } });
  f2.events['first-run:event']({}, { type: 'done', problems: ['login'], held: [] });
  const strip = f2.body.querySelector('.fr-strip');
  await strip.querySelector('.fr-fix').onclick();
  const msg = strip.querySelector('.fr-strip-msg').textContent;
  assert.match(msg, /登录窗口被拦/);
  assert.doesNotMatch(msg, /跳过/, '静默条错误文案不提不存在的「跳过」');
});

test('2-A 协调 env-check.js：静默检查结束时不重复在首页插「体检发现 N 项准备未完成」', () => {
  const envSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'env-check.js'), 'utf8');
  assert.match(envSrc, /!window\.__firstRunPrep\?\.isSilent\?\.\(\)/);
});
