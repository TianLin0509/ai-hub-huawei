'use strict';
// 修订 6 K2：回合进行中点「接管 / 交回」默认等本轮结束再冷接；可取消；immediate 才打断；热接不延后。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

function setup({ hotAttach = false, channel = 'structured' } = {}) {
  const calls = [];
  const turn = { active: true };
  const adapter = {
    hotAttach,
    nativeId: () => 'n-1',
    prelude: () => null,
    stopStructured: async () => { calls.push('stopStructured'); },
    stopPty: async () => { calls.push('stopPty'); },
    startPty: async (_c, o) => { calls.push(['startPty', !!o.attach, o.cols || null]); },
    startStructured: async () => { calls.push('startStructured'); },
    ready: async () => {},
    remoteTurnActive: () => false,
    transcriptTail: async () => ({ userEntries: [], complete: true }),
  };
  const host = {
    context: () => ({ info: {} }),
    deliver: async () => ({ ok: true }),
    isTurnActive: () => turn.active,
    interrupt: async () => { calls.push('interrupt'); turn.active = false; },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chdefer-'));
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  c.register('s', { kind: hotAttach ? 'codeagent' : 'claude', channel, key: 'k' });
  return { c, calls, turn };
}
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(50); } return false; }

test('回合在跑：接管登记延后，不打断；回合结束后自动冷接', async () => {
  const { c, calls, turn } = setup();
  const r = await c.takeover('s', 'pty', { cols: 90 });
  assert.deepEqual([r.ok, r.deferred, r.deferredTo], [true, true, 'pty']);
  assert.equal(c.getState('s').deferredTo, 'pty');
  await wait(700);
  assert.equal(calls.length, 0, '回合没结束前什么都不做');
  turn.active = false;
  assert.ok(await until(() => c.getState('s').channel === 'pty' && c.getState('s').phase === 'active'));
  assert.ok(!calls.includes('interrupt'));
  assert.ok(calls.some(x => Array.isArray(x) && x[0] === 'startPty' && x[2] === 90), '延后执行沿用 cols');
  assert.equal(c.getState('s').deferredTo, null);
});

test('交回方向同样延后；取消后不再执行', async () => {
  const { c, calls, turn } = setup({ channel: 'pty' });
  const r = await c.takeover('s', 'structured');
  assert.equal(r.deferredTo, 'structured');
  assert.equal(c.cancelDeferred('s'), true);
  assert.equal(c.getState('s').deferredTo, null);
  turn.active = false;
  await wait(800);
  assert.equal(calls.length, 0);
  assert.equal(c.getState('s').channel, 'pty');
});

test('immediate：立即接管并打断', async () => {
  const { c, calls } = setup();
  const r = await c.takeover('s', 'pty', { immediate: true });
  assert.equal(r.ok, true);
  assert.equal(r.deferred, undefined);
  assert.ok(calls.includes('interrupt'));
  assert.equal(c.getState('s').channel, 'pty');
});

test('热接不延后、不打断', async () => {
  const { c, calls } = setup({ hotAttach: true });
  const r = await c.takeover('s', 'pty');
  assert.equal(r.channel, 'pty-attached');
  assert.ok(!calls.includes('interrupt'));
});

// 修订 6 K5：回合进行中热接失败 → 不静默冷接，给两个选择；空闲时热接失败直接冷接。
function hotFail({ busy }) {
  const x = setup({ hotAttach: true });
  x.turn.active = busy;
  const adapter = x.c.states.get('s').adapter;
  const startPty = adapter.startPty;
  adapter.startPty = async (c, o) => { if (o.attach) throw new Error('挂不上'); return startPty(c, o); };
  return x;
}

test('K5 回合中热接失败：停下给「本轮结束后冷接 / 立即冷接」，不打断', async () => {
  const { c, calls, turn } = hotFail({ busy: true });
  const r = await c.takeover('s', 'pty');
  assert.deepEqual([r.ok, r.hotAttachFailed, r.coldFallbackAllowed], [false, true, false]);
  assert.deepEqual(r.choices, ['cold-after-turn', 'cold-now']);
  assert.equal(c.getState('s').channel, 'structured');
  assert.ok(c.getState('s').hotAttachFailed);
  assert.ok(!calls.includes('interrupt') && !calls.includes('stopStructured'));
  // 选「本轮结束后冷接」：登记延后，回合结束后冷接
  const d = await c.takeover('s', 'pty', { cold: true });
  assert.equal(d.deferredTo, 'pty');
  assert.equal(c.getState('s').hotAttachFailed, null);
  turn.active = false;
  assert.ok(await until(() => c.getState('s').channel === 'pty' && c.getState('s').phase === 'active'));
  assert.ok(calls.includes('stopStructured') && !calls.includes('interrupt'));
});

test('K5 立即冷接（会打断）', async () => {
  const { c, calls } = hotFail({ busy: true });
  await c.takeover('s', 'pty');
  const r = await c.takeover('s', 'pty', { cold: true, immediate: true });
  assert.equal(r.ok, true);
  assert.ok(calls.includes('interrupt'));
  assert.equal(c.getState('s').channel, 'pty');
});

test('K5 空闲时热接失败直接退到冷接', async () => {
  const { c } = hotFail({ busy: false });
  const r = await c.takeover('s', 'pty');
  assert.equal(r.ok, true);
  assert.equal(c.getState('s').channel, 'pty');
});

