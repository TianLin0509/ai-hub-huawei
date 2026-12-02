'use strict';
// 修订 6 K3：控制器是唯一按键人。ready 期间 ctx.preludeManaged=true（结束后还原）；
// 有屏幕的 PTY 按句柄预算（ctx.consumePreludeRetry）按键，同一终端多次 ready 共用预算。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');
const screen = require('../core/channel/screen');

function setup() {
  const handle = { cols: 80, rows: 10, listeners: [], onData(fn) { this.listeners.push(fn); return { dispose() {} }; }, onExit() { return { dispose() {} }; } };
  screen.trackPty(handle);
  const writes = [];
  const seen = [];
  const ctx = {
    info: {},
    screenText: () => '🔒 locked',
    writeRaw: k => writes.push(k),
    consumePreludeRetry: (key, max) => screen.consumeRetry(handle, key, max),
  };
  const adapter = {
    prelude: text => (text.includes('🔒') ? { id: 'lock', keys: 'r', maxRetries: 3, delayMs: 0 } : null),
    async ready(c) { seen.push(c.preludeManaged); await new Promise(r => setTimeout(r, 1200)); },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chprelude-'));
  const c = new ChannelController({ dataDir: dir, host: { context: () => ctx }, registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  return { c, ctx, writes, seen, handle, adapter };
}

test('ready 期间 preludeManaged=true，结束后还原；同一终端两次 ready 共按不超过 3 次', async () => {
  const { c, ctx, writes, seen, handle, adapter } = setup();
  const st = { sessionId: 's', kind: 'codeagent', adapter };
  await c._readyWithPrelude(st, ctx, 'pty', 10000, 'x');
  assert.deepEqual(seen, [true]);
  assert.equal(ctx.preludeManaged, undefined);
  await c._readyWithPrelude(st, ctx, 'pty', 10000, 'x');
  assert.equal(writes.length, 3, '同一句柄跨两次 ready 共用 3 次预算');
  assert.equal(screen.retryCount(handle, 'lock'), 3);
});

test('没登记屏幕（consumePreludeRetry 返回 null）退回本次计数表', async () => {
  const { c, ctx, writes, adapter } = setup();
  ctx.consumePreludeRetry = () => null;
  await c._readyWithPrelude({ sessionId: 's', kind: 'codeagent', adapter }, ctx, 'pty', 10000, 'x');
  assert.equal(writes.length, 3);
});
