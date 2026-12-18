'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
const { SessionRetirement } = require('../core/codeagent-serve-retirement');
const tick = () => new Promise(resolve => setImmediate(resolve));

// 正式包单后台 8 卡同发的受理时序（毫秒，已去除对话和标识）。按实测 POST 顺序重放。
// 第八条也收到 202，却没有消息编号，160 秒无 busy 和回答。用事件推进，不靠 sleep 卡时钟。
const observed = [
  [1, 65, 79, 867, 10223], [3, 1320, 1417, 2802, 11278],
  [2, 1323, 1429, 2810, 12341], [4, 1597, 1652, 3350, 11847],
  [5, 3493, 3668, 4543, 12737], [6, 4201, 4808, 5859, 12488],
  [7, 4817, 4969, 6456, 12022], [8, 4818, 4976, null, null],
];
function setup(t) {
  const calls = [], clients = [], shared = new SessionRetirement();
  function send(id, generation = shared, options = {}) {
    const host = new EventEmitter();
    host.retirement = generation;
    const c = new CodeAgentServeClient({ host, cwd: process.cwd() });
    clients.push(c);
    c.retirement = generation;
    c.sessionId = String(id);
    c._subscribe = async () => {};
    c.call = async (method, url) => {
      assert.match(url, /\/prompt_async\?/);
      calls.push(id);
      return { status: 202, json: { message_id: 'q' + id } };
    };
    const result = c.request('session/prompt', { sessionId: c.sessionId, prompt: [], ...options });
    result.catch(() => {}); // 测试清理时关闭没有轮到的连接
    const emit = (type, fields = {}) => c.handleEvent({ type, properties: { sessionID: c.sessionId, ...fields } });
    return {
      c, result, emit,
      busy: () => emit('session.status', { status: { type: 'busy' } }),
      answer: () => emit('message.updated', { info: { id: 'a' + id, role: 'assistant' } }),
      end: () => emit('session.idle'),
    };
  }
  t.after(() => clients.forEach(c => c.close()));
  return { calls, send };
}

test('同后台 8 卡突发：首条回答仍未结束时不发末路，空出一位后只提交一次', async t => {
  const { calls, send } = setup(t);
  const cards = new Map();
  const events = observed.flatMap(([id, post, ack, busy, answer]) =>
    [[post, 'post'], [ack, 'ack'], [busy, 'busy'], [answer, 'answer']].filter(([at]) => at != null)
      .map(([at, kind]) => ({ at, kind, id }))).sort((x, y) => x.at - y.at);
  for (const { at, kind, id } of events) {
    if (kind === 'post') cards.set(id, send(id));
    if (kind === 'busy') cards.get(id).busy();
    if (kind === 'answer') cards.get(id).answer();
    await tick();
    if (at === 4976 || at === 6456) assert.deepEqual(calls, [1, 3, 2, 4, 5, 6, 7]);
    if (at === 10223) assert.equal(calls.length, 7);
  }
  assert.equal(calls.length, 7);
  cards.get(1).end();
  await tick();
  assert.deepEqual(calls, observed.map(row => row[0]));
  cards.get(8).busy();
  cards.get(8).answer();
  for (const card of cards.values()) {
    card.end();
    assert.equal((await card.result).stopReason, 'end_turn');
  }
});

test('各代后台独立；等候时停止或关闭不发送，后面的卡按顺序接上', async t => {
  const { calls, send } = setup(t);
  const cards = Array.from({ length: 11 }, (_, i) => send(i + 1));
  send(12, new SessionRetirement());
  send(13, null);
  await tick();
  assert.deepEqual(calls, [1, 2, 3, 4, 5, 6, 7, 12, 13]);
  await cards[7].c.notify('session/cancel', { sessionId: '8' });
  await assert.rejects(cards[7].result, { notSent: true, cancelled: true });
  assert.equal(cards[7].c.round, 0);
  cards[8].c.close();
  await assert.rejects(cards[8].result, { notSent: true });
  cards[0].busy();
  cards[0].end();
  await tick();
  assert.equal(calls.at(-1), 10);
  cards[1].answer();
  cards[1].answer();
  cards[1].busy();
  cards[1].end();
  await tick();
  assert.deepEqual(calls.slice(9), [10, 11]);
});

test('排队十分钟不丢失，等前一条结束才发，取消的后续不补发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, send } = setup(t);
  const cards = Array.from({ length: 9 }, (_, i) => send(i + 1));
  await tick();
  t.mock.timers.tick(600000);
  await tick();
  assert.equal(cards[7].c.pending?.ahead, 7);
  await cards[8].c.notify('session/cancel', { sessionId: '9' });
  await assert.rejects(cards[8].result, { notSent: true, cancelled: true });
  assert.deepEqual(calls, [1, 2, 3, 4, 5, 6, 7]);
  cards[0].busy(); cards[0].end();
  await tick();
  assert.deepEqual(calls, [1, 2, 3, 4, 5, 6, 7, 8]);
  cards[7].busy(); cards[7].end();
  assert.equal((await cards[7].result).stopReason, 'end_turn');
  assert.equal(calls.length, 8);
});
