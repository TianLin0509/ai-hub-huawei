'use strict';
// ACP 卡片一族（core/acp-cli-families.js，首家 opencode）的通用件：注册表扩展点、通用冷交接适配器、卡片里会话中切权限。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const families = require('../core/acp-cli-families');
const registry = require('../core/channel/registry');
const { AcpSession } = require('../core/acp-session');
const sw = require('../core/session-permission-switch');

test('共享宿主初始化超时显示实际请求时限，不误报为卡片默认的 30 秒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { AcpClient } = require('../main/acp-client');
  const client = new AcpClient({ timeoutMs: 300000 });
  client.send = async () => {};
  const result = client.request('initialize', {}).catch(error => error);
  t.mock.timers.tick(300000);
  const error = await result;
  const session = { label: 'DSH', options: { launch: {} } };
  assert.equal(error.uncertain, true);
  assert.match(AcpSession.prototype.startFailureReason.call(session, error), /^DSH 启动超时：300 秒没有响应/);
});

// 假 ACP 后端：会话模式用 configOptions（category=mode，opencode 的 build / plan），权限请求由测试按需发起。
class FakeClient extends EventEmitter {
  constructor({ sessionId = 'ses_abc', loadSession = true } = {}) {
    super(); this.sessionId = sessionId; this.loadSession = loadSession; this.closed = false; this.proc = { pid: 4242 };
    this.incoming = new Set(); this.calls = []; this.responses = []; this.mode = 'build';
  }
  async start() { return { agentCapabilities: { loadSession: this.loadSession } }; }
  modeOption() { return { id: 'mode', category: 'mode', type: 'select', currentValue: this.mode, options: [{ value: 'build', name: 'build' }, { value: 'plan', name: 'plan' }] }; }
  request(method, params) {
    this.calls.push({ method, params });
    if (method === 'session/new' || method === 'session/load') return Promise.resolve({ sessionId: params.sessionId || this.sessionId, configOptions: [this.modeOption()] });
    if (method === 'session/set_config_option') { this.mode = params.value; return Promise.resolve({ configOptions: [this.modeOption()] }); }
    if (method === 'session/prompt') return new Promise((resolve, reject) => { this.prompt = { resolve, reject }; });
    return Promise.resolve({});
  }
  async notify(method, params) { this.calls.push({ method, params }); }
  async respond(id, result, error) { this.responses.push({ id, result, error }); }
  ask(kind, id = 'p1') {
    this.incoming.add(id);
    this.emit('request', { id, method: 'session/request_permission', params: { sessionId: this.sessionId,
      toolCall: { toolCallId: 't-' + id, title: kind + ' 工具', kind },
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }] } });
  }
  fail(error) { if (this.closed) return; this.closed = true; this.prompt?.reject(error); this.emit('disconnect', error); }
  close() { this.fail(new Error('closed')); }
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function cardSession(extra = {}) {
  const client = new FakeClient(extra.client);
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-cli-'));
  const s = new AcpSession({ id: 'oc-' + Math.random(), kind: 'opencode', cwd: os.tmpdir(), storeDir, clientFactory: () => client,
    relaxedModelNames: true, permissionModes: families.PERMISSION_PLAN, applyModeOnResume: true, ...extra.options });
  s.on('action-error', () => {});
  return { s, client };
}

