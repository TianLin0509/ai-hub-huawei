'use strict';
// Exercise the launchers with an isolated catalog, without starting a model or reading a user's settings.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Module = require('node:module');
const proxy = require('../core/company-model-proxy');
const codex = require('../core/codex-context-window');
const fallback = require('../core/claude-context-fallback');
const model = 'deepseek-v4.1-flash-1017';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sessionId = 'context-test';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-window-'));
  const dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(home);
  const prior = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  const hub = require('../core/hub-config');
  hub.clearConfigCache();
  t.after(() => {
    if (prior === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prior;
    hub.clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const endpoint = proxy.ensureEndpoint(dataDir, { preferredPort: 18998 });
  require('../core/api-gateway').writeRaw(dataDir, { model, models:[model,'gateway-custom'] });
  return { dataDir, home, endpoint, hub };
}

test('automatic windows keep the original company input margin, catalog, CLI defaults and percentage', t => {
  const { dataDir } = fixture(t);
  for (const value of [undefined, null, 0]) {
    const opts = { dataDir, sessionId, model, contextWindowOverride:value };
    const env = {};
    proxy.applyClaudeEnv(env, opts);
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '326860');
    assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
    proxy.applyClaudeEnv(env, { ...opts, gateway:true, model:'gateway-custom' });
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.equal(proxy.dshRoute(opts).providerConfig.models.find(m => m.id === model).contextWindow, 344064);
    const cwd = proxy.ensureCodexHome(dataDir, { ...opts, projectDir:dataDir });
    assert.equal(read(path.join(cwd,'company-model-catalog.json')).models.find(m => m.slug === model).context_window, 344064);
    const pi = require('../core/pi-cli-profile').availableRoutes({companyCli:true, agentContextWindows:{pi:value}}, {}, {dataDir});
    assert.equal(pi[0].providerConfig.models.find(m => m.id === model).contextWindow, 344064);
  }
  assert.equal(codex.buildCodexContextWindowArg(null), '');
  assert.equal(codex.resolveCodexContextWindow('gpt-5.6-sol', null), 1000000);
  assert.equal(fallback.transcriptContext({kind:'claude'}, {context:50000}).contextPct, 25);
});

for (const gateway of [false, true]) {
  test((gateway ? 'gateway' : 'company') + ' Claude, Codex, DSH and Pi receive independent exact values and reset to auto', t => {
    const { dataDir } = fixture(t);
    const opts = { dataDir, sessionId, model, gateway, projectDir:dataDir };
    const env = {};
    proxy.applyClaudeEnv(env, { ...opts, contextWindowOverride:1000000 });
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
    assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '1000000');
    assert.equal(env.ANTHROPIC_MODEL, model);
    const automatic = {};
    proxy.applyClaudeEnv(automatic, opts);
    assert.equal(automatic.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '326860');
    const dir = proxy.applyCodexEnv({}, { ...opts, contextWindowOverride:1000000 });
    const catalog = () => read(path.join(dir,'company-model-catalog.json')).models;
    assert.ok(catalog().length);
    for (const m of catalog()) assert.deepEqual([m.context_window,m.max_context_window],[1000000,1000000]);
    proxy.applyCodexEnv({}, opts);
    assert.equal(catalog().find(m => m.slug === model).context_window, gateway ? 128000 : 344064);
    const route = proxy.dshRoute({ ...opts, contextWindowOverride:512000 });
    assert.ok(route.providerConfig.models.every(m => m.contextWindow === 512000));
    const config = { companyCli:true, dshBackend:'proxy', dshUpstream:gateway ? 'gateway' : '', dshApiModel:model,
      agentContextWindows:{ dsh:512000, pi:400000, opencode:200000, kimi:512345, hermes:1000000, qwen:32000 } };
    const pi = require('../core/pi-cli-profile').availableRoutes(config, {}, opts);
    assert.ok(pi[0].providerConfig.models.every(m => m.contextWindow === 400000));
    for (const [k, file] of Object.entries({ opencode:'opencode-cli', kimi:'kimi-acp', hermes:'hermes-cli', qwen:'qwen-acp' })) {
      const tool = require('../core/' + file + '-profile');
      const first = tool.availableRoutes(config, {}, opts)[0];
      assert.equal(first.contextOf(model), config.agentContextWindows[k]);
      assert.equal(tool.availableRoutes(config, {}, { ...opts, contextWindowOverride:null })[0].contextOf(model), gateway ? 128000 : 344064);
    }
  });
}

