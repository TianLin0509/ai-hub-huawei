'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

function ctl() {
  const adapter = { nativeId: () => 'n', prelude: () => null, ready: async () => {}, transcriptTail: async () => ({ userEntries: [], complete: true }) };
  const c = new ChannelController({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'chheld-')), host: { context: () => ({ info: {} }), deliver: async () => ({ ok: true }) },
    registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  c.register('s', { kind: 'codeagent', channel: 'pty-attached', key: 'k' });
  return c;
}

test('setHeldElsewhere：按投递方累计进 heldElsewhere，变化才推送，0 清掉；不影响 outboxPending', () => {
  const c = ctl();
  const events = [];
  c.on('channel-state', e => events.push(e));
  assert.equal(c.getState('s').heldElsewhere, 0);
  assert.equal(c.setHeldElsewhere('s', 'team', 2), true);
  assert.equal(c.getState('s').heldElsewhere, 2);
  assert.equal(c.getState('s').outboxPending, 0, '不进待发箱');
  const n = events.length;
  c.setHeldElsewhere('s', 'team', 2);
  assert.equal(events.length, n, '没变化不推送');
  c.setHeldElsewhere('s', 'other', 1);
  assert.equal(c.getState('s').heldElsewhere, 3);
  c.setHeldElsewhere('s', 'team', 0);
  c.setHeldElsewhere('s', 'other', 0);
  assert.equal(c.getState('s').heldElsewhere, 0);
  assert.equal(events.at(-1).heldElsewhere, 0);
  assert.equal(c.setHeldElsewhere('nope', 'team', 1), false);
});
