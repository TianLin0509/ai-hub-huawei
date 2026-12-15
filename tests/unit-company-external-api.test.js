'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../core/company-api-config');
const policy = require('../core/company-ai-policy');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
test.beforeEach(t => t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => require('./helpers/fake-safe-storage')));

function addApiProfile(raw, kind, label, overrides = {}) {
  return api.withSettings(raw, { kind, profileAction: 'save', label, baseURL: 'https://api.example.test/v1',
    apiKey: 'fixture-' + label, model: 'Internal/' + label, ...overrides });
}

test('named API accounts coexist per tool; selecting and editing one preserves other accounts and secrets stay private', () => {
  let raw = addApiProfile({ unrelated: { keep: true } }, 'codex', 'first');
  const first = raw.providers.codex.selected_api_profile;
  raw = addApiProfile(raw, 'codex', 'second', { baseURL: 'https://other.example.test/v1', wireApi: 'chat' });
  const second = raw.providers.codex.selected_api_profile;
  raw = addApiProfile(raw, 'claude', 'claude');
  raw = api.withSettings(raw, { kind: 'codex', profileAction: 'select', profileId: first });
  assert.equal(raw.providers.codex.api_key, 'fixture-first');
  assert.equal(raw.providers.codex.api_profiles.length, 2);
  raw = addApiProfile(raw, 'codex', 'renamed', { profileId: first, apiKey: '' });
  assert.equal(raw.providers.codex.api_key, 'fixture-first');
  assert.equal(raw.providers.codex.api_profiles.find(p => p.id === second).wireApi, 'chat');
  assert.equal(raw.providers.claude.api_key, 'fixture-claude');
  assert.deepEqual(raw.unrelated, { keep: true });
  const publicValue = api.settings(raw);
  assert.equal(publicValue.codex.apiProfiles[0].apiKeySet, true);
  assert.equal(JSON.stringify(publicValue).includes('fixture-'), false);
  assert.equal(JSON.stringify(publicValue).includes('api_key'), false);
  raw = api.withSettings(raw, { kind: 'codex', useLocal: true });
  assert.equal(raw.providers.codex.selected_api_profile, '');
  assert.equal(raw.providers.codex.api_profiles.length, 2);
});

test('API account validation rejects invalid endpoints, missing keys, invalid model names and unknown ids', () => {
  for (const overrides of [{ baseURL: 'file:///private' }, { baseURL: 'https://key@api.example.test' },
    { apiKey: '' }, { model: 'bad;model' }, { label: '' }, { wireApi: 'unknown' }, { profileId: '../../escape' }]) {
    assert.throws(() => addApiProfile({}, 'codex', 'fixture', overrides));
  }
  assert.throws(() => api.withSettings({}, { kind: 'codex', profileAction: 'select', profileId: 'missing' }), /不存在/);
  assert.throws(() => api.withSettings({}, { kind: 'deepseek-acp', profileAction: 'save' }), /多组/);
});

test('adding the first named API keeps the previous single API including an own API stashed behind company proxy', () => {
  const legacy = { base_url: 'https://legacy.example.test/v1', api_key: 'legacy-fixture', model: 'Legacy/Custom', wire_api: 'chat' };
  for (const provider of [{ backend: 'api', ...legacy }, { backend: 'proxy', model: 'GLM-5.2-WX', own_api: legacy }]) {
    const raw = addApiProfile({ providers: { codex: provider } }, 'codex', 'new');
    assert.equal(raw.providers.codex.api_profiles.length, 2);
    const original = raw.providers.codex.api_profiles.find(profile => profile.label === '原有接口');
    assert.ok(original);
    const restored = api.withSettings(raw, { kind: 'codex', profileAction: 'select', profileId: original.id });
    for (const [key, value] of Object.entries(legacy)) assert.equal(restored.providers.codex[key], value);
  }
});

