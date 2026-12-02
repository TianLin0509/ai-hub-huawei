'use strict';
// 「待发 / 排队 N 条」只计真正等投递的条目：空闲时发首句，话已交给原生侧、还没在会话记录里核对到（在途 sent）
// 不算排队；状态行与侧栏、控制器推送的 channel-state 同一口径。真排队（pending）照常显示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fake = require('./fixtures/channel-fake-adapters');
const { createChannelStateStore, deriveChannelStatus, sidebarChannelNote } = require('../renderer/channel-status.js');

const S = Object.freeze({ channelPrimary: 'structured' });
const idle = { state: 'completed' };

function render(event) {
  const store = createChannelStateStore();
  store.apply(event);
  const state = store.get(event.sessionId);
  return { line: deriveChannelStatus(S, state, { now: Date.now(), runtime: idle }).text, side: sidebarChannelNote(S, state) };
}

test('空闲发首句：在途期间待发计数为 0，状态行与侧栏不报排队；结算后仍为 0', async () => {
  const { c, host, events } = fake.harness('claude');
  const deliver = host.deliver;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let entered = false;
  host.deliver = async (...args) => { entered = true; await gate; return deliver(...args); };
  const sending = c.submit('s', '你好', 'user', { viewOrigin: 'card' });
  assert.ok(await fake.until(() => entered), '首句已交给原生侧');

  const mid = c.getState('s');
  assert.equal(mid.outboxPending, 0, '在途（已发出待核对）不算待发');
  assert.equal(mid.outboxInFlight, 1, '在途单列计数');
  assert.ok(events.length > 0);
  assert.deepEqual(events.map(e => e.outboxPending).filter(n => n !== 0), [], '推送的 channel-state 同一口径');
  const shown = render(mid);
  assert.doesNotMatch(shown.line, /待发|排队/, '状态行：' + shown.line);
  assert.equal(shown.side, null, '侧栏不出排队：' + JSON.stringify(shown.side));

  release();
  const r = await sending;
  assert.equal(r.ok, true, JSON.stringify(r));
  await c._serial('s', async () => {});
  assert.equal(c.getState('s').outboxPending, 0);
  assert.deepEqual(events.map(e => e.outboxPending).filter(n => n !== 0), []);
});

test('真排队（还没投递的条目）：待发计数为 1，状态行写「待发 1 条」、侧栏写「排队 1 条」', async () => {
  const { c } = fake.harness('claude');
  const st = c.states.get('s');
  st.outbox.add('等着发的话', 'group', {});
  const state = c.getState('s');
  assert.equal(state.outboxPending, 1);
  assert.equal(state.outboxInFlight, 0);
  const shown = render(state);
  assert.match(shown.line, /待发 1 条/);
  assert.equal(shown.side?.label, '排队 1 条');
});

test('已发出在途与真排队并存：只数排队的那条', async () => {
  const { c } = fake.harness('claude');
  const st = c.states.get('s');
  st.outbox.add('已发出的', 'user', { sent: { cursor: 0 } });
  st.outbox.add('排队的', 'group', {});
  const state = c.getState('s');
  assert.equal(state.outboxPending, 1);
  assert.equal(state.outboxInFlight, 1);
  assert.equal(render(state).side?.label, '排队 1 条');
});
