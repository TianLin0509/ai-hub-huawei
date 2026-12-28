'use strict';
// 关闭释放写锁与交接中保留、channelLaunchOverrides 旧字段同步、_toPublic 对外视图、热挂接终端按键路由、
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chwire-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
delete process.env.HUB_STRUCTURED_PRIMARY;

const hubConfig = require('../core/hub-config');
const { SessionManager } = require('../core/session-manager');
const watcher = require('../core/group-chat-watcher');
const { CHANNEL_ROUTED, channelLaunchOverrides } = require('../core/session-channel-host');
const sessionStore = require('../core/session-store');
const { buildSessionResumeMeta } = require('../core/session-capabilities');

const CLAUDE_ON = { runtime: { structuredPrimaryByKind: { claude: true } } };
function writeConfig(obj) { fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify(obj)); hubConfig.clearConfigCache(); }
writeConfig(CLAUDE_ON);
// 本分支的结构化新建准入要求 companyCli 发行版的反代线路（card-run-mode.routeAllowed：companyCli + claudeBackend=proxy），
// 这两项由发行版本决定、不读 config.json；测试里在 getConfig 结果上补齐，模拟该线路。
const PROXY_ROUTE = { companyCli: true, claudeBackend: 'proxy' };
const realGetConfig = hubConfig.getConfig;
hubConfig.getConfig = (...args) => ({ ...realGetConfig(...args), ...PROXY_ROUTE });

for (const during of [false, true]) {
  test('退出应用时收回通用交接的原进程确认：' + (during ? '正在等待退出' : '已退出、尚未接上新工具'), async () => {
    const sm = new SessionManager();
    const id = 'quit-switch-' + during;
    let kills = 0, launches = 0;
    const handle = { pid: 0, kill() { kills++; } };
    const entry = { info: { id, kind: 'claude', agentRuntime: 'pty' }, pty: handle };
    sm.sessions.set(id, entry);
    const c = sm.getChannelController();
    c.register(id, { kind: 'claude', channel: 'pty', key: 'hub:' + id });
    const events = [];
    sm.onSessionClosed = () => events.push('closed');
    sm.onSessionSuspended = () => events.push('suspended');
    sm._channelRelauncher = async () => { launches++; return { ok: false }; };
    const exit = () => sm._handlePtyExit(id, handle, { exitCode: 0 });
    const handoff = during
      ? sm._switchSessionChannel(id, 'structured').then(() => 'launched', e => e.code)
      : sm.stopSessionForChannel(id);
    assert.ok(entry.channelSwitch);
    if (!during) {
      exit();
      assert.equal(await handoff, true);
      assert.ok(entry.channelDetached && c.has(id), '普通移交保留登记');
    }
    const quitting = sm.disposeGracefully({ drainTimeoutMs: 1100, logger: { warn() {}, error() {} } });
    if (during) exit();
    const result = await quitting;
    assert.equal(result.safeToQuit, true, JSON.stringify(result));
    assert.equal(result.drainedPtyCount, 1);
    assert.equal(kills, 1, '同一终端只请求结束一次');
    assert.ok(!c.has(id) && !sm.sessions.has(id), '应用退出后清掉交接登记');
    if (during) assert.equal(await handoff, 'CHANNEL_SESSION_CLOSED');
    assert.equal(launches, 0);
    assert.deepEqual(events, [], '退出不删除或手动休眠会话');
  });
}

