'use strict';
// W-B（11-30 定稿，）：真实终端常驻 + 在哪发走哪。冷接（终端是写入方）时：
// - 卡片里发：终端空闲 → 先交回结构化再发；终端回合在跑 → 排队「排队中 · 终端这一轮结束后发送」，本轮结束自动交回再发；
// - 撤回清掉「本轮结束后交回」；「打断并立即发送」立即交回再发；
// - 终端视图里发、组队 / 自动投递：照旧进终端；
// - 离开终端视图满 TERMINAL_KEEP_MS、没回合、没排队 → 静默交回；看着终端 / 回合在跑不收；
// - openTerminalAndType：空闲直接打开并送进终端；回合中等本轮结束再开。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController, TERMINAL_KEEP_MS } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chwb-'));
let seq = 0;
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(30); } return fn(); }

function world({ fail = {} } = {}) {
  const w = { channel: 'structured', alive: true, transcript: [], delivered: [], interrupts: 0, turnActive: false, needsInput: false, ptyGate: null, starts: [] };
  const adapter = {
    kind: 'claude', hotAttach: false,
    nativeId: () => 'native-1',
    async stopStructured() { w.alive = false; },
    async stopPty() { if (w.stopGate) await w.stopGate; if (fail.stopPty && fail.stopPty-- > 0) throw new Error('stop pty boom'); w.alive = false; },
    unsupportedInStructured: text => /^\/login(?:\s|$)/.test(String(text).trim()),
    async startStructured() { w.starts.push(['structured', Date.now()]); if (w.structGate) await w.structGate; if (fail.startStructured && fail.startStructured-- > 0) throw new Error('start structured boom'); w.channel = 'structured'; w.alive = true; },
    async startPty() { w.starts.push(['pty', Date.now()]); if (w.ptyGate) await w.ptyGate; w.channel = 'pty'; w.alive = true; },
    async reconnectStructured() { w.alive = true; },
    prelude: () => null,
    async ready() {},
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail(_ctx, o = {}) {
      const from = Number.isInteger(o.since) ? o.since : 0;
      return { userEntries: w.transcript.slice(from).map((text, i) => ({ text, pos: from + i })), danglingTool: null, complete: true };
    },
  };
  const host = {
    context: () => ({ info: {}, screenText: () => '', writeRaw: () => {} }),
    async deliver(_sid, text, o = {}) {
      if (!w.alive) return { ok: false, notSent: true };
      if (w.rejectStructured && w.channel === 'structured' && w.rejectStructured.test(text)) return { ok: false, notSent: true, error: 'rejected', message: '结构化拒收' };
      w.delivered.push({ text, channel: w.channel, source: o.source });
      w.transcript.push(text);
      return { ok: true, sendStatus: 'ok' };
    },
    setChannel: () => {},
    isTurnActive: () => w.turnActive,
    wasTurnActive: () => w.turnActive,
    async interrupt() { w.interrupts++; w.turnActive = false; },
    holderOf: () => null,
    isChannelDead: () => !w.alive,
    terminalNeedsInput: () => w.needsInput,
  };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: path.join(TEMP, String(++seq)), host, registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  const send = (text, options = {}) => c.submit('s', text, options.source || 'user', options,
    (t, o) => host.deliver('s', t, { source: options.source || 'user', options: o }));
  return { w, c, send };
}

test('3 分钟是默认时限', () => { assert.equal(TERMINAL_KEEP_MS, 3 * 60 * 1000); });

test('卡片发（终端空闲）：先交回结构化再发，只发一次', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  assert.equal(c.getState('s').channel, 'pty');
  const r = await send('卡片空闲发', { viewOrigin: 'card' });
  assert.ok(r.ok && !r.queued, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'structured');
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['卡片空闲发', 'structured']]);
  c.unregister('s');
});

