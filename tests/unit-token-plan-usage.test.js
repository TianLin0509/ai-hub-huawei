'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.className = '';
      this.textContent = '';
      this.title = '';
      this.type = '';
      this.hidden = false;
      this.dataset = {};
      this.style = {};
      this.attributes = {};
      this.children = [];
      this.listeners = {};
      this.parentNode = null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter(c => c !== this);
      this.parentNode = null;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] || [];
      this.listeners[type].push(fn);
    }
    walk(fn) {
      fn(this);
      for (const c of this.children) c.walk(fn);
    }
  }
  return {
    document: {
      createElement: tag => new FakeElement(tag),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    root: new FakeElement('div'),
  };
}

test('包4#1 删除验证：token-plan-usage.js 文件已删除且主进程无轮询、无 IPC 注册', async () => {
  assert.equal(
    fs.existsSync(path.join(ROOT, 'main', 'usage', 'token-plan-usage.js')),
    false,
    'main/usage/token-plan-usage.js 应已删除'
  );

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.doesNotMatch(mainSrc, /token-plan-usage/, 'main.js 不应引用 token-plan-usage');
  assert.doesNotMatch(mainSrc, /refreshTokenPlanUsage|recheckTokenPlanUsage|tokenPlanUsage|tokenPlanPoller/, 'main.js 不应保留百炼用量轮询函数或实例');
  assert.doesNotMatch(mainSrc, /HUB_TOKEN_PLAN_POLL_MS/, 'main.js 不应保留百炼轮询间隔环境变量');
  assert.match(mainSrc, /delete\s+safe\.tokenPlan\b/, 'loadUsageCacheForCurrentConfig 应剔除老用户缓存里残留的 tokenPlan 字段');

  // IPC 处理器不注册百炼 Token Plan 刷新，显式传 tokenPlan 被拒绝
  const handlers = new Map();
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  const { registerUsageIpc } = require('../main/ipc/usage-handlers');
  registerUsageIpc(ipcMain, {
    clearCodexJsonlCache: () => {},
    loadUsageCacheForCurrentConfig: () => ({ claude: null, codex: null }),
    refreshClaudeAccountUsage: async () => null,
    refreshCodexAccountUsage: async () => null,
    refreshDeepSeekAccountBalance: async () => null,
    refreshKimiAccountUsage: async () => null,
    refreshAntigravityUsage: async () => null,
    scanAgentSessions: async () => ({}),
  });

  for (const name of handlers.keys()) {
    assert.doesNotMatch(name, /token-?plan|bailian/i, `主进程不应注册百炼相关 IPC: ${name}`);
  }
  await assert.rejects(
    () => handlers.get('refresh-usage-now')({}, 'tokenPlan'),
    /不支持的刷新提供方/,
    'refresh-usage-now 应拒绝已移除的 tokenPlan 提供方'
  );
  const full = await handlers.get('refresh-usage-now')({});
  assert.equal(Object.prototype.hasOwnProperty.call(full.providerResults || {}, 'tokenPlan'), false);
});

test('包4#1 删除验证：60 秒模拟周期内 0 次 bailian/bl 相关 execFile 子进程', async t => {
  const execCalls = [];
  const origExecFile = childProcess.execFile;
  childProcess.execFile = function stubExecFile(file, args, ...rest) {
    execCalls.push({ file: String(file || ''), args: Array.isArray(args) ? args.map(String) : [] });
    return origExecFile.call(this, file, args, ...rest);
  };
  t.after(() => { childProcess.execFile = origExecFile; });

  const handlers = new Map();
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  const { registerUsageIpc } = require('../main/ipc/usage-handlers');
  registerUsageIpc(ipcMain, {
    clearCodexJsonlCache: () => {},
    loadUsageCacheForCurrentConfig: () => ({ claude: null, codex: null }),
    refreshClaudeAccountUsage: async () => null,
    refreshCodexAccountUsage: async () => null,
    refreshDeepSeekAccountBalance: async () => null,
    refreshKimiAccountUsage: async () => null,
    refreshAntigravityUsage: async () => null,
    scanAgentSessions: async () => ({}),
  });

  // 模拟 65 秒内连续 13 次每 5 秒触发用量缓存读取与刷新
  for (let i = 0; i < 13; i++) {
    handlers.get('get-usage-cache')({});
    await handlers.get('refresh-usage-now')({});
  }
  const bailianCalls = execCalls.filter(c => /bailian|\bbl(\.cmd|\.exe)?$/i.test(c.file) || c.args.some(a => /bailian|tokenplan/i.test(a)));
  assert.equal(bailianCalls.length, 0, '60 秒+ 周期内不应触发任何百炼相关 execFile');
});

