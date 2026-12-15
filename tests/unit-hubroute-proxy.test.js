'use strict';
// 公司版下 pi / Kimi / Qwen / opencode 等 Hub 线路工具：反代没起时，启动中心查状态和新建会话会先把反代拉起来；
// 拉不起来给带原因、不可选的一项，不静默落到工具自带的模型；切到没有模型的工具时，模型下拉不残留上一个工具的选项。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = [];
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hubroute-')); TMP.push(d); return d; };
const COMPANY = { companyCli: true, dshBackend: 'proxy', dshUpstream: '' };

// 假的反代服务：ensureRunning / ensureReady 时写好端点文件（真反代起来后也是这样）。
function fakeService(dataDir, { state = 'running', message = '' } = {}) {
  const calls = [];
  const up = () => { if (state === 'running') require('../core/company-model-proxy').ensureEndpoint(dataDir); return { state, message }; };
  return { calls, ensureRunning: async () => { calls.push('running'); return up(); }, ensureReady: async () => { calls.push('ready'); return up(); } };
}
function handlers(config, service) {
  const map = new Map();
  require('../main/ipc/acp-handlers').registerAcpIpc({ handle: (name, fn) => map.set(name, fn) }, { sessionManager: null, companyProxy: () => service, getConfig: () => config });
  return name => map.get(name)();
}
async function withDataDir(fn) {
  const dir = tmp();
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try { return await fn(dir); } finally { if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before; }
}

for (const [kind, prefix] of [['pi', 'company-proxy/'], ['kimi', 'hub-company/'], ['qwen', 'hub-company/'], ['opencode', 'hub-company/']]) {
  test(`${kind}:status 反代没起时先拉起反代，返回公司线路的模型`, () => withDataDir(async dir => {
    const service = fakeService(dir);
    const status = await handlers(COMPANY, service)(`${kind}:status`);
    assert.ok(service.calls.includes('running'), '查状态会拉起反代');
    assert.ok(status.models.some(m => String(m.id).startsWith(prefix)), JSON.stringify(status.models.map(m => m.id)));
  }));
  test(`${kind}:status 反代拉不起来：返回带原因、不可选的一项，不静默`, () => withDataDir(async dir => {
    const service = fakeService(dir, { state: 'failed', message: '端口被占用' });
    const status = await handlers(COMPANY, service)(`${kind}:status`);
    const problem = status.models.find(m => m.source === 'company-proxy-problem');
    assert.ok(problem && problem.disabled === true, JSON.stringify(status.models));
    assert.match(problem.label, /端口被占用/);
    assert.deepEqual(status.companyRoute, { ok: false, pending: false, message: '端口被占用' });
  }));
}

// 公司版 ZCode（会话种类 glm）的公司线路同样靠本机反代：合入 v5.6.338 主线时接上（原来 zcode:status 不拉反代，新开 Hub 先开 ZCode 只看到「公司模型还没准备好」）。
test('公司版 ZCode：zcode:status 先拉起反代再算线路；反代拉不起来给带原因的一项；新建会话等反代就绪；开关关着时 glm 照旧不经反代', () => withDataDir(async dir => {
  const zm = require('../core/zcode-acp-profile');
  if (!zm.enabled()) return; // 只在公司版仓库里有意义
  const service = fakeService(dir);
  const status = await handlers(COMPANY, service)('zcode:status');
  assert.equal(status.enabled, true);
  assert.ok(service.calls.includes('running'), '查状态会拉起反代');
  assert.ok(status.models.length && status.models.every(m => m.source === 'zcode-company'), JSON.stringify(status.models));
  const bad = fakeService(dir, { state: 'failed', message: '端口被占用' });
  const failed = await handlers(COMPANY, bad)('zcode:status');
  assert.deepEqual(failed.companyRoute, { ok: false, pending: false, message: '端口被占用' });
  assert.ok(failed.models.some(m => m.source === 'company-proxy-problem' && m.disabled));
  const hr = require('../core/hub-route-proxy');
  const launch = fakeService(dir);
  await hr.prepareForLaunch('glm', { model: 'GLM-5.2-WX' }, COMPANY, launch, { dataDir: dir });
  assert.deepEqual(launch.calls, ['ready'], 'ZCode 模型名不带线路前缀，也按公司线路等反代');
  const policy = require.cache[require.resolve('../core/company-ai-policy')];
  const saved = policy.exports.ZCODE_COMPANY_ENABLED;
  policy.exports = { ...policy.exports, ZCODE_COMPANY_ENABLED: false };
  try {
    assert.equal(hr.needsProxy('glm', COMPANY, { dataDir: dir }), false, '开关关着时 glm 是原来的 Token Plan 老路');
    assert.deepEqual(await handlers(COMPANY, fakeService(dir))('zcode:status'), { enabled: false });
  } finally { policy.exports = { ...policy.exports, ZCODE_COMPANY_ENABLED: saved }; }
}));

