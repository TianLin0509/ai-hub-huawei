'use strict';
// 2026-12-30：5.6.418 起型号不在目录里从「换成可用的」改成抛错，恢复、重启、分支、终端里重拉这些没有用户在场的路径接不住：
// 历史会话打不开、重启时卡片消失、在终端里敲 codex 整个软件退出。这里走真实的 SessionManager、恢复与会话 IPC，
// 只把终端进程换成假的（不起 CLI、不联网）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'model-offline-'));
const DATA = path.join(ROOT, 'data'), CWD = path.join(ROOT, 'work'), BIN = path.join(ROOT, 'bin'), HOME = path.join(ROOT, 'home');
for (const dir of [DATA, CWD, BIN, HOME]) fs.mkdirSync(dir, { recursive: true });
const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
Object.assign(process.env, { CLAUDE_HUB_DATA_DIR: DATA, AI_HUB_DATA_DIR: DATA, CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), CLAUDE_HUB_HOME_DIR: HOME });
process.env[pathKey] = BIN + path.delimiter + (process.env[pathKey] || '');
for (const name of ['claude', 'codex']) {
  fs.writeFileSync(path.join(BIN, name + '.cmd'), '@echo off\r\nexit /b 0\r\n');
  fs.writeFileSync(path.join(BIN, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}
const QWEN = path.join(ROOT, 'qwen'); fs.mkdirSync(QWEN);
fs.writeFileSync(path.join(QWEN, 'cli.js'), '');
fs.writeFileSync(path.join(QWEN, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.29.6' }));
process.env.AI_HUB_QWEN_PATH = path.join(QWEN, 'cli.js');

const catalog = require('../core/company-proxy/model-catalog.cjs');
const proxy = require('../core/company-model-proxy');
const gateway = require('../core/api-gateway');
const api = require('../core/company-api-config');
const store = require('../core/session-store');
const ptyHost = require('../core/pty-host');
const qwen = require('../core/qwen-acp-profile');
const company = require('../core/coding-model-policy').enabled() ? test : test.skip;
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async fn => { for (let i = 0; i < 400; i++) { if (fn()) return true; await wait(10); } return false; };

const OLD = 'GLM-5.2-WX', NEW = 'maas-glm-5-3-260814', FLASH = 'deepseek-v4.1-flash-1201';
const rows = ids => ids.map(id => ({ id, ...(id === NEW ? { label: 'GLM-5.3', menuId: 'GLM-5.3-Auto' } : {}) }));
const setCatalog = ids => (ids ? catalog.writeCache(DATA, { schema: 1, accounts: { personal: { models: rows(ids) } } })
  : fs.rmSync(catalog.cacheFile(DATA), { force: true }));
const online = () => setCatalog([OLD, FLASH]), offline = () => setCatalog([NEW, FLASH]);

class FakePty extends EventEmitter {
  constructor(env, args) { super(); this.pid = FakePty.pid++; this.env = env; this.args = args; this.writes = []; }
  onData(cb) { this.on('d', cb); return { dispose: () => this.off('d', cb) }; }
  onExit(cb) { this.on('x', cb); return { dispose: () => this.off('x', cb) }; }
  write(s) { this.writes.push(String(s)); }
  resize() {}
  kill() { setTimeout(() => this.emit('x', { exitCode: 0 }), 5); }
}
FakePty.pid = 6_300_000;

test.before(() => {
  proxy.ensureEndpoint(DATA);
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'proxy', model: '' }, codex: { backend: 'proxy', model: '' } },
    acp: { companyApi: { backend: 'proxy', model: '' } } }));
  require('../core/hub-config').clearConfigCache?.();
  require('../core/pi-cli-profile').nodeFor = () => process.execPath;
});
test.after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 句柄晚释放 */ } });

