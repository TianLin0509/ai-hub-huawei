'use strict';
// 群聊卡片成员（2026-12-06）：
//   B：DSH 成员按启动偏好走卡片（原生 ACP），终端偏好仍是终端；组队仍排除；Claude 旧卡片试点仍排除群聊。
//   C：Claude 成员在结构化开关开时拿到结构化计划，关时不变；回答进行中「打开真实终端」被拦、空闲放行。
//   默认用户（没开卡片、没开结构化、不在群聊）逐项不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-card-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
delete process.env.HUB_STRUCTURED_PRIMARY;
// 本文件测的是新路径：群聊成员走卡片 / 结构化的发版开关（runtime.groupChatCardMembers）两家都开。开关关时的口径见文件末尾「#265-4」。
const BASE_CONFIG = { runtime: { groupChatCardMembers: { dsh: true, claude: true } } };
fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify(BASE_CONFIG));

const cardRunMode = require('../core/card-run-mode');
const hubConfig = require('../core/hub-config');

const PROXY = { companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy', groupChatCardMembers: { dsh: true, claude: true } };
const CARD_PREF = { ...PROXY, cardRunModes: { claude: 'pty', 'deepseek-acp': 'card' } };
const PTY_PREF = { ...PROXY, cardRunModes: { claude: 'pty', 'deepseek-acp': 'pty' } };

// ── B：卡片判定 ────────────────────────────────────────────────────────────
test('B 群聊 DSH 成员：卡片偏好拿到卡片驱动，终端偏好仍是终端', () => {
  const inject = cfg => ({ meetingId: 'm1', groupChatMember: true, cardRunMode: cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm1', groupChatMember: true }, cfg) });
  const card = inject(CARD_PREF);
  assert.equal(card.cardRunMode, 'card');
  assert.equal(cardRunMode.isCardSession('deepseek-acp', card, CARD_PREF), true);
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', card, CARD_PREF), true);
  const pty = inject(PTY_PREF);
  assert.equal(pty.cardRunMode, 'pty');
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', pty, PTY_PREF), false);
  // 没配过偏好（全新用户）：跟随结构化开关（v5.6.270 起出厂默认开 → 卡片；关 → 终端）（#402 P1-2）
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm1', groupChatMember: true }, PROXY), 'card');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm1', groupChatMember: true }, { ...PROXY, structuredPrimaryByKind: { dsh: false } }), 'pty');
  // 线路不对（非公司版反代）照旧终端
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', card, { ...CARD_PREF, dshBackend: 'plan' }), false);
  // 点了「后台」接力到终端
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { ...card, cardTerminal: true }, CARD_PREF), false);
  // 恢复已有卡片成员：带 acpSid 的 -resume 仍属卡片（休眠唤醒、重启沿用）
  assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', { ...card, acpSid: 'a1' }, CARD_PREF), true);
});

test('B 注入规则：详细配置显式值优先；已有会话 ID、非群聊、非 DSH 不注入', () => {
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm', groupChatMember: true, cardRunMode: 'pty' }, CARD_PREF), null, '显式选了终端');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm', groupChatMember: true, cardRunMode: 'card' }, PTY_PREF), null, '显式选了卡片');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm', groupChatMember: true, id: 's1' }, CARD_PREF), null, '恢复 / 重启沿用原方式');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', {}, CARD_PREF), null, '普通会话由启动中心决定');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp-resume', { meetingId: 'm', groupChatMember: true }, CARD_PREF), null);
  assert.equal(cardRunMode.groupChatCardDefault('claude', { meetingId: 'm', groupChatMember: true }, { ...CARD_PREF, cardRunModes: { claude: 'card' } }), null);
  assert.equal(cardRunMode.groupChatCardDefault('codeagent', { meetingId: 'm', groupChatMember: true }, CARD_PREF), null);
  // 详细配置显式选卡片：直接生效
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { meetingId: 'm', groupChatMember: true, cardRunMode: 'card' }, PTY_PREF), true);
});

test('B 组队仍排除；Claude 旧卡片试点仍排除群聊', () => {
  for (const k of ['teamId', 'teamRole', 'hubTeamMember', 'resumePicker', 'useContinue']) {
    assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card', meetingId: 'm', groupChatMember: true, [k]: 'x' }, CARD_PREF), false, k);
    assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card', [k]: 'x' }, CARD_PREF), false, k);
  }
  assert.equal(cardRunMode.isCardSession('claude', { cardRunMode: 'card', meetingId: 'm', groupChatMember: true }, CARD_PREF), false);
  assert.equal(cardRunMode.isCardSession('claude', { cardRunMode: 'card' }, CARD_PREF), true, '普通 Claude 卡片不变');
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card', meetingId: 'm', groupChatMember: true, purpose: 'hub-assistant' }, CARD_PREF), false);
});

test('B 默认用户不变：普通 DSH 会话的卡片判定与改动前一致', () => {
  assert.equal(cardRunMode.isCardSession('deepseek-acp', {}, CARD_PREF), false, '没选卡片');
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card' }, CARD_PREF), true);
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card' }, {}), false, '非公司版');
});

test('B 建会话注入段：DSH + 群聊 + 全新启动，位置紧挨 CodeAgent 的注入', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const codeagent = src.indexOf("opts = { ...opts, codeagentRunMode: getConfig().codeagentRunMode };");
  const dsh = src.indexOf("groupChatCardDefault(kind, opts, getConfig())");
  assert.ok(codeagent > 0 && dsh > codeagent && dsh - codeagent < 600, '注入在 createSession 开头、CodeAgent 注入之后');
  assert.match(src.slice(codeagent, dsh), /opts\.meetingId && kind === 'deepseek-acp' && require\('\.\/session-history-state'\)\.isFreshLaunch\(kind, opts\)/);
});

// ── B：共享宿主冷启动期间消息不丢 ─────────────────────────────────────────────
test('B 共享宿主：冷启动期间两个成员同时发起，都等到同一个进程就绪；空闲退出后再次冷启动', async () => {
  const { acquireDshCardHost, HostedAcpClient, shutdownDshCardHosts } = require('../core/dsh-card-host');
  const { EventEmitter } = require('node:events');
  let starts = 0;
  let resolveStart;
  const createClient = () => {
    const client = new EventEmitter();
    client.proc = { pid: 4242 };
    client.start = () => { starts += 1; return new Promise(resolve => { resolveStart = () => resolve({ agentCapabilities: {} }); }); };
    client.close = () => { client.closed = true; };
    return client;
  };
  const scope = 'gc-test-' + Date.now();
  const a = acquireDshCardHost(scope, { createClient, idleCloseMs: 20 });
  const b = acquireDshCardHost(scope, { createClient, idleCloseMs: 20 });
  assert.equal(a, b, '同一线路的群成员共用一个宿主');
  a.setLaunch({ command: 'x', env: { A: '1' } });
  b.setLaunch({ command: 'y', env: { B: '2' } });
  assert.equal(a.launch.command, 'x', '第一个成员的启动参数决定共享进程');
  const pa = new HostedAcpClient(a).start();
  const pb = new HostedAcpClient(b).start();
  resolveStart();
  await Promise.all([pa, pb]);
  assert.equal(starts, 1, '两个成员只起一个进程');
  a.release(); b.release();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(a.stopped, true, '没人用 → 空闲退出');
  const c = acquireDshCardHost(scope, { createClient, idleCloseMs: 20 });
  assert.notEqual(c, a, '空闲退出后下一位成员拿到新宿主（冷启动）');
  c.setLaunch({ command: 'z', env: {} });
  const pc = new HostedAcpClient(c).start();
  resolveStart();
  await pc;
  assert.equal(starts, 2);
  shutdownDshCardHosts();
});

// ── C：结构化计划 ─────────────────────────────────────────────────────────
function withConfig(obj, fn) {
  // 发版开关沿用本文件的基准（两家开），除非这次显式给了。
  const runtime = { groupChatCardMembers: BASE_CONFIG.runtime.groupChatCardMembers, ...(obj.runtime || {}) };
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ ...obj, runtime }));
  hubConfig.clearConfigCache();
  const real = hubConfig.getConfig;
  hubConfig.getConfig = (...args) => ({ ...real(...args), companyCli: true, claudeBackend: 'proxy' });
  try { return fn(); } finally {
    hubConfig.getConfig = real;
    fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify(BASE_CONFIG));
    hubConfig.clearConfigCache();
  }
}

test('C 群聊 Claude 成员：结构化开关开 → 结构化计划；关 → 不变（终端）', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  withConfig({ runtime: { structuredPrimaryByKind: { claude: true } } }, () => {
    const plan = sm._channelPlan('claude', { meetingId: 'm1', groupChatMember: true }, true);
    assert.deepEqual([plan.primary, plan.runtime], ['structured', 'structured']);
    assert.equal(sm._channelPlan('claude', { meetingId: 'm1', groupChatMember: true, hubTeamMember: true }, true).primary, null, '组队仍排除');
    assert.equal(sm._channelPlan('claude', { meetingId: 'm1', groupChatMember: true, teamId: 't' }, true).primary, null);
    assert.equal(sm._channelPlan('codeagent', { meetingId: 'm1', groupChatMember: true }, true).primary, null);
    assert.equal(sm._channelPlan('claude', {}, true).primary, 'structured', '普通会话不变');
  });
  withConfig({ runtime: { structuredPrimaryByKind: { claude: false } } }, () => {
    assert.equal(sm._channelPlan('claude', { meetingId: 'm1', groupChatMember: true }, true).primary, null);
    assert.equal(sm._channelPlan('claude', {}, true).primary, null);
  });
  // 出厂默认（main v5.6.270 起 Claude 结构化默认开）：群聊成员是否走结构化只看群聊发版开关
  withConfig({}, () => {
    assert.equal(sm._channelPlan('claude', { meetingId: 'm1', groupChatMember: true }, true).primary, 'structured', '群聊开关开 → 结构化');
  });
  withConfig({ runtime: { groupChatCardMembers: { claude: false } } }, () => {
    assert.equal(sm._channelPlan('claude', { meetingId: 'm1', groupChatMember: true }, true).primary, null, '群聊开关关 → 和改动前一样走终端');
  });
});

test('C 群聊派发认成原生 Claude：结构化时 getNativeClaude 有值，交接到终端后为空（走老路）', () => {
  const { SessionManager } = require('../core/session-manager');
  const { followChannelMeta } = require('../core/session-channel-host');
  const sm = new SessionManager();
  const native = { kind: 'native' };
  const info = { id: 's1', kind: 'claude', meetingId: 'm1', groupChatMember: true, channelPrimary: 'structured', channel: 'structured', runtimeBackend: 'claude-stream-json' };
  sm.sessions.set('s1', { info, pty: native });
  assert.equal(sm.getNativeClaude('s1'), native);
  followChannelMeta(info, 'pty');
  assert.equal(sm.getNativeClaude('s1'), null);
  sm.sessions.delete('s1');
});

// ── C：回答进行中不能打开真实终端 ─────────────────────────────────────────
const { groupTurnTerminalBlock, GROUP_TURN_TERMINAL_TEXT } = require('../core/session-channel-wiring');
const member = (state, extra = {}) => ({ meetingId: 'm1', groupChatMember: true, kind: 'claude', channelPrimary: 'structured', channel: 'structured',
  runtimeBackend: 'claude-stream-json', nativeRuntime: { state }, ...extra });

test('C 判定：群聊结构化成员回合在跑 → 拦；空闲 / 已在终端 / 普通会话 → 放行', () => {
  for (const state of ['starting', 'running', 'waiting']) assert.equal(groupTurnTerminalBlock(member(state)), GROUP_TURN_TERMINAL_TEXT, state);
  for (const state of ['idle', 'completed', 'failed', 'interrupted', 'unknown', undefined]) assert.equal(groupTurnTerminalBlock(member(state)), null, String(state));
  assert.equal(groupTurnTerminalBlock(member('running', { runtimeBackend: null })), null, '已在终端');
  assert.equal(groupTurnTerminalBlock(member('running', { meetingId: null })), null, '普通会话照旧（延后打开）');
  assert.equal(groupTurnTerminalBlock(member('running', { channelPrimary: null })), null, '非结构化');
  assert.equal(groupTurnTerminalBlock(null), null);
});

test('C 主进程闸门：回答进行中 takeover→pty 与强制终端被拦，交回结构化不拦；空闲放行；没注入闸门时不拦', async () => {
  const { registerChannelIpc } = require('../main/ipc/channel-handlers');
  const setup = blockFn => {
    const handlers = new Map();
    const calls = [];
    const controller = { has: () => true, on() {}, takeover: async (sid, to) => { calls.push(['takeover', to]); return { ok: true }; },
      forceTerminal: async () => { calls.push(['force']); return { ok: true }; } };
    registerChannelIpc({ handle: (name, fn) => handlers.set(name, fn) }, { getController: () => controller, terminalBlock: blockFn });
    return { invoke: (name, req) => handlers.get(name)({}, req), calls };
  };
  let info = member('running');
  const gated = setup(() => groupTurnTerminalBlock(info));
  const r1 = await gated.invoke('channel:takeover', { sessionId: 's1', to: 'pty', immediate: true });
  assert.deepEqual([r1.ok, r1.blocked, r1.message], [false, true, GROUP_TURN_TERMINAL_TEXT]);
  const r2 = await gated.invoke('channel:force-pty', { sessionId: 's1' });
  assert.equal(r2.blocked, true);
  assert.equal(gated.calls.length, 0, '一个都没交给控制器');
  assert.equal((await gated.invoke('channel:takeover', { sessionId: 's1', to: 'structured' })).ok, true, '交回结构化不受影响');
  info = member('idle');
  assert.equal((await gated.invoke('channel:takeover', { sessionId: 's1', to: 'pty' })).ok, true, '空闲放行');
  assert.equal((await gated.invoke('channel:force-pty', { sessionId: 's1' })).ok, true);
  const plain = setup(undefined);
  assert.equal((await plain.invoke('channel:takeover', { sessionId: 's1', to: 'pty' })).ok, true);
});

test('C 界面：群聊成员答题中点「后台」被拦并给原因；空闲、普通会话立即打开', () => {
  const { terminalMenuItems } = require('../renderer/backstage-session-matrix');
  const ch = { channel: 'structured', family: 'claude' };
  // 2026-12-24：点「后台」就是打开，菜单不再另给打开条目；答题中点「后台」被拦并说明原因。
  const { backstagePlan } = require('../renderer/backstage-session-matrix');
  const blocked = backstagePlan(member('running'), ch, { inBackstage: false });
  assert.deepEqual([blocked.action, blocked.blocked], ['blocked', GROUP_TURN_TERMINAL_TEXT]);
  assert.equal(backstagePlan(member('running'), { ...ch, channel: 'pty', openFailed: true }, { inBackstage: false }).action, 'blocked', '重新打开也一样拦');
  assert.deepEqual(terminalMenuItems(member('running'), ch), []);
  const deferred = terminalMenuItems(member('running'), { ...ch, terminalDeferred: true });
  assert.deepEqual(deferred.map(i => [i.to, !!i.disabled]), [['cancel', false], ['pty-now', true]]);
  assert.equal(deferred[1].desc, GROUP_TURN_TERMINAL_TEXT);
  assert.equal(backstagePlan(member('idle'), ch, { inBackstage: false }).action, 'open-pty');
  assert.equal(backstagePlan(member('running', { meetingId: null }), ch, { inBackstage: false }).action, 'open-pty', '普通结构化会话立即打开');
  assert.deepEqual(terminalMenuItems({ kind: 'claude' }, ch), [], '纯终端会话没有条目');
});

test('C 界面：置灰条目点了不触发', async () => {
  const { createBackstageMenu } = require('../renderer/backstage-menu');
  const listeners = new Map();
  const mk = attrs => {
    const node = { hidden: false, dataset: { ...attrs }, attrs: {}, listeners: {}, style: {},
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector: () => null, querySelectorAll: () => [], contains: () => false, focus() {}, closest: () => null };
    return node;
  };
  const force = mk({ backstageAction: 'force-pty' });
  const alt = mk({ backstageAction: 'terminal-alt' });
  const menu = mk({});
  menu.querySelector = sel => (sel.includes('force-pty') ? force : sel.includes('terminal-alt') ? alt : null);
  const nodes = { 'backstage-control': mk({}), 'btn-backstage': mk({}), 'btn-backstage-menu': mk({}), 'backstage-menu': menu };
  const doc = { getElementById: id => nodes[id], addEventListener: (t, fn) => listeners.set(t, fn), defaultView: null };
  let items = [{ to: 'pty', label: '打开真实终端', desc: GROUP_TURN_TERMINAL_TEXT, info: GROUP_TURN_TERMINAL_TEXT, disabled: true }];
  const opened = [];
  const ui = createBackstageMenu({ document: doc, isSplit: () => false, onSingle() {}, onSplit() {}, onError() {},
    terminalItems: () => items, onTerminal: to => opened.push(to) });
  ui.sync(true);
  assert.equal(force.disabled, true);
  assert.equal(force.attrs['aria-disabled'], 'true');
  assert.equal(force.title, GROUP_TURN_TERMINAL_TEXT, '悬停直接给原因');
  await force.listeners.click();
  assert.deepEqual(opened, []);
  items = [{ to: 'pty', label: '打开真实终端', desc: '约 8 秒', info: '' }];
  ui.sync(true);
  assert.equal(force.disabled, false);
  assert.equal(force.attrs['aria-disabled'], undefined);
  await force.listeners.click();
  assert.deepEqual(opened, ['pty']);
});

// ── R7：只对普通群聊成员（groupChatMember:true）放开 ─────────────────────────
test('R7 圆桌、交付、赛马、小队等其他会议类型（只有 meetingId、没有群聊成员标志）仍排除', () => {
  const registry = require('../core/channel/registry');
  const ON = { switches: { claude: true, codeagent: true, dsh: true }, config: PROXY, cooldown: () => ({ cooling: false }) };
  for (const extra of [{}, { groupChatMember: false }, { groupChatMember: 'true' }]) {
    const o = { meetingId: 'm', ...extra };
    assert.equal(cardRunMode.isCardSession('deepseek-acp', { ...o, cardRunMode: 'card' }, CARD_PREF), false, JSON.stringify(extra));
    assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', o, CARD_PREF), null);
    assert.equal(registry.structuredEligibility('claude', o, ON).reason, 'collab');
  }
  // 恢复：建时已是卡片的群聊成员带着卡片记录回来，沿用卡片；没有卡片记录（cardScope）的不放
  const scope = 'a'.repeat(24);
  assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', { meetingId: 'm', acpSid: 'x', cardRunMode: 'card', cardScope: scope }, CARD_PREF), true);
  assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', { meetingId: 'm', acpSid: 'x', cardRunMode: 'card' }, CARD_PREF), false);
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { meetingId: 'm', cardRunMode: 'card', cardScope: scope }, CARD_PREF), false, '新建不认记录');
});

