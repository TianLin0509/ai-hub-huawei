'use strict';
// 终审 P1-4：热接交回在等远端回合收尾（waitRemoteTurnDone）期间被「强制用终端打开」取代，
// 等待返回后 _detach 不得再改写 phase / 冲刷待发箱 / 清交接记录，强制打开的终端状态保持。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');

test('交回等远端回合收尾时被强制打开取代 → 返回 superseded，终端状态不被覆盖', async () => {
  let releaseTurn;
  const turnDone = new Promise(r => { releaseTurn = r; });
  const persisted = [];
  const adapter = {
    kind: 'codeagent', hotAttach: true, nativeId: () => 'native-1',
    async stopStructured() {}, async stopPty() {}, async startStructured() {}, async startPty() {},
    async reconnectStructured() {}, prelude: () => null, async ready() {},
    async transcriptCursor() { return 0; },
    async transcriptTail() { return { userEntries: [], danglingTool: null, complete: true }; },
    remoteTurnActive: async () => true,
    waitRemoteTurnDone: () => turnDone,
  };
  const host = {
    context: () => ({ info: {}, screenText: () => '', writeRaw: () => {} }),
    async deliver() { return { ok: true, sendStatus: 'ok' }; },
    setChannel() {}, isTurnActive: () => false, wasTurnActive: () => false, async interrupt() {},
    holderOf: () => null, isChannelDead: () => true,
    persistHandoff: (_s, h) => persisted.push(h),
  };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'chdetach-')),
    host, registry: { adapterFor: () => adapter }, policy: new FallbackPolicy() });
  c.register('s', { kind: 'codeagent', channel: 'pty-attached', key: 'codeagent:h:native-1' });
  assert.equal(c.getState('s').channel, 'pty-attached');
  const back = c.takeover('s', 'structured');
  await new Promise(r => setTimeout(r, 30));
  const forced = await c.forceTerminal('s');
  assert.ok(forced.ok, forced.error);
  assert.equal(c.getState('s').channel, 'pty');
  releaseTurn();
  const r = await back;
  assert.ok(r.superseded, '交回被取代：' + JSON.stringify(r));
  const st = c.getState('s');
  assert.equal(st.channel, 'pty', '强制打开的终端保持');
  assert.equal(st.manual, true);
  assert.equal(st.phase, 'active');
});
