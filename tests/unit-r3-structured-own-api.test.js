'use strict';
// 覆盖：① 三家在 proxy（网关）、api（自有接口 + 命名 API 账号）、local 下的准入全放行，默认开、用户可关；
//       ② DSH 走注册表工厂挂上逐字流式旁路、不同自有接口地址的 dshCardScope 隔离（老反代会话不变）、
//          交接期间适配器自己 kill 结构化句柄不误删会话、宿主 PID 合同（共享宿主只做归属核对）；
//       ③ 持久化与恢复链路：dshScope / dshTerminalLog / 命名 API 账号落盘，交接参数透传。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-structured-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;

const registry = require('../core/channel/registry');
const cardRunMode = require('../core/card-run-mode');
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const COMPANY = backend => ({ companyCli: true, claudeBackend: backend, dshBackend: backend, codexBackend: backend });

test('① 三家在公司版的反代 / 自有接口 / 本机配置 / 命名 API 账号下都放行，默认开', () => {
  for (const kind of ['claude', 'deepseek-acp', 'codex']) {
    for (const backend of kind === 'deepseek-acp' ? ['proxy', 'api'] : ['proxy', 'api', 'local']) {
      const verdict = registry.structuredEligibility(kind, {}, { config: COMPANY(backend) });
      assert.deepEqual(verdict, { ok: true }, `${kind} ${backend}（不传开关 = 默认值）`);
    }
    assert.ok(registry.structuredEligibility(kind, { cliApiProfileId: 'own-1', cliApiRevision: 'a'.repeat(64) }, { config: COMPANY('api') }).ok, kind + ' 命名 API 账号');
    assert.ok(registry.structuredEligibility(kind, { companyGatewayId: 'gw2' }, { config: COMPANY('proxy') }).ok, kind + ' 命名网关');
  }
  assert.equal(registry.structuredEligibility('codex', {}, { config: { ...COMPANY('local'), companyCli: false } }).reason, 'route', '非公司版保持原样');
});