test('注册表：ACP 卡片一族按表进通道族，适配器是通用 acp-cli、不是 noop；默认开、可勾', () => {
  assert.ok(registry.FAMILIES.includes('opencode'));
  assert.equal(registry.channelFamily('opencode'), 'opencode');
  assert.equal(registry.channelFamily('opencode-resume'), 'opencode');
  assert.equal(registry.ADAPTER_FILE.opencode, 'acp-cli');
  assert.equal(registry.STRUCTURED_DEFAULTS.opencode, true);
  assert.equal(registry.STRUCTURED_AVAILABLE.opencode, true);
  assert.equal(registry.FAMILY_KIND.opencode, 'opencode');
  assert.equal(registry.FAMILY_LABEL.opencode, 'opencode');
  const adapter = registry.adapterFor('opencode');
  assert.equal(adapter.noop, false);
  assert.equal(adapter.kind, 'opencode');
  assert.equal(adapter.hotAttach, false);
  assert.equal(adapter.sharedHost, false);
  assert.equal(adapter.nativeId({ acpSid: 'ses_x' }), 'ses_x');
  // 原有四家不受影响
  assert.equal(registry.channelFamily('deepseek-acp'), 'dsh');
  assert.equal(registry.STRUCTURED_DEFAULTS.codeagent, false);
  // 用户显式关过的以用户为准
  assert.equal(registry.structuredEnabledFor('opencode', { opencode: false, defaultsRev: 2 }), false);
  assert.equal(registry.structuredEnabledFor('opencode', { claude: true, defaultsRev: 2 }), true);
  // 没有路线键：公开版、公司版都放行；组队成员仍走终端
  assert.deepEqual(registry.structuredEligibility('opencode', {}, { config: {} }), { ok: true });
  assert.equal(registry.structuredEligibility('opencode', { teamId: 't' }, { config: {} }).reason, 'collab');
  assert.equal(registry.structuredEligibility('opencode', { acpSid: 'ses_x' }, { config: {} }).reason, 'not-new');
});

test('接线：建会话分支和宿主都认这一族（新增一家只改表）', () => {
  const host = require('../core/session-channel-host');
  assert.equal(host.STRUCTURED_BACKEND.opencode, 'acp');
  const info = { kind: 'opencode', channelPrimary: 'structured', agentRuntime: 'pty', runtimeBackend: null };
  assert.equal(host.followChannelMeta(info, 'structured'), true);
  assert.equal(info.runtimeBackend, 'acp');
  assert.equal(families.isAcpCliKind('opencode-resume'), true);
  assert.equal(families.isAcpCliKind('hermes'), false);
});

test('通用适配器：卡片 / 终端句柄按类型区分；ready 核对接回的是原会话；卡片里不支持的命令交给终端', async () => {
  const adapter = registry.adapterFor('opencode');
  const { s } = cardSession();
  await s.start();
  const terminal = { pid: 77, threadId: 'ses_abc', runtime: { connection: 'connected' }, start: async () => {}, records: [] };
  const ctx = { sessionId: 'h1', info: { acpSid: 'ses_abc' }, structured: s, pty: null, handle: s };
  assert.deepEqual(adapter.structuredPids(ctx), [4242]);
  await adapter.ready(ctx, 'structured');
  await adapter.ready({ ...ctx, structured: null, pty: terminal, handle: terminal }, 'pty');
  await assert.rejects(adapter.ready({ ...ctx, info: { acpSid: 'ses_other' } }, 'structured'), e => e.code === 'ACP_CLI_SESSION_MISMATCH');
  await assert.rejects(adapter.ready({ ...ctx, structured: null, pty: null, handle: null }, 'pty'), /终端还没打开/);
  assert.equal(adapter.unsupportedInStructured('/connect'), true);
  assert.equal(adapter.unsupportedInStructured('/login'), true);
  assert.equal(adapter.unsupportedInStructured('帮我看下代码'), false);
  s.kill();
});

test('通用适配器：待发箱核对合并两侧用户原话（卡片历史 + 终端 records），按游标时间截取', async () => {
  const adapter = registry.adapterFor('opencode');
  const now = Date.now();
  const card = cardSession().s;
  card.history.set('t1', { id: 't1', status: 'completed', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '卡片里说的' }], hubStartedAt: now - 5000 }] });
  const terminal = { pid: 9, records: [{ userMessageId: 'm1', text: '终端里说的', createdAt: now + 10 }] };
  const ctx = { sessionId: 'h2', info: { acpSid: 'ses_abc' }, structured: card, pty: terminal, handle: terminal };
  const cursor = await adapter.transcriptCursor(ctx);
  assert.deepEqual(cursor.counts, { pty: 1, structured: 1 });
  const tail = await adapter.transcriptTail(ctx, { cursor: { at: now } });
  assert.equal(tail.complete, true);
  assert.deepEqual(tail.userTexts, ['终端里说的']);
  // 终端会话类读不到原话：不自动补发
  const blind = await adapter.transcriptTail({ ...ctx, pty: { pid: 9 }, handle: { pid: 9 } }, { cursor });
  assert.equal(blind.complete, false);
  card.kill();
});