test('DSH private endpoint applies the custom size to every model, then restores catalog limits', t => {
  const { dataDir } = fixture(t);
  const opts = { dataDir, baseURL:'https://models.example.test/v1', model, modelList:['gateway-custom'] };
  const sizes = n => proxy.dshOwnRoute({ ...opts, contextWindowOverride:n }).providerConfig.models.map(m => m.contextWindow);
  assert.deepEqual(sizes(512000), [512000,512000]);
  assert.deepEqual(sizes(null), [344064,128000]);
});

test('manual Codex request bypasses both automatic caps, including 2M and a stale 200K cache', () => {
  const id = 'gpt-5.6-sol', cache = { models:[{ slug:id, max_context_window:200000 }] };
  assert.equal(codex.resolveCodexContextWindow(id, null, cache), 200000);
  for (const n of [32000, 1000000, 2000000]) {
    const v = codex.resolveCodexContextWindow(id, null, cache, n);
    assert.equal(v, n);
    assert.equal(codex.buildCodexContextWindowArg(v, n), " -c 'model_context_window=" + n + "'");
    const m = proxy.codexCatalog([id], 'test', [{id,input:200000}], { contextWindowOverride:n }).models[0];
    assert.deepEqual([m.context_window, m.max_context_window], [n,n]);
    const own = require('../core/codex-api-home').apiModelCatalog([id], n).models[0];
    assert.deepEqual([own.context_window, own.max_context_window], [n,n]);
  }
  assert.equal(codex.buildCodexContextWindowArg(2000000), '');
});

test('Claude subscription, local, own endpoint and proxy write PTY and native launch settings, with no edits to user files', t => {
  const { home } = fixture(t);
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'node-pty' ? {} : load.call(this, id, ...args); };
  let helpers;
  try { helpers = require('../core/session-manager')._private; } finally { Module._load = load; }
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({env:{CLAUDE_CODE_MAX_CONTEXT_TOKENS:'204800'}}));
  for (const values of [{ CLAUDE_BACKEND:'subscription' }, { COMPANY_CLI:true, CLAUDE_BACKEND:'local' },
    { COMPANY_CLI:true, CLAUDE_BACKEND:'api', CLAUDE_API_BASE_URL:'https://models.example.test' },
    { COMPANY_CLI:true, CLAUDE_BACKEND:'proxy' }, { COMPANY_CLI:true, CLAUDE_BACKEND:'proxy', CLAUDE_UPSTREAM:'gateway' }]) {
    const selected = values.CLAUDE_BACKEND === 'proxy' ? model : 'claude-sonnet-4-6';
    const opts = { sessionId, model:selected, lazyStart:true, fastMode:false, mcpProfile:'full',
      contextWindowOverride:1000000, claudeConnectionValues:values };
    const env = { CLAUDE_CONFIG_DIR:home, USERPROFILE:home, HOME:home };
    helpers.applyClaudeSessionEnv(env, values, opts);
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
    const launch = helpers.buildClaudePtyLaunch(sessionId, 'claude', opts, home, env, values, 'claude', false);
    if (selected !== model) assert.match(launch.cmd, /claude-sonnet-4-6\[1m\]/);
    const fileArg = /--settings (?:'([^']+)'|([^\s]+))/.exec(launch.cmd);
    const native = helpers.createNativeClaudeDriver('native-ctx','claude',opts,home,env,false);
    if (selected !== model) assert.ok(native.options.launchArgs.includes('claude-sonnet-4-6[1m]'));
    for (const settings of [fileArg[1] || fileArg[2], native.options.settingsFile]) {
      const overlay = read(settings).env;
      assert.equal(overlay.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1000000');
      if (values.CLAUDE_BACKEND === 'subscription' || values.CLAUDE_BACKEND === 'local') assert.equal(overlay.ANTHROPIC_AUTH_TOKEN, undefined);
    }
    const clean = {};
    helpers.applyClaudeSessionEnv(clean, values, { sessionId, model:selected });
    assert.equal(clean.CLAUDE_CODE_MAX_CONTEXT_TOKENS, selected === model ? '326860' : undefined);
  }
  assert.equal(read(file).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,'204800');
  const server = helpers.buildNativeCodexOptions({ kind:'codex', cwd:home, effort:'low', codexSpeedTier:'inherit',
    contextMax:2000000, contextWindowOverride:2000000 }, {}, { CODEX_HOME:home });
  assert.ok(server.processArgs.includes('model_context_window=2000000'));
  assert.equal(server.threadParams.config.model_context_window,2000000);
});