test('W2 _channelPlan：Claude 新建结构化；旧会话、非结构化家族、网页路由不受管；恢复与交接按记录与指定通道', () => {
  const sm = new SessionManager();
  const pick = p => ({ primary: p.primary, runtime: p.runtime });
  assert.deepEqual(pick(sm._channelPlan('claude', {}, true)), { primary: 'structured', runtime: 'structured' });
  assert.equal(sm._channelPlan('claude', { memberGuard: true }, true).primary, 'structured', '组队成员守卫不影响 Claude');
  // R3：Codex（app-server）与 DSH 也接上了真实适配器；Antigravity 不属结构化家族，CodeAgent 适配器是 noop
  assert.equal(sm._channelPlan('codex', {}, true).primary, 'structured', 'Codex 公司版本机配置线路默认走结构化');
  assert.equal(sm._channelPlan('codex', {}, true, { webRoute: true }).primary, null, '网页容器线路不走结构化');
  assert.equal(sm._channelPlan('gemini', {}, true).primary, null);
  assert.equal(sm._channelPlan('codeagent', { channelPrimary: 'structured' }, false).primary, null, 'noop 适配器的家族一律走原路');
  assert.equal(sm._channelPlan('claude-resume', {}, false).primary, null, '已有会话保持原来的模式');
  assert.equal(sm._channelPlan('powershell', {}, true).primary, null);
  assert.equal(sm._channelPlan('deepseek-claude', {}, true).primary, null);
  assert.equal(sm._channelPlan('claude', {}, true, { webRoute: true }).primary, null);
  assert.equal(sm._channelPlan('claude', { channelPrimary: 'none' }, true).primary, null);
  assert.deepEqual(pick(sm._channelPlan('claude', { channelPrimary: 'structured' }, false)), { primary: 'structured', runtime: 'structured' });
  assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured', channelRuntime: 'pty' }, false).runtime, 'pty');
  // Hub 重启从持久化的 channel 起：用户接管到终端的回终端（仍算用户接管）；自动兜底到终端的回结构化再试；fence / epoch 接续
  const manualPty = sm._channelPlan('claude', { channelPrimary: 'structured', channel: 'pty', channelManual: true, channelFence: 9, channelEpoch: 3 }, false);
  assert.deepEqual([manualPty.runtime, manualPty.manual, manualPty.fence, manualPty.epoch], ['pty', true, 9, 3]);
  assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured', channel: 'pty', channelManual: false }, false).runtime, 'structured');
  // 交接显式指定 pty：只有 channelManual 为 true 才算用户接管
  assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured', channelRuntime: 'pty' }, false).manual, false);
  assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured', channelRuntime: 'pty', channelManual: true }, false).manual, true);
  assert.equal(sm._channelPlan('claude', { useContinue: true }, true).primary, null);
  assert.equal(sm._channelPlan('claude', { resumePicker: true }, true).primary, null);
  assert.equal(sm._channelPlan('claude', { forkCCSessionId: '11111111-1111-4111-8111-111111111111' }, true).primary, null);
  // 已建好的结构化会话交接显式指定结构化：不经准入
  assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured', useContinue: true, channelRuntime: 'structured' }, false).runtime, 'structured');
});

test('W2 _channelPlan：Claude 开关关掉时新建不受管，已建好的结构化会话这次走终端（不算用户接管）', () => {
  const sm = new SessionManager();
  writeConfig({ runtime: { structuredPrimaryByKind: { claude: false } } });
  try {
    assert.equal(sm._channelPlan('claude', {}, true).primary, null);
    const off = sm._channelPlan('claude', { channelPrimary: 'structured' }, false);
    assert.deepEqual([off.primary, off.runtime, off.manual, off.reason], ['structured', 'pty', false, 'switch-off']);
    // 用户之前接管到终端的，开关关时同样是终端、不改成用户接管之外的状态
    const offManual = sm._channelPlan('claude', { channelPrimary: 'structured', channel: 'pty', channelManual: true }, false);
    assert.deepEqual([offManual.runtime, offManual.reason], ['pty', 'switch-off']);
  } finally { writeConfig(CLAUDE_ON); }
});

test('W2 _channelPlan：适配器判定这次不能走结构化 → 本次不给主通道；交接指定通道时不拦', () => {
  const sm = new SessionManager();
  const reg = require('../core/channel/registry');
  reg.registerAdapter('claude', { ...reg.adapterFor('claude'), structuredEligibility: o => (o.model === 'x' ? { ok: false, reason: '没有这个模型：x' } : { ok: true }) });
  try {
    assert.equal(sm._channelPlan('claude', { model: 'x' }, true).primary, null);
    assert.equal(reg.structuredEligibility('claude', { model: 'x' }, { switches: { claude: true }, config: PROXY_ROUTE }).detail, '没有这个模型：x');
    assert.equal(sm._channelPlan('claude', { model: 'y' }, true).runtime, 'structured');
    assert.equal(sm._channelPlan('claude', { model: 'x', channelPrimary: 'structured', channelRuntime: 'structured' }, false).runtime, 'structured');
  } finally { reg.resetRegistry(); }
});