test('卡片切权限：四档当场切；plan 经 CLI 确认会话模式；回合进行中不切', async () => {
  const { s, client } = cardSession({ options: { permissionPolicy: 'bypass', defaultMode: 'build', permissionMode: 'bypassPermissions' } });
  await s.start();
  let r = await s.setPermissionMode('plan');
  assert.deepEqual(r, { permissionMode: 'plan', policy: 'plan', agentMode: 'plan' });
  assert.equal(client.mode, 'plan');
  assert.ok(client.calls.some(c => c.method === 'session/set_config_option' && c.params.value === 'plan'));
  r = await s.setPermissionMode('acceptEdits');
  assert.equal(client.mode, 'build');
  assert.equal(s.options.permissionPolicy, 'acceptEdits');
  await assert.rejects(s.setPermissionMode('dontAsk'), /没有这一档/);
  s._send('hello').catch(() => {});
  await wait(5);
  await assert.rejects(s.setPermissionMode('default'), /正在回答/);
  s.kill();
});

test('卡片代答权限：bypass 全允许；acceptEdits 只自动允许改文件，其余交给卡片；default 都交给卡片', async () => {
  const run = async (policy, kind) => {
    const { s, client } = cardSession({ options: { permissionPolicy: policy, defaultMode: 'build' } });
    const requests = [];
    s.on('state', rt => { if (rt.requests?.length) requests.push(rt.requests.length); });
    await s.start();
    s._send('do it').catch(() => {});
    await wait(5);
    client.ask(kind);
    await wait(10);
    const auto = client.responses.some(x => x.result?.outcome?.optionId === 'once');
    const pending = s.runtime.requests?.length || 0;
    s.kill();
    return { auto, pending };
  };
  assert.deepEqual(await run('bypass', 'execute'), { auto: true, pending: 0 });
  assert.deepEqual(await run('acceptEdits', 'edit'), { auto: true, pending: 0 });
  assert.deepEqual(await run('acceptEdits', 'execute'), { auto: false, pending: 1 });
  assert.deepEqual(await run('ask', 'edit'), { auto: false, pending: 1 });
});

test('卡片恢复：按 Hub 记录的权限档设会话模式（不沿用上次进程里的模式），模型名允许 provider/model', async () => {
  const { s, client } = cardSession({ options: { resumeId: 'ses_abc', permissionPolicy: 'ask', defaultMode: 'plan' } });
  await s.start();
  assert.ok(client.calls.some(c => c.method === 'session/load' && c.params.sessionId === 'ses_abc'));
  assert.equal(client.mode, 'plan');
  assert.equal(s.threadId, 'ses_abc');
  s.kill();
});

test('切权限路线：卡片侧 live-acp，终端侧（provider CLI）按新档冷重启；连接没就绪时说明原因', () => {
  assert.equal(sw.routeFor({ kind: 'opencode', runtimeBackend: 'acp' }).route, 'live-acp');
  assert.equal(sw.routeFor({ kind: 'opencode', runtimeBackend: 'acp' }, { acpCard: false }).route, 'unsupported');
  assert.equal(sw.routeFor({ kind: 'opencode', runtimeBackend: 'acp', cliRuntime: { state: 'idle' } }).route, 'restart');
  // Hermes 卡片不在这一族：仍是原来的「请新建会话」
  assert.equal(sw.routeFor({ kind: 'hermes', runtimeBackend: 'acp' }).route, 'unsupported');
  const menu = sw.menuFor({ kind: 'opencode', runtimeBackend: 'acp', permissionMode: 'default' });
  assert.equal(menu.enabled, true);
  assert.match(menu.note, /当场生效/);
  assert.equal(sw.checkRequest({ kind: 'opencode', runtimeBackend: 'acp', permissionMode: 'default' }, 'plan', { acpCard: true }).route, 'live-acp');
});