test('API accounts have isolated Codex homes and immutable versions so editing or changing defaults cannot move resumed sessions', t => {
  const profiles = require('../core/cli-api-profiles');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-api-isolation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let raw = addApiProfile({}, 'codex', 'one');
  const first = raw.providers.codex.selected_api_profile;
  const a = profiles.prepareLaunch('codex', {}, { raw, dataDir: root, values: {} });
  raw = addApiProfile(raw, 'codex', 'two', { baseURL: 'https://second.example.test/v1' });
  const b = profiles.prepareLaunch('codex', {}, { raw, dataDir: root, values: {} });
  assert.notEqual(a.home, b.home);
  const { ensureCodexApiProfile, resolveCodexLaunchModel } = sessionHelpers();
  assert.equal(ensureCodexApiProfile(a.values, root), a.home);
  ensureCodexApiProfile(b.values, root);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.home, 'auth.json'))).OPENAI_API_KEY, 'fixture-one');
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.home, 'auth.json'))).OPENAI_API_KEY, 'fixture-two');
  assert.equal(resolveCodexLaunchModel(a.values), 'Internal/one');
  raw = addApiProfile(raw, 'codex', 'edited', { profileId: first, apiKey: 'changed-fixture-key' });
  const resumed = profiles.prepareLaunch('codex-resume', { ...a.meta, useResume: true }, { raw, dataDir: root, values: {} });
  assert.equal(resumed.home, a.home);
  assert.equal(resumed.values.CODEX_API_KEY, 'fixture-one');
  assert.equal(profiles.prepareLaunch('codex-resume', { useResume: true }, { raw, dataDir: root, values: {} }), null);
  assert.equal(profiles.prepareLaunch('powershell', {}, { raw, dataDir: root, values: {} }), null);
  fs.unlinkSync(path.join(a.home, 'connection.json'));
  assert.throws(() => profiles.prepareLaunch('codex', a.meta, { raw, dataDir: root, values: {} }), /未切换/);
});

test('Claude API accounts inject only the selected endpoint/key and carry account identity through public, resume and fork metadata', t => {
  const profiles = require('../core/cli-api-profiles');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-api-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = addApiProfile({}, 'claude', 'custom');
  const launch = profiles.prepareLaunch('claude', {}, { raw, dataDir: root, values: {} });
  const env = { ANTHROPIC_API_KEY: 'unrelated-fixture', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-fixture' };
  sessionHelpers().applyClaudeSessionEnv(env, launch.values);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'fixture-custom');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_MODEL, 'Internal/custom');
  const info = { ...launch.meta, kind: 'claude', companyRoute: 'api', id: 'source',
    ccSessionId: '00000000-0000-4000-8000-000000000001', cwd: root, currentModel: { id: 'Internal/custom' }, claudeConfigDir: launch.home };
  const caps = require('../core/session-capabilities');
  const restored = caps.buildSessionResumeMeta(info);
  assert.deepEqual(profiles.metadata(restored), launch.meta);
  assert.equal(restored.claudeConfigDir, launch.home);
  assert.deepEqual(profiles.metadata(require('../core/session-fork-plan').planSessionFork({ source: info }).opts), launch.meta);
  const { SessionManager } = require('../core/session-manager');
  const publicInfo = SessionManager.prototype._toPublic.call({}, info);
  assert.deepEqual(profiles.metadata(publicInfo), launch.meta);
  assert.equal(JSON.stringify(publicInfo).includes('fixture-custom'), false);
});

test('launch cards list all named API accounts even when they share a model; selection uses account id', () => {
  const cards = require('../renderer/launch-model-cards');
  let raw = addApiProfile({}, 'codex', 'first', { model: 'Shared/Model' });
  raw = addApiProfile(raw, 'codex', 'second', { model: 'Shared/Model' });
  const provider = api.settings(raw).codex;
  const pick = cards.defaultPick('codex', provider);
  assert.equal(pick.source, 'api');
  assert.equal(pick.profileId, provider.selectedProfileId);
  const entries = cards.cardsFor('codex', provider, null, pick);
  assert.equal(entries.filter(card => card.source === 'api').length, 2);
  assert.equal(entries.find(card => card.id === 'own').name, '沿用本机 CLI 配置');
  assert.equal(entries.filter(card => card.checked).length, 1);
  assert.deepEqual(cards.saveRequest('codex', provider, pick), { kind: 'codex', profileAction: 'select', profileId: pick.profileId });
  assert.deepEqual(cards.saveRequest('codex', provider, { source: 'own' }), { kind: 'codex', useLocal: true });
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'codex', model: 'Shared/Model' }], { codex: provider }),
    [{ kind: 'codex', profileAction: 'select', profileId: pick.profileId }]);
});

