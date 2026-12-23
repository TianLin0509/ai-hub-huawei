'use strict';
// 卡片读不到后台（#3050/#2912）：接回会话时后台把同一段对话续成了新编号，卡片还守着旧号，新号的正文全被当成子任务丢掉。
// 旧代码（0057bb8dd）：_load 返回请求的旧号，新号正文 received=0。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodeAgentServeClient, judgeLoadedIdentity } = require('../core/codeagent-serve-client');

const CWD = process.cwd();
function client(routes, opts = {}) {
  const c = new CodeAgentServeClient({ host: new EventEmitter(), cwd: CWD, resumeId: 'ses_orig', ...opts });
  c.calls = [];
  c.call = async (method, url) => {
    c.calls.push(method + ' ' + url.split('?')[0]);
    if (url.includes('/message')) return { status: 200, json: { data: [] } };
    const m = url.match(/\/session\/([^/?]+)/);
    const body = routes[decodeURIComponent(m[1])];
    return body ? { status: 200, json: body } : { status: 404, json: { error: 'not found' } };
  };
  return c;
}
function counter(c) {
  const got = { text: 0, rebind: [], behind: [], trace: [] };
  const original = c.onDelta.bind(c);
  c.onDelta = p => { got.text++; return original(p); };
  c.on('identity-rebind', e => got.rebind.push(e));
  c.on('identity-behind', e => got.behind.push(e));
  c.on('trace', (event, detail) => got.trace.push({ event, ...detail }));
  c.pending = { submitted: true, knownMessages: new Set(), newMessages: new Set(), resolve() {}, reject() {} };
  return got;
}
const delta = (sid, text = 'REPLY', m = 'm1') => ({ type: 'message.part.delta', properties: { sessionID: sid, field: 'text', messageID: m, partID: m + '_t', delta: text } });

test('judgeLoadedIdentity：同号照旧；服务端换号且无 parentID、目录相同才改绑', () => {
  assert.deepEqual(judgeLoadedIdentity({ requested: 'ses_a', body: { id: 'ses_a' }, cwd: CWD }), { id: 'ses_a' });
  assert.deepEqual(judgeLoadedIdentity({ requested: 'ses_a', body: {}, cwd: CWD }), { id: 'ses_a' });
  assert.deepEqual(judgeLoadedIdentity({ requested: 'ses_a', body: { id: 'ses_b', directory: CWD }, cwd: CWD }),
    { id: 'ses_b', rebound: { from: 'ses_a', why: 'server-mapped' } });
  // 子 Agent 与别的目录的会话绝不改绑
  assert.equal(judgeLoadedIdentity({ requested: 'ses_a', body: { id: 'ses_c', parentID: 'ses_a' }, cwd: CWD }).refuse, 'subagent');
  assert.equal(judgeLoadedIdentity({ requested: 'ses_a', body: { id: 'ses_c', directory: 'C:/elsewhere-x' }, cwd: CWD }).refuse, 'foreign-directory');
  assert.equal(judgeLoadedIdentity({ requested: 'ses_a', body: { id: '../x' }, cwd: CWD }).refuse, 'bad-id');
});

test('接回时后台返回新号：改绑新号，新号正文进主对话（旧代码 received=0）', async () => {
  const c = client({ ses_orig: { id: 'ses_new', directory: CWD } });
  const loaded = await c._load('ses_orig');
  assert.equal(loaded.sessionId, 'ses_new');
  assert.deepEqual(loaded.rebound, { from: 'ses_orig', why: 'server-mapped' });
  const got = counter(c);
  c.handleEvent(delta('ses_new'));
  assert.equal(got.text, 1);
  c.close();
});

test('接回时返回的是子 Agent 的号：不改绑，记下没跟上', async () => {
  const c = client({ ses_orig: { id: 'ses_child', parentID: 'ses_orig' } });
  const loaded = await c._load('ses_orig');
  assert.equal(loaded.sessionId, 'ses_orig');
  assert.equal(loaded.rebound, undefined);
  assert.equal(c.identityMismatch.why, 'subagent');
  c.close();
});