// 回放序列：每轮 user 分片 + 工具 + 回答（和真实 opencode 1.19.6 session/load 的回放同形）。
const replayOf = rounds => rounds.flatMap(([mid, user, answer, tool], i) => [
  { sessionUpdate: 'user_message_chunk', messageId: mid, content: { type: 'text', text: user } },
  ...(tool ? [{ sessionUpdate: 'tool_call', toolCallId: 'c' + i, title: tool, kind: 'execute', status: 'pending' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'c' + i, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }] : []),
  { sessionUpdate: 'agent_message_chunk', messageId: mid + 'a', content: { type: 'text', text: answer.slice(0, 2) } },
  { sessionUpdate: 'agent_message_chunk', messageId: mid + 'a', content: { type: 'text', text: answer.slice(2) } },
]);
const hubTurn = (id, text) => ({ id, status: 'completed', items: [{ id: id + ':user', type: 'userMessage', content: [{ type: 'text', text }] }, { id: id + ':m', type: 'agentMessage', text: 'x' }] });
const userTexts = s => [...s.history.values()].map(t => t.items.find(i => i.type === 'userMessage').content[0].text);

test('回放分轮：user 分片拼接、回答按 messageId 拼接、工具按 toolCallId 合并', () => {
  const turns = require('../core/acp-session').acpReplayTurns(replayOf([['m1', '跑命令', '命令输出', 'echo hi'], ['m2', '上一条', '记得echo']]));
  assert.equal(turns.length, 2);
  assert.equal(turns[0].text, '跑命令');
  assert.deepEqual(turns[0].items.map(i => i.type), ['userMessage', 'acpTool', 'agentMessage']);
  assert.equal(turns[0].items[1].status, 'completed');
  assert.equal(turns[0].items[2].text, '命令输出');
  assert.equal(turns[1].items.at(-1).text, '记得echo');
});

test('回卡片补轮：只补卡片最后一轮之后的终端轮次；卡片为空全补；对不上不补；再次接回不重复', () => {
  const { s } = cardSession();
  s.threadId = 'ses_abc';
  const log = replayOf([['m1', '卡片一', '答一'], ['m2', '卡片二', '答二'], ['m3', '终端三', '答三'], ['m4', '终端四', '答四']]);
  s.history = new Map([['a', hubTurn('a', '卡片一')], ['b', hubTurn('b', '卡片二')]]);
  assert.equal(s.importReplayTurns(log), 2);
  assert.deepEqual(userTexts(s), ['卡片一', '卡片二', '终端三', '终端四']);
  assert.equal([...s.history.values()].at(-1).importedFrom, 'replay');
  assert.equal(s.importReplayTurns(log), 0, '再次接回不重复');
  const empty = cardSession().s; empty.threadId = 'ses_abc';
  assert.equal(empty.importReplayTurns(log), 4, '会话从终端开始：全部补入');
  const odd = cardSession().s; odd.threadId = 'ses_abc';
  odd.history = new Map([['z', hubTurn('z', '回放里没有的话')]]);
  assert.equal(odd.importReplayTurns(log), 0, '对不上不补');
  // 卡片最后一轮没送到 CLI：往前一轮对上也行
  const lost = cardSession().s; lost.threadId = 'ses_abc';
  lost.history = new Map([['a', hubTurn('a', '卡片一')], ['b', hubTurn('b', '卡片二')], ['c', hubTurn('c', '没送到的一句')]]);
  assert.equal(lost.importReplayTurns(log), 2);
  for (const x of [s, empty, odd, lost]) x.kill();
});

