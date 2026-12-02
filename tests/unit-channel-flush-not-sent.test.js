'use strict';
// 交接后放行待发箱时被拒收（notSent），群聊 / 组队等结果的一方必须收到「未发送」结算，
// 不能永远挂着；卡片里亲手打的话仍留在待发箱下次再发。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');

function world() {
  const w = { alive: true, rejectAll: false, delivered: [], transcript: [] };
  let release;
  const gate = new Promise(r => { release = r; });
  const adapter = {
    kind: 'claude', hotAttach: false,
    nativeId: () => 'native-1',
    async stopStructured() { w.alive = false; },
    async stopPty() { w.alive = false; },
    async startStructured() { w.alive = true; },
    async startPty() { await gate; w.alive = true; },
    async reconnectStructured() { w.alive = true; },
    prelude: () => null,
    async ready() {},
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail() { return { userEntries: [], danglingTool: null, complete: true }; },
  };
  const host = {
    context: () => ({ info: {}, screenText: () => '', writeRaw: () => {} }),
    async deliver(_sid, text) {
      if (w.rejectAll) return { ok: false, notSent: true, error: 'rejected' };
      w.delivered.push(text); w.transcript.push(text);
      return { ok: true, sendStatus: 'ok' };
    },
    setChannel: () => {},
    isTurnActive: () => false,
    wasTurnActive: () => false,
    async interrupt() {},
    holderOf: () => null,
    isChannelDead: () => false,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chflush-'));
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir, host, registry: { adapterFor: () => adapter }, policy: new FallbackPolicy() });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  return { w, c, release };
}

test('放行时拒收：群聊等待方收到未发送结算 + submission-settled(not-sent)，条目撤下不再补发', async () => {
  const { w, c, release } = world();
  const settled = [];
  c.on('submission-settled', e => settled.push(e));
  const t = c.takeover('s', 'pty', { auto: true, reason: '测试' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(c.getState('s').phase, 'handing-off');
  const groupWait = c.submit('s', '群聊消息', 'group');
  await new Promise(r => setTimeout(r, 10));
  w.rejectAll = true;
  release();
  assert.ok((await t).ok);
  const r = await Promise.race([groupWait, new Promise(res => setTimeout(() => res('timeout'), 1000))]);
  assert.notEqual(r, 'timeout', '群聊等待方不能永远挂着');
  assert.ok(!r.ok && r.notSent, '如实返回未发送');
  assert.deepEqual(settled.map(e => e.outcome), ['not-sent']);
  // 群聊 waitQueuedDelivery 按 sessionId + outboxId 匹配，必须和入队回执是同一个 outboxId。
  assert.ok(r.queued && r.outboxId, '等待方结算结果带入队回执的 outboxId');
  assert.equal(settled[0].sessionId, 's');
  assert.equal(settled[0].outboxId, r.outboxId);
  // 界面在「没发出」时把原文放回输入框：结算负载带条目原文。
  assert.equal(settled[0].text, '群聊消息');
  assert.equal(c.getState('s').outboxPending, 0, '撤下，不会再被补发');
  w.rejectAll = false;
  await c.takeover('s', 'structured');
  assert.deepEqual(w.delivered, [], '撤下后交回也不会补发');
});

test('放行时拒收：卡片里亲手打的话留在待发箱，不发结算', async () => {
  const { w, c, release } = world();
  const settled = [];
  c.on('submission-settled', e => settled.push(e));
  const t = c.takeover('s', 'pty', { auto: true, reason: '测试' });
  await new Promise(r => setTimeout(r, 20));
  const q = await c.submit('s', '卡片里打的字', 'user');
  assert.ok(q.queued);
  w.rejectAll = true;
  release();
  assert.ok((await t).ok);
  assert.deepEqual(settled, []);
  assert.equal(c.getState('s').outboxPending, 1, '留着下次放行');
});

