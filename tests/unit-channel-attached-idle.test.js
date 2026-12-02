'use strict';
// W-B（替代修订 6 K4 的 5 分钟无按键）：热挂接时，离开终端视图满 TERMINAL_KEEP_MS、没有回合在跑、没有排队
// → 静默结束 TUI 客户端；看着终端、有按键（inputGate）或回合在跑都会顺延；挂接拒收（notSent）的条目不从待发箱删。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');

function setup({ rejectWhileAttached = false } = {}) {
  const delivered = [];
  const remote = { active: false };
  let attached = false;
  const adapter = {
    hotAttach: true,
    nativeId: () => 'n-1',
    prelude: () => null,
    stopStructured: async () => {},
    stopPty: async () => { attached = false; },
    startPty: async o => { attached = true; },
    startStructured: async () => {},
    ready: async () => {},
    remoteTurnActive: () => remote.active,
    transcriptTail: async () => ({ userEntries: [], complete: true }),
  };
  const host = {
    context: () => ({ info: {} }),
    deliver: async (_s, text) => {
      if (rejectWhileAttached && attached) return { ok: false, notSent: true, error: 'attached' };
      delivered.push(text); return { ok: true };
    },
    isTurnActive: () => false,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chidle-'));
  const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  c.terminalKeepMs = 600; c.terminalKeepCheckMs = 50;
  c.register('s', { kind: 'codeagent', channel: 'structured', key: 'k' });
  return { c, delivered, remote };
}
const wait = ms => new Promise(r => setTimeout(r, ms));

test('离开终端满时限静默收起；看着终端、按键、回合在跑都顺延；空闲时组队消息直接发', async () => {
  const { c, delivered, remote } = setup();
  const r = await c.takeover('s', 'pty');
  assert.equal(r.channel, 'pty-attached');
  c.noteView('s', true);                             // 正看着终端：永不收
  await c.submit('s', '组队消息', 'group', { channelWait: false });
  assert.deepEqual(delivered, ['组队消息'], '两边空闲：直接经结构化发');
  await wait(900);
  assert.equal(c.getState('s').channel, 'pty-attached', '看着终端不收');
  c.noteView('s', false);                            // 切回卡片开始计时
  await wait(400); c.inputGate('s', 'pty');          // 有按键 → 顺延
  await wait(400);
  assert.equal(c.getState('s').channel, 'pty-attached', '按键后还没到时限');
  remote.active = true; await wait(900);             // 回合在跑 → 不收
  assert.equal(c.getState('s').channel, 'pty-attached');
  remote.active = false;
  const end = Date.now() + 4000;
  while (Date.now() < end && c.getState('s').channel !== 'structured') await wait(50);
  assert.equal(c.getState('s').channel, 'structured');
  assert.equal(c.getState('s').reason || null, null, '静默：不留提示');
});

test('挂接期间被原生侧拒收（notSent）的条目保留，交回后发出', async () => {
  const { c, delivered } = setup({ rejectWhileAttached: true });
  await c.takeover('s', 'pty');
  // 直接走发送路径模拟「刚交给原生侧就被拒」：
  const st = c.states.get('s');
  const entry = st.outbox.add('被拒的那条', 'group', {});
  const r = c._afterSend(st, entry, { ok: false, notSent: true });
  assert.equal(r.queued, true);
  assert.equal(c.getState('s').outboxPending, 1, '不从待发箱删');
  await c.takeover('s', 'structured');
  assert.deepEqual(delivered, ['被拒的那条']);
  c.unregister('s');
});

test('终端里有待确认审批时交回按 K2 延后，确认且回合结束后自动交回；立即交回不延后', async () => {
  const { c, delivered, remote } = setup();
  const adapter = c.states.get('s').adapter;
  let pending = true;
  adapter.terminalApprovalPending = () => pending;
  const stopOpts = [];
  const origStopPty = adapter.stopPty;
  adapter.stopPty = async (ctx, o) => { stopOpts.push(o || {}); return origStopPty ? origStopPty.call(adapter, ctx, o) : undefined; };
  await c.takeover('s', 'pty');
  await c.submit('s', '排队的', 'group', { channelWait: false });
  const r = await c.takeover('s', 'structured');
  assert.deepEqual([r.deferred, r.deferredTo, r.deferReason], [true, 'structured', 'terminal-approval']);
  assert.equal(c.getState('s').deferReason, 'terminal-approval');
  assert.equal(c.getState('s').approvalPending, true, '状态带审批字段');
  await wait(700);
  assert.equal(c.getState('s').channel, 'pty-attached', '审批没确认：不交回');
  pending = false; remote.active = true; await wait(700);
  assert.equal(c.getState('s').approvalPending, false);
  assert.equal(c.getState('s').channel, 'pty-attached', '确认了但回合还在跑：不交回');
  remote.active = false;
  const end = Date.now() + 4000;
  while (Date.now() < end && c.getState('s').channel !== 'structured') await wait(50);
  assert.equal(c.getState('s').channel, 'structured');
  await wait(100);
  assert.deepEqual(delivered, ['排队的']);
  pending = true;
  await c.takeover('s', 'pty');
  const now = await c.takeover('s', 'structured', { immediate: true });
  assert.equal(now.channel, 'structured', '立即交回不延后');
  const detachStops = stopOpts.filter(x => x.attach);
  assert.equal(detachStops.at(-2)?.interrupt, undefined, '自动交回不打断');
  assert.equal(detachStops.at(-1)?.interrupt, true, '立即交回 stopPty 带 interrupt');
  c.unregister('s');
});

test('适配器 stopPty 回 deferUntilTurnEnd（控制器没提前看出审批）→ 不交回、改走延后，不杀终端', async () => {
  const { c } = setup();
  const adapter = c.states.get('s').adapter;
  await c.takeover('s', 'pty');
  let refuse = true;
  const orig = adapter.stopPty;
  adapter.stopPty = async (ctx, o) => {
    if (refuse && o?.attach && !o.interrupt) return { ok: false, notSent: true, deferUntilTurnEnd: true, error: '终端里有待确认的审批' };
    return orig ? orig.call(adapter, ctx, o) : undefined;
  };
  const r = await c.takeover('s', 'structured');
  assert.deepEqual([r.deferred, r.deferReason], [true, 'terminal-approval']);
  const st = c.getState('s');
  assert.deepEqual([st.channel, st.phase], ['pty-attached', 'active'], '写权留在终端');
  assert.equal(c.inputGate('s', 'pty', st.epoch).ok, true);
  refuse = false;
  const end = Date.now() + 4000;
  while (Date.now() < end && c.getState('s').channel !== 'structured') await new Promise(r => setTimeout(r, 50));
  assert.equal(c.getState('s').channel, 'structured', '适配器放行后自动交回');
  c.unregister('s');
});

test('热接交接期间进待发箱的话，挂上后立即放行（经结构化发），不等下次交回', async () => {
  const { c, delivered } = setup();
  const st = () => c.getState('s');
  let release;
  const gate = new Promise(r => { release = r; });
  const adapter = c.states.get('s').adapter;
  const start = adapter.startPty;
  adapter.startPty = async o => { await gate; return start(o); };
  const p = c.takeover('s', 'pty');
  await wait(20);
  assert.equal(st().phase, 'handing-off');
  const q = await c.submit('s', '交接中发的', 'user', { viewOrigin: 'card' });
  assert.ok(q.queued);
  release();
  const r = await p;
  assert.equal(r.channel, 'pty-attached');
  assert.deepEqual(delivered, ['交接中发的']);
  assert.equal(st().outboxPending, 0);
  c.unregister('s');
});

test('收起热附着时适配器报错（无 rollout 回查失败）但 TUI 已结束 → 照样回到结构化，不卡交接中', async () => {
  const { c } = setup();
  await c.takeover('s', 'pty');
  const adapter = c.states.get('s').adapter;
  adapter.stopPty = async () => { throw new Error('list_turns is not supported'); };
  c.host.channelPids = () => ({ killablePids: [1], sharedHostPid: null, attachedPid: null });
  const t0 = Date.now();
  const r = await c.takeover('s', 'structured');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'structured');
  assert.equal(c.getState('s').phase, 'active');
  assert.ok(Date.now() - t0 < 10000);
  // TUI 还活着时保留原来的失败提示，不假装收起
  await c.takeover('s', 'pty');
  c.host.channelPids = () => ({ killablePids: [1, 2], sharedHostPid: null, attachedPid: 2 });
  const r2 = await c.takeover('s', 'structured');
  assert.equal(r2.ok, false);
  assert.equal(c.getState('s').channel, 'pty-attached');
  assert.equal(c.getState('s').phase, 'active');
  c.unregister('s');
});

