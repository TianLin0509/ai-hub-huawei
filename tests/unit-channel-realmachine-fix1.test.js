'use strict';
// 真机压测实锤缺陷第 1 批的单测（每条先在修复前失败）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelHost } = require('../core/session-channel-host');

function hostWith(info) {
  const sessions = new Map([['s1', { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', ...info }, pty: { pid: 1 } }]]);
  return createChannelHost({ sessions });
}

// A15/C07：终端里跑长命令（ping）时 Claude hook 把会话标成 running；结构化运行态是停下前的旧快照。
test('[真机2] 走终端时 hook 报 running：终端回合判忙，卡片发话应排队而不是抢切', () => {
  const host = hostWith({ status: 'running', runtimeBackend: null, nativeRuntime: { state: 'completed' } });
  assert.equal(host.isTurnActive('s1'), true);
});

test('[真机2] 走终端且空闲：不判忙', () => {
  const host = hostWith({ status: 'idle', runtimeBackend: null, nativeRuntime: { state: 'completed' } });
  assert.equal(host.isTurnActive('s1'), false);
});
