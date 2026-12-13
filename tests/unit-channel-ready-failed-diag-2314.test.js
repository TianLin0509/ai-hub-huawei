'use strict';
// #2314：去终端时终端没在限时内就绪，本机诊断（diagnostics/channel-handoff.jsonl）要留下当时屏幕末尾几行（截断），
// 远程才能定因；成功时照旧只记 terminal-ready。诊断只在本机，不进一键反馈。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');

function setup(ready) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chready-'));
  const adapter = { kind: 'claude', nativeId: () => 'native-1', prelude: () => null, ready };
  const host = { context: () => ({}), setChannel: () => {}, isTurnActive: () => false, holderOf: () => null, isChannelDead: () => false };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir, host, registry: { adapterFor: () => adapter }, policy: new FallbackPolicy() });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  const diag = () => fs.readFileSync(path.join(dir, 'diagnostics', 'channel-handoff.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { c, st: c.states.get('s'), diag, dir };
}

test('#2314 ready timeout writes terminal-ready-failed with the truncated last screen lines', async t => {
  const { c, st, diag, dir } = setup(() => new Promise(() => {}));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i} ` + 'x'.repeat(60));
  const ctx = { screenText: o => { asked.push(o); return lines.slice(-(o?.lastLines || 40)).join('\n'); }, writeRaw: () => {} };
  await assert.rejects(c._readyWithPrelude(st, ctx, 'pty', 60, '终端 0 秒内未就绪'), /未就绪/);
  const row = diag().find(d => d.event === 'terminal-ready-failed');
  assert.ok(row, '就绪超时要留诊断');
  assert.equal(row.channel, 'pty');
  assert.match(row.error, /未就绪/);
  assert.equal(typeof row.screenTail, 'string');
  assert.ok(row.screenTail.length > 0 && row.screenTail.length <= 600, String(row.screenTail.length));
  assert.match(row.screenTail, /line 39/, '保留的是屏幕末尾');
  assert.ok(asked.some(o => o && o.lastLines === 12));
  assert.ok(!diag().some(d => d.event === 'terminal-ready'), '失败时不记成功');
});

test('#2314 ready success still writes terminal-ready only; a screen reader that throws does not hide the failure', async t => {
  const ok = setup(async () => {});
  t.after(() => fs.rmSync(ok.dir, { recursive: true, force: true }));
  await ok.c._readyWithPrelude(ok.st, { screenText: () => 'ready', writeRaw: () => {} }, 'pty', 1000, 'x', { deadline: Date.now() + 10 });
  assert.ok(ok.diag().some(d => d.event === 'terminal-ready'));
  assert.ok(!ok.diag().some(d => d.event === 'terminal-ready-failed'));

  const bad = setup(async () => { throw new Error('not ready'); });
  t.after(() => fs.rmSync(bad.dir, { recursive: true, force: true }));
  let calls = 0;
  const ctx = { screenText: () => { calls += 1; if (calls > 1) throw new Error('screen gone'); return ''; }, writeRaw: () => {} };
  await assert.rejects(bad.c._readyWithPrelude(bad.st, ctx, 'pty', 1000, 'x'), /not ready/);
  const row = bad.diag().find(d => d.event === 'terminal-ready-failed');
  assert.ok(row);
  assert.equal(row.screenTail, '');
});
