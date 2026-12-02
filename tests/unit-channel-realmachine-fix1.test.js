'use strict';
// 真机压测实锤缺陷第 1 批的单测（每条先在修复前失败）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelHost } = require('../core/session-channel-host');

function hostWith(info) {
  const sessions = new Map([['s1', { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', ...info }, pty: { pid: 1 } }]]);
  return createChannelHost({ sessions });
}

// A15/C07：终端里跑长命令（ping）时 Claude hook 把会话标成 running；结构化运行态是停下前的旧快照。
test('[真机2] 走终端时 hook 报 running：终端回合判忙，卡片发话应排队而不是抢切', () => {
  const host = hostWith({ status: 'running', runtimeBackend: null, nativeRuntime: { state: 'completed' } });
  assert.equal(host.isTurnActive('s1'), true);
});

test('[真机2] 走终端且空闲：不判忙', () => {
  const host = hostWith({ status: 'idle', runtimeBackend: null, nativeRuntime: { state: 'completed' } });
  assert.equal(host.isTurnActive('s1'), false);
});

// ── F04：真实终端里的 CLI 被杀后 PowerShell 还活着（PTY 不退出）。 ──────────────────────────────
const fake = require('./fixtures/channel-fake-adapters');

// 假宿主补上「终端里的 CLI 已退回 shell」与输出计数；isTurnActive 按真实宿主：CLI 已退出时 hook 残留的 running 不算。
function exitHarness() {
  const h = fake.harness('claude');
  const { w, host, c } = h;
  w.exitNoted = 0; w.mark = 0; w.cliExited = false;
  // 进程凭据：probeTerminalCli 报「记下过的 CLI 进程已退出、shell 下没有新子进程」后，terminalCliExited 才为真。
  // w.staleProbe：模拟宿主限频——不带 fresh 的轮询拿到的还是上一次的结论。
  host.probeTerminalCli = async (_id, o = {}) => {
    w.probes = (w.probes || 0) + 1;
    if (w.staleProbe && !o.fresh && w.lastProbe) return w.lastProbe;
    w.cliGone = w.channel === 'pty' && !!w.cliExited;
    return (w.lastProbe = w.cliGone ? { exited: true, pid: 4242 } : { exited: false, pid: 4141 });
  };
  host.terminalCliExited = () => w.channel === 'pty' && !!w.cliGone;
  host.outputMark = () => w.mark;
  host.noteTerminalExit = () => { w.exitNoted += 1; w.turnActive = false; return true; };
  host.isTurnActive = () => !host.terminalCliExited() && !!w.turnActive;
  c.terminalExitCheckMs = 20;
  return h;
}
const done = h => { try { h.c.unregister('s'); } catch {} };

test('[真机3] 手动开的终端里 CLI 被杀：清掉「正在工作」并自动回到卡片，卡片发话走结构化', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    const r = await c.takeover('s', 'pty', { reason: null });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(c.getState('s').channel, 'pty');
    w.turnActive = true;              // hook 报的 running 残留
    w.cliExited = true;               // 杀掉 TUI，PowerShell 还在
    assert.ok(await fake.until(() => c.getState('s').channel === 'structured' && c.getState('s').phase === 'active', 3000), '应自动回到卡片');
    assert.ok(w.exitNoted >= 1, '应清掉「正在工作」残留');
    assert.equal(c.getState('s').terminalExited, false);
    const before = w.ptyWrites.length;
    const s = await c.submit('s', '回卡片后发的话', 'user', { viewOrigin: 'card' });
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.equal(w.ptyWrites.length, before, '不能写进空 shell');
    assert.ok(w.structuredSubmits.some(x => x.text === '回卡片后发的话'));
  } finally { done(h); }
});

test('[真机3] 自动兜底开的终端里 CLI 被杀：状态行提示「点此回到卡片」，卡片发话先交回结构化再发，不进空 shell', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    assert.equal(c.getState('s').auto, true);
    w.turnActive = true;
    w.cliExited = true;
    assert.ok(await fake.until(() => c.getState('s').terminalExited === true, 3000), '应提示终端已退出');
    const st = c.getState('s');
    assert.equal(st.channel, 'pty', '兜底钉在终端：不自动切，等用户');
    assert.match(st.reason, /真实终端已退出，点此回到卡片/);
    assert.ok(w.exitNoted >= 1, '应清掉「正在工作」残留');
    const r = await c.submit('s', '兜底后卡片发的话', 'user', { viewOrigin: 'card' });
    assert.notEqual(r.ok, false, JSON.stringify(r));
    assert.ok(await fake.until(() => w.structuredSubmits.some(x => x.text === '兜底后卡片发的话'), 3000), '交回后应由结构化发出');
    assert.equal(w.ptyWrites.some(x => x.text === '兜底后卡片发的话'), false, '不能写进空 shell');
    assert.equal(c.getState('s').channel, 'structured');
    assert.equal(c.getState('s').terminalExited, false);
  } finally { done(h); }
});