test('卡片发（终端回合在跑）：排队 + 本轮结束自动交回再发；排队期间不打断终端', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  w.turnActive = true;
  const r = await send('排队的话', { viewOrigin: 'card' });
  assert.ok(r.queued); assert.equal(r.message, '排队中 · 终端这一轮结束后发送');
  const st = c.getState('s');
  assert.equal(st.cardQueued, 1);
  assert.equal(st.deferredTo, 'structured', '登记了本轮结束后交回');
  assert.equal(st.deferReason, 'card-queued');
  await wait(700);
  assert.equal(c.getState('s').channel, 'pty', '回合在跑：终端不收');
  assert.equal(w.interrupts, 0, '不打断');
  // 排队期间仍可在终端里继续那一轮（终端视图发的进终端）
  const t = await send('终端里继续', { viewOrigin: 'terminal' });
  assert.ok(t.ok && !t.queued);
  assert.deepEqual(w.delivered.map(d => d.text), ['终端里继续']);
  w.turnActive = false;
  assert.ok(await until(() => c.getState('s').channel === 'structured' && w.delivered.length === 2), JSON.stringify(c.getState('s')));
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['终端里继续', 'pty'], ['排队的话', 'structured']]);
  c.unregister('s');
});

test('撤回：清掉「本轮结束后交回」，终端保持开着', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  w.turnActive = true;
  const r = await send('要撤回的', { viewOrigin: 'card' });
  assert.ok(c.cancelQueued('s', r.outboxId));
  assert.equal(c.getState('s').deferredTo, null);
  w.turnActive = false;
  await wait(800);
  assert.equal(c.getState('s').channel, 'pty');
  assert.deepEqual(w.delivered, []);
  c.unregister('s');
});

test('打断并立即发送：打断终端这一轮、立即交回、发出一次', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  w.turnActive = true;
  await send('急事', { viewOrigin: 'card' });
  const r = await c.sendQueuedNow('s');
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(w.interrupts >= 1);
  assert.ok(await until(() => w.delivered.length === 1));
  assert.equal(c.getState('s').channel, 'structured');
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['急事', 'structured']]);
  c.unregister('s');
});

test('终端视图发、组队投递：进终端，不交回', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  await send('终端视图发', { viewOrigin: 'terminal' });
  await send('组队消息', { source: 'group', channelWait: false });
  assert.equal(c.getState('s').channel, 'pty');
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['终端视图发', 'pty'], ['组队消息', 'pty']]);
  c.unregister('s');
});