test('session/load 时 CLI 回放的历史不变成实时轮次，接回后按回放补进卡片并落盘', async () => {
  const { s, client } = cardSession({ options: { resumeId: 'ses_abc', permissionPolicy: 'bypass', defaultMode: 'build', importReplayTurns: true } });
  const load = client.request.bind(client);
  client.request = (method, params) => {
    if (method === 'session/load') for (const update of replayOf([['m1', '终端里说的', '终端里答的', 'ls']])) {
      client.emit('notification', { method: 'session/update', params: { sessionId: 'ses_abc', update } });
    }
    return load(method, params);
  };
  await s.start();
  assert.ok(!s.active, '回放没有变成实时轮次');
  assert.deepEqual(userTexts(s), ['终端里说的']);
  s.kill();
  const again = new AcpSession({ id: s.options.id, kind: 'opencode', cwd: os.tmpdir(), storeDir: path.dirname(s.storePath), clientFactory: () => new FakeClient() });
  again.loadHistory();
  assert.deepEqual(userTexts(again), ['终端里说的'], '补入的轮次已落盘');
  again.historyStore()?.close?.();
});

test('启动中（绝不没有响应）：状态行「正在启动 … 已用 N 秒」可停止；取消 / 超时落到「没有启动」+「重新启动」', async () => {
  const summary = require('../core/session-status-summary');
  const { deriveSessionRuntimeStatus } = require('../renderer/session-runtime-status');
  const model = (nativeRuntime, now) => {
    const session = { id: 'x', kind: 'opencode', runtimeBackend: 'acp', status: 'idle', nativeRuntime };
    return summary.buildComposerStatusModel(session, { now, runtime: deriveSessionRuntimeStatus(session, { now }) });
  };
  const { s } = cardSession();
  const t0 = s.runtime.connectingSince;
  assert.ok(t0 > 0);
  let m = model(s.runtime, t0 + 3000);
  assert.equal(m.text, '正在启动 opencode… 已用 3s');
  assert.equal(m.canStop, true);
  m = model(s.runtime, t0 + 40000);
  assert.match(m.detail, /第一次启动时会慢一些；点停止可取消/);
  // 取消：启动中点停止 → 结束子进程，原因是「已取消启动」
  let release;
  const client = new FakeClient();
  client.start = () => new Promise((_, reject) => { release = reject; });
  client.close = () => { release(new Error('ACP 连接已关闭')); };
  const slow = new AcpSession({ id: 'slow', kind: 'opencode', cwd: os.tmpdir(), clientFactory: () => client });
  slow.on('action-error', () => {});
  const starting = slow.start().catch(e => e);
  await wait(5);
  assert.deepEqual(await slow.interrupt(), { ok: true, cancelledStart: true });
  await starting;
  assert.equal(slow.runtime.connection, 'disconnected');
  assert.match(slow.runtime.reason, /^已取消启动 opencode/);
  m = model(slow.runtime, Date.now());
  assert.equal(m.text, 'opencode 没有启动');
  assert.deepEqual(m.action, { kind: 'reconnect', label: '重新启动' });
  // 超时：人话原因带秒数
  slow.options.launch = { timeoutMs: 120000 };
  assert.match(slow.startFailureReason(new Error('ACP 请求超时：initialize；结果待核对')), /^opencode 启动超时：120 秒没有响应/);
  assert.equal(slow.startFailureReason(new Error('别的错')), '别的错');
  s.kill();
});