test('非公司版：查状态不拉起反代，行为不变', () => withDataDir(async dir => {
  const service = fakeService(dir);
  const status = await handlers({ companyCli: false }, service)('pi:status');
  assert.deepEqual(service.calls, []);
  assert.equal(status.companyRoute, undefined);
}));

test('新建会话：公司线路（含没指定模型的默认）等反代就绪；DeepSeek 等其他线路不等；没就绪报原因', async () => {
  const hr = require('../core/hub-route-proxy');
  const dir = tmp();
  const ok = fakeService(dir);
  await hr.prepareForLaunch('pi', { model: '' }, COMPANY, ok, { dataDir: dir });
  await hr.prepareForLaunch('kimi', { model: 'hub-company/GLM-5.2-WX' }, COMPANY, ok, { dataDir: dir });
  assert.deepEqual(ok.calls, ['ready', 'ready']);
  const other = fakeService(dir);
  await hr.prepareForLaunch('pi', { model: 'deepseek/deepseek-v4-flash' }, COMPANY, other, { dataDir: dir });
  await hr.prepareForLaunch('pi', { model: '' }, { companyCli: false }, other, { dataDir: dir });
  assert.deepEqual(other.calls, []);
  const gw = fakeService(dir);
  await hr.prepareForLaunch('opencode', { model: '' }, { ...COMPANY, dshUpstream: 'gateway' }, gw, { dataDir: dir });
  assert.deepEqual(gw.calls, ['running'], '网关线路只要反代在跑');
  const bad = fakeService(dir, { state: 'failed', message: '模型通道启动失败' });
  await assert.rejects(hr.prepareForLaunch('qwen', { model: '' }, COMPANY, bad, { dataDir: dir }), /模型通道启动失败/);
});

test('main 新建会话前检查接上 Hub 线路工具（ensureSessionLaunchAuth 调 prepareForLaunch）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function ensureSessionLaunchAuth'), src.indexOf('async function ensureSessionLaunchAuth') + 4000);
  assert.match(fn, /hub-route-proxy'\)\.prepareForLaunch\(kind, opts/);
});

test('公司版 pi 没有任何 Hub 线路、也没指定模型：不静默起到 pi 自带模型，报原因', () => {
  const pi = require('../core/pi-cli-profile');
  const prefix = tmp();
  const pkg = path.join(prefix, 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(path.join(pkg, 'dist', 'bundle'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'dist', 'bundle', 'cli.js'), '');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.5.2' }));
  const env = { PATH: path.dirname(process.execPath), AI_HUB_CLI_TOOLS_DIR: tmp(), NPM_CONFIG_PREFIX: prefix };
  assert.throws(() => pi.buildPiCliOptions('pi', { id: 'hub-x', cwd: 'D:\\w', model: '' }, COMPANY, tmp(), env),
    err => err.code === 'PI_COMPANY_ROUTE_NOT_READY' && /公司模型/.test(err.message));
  // 个人版照旧：没有线路就用 pi 自己的配置。
  assert.doesNotThrow(() => pi.buildPiCliOptions('pi', { id: 'hub-y', cwd: 'D:\\w', model: '' }, {}, tmp(), env));
});

test('启动中心切到没有模型的工具：清空并隐藏模型下拉，不残留上一个工具的选项', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  const branch = src.slice(src.indexOf('if (!hasModels) {'), src.indexOf('if (!hasModels) {') + 1600);
  assert.ok(branch.includes('modelSelect.replaceChildren(); delete modelSelect.dataset.builtFor;'));
  assert.match(branch, /new-session-model-field'\);\s*if \(staleModelField\) staleModelField\.hidden = true;/);
});

test('启动中心：Hub 线路工具的公司模型通道异常时就地提示，并给「重新启动模型通道」按钮', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /id="new-session-hubroute-note"/);
  assert.match(html, /id="new-session-hubroute-retry"[^>]*>重新启动模型通道</);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(src, /company-proxy:restart/);
  assert.match(src, /function paintHubRouteNote/);
});

