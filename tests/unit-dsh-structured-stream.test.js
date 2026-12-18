'use strict';
// 黄区实测 DSH ACP 每条消息只在写完后推 1 个整段 agent_message_chunk（10 段流 → 1 个，3 次里 3 次），
// 所以结构化宿主加只读插件把增量帧写到文件，宿主按会话分发，卡片先显示临时文本、整段到达后以整段为准。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const acp = require('../core/acp-profiles');
const proxy = require('../core/company-model-proxy');
const { DshCardHost, HostedAcpClient, structuredHostScope } = require('../core/dsh-card-host');
const { DshCardSession } = require('../core/dsh-card-session');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeAcp extends EventEmitter {
  constructor(handlers = {}) { super(); this.calls = []; this.incoming = new Set(); this.proc = { pid: 4321 }; this.closed = false; this.handlers = handlers; this.n = 0; }
  async start() { return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } }; }
  request(method, params) {
    this.calls.push([method, params]);
    if (this.handlers[method]) return Promise.resolve().then(() => this.handlers[method](params, this));
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-' + (++this.n) });
    return Promise.resolve({});
  }
  notify() { return Promise.resolve(); }
  respond() { return Promise.resolve(); }
  close() { if (!this.closed) { this.closed = true; this.emit('disconnect', new Error('closed')); } }
  update(sessionId, update) { this.emit('notification', { method: 'session/update', params: { sessionId, update } }); }
}

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

function setup({ managed = true, streamLog } = {}) {
  const prompt = deferred();
  const fake = new FakeAcp({ 'session/prompt': () => prompt.promise });
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => fake, idleCloseMs: 10 });
  host.setLaunch({ command: 'x', env: streamLog ? { AI_HUB_DSH_STREAM_LOG: streamLog } : {} });
  host.retain();
  const session = new DshCardSession({ id: 'hub-1', kind: 'deepseek-acp', cwd: os.tmpdir(), host, permissionPolicy: 'bypass', defaultMode: null, managedByChannel: managed });
  return { fake, host, session, prompt };
}

const frame = (sessionId, f, at = Date.now()) => ({ type: 'stream', sessionId, at, frame: f });
const delta = (attemptId, text, type = 'text-delta') => ({ type: 'chunk', attemptId, chunk: { type, text } });
const liveItems = session => [...session.items.values()].filter(i => i.live);

test('回合中按增量帧逐字显示；整段 chunk 到达后临时文本删掉、以整段为准', async () => {
  const { fake, host, session, prompt } = setup();
  await session.start();
  session._send('写三行').catch(() => {});
  await wait(5);
  const sid = session.threadId, client = session.client;
  let refreshes = 0;
  session.on('items', () => refreshes++);
  client.emit('stream', frame(sid, { type: 'start', attemptId: 'a1' }));
  client.emit('stream', frame(sid, delta('a1', '想想', 'reasoning-delta')));
  client.emit('stream', frame(sid, delta('a1', '第一行')));
  client.emit('stream', frame(sid, delta('a1', '\n第二行')));
  assert.deepEqual(liveItems(session).map(i => [i.type, i.text]), [['reasoning', '想想'], ['agentMessage', '第一行\n第二行']]);
  assert.equal(refreshes, 3, '每个增量都刷新卡片');
  client.emit('stream', frame(sid, { type: 'end', attemptId: 'a1' }));
  fake.update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想想' } });
  fake.update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '第一行\n第二行\n第三行' } });
  assert.deepEqual(liveItems(session), []);
  const messages = [...session.items.values()].filter(i => i.type === 'agentMessage');
  assert.deepEqual(messages.map(i => i.text), ['第一行\n第二行\n第三行'], '没有重复文本');
  prompt.resolve({ stopReason: 'end_turn' });
  await wait(5);
  session.kill(); host.stop();
});

