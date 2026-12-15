'use strict';
// 公司版 Hub 线路工具（pi、Kimi、Qwen、opencode、Hermes，及公司版 ZCode）在不经 main.js ensureSessionLaunchAuth 的三处入口
// ——群聊加成员、建群预检、卡片 ⇄ 终端交接——都要先准备公司线路的本机反代（2026-12-15）。
// 以前只给 ZCode 接了：反代停着时，建群 / 交接直接失败或看到「公司模型没准备好」。
// 这里都走真实的入口代码（createMeetingSubAdder、create-meeting 处理器、ChannelController + 各家真实适配器 + 真实宿主 ctx + 真实 wiring），
// 反代服务用替身记录调用。三处的接法与 main.js 一致（prepareHubRoute → hub-route-proxy.prepareRouteLaunch，
// setChannelPrecheck → hub-route-proxy.precheckHandoff；源码接线见 unit-zcode-acp「P1-1 接线」）。
// 旧代码（c32e9583d）只有 prepareZcodeLaunch / ZCode 自己的交接检查：下面用它们代入，即是旧行为，断言据此在旧代码上失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hr = require('../core/hub-route-proxy');
const prepareEntry = hr.prepareRouteLaunch || hr.prepareZcodeLaunch;
const handoffEntry = hr.precheckHandoff
  || ((meta, channel, prepareRoute) => require('../core/zcode-acp-profile').precheckHandoff(meta, channel, { prepareRoute }));

const TMP = [];
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hubroute-prep-')); TMP.push(d); return d; };
const COMPANY = { companyCli: true, dshBackend: 'proxy', dshUpstream: '' };
const STOPPED_MSG = '本机模型通道没有启动（测试）';
const HUB_ROUTE = ['pi', 'kimi', 'qwen', 'opencode', 'hermes'];
const NON_HUB = ['codeagent', 'codex', 'claude'];

function fakeService(state = 'running') {
  const calls = [];
  const reply = () => ({ state, message: state === 'running' ? '' : STOPPED_MSG });
  return { calls, status: () => ({ state }), ensureRunning: async () => { calls.push('running'); return reply(); }, ensureReady: async () => { calls.push('ready'); return reply(); } };
}
const prepareWith = (service, dir, config = COMPANY) => (kind, opts) => prepareEntry(kind, opts, config, service, { dataDir: dir });

// 这一版公司群聊里，Hub 线路工具只有千问（及公司版 ZCode）能进群；Kimi、pi、opencode、Hermes 被成员种类策略挡在前面
// （core/company-ai-policy.js GROUP_UNSUPPORTED_REASON），走不到反代准备。千问按真实策略测；另外四家临时放开策略，
// 测「它们进群那天」同一入口也会先准备反代，免得到时再漏一次。
const GROUP_OPEN = ['qwen'];
async function withGroupKind(kind, fn) {
  if (GROUP_OPEN.includes(kind)) return fn();
  const pol = require('../core/company-ai-policy');
  const saved = pol.assertGroupKind;
  pol.assertGroupKind = () => {};
  try { return await fn(); } finally { pol.assertGroupKind = saved; }
}

// ── 群聊加成员（createMeetingSubAdder）──
function adder(dir, prepareLaunchRoute, created) {
  return require('../main/ipc/meeting-create-handlers').createMeetingSubAdder({
    fs, path, logger: { warn() {}, log() {} }, getHookPort: () => 0, getHubDataDir: () => dir, getMeetingWorkspaceDir: () => dir,
    getSlotPromptName: () => 'x', groupchat: {}, hookToken: 't', isClaudeFamily: () => false, isCodexBaseKind: () => false, isIsolatedHub: () => true,
    kindLabels: {}, scenes: {}, slotIds: [], sendToRenderer() {}, registerSessionForTap() {}, workspaceService: null,
    meetingManager: { getMeeting: () => ({ id: 'm1', groupChat: true, subSessions: [], workspace: dir }), addSubSession: () => null },
    sessionManager: { createSession: async kind => { created.push(kind); throw new Error('CREATED'); }, closeSession() {} },
    ensureLaunchAuth: async () => {},
    prepareLaunchRoute,
  });
}

for (const kind of HUB_ROUTE) {
  test(`群聊加 ${kind} 成员：反代停着时先准备反代，没就绪报原因、不建成员；就绪照常建`, async () => {
    const dir = tmp();
    const created = [];
    const stopped = fakeService('stopped');
    const ok = fakeService('running');
    await withGroupKind(kind, async () => {
      await assert.rejects(adder(dir, prepareWith(stopped, dir), created)('m1', kind, {}), new RegExp(STOPPED_MSG));
      await assert.rejects(adder(dir, prepareWith(ok, dir), created)('m1', kind, {}), /CREATED/);
    });
    assert.deepEqual(stopped.calls, ['ready'], `${kind} 加成员前按公司线路准备反代`);
    assert.deepEqual(ok.calls, ['ready']);
    assert.deepEqual(created, [kind], '反代没就绪不建成员；就绪照常建');
  });
}