test('① 用户手动关掉某家：显式 false 生效，其余家仍按默认值', () => {
  const switches = registry.normalizeStructuredSwitches({ dsh: false });
  assert.deepEqual(switches, { claude: true, codeagent: false, dsh: false, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
  assert.equal(registry.structuredEligibility('deepseek-acp', {}, { switches, config: COMPANY('api') }).reason, 'switch-off');
  assert.ok(registry.structuredEligibility('codex', {}, { switches, config: COMPANY('api') }).ok);
  assert.equal(registry.STRUCTURED_AVAILABLE.dsh, true);
  assert.equal(registry.STRUCTURED_AVAILABLE.codex, true);
  assert.equal(registry.STRUCTURED_DEFAULTS.codeagent, false, 'CodeAgent 仍由 codeagent-run-mode 管，不在这里打开');
});

test('① 旧卡片试点的线路规则不变（旧 CardRelay 不会抢结构化会话）', () => {
  assert.equal(cardRunMode.routeAllowed('claude', COMPANY('api'), {}), false);
  assert.equal(cardRunMode.routeAllowed('claude', COMPANY('proxy'), { cliApiProfileId: 'x' }), false);
  assert.equal(cardRunMode.routeAllowed('deepseek-acp', COMPANY('proxy'), {}), true);
});

test('② dshCardScope：自有接口地址、命名网关、命名账号、Key 指纹进隔离键；老反代会话的范围不变；不含明文 Key', () => {
  const proxyConfig = { dshBackend: 'proxy', dshUpstream: 'gateway', dshApiModel: 'm1' };
  const legacy = createHash('sha256').update(JSON.stringify(['proxy', 'gateway', 'm1', ''])).digest('hex').slice(0, 24);
  assert.equal(cardRunMode.dshCardScope(proxyConfig, {}), legacy, '老反代会话的目录不变');
  const own = base => cardRunMode.dshCardScope({ dshBackend: 'api', dshApiModel: 'm1', dshApiBaseUrl: base, dshApiKey: 'sk-secret-1' }, {});
  assert.notEqual(own('https://a.example/v1'), own('https://b.example/v1'), '换自有接口地址不命中旧宿主');
  assert.notEqual(cardRunMode.dshCardScope({ dshBackend: 'api', dshApiModel: 'm1', dshApiBaseUrl: 'https://a.example/v1', dshApiKey: 'sk-secret-2' }, {}),
    own('https://a.example/v1'), '换 Key 也隔离');
  assert.notEqual(cardRunMode.dshCardScope(proxyConfig, { companyGatewayId: 'gw2' }), legacy, '命名网关隔离');
  assert.notEqual(cardRunMode.dshCardScope(proxyConfig, { cliApiProfileId: 'p1' }), legacy, '命名 API 账号隔离');
  assert.match(own('https://a.example/v1'), /^[a-f0-9]{24}$/);
  assert.ok(!read('core/card-run-mode.js').includes("parts.push(config.dshApiKey"), '不把明文 Key 拼进隔离键');
});

test('② DSH 结构化工厂：经注册表取到，挂上逐字流式旁路与通道托管；宿主 PID 只做归属核对', () => {
  const { DshCardHost } = require('../core/dsh-card-host');
  const { EventEmitter } = require('node:events');
  class FakeAcp extends EventEmitter {
    constructor() { super(); this.proc = { pid: 4321 }; this.incoming = new Set(); }
    async start() { return { protocolVersion: 1, agentCapabilities: {} }; }
    request() { return Promise.resolve({}); } notify() { return Promise.resolve(); } respond() { return Promise.resolve(); } close() {}
  }
  const factory = registry.structuredFactory('deepseek-acp');
  assert.equal(typeof factory, 'function');
  let extra = null;
  const acquire = (scope, opts) => { const h = new DshCardHost({ scope, index: 0, tag: opts.tagFor(0), createClient: () => new FakeAcp() }); h.retain(); return h; };
  const session = factory({ scope: 'c'.repeat(24), dataDir: TEMP, acquire, terminalLog: path.join(TEMP, 'tui.jsonl'),
    buildOptions: o => { extra = o; return { id: 'r3', kind: 'deepseek-acp', cwd: TEMP, launch: { command: 'x', env: { AI_HUB_DSH_STREAM_LOG: o.dshStreamTap } }, home: TEMP }; } });
  try {
    assert.match(extra.dshStreamTap, /stream-dshcard-c+-s0\.jsonl$/, '逐字流式旁路文件按宿主分');
    assert.equal(session.managedByChannel, true);
    assert.equal(session.host.streamLog, extra.dshStreamTap);
    // clientFactory 造出的托管客户端订阅了 stream 帧（liveStream 逐字显示）
    const client = session.options.clientFactory();
    assert.ok(client.listenerCount('stream') >= 1, 'stream 帧接到 liveStream');
    let lived = 0; const orig = session.liveStream; session.liveStream = (...a) => { lived++; return orig.apply(session, a); };
    client.emit('stream', { sessionId: 'nobody', frame: {} });
    assert.equal(lived, 1);
    assert.equal(session.sharedHostPid, session.host.pid, '共享宿主 PID 只声明为 sharedHostPid');
  } finally { session.host.stop(); }
});

for (const phase of ['handing-off', 'failed']) {
  test('DSH 在 ' + phase + ' 时退出整个应用，已确认的退出要交给关闭流程', async () => {
    const { SessionManager } = require('../core/session-manager');
    const sm = new SessionManager(), id = 'r3-quit-' + phase;
    const closed = [];
    sm.onSessionClosed = () => closed.push('closed');
    sm.onSessionSuspended = () => closed.push('suspended');
    let kills = 0;
    const handle = { pid: 0, managedByChannel: true, channelHandoffStop: phase === 'failed',
      kill() { kills++; setImmediate(() => sm._handlePtyExit(id, handle, { exitCode: 19 })); } };
    const entry = { info: { id, kind: 'deepseek-acp', channelPrimary: 'structured', runtimeBackend: 'acp' }, pty: handle };
    sm.sessions.set(id, entry);
    const c = sm.getChannelController();
    c.register(id, { ...entry.info, channel: 'structured', key: 'hub:' + id });
    c.states.get(id).phase = phase;
    if (phase === 'failed') {
      // 结束应用前，这个进程已经按移交退出过。不能再次终止同一进程。
      assert.equal(sm._handlePtyExit(id, handle, { exitCode: 19 }), false);
      assert.ok(entry.channelDetached && entry.confirmedExit);
    }
    const result = await sm.disposeGracefully({ drainTimeoutMs: 1100, logger: { error() {}, warn() {} } });
    assert.equal(result.safeToQuit, true);
    assert.equal(result.drainedPtyCount, 1);
    assert.equal(kills, phase === 'failed' ? 0 : 1);
    assert.equal(c.has(id), false);
    assert.deepEqual(closed, [], '退出应用不等于删除或手动休眠会话');
  });
}

test('DSH 退出确认必须来自同一进程，未收到时仍然阻止关闭', async () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager(), id = 'r3-quit-missing';
  const stale = { pid: 0, managedByChannel: true };
  const handle = { ...stale, kill() { setImmediate(() => sm._handlePtyExit(id, stale, { exitCode: 0 })); } };
  sm.sessions.set(id, { info: { id, kind: 'deepseek-acp', channelPrimary: 'structured', runtimeBackend: 'acp' }, pty: handle });
  const result = await sm.disposeGracefully({ drainTimeoutMs: 250, logger: { error() {}, warn() {} } });
  assert.equal(result.safeToQuit, false);
  assert.equal(sm.sessions.get(id)?.pty, handle);
  sm.onSessionSuspended = () => {};
  await sm._handlePtyExit(id, handle, { exitCode: 0 });
  assert.equal(sm.sessions.has(id), false);
});

test('② 交接中适配器自己 kill 结构化句柄：走移交专用退出，条目保留不当关会话；用户关会话照常删除', async () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const closed = [];
  sm.onSessionClosed = id => closed.push(id);
  const handle = { pid: 0, managedByChannel: true, closed: false, killing: false };
  sm.sessions.set('r3-dsh', { info: { id: 'r3-dsh', kind: 'deepseek-acp', channelPrimary: 'structured', runtimeBackend: 'acp' }, pty: handle, pendingTimers: [] });
  const c = sm.getChannelController();
  c.register('r3-dsh', { kind: 'deepseek-acp', channel: 'structured', channelPrimary: 'structured', key: 'hub:r3-dsh' });
  c.states.get('r3-dsh').phase = 'handing-off';
  assert.equal(sm._channelHandoffExit('r3-dsh', sm.sessions.get('r3-dsh'), handle), true);
  assert.equal(sm._handlePtyExit('r3-dsh', handle, { exitCode: 0 }), false);
  const entry = sm.sessions.get('r3-dsh');
  assert.ok(entry && entry.channelDetached, '条目保留，标记已脱离');
  assert.deepEqual(closed, []);
  // 非托管句柄（Claude 等）、用户关会话：不走这条分支
  assert.equal(sm._channelHandoffExit('r3-dsh', entry, { managedByChannel: false }), false);
  assert.equal(sm._channelHandoffExit('r3-dsh', { ...entry, closeRequestedAt: Date.now() }, handle), false);
  c.states.get('r3-dsh').phase = 'active';
  assert.equal(sm._channelHandoffExit('r3-dsh', entry, handle), false, '不在交接中不算');
  c.unregister('r3-dsh');
  sm.sessions.delete('r3-dsh');
});

