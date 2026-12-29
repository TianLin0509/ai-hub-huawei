'use strict';
// HUB-H #2990：公司版（launchEffort:false）群聊成员的「思考强度」只在能真正传到模型的线路上开放；
// 传不到的线路在同一位置显示「这条线路不支持调思考强度」，不做灰按钮；启动中心等其他入口与默认值不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const detailModal = require('../renderer/member-detail-modal');
const groupDialog = require('../renderer/group-member-dialog');
const { sessionOptionsForMeetingSlot } = require('../main/ipc/meeting-create-handlers');
const UNSUPPORTED_TEXT = '这条线路不支持调思考强度';

function loadController({ config = {}, pool = null, companyProviders = null, launchEffort = false, qwenStatus } = {}) {
  const store = new Map();
  const ipcRenderer = {
    invoke: async channel => {
      if (channel === 'get-hub-config') return config;
      if (channel === 'qwen:status') return qwenStatus;
      if (channel === 'codeagent-pool:list') return pool || { ok: true, usable: 0, accounts: [], personal: {} };
      if (channel === 'company-api:get') return { ok: true, providers: companyProviders || {}, proxy: { state: 'running' } };
      return {};
    },
    on() {}, removeListener() {}, send() {}, emit() {},
  };
  const element = () => new Proxy({}, { get: (_t, p) => (p === 'addEventListener' ? () => {} : undefined) });
  const saved = { window: global.window, document: global.document, localStorage: global.localStorage, CSS: global.CSS };
  global.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: element, body: element(), defaultView: null };
  global.window = global;
  global.CSS = { escape: s => s };

  // core/distribution 导出的是冻结对象，不能直接改：加载控制器时给它一个只改 launchEffort 的包装（控制器在加载时读这个开关）
  const dist = require('../core/distribution');
  const distStub = { ...dist, featureEnabled: name => (name === 'launchEffort' ? launchEffort : dist.featureEnabled(name)) };

  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return { ipcRenderer };
    if (/(^|\/)core\/distribution$/.test(request)) return distStub;
    return originalLoad.call(this, request, ...rest);
  };
  const file = path.join(ROOT, 'renderer/workspace-controller.js');
  try {
    delete require.cache[file];
    require(file);
    return {
      wc: global.window.WorkspaceController,
      restore: () => {
        Object.assign(global, saved);
        delete require.cache[file];
      },
    };
  } finally { Module._load = originalLoad; }
}

const COMPANY_MODELS = [
  { id: 'GLM-5.2-WX', label: 'GLM-5.2-WX', thinking: true },
  { id: 'Qwen3-Coder', label: 'Qwen3-Coder', thinking: false },
];

test('公司群聊：千问跟随默认不把列表第一项当成用户点名，手选和设置过的默认值保留', async t => {
  if (!require('../core/company-api-config').isCompany()) return t.skip('仅公司版路径');
  const first = 'hub-company/GLM-5.2-WX', saved = 'hub-company/Glm-5.3';
  const qwenStatus = { defaultModel: saved, models: [first, saved].map(id => ({ id, label: id, source: 'qwen-company' })) };
  for (const custom of [false, true]) {
    const { wc, restore } = loadController({ config: { defaultModels: custom ? { qwen: saved } : {} }, qwenStatus });
    try {
      await wc.loadSessionDefaults();
      await wc.loadModelCatalog('qwen');
      const shown = wc.resolveSessionTuning('qwen', undefined, { followDefault: true });
      assert.ok(shown.modelOptions.some(m => m.id === first));
      assert.equal(shown.model, saved);
      assert.equal(wc.buildSessionTuningOpts('qwen', shown.model, { followDefault: true }).model, custom ? saved : undefined);
      assert.equal(wc.buildSessionTuningOpts('qwen', first, { followDefault: false }).model, first);
      const stale = 'hub-company/deepseek-v4.1-flash-9999';
      assert.equal(wc.resolveSessionTuning('qwen', stale, { followDefault: false }).model, stale);
      assert.equal(wc.buildSessionTuningOpts('qwen', stale, { followDefault: false }).model, stale);
    } finally {
      require('../core/model-options').clearRuntimeModelOptions('qwen');
      restore();
    }
  }
});