test('兜底：同一陌生编号持续有正文、主对话没有，10 秒后核一次，服务端证明接续就改绑', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const routes = { ses_orig: { id: 'ses_orig' } };
  const c = client(routes);
  await c._load('ses_orig');
  const got = counter(c);
  routes.ses_orig = { id: 'ses_new', directory: CWD }; // 后台此后把旧号答成新号
  c.handleEvent(delta('ses_new', 'a'));
  c.handleEvent(delta('ses_new', 'b'));
  assert.equal(got.text, 0);
  t.mock.timers.tick(9_999);
  await new Promise(setImmediate);
  assert.equal(got.rebind.length, 0);
  t.mock.timers.tick(1);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.deepEqual(got.rebind.map(e => [e.from, e.to, e.why]), [['ses_orig', 'ses_new', 'server-mapped']]);
  assert.equal(c.sessionId, 'ses_new');
  assert.ok(got.trace.some(r => r.event === 'identity-rebind' && r.via === 'watch'));
  c.handleEvent(delta('ses_new', 'c', 'm2'));
  assert.equal(got.text, 1);
  c.close();
});

test('兜底断言：子 Agent 的正文（serve 报过 parentID）不触发核对、不改绑', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = client({ ses_orig: { id: 'ses_orig' }, ses_kid: { id: 'ses_kid', parentID: 'ses_orig' } });
  await c._load('ses_orig');
  const got = counter(c);
  c.handleEvent({ type: 'session.created', properties: { info: { id: 'ses_kid', parentID: 'ses_orig', title: '子任务' } } });
  c.handleEvent(delta('ses_kid', 'a'));
  c.handleEvent(delta('ses_kid', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(got.rebind.length, 0);
  assert.equal(got.behind.length, 0);
  assert.equal(c.sessionId, 'ses_orig');
  assert.equal(got.text, 0);
  c.close();
});

test('兜底断言：主对话自己有正文时，别的会话的正文不触发改绑', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = client({ ses_orig: { id: 'ses_orig' }, ses_other: { id: 'ses_other', directory: CWD } });
  await c._load('ses_orig');
  const got = counter(c);
  c.handleEvent(delta('ses_other', 'a'));
  c.handleEvent(delta('ses_orig', 'mine'));
  c.handleEvent(delta('ses_other', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(got.rebind.length, 0);
  assert.equal(c.sessionId, 'ses_orig');
  assert.ok(!c.calls.some(x => x.includes('ses_other')), '没核对别的会话');
  c.close();
});

test('兜底：服务端证明不了 → 不绑，报没跟上；「重新接上」只按服务端证明改绑，不按同目录有正文去接（R19 P0）', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const routes = { ses_orig: { id: 'ses_orig' }, ses_x: { id: 'ses_x', directory: CWD } };
  const c = client(routes);
  await c._load('ses_orig');
  const got = counter(c);
  c.handleEvent(delta('ses_x', 'a'));
  c.handleEvent(delta('ses_x', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
  assert.equal(got.rebind.length, 0);
  assert.equal(c.sessionId, 'ses_orig');
  assert.deepEqual(got.behind.map(e => [e.requested, e.reported, e.why]), [['ses_orig', 'ses_x', 'unproven']]);
  assert.equal(await c.probeRebind(null, 'user'), false, '服务端没证明：用户点了也不绑');
  assert.equal(c.sessionId, 'ses_orig');
  routes.ses_orig = { id: 'ses_x', directory: CWD }; // 之后服务端把旧号答成 ses_x
  assert.equal(await c.probeRebind(null, 'user'), true);
  assert.equal(c.sessionId, 'ses_x');
  assert.equal(got.rebind.at(-1).via, 'user');
  c.close();
});

test('断言：候选号已被同一台 serve 上另一张卡片占着 → 接回和兜底都不绑（R19 P0 / 负责人第 1 点）', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { SessionRetirement } = require('../core/codeagent-serve-retirement');
  const shared = new SessionRetirement();
  const other = { sessionId: 'ses_B', resumeId: 'ses_B' };
  shared.clients.add(other);
  const c = client({ ses_orig: { id: 'ses_B', directory: CWD } });
  c.host.retirement = shared;
  const loaded = await c._load('ses_orig');
  assert.equal(loaded.sessionId, 'ses_orig', '接回时不绑别的卡片正在用的号');
  assert.equal(c.identityMismatch.why, 'taken-by-card');
  const got = counter(c);
  c.handleEvent(delta('ses_B', 'a'));
  c.handleEvent(delta('ses_B', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
  assert.equal(got.rebind.length, 0);
  assert.equal(c.sessionId, 'ses_orig');
  assert.equal(got.behind.length, 0, '别的卡片的正文：不打扰、不亮提示');
  assert.ok(!c.calls.some(x => x.endsWith('/session/ses_orig') && c.calls.indexOf(x) > 2), '没再去核');
  c.close();
});

test('断言：候选号被 Hub 里另一个开着的会话占着 → 不绑', async () => {
  const c = client({ ses_orig: { id: 'ses_S', directory: CWD } });
  c.identityTaken = id => id === 'ses_S';
  const loaded = await c._load('ses_orig');
  assert.equal(loaded.sessionId, 'ses_orig');
  assert.equal(c.identityMismatch.why, 'taken-by-session');
  c.close();
});

test('断言：本卡空闲（没有发出的一轮）时，别的卡片的正文不触发核对（共用 serve）', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = client({ ses_orig: { id: 'ses_orig' }, ses_B: { id: 'ses_B', directory: CWD } });
  await c._load('ses_orig');
  const got = counter(c);
  c.pending = null;
  c.handleEvent(delta('ses_B', 'a'));
  c.handleEvent(delta('ses_B', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(got.rebind.length + got.behind.length, 0);
  assert.ok(!c.calls.some(x => x.includes('ses_B')));
  c.close();
});

test('运行中改绑后马上按记录补正文和终态（R19 P1-2）：旧偏移清掉、立刻核一次、之后照常轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const routes = { ses_orig: { id: 'ses_orig' } };
  const c = client(routes);
  await c._load('ses_orig');
  const got = counter(c);
  c.host.configDir = CWD;
  c.pending.transcriptBase = 123;
  let checked = 0;
  c.checkTranscript = async p => { checked++; assert.equal(p.transcriptBase, null); return false; };
  routes.ses_orig = { id: 'ses_new', directory: CWD };
  c.handleEvent(delta('ses_new', 'a'));
  c.handleEvent(delta('ses_new', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
  assert.equal(c.sessionId, 'ses_new');
  assert.ok(checked >= 1, '改绑后核过记录');
  assert.ok(c.pending.transcriptTimer, '改绑后开了记录轮询');
  clearInterval(c.pending.transcriptTimer);
  c.close();
});

test('成员卡片（guardChildren）上别的会话都是它的子 Agent：不做陌生编号核对', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = client({ ses_orig: { id: 'ses_orig' } });
  await c._load('ses_orig');
  c.guardChildren = true;
  c.onGuardedChildEvent = () => {};
  const got = counter(c);
  c.handleEvent(delta('ses_z', 'a'));
  c.handleEvent(delta('ses_z', 'b'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(got.rebind.length + got.behind.length, 0);
  c.close();
});

test('状态行：卡片没跟上后台 → 「卡片没跟上后台」+「重新接上」；没标记时不出现', () => {
  const summary = require('../core/session-status-summary');
  const { deriveSessionRuntimeStatus } = require('../renderer/session-runtime-status');
  const model = nativeRuntime => {
    const session = { id: 'x', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle', nativeRuntime };
    return summary.buildComposerStatusModel(session, { runtime: deriveSessionRuntimeStatus(session) });
  };
  const base = { connection: 'connected', state: 'idle', turnId: null, requests: [], epoch: 1 };
  const m = model({ ...base, cardBehind: { why: 'unproven', at: 1 } });
  assert.equal(m.text, '卡片没跟上后台');
  assert.deepEqual(m.action, { kind: 'rejoin-backstage', label: '重新接上' });
  assert.equal(m.canStop, false);
  assert.equal(model({ ...base, cardBehind: { why: 'unproven', at: 1 }, turnId: 't1', state: 'running' }).canStop, true, '正在跑的一轮仍可停止');
  assert.equal(model({ ...base, cardBehind: { why: 'unproven', at: 1 }, turnId: 't0', state: 'completed' }).canStop, false, '上一轮残留的 turnId 不亮停止');
  assert.notEqual(model({ ...base }).action?.kind, 'rejoin-backstage');
});

test('acp-session：serve 客户端核实的换号（rebound）才接受，并立即把新号写进显示历史', async () => {
  const { AcpSession } = require('../core/acp-session');
  const { EventEmitter } = require('node:events');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const make = (result, profileId) => {
    const client = new EventEmitter();
    client.start = async () => ({ agentCapabilities: { loadSession: true } });
    client.request = async method => method === 'session/load' ? result : {};
    client.close = () => {};
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idheal-'));
    return new AcpSession({ id: 'idheal-' + Math.random().toString(36).slice(2, 8), kind: 'codeagent', profileId, cwd: os.tmpdir(), storeDir, resumeId: 'ses_old', clientFactory: () => client });
  };
  const ok = make({ sessionId: 'ses_new', rebound: { from: 'ses_old', why: 'server-mapped' } }, 'codeagent-serve');
  const bound = [];
  ok.on('bound', b => bound.push(b.threadId));
  ok.on('error', () => {});
  await ok.start().catch(() => {});
  assert.equal(ok.threadId, 'ses_new');
  assert.deepEqual(bound, ['ses_new']);
  assert.equal(ok.options.resumeId, 'ses_new');
  ok.kill?.();
  // 没有 rebound 标记、或不是 CodeAgent serve：照旧拒绝
  for (const [result, profile] of [[{ sessionId: 'ses_new' }, 'codeagent-serve'], [{ sessionId: 'ses_new', rebound: { why: 'x' } }, 'opencode']]) {
    const s = make(result, profile);
    s.on('error', () => {});
    const err = await s.start().then(() => null, e => e);
    assert.notEqual(s.threadId, 'ses_new');
    assert.ok(err || s.runtime.connection !== 'connected');
    s.kill?.();
  }
});

test('#3050 改用终端模式继续：同一会话走回落路径（不新建）；这一轮还在答时不切、不打断', () => {
  const sm = require('../core/session-manager');
  const Klass = sm.SessionManager || sm.constructor;
  const fn = (Klass && Klass.prototype.switchCardToTerminal) || sm.switchCardToTerminal;
  assert.equal(typeof fn, 'function');
  const emitted = [], begun = [];
  const fake = (active) => ({ sessions: new Map([['s1', { cardDriver: true, info: { id: 's1', ccSessionId: 'ses_a', acpCapabilities: { loadSession: true } }, pty: { active, _snapshotPendingPrompts: () => [] } }]]),
    _serveFallbackTransit: new Map(), _beginServeFallback: id => begun.push(id), emit: (name, e) => emitted.push([name, e]) });
  const busy = fn.call(fake({ turnId: 't' }), 's1');
  assert.equal(busy.ok, false);
  assert.match(busy.message, /还在回答/);
  assert.equal(emitted.length, 0, '在答时不发回落');
  const ok = fn.call(fake(null), 's1');
  assert.equal(ok.ok, true);
  assert.deepEqual(begun, ['s1']);
  assert.equal(emitted[0][0], 'codeagent-serve-fallback');
  assert.equal(emitted[0][1].userSwitch, true);
  assert.equal(emitted[0][1].hasThread, true);
  const terminal = fn.call({ sessions: new Map([['s2', { cardDriver: false, info: {} }]]) }, 's2');
  assert.equal(terminal.ok, false, '已是终端的不处理');
});

test('会话层：运行中改绑同步运行状态里的会话号（R19 P1-1），并落盘、发 bound；接回拒绑后亮「没跟上」', () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const s = new CodeAgentServeSession({ id: 'idheal-sess', kind: 'codeagent', cwd: CWD, host: new EventEmitter(), model: 'm', resumeId: 'ses_a' });
  const client = s.options.clientFactory();
  s.client = client;
  s.threadId = 'ses_a';
  s.runtime = { ...s.runtime, threadId: 'ses_a', turnId: 't1', connection: 'connected' };
  const bound = [];
  s.on('bound', b => bound.push(b.threadId));
  s.persist = () => {};
  client.emit('identity-rebind', { from: 'ses_a', to: 'ses_b', why: 'server-mapped', via: 'watch' });
  assert.equal(s.threadId, 'ses_b');
  assert.equal(s.runtime.threadId, 'ses_b');
  assert.equal(s.runtime.turnId, 't1', '当前轮次保留');
  assert.deepEqual(bound, ['ses_b']);
  client.emit('identity-behind', { why: 'unproven', at: 5 });
  assert.equal(s.runtime.cardBehind.why, 'unproven');
  client.emit('identity-behind', null);
  assert.equal(s.runtime.cardBehind, null);
  client.close();
});

test('状态行：有待答审批时不让「卡片没跟上后台」遮住（R19 P1-3）', () => {
  const summary = require('../core/session-status-summary');
  const { deriveSessionRuntimeStatus } = require('../renderer/session-runtime-status');
  const session = { id: 'x', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle',
    nativeRuntime: { connection: 'connected', state: 'running', turnId: 't', epoch: 1, cardBehind: { why: 'unproven', at: 1 },
      requests: [{ id: 'r1', method: 'session/request_permission', params: {} }] } };
  const m = summary.buildComposerStatusModel(session, { runtime: deriveSessionRuntimeStatus(session) });
  assert.notEqual(m.text, '卡片没跟上后台');
});

test('一键反馈：改绑、拒绑（含终端侧 why）、断流重连各带原因码进报错摘要', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { keyErrors } = require('../core/hub-feedback-slim');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idheal-fb-'));
  const logs = path.join(dir, 'logs'); fs.mkdirSync(logs);
  const now = Date.now(), ts = new Date(now).toISOString();
  fs.writeFileSync(path.join(logs, 'codeagent-serve-events.log'), [
    { ts, session: 'abcd1234', event: 'identity-rebind', from: 'ses_a', to: 'ses_b', reason: 'server-mapped', via: 'load' },
    { ts, session: 'abcd1234', event: 'identity-rebind-refused', reason: 'taken-by-card', via: 'watch' },
    { ts, session: 'abcd1234', event: 'stream-restored', active: true, reason: 'resubscribe' },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(logs, 'codeagent-resume.log'), JSON.stringify({ ts, event: 'identity-switch-rejected', session: 'abcd1234', why: 'foreign-process' }) + '\n');
  const rows = keyErrors({ logsDir: logs, dataDir: dir, scenes: ['codeagent'], now }).map(r => r.text).join('\n');
  for (const want of ['server-mapped', 'taken-by-card', 'resubscribe', 'foreign-process']) assert.ok(rows.includes(want), want + ' 不在反馈摘要里：\n' + rows);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('#3050 复审：后台终端在忙、或找不到原对话记录时不切（不冒充接着原对话）', () => {
  const sm = require('../core/session-manager');
  const fn = (sm.SessionManager || sm.constructor).prototype.switchCardToTerminal;
  const emitted = [];
  const make = pty => ({ sessions: new Map([['s1', { cardDriver: true, info: { id: 's1', ccSessionId: 'ses_a', acpCapabilities: { loadSession: true } }, pty }]]),
    _serveFallbackTransit: new Map(), _beginServeFallback() {}, emit: (n, e) => emitted.push([n, e]) });
  const busy = fn.call(make({ active: null, client: { busyWithoutPrompt: true, sessionId: 'ses_a', locateTranscript: () => 'x' } }), 's1');
  assert.equal(busy.ok, false);
  assert.match(busy.message, /后台还在执行/);
  const missing = fn.call(make({ active: null, client: { sessionId: 'ses_a', locateTranscript: () => null } }), 's1');
  assert.equal(missing.ok, false);
  assert.match(missing.message, /找不到原对话的记录/);
  assert.equal(emitted.length, 0);
  const ok = fn.call(make({ active: null, client: { sessionId: 'ses_a', locateTranscript: () => 'D:/x.jsonl' } }), 's1');
  assert.equal(ok.ok, true);
});

test('#3050 复审：卡片还没连上时不切；消息正在发出时不切', () => {
  const sm = require('../core/session-manager');
  const fn = (sm.SessionManager || sm.constructor).prototype.switchCardToTerminal;
  const make = pty => ({ sessions: new Map([['s1', { cardDriver: true, info: { id: 's1', ccSessionId: 'ses_a', acpCapabilities: { loadSession: true } }, pty }]]),
    _serveFallbackTransit: new Map(), _beginServeFallback() {}, emit() {} });
  const client = { sessionId: 'ses_a', locateTranscript: () => 'D:/x.jsonl' };
  const connecting = fn.call(make({ runtime: { connection: 'connecting' }, client }), 's1');
  assert.match(connecting.message, /还在连接/);
  const launching = fn.call(make({ runtime: { connection: 'connected' }, client, promptQueue: { launching: { id: 'p' } } }), 's1');
  assert.match(launching.message, /后台还在执行/);
  assert.equal(fn.call(make({ runtime: { connection: 'connected' }, client, promptQueue: {} }), 's1').ok, true);
});

test('R21：会话记录补轮次的解析——调工具停下不算答完、子任务和 Stop hook 不算提问、Hub 包装拆掉再比', () => {
  const { transcriptReplayLog } = require('../core/codeagent-serve-session');
  const row = (type, message, extra = {}) => JSON.stringify({ type, uuid: 'u' + Math.random().toString(36).slice(2, 8), message, ...extra });
  const running = [
    row('user', { role: 'user', content: '查一下' }),
    row('assistant', { id: 'a1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: 'thinking' }, { type: 'tool_use', id: 't', name: 'Read', input: {} }] }),
  ];
  assert.equal(transcriptReplayLog(running).length, 0, '工具还在跑：不补');
  const done = [...running,
    row('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }),
    row('user', { role: 'user', content: '子任务的话' }, { isSidechain: true }),
    row('user', { role: 'user', content: 'Stop hook feedback: 再检查一下' }),
    row('assistant', { id: 'a2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'final' }] }),
  ];
  const log = transcriptReplayLog(done);
  assert.deepEqual(log.filter(u => u.sessionUpdate === 'user_message_chunk').map(u => u.content.text), ['查一下']);
  assert.deepEqual(log.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text), ['thinking', 'final']);
  const wrapped = transcriptReplayLog([row('user', { role: 'user', content: '<ai-hub-rules>规则</ai-hub-rules>\n问B' }), row('assistant', { id: 'b', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '答B' }] })]);
  assert.equal(wrapped[0].content.text.includes('ai-hub-rules'), false, '包装拆掉');
});

test('R21：卡片最后一轮在记录里对不上时不补（不把整段尾部当新轮次重复补入）', () => {
  const { AcpSession } = require('../core/acp-session');
  const s = new AcpSession({ id: 'rl-' + Date.now(), kind: 'codeagent', cwd: CWD, clientFactory: () => ({}) });
  s.persist = () => {}; s.trimHistory = () => {};
  const turn = (id, text) => ({ id, status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text }] }] });
  s.history.set('A', turn('A', '问A')); s.history.set('B', turn('B', '问B'));
  const log = [['问A', '答A'], ['包装过的问B', '答B'], ['终端问C', '答C']].flatMap(([q, a]) => [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: q } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: a } }]);
  assert.equal(s.importReplayTurns(log, { requireLast: true }), 0, '最后一轮 B 没对上：不补');
  const ok = [['问A', '答A'], ['问B', '答B'], ['终端问C', '答C']].flatMap(([q, a]) => [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: q } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: a } }]);
  assert.equal(s.importReplayTurns(ok, { requireLast: true }), 1, '对上了：只补 C');
  assert.equal(s.importReplayTurns(ok, { requireLast: true }), 0, '再补一次：C 已在，不重复');
});

test('R21：运行中改绑后等全文快照（末尾增量不先进卡片）；保温终端的对话号变了算过期', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const routes = { ses_orig: { id: 'ses_orig' } };
  const c = client(routes);
  await c._load('ses_orig');
  counter(c);
  c.checkTranscript = async () => false;
  routes.ses_orig = { id: 'ses_new', directory: CWD };
  c.handleEvent(delta('ses_new', 'A'));
  c.handleEvent(delta('ses_new', 'B'));
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
  assert.equal(c.sessionId, 'ses_new');
  assert.equal(c.snapshotRequired, true);
  clearInterval(c.pending.transcriptTimer);
  c.close();
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const s = new CodeAgentServeSession({ id: 'term-stale', kind: 'codeagent', cwd: CWD, host: new EventEmitter(), model: 'm' });
  s.threadId = 'ses_a';
  s.terminalLaunchConfig = s.terminalLaunchSnapshot();
  assert.equal(s.terminalConfigStale(), false);
  s.threadId = 'ses_b';
  assert.equal(s.terminalConfigStale(), true);
});