// ---------------------------------------------------------------- 复审返工（P0-1、P1-1/2/3、P2）
test('P0-1 启动中心来回切工具：CodeAgent → 无模型工具 → 切回 CodeAgent，模型下拉重新建好，不是空的', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  const branch = src.slice(src.indexOf('if (!hasModels) {'), src.indexOf('if (!hasModels) {') + 1600);
  const clearLine = branch.split('\n').find(line => line.includes('modelSelect.replaceChildren()'));
  assert.ok(clearLine, '无模型分支要清空下拉');
  const buildAt = src.indexOf('if (modelSelect.dataset.builtFor !== wanted) {');
  const build = src.slice(buildAt, src.indexOf('\n    }', buildAt) + 6);
  // 用假的下拉按真实代码走一遍：建 CodeAgent 的选项 → 切到无模型工具清空 → 切回 CodeAgent。
  const modelSelect = { dataset: {}, innerHTML: '', replaceChildren() { this.innerHTML = ''; } };
  const run = new Function('modelSelect', 'wanted', 'nativeCodeagentOption', 'listed', 'greyedHtml', 'escapeHtml', 'choiceValue', 'selectedKind', 'usageAttrs', build);
  const args = ['codeagent|A', '', [{ id: 'A', label: 'A' }], '', x => x, o => o.id, 'codeagent', () => ''];
  run(modelSelect, ...args);
  assert.match(modelSelect.innerHTML, /<option value="A">A<\/option>/);
  new Function('modelSelect', clearLine)(modelSelect);
  assert.equal(modelSelect.innerHTML, '');
  run(modelSelect, ...args);
  assert.match(modelSelect.innerHTML, /<option value="A">A<\/option>/, '切回来下拉重新建好');
});

function statusService(state, extra = {}) {
  const calls = [];
  return { calls, status: () => ({ state: 'stopped' }),
    ensureRunning: async () => { calls.push('running'); return { state, ...extra }; }, ensureReady: async () => { calls.push('ready'); return { state, ...extra }; } };
}
test('P1-1 网关用户：反代常态 not-ready（端点已在跑）算可用，新建会话也放行', async () => {
  const hr = require('../core/hub-route-proxy');
  const gw = { ...COMPANY, dshUpstream: 'gateway' };
  assert.deepEqual(await hr.prepareForStatus('pi', gw, statusService('not-ready', { code: 'LOGIN_NEEDED' }), { dataDir: tmp() }), { ok: true });
  await hr.prepareForLaunch('kimi', { model: '' }, gw, statusService('not-ready', { code: 'LOGIN_NEEDED' }), { dataDir: tmp() });
  await assert.rejects(hr.prepareForLaunch('kimi', { model: '' }, gw, statusService('failed', { message: '端口被占用' }), { dataDir: tmp() }), /端口被占用/);
});
test('P1-1 公司上游：只有启动中、首次签名初始化算「正在准备」；未登录等其他 not-ready 立刻落终态带原因', async () => {
  const hr = require('../core/hub-route-proxy');
  const dir = tmp();
  assert.equal((await hr.prepareForStatus('pi', COMPANY, statusService('starting'), { dataDir: dir })).pending, true);
  assert.equal((await hr.prepareForStatus('pi', COMPANY, statusService('not-ready', { code: 'INITIALIZING' }), { dataDir: dir })).pending, true);
  assert.equal((await hr.prepareForStatus('pi', COMPANY, statusService('not-ready'), { dataDir: dir })).pending, true);
  assert.deepEqual(await hr.prepareForStatus('pi', COMPANY, statusService('not-ready', { code: 'LOGIN_NEEDED', message: 'CodeAgent 还没登录' }), { dataDir: dir }),
    { ok: false, pending: false, message: 'CodeAgent 还没登录' });
});
test('P1-1 启动中心：关弹窗、切工具时停掉自动重查，自动重查有次数上限，到点落终态并露出按钮', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  const at = src.indexOf('function closeNewSessionModal');
  assert.ok(src.slice(at, at + 400).includes('stopHubRouteRecheck()'));
  assert.ok(src.includes('HUB_ROUTE_RECHECK_MAX'));
  assert.ok(src.includes('hubRouteRecheckKind !== selectedKind'));
});