// 卡片发话还在「正在提交」（submit 已进、回合 start 事件未到）时点接管。
function inflightSetup() {
  const ctl = setup();
  ctl.turn.active = false;                       // 回合 start 事件还没到：宿主看来是空闲
  const delivered = [];
  let finish;
  ctl.c.host.deliver = (_sid, text) => new Promise(resolve => {
    finish = () => { delivered.push(text); ctl.calls.push('delivered'); resolve({ ok: true, sendStatus: 'ok' }); };
  });
  return { ...ctl, delivered, finishSend: () => finish() };
}

test('提交中点接管：算忙按 K2 延后（deferReason turn）；这句照常送达 1 次；回合结束后自动接管', async () => {
  const { c, calls, turn, delivered, finishSend } = inflightSetup();
  const sending = c.submit('s', '请从 1 数到 801', 'user');
  await wait(20);
  const r = await c.takeover('s', 'pty');
  assert.deepEqual([r.ok, r.deferred, r.deferredTo, r.deferReason], [true, true, 'pty', 'turn']);
  assert.ok(!calls.includes('stopStructured'), '在途提交没被打掉');
  finishSend();
  turn.active = true;                            // 送达后回合真正开始
  assert.equal((await sending).ok, true);
  await wait(700);
  assert.ok(!calls.includes('stopStructured'), '回合在跑仍不接管');
  turn.active = false;
  assert.ok(await until(() => c.getState('s').channel === 'pty' && c.getState('s').phase === 'active', 10000));
  assert.deepEqual(delivered, ['请从 1 数到 801'], '这句只送达 1 次（没有重放）');
  assert.ok(calls.indexOf('delivered') < calls.indexOf('stopStructured'), '先送达后停来源');
  assert.ok(!calls.includes('interrupt'));
});

// 忙判断取上游实现（宿主 isTurnActive 认 starting/submitting）；上游实现只收重放期间拒原始按键这一半，
// 其「送达后 3 秒宽限」「立即接管先等在途提交」两条用例对应的控制器忙判断未收，用例一并不收。
test('接管到终端后重放待发箱期间，inputGate 拒终端原始按键；重放完放行', async () => {
  const ctl = setup();
  ctl.turn.active = false;
  const { c } = ctl;
  let releaseStart, releaseDeliver;
  const startGate = new Promise(r => { releaseStart = r; });
  const origStart = c.registry.adapterFor().startPty;
  c.registry.adapterFor().startPty = async (ctx, o) => { await startGate; return origStart(ctx, o); };
  const t = c.takeover('s', 'pty');
  await wait(30);
  assert.equal((await c.submit('s', '交接中说的话', 'user')).queued, true);
  c.host.deliver = () => new Promise(r => { releaseDeliver = () => r({ ok: true }); });
  releaseStart();
  assert.ok(await until(() => typeof releaseDeliver === 'function'));
  assert.equal(c.getState('s').phase, 'active');
  const gate = c.inputGate('s', 'pty');
  assert.equal(gate.ok, false, '重放中拒按键');
  assert.match(gate.reason, /送完再打字/);
  releaseDeliver();
  assert.equal((await t).ok, true);
  assert.equal(c.inputGate('s', 'pty').ok, true, '重放完放行');
});

test('立即打开真的中断了一轮：终端打开后写「这一轮已中断」，接着发话就收起；没有回合在跑时不写', async () => {
  const { deriveChannelStatus } = require('../renderer/channel-status.js');
  const { c, calls } = setup();
  assert.equal((await c.takeover('s', 'pty', { when: 'now' })).ok, true);
  assert.ok(calls.includes('interrupt'));
  assert.equal(c.getState('s').reason, '这一轮已中断，输入「继续」可接着做');
  assert.equal(deriveChannelStatus({ kind: 'claude', channelPrimary: 'structured' }, c.getState('s'), {}).text, '真实终端已打开 · 这一轮已中断，输入「继续」可接着做');
  await c.submit('s', '继续', 'user', { viewOrigin: 'terminal' });
  assert.equal(c.getState('s').reason, null);

  const idle = setup(); idle.turn.active = false;
  assert.equal((await idle.c.takeover('s', 'pty', { when: 'now' })).ok, true);
  assert.equal(idle.c.getState('s').reason, null);
});

test('挂接的 CodeAgent 不中断，也不写「已中断」', async () => {
  const { c, calls } = setup({ hotAttach: async () => ({ ok: true }) });
  await c.takeover('s', 'pty', { when: 'now' });
  assert.ok(!calls.includes('interrupt'));
  assert.doesNotMatch(String(c.getState('s').reason || ''), /已中断/);
});

test('直接在终端里按回车接着做，「已中断」也立刻收起；交接中给出方向', async () => {
  const { c } = setup();
  const seen = [];
  c.on('channel-state', e => { if (e?.phase === 'handing-off') seen.push(e.handoffTo); });
  const p = c.takeover('s', 'pty', { when: 'now' });
  assert.equal((await p).ok, true);
  assert.equal(c.getState('s').handoffTo, null, '交接完成后不再带方向');
  assert.ok(seen.length > 1 && seen.every(x => x === 'pty'), JSON.stringify(seen));
  assert.match(c.getState('s').reason, /已中断/);
  assert.equal(c.inputGate('s', null, '继续').ok, true);
  assert.match(c.getState('s').reason, /已中断/, '还没提交时不收');
  assert.equal(c.inputGate('s', null, '\r').ok, true);
  assert.equal(c.getState('s').reason, null);
});