// 真实 SessionManager + 真实恢复与会话 IPC。
function hub(t) {
  const spawned = [];
  t.mock.method(ptyHost, 'spawnPty', (_m, _c, args, o) => { const p = new FakePty(o.env, args); spawned.push(p); for (const ms of [5, 60, 300, 900]) setTimeout(() => p.emit('d', 'PS D:\\work> '), ms); return p; });
  // DSH 的安装探测换掉，型号仍按真实线路解析。
  t.mock.method(require('../core/dsh-cli-profile'), 'buildDshCliOptions', (kind, opts) => {
    const route = proxy.dshRoute({ dataDir: DATA, sessionId: opts.id, model: opts.model });
    return { id: opts.id, kind, cwd: opts.cwd, home: path.join(HOME, 'dsh'), model: route.model, profileId: 'company-proxy:deepseek-acp', resumeId: opts.acpSid,
      launch: { command: process.execPath, args: ['dsh'], env: {}, cwd: opts.cwd, secrets: [] } };
  });
  const smod = require('../core/session-manager'); smod.clearSessionManagerConfigCache?.();
  const sm = new smod.SessionManager();
  const notices = [], sent = [];
  sm.on('session-notice', n => notices.push(n));
  sm.onSessionClosed = id => sent.push(['session-closed', id]);
  sm.onSessionSuspended = (id, _m, s) => sent.push(['session-suspended', id, s]);
  const send = (name, payload) => { sent.push([name, payload]); if (name === 'session-notice') notices.push(payload); };
  const kinds = require('../core/ai-kinds');
  const resumeSession = require('../main/ipc/resume-session-handlers').createResumeSessionHandler({ fs, os, path, getHookPort: () => 0, getHubDataDir: () => DATA,
    isClaudeFamily: kinds.isClaudeFamily, isCodexBaseKind: k => /^(?:codex|deepseek)(?:-resume)?$/.test(k), slotIds: [], scenes: {}, logger: { warn() {}, log() {} },
    findTranscriptByCCSessionId: () => null, findCodexRolloutBySid: () => null, defaultCodexSessionsRoot: path.join(HOME, 'sessions'),
    meetingManager: { getAllMeetings: () => [], getMeeting: () => null }, registerSessionForTap() {}, sendToRenderer: send, sessionManager: sm });
  const handles = {}, listeners = {};
  const ops = require('../main/ipc/session-handlers').registerSessionIpc({ handle: (n, fn) => { handles[n] = fn; }, on: (n, fn) => { listeners[n] = fn; } },
    { sessionManager: sm, sendToRenderer: send, registerSessionForTap() {}, resumeSession, dataDir: DATA });
  t.after(async () => { for (const id of [...sm.sessions.keys()]) { try { sm.closeSession(id); } catch { /* 已退出 */ } } await wait(40); try { sm.dispose(); } catch { /* 无 */ } });
  const offlineNotices = id => notices.filter(n => n.sessionId === id && /已下架，已改用/.test(n.message));
  return { sm, spawned, notices, sent, ops, handles, listeners, resumeSession, offlineNotices };
}

const SID = { claude: '49794f65-885a-4634-83d6-0000000000a1', codex: '01994f65-885a-7634-83d6-0000000000a2', 'deepseek-acp': '49794f65-885a-4634-83d6-0000000000a3', qwen: '49794f65-885a-4634-83d6-0000000000a4' };
const FIELD = { claude: 'ccSessionId', codex: 'codexSid', 'deepseek-acp': 'acpSid', qwen: 'acpSid' };
const named = (kind, id) => (kind === 'qwen' ? 'hub-company/' + id : id);
let seq = 0;
// 磁盘上一条老会话记录（下架前建的）。
function seed(kind, extra = {}) {
  const id = `old-${kind}-${++seq}`, model = named(kind, OLD);
  const meta = { hubId: id, kind, title: '老会话', cwd: CWD, agentRuntime: 'pty', currentModel: { id: model, displayName: OLD }, fixedModel: model, modelPinSource: 'user',
    [FIELD[kind]]: SID[kind].slice(0, -2) + String(10 + seq), lastRunStartedAt: 1, lastCompletedAt: 2,
    ...(kind === 'qwen' ? { acpProfileId: 'qwen:company' } : { companyRoute: 'proxy' }), ...extra };
  store.saveSessionFile(id, meta);
  return meta;
}
const modelOf = s => String(s.fixedModel).replace('hub-company/', '');
const commandOf = async p => { await until(() => /--model|cli\.js/.test(p.writes.join(''))); return p.writes.join(''); };

