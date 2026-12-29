'use strict';
// 离开终端后自动收起失败时不能无限重试：每次失败都会把终端关掉重开。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');
const wait = ms => new Promise(r => setTimeout(r, ms));

function rig(t, { startPty = () => {}, startStructured = () => {} } = {}) {
  const w = { alive: true, starts: [] };
  const adapter = {
    kind: 'claude', hotAttach: false, nativeId: () => 'native-1', prelude: () => null,
    async stopStructured() { w.alive = false; }, async stopPty() { w.alive = false; },
    async startStructured() { w.starts.push('structured'); await startStructured(); w.alive = true; },
    async startPty() { w.starts.push('pty'); await startPty(); w.alive = true; },
    async ready() {}, async transcriptCursor() { return 0; },
    async transcriptTail() { return { userEntries: [], danglingTool: null, complete: true }; },
  };
  const host = { context: () => ({ info: {}, screenText: () => '' }), deliver: async () => ({ ok: true, sendStatus: 'ok' }), setChannel() {},
    isTurnActive: () => false, wasTurnActive: () => false, holderOf: () => null, isChannelDead: () => !w.alive, channelPids: () => ({ all: [] }) };
  const processTree = { snapshot: async () => [], killFromSnapshot: async () => ({ ok: true, killed: [], skipped: [], failed: [] }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-'));
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} }, processTree });
  c.register('s', { kind: 'claude', channel: 'structured', channelPrimary: 'structured', key: 'k' });
  t.after(() => { c.unregister('s'); fs.rmSync(dir, { recursive: true, force: true }); });
  return { c, w };
}
const MISMATCH = '这个会话的聊天记录和当前对话身份不匹配，请重新打开或新建会话';

test('离开终端后自动收起连续失败 2 次就停、不提示，不再反复关掉重开终端；用户再看过终端才再试', async t => {
  let broken = false;
  const { c, w } = rig(t, { startStructured: () => { if (broken) throw new Error(MISMATCH); } });
  const opened = await c.takeover('s', 'pty');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  broken = true;
  c.terminalKeepMs = 80; c.terminalKeepCheckMs = 20;
  c._stopTerminalKeep(c.states.get('s'));
  c.noteView('s', false);
  const tries = () => w.starts.filter(x => x === 'structured').length;
  // 等到不再有新的尝试（回滚后终端要观察约 2 秒才算稳定）
  const settle = async n => { for (let i = 0; i < 400 && !(tries() >= n && c.getState('s').phase === 'active'); i++) await wait(20); await wait(700); };
  await settle(2);
  assert.equal(tries(), 2, '连续失败 2 次后不再试：' + w.starts.join(','));
  assert.deepEqual([c.getState('s').channel, c.getState('s').phase, c.getState('s').reason], ['pty', 'active', null]);
  c.noteView('s', true); c.noteView('s', false);
  await settle(3);
  assert.ok(tries() >= 3, '用户看过终端又离开，重新给机会');
});
