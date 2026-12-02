//
// 假 CLI：tests/fixtures/channel-fake-cli.js，把收到的话与工具调用追加进会话记录 jsonl。
// 4 类故障各跑 20 次（CHANNEL_FAULT_RUNS 可调）：
//   S1 双写尝试          交接与提交并发；同一 Hub 另一写入路径无来源 fence / 拿过期 fence 抢写锁（ChannelLease）；
//                        另一个 Hub 在交接前、中、后抢开同一会话（session-open-ownership，跨 Hub 互斥的真实实现）。
//                        满载时停来源可能超时、交接按设计回滚（fence 不变）：记为「交接未完成」，不算分叉；
//                        过期 fence 一律取「比当前小」的那个，不拿仍然有效的 fence 冒充过期。
//   S2 来源被杀          结构化进程被外部结束：第 1 次重连，第 2 次自动转终端
//   S3 提交后 0.15 秒被结束  话可能已落盘也可能没有：交接后核对，缺的补发一次
//   S4 工具执行中被结束    标「结果不明」，不自动继续；用户放弃后才发后续消息
// 判据：0 分叉（会话记录里 fence 单调、同一时刻只有一个写入进程）、0 丢话、0 自动重复执行。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { killTree } = require('../core/channel/process-tree');
const { execFile } = require('child_process');
// 出生时间与 process-tree 结束前的核对同源（Get-Process StartTime，毫秒）；异步取，不阻塞事件循环。
function readBirthAsync(pid) {
  const script = `$p=Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue;if($p){([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()}`;
  return new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, encoding: 'utf8', timeout: 20000 }, (error, out) => resolve(error ? null : Number(String(out).trim()) || null)));
}
const { SessionOpenOwnership } = require('../core/session-open-ownership');

const CLI = path.join(__dirname, 'fixtures', 'channel-fake-cli.js');
const RUNS = Math.max(1, Number(process.env.CHANNEL_FAULT_RUNS) || 20);
const CONCURRENCY = Math.max(1, Number(process.env.CHANNEL_FAULT_CONCURRENCY) || 10);
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chfault-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let runSeq = 0;

// 本测试拉起的全部假 CLI。场景里的「停进程 / 外部结束」按子进程句柄结束（假 CLI 没有子进程，句柄结束没有 PID 复用风险），
// 场景时序不受全机 CIM 枚举速度影响（10 路并发时一次枚举可超过 15 秒，会把交接按设计压成回滚）。
// process-tree 的显式名单接口在下面 processTreeContract() 里对真实假 CLI 单独核对。
// 进程退出钩子里再按 PID 清一遍，保证跑完（含中途失败、崩溃）不留假 CLI 进程。
const ALL_CHILDREN = new Set();
async function endChild(child, timeoutMs = 8000) {
  if (!child || child.exited) return true;
  try { child.kill(); } catch {}
  return Promise.race([child.exitedP.then(() => true), sleep(timeoutMs).then(() => false)]);
}