test('local CLI catalogs read custom names from the selected home without changing configuration', t => {
  const { readLocalCliModels, isLocalCliModelId } = require('../core/local-cli-models');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-local-models-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = 'model = "Internal/Model-V2"\nmodel_provider = "cc-switch"\n[tui]\nnotifications = false\n';
  fs.writeFileSync(path.join(home, 'config.toml'), config);
  fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'Internal/Model-V2', display_name: 'Internal' }, { slug: 'Team.Custom-V3' },
    { slug: 'gpt-image-gen2' }, { slug: 'hidden', hidden: true }, { slug: 'bad; command' }, null,
  ] }));
  const models = readLocalCliModels('codex-resume', { configDir: home, env: { CODEX_HOME: 'must-not-read' } });
  assert.equal(models.defaultModel, 'Internal/Model-V2');
  assert.deepEqual(models.models.map(model => model.id), ['Internal/Model-V2', 'Team.Custom-V3']);
  assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), config);
  fs.writeFileSync(path.join(home, 'config.toml'), 'model="Root"\nprofile="work"\n[profiles.work]\nmodel="Profile/Custom"\n');
  assert.equal(readLocalCliModels('codex', { configDir: home, env: {} }).defaultModel, 'Profile/Custom');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'Settings/Model',
    env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'Internal-Sonnet' } }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ additionalModelOptionsCache: [{ value: 'Account.Custom' }] }));
  const claude = readLocalCliModels('claude', { configDir: home, env: { ANTHROPIC_MODEL: 'Route/CaseSensitive' } });
  assert.equal(claude.defaultModel, 'Route/CaseSensitive');
  assert.deepEqual(claude.models.map(model => model.id), ['Route/CaseSensitive', 'Internal-Sonnet', 'Account.Custom']);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'DefaultHome/Model' }));
  assert.deepEqual(readLocalCliModels('claude', { configDir: path.join(home, '.claude'), env: { HOME: home } }).models.map(model => model.id),
    ['DefaultHome/Model', 'Account.Custom']);
  for (const id of ['', 'bad\nmodel', 'bad;command', '"quoted"', '../model', 'gpt-image-gen2']) assert.equal(isLocalCliModelId(id), false);
});

test('local custom models survive resume and fork while official subscription validation stays unchanged', () => {
  const caps = require('../core/session-capabilities');
  const session = { id: 'hub-local', kind: 'codex', companyRoute: 'local', codexSid: '00000000-0000-4000-8000-000000000001',
    cwd: 'D:/fixture', currentModel: { id: 'Internal/Case-Sensitive' } };
  assert.equal(caps.sessionModelId(session), 'Internal/Case-Sensitive');
  assert.equal(caps.sessionModelId(caps.buildSessionResumeMeta(session)), 'Internal/Case-Sensitive');
  assert.equal(require('../core/session-fork-plan').planSessionFork({ source: session }).opts.model, 'Internal/Case-Sensitive');
  assert.equal(require('../core/model-options').isCodexConversationModelId('Internal/Case-Sensitive'), false);
  const { resolveCodexLaunchModel, resolveClaudeLaunchModel, applyClaudeSessionEnv } = sessionHelpers();
  assert.equal(resolveCodexLaunchModel({ COMPANY_CLI: true, CODEX_BACKEND: 'local' }, session.currentModel.id), session.currentModel.id);
  assert.equal(resolveClaudeLaunchModel({ COMPANY_CLI: true, CLAUDE_BACKEND: 'local' }, 'Route/CaseSensitive'), 'Route/CaseSensitive');
  const env = { ANTHROPIC_MODEL: 'Route/CaseSensitive', ANTHROPIC_BASE_URL: 'https://route.example.invalid' };
  applyClaudeSessionEnv(env, { CLAUDE_BACKEND: 'subscription' });
  assert.equal(env.ANTHROPIC_MODEL, undefined); assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

test('local-model IPC uses the session directory and confirms the exact custom id without changing other routes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-local-model-ipc-'));
  const previous = { data: process.env.CLAUDE_HUB_DATA_DIR, startup: process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE };
  process.env.CLAUDE_HUB_DATA_DIR = home; process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE = '0';
  t.after(() => {
    if (previous.data === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previous.data;
    if (previous.startup === undefined) delete process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE; else process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE = previous.startup;
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(home, 'config.toml'), 'model="Internal/Case-Sensitive"\n');
  const sessions = new Map([
    ['local', { id: 'local', kind: 'codex', companyRoute: 'local', codexSessionsRoot: path.join(home, 'sessions') }],
    ['subscription', { id: 'subscription', kind: 'codex' }],
  ]);
  const handlers = new Map();
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, {
    sessionManager: { getSession: id => sessions.get(id), getAllSessions: () => [], codeagentPoolActiveCounts: () => ({}),
      updateSessionMeta: (id, fields) => Object.assign(sessions.get(id), fields) }, sendToRenderer() {},
  });
  const read = handlers.get('session:local-models');
  assert.equal(read(null, { sessionId: 'local' }).models[0].id, 'Internal/Case-Sensitive');
  assert.equal(read(null, { sessionId: 'subscription' }).ok, false);
  assert.equal(read(null, { sessionId: 'missing' }).ok, false);
  const confirm = handlers.get('confirm-session-model-switch');
  assert.equal((await confirm(null, { sessionId: 'local', modelId: 'Internal/Case-Sensitive' })).ok, true);
  assert.equal(sessions.get('local').currentModel.id, 'Internal/Case-Sensitive');
  assert.equal((await confirm(null, { sessionId: 'local', modelId: 'not-in-cli-config' })).ok, false);
  assert.equal((await confirm(null, { sessionId: 'subscription', modelId: 'Internal/Case-Sensitive' })).ok, false);
});

