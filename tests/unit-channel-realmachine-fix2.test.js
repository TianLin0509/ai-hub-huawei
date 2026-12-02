'use strict';
// 真机压测实锤缺陷第 2 批（组 A）的单测（每条先在修复前失败）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fake = require('./fixtures/channel-fake-adapters');

// C08/C07：终端里刚回车提交、CLI hook 还没报「在跑」（w.turnActive 仍为 false）的空档。
async function terminalHarness(limits = {}) {
  const h = fake.harness('claude', { limits });
  const r = await h.c.takeover('s', 'pty', { reason: null });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(h.c.getState('s').channel, 'pty');
  return h;
}
const done = h => { try { h.c.unregister('s'); } catch {} };

test('[真机C08] 终端刚回车、hook 还没报在跑时点「收起真实终端」：登记本轮结束后交回，不立即停 TUI', async () => {
  const h = await terminalHarness();
  const { w, c } = h;
  try {
    assert.equal(c.inputGate('s', null, '帮我写个脚本\r').ok, true);
    await fake.sleep(100);                       // 0–300 ms 窗口内收起
    const r = await c.takeover('s', 'structured', {});
    assert.equal(r.deferred, true, JSON.stringify(r));
    assert.equal(c.getState('s').deferredTo, 'structured');
    assert.equal(w.stops.includes('pty'), false, '不能立即停 TUI');
    // hook 接上：在跑 → 结束；结束后才交回。
    w.turnActive = true;
    await fake.sleep(700);
    assert.equal(c.getState('s').channel, 'pty', '回合在跑时不交回');
    w.turnActive = false;
    assert.ok(await fake.until(() => c.getState('s').channel === 'structured', 3000), '本轮结束后应交回');
  } finally { done(h); }
});

test('[真机C07] 终端刚回车、hook 还没报在跑时卡片发话：排队等本轮结束，不立即交回打断', async () => {
  const h = await terminalHarness();
  const { w, c } = h;
  try {
    c.inputGate('s', null, '\r');
    const r = await c.submit('s', '卡片里的话', 'user', { viewOrigin: 'card' });
    assert.equal(r.queued, true, JSON.stringify(r));
    assert.equal(r.holdReason, 'terminal-turn');
    assert.equal(w.stops.includes('pty'), false, '不能立即停 TUI');
    assert.equal(c.getState('s').deferredTo, 'structured');
    w.turnActive = true; await fake.sleep(600); w.turnActive = false;
    assert.ok(await fake.until(() => w.structuredSubmits.some(x => x.text === '卡片里的话'), 3000));
  } finally { done(h); }
});

test('[真机C08] 回车没起回合（hook 一直没报在跑）：等待上限过后照常交回', async () => {
  const h = await terminalHarness({ terminalSubmitGraceMs: 300 });
  const { c } = h;
  try {
    c.inputGate('s', null, '\r');
    const r = await c.takeover('s', 'structured', {});
    assert.equal(r.deferred, true, JSON.stringify(r));
    assert.ok(await fake.until(() => c.getState('s').channel === 'structured', 3000), '上限过后应交回');
  } finally { done(h); }
});

test('[真机C08] 粘贴块里的换行、普通打字不算提交：收起立即进行', async () => {
  const h = await terminalHarness();
  const { c } = h;
  try {
    c.inputGate('s', null, 'abc');
    c.inputGate('s', null, '\x1b[200~第一行\r\n第二行\x1b[201~');
    const r = await c.takeover('s', 'structured', {});
    assert.equal(r.deferred, undefined, JSON.stringify(r));
    assert.equal(r.ok, true);
    assert.equal(c.getState('s').channel, 'structured');
  } finally { done(h); }
});

test('[真机C19] 交接中有待发：状态栏写出「待发 N 条」', () => {
  const { createChannelStateStore, deriveChannelStatus } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'handing-off', fence: 3, stepDetail: '正在启动真实终端', outboxPending: 2 });
  const r = deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: 1e7 });
  assert.match(r.text, /^正在交接/);
  assert.match(r.text, /待发 2 条/);
  store.apply({ sessionId: 's', channel: 'structured', phase: 'handing-off', fence: 3, outboxPending: 0, heldElsewhere: 1 });
  assert.match(deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: 1e7 }).text, /待发 1 条/);
  store.apply({ sessionId: 's', channel: 'structured', phase: 'handing-off', fence: 3, outboxPending: 0, heldElsewhere: 0 });
  assert.doesNotMatch(deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: 1e7 }).text, /待发/);
});