// ── R8：共用宿主不带会话身份 ─────────────────────────────────────────────
test('R8 DSH ACP 启动环境清掉会话身份变量，只有组队成员补回（组队不进卡片）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'acp-profiles.js'), 'utf8');
  const strip = src.match(/if \((\/API_KEY[^\n]+)\n/);
  assert.ok(strip, '清理规则还在');
  const re = new RegExp(strip[1].match(/\/(API_KEY[^/]+)\//)[1]);
  for (const name of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TEAM_TOKEN', 'CLAUDE_HUB_HOOK_AUTH']) assert.ok(re.test(name), name);
  assert.match(src, /kind === 'deepseek-acp' && opts\.hubTeamEnv/);
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { meetingId: 'm', groupChatMember: true, cardRunMode: 'card', hubTeamMember: true }, CARD_PREF), false);
});

// ── v1.2：P1-7 / P1-8 ───────────────────────────────────────────────────
test('P1-7 「打开终端并代为输入」同样被拦；驱动上有在途提交时即使运行态没刷新也拦', async () => {
  const { registerChannelIpc } = require('../main/ipc/channel-handlers');
  const handlers = new Map();
  let typed = 0;
  const controller = { has: () => true, on() {}, openTerminalAndType: async () => { typed += 1; return { ok: true }; } };
  let info = member('running');
  registerChannelIpc({ handle: (name, fn) => handlers.set(name, fn) }, { getController: () => controller, terminalBlock: () => groupTurnTerminalBlock(info) });
  const r = await handlers.get('channel:open-terminal-and-type')({}, { sessionId: 's1', text: '/login' });
  assert.deepEqual([r.ok, r.blocked, r.typed, r.message], [false, true, false, GROUP_TURN_TERMINAL_TEXT]);
  assert.equal(typed, 0);
  info = member('idle');
  assert.equal((await handlers.get('channel:open-terminal-and-type')({}, { sessionId: 's1', text: '/login' })).ok, true);
  assert.equal(groupTurnTerminalBlock(member('idle'), { busy: true }), GROUP_TURN_TERMINAL_TEXT);
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  sm.sessions.set('s2', { info: member('idle'), pty: { active: { id: 'x' } } });
  assert.equal(sm.channelTerminalBlock('s2'), GROUP_TURN_TERMINAL_TEXT);
  sm.sessions.get('s2').pty.active = null;
  assert.equal(sm.channelTerminalBlock('s2'), null);
  sm.sessions.delete('s2');
});

const { EventEmitter: Emitter } = require('node:events');
class FakeAcp extends Emitter {
  constructor(handlers = {}) { super(); this.incoming = new Set(); this.proc = { pid: 4321 }; this.closed = false; this.handlers = handlers; this.n = 0; }
  async start() { return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } }; }
  request(method, params) {
    if (this.handlers[method]) return Promise.resolve().then(() => this.handlers[method](params, this));
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-' + (++this.n) });
    return Promise.resolve({});
  }
  notify() { return Promise.resolve(); }
  respond() { return Promise.resolve(); }
  close() { if (!this.closed) { this.closed = true; this.emit('disconnect', Object.assign(new Error('closed'), { uncertain: true })); } }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('P1-8 群聊卡片成员（liveTap）：整段返回前按增量帧显示文字；普通卡片会话不接旁路', async () => {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  const mk = liveTap => {
    const fake = new FakeAcp({ 'session/prompt': () => new Promise(() => {}) });
    const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => fake, idleCloseMs: 10 });
    host.setLaunch({ command: 'x', env: {} }); host.retain();
    return new DshCardSession({ id: 'hub-1', kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null, ...(liveTap ? { liveTap: true } : {}) });
  };
  for (const liveTap of [true, false]) {
    const session = mk(liveTap);
    await session.start();
    session._send('写一段').catch(() => {});
    await sleep(5);
    const sid = session.threadId;
    session.client.emit('stream', { type: 'stream', sessionId: sid, at: Date.now(), frame: { type: 'start', attemptId: 'a1' } });
    session.client.emit('stream', { type: 'stream', sessionId: sid, at: Date.now(), frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '正在写' } } });
    const live = session.blocks().map(b => b.text);
    assert.deepEqual(live, liveTap ? ['正在写'] : [], `liveTap=${liveTap}`);
    session.closed = true;
  }
});

test('P1-8 进程中断后原地恢复：在途那一轮发出「已中断」事件，等它的人不必等到超时', async () => {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  const fakes = [];
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', idleCloseMs: 10,
    createClient: () => { const f = new FakeAcp({ 'session/prompt': () => new Promise(() => {}) }); fakes.push(f); return f; } });
  host.setLaunch({ command: 'x', env: {} }); host.retain();
  const session = new DshCardSession({ id: 'hub-2', kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null });
  session.reconnect = async () => {};
  await session.start();
  session._send('长任务').catch(() => {});
  await sleep(5);
  const turnId = session.active?.turnId;
  assert.ok(turnId);
  const events = [];
  session.on('lifecycle', e => events.push(e));
  fakes[0].close();
  await sleep(1500);
  const aborted = events.find(e => e.type === 'turn-aborted');
  assert.ok(aborted, '发出了已中断事件');
  assert.equal(aborted.turnId, turnId);
  assert.match(aborted.message, /中断/);
  const outcome = await session.readOutcome(turnId);
  assert.equal(outcome.status, 'interrupted');
  session.closed = true;
});

test('P1-8 群聊 DSH 卡片成员每人一个宿主；带命令身份的普通卡片按会话分开，其余共用', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const fn = src.slice(src.indexOf('function createDshCardDriver'), src.indexOf('function applyClaudeSessionEnv'));
  assert.match(fn, /hosts\.acquireDshCardHost\(hosts\.groupChatHostScope\(scope\) \+ permission, \{ (?:dataDir, assistantSessionId, (?:skillEnv, )?(?:runtimeKey:\s*selection\.key, )?)?capacity: 1,/, '群聊成员单独池、每人一个');
  // #1094（321）起不同权限档各用一个宿主，反代 Key 带上档位末字母；默认档（permission 为空）时 Key 名与原来一致
  assert.match(fn, /: hosts\.acquireDshCardHost\(scope \+ permission, \{ dataDir, assistantSessionId, (?:skillEnv, )?(?:runtimeKey:\s*selection\.key, )?commandSessionId: hubTeamEnv \? id : '',\s+tagFor: index => `dshcard-\$\{scope\}-\$\{permission \? permission\.slice\(-1\) : ''\}\$\{index\}` \}\);/, '命令身份跟随实际会话，默认档反代 Key 名不变');
  assert.ok(fn.includes('liveTap: true'));
  const { acquireDshCardHost, groupChatHostScope, shutdownDshCardHosts } = require('../core/dsh-card-host');
  const scope = 'p18-' + Date.now();
  const a = acquireDshCardHost(groupChatHostScope(scope), { capacity: 1, tagFor: i => `g${i}` });
  const b = acquireDshCardHost(groupChatHostScope(scope), { capacity: 1, tagFor: i => `g${i}` });
  assert.notEqual(a, b);
  assert.notEqual(a.tag, b.tag, '各用各的反代 Key');
  const c = acquireDshCardHost(scope), d = acquireDshCardHost(scope);
  assert.equal(c, d, '普通卡片会话照旧共用');
  const e = acquireDshCardHost(scope, { commandSessionId: 'leader-a' });
  const f = acquireDshCardHost(scope, { commandSessionId: 'leader-b' });
  assert.notEqual(e, f);
  assert.notEqual(e, c);
  assert.equal(acquireDshCardHost(scope, { commandSessionId: 'leader-a' }), e);
  shutdownDshCardHosts();
});

// 按行为断言（不匹配 group-chat-watcher 的源码文字）：改建过渡态期间，群聊发送先等 waitServeFallback 结束再发；
// 用 channelSendRefusal 观察「真正走到发送」的那一刻（sendToPty 每次进入都先问它），不深入终端提交细节。
function fallbackSendWorld(kind, { waitResult = true, resultEvent = null } = {}) {
  const { EventEmitter } = require('node:events');
  const watcher = require('../core/group-chat-watcher');
  const manager = new EventEmitter();
  const log = [];
  let pending = true, release;
  const waited = new Promise(r => { release = r; });
  let sendCalls = 0;
  Object.assign(manager, {
    channelSendRefusal: () => { sendCalls += 1; if (sendCalls === 1) return null; log.push('send'); return { ok: false, notSent: true, sentinel: 'reached-send' }; },
    isChannelManaged: () => false,
    serveFallbackPending: () => pending,
    waitServeFallback: () => { log.push('wait'); return waited; },
    getSession: () => ({ id: 'S', kind, runtimeBackend: null, agentRuntime: 'pty' }),
    getNativeSession: () => null,
  });
  watcher.init({ sessionManager: manager });
  const finish = ok => { pending = false; log.push('transit-end'); if (resultEvent) manager.emit('card-run-fallback-result', { sessionId: 'S', ok }); release(ok); };
  return { watcher, manager, log, finish, send: () => watcher.sendToPty('S', '群里的一句', kind, { clientSubmissionId: 'att-fb' }) };
}

test('P1-8 卡片改回终端的处理交给可测的模块（行为见下面「改回终端」各条）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.match(src, /core\/dsh-card-fallback'\)\.handleCardRunFallback\(event,/);
});

test('P1-8 卡片改回终端：改建期间挂过渡态，群聊新消息等终端建好再发（DSH、CodeAgent 都等）', async () => {
  for (const kind of ['deepseek-acp', 'codeagent']) {
    const w = fallbackSendWorld(kind);
    const sending = w.send();
    await sleep(30);
    assert.deepEqual(w.log, ['wait'], `${kind}：过渡态期间没有发出`);
    w.finish(true);
    const r = await sending;
    assert.deepEqual(w.log, ['wait', 'transit-end', 'send'], `${kind}：终端建好后才发`);
    assert.equal(r.sentinel, 'reached-send');
  }
});

// 改建失败时不发：A 线（群聊发送一侧）的失败结算合入后生效；本分支还是旧发送逻辑时跳过，合入集成头后由集成单测覆盖。
const watcherSettlesFallbackFailure = /card-fallback-failed/.test(fs.readFileSync(path.join(__dirname, '..', 'core', 'group-chat-watcher.js'), 'utf8'));
test('P1-8 改建失败（过渡态以失败结束，或收到失败结果事件）→ 群聊消息结算为未发出，不往半坏的会话里发', { skip: !watcherSettlesFallbackFailure && '本分支尚未合入群聊发送一侧的失败结算' }, async () => {
  for (const kind of ['deepseek-acp', 'codeagent']) {
    for (const resultEvent of [false, true]) {
      const w = fallbackSendWorld(kind, { resultEvent });
      const sending = w.send();
      await sleep(20);
      w.finish(false);
      const r = await sending;
      assert.equal(w.log.includes('send'), false, `${kind}${resultEvent ? '（结果事件）' : ''}：没有发出`);
      assert.deepEqual([r.ok, r.notSent], [false, true]);
    }
  }
});

// ── 集成边界：群聊消息投递时才加群规 / 指令，待发箱哈希按基础正文 ─────────────────
function outboxWorld(decorate) {
  const { ChannelController } = require('../core/channel/handoff-controller');
  const { ChannelLease } = require('../core/channel/channel-lease');
  const { FallbackPolicy } = require('../core/channel/fallback-policy');
  const w = { channel: 'structured', alive: true, transcript: [], delivered: [] };
  const adapter = {
    kind: 'claude', hotAttach: false, nativeId: () => 'native-1',
    async stopStructured() { w.alive = false; }, async stopPty() { w.alive = false; },
    async startStructured() { w.channel = 'structured'; w.alive = true; },
    async startPty() { w.channel = 'pty'; w.alive = true; },
    async reconnectStructured() { w.alive = true; },
    prelude: () => null, async ready() {},
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail(_ctx, o = {}) {
      const from = Number.isInteger(o.since) ? o.since : 0;
      return { userEntries: w.transcript.slice(from).map((text, i) => ({ text, pos: from + i })), danglingTool: null, complete: true };
    },
    unsupportedInStructured: () => false,
  };
  const host = {
    context: () => ({ info: {}, screenText: () => '', writeRaw() {} }),
    async deliver(_sid, text, o = {}) {
      if (!w.alive) return { ok: false, notSent: true };
      const actual = decorate(text, o);
      w.delivered.push({ text: actual, replay: !!o.replay });
      if (actual !== null) w.transcript.push(actual);
      return w.stuckOnce ? (w.stuckOnce = false, { ok: false, unconfirmed: true, sendStatus: 'stuck' }) : { ok: true, sendStatus: 'ok' };
    },
    setChannel: () => {}, isTurnActive: () => false, wasTurnActive: () => false, async interrupt() {},
    holderOf: () => null, isChannelDead: () => !w.alive,
  };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gc-outbox-')), host,
    registry: { adapterFor: () => adapter }, policy: new FallbackPolicy(), logger: { warn() {} } });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  return { w, c };
}

test('集成边界：群聊消息投递时加了指令、结果不明 → 冷接后不因基础正文哈希对不上而补发（成员只收到一遍）', async () => {
  const { w, c } = outboxWorld(text => `${text}
请把回答写进 回答.md`);
  w.stuckOnce = true;
  await c.submit('s', '第 3 轮：比较两种方案', 'group', { clientSubmissionId: 'att-1' });
  assert.equal(c.getState('s').outboxInFlight, 1, '没等到确认，留在待发箱核对');
  await c.takeover('s', 'pty', { auto: true });
  assert.equal(w.delivered.length, 1, '成员只收到一遍');
  assert.deepEqual(c.getState('s').uncertainSends.map(u => u.text), ['第 3 轮：比较两种方案'], '对不上的交给人判断');
});

test('集成边界：加的是 Hub 包装块（宿主能剥掉）→ 按净文本确认；记录带本条提交号 → 按身份确认', async () => {
  const wrap = text => `<ai-hub-rules ref="r1">
群规
</ai-hub-rules>

${text}`;
  const a = outboxWorld(wrap);
  a.c.host.cleanUserText = t => require('../core/synthetic-user-filter').splitHubEnvelopes(t).text;
  a.w.stuckOnce = true;
  await a.c.submit('s', '包装后的一句', 'group', { clientSubmissionId: 'att-3' });
  await a.c.takeover('s', 'pty', { auto: true });
  assert.equal(a.w.delivered.length, 1);
  assert.equal(a.c.getState('s').outboxPending + a.c.getState('s').outboxInFlight, 0, '已确认');
  assert.deepEqual(a.c.getState('s').uncertainSends || [], []);
  const { Outbox, textHash } = require('../core/channel/outbox');
  const e = { id: 'x', source: 'group', text: '原文', hash: textHash('原文'), cursor: 0, sentAt: 0, clientSubmissionId: 'att-4' };
  assert.equal(Outbox.judge(e, [{ text: '原文\n请把回答写进 回答.md', pos: 0, clientSubmissionId: 'att-4' }]), 'confirmed');
});

test('集成边界：群聊消息确实没落盘 → 不自动补发，交给人（结果不明）；用户自己的话照旧补发一次', async () => {
  const lost = outboxWorld((text, o) => (o.source === 'group' && !o.replay ? null : text));
  lost.w.stuckOnce = true;
  await lost.c.submit('s', '群里的一句', 'group', { clientSubmissionId: 'att-2' });
  await lost.c.takeover('s', 'pty', { auto: true });
  assert.equal(lost.w.delivered.filter(d => d.replay).length, 0, '群聊消息不自动补发');
  assert.deepEqual(lost.c.getState('s').uncertainSends.map(u => u.text), ['群里的一句']);
  const user = outboxWorld((text, o) => (o.replay ? text : null));
  user.w.stuckOnce = true;
  await user.c.submit('s', '我自己的话', 'user');
  await user.c.takeover('s', 'pty', { auto: true });
  assert.equal(user.w.delivered.filter(d => d.replay).length, 1, '用户的话行为不变：补发一次');
});

test('集成边界：精确身份优先；同一句连发两次只各认一条记录', () => {
  const { Outbox } = require('../core/channel/outbox');
  const base = { source: 'group', cursor: 0, sentAt: 0 };
  const e1 = { ...base, id: 'a', text: '好的', hash: require('../core/channel/outbox').textHash('好的'), clientSubmissionId: 'att-1' };
  const e2 = { ...base, id: 'b', text: '好的', hash: e1.hash, clientSubmissionId: 'att-2' };
  const used = new Set();
  const entries = [{ text: '【群规】\n好的', pos: 0, clientSubmissionId: 'att-2' }];
  assert.equal(Outbox.judge(e1, entries, used), 'missing', '身份不同的那条不被文字顶替');
  assert.equal(Outbox.judge(e2, entries, used), 'confirmed');
  assert.equal(Outbox.judge({ ...e1, source: 'user' }, [{ text: '【群规】\n好的', pos: 1 }], new Set()), 'missing', '非群聊条目仍按整句比');
});

// ── 代码审修复（Claude 审 P1/P2-1/P2-3、负责人 #40、Codex 复审 P1①②/P2）────────────────
function dshCardWorld(prompt = () => new Promise(() => {})) {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  const fakes = [];
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', idleCloseMs: 10,
    createClient: () => { const f = new FakeAcp({ 'session/prompt': prompt }); fakes.push(f); return f; } });
  host.setLaunch({ command: 'x', env: {} }); host.retain();
  const session = new DshCardSession({ id: 'hub-' + Math.random(), kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null, liveTap: true });
  return { session, fakes };
}

test('审查 P1②：连续断线超过上限直接回落终端时，在途那一轮也先落成「已中断」并发 turn-aborted', async () => {
  const { session, fakes } = dshCardWorld();
  await session.start();
  session._send('长任务').catch(() => {});
  await sleep(5);
  const turnId = session.active?.turnId;
  assert.ok(turnId);
  const events = [];
  const order = [];
  session.on('lifecycle', e => { events.push(e); order.push('aborted:' + e.type); });
  session.on('card-fallback', () => order.push('fallback'));
  const now = Date.now();
  session.failures = [now - 3000, now - 2000, now - 1000];
  fakes[0].close();
  await sleep(30);
  assert.deepEqual(order, ['aborted:turn-aborted', 'fallback'], '先给在途轮终态，再回落');
  assert.equal(events[0].turnId, turnId);
  assert.equal((await session.readOutcome(turnId)).status, 'interrupted');
  assert.equal(session.active, null);
  session.closed = true;
});

test('审查 P2：上一轮迟到的增量帧不显示进下一轮', async () => {
  const { session } = dshCardWorld();
  await session.start();
  session._send('第二轮').catch(() => {});
  await sleep(5);
  const sid = session.threadId;
  const before = session.active.at - 1000;
  session.client.emit('stream', { type: 'stream', sessionId: sid, at: before, frame: { type: 'start', attemptId: 'old' } });
  session.client.emit('stream', { type: 'stream', sessionId: sid, at: before, frame: { type: 'chunk', attemptId: 'old', chunk: { type: 'text-delta', text: '上一轮的尾巴' } } });
  assert.deepEqual(session.blocks().map(b => b.text), []);
  session.client.emit('stream', { type: 'stream', sessionId: sid, at: Date.now() + 5, frame: { type: 'start', attemptId: 'new' } });
  session.client.emit('stream', { type: 'stream', sessionId: sid, at: Date.now() + 5, frame: { type: 'chunk', attemptId: 'new', chunk: { type: 'text-delta', text: '这一轮' } } });
  assert.deepEqual(session.blocks().map(b => b.text), ['这一轮']);
  session.closed = true;
});

test('审查 P2-1：一轮跑了超过 10 分钟（等权限没人批或卡住）不再拦，留逃生口', () => {
  const { GROUP_TURN_BLOCK_MAX_MS } = require('../core/session-channel-wiring');
  const now = 1_000_000_000;
  const at = startedAt => ({ ...member('waiting'), nativeRuntime: { state: 'waiting', startedAt } });
  assert.equal(groupTurnTerminalBlock(at(now - 60_000), { now }), GROUP_TURN_TERMINAL_TEXT);
  assert.equal(groupTurnTerminalBlock(at(now - GROUP_TURN_BLOCK_MAX_MS - 1), { now }), null);
  assert.equal(groupTurnTerminalBlock(at(now - GROUP_TURN_BLOCK_MAX_MS - 1), { now, busy: true }), null);
});