test('帧文件读取延迟：整段落定之后才读到的旧帧不再显示；下一次请求的新帧照常显示', async () => {
  const { fake, host, session, prompt } = setup();
  await session.start();
  session._send('hi').catch(() => {});
  await wait(5);
  const sid = session.threadId, client = session.client;
  const before = Date.now() - 50;
  fake.update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '整段' } });
  client.emit('stream', frame(sid, { type: 'start', attemptId: 'old' }, before));
  client.emit('stream', frame(sid, delta('old', '整段'), before));
  assert.deepEqual(liveItems(session), []);
  await wait(5);
  client.emit('stream', frame(sid, { type: 'start', attemptId: 'next' }, Date.now() + 1));
  client.emit('stream', frame(sid, delta('next', '工具之后')));
  assert.deepEqual(liveItems(session).map(i => i.text), ['工具之后']);
  prompt.resolve({ stopReason: 'end_turn' });
  await wait(5);
  assert.deepEqual(liveItems(session), [], '回合结束不留临时项');
  const turn = [...session.history.values()].at(-1);
  assert.equal(turn.items.some(i => i.live), false, '临时项不进存档');
  session.kill(); host.stop();
});

test('别的会话的帧、没有回合在跑时的帧都不显示', async () => {
  const { host, session } = setup();
  await session.start();
  session.client.emit('stream', frame(session.threadId, { type: 'start', attemptId: 'a' }));
  session.client.emit('stream', frame(session.threadId, delta('a', 'x')));
  assert.deepEqual(liveItems(session), []);
  session.kill(); host.stop();
});

test('managedByChannel=false：旧卡片会话不接实况帧', async () => {
  const { host, session } = setup({ managed: false });
  await session.start();
  assert.equal(session.client.listenerCount('stream'), 0);
  session.kill(); host.stop();
});

test('宿主读增量帧文件并按会话 id 分发；旧启动参数不带旁路时不读文件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'stream.jsonl');
  const fake = new FakeAcp();
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => fake, idleCloseMs: 10 });
  host.setLaunch({ command: 'x', env: { AI_HUB_DSH_STREAM_LOG: log } });
  host.retain();
  const a = new HostedAcpClient(host, { strict: true }), b = new HostedAcpClient(host, { strict: true });
  await a.start(); await b.start();
  await a.request('session/new', {}); await b.request('session/new', {});
  const seenA = [], seenB = [];
  a.on('stream', row => seenA.push(row)); b.on('stream', row => seenB.push(row));
  await wait(50);
  fs.appendFileSync(log, JSON.stringify(frame(a.sessionId, delta('x', 'A'))) + '\n' + JSON.stringify(frame(b.sessionId, delta('y', 'B'))) + '\n');
  for (let i = 0; i < 60 && !(seenA.length && seenB.length); i++) await wait(50);
  assert.equal(seenA.length, 1); assert.equal(seenB.length, 1);
  assert.equal(seenA[0].frame.chunk.text, 'A');
  host.stop();
  const legacy = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => new FakeAcp(), idleCloseMs: 10 });
  legacy.setLaunch({ command: 'x', env: {} });
  await legacy.ensure();
  assert.equal(legacy.streamLog, null);
  assert.ok(!legacy.streamTail);
  legacy.stop();
  assert.equal(structuredHostScope('abc'), 'structured:abc');
});

function profileSandbox(t, prepare = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tap-prof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  prepare(data);
  fs.mkdirSync(proxy.proxyDir(data), { recursive: true });
  fs.writeFileSync(proxy.endpointFile(data), JSON.stringify({ port: 18080, key: 'a'.repeat(40) }));
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: ['m1'], model: 'm1' }));
  const entry = path.join(root, 'dsh.js'); fs.writeFileSync(entry, '');
  const node = path.join(root, 'node.exe'); fs.writeFileSync(node, '');
  const bridge = path.join(root, 'bridge'); fs.mkdirSync(bridge); fs.writeFileSync(path.join(bridge, 'package.json'), '{}');
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway',
    acp: { nodePath: node, providers: { 'deepseek-acp': { entryPath: entry, bridgePath: bridge } } } };
  return opts => {
    const built = acp.buildAcpOptions('deepseek-acp', { id: 's1', cwd: root, model: 'm1', dshCardAcp: true, dshCardScope: 'a'.repeat(24), ...opts }, config, data, { ...process.env });
    const patch = built.launch.args[built.launch.args.indexOf('--patch') + 1];
    return { env: built.launch.env, patch: JSON.parse(fs.readFileSync(patch, 'utf8')) };
  };
}