// process-tree 接口核对（不并发）：没有 killablePids 名单拒绝结束；带名单与出生时间能结束；共享宿主在 protectedPids 时拒绝。
async function processTreeContract() {
  const dir = path.join(TEMP, 'tree-contract'); fs.mkdirSync(dir, { recursive: true });
  const start = () => {
    const child = spawn(process.execPath, [CLI, path.join(dir, 't.jsonl'), 'tree'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.exited = false;
    child.exitedP = new Promise(res => child.on('exit', () => { child.exited = true; ALL_CHILDREN.delete(child); res(); }));
    child.stdin.on('error', () => {});
    ALL_CHILDREN.add(child);
    return child;
  };
  const a = start();
  await sleep(300);
  const birth = await readBirthAsync(a.pid);
  assert.ok(Number.isSafeInteger(birth) && birth > 0, '取不到假 CLI 的出生时间');
  assert.equal(await killTree(a.pid, { timeoutMs: 20000 }), false, '没有名单不得结束');
  assert.equal(await killTree(a.pid, { timeoutMs: 20000, killablePids: [a.pid], protectedPids: [a.pid], rootBirth: birth }), false, '在保护名单里不得结束');
  assert.equal(a.exited, false);
  assert.equal(await killTree(a.pid, { timeoutMs: 20000, killablePids: [a.pid], rootBirth: birth }), true, '带名单与出生时间应结束');
  await Promise.race([a.exitedP, sleep(5000)]);
  assert.equal(a.exited, true, '进程确实退出');
  console.log('PASS process-tree 显式名单接口（真实子进程）');
}
function reapAll() {
  for (const child of ALL_CHILDREN) {
    if (child.exited) continue;
    try { child.kill(); } catch {}
    try { process.kill(child.pid); } catch {}
  }
}
process.on('exit', reapAll);

function readTranscript(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

// 探针自检用的注入点：forceReadyTimeout(proc, h) 为真时这一次就绪按超时处理（模拟满载下新进程迟迟不报就绪）；
// dropText 为真的那句话 deliver 回 ok 却不写进记录（模拟真正的静默丢话，探针必须报出来）；
// dupText 为真的那句话写进去两次（模拟自动重复投递）；lieNotSent 为真的那句话写进去了却回「没发出」。
function harness({ sendDelay = () => 20, forceReadyTimeout = null, dropText = null, lieNotSent = null, dupText = null, stuckDrop = null, swallow = null } = {}) {
  const dir = path.join(TEMP, String(++runSeq));
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'transcript.jsonl');
  const h = { dir, transcript, proc: null, procs: [], forks: [], stopping: new Set(), controller: null, readyTimeouts: [], stalls: [], deliveredTo: new Map() };

  function startProc(label) {
    const live = h.procs.filter(p => p.exitCode === null && p.signalCode === null && !p.exited);
    if (live.length) h.forks.push(`启动 ${label} 时还有 ${live.length} 个写入进程活着`);
    const child = spawn(process.execPath, [CLI, transcript, label], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.label = label; child.exited = false; child.acks = new Map();
    child.ready = new Promise(res => { child.markReady = res; });
    let buf = '';
    child.stdout.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'ready') child.markReady();
        if (m.type === 'ack' || m.type === 'pong') child.acks.get(m.id)?.();
        if (m.type === 'done') h.turnActive = false;
      }
    });
    child.exitedP = new Promise(res => child.on('exit', () => { child.exited = true; ALL_CHILDREN.delete(child); res(); }));
    ALL_CHILDREN.add(child);
    child.on('exit', () => {
      for (const done of child.acks.values()) done(false);
      // 模拟 session-manager._notifyStructuredExit：不是交接自己停掉的、也不在交接中，才交给兜底。
      if (h.stopping.has(child) || child.label !== 'structured') return;
      h.controller.onStructuredExit('s', { reason: '结构化进程退出', dead: true, pid: child.pid }).catch(() => {});
    });
    child.stdin.on('error', () => {});
    h.procs.push(child);
    h.proc = child;
    return child;
  }
  async function stopProc() {
    const child = h.proc;
    if (!child || child.exited) return;
    h.stopping.add(child);
    const ok = await endChild(child, 8000);
    await child.exitedP;
    if (!ok) throw new Error('进程未退出');
  }
  const alive = () => h.proc && !h.proc.exited;

  const adapter = {
    kind: 'claude', hotAttach: false,
    nativeId: () => 'native-1',
    async stopStructured() { await stopProc(); },
    async stopPty() { await stopProc(); },
    async startStructured() { startProc('structured'); },
    async startPty() { startProc('pty'); },
    async reconnectStructured() { await stopProc(); startProc('structured'); },
    prelude: () => null,
    async ready() {
      const proc = h.proc;
      let settled = false;
      // 只在真的没等到就绪时记一次超时（race 输掉的那支计时器不再记）。
      const timeout = () => { if (settled) return; h.readyTimeouts.push(proc.label); throw new Error('ready 超时'); };
      if (forceReadyTimeout?.(proc, h)) { await sleep(50); timeout(); }
      try { await Promise.race([proc.ready, sleep(5000).then(timeout)]); } finally { settled = true; }
    },
    async transcriptCursor() { return readTranscript(transcript).length; },
    async transcriptTail(_ctx, o = {}) {
      const rows = readTranscript(transcript);
      const from = Number.isInteger(o.since) ? o.since : 0;
      const userEntries = rows.slice(from).filter(r => r.type === 'user').map(r => ({ text: r.text, at: r.at }));
      // 悬空工具：有 tool_use 没有 tool_result，且其后没有新的用户消息（之后又说过话就算已处理）。
      let dangling = null;
      const results = new Set(rows.filter(r => r.type === 'tool_result').map(r => r.id));
      rows.forEach(r => {
        if (r.type === 'tool_use' && !results.has(r.id)) dangling = { id: r.id, name: r.name };
        else if (r.type === 'user') dangling = null;
      });
      return { userEntries, danglingTool: dangling, complete: true };
    },
    unsupportedInStructured: () => false,
  };
  let promptSeq = 0;
  const host = {
    context: () => ({ info: {} }),
    async deliver(_sid, text) {
      if (!alive()) return { ok: false, notSent: true };
      if (dropText?.(text)) return { ok: true, sendStatus: 'ok' };
      if (stuckDrop?.(text)) return { ok: false, unconfirmed: true, sendStatus: 'stuck' }; // 自检：回「结果不明」、其实没写进去
      const child = h.proc;
      h.deliveredTo.set(text, child);
      // 自检：送到了一个活着的假 CLI，但写的不是这句话（它会忽略）——回「结果不明」。心跳能回，必须照判丢话。
      if (swallow?.(text)) { try { child.stdin.write(JSON.stringify({ type: 'noop' }) + '\n'); } catch {} return { ok: false, unconfirmed: true, sendStatus: 'stuck' }; }
      const id = String(++promptSeq);
      const ackOf = key => new Promise(res => {
        child.acks.set(key, (v = true) => res(v));
        setTimeout(() => res('timeout'), 1500).unref?.();
      });
      const dup = !!dupText?.(text);
      const acked = ackOf(id);
      // 自检的重复投递：两行一次写入，且两份都落盘才回执，保证核对时记录里确实有两条（不靠时序碰运气）。
      const dupAcked = dup ? ackOf('dup-' + id) : null;
      h.turnActive = true; // 回合从提交起算在跑，直到假 CLI 回 done（进程被杀时停在 true，即「死前在跑」）
      try {
        const msg = { type: 'prompt', id, text, fence: h.controller.getState('s').fence, delay: sendDelay() };
        child.stdin.write(JSON.stringify(msg) + '\n' + (dup ? JSON.stringify({ ...msg, id: 'dup-' + id }) + '\n' : ''));
      }
      catch { return { ok: false, notSent: true }; }
      const r = await acked;
      if (dupAcked) await dupAcked;
      if (lieNotSent?.(text)) return { ok: false, notSent: true }; // 自检：写进去了却回「没发出」
      if (r === true) return { ok: true, sendStatus: 'ok' };
      return { ok: false, unconfirmed: true, sendStatus: 'stuck' }; // 写进去了但没等到确认：结果不明
    },
    setChannel: () => {},
    isTurnActive: () => false,
    wasTurnActive: () => !!h.turnActive,
    async interrupt() {},
    holderOf: () => (alive() ? { pid: h.proc.pid, birth: Date.now() } : null),
    isChannelDead: () => !alive(),
    currentPid: () => (h.proc ? h.proc.pid : null),
  };
  const lease = new ChannelLease();
  h.lease = lease;
  h.controller = new ChannelController({ lease, dataDir: dir, host, registry: { adapterFor: () => adapter }, logger: { warn() {} } });
  // 失败时附上控制器最近的诊断事件，便于判断是探针还是控制器的问题。
  h.diag = [];
  { const diag = h.controller._diag.bind(h.controller);
    h.controller._diag = (st, event, detail) => { h.diag.push(event + (detail?.why || detail?.error ? ':' + (detail.why || detail.error) : '')); if (h.diag.length > 60) h.diag.shift(); return diag(st, event, detail); }; }
  // 场景里的提交（组队来源会等放行）也要有上限：卡住时记失败并附诊断，不把整轮卡死。
  // 明确回了「没发出」（notSent）的话调用方已知情（界面会把原文放回输入框），不算静默丢话；
  // 但它之后若又出现在会话记录里，就是「说没发却发了」，照样记失败。
  h.rejected = new Set();
  { const submit = h.controller.submit.bind(h.controller);
    h.controller.submit = (sid, text, ...rest) => { let done = false;
      const p = submit(sid, text, ...rest).then(r => { done = true; if (r && r.ok === false && r.notSent) h.rejected.add(text); return r; });
      return Promise.race([p, sleep(30000).then(() => {
        if (done) return p;
        // 会话按设计停在 failed 时，组队来源的话留在待发箱等放行，等不到是预期（之后由强制出口恢复并核对送达）。
        if (h.controller.getState('s')?.phase !== 'failed') h.stalls.push('提交等了 30 秒仍未结算：' + text);
        return { ok: true, queued: true, waiting: true };
      })]); }; }
  h.fenceChannel = new Map();
  h.controller.on('channel-state', e => h.fenceChannel.set(e.fence, e.channel));
  startProc('structured');
  h.controller.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  h.controller.bindHolder('s', { pid: h.proc.pid, birth: Date.now() });
  // 场景脚本自己等就绪也要有上限：进程被停掉、永远不报就绪时不把整轮卡死（记一次失败，照常往下核对）。
  h.ready = () => { let done = false; const p = h.proc.ready.then(() => { done = true; });
    return Promise.race([p, sleep(20000).then(() => { if (!done) h.stalls.push('场景脚本等就绪超过 20 秒'); })]); };
  // 等控制器空闲（满载下交接可能要十几秒）：上限 40 秒，到点仍忙记一次失败，免得在交接半路上做核对、读出假象。
  h.settle = async (ms = 0) => {
    await sleep(ms);
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      await h.controller._serial('s', async () => {});
      if (!h.controller.isBusy('s')) return;
      await sleep(50);
    }
    h.stalls.push('等控制器空闲超过 40 秒');
  };
  // 满载下来源与目标都起不来时，控制器按设计停在 failed（话留在待发箱、不丢）。按用户的真实出路「强制用终端打开」恢复后再核对，
  // 留着的话必须恰好送达一次；这类记为「交接未完成」，不算失败（真丢、重发照样报）。
  h.recovered = null;
  h.recoverThenVerify = async (texts, label) => {
    if (h.controller.getState('s')?.phase === 'failed') {
      // 产品提示「可以再点一次强制用终端打开」：满载下就绪可能一次赶不上，最多点 3 次。
      let r = null;
      for (let k = 0; k < 3 && h.controller.getState('s')?.phase === 'failed'; k++) { r = await h.controller.forceTerminal('s'); await h.settle(100); }
      h.recovered = r?.ok ? '两侧都没起来（failed），强制用终端打开后核对' : '两侧都没起来，强制用终端打开也没成：' + (r?.error || '未知');
    }
    // 已投递、还在待发箱里「已发待核对」（投递回执超时，满载下假 CLI 落盘慢）的条目：控制器之后会按会话记录对账，
    // 不是丢话。核对前给它们最多 10 秒落盘（只等这一类；投递方说成功却没写进去的仍会当场判丢）。
    const inFlight = () => {
      const seen = new Set(readTranscript(transcript).filter(r => r.type === 'user').map(r => r.text));
      const entries = h.controller.states.get('s')?.outbox.list() || [];
      return texts.filter(t => !seen.has(t) && entries.some(e => e.text === t && e.state === 'sent'));
    };
    const waitUntil = Date.now() + 10000;
    let waited = inFlight();
    while (waited.length && Date.now() < waitUntil) { await sleep(100); waited = inFlight(); }
    const out = h.verify(texts, label);
    if (h.recovered) (out.handoffNotDone ||= []).push(h.recovered);
    // 「已发待核对」却始终没落盘：先问收话的那个假 CLI 还活不活（ping 3 秒内回 pong）。活着却没写 = 话真没送到，照判丢；
    // 不回 = 满载下进程卡死（环境问题，不是控制器丢话），标「环境未就绪」，由外层换新环境重跑。
    if (out.lost.length) {
      const entries = h.controller.states.get('s')?.outbox.list() || [];
      const silent = [];
      for (const t of out.lost) {
        const child = h.deliveredTo.get(t);
        if (!child || child.exited || !entries.some(e => e.text === t && e.state === 'sent')) continue;
        const pid = 'ping-' + (++promptSeq);
        const pong = new Promise(res => { child.acks.set(pid, () => res(true)); setTimeout(() => res(false), 3000).unref?.(); });
        try { child.stdin.write(JSON.stringify({ type: 'ping', id: pid }) + '\n'); } catch {}
        if (!(await pong)) silent.push(t);
      }
      if (silent.length && silent.length === out.lost.length) out.envNotReady = `收话的假 CLI 3 秒内不回心跳（满载卡死）：${silent.join(',')}`;
    }
    if (h.stalls.some(x => /等就绪超过/.test(x))) out.envNotReady ||= '场景脚本等就绪超过 20 秒（满载下假 CLI 没起来）';
    // 环境过载到三次强制打开都没就绪：会话按设计停在「失败、可再试」，没送出的话原样留在待发箱（界面显示排队）——
    // 这不是静默丢话，记为「环境未就绪」单列，不判失败；不在待发箱里的缺失照样判丢。
    if (h.controller.getState('s')?.phase === 'failed' && out.lost.length) {
      const pending = new Set((h.controller.states.get('s')?.outbox.list() || []).filter(e => e.state === 'pending').map(e => e.text));
      const held = out.lost.filter(t => pending.has(t));
      if (held.length) { out.lost = out.lost.filter(t => !pending.has(t)); out.held = held; (out.handoffNotDone ||= []).push(`环境未就绪：${held.length} 条留在待发箱未送出`); }
    }
    return out;
  };
  h.cleanup = async () => {
    for (const p of h.procs) if (!p.exited) { h.stopping.add(p); await endChild(p, 20000); }
  };
  h.verify = (expectTexts, label) => {
    const rows = readTranscript(transcript);
    const users = rows.filter(r => r.type === 'user');
    let maxFence = 0;
    for (const u of users) {
      if (u.fence < maxFence) h.forks.push(`fence 回退 ${u.fence} < ${maxFence}（${u.text}）`);
      maxFence = Math.max(maxFence, u.fence);
      const ch = h.fenceChannel.get(u.fence);
      if (ch && ch !== u.label) h.forks.push(`fence ${u.fence} 属于 ${ch}，却由 ${u.label} 写入`);
    }
    const counts = new Map();
    for (const u of users) counts.set(u.text, (counts.get(u.text) || 0) + 1);
    const lost = expectTexts.filter(t => !counts.get(t) && !h.rejected.has(t));
    const ghosts = [...h.rejected].filter(t => counts.get(t));
    if (ghosts.length) h.stalls.push('回了没发出、却出现在会话记录里：' + ghosts.join(','));
    const dup = [...counts].filter(([, n]) => n > 1).map(([t]) => t);
    const toolUses = rows.filter(r => r.type === 'tool_use');
    const toolDup = toolUses.length !== new Set(toolUses.map(r => r.name)).size;
    // 「交给人判断」的条目不算丢：它们留在③卡里等用户决定，但这里的场景都应能自动核对清楚。
    const undelivered = h.controller.getState('s')?.uncertainSends || [];
    return { forks: [...h.forks], lost, dup, toolDup, label, transcript, outbox: h.controller.getState('s')?.outboxPending,
      ...(undelivered.length ? { extra: '有核对不清的条目：' + undelivered.map(u => u.text).join(',') } : {}),
      ...(h.stalls.length ? { extra: h.stalls.join('；') } : {}),
      ...(h.rejected.size ? { rejected: [...h.rejected] } : {}),
      ...(lost.length || h.stalls.length ? { state: (({ channel, phase, reason, holdReason, deferredTo }) => ({ channel, phase, reason, holdReason, deferredTo }))(h.controller.getState('s') || {}),
        outboxEntries: (h.controller.states.get('s')?.outbox.list() || []).map(e => ({ text: e.text, state: e.state, source: e.source })), diag: h.diag.join(' > ') } : {}) };
  };
  return h;
}