test('审查 P2-3 / #40：groupChatMember 落进会话记录、恢复参数，宿主判定只认标志', () => {
  const store = require('../core/session-store');
  const id = 'gc-flag-' + Date.now();
  store.saveSessionFile(id, { id, kind: 'deepseek-acp', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: 'a'.repeat(24) });
  store.flushAll?.();
  const saved = store.loadSessionFile(id);
  assert.equal(saved.groupChatMember, true, '休眠存盘后标志仍在');
  const fake = 'f-' + Date.now();
  store.saveSessionFile(fake, { id: fake, kind: 'deepseek-acp', meetingId: 'm1', groupChatMember: 'true' });
  store.flushAll?.();
  assert.equal(store.loadSessionFile(fake).groupChatMember, undefined, '只认严格 true');
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const meta = buildSessionResumeMeta({ ...saved, kind: 'deepseek-acp' });
  assert.equal(meta.groupChatMember, true, '恢复元数据带标志');
  const resumeSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8');
  assert.ok(resumeSrc.includes("...(meta.meetingId && meta.groupChatMember === true ? { groupChatMember: true } : {}),"), '恢复参数带标志');
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.ok(smSrc.includes("const group = !!opts.meetingId && opts.groupChatMember === true;"), '宿主按标志分');
  assert.ok(smSrc.includes("...(opts.meetingId && opts.groupChatMember === true ? { groupChatMember: true } : {}),"), '会话信息存标志');
  // 恢复后的卡片判定：带标志 + 卡片记录 → 卡片驱动（每人一个宿主由上面的 group 判定决定）
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', { meetingId: 'm1', groupChatMember: true, acpSid: 'x', cardRunMode: 'card', cardScope: 'a'.repeat(24) }, CARD_PREF), true);
});

test('审查 P1①：卡片自动回终端按「卡片会话、此刻在终端」记，终端沿用卡片的 DSH 家目录，历史不丢', () => {
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const scope = 'b'.repeat(24);
  const meta = buildSessionResumeMeta({ kind: 'deepseek-acp', meetingId: 'm1', groupChatMember: true, acpSid: 'x', cardRunMode: 'card', cardTerminal: true, cardScope: scope });
  assert.deepEqual([meta.cardRunMode, meta.cardTerminal, meta.cardScope], ['card', true, scope], '恢复参数保留卡片作用域');
  const opts = { meetingId: 'm1', groupChatMember: true, acpSid: 'x', cardRunMode: 'card', cardTerminal: true, cardScope: scope };
  assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', opts, CARD_PREF), true, '仍属卡片会话 → 终端用 card-<scope> 目录');
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', opts, CARD_PREF), false, '这次走终端');
});

// ── 合并审查清单（m6 / m7 / Claude）────────────────────────────────────────
function fallbackManager(info, { restartResult = { ok: true, id: 'S' }, replaceResult = { id: 'S' }, replaceThrows = null } = {}) {
  const { EventEmitter } = require('node:events');
  const sm = new EventEmitter();
  const log = [];
  sm.sessions = new Map([['S', { info: { id: 'S', kind: 'deepseek-acp', ...info }, pty: { pid: 4242 } }]]);
  sm._beginServeFallback = id => log.push(['begin', id]);
  sm.endServeFallback = (id, ok) => log.push(['end', id, ok]);
  sm.updateSessionMeta = (id, fields) => { Object.assign(sm.sessions.get(id).info, fields); log.push(['meta', fields]); };
  sm.replaceServeWithPty = async (id, kind, opts) => { log.push(['replace', kind, opts]); if (replaceThrows) throw new Error(replaceThrows); return replaceResult; };
  sm.on('card-run-fallback-result', e => log.push(['result', e]));
  const restart = id => { log.push(['restart', id]); if (restartResult instanceof Error) throw restartResult; return restartResult; };
  return { sm, log, restart };
}

test('改回终端（agy P0-1 / Codex P1①）：已绑定 → 按原历史恢复，标「卡片会话、此刻在终端」，保留卡片家目录；过渡态收尾、发结果事件', async () => {
  const { handleCardRunFallback } = require('../core/dsh-card-fallback');
  const scope = 'c'.repeat(24);
  const { sm, log, restart } = fallbackManager({ acpSid: 'acp-1', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope });
  const notices = [];
  const r = await handleCardRunFallback({ sessionId: 'S', reason: '断线' }, { sessionManager: sm, alive: { settleMs: 0 }, restart, sendToRenderer: (ch, p) => notices.push(p) });
  assert.equal(r.ok, true);
  assert.deepEqual(log.map(x => x[0]), ['begin', 'meta', 'restart', 'meta', 'end', 'result'], '建好后补记回落标记');
  assert.deepEqual(log[1][1], { cardRunMode: 'card', cardTerminal: true, cardFallback: true });
  assert.equal(log.find(x => x[0] === 'end')[2], true);
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const meta = buildSessionResumeMeta(sm.sessions.get('S').info);
  assert.deepEqual([meta.cardRunMode, meta.cardTerminal, meta.cardScope, meta.groupChatMember], ['card', true, scope, true], '恢复参数带卡片作用域 → 同一家目录');
  assert.match(notices[0].message, /历史和上下文都在/);
});

test('改回终端（agy P0-1 情形 B）：还没绑定原生会话 → 同一会话原地改建（不 close + 新建），带群聊标志与卡片作用域', async () => {
  const { handleCardRunFallback } = require('../core/dsh-card-fallback');
  const scope = 'd'.repeat(24);
  const { sm, log, restart } = fallbackManager({ meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope, cwd: 'C:/w', title: '成员' });
  const replaced = [];
  const r = await handleCardRunFallback({ sessionId: 'S' }, { sessionManager: sm, alive: { settleMs: 0 }, restart, onReplaced: s => replaced.push(s) });
  assert.equal(r.ok, true);
  const rep = log.find(x => x[0] === 'replace');
  assert.equal(rep[1], 'deepseek-acp');
  assert.deepEqual([rep[2].cardRunMode, rep[2].cardTerminal, rep[2].cardScope, rep[2].groupChatMember, rep[2].meetingId, rep[2].cwd], ['card', true, scope, true, 'm1', 'C:/w']);
  assert.equal(rep[2].acpSid, undefined);
  assert.ok(!log.some(x => x[0] === 'restart'));
  assert.equal(replaced.length, 1);
  assert.deepEqual(log.at(-1), ['result', { sessionId: 'S', ok: true }]);
});

test('改回终端失败（同步抛错 / 返回失败）：过渡态照样收尾为失败，并发明确的失败事件', async () => {
  const { handleCardRunFallback } = require('../core/dsh-card-fallback');
  for (const opts of [{ restartResult: new Error('会话已打开') }, { restartResult: { ok: false, message: '起不来' } }]) {
    const { sm, log, restart } = fallbackManager({ acpSid: 'a', cardRunMode: 'card' }, opts);
    const r = await handleCardRunFallback({ sessionId: 'S' }, { sessionManager: sm, alive: { settleMs: 0 }, restart });
    assert.equal(r.ok, false);
    assert.deepEqual(log.find(x => x[0] === 'end'), ['end', 'S', false]);
    const result = log.find(x => x[0] === 'result')[1];
    assert.equal(result.ok, false);
    assert.ok(result.message);
  }
  const { sm, log, restart } = fallbackManager({ cardRunMode: 'card' }, { replaceThrows: '旧会话迟迟未退出' });
  await handleCardRunFallback({ sessionId: 'S' }, { sessionManager: sm, alive: { settleMs: 0 }, restart });
  assert.deepEqual(log.find(x => x[0] === 'result')[1], { sessionId: 'S', ok: false, message: '旧会话迟迟未退出' });
});

test('agy P0-2 / R1：所有在途轮终态都带提交身份（正常完成、后端退出、原地恢复、回落终端）', async () => {
  // 正常完成
  {
    const { session } = dshCardWorld(() => Promise.resolve({ stopReason: 'end_turn' }));
    await session.start();
    const events = [];
    session.on('lifecycle', e => events.push(e));
    await session.send('一句', { clientSubmissionId: 'att-ok' }).catch(() => {});
    await sleep(20);
    const done = events.find(e => e.type === 'turn-complete');
    assert.ok(done, '有完成事件');
    assert.equal(done.clientSubmissionId, 'att-ok');
    session.closed = true;
  }
  // 后端进程真的退出（processExited）：基类当场收成失败，事件同样带身份
  {
    const { session, fakes } = dshCardWorld();
    session.reconnect = async () => {};
    await session.start();
    const events = [];
    session.on('lifecycle', e => events.push(e));
    session.send('长任务', { clientSubmissionId: 'att-exit' }).catch(() => {});
    await sleep(10);
    fakes[0].closed = true;
    fakes[0].emit('disconnect', Object.assign(new Error('process exited'), { processExited: true }));
    await sleep(20);
    const ended = events.find(e => ['turn-error', 'turn-aborted'].includes(e.type));
    assert.ok(ended, '有终态事件');
    assert.equal(ended.clientSubmissionId, 'att-exit');
    session.closed = true;
  }
  // 原地恢复（管道断开）
  {
    const { session, fakes } = dshCardWorld();
    session.reconnect = async () => {};
    await session.start();
    const events = [];
    session.on('lifecycle', e => events.push(e));
    session.send('长任务', { clientSubmissionId: 'att-rec' }).catch(() => {});
    await sleep(10);
    const turnId = session.active.turnId;
    session.client.emit('stream', { type: 'stream', sessionId: session.threadId, at: Date.now() + 5, frame: { type: 'start', attemptId: 'x' } });
    session.client.emit('stream', { type: 'stream', sessionId: session.threadId, at: Date.now() + 5, frame: { type: 'chunk', attemptId: 'x', chunk: { type: 'text-delta', text: '半截' } } });
    fakes[0].close();
    await sleep(1500);
    const aborted = events.find(e => e.type === 'turn-aborted');
    assert.equal(aborted?.clientSubmissionId, 'att-rec');
    assert.equal((await session.readOutcome(turnId)).clientSubmissionId, 'att-rec');
    assert.ok(![...session.items.values()].some(i => i.live), '临时逐字文本不留、不落盘');
    session.closed = true;
  }
  // 回落终端
  {
    const { session, fakes } = dshCardWorld();
    await session.start();
    const events = [];
    session.on('lifecycle', e => events.push(e));
    session.send('长任务', { clientSubmissionId: 'att-fb' }).catch(() => {});
    await sleep(10);
    const now = Date.now();
    session.failures = [now - 3, now - 2, now - 1];
    fakes[0].close();
    await sleep(30);
    assert.equal(events.find(e => e.type === 'turn-aborted')?.clientSubmissionId, 'att-fb');
    await assert.rejects(session.send('又一句', { clientSubmissionId: 'att-next' }), e => e.code === 'SERVE_FALLBACK_HANDOVER' && e.notSent === true,
      '回落中的新消息按交接口径没发出，由发送方等终端建好重发');
    session.closed = true;
  }
});

test('agy P1-1：新建（createSession 会填 id）不认卡片记录；只有 -resume 或 acpSid 才算恢复', () => {
  const scope = 'e'.repeat(24);
  const rec = { meetingId: 'm', cardRunMode: 'card', cardScope: scope };
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { ...rec, id: 'new-uuid' }, CARD_PREF), false);
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { ...rec, id: 'x', acpSid: 'a' }, CARD_PREF), true);
  assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', { ...rec, acpSid: 'a' }, CARD_PREF), true);
});

test('agy P1-3：多个宿主同时冷启动写 settings.yaml —— 内容相同不重写，写入走临时文件改名，不出现半截文件', () => {
  const { writeJson } = require('../core/acp-profiles');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-wj-'));
  const file = path.join(dir, 'a', 'settings.yaml');
  writeJson(file, { a: 1 });
  const m1 = fs.statSync(file).mtimeMs;
  writeJson(file, { a: 1 });
  assert.equal(fs.statSync(file).mtimeMs, m1, '内容没变不重写');
  for (let i = 0; i < 20; i += 1) writeJson(file, { a: i, pad: 'x'.repeat(1000) });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).a, 19);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.yaml'], '不留临时文件');
});

// ── Codex 复审（m12）四条 ───────────────────────────────────────────────
test('m12-2 未绑定原地改建带上原会话的全部启动配置：「编辑前确认」回落后仍是「编辑前确认」', async () => {
  const { handleCardRunFallback, unboundLaunchOpts } = require('../core/dsh-card-fallback');
  const scope = 'f'.repeat(24);
  const { sm, log, restart } = fallbackManager({ meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope, permissionMode: 'default' });
  sm.getServeLaunchOptions = () => ({ id: 'S', acpSid: null, _openLeaseNonce: 'n', cwd: 'C:/w', model: 'm-x', effort: 'high', permissionMode: 'default',
    companyProxyAccount: 'acc-1', deepseekRoute: 'api', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card' });
  await handleCardRunFallback({ sessionId: 'S' }, { sessionManager: sm, alive: { settleMs: 0 }, restart });
  const opts = log.find(x => x[0] === 'replace')[2];
  assert.deepEqual([opts.permissionMode, opts.model, opts.effort, opts.companyProxyAccount, opts.deepseekRoute, opts.cwd],
    ['default', 'm-x', 'high', 'acc-1', 'api', 'C:/w']);
  assert.deepEqual([opts.cardRunMode, opts.cardTerminal, opts.cardScope, opts.groupChatMember], ['card', true, scope, true]);
  for (const k of ['id', 'acpSid', '_openLeaseNonce']) assert.equal(k in opts, false, k);
  // 没有启动记录（旧会话）：按会话信息拼，权限档同样带上
  assert.equal(unboundLaunchOpts({ permissionMode: 'default', cwd: 'C:/w', cardScope: scope }).permissionMode, 'default');
  // DSH 卡片会话建立时记下原始启动参数（与 CodeAgent-Lite 同一个入口 getServeLaunchOptions）
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.ok(smSrc.includes('...(isDshCard ? { serveLaunchOpts: (({ _openLeaseNonce, ...rest }) => rest)(opts) } : {}),'));
});

test('m12-3 改建「成功」以终端进程真正起来为准：没有进程号超时、或刚起就退出 → 结果 ok:false', async () => {
  const { handleCardRunFallback, waitTerminalAlive } = require('../core/dsh-card-fallback');
  const noPid = fallbackManager({ acpSid: 'a', cardRunMode: 'card' });
  noPid.sm.sessions.get('S').pty = {};
  const r1 = await handleCardRunFallback({ sessionId: 'S' }, { sessionManager: noPid.sm, alive: { timeoutMs: 200, settleMs: 0 }, restart: noPid.restart });
  assert.equal(r1.ok, false);
  assert.deepEqual(noPid.log.find(x => x[0] === 'end'), ['end', 'S', false]);
  assert.match(noPid.log.find(x => x[0] === 'result')[1].message, /没有起来/);
  const exited = fallbackManager({ acpSid: 'a', cardRunMode: 'card' });
  setTimeout(() => { exited.sm.sessions.get('S').confirmedExit = { exitCode: 1 }; }, 30);
  const r2 = await handleCardRunFallback({ sessionId: 'S' }, { sessionManager: exited.sm, alive: { settleMs: 300 }, restart: exited.restart });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /退出/);
  const gone = { sessions: new Map() };
  assert.equal((await waitTerminalAlive(gone, 'S', { timeoutMs: 100 })).ok, false);
});

test('m12-1 宿主在初始化 / session/new 阶段就退出：走回落（发 card-fallback），触发启动的消息按交接口径退回', async () => {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  for (const phase of ['initialize', 'session/new']) {
    const host = new DshCardHost({ scope: 's', index: 0, tag: 't', idleCloseMs: 10, createClient: () => {
      const f = new FakeAcp({ 'session/new': () => Promise.reject(Object.assign(new Error('ACP 进程退出 (1)'), { processExited: true })) });
      if (phase === 'initialize') f.start = async () => { throw Object.assign(new Error('ACP 进程退出 (1)'), { processExited: true }); };
      return f;
    } });
    host.setLaunch({ command: 'x', env: {} }); host.retain();
    const session = new DshCardSession({ id: 'hub-s-' + phase, kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null });
    const fallbacks = [];
    session.on('card-fallback', e => fallbacks.push(e));
    await assert.rejects(session.send('第一句', { clientSubmissionId: 'att-cold' }), e => e.code === 'SERVE_FALLBACK_HANDOVER' && e.notSent === true, phase);
    assert.equal(fallbacks.length, 1, phase + '：回落一次');
    assert.match(fallbacks[0].reason, /启动失败/);
    await assert.rejects(session.send('第二句'), e => e.code === 'SERVE_FALLBACK_HANDOVER', '之后的消息同样等终端');
    session.closed = true;
  }
});

test('m12-1 结构化主通道的 DSH 会话启动失败不走这条回落（由控制器管）', async () => {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', idleCloseMs: 10, createClient: () => {
    const f = new FakeAcp(); f.start = async () => { throw new Error('boom'); }; return f; } });
  host.setLaunch({ command: 'x', env: {} }); host.retain();
  const session = new DshCardSession({ id: 'hub-m', kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null, managedByChannel: true });
  let fell = 0;
  session.on('card-fallback', () => fell++);
  await assert.rejects(session.send('x'));
  assert.equal(fell, 0);
  session.closed = true;
});

// ── 第三轮（m11 复审六项 + 负责人 A、B 四项）────────────────────────────────
function realSm({ exitDelayMs = 5 } = {}) {
  const { SessionManager } = require('../core/session-manager');
  const manager = new SessionManager();
  const created = [], suspended = [], closed = [];
  manager._terminateWithTreeSweep = (id, entry) => {
    try { entry.pty?.kill?.(); } catch { /* 已退出 */ }
    setTimeout(() => { if (manager.sessions.get(id) === entry) { manager.sessions.delete(id); suspended.push(id); } }, exitDelayMs);
    return true;
  };
  // 与真实关闭一致：非重建的关闭撤掉排着的重建类操作（留墓碑）；会话对象等旧进程退出后才移除。
  manager.closeSession = (id, options = {}) => {
    if (!(options && options.rebuild === true)) manager.cancelRebuilds(id, 'closed');
    closed.push(id);
    const entry = manager.sessions.get(id);
    setTimeout(() => { if (manager.sessions.get(id) === entry) manager.sessions.delete(id); }, exitDelayMs);
  };
  manager.updateSessionMeta = (id, fields) => { const e = manager.sessions.get(id); if (e) Object.assign(e.info, fields); return e?.info; };
  manager.ensureSessionModelReady = async () => {};
  manager.createSession = (kind, opts) => {
    created.push({ kind, opts });
    // 与真实建会话一致：记下这次实际用的驱动（卡片 / serve 为 true，终端为 false），会话信息带上群聊、运行方式与卡片字段。
    const cardDriver = opts.codeagentRunMode === 'serve' || (opts.cardRunMode === 'card' && opts.cardTerminal !== true && opts.cardFallback !== true);
    const info = { id: opts.id, kind, cwd: opts.cwd, title: opts.title, status: 'idle', meetingId: opts.meetingId || null,
      ...(opts.meetingId && opts.groupChatMember === true ? { groupChatMember: true } : {}),
      ...(opts.codeagentRunMode ? { codeagentRunMode: opts.codeagentRunMode } : {}),
      ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      ...(opts.cardRunMode === 'card' ? { cardRunMode: 'card', cardTerminal: opts.cardTerminal === true, ...(opts.cardScope ? { cardScope: opts.cardScope } : {}),
        ...(opts.cardFallback === true && !cardDriver ? { cardFallback: true } : {}) } : {}),
      ...(cardDriver ? { runtimeBackend: 'acp', acpCapabilities: {} } : {}),
      ...(opts.launchConfigPending === true ? { launchConfigPending: true } : {}),
      ...(opts.acpSid ? { acpSid: opts.acpSid, runtimeBackend: 'acp', acpCapabilities: {}, nativeRuntime: { connection: 'connected', state: 'idle' } } : {}) };
    manager.sessions.set(opts.id, { info, pty: { pid: 777, kill() {} }, pendingTimers: [], cardDriver });
    manager.clearRebuildTombstone(opts.id);
    return { ...info };
  };
  return { manager, created, suspended, closed };
}
function sessionIpc(manager, { resumeSession = null } = {}) {
  const sent = [], handlers = {};
  const api = require('../main/ipc/session-handlers').registerSessionIpc({ handle(channel, fn) { handlers[channel] = fn; }, on() {} }, {
    sessionManager: manager, sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
    ...(resumeSession ? { resumeSession } : {}),
  });
  return { sent, api, handlers };
}
async function untilTrue(check, label, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(5); }
  throw new Error('等待超时：' + label);
}