test('company defaults apply only to tools without prior sessions, including resumed sessions', t => {
  const state = { sessions: [] };
  t.mock.method(require('../core/state-store'), 'load', () => state);
  const cards = require('../renderer/launch-model-cards');
  for (const kind of ['claude', 'codex']) {
    const otherKind = kind === 'claude' ? 'codex' : 'claude';
    for (const savedKind of [kind, `${kind}-resume`]) {
      state.sessions = [{ kind: savedKind }];
      const view = api.settings({});
      assert.equal(view[kind].companyDefault, false);
      const pick = cards.defaultPick(kind, view[kind]);
      assert.equal(pick.source, 'own');
      assert.equal(cards.saveRequest(kind, view[kind], pick), null);
      assert.equal(view[otherKind].companyDefault, api.isCompany());
      const saved = api.withSettings({}, { kind, backend: 'proxy', model: 'GLM-5.2-WX' });
      assert.equal(cards.defaultPick(kind, api.settings(saved)[kind]).source, 'company');
    }
  }
});

test('company proxy model switches accept only the route catalog and preserve the selected model and account settings', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-proxy-switch-'));
  const previous = { data: process.env.CLAUDE_HUB_DATA_DIR, startup: process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE };
  process.env.CLAUDE_HUB_DATA_DIR = root; process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE = '0';
  t.after(() => {
    if (previous.data === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previous.data;
    if (previous.startup === undefined) delete process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE; else process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE = previous.startup;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const companyModels = require('../core/company-model-proxy').MODEL_IDS;
  const sessions = new Map();
  for (const kind of ['claude', 'claude-resume', 'codex']) {
    const home = path.join(root, kind); fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'original-model', keep: true }));
    sessions.set(kind, { id: kind, kind, companyRoute: 'proxy', claudeConfigDir: home, companyProxyAccount: 'personal' });
  }
  sessions.set('subscription', { id: 'subscription', kind: 'claude' });
  const handlers = new Map();
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, {
    sessionManager: { getSession: id => sessions.get(id), getAllSessions: () => [], codeagentPoolActiveCounts: () => ({}),
      updateSessionMeta: (id, fields) => Object.assign(sessions.get(id), fields) }, sendToRenderer() {},
  });
  const prepare = handlers.get('prepare-session-model-switch'), confirm = handlers.get('confirm-session-model-switch');
  for (const kind of ['claude', 'claude-resume']) {
    for (const model of companyModels) {
      assert.equal((await prepare(null, { sessionId: kind, modelId: model })).ok, true, `${kind} prepares ${model}`);
      const settings = path.join(sessions.get(kind).claudeConfigDir, 'settings.json');
      fs.writeFileSync(settings, JSON.stringify({ model, keep: true }));
      const result = await confirm(null, { sessionId: kind, modelId: model });
      assert.equal(result.ok, true); assert.equal(result.preference.restored, true);
      assert.equal(sessions.get(kind).currentModel.id, model); assert.equal(sessions.get(kind).fixedModel, model);
      assert.equal(sessions.get(kind).companyProxyAccount, 'personal');
      assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { model: 'original-model', keep: true });
    }
  }
  for (const model of companyModels) {
    assert.equal((await confirm(null, { sessionId: 'codex', modelId: model })).ok, true);
    assert.equal(sessions.get('codex').currentModel.id, model, 'company model is not normalized to an official Codex model');
  }
  for (const model of ['unknown-model', 'GLM-stale', 'claude-opus-5', 'bad\nmodel']) {
    assert.equal((await prepare(null, { sessionId: 'claude', modelId: model })).ok, false);
    assert.equal((await confirm(null, { sessionId: 'claude', modelId: model })).ok, false);
  }
  for (const model of companyModels) {
    assert.equal((await prepare(null, { sessionId: 'subscription', modelId: model })).ok, false);
    assert.equal((await confirm(null, { sessionId: 'subscription', modelId: model })).ok, false);
  }
});

test('Claude custom-model confirmation matches the exact requested model before accepting the dialog', () => {
  const { parseClaudeModelSwitchConfirmation, modelCommandAcknowledged } = require('../core/cli-model-command');
  const dialog = target => `Switch model?\nYour next response will be slower and use more tokens\n❯ 1. Yes, switch to ${target}\n  2. No, go back\n`;
  for (const model of require('../core/company-model-proxy').MODEL_IDS) {
    const screen = dialog(model);
    assert.deepEqual(parseClaudeModelSwitchConfirmation(screen, model), { target: model, number: 1, cursor: 1 });
    assert.equal(modelCommandAcknowledged('claude-inline', screen, ''), true);
    assert.equal(parseClaudeModelSwitchConfirmation(screen, 'other-model'), null);
  }
  assert.equal(parseClaudeModelSwitchConfirmation(dialog('Opus 5.5'), 'claude-opus-5-5').target, 'Opus 5.5');
  assert.equal(parseClaudeModelSwitchConfirmation(dialog('deepseek-v4.1-flash-1017-extra'), 'deepseek-v4.1-flash-1017'), null);
  assert.equal(parseClaudeModelSwitchConfirmation('Switch model?\n1. Yes, switch to deepseek-v4.1-flash-1017\n2. No, go back', 'deepseek-v4.1-flash-1017'), null);
});

