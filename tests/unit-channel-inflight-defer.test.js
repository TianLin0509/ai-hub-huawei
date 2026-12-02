'use strict';
// 卡片发话后还在「正在提交给 Claude」（send 已进、回合开始事件没到）时点「后台」，
// 控制器不能判空闲立即冷接把这次提交打掉：要按 K2 延后，等提交落定、那一轮结束再交接；记录里该句只出现 1 次且被执行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');

function world() {
  const w = { alive: true, turnActive: false, transcript: [], executed: [], stops: 0, starts: [] };
  const adapter = {
    kind: 'claude', hotAttach: false,
    nativeId: () => 'native-1',
    async stopStructured() { w.stops++; w.alive = false; },
    async stopPty() { w.alive = false; },
    async startStructured() { w.alive = true; },
    async startPty(_ctx, o) { w.starts.push(o.resumeId); w.alive = true; },
    async reconnectStructured() { w.alive = true; },
    prelude: () => null,
    async ready() {},
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail(_c, o = {}) { const f = Number.isInteger(o.since) ? o.since : 0; return { userEntries: w.transcript.slice(f).map((text, i) => ({ text, pos: f + i })), danglingTool: null, complete: true }; },
  };
  const host = {
    context: () => ({ info: {}, screenText: () => '', writeRaw: () => {} }),
    async deliver() { return { ok: true, sendStatus: 'ok' }; },
    setChannel: () => {},
    isTurnActive: () => w.turnActive,
    wasTurnActive: () => false,
    async interrupt() { w.turnActive = false; },
    holderOf: () => null,
    isChannelDead: () => !w.alive,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chinflight-'));
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir, host, registry: { adapterFor: () => adapter }, policy: new FallbackPolicy() });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  return { w, c };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('提交在途时点「后台」→ 延后；提交落定、回合结束后才交接，该句只执行 1 次', async () => {
  const { w, c } = world();
  let accept;
  const accepted = new Promise(r => { accept = r; });
  // 结构化提交：写进进程要一会儿，期间宿主还看不到回合开始（isTurnActive=false）。
  const sending = c.submit('s', '数到 80', 'user', {}, async text => {
    await accepted;
    if (!w.alive) return { ok: false, notSent: true }; // 被停掉就丢句（回归现象）
    w.transcript.push(text); w.executed.push(text); w.turnActive = true;
    return { ok: true, sendStatus: 'ok' };
  });
  await sleep(10);
  const t = await c.takeover('s', 'pty');
  assert.ok(t.ok && t.deferred && t.deferredTo === 'pty', '提交在途算忙，登记延后');
  assert.equal(w.stops, 0, '没停结构化');
  accept();
  assert.ok((await sending).ok, '这句送达');
  await sleep(600);
  assert.equal(w.stops, 0, '回合在跑，仍在延后');
  assert.equal(c.getState('s').channel, 'structured');
  w.turnActive = false;
  c.noteTurnEnded('s');
  for (let i = 0; i < 50 && c.getState('s').channel !== 'pty'; i++) await sleep(20);
  assert.equal(c.getState('s').channel, 'pty', '回合结束后自动交接');
  assert.deepEqual(w.executed, ['数到 80'], '执行 1 次');
  assert.equal(w.transcript.filter(x => x === '数到 80').length, 1, '记录里只 1 次');
});

test('没有在途提交、回合也没在跑时点「后台」照旧立即交接', async () => {
  const { w, c } = world();
  const t = await c.takeover('s', 'pty');
  assert.ok(t.ok && !t.deferred);
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(w.stops, 1);
});