test('[真机3] 终端 CLI 已退出、交回结构化又失败：卡片的话留在待发箱并提示，不改送进空 shell', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    w.cliExited = true;
    w.fail.startStructured = 5;
    const r = await c.submit('s', '结构化起不来时的话', 'user', { viewOrigin: 'card' });
    assert.ok(r.ok !== false || r.queued, JSON.stringify(r));
    await fake.sleep(200);
    assert.equal(w.ptyWrites.some(x => x.text === '结构化起不来时的话'), false, '不能写进空 shell');
    assert.equal(w.structuredSubmits.some(x => x.text === '结构化起不来时的话'), false);
    const st = c.getState('s');
    assert.equal(st.outboxPending, 1, '留在待发箱');
    assert.equal(st.channel, 'pty');
    assert.match(String(st.reason), /真实终端已退出/);
  } finally { done(h); }
});

test('[真机3] 终端 CLI 已退出时组队投递扣在待发箱，不写进空 shell；回到卡片后发出', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    w.cliExited = true;
    const r = await c.submit('s', '组队派的话', 'group', { channelWait: false });
    assert.equal(r.queued, true, JSON.stringify(r));
    assert.equal(r.holdReason, 'terminal-exited');
    assert.equal(w.ptyWrites.length, 0);
    // 用户点「回到卡片」：交回后发出。
    const back = await c.takeover('s', 'structured', { when: 'now' });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.ok(await fake.until(() => w.structuredSubmits.some(x => x.text === '组队派的话'), 3000));
    assert.equal(w.ptyWrites.length, 0);
  } finally { done(h); }
});

test('[真机3] 兜底终端里 CLI 退出后用户在 shell 里重新拉起 claude：撤掉提示，扣着的话送进新的 CLI（窄审 P2-3）', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    w.cliExited = true;
    assert.ok(await fake.until(() => c.getState('s').terminalExited === true, 3000));
    const r = await c.submit('s', '组队派的话', 'group', { channelWait: false });
    assert.equal(r.holdReason, 'terminal-exited', JSON.stringify(r));
    w.cliExited = false;                 // shell 下面又有了 CLI 进程
    assert.ok(await fake.until(() => w.ptyWrites.some(x => x.text === '组队派的话'), 3000), '应送进重新拉起的 CLI');
    assert.equal(c.getState('s').terminalExited, false);
    assert.equal(c.getState('s').outboxPending, 0);
  } finally { done(h); }
});