for (const kind of ['claude', 'codex', 'deepseek-acp', 'qwen']) {
  company(`${kind}：旧型号下架后，唤醒照常打开并改用同家族可用的，提示一行、记进会话记录；再唤醒不重复提示`, async t => {
    offline();
    const h = hub(t), meta = seed(kind);
    const s = await h.resumeSession(meta);
    assert.ok(s?.id, '会话打开了');
    assert.equal(modelOf(s), NEW);
    if (kind === 'claude') assert.equal(h.spawned[0].env.ANTHROPIC_MODEL, NEW);
    if (kind === 'codex') assert.match(await commandOf(h.spawned[0]), new RegExp(NEW));
    assert.ok(await until(() => h.offlineNotices(s.id).length));
    assert.equal(h.offlineNotices(s.id)[0].message, `原来的模型 ${OLD} 已下架，已改用 ${NEW}。`);
    const saved = store.loadSessionFile(s.id);
    assert.equal(modelOf(saved), NEW);
    assert.equal(String(saved.currentModel?.id || saved.fixedModel).replace('hub-company/', ''), NEW, '当前模型同步更新');
    // 休眠后再唤醒
    if (!h.sm.getSession(s.id)[FIELD[kind]]) h.sm.updateSessionMeta(s.id, { [FIELD[kind]]: meta[FIELD[kind]] });
    h.sm.closeSession(s.id); assert.ok(await until(() => !h.sm.sessions.has(s.id)));
    const again = await h.resumeSession({ ...meta, ...saved, hubId: s.id });
    await wait(30);
    assert.equal(modelOf(again), NEW);
    assert.equal(h.offlineNotices(s.id).length, 1, '同一会话只提示一次');
  });

  company(`${kind}：运行中的会话型号下架后点「重启」，接着原会话、换成可用的`, async t => {
    online();
    const h = hub(t), meta = seed(kind);
    const s = await h.resumeSession(meta);
    assert.equal(modelOf(s), OLD);
    h.sm.updateSessionMeta(s.id, { lastRunStartedAt: 1, lastCompletedAt: 2 });
    if (!h.sm.getSession(s.id)[FIELD[kind]]) h.sm.updateSessionMeta(s.id, { [FIELD[kind]]: meta[FIELD[kind]] });
    offline();
    if (kind === 'deepseek-acp') Object.assign(h.sm.sessions.get(s.id).info.nativeRuntime ||= {}, { connection: 'connected', state: 'idle' });
    const fresh = await h.ops.restartSession(s.id);
    assert.notEqual(fresh?.ok, false, fresh?.message);
    assert.equal(modelOf(h.sm.getSession(s.id)), NEW);
    assert.equal(h.sm.getSession(s.id)[FIELD[kind]], meta[FIELD[kind]], '还是原来那段对话');
    assert.ok(await until(() => h.offlineNotices(s.id).length === 1));
    assert.ok(!h.sent.some(([name]) => name === 'session-closed'), '卡片没有被当成关闭');
  });
}