test('交回没成：这句不丢，照旧送进终端', async () => {
  const { w, c, send } = world({ fail: { startStructured: 1 } });
  await c.takeover('s', 'pty');
  const r = await send('交回失败也要送到', { viewOrigin: 'card' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(w.delivered.filter(d => d.text === '交回失败也要送到').length, 1);
  c.unregister('s');
});

test('离开终端满时限静默交回；看着终端、回合在跑都不收', async () => {
  const { w, c } = world();
  c.terminalKeepMs = 500; c.terminalKeepCheckMs = 40;
  await c.takeover('s', 'pty');
  c.noteView('s', true);
  await wait(800);
  assert.equal(c.getState('s').channel, 'pty', '看着终端不收');
  c.noteView('s', false);
  w.turnActive = true;
  await wait(800);
  assert.equal(c.getState('s').channel, 'pty', '回合在跑不收');
  w.turnActive = false;
  assert.ok(await until(() => c.getState('s').channel === 'structured'));
  assert.equal(c.getState('s').reason || null, null, '静默');
  // 只切视图从不收终端：反复切 10 次
  await c.takeover('s', 'pty');
  c.terminalKeepMs = 60_000;
  for (let i = 0; i < 10; i++) { c.noteView('s', i % 2 === 0); await wait(10); }
  assert.equal(c.getState('s').channel, 'pty');
  c.unregister('s');
});

test('openTerminalAndType：空闲直接打开并送进终端；回合中等本轮结束再开', async () => {
  const { w, c } = world();
  let r = await c.openTerminalAndType('s', '/login');
  assert.ok(r.ok && r.typed, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'pty');
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['/login', 'pty']]);
  await c.takeover('s', 'structured');
  w.turnActive = true;
  const p = c.openTerminalAndType('s', '/model');
  await wait(600);
  assert.equal(c.getState('s').channel, 'structured', '回合中先不开');
  w.turnActive = false;
  r = await p;
  assert.ok(r.ok && r.typed, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(w.delivered.at(-1).text, '/model');
  r = await c.openTerminalAndType('s', '');
  assert.ok(r.ok && r.typed === false, '已在终端、空文本：只打开');
  c.unregister('s');
});

test('本轮结束后交回失败、仍在真实终端——卡片排队的话改送进终端（只发一次），状态行说明原因', async () => {
  const { w, c, send } = world({ fail: { startStructured: 99 } });
  await c.takeover('s', 'pty');
  w.turnActive = true;
  const q = await send('排队后交回失败', { viewOrigin: 'card' });
  assert.ok(q.queued);
  w.turnActive = false;
  assert.ok(await until(() => w.delivered.some(d => d.text === '排队后交回失败'), 8000), JSON.stringify(c.getState('s')));
  await wait(300);
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(w.delivered.filter(d => d.text === '排队后交回失败').length, 1);
  assert.equal(w.delivered.find(d => d.text === '排队后交回失败').channel, 'pty');
  assert.match(c.getState('s').reason || '', /排队的话已改送进真实终端/);
  assert.equal(c.getState('s').outboxPending, 0);
  c.unregister('s');
});

test(' B：正在打开真实终端时卡片发的话——打开后补登记交回（终端空闲则交回结构化再发，只发一次）', async () => {
  const { w, c, send } = world();
  let open; w.ptyGate = new Promise(r => { open = r; });
  const opening = c.takeover('s', 'pty');
  assert.ok(await until(() => c.getState('s').phase === 'handing-off'));
  const q = await send('交接中卡片发', { viewOrigin: 'card' });
  assert.ok(q.queued); assert.equal(q.holdReason, 'handing-off');
  open(); w.ptyGate = null;
  await opening;
  assert.ok(await until(() => w.delivered.some(d => d.text === '交接中卡片发'), 6000), JSON.stringify(c.getState('s')));
  assert.equal(w.delivered.filter(d => d.text === '交接中卡片发').length, 1);
  assert.equal(w.delivered.find(d => d.text === '交接中卡片发').channel, 'structured');
  assert.equal(c.getState('s').outboxPending, 0);
  c.unregister('s');
});

test('卡片排队的话不挡后面的消息；交接中排进来的在终端回合中补登记「本轮结束后交回」', async () => {
  const { w, c, send } = world();
  let open; w.ptyGate = new Promise(r => { open = r; });
  const opening = c.takeover('s', 'pty');
  assert.ok(await until(() => c.getState('s').phase === 'handing-off'));
  await send('卡片的', { viewOrigin: 'card' });
  await send('组队的', { source: 'group', channelWait: false });
  w.turnActive = true; // 终端一起来就有回合在跑
  open(); w.ptyGate = null;
  await opening;
  assert.ok(await until(() => w.delivered.some(d => d.text === '组队的')), JSON.stringify(c.getState('s')));
  assert.equal(w.delivered.find(d => d.text === '组队的').channel, 'pty', '后面的组队消息照常进终端，不被卡片那句挡住');
  const st = c.getState('s');
  assert.equal(st.deferredTo, 'structured'); assert.equal(st.deferReason, 'card-queued'); assert.equal(st.cardQueued, 1);
  w.turnActive = false;
  assert.ok(await until(() => w.delivered.some(d => d.text === '卡片的'), 6000));
  assert.equal(w.delivered.find(d => d.text === '卡片的').channel, 'structured');
  c.unregister('s');
});

test(' A：交回时停终端失败（留在原终端）——卡片排队的话改送进终端，不永久卡住', async () => {
  const { w, c, send } = world({ fail: { stopPty: 1 } });
  await c.takeover('s', 'pty');
  w.turnActive = true;
  await send('停不下也要送到', { viewOrigin: 'card' });
  w.turnActive = false;
  assert.ok(await until(() => w.delivered.some(d => d.text === '停不下也要送到'), 8000), JSON.stringify(c.getState('s')));
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(w.delivered.filter(d => d.text === '停不下也要送到').length, 1);
  assert.equal(c.getState('s').outboxPending, 0);
  c.unregister('s');
});

test('自动兜底开的终端——卡片发的话直接送进终端，不冷交回', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty', { auto: true, reason: '结构化坏了' });
  assert.equal(c.getState('s').auto, true);
  const before = w.starts.length;
  const r = await send('兜底时卡片发', { viewOrigin: 'card' });
  assert.ok(r.ok && !r.queued, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(w.starts.length, before, '没有冷交回 / 重启');
  w.turnActive = true;
  const q = await send('兜底回合中卡片发', { viewOrigin: 'card' });
  assert.ok(!q.queued, '兜底终端回合中也不排队等交回');
  assert.equal(c.getState('s').deferredTo, null);
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['兜底时卡片发', 'pty'], ['兜底回合中卡片发', 'pty']]);
  c.unregister('s');
});