test('m11 P0-1：自动保存（首次 + 二次）保留群聊标志、卡片运行方式、卡片目录与回落标记；改回终端方式时不再继承「卡片」', () => {
  const persistence = require('../main/ipc/persistence-handlers');
  const HUB = 'cccccccc-1111-4111-8111-000000000001';
  const scope = '1'.repeat(24);
  const { SessionManager } = require('../core/session-manager');
  const info = { id: HUB, kind: 'deepseek-acp', cwd: 'C:/w', title: '成员', status: 'idle', runtimeBackend: 'acp', meetingId: 'm1', groupChatMember: true,
    cardRunMode: 'card', cardTerminal: false, cardScope: scope, acpSid: 'acp-1' };
  let authoritative = SessionManager.prototype._toPublic.call(Object.create(SessionManager.prototype), info);
  assert.deepEqual([authoritative.groupChatMember, authoritative.cardRunMode, authoritative.cardScope], [true, 'card', scope], '公开形状带三项');
  const saves = [];
  let lastSessions = [];
  const deps = {
    sessionManager: { getSession: id => (id === HUB ? authoritative : undefined), _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
    getLiveSession: () => null,
    getLastPersistedSessions: () => lastSessions, setLastPersistedSessions: v => { lastSessions = v; },
    getLastPersistedSessionIds: () => new Set(), setLastPersistedSessionIds() {},
    getLastPersistedMeetingIds: () => new Set(), setLastPersistedMeetingIds() {},
    getImmersiveByMeeting: () => ({}), meetingManager: { getAllMeetings: () => [] }, meetingStore: {},
    sessionStore: { markDirty: (_id, value) => { saves.push(JSON.parse(JSON.stringify(value))); } }, stateStore: { save() {} },
  };
  // 渲染层旧版本的行（不带这三项）：主进程回填
  const row = () => ({ hubId: HUB, kind: 'deepseek-acp', cwd: 'C:/w', title: '成员', meetingId: 'm1', acpSid: 'acp-1' });
  persistence.handlePersistSessions([row()], [], deps);
  const firstRound = JSON.parse(JSON.stringify(lastSessions));
  persistence.handlePersistSessions([{ ...row(), lastOutputPreview: '第二次自动保存' }], [], deps);
  assert.ok(saves.length >= 1);
  for (const saved of [...saves, ...firstRound, ...lastSessions]) assert.deepEqual([saved.groupChatMember, saved.cardRunMode, saved.cardScope], [true, 'card', scope]);
  // 回落后：回落标记同样回填，落盘后恢复参数仍在终端、带卡片目录
  authoritative = { ...authoritative, cardTerminal: true, cardFallback: true };
  persistence.handlePersistSessions([{ ...row(), lastOutputPreview: '回落后' }], [], deps);
  const saved = saves.at(-1);
  assert.equal(saved.cardFallback, true);
  const store = require('../core/session-store');
  store.saveSessionFile(HUB, { ...saved, updatedAt: Date.now() });
  const loaded = store.loadSessionFile(HUB, { strict: true });
  assert.deepEqual([loaded.groupChatMember, loaded.cardRunMode, loaded.cardScope, loaded.cardFallback], [true, 'card', scope, true]);
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const meta = buildSessionResumeMeta(loaded);
  assert.deepEqual([meta.cardTerminal, meta.cardFallback, meta.cardScope, meta.groupChatMember], [true, true, scope, true], '重启后仍在终端、同一目录');
  // 用户改回终端方式（主进程 cardRunMode=pty）：不从上次落盘继承「卡片」
  authoritative = { ...authoritative, cardRunMode: 'pty', cardFallback: false };
  persistence.handlePersistSessions([{ ...row(), lastOutputPreview: '改回终端方式' }], [], deps);
  assert.equal(saves.at(-1).cardRunMode, 'pty');
  // 渲染层第二道防线：两处组装都带这几项
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  for (const v of ['s', 'meta']) {
    assert.ok(renderer.includes(`...(${v}.meetingId && ${v}.groupChatMember === true ? { groupChatMember: true } : {}),`), v);
    assert.ok(renderer.includes(`...(${v}.cardRunMode === 'card' ? { cardRunMode: 'card', ...(${v}.cardScope ? { cardScope: ${v}.cardScope } : {}), ...(${v}.cardFallback === true ? { cardFallback: true } : {}) } : {}),`), v);
  }
});

test('m11 P0-1（默认用户）：普通（非群聊）DSH 卡片会话自动保存同样保留卡片运行方式与目录', () => {
  const persistence = require('../main/ipc/persistence-handlers');
  const HUB = 'cccccccc-1111-4111-8111-000000000002';
  const scope = '2'.repeat(24);
  const authoritative = { id: HUB, kind: 'deepseek-acp', cardRunMode: 'card', cardScope: scope, cardTerminal: false };
  let saved = null, lastSessions = [];
  persistence.handlePersistSessions([{ hubId: HUB, kind: 'deepseek-acp', cwd: 'C:/w', title: '单会话' }], [], {
    sessionManager: { getSession: id => (id === HUB ? authoritative : undefined), _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
    getLiveSession: () => null, getLastPersistedSessions: () => lastSessions, setLastPersistedSessions: v => { lastSessions = v; },
    getLastPersistedSessionIds: () => new Set(), setLastPersistedSessionIds() {}, getLastPersistedMeetingIds: () => new Set(), setLastPersistedMeetingIds() {},
    getImmersiveByMeeting: () => ({}), meetingManager: { getAllMeetings: () => [] }, meetingStore: {},
    sessionStore: { markDirty: (_id, value) => { saved = value; } }, stateStore: { save() {} },
  });
  assert.deepEqual([saved.cardRunMode, saved.cardScope, saved.groupChatMember], ['card', scope, undefined]);
});

test('m11 P0-2 / 负责人 B：已绑定但还没报能力表的 DSH 卡片成员重启 → 休眠后按原历史恢复，不关掉再新建、不发 session-closed', async () => {
  const { manager, created, suspended, closed } = realSm();
  const scope = '3'.repeat(24);
  manager.sessions.set('D1', { info: { id: 'D1', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员', runtimeBackend: 'acp', acpCapabilities: {}, acpSid: 'acp-1',
    meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope, permissionMode: 'default', status: 'idle',
    nativeRuntime: { connection: 'connected', state: 'idle' } }, pty: { pid: 1, kill() {} }, pendingTimers: [] });
  const resumed = [];
  const { sent, api } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return { id: meta.hubId || meta.id || 'D1' }; } });
  const r = await api.restartSession('D1', null, { relaunch: true });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.deepEqual(closed, [], '没有关掉再新建');
  assert.deepEqual(created, []);
  assert.deepEqual(suspended, ['D1'], '旧会话按休眠收尾');
  assert.equal(resumed.length, 1);
  assert.deepEqual([resumed[0].acpSid, resumed[0].cardScope, resumed[0].groupChatMember, resumed[0].cardRunMode], ['acp-1', scope, true, 'card']);
  assert.equal(sent.some(s => s.channel === 'session-closed'), false);
});

test('负责人 B（D-P1-2）：还没绑定的 CodeAgent 卡片群成员「立即重启」→ 同一 ID 原地重建，保留群成员、serve 运行方式、号池账号与权限档', async () => {
  const { manager, created, suspended, closed } = realSm();
  const launch = { cwd: 'C:/w', model: 'm1', permissionMode: 'default', codeagentRunMode: 'serve', codeagentPoolAccount: 'pool-a', meetingId: 'm1', groupChatMember: true, _openLeaseNonce: 'n' };
  manager.sessions.set('C1', { info: { id: 'C1', kind: 'codeagent', cwd: 'C:/w', title: '成员C', runtimeBackend: 'acp', acpCapabilities: {}, codeagentRunMode: 'serve',
    meetingId: 'm1', groupChatMember: true, codeagentPoolAccount: 'pool-a', status: 'idle' }, pty: { pid: 2, kill() {} }, pendingTimers: [], serveLaunchOpts: launch });
  const { sent, api } = sessionIpc(manager);
  const r = await api.restartSession('C1', null, { relaunch: true });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.deepEqual(closed, [], '没有关掉再新建（不会被踢出群聊）');
  assert.deepEqual(suspended, ['C1']);
  assert.equal(created.length, 1);
  const { kind, opts } = created[0];
  assert.equal(kind, 'codeagent');
  assert.equal(opts.id, 'C1');
  assert.deepEqual([opts.codeagentRunMode, opts.codeagentPoolAccount, opts.permissionMode, opts.meetingId, opts.groupChatMember], ['serve', 'pool-a', 'default', 'm1', true]);
  assert.equal('_openLeaseNonce' in opts, false);
  assert.equal(sent.some(s => s.channel === 'session-closed'), false);
  assert.equal(manager.serveFallbackPending('C1'), false, '普通重启不留过渡态');
});

test('负责人 B（DSH）：还没绑定的 DSH 卡片群成员「立即重启」→ 同一 ID 原地重建，保留卡片方式、目录、权限档与群成员', async () => {
  const { manager, created, closed } = realSm();
  const scope = '4'.repeat(24);
  manager.sessions.set('D2', { info: { id: 'D2', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员D', runtimeBackend: 'acp', acpCapabilities: {},
    meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope, permissionMode: 'default', status: 'idle' }, pty: { pid: 3, kill() {} }, pendingTimers: [],
    serveLaunchOpts: { cwd: 'C:/w', permissionMode: 'default', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card' } });
  const { api } = sessionIpc(manager);
  await api.restartSession('D2', null, { relaunch: true });
  assert.deepEqual(closed, []);
  const opts = created[0].opts;
  assert.deepEqual([opts.id, opts.cardRunMode, opts.cardScope, opts.permissionMode, opts.groupChatMember], ['D2', 'card', scope, 'default', true]);
});

test('负责人 B（D-P1-3）：改权限档后重启换到按新档启动的宿主进程，对话目录不变；两个方向都生效，完全放行的池名与以前相同', () => {
  const { hostPermissionKey, acquireDshCardHost, shutdownDshCardHosts } = require('../core/dsh-card-host');
  assert.equal(hostPermissionKey('bypassPermissions'), '');
  assert.equal(hostPermissionKey(undefined), '');
  assert.notEqual(hostPermissionKey('default'), '');
  const scope = 'perm-' + Date.now();
  const strict = acquireDshCardHost(scope + hostPermissionKey('default'));
  const open = acquireDshCardHost(scope + hostPermissionKey('bypassPermissions'));
  const strictAgain = acquireDshCardHost(scope + hostPermissionKey('default'));
  assert.notEqual(strict, open, '编辑前确认 → 完全放行：换到另一个进程（带新权限档启动）');
  assert.equal(strictAgain, strict, '完全放行 → 编辑前确认：回到编辑前确认的进程');
  shutdownDshCardHosts();
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const fn = smSrc.slice(smSrc.indexOf('function createDshCardDriver'), smSrc.indexOf('function applyClaudeSessionEnv'));
  assert.ok(fn.includes('const permission = hosts.hostPermissionKey(opts.autonomous === true ? null : opts.permissionMode);'));
  assert.ok(fn.includes('dshCardAcp: true, dshCardScope: scope,'), '家目录仍按原作用域（历史不变）');
  // 权限档随恢复参数带回（resume-session-handlers），宿主启动环境按它写 DSH_PERMISSION_MODE（acp-profiles dshPermission）
  const resumeSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8');
  assert.ok(resumeSrc.includes('...(meta.permissionMode && meta.autonomous !== true ? { permissionMode: meta.permissionMode } : {}),'));
  const perms = require('../core/permission-modes');
  assert.notDeepEqual(perms.dshPermission('default'), perms.dshPermission('bypassPermissions'));
});

test('m11 P1-1：自动回落的会话不再被接力「离开 3 分钟切回卡片」；界面按纯终端处理', () => {
  const { CardRelay } = require('../core/card-relay');
  const info = { id: 'R1', cardRunMode: 'card', cardTerminal: true, cardFallback: true };
  const relay = new CardRelay({ sessions: { getRaw: () => ({ info }), updateMeta() {} }, restart: async () => ({ ok: true }), notify() {}, onSwitch() {}, keepMs: 10 });
  const r = relay.detach('R1');
  assert.equal(r.ok, true);
  assert.equal(r.keepMs, undefined, '没有起切回卡片的定时器');
  relay.forget?.('R1');
  const { legacyTerminalTargets } = require('../renderer/backstage-session-matrix');
  assert.equal(legacyTerminalTargets({ kind: 'deepseek-acp', cardRunMode: 'card', cardFallback: true }, true).cardRelay, false);
  assert.equal(legacyTerminalTargets({ kind: 'deepseek-acp', cardRunMode: 'card' }, true).cardRelay, true, '普通卡片会话不变');
  // 用户手动切回卡片（这次按卡片驱动启动）时回落标记清掉
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.ok(smSrc.includes("...(opts.cardFallback === true && !usesCardDriver ? { cardFallback: true } : {}),"));
});

test('m11 P1-2：兜底拼参数时模型按会话统一口径取，并带固定模型、置底、完成提醒等', () => {
  const { unboundLaunchOpts } = require('../core/dsh-card-fallback');
  const opts = unboundLaunchOpts({ fixedModel: 'deepseek-v4', modelPinSource: 'user', currentModel: { id: 'deepseek-v4' }, autonomous: true, bottomed: true,
    completionNotificationEnabled: true, permissionMode: 'default', cardScope: '5'.repeat(24) });
  assert.deepEqual([opts.model, opts.fixedModel, opts.modelPinSource, opts.autonomous, opts.bottomed, opts.completionNotificationEnabled, opts.permissionMode, opts.cardFallback],
    ['deepseek-v4', 'deepseek-v4', 'user', true, true, true, 'default', true]);
});

test('m11 P1-3：非轮次事件不补上一轮的提交号；重启遗留的在途轮次从落盘的用户消息取提交号', async () => {
  const { session } = dshCardWorld(() => Promise.resolve({ stopReason: 'end_turn' }));
  await session.start();
  const events = [];
  session.on('lifecycle', e => events.push(e));
  await session.send('第一轮', { clientSubmissionId: 'att-round-1' });
  await sleep(20);
  session.lifecycle('prompt-held', { clientSubmissionIds: ['att-round-2'] });
  const held = events.find(e => e.type === 'prompt-held');
  assert.equal(held.clientSubmissionId, undefined, '不错补上一轮的编号');
  // 重启遗留：内存里没有在途提交，只有落盘的 inProgress 轮次
  session.history.set('T-old', { id: 'T-old', status: 'inProgress', items: [{ id: 'T-old:user', type: 'userMessage', clientId: 'att-old-crash' }] });
  session.active = null;
  session.turnSubmissions = new Map();
  session.abortInFlight();
  assert.equal(events.find(e => e.type === 'turn-aborted' && e.turnId === 'T-old')?.clientSubmissionId, 'att-old-crash');
  session.closed = true;
});

test('负责人 A③：终端报了启动失败（状态 failed）即使进程号还在也算失败；进程号换了稳定计时从头算', async () => {
  const { waitTerminalAlive } = require('../core/dsh-card-fallback');
  const failed = { sessions: new Map([['S', { info: {}, pty: { pid: 5, runtime: { state: 'failed', reason: 'DSH 启动失败——插件缺失' } } }]]) };
  const r = await waitTerminalAlive(failed, 'S', { settleMs: 0, timeoutMs: 500 });
  assert.deepEqual([r.ok, r.message], [false, 'DSH 启动失败——插件缺失']);
  const entry = { info: {}, pty: { pid: 10 } };
  const sm = { sessions: new Map([['S', entry]]) };
  const t0 = Date.now();
  setTimeout(() => { entry.pty.pid = 11; }, 150);
  const ok = await waitTerminalAlive(sm, 'S', { settleMs: 250, timeoutMs: 3000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.pid, 11);
  assert.ok(Date.now() - t0 >= 380, '换号后重新计 250 毫秒');
});

test('负责人 A④：配置文件一直被占用 → 退避重试约 1 秒后放弃，保留旧文件不截断，给人话原因', () => {
  const { writeJson } = require('../core/acp-profiles');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-wj2-'));
  const file = path.join(dir, 'settings.yaml');
  fs.writeFileSync(file, JSON.stringify({ old: true }, null, 2));
  const waits = [];
  const busy = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  assert.throws(() => writeJson(file, { new: true }, { rename: busy, sleep: ms => waits.push(ms) }),
    e => e.code === 'PROFILE_WRITE_BUSY' && /占用/.test(e.message) && /原文件未改动/.test(e.message));
  assert.ok(waits.reduce((a, b) => a + b, 0) >= 900, '累计等待约 1 秒');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { old: true }, '旧文件原样保留');
  assert.deepEqual(fs.readdirSync(dir), ['settings.yaml'], '不留临时文件');
  // 重试期间对方已写成同样内容：直接算成功
  let n = 0;
  writeJson(file, { same: 1 }, { sleep() {}, rename: () => { n += 1; fs.writeFileSync(file, JSON.stringify({ same: 1 }, null, 2)); throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } });
  assert.equal(n, 1);
});

test('m11 P2-1 / P2-3：DSH 改回终端标 serve-fallback（看着它的用户不被踢回主页）；旧实例迟到的回落事件不算', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.ok(src.includes("/^(?:codeagent|deepseek-acp)(?:-resume)?$/.test(String(old.kind || '')) ? 'serve-fallback' : 'restart'"));
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(smSrc, /ptyProcess\.on\('card-fallback', event => \{\s*\/\/[^\n]*\n\s*if \(this\.sessions\.get\(id\)\?\.pty !== ptyProcess\) return;/);
});

test('m11 P0-2：回落路径（冷启失败、连接未建立）同样按原历史恢复，标 serve-fallback，不关掉再新建', async () => {
  const { manager, created, suspended, closed } = realSm();
  const scope = '6'.repeat(24);
  manager.sessions.set('D3', { info: { id: 'D3', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员', runtimeBackend: 'acp', acpCapabilities: {}, acpSid: 'acp-3',
    meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardTerminal: true, cardFallback: true, cardScope: scope, status: 'starting',
    nativeRuntime: { connection: 'disconnected', state: 'failed' } }, pty: { pid: 1, kill() {} }, pendingTimers: [] });
  const resumed = [];
  const suspendReasons = [];
  const origSuspend = manager.suspendSession.bind(manager);
  manager.suspendSession = (id, o) => { suspendReasons.push(o.reason); return origSuspend(id, o); };
  const { sent, api } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return { id: 'D3' }; } });
  const r = await api.restartSession('D3', null, { relaunch: true, serveFallback: true, cardSwitch: true });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.deepEqual([closed, created], [[], []]);
  assert.deepEqual(suspended, ['D3']);
  assert.deepEqual(suspendReasons, ['serve-fallback']);
  assert.deepEqual([resumed[0].acpSid, resumed[0].cardScope, resumed[0].cardTerminal, resumed[0].cardFallback, resumed[0].groupChatMember], ['acp-3', scope, true, true, true]);
  assert.equal(sent.some(s => s.channel === 'session-closed'), false);
});

// ── Codex 复审（m12）对 a8f78da02 的三条 ─────────────────────────────────
function unboundCodeAgentMember(manager, id, extra = {}, launch = {}) {
  manager.sessions.set(id, { info: { id, kind: 'codeagent', cwd: 'C:/w', title: '成员C', runtimeBackend: 'acp', acpCapabilities: {}, codeagentRunMode: 'serve',
    meetingId: 'm1', groupChatMember: true, codeagentPoolAccount: 'pool-a', permissionMode: 'default', status: 'idle', ...extra },
    pty: { pid: 2, kill() {} }, pendingTimers: [],
    serveLaunchOpts: { cwd: 'C:/w', model: 'm1', permissionMode: 'default', codeagentRunMode: 'serve', codeagentPoolAccount: 'pool-a', meetingId: 'm1', ...launch } });
}

test('m12-1 / #189 同一会话并发两次重启：排队一个个做（不共用结果），各通知一次；等待方在整条队列跑完时才收到结果', async () => {
  const { manager, created } = realSm({ exitDelayMs: 40 });
  unboundCodeAgentMember(manager, 'C2');
  const { sent, api } = sessionIpc(manager);
  const first = api.restartSession('C2', null, { relaunch: true });
  await sleep(5);
  let waitedAt = 0;
  const waiter = manager.waitServeFallback('C2').then(ok => { waitedAt = Date.now(); return ok; });
  const second = api.restartSession('C2', null, { relaunch: true });
  const [a, b] = await Promise.all([first, second]);
  const doneAt = Date.now();
  assert.equal(created.length, 2, '两次各建一次（第二次轮到时现读会话再建）');
  assert.deepEqual([a.id, b.id], ['C2', 'C2']);
  assert.equal(await waiter, true, '等待方收到成功');
  assert.ok(waitedAt > 0 && waitedAt <= doneAt + 5, '整条队列跑完才收到');
  assert.equal(sent.filter(s => s.channel === 'session-created').length, 2, '每次真实创建通知一次');
  assert.equal(manager.serveFallbackPending('C2'), false);
  assert.equal(manager.rebuildPending('C2'), false);
});

test('m12-2 原地重建遇到登记库短暂占用（SQLITE_BUSY）按通用口径退避重试', async () => {
  const { manager, created } = realSm();
  unboundCodeAgentMember(manager, 'C4');
  const create = manager.createSession;
  let busy = 2;
  manager.createSession = (kind, opts) => {
    if (busy > 0) { busy -= 1; throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); }
    return create(kind, opts);
  };
  const { api } = sessionIpc(manager);
  const r = await api.restartSession('C4', null, { relaunch: true });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.equal(busy, 0, '前两次占用都重试了');
  assert.equal(created.length, 1);
});