test('R22：接回未完成不切；/compact 在途不切；Stop hook 要求续答时不算答完；卡片侧带规则包装也能对上', () => {
  const sm = require('../core/session-manager');
  const fn = (sm.SessionManager || sm.constructor).prototype.switchCardToTerminal;
  const client = { sessionId: 'ses_a', locateTranscript: () => 'D:/x.jsonl' };
  const make = (pty, info = { id: 's1', ccSessionId: 'ses_a', acpCapabilities: { loadSession: true } }) => ({ sessions: new Map([['s1', { cardDriver: true, info, pty }]]),
    _serveFallbackTransit: new Map(), _beginServeFallback() {}, emit() {} });
  assert.match(fn.call(make({ runtime: { connection: 'connected' }, bootstrapping: true, client }), 's1').message, /还在连接/);
  assert.match(fn.call(make({ runtime: { connection: 'connected' }, client }, { id: 's1', ccSessionId: 'ses_a', acpCapabilities: {} }), 's1').message, /还在连接/);
  assert.match(fn.call(make({ runtime: { connection: 'connected' }, client, compacting: true }), 's1').message, /后台还在执行/);
  const { transcriptReplayLog } = require('../core/codeagent-serve-session');
  const row = (type, message) => JSON.stringify({ type, uuid: 'u' + Math.random().toString(36).slice(2, 8), message });
  const log = transcriptReplayLog([row('user', { role: 'user', content: '问' }), row('assistant', { id: 'a', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'draft' }] }),
    row('user', { role: 'user', content: 'Stop hook feedback: retry' })]);
  assert.equal(log.length, 0, 'Stop hook 要它续答：这一轮还没完');
  assert.equal(log.tailOpen, true);
  const { AcpSession } = require('../core/acp-session');
  const s = new AcpSession({ id: 'rl2-' + Date.now(), kind: 'codeagent', cwd: CWD, clientFactory: () => ({}) });
  s.persist = () => {}; s.trimHistory = () => {};
  s.history.set('A', { id: 'A', status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: '<ai-hub-rules>规则</ai-hub-rules>\n问A' }] }] });
  const replay = [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '问A' } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '答A' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '终端问C' } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '答C' } }];
  assert.equal(s.importReplayTurns(replay, { requireLast: true }), 1, '卡片侧带包装也对得上，补 C');
});