test('3 分钟收起失败回到终端后重新计时，到点再收', async () => {
  const { w, c } = world({ fail: { startStructured: 1 } });
  c.terminalKeepMs = 400; c.terminalKeepCheckMs = 40;
  await c.takeover('s', 'pty');
  c.noteView('s', false);
  assert.ok(await until(() => w.starts.filter(s => s[0] === 'structured').length >= 1, 4000));
  assert.ok(await until(() => c.getState('s').channel === 'structured', 6000), JSON.stringify(c.getState('s')));
  const st = w.starts.filter(s => s[0] === 'structured');
  assert.equal(st.length, 2);
  assert.ok(st[1][1] - st[0][1] >= 350, `第二次收起在重新计时之后（${st[1][1] - st[0][1]} ms）`);
  c.unregister('s');
});

test('3 分钟收起被登记成延后后，用户回到终端视图就撤销；手动的延后收起不受影响', async () => {
  const { w, c } = world();
  await c.takeover('s', 'pty');
  w.turnActive = true;
  const r = await c.takeover('s', 'structured', { keep: true });
  assert.ok(r.deferred);
  c.noteView('s', true);
  assert.equal(c.getState('s').deferredTo, null, '看着终端：撤销');
  const m = await c.takeover('s', 'structured');
  assert.ok(m.deferred);
  c.noteView('s', false); c.noteView('s', true);
  assert.equal(c.getState('s').deferredTo, 'structured', '用户手动点的延后收起保留');
  c.unregister('s');
});

test('Claude 终端里在等你确认——状态带 terminalNeedsInput', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  w.turnActive = true; w.needsInput = true;
  await send('等确认时排队', { viewOrigin: 'card' });
  assert.equal(c.getState('s').terminalNeedsInput, true);
  w.needsInput = false;
  assert.equal(c.getState('s').terminalNeedsInput, false);
  c.unregister('s');
});

test('静默交回排队等锁期间终端开始了一轮 / 用户回到终端——进串行段复核后放弃，不打断、不关终端；之后照常计时再收', async () => {
  const { w, c } = world();
  c.terminalKeepMs = 300; c.terminalKeepCheckMs = 30;
  await c.takeover('s', 'pty');
  // 锁被别的操作占着：静默交回只能排在它后面
  let release; const gate = new Promise(r => { release = r; });
  c._serial('s', () => gate);
  c.noteView('s', false);
  assert.ok(await until(() => (c.pendingOps.get('s') || 0) >= 2, 3000), '静默交回已排在锁后');
  w.turnActive = true; // 等锁期间终端开始了一轮
  release();
  await wait(200);
  assert.equal(c.getState('s').channel, 'pty', '放弃交回，终端还开着');
  assert.equal(w.interrupts, 0, '没打断终端这一轮');
  // 同样：等锁期间用户回到终端视图
  w.turnActive = false;
  let release2; const gate2 = new Promise(r => { release2 = r; });
  c._serial('s', () => gate2);
  c.noteView('s', false);
  assert.ok(await until(() => (c.pendingOps.get('s') || 0) >= 2, 3000));
  c.noteView('s', true);
  release2();
  await wait(200);
  assert.equal(c.getState('s').channel, 'pty', '看着终端：不收');
  // 离开、空闲满时限后照常收起
  c.noteView('s', false);
  assert.ok(await until(() => c.getState('s').channel === 'structured', 4000));
  assert.equal(w.interrupts, 0);
  c.unregister('s');
});