// 窄审第 1 轮 P1：按提交序号认领。宿主报 CLI hook 的回合开始序号（UserPromptSubmit 每次加 1）与终端输出计数。
async function seqHarness(limits = {}) {
  const h = await terminalHarness(limits);
  h.w.seq = 0; h.w.mark = 0;
  h.host.turnStartSeq = () => h.w.seq;
  h.host.outputMark = () => h.w.mark;
  return h;
}

test('[窄审C08] 上一轮在跑时又回车：上一轮的在跑 / 结束不认领第二次回车，旧轮结束后收起仍要等第二轮', async () => {
  const h = await seqHarness();
  const { w, c } = h;
  try {
    c.inputGate('s', null, '第一句\r');
    w.seq = 1; w.turnActive = true;                 // 第一轮 hook 报开始
    c.inputGate('s', null, '第二句\r');             // 第一轮还在跑时又回车（排在 Claude 里）
    const r = await c.takeover('s', 'structured', {}); // 第一轮在跑时点收起：登记延后，轮询期间看得到第一轮在跑
    assert.equal(r.deferred, true, JSON.stringify(r));
    await fake.sleep(700);
    w.turnActive = false;                           // 第一轮 Stop；第二轮的 UserPromptSubmit 还没到
    await fake.sleep(1000);
    assert.equal(c.getState('s').channel, 'pty', '第二次回车还没被接住，不交回');
    assert.equal(w.stops.includes('pty'), false);
    w.seq = 2; w.turnActive = true;                 // 第二轮开始
    await fake.sleep(600);
    assert.equal(c.getState('s').channel, 'pty');
    w.turnActive = false;                           // 第二轮结束
    assert.ok(await fake.until(() => c.getState('s').channel === 'structured', 3000));
  } finally { done(h); }
});

test('[窄审C08] 等待上限到点时终端仍在持续输出：顺延，不收起；输出停了再过上限才收', async () => {
  const h = await seqHarness({ terminalSubmitGraceMs: 300 });
  const { w, c } = h;
  try {
    c.inputGate('s', null, '\r');
    const r = await c.takeover('s', 'structured', {});
    assert.equal(r.deferred, true, JSON.stringify(r));
    const t = setInterval(() => { w.mark += 1; }, 50); // 终端一直在输出（spinner 在转、hook 迟迟没到）
    await fake.sleep(1000);
    assert.equal(c.getState('s').channel, 'pty', '仍在输出时顺延');
    clearInterval(t);
    assert.ok(await fake.until(() => c.getState('s').channel === 'structured', 3000), '输出停了过上限后交回');
  } finally { done(h); }
});

test('[窄审C08] 分块粘贴（开始和结束标记分在两次按键里）中间的换行不算提交；被闸门拒收的回车也不算', async () => {
  const h = await seqHarness();
  const { c } = h;
  try {
    c.inputGate('s', null, '\x1b[200~第一行\r');
    c.inputGate('s', null, '第二行\r\n第三行');
    c.inputGate('s', null, '\x1b[201~');
    // 重放期间（Hub 正把排队的话分块粘进终端）用户按键被拒收：拒收的回车不算提交。
    c.states.get('s').replaying = true;
    assert.equal(c.inputGate('s', null, '\r').ok, false);
    c.states.get('s').replaying = false;
    const r = await c.takeover('s', 'structured', {});
    assert.equal(r.deferred, undefined, JSON.stringify(r));
    assert.equal(c.getState('s').channel, 'structured');
  } finally { done(h); }
});

test('[窄审r2C08] 旧轮静默跑过等待上限、期间没被采样：旧轮 Stop 后立刻收起，新回车的保护仍在', async () => {
  const h = await seqHarness({ terminalSubmitGraceMs: 300 });
  const { w, c } = h;
  try {
    c.inputGate('s', null, '第一句\r');
    c._terminalTurnActive(c.states.get('s'));       // 回车后被采样过一次（输出计数已有基准）
    w.seq = 1; w.turnActive = true;                 // 第一轮开始
    c.inputGate('s', null, '第二句\r');             // 第一轮在跑时又回车
    await fake.sleep(700);                          // 第一轮静默跑了超过上限，期间没人采样
    w.turnActive = false;                           // 第一轮 Stop
    const r = await c.takeover('s', 'structured', {});
    assert.equal(r.deferred, true, JSON.stringify(r));
    assert.equal(w.stops.includes('pty'), false, '不能截断第二轮');
    w.seq = 2; w.turnActive = true;                 // 第二轮开始
    await fake.sleep(600);
    assert.equal(c.getState('s').channel, 'pty');
    w.turnActive = false;
    assert.ok(await fake.until(() => c.getState('s').channel === 'structured', 3000));
  } finally { done(h); }
});