test('external single-session tools do not become company task runtimes but can be group members', () => {
  for (const kind of [...api.KINDS, 'powershell']) {
    assert.doesNotThrow(() => policy.assertKind(kind));
    assert.equal(policy.taskKindAllowed(kind), false);
    assert.equal(policy.taskKindAllowed(kind + '-resume'), false);
    assert.throws(() => policy.assertTaskKind(kind), /只使用 CodeAgent/);
  }
  for (const kind of ['codeagent', 'codeagent-resume']) {
    assert.equal(policy.taskKindAllowed(kind), true);
    assert.doesNotThrow(() => policy.assertTaskKind(kind));
  }
  for (const kind of ['codeagent', ...api.KINDS]) {
    assert.equal(policy.groupKindAllowed(kind), true);
    assert.equal(policy.groupKindAllowed(kind + '-resume'), true);
    assert.doesNotThrow(() => policy.assertGroupKind(kind));
  }
  assert.equal(policy.groupKindAllowed('powershell'), false);
  assert.throws(() => policy.assertGroupKind('powershell'), /群聊成员可选/);
  assert.throws(() => policy.assertGroupKind('gemini'), /不支持/);
});

function meetingBoundary() {
  const handlers = new Map();
  let lookups = 0, auth = 0;
  const internal = require('../main/ipc/meeting-create-handlers').registerMeetingCreateIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    meetingManager: { getMeeting() { lookups++; throw Error('reached-meeting'); } },
    ensureLaunchAuth: async () => { auth++; throw Error('reached-auth'); },
  });
  return { handlers, internal, calls: () => ({ lookups, auth }) };
}

test('new company groups accept the launch-center tools as members and reject other kinds before any account or session work', async () => {
  const fixture = meetingBoundary();
  for (const field of ['slots', 'slotSpecs']) {
    await assert.rejects(fixture.handlers.get('create-meeting')(null, { [field]: [{ kind: 'codeagent' }, { kind: 'powershell' }] }), /群聊成员可选/);
  }
  assert.deepEqual(fixture.calls(), { lookups: 0, auth: 0 });
  for (const kind of ['codeagent', ...api.KINDS]) {
    await assert.rejects(fixture.handlers.get('create-meeting')(null, { slots: [{ kind: 'codeagent' }, { kind }] }), /reached-auth/);
  }
});

test('adding a company group member accepts the launch-center tools at IPC and the shared internal entry', async () => {
  const fixture = meetingBoundary();
  await assert.rejects(fixture.handlers.get('add-meeting-sub')(null, { meetingId: 'existing-group', kind: 'powershell' }), /群聊成员可选/);
  await assert.rejects(fixture.internal.addMeetingSubInternal('existing-group', 'powershell'), /群聊成员可选/);
  assert.deepEqual(fixture.calls(), { lookups: 0, auth: 0 });
  for (const kind of ['codeagent', ...api.KINDS]) {
    await assert.rejects(fixture.handlers.get('add-meeting-sub')(null, { meetingId: 'existing-group', kind }), /reached-meeting/);
  }
  assert.deepEqual(fixture.calls(), { lookups: 4, auth: 0 });
});

test('group members save the model source the same way the launch center does', t => {
  t.mock.method(require('../core/state-store'), 'load', () => ({ sessions: [] }));
  const cards = require('../renderer/launch-model-cards');
  const fresh = api.settings({});
  // 全新用户：成员选公司模型，建群前把这个工具切到公司模型；只有 CodeAgent 成员时什么都不改。
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'codeagent', model: 'GLM-5.2-WX-Auto' }], fresh), []);
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'codeagent' }, { kind: 'claude', model: 'GLM-5.2-WX' }, { kind: 'deepseek-acp', model: 'deepseek-v4.1-flash-1017' }], fresh),
    [{ kind: 'claude', backend: 'proxy', model: 'GLM-5.2-WX' }, { kind: 'deepseek-acp', backend: 'proxy', model: 'deepseek-v4.1-flash-1017' }]);
  // 已经在用公司模型：两个成员各带各的模型，不用再改设置。
  const proxied = api.settings(api.withSettings({}, { kind: 'codex', backend: 'proxy', model: 'GLM-5.2-WX' }));
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'codex', model: 'GLM-5.2-WX' }, { kind: 'codex', model: 'deepseek-v4.1-flash-1017' }], proxied), []);
  // 成员选「沿用本机 CLI 配置」：切回自有来源。
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'codex' }], proxied), [{ kind: 'codex', backend: 'own' }]);
  // 同一种工具不能一半公司模型一半自有来源。
  assert.throws(() => cards.memberSaveRequests([{ kind: 'codex', model: 'GLM-5.2-WX' }, { kind: 'codex' }], proxied), /Codex 成员不能一部分用公司模型/);
});

