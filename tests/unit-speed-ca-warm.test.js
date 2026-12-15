'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

const sid = 'session_1234';
function fixture(t) {
  const host = Object.assign(new EventEmitter(), { ensure: async () => {} });
  const c = new CodeAgentServeClient({ host, cwd: __dirname, resumeId: sid });
  t.after(() => c.close());
  c._subscribe = async () => {};
  return c;
}
const metadata = id => ({ status: 200, json: { id, model: { id: 'm-' + id, providerID: 'p-' + id } } });
const history = { status: 200, json: [{ info: { id: 'seen', role: 'user' } }] };

test('恢复卡片在事件流握手期间查会话，读完消息前不接旧事件', async t => {
  const c = fixture(t);
  const paths = [];
  c.call = async (method, path) => {
    assert.equal(method, 'GET');
    paths.push(path);
    if (!path.includes('/message?')) return metadata(sid);
    assert.equal(c.sessionId, null);
    c.handleEvent({ type: 'session.status', properties: { sessionID: sid, status: { type: 'busy' } } });
    return history;
  };
  c._subscribe = async () => {
    assert.equal(paths.length, 1);
    assert.ok(paths[0].includes('/session/' + sid + '?'));
    assert.equal(c.sessionId, null);
  };
  await c.start();
  await c.request('session/load', { sessionId: sid });
  assert.equal(c.busyWithoutPrompt, false);
  assert.ok(c.messageIds.has('seen') && c.userMessages.has('seen'));
  assert.equal(paths.length, 2);
  assert.equal(c.model, 'm-' + sid);
  assert.equal(c.provider, 'p-' + sid);
});

test('预读不跨会话，目标改变只采信实际请求的模型和历史', async t => {
  const c = fixture(t);
  const paths = [];
  c.call = async (_, path) => {
    paths.push(path);
    if (path.includes('/message?')) return history;
    return metadata(path.includes('/new_session?') ? 'new_session' : sid);
  };
  await c.start();
  await c.request('session/load', { sessionId: 'new_session' });
  assert.equal(c.model, 'm-new_session');
  assert.ok(paths[2].includes('/new_session/message?'));
  assert.equal(c.resumeRead, null);
});

test('早期读取断线只回到正式查询，仍失败时不绑定、不开新会话', async t => {
  const c = fixture(t);
  let count = 0;
  c.call = async (method, path) => {
    count++;
    assert.equal(method, 'GET');
    assert.equal(path.includes('/message?'), false);
    return { status: 0, json: null };
  };
  await c.start();
  await assert.rejects(c.request('session/load', { sessionId: sid }), /连接失败/);
  assert.equal(count, 2);
  assert.equal(c.sessionId, null);
});

test('启动中关闭后不继续读消息，原模型不受影响', async t => {
  const c = fixture(t);
  let release, count = 0;
  c.call = () => new Promise(resolve => { release = resolve; count++; });
  await c.start();
  const result = c.request('session/load', { sessionId: sid });
  c.close();
  release(metadata(sid));
  await assert.rejects(result, /已关闭/);
  assert.equal(count, 1);
  assert.equal(c.sessionId, null);
  assert.equal(c.model, '');
});

test('仅本轮本会话空闲才释放等待，完成后清除监听', async t => {
  const c = fixture(t);
  c.sessionId = sid;
  c.busyWithoutPrompt = true;
  const result = CodeAgentServeSession.prototype.waitServeIdle.call({ client: c }, 1500);
  assert.equal(c.listenerCount('serve-idle'), 1);
  const idle = id => ({ type: 'session.idle', properties: { sessionID: id } });
  c.handleEvent(idle('foreign'));
  c.handleEvent(idle(sid), c.round - 1);
  assert.equal(c.listenerCount('serve-idle'), 1);
  assert.equal(c.busyWithoutPrompt, true);
  c.handleEvent(idle(sid));
  assert.equal(c.listenerCount('serve-idle'), 0);
  await result;
  assert.equal(c.busyWithoutPrompt, false);
});

test('等待超时不伪造空闲，定时器移除监听', async t => {
  const c = fixture(t);
  c.busyWithoutPrompt = true;
  await CodeAgentServeSession.prototype.waitServeIdle.call({ client: c }, 10);
  assert.equal(c.busyWithoutPrompt, true);
  assert.equal(c.listenerCount('serve-idle'), 0);
});