// 宿主：用假进程表（childrenOf / alive）驱动 probeTerminalCli。
function hostWithTree({ shellAtPrompt = true } = {}) {
  const events = [];
  const sessions = new Map([['s1', { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', status: 'running', runtimeBackend: null }, pty: { pid: 100 }, agentTurnActive: true }]]);
  const manager = { sessions, isHostShellActive: () => shellAtPrompt, isAgentTurnActive: id => !!sessions.get(id).agentTurnActive,
    getSessionOutputMark: () => 7, getAgentTurnStartSeq: () => 3, emit: (n, p) => events.push([n, p]), _toPublic: i => ({ ...i }) };
  const procs = { alive: new Set([200]), children: [{ pid: 200, birth: 5 }] };
  const tree = { alive: pid => procs.alive.has(pid), childrenOf: async () => procs.children.filter(c => procs.alive.has(c.pid)) };
  let t = 1000;
  const probe = () => host.probeTerminalCli('s1', { tree, now: () => (t += 5000), listGapMs: 3000 });
  const host = require('../core/session-channel-host').createChannelHost(manager);
  return { host, sessions, events, procs, probe };
}

test('[真机3] 宿主：屏幕像 shell 提示符但没有进程退出凭据——不算退出，hook 报的 running 照旧算在跑（窄审 P1）', async () => {
  const { host, probe } = hostWithTree({ shellAtPrompt: true });
  assert.equal(host.terminalCliExited('s1'), false, '提示符形状的输出不是凭据');
  assert.equal(host.isTurnActive('s1'), true);
  assert.deepEqual(await probe(), { exited: false, pid: 200, cli: true });   // CLI 进程还在
  assert.equal(host.terminalCliExited('s1'), false);
  assert.equal(host.isTurnActive('s1'), true);
});

test('[真机3] 宿主：记下的 CLI 进程退出且 shell 下没有新子进程才算退出；重新拉起后撤销；清残留后状态变为空闲', async () => {
  const { host, sessions, events, procs, probe } = hostWithTree({ shellAtPrompt: false });
  assert.deepEqual(await probe(), { exited: false, pid: 200, cli: true });
  procs.alive.delete(200);                                          // 杀掉 TUI
  assert.deepEqual(await probe(), { exited: true, pid: 200 });
  assert.equal(host.terminalCliExited('s1'), true, '屏幕不是提示符也按进程凭据判退出');
  assert.equal(host.isTurnActive('s1'), false, 'hook 残留的 running 不再算在跑');
  assert.equal(host.noteTerminalExit('s1'), true);
  assert.equal(sessions.get('s1').info.status, 'idle');
  assert.equal(sessions.get('s1').agentTurnActive, false);
  assert.ok(events.some(([n]) => n === 'session-updated'));
  procs.alive.add(300); procs.children.push({ pid: 300, birth: 9 }); // 用户在 shell 里重新拉起 claude
  assert.deepEqual(await probe(), { exited: false, pid: 300, cli: true });
  assert.equal(host.terminalCliExited('s1'), false);
  // 从没见过 CLI 进程（shell 下一直没有子进程）：不知道，不算退出。
  const fresh = hostWithTree({ shellAtPrompt: true });
  fresh.procs.alive.clear();
  assert.deepEqual(await fresh.probe(), { exited: false, unknown: true });
  assert.equal(fresh.host.terminalCliExited('s1'), false);
  // 结构化在线：不查。
  sessions.get('s1').info.runtimeBackend = 'claude-native';
  assert.equal(host.terminalCliExited('s1'), false);
  assert.equal(host.turnStartSeq('s1'), 3);
});

test('[真机3] 状态行：终端里 CLI 已退出时不再写「正在工作」，给「回到卡片」按钮并显示待发条数', () => {
  const { createChannelStateStore, deriveChannelStatus, channelStatusAction, composeStatusText } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 4, auto: true, reason: '真实终端已退出，点此回到卡片', terminalExited: true, outboxPending: 1 });
  const r = deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: 1e7, runtime: { state: 'running' } });
  assert.equal(r.text, '真实终端已退出 · 点此回到卡片 · 待发 1 条');
  assert.equal(r.working, false);
  assert.deepEqual(channelStatusAction(r), { kind: 'channel-takeover-now', label: '回到卡片', to: 'structured' });
  assert.equal(composeStatusText(r, 'Claude 正在工作'), r.text, '不拼「正在工作」');
});