// ── 建群预检（create-meeting 处理器）──
function createMeeting(dir, prepareLaunchRoute) {
  const handlers = new Map();
  require('../main/ipc/meeting-create-handlers').registerMeetingCreateIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    ensureLaunchAuth: async () => {}, prepareLaunchRoute, getHubDataDir: () => dir, logger: { warn() {}, log() {} },
    // 预检之后的建群步骤与本测试无关：到这里就停。
    meetingManager: { createMeeting() { throw new Error('PRECHECK_PASSED'); } }, sendToRenderer() {}, groupchat: {},
  });
  return slots => handlers.get('create-meeting')(null, { slots });
}

test('建群预检：反代停着时含 pi / Kimi / Qwen / opencode / Hermes 的群先准备反代，没就绪报原因、不建群', async () => {
  for (const kind of HUB_ROUTE) {
    const dir = tmp();
    const stopped = fakeService('stopped');
    await withGroupKind(kind, () => assert.rejects(createMeeting(dir, prepareWith(stopped, dir))([{ kind }]), new RegExp(STOPPED_MSG), kind));
    assert.deepEqual(stopped.calls, ['ready'], `${kind} 建群预检按公司线路准备反代`);
  }
  // 两家一起建群（千问 + Kimi，Kimi 临时放开）：两家都准备（并发，同一反代服务）。
  const dir = tmp();
  const both = fakeService('stopped');
  await withGroupKind('kimi', () => assert.rejects(createMeeting(dir, prepareWith(both, dir))([{ kind: 'qwen' }, { kind: 'kimi' }]), new RegExp(STOPPED_MSG)));
  assert.deepEqual(both.calls, ['ready', 'ready']);
});

// ── 卡片 ⇄ 终端交接（真实控制器 + 各家真实适配器）──
async function handoffWorld(kind, { proxy = 'running', config = COMPANY } = {}) {
  const { ChannelController } = require('../core/channel/handoff-controller');
  const { ChannelLease } = require('../core/channel/channel-lease');
  const { FallbackPolicy } = require('../core/channel/fallback-policy');
  const { AcpSession } = require('../core/acp-session');
  const registry = require('../core/channel/registry');
  const wiring = require('../core/session-channel-wiring');
  const hostMod = require('../core/session-channel-host');
  const dir = tmp();
  const calls = { stops: 0 };
  const service = fakeService(proxy);
  const card = Object.assign(Object.create(AcpSession.prototype), { active: null, kill() {} });
  const info = { id: 'hub-h', kind, cwd: dir, acpSid: 'ses_1', acpProfileId: `${kind}:company`, runtimeBackend: 'acp', permissionMode: 'default', channelPrimary: 'structured' };
  const manager = Object.assign({ sessions: new Map([['hub-h', { info, pty: card }]]) }, wiring.methods);
  manager.stopSessionForChannel = async () => { calls.stops++; return true; };
  manager.switchSessionChannel = async () => { throw new Error('不该走到启动目标'); };
  // 与 main.js 同一接法（旧代码没有这个注册口：跳过注册，交接照旧直接停卡片）。
  manager.setChannelPrecheck?.((meta, channel) => handoffEntry(meta, channel, prepareWith(service, dir, config)));
  const realHost = hostMod.createChannelHost(manager);
  const host = { context: id => realHost.context(id), async deliver() { return { ok: true }; }, setChannel() {}, isTurnActive: () => false, wasTurnActive: () => false,
    async interrupt() {}, holderOf: () => null, isChannelDead: () => false };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: path.join(dir, 'ch'), host, registry: { adapterFor: () => registry.adapterFor(kind) }, policy: new FallbackPolicy() });
  c.register('hub-h', { kind, channel: 'structured', key: `${kind}:hub-h` });
  return { c, calls, service };
}

for (const kind of ['pi', 'kimi', 'qwen', 'opencode']) {
  test(`${kind} 卡片 ⇄ 终端交接：反代停着时先准备反代，没就绪不停原卡片、留在卡片说原因；就绪照常交接`, async () => {
    let w = await handoffWorld(kind, { proxy: 'stopped' });
    const r = await w.c.takeover('hub-h', 'pty', { immediate: true });
    assert.equal(r.ok, false);
    assert.equal(w.calls.stops, 0, `${kind}：反代没就绪时原卡片没被停`);
    assert.equal(r.channel, 'structured');
    assert.deepEqual(w.service.calls, ['ready'], `${kind}：交接前按公司线路准备反代`);
    assert.match(w.c.getState('hub-h').reason, new RegExp(STOPPED_MSG));
    w = await handoffWorld(kind);
    await w.c.takeover('hub-h', 'pty', { immediate: true });
    assert.ok(w.calls.stops >= 1, '检查通过后照常停原卡片');
    assert.deepEqual(w.service.calls, ['ready']);
  });
}

