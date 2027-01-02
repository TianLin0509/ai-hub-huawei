'use strict';

// 方向 9b 自动化回归测试（含 5 项独立审查 P1「旧错必败、新码必过」回归）：
// 1. 统一模型池只读聚合，验证绝不改动任何原有 CLI 独立配置文件（含 ~/.cac 真实目录、自配与不可用模型）；
// 2. 按 provider + modelId 自定义上下文窗口覆盖（4,096 ～ 2,000,000）：生效、非法值拒绝、留空还原内置值；
// 3. 上下文进度条、侧栏详情与 Claude 兜底在 PTY 无 contextUsed、used===0、transcript 清空还原、withStatusWindow 下的精准行为；
// 4. CodeAgent Credit 额度与忙闲状态：有数据渲染、无数据/损坏静默隐藏、过期闲时不压过今日忙时 Stats、反代归属与共享号池隔离；
// 5. IPC 闭环、公司版只读默认模型口径、面板草稿保活/焦点恢复与 noticeTimer 不重绘。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pool = require('../core/unified-model-pool');
const summary = require('../core/session-status-summary');
const claudeFallback = require('../core/claude-context-fallback');
const sessionDetails = require('../renderer/session-details');
const companyRouteView = require('../renderer/company-route-view');
const creditUi = require('../renderer/codeagent-credit-status');
const poolPanel = require('../renderer/unified-model-pool-panel');

function makeTempFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ump-test-'));
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  const hubConfig = require('../core/hub-config');
  hubConfig.clearConfigCache();
  pool.setRuntimeContextOverrides({});
  companyRouteView.updateStatus({ shared: false, sessionAccounts: {}, sessionAccountIds: {} });

  t.after(() => {
    pool.setRuntimeContextOverrides({});
    companyRouteView.updateStatus({ shared: false, sessionAccounts: {}, sessionAccountIds: {} });
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    hubConfig.clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, dataDir, homeDir, hubConfig };
}