const totals = {};
function tally(name, r) {
  const t = totals[name] ||= { runs: 0, forks: 0, lost: 0, dup: 0, notSent: 0, failures: [] };
  t.runs++;
  t.notSent += (r.rejected || []).length; // 明确回了「没发出」（原文放回输入框）的条数，单列，不算丢话
  if (r.forks.length) t.forks++;
  if (r.lost.length) t.lost++;
  if (r.dup.length || r.toolDup) t.dup++;
  if (r.handoffNotDone) (t.notDone ||= []).push(r.handoffNotDone.join('；'));
  if (r.forks.length || r.lost.length || r.dup.length || r.toolDup || r.extra) t.failures.push(r);
}

async function s1(i) {
  const h = harness();
  try {
    await h.ready();
    const texts = [];
    const sub = (t, src = 'user') => { texts.push(t); return h.controller.submit('s', t, src); };
    // 同一 Hub 里另一个写入路径在交接前后抢锁：没有来源 fence 必须被拒（跨 Hub 由 open-owners 负责）
    const rogue = h.lease;
    let rogueWins = 0, otherHubWins = 0;
    const tryRogue = () => { try { rogue.acquire('claude:h:native-1', 'pty', { pid: process.pid, birth: 1 }); rogueWins++; } catch (e) { if (e.code !== 'LEASE_HELD') throw e; } };
    // 两个 Hub：本 Hub（pid=本进程）先登记打开；另一个 Hub（假 pid）在交接前、中、后抢开同一会话，必须被拒。
    const ALIVE = new Set([process.pid]);
    const hubA = new SessionOpenOwnership({ directory: h.dir, pid: process.pid, version: 't', isAlive: pid => ALIVE.has(pid) });
    const hubB = new SessionOpenOwnership({ directory: h.dir, pid: 2147480000 + i, version: 't', isAlive: pid => ALIVE.has(pid) });
    const ownA = hubA.claim('s', ['claude:native-1']);
    hubA.bindPid(ownA, h.proc.pid);
    const tryOtherHub = () => { try { const l = hubB.claim('s', ['claude:native-1']); otherHubWins++; hubB.release?.(l); } catch (e) { if (e.code !== 'SESSION_OCCUPIED') throw e; } };
    try {
      tryRogue(); tryOtherHub();
      const oldFence = h.controller.getState('s').fence;
      const handoff = h.controller.takeover('s', 'pty');
      const ps = [sub(`s1-${i}-a`), sub(`s1-${i}-b`, 'group'), handoff, sub(`s1-${i}-c`, 'group'), sub(`s1-${i}-d`)];
      tryRogue(); tryOtherHub();
      const [, , moved] = await Promise.all(ps);
      await h.settle();
      if (h.proc && !h.proc.exited) hubA.bindPid(ownA, h.proc.pid);
      tryOtherHub();
      // 迟到的移交请求拿过期 fence 当来源，也必须被拒。交接没完成（满载下停来源超时、按设计回滚）时 fence 没变，
      // 此时 oldFence 仍是有效凭据，过期的是更小的那个。
      const cur = h.controller.getState('s').fence;
      const stale = cur === oldFence ? cur - 1 : oldFence;
      try { rogue.acquire('claude:h:native-1', 'structured', {}, { fromFence: stale }); rogueWins++; } catch (e) { if (e.code !== 'LEASE_HELD') throw e; }
      await sub(`s1-${i}-e`, 'group');
      const back = await h.controller.takeover('s', 'structured');
      await h.settle(100);
      tryOtherHub();
      const r = await h.recoverThenVerify(texts, 's1');
      if (rogueWins) r.forks.push(`同一 Hub 另一写入路径抢到写锁 ${rogueWins} 次`);
      if (otherHubWins) r.forks.push(`另一个 Hub 打开了同一会话 ${otherHubWins} 次`);
      const notDone = [moved, back].filter(x => !x?.ok).map(x => x?.error || '未知');
      if (notDone.length) r.handoffNotDone = [...notDone, ...(r.handoffNotDone || [])];
      return r;
    } finally { try { hubA.release?.(ownA); } catch {} hubA.close?.(); hubB.close?.(); }
  } finally { await h.cleanup(); }
}

