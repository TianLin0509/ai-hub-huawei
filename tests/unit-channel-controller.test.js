'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { ChannelController, COLD_STEPS } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');
const registry = require('../core/channel/registry');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chctl-'));
let seq = 0;

function world({ hot = false, fail = {} } = {}) {
  const w = { channel: 'structured', alive: true, transcript: [], dangling: null, delivered: [], stops: 0, starts: [], interrupts: 0,
    turnActive: false, screen: '', keys: [] };
  const adapter = {
    kind: 'claude', hotAttach: hot,
    nativeId: () => 'native-1',
    async stopStructured() { if (fail.stop) throw new Error('stop boom'); w.stops++; w.alive = false; },
    async stopPty() {
      if (fail.stopPty) throw new Error('stopPty boom');
      // 热接的 TUI 只是挂在结构化服务上的客户端：结束它不影响结构化进程。
      if (w.channel === 'pty-attached') { w.channel = 'structured'; return; }
      w.stops++; w.alive = false;
    },
    async startStructured(_ctx, o) { if (fail.startStructured && fail.startStructured-- > 0) throw new Error('start structured boom'); w.starts.push(['structured', o.resumeId]); w.channel = 'structured'; w.alive = true; },
    async startPty(_ctx, o) { if (fail.startPty && fail.startPty-- > 0) throw new Error('start pty boom'); w.starts.push([o.attach ? 'pty-attached' : 'pty', o.resumeId]); w.channel = o.attach ? 'pty-attached' : 'pty'; w.alive = true; if (fail.screen) w.screen = fail.screen; },
    async reconnectStructured() { if (fail.reconnect) throw new Error('reconnect boom'); w.starts.push(['reconnect']); w.alive = true; },
    prelude: text => (/Trust this folder/.test(text) ? { keys: '\r' } : null),
    async ready() { if (fail.ready) throw new Error('not ready'); },
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail(_ctx, o = {}) {
      const from = Number.isInteger(o.since) ? o.since : 0;
      return { userEntries: w.transcript.slice(from).map((text, i) => ({ text, pos: from + i })), danglingTool: w.dangling, complete: true };
    },
    unsupportedInStructured: text => /^\/login\b/.test(text),
  };
  const host = {
    context: () => ({ info: {}, screenText: () => w.screen, writeRaw: k => { w.keys.push(k); w.screen = ''; } }),
    async deliver(_sid, text, o = {}) {
      if (!w.alive) return { ok: false, notSent: true };
      w.delivered.push({ text, channel: w.channel, source: o.source, replay: !!o.replay });
      w.transcript.push(text);
      return { ok: true, sendStatus: 'ok' };
    },
    setChannel: () => {},
    isTurnActive: () => w.turnActive,
    wasTurnActive: () => w.wasActive !== false,
    async interrupt() { w.interrupts++; w.turnActive = false; },
    holderOf: () => null,
    isChannelDead: () => !w.alive,
  };
  const dir = path.join(TEMP, String(++seq));
  const lease = new ChannelLease();
  const reg = { adapterFor: () => adapter };
  const c = new ChannelController({ lease, dataDir: dir, host, registry: reg, policy: new FallbackPolicy() });
  const events = [];
  c.on('channel-state', e => events.push(e));
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  return { w, c, lease, events, adapter, dir };
}

// 有 await 永远不返回时 node 会静默以 0 退出：没打印 ALL PASS 就判失败。
let allPassed = false;
process.on('exit', code => { if (code === 0 && !allPassed) { console.error('测试未跑完就退出（有等待永远没有返回）'); process.exitCode = 1; } });