test('公司版群聊成员：能把思考强度传到模型的线路提供 effort 下拉，并按上游能力收窄档位', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('仅公司版路径'); return; }
  const { wc, restore } = loadController({
    config: { memberRunMode: 'card', codeagentCardEffort: true },
    companyProviders: {
      claude: {
        backend: 'proxy',
        upstream: 'gateway',
        model: 'claude-sonnet-4-6',
        companyModels: COMPANY_MODELS,
        gatewayModels: [
          { id: 'claude-sonnet-4-6', claudeNative: true },
          { id: 'deepseek-v4.1-flash' },
        ],
        apiSources: [{ id: 'src_anth', label: '原生源', models: [{ id: 'claude-opus-4-6', claudeNative: true }] }],
        apiProfiles: [{ id: 'p_claude', label: '自有 Claude', baseURL: 'https://anth.example/v1', model: 'claude-sonnet-4-6' }],
        own: { backend: 'local', model: '' },
      },
      codex: {
        backend: 'proxy',
        upstream: 'company',
        model: 'GLM-5.2-WX',
        companyModels: COMPANY_MODELS,
        gatewayModels: [{ id: 'gpt-5.5' }],
        apiProfiles: [
          { id: 'p_resp', label: 'Resp', baseURL: 'https://api.example/v1', model: 'gpt-5.5', wireApi: 'responses' },
          { id: 'p_chat', label: 'Chat', baseURL: 'https://chat.example/v1', model: 'gpt-5.5', wireApi: 'chat' },
        ],
        own: { backend: 'local', model: '' },
      },
    },
  });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    await wc.loadMemberLaunchState('codex');
    await wc.loadMemberLaunchState('codeagent');

    const effortOf = (kind, spec) => wc.memberLaunchFields(kind, { kind, ...spec }).fields.find(f => f.key === 'effort');

    // Claude 部门网关直通 /v1/messages（默认源 & 命名源）：5 档全开，默认 low
    const claudeGwNative = effortOf('claude', { model: 'claude-sonnet-4-6', companyGatewayId: 'default' });
    assert.equal(claudeGwNative?.type, 'select');
    assert.deepEqual(claudeGwNative.options.map(o => o.value), ['max', 'xhigh', 'high', 'medium', 'low']);
    assert.equal(claudeGwNative.value, 'low');

    const claudeNamedNative = effortOf('claude', { model: 'claude-opus-4-6', companyGatewayId: 'src_anth' });
    assert.equal(claudeNamedNative?.type, 'select');
    assert.deepEqual(claudeNamedNative.options.map(o => o.value), ['max', 'xhigh', 'high', 'medium', 'low']);

    // Claude 公司模型 GLM：只开放 high / medium / low 三档
    const claudeCompanyGlm = effortOf('claude', { model: 'GLM-5.2-WX' });
    assert.equal(claudeCompanyGlm?.type, 'select');
    assert.deepEqual(claudeCompanyGlm.options.map(o => o.value), ['high', 'medium', 'low']);
    assert.equal(claudeCompanyGlm.value, 'low');

    // Claude 本机配置 & 命名 API 账号：5 档全开
    assert.equal(effortOf('claude', { model: '', followDefault: false, sessionLine: { companyRoute: 'local' } })?.type, 'select');
    assert.equal(effortOf('claude', { model: 'claude-sonnet-4-6', detail: { cliApiProfileId: 'p_claude' } })?.type, 'select');

    // Codex 公司模型 GLM：只开放 high / medium / low 三档
    const codexCompanyGlm = effortOf('codex', { model: 'GLM-5.2-WX' });
    assert.equal(codexCompanyGlm?.type, 'select');
    assert.deepEqual(codexCompanyGlm.options.map(o => o.value), ['high', 'medium', 'low']);

    // Codex 命名 API（responses）与本机配置：开放下拉
    assert.equal(effortOf('codex', { model: 'gpt-5.5', detail: { cliApiProfileId: 'p_resp' } })?.type, 'select');
    assert.equal(effortOf('codex', { model: '', followDefault: false, sessionLine: { companyRoute: 'local' } })?.type, 'select');

    // CodeAgent 卡片（开关开）与终端：开放 4 档
    const caCard = effortOf('codeagent', {});
    assert.equal(caCard?.type, 'select');
    assert.deepEqual(caCard.options.map(o => o.value), ['max', 'high', 'medium', 'low']);
    assert.equal(effortOf('codeagent', { detail: { codeagentRunMode: 'pty' } })?.type, 'select');
  } finally { restore(); }
});