test('真实终端开着时卡片发只能在终端里做的命令（/login）——直接送进终端，不先交回', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  const before = w.starts.length;
  const r = await send('/login', { viewOrigin: 'card' });
  assert.ok(r.ok && !r.queued, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(w.starts.length, before, '没有交回');
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['/login', 'pty']]);
  c.unregister('s');
});

test('排队期间交回到了结构化——发出前再查一次，/login 不发进结构化，改报「需要在终端里做」', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  let done; w.stopGate = new Promise(r => { done = r; }); // 终端还没停下（写入方仍是终端）时排进来
  const back = c.takeover('s', 'structured');
  assert.ok(await until(() => c.getState('s').phase === 'handing-off'));
  const q = await send('/login', { source: 'group', channelWait: false });
  assert.ok(q.queued);
  done(); w.stopGate = null;
  await back;
  assert.ok(await until(() => c.getState('s').outboxPending === 0));
  assert.equal(c.getState('s').channel, 'structured');
  assert.deepEqual(w.delivered.filter(d => d.text === '/login'), [], '没发进结构化');
  assert.equal(c.getState('s').needsTerminal?.text, '/login');
  c.unregister('s');
});

test('卡片发时立即交回失败——之前排队的卡片话也改送进终端，且按先后顺序发出', async () => {
  const { w, c, send } = world({ fail: { startStructured: 99 } });
  await c.takeover('s', 'pty');
  w.turnActive = true;
  const q = await send('先排队的', { viewOrigin: 'card' });
  assert.ok(q.queued);
  c._clearDeferred(c.states.get('s'), 'test'); // 模拟延后交回还没来得及跑
  w.turnActive = false;
  const r = await send('后发的', { viewOrigin: 'card' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(await until(() => w.delivered.length === 2, 8000), JSON.stringify(w.delivered));
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['先排队的', 'pty'], ['后发的', 'pty']]);
  assert.equal(c.getState('s').outboxPending, 0);
  c.unregister('s');
});

test('卡片发（终端空闲）自动交回期间又进来一句、交回失败——两句都改送进终端、按先后顺序，不再扣留、不再二次交回', async () => {
  const { w, c, send } = world({ fail: { startStructured: 99 } });
  await c.takeover('s', 'pty');
  let go; w.structGate = new Promise(r => { go = r; });
  const first = send('第一句', { viewOrigin: 'card' });
  assert.ok(await until(() => c.getState('s').phase === 'handing-off'));
  const second = await send('第二句', { viewOrigin: 'card' });
  assert.ok(second.queued, JSON.stringify(second));
  go(); w.structGate = null;
  const r1 = await first;
  assert.ok(r1.ok && !r1.queued, JSON.stringify(r1));
  assert.ok(await until(() => w.delivered.length === 2, 6000), JSON.stringify(w.delivered));
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['第一句', 'pty'], ['第二句', 'pty']]);
  await wait(800);
  const st = c.getState('s');
  assert.equal(st.channel, 'pty'); assert.equal(st.outboxPending, 0); assert.equal(st.deferredTo, null, '没留下无谓的「本轮结束后交回」');
  assert.equal(w.starts.filter(x => x[0] === 'structured').length, 1, '只交回过一次');
  assert.match(st.reason || '', /排队的话已改送进真实终端/);
  c.unregister('s');
});

test('卡片发（终端空闲）自动交回成功——交回期间又进来的一句排在后面，按先后顺序从结构化发出', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  let go; w.structGate = new Promise(r => { go = r; });
  const first = send('甲', { viewOrigin: 'card' });
  assert.ok(await until(() => c.getState('s').phase === 'handing-off'));
  await send('乙', { viewOrigin: 'card' });
  go(); w.structGate = null;
  assert.ok((await first).ok);
  assert.ok(await until(() => w.delivered.length === 2, 6000));
  assert.deepEqual(w.delivered.map(d => [d.text, d.channel]), [['甲', 'structured'], ['乙', 'structured']]);
  c.unregister('s');
});