test('m12-3 / #189 未绑定的群聊 CodeAgent 成员在详细配置里保存过改动（显式标记）再点「立即重启」→ 按新配置原地重建；没有标记仍走原来的重连', async () => {
  // 有「启动配置待生效」标记：不走重连，按当前配置原地重建，新会话不再带标记
  {
    const { manager, created, closed } = realSm();
    unboundCodeAgentMember(manager, 'C5', { permissionMode: 'bypassPermissions', fixedModel: 'm2', modelPinSource: 'user', currentModel: { id: 'm2' }, launchConfigPending: true });
    let reconnects = 0;
    manager.getNativeSession = () => ({ isCliProvider: false, reconnect: async () => { reconnects += 1; } });
    const { api } = sessionIpc(manager);
    const r = await api.restartSession('C5');
    assert.notEqual(r?.ok, false, JSON.stringify(r));
    assert.equal(reconnects, 0, '没有沿用旧参数重连');
    assert.deepEqual(closed, []);
    assert.equal(created.length, 1);
    assert.deepEqual([created[0].opts.id, created[0].opts.permissionMode, created[0].opts.model, created[0].opts.codeagentRunMode, created[0].opts.codeagentPoolAccount],
      ['C5', 'bypassPermissions', 'm2', 'serve', 'pool-a']);
    assert.equal('launchConfigPending' in created[0].opts, false, '标记不带进新会话（等于清掉）');
    assert.equal(manager.sessions.get('C5').info.launchConfigPending, undefined);
  }
  // 只换了模型（待生效）再点「立即重启」：按新模型重建，旧模型的钉选和线路不跟过来（398）
  {
    const { manager, created } = realSm();
    unboundCodeAgentMember(manager, 'C7', { fixedModel: 'm1', codeagentUserModel: 'm1', currentModel: { id: 'm1' }, codeagentModelProvider: 'old-line', pendingModel: { id: 'm2', at: 1 } },
      { fixedModel: 'm1', codeagentUserModel: 'm1', codeagentModelProvider: 'old-line' });
    manager.getNativeSession = () => ({ isCliProvider: false, reconnect: async () => { throw new Error('不该重连'); } });
    const { api } = sessionIpc(manager);
    const r = await api.restartSession('C7'); // 侧栏「重启」，不带原因：和详细配置里「立即重启」一样
    assert.notEqual(r?.ok, false, JSON.stringify(r));
    const opts = created[0].opts;
    assert.deepEqual([opts.model, opts.fixedModel, opts.codeagentUserModel, opts.codeagentModelProvider || '', opts.codeagentRunMode], ['m2', 'm2', 'm2', '', 'serve']);
    assert.equal(opts.pendingModel, undefined);
  }
  // 会话信息和启动快照不一样（例如快照拍得比默认模型早），但用户没保存过改动：仍是纯重连（复审 r4 P1-4）
  {
    const { manager, created } = realSm();
    unboundCodeAgentMember(manager, 'C6', { fixedModel: 'claude-default', currentModel: { id: 'claude-default' }, mcpProfile: 'none' });
    manager.sessions.get('C6').serveLaunchOpts = { cwd: 'C:/w', codeagentRunMode: 'serve', explicitCodeagentLite: true };
    let reconnects = 0;
    manager.getNativeSession = () => ({ isCliProvider: false, reconnect: async () => { reconnects += 1; } });
    const { api } = sessionIpc(manager);
    await api.restartSession('C6');
    assert.equal(reconnects, 1, '没保存过改动就重连');
    assert.equal(created.length, 0);
  }
});

// ── Antigravity 复审 r2 ────────────────────────────────────────────────
test('agy-r2 P1-2：改过配置的未绑定群聊 CodeAgent 发生 serve 回落 → 仍回落到终端（不被改道回 serve）', async () => {
  const { manager, created, closed } = realSm();
  unboundCodeAgentMember(manager, 'C7', { permissionMode: 'bypassPermissions' }, { permissionMode: 'default' });
  const { sent } = sessionIpc(manager);
  manager._beginServeFallback('C7', manager.sessions.get('C7').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'C7', reason: 'serve 起不来', phase: 'startup', hasThread: false, pendingPrompts: [] });
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.deepEqual(closed, []);
  assert.equal(created.length, 1);
  assert.equal(created[0].opts.codeagentRunMode, 'pty', '回落到终端');
  assert.equal(manager.serveFallbackPending('C7'), false);
});

test('agy-r2 P1-1：改配置 → 立即重启 → 原地重建用的是新配置（含把布尔项从开改回关）', async () => {
  const { manager, created } = realSm();
  unboundCodeAgentMember(manager, 'C8', { permissionMode: 'acceptEdits', effort: 'low', workspaceGuard: false, fixedModel: 'm9', currentModel: { id: 'm9' } },
    { permissionMode: 'default', effort: 'high', workspaceGuard: true, model: 'm1' });
  const { api } = sessionIpc(manager);
  await api.restartSession('C8', null, { relaunch: true });
  const o = created[0].opts;
  assert.deepEqual([o.permissionMode, o.effort, o.workspaceGuard, o.model, o.codeagentRunMode], ['acceptEdits', 'low', false, 'm9', 'serve']);
  // DSH 卡片回落改建同一口径
  const { unboundLaunchOpts } = require('../core/dsh-card-fallback');
  const d = unboundLaunchOpts({ permissionMode: 'default', workspaceGuard: false, cardScope: '7'.repeat(24) }, { permissionMode: 'bypassPermissions', workspaceGuard: true, cwd: 'C:/w' });
  assert.deepEqual([d.permissionMode, d.workspaceGuard, d.cwd, d.cardFallback], ['default', false, 'C:/w', true]);
});

test('#189 守护：普通（非会议）CodeAgent serve 回落不进重建队列，按原路径（已绑定且能力表齐全 → 休眠后按原历史恢复）', async () => {
  const { manager, created, closed, suspended } = realSm();
  manager.sessions.set('C9', { info: { id: 'C9', kind: 'codeagent', cwd: 'C:/w', title: '单会话', runtimeBackend: 'acp', acpCapabilities: { loadSession: true }, acpSid: 'acp-9',
    codeagentRunMode: 'serve', status: 'idle', nativeRuntime: { connection: 'connected', state: 'idle' } }, pty: { pid: 9, kill() {} }, pendingTimers: [],
    serveLaunchOpts: { cwd: 'C:/w', codeagentRunMode: 'serve' } });
  const resumed = [];
  const { sent } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return { id: 'C9' }; } });
  let queued = 0;
  const enqueue = manager.enqueueRebuild.bind(manager);
  manager.enqueueRebuild = (...args) => { queued += 1; return enqueue(...args); };
  manager._beginServeFallback('C9', manager.sessions.get('C9').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'C9', reason: '断线', phase: 'runtime', hasThread: true, pendingPrompts: [] });
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.equal(queued, 0, '普通会话不进队列');
  assert.deepEqual([closed, created], [[], []]);
  assert.deepEqual(suspended, ['C9']);
  assert.equal(resumed[0].acpSid, 'acp-9');
  assert.equal(manager.serveFallbackPending('C9'), false, '过渡态由回落处理收尾');
});

// ── Codex 复审（m12）对 bff927a6c 的三条 ───────────────────────────────
test('m12-r3-1 手动「立即重启」与自动 serve 回落并发：排队一个个做，回落轮到时现读会话、按终端再建，不谎报成功', async () => {
  const { manager, created } = realSm({ exitDelayMs: 40 });
  unboundCodeAgentMember(manager, 'C10', { permissionMode: 'bypassPermissions' }, { permissionMode: 'default' });
  const { sent, api } = sessionIpc(manager);
  const manual = api.restartSession('C10', null, { relaunch: true });
  await sleep(5);
  manager._beginServeFallback('C10', manager.sessions.get('C10').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'C10', reason: 'serve 起不来', phase: 'startup', hasThread: false, pendingPrompts: [] });
  const waiter = manager.waitServeFallback('C10');
  await manual;
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执', 5000);
  assert.deepEqual(created.map(c => c.opts.codeagentRunMode), ['serve', 'pty'], '先建完手动的，再按回落要的终端形态建');
  const notice = sent.find(s => s.channel === 'session-notice').payload;
  assert.equal(notice.level, 'info', '回落确实改成了终端才报成功');
  assert.equal(await waiter, true, '过渡态在回落建完后才结束');
  assert.equal(sent.filter(s => s.channel === 'session-created').length, 2, '两次真实重建各通知一次');
});

test('m12-r3-2 改了模型后立即重启：当前模型连同钉选字段整体覆盖快照，不被快照里旧的固定模型盖回', () => {
  const { overlayLaunchConfig } = require('../core/session-launch-config');
  const merged = overlayLaunchConfig({ model: 'm1', fixedModel: 'm1', codeagentUserModel: 'm1', modelPinSource: 'launch', cwd: 'C:/w' },
    { fixedModel: 'm2', modelPinSource: 'user', currentModel: { id: 'm2' } });
  assert.deepEqual([merged.model, merged.fixedModel, merged.codeagentUserModel, merged.modelPinSource, merged.cwd], ['m2', 'm2', undefined, 'user', 'C:/w']);
});

test('m12-r3-3 独立 CodeAgent 改成「编辑前确认」后自动 serve 回落 → 终端仍是「编辑前确认」', async () => {
  const { manager, created } = realSm();
  manager.sessions.set('C12', { info: { id: 'C12', kind: 'codeagent', cwd: 'C:/w', title: '单会话', runtimeBackend: 'acp', acpCapabilities: {}, codeagentRunMode: 'serve',
    permissionMode: 'default', status: 'idle' }, pty: { pid: 12, kill() {} }, pendingTimers: [],
    serveLaunchOpts: { cwd: 'C:/w', codeagentRunMode: 'serve', permissionMode: 'bypassPermissions', model: 'm1', fixedModel: 'm1' } });
  const { sent } = sessionIpc(manager);
  manager._beginServeFallback('C12', manager.sessions.get('C12').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'C12', reason: 'serve 起不来', phase: 'startup', hasThread: false, pendingPrompts: [] });
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.equal(created.length, 1);
  assert.deepEqual([created[0].opts.codeagentRunMode, created[0].opts.permissionMode], ['pty', 'default']);
});

test('复审 r4 P2-1：换模型时供应商路由字段一起换；详细配置里清空的项不回弹快照旧值', () => {
  const { overlayLaunchConfig } = require('../core/session-launch-config');
  const launch = { model: 'm1', fixedModel: 'm1', codeagentModelProvider: 'provA', codeagentModelProviderLabel: 'A', codeagentRouteModel: 'm1',
    effort: 'high', permissionMode: 'default', fastMode: false, cwd: 'C:/w' };
  const switched = overlayLaunchConfig(launch, { fixedModel: 'm2', modelPinSource: 'user', currentModel: { id: 'm2', provider: 'provB', providerLabel: 'B' } });
  assert.deepEqual([switched.model, switched.codeagentModelProvider, switched.codeagentModelProviderLabel, switched.codeagentRouteModel],
    ['m2', 'provB', 'B', undefined]);
  const cleared = overlayLaunchConfig(launch, { effort: undefined, permissionMode: '', fastMode: undefined });
  assert.deepEqual(['effort' in cleared, 'permissionMode' in cleared, 'fastMode' in cleared, cleared.cwd], [false, false, false, 'C:/w']);
  const untouched = overlayLaunchConfig(launch, {});
  assert.deepEqual([untouched.effort, untouched.permissionMode, untouched.fastMode], ['high', 'default', false], '没设置过的项沿用启动参数');
});