// ---------- 审查返工（m103，54f1aec32）----------
test('P1-1：卡片不提供也不代选「始终允许」；只读规划下改文件由 Hub 直接拒绝；权限走 OPENCODE_CONFIG_CONTENT', async () => {
  const askWith = async (policy, kind, optionKinds = ['allow_once', 'allow_always', 'reject_once']) => {
    const { s, client } = cardSession({ options: { permissionPolicy: policy, defaultMode: policy === 'plan' ? 'plan' : 'build' } });
    await s.start();
    s._send('x').catch(() => {});
    await wait(5);
    client.incoming.add('q');
    client.emit('request', { id: 'q', method: 'session/request_permission', params: { sessionId: 'ses_abc', toolCall: { toolCallId: 't', title: 't', kind },
      options: optionKinds.map(k => ({ optionId: k, kind: k, name: k })) } });
    await wait(10);
    const shown = (s.runtime.requests?.[0]?.params?.options || []).map(o => o.kind);
    const answered = client.responses.map(r => r.result?.outcome?.optionId);
    s.kill();
    return { shown, answered };
  };
  assert.deepEqual(await askWith('ask', 'execute'), { shown: ['allow_once', 'reject_once'], answered: [] }, '卡片上不出现始终允许');
  assert.deepEqual(await askWith('plan', 'edit'), { shown: [], answered: ['reject_once'] }, '只读规划下改文件直接拒绝');
  assert.deepEqual((await askWith('plan', 'execute')).shown, ['allow_once', 'reject_once'], '只读规划下跑命令仍交给卡片');
  // 只给了「始终允许」的 CLI：照样能批准（代选并记下），收紧档位时重启进程清掉 CLI 的记忆
  assert.deepEqual(await askWith('bypass', 'execute', ['allow_always', 'reject_once']), { shown: [], answered: ['allow_always'] });
  assert.deepEqual((await askWith('ask', 'execute', ['allow_always', 'reject_once'])).shown, ['allow_always', 'reject_once']);
  {
    const { s, client } = cardSession({ options: { permissionPolicy: 'bypass', defaultMode: 'build' } });
    await s.start();
    s.alwaysGranted = true;
    const loadsBefore = client.calls.filter(c => c.method === 'session/load').length;
    await s.setPermissionMode('plan');
    assert.equal(client.calls.filter(c => c.method === 'session/load').length, loadsBefore + 1, '收紧时按原会话重启');
    assert.equal(client.mode, 'plan');
    assert.equal(s.threadId, 'ses_abc');
    s.kill();
  }
  const prof = require('../core/opencode-cli-profile');
  const card = prof.cardPermissionConfig();
  assert.equal(card.agent.plan.permission.edit, 'deny');
  assert.equal(card.permission.bash, 'ask');
  // 复审 r2：项目 opencode.json 的 "*": "allow" 与 agent.build 放行都要被盖住
  for (const p of [card.permission, card.agent.build.permission, card.agent.plan.permission]) {
    assert.equal(p['*'], 'ask');
    assert.equal(p.read['*'], 'allow');
    assert.equal(p.read['*.env'], 'ask');
    assert.equal(p.bash, 'ask');
  }
  assert.equal(card.agent.build.permission.edit, 'ask');
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    const c = prof.permissionConfig(mode);
    assert.equal(c.agent.build.permission['*'], 'ask', mode);
    assert.equal(c.agent.plan.permission.edit, 'deny', mode);
  }
  assert.equal(families.PERMISSION_PLAN.plan.policy, 'plan');
});

test('P1-2：启动中取消后「重新启动」接回原会话，不新建空会话', async () => {
  let fail = true;
  const client = new FakeClient();
  const realStart = client.start.bind(client);
  client.start = () => (fail ? new Promise((_, reject) => { client.close = () => reject(new Error('closed')); }) : realStart());
  const s = new AcpSession({ id: 'p12', kind: 'opencode', cwd: os.tmpdir(), resumeId: 'ses_ORIG', clientFactory: () => client });
  s.on('action-error', () => {});
  const starting = s.start().catch(() => {});
  await wait(5);
  await s.interrupt();
  await starting;
  fail = false; client.closed = false; client.close = () => {};
  await s.reconnect();
  assert.equal(s.threadId, 'ses_ORIG');
  assert.ok(client.calls.some(c => c.method === 'session/load' && c.params.sessionId === 'ses_ORIG'));
  assert.ok(!client.calls.some(c => c.method === 'session/new'));
  s.kill();
});