// 卡片（ACP / 结构化）会话：旧进程的启动参数里还是旧型号，原地重连后每次发送都会被拒。
for (const [kind, backend, extra] of [['deepseek-acp', 'acp', { companyRoute: 'proxy' }], ['qwen', 'acp', { acpProfileId: 'qwen:company' }],
  ['claude', 'claude-stream-json', { companyRoute: 'proxy' }], ['codex', 'codex-app-server', { companyRoute: 'proxy' }]]) {
  company(`${kind} 卡片：型号没下架照旧原地重连；下架了改走休眠后恢复；不让休眠时退回重连，不会变成重启不了`, async () => {
    const calls = [];
    const s = { id: 'card', kind, cwd: CWD, runtimeBackend: backend, fixedModel: named(kind, OLD), currentModel: { id: named(kind, OLD) }, [FIELD[kind]]: SID[kind], acpCapabilities: { loadSession: true }, ...extra };
    const native = { reconnect: async () => { calls.push('reconnect'); } };
    let live = true, refuse = false;
    const sm = { getSession: () => (live ? s : null), hasLiveSession: () => live, on() {}, emit() {}, updateSessionMeta() {},
      getNativeSession: () => (kind === 'claude' ? null : native), getNativeClaude: () => (kind === 'claude' ? native : null),
      suspendSession: () => { if (refuse) return { ok: false, error: 'native-turn-unfinished', message: '状态待核对' }; calls.push('suspend'); live = false; return { ok: true }; } };
    const api2 = require('../main/ipc/session-handlers').registerSessionIpc({ handle() {}, on() {} }, { sessionManager: sm, sendToRenderer() {}, registerSessionForTap() {},
      resumeSession: async () => { calls.push('resume'); live = true; return s; } });
    online(); await api2.restartSession('card'); assert.deepEqual(calls.splice(0), ['reconnect']);
    offline(); await api2.restartSession('card'); assert.deepEqual(calls.splice(0), ['suspend', 'resume']);
    refuse = true; const r = await api2.restartSession('card'); assert.deepEqual(calls.splice(0), ['reconnect']); assert.notEqual(r?.ok, false);
  });
}

for (const kind of ['claude', 'codex', 'deepseek-acp']) {
  company(`${kind}：对型号已下架的会话点「分支」，分支照常建出并改用可用的`, async t => {
    offline();
    const h = hub(t);
    const source = { id: 'src-' + kind, kind, title: '源', cwd: CWD, status: 'idle', agentRuntime: 'pty', companyRoute: 'proxy', fixedModel: OLD, currentModel: { id: OLD }, [FIELD[kind]]: SID[kind],
      ...(kind === 'deepseek-acp' ? { runtimeBackend: 'acp', acpCapabilities: { sessionCapabilities: { fork: true } } } : {}) };
    h.sm.prepareCodexFork = null;
    const get = h.sm.getSession.bind(h.sm);
    t.mock.method(h.sm, 'getSession', id => (id === source.id ? source : get(id)));
    if (kind === 'deepseek-acp') { const native = h.sm.getNativeSession.bind(h.sm); t.mock.method(h.sm, 'getNativeSession', id => (id === source.id ? { fork: async () => ({ sessionId: 'forked' }) } : native(id))); }
    const r = await h.handles['fork-session'](null, { sourceSessionId: source.id });
    assert.equal(r.ok, true, r.message);
    assert.equal(modelOf(r.session), NEW);
    assert.ok(await until(() => h.offlineNotices(r.session.id).length === 1));
    assert.equal(source.fixedModel, OLD, '源会话不动');
  });
}

company('Codex 退回 PowerShell 后敲 codex：重拉时换成可用的，不把主进程带崩，只提示一次', async t => {
  online();
  const h = hub(t), meta = seed('codex');
  const s = await h.resumeSession(meta);
  offline();
  const p = h.sm.sessions.get(s.id).pty, before = p.writes.length;
  h.sm.sessions.get(s.id).ringBuffer = 'PS D:\\work> ';
  assert.doesNotThrow(() => h.listeners['terminal-input'](null, { sessionId: s.id, data: 'codex\r' }));
  assert.ok(await until(() => p.writes.slice(before).join('').includes(`--model '${NEW}'`)), p.writes.slice(before).join(''));
  assert.equal(modelOf(h.sm.getSession(s.id)), NEW);
  h.sm.relaunchCli(s.id);
  assert.equal(h.offlineNotices(s.id).length, 1);
});