test('传不到的线路：没有 effort 下拉或灰按钮，同一位置显示「这条线路不支持调思考强度」', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('仅公司版路径'); return; }
  const { wc, restore } = loadController({
    config: { memberRunMode: 'card', codeagentCardEffort: false },
    companyProviders: {
      claude: {
        backend: 'proxy',
        upstream: 'gateway',
        model: 'deepseek-v4.1-flash',
        companyModels: COMPANY_MODELS,
        gatewayModels: [
          { id: 'deepseek-v4.1-flash' }, // 转 chat 或未探测 auto
          { id: 'claude-haiku-4-5', claudeNative: true }, // Haiku 不发思考档
        ],
        own: { backend: 'local', model: '' },
      },
      codex: {
        backend: 'proxy',
        upstream: 'gateway',
        model: 'gpt-5.5',
        companyModels: COMPANY_MODELS,
        gatewayModels: [{ id: 'gpt-5.5' }],
        ownWireApi: 'chat',
        apiProfiles: [
          { id: 'p_chat', label: 'Chat', baseURL: 'https://chat.example/v1', model: 'gpt-5.5', wireApi: 'chat' },
          { id: 'p_resp', label: 'Resp', baseURL: 'https://resp.example/v1', model: 'gpt-5.5', wireApi: 'responses' },
        ],
        own: { backend: 'api', model: 'own-chat' },
      },
    },
  });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    await wc.loadMemberLaunchState('codex');
    await wc.loadMemberLaunchState('codeagent');

    const cases = [
      ['codex 部门网关', 'codex', { model: 'gpt-5.5', companyGatewayId: 'default' }],
      ['codex 部门网关优先于命名 API 账号', 'codex', { model: 'gpt-5.5', companyGatewayId: 'default', detail: { cliApiProfileId: 'p_resp' } }],
      ['codex 公司模型 Qwen', 'codex', { model: 'Qwen3-Coder' }],
      ['codex 自有接口 chat 协议', 'codex', { model: 'own-chat', sessionLine: { companyRoute: 'api' } }],
      ['codex 命名 API chat 协议', 'codex', { model: 'gpt-5.5', detail: { cliApiProfileId: 'p_chat' } }],
      ['claude 部门网关转 chat / 未探测 auto', 'claude', { model: 'deepseek-v4.1-flash', companyGatewayId: 'default' }],
      ['claude 公司模型 Qwen', 'claude', { model: 'Qwen3-Coder' }],
      ['claude Haiku', 'claude', { model: 'claude-haiku-4-5', companyGatewayId: 'default' }],
    ];
    // CodeAgent 卡片方式在设置里关了思考强度：和改动前一样不显示，也不写「线路不支持」（是用户的设置，不是线路问题）
    assert.equal(wc.memberLaunchFields('codeagent', { kind: 'codeagent' }).fields.find(f => f.key === 'effort'), undefined, 'codeagent 卡片关闭思考强度：不显示');

    for (const [label, kind, spec] of cases) {
      const { fields } = wc.memberLaunchFields(kind, { kind, ...spec });
      const effort = fields.find(f => f.key === 'effort');
      assert.ok(effort, `${label}: 同一位置有 effort 项`);
      assert.equal(effort.type, 'note', `${label}: 不是下拉`);
      assert.equal(effort.options, undefined, `${label}: 不带下拉选项`);
      assert.equal(effort.text, UNSUPPORTED_TEXT, `${label}: 文案准确`);

      // 建群「更多设置」（group-member-dialog）与已有群详细配置（member-detail-modal）都不画下拉或灰按钮
      const gmdHtml = groupDialog.controlHtml(effort, null);
      assert.match(gmdHtml, new RegExp(UNSUPPORTED_TEXT), `${label}: group-member-dialog 显示说明`);
      assert.doesNotMatch(gmdHtml, /<select|<button|disabled/i, `${label}: group-member-dialog 无下拉/灰按钮`);

      const mdmHtml = detailModal.fieldHtml(effort);
      assert.match(mdmHtml, new RegExp(UNSUPPORTED_TEXT), `${label}: member-detail-modal 显示说明`);
      assert.doesNotMatch(mdmHtml, /<select|<button|<input|disabled/i, `${label}: member-detail-modal 无下拉/灰按钮`);

      // 纯说明项不进入控件取值与改动检测
      assert.equal('effort' in detailModal.fieldValues(fields), false, `${label}: fieldValues 跳过 note`);
      assert.equal('effort' in groupDialog.editableValues(fields), false, `${label}: editableValues 跳过 note`);
      assert.deepEqual(detailModal.changedKeys({}, { effort: 'high' }, fields), [], `${label}: changedKeys 跳过 note`);
    }
  } finally { restore(); }
});

