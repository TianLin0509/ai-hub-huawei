'use strict';
// 「需要在终端里做」卡有主进程处理器。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerChannelIpc, NOT_MANAGED } = require('../main/ipc/channel-handlers');

function fakeIpc() {
  const handlers = new Map();
  return { handlers, handle: (name, fn) => handlers.set(name, fn), invoke: (name, req) => handlers.get(name)({}, req) };
}

function fakeController(ids = ['s1']) {
  const c = new EventEmitter();
  c.calls = [];
  c.has = id => ids.includes(id);
  c.getState = id => (ids.includes(id) ? { sessionId: id, channel: 'structured', phase: 'active' } : null);
  c.takeover = async (id, to, o) => { c.calls.push(['takeover', id, to, o]); return { ok: true, channel: to }; };
  c.clearNeedsTerminal = id => { c.calls.push(['clearNeedsTerminal', id]); return true; };
  c.host = { channelPids: () => ({ killablePids: [11], sharedHostPid: null, attachedPid: null }) };
  return c;
}

test('no controller: every invoke answers not-managed and nothing is created', async () => {
  const ipc = fakeIpc();
  let created = 0, listeners = 0;
  registerChannelIpc(ipc, { getController: () => null, onController: () => { listeners += 1; }, sendToRenderer: () => { created += 1; } });
  assert.equal(listeners, 1);
  for (const name of ['channel:takeover', 'channel:resolve-unknown', 'channel:force-pty', 'channel:send-queued-now', 'channel:resolve-needs-terminal']) {
    const r = await ipc.invoke(name, { sessionId: 's1', to: 'pty', id: 'x' });
    assert.equal(r.ok, false, name);
    assert.equal(r.error, NOT_MANAGED, name);
  }
  assert.equal(await ipc.invoke('channel:get-state', { sessionId: 's1' }), null);
  assert.deepEqual(await ipc.invoke('channel:view', { sessionId: 's1', viewing: true }), { ok: false });
  assert.equal(created, 0, 'no push without a controller');
});

test('controller created later: subscribes once and forwards state / settled / delivered', async () => {
  const ipc = fakeIpc();
  const sent = [];
  let current = null; let notify = null;
  registerChannelIpc(ipc, { getController: () => current, onController: cb => { notify = cb; }, sendToRenderer: (ch, p) => sent.push([ch, p]) });
  current = fakeController();
  notify(current);
  notify(current); // second notification must not double-subscribe
  current.emit('channel-state', { sessionId: 's1', phase: 'active' });
  current.emit('submission-settled', { sessionId: 's1', result: 'delivered' });
  current.emit('outbox-delivered', { sessionId: 's1', outboxId: 'o1' });
  assert.deepEqual(sent.map(x => x[0]), ['channel-state', 'channel-submission-settled', 'channel-outbox-delivered']);
  const r = await ipc.invoke('channel:takeover', { sessionId: 's1', to: 'pty', cols: 120, rows: 5000 });
  assert.equal(r.ok, true);
  assert.deepEqual(current.calls[0].slice(0, 3), ['takeover', 's1', 'pty']);
  assert.equal(current.calls[0][3].cols, 120);
  assert.equal(current.calls[0][3].rows, null, 'out-of-range rows dropped');
  const st = await ipc.invoke('channel:get-state', { sessionId: 's1' });
  assert.deepEqual(st.pids.killablePids, [11]);
  assert.equal(await ipc.invoke('channel:get-state', { sessionId: 'other' }), null);
});

test('resolve-needs-terminal clears the controller flag and broadcasts', async () => {
  const ipc = fakeIpc();
  const sent = [];
  const c = fakeController();
  registerChannelIpc(ipc, { getController: () => c, sendToRenderer: (ch, p) => sent.push([ch, p]) });
  const r = await ipc.invoke('channel:resolve-needs-terminal', { sessionId: 's1', action: 'dismiss' });
  assert.deepEqual(r, { ok: true, cleared: true });
  assert.deepEqual(c.calls.at(-1), ['clearNeedsTerminal', 's1']);
  assert.deepEqual(sent.at(-1), ['channel-needs-terminal-resolved', { sessionId: 's1', action: 'dismiss' }]);
  delete c.clearNeedsTerminal;
  assert.deepEqual(await ipc.invoke('channel:resolve-needs-terminal', { sessionId: 's1', action: 'takeover' }), { ok: true, cleared: false });
  assert.equal((await ipc.invoke('channel:resolve-needs-terminal', { sessionId: 'bad id!' })).ok, false);
});