company('Claude 终端原地重拉：环境与命令行都换成可用的', async t => {
  online();
  const h = hub(t), s = await h.resumeSession(seed('claude'));
  offline();
  const p = h.sm.sessions.get(s.id).pty, before = p.writes.length;
  assert.equal(h.sm.relaunchCli(s.id), true);
  assert.ok(await until(() => p.writes.slice(before).join('').includes(NEW)), p.writes.slice(before).join(''));
  assert.equal(modelOf(h.sm.getSession(s.id)), NEW);
  assert.equal(h.offlineNotices(s.id).length, 1);
});

company('千问终端原地重拉：按同一套规则换，提示一次', async t => {
  online();
  const h = hub(t), s = await h.resumeSession(seed('qwen'));
  offline();
  const p = h.sm.sessions.get(s.id).pty, before = p.writes.length;
  assert.equal(h.sm.relaunchCli(s.id), true, JSON.stringify(h.notices));
  assert.ok(await until(() => p.writes.slice(before).join('').includes(NEW)));
  assert.equal(modelOf(h.sm.getSession(s.id)), NEW);
  assert.equal(h.offlineNotices(s.id).length, 1);
});

test('终端输入处理抛错：不冒到主进程，只在这个会话里提示', t => {
  const h = hub(t);
  t.mock.method(console, 'error', () => {});
  t.mock.method(h.sm, 'writeToSession', () => { throw new Error('反代还没准备好'); });
  assert.doesNotThrow(() => h.listeners['terminal-input'](null, { sessionId: 'x', data: 'codex\r', userStop: false }));
  const n = h.notices.at(-1);
  assert.equal(n.sessionId, 'x');
  assert.match(n.message, /反代还没准备好/);
});

test('重启走「关掉再新建」时新会话没建成：返回原因，旧卡片收为休眠留下，不发会话关闭', async t => {
  const h = hub(t);
  const s = await h.sm.createSession('powershell', { cwd: CWD, title: '命令行' });
  t.mock.method(h.sm, '_createSession', () => { throw new Error('synthetic-create-failed'); });
  const r = await h.ops.restartSession(s.id);
  assert.equal(r.ok, false);
  assert.match(r.message, /原会话卡片还在.*synthetic-create-failed/);
  assert.ok(await until(() => h.sent.some(([n]) => n === 'session-suspended')));
  assert.ok(!h.sent.some(([n]) => n === 'session-closed'), '界面没有收到会话关闭');
  assert.equal(h.sent.find(([n]) => n === 'session-suspended')[2].status, 'dormant');
});

test('普通 PowerShell 终端点「重启」：等旧终端退出后按同一编号建出新的，卡片不消失', async t => {
  const h = hub(t);
  const s = await h.sm.createSession('powershell', { cwd: CWD, title: '命令行' }), first = h.sm.sessions.get(s.id).pty;
  const r = await h.ops.restartSession(s.id);
  assert.equal(r.id, s.id, r.message);
  assert.notEqual(h.sm.sessions.get(s.id).pty, first);
  assert.ok(!h.sent.some(([n]) => n === 'session-closed'));
});

test('用户自己关会话不受影响：照旧是关闭', async t => {
  const h = hub(t);
  const s = await h.sm.createSession('powershell', { cwd: CWD, title: '命令行' });
  h.sm.closeSession(s.id);
  assert.ok(await until(() => h.sent.some(([n]) => n === 'session-closed')));
  assert.ok(!h.sent.some(([n]) => n === 'session-suspended'));
});

for (const kind of ['claude', 'codex', 'deepseek-acp', 'qwen']) {
  company(`${kind}：当场点名不存在的型号新建，报错说明可选型号，不建会话、已有会话不受影响`, async t => {
    offline();
    const h = hub(t);
    const kept = await h.sm.createSession('powershell', { cwd: CWD, title: '别的会话' });
    await assert.rejects(async () => h.handles['create-session'](null, { kind, opts: { cwd: CWD, model: named(kind, 'glm-9.9'), strictModel: true, channelPrimary: 'none' } }),
      e => e.code === 'MODEL_NOT_IN_CATALOG' && e.message.includes('glm-9.9') && e.message.includes(NEW));
    assert.deepEqual([...h.sm.sessions.keys()], [kept.id]);
  });
}