test('P1-2 上次已明确失败：查状态不再重拉反代（由用户点「重新启动模型通道」触发）', async () => {
  const hr = require('../core/hub-route-proxy');
  const service = statusService('running');
  service.status = () => ({ state: 'failed', message: '模型通道启动失败' });
  assert.deepEqual(await hr.prepareForStatus('pi', COMPANY, service, { dataDir: tmp() }), { ok: false, pending: false, message: '模型通道启动失败' });
  assert.deepEqual(service.calls, []);
});
test('P1-2 后台预查：工具没装、DSH 用自有接口、公司模型通道整体关闭时不主动拉反代', () => withDataDir(async dir => {
  const map = new Map();
  const service = fakeService(dir);
  const register = config => require('../main/ipc/acp-handlers').registerAcpIpc({ handle: (name, fn) => map.set(name, fn) }, { sessionManager: null, companyProxy: () => service, getConfig: () => config });
  const prev = process.env.AI_HUB_CLI_TOOLS_DIR; process.env.AI_HUB_CLI_TOOLS_DIR = tmp();
  try {
    for (const config of [{ ...COMPANY, dshBackend: 'api', dshApiBaseUrl: 'https://own.example/v1' }, { ...COMPANY, companyProxyEnabled: false }]) {
      register(config);
      await map.get('kimi:status')(null, { background: true });
    }
    register(COMPANY);
    await map.get('opencode:status')(null, { background: true }); // 测试机上没装 opencode
  } finally { if (prev === undefined) delete process.env.AI_HUB_CLI_TOOLS_DIR; else process.env.AI_HUB_CLI_TOOLS_DIR = prev; }
  assert.deepEqual(service.calls, []);
}));
test('P1-2 启动中心：5 个 Hub 线路工具的状态查询不拖慢 CodeAgent/Claude/Codex 主目录绘制，且标为后台预查', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  const at = src.indexOf('function loadPrimaryModelCatalogs');
  const fn = src.slice(at, at + 900);
  assert.ok(!fn.includes("'codeagent', 'pi'"));
  assert.ok(fn.includes('HUB_ROUTE_TOOL_KINDS.forEach(kind => { void loadModelCatalog(kind, { background: true })'));
});
test('P1-2 自有接口用户（DSH 选自有接口）没指定模型新建 Kimi/Qwen/opencode：走 hub-own，不等公司反代；pi 照旧', () => {
  const hr = require('../core/hub-route-proxy');
  const own = { ...COMPANY, dshBackend: 'api', dshApiBaseUrl: 'https://own.example/v1' };
  for (const kind of ['kimi', 'qwen', 'opencode', 'hermes']) assert.equal(hr.usesCompanyLine(kind, { model: '' }, own), false, kind);
  assert.equal(hr.usesCompanyLine('pi', { model: '' }, own), true);
  assert.equal(hr.usesCompanyLine('kimi', { model: '' }, COMPANY), true);
});

test('P1-3 公司版 kimi:status 反代没起时不把 Kimi 自带模型（kimi-code/…）放进清单', () => withDataDir(async dir => {
  // 只看公司线路：清掉本机可能有的 DeepSeek / 套餐 Key（有它们时本来就有别的 Hub 线路）。
  const saved = {}; for (const k of ['DEEPSEEK_API_KEY', 'AI_HUB_TOKEN_PLAN_KEY']) { saved[k] = process.env[k]; delete process.env[k]; }
  let status;
  try { status = await handlers(COMPANY, fakeService(dir, { state: 'failed', message: '端口被占用' }))('kimi:status'); }
  finally { for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v; }
  assert.ok(!status.models.some(m => /^kimi-code\//.test(String(m.id))), JSON.stringify(status.models.map(m => m.id)));
}));
test('P1-3 公司版 Kimi 没有 Hub 线路、也没指定模型：报原因，不静默起到 Kimi 自带登录；opencode / Hermes 同样兜底', () => {
  const kimi = require('../core/kimi-acp-profile');
  assert.throws(() => kimi.resolveLaunch({ id: 'k', model: '' }, COMPANY, tmp(), { PATH: '' }), err => err.code === 'KIMI_COMPANY_ROUTE_NOT_READY' && /公司模型/.test(err.message));
  assert.doesNotThrow(() => kimi.resolveLaunch({ id: 'k2', model: '' }, {}, tmp(), { PATH: '' }), '个人版照旧');
  for (const [file, code] of [['opencode-cli-profile.js', 'OPENCODE_COMPANY_ROUTE_NOT_READY'], ['hermes-cli-profile.js', 'HERMES_COMPANY_ROUTE_NOT_READY']]) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'core', file), 'utf8');
    const at = src.indexOf('if (!model && !routes.length && config.companyCli)');
    assert.ok(at > 0 && src.slice(at, at + 300).includes(code), file);
  }
});

