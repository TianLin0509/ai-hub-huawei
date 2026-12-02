'use strict';
// 控制器对 serverSerialized 适配器（设计 v2.1 R1，CodeAgent：serve 是唯一串行点）的最小支持：
// 挂上 / 收起 TUI 不切写权（fence 不动）、不等空闲、卡片的话不进待发箱而是照常直发；冷接交接（强制终端、兜底）照旧。
// 挂接与收回不进串行锁、不改阶段（phase 保持 active，进度看 attaching），也不换代号，等游标中的提交不会被它判失效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fake = require('./fixtures/channel-fake-adapters');

// 假 CodeAgent 适配器改成 R1 声明：serverSerialized=true、不经 TUI 写（去掉终端独占写的两个方法）。
function serialHarness({ adapter: patch = null } = {}) {
  const h = fake.harness('codeagent');
  const adapter = Object.assign(fake.fakeAdapter('codeagent', h.w), { serverSerialized: true, terminalWritesWhenAttached: false }, patch ? patch(h.w) : {});
  delete adapter.terminalInputReady;
  delete adapter.typeIntoTerminal;
  h.c.states.get('s').adapter = adapter;
  return { ...h, adapter };
}

test('挂上与收起终端都不切写权：fence 不变，界面通道照常显示 pty-attached / structured', async () => {
  const { c } = serialHarness();
  const f0 = c.getState('s').fence;
  const up = await c.takeover('s', 'pty', { immediate: true });
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.equal(c.getState('s').channel, 'pty-attached');
  assert.equal(c.getState('s').fence, f0, '挂接不是写权交接');
  const down = await c.takeover('s', 'structured', { immediate: true });
  assert.equal(down.ok, true, JSON.stringify(down));
  assert.equal(c.getState('s').channel, 'structured');
  assert.equal(c.getState('s').fence, f0, '收起也不切 fence');
});

test('挂接期间终端回合在跑：卡片的话照常经结构化直发（由服务排队），不进待发箱、不打进 TUI', async () => {
  const { w, c } = serialHarness();
  await c.takeover('s', 'pty', { immediate: true });
  w.remoteBusy = true;
  const r = await c.submit('s', '卡片里说的话', 'user', { viewOrigin: 'card' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.notEqual(r.sendStatus, 'queued');
  assert.deepEqual(w.structuredSubmits.map(s => s.text), ['卡片里说的话']);
  assert.deepEqual(w.typed, []);
  assert.equal(c.getState('s').outboxPending, 0);
});

test('挂接进行中（TUI 还没就绪）卡片发话不被「交接中」扣住，审批等结构化写入也放行', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { w, c } = serialHarness({ adapter: world => ({
    async startPty(_ctx, o = {}) { world.starts.push(['pty-attached', o.resumeId]); world.attachedPid = 5100; world.channel = 'pty-attached'; await gate; },
  }) });
  const attaching = c.takeover('s', 'pty', { immediate: true });
  assert.ok(await fake.until(() => c.getState('s').attaching), '挂接进行中');
  assert.equal(c.getState('s').phase, 'active', '挂接不是交接：阶段不变、输入不冻结');
  const epoch0 = c.getState('s').epoch;
  assert.deepEqual(c.inputGate('s', 'structured'), { ok: true });
  const r = await c.submit('s', '挂接中发的话', 'user', { viewOrigin: 'card' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(w.structuredSubmits.map(s => s.text), ['挂接中发的话']);
  const prepared = await c.prepareStructuredSend('s', async () => 'prepared');
  assert.equal(prepared, 'prepared', '发送准备不等挂接的串行锁');
  release();
  assert.equal((await attaching).ok, true);
  assert.equal(c.getState('s').epoch, epoch0, '挂接不换代号');
});

test('收起终端时服务上还有回合：不等它收尾、不标结果不明，卡片继续可发', async () => {
  const { w, c } = serialHarness();
  await c.takeover('s', 'pty', { immediate: true });
  w.remoteBusy = true;
  let waited = 0;
  c.states.get('s').adapter.waitRemoteTurnDone = async () => { waited += 1; };
  const started = Date.now();
  const r = await c.takeover('s', 'structured', { immediate: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Date.now() - started < 2000);
  assert.equal(waited, 0);
  assert.equal(c.getState('s').returnUnsettled, false);
  const sent = await c.submit('s', '收起后马上说', 'user', { viewOrigin: 'card' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
});

test('冷接交接（强制用终端打开）照旧：交接中卡片的话进待发箱', async () => {
  const { c } = serialHarness();
  const st = c.states.get('s');
  st.phase = 'handing-off';
  assert.equal(c._holdReason(st, 'user', { viewOrigin: 'card' }), 'handing-off');
  st.phase = 'active';
  assert.equal(c._holdReason(st, 'user', { viewOrigin: 'card' }), null);
});

test('没声明 serverSerialized 的热挂接（终端独占写）行为不变：挂接切 fence', async () => {
  const { c } = fake.harness('codeagent', { w: { terminalWrites: true } });
  const f0 = c.getState('s').fence;
  await c.takeover('s', 'pty', { immediate: true });
  assert.ok(c.getState('s').fence > f0);
});