async function s2(i, opts = {}) {
  const h = harness(opts);
  try {
    await h.ready();
    const texts = [];
    const sub = (t, src = 'user') => { texts.push(t); return h.controller.submit('s', t, src); };
    await sub(`s2-${i}-a`);
    await endChild(h.proc, 8000); // 外部结束：第 1 次 → 重连
    await sleep(30);
    await sub(`s2-${i}-b`);
    await h.settle(50);
    const afterFirst = h.controller.getState('s').channel;
    if (afterFirst !== 'structured' && h.readyTimeouts.length) {
      // 满载下重连拉起的新进程没在 5 秒内报就绪：重连按设计失败、按策略转终端（与 S1「交接未完成」同类）。
      // 此时「当前进程」已是终端，第二次「结构化来源被杀」的前提不成立——不再结束它、不往已死的终端发话；
      // 只核对已发的 a、b 不丢不重（丢了照样记失败）。
      const r = await h.recoverThenVerify(texts, 's2');
      r.handoffNotDone = [`重连时就绪超时，按设计转${afterFirst}`];
      return r;
    }
    const timeoutsBefore = h.readyTimeouts.length;
    await h.ready();
    await endChild(h.proc, 8000); // 第 2 次 → 转终端
    await sleep(30);
    await sub(`s2-${i}-c`, 'group');
    await h.settle(50);
    await sub(`s2-${i}-d`);
    await h.settle(100);
    const st = h.controller.getState('s');
    const r = await h.recoverThenVerify(texts, 's2');
    if (afterFirst !== 'structured' || st.channel !== 'pty' || !/已转到终端继续/.test(st.reason || '')) {
      // 第二次转终端时终端就绪超时：冷接按设计回滚到结构化，c、d 照样要送达（verify 已核对），记为交接未完成。
      if (h.recovered || (afterFirst === 'structured' && st.channel === 'structured' && h.readyTimeouts.length > timeoutsBefore)) (r.handoffNotDone ||= []).push('转终端时就绪超时，按设计回滚');
      else { r.extra = `通道走向不对：第1次后 ${afterFirst}，最后 ${st.channel}，原因 ${st.reason}`; r.diag = h.diag.join(' > '); r.readyTimeouts = [...h.readyTimeouts]; }
    }
    return r;
  } finally { await h.cleanup(); }
}