test('non-company policy keeps allowed external task and group runtimes', () => {
  const vm = require('node:vm');
  const module = { exports: {} };
  const file = path.resolve(__dirname, '../core/company-ai-policy.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, exports: module.exports,
    require: name => { assert.equal(name, './distribution'); return { target: null, kindAllowed: () => true }; } });
  for (const kind of ['claude', 'codex', 'deepseek-acp', 'powershell']) {
    assert.equal(module.exports.taskKindAllowed(kind), true);
    assert.doesNotThrow(() => module.exports.assertTaskKind(kind));
  }
});

function sessionHelpers() {
  // Use the real profile/environment builders without starting a terminal or
  // loading Electron's native PTY binary into the Node test runner.
  const Module = require('node:module');
  const original = Module._load;
  Module._load = function (id, ...args) {
    if (id === 'node-pty') return { spawn() { throw new Error('Unit tests cannot launch a PTY'); } };
    return original.call(this, id, ...args);
  };
  try { return require('../core/session-manager')._private; }
  finally { Module._load = original; }
}

test('distribution allows the three external tools and resume kinds without enabling account or quota pages', () => {
  const distribution = require('../core/distribution');
  for (const kind of [...api.KINDS, 'codeagent', 'powershell']) {
    assert.doesNotThrow(() => policy.assertKind(kind));
    assert.doesNotThrow(() => policy.assertKind(kind + '-resume'));
  }
  assert.throws(() => policy.assertKind('gemini'), /不支持/);
  assert.equal(distribution.featureEnabled('accounts'), false);
  assert.equal(distribution.featureEnabled('quotaBar'), false);
  assert.deepEqual(require('../core/ai-kinds').GROUP_MEMBER_KINDS, ['codeagent', 'claude', 'codex', 'deepseek-acp', 'qwen', 'glm']); // 2026-12-11 群聊放开千问，2026-12-12 放开 ZCode；Kimi 即将支持（负责人 #1788），pi、opencode、Hermes 下一版
});
const request = (kind, extra = {}) => ({ kind, baseURL: 'https://api.example.test/v1/', apiKey: 'fixture-api-key', model: 'company/model-1', ...extra });
test('saving API settings preserves unrelated configuration and never returns a credential', () => {
  const original = { ui: { card_font_size: 16 }, providers: { codex: { subscription_profile: 'local-user' } } };
  const next = api.withSettings(original, request('claude'));
  assert.deepEqual(next.ui, original.ui);
  assert.deepEqual(next.providers.codex, original.providers.codex);
  assert.equal(original.providers.claude, undefined);
  assert.equal(next.providers.claude.backend, 'api');
  assert.equal(next.providers.claude.base_url, 'https://api.example.test/v1');
  const view = api.settings(next);
  assert.equal(view.claude.apiKeySet, true);
  assert.equal(JSON.stringify(view).includes('fixture-api-key'), false);
});
test('blank key preserves a saved key and a new empty form uses the installed CLI', () => {
  const saved = api.withSettings({}, request('claude'));
  const next = api.withSettings(saved, request('claude', { apiKey: '', model: 'different-model' }));
  assert.equal(next.providers.claude.api_key, 'fixture-api-key');
  assert.equal(api.withSettings({}, request('claude', { apiKey: '' })).providers.claude.api_key, '');
  const local = api.withSettings(saved, { kind: 'claude', useLocal: true });
  const { companyModels, own, companyDefault, ...connection } = api.settings(local).claude;
  assert.deepEqual(connection, { backend: 'local', baseURL: '', apiKeySet: false, model: '' });
  assert.deepEqual(own, { backend: 'local', model: '' }); // launch center: the own-source card
  assert.equal(companyModels.length, 2);
});
test('Codex protocol defaults to responses and explicitly accepts chat', () => {
  assert.equal(api.withSettings({}, request('codex')).providers.codex.wire_api, 'responses');
  const chat = api.withSettings({}, request('codex', { wireApi: 'chat' }));
  assert.equal(api.settings(chat).codex.wireApi, 'chat');
  assert.throws(() => api.withSettings({}, request('codex', { wireApi: 'other' })), /协议/);
});
test('company runtime uses only its saved API connection, even if old settings say subscription', () => {
  const raw = api.withSettings({}, request('claude'));
  const config = api.applyCompanyConfig({ claudeBackend: 'subscription', codexBackend: 'subscription',
    codexApiKey: 'inherited-fixture', proxy: 'http://localhost:1234', claudeSubscriptionProfiles: [{ id: 'old' }] }, raw);
  assert.equal(config.claudeBackend, 'api');
  assert.equal(config.codexBackend, 'local');
  assert.equal(config.codexApiKey, '');
  assert.equal(config.proxy, '');
  assert.deepEqual(config.claudeSubscriptionProfiles, []);
  assert.doesNotThrow(() => api.assertLaunchConfigured('claude-resume', config));
  assert.doesNotThrow(() => api.assertLaunchConfigured('codex', config));
  assert.doesNotThrow(() => api.assertLaunchConfigured('codeagent', config));
});
test('incomplete or invalid input cannot select a fallback or embed credentials into the URL', () => {
  for (const baseURL of ['file:///tmp/config', 'https://user:password@example.test/v1', 'https://example.test/#key']) {
    assert.throws(() => api.withSettings({}, request('claude', { baseURL })));
  }
  assert.throws(() => api.withSettings({}, request('claude', { model: 'bad\nmodel' })), /模型/);
  assert.throws(() => api.withSettings({}, request('gemini')), /不支持/);
});

