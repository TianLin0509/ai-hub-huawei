'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

class FakeAppServer extends EventEmitter {
  constructor(reply) { super(); this.reply = reply; this.closed = false; this.calls = []; this.serverRequests = new Map(); this.proc = null; }
  async start() { return {}; }
  async request(method, params) { this.calls.push({ method, params }); return this.reply(method, params) || {}; }
  async notify() {}
  async respond() {}
  async rejectRequest() {}
  rejectOrphans() {}
  close() { this.closed = true; }
  async waitForExit() {}
}

function codexSession(extra, reply) {
  const { CodexNativeSession } = require('../core/codex-native-session');
  const home = tmp('r3-codex-');
  const client = new FakeAppServer(reply);
  const session = new CodexNativeSession({
    id: 'r3-' + Math.random().toString(16).slice(2), cwd: home, env: { CODEX_HOME: home, CLAUDE_HUB_DATA_DIR: home },
    ownershipHome: home, exclusiveSession: true, clientFactory: () => client,
    threadParams: { cwd: home, model: 'own-model', config: { model_reasoning_effort: 'max' } },
    turnParams: { model: 'own-model', effort: 'max' }, ...extra,
  });
  session.on('diagnostic', () => {});
  session.on('action-error', () => {});
  return { session, client };
}

// 自有接口上游把 max 映射成 medium：thread/start 回报的生效思考档与请求不一致。
const startReply = method => method === 'thread/start'
  ? { thread: { id: 'thread-r3', turns: [], cwd: os.tmpdir() }, model: 'own-model', reasoningEffort: 'medium' } : null;

test('自有 API / 网关（effortAdvisory）：生效思考档与请求不一致时不置配置错误，发送不被锁死', async () => {
  const { session } = codexSession({ effortAdvisory: true }, startReply);
  await session.start();
  assert.equal(session.threadId, 'thread-r3');
  assert.equal(session.runtime.configurationError, null);
  session.kill();
});

test('官方 OpenAI 线路（未标 effortAdvisory）：思考档不一致仍按原规则暂停发送', async () => {
  const { session } = codexSession({}, startReply);
  await session.start();
  assert.match(String(session.runtime.configurationError || ''), /思考档/);
  session.kill();
});

