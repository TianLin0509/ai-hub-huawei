'use strict';
// 已知坑 #1：重启 / 重连标记没在 finally 里释放 → restarting 永不清、isBusy 恒真，会话永远「排队中」、接管被拒。
// HUB-H 的 IPC 接线在 P4；这里在控制器层钉住：withRestart 成对释放；控制器内部的忙标记（replaying、typing、
// attachedReleasing、forcing、inflightSends）在抛错时也全部释放；重连后立刻发话能送达。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, until } = require('./fixtures/channel-fake-adapters');

for (const fails of [false, true]) {
  test(`withRestart 结束后释放重启标记（${fails ? 'fn 抛错' : '正常'}），随后立刻发话能送达`, async () => {
    const { w, c } = harness('claude');
    const run = c.withRestart('s', 'reconnect', async () => {
      assert.equal(c.isRestarting('s'), true);
      assert.equal(c.isBusy('s'), true);
      if (fails) throw new Error('boom');
      return 'done';
    });
    if (fails) await assert.rejects(run, /boom/); else assert.equal(await run, 'done');
    assert.equal(c.isRestarting('s'), false, '重连结束后 isRestarting 必须归 false');
    assert.equal(c.isBusy('s'), false);
    const r = await c.submit('s', '重连后立刻发', 'user');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(!r.queued, '直接送达，不卡在排队中');
    assert.deepEqual(w.structuredSubmits.map(x => x.text), ['重连后立刻发']);
    const t = await c.takeover('s', 'pty', { immediate: true });
    assert.equal(t.ok, true, '接管不被拒：' + JSON.stringify(t));
  });
}

test('通道忙时 withRestart 拒绝，不执行 fn，也不释放别人的标记', async () => {
  const { c } = harness('claude');
  assert.equal(c.beginRestart('s', 'other').ok, true);
  let called = 0;
  const r = await c.withRestart('s', 'mine', async () => { called++; });
  assert.equal(r.ok, false); assert.equal(r.busy, true);
  assert.equal(called, 0);
  assert.equal(c.isRestarting('s'), true, '别人的标记还在');
  c.endRestart('s');
  assert.equal(c.isBusy('s'), false);
});

for (const family of ['claude', 'codeagent', 'dsh']) {
  test(`${family}：结构化意外退出 → 第 1 次原地重连 → 重连后立刻发话能送达`, async () => {
    const { w, c } = harness(family);
    w.alive = false;
    const r = await c.onStructuredExit('s', { reason: '断线', dead: true });
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.action, 'reconnect');
    assert.equal(c.isBusy('s'), false, '重连结束后不忙');
    assert.equal(c.getState('s').phase, 'active');
    const sent = await c.submit('s', '重连后立刻发', 'user');
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.ok(!sent.queued);
    assert.equal(w.transcript.filter(t => t === '重连后立刻发').length, 1);
  });

  test(`${family}：重连失败（抛错）后阶段归位、不卡忙；第 2 次失败按策略转终端`, async () => {
    const { w, c } = harness(family, { w: { fail: { reconnect: true } } });
    w.alive = false;
    const r = await c.onStructuredExit('s', { reason: '断线', dead: true });
    assert.equal(c.isBusy('s'), false);
    assert.equal(c.getState('s').phase, 'active', JSON.stringify(r));
    assert.ok(['pty', 'pty-attached', 'structured'].includes(c.getState('s').channel));
  });
}

test('放行投递抛错：replaying 释放，终端按键不被永久挡住', async () => {
  const { c, host } = harness('claude');
  await c.takeover('s', 'pty', { immediate: true });
  const st = c.states.get('s');
  host.deliver = async () => { throw new Error('deliver boom'); };
  c._queue(st, '会抛错的放行', 'user', {}, 'handoff');
  await c._serial('s', () => c._flush(st, { sourceExited: false }));
  assert.equal(st.replaying, false);
  assert.equal(c.inputGate('s').ok, true, '终端按键照常放行');
});

test('挂接打字抛错：typing 释放，下一句仍能打进 TUI', async () => {
  const { w, c, adapter } = harness('codeagent', { w: { terminalWrites: true } });
  await c.takeover('s', 'pty');
  const orig = adapter.typeIntoTerminal;
  let once = true;
  adapter.typeIntoTerminal = async (...a) => { if (once) { once = false; throw new Error('type boom'); } return orig(...a); };
  await c.submit('s', '第一句', 'group', { channelWait: false });
  assert.equal(c.states.get('s').typing, false);
  const r = await c.submit('s', '第二句', 'user', { viewOrigin: 'card' });
  assert.notEqual(r.ok, false, JSON.stringify(r));
  assert.ok(await until(() => w.typed.includes('第二句')));
  assert.equal(w.structuredSubmits.length, 0);
});

test('强制出口里适配器 forceStop 抛错：forcing 释放，终端照常起来，之后能再强制', async () => {
  const { c, adapter } = harness('dsh');
  adapter.forceStop = async () => { throw new Error('force boom'); };
  const r = await c.forceTerminal('s');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(c.states.get('s').forcing, null);
  const again = await c.forceTerminal('s');
  assert.equal(again.ok, true);
});

test('投递抛错：inflightSends 归零，回合结束后交接不会被永久延后', async () => {
  const { c, host } = harness('claude');
  const orig = host.deliver;
  host.deliver = async () => { throw new Error('send boom'); };
  await c.submit('s', '抛错的发送', 'user');
  assert.equal(c.states.get('s').inflightSends, 0);
  host.deliver = orig;
  const t = await c.takeover('s', 'pty');
  assert.equal(t.ok, true, '不被在途发送卡成延后：' + JSON.stringify(t));
});