test('company Claude leaves all native settings untouched when blank and only injects supplied fields', () => {
  const { applyClaudeSessionEnv, resolveClaudeLaunchModel } = sessionHelpers();
  const env = { CLAUDE_CONFIG_DIR: 'fixture-native-home', CLAUDE_CODE_OAUTH_TOKEN: 'native-fixture',
    ANTHROPIC_BASE_URL: 'https://native.example.test', HTTPS_PROXY: 'http://localhost:1234' };
  const copy = { ...env };
  applyClaudeSessionEnv(copy, { COMPANY_CLI: true, CLAUDE_BACKEND: 'local' });
  assert.deepEqual(copy, env);
  assert.equal(resolveClaudeLaunchModel({ COMPANY_CLI: true }, undefined), '');
  applyClaudeSessionEnv(copy, { COMPANY_CLI: true, CLAUDE_API_MODEL: 'Own/Model-V1' });
  assert.deepEqual(copy, { ...env, ANTHROPIC_MODEL: 'Own/Model-V1' });
  assert.doesNotThrow(() => api.withSettings({}, { kind: 'claude', model: 'Own/Model-V1' }));
  const { LaunchAuth } = require('../core/launch-auth');
  const auth = new LaunchAuth({ getConfig: () => ({ companyCli: true }), accounts: {} });
  assert.equal(auth.connection('claude'), null);
  assert.equal(auth.connection('codex-resume'), null);
});

test('company Codex model survives the launch and restored-session builders without a subscription default', () => {
  const { resolveCodexLaunchModel, quotePowerShellLiteral } = sessionHelpers();
  const cv = { COMPANY_CLI: true, CODEX_BACKEND: 'api', CODEX_API_MODEL: 'Company/Model-V1' };
  assert.equal(resolveCodexLaunchModel(cv), cv.CODEX_API_MODEL);
  assert.equal(resolveCodexLaunchModel(cv, 'Own.V2'), 'Own.V2');
  assert.equal(resolveCodexLaunchModel({ COMPANY_CLI: true, CODEX_BACKEND: 'local' }), '');
  const { sessionModelId } = require('../core/session-capabilities');
  assert.equal(sessionModelId({ kind: 'codex', currentModel: { id: cv.CODEX_API_MODEL },
    codexSessionsRoot: 'D:/fixture/codex-api-profile/sessions' }), cv.CODEX_API_MODEL);
  assert.equal(quotePowerShellLiteral("model'; value"), "'model''; value'");
});
test('DSH form data is separate from the token-plan credential while its runtime integration is pending', () => {
  const raw = { acp: { apiKey: 'existing-plan-fixture', providers: { 'deepseek-acp': { cliRoot: 'fixture-runtime' } } } };
  const next = api.withSettings(raw, request('deepseek-acp'));
  assert.equal(next.acp.apiKey, 'existing-plan-fixture');
  assert.deepEqual(next.acp.providers, raw.acp.providers);
  assert.equal(next.acp.companyApi.apiKey, 'fixture-api-key');
  assert.equal(api.settings(next)['deepseek-acp'].apiKeySet, true);
  assert.throws(() => api.assertLaunchConfigured('deepseek-acp', { acp: next.acp }), /公司模型/);
});