test('启动中心与非群聊入口仍按 launchEffort:false，effortPickerFor 与反代协议不动', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('仅公司版路径'); return; }
  const edition = JSON.parse(fs.readFileSync(path.join(ROOT, 'community-edition.json'), 'utf8'));
  assert.equal(edition.features.launchEffort, false);

  const { wc, restore } = loadController({
    config: { launchDefaults: { claude: { effort: 'max' }, codex: { effort: 'high' } } },
    companyProviders: {
      claude: { backend: 'proxy', upstream: 'gateway', model: 'claude-sonnet-4-6', gatewayModels: [{ id: 'claude-sonnet-4-6', claudeNative: true }] },
      codex: { backend: 'local' },
    },
  });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    await wc.loadMemberLaunchState('codex');
    for (const kind of ['claude', 'codex']) {
      const tuning = wc.resolveSessionTuning(kind, undefined, {});
      assert.equal(tuning.effortVisible, false, `${kind} 启动中心不显示思考强度`);
      assert.equal(tuning.effort, 'low', `${kind} 升级前存的 launchDefaults.effort 不生效`);
      assert.equal('effortExplicit' in tuning, false);
    }
  } finally { restore(); }

  const wcSrc = fs.readFileSync(path.join(ROOT, 'renderer/workspace-controller.js'), 'utf8');
  assert.match(wcSrc, /const effortPickerFor = kind => EFFORT_PICKER \|\| kind === 'codeagent';/);
  const gwSrc = fs.readFileSync(path.join(ROOT, 'core/company-proxy/gateway-provider.mjs'), 'utf8');
  assert.match(gwSrc, /const STRIP_FIELDS = new Set\(\['thinking', 'reasoning_effort'\]\);/);

  // launch-model-cards 透传 claudeNative 不能改变启动中心渲染出来的模型卡 HTML
  const cardsMod = require('../renderer/launch-model-cards');
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const baseProvider = { backend: 'proxy', upstream: 'gateway', model: 'claude-sonnet-4-6', gatewayModels: [{ id: 'claude-sonnet-4-6' }] };
  const withNative = { ...baseProvider, gatewayModels: [{ id: 'claude-sonnet-4-6', claudeNative: true }] };
  assert.equal(
    cardsMod.renderCards(cardsMod.cardsFor('claude', withNative, null, null), esc),
    cardsMod.renderCards(cardsMod.cardsFor('claude', baseProvider, null, null), esc),
    'claudeNative 只透传元信息，不改变启动中心卡片渲染'
  );
});