test('W3 会话记录持久化 channelPrimary / channel / channelFence；resume meta 带上主通道', () => {
  sessionStore.saveSessionFile('w3', { kind: 'claude', channelPrimary: 'structured', channel: 'pty', channelFence: 7 });
  const loaded = sessionStore.loadSessionFile('w3');
  assert.equal(loaded.channelPrimary, 'structured');
  assert.equal(loaded.channel, 'pty');
  assert.equal(loaded.channelFence, 7);
  sessionStore.saveSessionFile('w3b', { kind: 'claude' });
  assert.ok(!sessionStore.loadSessionFile('w3b').channelPrimary, '旧会话缺省');
  assert.equal(buildSessionResumeMeta({ id: 'w3', kind: 'claude', channelPrimary: 'structured' }).channelPrimary, 'structured');
});

test('W4 sendToPty 对受管会话先进控制器；控制器投递带 CHANNEL_ROUTED 回到原路径，不二次进控制器', async () => {
  const calls = [];
  const fakeController = {
    submit: async (sid, text, source, options, deliver) => { calls.push({ sid, text, source }); return deliver(text, options); },
  };
  const sm = {
    isChannelManaged: sid => sid === 'managed',
    getChannelController: () => fakeController,
    restartPending: true, // 原路径第一道闸门：让它在写 PTY 之前停下，证明确实回到了原路径
  };
  watcher.init({ sessionManager: sm });
  await assert.rejects(watcher.sendToPty('managed', 'hello', 'claude', { channelSource: 'user' }), /Hub 正在重启/);
  assert.deepEqual(calls, [{ sid: 'managed', text: 'hello', source: 'user' }]);
  await assert.rejects(watcher.sendToPty('managed', 'x', 'claude', { [CHANNEL_ROUTED]: true }), /Hub 正在重启/);
  assert.equal(calls.length, 1, '带标记的不再进控制器');
  await assert.rejects(watcher.sendToPty('plain', 'x', 'claude', {}), /Hub 正在重启/);
  assert.equal(calls.length, 1, '未受管会话直通');
  await assert.rejects(watcher.sendToPty('managed', 'g', 'claude', {}), /Hub 正在重启/);
  assert.equal(calls[1].source, 'group', '缺省来源记 group');
  await assert.rejects(watcher.sendToPty('managed', 'b', 'claude', { channelSource: 'bogus' }), /Hub 正在重启/);
  assert.equal(calls[2].source, 'group', '不认识的来源也记 group');
});

test('W5 会话关闭释放写锁；交接中的休眠（channel-switch）保留控制器状态', () => {
  const sm = new SessionManager();
  const c = sm.getChannelController();
  c.register('w5', { kind: 'claude', channel: 'structured', key: 'hub:w5' });
  sm._channelForget('w5', { suspendReason: 'channel-switch' });
  assert.ok(c.has('w5'));
  sm._channelForget('w5', { channelSwitch: { at: 1 } });
  assert.ok(c.has('w5'), '切换进行中、没有关闭请求：保留');
  sm._channelForget('w5', { suspendReason: 'manual' });
  assert.ok(!c.has('w5'));
  assert.equal(c.lease.current('hub:w5'), null);
});