test('破坏性斜杠命令在控制器提交边界拦下——卡片 / 终端视图 / 组队都不发；代输入不先打开终端', async () => {
  const { w, c, send } = world();
  c.host.slashBlocked = (sid, text) => (/^\/logout\b/.test(String(text).trim()) ? '/logout 没有执行' : null);
  const a = await send('/logout', { viewOrigin: 'card' });
  assert.equal(a.blocked, true); assert.equal(a.notSent, true);
  const b = await send('/logout\n再一行', { source: 'group', channelWait: false });
  assert.equal(b.blocked, true);
  const o = await c.openTerminalAndType('s', '/logout');
  assert.equal(o.blocked, true); assert.equal(o.typed, false);
  assert.equal(c.getState('s').channel, 'structured', '没为它打开真实终端');
  await c.takeover('s', 'pty');
  const t = await send('/logout', { viewOrigin: 'terminal' });
  assert.equal(t.blocked, true);
  assert.deepEqual(w.delivered, []);
  assert.ok((await send('/login', { viewOrigin: 'terminal' })).ok, '不在拦截名单的照常发');
  c.unregister('s');
});

test('离开后终端跑了一轮、快到点才结束——3 分钟从这一轮结束开始算，不会结束后马上收起', async () => {
  const { w, c } = world();
  c.terminalKeepMs = 500; c.terminalKeepCheckMs = 30;
  await c.takeover('s', 'pty');
  c.noteView('s', false);
  await wait(100);
  w.turnActive = true;          // 离开后终端开始一轮
  await wait(380);              // 跑到「快到点」
  w.turnActive = false;
  const ended = Date.now();
  assert.ok(await until(() => c.getState('s').channel === 'structured', 4000));
  const gap = w.starts.filter(x => x[0] === 'structured').at(-1)[1] - ended;
  assert.ok(gap >= 420, `回合结束后又等满时限才收起（${gap} ms）`);
  c.unregister('s');
});

test('卡片排队改送进终端只在健康的真实终端里做（交接中 / 失败 / 重启中不动）', async () => {
  const { w, c } = world();
  await c.takeover('s', 'pty');
  w.turnActive = true;
  await c.submit('s', '排着的', 'user', { viewOrigin: 'card' }, (t, o) => c.host.deliver('s', t, { options: o }));
  const st = c.states.get('s');
  for (const [k, v] of [['phase', 'failed'], ['restarting', { reason: '换号' }], ['phase', 'handing-off']]) {
    const keep = st[k]; st[k] = v;
    assert.equal(c._cardQueueToTerminal(st, { error: 'x' }), false, k + '=' + JSON.stringify(v));
    st[k] = keep;
  }
  assert.equal(c.getState('s').cardQueued, 1);
  assert.equal(c._cardQueueToTerminal(st, { error: '启动超时' }), true);
  assert.match(c.getState('s').reason, /没能回到卡片（启动超时）：排队的话已改送进真实终端/);
  c.unregister('s');
});

test('评审第 15 轮 P1-2：静默交回等锁期间用户在终端按了键——锁内复核时间窗，放弃交回', async () => {
  const { w, c } = world();
  c.terminalKeepMs = 300; c.terminalKeepCheckMs = 30;
  await c.takeover('s', 'pty');
  let release; const gate = new Promise(r => { release = r; });
  c._serial('s', () => gate);
  c.noteView('s', false);
  assert.ok(await until(() => (c.pendingOps.get('s') || 0) >= 2, 3000), '静默交回已排在锁后');
  assert.ok(c.inputGate('s', 'pty').ok); // 等锁期间终端里按了键
  release();
  await wait(150);
  assert.equal(c.getState('s').channel, 'pty', '刚按过键：不收');
  assert.equal(w.interrupts, 0);
  c.unregister('s');
});

test('评审第 15 轮 P1-1：卡片的结构化操作（审批批复）过 inputGate 不算终端按键', async () => {
  const { c } = world();
  await c.takeover('s', 'pty');
  const st = c.states.get('s');
  st.lastTerminalInputAt = null;
  c.inputGate('s', 'structured');
  assert.equal(st.lastTerminalInputAt, null);
  c.inputGate('s', 'pty');
  assert.ok(st.lastTerminalInputAt > 0);
  c.unregister('s');
});