async function s3(i) {
  // 假 CLI 收到话后 50–300 ms 才落盘：0.15 秒结束时约一半已落盘、一半没有。
  const h = harness({ sendDelay: () => 50 + ((i * 37) % 251) });
  try {
    await h.ready();
    const texts = [`s3-${i}-a`];
    const p = h.controller.submit('s', texts[0], 'user');
    await sleep(150);
    await endChild(h.proc, 8000);
    await p;
    await h.settle(100);
    texts.push(`s3-${i}-b`);
    await h.controller.submit('s', texts[1], 'group');
    await h.settle(100);
    return h.recoverThenVerify(texts, 's3');
  } finally { await h.cleanup(); }
}

async function s4(i) {
  const h = harness();
  try {
    await h.ready();
    const tool = `tool:Bash-${i}`;
    const texts = [tool];
    await h.controller.submit('s', tool, 'user'); // ack 时 tool_use 已写，6 秒后才有结果
    await sleep(300);
    const victim = h.proc;
    await endChild(victim, 8000);
    // 进程已死 ≠ 退出事件已到：满载时 exit 事件可能晚于 killTree 返回，先等它（兜底由 exit 事件触发）再等控制器空闲。
    await victim.exitedP;
    await h.settle(100);
    const st = h.controller.getState('s');
    const r0 = { extra: null };
    if (!st.unknownTool || st.unknownTool.name !== `Bash-${i}`) r0.extra = (r0.extra ? r0.extra + '；' : '') + '没有标「结果不明」：' + JSON.stringify(st.unknownTool);
    texts.push(`s4-${i}-group`);
    const q = await h.controller.submit('s', texts[1], 'group', { channelWait: false });
    if (!q.queued) r0.extra = (r0.extra ? r0.extra + '；' : '') + '结果不明期间自动来源被直接投递';
    await sleep(200);
    const before = readTranscript(h.transcript).filter(x => x.type === 'user').length;
    if (before !== 1) r0.extra = (r0.extra ? r0.extra + '；' : '') + `结果不明期间多发了话：${before} ` + JSON.stringify(readTranscript(h.transcript).map(x => [x.type, x.text, x.label]));
    await h.controller.resolveUnknown('s', 'discard', { unknownId: st.unknownTool?.unknownId });
    await h.settle(100);
    const r = await h.recoverThenVerify(texts, 's4');
    if (r0.extra) Object.assign(r, { extra: r0.extra, diag: h.diag.join(' > ') });
    return r;
  } finally { await h.cleanup(); }
}