test('W6 切通道时的旧字段同步：到终端清空原生后端，到结构化清掉 agentRuntime；_toPublic 对外视图', () => {
  assert.deepEqual(channelLaunchOverrides('pty', { manual: true }),
    { channelRuntime: 'pty', channelManual: true, runtimeBackend: null, nativeRuntime: null, nativeConfig: null });
  assert.deepEqual(channelLaunchOverrides('structured'), { channelRuntime: 'structured', channelManual: false, agentRuntime: null });
  assert.deepEqual(channelLaunchOverrides('structured', { model: 'opus', effort: 'high' }),
    { channelRuntime: 'structured', model: 'opus', effort: 'high', channelManual: false, agentRuntime: null }, '冷接带上最新模型与思考档');
  assert.deepEqual(channelLaunchOverrides('structured', { manual: true }).channelManual, false, '只有到终端才可能算用户接管');
  assert.deepEqual(channelLaunchOverrides('pty', { newThread: true }),
    { channelRuntime: 'pty', codexSid: null, geminiChatId: null, acpSid: null, kimiSid: null, kimiSessionDir: null, channelFreshThread: true, channelNewThread: true, channelManual: false, runtimeBackend: null, nativeRuntime: null, nativeConfig: null }, '没有原生历史时新开线程');
  const id = '22222222-2222-4222-8222-222222222222';
  assert.deepEqual(channelLaunchOverrides('pty', { channelHandoffId: id, sameIdFallback: false }),
    { channelRuntime: 'pty', channelManual: false, sameIdFallback: false, channelHandoffId: id, runtimeBackend: null, nativeRuntime: null, nativeConfig: null });
  // 卡片读取路径：_toPublic 对终端会话显式带空后端，对结构化会话带后端
  const sm = new SessionManager();
  const ptyPub = sm._toPublic({ id: 'a', kind: 'claude', agentRuntime: 'pty', channel: 'pty', channelPrimary: 'structured' });
  assert.equal(ptyPub.runtimeBackend, null); assert.equal(ptyPub.agentRuntime, 'pty'); assert.equal(ptyPub.channel, 'pty');
  const hidden = sm._toPublic({ id: 'a2', kind: 'claude', runtimeBackend: 'claude-stream-json', channel: 'pty', channelPrimary: 'structured' });
  assert.deepEqual([hidden.runtimeBackend, hidden.agentRuntime], [null, 'pty'], '内部仍是结构化后端时对外按终端');
  const stPub = sm._toPublic({ id: 'b', kind: 'claude', runtimeBackend: 'claude-stream-json', nativeRuntime: { state: 'idle' }, channel: 'structured', channelPrimary: 'structured' });
  assert.equal(stPub.runtimeBackend, 'claude-stream-json'); assert.equal(stPub.agentRuntime, null);
  // 本分支的 channelState 来自控制器状态（随列表输出），不读 info 上的同名字段
  sm._channelController = { getState: sid => (sid === 'c' ? { needsUser: true } : null) };
  try {
    assert.deepEqual(sm._toPublic({ id: 'c', kind: 'claude', channel: 'structured', channelPrimary: 'structured' }).channelState, { needsUser: true });
    assert.equal(sm._toPublic({ id: 'd', kind: 'claude' }).channelState, undefined, '非结构化会话不带通道字段');
  } finally { sm._channelController = null; }
});

test('W7 热挂接终端：受管会话按键写给挂接的 TUI，不写主进程；摘掉后恢复写主进程', () => {
  const sm = new SessionManager();
  const writes = { main: [], attached: [] };
  sm.sessions.set('w7', { info: { id: 'w7', kind: 'codeagent' }, pty: { write: d => writes.main.push(d) },
    attachedPty: { write: d => writes.attached.push(d), resize() {} } });
  sm._channelController = { has: id => id === 'w7', inputGate: () => ({ ok: true }) };
  try {
    sm.writeToSession('w7', 'abc');
    assert.deepEqual(writes, { main: [], attached: ['abc'] });
    sm.sessions.get('w7').attachedPty = null;
    sm.writeToSession('w7', 'x');
    assert.deepEqual(writes.main, ['x']);
  } finally { sm._channelController = null; sm.sessions.delete('w7'); }
});