company('没说是当场点名的新建（群聊成员、后台功能等）：不报错，换成可用的并提示', async t => {
  offline();
  const h = hub(t);
  const s = await h.sm.createSession('claude', { cwd: CWD, model: OLD, channelPrimary: 'none' });
  assert.equal(modelOf(s), NEW);
  assert.ok(await until(() => h.offlineNotices(s.id).length === 1));
  const plain = await h.sm.createSession('claude', { cwd: CWD, channelPrimary: 'none' });
  await wait(20);
  assert.equal(modelOf(plain), NEW);
  assert.equal(h.offlineNotices(plain.id).length, 0, '没选过型号的不提示');
});

company('本机没有任何目录：不判断下架，型号原样往下传，给工具的模型表也带上它，不提示', async t => {
  setCatalog(null);
  assert.deepEqual(proxy.chooseLaunchModel(NEW, { dataDir: DATA }), { id: NEW, retired: '' });
  assert.equal(proxy.launchModel('claude-haiku-4-5', { dataDir: DATA }), OLD, '框架自己的后台名仍用默认');
  assert.ok(proxy.dshRoute({ dataDir: DATA, sessionId: 'x', model: NEW }).providerConfig.models.some(m => m.id === NEW));
  const config = require('../core/hub-config').getConfig();
  const launch = qwen.resolveLaunch({ id: 'cold', model: 'hub-company/' + NEW }, config, DATA, process.env);
  assert.equal(launch.modelId, NEW); assert.equal(launch.modelChange, null); assert.ok(launch.route.models.includes(NEW));
  assert.doesNotThrow(() => api.assertLaunchConfigured('claude', config, { model: NEW, strictModel: true }));
  const h = hub(t), s = await h.sm.createSession('codex', { cwd: CWD, model: NEW, channelPrimary: 'none' });
  await wait(20);
  assert.equal(modelOf(s), NEW); assert.equal(h.notices.filter(n => /已下架/.test(n.message)).length, 0);
  const list = JSON.parse(fs.readFileSync(path.join(proxy.codexHome(DATA), 'company-model-catalog.json'), 'utf8')).models.map(m => m.slug);
  assert.ok(list.includes(NEW));
});

test('换哪个：同版本优先，其次同家族更新的，再次同家族最高的，没有同家族用线路默认；分流小模型不抢', () => {
  const pick = (name, ids) => catalog.closestModel(name, ids.map(x => (typeof x === 'string' ? { id: x } : x)));
  assert.equal(pick('deepseek-v4.1-flash-1017', [NEW, 'deepseek-v4.1-pro-1201', FLASH]), FLASH);
  assert.equal(pick('GLM-5.2-WX', ['glm-5.4', 'glm-5.3']), 'glm-5.3');
  assert.equal(pick('glm-6.0', [FLASH, 'glm-5.3', 'glm-5.4']), 'glm-5.4');
  assert.equal(pick('deepseek-v5.0-flash', [OLD, FLASH]), FLASH, '以前会换到别的家族');
  assert.equal(pick('kimi-k3', [FLASH, NEW]), NEW);
  assert.equal(pick('GLM-5.2-WX', [{ id: 'glm-5.2-air', routeOnly: true }, { id: NEW }]), NEW);
});

test('家族和版本只写在菜单名里的型号也认得出来', t => {
  t.after(offline);
  catalog.writeCache(DATA, { schema: 1, accounts: { personal: { models: [{ id: 'internal-a', menuId: 'GLM-5.3-Auto' }, { id: 'internal-b', menuId: 'DeepSeek-V4.1-Flash' }] } } });
  assert.equal(proxy.launchModel('deepseek-v4.0-flash-1017', { dataDir: DATA }), 'internal-b');
  assert.equal(proxy.launchModel(OLD, { dataDir: DATA }), 'internal-a');
});

