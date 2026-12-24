'use strict';
// 隔离 Hub 不去领真的免费模型 key（2026-12-23：全新目录打开启动窗口，用测试机的 w3 免密登录真领到过两把）。
// 跑的是产品自己的代码：main.js 里的 freeClaimTestHook 原文、api-gateway:claim-free 处理函数、w3 登录中心的状态读法。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { buildIsolatedHubEnv, guardFreeClaim } = require('./helpers/hub-launcher');
const { initialStatus } = require('../core/w3-login/state');
const free = require('../main/ascend-free-key'), route = require('../main/w3-login-route'), childProcess = require('node:child_process');

function rig(t, base = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(base, 'hub-no-claim-')), data = path.join(root, 'data'); fs.mkdirSync(data);
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); return data;
}
// 按 Hub 进程看到的环境执行 main.js 原文里的钩子，再走真的 IPC 处理函数；真领取一被调用就记下来。
async function claim(t, env) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), m = /const freeClaimTestHook = (\(\) => \{[\s\S]*?\n\});\n/.exec(src.replace(/\r\n/g, '\n')); assert.ok(m, 'main.js 里有领取钩子');
  const iso = require('../core/w3-login/test-isolation');
  const hook = new Function('process', 'w3LoginCenter', 'require', 'getHubDataDir', 'return ' + m[1])({ env }, { status: () => ({ state: 'unknown' }) },
    () => ({ w3TestHooksEnabled: o => iso.w3TestHooksEnabled({ ...o, env, tempDir: env.TEMP || env.TMP || os.tmpdir(), home: env.USERPROFILE }) }), () => env.CLAUDE_HUB_DATA_DIR);
  const real = t.mock.method(free, 'claimFreeKey', async () => ({ ok: false, code: 'needs_login', message: 'REAL' })), net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('不该联网'); });
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = env.CLAUDE_HUB_DATA_DIR; const handlers = new Map();
  try {
    require('../main/ipc/config-handlers').registerConfigIpc({ handle: (n, f) => handlers.set(n, f), on() {} }, { freeClaimTestHook: hook, companyProxyService: { applyGatewayChange: async () => ({}), status: () => ({}) }, clearSessionManagerConfigCache() {}, sendToRenderer() {} });
    // Token 页「default 分组」是另一条领取入口，用同一个钩子（2026-12-24 补）。
    require('../main/ipc/token-channels-handlers').registerTokenChannelsIpc({ handle: (n, f) => handlers.set(n, f) }, { dataDir: () => env.CLAUDE_HUB_DATA_DIR, isCompany: () => true, freeClaimTestHook: hook });
    const d = await handlers.get('token-channels:claim-default')({}); assert.equal(d.ok, false);
    const r = await handlers.get('api-gateway:claim-free')({}, { useFor: ['claude'] });
    return { r, real: real.mock.callCount(), net: net.mock.callCount() };
  } finally { if (prev == null) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; real.mock.restore(); net.mock.restore(); }
}

for (const windowMode of ['hidden', 'background', 'visible']) test(`默认启动（${windowMode}）：点领取不走真领取、不联网，也没写下 key`, async t => {
  const data = rig(t), env = buildIsolatedHubEnv(data, {}, process.env, { windowMode });
  assert.equal(guardFreeClaim(env), 'hook'); assert.equal(fs.existsSync(path.join(data, 'w3-login')), false, '不动 w3 状态');
  const x = await claim(t, env);
  assert.deepEqual([x.r.ok, x.r.code, x.real, x.net], [false, 'needs_login', 0, 0]); assert.equal(fs.existsSync(path.join(data, 'api-gateway', 'gateway.json')), false);
  const bare = { ...env }; delete bare.AI_HUB_TEST_FREE_CLAIM_GATEWAY;
  assert.equal((await claim(t, bare)).real, 2, '反例：没有这层保护，两个入口都会走真领取');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), /checkin: getAscendCheckin, sendToRenderer, freeClaimTestHook,/, '两处接线用同一个钩子');
});

test('用例自己给了假网关或关掉钩子：照它的来', t => {
  const data = rig(t), own = 'http://127.0.0.1:34567/v1';
  assert.equal(buildIsolatedHubEnv(data, { AI_HUB_TEST_FREE_CLAIM_GATEWAY: own }, {}, { windowMode: 'hidden' }).AI_HUB_TEST_FREE_CLAIM_GATEWAY, own);
  assert.equal(buildIsolatedHubEnv(data, { AI_HUB_TEST_FREE_CLAIM_GATEWAY: '' }, {}, { windowMode: 'hidden' }).AI_HUB_TEST_FREE_CLAIM_GATEWAY, '');
});

test('数据目录不在系统临时目录（钩子不认）：先写成「已退出 w3」，领取和 default 分组领取都不起 Edge', async t => {
  const data = rig(t), other = rig(t), env = { ...buildIsolatedHubEnv(data, {}, process.env, { windowMode: 'background' }), TEMP: other, TMP: other };
  assert.equal(guardFreeClaim(env), 'paused');
  const status = initialStatus(JSON.parse(fs.readFileSync(path.join(data, 'w3-login', 'state.json'), 'utf8'))); assert.equal(status.paused, true);
  const spawned = ['spawn', 'execFile'].map(k => t.mock.method(childProcess, k, () => { throw new Error('不该起进程'); }));
  route.setCenter({ enabled: () => true, isPaused: () => status.paused, closeIdle: async () => true, withPage: async () => { throw new Error('不该开页面'); } }); t.after(() => route.setCenter(null));
  for (const group of ['free', 'default']) assert.equal((await free.claimFreeKey({ group })).ok, false, group);
  assert.deepEqual(spawned.map(s => s.mock.callCount()), [0, 0]);
  fs.writeFileSync(path.join(data, 'w3-login', 'state.json'), '{"paused":false}'); assert.equal(guardFreeClaim(env), 'own', '用例自己带的 w3 状态不动');
});