test('R23：改绑后保温终端还连着旧号——键盘输入不发进旧对话', () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const s = new CodeAgentServeSession({ id: 'stale-write', kind: 'codeagent', cwd: CWD, host: new EventEmitter(), model: 'm' });
  const sent = [], errors = [];
  s.on('action-error', m => errors.push(m));
  s.terminal = { write: d => sent.push(d), resize() {} };
  s.threadId = 'ses_a';
  s.terminalLaunchConfig = s.terminalLaunchSnapshot();
  s.write('x');
  assert.deepEqual(sent, ['x']);
  s.threadId = 'ses_b';
  s.write('hello'); s.write('\r');
  assert.deepEqual(sent, ['x'], '旧号终端不收输入');
  assert.equal(errors.length, 1);
});

// 群聊限流重发只认「确认未执行」的证据；后台可能已换号在答时不能给，否则重发会让任务跑两遍。
test('限流空回合：陌生编号在出字、核对没出结果时不给「确认未执行」，平时和下一轮照给', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = client({ ses_orig: { id: 'ses_orig' } });
  await c._load('ses_orig');
  counter(c);
  const begin = () => {
    const turn = { error: null };
    c.pending = { submitted: true, promptAccepted: true, tokens: new Map(), knownMessages: new Set(), newMessages: new Set(),
      resolve() {}, reject(e) { turn.error = e; } };
    return turn;
  };
  const limited = turn => {
    c.handleEvent({ type: 'session.error', properties: { sessionID: 'ses_orig', error: { name: 'APIError', message: '429 Too Many Requests' } } });
    c.handleEvent({ type: 'session.idle', properties: { sessionID: 'ses_orig' } });
    assert.match(turn.error.message, /429/);
    return !!turn.error.emptyRejection;
  };
  assert.equal(limited(begin()), true, '普通限流：可以自动重发');

  const waiting = begin();
  c.handleEvent(delta('ses_x', 'a'));
  assert.equal(limited(waiting), false, '10 秒核对期内');
  assert.equal(limited(begin()), true, '上一轮的陌生编号不影响下一轮');

  t.mock.timers.tick(10_000);
  await new Promise(setImmediate);
  let answer;
  const call = c.call;
  c.call = () => new Promise(resolve => { answer = resolve; });
  const probing = begin();
  c.handleEvent(delta('ses_y', 'a'));
  c.handleEvent(delta('ses_y', 'b'));
  t.mock.timers.tick(10_000);
  assert.ok(answer, '正在问服务端');
  assert.equal(limited(probing), false, '核对请求还没回来');
  assert.equal(limited(begin()), true, '核对中的旧轮不影响下一轮');
  answer({ status: 200, json: { id: 'ses_orig' } });
  c.call = call;
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  c.close();
});
