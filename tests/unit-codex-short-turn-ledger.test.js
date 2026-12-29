'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { SessionManager } = require('../core/session-manager');
const { BACKEND, createNativeRuntime, reduceNativeRuntime } = require('../core/codex-native-runtime');

const second = 1798466400;
const base = second * 1000;
const threadId = 'desktop-thread';
const sid = 'team-lead';

function fixture(offset = 389, id = 'second') {
  const manager = Object.create(SessionManager.prototype);
  EventEmitter.call(manager);
  const bound = reduceNativeRuntime(createNativeRuntime(), {
    type: 'snapshot', at: base - 1000, thread: { id: threadId, status: { type: 'idle' }, turns: [] },
  });
  const started = reduceNativeRuntime(bound, {
    type: 'started', at: base + offset, threadId, turn: { id, status: 'inProgress' },
  });
  const entry = { info: { id: sid, kind: 'codex', runtimeBackend: BACKEND, nativeRuntime: started } };
  manager.sessions = new Map([[sid, entry]]);
  manager.noteAgentTurnStarted(sid, { turnId: id, startedAt: started.startedAt, signalSource: BACKEND });
  assert.equal(manager.isAgentTurnActive(sid), true);
  const end = (status, completedAt, at = base + 461, turnId = id) => reduceNativeRuntime(started, {
    type: 'completed', at, threadId, turn: { id: turnId, status, completedAt },
  });
  return { manager, started, end };
}

// 实测 Codex 0.180.0，第二轮在同一秒的 389 ms 开始、461 ms 收尾。
// 完成只带秒，旧代码算出耗时 -389 ms。界面已完成，小队仍在等负责人。
test('同一秒内的快速作答应解除负责人的忙碌标记', () => {
  const { manager, started, end } = fixture();
  const finished = end('completed', second);
  assert.equal(finished.state, 'completed');
  const event = { turnId: finished.turnId, completedAt: finished.completedAt, signalSource: BACKEND };
  assert.equal(manager.noteAgentTurnFinished(sid, event), true);
  assert.equal(manager.isAgentTurnActive(sid), false);
  assert.equal(manager.isCurrentAgentTurnEvent(sid, event), true);
  assert.ok(finished.completedAt >= started.startedAt && finished.completedAt <= base + 461);
  assert.equal(manager.noteAgentTurnFinished(sid, event), false);
  assert.equal(started.completedAt, 0);
});

test('用户中断和失败也能收尾，但保留各自结果', () => {
  for (const status of ['interrupted', 'failed']) {
    const { manager, end } = fixture();
    const finished = end(status, second);
    assert.equal(finished.state, status);
    assert.equal(manager.noteAgentTurnFinished(sid, { turnId: finished.turnId,
      [status === 'interrupted' ? 'abortedAt' : 'failedAt']: finished.completedAt }), true);
    assert.equal(manager.isAgentTurnActive(sid), false);
  }
});

test('不同编号、早了一整秒的记录、不同线程和过期连接都不能放行新一轮', () => {
  const { manager, started, end } = fixture();
  assert.equal(end('completed', second, base + 461, 'first'), started);
  const event = { type:'completed', at:base + 461, threadId,
    turn:{ id:started.turnId, status:'completed', completedAt: second } };
  assert.equal(reduceNativeRuntime(started, { ...event, threadId:'foreign' }), started);
  assert.equal(reduceNativeRuntime(started, { ...event, epoch: started.epoch - 1 }), started);
  const old = end('completed', second - 1);
  assert.equal(old.completedAt, base - 1000);
  assert.equal(manager.noteAgentTurnFinished(sid, { turnId:old.turnId, completedAt:old.completedAt }), false);
  assert.equal(manager.noteAgentTurnFinished(sid, { turnId:'first', completedAt:base + 461 }), false);
  assert.equal(manager.isAgentTurnActive(sid), true);
});

test('跨秒、带毫秒和没有上报结束时间时，保留原来的计时方式', () => {
  const { end } = fixture();
  assert.equal(end('completed', second + 1, base + 1210).completedAt, base + 1000);
  assert.equal(end('completed', second + .5, base + 700).completedAt, base + 500);
  assert.equal(end('completed', undefined).completedAt, base + 461);
  const first = fixture(-1003, 'first');
  assert.equal(first.end('completed', second, base + 500).completedAt - first.started.startedAt, 1003);
});

test('延迟到达的同秒回执不能借后续秒数增加耗时，重复的结束不能覆盖原值', () => {
  const { started, end } = fixture();
  const finished = end('completed', second, base + 1950);
  assert.ok(finished.completedAt >= started.startedAt && finished.completedAt < base + 1000);
  const twice = reduceNativeRuntime(finished, { type: 'completed', threadId, at: base + 3060,
    turn: { id: started.turnId, status: 'completed', completedAt: second + 3 } });
  assert.equal(twice, finished);
});