// 探针自检（反向对照）：满载导致的「重连就绪超时 → 转终端」不算丢话；但真正的丢话在任何分支下都必须报出来。
async function inFlightCheck(tag, opts) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const h = harness(opts);
    try {
      await h.ready();
      const text = `${tag}-a`;
      await h.controller.submit('s', text, 'user');
      const e = h.controller.states.get('s')?.outbox.list().find(x => x.text === text);
      const st = h.controller.getState('s');
      if (!e || e.state !== 'sent' || st.channel !== 'structured' || st.phase !== 'active') {
        console.log(`探针自检 ${tag}：第 ${attempt} 次环境没到预期（条目 ${e ? e.state : '无'}，${st.channel}/${st.phase}），换新环境重来`);
        continue;
      }
      return await h.recoverThenVerify([text], tag);
    } finally { await h.cleanup(); }
  }
  throw new Error(`探针自检 ${tag}：连续 3 次环境没到预期（机器过载？），不判丢话结论，请降低负载后重跑`);
}

async function probeSelfCheck() {
  const secondStructured = (p, h) => p.label === 'structured' && h.procs.filter(x => x.label === 'structured').length === 2;
  const slow = await s2(900, { forceReadyTimeout: secondStructured });
  assert.ok(!slow.lost.length && !slow.dup.length && !slow.forks.length && !slow.extra, '重连就绪超时按设计转终端：不应记为丢话 / 失败 ' + JSON.stringify(slow));
  assert.ok(slow.handoffNotDone?.length, '重连就绪超时应记为「交接未完成」' + JSON.stringify(slow));
  const dropB = t => t === 's2-901-b' || t === 's2-902-b';
  const dropped = await s2(901, { dropText: dropB });
  assert.deepEqual(dropped.lost, ['s2-901-b'], '反向对照：正常路径上的静默丢话必须报出 ' + JSON.stringify(dropped));
  const droppedSlow = await s2(902, { forceReadyTimeout: secondStructured, dropText: dropB });
  assert.deepEqual(droppedSlow.lost, ['s2-902-b'], '反向对照：就绪超时分支里的静默丢话同样必须报出 ' + JSON.stringify(droppedSlow));
  const lied = await s2(903, { lieNotSent: t => t === 's2-903-a' });
  assert.ok(/回了没发出、却出现在会话记录里/.test(lied.extra || ''), '反向对照：回 notSent 却写进了记录必须报出 ' + JSON.stringify(lied));
  const doubled = await s2(904, { dupText: t => t === 's2-904-b' });
  assert.deepEqual(doubled.dup, ['s2-904-b'], '反向对照：同一句话写进记录两次必须报成重复 ' + JSON.stringify(doubled)
    + ' 记录：' + JSON.stringify(readTranscript(doubled.transcript).map(x => [x.type, x.text, x.label])));
  const late = await inFlightCheck('late', { sendDelay: () => 2500 });
  assert.ok(!late.lost.length && !late.extra, '回执超时但随后落盘：不应记为丢话 ' + JSON.stringify(late));
  const stuck = await inFlightCheck('stuck', { stuckDrop: () => true });
  assert.deepEqual(stuck.lost, ['stuck-a'], '反向对照：已发待核对却始终没落盘必须报出 ' + JSON.stringify(stuck));
  const swallowed = await inFlightCheck('swallow', { swallow: () => true });
  assert.ok(swallowed.lost.includes('swallow-a') && !swallowed.envNotReady, '反向对照：收话进程活着（回心跳）却没写进去，必须判丢、不能当环境问题 ' + JSON.stringify(swallowed));
  console.log('PASS 探针自检：就绪超时、回执超时后落盘都不误报；静默丢话（两条分支）、「结果不明却没写进去」、「说没发却发了」、重复投递都能报出');
}