test('结构化会话报告实际传输方式；热附着时终端发起的审批留在终端', async () => {
  const { session, client } = codexSession({ effortAdvisory: true }, startReply);
  client.activeTransport = 'ws';
  await session.start();
  assert.equal(session.runtime.transport, 'ws');
  assert.equal(session.runtime.hotAttachAvailable, true);
  session.setTerminalAttached(true);
  client.emit('server-request', { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-r3', turnId: 'terminal-turn' } });
  assert.equal(session.runtime.terminalApprovalPending, true);
  session.setTerminalAttached(false);
  assert.equal(session.runtime.terminalApprovalPending, false);
  session.kill();
});

test('自有接口 CODEX_HOME：写 api-model-catalog.json 与 model_catalog_json，每个模型含 low/medium/high 思考档', () => {
  const home = tmp('r3-api-home-');
  require('../core/codex-api-home').writeCodexApiHome(home, { baseUrl: 'http://127.0.0.1:9/v1', model: 'm-a', modelList: ['m-a', 'm-b'], requiresAuth: false });
  const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  const catalogFile = path.join(home, 'api-model-catalog.json');
  assert.match(toml, new RegExp('model_catalog_json = "' + catalogFile.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
  const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  assert.deepEqual(catalog.models.map(m => m.slug), ['m-a', 'm-b']);
  for (const m of catalog.models) {
    const levels = m.supported_reasoning_levels.map(l => l.effort);
    for (const want of ['low', 'medium', 'high']) assert.ok(levels.includes(want), m.slug + ' 缺 ' + want);
  }
});

test('官方 OpenAI Key（不传 modelList）：不写模型目录，沿用 Codex 自带目录', () => {
  const home = tmp('r3-api-home-');
  require('../core/codex-api-home').writeCodexApiHome(home, { baseUrl: 'https://example.invalid/v1', model: 'm-a' });
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), /model_catalog_json/);
  assert.equal(fs.existsSync(path.join(home, 'api-model-catalog.json')), false);
});

test('app-server 启动：环境无条件注入 NO_PROXY=127.0.0.1（系统 HTTP 代理不劫持本机 WS 握手），子进程隐藏窗口', async () => {
  const { CodexAppServerClient } = require('../main/codex-app-server-client');
  let seen = null;
  const fakeSpawn = (command, args, options) => {
    seen = { command, args, options };
    const proc = new EventEmitter();
    for (const name of ['stdin', 'stdout', 'stderr']) { proc[name] = new EventEmitter(); proc[name].write = () => true; proc[name].end = () => {}; }
    proc.pid = 0; proc.exitCode = 1; proc.signalCode = null; proc.kill = () => {};
    setImmediate(() => proc.emit('exit', 1, null));
    return proc;
  };
  const client = new CodexAppServerClient({ cwd: os.tmpdir(), spawn: fakeSpawn, transport: 'stdio',
    env: { PATH: process.env.PATH, HTTP_PROXY: 'http://proxy.invalid:8080', NO_PROXY: 'example.invalid' },
    launch: { command: 'codex', args: [] } });
  client.on('diagnostic', () => {});
  client.on('disconnect', () => {});
  await client.start().catch(() => {});
  assert.ok(seen, 'app-server 已尝试启动');
  assert.equal(seen.options.windowsHide, true);
  for (const name of ['NO_PROXY', 'no_proxy']) {
    const parts = String(seen.options.env[name] || '').split(',');
    assert.ok(parts.includes('127.0.0.1'), name + ' 含 127.0.0.1');
    assert.ok(parts.includes('localhost'), name + ' 含 localhost');
  }
  assert.ok(String(seen.options.env.NO_PROXY).split(',').includes('example.invalid'), '保留用户原有 NO_PROXY');
});

test('热附着参数：--remote 指向本机 WS，令牌走环境变量，环境含 NO_PROXY', () => {
  const { CodexAppServerClient } = require('../main/codex-app-server-client');
  const client = new CodexAppServerClient({ cwd: os.tmpdir() });
  client.socket = {}; client.endpoint = 'ws://127.0.0.1:45678'; client.connectionToken = 'sekret-9f3a';
  const remote = client.remoteAttachment();
  assert.deepEqual(remote.args.slice(0, 2), ['--remote', 'ws://127.0.0.1:45678']);
  assert.equal(remote.env.AI_HUB_CODEX_REMOTE_TOKEN, 'sekret-9f3a');
  assert.ok(String(remote.env.NO_PROXY).split(',').includes('127.0.0.1'));
  assert.doesNotMatch(remote.args.join(' '), /sekret-9f3a/, '令牌不出现在命令行');
});

test('Codex 适配器已接入：热附着、原生 id、不支持的斜杠命令', () => {
  const adapter = require('../core/channel/adapters/codex');
  assert.equal(adapter.kind, 'codex');
  assert.equal(adapter.hotAttach, true);
  assert.equal(adapter.nativeId({ codexSid: 'abc' }), 'abc');
  assert.equal(adapter.unsupportedInStructured('/logout'), true);
  assert.equal(adapter.unsupportedInStructured('hello'), false);
});

test('同一 Hub 的写权登记有异步版（先预查旧持有者，再登记）', async () => {
  const own = require('../core/native-session-ownership');
  assert.equal(typeof own.claimThreadAsync, 'function');
  const home = tmp('r3-own-');
  const lease = await own.claimThreadAsync({ ownershipHome: home, id: 'hub-1' }, 'thread-x', process.pid);
  assert.equal(lease.threadId, 'thread-x');
  own.releaseThread(lease);
});