test('技能市场仅为已配置的 DSH 会话追加专属根，保留默认目录和原有卡片补丁', t => {
  let dir;
  const build = profileSandbox(t, data => {
    dir = path.join(data, 'skill-plaza', 'dsh', 'skills');
    fs.mkdirSync(dir, { recursive: true });
  });
  const modules = path.join(path.dirname(dir), 'node_modules');
  const pkg = path.join(modules, '@deepseek-ai', 'dsh', 'package.json');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  const check = version => {
    fs.writeFileSync(pkg, JSON.stringify({ version }));
    return build({ dshCliRuntime: { modules } }).patch.filter(p => p.id === 'skill-filesystem');
  };
  assert.deepEqual(check('0.2.1-rc.2'), []);
  assert.deepEqual(check('unknown'), []);
  assert.deepEqual(build({}).patch.filter(p => p.id === 'skill-filesystem'), []);
  const market = check('0.3.0-rc.3');
  assert.deepEqual(market, [{ id: 'skill-filesystem', config: { customSkillDirs: [dir] } }]);
  assert.equal(profileSandbox(t)({}).patch.some(p => p.id === 'skill-filesystem'), false);
});

test('启动参数：只有显式传 dshStreamTap 的结构化宿主才加载旁路插件', t => {
  const build = profileSandbox(t);
  const tapped = build({ dshStreamTap: path.join(os.tmpdir(), 'tap.jsonl') });
  assert.equal(tapped.env.AI_HUB_DSH_STREAM_LOG, path.join(os.tmpdir(), 'tap.jsonl'));
  const insert = tapped.patch.flatMap(p => p.insert || []).find(p => p.id === 'hub-acp-stream-tap');
  assert.ok(insert && /dsh-acp-stream-tap\.mjs$/.test(insert.name));
  const plain = build({});
  assert.equal(plain.env.AI_HUB_DSH_STREAM_LOG, undefined);
  assert.equal(plain.patch.flatMap(p => p.insert || []).some(p => p.id === 'hub-acp-stream-tap'), false, '旧卡片宿主的补丁不变');
});

test('旁路插件只转发根智能体的文本与思考增量，不转发用量帧和子智能体', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tap-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 's.jsonl');
  const previous = process.env.AI_HUB_DSH_STREAM_LOG;
  process.env.AI_HUB_DSH_STREAM_LOG = log;
  t.after(() => { if (previous === undefined) delete process.env.AI_HUB_DSH_STREAM_LOG; else process.env.AI_HUB_DSH_STREAM_LOG = previous; });
  const plugin = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', 'core', 'dsh-acp-stream-tap.mjs')).href);
  const handlers = {};
  plugin.apply({ on: (name, fn) => { handlers[name] = fn; } });
  const root = { id: 'sid-1', session: { header: {} } }, sub = { id: 'sub-1', session: { header: { origin: 'subagent' } } };
  const emit = handlers['agent/assistant-stream'];
  emit({ agent: root, frame: { type: 'start', attemptId: 'a' } });
  emit({ agent: root, frame: delta('a', '字') });
  emit({ agent: root, frame: { type: 'chunk', attemptId: 'a', chunk: { type: 'usage', usage: {} } } });
  emit({ agent: sub, frame: delta('b', '子') });
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => [r.sessionId, r.frame.type]), [['sid-1', 'start'], ['sid-1', 'chunk']]);
});
