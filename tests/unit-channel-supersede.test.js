'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
function setup() {
  const calls = [];
  const hooks = {};
  const adapter = {
    nativeId: () => 'n-1', prelude: () => null,
    stopStructured: async () => { calls.push('stopStructured'); },
    stopPty: async () => { calls.push('stopPty'); },
    startPty: async (_c, o) => { calls.push('startPty' + (o.force ? ':force' : '')); if (hooks.startPty) return hooks.startPty(o); },
    startStructured: async () => { calls.push('startStructured'); if (hooks.startStructured) return hooks.startStructured(); },
    ready: async () => {},
    transcriptTail: async () => ({ userEntries: [], complete: true }),
  };
  const host = { context: () => ({ info: {} }), deliver: async () => ({ ok: true }), channelPids: () => ({ killablePids: [], sharedHostPid: null, attachedPid: null }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chsuper-'));
  const processTree = { snapshot: async () => [], killFromSnapshot: async () => ({ ok: true, killed: [], skipped: [], failed: [] }) };
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} }, processTree });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'k' });
  return { c, calls, hooks };
}
const wait = ms => new Promise(r => setTimeout(r, ms));

test('N1：回滚途中点强制用终端打开——回滚醒来后不改回结构化、不抢写锁', async () => {
  const { c, calls, hooks } = setup();
  const g = gate();
  hooks.startPty = o => { if (!o.force) throw new Error('终端起不来'); };   // 冷接目标失败 → 回滚
  hooks.startStructured = () => g.p;                                          // 回滚拉起来源卡住
  const t = c.takeover('s', 'pty', { immediate: true });
  await wait(50);
  assert.ok(calls.includes('startStructured'), '已进入回滚');
  const f = await c.forceTerminal('s', {});
  assert.equal(f.ok, true);
  g.open();
  const r = await t;
  assert.equal(r.superseded, true);
  const st = c.getState('s');
  assert.deepEqual([st.channel, st.phase, st.manual], ['pty', 'active', true], '记录以强制出口为准');
  assert.equal(c.inputGate('s', 'pty', st.epoch).ok, true, '写权仍在终端');
  assert.equal(c.inputGate('s', 'structured').ok, false, '结构化不再有写权');
});

test('N3：交接途中关闭会话——在途交接停手，不再拉起', async () => {
  const { c, calls, hooks } = setup();
  const g = gate();
  hooks.startPty = () => g.p;
  const t = c.takeover('s', 'pty', { immediate: true });
  await wait(50);
  c.unregister('s');
  g.open();
  const r = await t;
  assert.equal(r.superseded, true);
  assert.equal(calls.filter(x => x.startsWith('start')).length, 1, '没有回滚重开');
});

test('N4：原地重启期间不能交接、不跑延后接管；结束后恢复', async () => {
  const { c } = setup();
  assert.equal(c.beginRestart('s', 'account-switch').ok, true);
  assert.equal(c.isBusy('s'), true);
  const r = await c.takeover('s', 'pty', { immediate: true });
  assert.equal(r.ok, false); assert.match(r.error, /正在重启/);
  assert.equal(c.beginRestart('s', 'again').ok, false, '重启中再重启被拒');
  c.endRestart('s');
  assert.equal((await c.takeover('s', 'pty', { immediate: true })).ok, true);
});

test('冷接超时即真取消——迟到的启动拿到的代号已作废', async () => {
  const calls = [];
  let seenToken = null;
  const g = gate();
  const adapter = {
    nativeId: () => 'n-1', prelude: () => null,
    stopStructured: async () => { calls.push('stopStructured'); },
    stopPty: async () => { calls.push('stopPty'); },
    startPty: async ctx => { calls.push('startPty'); seenToken = ctx.channelToken; await g.p; },
    startStructured: async () => { calls.push('startStructured'); },
    ready: async () => {},
    transcriptTail: async () => ({ userEntries: [], complete: true }),
  };
  const host = { context: () => ({ info: {} }), deliver: async () => ({ ok: true }), channelPids: () => ({ killablePids: [], sharedHostPid: null, attachedPid: null }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chsuper-to-'));
  const processTree = { snapshot: async () => [], killFromSnapshot: async () => ({ ok: true, killed: [], skipped: [], failed: [] }) };
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} }, processTree,
    budgets: { cold: 150, hot: 150 } });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'k' });
  const r = await c.takeover('s', 'pty', { immediate: true });
  assert.equal(r.ok, false);
  assert.equal(typeof seenToken, 'function');
  assert.equal(seenToken(), false, '超时后迟到的启动看到代号已作废，宿主会自己停掉它');
  g.open();
});