test('收起出错时只停挂接 TUI；结构化服务已不在线就不报交回成功', async () => {
  const { c } = setup();
  await c.takeover('s', 'pty');
  const st = c.states.get('s');
  st.adapter.stopPty = async () => { throw new Error('list_turns is not supported'); };
  const stops = [];
  c.host.context = () => ({ info: {}, stopPty: (h, o) => { stops.push(o); return true; } });
  c.host.channelPids = () => ({ killablePids: [1], sharedHostPid: null, attachedPid: null });
  c.host.isChannelDead = () => true;                 // 主服务已不在
  const r = await c.takeover('s', 'structured');
  assert.equal(r.ok, false, '主服务不在线：不能报成功');
  assert.deepEqual(stops, [], '找不到挂接 TUI 时一个进程都不停');
  c.host.isChannelDead = () => false;
  const r2 = await c.takeover('s', 'structured');
  assert.equal(r2.ok, true);
  assert.equal(c.getState('s').channel, 'structured');
  c.unregister('s');
});

test('挂接时连续排队的话，第一条开了新回合、后面的被挡住，也会在后续回合结束后陆续发完', async () => {
  const { c, delivered, remote } = setup();
  await c.takeover('s', 'pty');
  remote.active = true;
  await c.submit('s', '一', 'group', { channelWait: false });
  await c.submit('s', '二', 'group', { channelWait: false });
  const deliver = c.host.deliver;
  c.host.deliver = async (sid, text, o) => { const r = await deliver(sid, text, o); remote.active = true; setTimeout(() => { remote.active = false; }, 300); return r; };
  remote.active = false;
  const end = Date.now() + 6000;
  while (Date.now() < end && delivered.length < 2) await wait(50);
  assert.deepEqual(delivered, ['一', '二']);
  assert.equal(c.getState('s').channel, 'pty-attached');
  c.unregister('s');
});

