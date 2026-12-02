'use strict';
// 评审 N7：发送前的原生恢复（prepareForNewPrompt 里的断线重连）不能绕过控制器，和交接 / 兜底并发出第二个写入方。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

function setup({ hangStop = false } = {}) {
  const calls = [];
  let release = null;
  const adapter = {
    nativeId: () => 'n-1',
    prelude: () => null,
    stopStructured: () => { calls.push('stopStructured'); return hangStop ? new Promise(r => { release = r; }) : Promise.resolve(); },
    stopPty: () => Promise.resolve(),
    startPty: () => { calls.push('startPty'); return Promise.resolve(); },
    startStructured: () => { calls.push('startStructured'); return Promise.resolve(); },
    ready: () => Promise.resolve(),
    transcriptTail: () => Promise.resolve({ userEntries: [], complete: true }),
  };
  const host = { context: () => ({ info: {}, killTree: () => Promise.resolve(true) }), deliver: () => Promise.resolve({ ok: true }),
    channelPids: () => ({ killablePids: [], sharedHostPid: null, attachedPid: null }), isChannelDead: () => false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chprep-'));
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} }, budgets: { cold: 5000 } });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'k' });
  return { c, calls, release: () => release && release() };
}

test('交接进行中发消息：不自己重连，抛 channel-busy 交给待发箱', async () => {
  const { c, calls, release } = setup({ hangStop: true });
  const handoff = c.takeover('s', 'pty');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(c.getState('s').phase, 'handing-off');
  let prepared = 0;
  await assert.rejects(c.prepareStructuredSend('s', async () => { prepared++; }), err => err.code === 'channel-busy');
  assert.equal(prepared, 0, '交接中不跑原生恢复');
  release();
  await handoff;
  assert.ok(calls.includes('startPty'));
  // 交接到终端之后：写入方不是结构化，同样不做原生恢复
  await assert.rejects(c.prepareStructuredSend('s', async () => { prepared++; }), err => err.code === 'channel-busy');
  assert.equal(prepared, 0);
});

test('原生恢复与随后到来的交接串行：交接等恢复做完才开始停来源', async () => {
  const { c, calls } = setup();
  const order = [];
  let finish;
  const recovering = c.prepareStructuredSend('s', () => new Promise(r => { order.push('recover-start'); finish = () => { order.push('recover-end'); r(); }; }));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(c.isBusy('s'), true, '恢复期间算忙：断开事件不触发兜底重连');
  const handoff = c.takeover('s', 'pty');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(calls.includes('stopStructured'), false, '恢复没做完，交接不动来源');
  finish();
  await recovering;
  await handoff;
  assert.deepEqual(order, ['recover-start', 'recover-end']);
  assert.ok(calls.indexOf('stopStructured') >= 0);
});

test('不受控制器管理的会话：照旧直接恢复', async () => {
  const { c } = setup();
  let prepared = 0;
  await c.prepareStructuredSend('other', async () => { prepared++; });
  assert.equal(prepared, 1);
});