test('② stopSessionForChannel：适配器已结束的托管句柄直接移交，不按进程结束共享宿主', async () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  let terminated = 0;
  sm._terminatePty = () => { terminated++; return true; };
  const handle = { pid: 0, managedByChannel: true, closed: true, killing: true };
  sm.sessions.set('r3-stop', { info: { id: 'r3-stop', kind: 'deepseek-acp' }, pty: handle, pendingTimers: [] });
  sm._channelResumeMeta = new Map();
  assert.equal(await sm.stopSessionForChannel('r3-stop', { timeoutMs: 1000 }), true);
  assert.equal(terminated, 0, '不再按句柄 / 进程结束');
  assert.ok(sm.sessions.get('r3-stop').channelDetached);
  sm.sessions.delete('r3-stop');
});

test('② 宿主接线：DSH / Codex 已接线；ACP 分支提前返回前登记通道；交接启动不自动 start；终端日志写回', () => {
  const wiring = read('core/session-channel-wiring.js');
  assert.match(wiring, /WIRED_FAMILIES = new Set\(\['claude', 'dsh', 'codex', \.\.\.require\('\.\/acp-cli-families'\)\.kinds\(\)\]\)/);
  assert.match(wiring, /acpSid: info\.acpSid \|\| undefined/);
  const sm = read('core/session-manager.js');
  const register = sm.indexOf("if (channelPlan.primary === 'structured') this._registerChannel(id, kind, info, ptyProcess, channelPlan");
  const early = sm.indexOf('return this._toPublic(info);', register);
  assert.ok(register > 0 && early > register, '登记在 ACP 分支 return 之前');
  assert.match(sm.slice(register, early), /this\._registerChannel\(id, kind, info, ptyProcess, channelPlan/);
  assert.match(sm.slice(register, early), /const adapterStarts = structuredDsh && Boolean\(opts\.channelRuntime\)/);
  assert.match(sm, /structuredFactory\(kind\)\(\{ (?:selection:[^}]+,\s*)?scope: dshScopeLaunch\.dshScope/);
  assert.match(sm, /terminalSessionOptions\(\), \.\.\.\(opts\.channelDsh \|\| \{\}\)/);
  assert.match(sm, /info\.dshTerminalLog = bound\.path/);
  const { channelLaunchOverrides, STRUCTURED_BACKEND } = require('../core/session-channel-host');
  assert.equal(STRUCTURED_BACKEND.codex, 'codex-app-server');
  assert.deepEqual(channelLaunchOverrides('structured', { resumeId: 'sid-1', dsh: { managedByChannel: true, terminalLog: 'x.jsonl' } }).channelDsh,
    { managedByChannel: true, terminalLog: 'x.jsonl' });
  assert.equal(channelLaunchOverrides('pty', {}).channelDsh, undefined);
});

test('③ 落盘与恢复：dshScope / dshTerminalLog / 命名 API 账号写进会话记录；恢复入口透传', () => {
  const store = require('../core/session-store');
  store.saveSessionFile('r3-persist', { id: 'r3-persist', kind: 'deepseek-acp', channelPrimary: 'structured', channel: 'structured',
    dshScope: 'd'.repeat(24), dshTerminalLog: path.join(TEMP, 'tui.jsonl'), cliApiProfileId: 'own-1', cliApiProfileLabel: '自有', cliApiRevision: 'e'.repeat(64) });
  const saved = store.loadSessionFile('r3-persist');
  assert.equal(saved.dshScope, 'd'.repeat(24));
  assert.equal(saved.dshTerminalLog, path.join(TEMP, 'tui.jsonl'));
  assert.equal(saved.cliApiProfileId, 'own-1');
  assert.equal(saved.cliApiRevision, 'e'.repeat(64));
  const meta = require('../core/session-capabilities').buildSessionResumeMeta(saved);
  assert.equal(meta.dshScope, 'd'.repeat(24));
  assert.equal(meta.cliApiProfileId, 'own-1');
  const { RESUME_META_FIELDS } = require('../main/ipc/persistence-handlers');
  for (const f of ['dshScope', 'dshTerminalLog']) assert.ok(RESUME_META_FIELDS.includes(f), f);
  const resume = read('main/ipc/resume-session-handlers.js');
  assert.match(resume, /meta\.companyRoute === 'local' \? \{ companyRoute: 'local' \}/);
  assert.match(resume, /cli-api-profiles'\)\.metadata\(meta\)/);
  assert.match(resume, /dsh-scope'\)\.dshLaunchOpts\(meta/);
  assert.match(resume, /channelDsh: meta\.channelDsh/);
  assert.match(resume, /deepseek-acp' \|\| require\('\.\.\/\.\.\/core\/acp-cli-families'\)\.isAcpCliKind\(base\) \? 'acpSid'/);
});

test('③ 启动中心与设置页：三家运行方式下拉按所选模型卡实时放行，读写结构化开关；设置页有 Codex 勾选', () => {
  const wc = read('renderer/workspace-controller.js');
  // 按所选模型卡判断：卡默认取当前窗口的 companyPick[kind]，建会话时传点「创建」时固定下来的那张（复审第 1 项补充）。
  assert.match(wc, /const structuredRunEligible = \(kind = selectedKind, pick = companyPick\[kind\]\) =>/);
  assert.match(wc, /\['company', 'gateway', 'own', 'api', 'local'\]\)\.includes\(pick\.source\)/);
  assert.match(wc, /ipcRenderer\.invoke\('session:set-structured-primary', \{ family, enabled \}\)/);
  assert.match(wc, /STRUCTURED_KIND_FAMILY = Object\.freeze\(\{ claude: 'claude', 'deepseek-acp': 'dsh', codex: 'codex', opencode: 'opencode', kimi: 'kimi', pi: 'pi', qwen: 'qwen', \.\.\.\(ZCODE_ON \? \{ glm: 'glm' \} : \{\}\) \}\)/);
  const html = read('renderer/index.html');
  assert.match(html, /id="cfg-structured-primary-codex"/);
  assert.deepEqual(require('../renderer/config-structured-primary').KINDS, ['claude', 'codeagent', 'dsh', 'codex', 'opencode', 'kimi', 'pi', 'qwen', 'glm']);
});