test('[真机3] 终端 CLI 已退出时排队的话：气泡文案写明原因，不写「正在交接」（窄审 P2）', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    w.cliExited = true;
    const r = await c.submit('s', '组队派的话', 'group', { channelWait: false });
    assert.equal(r.holdReason, 'terminal-exited');
    assert.equal(r.message, '真实终端已退出 · 回到卡片后发送');
  } finally { done(h); }
});

// ── 窄审 r2 N1：CLI 退出后 shell 里跑别的命令不算「CLI 回来了」；真重新拉起也要等它就绪才放行。 ──
test('[窄审r2] 宿主：CLI 退出后 shell 里跑 ping 等命令不算 CLI 回来；认出 claude 进程才算', async () => {
  const procs = { alive: new Set([200]), children: [{ pid: 200, birth: 5, name: 'claude.exe', cmd: 'claude.exe --resume x' }] };
  const tree = { alive: pid => procs.alive.has(pid), childrenOf: async () => procs.children.filter(c => procs.alive.has(c.pid)) };
  const sessions = new Map([['s1', { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', status: 'idle', runtimeBackend: null }, pty: { pid: 100 } }]]);
  const host = createChannelHost({ sessions, emit() {}, _toPublic: i => i });
  let t = 1000;
  const probe = () => host.probeTerminalCli('s1', { tree, now: () => (t += 5000), match: /claude/i });
  assert.equal((await probe()).exited, false);
  procs.alive.delete(200);
  assert.equal((await probe()).exited, true);
  procs.alive.add(300); procs.children.push({ pid: 300, birth: 9, name: 'PING.EXE', cmd: 'ping -t 127.0.0.1' });
  assert.deepEqual(await probe(), { exited: true, pid: 200 }, 'shell 里的 ping 不是 CLI');
  assert.equal(host.terminalCliExited('s1'), true);
  procs.alive.add(400); procs.children.push({ pid: 400, birth: 12, name: 'node.exe', cmd: 'node C:\npm\node_modules\@anthropic-ai\claude-code\cli.js' });
  const back = await probe();
  assert.equal(back.exited, false);
  assert.equal(back.pid, 400);
  assert.equal(host.terminalCliExited('s1'), false);
});

test('[窄审r2] 兜底终端里 CLI 重新拉起但还没就绪：扣着的话继续扣、新来的也扣；就绪后才送进去', async () => {
  const h = exitHarness();
  const { w, c, adapter } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    let open; const gate = new Promise(resolve => { open = resolve; });
    const ready = adapter.ready;
    adapter.ready = async (ctx, ch) => { if (ch === 'pty' && w.cliBackStarted) await gate; return ready.call(adapter, ctx, ch); };
    w.cliExited = true;
    assert.ok(await fake.until(() => c.getState('s').terminalExited === true, 3000));
    const r1 = await c.submit('s', '先扣着的话', 'group', { channelWait: false });
    assert.equal(r1.holdReason, 'terminal-exited');
    w.cliBackStarted = true; w.cliExited = false;     // shell 里重新拉起 claude，正在启动
    await fake.sleep(400);
    assert.equal(w.ptyWrites.length, 0, '启动途中不冲刷');
    assert.equal(c.getState('s').terminalExited, true);
    const r2 = await c.submit('s', '启动途中又来的话', 'group', { channelWait: false });
    assert.equal(r2.holdReason, 'terminal-exited', JSON.stringify(r2));
    open();                                           // 输入框出来了
    assert.ok(await fake.until(() => w.ptyWrites.length === 2, 3000), '就绪后按顺序送进去');
    assert.deepEqual(w.ptyWrites.map(x => x.text), ['先扣着的话', '启动途中又来的话']);
    assert.equal(c.getState('s').terminalExited, false);
  } finally { done(h); }
});

// ── 窄审 r2（Codex）：退出凭据绑定到具体进程与回合序号；几秒内重新拉起的 CLI 不能被旧凭据压掉。 ──
function relaunchHost() {
  const procs = { alive: new Set([200]), children: [{ pid: 200, birth: 5, name: 'claude.exe', cmd: 'claude.exe' }] };
  const tree = { alive: pid => procs.alive.has(pid), childrenOf: async () => procs.children.filter(c => procs.alive.has(c.pid)) };
  const sessions = new Map([['s1', { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', status: 'idle', runtimeBackend: null }, pty: { pid: 100 }, agentTurnStartSeq: 4 }]]);
  const manager = { sessions, emit() {}, _toPublic: i => i, getAgentTurnStartSeq: id => sessions.get(id).agentTurnStartSeq,
    isAgentTurnActive: id => !!sessions.get(id).agentTurnActive };
  const host = createChannelHost(manager);
  let t = 1000;
  const probe = (o = {}) => host.probeTerminalCli('s1', { tree, now: () => (t += 100), listGapMs: 3000, match: /claude/i, ...o });
  return { host, sessions, procs, probe, bump: ms => { t += ms; } };
}

test('[窄审r2] 宿主：退出后马上重新拉起并发话（新 hook 回合）——旧退出凭据作废，running 照常算在跑', async () => {
  const { host, sessions, procs, probe, bump } = relaunchHost();
  bump(5000); await probe();
  procs.alive.delete(200); bump(5000);
  assert.equal((await probe()).exited, true);
  // 1 秒内用户在 shell 里重新拉起 claude 并发话：hook 报新回合，进程表还没轮到再查。
  sessions.get('s1').agentTurnStartSeq = 5; sessions.get('s1').agentTurnActive = true; sessions.get('s1').info.status = 'running';
  assert.equal(host.terminalCliExited('s1'), false, '新 hook 回合作废旧凭据');
  assert.equal(host.isTurnActive('s1'), true);
});

test('[窄审r2] 宿主：要动手前现查（fresh）不受限频，几秒内重新拉起的 CLI 能查到', async () => {
  const { host, procs, probe, bump } = relaunchHost();
  bump(5000); await probe();
  procs.alive.delete(200); bump(5000);
  assert.equal((await probe()).exited, true);
  procs.alive.add(300); procs.children.push({ pid: 300, birth: 9, name: 'claude.exe', cmd: 'claude.exe' });
  assert.equal((await probe()).exited, true, '限频内的普通轮询仍是旧结论');
  const fresh = await probe({ fresh: true });
  assert.equal(fresh.exited, false, JSON.stringify(fresh));
  assert.equal(fresh.pid, 300);
  assert.equal(host.terminalCliExited('s1'), false);
});

test('[窄审r2] 兜底终端 CLI 退出后很快重新拉起：卡片发话不把活着的 CLI 当退出收掉，就绪后送进去', async () => {
  const h = exitHarness();
  const { w, c } = h;
  try {
    await c.takeover('s', 'pty', { auto: true, reason: '结构化进程退出' });
    w.cliExited = true;
    assert.ok(await fake.until(() => c.getState('s').terminalExited === true, 3000));
    w.staleProbe = true;                            // 宿主限频：普通轮询还是「已退出」的旧结论
    w.cliExited = false;                            // 几秒内已重新拉起
    const r = await c.submit('s', '卡片里的话', 'user', { viewOrigin: 'card' });
    assert.notEqual(r.ok, false, JSON.stringify(r));
    assert.equal(w.stops.includes('pty'), false, '不能收掉活着的 CLI');
    assert.equal(c.getState('s').channel, 'pty');
    assert.ok(await fake.until(() => w.ptyWrites.some(x => x.text === '卡片里的话'), 3000), '就绪后送进重新拉起的 CLI');
  } finally { done(h); }
});