test('W9 移交专用退出：旧句柄退出后条目、open-owners 租约保留，不发关闭 / 休眠；交接中原始按键丢弃并提示', async () => {
  const sm = new SessionManager();
  const events = [];
  sm.onSessionClosed = (...a) => events.push(['closed', ...a]);
  sm.onSessionSuspended = (...a) => events.push(['suspended', ...a]);
  const lease = { nonce: 'n-1' };
  sm.openLeases = new Map([['w9', lease]]);
  let released = 0; sm.openOwners = { release: () => { released++; }, bindPid() {} };
  const pty = { pid: 0, kill() { setImmediate(() => sm._handlePtyExit('w9', pty, { exitCode: 0 })); } };
  sm.sessions.set('w9', { info: { id: 'w9', kind: 'claude', agentRuntime: 'pty' }, pty, pendingTimers: [] });
  sm._channelResumeMeta = new Map();
  sm.getSession = id => sm.sessions.get(id)?.info || null;
  sm._terminatePty = session => { session.pty.kill(); return true; };
  await sm.stopSessionForChannel('w9', { timeoutMs: 2000 });
  const entry = sm.sessions.get('w9');
  assert.ok(entry && entry.channelDetached, '条目保留，标记已脱离');
  assert.equal(released, 0, '租约不释放');
  assert.deepEqual(events, [], '不发关闭 / 休眠');
  assert.ok(sm._channelResumeMeta.has('w9'), '停前记下恢复用的会话信息');
  assert.equal(sm.reserveSessionOpen('w9'), 'n-1', '再次打开沿用原租约');
  assert.equal(await sm.stopSessionForChannel('w9'), true, '已脱离的再停直接返回');
  // 交接中原始按键：丢弃并提示
  const c = sm.getChannelController();
  c.register('w9', { kind: 'claude', channel: 'pty', key: 'hub:w9' });
  c.states.get('w9').phase = 'handing-off';
  const dropped = []; sm.on('channel-input-dropped', e => dropped.push(e));
  assert.equal(sm.writeToSession('w9', 'abc'), false);
  assert.match(dropped[0].reason, /正在交接/);
  sm.sessions.delete('w9');
});

test('W10 运行方式跟着会话走：终端接管中持久化不丢 nativeConfig 与通道字段；恢复按会话自己的通道起，不看全局 runtime.agent', () => {
  sessionStore.saveSessionFile('w10', { kind: 'claude', agentRuntime: 'pty', runtimeBackend: null, channelPrimary: 'structured', channel: 'pty',
    channelManual: true, channelFence: 4, nativeConfig: { model: 'claude-x' } });
  const saved = sessionStore.loadSessionFile('w10');
  assert.deepEqual(saved.nativeConfig, { model: 'claude-x' }, '按主通道保存 nativeConfig');
  assert.deepEqual([saved.channelPrimary, saved.channel, saved.channelManual, saved.channelFence], ['structured', 'pty', true, 4]);
  const { mergeResumeMetaFields } = require('../main/ipc/persistence-handlers');
  const list = [{ hubId: 'w10', kind: 'claude', agentRuntime: 'pty' }];
  mergeResumeMetaFields(list, [{ hubId: 'w10', channelPrimary: 'structured', channel: 'pty', channelFence: 4, channelManual: true, nativeConfig: { model: 'claude-x' } }]);
  assert.equal(list[0].channelPrimary, 'structured', '界面存档缺字段时保留旧的通道字段');
  assert.deepEqual([list[0].channel, list[0].channelFence, list[0].channelManual], ['pty', 4, true]);
  const sm = new SessionManager();
  const prev = process.env.CLAUDE_HUB_AGENT_RUNTIME;
  process.env.CLAUDE_HUB_AGENT_RUNTIME = 'pty'; hubConfig.clearConfigCache();
  try {
    assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured' }, false).runtime, 'structured');
    assert.equal(sm._channelPlan('claude', { channelPrimary: 'structured', channel: 'structured' }, false).runtime, 'structured');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_HUB_AGENT_RUNTIME; else process.env.CLAUDE_HUB_AGENT_RUNTIME = prev;
    hubConfig.clearConfigCache();
  }
});