test('Claude fallback uses the manual denominator until the CLI reports an actual window', () => {
  const s = { kind:'claude', contextWindowOverride:1000000 };
  assert.equal(fallback.transcriptContext(s, {context:250000}).contextPct,25);
  assert.equal(fallback.contextWindowFor({...s,contextMax:204800}),204800);
  const partial = { contextMax:0, contextUsed:250000, contextPct:100 };
  assert.equal(fallback.withStatusWindow(s,partial).contextPct,25);
  assert.equal(fallback.withStatusWindow({kind:'claude'},partial),partial);
  assert.equal(fallback.withStatusWindow(s,{...partial,contextMax:200000}).contextPct,100);
  assert.match(fallback.contextSourceNote({...s,contextWindowOverride:2000000,contextSource:'transcript'}),/2M/);
  const cc = require('../core/claude-connection-settings');
  for (const id of ['opus','sonnet','claude-opus-4-6','claude-sonnet-4-6']) assert.equal(cc.modelForWindow(id,1000000),id+'[1m]');
  for (const id of ['claude-opus-4-6[1m]','claude-haiku-4-5','my-gateway','claude-opus-5-5']) assert.equal(cc.modelForWindow(id,1000000),id);
  assert.equal(cc.modelForWindow('sonnet',null),'sonnet');
});

test('#72 Claude proxy fallback follows the actual launch budget, even with a partial status line', t => {
  const { dataDir } = fixture(t);
  const env = {};
  proxy.applyClaudeEnv(env, { dataDir, sessionId, model });
  const route = { kind:'claude', companyRoute:'proxy', currentModel:{ id:model } };
  const sample = { context:37097 };
  const launched = { ...route, contextMax:fallback.proxyLaunchWindow?.(env) ?? null };
  const estimate = fallback.transcriptContext(launched, sample);
  assert.equal(estimate.contextWindow, 326860);
  assert.equal(estimate.contextPct, 37097 / 326860 * 100);
  const partial = { contextUsed:37097, contextMax:0, contextPct:null };
  assert.equal(fallback.withStatusWindow(launched, partial).contextPct, estimate.contextPct);
  const actual = { ...partial, contextMax:409600, contextPct:9 };
  assert.equal(fallback.withStatusWindow(launched, actual), actual);
  assert.equal(fallback.withStatusWindow({ ...route, companyRoute:'local', contextMax:326860 }, partial), partial);
  assert.equal(fallback.withStatusWindow({ ...route, kind:'codeagent', contextMax:326860 }, partial), partial);
  assert.equal(fallback.withStatusWindow(route, partial), partial);
  assert.equal(fallback.proxyLaunchWindow({}), null);
  assert.equal(fallback.proxyLaunchWindow({ CLAUDE_CODE_MAX_CONTEXT_TOKENS:'0' }), null);
  assert.equal(fallback.proxyLaunchWindow({ CLAUDE_CODE_MAX_CONTEXT_TOKENS:'bad' }), null);
});

test('ordinary metadata cannot restore proxy launch readings over a live status line', () => {
  const { preserveLiveContext } = require('../core/claude-context-fallback');
  const live = { id: 'a', kind: 'claude-resume', companyRoute: 'proxy', companyGatewayId: 'one', createdAt: 10, contextSource: 'statusline',
    contextMax: 409600, contextPct: 10, contextUsed: 40960, nativeRuntime: { epoch: 2 } };
  const snapshot = { title: 'renamed', contextMax: 326860, contextPct: 18, contextUsed: 37097 };
  assert.deepEqual(preserveLiveContext(live, snapshot), { ...snapshot, contextMax: 409600, contextPct: 10, contextUsed: 40960 });
  assert.equal(snapshot.contextMax, 326860);
  const second = preserveLiveContext(live, { ...snapshot, id: 'a', createdAt: 11 });
  assert.equal(second.contextMax, 409600);
  assert.equal(second.createdAt, 11);
  const title = { title: 'renamed' };
  assert.equal(preserveLiveContext(live, title), title);
  for (const patch of [{ kind:'codex' }, { companyRoute:'local' }, { contextSource:'transcript' }]) {
    assert.equal(preserveLiveContext({ ...live, ...patch }, snapshot), snapshot);
  }
  for (const patch of [{ id:'b' }, { kind:'codeagent' }, { companyGatewayId:'two' }, { companyRoute:'local' }, { nativeRuntime:{ epoch:3 } }]) {
    const next = { ...snapshot, ...patch };
    assert.equal(preserveLiveContext(live, next), next);
  }
});