// ── 负责人 #175：并发矩阵 {手动立即重启、DSH 点后台} × {自动回落} × {第一次创建成功 / 失败} ──────────
function unboundDshMember(manager, id) {
  manager.sessions.set(id, { info: { id, kind: 'deepseek-acp', cwd: 'C:/w', title: '成员D', runtimeBackend: 'acp', acpCapabilities: {},
    meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: '8'.repeat(24), permissionMode: 'default', status: 'idle' },
    pty: { pid: 3, kill() {} }, pendingTimers: [],
    serveLaunchOpts: { cwd: 'C:/w', permissionMode: 'default', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card' } });
}
// 第一次创建按需失败（非占用类错误，不重试）；attempts 记每次真实创建尝试。
function failFirstCreate(manager, fail) {
  const create = manager.createSession;
  const attempts = [];
  manager.createSession = (kind, opts) => {
    attempts.push(opts);
    if (fail && attempts.length === 1) throw new Error('模拟：第一次创建失败');
    return create(kind, opts);
  };
  return attempts;
}
const shapeOf = opts => (opts.cardRunMode === 'card' ? (opts.cardTerminal === true ? 'card-terminal' : 'card') : opts.codeagentRunMode);

for (const trigger of ['manual', 'background']) {
  for (const firstFails of [false, true]) {
    const label = `${trigger === 'manual' ? '手动立即重启' : 'DSH 点后台'} × 自动回落 × 第一次创建${firstFails ? '失败' : '成功'}`;
    test(`#175 并发矩阵（DSH）：${label}`, async () => {
      const { manager, created } = realSm({ exitDelayMs: 40 });
      unboundDshMember(manager, 'M1');
      const attempts = failFirstCreate(manager, firstFails);
      const { sent, api } = sessionIpc(manager);
      if (trigger === 'background') manager.updateSessionMeta('M1', { cardTerminal: true });
      const first = api.restartSession('M1', null, { relaunch: true, cardSwitch: trigger === 'background' }).catch(error => ({ ok: false, message: error.message }));
      await sleep(5);
      manager.emit('card-run-fallback', { sessionId: 'M1', reason: '多次断线' });
      const waiter = manager.waitServeFallback('M1');
      const firstResult = await first;
      await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执', 8000);
      const notice = sent.find(s => s.channel === 'session-notice').payload;
      const createdCount = sent.filter(s => s.channel === 'session-created').length;
      const live = manager.sessions.get('M1');
      if (trigger === 'manual') {
        // 形态不同（卡片 / 卡片此刻在终端）：排队，各按自己的形态建；先建的失败了，排在后面的照常建。
        assert.deepEqual(attempts.map(shapeOf), ['card', 'card-terminal'], '两次真实创建，按先后各自的形态');
        assert.equal(created.length, firstFails ? 1 : 2);
        assert.equal(createdCount, created.length, '每次真实创建只通知一次');
        if (firstFails) assert.equal(firstResult?.ok === false || firstResult == null, true, '手动那次如实报失败');
        assert.equal(await waiter, true, '等待方拿到回落的最终结果：成功');
        assert.equal(notice.level, 'warning');
        assert.ok(live, '最后有活会话');
        assert.deepEqual([shapeOf(created.at(-1).opts), created.at(-1).opts.cardFallback, live.info.cardFallback], ['card-terminal', true, true]);
      } else {
        // 点「后台」先建终端；回落轮到时现读：已经是终端就不再建，只补记回落标记。
        // 点「后台」那次失败、旧对象已退：回落按自己入队时的信息照常建终端。
        assert.deepEqual(attempts.map(shapeOf), firstFails ? ['card-terminal', 'card-terminal'] : ['card-terminal'], '已是目标形态就不再建');
        assert.equal(created.length, 1);
        assert.equal(createdCount, 1, '每次真实创建只通知一次');
        assert.equal(await waiter, true, '等待方只拿最终结果');
        assert.equal(notice.level, 'warning');
        assert.deepEqual([shapeOf(created[0].opts), live.info.cardTerminal, live.info.cardFallback], ['card-terminal', true, true], '最终是终端且保留回落标记');
      }
      assert.equal(manager.serveFallbackPending('M1'), false, '过渡态已收尾');
      assert.equal(manager.rebuildPending('M1'), false, '队列已跑完');
      assert.equal(sent.some(s => s.channel === 'session-closed'), false);
    });
  }
}

test('#175 并发矩阵（CodeAgent）：手动立即重启 × 自动 serve 回落 × 第一次创建失败 → 排队的终端重建照常创建', async () => {
  const { manager, created } = realSm({ exitDelayMs: 40 });
  unboundCodeAgentMember(manager, 'C13');
  const attempts = failFirstCreate(manager, true);
  const { sent, api } = sessionIpc(manager);
  const manual = api.restartSession('C13', null, { relaunch: true }).catch(error => ({ ok: false, message: error.message }));
  await sleep(5);
  manager._beginServeFallback('C13', manager.sessions.get('C13').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'C13', reason: 'serve 起不来', phase: 'startup', hasThread: false, pendingPrompts: [] });
  const waiter = manager.waitServeFallback('C13');
  await manual;
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执', 5000);
  assert.deepEqual(attempts.map(o => o.codeagentRunMode), ['serve', 'pty']);
  assert.deepEqual(created.map(c => c.opts.codeagentRunMode), ['pty'], '先建的失败、旧对象已退，排队的终端重建拿自己的配置照常建');
  assert.equal(sent.filter(s => s.channel === 'session-created').length, 1);
  assert.equal(await waiter, true);
  assert.equal(sent.find(s => s.channel === 'session-notice').payload.level, 'info');
  assert.ok(manager.sessions.get('C13'));
  assert.equal(manager.serveFallbackPending('C13'), false);
});

// ── 负责人 #189：复审 r4 的四个探针场景 + 普通会话守护 ────────────────────────────
// 按原历史恢复的替身：等一会儿（模拟恢复耗时）再按恢复参数建会话，建出来的仍是已绑定的会话。
function resumeVia(manager, kind, delayMs = 80) {
  const resumed = [];
  return { resumed, resumeSession: async meta => {
    resumed.push(meta);
    await sleep(delayMs);
    return manager.createSession(kind, { ...meta, id: meta.hubId || meta.id });
  } };
}

test('#189 PROBE1：未绑定 DSH 成员「立即重启」途中点「后台」→ 不被吞：重启做完再按终端建，返回切换成功时确实在终端', async () => {
  const { manager, created } = realSm({ exitDelayMs: 40 });
  unboundDshMember(manager, 'P1');
  const { sent, api, handlers } = sessionIpc(manager);
  const restart = api.restartSession('P1', null, { relaunch: true });
  await sleep(5);
  const attach = await handlers['card-relay:terminal']({}, { sessionId: 'P1', action: 'attach' });
  await restart;
  assert.deepEqual(attach, { ok: true, switched: true });
  assert.deepEqual(created.map(c => shapeOf(c.opts)), ['card', 'card-terminal'], '重启按卡片建，点后台轮到时按终端再建');
  const live = manager.sessions.get('P1');
  assert.deepEqual([live.cardDriver, live.info.cardTerminal], [false, true], '最终确实在终端');
  assert.equal(sent.filter(s => s.channel === 'session-created').length, 2);
  assert.equal(manager.serveFallbackPending('P1'), false);
});

test('#189 PROBE2：非回落的原地重建后面排上非回落的重启 → 过渡态在两者都结束时收尾，不挂 3 分钟', async () => {
  const { manager, created } = realSm({ exitDelayMs: 40 });
  unboundDshMember(manager, 'P2');
  const { api } = sessionIpc(manager);
  const first = api.restartSession('P2', null, { relaunch: true });
  await sleep(5);
  manager.updateSessionMeta('P2', { acpSid: 'acp-2', cardTerminal: true });
  const waiter = manager.waitServeFallback('P2', { timeoutMs: 5000 });
  const second = api.restartSession('P2', null, { relaunch: true, cardSwitch: true });
  await Promise.all([first, second]);
  assert.equal(manager.serveFallbackPending('P2'), false, '两次都结束，过渡态已收尾');
  assert.equal(manager.rebuildPending('P2'), false);
  assert.equal(await waiter, true, '等待方很快拿到成功，不是 3 分钟超时');
  assert.deepEqual(created.map(c => shapeOf(c.opts)), ['card', 'card-terminal']);
  assert.ok(manager.sessions.get('P2'));
});

test('#189 PROBE3a：已绑定 CodeAgent 成员先自动 serve 回落、恢复途中来了手动重启 → 重启轮到时读到的已是终端，不倒退回 serve；等待方等两者都结束', async () => {
  const { manager } = realSm({ exitDelayMs: 20 });
  unboundCodeAgentMember(manager, 'P3', { acpSid: 'acp-3', nativeRuntime: { connection: 'connected', state: 'idle' } });
  const { resumed, resumeSession } = resumeVia(manager, 'codeagent');
  const { sent, api } = sessionIpc(manager, { resumeSession });
  manager._beginServeFallback('P3', manager.sessions.get('P3').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'P3', reason: '断线', phase: 'runtime', hasThread: true, pendingPrompts: [] });
  await untilTrue(() => resumed.length === 1, '回落开始恢复');
  let released = null;
  const waiter = manager.waitServeFallback('P3').then(ok => { released = { ok, pending: manager.rebuildPending('P3') }; return ok; });
  const manual = api.restartSession('P3', null, { relaunch: true });
  await manual;
  await waiter;
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.deepEqual(released, { ok: true, pending: false }, '等待方在队列跑完才放行');
  assert.deepEqual(resumed.map(m => m.codeagentRunMode), ['pty', 'pty'], '手动重启现读会话，按终端恢复');
  assert.equal(manager.sessions.get('P3').info.codeagentRunMode, 'pty');
  assert.equal(manager.sessions.get('P3').cardDriver, false, '最终确实是终端');
  assert.equal(sent.find(s => s.channel === 'session-notice').payload.level, 'info');
});

test('#189 PROBE3b：已绑定 DSH 成员先自动回落、恢复途中来了手动重启 → 回落连同终端稳定期做完才轮到重启，最终留在终端且保留回落标记', async () => {
  const { manager } = realSm({ exitDelayMs: 20 });
  const scope = '9'.repeat(24);
  manager.sessions.set('P4', { info: { id: 'P4', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员D', runtimeBackend: 'acp', acpCapabilities: {}, acpSid: 'acp-4',
    meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope, permissionMode: 'default', status: 'idle',
    nativeRuntime: { connection: 'connected', state: 'idle' } }, pty: { pid: 4, kill() {} }, pendingTimers: [], cardDriver: true });
  const { resumed, resumeSession } = resumeVia(manager, 'deepseek-acp');
  const { api } = sessionIpc(manager, { resumeSession });
  const results = [];
  manager.on('card-run-fallback-result', e => results.push(e));
  manager.emit('card-run-fallback', { sessionId: 'P4', reason: '多次断线' });
  await untilTrue(() => resumed.length === 1, '回落开始恢复');
  const manual = api.restartSession('P4', null, { relaunch: true });
  await manual;
  await untilTrue(() => results.length === 1, '回落结果', 8000);
  assert.deepEqual(results[0], { sessionId: 'P4', ok: true }, '回落成功，没在稳定期被排队的重启杀掉');
  assert.deepEqual(resumed.map(m => [m.cardTerminal, m.cardFallback]), [[true, true], [true, true]], '两次都按终端恢复');
  const live = manager.sessions.get('P4');
  assert.deepEqual([live.cardDriver, live.info.cardTerminal, live.info.cardFallback], [false, true, true]);
  assert.equal(manager.serveFallbackPending('P4'), false);
});

test('#189 守护：普通（非会议）会话重启不进队列，走原路径——未绑定 DSH 卡片关掉再新建；CodeAgent serve 没保存过配置走重连', async t => {
  // main（bf9fb7442）在重启前加了 assertLaunchConfigured：测试环境没配 DSH 模型来源会被它拦下。
  // 这条只测重启走哪条路（进不进重建队列），启动配置核对不在范围内，按「已配置」处理。
  t.mock.method(require('../core/company-api-config'), 'assertLaunchConfigured', () => {});
  {
    const { manager, created, closed } = realSm();
    manager.sessions.set('N1', { info: { id: 'N1', kind: 'deepseek-acp', cwd: 'C:/w', title: '单会话', runtimeBackend: 'acp', acpCapabilities: {},
      cardRunMode: 'card', cardScope: 'a'.repeat(24), status: 'idle', meetingId: null }, pty: { pid: 5, kill() {} }, pendingTimers: [], cardDriver: true,
      serveLaunchOpts: { cwd: 'C:/w', cardRunMode: 'card' } });
    let queued = 0;
    const enqueue = manager.enqueueRebuild.bind(manager);
    manager.enqueueRebuild = (...args) => { queued += 1; return enqueue(...args); };
    const { api } = sessionIpc(manager);
    await api.restartSession('N1', null, { relaunch: true });
    assert.equal(queued, 0, '不进重建队列');
    assert.deepEqual(closed, ['N1'], '与原路径一致：关掉再新建');
    assert.equal(created.length, 1);
  }
  {
    const { manager, created } = realSm();
    manager.sessions.set('N2', { info: { id: 'N2', kind: 'codeagent', cwd: 'C:/w', title: '单会话', runtimeBackend: 'acp', acpCapabilities: {}, codeagentRunMode: 'serve',
      fixedModel: 'claude-default', currentModel: { id: 'claude-default' }, status: 'idle', meetingId: null }, pty: { pid: 6, kill() {} }, pendingTimers: [], cardDriver: true,
      serveLaunchOpts: { cwd: 'C:/w', codeagentRunMode: 'serve', explicitCodeagentLite: true } });
    let reconnects = 0;
    manager.getNativeSession = () => ({ isCliProvider: false, reconnect: async () => { reconnects += 1; } });
    const { api } = sessionIpc(manager);
    await api.restartSession('N2');
    assert.equal(reconnects, 1, '与原路径一致：重连');
    assert.equal(created.length, 0);
  }
});

test('#189 成员详细配置「立即重启」（带新配置）对未绑定成员：按当前配置 + 新配置原地重建，不报「不支持按新配置重启」', async () => {
  const { manager, created, closed } = realSm();
  unboundCodeAgentMember(manager, 'C20', { fixedModel: 'm1', modelPinSource: 'user', currentModel: { id: 'm1' } }, { fixedModel: 'm1' });
  const { api } = sessionIpc(manager);
  const r = await api.restartSession('C20', { permissionMode: 'acceptEdits', model: 'm3' }, { relaunch: true, reason: 'member-detail' });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.deepEqual(closed, []);
  assert.equal(created.length, 1);
  const o = created[0].opts;
  assert.deepEqual([o.id, o.permissionMode, o.model, o.fixedModel, o.codeagentRunMode, o.groupChatMember], ['C20', 'acceptEdits', 'm3', undefined, 'serve', true]);
});

// ── 负责人 #213：m12 复审 ef189150f 的两个 P1 + 标记落盘 ─────────────────────────
test('#213 P1①：点「后台」先建出的终端还在启动、随后失败 → 排在后面的回落要等终端真正起来，失败就如实报失败', async () => {
  const { manager } = realSm({ exitDelayMs: 20 });
  unboundDshMember(manager, 'Q1');
  const create = manager.createSession;
  manager.createSession = (kind, opts) => {
    const out = create(kind, opts);
    const entry = manager.sessions.get(opts.id);
    if (opts.cardTerminal === true) {
      entry.pty.runtime = { state: 'starting' };
      setTimeout(() => { entry.pty.runtime = { state: 'failed', reason: '终端驱动启动失败' }; }, 70);
    }
    return out;
  };
  const { sent, api } = sessionIpc(manager);
  const results = [];
  manager.on('card-run-fallback-result', e => results.push(e));
  manager.updateSessionMeta('Q1', { cardTerminal: true });
  const background = api.restartSession('Q1', null, { relaunch: true, cardSwitch: true });
  await sleep(5);
  manager.emit('card-run-fallback', { sessionId: 'Q1', reason: '多次断线' });
  const waiter = manager.waitServeFallback('Q1');
  await background;
  await untilTrue(() => results.length === 1, '回落结果', 8000);
  assert.equal(results[0].ok, false, '没有在终端还在启动时就报成功');
  assert.match(results[0].message, /启动失败/);
  assert.equal(await waiter, false, '等待方拿到失败，群消息按未发出结算');
  assert.equal(sent.find(s => s.channel === 'session-notice').payload.level, 'error');
});

test('#213 P1② / #227：回落失败时即使原会话还在，等待方也拿 false；手动重启失败同样拿 false（只认最后一个操作成功且会话活着）', async () => {
  const bound = () => {
    const { manager } = realSm();
    manager.sessions.set('Q2', { info: { id: 'Q2', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员D', runtimeBackend: 'acp', acpCapabilities: {}, acpSid: 'acp-q2',
      meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: '5'.repeat(24), status: 'idle',
      nativeRuntime: { connection: 'connected', state: 'idle' } }, pty: { pid: 8, kill() {} }, pendingTimers: [], cardDriver: true });
    // 停不掉旧进程（例如登记库忙）：操作失败，原会话原样还在
    manager.suspendSession = () => ({ ok: false, error: 'busy', message: '登记库忙' });
    return manager;
  };
  {
    const manager = bound();
    const { api } = sessionIpc(manager, { resumeSession: () => null });
    const results = [];
    manager.on('card-run-fallback-result', e => results.push(e));
    manager.emit('card-run-fallback', { sessionId: 'Q2', reason: '多次断线' });
    const waiter = manager.waitServeFallback('Q2');
    await untilTrue(() => results.length === 1, '回落结果');
    assert.equal(results[0].ok, false);
    assert.ok(manager.sessions.get('Q2'), '原会话还在');
    assert.equal(await waiter, false, '回落失败 → 等待方 false');
    void api;
  }
  {
    const manager = bound();
    const { api } = sessionIpc(manager, { resumeSession: () => null });
    const manual = api.restartSession('Q2', null, { relaunch: true });
    const waiter = manager.waitServeFallback('Q2');
    const r = await manual;
    assert.equal(r.ok, false);
    assert.equal(await waiter, false, '手动重启失败 → 等待方 false，群消息按未发出结算、给重发');
    assert.match(manager.lastRebuildOutcome('Q2').reason, /登记库忙/, '原因可查');
  }
});

test('#213 端到端：详细配置保存改动（写会话记录 + 标记）→ 落盘与恢复参数带标记 → 「立即重启」按新配置原地重建 → 标记清掉', async () => {
  const store = require('../core/session-store');
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const { manager, created } = realSm();
  const id = 'Q3-' + Date.now();
  unboundCodeAgentMember(manager, id);
  const { api } = sessionIpc(manager);
  // 详细配置保存（meeting-member:update-spec 对活会话做的事）：会话记录写改动 + 启动配置待生效
  manager.updateSessionMeta(id, { permissionMode: 'acceptEdits', workspaceGuard: true, launchConfigPending: true });
  const before = manager._toPublic(manager.sessions.get(id).info);
  assert.equal(before.launchConfigPending, true);
  store.saveSessionFile(id, before);
  store.flushAll?.();
  assert.equal(store.loadSessionFile(id).launchConfigPending, true, '落盘带标记');
  assert.equal(buildSessionResumeMeta(store.loadSessionFile(id)).launchConfigPending, true, '恢复参数带标记');
  // 「立即重启」（关系型重启：不带覆盖参数）
  const r = await api.restartSession(id, null, { relaunch: true, reason: 'member-detail' });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.equal(created.length, 1, '原地重建');
  assert.deepEqual([created[0].opts.id, created[0].opts.permissionMode, created[0].opts.workspaceGuard, created[0].opts.codeagentRunMode], [id, 'acceptEdits', true, 'serve']);
  assert.equal('launchConfigPending' in created[0].opts, false);
  const after = manager._toPublic(manager.sessions.get(id).info);
  assert.equal(after.launchConfigPending, undefined, '新会话不带标记');
  store.saveSessionFile(id, after);
  store.flushAll?.();
  assert.equal(store.loadSessionFile(id).launchConfigPending, undefined, '落盘标记已清');
  // 已绑定成员按原历史恢复：恢复参数不再带标记（恢复本身就用当前配置）
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.ok(src.includes('delete resumeMeta.launchConfigPending;'));
});

// ── 负责人 #227：两路复审 7934aad3f 剩下的三处 ───────────────────────────────
function boundMember(manager, id, kind = 'deepseek-acp', extra = {}) {
  const base = kind === 'codeagent'
    ? { codeagentRunMode: 'serve', codeagentPoolAccount: 'pool-a' }
    : { cardRunMode: 'card', cardScope: '6'.repeat(24) };
  manager.sessions.set(id, { info: { id, kind, cwd: 'C:/w', title: '成员', runtimeBackend: 'acp', acpCapabilities: {}, acpSid: 'acp-' + id,
    meetingId: 'm1', groupChatMember: true, permissionMode: 'default', status: 'idle', nativeRuntime: { connection: 'connected', state: 'idle' }, ...base, ...extra },
    pty: { pid: 11, kill() {} }, pendingTimers: [], cardDriver: true });
}

test('#227-1：回落失败后面排着一个也失败的手动重启（原会话对象一直在）→ 等待方拿 false，不发进坏会话', async () => {
  const { manager } = realSm();
  boundMember(manager, 'R1', 'codeagent', { nativeRuntime: { connection: 'disconnected', state: 'failed' } });
  manager.suspendSession = () => ({ ok: false, error: 'busy', message: '登记库忙' });
  const { sent, api } = sessionIpc(manager, { resumeSession: () => null });
  manager._beginServeFallback('R1', manager.sessions.get('R1').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'R1', reason: '断线', phase: 'runtime', hasThread: true, pendingPrompts: [] });
  const manual = api.restartSession('R1', null, { relaunch: true });
  const waiter = manager.waitServeFallback('R1');
  const r = await manual;
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.equal(r.ok, false);
  assert.ok(manager.sessions.get('R1'), '原会话对象一直在');
  assert.equal(await waiter, false, '最后一个操作失败 → false');
  assert.equal(manager.lastRebuildOutcome('R1').ok, false);
});

test('#227-1：最后一个操作成功但会话没有活着（建出来就在休眠途中）→ 等待方拿 false', async () => {
  const { manager } = realSm();
  boundMember(manager, 'R2');
  const queued = manager.enqueueRebuild('R2', async () => {
    manager.sessions.get('R2').suspendRequestedAt = Date.now();
    return { ok: true, id: 'R2' };
  });
  const waiter = manager.waitServeFallback('R2');
  await queued;
  assert.equal(await waiter, false);
});

test('#227-2：自动回落排在别的操作后面时用户关闭会话 → 回落轮到时不做（不复活），结果写「成员已被关闭」', async () => {
  const { manager, created } = realSm();
  unboundDshMember(manager, 'R3');
  const { handlers } = sessionIpc(manager);
  const results = [];
  manager.on('card-run-fallback-result', e => results.push(e));
  let release;
  const blocker = manager.enqueueRebuild('R3', () => new Promise(r => { release = r; }));
  await untilTrue(() => typeof release === 'function', '前面的操作已开始');
  manager.emit('card-run-fallback', { sessionId: 'R3', reason: '多次断线' });
  await handlers['close-session']({}, 'R3');
  await untilTrue(() => !manager.sessions.has('R3'), '会话已关');
  release({ ok: true });
  await blocker;
  await untilTrue(() => results.length === 1, '回落结果');
  assert.deepEqual(results[0], { sessionId: 'R3', ok: false, message: '成员已被关闭' });
  assert.equal(created.length, 0, '没有把会话又建回来');
  assert.equal(manager.sessions.has('R3'), false);
  assert.equal(manager.serveFallbackPending('R3'), false);
});

test('#227-2：用户休眠会话后排着的自动回落不把它拉起来，结果写「成员已休眠」；用户再恢复后新的操作照常做', async () => {
  const { manager, created } = realSm();
  boundMember(manager, 'R4');
  const resumed = [];
  const { handlers } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return manager.createSession('deepseek-acp', { ...meta, id: 'R4' }); } });
  const results = [];
  manager.on('card-run-fallback-result', e => results.push(e));
  let release;
  const blocker = manager.enqueueRebuild('R4', () => new Promise(r => { release = r; }));
  await untilTrue(() => typeof release === 'function', '前面的操作已开始');
  manager.emit('card-run-fallback', { sessionId: 'R4', reason: '多次断线' });
  const suspended = await handlers['suspend-session']({}, 'R4');
  assert.equal(suspended.ok, true, JSON.stringify(suspended));
  await untilTrue(() => !manager.sessions.has('R4'), '会话已休眠');
  release({ ok: true });
  await blocker;
  await untilTrue(() => results.length === 1, '回落结果');
  assert.deepEqual(results[0], { sessionId: 'R4', ok: false, message: '成员已休眠' });
  assert.deepEqual([resumed.length, created.length], [0, 0], '没有恢复、没有新建');
  // 用户自己恢复（重新建会话）后，新入队的操作照常做
  manager.createSession('deepseek-acp', { id: 'R4', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', acpSid: 'acp-R4' });
  const after = await manager.enqueueRebuild('R4', async () => ({ ok: true, id: 'R4' }));
  assert.deepEqual(after, { ok: true, id: 'R4' });
});

test('#227-3：已绑定成员带「启动配置待生效」重启 → 先清记录并落盘，恢复时从磁盘合并也带不回来；新会话不带标记', async () => {
  const store = require('../core/session-store');
  const { manager } = realSm();
  const id = 'R5-' + Date.now();
  boundMember(manager, id, 'codeagent', { launchConfigPending: true });
  store.saveSessionFile(id, manager._toPublic(manager.sessions.get(id).info));
  store.flushAll?.();
  assert.equal(store.loadSessionFile(id).launchConfigPending, true, '前提：磁盘上有标记');
  // 恢复替身按 resume-session-handlers 的口径：先从磁盘读记录合并进恢复参数，再建会话
  const resumeSession = meta => {
    const saved = store.loadSessionFile(meta.hubId || id);
    const merged = saved ? { ...meta, ...saved, hubId: meta.hubId || id } : meta;
    return manager.createSession('codeagent', { ...merged, id });
  };
  const { api } = sessionIpc(manager, { resumeSession });
  const r = await api.restartSession(id, null, { relaunch: true });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.equal(store.loadSessionFile(id).launchConfigPending, undefined, '磁盘上的标记已清');
  assert.equal(manager.sessions.get(id).info.launchConfigPending, undefined, '新会话不带标记');
});

// ── 负责人 #246：B/C 线最后一个增量 ───────────────────────────────────────────
test('#246-1 驱动：自动重连途中会话被关闭（kill），随后重连失败 → 不再发回落', async () => {
  const { session } = dshCardWorld();
  await session.start();
  const fallbacks = [];
  session.on('card-fallback', e => fallbacks.push(e));
  // 关闭成功之后、旧驱动释放之前（释放是异步的：正在关、还没关完），这次重连失败
  session.client.release = () => new Promise(r => setTimeout(r, 50));
  session.reconnect = async () => {
    session.runtime = { ...session.runtime, connection: 'disconnected' };
    session.kill();
    throw new Error('重连失败');
  };
  await session.recover(session.client, new Error('断线'));
  assert.equal(session.killing && !session.closed, true, '前提：正在关、还没关完');
  assert.deepEqual(fallbacks, [], '已在关闭的驱动不发回落');
  await sleep(60);
});

