'use strict';
// 合同+ 修订 5 B8：
//   submission-settled 事件、cancelQueued、channel-state 的 needsTerminal / undelivered:n、重放带原 clientSubmissionId、
//   只读工具不标「结果不明」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

function setup({ dangling = null } = {}) {
  const delivered = [];
  const adapter = {
    nativeId: () => 'n-1', prelude: () => null,
    stopStructured: async () => {}, stopPty: async () => {}, startPty: async () => {}, startStructured: async () => {},
    ready: async () => {},
    transcriptTail: async () => ({ userEntries: [], complete: true, danglingTool: dangling }),
    unsupportedInStructured: t => String(t).startsWith('/login'),
  };
  let release;
  const gate = new Promise(r => { release = r; });
  const host = {
    context: () => ({ info: {} }),
    deliver: async (_s, text, o) => { delivered.push({ text, csid: o?.options?.clientSubmissionId || null }); return { ok: true }; },
    wasTurnActive: () => true,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chcollab-'));
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'k' });
  // 让交接停在第 3 步，期间的提交都进待发箱
  adapter.stopStructured = () => gate;
  return { c, delivered, release };
}

test('交接期间排队：结算发 submission-settled（delivered 带原 clientSubmissionId），cancelQueued 撤回发 dropped', async () => {
  const { c, delivered, release } = setup();
  const settled = [];
  c.on('submission-settled', e => settled.push(e));
  const handoff = c.takeover('s', 'pty', { immediate: true });
  await new Promise(r => setTimeout(r, 30));
  const a = await c.submit('s', '甲', 'user', { clientSubmissionId: 'cs-a' });
  const b = await c.submit('s', '乙', 'user', { clientSubmissionId: 'cs-b' });
  assert.ok(a.queued && b.queued);
  assert.equal(c.cancelQueued('s', b.outboxId), true);
  assert.equal(c.cancelQueued('s', b.outboxId), false, '已撤下的再撤返回 false');
  assert.equal(c.cancelQueued('s', 'nope'), false);
  release();
  await handoff;
  assert.deepEqual(delivered, [{ text: '甲', csid: 'cs-a' }]);
  const byId = Object.fromEntries(settled.map(e => [e.clientSubmissionId, e.outcome]));
  assert.deepEqual(byId, { 'cs-b': 'dropped', 'cs-a': 'delivered' });
  assert.equal(c.cancelQueued('s', a.outboxId), false, '已发出的不能撤');
  assert.equal(typeof c.getState('s').undelivered, 'number');
});

test('needsTerminal：结构化拒收时置上，下一条正常提交后清空', async () => {
  const x = setup();
  x.release();
  const r = await x.c.submit('s', '/login now', 'user');
  assert.equal(r.needsTerminal, true);
  assert.equal(x.c.getState('s').needsTerminal.text, '/login');
  await x.c.submit('s', '正常一句', 'user');
  assert.equal(x.c.getState('s').needsTerminal, null);
});

test('B8：只读工具停在半路不标结果不明；写工具照标', async () => {
  for (const [tool, expectBlocked] of [[{ id: 't1', name: 'Grep' }, false], [{ id: 't2', name: 'Bash', input: { command: 'git diff' } }, false],
    [{ id: 't3', name: 'Bash', input: { command: 'npm publish' } }, true], [{ id: 't4', name: 'Edit' }, true]]) {
    const x = setup({ dangling: tool });
    x.release();
    await x.c.takeover('s', 'pty', { immediate: true });
    const st = x.c.getState('s');
    assert.equal(!!st.unknownTool, expectBlocked, tool.name + ' ' + (tool.input?.command || ''));
    if (expectBlocked) assert.deepEqual([st.unknownTool.id, st.unknownTool.name], [tool.id, tool.name]);
  }
});