function makeFakeElement(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    hidden: false,
    title: '',
    type: '',
    value: '',
    dataset: {},
    attrs: {},
    listeners: {},
    innerHTML: '',
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; if (k === 'title') this.title = ''; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    dispatch(type, event) { for (const fn of this.listeners[type] || []) fn(event); },
    contains(other) { return other === this; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  return el;
}

test('1. 统一模型池聚合只读展示，零改动原有 CLI 独立配置，并正确读取 ~/.cac 凭证、自配与不可用模型（P1-2）', (t) => {
  const { dataDir, homeDir } = makeTempFixture(t);

  // 准备模拟的各 CLI 独立配置文件（Claude / Codex / CodeAgent ~/.cac / DSH）
  const claudeDir = path.join(homeDir, '.claude');
  const codexDir = path.join(homeDir, '.codex');
  const cacDir = path.join(homeDir, '.cac');
  const dshDir = path.join(homeDir, '.dsh');
  for (const dir of [claudeDir, codexDir, cacDir, dshDir]) fs.mkdirSync(dir, { recursive: true });

  const claudeSettingsFile = path.join(claudeDir, 'settings.json');
  const claudeStateFile = path.join(homeDir, '.claude.json');
  const codexConfigFile = path.join(codexDir, 'config.toml');
  const codexCacheFile = path.join(codexDir, 'models_cache.json');
  const caSettingsFile = path.join(cacDir, 'settings.json');
  const caCredsFile = path.join(cacDir, '.credentials.json');
  const dshConfigFile = path.join(dshDir, 'config.yaml');

  const originals = new Map([
    [claudeSettingsFile, JSON.stringify({ model: 'claude-opus-5', env: { USER_KEEP: '1' } }, null, 2)],
    [claudeStateFile, JSON.stringify({ additionalModelOptionsCache: [{ value: 'claude-sonnet-4-6', description: 'Cached' }] })],
    [codexConfigFile, 'model = "gpt-5.6-sol"\nreasoning_effort = "high"\n'],
    [codexCacheFile, JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol', context_window: 1000000, max_context_window: 1000000 }] })],
    // ~/.cac/settings.json 含用户自配供应商模型（按官方 enterprise.providers.<name>.mainModel 结构）
    [caSettingsFile, JSON.stringify({
      model: 'GLM-5.2-WX-Auto',
      enterprise: {
        providers: {
          customgw: {
            mainModel: 'custom-cac-model',
          },
        },
      },
    })],
    // ~/.cac/.credentials.json 含有效 CodeAgent 登录结构（零真实令牌）
    [caCredsFile, JSON.stringify({
      devUCOAuth: { accountId: 'example_user', accessToken: 'fake-token-for-test' },
    })],
    [dshConfigFile, 'provider: local-keep\nmodel: custom-dsh-model\n'],
  ]);
  for (const [file, content] of originals) fs.writeFileSync(file, content, 'utf8');

  // 写入一份只读 CodeAgent 探测缓存（含可用模型与不可用供应商模型）
  const caPoolDir = path.join(dataDir, 'codeagent-pool');
  fs.mkdirSync(caPoolDir, { recursive: true });
  require('../core/codeagent-model-probe').writeProbed(
    require('../core/codeagent-pool').personalModelsFile(dataDir),
    {
      source: 'serve',
      models: ['GLM-5.2-WX-Auto'],
      details: [{ id: 'GLM-5.2-WX-Auto', contextWindow: 200000 }],
      skipped: [{ id: 'vip', label: 'VIP', status: 'disabled', modelIds: ['disabled-provider-model'] }],
    }
  );

  const snap = pool.collectUnifiedModelPool({
    config: {
      defaultModels: { claude: 'claude-sonnet-4-6' },
      modelContextOverrides: { codex: { 'gpt-5.6-sol': 512000 } },
    },
    dataDir,
    homeDir,
    env: { CODEX_HOME: codexDir },
    isCompany: false,
  });

  assert.equal(snap.ok, true);
  assert.equal(snap.readOnlyCliConfig, true);
  assert.ok(snap.groups.some(g => g.id === 'claude'));
  assert.ok(snap.groups.some(g => g.id === 'codex'));
  assert.ok(snap.groups.some(g => g.id === 'codeagent'));

  // P1-2 核心断言：必须从 ~/.cac 认出个人已登录凭证（statusLabel === '可用'），并读出自配模型与置灰不可用模型
  const caGroup = snap.groups.find(g => g.id === 'codeagent');
  assert.equal(caGroup.status, 'ready');
  assert.equal(caGroup.statusLabel, '可用');
  const customModel = caGroup.models.find(m => m.modelId === 'custom-cac-model');
  assert.ok(customModel, '应读取 ~/.cac/settings.json 里的自配模型');
  assert.equal(customModel.sourceType, 'local-cli');
  const unavailableModel = caGroup.models.find(m => m.modelId === 'disabled-provider-model');
  assert.ok(unavailableModel, '应包含 includeUnavailable: true 返回的不可用模型');
  assert.equal(unavailableModel.status, 'unavailable');
  assert.equal(unavailableModel.canSetDefault, false);

  const codexGroup = snap.groups.find(g => g.id === 'codex');
  const sol = codexGroup.models.find(m => m.modelId === 'gpt-5.6-sol');
  assert.equal(sol.builtinContextWindow, 1000000);
  assert.equal(sol.overrideContextWindow, 512000);
  assert.equal(sol.effectiveContextWindow, 512000);
  assert.equal(sol.hasOverride, true);

  const claudeGroup = snap.groups.find(g => g.id === 'claude');
  const sonnet = claudeGroup.models.find(m => m.modelId === 'claude-sonnet-4-6');
  assert.equal(sonnet.isDefault, true);
  assert.equal(sonnet.builtinContextWindow, 200000);
  assert.equal(sonnet.hasOverride, false);

  // 核心断言：全部外部 CLI 原有配置文件字节级 100% 未被改动！
  for (const [file, before] of originals) {
    assert.equal(fs.readFileSync(file, 'utf8'), before, `不应修改 CLI 配置文件：${file}`);
  }
});

test('2. 自定义上下文窗口覆盖校验：4,096–2,000,000 合法生效、非法拒绝、留空还原', () => {
  assert.equal(pool.parseContextWindowOverride(4096), 4096);
  assert.equal(pool.parseContextWindowOverride(2000000), 2000000);
  assert.equal(pool.parseContextWindowOverride('4,096'), 4096);
  assert.equal(pool.parseContextWindowOverride('128K'), 128000);
  assert.equal(pool.parseContextWindowOverride('1.5M'), 1500000);
  assert.equal(pool.parseContextWindowOverride(' 262144 '), 262144);

  for (const clear of [null, undefined, '', '   ', 'auto', 'AUTO', '自动']) {
    assert.equal(pool.parseContextWindowOverride(clear), null);
  }

  for (const bad of [0, -1, 4095, 2000001, 4096.5, NaN, Infinity, true, {}, [], '0', '4K', '3M', '1e5', '128K+1', 'abc', '1.1234K']) {
    assert.throws(() => pool.parseContextWindowOverride(bad), /4,096/, `应拒绝非法值：${String(bad)}`);
  }

  const base = {
    proxy: { http: 'http://127.0.0.1:7890' },
    models: { defaults: { claude: 'claude-opus-5' } },
    providers: { claude: { backend: 'subscription' } },
  };
  const updated = pool.withModelContextOverrideInJson(base, {
    provider: 'claude-resume',
    modelId: 'claude-sonnet-4-6',
    contextWindow: '512K',
  });
  assert.deepEqual(updated.models.contextOverrides, { claude: { 'claude-sonnet-4-6': 512000 } });
  assert.deepEqual(updated.models.defaults, { claude: 'claude-opus-5' });
  assert.deepEqual(updated.proxy, base.proxy);
  assert.equal(base.models.contextOverrides, undefined, '原对象保持不可变');

  assert.equal(pool.resolveModelContextOverride(updated.models.contextOverrides, 'CLAUDE', 'Claude-Sonnet-4-6'), 512000);
  const dshUpdated = pool.withModelContextOverrideInJson(updated, {
    provider: 'dsh',
    modelId: 'deepseek-v4.1-flash',
    contextWindow: 131072,
  });
  assert.equal(pool.resolveModelContextOverride(dshUpdated.models.contextOverrides, 'deepseek-acp', 'deepseek-v4.1-flash'), 131072);

  assert.throws(() => pool.withModelContextOverrideInJson(base, { provider: '__proto__', modelId: 'x', contextWindow: 8192 }));
  assert.throws(() => pool.withModelContextOverrideInJson(base, { provider: 'claude', modelId: 'constructor', contextWindow: 8192 }));
  assert.throws(() => pool.withModelContextOverrideInJson(base, { provider: 'claude', modelId: 'bad\nmodel', contextWindow: 8192 }));

  const cleared = pool.withModelContextOverrideInJson(updated, {
    provider: 'claude',
    modelId: 'claude-sonnet-4-6',
    contextWindow: '',
  });
  assert.equal(cleared.models.contextOverrides, undefined);
  assert.deepEqual(cleared.models.defaults, { claude: 'claude-opus-5' });
});

test('3. 上下文覆写与清空还原：PTY 无 contextUsed 不消失、used===0 为 0%、transcript 还原与 session-details 一致（P1-1）', (t) => {
  t.after(() => pool.setRuntimeContextOverrides({}));
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const modelShort = m => m.displayName || m.id;

  // 3a. 常规会话设覆盖立即生效、清空还原
  const session = {
    id: 's-claude',
    kind: 'claude',
    currentModel: { id: 'custom-model-x' },
    contextUsed: 50000,
    contextPct: 25,
    contextMax: 200000,
  };
  assert.equal(summary.sessionContextLeft(session), 75);
  assert.equal(summary.composerContextRing(session).percent, 25);
  assert.equal(claudeFallback.contextWindowFor(session), 200000);

  pool.setRuntimeContextOverrides({ claude: { 'custom-model-x': 100000 } });
  assert.equal(summary.sessionContextLeft(session), 50);
  const overrideRing = summary.composerContextRing(session);
  assert.equal(overrideRing.percent, 50);
  assert.equal(overrideRing.overridden, true);
  assert.match(overrideRing.title, /自定义上下文上限 100,000 tokens/);
  // session-details 同步显示 50% 与自定义窗口，绝不出现 25% + 100K 的矛盾
  const detailsOverridden = sessionDetails.detailsHtml(session, { escapeHtml: esc, modelShort });
  assert.match(detailsOverridden, /上下文 50%/);
  assert.match(detailsOverridden, /自定义上下文上限 100,000 tokens/);

  // 3b. P1-1：Codex / Gemini PTY 会话只有 contextPct、无 contextUsed，设覆盖后上下文环绝不能消失
  const codexPtyWithMax = { kind: 'codex', currentModel: { id: 'gpt-5.6-sol' }, contextPct: 40, contextMax: 200000 };
  const codexRingWithMax = summary.composerContextRing(codexPtyWithMax, {
    modelContextOverrides: { codex: { 'gpt-5.6-sol': 100000 } },
  });
  assert.equal(codexRingWithMax.visible, true);
  assert.equal(codexRingWithMax.percent, 80, '有 builtinCandidate 时按 (40/100)*200K/100K 折算为 80%');

  const geminiPtyNoMax = { kind: 'gemini', currentModel: { id: 'gemini-3.1-pro-high' }, contextPct: 35 };
  const geminiRingNoMax = summary.composerContextRing(geminiPtyNoMax, {
    modelContextOverrides: { gemini: { 'gemini-3.1-pro-high': 256000 } },
  });
  assert.equal(geminiRingNoMax.visible, true);
  assert.equal(geminiRingNoMax.percent, 35, '无 builtinCandidate 时保留原 rawPct，不让上下文环消失');

  // 3c. P1-1：显式 contextUsed === 0 时返回 0%（剩余 100%），不消失
  const zeroUsed = { kind: 'claude', currentModel: { id: 'custom-model-x' }, contextUsed: 0, contextPct: 0 };
  const zeroRing = summary.composerContextRing(zeroUsed);
  assert.equal(zeroRing.visible, true);
  assert.equal(zeroRing.percent, 0);
  assert.equal(summary.sessionContextLeft(zeroUsed), 100);

  // 3d. P1-1：withStatusWindow 遇到部分状态栏（contextMax: 0）时保持内置启动预算，不被自定义覆盖污染进 session.contextMax
  const proxyClaude = {
    kind: 'claude',
    companyRoute: 'proxy',
    currentModel: { id: 'custom-model-x' },
    contextMax: 326860,
  };
  const partialStatus = claudeFallback.withStatusWindow(proxyClaude, { contextMax: 0, contextUsed: 32686, contextPct: null });
  assert.equal(partialStatus.contextMax, 326860, 'withStatusWindow 必须保留反代启动预算，不写自定义覆盖 100000');

  // 3e. P1-1：claude-context-fallback.contextWindowFor 补齐 api-source:<companyGatewayId> 兜底
  const gwClaude = {
    kind: 'claude',
    companyRoute: 'proxy',
    companyUpstream: 'gateway',
    companyGatewayId: 'dept_gw',
    currentModel: { id: 'deepseek-v4.1-flash' },
    contextMax: 128000,
  };
  assert.equal(
    claudeFallback.contextWindowFor(gwClaude, { modelContextOverrides: { 'api-source:dept_gw': { 'deepseek-v4.1-flash': 256000 } } }),
    256000
  );

  // 3f. P1-1：Claude transcript 兜底会话覆盖生效写入 session.contextPct 后，清空覆盖并重算立刻还原 25%
  const transcriptSession = {
    id: 's-tx',
    kind: 'claude',
    currentModel: { id: 'custom-model-x' },
    contextSource: 'transcript',
    sessionUsage: { context: 50000 },
    contextMax: 200000,
  };
  const duringOverride = claudeFallback.transcriptContext(transcriptSession, transcriptSession.sessionUsage);
  Object.assign(transcriptSession, { contextPct: duringOverride.contextPct, contextUsed: duringOverride.contextUsed });
  assert.equal(transcriptSession.contextPct, 50);
  // 清空覆盖后重算 transcript，恢复 25%
  pool.setRuntimeContextOverrides({});
  const afterClear = claudeFallback.transcriptContext(transcriptSession, transcriptSession.sessionUsage);
  Object.assign(transcriptSession, { contextPct: afterClear.contextPct, contextUsed: afterClear.contextUsed });
  assert.equal(transcriptSession.contextPct, 25);
  assert.equal(summary.composerContextRing(transcriptSession).percent, 25);
  assert.match(sessionDetails.detailsHtml(transcriptSession, { escapeHtml: esc, modelShort }), /上下文 25%/);

  // 校验 renderer.js 收到 model-pool:context-overrides-changed 时确有重算 transcript 会话的接线
  const rendererSrc = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(rendererSrc, /ipcRenderer\.on\('model-pool:context-overrides-changed'[\s\S]{0,300}recomputeTranscriptContextSessions/);
});

test('4. CodeAgent Credit 忙闲判旧（P1-3）、反代归属与共享号池隔离（P1-4）及静默隐藏', (t) => {
  const { dataDir } = makeTempFixture(t);
  const now = Date.parse('2027-01-02T07:00:00Z'); // 北京时间 15:00

  // 4a. 空目录 / 损坏 JSON → 返回 null，UI 静默隐藏不报错
  assert.equal(pool.summarizeCodeAgentCredit({ dataDir, now }), null);
  assert.equal(creditUi.creditBadgeHtml(null), '');
  const badge = creditUi.createCodeAgentCreditBadge({
    document: { createElement: tag => makeFakeElement(tag) },
  });
  badge.update(null);
  assert.equal(badge.element.hidden, true);
  assert.equal(badge.element.textContent, '');

  const caDir = path.join(dataDir, 'codeagent-pool');
  fs.mkdirSync(caDir, { recursive: true });
  fs.writeFileSync(path.join(caDir, 'codeagent-usage.json'), '{not-json', 'utf8');
  fs.writeFileSync(path.join(caDir, 'quota-avoid.json'), 'broken', 'utf8');
  assert.equal(pool.summarizeCodeAgentCredit({ dataDir, now }), null);

  // 4b. P1-3（旧错必败）：前一天 19:00 的 idleDiscountUntil 已过且次日 14:00 忙时有最新 Stats 读数（剩 35%）
  // 必须显示今日忙时 35%，绝不能误报昨日 idleDay 96% + 闲时2折！
  const yesterday19 = Date.parse('2027-01-01T11:00:00Z'); // 北京时间前一日 19:00
  const yesterday20 = Date.parse('2027-01-01T12:00:00Z'); // 北京时间前一日 20:00
  const today14 = Date.parse('2027-01-02T06:00:00Z');     // 北京时间当日 14:00
  const staleIdleVsFreshBusy = pool.summarizeCodeAgentCredit({
    usage: {
      personal: {
        label: '个人账号',
        at: yesterday19,
        creditAt: yesterday19,
        credit: {
          busyDay: { used: '100', total: '2500', pct: 4 },
          idleDay: { used: '100', total: '2500', pct: 4 }, // 昨日 96%
          monthly: { used: '3000', total: '20000', pct: 15 },
          idleDiscount: '2折',
          idleDiscountIn: '1小时',
          idleDiscountUntil: yesterday20,
        },
      },
    },
    creditReadings: {
      personal: {
        bucket: '今日忙时',
        remaining: 875,
        total: 2500,
        pct: 35,
        at: today14,
        observedAt: today14,
      },
    },
    now,
  });
  assert.equal(staleIdleVsFreshBusy.periodState, 'busy');
  assert.equal(staleIdleVsFreshBusy.remainingPct, 35);
  assert.equal(staleIdleVsFreshBusy.shortText, 'Credit 35% · 忙时');
  assert.equal(staleIdleVsFreshBusy.stale, false);

  // 4c. P1-3：仅有过期菜单读数（超 6 小时）+ 另一桶无忙闲标签的 stats 时，不凭过时 until 推断 idle，且 stale 按主指标自身时间判 true
  const expiredOnly = pool.summarizeCodeAgentCredit({
    usage: {
      personal: {
        label: '个人账号',
        at: yesterday19,
        creditAt: yesterday19,
        credit: {
          idleDay: { used: '100', total: '2500', pct: 4 },
          idleDiscount: '2折',
          idleDiscountUntil: yesterday20,
        },
      },
    },
    creditReadings: {
      personal: {
        bucket: '月度',
        remaining: 15000,
        total: 20000,
        pct: 75,
        at: today14,
        observedAt: today14,
      },
    },
    now,
  });
  assert.notEqual(expiredOnly.periodState, 'idle', '超过 6 小时的昨日 idleDiscountUntil 不应再判为闲时进行中');
  assert.equal(expiredOnly.bucketLabel, '月度');
  assert.equal(expiredOnly.remainingPct, 75);

  // 单独过期的菜单读数必须标 stale: true
  const pureStale = pool.summarizeCodeAgentCredit({
    usage: {
      personal: {
        label: '个人账号',
        at: yesterday19,
        creditAt: yesterday19,
        credit: {
          busyDay: { used: '500', total: '2500', pct: 20 },
          idleDiscount: '2折',
          idleDiscountUntil: yesterday20,
        },
      },
    },
    now,
  });
  assert.equal(pureStale.stale, true);
  assert.notEqual(pureStale.periodState, 'idle');

  // 4d. 正常实时忙时/闲时读数渲染
  const liveIdle = pool.summarizeCodeAgentCredit({
    usage: {
      personal: {
        label: '个人账号',
        at: now,
        creditAt: now,
        credit: {
          idleDay: { used: '2200', total: '2500', pct: 88 },
          idleDiscount: '2折',
          idleDiscountActive: true,
        },
      },
    },
    now,
  });
  assert.equal(liveIdle.periodState, 'idle');
  assert.equal(liveIdle.level, 'warn');
  assert.equal(liveIdle.shortText, 'Credit 12% · 闲时2折');
  badge.update(liveIdle);
  assert.equal(badge.element.hidden, false);
  assert.equal(badge.element.textContent, 'Credit 12% · 闲时2折');

  // 4e. P1-4（旧错必败）：公司模型反代会话走 company-route-view.quotaTarget 归属账号，共享号池/未分号返回 null，固定号用 companyProxyLabel
  const pool2Usage = {
    label: '号 2',
    at: now,
    creditAt: now,
    credit: { busyDay: { used: '1000', total: '2500', pct: 40 } },
  };
  const personalUsage = {
    label: '个人账号',
    at: now,
    creditAt: now,
    credit: { busyDay: { used: '100', total: '2500', pct: 4 } },
  };
  const usageFor = key => (key === 'pool2' ? pool2Usage : key === 'personal' ? personalUsage : null);

  // 未分号时（sessionAccountIds 为空、无 companyProxyAccount）→ 静默隐藏，绝不回落 personal
  const unroutedProxy = { id: 'sess-unrouted', kind: 'claude', companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' } };
  companyRouteView.updateStatus({ shared: false, sessionAccounts: {}, sessionAccountIds: {} });
  assert.equal(creditUi.resolveSessionCreditSummary(unroutedProxy, { usageFor, now }), null, '未分配号的反代会话不应误显个人号');

  // 反代分配到 pool2 后 → 精确显示 pool2（60%），而非 personal（96%）
  companyRouteView.updateStatus({ shared: false, sessionAccounts: { 'sess-unrouted': '号 2' }, sessionAccountIds: { 'sess-unrouted': 'pool2' } });
  const routedSummary = creditUi.resolveSessionCreditSummary(unroutedProxy, { usageFor, now });
  assert.ok(routedSummary);
  assert.equal(routedSummary.accountKey, 'pool2');
  assert.equal(routedSummary.remainingPct, 60);

  // 共享号池模式下（shared: true）→ 必须返回 null，绝不误显本机个人号 Credit
  companyRouteView.updateStatus({ shared: true, sessionAccounts: { 'sess-unrouted': '号 2' }, sessionAccountIds: { 'sess-unrouted': 'pool2' } });
  assert.equal(creditUi.resolveSessionCreditSummary(unroutedProxy, { usageFor, now }), null, '共享号池会话不能显示本机 Credit');

  // 固定号反代会话通过 companyProxyLabel 匹配 Stats readings
  companyRouteView.updateStatus({ shared: false, sessionAccounts: {}, sessionAccountIds: {} });
  const pinnedProxy = {
    id: 'sess-pinned',
    kind: 'codex',
    companyRoute: 'proxy',
    companyProxyAccount: 'pool2',
    companyProxyLabel: '研发二号',
    currentModel: { id: 'GLM-5.2-WX' },
  };
  const pinnedSummary = creditUi.resolveSessionCreditSummary(pinnedProxy, {
    readings: { '研发二号': { bucket: '今日忙时', remaining: 1250, total: 2500, pct: 50, at: now, observedAt: now } },
    now,
  });
  assert.ok(pinnedSummary, '固定号反代应按 companyProxyLabel 匹配 Stats 读数');
  assert.equal(pinnedSummary.remainingPct, 50);

  // 远程 CodeAgent 与普通非反代会话不误显
  assert.equal(creditUi.resolveSessionCreditSummary({ kind: 'codex' }, { usageFor, now }), null);
  assert.equal(creditUi.resolveSessionCreditSummary({ kind: 'codeagent', codeagentRemote: { id: 'r1' } }, { usageFor, now }), null);

  // P1-4 源码接线确认：refreshCodeAgentUsage 更新后刷新底栏状态
  const rendererSrc = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(rendererSrc, /function refreshCodeAgentUsage\([\s\S]{0,400}updateFloatingBarState\(\)/);
});

test('5. 主进程 IPC 闭环、公司版只读默认模型口径与草稿/焦点保活（P1-5）', async (t) => {
  const { dataDir, homeDir, hubConfig } = makeTempFixture(t);
  const now = Date.parse('2027-01-02T07:00:00Z');
  const handlers = new Map();
  const broadcasts = [];
  const ipcMain = { handle(name, fn) { handlers.set(name, fn); } };

  const configHandlers = require('../main/ipc/config-handlers');
  configHandlers.registerConfigIpc(ipcMain, {
    sendToRenderer: (channel, payload) => broadcasts.push({ channel, payload }),
    clearSessionManagerConfigCache: () => hubConfig.clearConfigCache(),
  });

  // 1) 快照只读返回
  const snap1 = await handlers.get('model-pool:snapshot')({}, {});
  assert.equal(snap1.ok, true);
  assert.ok(snap1.groups.length > 0);

  // 2) 非法覆盖值被 IPC 拒绝
  const bad = await handlers.get('model-pool:set-context-override')({}, {
    provider: 'claude',
    modelId: 'claude-sonnet-4-6',
    contextWindow: 1024,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /4,096/);

  // 3) 合法覆盖值写入 config.json 并广播
  const good = await handlers.get('model-pool:set-context-override')({}, {
    provider: 'claude',
    modelId: 'claude-sonnet-4-6',
    contextWindow: '512K',
  });
  assert.equal(good.ok, true);
  assert.equal(good.contextWindow, 512000);
  assert.equal(hubConfig.getConfig().modelContextOverrides.claude['claude-sonnet-4-6'], 512000);
  assert.ok(broadcasts.some(b => b.channel === 'model-pool:context-overrides-changed'
    && b.payload?.overrides?.claude?.['claude-sonnet-4-6'] === 512000));

  // 4) P1-5：公司版下 claude/codex/deepseek-acp 拒绝写 models.defaults（防假成功），codeagent 正常保存并广播
  const isCompany = require('../core/company-api-config').isCompany();
  if (isCompany) {
    const blockedClaude = await handlers.get('model-pool:set-default-model')({}, { kind: 'claude', modelId: 'GLM-5.2-WX' });
    assert.equal(blockedClaude.ok, false);
    assert.match(blockedClaude.error, /连接管理|启动中心/);
  }
  const setCaDef = await handlers.get('model-pool:set-default-model')({}, { kind: 'codeagent', modelId: 'GLM-5.2-WX-Auto' });
  assert.equal(setCaDef.ok, true);
  assert.equal(hubConfig.getConfig().defaultModels.codeagent, 'GLM-5.2-WX-Auto');
  assert.ok(broadcasts.some(b => b.channel === 'model-pool:default-model-changed' && b.payload?.defaultModels?.codeagent === 'GLM-5.2-WX-Auto'));

  // 5) 留空清空覆盖，config.json 干净还原
  const reset = await handlers.get('model-pool:set-context-override')({}, {
    provider: 'claude',
    modelId: 'claude-sonnet-4-6',
    contextWindow: '',
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.contextWindow, null);
  assert.deepEqual(hubConfig.getConfig().modelContextOverrides, {});

  // 6) P1-5：公司版聚合中 claude/codex/deepseek-acp 展示实际 apiModel 且 canSetDefault === false
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  catalog.writeCache(dataDir, {
    schema: 1,
    accounts: {
      personal: {
        at: now,
        models: [
          { id: 'GLM-5.2-WX', label: 'GLM-5.2-WX', contextWindow: 200000, input: 169984, output: 32768 },
          { id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash', contextWindow: 400000, input: 344064, output: 65536 },
        ],
      },
    },
  });
  const companySnap = pool.collectUnifiedModelPool({
    config: {
      claudeBackend: 'proxy',
      claudeApiModel: 'deepseek-v4.1-flash-1017',
      codexBackend: 'proxy',
      codexApiModel: 'GLM-5.2-WX',
      dshBackend: 'proxy',
      dshApiModel: 'deepseek-v4.1-flash-1017',
      defaultModels: { claude: 'GLM-5.2-WX' }, // 故意与 claudeApiModel 不同，验证不误读 models.defaults
    },
    dataDir,
    homeDir,
    now,
    isCompany: true,
  });
  for (const id of ['claude', 'codex', 'deepseek-acp']) {
    const grp = companySnap.groups.find(g => g.id === id);
    assert.equal(grp.canSetDefault, false, `公司版 ${id} 应为只读展示，canSetDefault 须为 false`);
    assert.ok(grp.models.every(m => m.canSetDefault === false));
  }
  const companyClaude = companySnap.groups.find(g => g.id === 'claude');
  assert.equal(companyClaude.defaultModel, 'deepseek-v4.1-flash-1017');
  assert.equal(companyClaude.models.find(m => m.modelId === 'deepseek-v4.1-flash-1017').isDefault, true);
  assert.equal(companyClaude.models.find(m => m.modelId === 'GLM-5.2-WX').isDefault, false);

  // 7) P1-5：workspace-controller 监听 model-pool:default-model-changed 同步 hubDefaultModels
  const wcSrc = fs.readFileSync(path.join(__dirname, '../renderer/workspace-controller.js'), 'utf8');
  assert.match(wcSrc, /ipcRenderer\.on\('model-pool:default-model-changed'/);

  // 8) P1-5（旧错必败）：面板内联输入校验失败保留草稿且恢复焦点；noticeTimer 到期只删 .ump-notice 不重写 innerHTML
  let renderCount = 0;
  let noticeRemoved = false;
  let scheduledCallback = null;
  let restoredFocus = false;
  const fakeFocusInput = {
    dataset: { umpCtxInput: '', umpProvider: 'claude', umpModel: 'GLM-5.2-WX' },
    selectionStart: 4,
    selectionEnd: 4,
    focus() { restoredFocus = true; },
    setSelectionRange() {},
  };
  const root = makeFakeElement('section');
  let htmlBacking = '';
  Object.defineProperty(root, 'innerHTML', {
    get() { return htmlBacking; },
    set(val) { renderCount += 1; htmlBacking = val; },
  });
  root.contains = el => el === root || el === fakeFocusInput;
  root.querySelector = sel => (sel === '.ump-notice' ? { remove() { noticeRemoved = true; } } : null);
  root.querySelectorAll = sel => (sel === '[data-ump-ctx-input]' ? [fakeFocusInput] : []);

  const fakeDoc = { activeElement: fakeFocusInput };
  const fakeIpc = {
    async invoke(channel, payload) {
      if (channel === 'model-pool:snapshot') return companySnap;
      if (channel === 'model-pool:set-context-override') {
        return { ok: true, overrides: payload.contextWindow ? { [payload.provider]: { [payload.modelId]: payload.contextWindow } } : {} };
      }
      return { ok: true };
    },
  };
  const panel = poolPanel.createUnifiedModelPoolPanel({
    document: fakeDoc,
    root,
    ipcRenderer: fakeIpc,
    setTimeoutFn: fn => { scheduledCallback = fn; return 1; },
    clearTimeoutFn: () => {},
  });
  await panel.refresh();

  // 输入非法值 '3000' → 必须保留草稿 value="3000" 且恢复焦点
  restoredFocus = false;
  const badInline = await panel.applyContextOverride('claude', 'GLM-5.2-WX', '3000');
  assert.equal(badInline.ok, false);
  assert.match(root.innerHTML, /value="3000"/, '校验失败必须保留用户输入草稿 3000');
  assert.match(root.innerHTML, /ump-row-error/);
  assert.equal(restoredFocus, true, '校验失败重绘后必须恢复原输入框焦点');

  // 在模型 B 上模拟输入草稿，再保存模型 A 触发 noticeTimer
  root.dispatch('input', {
    target: { dataset: { umpCtxInput: '', umpProvider: 'claude', umpModel: 'deepseek-v4.1-flash-1017' }, value: '192K' },
  });
  const okSave = await panel.applyContextOverride('claude', 'GLM-5.2-WX', '256K');
  assert.equal(okSave.ok, true);
  assert.match(root.innerHTML, /value="192K"/, '另一行未提交草稿 192K 在保存模型 A 刷新后仍应保留');
  assert.equal(typeof scheduledCallback, 'function');

  // 触发 3.5s noticeTimer 到期：只移除 .ump-notice，绝不再次写 root.innerHTML！
  const rendersBeforeExpire = renderCount;
  scheduledCallback();
  assert.equal(noticeRemoved, true, 'noticeTimer 到期应移除 .ump-notice 节点');
  assert.equal(renderCount, rendersBeforeExpire, 'noticeTimer 到期绝不能全量重写 root.innerHTML');

  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));
});