(async function run() {
  const started = Date.now();
  await processTreeContract();
  await probeSelfCheck();
  for (const [name, fn] of [['S1 双写尝试', s1], ['S2 来源被杀', s2], ['S3 提交后0.15秒被结束', s3], ['S4 工具执行中被结束', s4]]) {
    // 各次互不相干（独立目录、独立进程）：并发跑，压到 1–2 分钟。
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, RUNS) }, async () => {
      while (next < RUNS) {
        const i = next++;
        let r = await fn(i);
        // 环境未就绪（满载下假 CLI 卡死 / 没起来）：换新环境重跑，最多 2 次；仍不行照常按失败记，附原因。
        for (let k = 0; r.envNotReady && k < 2; k++) { (totals[name] ||= { runs: 0, forks: 0, lost: 0, dup: 0, notSent: 0, failures: [] }).reruns = (totals[name].reruns || 0) + 1; r = await fn(i); }
        if (r.envNotReady) r.extra = [r.extra, '环境未就绪（重跑 2 次仍不行）：' + r.envNotReady].filter(Boolean).join('；');
        tally(name, r);
      }
    }));
    const t = totals[name];
    console.log(`${name}: ${t.runs} 次，分叉 ${t.forks}，丢话 ${t.lost}，重复执行 ${t.dup}，其他失败 ${t.failures.filter(f => f.extra).length}，明确回没发出 ${t.notSent} 条`
      + (t.notDone?.length ? `；交接未完成（按设计回滚，不算失败）${t.notDone.length} 次：${[...new Set(t.notDone)].slice(0, 3).join(' | ')}` : '')
      + (t.reruns ? `；环境未就绪换新环境重跑 ${t.reruns} 次` : ''));
  }
  const failures = Object.values(totals).flatMap(t => t.failures);
  console.log(`用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
  // 有失败时保留现场（会话记录 jsonl 等），便于定性；全过才清掉。
  if (!failures.length) { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {} }
  else console.error('现场保留在 ' + TEMP);
  if (failures.length) {
    console.error(JSON.stringify(failures.slice(0, 12), null, 2));
    assert.fail(`故障注入失败 ${failures.length} 次`);
  }
  const { alive } = require('../core/channel/process-tree');
  // 满载下进程结束到退出事件送达可能要十几秒：再结束一次并等最多 20 秒，仍活着才判残留。
  let left = [...ALL_CHILDREN].filter(c => !c.exited && alive(c.pid));
  for (const c of left) { try { c.kill(); } catch {} }
  for (const deadline = Date.now() + 20000; left.length && Date.now() < deadline; await sleep(200)) left = left.filter(c => !c.exited && alive(c.pid));
  left = left.map(c => c.pid);
  reapAll();
  if (left.length) assert.fail('还有假 CLI 进程没退出：' + left.join(','));
  console.log('ALL PASS unit-channel-fault-injection');
  // 子进程的管道句柄在 Windows 上偶尔晚于进程退出才关闭；结论已出，直接退出。
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