test('Hermes 没有卡片 ⇄ 终端交接（只有卡片会话，不在通道注册表里），交接入口不涉及；交接检查入口对它照样能准备反代', async () => {
  const registry = require('../core/channel/registry');
  assert.equal(registry.channelFamily('hermes'), null);
  const s = fakeService('stopped');
  await assert.rejects(handoffEntry({ kind: 'hermes' }, 'pty', prepareWith(s, tmp())), new RegExp(STOPPED_MSG));
  assert.deepEqual(s.calls, ['ready']);
});

// ── 非 Hub 线路工具：三处都不碰反代 ──
test('CodeAgent / Codex / Claude：加成员、建群预检、交接检查三处都零调用反代', async () => {
  const registry = require('../core/channel/registry');
  for (const kind of NON_HUB) {
    const dir = tmp();
    const s = fakeService('stopped');
    const seen = [];
    const prep = (k, o) => { seen.push(k); return prepareWith(s, dir)(k, o); };
    await adder(dir, prep, []).call(null, 'm1', kind, {}).catch(() => {});
    await createMeeting(dir, prep)([{ kind }]).catch(() => {});
    await handoffEntry({ kind }, 'pty', prep);
    await handoffEntry({ kind }, 'structured', prep);
    assert.deepEqual(s.calls, [], `${kind} 不碰反代`);
    assert.ok(seen.filter(k => k === kind).length >= 3, `${kind}：三处都确实走到了准备入口（${seen.join(',')}）`);
    const adapter = registry.adapterFor(kind);
    assert.equal(typeof adapter?.precheck, 'undefined', `${kind} 适配器没有交接前检查`);
  }
});

// ── 非公司版、共享主机、不走公司线路、开关关着的 glm：一律直接放行 ──
test('非公司版 / 不走公司线路 / 开关关着的 glm：三处都直接放行、不碰反代', async () => {
  for (const kind of [...HUB_ROUTE, 'glm']) {
    const dir = tmp();
    const s = fakeService('stopped');
    const home = prepareWith(s, dir, { companyCli: false });
    await withGroupKind(kind, async () => {
      await adder(dir, home, []).call(null, 'm1', kind, {}).catch(() => {});
      await createMeeting(dir, home)([{ kind }]).catch(() => {});
    });
    await handoffEntry({ kind }, 'pty', home);
    assert.deepEqual(s.calls, [], `${kind}：非公司版不碰反代`);
  }
  // 公司版里点名了非公司线路的模型（如自有接口）：不准备反代。
  for (const kind of ['kimi', 'qwen', 'opencode', 'hermes']) {
    const s = fakeService('stopped');
    await prepareWith(s, tmp())(kind, { model: 'hub-own/some-model' });
    assert.deepEqual(s.calls, [], `${kind}：非公司线路不碰反代`);
  }
  const pol = require.cache[require.resolve('../core/company-ai-policy')];
  const saved = pol.exports;
  pol.exports = { ...saved, ZCODE_COMPANY_ENABLED: false };
  try {
    const s = fakeService('stopped');
    await prepareWith(s, tmp())('glm', {});
    await handoffEntry({ kind: 'glm', permissionMode: 'plan' }, 'pty', prepareWith(s, tmp()));
    assert.deepEqual(s.calls, [], '开关关着：glm 是 Token Plan 老路');
  } finally { pol.exports = saved; }
});

// 审查 P1（12-16）：反代停着时千问模型清单回落静态表，建群 / 加成员传来的是不带线路前缀的旧模型名（如 qwen3.8-max）。
// 启动时它按默认线路（公司线路）走，入口判定也要按默认线路先准备反代，不能当成「点名了别的线路」直接放行。
test('千问传旧模型名 qwen3.8-max：建群预检、加成员照样先准备反代；点名自有接口或配了 DSH 自有 API 的照旧放行', async () => {
  const dir = tmp();
  const s1 = fakeService('stopped');
  await assert.rejects(createMeeting(dir, prepareWith(s1, dir))([{ kind: 'qwen', model: 'qwen3.8-max' }]), new RegExp(STOPPED_MSG));
  assert.deepEqual(s1.calls, ['ready'], '建群预检');
  const s2 = fakeService('stopped');
  await assert.rejects(adder(dir, prepareWith(s2, dir), [])('m1', 'qwen', { model: 'qwen3.8-max' }), new RegExp(STOPPED_MSG));
  assert.deepEqual(s2.calls, ['ready'], '加成员');
  const s3 = fakeService('stopped');
  await prepareWith(s3, dir)('qwen', { model: 'qwen3.8-max', acpProfileId: 'qwen:own' });
  await prepareWith(s3, dir)('qwen', { model: 'hub-own/x' });
  await prepareWith(s3, dir, { ...COMPANY, dshBackend: 'api', dshApiBaseUrl: 'https://example.invalid/v1' })('qwen', { model: 'qwen3.8-max' });
  assert.deepEqual(s3.calls, [], '点名别的线路、或默认线路不是公司线路：不碰反代');
});