test('#246-1 管理器：用户关闭成功后、旧驱动释放前才到的 DSH 回落 → 不新建会话，回落与等待方都拿失败，原因「成员已被关闭」', async () => {
  const { manager, created } = realSm({ exitDelayMs: 60 });
  boundMember(manager, 'S1');
  const resumed = [];
  const { handlers } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return manager.createSession('deepseek-acp', { ...meta, id: 'S1' }); } });
  const results = [];
  manager.on('card-run-fallback-result', e => results.push(e));
  const closed = await handlers['close-session']({}, 'S1');
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.ok(manager.sessions.has('S1'), '前提：旧驱动还没释放（会话对象还在）');
  manager.emit('card-run-fallback', { sessionId: 'S1', reason: '重连失败' });
  const waiter = manager.waitServeFallback('S1');
  await untilTrue(() => results.length === 1, '回落结果');
  assert.deepEqual(results[0], { sessionId: 'S1', ok: false, message: '成员已被关闭' });
  assert.equal(await waiter, false);
  await sleep(80);
  assert.deepEqual([created.length, resumed.length], [0, 0], '没有新建或恢复会话');
  assert.equal(manager.sessions.has('S1'), false);
  // 用户自己重新打开（createSession）后清掉墓碑，之后的回落照常
  manager.createSession('deepseek-acp', { id: 'S1', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', acpSid: 'acp-S1' });
  assert.deepEqual(await manager.enqueueRebuild('S1', async () => ({ ok: true, id: 'S1' })), { ok: true, id: 'S1' });
});

test('#246-2：重启被拒绝（旧会话停不下来）时不清「启动配置待生效」，活会话和磁盘上都还在', async () => {
  const store = require('../core/session-store');
  const { manager } = realSm();
  const id = 'S2-' + Date.now();
  boundMember(manager, id, 'codeagent', { launchConfigPending: true });
  store.saveSessionFile(id, manager._toPublic(manager.sessions.get(id).info));
  store.flushAll?.();
  manager.suspendSession = () => ({ ok: false, error: 'busy', message: '这一轮还没跑完' });
  const { api } = sessionIpc(manager, { resumeSession: () => null });
  const r = await api.restartSession(id, null, { relaunch: true });
  assert.equal(r.ok, false);
  assert.equal(manager.sessions.get(id).info.launchConfigPending, true, '活会话上的标记还在');
  assert.equal(store.loadSessionFile(id).launchConfigPending, true, '磁盘上的标记还在');
});

// ── 负责人 #265：B/C 线最后一个增量（三处小修 + 发版开关）────────────────────────
test('#265-1：旧 CodeAgent 驱动已退出、正在等落盘时用户关闭成功 → 同样撤销并留墓碑，迟到的回落不新建会话、等待方拿 false', async () => {
  const { manager, created } = realSm();
  boundMember(manager, 'T1', 'codeagent');
  const entry = manager.sessions.get('T1');
  entry.confirmedExit = { exitCode: 1 };
  // 落盘要一会儿：这段时间里会话对象还在
  manager._handlePtyExit = () => new Promise(r => setTimeout(() => { manager.sessions.delete('T1'); r(); }, 60));
  const { sent, handlers, api } = sessionIpc(manager, { resumeSession: meta => manager.createSession('codeagent', { ...meta, id: 'T1' }) });
  const closing = handlers['close-session']({}, 'T1');
  // 迟到的回落排在一次失败的手动重启后面
  manager.suspendSession = () => ({ ok: false, error: 'busy', message: '登记库忙' });
  const manual = api.restartSession('T1', null, { relaunch: true });
  manager._beginServeFallback('T1', entry.info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'T1', reason: '断线', phase: 'runtime', hasThread: true, pendingPrompts: [] });
  const waiter = manager.waitServeFallback('T1');
  assert.equal((await closing).ok, true);
  await manual;
  await untilTrue(() => !manager.rebuildPending('T1'), '队列跑完');
  await sleep(20);
  assert.equal(sent.some(s => s.channel === 'session-notice' && s.payload?.level === 'error'), false, '回落被撤掉：不弹阻塞报错（#402 P0-2）');
  assert.equal(created.length, 0, '同一 ID 没有建出会话');
  assert.equal(await waiter, false);
  assert.equal(manager.lastRebuildOutcome('T1').reason, '成员已被关闭');
});

test('#265-2：结束驱动时抛错导致关闭 / 休眠被拒 → 不留取消标记和墓碑，之后的回落照常做', async () => {
  const { manager } = realSm();
  boundMember(manager, 'T2');
  manager._terminateWithTreeSweep = () => { throw new Error('结束进程失败'); };
  const { handlers } = sessionIpc(manager);
  const r = await handlers['suspend-session']({}, 'T2');
  assert.equal(r.ok, false, '休眠被拒');
  assert.deepEqual(await manager.enqueueRebuild('T2', async () => ({ ok: true, id: 'T2' })), { ok: true, id: 'T2' }, '没有墓碑，照常做');
  const { SessionManager } = require('../core/session-manager');
  assert.throws(() => SessionManager.prototype.closeSession.call(manager, 'T2'), /结束进程失败/, '真实的关闭：结束进程抛错');
  assert.deepEqual(await manager.enqueueRebuild('T2', async () => ({ ok: true, id: 'T2' })), { ok: true, id: 'T2' }, '关闭没成也不留墓碑');
});

test('#265-3：休眠已受理后清「启动配置待生效」碰上登记库忙 → 只记诊断，恢复照常走完，标记留到下次再清', async () => {
  const store = require('../core/session-store');
  const { manager } = realSm();
  const id = 'T3-' + Date.now();
  boundMember(manager, id, 'codeagent', { launchConfigPending: true });
  const resumed = [];
  const { api } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return manager.createSession('codeagent', { ...meta, id }); } });
  const update = manager.updateSessionMeta;
  manager.updateSessionMeta = (sid, fields) => {
    if ('launchConfigPending' in fields) throw Object.assign(new Error('database is locked'), { errcode: 5 });
    return update(sid, fields);
  };
  const save = store.saveSessionFile;
  store.saveSessionFile = () => { throw Object.assign(new Error('database is locked'), { errcode: 5 }); };
  try {
    const r = await api.restartSession(id, null, { relaunch: true });
    assert.notEqual(r?.ok, false, JSON.stringify(r));
    assert.equal(resumed.length, 1, '恢复照常走完，会话没停在休眠');
    assert.ok(manager.sessions.get(id));
  } finally { store.saveSessionFile = save; }
});

test('#265-4 开关关：群聊 DSH、Claude 成员与改动前一样走终端——不走卡片、不走结构化、不注入卡片偏好；重启走原路径', () => {
  const OFF = { ...PROXY, groupChatCardMembers: { dsh: false, claude: false }, cardRunModes: { claude: 'card', 'deepseek-acp': 'card' } };
  const member = { meetingId: 'm1', groupChatMember: true };
  // DSH：新成员与改动前（meetingId 一律排除）一致
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { ...member, cardRunMode: 'card' }, OFF), false);
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { ...member, cardRunMode: 'card' }, OFF), false);
  // 开关开时建过的卡片成员（有卡片记录）：记录保留、按终端跑（#297，开→关→开不丢原目录）
  const recorded = { ...member, cardRunMode: 'card', acpSid: 'a', cardScope: 'a'.repeat(24) };
  assert.equal(cardRunMode.isCardSession('deepseek-acp', recorded, OFF), true);
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', recorded, OFF), false, '不走卡片驱动');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', member, OFF), null, '不注入卡片偏好，启动参数不变');
  // Claude：结构化准入按改动前一律排除群聊
  const registry = require('../core/channel/registry');
  assert.equal(registry.structuredEligibility('claude', member, { switches: { claude: true }, config: OFF, cooldown: () => ({ cooling: false }) }).reason, 'collab');
  // 显式 false 为关；CodeAgent 不受开关影响（没写 / 写了别的值按出厂默认，见 unit-groupchat-default-on-*.test.js）
  assert.deepEqual(cardRunMode.normalizeGroupChatSwitches({ dsh: false, claude: false }), { dsh: false, claude: false });
  assert.deepEqual(cardRunMode.normalizeGroupChatSwitches({ dsh: true, claude: true }), { dsh: true, claude: true });
  assert.equal(cardRunMode.groupChatMembersEnabled('codeagent', {}), true);
  assert.equal(cardRunMode.groupChatMembersEnabled('deepseek-acp-resume', { groupChatCardMembers: { dsh: true } }), true);
  assert.equal(hubConfig.getConfig().groupChatCardMembers.dsh, true, '本文件基准两家都开');
});

test('#265-4 开关关：群聊 DSH 终端成员重启不进队列、按改动前的路径；群聊 CodeAgent 成员不受开关影响仍进队列', async t => {
  // main（bf9fb7442）在重启前加了 assertLaunchConfigured：测试环境没配 DSH 模型来源会被它拦下。
  // 这条只测重启走哪条路（进不进重建队列），启动配置核对不在范围内，按「已配置」处理。
  t.mock.method(require('../core/company-api-config'), 'assertLaunchConfigured', () => {});
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime: { groupChatCardMembers: { dsh: false, claude: false } } }));
  hubConfig.clearConfigCache();
  try {
    const { manager, created, closed } = realSm();
    manager.sessions.set('T4', { info: { id: 'T4', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员D', meetingId: 'm1', groupChatMember: true, status: 'idle' },
      pty: { pid: 4, kill() {} }, pendingTimers: [], cardDriver: false });
    unboundCodeAgentMember(manager, 'T5');
    let queued = [];
    const enqueue = manager.enqueueRebuild.bind(manager);
    manager.enqueueRebuild = (id, ...rest) => { queued.push(id); return enqueue(id, ...rest); };
    const { api } = sessionIpc(manager);
    await api.restartSession('T4', null, { relaunch: true });
    assert.deepEqual(closed, ['T4'], '与改动前一致：关掉再新建');
    assert.equal(created.at(-1).opts.id, 'T4');
    assert.equal('cardRunMode' in created.at(-1).opts, false);
    await api.restartSession('T5', null, { relaunch: true });
    assert.deepEqual(queued, ['T5'], 'CodeAgent 群成员仍进队列');
  } finally {
    fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify(BASE_CONFIG));
    hubConfig.clearConfigCache();
  }
});

// ── 负责人 #281：开关边界两处 ───────────────────────────────────────────────
test('#281-1：开关开时建过的结构化群成员，开关翻回关后恢复 → 按终端恢复（主通道记录不改）；开关开时仍回结构化', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const restore = { meetingId: 'm1', groupChatMember: true, channelPrimary: 'structured', resumeCCSessionId: 'cc-1' };
  withConfig({ runtime: { structuredPrimaryByKind: { claude: true }, groupChatCardMembers: { dsh: false, claude: false } } }, () => {
    const plan = sm._channelPlan('claude-resume', restore, false);
    assert.deepEqual([plan.primary, plan.runtime, plan.reason], ['structured', 'pty', 'switch-off'], '开关关：这次走终端');
    assert.deepEqual([sm._channelPlan('claude-resume', { channelPrimary: 'structured', resumeCCSessionId: 'cc-2' }, false).runtime], ['structured'], '普通会话不受群聊开关影响');
  });
  withConfig({ runtime: { structuredPrimaryByKind: { claude: true }, groupChatCardMembers: { claude: true } } }, () => {
    assert.equal(sm._channelPlan('claude-resume', restore, false).runtime, 'structured', '开关开：回结构化');
  });
});

test('#281-2：群聊 Codex 等其余种类的成员重启走改动前的路径、不进重建队列；CodeAgent 和开关开时的 DSH 仍进', async () => {
  const { manager } = realSm();
  manager.sessions.set('U1', { info: { id: 'U1', kind: 'codex', cwd: 'C:/w', title: '成员X', meetingId: 'm1', groupChatMember: true, status: 'idle' },
    pty: { pid: 21, kill() {} }, pendingTimers: [] });
  unboundCodeAgentMember(manager, 'U2');
  unboundDshMember(manager, 'U3');
  const queued = [];
  const enqueue = manager.enqueueRebuild.bind(manager);
  manager.enqueueRebuild = (id, ...rest) => { queued.push(id); return enqueue(id, ...rest); };
  const reconnects = [];
  manager.getNativeSession = id => (id === 'U1' ? { isCliProvider: false, reconnect: async () => { reconnects.push(id); } } : null);
  const { api } = sessionIpc(manager);
  await api.restartSession('U1');
  assert.deepEqual(reconnects, ['U1'], 'Codex 按改动前的路径重连');
  await api.restartSession('U2', null, { relaunch: true });
  await api.restartSession('U3', null, { relaunch: true });
  assert.deepEqual(queued, ['U2', 'U3'], '只有 CodeAgent 与开关开着的 DSH 进队列，Codex 不进');
});

// ── 负责人 #297：DSH 开→关→开不丢卡片目录与历史 ───────────────────────────────
test('#297：DSH 群聊卡片成员开关开→关→开：关时卡片记录保留、按终端跑在原卡片目录；落盘不清；翻回开时回到卡片、仍是原 cardScope、原历史可续', () => {
  const store = require('../core/session-store');
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const scope = 'e'.repeat(24);
  const ON = { ...PROXY, cardRunModes: { 'deepseek-acp': 'card' } };
  const OFF = { ...ON, groupChatCardMembers: { dsh: false, claude: false } };
  // 开关开时建的卡片成员的恢复参数（已绑定原生会话）
  const resumeOpts = { meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardScope: scope, acpSid: 'acp-h', resumeCCSessionId: 'acp-h' };
  // 关：仍算卡片会话（终端沿用 card-<scope> 家目录、同一个原生会话），但不用卡片驱动
  assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', resumeOpts, OFF), true, '卡片记录保留 → 终端用原卡片目录');
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', resumeOpts, OFF), false, '按终端跑');
  assert.equal(cardRunMode.groupChatCardGated('deepseek-acp-resume', resumeOpts, OFF), true);
  // 关时建出来的会话信息（createSession 口径）→ 对外 / 自动保存 → 落盘：卡片记录与目录都在，界面按终端显示
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const info = { id: 'H1', kind: 'deepseek-acp', cwd: 'C:/w', meetingId: 'm1', groupChatMember: true, acpSid: 'acp-h',
    cardRunMode: 'card', cardTerminal: false, cardScope: scope, cardGated: true };
  const pub = sm._toPublic(info);
  assert.deepEqual([pub.cardRunMode, pub.cardScope, pub.cardTerminal], ['card', scope, true]);
  const id = 'H1-' + Date.now();
  store.saveSessionFile(id, { ...pub, id });
  store.flushAll?.();
  const saved = store.loadSessionFile(id);
  assert.deepEqual([saved.cardRunMode, saved.cardScope], ['card', scope], '落盘不清卡片记录');
  // 翻回开：按落盘记录恢复 → 回到卡片驱动、同一个 cardScope、同一个原生会话（原历史可续）
  const meta = buildSessionResumeMeta({ ...saved, kind: 'deepseek-acp', acpSid: 'acp-h' });
  assert.deepEqual([meta.cardRunMode, meta.cardScope, meta.cardTerminal], ['card', scope, false]);
  const back = { ...meta, acpSid: 'acp-h', resumeCCSessionId: 'acp-h' };
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', back, ON), true, '回到卡片');
  assert.equal(cardRunMode.groupChatCardGated('deepseek-acp-resume', back, ON), false);
  // 关时建的新成员（没有卡片记录）仍与改动前一样：不走卡片、不注入
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { meetingId: 'm1', groupChatMember: true, cardRunMode: 'card' }, OFF), false);
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm1', groupChatMember: true }, OFF), null);
  // 建会话时按 cardGated 标记；接力不把它切回卡片
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.ok(smSrc.includes("cardRunMode.groupChatCardGated(kind, opts, dshLaunchConfig()) ? { cardGated: true }"));
});

test('#297：开关关着的群聊卡片成员点「后台」不再重启（本来就在终端）', async () => {
  const { CardRelay } = require('../core/card-relay');
  let restarts = 0;
  const raw = { info: { id: 'H2', cardRunMode: 'card', cardTerminal: false, cardGated: true, status: 'idle' } };
  const relay = new CardRelay({ sessions: { getRaw: () => raw, updateMeta: () => {} }, restart: async () => { restarts += 1; return { ok: true }; } });
  assert.deepEqual(await relay.attach('H2'), { ok: true, reused: true });
  assert.equal(restarts, 0);
});

// ── 负责人 #387：API 模式（只有部门 key）——点名 API 源的群成员原地改建后网关三字段保留 ─────────────
for (const [label, gatewayId, expected] of [['默认源（老会话没有源 id）', undefined, 'default'], ['点名源', 'dept_a', 'dept_a']]) {
  test(`#387 ${label}：未绑定的 Claude 群成员、在终端的 DSH 群成员原地改建后 companyRoute / companyUpstream / companyGatewayId 保留`, async () => {
    const gw = { companyRoute: 'proxy', companyUpstream: 'gateway', ...(gatewayId ? { companyGatewayId: gatewayId } : {}) };
    const { manager, created } = realSm();
    manager.sessions.set('G1', { info: { id: 'G1', kind: 'claude', cwd: 'C:/w', title: '成员', meetingId: 'm1', groupChatMember: true, launchConfigPending: true, status: 'idle', ...gw },
      pty: { pid: 31, kill() {} }, pendingTimers: [], cardDriver: false });
    manager.sessions.set('G2', { info: { id: 'G2', kind: 'deepseek-acp', cwd: 'C:/w', title: '成员D', meetingId: 'm1', groupChatMember: true, cardRunMode: 'card', cardTerminal: true,
      cardScope: 'f'.repeat(24), launchConfigPending: true, status: 'idle', ...gw }, pty: { pid: 32, kill() {} }, pendingTimers: [], cardDriver: false });
    const { api } = sessionIpc(manager);
    await api.restartSession('G1', null, { relaunch: true });
    await api.restartSession('G2', null, { relaunch: true });
    const pick = o => [o.companyRoute, o.companyUpstream, o.companyGatewayId];
    assert.deepEqual(created.map(c => [c.opts.id, ...pick(c.opts)]), [['G1', 'proxy', 'gateway', expected], ['G2', 'proxy', 'gateway', expected]]);
    // DSH 卡片自动回落（没有启动记录的旧会话）同一口径
    const { unboundLaunchOpts } = require('../core/dsh-card-fallback');
    assert.deepEqual(pick(unboundLaunchOpts({ cardScope: 'f'.repeat(24), cwd: 'C:/w', ...gw }, null)), ['proxy', 'gateway', expected]);
    // 不是网关线路的会话不加这三个字段
    const plain = unboundLaunchOpts({ cardScope: 'f'.repeat(24), cwd: 'C:/w', companyRoute: 'proxy' }, null);
    assert.equal('companyUpstream' in plain || 'companyGatewayId' in plain, false);
  });
}

// ── 负责人 #402：m15 全新审查（与 DSH 方向无关的各条）────────────────────────────
test('#402 P0-1：没有启动记录的群聊 CodeAgent 终端成员原地改建 → 只读守卫、MCP 范围、访客身份照原样带上', async () => {
  const { manager, created } = realSm();
  unboundCodeAgentMember(manager, 'V1', { codeagentRunMode: 'pty', runtimeBackend: undefined, memberReadOnly: true, memberMcpScope: 'full', memberMcpRoots: ['C:/a', 'C:/b'],
    visitorAccess: 'read', visitorFp: 'fp-1', launchConfigPending: true });
  delete manager.sessions.get('V1').serveLaunchOpts;
  const { api } = sessionIpc(manager);
  await api.restartSession('V1', null, { relaunch: true });
  const o = created[0].opts;
  assert.deepEqual([o.memberReadOnly, o.memberMcpScope, o.memberMcpRoots, o.visitorAccess, o.visitorFp, o.codeagentRunMode, 'codeagentMemberCard' in o],
    [true, 'full', ['C:/a', 'C:/b'], 'read', 'fp-1', 'pty', false]);
});