test('包4#1 删除验证：界面无百炼 Token Plan 入口（侧栏用量、账号中心、样式均已移除）', () => {
  const { document, root } = createFakeDom();
  const { createSidebarAccountUsage } = require('../renderer/sidebar-account-usage');
  const sidebar = createSidebarAccountUsage({
    document,
    root,
    refresh: async () => {},
    formatAge: () => '刚刚',
    formatBalance: () => '—',
    freshness: () => 'fresh',
  });
  sidebar.render({
    claude: {},
    codex: {},
    deepseek: {},
    antigravity: {},
    // 即使传入残留的 tokenPlan 快照也不应渲染入口
    tokenPlan: { usage7d: { pct: 12 }, lastSeen: Date.now() },
  }, {});

  const providers = [];
  const texts = [];
  root.walk(node => {
    if (node.dataset?.provider) providers.push(node.dataset.provider);
    if (node.textContent) texts.push(node.textContent);
    assert.doesNotMatch(node.className || '', /token-plan-icon/);
  });
  assert.equal(providers.includes('tokenPlan'), false, '侧栏用量不应包含 tokenPlan 入口');
  assert.equal(texts.some(t => /Token Plan|百炼/.test(t)), false, '侧栏用量不应出现百炼/Token Plan 文案');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ac-notp-'));
  try {
    const { AccountCenter } = require('../core/account-center');
    const ac = new AccountCenter({
      dataDir: tmpDir,
      homeDir: tmpDir,
      getConfig: () => ({}),
      adapter: { check: async () => ({ state: 'unknown' }) },
    });
    const rows = ac.baseConnections();
    assert.equal(rows.some(r => r.id === 'token-plan' || r.provider === 'token-plan' || /百炼/.test(r.name || '')), false,
      '账号中心不应再列出百炼 · Token Plan 入口');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  for (const rel of ['renderer/styles/sidebar-v2.css', 'renderer/styles/status-dashboard.css', 'renderer/community.css']) {
    const css = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(css, /tokenPlan|token-plan-icon/, `${rel} 不应残留 tokenPlan 样式`);
  }
});

test('包4#1 老用户兼容：残留设置项、旧缓存与旧 token-plan 适配器调用均忽略不报错', async () => {
  // 1. 渲染端用量控制器收到旧缓存/推送里的 tokenPlan 字段时忽略不报错
  const { createAccountUsageController } = require('../renderer/account-usage-controller');
  const { document } = createFakeDom();
  const ctrl = createAccountUsageController({
    document,
    ipcRenderer: { invoke: async () => ({}) },
    sessions: new Map(),
    escapeHtml: s => String(s || ''),
    setIntervalFn: () => 0,
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
  });
  assert.doesNotThrow(() => {
    ctrl.applyUsageCache({ tokenPlan: { usage7d: { pct: 50 }, observedAt: 12345 }, claude: null });
    ctrl.recordAgentUsage({ tokenPlan: { usage7d: { pct: 60 }, observedAt: 23456 } });
  });
  await new Promise(r => setImmediate(r));
  assert.equal(Object.prototype.hasOwnProperty.call(ctrl.getSnapshot(), 'tokenPlan'), false);

  // 2. 老用户 config.json 含残留百炼设置项 + account-adapters 收到旧 token-plan 行时均忽略不报错
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-legacy-tp-'));
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  try {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
      tokenPlanUsage: { enabled: true, pollMs: 60000 },
      bailianConfigDir: '/legacy/.bailian',
      bailianCliPath: '/legacy/bailian.mjs',
    }));
    process.env.CLAUDE_HUB_DATA_DIR = tmpDir;
    const hubConfig = require('../core/hub-config');
    hubConfig.clearConfigCache?.();
    assert.doesNotThrow(() => hubConfig.getConfig(), '老用户配置含残留百炼字段时读配置不应报错');

    const { createAccountAdapters } = require('../core/account-adapters');
    const adapters = createAccountAdapters({
      dataDir: tmpDir,
      homeDir: tmpDir,
      env: {},
      getConfig: () => ({ tokenPlanUsage: { enabled: true }, bailianConfigDir: '/legacy/.bailian' }),
      runImpl: async () => { throw new Error('不应执行任何外部子进程'); },
    });
    const res = await adapters.check({ id: 'token-plan', provider: 'token-plan', action: 'login' });
    assert.equal(res.state, 'unknown');
    assert.equal(adapters.resumeLogin({ id: 'token-plan', provider: 'token-plan' }), undefined);
  } finally {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    try { require('../core/hub-config').clearConfigCache?.(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