test('收回真实终端，改用新卡片用量，继续接收同一代后续读数', () => {
  const { preserveLiveContext } = require('../core/claude-context-fallback');
  const { mergeChannelMeta } = require('../renderer/channel-session-merge');
  const local = { id:'p', kind:'claude-resume', companyRoute:'proxy', contextSource:'statusline',
    channelPrimary:'structured', agentRuntime:'pty', channel:'pty', channelFence:3,
    contextMax:409600, contextUsed:40960, contextPct:10 };
  const native = { id:'p', kind:'claude-resume', companyRoute:'proxy', channel:'structured', channelFence:4,
    channelPrimary:'structured', runtimeBackend:'claude-stream-json', agentRuntime:'native',
    nativeRuntime:{epoch:3, revision:1}, contextUsed:12500, contextMax:1000000, contextPct:12500/950000*100 };
  const first = preserveLiveContext(local, native);
  assert.equal(first, native);
  assert.equal(mergeChannelMeta(local, first).swapped, true);
  Object.assign(local, first);
  mergeChannelMeta(local, native, {force:true});
  assert.notEqual(local.contextSource, 'statusline');
  const next = { ...native, nativeRuntime:{epoch:3, revision:2}, contextPct:2, contextUsed:19000 };
  assert.equal(preserveLiveContext(local, next), next);
  assert.equal(preserveLiveContext({ ...local, contextSource:'statusline' }, next), next);
});

test('IPC validates a sparse patch, preserves adjacent preferences and rejects unsupported tools', t => {
  const { hub } = fixture(t);
  const api = require('../main/ipc/config-handlers');
  const old = { runtime:{ other:true, agentContextWindows:{dsh:32000} } };
  const saved = api.buildConfigJsonUpdate(old, {agentContextWindows:{claude:'1M',codex:'512k',pi:2000000}, structuredPrimaryByKind:{codex:false}});
  assert.deepEqual(saved.runtime.agentContextWindows,{claude:1000000,codex:512000,dsh:32000,pi:2000000});
  assert.equal(saved.runtime.other,true);
  assert.equal(saved.runtime.structuredPrimaryByKind.codex,false);
  hub.saveConfig(saved);
  assert.deepEqual(api.toEditableConfig(hub.getConfig()).agentContextWindows,saved.runtime.agentContextWindows);
  for (const bad of [-1, 31999, 2000001, 4.1, true, {}, [], Infinity, NaN, '3M','1e6','2Kms','32K + 1','0.1','', '   ']) {
    assert.throws(() => api.buildConfigJsonUpdate(old, {agentContextWindows:{claude:bad}}), /32K/);
  }
  for (const bad of [null, 5, [], {codeagent:400000}, {glm:'1M'}, JSON.parse('{"__proto__":null}')]) {
    assert.throws(() => api.buildConfigJsonUpdate(old, {agentContextWindows:bad}));
  }
  const reset = api.buildConfigJsonUpdate(saved, {agentContextWindows:{claude:0,codex:'auto',dsh:null,pi:'自动'}});
  assert.equal(reset.runtime.agentContextWindows, undefined);
  assert.deepEqual(old.runtime.agentContextWindows,{dsh:32000});
});

test('manual values are snapshots, do not leak to other tools or migrate pre-existing automatic sessions', () => {
  const win = require('../core/agent-context-windows');
  const config = {agentContextWindows:{codex:2000000, dsh:32000}};
  assert.equal(win.parse(' 1.5m '),1500000);
  assert.equal(win.snapshot('deepseek-acp', {}, true, config),32000);
  assert.equal(win.snapshot('codex', {}, true, config),2000000);
  assert.equal(win.snapshot('codex-resume', {}, false, config),null);
  assert.equal(win.snapshot('codex-resume', {contextWindowOverride:400000}, false, config),400000);
  assert.equal(win.snapshot('pi', {}, true, config),null);
  assert.equal(win.snapshot('codeagent', {contextWindowOverride:512000}, true, config),null);
  const meta = require('../core/session-capabilities').buildSessionResumeMeta({kind:'codex',id:sessionId,contextWindowOverride:2000000});
  assert.equal(meta.contextWindowOverride,2000000);
});

test('external CLI sync follows the same preferences and restores the original files', t => {
  const { hub, dataDir, home, endpoint } = fixture(t);
  const ext = require('../core/external-cli-proxy');
  const file = path.join(home,'.claude','settings.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,'{"env":{"LOCAL":"keep"}}');
  const opts = {homeDir:home,env:{USERPROFILE:home},endpoint,model};
  hub.saveConfig({runtime:{agentContextWindows:{claude:1000000,codex:2000000,dsh:512000}}});
  const { wrapperDir } = ext.enableExternalCli(dataDir,opts);
  assert.equal(read(file).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,'1000000');
  assert.equal(read(path.join(home,'.codex','hubh-company-model-catalog.json')).models[0].max_context_window,2000000);
  const patch = path.join(wrapperDir,'hubh-dsh-patch.yaml');
  assert.ok(fs.readFileSync(patch,'utf8').includes('"contextWindow": 512000'));
  hub.saveConfig({});
  ext.syncExternalCli(dataDir,opts);
  assert.equal(read(file).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS,'326860');
  ext.disableExternalCli(dataDir,opts);
  assert.equal(fs.readFileSync(file,'utf8'),'{"env":{"LOCAL":"keep"}}');
});