// ---- 网关 ----
function setGateway(models, model = '') {
  fs.mkdirSync(path.dirname(gateway.file(DATA)), { recursive: true });
  gateway.writeRaw(DATA, { baseURL: gateway.DEFAULT_BASE_URL, encryptedKey: 'dGVzdA==', models, model });
}
company('网关没有推荐型号、DSH 没选过型号：六家工具的网关线路都在，DSH 用网关当前默认；会话目录算法不变', t => {
  t.after(() => fs.rmSync(gateway.file(DATA), { force: true }));
  setGateway(['deepseek-v4.1-flash-1017', 'glm-5.3']);
  const config = api.applyCompanyConfig({}, { acp: { companyApi: { backend: 'proxy', upstream: 'gateway' } } });
  for (const name of ['pi-cli-profile', 'opencode-cli-profile', 'qwen-acp-profile', 'zcode-acp-profile', 'kimi-acp-profile', 'hermes-cli-profile']) {
    const list = require('../core/' + name).availableRoutes(config, {}, { dataDir: DATA });
    assert.deepEqual(list.find(r => r.id === 'company')?.models, ['deepseek-v4.1-flash-1017', 'glm-5.3'], name);
  }
  assert.equal(proxy.dshRoute({ dataDir: DATA, sessionId: 'd', model: config.dshApiModel, gateway: true }).model, gateway.read(DATA).model);
  assert.equal(qwen.resolveLaunch({ id: 'q', model: 'hub-company/glm-5.3' }, config, DATA, {}).modelId, 'glm-5.3');
  assert.equal(qwen.resolveLaunch({ id: 'q', model: 'hub-company/glm-5.2' }, config, DATA, {}).modelId, 'glm-5.3', '网关下架的也换同家族');
  const { dshCardScope } = require('../core/card-run-mode');
  assert.equal(dshCardScope(config, {}), dshCardScope({ ...config, dshApiModel: gateway.PREFERRED_MODEL }, {}), '老会话的记录目录不变');
  // 用户存过、后来下架的首选也不抹掉线路
  const saved = { ...config, dshApiModel: 'glm-5.1' };
  assert.equal(require('../core/pi-cli-profile').availableRoutes(saved, {}, { dataDir: DATA }).length, 1);
});
company('网关会话的型号下架：默认换同家族的并告知；当场点名报错', () => {
  setGateway(['glm-5.3', 'deepseek-v4.1-flash'], 'deepseek-v4.1-flash');
  assert.deepEqual(gateway.chooseModel(DATA, 'glm-5.2'), { id: 'glm-5.3', retired: 'glm-5.2' });
  assert.deepEqual(gateway.chooseModel(DATA, 'claude-haiku-4-5'), { id: 'deepseek-v4.1-flash', retired: '' });
  assert.throws(() => proxy.launchModel('glm-5.2', { gateway: true, dataDir: DATA, strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
  fs.rmSync(gateway.file(DATA), { force: true });
});

// ---- 全局旧默认、外部命令行、招募、首次目录 ----
company('全局存着已下架的旧默认：显式选新型号、默认新建、小队后端检查、外部命令行都不被拦；当场点名旧型号仍报错', t => {
  offline();
  const raw = { providers: { claude: { backend: 'proxy', model: OLD } } };
  const config = api.applyCompanyConfig({}, raw);
  for (const opts of [{ model: NEW }, { model: NEW, strictModel: true }, {}, { model: OLD }]) assert.doesNotThrow(() => api.assertLaunchConfigured('claude', config, opts));
  assert.throws(() => api.assertLaunchConfigured('claude', config, { model: OLD, strictModel: true }), { code: 'MODEL_NOT_IN_CATALOG' });
  const [row] = require('../main/team/backends').listTeamBackends({ config, dataDir: DATA, kinds: ['claude'],
    deps: { locator: { peek: () => ({ verdict: 'ok' }) }, readRaw: () => raw, kindAllowed: () => true } });
  assert.equal(row.ready, true); assert.equal(row.defaultModel, NEW);
  const ext = require('../core/external-cli-proxy'), file = path.join(DATA, 'company-model-proxy', ext.STATE_FILE);
  t.after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, enabled: true, model: OLD, account: 'auto' }));
  assert.match(ext.connectionSnippet(DATA), new RegExp('MODEL=' + NEW));
});
company('千问点名菜单名、简写：和另外三家解析成同一个型号', () => {
  offline();
  const config = require('../core/hub-config').getConfig();
  for (const name of ['glm-5.3', 'GLM-5.3-Auto', NEW, 'hub-company/glm-5.3']) {
    const r = qwen.resolveLaunch({ id: 'n', model: name, strictModel: true }, config, DATA, process.env);
    assert.equal(r.modelId, NEW, name); assert.equal(r.modelChange, null);
  }
});
company('招募时指定公司来源：工具自己全局没走反代也能入队，没装的仍不行', () => {
  const sources = require('../core/coding-team-sources');
  const list = [{ id: 'free_api', label: '免费 API', models: ['glm-5.3'], defaultModel: 'glm-5.3' }];
  const local = { kind: 'deepseek-acp', installed: true, companyRoute: false, ready: false, models: [], unavailableReason: 'DSH 还没选模型来源' };
  const got = sources.forBackend(local, list, 'free_api');
  assert.equal(got.ready, true); assert.deepEqual(got.models, ['glm-5.3']); assert.equal(got.companyRoute, true);
  assert.equal(sources.forBackend({ ...local, installed: false }, list, 'free_api').ready, false);
  assert.equal(sources.forBackend(local, list, 'gone').ready, false);
  assert.equal(sources.forBackend(local, list, '').ready, false, '没指定来源照旧看它自己的线路');
});
test('启动公司线路：只有本机没有目录时才等首次目录', () => {
  const src = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(src, /const firstCatalogWait = \(\) => \(\{ waitForCatalog: !require\('\.\/core\/company-proxy\/model-catalog\.cjs'\)\.hasCatalog\(getHubDataDir\(\)\) \}\)/);
  assert.equal(src.match(/companyProxyService\.ensureReady\(firstCatalogWait\(\)\)/g).length, 2);
  setCatalog(null); assert.equal(catalog.hasCatalog(DATA), false);
  catalog.writeCache(DATA, { schema: 1, accounts: { personal: { models: [] } } }); assert.equal(catalog.hasCatalog(DATA), false, '空目录不算有');
  offline(); assert.equal(catalog.hasCatalog(DATA), true);
});
company('群聊成员详细配置当场换成已下架的型号：不保存，说明可选的', async () => {
  offline();
  const meeting = { id: 'g1', groupChat: true, subSessions: ['m-s1'], slotSpecs: [{ memberId: 'm1', kind: 'claude', model: NEW }] }, handles = {};
  store.saveSessionFile('m-s1', { hubId: 'm-s1', kind: 'claude', cwd: CWD, companyRoute: 'proxy', fixedModel: NEW });
  require('../main/ipc/meeting-create-handlers').registerMeetingCreateIpc({ handle: (n, fn) => { handles[n] = fn; } }, { meetingManager: { getMeeting: () => meeting, setSlotSpecs: (_i, s) => { meeting.slotSpecs = s; } },
    sendToRenderer() {}, logger: { warn() {} }, sessionManager: { getSession: () => null } });
  const save = model => handles['meeting-member:update-spec'](null, { meetingId: 'g1', index: 0, changed: ['model'], spec: { kind: 'claude', model } });
  const bad = await save('glm-9.9');
  assert.equal(bad.ok, false); assert.match(bad.message, /glm-9\.9/); assert.match(bad.message, new RegExp(NEW));
  assert.equal(store.loadSessionFile('m-s1').pendingModel, undefined);
  assert.equal((await save(FLASH)).ok, true);
});