test('Claude launch applies the selected API endpoint and token without inherited API or proxy credentials', () => {
  const { applyClaudeSessionEnv } = sessionHelpers();
  const env = { PATH: 'fixture-path', ANTHROPIC_API_KEY: 'old-fixture', ANTHROPIC_BASE_URL: 'https://old.example.test',
    ANTHROPIC_API_BASE_URL: 'https://old.example.test', HTTPS_PROXY: 'http://localhost:1234',
    CLAUDE_CODE_OAUTH_TOKEN: 'old-subscription-fixture', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '7',
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'old-session-fixture' };
  const mode = applyClaudeSessionEnv(env, { CLAUDE_BACKEND: 'api', CLAUDE_API_KEY: 'fixture-api-key',
    CLAUDE_API_BASE_URL: 'https://api.example.test/anthropic' });
  assert.equal(mode, 'api');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.example.test/anthropic');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'fixture-api-key');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_BASE_URL, undefined);
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, undefined);
  assert.equal(env.PATH, 'fixture-path');
});

test('real Codex API profile writer persists both protocols and keeps native history settings', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-external-api-profile-'));
  const old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => {
    if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old;
    const resolved = path.resolve(root);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('hub-external-api-profile-')) throw new Error('Unexpected fixture directory');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const { ensureCodexApiProfile } = sessionHelpers();
  const cv = { CODEX_API_KEY: 'fixture-codex-key', CODEX_API_BASE_URL: 'https://api.example.test/v1',
    CODEX_API_MODEL: 'company-model', CODEX_API_PROVIDER: 'openai-api' };
  const home = ensureCodexApiProfile(cv, path.join(root, 'work'));
  assert.equal(home, path.join(root, 'codex-api-profile'));
  const file = path.join(home, 'config.toml');
  assert.match(fs.readFileSync(file, 'utf8'), /wire_api = "responses"/);
  fs.appendFileSync(file, '\n[tui]\nnotifications = false\n');
  // Codex 已不认 wire_api = "chat"：chat 接口经 Hub 本机的 chat 协议转换口，Codex 侧仍写 responses（RSI #149）。
  const bridge = require('../core/codex-chat-bridge');
  t.after(() => bridge.stop());
  await bridge.ensure();
  ensureCodexApiProfile({ ...cv, CODEX_API_WIRE_API: 'chat' }, path.join(root, 'work'));
  const content = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(content, /wire_api = "chat"/);
  assert.match(content, /wire_api = "responses"/);
  assert.match(content, /base_url = "http:\/\/127\.0\.0\.1:\d+\/c\/[0-9a-f]{24}\/v1"/);
  assert.match(content, /model = "company-model"/);
  assert.match(content, /\[tui\]/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).OPENAI_API_KEY, cv.CODEX_API_KEY);
  assert.throws(() => ensureCodexApiProfile({ ...cv, CODEX_API_WIRE_API: 'invalid' }, root), /协议/);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('RSI r1-b 审查 P1-1：按「API 账号」选 chat、全局不是 chat 时，启动前也会先起好转换口，第一次就写出转换口地址', async t => {
  const profiles = require('../core/cli-api-profiles');
  const bridge = require('../core/codex-chat-bridge');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-api-chat-profile-'));
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.stop();
  let raw = addApiProfile({}, 'codex', 'resp');
  raw = addApiProfile(raw, 'codex', 'chatty', { wireApi: 'chat' });
  const chatId = raw.providers.codex.api_profiles.find(p => p.label === 'chatty').id;
  raw = api.withSettings(raw, { kind: 'codex', profileAction: 'select', profileId: raw.providers.codex.api_profiles.find(p => p.label === 'resp').id });
  assert.equal(raw.providers.codex.wire_api, 'responses', '全局协议不是 chat');
  // 这次启动点名 chat 账号：协议取自账号本身（cli-api-profiles prepareLaunch），session-manager 据 opts 判断要先起转换口。
  const opts = { cliApiProfileId: chatId };
  assert.equal(bridge.wanted({ codexApiWireApi: 'responses' }, opts), true);
  assert.equal(bridge.ready(), false);
  await bridge.prepare();
  const launch = profiles.prepareLaunch('codex', opts, { raw, dataDir: root, values: {} });
  assert.equal(launch.values.CODEX_API_WIRE_API, 'chat');
  const home = sessionHelpers().ensureCodexApiProfile(launch.values, root);
  const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.match(toml, /base_url = "http:\/\/127\.0\.0\.1:\d+\/c\/[0-9a-f]{24}\/v1"/);
  assert.match(toml, /wire_api = "responses"/);
  // 转换口真没起来时给带原因的人话终态，不是「再点一次」。
  await bridge.stop();
  assert.throws(() => sessionHelpers().ensureCodexApiProfile(launch.values, root), /没能启动.*改回 responses/);
});