test('默认值不变：未手动选过思考强度的成员启动参数逐字段一致，手动选过才带新值，切到不支持线路自动回落', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('仅公司版路径'); return; }
  const { wc, restore } = loadController({
    config: { launchDefaults: { claude: { effort: 'max' }, codex: { effort: 'high' } } },
    companyProviders: {
      claude: {
        backend: 'proxy',
        upstream: 'gateway',
        model: 'claude-sonnet-4-6',
        companyModels: COMPANY_MODELS,
        gatewayModels: [
          { id: 'claude-sonnet-4-6', claudeNative: true },
          { id: 'deepseek-v4.1-flash' },
        ],
        own: { backend: 'local', model: '' },
      },
      codex: {
        backend: 'proxy',
        upstream: 'gateway',
        model: 'gpt-5.5',
        companyModels: COMPANY_MODELS,
        gatewayModels: [{ id: 'gpt-5.5' }],
        own: { backend: 'local', model: '' },
      },
    },
  });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    await wc.loadMemberLaunchState('codex');
    await wc.loadMemberLaunchState('codeagent');

    // 1. 与旧代码 47b981a87 基线逐字段比对（未手动选过思考强度，含遗留 effort 但 effortExplicit 不为 true 的情况）
    const claudeDefault = wc.buildSessionTuningOpts('claude', 'claude-sonnet-4-6', { kind: 'claude', model: 'claude-sonnet-4-6' });
    assert.deepEqual(claudeDefault, { model: 'claude-sonnet-4-6', effort: 'low', mcpProfile: 'none', fastMode: false });
    assert.deepEqual(
      wc.buildSessionTuningOpts('claude', 'claude-sonnet-4-6', { kind: 'claude', model: 'claude-sonnet-4-6', companyGatewayId: 'default', effort: 'max' }),
      { model: 'claude-sonnet-4-6', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'default', effort: 'low', mcpProfile: 'none', fastMode: false },
      'effortExplicit 不为 true 时忽略残留 effort，保持默认 low'
    );
    assert.equal(
      wc.memberLaunchFields('claude', { kind: 'claude', model: 'claude-sonnet-4-6', companyGatewayId: 'default', effort: 'max' }).fields.find(f => f.key === 'effort').value,
      'low',
      '未显式选过的残留 effort 在界面也按默认 low 显示'
    );
    assert.deepEqual(
      sessionOptionsForMeetingSlot({ kind: 'claude', ...claudeDefault }, 'D:/w'),
      { model: 'claude-sonnet-4-6', effort: 'low', fastMode: false, cwd: 'D:/w' }
    );

    const codexDefault = wc.buildSessionTuningOpts('codex', 'gpt-5.5', { kind: 'codex', model: 'gpt-5.5' });
    assert.deepEqual(codexDefault, { model: 'gpt-5.5', effort: 'low', mcpProfile: 'none', codexSpeedTier: 'standard' });
    assert.deepEqual(
      sessionOptionsForMeetingSlot({ kind: 'codex', ...codexDefault }, 'D:/w'),
      { model: 'gpt-5.5', effort: 'low', mcpProfile: 'none', codexSpeedTier: 'standard', cwd: 'D:/w' }
    );

    const codeagentDefault = wc.buildSessionTuningOpts('codeagent', undefined, { kind: 'codeagent', followDefault: true });
    assert.deepEqual(codeagentDefault, { codeagentModelPick: false, effort: 'high' });

    // 2. 打开弹窗只改别的项（未改 effort）：不标 effortExplicit，启动参数保持原默认 low
    const start = { kind: 'claude', model: 'claude-sonnet-4-6', companyGatewayId: 'default' };
    const { fields } = wc.memberLaunchFields('claude', start);
    const values = detailModal.fieldValues(fields);
    const onlyMcp = detailModal.applyFieldValues(start, fields, { ...values, mcpProfile: 'lean' });
    assert.equal(onlyMcp.effortExplicit, undefined);
    assert.equal(wc.buildSessionTuningOpts('claude', onlyMcp.model, onlyMcp).effort, 'low');

    // 3. 在弹窗里手动选高档：标 effortExplicit，启动参数与主进程 spec 带上新值 high
    const picked = detailModal.applyFieldValues(start, fields, { ...values, effort: 'high' });
    assert.equal(picked.effortExplicit, true);
    assert.equal(picked.effort, 'high');
    const pickedOpts = wc.buildSessionTuningOpts('claude', picked.model, picked);
    assert.equal(pickedOpts.effort, 'high');
    assert.equal(sessionOptionsForMeetingSlot({ kind: 'claude', ...pickedOpts }, 'D:/w').effort, 'high');

    // 4. 选了 max 后切到不支持线路（转 chat）或收窄线路（公司 GLM 只支持到 high）：不把无效档发出去
    const pickedMax = detailModal.applyFieldValues(start, fields, { ...values, effort: 'max' });
    assert.equal(wc.buildSessionTuningOpts('claude', pickedMax.model, pickedMax).effort, 'max');
    const switchedChat = { ...pickedMax, model: 'deepseek-v4.1-flash', companyGatewayId: 'default' };
    assert.equal(wc.buildSessionTuningOpts('claude', switchedChat.model, switchedChat).effort, 'low');
    const switchedGlm = { ...pickedMax, model: 'GLM-5.2-WX', companyGatewayId: '' };
    assert.equal(wc.buildSessionTuningOpts('claude', switchedGlm.model, switchedGlm).effort, 'low');
    // 公司 GLM 手动选 high 正常生效
    const glmHigh = { kind: 'claude', model: 'GLM-5.2-WX', effort: 'high', effortExplicit: true };
    assert.equal(wc.buildSessionTuningOpts('claude', glmHigh.model, glmHigh).effort, 'high');

    // 5. Codex 走部门 API 即使强带 effortExplicit 也被拦回默认 low
    const codexGwExplicit = { kind: 'codex', model: 'gpt-5.5', companyGatewayId: 'default', effort: 'high', effortExplicit: true };
    assert.equal(wc.buildSessionTuningOpts('codex', codexGwExplicit.model, codexGwExplicit).effort, 'low');

    // 6. 编辑已有成员：打开时落在不支持模型（initial 无 effort），切到支持模型后未手动选不报 effort 变更，手动选了才报
    const editStart = { kind: 'claude', model: 'deepseek-v4.1-flash', companyGatewayId: 'default' };
    const editInitFields = wc.memberLaunchFields('claude', editStart).fields;
    const editInitial = detailModal.fieldValues(editInitFields);
    assert.equal('effort' in editInitial, false);
    const switchedSpec = detailModal.applyFieldValues(editStart, editInitFields, { ...editInitial, model: 'gw:claude-sonnet-4-6' });
    const afterModelFields = wc.memberLaunchFields('claude', switchedSpec).fields;
    assert.deepEqual(detailModal.changedKeys(editInitial, switchedSpec, afterModelFields), ['model']);
    const afterPick = detailModal.applyFieldValues(switchedSpec, afterModelFields, { ...detailModal.fieldValues(afterModelFields), effort: 'high' });
    assert.deepEqual(detailModal.changedKeys(editInitial, afterPick, afterModelFields), ['model', 'effort']);
  } finally { restore(); }
});

