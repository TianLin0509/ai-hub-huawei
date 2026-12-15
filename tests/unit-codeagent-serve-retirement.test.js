'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SessionRetirement } = require('../core/codeagent-serve-retirement');

function setup() {
  const host = { retirement: new SessionRetirement() }, pool = host.retirement;
  const docs = [];
  const schema = { properties: { disposeSessionId: { type: 'string' } } };
  const call = async (...args) => {
    docs.push(args);
    return { status: 200, json: { paths: { '/api/v2/session': { post: { requestBody: { content: { 'application/json': { schema } } } } } } } };
  };
  const open = (sessionId, options = {}) => {
    const client = { host, sessionId, cwd: 'C:/a', serveStatus: 'idle', incoming: new Map(), activeTools: new Set(), children: new Map(), call, ...options };
    pool.track(client);
    return client;
  };
  const close = client => { pool.offer(client); pool.forget(client); };
  return { host, pool, docs, open, close };
}

test('只有旧卡归还后才查接口，每个后台查一次，按目录用一次', async () => {
  const { pool, docs, open, close } = setup();
  const a = open('a'), next = open(null);
  assert.equal(await pool.create(next, id => id), undefined);
  close(a);
  assert.equal(await pool.create(open(null, { cwd: 'C:/b' }), id => id), undefined);
  assert.equal(docs.length, 0);
  assert.equal(await pool.create(next, id => id), 'a');
  close(open('b'));
  assert.equal(await pool.create(next, id => id), 'b');
  assert.equal(await pool.create(next, id => id), undefined);
  assert.equal(docs.length, 1);
  assert.equal(docs[0][1], '/doc');
});

test('审批、执行、子任务、连接已断、同会话还有人用都不回收', async () => {
  for (const patch of [{ pending: {} }, { incoming: new Map([['a', 1]]) }, { closed: true }, { busyWithoutPrompt: true },
    { activeTools: new Set(['a']) }, { children: new Map([['child', {}]]) }, { serveStatus: 'busy' }, { serveStatus: undefined }]) {
    const { pool, open, close } = setup();
    close(open('a', patch));
    assert.equal(await pool.create(open(null), id => id), undefined);
  }
  const { pool, open, close } = setup();
  const a = open('a');
  open('a');
  close(a);
  assert.equal(await pool.create(open(null), id => id), undefined);
});

test('恢复优先，抢在新建前接回的编号撤销回收', async () => {
  const { pool, open, close } = setup();
  close(open('a'));
  const creating = pool.create(open(null), id => id);
  open(null, { resumeId: 'a' });
  assert.equal(await creating, undefined);
});

test('并发新建不会重复释放，接回同一编号必须等正在进行的释放', async () => {
  const { pool, open, close } = setup();
  close(open('a'));
  let finish;
  const called = [];
  const post = id => { called.push(id); if (id) return new Promise(resolve => { finish = resolve; }); };
  const a = pool.create(open(null), post), b = pool.create(open(null), post);
  await new Promise(setImmediate);
  assert.deepEqual(called, ['a', undefined]);
  const waiting = pool.reclaim('a');
  assert.ok(waiting instanceof Promise);
  assert.equal(pool.reclaim('b'), undefined);
  finish();
  await Promise.all([a, b, waiting]);
  assert.equal(pool.reclaim('a'), undefined);
});

test('旧版没有声明能力时不附加编号，未知提交不重发', async () => {
  const { pool, open, close } = setup();
  close(open('a'));
  assert.equal(await pool.create(open(null, { call: async () => ({ status: 404 }) }), id => id), undefined);
  const x = setup();
  x.close(x.open('b'));
  let times = 0;
  await assert.rejects(x.pool.create(x.open(null), () => { times++; throw new Error('connection lost'); }), /connection lost/);
  assert.equal(times, 1);
  assert.equal(x.pool.reclaim('b'), undefined);
  assert.equal(await x.pool.create(x.open(null), id => id), undefined);
});

test('后台换代或卡片在等待文档时已关闭，不在新实例上提交', async () => {
  for (const restart of [true, false]) {
    const { pool, open, close, host } = setup();
    close(open('a'));
    const c = open(null);
    const create = pool.create(c, () => assert.fail('不应提交'));
    if (restart) host.retirement = new SessionRetirement();
    else c.closed = true;
    await assert.rejects(create, /连接已更换/);
  }
});

const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
test('真实客户端可归还已完成和失败的工具，保护在途、失联与审批，不重复报告执行成功', async () => {
  for (const end of ['completed', 'error', 'running', 'pending', 'disconnected']) {
    const { host, pool, open, close } = setup();
    const client = new CodeAgentServeClient({ host, cwd: process.cwd() });
    Object.assign(client, { sessionId: 'used', serveStatus: 'idle', statusFresh: true });
    pool.track(client);
    let done = 0;
    client.on('tool-finished', () => done++);
    const emit = status => client.onPart({ type: 'tool', tool: 'read', callID: 't1', state: { status } });
    emit('running');
    if (end === 'disconnected') client.statusFresh = false;
    const result = end === 'disconnected' ? 'completed' : end;
    emit(result);
    emit(result);
    assert.equal(done, result === 'completed' ? 1 : 0);
    close(client);
    const releasing = await pool.create(open(null, { cwd: client.cwd }), id => id);
    assert.equal(releasing, ['completed', 'error'].includes(end) ? 'used' : undefined, end);
  }
});

test('轮末只归档本轮新编号，空闲立即丢掉增量正文，后续对话仍挡住旧事件', async () => {
  const client = new CodeAgentServeClient({ host: {}, cwd: process.cwd() });
  client.sessionId = 'stable';
  client.messageIds.add('before');
  client._subscribe = async () => {};
  client.call = async () => ({ status: 200 });
  const send = () => client._prompt({ sessionId: 'stable', prompt: [] });
  const event = (messageID, delta) => client.handleEvent({ type: 'message.part.delta', properties: {
    sessionID: 'stable', messageID, partID: messageID + '_t', field: 'text', delta } });
  const chunks = [];
  client.on('notification', n => chunks.push(n.params.update.content.text));
  const p = send();
  await new Promise(setImmediate);
  assert.equal(client.pending.knownMessages, client.messageIds);
  event('a', '你');
  event('a', '好');
  assert.equal(client.pending.knownMessages.has('a'), false);
  assert.equal(client.parts.size, 1);
  client.finishTurn();
  await p;
  assert.equal(client.messageIds.has('a'), true);
  assert.equal(client.parts.size, 0);
  const q = send();
  await new Promise(setImmediate);
  event('before', '过期');
  event('a', '过期');
  event('b', '收到');
  client.finishTurn();
  await q;
  assert.deepEqual(chunks, ['你', '好', '收到']);
  assert.deepEqual([...client.messageIds], ['before', 'a', 'b']);
  assert.equal(client.parts.size, 0);
});