test('静默交回到了冷交接里发现终端刚起新一轮——直接放弃，不停终端、不收起', async () => {
  const { w, c } = world();
  await c.takeover('s', 'pty');
  const st = c.states.get('s');
  const before = w.starts.length;
  w.turnActive = true;
  const r = await c._serial('s', () => c._cold(st, 'structured', { reason: null, auto: false, idleOnly: true }));
  assert.equal(r.skipped, true, JSON.stringify(r));
  const s2 = c.getState('s');
  assert.equal(s2.channel, 'pty'); assert.equal(s2.phase, 'active'); assert.equal(s2.reason || null, null);
  assert.equal(w.alive, true, '终端没被停');
  assert.equal(w.interrupts, 0);
  assert.equal(w.starts.length, before);
  assert.ok(st.terminalKeepTimer, '3 分钟重新计时');
  c.unregister('s');
});

test('卡片发（终端空闲）交回成功后结构化拒收这一句——不丢：留在待发箱、回「排队中」，立即发送可重发', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  w.rejectStructured = /^要重发的$/;
  const r = await send('要重发的', { viewOrigin: 'card' });
  assert.equal(r.ok, true); assert.equal(r.queued, true, JSON.stringify(r));
  assert.match(r.message, /没发出/);
  assert.equal(c.getState('s').channel, 'structured');
  assert.equal(c.getState('s').outboxPending, 1, '留在待发箱');
  w.rejectStructured = null;
  await c.sendQueuedNow('s');
  assert.ok(await until(() => w.delivered.some(d => d.text === '要重发的')));
  assert.equal(c.getState('s').outboxPending, 0);
  c.unregister('s');
});

test('挂接审批用 inputGate(…, pty-attached)——照做阶段 / 写权检查，但不算终端按键', async () => {
  const { c } = world();
  await c.takeover('s', 'pty');
  const st = c.states.get('s');
  st.fence = c.lease.acquire(st.key, 'pty-attached', {}, { fromFence: st.fence }).fence; st.channel = 'pty-attached';
  st.lastTerminalInputAt = null;
  assert.equal(c.inputGate('s', 'pty-attached').ok, true);
  assert.equal(st.lastTerminalInputAt, null);
  st.phase = 'handing-off';
  assert.equal(c.inputGate('s', 'pty-attached').ok, false);
  st.phase = 'active';
  c.unregister('s');
});

test('待发箱回放不经 submit——旧版本排进来的破坏性斜杠命令在回放时同样拦下、不发', async () => {
  const { w, c, send } = world();
  const st = c.states.get('s');
  c.host.slashBlocked = (sid, text) => (/^\/exit(?:\s|$)/.test(String(text).trim()) ? '/exit 没有执行' : null);
  const old = st.outbox.add('/exit', 'user', { payload: {} }); // 旧版本留下的排队条目
  let settled = null; st.waiters = new Map([[old.id, r => { settled = r; }]]);
  await send('之后的话', { viewOrigin: 'card' });
  await c._serial('s', () => c._flush(st, { sourceExited: false }));
  assert.deepEqual(w.delivered.map(d => d.text), ['之后的话']);
  assert.equal(settled?.blocked, true);
  assert.equal(c.getState('s').outboxPending, 0);
  c.unregister('s');
});

test('热挂接时终端视图 / 代输入发 /login 打进挂着的终端，不判「需要在终端里做」；卡片发照旧判', async () => {
  const { w, c, send } = world();
  await c.takeover('s', 'pty');
  const st = c.states.get('s');
  st.fence = c.lease.acquire(st.key, 'pty-attached', {}, { fromFence: st.fence }).fence; st.channel = 'pty-attached';
  const t = await send('/login', { viewOrigin: 'terminal' });
  assert.ok(t.ok && !t.needsTerminal, JSON.stringify(t));
  assert.deepEqual(w.delivered.map(d => d.text), ['/login']);
  const k = await send('/login', { viewOrigin: 'card' });
  assert.equal(k.needsTerminal, true);
  c.unregister('s');
});