test('负责人抽查：成员原在不支持的线路、身上带旧默认 effort，只换模型或只改权限 / 名字：不算手动选过，启动参数逐字段不变', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('仅公司版路径'); return; }
  const { wc, restore } = loadController({
    config: { launchDefaults: { claude: { effort: 'max' } } },
    companyProviders: {
      claude: {
        backend: 'proxy', upstream: 'gateway', model: 'deepseek-v4.1-flash', companyModels: COMPANY_MODELS,
        gatewayModels: [{ id: 'claude-sonnet-4-6', claudeNative: true }, { id: 'deepseek-v4.1-flash' }],
        own: { backend: 'local', model: '' },
      },
    },
  });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    // _editMemberDetail 的拼法：成员规格里没有显式标记，会话身上带着旧的 effort（默认档留下的）
    const raw = { kind: 'claude', model: 'deepseek-v4.1-flash', companyGatewayId: 'default' };
    const live = { effort: 'max' };
    assert.deepEqual(detailModal.editEffortFlags(raw), {}, '会话带 effort 不等于用户选过');
    assert.deepEqual(detailModal.editEffortFlags({ ...raw, effortExplicit: true }), { effortExplicit: true }, '原先存着的显式标记照认');
    const line = { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'default' };
    const spec = { ...raw, ...live, sessionLine: line, ...detailModal.editEffortFlags(raw) };
    const opened = wc.memberLaunchFields('claude', spec).fields;
    assert.equal(opened.find(f => f.key === 'effort').type, 'note', '打开时是不支持线路：纯说明');
    const initial = detailModal.fieldValues(opened);
    // 只换模型到能选的线路，不碰思考强度
    const moved = { ...spec, model: 'claude-sonnet-4-6' };
    const fields2 = wc.memberLaunchFields('claude', moved).fields;
    const values2 = detailModal.fieldValues(fields2);
    const saved = detailModal.applyFieldValues(moved, fields2, values2);
    assert.notEqual(saved.effortExplicit, true, '只换模型不算手动选过思考强度');
    assert.ok(!detailModal.changedKeys(initial, saved, fields2).includes('effort'), 'effort 不列为已改');
    const { effort: _stale, ...noStale } = saved;
    assert.deepEqual(wc.buildSessionTuningOpts('claude', saved.model, saved), wc.buildSessionTuningOpts('claude', noStale.model, noStale),
      '旧 effort 不影响启动参数：和身上没带 effort 的同一成员逐字段相同');
    // 只改权限：effort 和启动参数逐字段不变
    const before = wc.buildSessionTuningOpts('claude', spec.model, spec);
    const perm = detailModal.applyFieldValues(spec, opened, { ...initial, ...(opened.some(f => f.key === 'permissionMode' && !f.disabled) ? { permissionMode: 'plan' } : {}) });
    assert.equal(perm.effort, spec.effort); assert.notEqual(perm.effortExplicit, true);
    assert.deepEqual(wc.buildSessionTuningOpts('claude', perm.model, perm), before, '只改权限：启动参数不变');
    // 只改名字（名字不在这些字段里，只是规格上的显示名）
    const renamed = { ...spec, displayName: '新名字' };
    assert.deepEqual(wc.buildSessionTuningOpts('claude', renamed.model, renamed), before, '只改名字：启动参数不变');
  } finally { restore(); }
});