(async function run() {
  // C1：未登记会话直通；登记会话正常 submit 直接投递并确认
  {
    const { w, c } = world();
    const passthrough = await c.submit('other', 'hi', 'user', {}, async t => ({ ok: true, via: t }));
    assert.strictEqual(passthrough.via, 'hi');
    const r = await c.submit('s', '你好', 'user');
    assert.ok(r.ok && !r.queued);
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['你好']);
    assert.strictEqual((st => st.outboxPending + st.outboxInFlight)(c.getState('s')), 0);
    console.log('PASS C1 submit passthrough/direct');
  }

  // C2：冷接 structured→pty 走满 10 步，每步发事件，诊断写盘；用户主动接管先 interrupt；之后卡片输入进待发箱
  {
    const { w, c, events, dir } = world();
    w.turnActive = true;
    const r = await c.takeover('s', 'pty', { immediate: true }); // 修订 6 K2：回合在跑时只有「立即接管」才打断
    assert.ok(r.ok, r.error);
    assert.strictEqual(w.interrupts, 1);
    assert.deepStrictEqual(w.starts, [['pty', 'native-1']], '复用同一原生 id');
    const steps = events.filter(e => e.stepTotal === COLD_STEPS).map(e => e.step);
    for (let i = 1; i <= COLD_STEPS; i++) assert.ok(steps.includes(i), '缺第 ' + i + ' 步事件');
    assert.strictEqual(c.getState('s').channel, 'pty');
    assert.strictEqual(c.getState('s').manual, true);
    const diag = fs.readFileSync(path.join(dir, 'diagnostics', 'channel-handoff.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(diag.some(d => d.event === 'done' && d.to === 'pty'));
    // 修订 3 A：PTY 是写入方时卡片输入、群聊都直接送进 PTY，不排队
    const q = await c.submit('s', '卡片里打的字', 'user');
    assert.ok(q.ok && !q.queued);
    const g = await c.submit('s', '群聊消息', 'group');
    assert.ok(g.ok && !g.queued, '群聊在终端接管期间照常投递');
    assert.deepStrictEqual(w.delivered.map(d => [d.text, d.channel]), [['卡片里打的字', 'pty'], ['群聊消息', 'pty']]);
    const back = await c.takeover('s', 'structured');
    assert.ok(back.ok);
    assert.strictEqual((st => st.outboxPending + st.outboxInFlight)(c.getState('s')), 0);
    console.log('PASS C2 cold handoff 10 steps + outbox on return');
  }

  // C3：交接期间的输入进待发箱，交接后发出且只发一次
  {
    const { w, c, adapter } = world();
    let release;
    const gate = new Promise(r => { release = r; });
    const origStart = adapter.startPty;
    adapter.startPty = async (ctx, o) => { await gate; return origStart(ctx, o); };
    const t = c.takeover('s', 'pty', { auto: true, reason: '测试' });
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(c.getState('s').phase, 'handing-off');
    const q = await c.submit('s', '交接中说的话', 'user');
    assert.ok(q.queued);
    release();
    const r = await t;
    assert.ok(r.ok);
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['交接中说的话']);
    assert.match(c.getState('s').reason, /已转到终端继续/);
    assert.strictEqual(c.getState('s').auto, true, '自动兜底切换标 auto');
    assert.strictEqual(c.getState('s').manual, false, '自动兜底不是用户接管：卡片输入直接发终端');
    const d = await c.submit('s', '兜底后说的话', 'user');
    assert.ok(d.ok && !d.queued);
    console.log('PASS C3 queue during handoff, flush once');
  }

  // C4：各步失败回滚
  {
    let x = world({ fail: { stop: true } });
    let r = await x.c.takeover('s', 'pty');
    assert.ok(!r.ok); assert.strictEqual(x.c.getState('s').channel, 'structured'); assert.strictEqual(x.c.getState('s').phase, 'active');
    // 目标启动失败（来源已停）→ 重新拉起来源
    x = world({ fail: { startPty: 1 } });
    r = await x.c.takeover('s', 'pty');
    assert.ok(!r.ok); assert.strictEqual(x.c.getState('s').channel, 'structured'); assert.strictEqual(x.c.getState('s').phase, 'active');
    assert.deepStrictEqual(x.w.starts, [['structured', 'native-1']]);
    assert.ok(x.events.some(e => e.phase === 'handing-off' && e.channel === 'structured' &&
      e.handoffTo === 'structured' && e.reconnectStartedAt > 0), '回滚时立即结束终端等待，开始计算接回原卡片的时间');
    assert.equal(x.c.getState('s').reconnectStartedAt, undefined, '回到卡片后清除计时');
    assert.ok(x.lease.check('claude:h:native-1', 'structured', x.c.getState('s').fence), '回滚后写权回到来源');
    // 目标与来源都起不来 → failed；输入进待发箱
    x = world({ fail: { startPty: 1, startStructured: 1 } });
    r = await x.c.takeover('s', 'pty');
    assert.ok(!r.ok && r.failed); assert.strictEqual(x.c.getState('s').phase, 'failed');
    const q = await x.c.submit('s', 'x', 'user');
    assert.ok(!q.ok && q.notSent && q.error === 'channel-failed', '交接失败不排队，如实返回未发送（修订 3 A）');
    // ready 失败 → 回滚
    x = world({ fail: { ready: true } });
    r = await x.c.takeover('s', 'pty');
    assert.ok(!r.ok);
    console.log('PASS C4 rollback on each failing step');
  }

  // C5：结果不明 —— 有悬空工具时标记、不自动重放任何东西；放弃不发话；继续发一句明确的继续
  {
    const { w, c } = world();
    w.dangling = { id: 't1', name: 'Bash' };
    await c.submit('s', '先发的', 'user');
    const t = c.takeover('s', 'pty', { auto: true, reason: '进程退出' });
    await t;
    { const u = c.getState('s').unknownTool; assert.deepStrictEqual([u.id, u.name, u.epoch], ['t1', 'Bash', 1]); }
    // 退出前回合不在跑：即使尾部有悬空工具也不标结果不明（修订 3 B3）
    { const z = world(); z.w.dangling = { id: 'tz', name: 'Bash' }; z.w.wasActive = false;
      await z.c.takeover('s', 'pty', { auto: true }); assert.strictEqual(z.c.getState('s').unknownTool, null); }
    const g = await c.submit('s', '群聊自动派活', 'group', { channelWait: false });
    assert.ok(g.queued, '结果不明期间自动来源不投递');
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['先发的']);
    w.dangling = null;
    const stale = await c.resolveUnknown('s', 'discard', { unknownId: 'old-card' });
    assert.ok(stale.stale, '旧卡上的按钮失效');
    const u = c.getState('s').unknownTool;
    assert.ok(u.unknownId && Number.isInteger(u.epoch));
    await c.resolveUnknown('s', 'discard', { unknownId: u.unknownId, epoch: u.epoch });
    assert.strictEqual(c.getState('s').unknownTool, null);
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['先发的', '群聊自动派活']);
    // 继续
    const y = world(); y.w.dangling = { id: 't2', name: 'Edit' };
    await y.c.takeover('s', 'pty', { auto: true });
    y.w.dangling = null;
    const before = y.w.delivered.length;
    await y.c.resolveUnknown('s', 'continue', { unknownId: y.c.getState('s').unknownTool.unknownId });
    assert.strictEqual(y.w.delivered.length, before, '「已核对，继续」只解除阻塞，不替用户发话');
    assert.strictEqual(y.c.getState('s').blocked, false);
    console.log('PASS C5 unknown tool never auto-continues');
  }

  // C6：兜底 —— 第 1 次重连；10 分钟内第 2 次转终端并写原因；用户回到卡片后清零
  {
    const { w, c, events } = world();
    w.alive = false;
    let r = await c.onStructuredExit('s', { reason: '退出码 1' });
    assert.strictEqual(r.action, 'reconnect');
    const first = events.filter(e => e.phase === 'handing-off');
    assert.ok(first.length && first[0].reconnectStartedAt > 0, '重连必须带上真实开始时刻');
    assert.ok(first.every(e => e.reconnectStartedAt === first[0].reconnectStartedAt), '重连期间的进度不能重置起点');
    assert.ok(!c.getState('s').reconnectStartedAt, '完成后撤下重连提示');
    events.length = 0;
    assert.deepStrictEqual(w.starts, [['reconnect']]);
    assert.strictEqual(c.getState('s').channel, 'structured');
    w.alive = false;
    r = await c.onStructuredExit('s', { reason: '退出码 2' });
    assert.ok(r.ok);
    assert.strictEqual(c.getState('s').channel, 'pty');
    assert.match(c.getState('s').reason, /已转到终端继续 · 原因：退出码 2/);
    await c.takeover('s', 'structured');
    assert.strictEqual(c.getState('s').channel, 'structured');
    assert.strictEqual(c.policy.isPinnedToPty('s'), false);
    assert.ok(!events.some(e => e.reconnectStartedAt), '转终端和手动交回都不能沿用之前重连的时刻');
    // 重连失败直接算第 2 次 → 转终端
    const y = world({ fail: { reconnect: true } });
    y.w.alive = false;
    r = await y.c.onStructuredExit('s', { reason: '崩了' });
    assert.strictEqual(y.c.getState('s').channel, 'pty');
    console.log('PASS C6 fallback policy wiring');
  }

  {
    const { w, c } = world();
    w.alive = false;
    const r = await c.submit('s', '断线时发的', 'user');
    assert.ok(r.ok && r.queued, JSON.stringify(r));
    await new Promise(res => setTimeout(res, 50));
    await c._serial('s', async () => {});
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['断线时发的']);
    console.log('PASS C7 native disconnect -> fallback, no throw');
  }

  // C8：热接（terminalWritesWhenAttached=false 的旧语义）—— 来源不停；两边同活，一边回合在跑时另一边的话排到本轮结束，空闲时直接经结构化发、不先交回
  {
    const { w, c, adapter } = world({ hot: true });
    let remote = true;
    adapter.remoteTurnActive = () => remote;
    let r = await c.takeover('s', 'pty');
    assert.ok(r.ok); assert.strictEqual(r.channel, 'pty-attached');
    assert.strictEqual(w.stops, 0, '热接不停结构化服务');
    const q = await c.submit('s', '群聊', 'group', { channelWait: false });
    assert.ok(q.queued, '终端回合在跑：排队'); assert.match(q.message, /排队中 · 这一轮结束后发送/);
    remote = false;
    for (let i = 0; i < 60 && w.delivered.length < 1; i++) await new Promise(res => setTimeout(res, 50));
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['群聊'], '这一轮结束后放行');
    const q2 = await c.submit('s', '回执', 'auto');
    assert.ok(q2.ok && !q2.queued, '两边空闲：自动来源直接发');
    const u = await c.submit('s', '卡片', 'user', { viewOrigin: 'card' });
    assert.ok(u.ok && !u.queued, '卡片发话直接经结构化发');
    assert.strictEqual(c.getState('s').channel, 'pty-attached', '不先交回、终端不收');
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['群聊', '回执', '卡片']);
    // 显式交回
    r = await c.takeover('s', 'structured');
    assert.ok(r.ok); assert.strictEqual(c.getState('s').channel, 'structured');
    const y = world({ hot: true, fail: { startPty: 1 } });
    r = await y.c.takeover('s', 'pty');
    assert.ok(r.ok); assert.strictEqual(r.channel, 'pty', '热接失败退冷接');
    console.log('PASS C8 hot attach/detach');
  }

  // C9：prelude 按键（最多 3 次）、不支持的命令提示到终端里做、fence 被抢后输入进待发箱
  {
    const { w, c, lease } = world({ fail: { screen: 'Do you Trust this folder?' } });
    await c.takeover('s', 'pty');
    assert.deepStrictEqual(w.keys, ['\r']);
    const z = world();
    const r = await z.c.submit('s', '/login', 'user');
    assert.ok(r.needsTerminal && r.ok === false && r.command === '/login');
    assert.strictEqual((st => st.outboxPending + st.outboxInFlight)(z.c.getState('s')), 0, '不进待发箱');
    const st = z.c.getState('s');
    z.lease.acquire('claude:h:native-1', 'pty', {}, { fromFence: st.fence });
    const q = await z.c.submit('s', '不能发出去', 'user');
    assert.ok(!q.ok && q.notSent && q.error === 'channel-fence');
    assert.ok(!z.w.delivered.some(d => d.text === '不能发出去'));
    void lease;
    console.log('PASS C9 prelude/needs-terminal/fence gate');
  }

  // C10：registry —— 未知 kind 不受管；缺失的适配器文件用 noop；结构化工厂缺省 null
  {
    assert.strictEqual(registry.adapterFor('powershell'), null);
    assert.ok(registry.supportsStructured('claude-resume') && registry.supportsStructured('deepseek-acp') && registry.supportsStructured('codeagent'));
    assert.strictEqual(registry.channelFamily('deepseek-claude'), null);
    assert.strictEqual(registry.channelFamily('deepseek-acp-resume'), 'dsh');
    assert.strictEqual(registry.supportsStructured('codex'), true, 'R3 起 HUB-H 接入 Codex app-server 结构化通道');
    assert.strictEqual(registry.supportsStructured('gemini'), false, 'HUB-H 不搬 Antigravity 家族');
    const a = registry.adapterFor('codeagent');
    assert.strictEqual(typeof a.transcriptTail, 'function');
    assert.ok(a.unsupportedInStructured('/login'));
    console.log('PASS C10 registry');
  }

  // C11：持久化 fence 接续；上次没核对完的发出记录（Hub 重启）交给人判断；③卡重发 / 不发
  {
    const dir = path.join(TEMP, 'c11');
    const { Outbox } = require('../core/channel/outbox');
    const box = new Outbox({ directory: path.join(dir, 'channel-outbox'), sessionId: 's' });
    const a = box.add('重启前发到一半', 'user'); box.markSent(a.id, { cursor: 3 });
    const b = box.add('另一句', 'group'); box.markSent(b.id, { cursor: 3 });
    const delivered = [];
    const host = { context: () => ({ info: {} }), deliver: async (_s, t) => { delivered.push(t); return { ok: true, sendStatus: 'ok' }; },
      setChannel() {}, holderOf: () => null, isChannelDead: () => false };
    const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => registry.noopAdapter('claude') } });
    const st = c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:x', fence: 17 });
    assert.strictEqual(st.fence, 18, '新 fence 接着持久化的往上走');
    await new Promise(r => setTimeout(r, 10)); await c._serial('s', async () => {});
    assert.deepStrictEqual(c.getState('s').uncertainSends.map(u => u.text).sort(), ['另一句', '重启前发到一半'].sort(), '不猜也不自动重发');
    assert.deepStrictEqual(delivered, []);
    await c.resolveUndelivered('s', a.id, 'resend');
    assert.deepStrictEqual(delivered, ['重启前发到一半']);
    await c.resolveUndelivered('s', b.id, 'drop');
    assert.deepStrictEqual(delivered, ['重启前发到一半']);
    assert.strictEqual((st => st.outboxPending + st.outboxInFlight)(c.getState('s')), 0);
    assert.strictEqual((await c.resolveUndelivered('s', b.id, 'drop')).ok, false, '处理过的不能再处理');
    console.log('PASS C11 persisted fence + undelivered card');
  }

  // C12：发送前的原生准备失败（断线）→ queueForRecovery 收进待发箱并触发兜底，恢复后发出一次
  {
    const { w, c } = world();
    w.alive = false;
    const r = c.queueForRecovery('s', '准备失败时的话', 'user', {}, 'pipe closed');
    assert.ok(r.queued && /恢复/.test(r.message));
    await new Promise(res => setTimeout(res, 20));
    await c._serial('s', async () => {});
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['准备失败时的话']);
    assert.strictEqual(c.queueForRecovery('nope', 'x'), null, '未登记会话返回 null，调用方按原逻辑报错');
    console.log('PASS C12 queueForRecovery');
  }

  // C13：已发出但没确认的话 —— 冷接（来源已确认退出）且游标之后没有 → 自动补发 1 次；
  //      热接回卡片（来源一直活着）→ 不自动补发，交给人
  {
    const { w, c, adapter } = world();
    const origDeliver = c.host.deliver;
    c.host.deliver = async (sid, text, o) => { if (text === '丢了的') return { ok: false, unconfirmed: true, sendStatus: 'stuck' }; return origDeliver(sid, text, o); };
    await c.submit('s', '丢了的', 'user');
    c.host.deliver = origDeliver;
    assert.strictEqual(c.getState('s').outboxInFlight, 1, '没等到确认的留在待发箱（在途待核对，不算排队）');
    await c.takeover('s', 'pty', { auto: true });
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['丢了的'], '补发一次');
    assert.strictEqual((st => st.outboxPending + st.outboxInFlight)(c.getState('s')), 0);
    void adapter;
    const y = world({ hot: true });
    const d0 = y.c.host.deliver;
    y.c.host.deliver = async () => ({ ok: false, unconfirmed: true, sendStatus: 'stuck' });
    await y.c.submit('s', '不确定的', 'user');
    y.c.host.deliver = d0;
    await y.c.takeover('s', 'pty');
    await y.c.takeover('s', 'structured');
    assert.deepStrictEqual(y.w.delivered, [], '来源活着：不自动补发');
    assert.deepStrictEqual(y.c.getState('s').uncertainSends.map(u => u.text), ['不确定的']);
    console.log('PASS C13 replay only when source exited');
  }

  // C14：非用户发起的重启登记后，期间的断开不计入兜底
  {
    const { w, c } = world();
    c.expectedRestart('s', 'account-switch');
    w.alive = false;
    const r = await c.onStructuredExit('s', { reason: 'x', dead: true });
    assert.ok(r.ignored && r.expected === 'account-switch');
    assert.deepStrictEqual(w.starts, [], '没有重连、没有转终端');
    console.log('PASS C14 expectedRestart');
  }

  // C15：lastOutputAt 限频推送；ctx.emitStep 进状态；回卡片等远端回合收尾
  {
    let now = 10_000;
    const { c, events, adapter } = world();
    c.now = () => now;
    c.noteOutput('s', now);
    const n1 = events.length;
    now += 500; c.noteOutput('s', now);
    assert.strictEqual(events.length, n1, '2 秒内不重复推送');
    assert.strictEqual(c.getState('s').lastOutputAt, now);
    c._ctx(c.states.get('s')).emitStep(6, '按 R 重试 1/3');
    assert.strictEqual(c.getState('s').stepDetail, '按 R 重试 1/3');
    const y = world({ hot: true });
    let remote = true; let waited = false;
    y.adapter.remoteTurnActive = async () => remote;
    y.adapter.waitRemoteTurnDone = async () => { waited = true; remote = false; };
    await y.c.takeover('s', 'pty');
    await y.c.submit('s', '回来后再发', 'group', { channelWait: false }); // K4：自动来源排队；用户发话会直接触发交回
    const reasons = [];
    y.c.on('channel-state', e => reasons.push(e.reason));
    await y.c.takeover('s', 'structured');
    assert.ok(waited && reasons.includes('终端那一轮还在收尾'));
    assert.deepStrictEqual(y.w.delivered.map(d => d.text), ['回来后再发']);
    void adapter;
    console.log('PASS C15 lastOutputAt/emitStep/remote turn settle');
  }

  // C16：结果不明是阻塞态 —— 群聊、组队、待发箱放行都停；用户亲手输入照常；确认后放行
  {
    const { w, c } = world();
    w.dangling = { id: 't', name: 'Bash' };
    await c.takeover('s', 'pty', { auto: true });
    assert.strictEqual(c.getState('s').blocked, true);
    assert.ok((await c.submit('s', '组队派活', 'auto')).queued);
    const g = await c.submit('s', '群聊', 'group', { channelWait: false });
    assert.ok(g.queued && /等你确认上一步/.test(g.message));
    assert.deepStrictEqual(w.delivered, []);
    w.dangling = null;
    await c.resolveUnknown('s', 'continue', { unknownId: c.getState('s').unknownTool.unknownId });
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['组队派活', '群聊']);
    console.log('PASS C16 unknown tool blocks automatic sends');
  }

  // C17：群聊投递排队时等真正放行再返回（暂停投递超时计时）；不发 / 关会话时返回未发送
  {
    const { w, c, adapter } = world({ hot: true });
    let remote = true;
    adapter.remoteTurnActive = () => remote;
    await c.takeover('s', 'pty');
    let settled = null;
    const p = c.submit('s', '群聊等放行', 'group').then(r => { settled = r; });
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(settled, null, '挂接且远端回合在跑：群聊投递不返回');
    remote = false;
    await c.takeover('s', 'structured');
    await p;
    assert.ok(settled.ok && settled.queued && settled.sendStatus === 'ok', JSON.stringify(settled));
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['群聊等放行']);
    const y = world({ hot: true });
    y.adapter.remoteTurnActive = () => true;
    await y.c.takeover('s', 'pty');
    const p2 = y.c.submit('s', '会话关了', 'group');
    y.c.unregister('s');
    const r2 = await p2;
    assert.ok(!r2.ok && r2.notSent && r2.error === 'session-closed');
    const quick = await (world({ hot: true })).c.submit('s', 'x', 'user');
    assert.ok(quick.queued === undefined || quick.ok, '界面输入立即返回');
    console.log('PASS C17 group submit waits for release');
  }

  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
  // C18（修订 4 定向）：重启后能对上的静默确认；交接没走完的核对后放行；完整 payload 与最终送达回执；
  //      交接中按键闸门；对账不完整不自动补发
  {
    // 重启：一条记录里能找到（静默确认），一条找不到（交人）
    const dir = path.join(TEMP, 'c18');
    const { Outbox } = require('../core/channel/outbox');
    const box = new Outbox({ directory: path.join(dir, 'channel-outbox'), sessionId: 's' });
    const a = box.add('到了的', 'user'); box.markSent(a.id, { cursor: 0 });
    const b = box.add('没到的', 'user'); box.markSent(b.id, { cursor: 0 });
    const p1 = box.add('交接中排队的', 'group', { payload: { attachments: [{ path: 'a.png' }], metadata: { attemptId: 'att-1' }, shouldWrite: () => true,
      submissionReceipt: { started: false, resolved: false, dispose() {}, wait: async () => null }, localCommandObserver: { dispose() {} } } });
    const adapter = { ...registry.noopAdapter('claude'), transcriptCursor: async () => 1,
      transcriptTail: async () => ({ userEntries: [{ text: '到了的', pos: 0 }], danglingTool: null, complete: true }) };
    const delivered = [];
    const host = { context: () => ({ info: {} }), deliver: async (_s, t, o) => { delivered.push([t, o.options]); return { ok: true, sendStatus: 'ok' }; },
      setChannel() {}, holderOf: () => null, isChannelDead: () => false, persistHandoff: (_s, h) => { host.persisted = h; } };
    const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter } });
    const finals = []; c.on('outbox-delivered', e => finals.push(e));
    c.register('s', { kind: 'claude', channel: 'structured', key: 'k', handoff: { phase: 'handing-off', from: 'structured', to: 'pty', epoch: 3 } });
    await new Promise(r => setTimeout(r, 10)); await c._serial('s', async () => {});
    const st = c.getState('s');
    assert.match(st.reason, /上次交接没有完成/);
    assert.strictEqual(host.persisted, null, '核对后清掉交接记录');
    assert.deepStrictEqual(st.uncertainSends.map(u => u.text), ['没到的'], '对上的静默确认，对不上的交人');
    assert.strictEqual(delivered.length, 1);
    assert.strictEqual(delivered[0][0], '交接中排队的');
    assert.deepStrictEqual(delivered[0][1].attachments, [{ path: 'a.png' }], '附件引用随 payload 落盘并原样投递');
    assert.strictEqual(delivered[0][1].metadata.attemptId, 'att-1');
    assert.strictEqual(typeof delivered[0][1].shouldWrite, 'undefined', '回调不落盘');
    // 活回执 / 观察器序列化后只剩死字段，放行时被当回执用会抛「turnStart.dispose is not a function」
    assert.strictEqual(delivered[0][1].submissionReceipt, undefined, '回执活句柄不落盘');
    assert.strictEqual(delivered[0][1].localCommandObserver, undefined, '观察器活句柄不落盘');
    assert.strictEqual(finals.length, 1); assert.strictEqual(finals[0].outboxId, p1.id); assert.ok(finals[0].result.ok);
    // 交接中按键闸门
    const z = world();
    let release; const gate = new Promise(r => { release = r; });
    const orig = z.adapter.startPty; z.adapter.startPty = async (ctx, o) => { await gate; return orig(ctx, o); };
    const t = z.c.takeover('s', 'pty', { auto: true });
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(z.c.inputGate('s').ok, false);
    assert.match(z.c.inputGate('s').reason, /正在交接/);
    release(); await t;
    assert.ok(z.c.inputGate('s').ok);
    assert.strictEqual(z.c.inputGate('s', 'structured').ok, false, '写权在终端时审批 / 配置拒绝');
    // 对账不完整：来源已死也不自动补发
    const y = world();
    y.adapter.transcriptTail = async () => ({ userEntries: [], danglingTool: null, complete: false });
    const d0 = y.c.host.deliver; y.c.host.deliver = async () => ({ ok: false, unconfirmed: true, sendStatus: 'stuck' });
    await y.c.submit('s', '不完整', 'user'); y.c.host.deliver = d0;
    await y.c.takeover('s', 'pty', { auto: true });
    assert.deepStrictEqual(y.w.delivered, []);
    assert.deepStrictEqual(y.c.getState('s').uncertainSends.map(u => u.text), ['不完整']);
    console.log('PASS C18 revision-4 targeted');
  }
  // C18b：交接中排队的 hub send 放行时不带落盘后失效的回执 / 观察器
  for (const kind of ['claude', 'codeagent', 'deepseek-acp']) {
    const dir = path.join(TEMP, 'c18b-' + kind);
    const { Outbox } = require('../core/channel/outbox');
    const box = new Outbox({ directory: path.join(dir, 'channel-outbox'), sessionId: 's' });
    box.add('交接中的 hub send', 'hub-send', { clientSubmissionId: 'cs-1', payload: { clientSubmissionId: 'cs-1', requireReady: false,
      submissionReceipt: { clientSubmissionId: 'cs-1', started: false, resolved: false, promise: Promise.resolve(), dispose() {}, wait: async () => null },
      localCommandObserver: { dispose() {} } } });
    const adapter = { ...registry.noopAdapter(kind), transcriptCursor: async () => 0,
      transcriptTail: async () => ({ userEntries: [], danglingTool: null, complete: true }) };
    const delivered = [];
    const host = { context: () => ({ info: {} }), deliver: async (_s, t, o) => { delivered.push(o.options); return { ok: true, sendStatus: 'ok' }; },
      setChannel() {}, holderOf: () => null, isChannelDead: () => false, persistHandoff() {} };
    const c = new ChannelController({ dataDir: dir, host, registry: { adapterFor: () => adapter } });
    c.register('s', { kind, channel: 'pty', key: 'k', handoff: { phase: 'handing-off', from: 'structured', to: 'pty', epoch: 1 } });
    await new Promise(r => setTimeout(r, 10)); await c._serial('s', async () => {});
    assert.strictEqual(delivered.length, 1, kind + ' 放行一次');
    assert.strictEqual(delivered[0].submissionReceipt, undefined, kind + '：不带失效回执');
    assert.strictEqual(delivered[0].localCommandObserver, undefined, kind + '：不带失效观察器');
    assert.strictEqual(delivered[0].clientSubmissionId, 'cs-1', kind + '：提交号照带');
  }
  // C18c：旧版本已落盘的待发箱带着死回执——读回时也剥掉
  {
    const dir = path.join(TEMP, 'c18c', 'channel-outbox');
    fs.mkdirSync(dir, { recursive: true });
    const { Outbox } = require('../core/channel/outbox');
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ entries: [{ id: 'old-1', text: '旧的', source: 'hub-send', state: 'queued',
      payload: { clientSubmissionId: 'cs-old', submissionReceipt: { started: false, resolved: false }, localCommandObserver: {} } }] }));
    const box = new Outbox({ directory: dir, sessionId: 's' });
    const e = box.entries[0];
    assert.strictEqual(e.payload.submissionReceipt, undefined, '旧落盘的死回执读回即剥');
    assert.strictEqual(e.payload.localCommandObserver, undefined);
    assert.strictEqual(e.payload.clientSubmissionId, 'cs-old', '其余照留');
  }
  console.log('PASS C18b replay drops stale receipt for claude/codeagent/dsh (incl. legacy persisted outbox)');

  // C19（#92）：遮挡晚出现也能处理；同一种遮挡最多按 3 次；ready 之后 2 秒内仍监视
  {
    const { w, c, adapter } = world();
    adapter.prelude = text => (/🔒/.test(text) ? { keys: 'r', maxRetries: 3, delayMs: 50 } : null);
    adapter.ready = async () => { await new Promise(r => setTimeout(r, 300)); w.screen = '🔒 conversation is open in another app'; };
    w.keys = [];
    const origWrite = c.host.context;
    c.host.context = () => { const ctx = origWrite(); ctx.writeRaw = k => w.keys.push(k); return ctx; }; // 按键后遮挡不消失：验证封顶
    const r = await c.takeover('s', 'pty', { auto: true });
    assert.ok(r.ok);
    assert.deepStrictEqual(w.keys, ['r', 'r', 'r'], 'ready 之后出现的 🔒 也按了，且总计 ≤3 次');
    console.log('PASS C19 late prelude watched, capped');
  }

  // C20：transcriptTail 新形状 messages[]；按原生 id 一对一确认；complete:false 不补发
  {
    const { w, c, adapter } = world();
    let complete = true;
    adapter.transcriptCursor = async () => ({ type: 'rollout', offset: w.transcript.length });
    adapter.transcriptTail = async (_ctx, o = {}) => {
      const from = o.cursor?.offset || 0;
      return { messages: w.transcript.slice(from).map((text, i) => ({ id: 'm' + (from + i), text, ts: Date.now(), sourceIndex: from + i })), complete, danglingTool: null };
    };
    const d0 = c.host.deliver;
    c.host.deliver = async (sid, text, o) => { w.transcript.push(text); return { ok: false, unconfirmed: true, sendStatus: 'stuck' }; };
    await c.submit('s', '其实到了', 'user');
    c.host.deliver = d0;
    await c.takeover('s', 'pty', { auto: true });
    assert.strictEqual((st => st.outboxPending + st.outboxInFlight)(c.getState('s')), 0, 'messages 里找到了：静默确认');
    assert.deepStrictEqual(w.delivered, [], '没有补发');
    console.log('PASS C20 transcriptTail messages shape');
  }

  // C21：放行时投递返回 notSent——有人在等的条目（群聊 waiter / 自动来源）当场了结：
  // waiter 结束、submission-settled 'not-sent' 恰好 1 次、条目撤下不再补发；用户亲手打的话照旧留着下次再发。
  {
    const { w, c, adapter } = world();
    const settled = [];
    c.on('submission-settled', e => settled.push(e));
    let release;
    const gate = new Promise(r => { release = r; });
    const origStart = adapter.startPty;
    adapter.startPty = async (ctx, o) => { await gate; return origStart(ctx, o); };
    const t = c.takeover('s', 'pty', { auto: true, reason: '测试' });
    await new Promise(r => setTimeout(r, 20));
    const groupWait = c.submit('s', '群聊这句', 'group');   // 群聊：_waitRelease 等放行
    const userQ = await c.submit('s', '用户这句', 'user');
    assert.ok(userQ.queued);
    const d0 = c.host.deliver;
    c.host.deliver = async () => ({ ok: false, notSent: true, error: 'not-ready' });
    release();
    await t;
    const g = await Promise.race([groupWait, new Promise(r => setTimeout(() => r('TIMEOUT'), 2000))]);
    assert.notStrictEqual(g, 'TIMEOUT', '群聊 waiter 必须结束');
    assert.ok(g.notSent && g.queued, 'waiter 拿到 notSent 结果');
    const groupSettled = settled.filter(e => e.outcome === 'not-sent');
    assert.strictEqual(groupSettled.length, 1, 'not-sent 事件恰好 1 次');
    c.host.deliver = d0;
    await c.takeover('s', 'structured');
    assert.deepStrictEqual(w.delivered.map(d => d.text), ['用户这句'], '群聊那句已了结不再补发；用户那句下次放行发出');
    assert.strictEqual(settled.filter(e => e.outcome === 'not-sent').length, 1, '没有重复结算');
    console.log('PASS C21 flush notSent settles waiter once');
  }

  // C22：去终端时 CLI 停在只能由用户本人处理的画面（适配器抛 userAction，如首次设置 / 登录）：
  // 不回退卡片，交接完成停在终端，状态行告诉用户在下方终端做完再交回；普通就绪失败照旧回退。
  {
    const { w, c, adapter } = world();
    adapter.ready = async (_ctx, ch) => {
      if (ch === 'pty') throw Object.assign(new Error('首次启动设置需要在终端里完成'), { code: 'SCREEN_BLOCKED', reason: 'onboarding', userAction: true });
    };
    const r = await c.takeover('s', 'pty', { immediate: true });
    assert.strictEqual(r.ok, true, '交接完成：' + JSON.stringify(r));
    const st = c.getState('s');
    assert.strictEqual(st.channel, 'pty'); assert.strictEqual(st.phase, 'active');
    assert.match(st.reason, /首次启动设置.*下方终端.*交回卡片/);
    assert.strictEqual(w.channel, 'pty', '终端还在，没退回结构化');
    assert.strictEqual(w.starts.filter(s => s[0] === 'structured').length, 0, '没有重启结构化');
    console.log('PASS C22 user-action screen keeps the terminal');
  }
  {
    const { w, c, adapter } = world();
    adapter.ready = async (_ctx, ch) => { if (ch === 'pty') throw new Error('not ready'); };
    const r = await c.takeover('s', 'pty', { immediate: true });
    assert.notStrictEqual(r.ok, true, '普通就绪失败仍回退');
    assert.strictEqual(c.getState('s').channel, 'structured');
    assert.ok(w.starts.some(s => s[0] === 'structured' || s[0] === 'reconnect'), '回到结构化');
    console.log('PASS C22b ordinary ready failure still rolls back');
  }

  // C30：放行待发箱时 Hub 自己的写入（投递内部调用 writeToSession → inputGate）要放行；
  // 同一时刻用户从窗口按的原始键照旧挡（本意）。
  {
    const { c } = world();
    assert.strictEqual((await c.takeover('s', 'pty', { immediate: true })).ok, true);
    const st = c.states.get('s');
    let inside = null, outside = null;
    const orig = c.host.deliver;
    c.host.deliver = async (...a) => {
      await new Promise(r => setTimeout(r, 20));            // 跨一次异步边界后仍认得是 Hub 投递
      inside = c.inputGate('s');
      return orig(...a);
    };
    c._queue(st, '排队的话', 'user', {}, 'handoff');
    const flushing = c._serial('s', () => c._flush(st, { sourceExited: false }));
    await new Promise(r => setTimeout(r, 5));
    outside = c.inputGate('s');                               // 窗口那边的按键（不在投递上下文里）
    await flushing;
    assert.strictEqual(inside.ok, true, 'Hub 投递内部的写入放行');
    assert.strictEqual(outside.ok, false, '同时用户按键仍挡');
    c.host.deliver = orig;
    console.log('PASS C30 hub-owned writes pass the replay gate; user keys still blocked');
  }
  // C24：出现过不可代按的画面后，本次交接剩下的按键一律作废。
  {
    const { c } = world();
    const st = c.states.get('s'); st.prelude = { counts: new Map(), lastAt: 0 };
    const keys = []; let screen = 'blocked';
    st.adapter = { ...st.adapter, prelude: t => (t === 'blocked' ? { reason: 'onboarding', blocked: '需在终端完成' } : { keys: '\r', id: 'theme#x' }) };
    const ctx = { screenText: () => screen, writeRaw: k => keys.push(k) };
    c._preludeOnce(st, ctx);
    screen = 'theme';
    c._preludeOnce(st, ctx);
    assert.deepStrictEqual(keys, [], '阻断之后不再按键');
    console.log('PASS C24 no keys after a blocked screen');
  }

  allPassed = true;
  console.log('ALL PASS unit-channel-controller');
})().catch(e => { console.error(e); process.exit(1); });