test('P2-2：交接给的会话 id 对 ACP 卡片一族写进 acpSid；就绪上限不低于 CLI 握手上限', () => {
  const src = fs.readFileSync(path.join(__dirname, '../main/ipc/resume-session-handlers.js'), 'utf8');
  assert.match(src, /isAcpCliKind\(base\) \? 'acpSid'/);
  const adapter = registry.adapterFor('opencode');
  assert.ok(adapter.structuredReadyTimeoutMs >= 120000 && adapter.ptyReadyTimeoutMs >= 120000);
});

test('P2-3：同一句短话不对错轮；无 messageId 的分片按段合并；补入轮次不参与待发箱核对；没补上时不自动补发', async () => {
  const { s } = cardSession(); s.threadId = 'ses_abc';
  const log = replayOf([['m1', '继续', '答一'], ['m2', '继续', '答二']]);
  s.history = new Map([['a', hubTurn('a', '继续')]]);
  assert.equal(s.importReplayTurns(log), 1, '终端里同样的「继续」补进来');
  assert.equal(s.replayImport.state, 'ok');
  const noMid = require('../core/acp-session').acpReplayTurns([
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '你' } }, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '好' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '在' } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '的' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '再见' } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '拜' } }]);
  assert.deepEqual(noMid.map(t => [t.text, t.items.filter(i => i.type === 'agentMessage').map(i => i.text)]), [['你好', ['在的']], ['再见', ['拜']]]);
  const adapter = registry.adapterFor('opencode');
  const ctx = { sessionId: 'p23', info: { acpSid: 'ses_abc' }, structured: s, pty: null, handle: s };
  const tail = await adapter.transcriptTail(ctx, { cursor: { at: 0 } });
  assert.deepEqual(tail.userTexts, ['继续'], '补入的那一轮不算交接后新发的');
  const odd = cardSession().s; odd.threadId = 'ses_abc';
  odd.history = new Map([['z', hubTurn('z', '对不上')]]);
  odd.importReplayTurns(log);
  assert.equal(odd.replayImport.state, 'skipped');
  assert.equal((await adapter.transcriptTail({ ...ctx, structured: odd, handle: odd }, { cursor: { at: 0 } })).complete, false);
  s.kill(); odd.kill();
});

test('P2-4：只支持旧式 session/set_mode 的 CLI 也能按档设模式；恢复时不先套用旧模式', async () => {
  const client = new FakeClient();
  const base = client.request.bind(client);
  client.request = (method, params) => {
    if (method === 'session/new') { client.calls.push({ method, params }); return Promise.resolve({ sessionId: 'ses_abc', modes: { currentModeId: 'build', availableModes: [{ id: 'build' }, { id: 'plan' }] } }); }
    return base(method, params);
  };
  const s = new AcpSession({ id: 'p24', kind: 'opencode', cwd: os.tmpdir(), clientFactory: () => client, permissionModes: families.PERMISSION_PLAN,
    permissionPolicy: 'plan', defaultMode: 'plan', applyModeOnResume: true });
  s.on('action-error', () => {});
  await s.start();
  assert.ok(client.calls.some(c => c.method === 'session/set_mode' && c.params.modeId === 'plan'));
  assert.equal(s.modes.currentModeId, 'plan');
  s.kill();
});

test('P2-1：新增文案英文模式下都有译文、没有中文残留', () => {
  const i18n = require('../core/i18n');
  i18n.setLanguage('en');
  try {
    for (const text of ['正在启动 opencode…', '正在启动 opencode… 已用 3s', '电脑很忙或第一次启动时会慢一些；点停止可取消', 'opencode 没有启动', '重新启动',
      '已取消启动 opencode；点「重新启动」可再试', 'opencode 启动超时：120 秒没有响应（电脑很忙或程序卡住了）；点「重新启动」再试',
      '卡片连接还没就绪，稍后再试。', '卡片还在启动，连上后再切权限。', '这个工具在卡片里没有这一档权限', 'AI 正在回答，等这一轮结束再切权限']) {
      assert.doesNotMatch(i18n.translate(text), /[一-鿿]/, text);
    }
  } finally { i18n.setLanguage('zh'); }
});
