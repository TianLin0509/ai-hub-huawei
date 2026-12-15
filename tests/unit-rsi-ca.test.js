'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');

const sid = 'test_rsi_session', model = 'model-one', provider = 'mock';
const catalog = () => ({ status: 200, json: { providers: [
  { id: 'mock', status: 'available', models: { a: { id: model, supports_thinking: true } } },
  { id: 'other', status: 'available', models: { b: { id: model, supports_thinking: false } } }
] } });

async function fixture(t, extra = {}) {
  const host = Object.assign(new EventEmitter(), { ensure: async () => {}, release() {} });
  const s = new CodeAgentServeSession({ id: 'test-rsi', kind: 'codeagent', profileId: 'codeagent-serve',
    host, model, provider, cwd: __dirname, launch: { env: {} }, permissionMode: 'default', resumeId: sid, ...extra });
  t.after(() => s.kill());
  const factory = s.options.clientFactory;
  const calls = [];
  s.options.clientFactory = () => {
    const c = factory();
    c._subscribe = async () => {};
    c.call = async (method, url) => {
      const p = url.split('?')[0];
      calls.push(method + ' ' + p);
      if (p === '/api/v2/session/' + sid) return { status: 200, json: { id: sid, model: { id: model, providerID: provider } } };
      if (p === '/api/v2/session/' + sid + '/message') return { status: 200, json: [] };
      if (p === '/api/v2/config/providers') return catalog();
      throw new Error('unexpected call ' + p);
    };
    return c;
  };
  await s.start();
  return { s, calls };
}

test('恢复卡片和切线路各读一次清单，同名模型按选中的线路设置思考能力', async t => {
  const { s, calls } = await fixture(t);
  assert.deepEqual(calls, ['GET /api/v2/session/' + sid, 'GET /api/v2/session/' + sid + '/message', 'GET /api/v2/config/providers']);
  assert.equal(s.client.thinkingSupported, true);
  const result = await s.configure({ model, provider: 'other' });
  assert.equal(result.provider, 'other');
  assert.equal(s.client.model, model);
  assert.equal(s.client.permissionMode, 'default');
  assert.equal(s.client.thinkingSupported, false);
  assert.equal(calls.length, 4);
  assert.equal(calls[3], 'GET /api/v2/config/providers');
});

test('关闭思考开关时恢复不额外查询，切换失败保持原线路', async t => {
  const { s, calls } = await fixture(t, { liteParity: { effort: false } });
  assert.equal(calls.includes('GET /api/v2/config/providers'), false);
  await assert.rejects(s.configure({ model, provider: 'missing' }), /线路/);
  assert.equal(s.client.provider, provider);
  assert.equal(s.client.model, model);
});

test('旧查询晚到不覆盖新选线路的明确能力，后续显式刷新仍读实时清单', async t => {
  const c = new CodeAgentServeClient({ cwd: __dirname, model, provider });
  t.after(() => c.close());
  let resolve, n = 0;
  c.call = async () => ++n === 1 ? new Promise(done => { resolve = done; }) : catalog();
  const old = c.checkThinking();
  await c.switchModel(model, 'other');
  const stale = catalog();
  stale.json.providers[1].models.b.supports_thinking = true;
  resolve(stale);
  await old;
  assert.equal(c.thinkingSupported, false);
  assert.equal(await c.checkThinking(), false);
  assert.equal(n, 3);
});

test('用量只落当前轮，旧查询不能把旧轮数据写进新轮', async t => {
  const { s } = await fixture(t);
  const a = { id: 'a' }, b = { id: 'b' };
  s.history.set(a.id, a);
  s.runtime.turnId = 'a';
  const writes = [];
  s.persist = fields => writes.push(fields);
  let finish;
  s.client.readContext = () => new Promise(done => { finish = done; });
  const old = s.refreshContextUsage();
  s.history.set(b.id, b);
  s.runtime.turnId = 'b';
  finish({ used: 10, size: 80 });
  await old;
  assert.equal(b.contextUsage, undefined);
  assert.equal(writes.length, 0);
  s.client.readContext = async () => ({ used: 20, size: 80 });
  await s.refreshContextUsage();
  assert.deepEqual(b.contextUsage, { used: 20, size: 80 });
  assert.deepEqual(writes, [{ onlyTurn: 'b' }]);
});

test('群聊消息绑定与送达仍同步提交当前轮，重复送达不多写一次', async t => {
  const { s } = await fixture(t);
  const turn = { id: 't', requireTranscriptIdentity: true };
  s.history.set('t', turn);
  s.active = { turnId: 't' };
  const writes = [];
  s.persist = fields => writes.push({ fields, ...turn });
  try {
    s.client.emit('transcript-binding', { transcriptBase: 18, userMessageIds: ['user'] });
    s.client.emit('prompt-accepted');
    s.client.emit('prompt-accepted');
    assert.deepEqual(writes.map(w => w.fields), [{ onlyTurn: 't' }, { onlyTurn: 't' }]);
    assert.deepEqual(writes[0].userMessageIds, ['user']);
    assert.equal(writes[1].promptDelivered, true);
  } finally { s.active = null; }
});