test('company-api-config.settings 准确标出网关直通 /v1/messages 与 Codex 自有接口 wireApi', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-2990-cfg-'));
  const prevDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const reset = () => {
    for (const k of Object.keys(require.cache)) {
      if (/core[\\/](company-api-config|api-gateway|api-sources|api-gateway-catalog)\.js$/.test(k)) delete require.cache[k];
    }
  };
  reset();
  t.after(() => {
    if (prevDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDir;
    reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const apiGwDir = path.join(dir, 'api-gateway');
  const proxyDir = path.join(dir, 'company-model-proxy');
  fs.mkdirSync(apiGwDir, { recursive: true });
  fs.mkdirSync(proxyDir, { recursive: true });
  const baseURL = 'https://gw.example.test/v1';
  fs.writeFileSync(path.join(apiGwDir, 'gateway.json'), JSON.stringify({
    baseURL,
    encryptedKey: 'enc-gw-test',
    model: 'm-native-ok',
    models: ['m-native-ok', 'm-chat', 'm-nothink', 'm-auto'],
    enabledModels: ['m-native-ok', 'm-chat', 'm-nothink', 'm-auto'],
    claudeChatOnly: ['m-chat'],
    noThinking: ['m-nothink'],
  }));
  fs.writeFileSync(path.join(proxyDir, 'gateway-native.json'), JSON.stringify({
    entries: { 'default|gw.example.test|m-native-ok': { ok: true, at: Date.now() } },
  }));

  // 命名纯 Anthropic 源（存在 <dataDir>/api-gateway/sources.json）
  fs.writeFileSync(path.join(apiGwDir, 'sources.json'), JSON.stringify({
    schema: 1,
    sources: [{
      id: 'src_anth',
      label: '纯 Anthropic 源',
      enabled: true,
      baseURL: 'https://anth.example.test',
      encryptedKey: 'enc-anth',
      protocol: 'anthropic',
      supportsAnthropic: true,
      model: 'claude-sonnet-4-6',
      fetchedModels: ['claude-sonnet-4-6', 'claude-muted'],
      enabledModels: ['claude-sonnet-4-6', 'claude-muted'],
      noThinking: ['claude-muted'],
    }],
  }));

  const api = require('../core/company-api-config');
  const raw = {
    providers: {
      codex: { backend: 'proxy', model: 'GLM-5.2-WX', own_api: { base_url: 'https://own.example/v1', api_key: 'sk-own', model: 'own-chat', wire_api: 'chat' } },
    },
  };
  const view = api.settings(raw);
  const byId = Object.fromEntries((view.claude.gatewayModels || []).map(m => [m.id, m]));
  assert.equal(byId['m-native-ok'].claudeNative, true, 'native-ok 标 claudeNative');
  assert.equal(byId['m-chat'].claudeNative, undefined, 'chat-manual 不标');
  assert.equal(byId['m-nothink'].claudeNative, undefined, 'noThinking 不标');
  assert.equal(byId['m-auto'].claudeNative, undefined, '未探测 auto 按拿不准不标');

  const anthSource = (view.claude.apiSources || []).find(s => s.id === 'src_anth');
  assert.ok(anthSource);
  const anthById = Object.fromEntries(anthSource.models.map(m => [m.id, m]));
  assert.equal(anthById['claude-sonnet-4-6'].claudeNative, true);
  assert.equal(anthById['claude-muted'].claudeNative, undefined, '关闭思考不标');

  // Codex 网关模型永远不标 claudeNative；切到公司模型时仍保留自有接口的 wireApi，不破坏 own 结构
  assert.equal((view.codex.gatewayModels || []).some(m => m.claudeNative), false);
  assert.equal(view.codex.ownWireApi, 'chat');
  assert.deepEqual(view.codex.own, { backend: 'api', model: 'own-chat' });
});

test('公司 CodeAgent 审查 P1：主进程存成员规格时保留「手动选过思考强度」标记，但不进启动参数', () => {
  const { sanitizeMeetingSlot, sessionOptionsForMeetingSlot } = require('../main/ipc/meeting-create-handlers');
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', model: 'claude-sonnet-4-6', effort: 'low', effortExplicit: true }).effortExplicit, true, '选过的标记随档位存下');
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', model: 'claude-sonnet-4-6', effort: 'low' }).effortExplicit, undefined, '没选过不加');
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', model: 'claude-sonnet-4-6', effort: 'bogus', effortExplicit: true }).effortExplicit, undefined, '档位无效时标记不单独留下');
  const opts = sessionOptionsForMeetingSlot({ kind: 'claude', model: 'claude-sonnet-4-6', effort: 'low', effortExplicit: true }, 'D:/w');
  assert.equal('effortExplicit' in opts, false, '标记不进启动参数');
  assert.deepEqual(opts, sessionOptionsForMeetingSlot({ kind: 'claude', model: 'claude-sonnet-4-6', effort: 'low' }, 'D:/w'), '带不带标记，启动参数逐字段相同');
});

test('加成员时手选的档位：启动用它，规格里留下手选标记，标记不进启动参数（异构审查）', async () => {
  const handlers = require('../main/ipc/meeting-create-handlers');
  const meeting = { id: 'r1', groupChat: true, subSessions: [], participants: [], slotSpecs: [] };
  const created = [], handles = {};
  const deps = { ipcMain: { handle: (name, fn) => { handles[name] = fn; } }, slotIds: ['a', 'b'], getHookPort: () => 0, scenes: {}, isCodexBaseKind: () => false,
    registerSessionForTap() {}, sendToRenderer() {}, isIsolatedHub: () => false, fs: { mkdirSync() {}, readFileSync: (...a) => fs.readFileSync(...a) }, path,
    getSlotPromptName: () => 'slot', getHubDataDir: () => path.join(os.tmpdir(), 'no-such-hub-dir'), logger: console,
    meetingManager: { getMeeting: () => meeting, addSubSession: (_id, sid) => { meeting.subSessions.push(sid); return { ...meeting }; }, setParticipants() {}, setSlotSpecs: (_id, v) => { meeting.slotSpecs = v; }, updateMeeting() {} },
    sessionManager: { createSession: (kind, opts) => { created.push(opts); return { id: 's' + created.length, kind }; } } };
  const add = handlers.createMeetingSubAdder(deps);
  const opts = { ...sessionOptionsForMeetingSlot({ kind: 'claude', model: 'claude-sonnet-4-6', effort: 'high' }, 'D:/w') };
  await add('r1', 'claude', { ...opts, effortExplicit: true });
  await add('r1', 'claude', opts);
  assert.equal(created[0].effort, 'high');
  assert.equal('effortExplicit' in created[0], false, '标记不进启动参数');
  assert.equal(meeting.slotSpecs[0].effortExplicit, true, '手选过：重新打开显示实际在跑的档位');
  assert.equal(meeting.slotSpecs[1].effortExplicit, undefined, '没手选过：不加标记');
  // 界面提交和群里「+ 成员」都把标记交给主进程；主进程的入口接着往下传。
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  assert.equal((modal.match(/require\('\.\/member-detail-modal'\)\.editEffortFlags\(spec\)/g) || []).length, 2);
  assert.match(fs.readFileSync(path.join(ROOT, 'main/ipc/meeting-create-handlers.js'), 'utf8'), /if \(raw\.effortExplicit === true\) opts\.effortExplicit = true;/);
});

test('编辑成员换到调不了思考强度的模型：手选的旧档一并清掉；没手选过的不动（异构审查）', () => {
  const select = { key: 'effort', scope: 'spec', type: 'select', value: 'high' }, note = { key: 'effort', scope: 'spec', type: 'note' };
  const model = { key: 'model', scope: 'spec', type: 'select', value: 'a' };
  const initial = detailModal.fieldValues([model, select]);
  const picked = { kind: 'claude', model: 'b', effort: 'high', effortExplicit: true };
  const dropped = detailModal.dropUnsupportedEffort(picked, [model, note], initial);
  assert.equal(dropped.effort, ''); assert.equal('effortExplicit' in dropped, false);
  assert.deepEqual(detailModal.changedKeys(initial, dropped, [model, note]).sort(), ['effort', 'model'], '档位和模型一起保存');
  const { sanitizeMeetingSlot, restartOverridesFor } = require('../main/ipc/meeting-create-handlers');
  const next = sanitizeMeetingSlot({ ...picked, ...dropped, effortExplicit: false });
  assert.equal(next.effort, undefined);
  if (restartOverridesFor) assert.equal(restartOverridesFor(next, ['model', 'effort']).effort, '', '重启时写空串，会话记录里的旧档不残留');
  const plain = { kind: 'claude', model: 'b', effort: 'low' };
  assert.equal(detailModal.dropUnsupportedEffort(plain, [model, note], initial), plain);
  assert.deepEqual(detailModal.changedKeys(initial, plain, [model, note]), ['model']);
  // 打开时就是调不了的线路：不当成用户改动
  assert.equal(detailModal.dropUnsupportedEffort(picked, [note], detailModal.fieldValues([model, note])), picked);
});

test('一键开群记住 API 源（398 起），手选档位跟着同一个源沿用，不会带到别的线路上', () => {
  const last = require('../renderer/launch-last-group');
  const box = new Map(), storage = { getItem: k => box.get(k) ?? null, setItem: (k, v) => box.set(k, v) };
  const m = { kind: 'claude', model: 'x', followDefault: false, effort: 'high', effortExplicit: true };
  last.remember(storage, { members: [m, { ...m, companyGatewayId: 'default' }, { ...m, companyGatewayId: 'src_b' }] });
  assert.deepEqual(last.recall(storage).members.map(x => x.effortExplicit === true), [true, true, true]);
  assert.deepEqual(last.recall(storage).members.map(x => x.companyGatewayId), [undefined, 'default', 'src_b']);
  assert.deepEqual(last.recall(storage).members.map(x => x.effort), ['high', 'high', 'high']);
});