test('#402 P0-2：排着的 CodeAgent 回落被用户关闭撤掉 → 不回写落盘文件、不弹阻塞报错；真改过才改回', async () => {
  const store = require('../core/session-store');
  const { manager } = realSm();
  const id = 'V2-' + Date.now();
  unboundCodeAgentMember(manager, id, { codeagentMemberCard: true });
  store.saveSessionFile(id, { id, kind: 'codeagent', cwd: 'C:/w', meetingId: 'm1', groupChatMember: true });   // 落盘是终端（不写 serve）
  store.flushAll?.();
  const { sent, handlers } = sessionIpc(manager);
  let release;
  const blocker = manager.enqueueRebuild(id, () => new Promise(r => { release = r; }));
  await untilTrue(() => typeof release === 'function', '前面的操作已开始');
  manager._beginServeFallback(id, manager.sessions.get(id).info);
  manager.emit('codeagent-serve-fallback', { sessionId: id, reason: '守卫失效', phase: 'runtime', hasThread: false, pendingPrompts: [], guardBypass: true, guardReason: 'bypass' });
  await handlers['close-session']({}, id);
  release({ ok: true });
  await blocker;
  await untilTrue(() => !manager.rebuildPending(id), '队列跑完');
  await sleep(20);
  const saved = store.loadSessionFile(id);
  assert.equal(saved.codeagentRunMode, undefined, '落盘没有被改回 serve');
  assert.equal(saved.codeagentMemberCard, undefined);
  assert.equal(sent.some(s => s.channel === 'session-notice' && s.payload?.noticeKind === 'blocking'), false, '没有阻塞报错');
});

test('#402 P1-1：线路字段组整体以会话记录为准（换源、改自有接口 / 命名 API 账号不残留旧网关）；兜底带本机配置线路、API 账号、Claude 账号、关掉的快速模式', async () => {
  const { overlayLaunchConfig } = require('../core/session-launch-config');
  const launch = { cwd: 'C:/w', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'gw_old' };
  assert.equal(overlayLaunchConfig(launch, { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'gw_new' }).companyGatewayId, 'gw_new');
  const toApi = overlayLaunchConfig(launch, { companyRoute: 'api', cliApiProfileId: 'prof1', cliApiProfileLabel: 'P1', cliApiRevision: 'r'.repeat(64) });
  assert.deepEqual([toApi.companyRoute, toApi.companyUpstream, toApi.companyGatewayId, toApi.cliApiProfileId], ['api', undefined, undefined, 'prof1']);
  assert.equal(overlayLaunchConfig(launch, {}).companyGatewayId, 'gw_old', '会话记录没有线路时沿用启动参数');
  // 没有启动记录的 Claude 群成员原地改建
  const { manager, created } = realSm();
  manager.sessions.set('V3', { info: { id: 'V3', kind: 'claude', cwd: 'C:/w', meetingId: 'm1', groupChatMember: true, launchConfigPending: true, status: 'idle',
    companyRoute: 'local', cliApiProfileId: 'prof2', cliApiRevision: 'a'.repeat(64), claudeProfile: 'acct-x', claudeConfigDir: 'C:/cfg', fastMode: false },
    pty: { pid: 41, kill() {} }, pendingTimers: [], cardDriver: false });
  const { api } = sessionIpc(manager);
  await api.restartSession('V3', null, { relaunch: true });
  const o = created[0].opts;
  assert.deepEqual([o.companyRoute, o.cliApiProfileId, o.claudeProfile, o.claudeConfigDir, o.fastMode], ['local', 'prof2', 'acct-x', 'C:/cfg', false]);
  // DSH 卡片回落（没有启动记录）带 MCP 档位与附加目录
  const { unboundLaunchOpts } = require('../core/dsh-card-fallback');
  const f = unboundLaunchOpts({ cardScope: 'a'.repeat(24), cwd: 'C:/w', mcpProfile: 'lean', addDirs: ['C:/x'] }, null);
  assert.deepEqual([f.mcpProfile, f.addDirs], ['lean', ['C:/x']]);
});

test('#402 P1-3：带「启动配置待生效」的已绑定 DSH 卡片成员从侧栏「重启」→ 按当前配置冷重启、不沿用旧参数重连，标记清掉', async () => {
  const { manager } = realSm();
  boundMember(manager, 'V4', 'deepseek-acp', { launchConfigPending: true });
  let reconnects = 0;
  manager.getNativeSession = () => ({ isCliProvider: false, reconnect: async () => { reconnects += 1; } });
  const resumed = [];
  const { api } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return manager.createSession('deepseek-acp', { ...meta, id: 'V4' }); } });
  const r = await api.restartSession('V4');
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.equal(reconnects, 0, '没有沿用旧参数重连');
  assert.equal(resumed.length, 1, '按当前配置恢复');
  assert.equal(manager.sessions.get('V4').info.launchConfigPending, undefined, '标记清掉');
});

test('#402 P1-3：带「启动配置待生效」的 Claude 结构化群成员重启 → 冷重启（不走原生重连），标记清掉', async () => {
  const { manager } = realSm();
  manager.sessions.set('V5', { info: { id: 'V5', kind: 'claude', cwd: 'C:/w', meetingId: 'm1', groupChatMember: true, ccSessionId: 'cc-5', channelPrimary: 'structured',
    runtimeBackend: 'claude-stream-json', launchConfigPending: true, status: 'idle', nativeRuntime: { connection: 'connected', state: 'idle' } },
    pty: { pid: 51, kill() {} }, pendingTimers: [], cardDriver: true });
  manager.isChannelManaged = () => true;
  manager.beginChannelRestart = () => ({ ok: true, token: 't' });
  manager.endChannelRestart = () => {};
  let reconnects = 0;
  manager.getNativeClaude = () => ({ reconnect: async () => { reconnects += 1; } });
  const resumed = [];
  const { api } = sessionIpc(manager, { resumeSession: meta => { resumed.push(meta); return manager.createSession('claude', { ...meta, id: 'V5' }); } });
  const r = await api.restartSession('V5', null, { relaunch: true, reason: 'member-detail' });
  assert.notEqual(r?.ok, false, JSON.stringify(r));
  assert.equal(reconnects, 0, '没有走原生重连');
  assert.equal(resumed.length, 1);
  assert.equal(manager.sessions.get('V5').info.launchConfigPending, undefined);
});

test('#402 P1-4：成员运行方式开关关成 pty 时，未绑定的群聊 CodeAgent 卡片成员原地改建也走终端', async () => {
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime: { ...BASE_CONFIG.runtime, memberRunMode: 'pty' } }));
  hubConfig.clearConfigCache();
  try {
    const { manager, created } = realSm();
    unboundCodeAgentMember(manager, 'V6', { codeagentMemberCard: true, launchConfigPending: true }, { codeagentMemberCard: true });
    const { api } = sessionIpc(manager);
    await api.restartSession('V6', null, { relaunch: true });
    assert.deepEqual([created[0].opts.codeagentRunMode, 'codeagentMemberCard' in created[0].opts], ['pty', false]);
  } finally {
    fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify(BASE_CONFIG));
    hubConfig.clearConfigCache();
  }
});

test('#402 P2-1：关闭期间入队的迟到操作，在用户重新打开之后也不在新会话上做；重开之后新入队的照常做', async () => {
  const { manager } = realSm();
  boundMember(manager, 'V7');
  let release;
  const blocker = manager.enqueueRebuild('V7', () => new Promise(r => { release = r; }));
  await untilTrue(() => typeof release === 'function', '前面的操作已开始');
  manager.cancelRebuilds('V7', 'closed');
  manager.sessions.delete('V7');
  let lateRan = false;
  const late = manager.enqueueRebuild('V7', async () => { lateRan = true; return { ok: true }; });
  manager.createSession('deepseek-acp', { id: 'V7', meetingId: 'm1', groupChatMember: true });   // 用户重新打开
  release({ ok: true });
  await blocker;
  const r = await late;
  assert.equal(lateRan, false, '迟到操作没有在新会话上做');
  assert.equal(r.message, '成员已被关闭');
  assert.deepEqual(await manager.enqueueRebuild('V7', async () => ({ ok: true, id: 'V7' })), { ok: true, id: 'V7' });
});

test('#402 P2-2：回落改终端的兜底参数带群聊成员标志；serve 回落旧实例迟到事件直接忽略；DSH 回落不传无用参数', async () => {
  const { manager, created } = realSm();
  unboundCodeAgentMember(manager, 'V8');
  delete manager.sessions.get('V8').serveLaunchOpts;
  const { sent } = sessionIpc(manager);
  manager._beginServeFallback('V8', manager.sessions.get('V8').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'V8', reason: 'serve 起不来', phase: 'startup', hasThread: false, pendingPrompts: [] });
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.deepEqual([created[0].opts.codeagentRunMode, created[0].opts.meetingId, created[0].opts.groupChatMember], ['pty', 'm1', true]);
  const smSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(smSrc, /if \(this\.sessions\.get\(id\)\?\.pty !== ptyProcess\) return;\r?\n\s+this\._beginServeFallback\(id, info\);/);
  const fbSrc = fs.readFileSync(path.join(__dirname, '..', 'core', 'dsh-card-fallback.js'), 'utf8');
  assert.equal(fbSrc.includes('fallback: true'), false);
});

test('#402 P2-3：CodeAgent 回落轮到时前面已建成终端，但终端没活着 → 不报成功、不改写回落原因', async () => {
  const { manager } = realSm();
  unboundCodeAgentMember(manager, 'V9');
  const { sent } = sessionIpc(manager);
  let release;
  const blocker = manager.enqueueRebuild('V9', () => new Promise(r => { release = r; }));
  await untilTrue(() => typeof release === 'function', '前面的操作已开始');
  manager._beginServeFallback('V9', manager.sessions.get('V9').info);
  manager.emit('codeagent-serve-fallback', { sessionId: 'V9', reason: '断线', phase: 'runtime', hasThread: false, pendingPrompts: [] });
  // 前面的操作建成了终端，但这个终端正在被收起（不算活着）
  manager.sessions.set('V9', { info: { id: 'V9', kind: 'codeagent', meetingId: 'm1', groupChatMember: true, codeagentRunMode: 'pty', status: 'idle' },
    pty: { pid: 9, kill() {} }, pendingTimers: [], cardDriver: false, suspendRequestedAt: Date.now() });
  release({ ok: true });
  await blocker;
  await untilTrue(() => sent.some(s => s.channel === 'session-notice'), '回落回执');
  assert.equal(sent.find(s => s.channel === 'session-notice').payload.level, 'error', '不报成功');
  assert.equal(manager.sessions.get('V9').info.codeagentServeFallbackReason, undefined, '没有把别的切换误记成回落');
});

// ── 负责人 #416：DSH 方向 A（群聊 DSH 留在卡片试点）────────────────────────────
test('#416 P0-3：自有接口（dshBackend=api）下，开关打开时群聊 DSH 成员能走卡片；普通 DSH 会话与开关关时的新成员不变', () => {
  const OWN = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'https://own.example/v1', dshApiKey: 'k', cardRunModes: { 'deepseek-acp': 'card' }, groupChatCardMembers: { dsh: true } };
  const member = { meetingId: 'm1', groupChatMember: true, cardRunMode: 'card' };
  assert.equal(cardRunMode.usesCardDriver('deepseek-acp', member, OWN), true, '群聊成员走卡片');
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card' }, OWN), false, '普通 DSH 会话（非群聊）不变');
  const OFF = { ...OWN, groupChatCardMembers: { dsh: false } };
  assert.equal(cardRunMode.isCardSession('deepseek-acp', member, OFF), false, '开关关：新成员不走卡片');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', { meetingId: 'm1', groupChatMember: true }, OFF), null);
  // 卡片目录按自有接口地址与 Key 指纹分开（换了接口不命中旧进程）
  assert.notEqual(cardRunMode.dshCardScope(OWN, {}), cardRunMode.dshCardScope({ ...OWN, dshApiBaseUrl: 'https://other.example/v1' }, {}));
});

test('#416 P1-2：开关打开、配置里没显式写过卡片 / 终端偏好时，群聊 DSH 新成员默认跟随结构化开关；显式写过的按写的', () => {
  const base = { companyCli: true, dshBackend: 'proxy', groupChatCardMembers: { dsh: true } };
  const m = { meetingId: 'm1', groupChatMember: true };
  // 读真实配置的口径（hub-config 规范化后带 cardRunModesSet）
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime: { ...BASE_CONFIG.runtime } }));
  hubConfig.clearConfigCache();
  const fresh = hubConfig.getConfig();
  assert.deepEqual([fresh.cardRunModes['deepseek-acp'], fresh.cardRunModesSet['deepseek-acp']], ['pty', false], '新用户：没写过');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', m, { ...base, cardRunModes: fresh.cardRunModes, cardRunModesSet: fresh.cardRunModesSet }), 'card', '结构化出厂默认开 → 卡片');
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', m, { ...base, cardRunModes: fresh.cardRunModes, cardRunModesSet: fresh.cardRunModesSet, structuredPrimaryByKind: { dsh: false } }), 'pty', '结构化关 → 终端');
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime: { ...BASE_CONFIG.runtime, cardRunModes: { 'deepseek-acp': 'pty' } } }));
  hubConfig.clearConfigCache();
  const set = hubConfig.getConfig();
  assert.equal(set.cardRunModesSet['deepseek-acp'], true);
  assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', m, { ...base, cardRunModes: set.cardRunModes, cardRunModesSet: set.cardRunModesSet }), 'pty', '显式写了终端 → 终端');
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify(BASE_CONFIG));
  hubConfig.clearConfigCache();
});

// #514：Hub 重启时空闲的原生群成员（CodeAgent 卡片、DSH 卡片、Claude 结构化）按休眠落盘、开机不被拉起；
// 用户在群里点名或群发时先唤醒再派发。手动休眠的仍按档位规则；开关关时 DSH / Claude 按终端恢复，同 main 不碰。
const tierWake = require('../main/groupchat/tier-member-wake');
const RESTART_META = {
  codeagent: { kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', codeagentMemberCard: true, groupChatMember: true },
  dsh: { kind: 'deepseek-acp', runtimeBackend: 'acp', cardRunMode: 'card', groupChatMember: true },
  claude: { kind: 'claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured', groupChatMember: true },
  terminal: { kind: 'claude', runtimeBackend: null, agentRuntime: 'pty', groupChatMember: true },
};
const sessionStore = require('../core/session-store');
let restartWakeSeq = 0;
function restartWakeRig(meta, { reason = 'shutdown-cancelled', config = { groupChatCardMembers: { dsh: true, claude: true } } } = {}) {
  const resumed = [], events = [];
  const live = new Map([['sa', { status: 'idle' }]]);
  const meeting = { id: 'g1', groupChat: true, status: 'idle', subSessions: ['sa', 'sb'], participants: [0, 1], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }] };
  const wake = tierWake.createTierMemberWake({
    isEnabled: () => false, logger: { log() {}, warn() {} }, timeoutMs: 50, getConfig: () => config,
    getSession: sid => live.get(sid) || null,
    // 按真实落盘再读回（同 main.js loadMeta 用的 session-store），确认判定用到的字段在休眠记录里都在。
    loadMeta: sid => {
      if (sid !== 'sb') return null;
      const id = 'r514-' + (++restartWakeSeq);
      sessionStore.saveSessionFile(id, { hubId: id, title: '成员B', meetingId: 'g1', status: 'dormant', suspendReason: reason, ...meta });
      return sessionStore.loadSessionFile(id, { strict: true });
    },
    resumeSession: async m => { resumed.push(m.hubId); live.set(m.hubId, { status: 'starting' }); return true; },
    emit: (channel, payload) => events.push(payload),
  });
  const awake = [{ sid: 'sa', index: 0, memberId: 'm1', displayName: '成员A', aliases: ['m1', '成员A'] }];
  return { prepare: args => wake.prepareTurn(meeting, { awakeMembers: awake, ...args }), resumed, events };
}

for (const [label, key] of [['CodeAgent 卡片', 'codeagent'], ['DSH 卡片', 'dsh'], ['Claude 结构化', 'claude']]) {
  test(`#514 ${label}：Hub 重启时空闲、重启后休眠，群发和点名都先唤醒再派发（横幅「正在唤醒 1 位成员…」）`, async () => {
    for (const reason of ['shutdown-cancelled', 'process-exit', '']) {
      const all = restartWakeRig(RESTART_META[key], { reason });
      const out = await all.prepare({ userInput: '大家好' });
      assert.deepEqual(all.resumed, ['sb'], `${reason || '无原因'}：群发唤醒`);
      assert.equal(out.woke, 1);
      assert.deepEqual(tierWake.bannerText(all.events[0]), { level: 'info', text: '正在唤醒 1 位成员…' });
    }
    const one = restartWakeRig(RESTART_META[key]);
    await one.prepare({ recipientSids: ['sb'], userInput: '你来' });
    assert.deepEqual(one.resumed, ['sb'], '点名唤醒');
    const other = restartWakeRig(RESTART_META[key]);
    assert.equal(await other.prepare({ recipientSids: ['sa'], userInput: '只问A' }), null, '没点到它就不唤醒');
    assert.deepEqual(other.resumed, []);
  });
}

test('#514 手动休眠的原生成员不被顺手叫醒；重启休眠的终端成员、开关关时的 DSH / Claude 也先唤醒（#827）；唤醒失败有人话原因', async () => {
  for (const key of ['codeagent', 'dsh', 'claude']) {
    const manual = restartWakeRig(RESTART_META[key], { reason: 'user-suspend' });
    assert.equal(await manual.prepare({ userInput: '大家好' }), null, key + ' 手动休眠：档位关时不唤醒');
    assert.deepEqual(manual.resumed, []);
  }
  const term = restartWakeRig(RESTART_META.terminal);
  assert.equal((await term.prepare({ userInput: '大家好' })).woke, 1, '终端成员重启休眠：群发先唤醒（#827）');
  assert.deepEqual(term.resumed, ['sb']);
  const termManual = restartWakeRig(RESTART_META.terminal, { reason: 'user-suspend' });
  assert.equal(await termManual.prepare({ userInput: '大家好' }), null, '终端成员手动休眠：档位关时不唤醒');
  for (const key of ['dsh', 'claude']) {
    const off = restartWakeRig(RESTART_META[key], { config: { groupChatCardMembers: { dsh: false, claude: false } } });
    assert.equal((await off.prepare({ userInput: '大家好' })).woke, 1, key + ' 开关关（按终端恢复）：重启休眠同样先唤醒');
  }
  assert.equal(tierWake.nativeGroupMember({ ...RESTART_META.dsh, cardTerminal: true }, { groupChatCardMembers: { dsh: true } }), false, '卡片记录按终端跑的不算');
  assert.equal(tierWake.nativeGroupMember({ ...RESTART_META.claude, channel: 'pty' }, { groupChatCardMembers: { claude: true } }), false, '结构化成员已接管到终端的不算');
  // 唤醒失败：目标只有它时本轮不派发，返回人话原因（重发时同样经过 prepareTurn 再唤醒一次）。
  const failing = tierWake.createTierMemberWake({ isEnabled: () => false, logger: { log() {} }, timeoutMs: 50, getConfig: () => ({}),
    getSession: () => null, loadMeta: () => ({ ...RESTART_META.codeagent, title: '成员B', suspendReason: 'shutdown-cancelled' }),
    resumeSession: async () => false, emit() {} });
  const out = await failing.prepareTurn({ id: 'g2', groupChat: true, subSessions: ['sb'], participants: [0], slotSpecs: [{ memberId: 'm1' }] }, { userInput: 'hi', awakeMembers: [] });
  assert.equal(out.abort, true);
  assert.match(out.reason, /成员B（没有恢复成功）\s*没唤醒，这条没有发出去/);
});