test('P2-3 点「重新启动模型通道」失败（返回 ok:false）时就地写原因，不再白等一次查状态', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  const at = src.indexOf('async function restartHubRouteProxy');
  const fn = src.slice(at, at + 1200);
  assert.ok(fn.includes('result?.ok === false'));
  assert.ok(fn.includes('hubRouteRestartError'));
});

// 审查 P1-1（2026-12-15）：群聊加成员不经 ensureSessionLaunchAuth，以前不准备反代，反代停着时 ZCode 成员直接报「公司模型还没准备好」。
// 走真实的 createMeetingSubAdder，prepareLaunchRoute 用与 main.js 同一接法（hub-route-proxy.prepareRouteLaunch + 反代服务）。
test('群聊加 ZCode 成员：反代停着时先准备反代、没就绪报原因且不建成员；千问同样先准备（同一入口）', () => withDataDir(async dir => {
  if (!require('../core/zcode-acp-profile').enabled()) return;
  const hr = require('../core/hub-route-proxy');
  const created = [];
  const deps = (service) => ({
    fs, path, logger: { warn() {}, log() {} }, getHookPort: () => 0, getHubDataDir: () => dir, getMeetingWorkspaceDir: () => dir,
    getSlotPromptName: () => 'x', groupchat: {}, hookToken: 't', isClaudeFamily: () => false, isCodexBaseKind: () => false, isIsolatedHub: () => true,
    kindLabels: {}, scenes: {}, slotIds: [], sendToRenderer() {}, registerSessionForTap() {}, workspaceService: null,
    meetingManager: { getMeeting: () => ({ id: 'm1', groupChat: true, subSessions: [], workspace: dir }), addSubSession: () => null },
    sessionManager: { createSession: async (kind) => { created.push(kind); throw new Error('CREATED'); }, closeSession() {} },
    ensureLaunchAuth: async () => {},
    prepareLaunchRoute: (kind, opts) => hr.prepareRouteLaunch(kind, opts, COMPANY, service, { dataDir: dir }),
  });
  const stopped = fakeService(dir, { state: 'stopped', message: '本机模型通道没有启动（测试）' });
  const add = require('../main/ipc/meeting-create-handlers').createMeetingSubAdder(deps(stopped));
  await assert.rejects(add('m1', 'glm', {}), /本机模型通道没有启动（测试）/);
  assert.deepEqual(stopped.calls, ['ready'], '先按公司线路准备反代');
  assert.deepEqual(created, [], '反代没就绪不建成员');
  // 反代就绪：照常往下建（这里的建会话是假的，只看走到了）。
  const ok = fakeService(dir);
  await assert.rejects(require('../main/ipc/meeting-create-handlers').createMeetingSubAdder(deps(ok))('m1', 'glm', {}), /CREATED/);
  assert.deepEqual(created, ['glm']);
  // 千问成员：同一入口也先准备反代（2026-12-15 起 Hub 线路工具在群聊入口一律补上，详见 unit-hubroute-prep-entrypoints）。
  const q = fakeService(dir);
  await assert.rejects(require('../main/ipc/meeting-create-handlers').createMeetingSubAdder(deps(q))('m1', 'qwen', {}), /CREATED/);
  assert.deepEqual(q.calls, ['ready']);
  // 建群的成员预检也带上。
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'meeting-create-handlers.js'), 'utf8');
  assert.match(src, /map\(slot => prepareLaunchRoute\(slot\.kind, \{ model: slot\.model \}\)\)/);
}));
