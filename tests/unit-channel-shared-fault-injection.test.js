'use strict';
// 共享家族故障注入（设计 v2 §3.3、§7）：一个假共享宿主（PID 9001）上跑两个会话 A、B。
// A 在交接各阶段崩溃、ACK 丢失 / 迟到、用户重试；宿主自身崩溃时两个会话各自兜底。
//       A 的每句话要么在会话记录里恰好一次，要么留在「可能没送到」/ 待发箱里交给人（不重复、不静默丢）。
// 两种共享形态都跑：dsh（冷接，停来源 = strict close）与 codeagent（热挂接，挂上的 TUI 是独占进程）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');

const HOST_PID = 9001;
const RUNS = Math.max(1, Number(process.env.CHANNEL_SHARED_FAULT_RUNS) || 3);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t = Date.now() + ms; while (Date.now() < t) { if (fn()) return true; await sleep(10); } return !!fn(); }

// 共享宿主世界：宿主进程一个，会话若干，每个会话有自己的记录、绑定状态、独占终端。
function sharedWorld(family) {
  const host = { pid: HOST_PID, alive: true, killedPids: [], snapshots: [], treeOptions: [], sessions: {} };
  const sess = id => (host.sessions[id] ||= { id, bound: true, channel: 'structured', transcript: [], ptyPid: null, attachedPid: null,
    remoteBusy: false, ack: 'ok', confirmStop: true, faults: {}, typed: [] });
  let nextPid = 7000;
  const f = (s, name) => { if (s.faults[name] && s.faults[name]-- > 0) throw new Error(`${name} 注入的崩溃`); };
  const adapter = {
    kind: family, sharedHost: true, hotAttach: family === 'codeagent', terminalWritesWhenAttached: family === 'codeagent',
    ...(family === 'dsh' ? { ptyReadyTimeoutMs: 150000, structuredReadyTimeoutMs: 150000 } : { returnIdleTimeoutMs: 30000 }),
    nativeId: () => 'native',
    structuredPids: () => [],
    ptyPids: ctx => [sess(ctx.sessionId).ptyPid, sess(ctx.sessionId).attachedPid].filter(Boolean),
    async startStructured(ctx) { const s = sess(ctx.sessionId); f(s, 'load'); if (!host.alive) throw new Error('宿主没起来'); s.bound = true; s.channel = 'structured'; },
    async stopStructured(ctx) {
      const s = sess(ctx.sessionId); f(s, 'close');
      s.bound = false; s.remoteBusy = false;               // strict close / abort 只释放本会话，宿主照常活着
      return { sourceConfirmedStopped: s.confirmStop };
    },
    async reconnectStructured(ctx) {
      const s = sess(ctx.sessionId); f(s, 'reconnect');
      if (!host.alive) { host.alive = true; host.rebuilds = (host.rebuilds || 0) + 1; } // single-flight 由宿主负责，这里只计数
      s.bound = true;
      return { sourceConfirmedStopped: s.confirmStop };
    },
    async startPty(ctx, o = {}) {
      const s = sess(ctx.sessionId); f(s, o.attach ? 'attach' : 'pty');
      const pid = nextPid++;
      if (o.attach) { s.attachedPid = pid; s.channel = 'pty-attached'; } else { s.ptyPid = pid; s.channel = 'pty'; }
    },
    async stopPty(ctx, o = {}) {
      const s = sess(ctx.sessionId);
      // 终端侧的停止回报也由用例控制（不恒报已停）：共享家族强制打开时要求每一个停止都确认。
      const confirmed = s.ptyConfirmStop !== false;
      if (s.attachedPid && (o.attach || s.channel === 'pty-attached')) { s.attachedPid = null; s.channel = 'structured'; return { sourceConfirmedStopped: confirmed }; }
      s.ptyPid = null;
      return { sourceConfirmedStopped: confirmed };
    },
    prelude: () => null,
    async ready(ctx, ch) { const s = sess(ctx.sessionId); f(s, 'ready-' + ch); },
    async transcriptCursor(ctx) { return sess(ctx.sessionId).transcript.length; },
    async transcriptTail(ctx, o = {}) {
      const t = sess(ctx.sessionId).transcript; const since = Number.isInteger(o.since) ? o.since : 0;
      return { userEntries: t.slice(since).map((text, i) => ({ text, pos: since + i })), danglingTool: null, complete: true };
    },
    unsupportedInStructured: () => false,
    remoteTurnActive: ctx => !!sess(ctx.sessionId).remoteBusy,
    async waitRemoteTurnDone(ctx) { while (sess(ctx.sessionId).remoteBusy) await sleep(5); },
    async interruptRemote(ctx) { sess(ctx.sessionId).remoteBusy = false; },
    terminalApprovalPending: () => false,
    terminalInputReady: ctx => !sess(ctx.sessionId).remoteBusy,
    async typeIntoTerminal(ctx, text) { const s = sess(ctx.sessionId); s.typed.push(text); s.transcript.push(text); return { ok: true, sendStatus: 'ok' }; },
  };
  const hostApi = {
    context: sid => ({ sessionId: sid, info: {}, screenText: () => '', writeRaw() {} }),
    // ack：ok 正常；lost 已写进记录但回执丢了；drop 没写进去回执也没有；late 写进去、回执 120 ms 后才到。
    async deliver(sid, text) {
      const s = sess(sid);
      if (s.channel === 'structured' && (!host.alive || !s.bound)) return { ok: false, notSent: true };
      if (s.channel === 'pty-attached') s.attachedStructuredSubmits = (s.attachedStructuredSubmits || 0) + 1;
      const mode = Array.isArray(s.ack) ? (s.ack.shift() || 'ok') : s.ack;
      if (mode === 'drop') return { ok: false, unconfirmed: true, sendStatus: 'stuck' };
      s.transcript.push(text);
      if (mode === 'lost') return { ok: false, unconfirmed: true, sendStatus: 'stuck' };
      if (mode === 'late') { await sleep(120); return { ok: true, sendStatus: 'ok' }; }
      return { ok: true, sendStatus: 'ok' };
    },
    channelPids: sid => { const s = sess(sid); return { killablePids: [s.ptyPid, s.attachedPid].filter(Boolean).map(pid => ({ pid, birth: 1 })), sharedHostPid: HOST_PID, attachedPid: s.attachedPid }; },
    isProtectedPid: pid => pid === HOST_PID,
    setChannel() {}, persistHandoff() {},
    isTurnActive: () => false, wasTurnActive: () => false, async interrupt() {},
    holderOf: () => null,
    isChannelDead: sid => !host.alive || !sess(sid).bound,
  };
  const processTree = {
    // 与 core/channel/process-tree 同接口：没有 killablePids 名单就什么都不做；记下名单供核对共享宿主进了 protectedPids。
    snapshot: async (pid, o) => { host.treeOptions.push(o || null); if (!o?.killablePids?.some(x => x.pid === pid)) return []; host.snapshots.push(pid); return [{ pid, birth: 1 }]; },
    killFromSnapshot: async (rows, o) => {
      host.treeOptions.push(o || null);
      if (!Array.isArray(o?.killablePids)) return { ok: true, killed: [], skipped: [], failed: [] };
      const pids = rows.map(r => r.pid); host.killedPids.push(...pids); return { ok: true, killed: pids, skipped: [], failed: [] };
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chshared-${family}-`));
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir, host: hostApi, registry: { adapterFor: () => adapter },
    policy: new FallbackPolicy(), processTree, logger: { warn() {} } });
  const kind = family === 'dsh' ? 'deepseek-acp' : 'codeagent';
  for (const id of ['A', 'B']) { sess(id); c.register(id, { kind, channel: 'structured', key: `${family}:${id}` }); }
  return { host, sess, c, adapter };
}

// 每个场景结束统一核对。sentA / sentB：本场景发给 A、B 的全部话。
function verify({ host, sess, c }, sentA, sentB, label) {
  assert.ok(!host.snapshots.includes(HOST_PID), `${label}：共享宿主进了快照`);
  assert.ok(!host.killedPids.includes(HOST_PID), `${label}：共享宿主被结束`);
  for (const o of host.treeOptions) {
    assert.ok(o && Array.isArray(o.killablePids), `${label}：调用进程树没带 killablePids 名单`);
    assert.ok(!o.killablePids.some(x => x.pid === HOST_PID), `${label}：共享宿主进了 killablePids`);
    assert.ok(o.protectedPids.includes(HOST_PID), `${label}：共享宿主没进 protectedPids`);
  }
  const A = sess('A'), B = sess('B');
  const stA = c.getState('A'), stB = c.getState('B');
  // B 不受影响
  assert.equal(stB.channel, 'structured', `${label}：B 通道被带偏`);
  assert.equal(stB.phase, 'active', `${label}：B 阶段被带偏`);
  for (const t of sentB) assert.equal(B.transcript.filter(x => x === t).length, 1, `${label}：B 的「${t}」应恰好一次`);
  assert.ok(B.transcript.every(t => !sentA.includes(t)), `${label}：A 的话串进了 B`);
  // A 不重复、不静默丢
  const held = new Set([...stA.uncertainSends.map(u => u.text)]);
  const pending = c.states.get('A').outbox.list().filter(e => e.state === 'pending').map(e => e.text);
  for (const t of sentA) {
    const n = A.transcript.filter(x => x === t).length;
    assert.ok(n <= 1, `${label}：A 的「${t}」重复 ${n} 次`);
    assert.ok(n === 1 || held.has(t) || pending.includes(t), `${label}：A 的「${t}」丢了（记录、可能没送到、待发箱都没有）`);
  }
}

async function bOk(c, sess, text) {
  const r = await c.submit('B', text, 'user');
  assert.equal(r.ok, true, 'B 发话：' + JSON.stringify(r));
}

for (const family of ['dsh', 'codeagent']) {
  const coldTarget = family === 'dsh' ? 'pty' : 'pty';
  for (let run = 0; run < RUNS; run++) {
    const tag = `${family}#${run}`;

    test(`${tag} A 停来源时崩溃（strict close 失败）：回滚留在结构化，B 照常`, async () => {
      const w = sharedWorld(family);
      w.sess('A').faults.close = 1;
      await bOk(w.c, w.sess, 'B-1');
      const r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.ok, false);
      assert.equal(w.c.getState('A').channel, 'structured');
      await bOk(w.c, w.sess, 'B-2');
      const a = await w.c.submit('A', 'A-after', 'user');
      assert.equal(a.ok, true, JSON.stringify(a));
      verify(w, ['A-after'], ['B-1', 'B-2'], tag);
    });

    test(`${tag} A 起终端时崩溃 → 回滚重新接回结构化；回滚也崩 → failed，强制出口只结束 A 的独占进程`, async () => {
      const w = sharedWorld(family);
      w.sess('A').faults.pty = 1;
      let r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.ok, false); assert.equal(w.c.getState('A').channel, 'structured');
      await bOk(w.c, w.sess, 'B-1');
      w.sess('A').faults.pty = 1; w.sess('A').faults.load = 1;
      r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.failed, true, JSON.stringify(r));
      await bOk(w.c, w.sess, 'B-2');
      const f = await w.c.forceTerminal('A');
      assert.equal(f.ok, true, JSON.stringify(f));
      assert.equal(w.c.getState('A').channel, 'pty');
      verify(w, [], ['B-1', 'B-2'], tag);
    });

    test(`${tag} A 就绪时崩溃（终端起来了但没就绪）：回滚，B 照常`, async () => {
      const w = sharedWorld(family);
      w.sess('A').faults['ready-pty'] = 1;
      const r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.ok, false);
      assert.equal(w.c.getState('A').channel, 'structured');
      await bOk(w.c, w.sess, 'B-1');
      verify(w, [], ['B-1'], tag);
    });

    test(`${tag} A 的 ACK 丢失（话已进记录）→ 交接后按记录确认，不重发`, async () => {
      const w = sharedWorld(family);
      w.sess('A').ack = ['lost'];
      await w.c.submit('A', 'A-lost-ack', 'user');
      await bOk(w.c, w.sess, 'B-1');
      const r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(w.sess('A').transcript.filter(t => t === 'A-lost-ack').length, 1);
      assert.equal(w.c.getState('A').uncertainSends.length, 0);
      verify(w, ['A-lost-ack'], ['B-1'], tag);
    });

    test(`${tag} A 的话没进记录、来源确认停下 → 补发恰好 1 次`, async () => {
      const w = sharedWorld(family);
      w.sess('A').ack = ['drop'];
      await w.c.submit('A', 'A-dropped', 'user');
      const r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(w.sess('A').transcript.filter(t => t === 'A-dropped').length, 1, '补发一次');
      await bOk(w.c, w.sess, 'B-1');
      verify(w, ['A-dropped'], ['B-1'], tag);
    });

    test(`${tag} A 的话没进记录、来源没确认停下（cancel 等不到终态）→ 不自动补发，交给人；用户重试只发一次`, async () => {
      const w = sharedWorld(family);
      w.sess('A').ack = ['drop']; w.sess('A').confirmStop = false;
      await w.c.submit('A', 'A-unsure', 'user');
      const r = await w.c.takeover('A', coldTarget, { immediate: true, cold: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(w.sess('A').transcript.filter(t => t === 'A-unsure').length, 0, '不自动补发');
      const u = w.c.getState('A').uncertainSends;
      assert.deepEqual(u.map(x => x.text), ['A-unsure'], '交给人选');
      verify(w, ['A-unsure'], [], tag);
      const again = await w.c.resolveUndelivered('A', u[0].id, 'resend');
      assert.equal(again.ok, true);
      assert.equal(w.sess('A').transcript.filter(t => t === 'A-unsure').length, 1, '重试后恰好一次');
      await bOk(w.c, w.sess, 'B-1');
      verify(w, ['A-unsure'], ['B-1'], tag);
    });

    test(`${tag} A 的 ACK 迟到：在途时点交接按「本轮结束后」延后，落定后再交接，不重不丢`, async () => {
      const w = sharedWorld(family);
      w.sess('A').ack = ['late'];
      const p = w.c.submit('A', 'A-late', 'user');
      await sleep(10);
      const r = await w.c.takeover('A', coldTarget, { cold: true });
      assert.equal(r.deferred, true, '在途提交算忙：' + JSON.stringify(r));
      await p;
      assert.ok(await until(() => w.c.getState('A').channel === 'pty' && w.c.getState('A').phase === 'active'), '落定后交接');
      await bOk(w.c, w.sess, 'B-1');
      verify(w, ['A-late'], ['B-1'], tag);
    });

    test(`${tag} 共享宿主崩溃：A、B 各自重连（不连坐转终端），宿主从未被结束，没确认停下的不自动补发`, async () => {
      const w = sharedWorld(family);
      await bOk(w.c, w.sess, 'B-1');
      w.sess('A').ack = ['drop'];
      await w.c.submit('A', 'A-before-crash', 'user');
      w.host.alive = false;
      w.sess('A').confirmStop = false; w.sess('B').confirmStop = false;
      const [ra, rb] = await Promise.all([w.c.onStructuredExit('A', { reason: '宿主崩溃', dead: true }), w.c.onStructuredExit('B', { reason: '宿主崩溃', dead: true })]);
      assert.equal(ra.action, 'reconnect'); assert.equal(rb.action, 'reconnect');
      assert.equal(w.c.getState('A').channel, 'structured'); assert.equal(w.c.getState('B').channel, 'structured');
      await bOk(w.c, w.sess, 'B-2');
      verify(w, ['A-before-crash'], ['B-1', 'B-2'], tag);
      assert.equal(w.sess('A').transcript.filter(t => t === 'A-before-crash').length, 0, '重连没确认停下：不自动补发');
    });

    if (family === 'codeagent') {
      test(`${tag} A 挂接 TUI 时崩溃（空闲）→ 按设计退冷接；交回后再挂上，强制出口只结束 A 的 TUI；挂上后强制出口只结束 A 的 TUI；挂接期间 A 的结构化提交 0 次`, async () => {
        const w = sharedWorld(family);
        w.sess('A').faults.attach = 1;
        let r = await w.c.takeover('A', 'pty');
        assert.equal(r.ok, true, '空闲时挂接失败退冷接：' + JSON.stringify(r));
        assert.equal(w.c.getState('A').channel, 'pty');
        await bOk(w.c, w.sess, 'B-1');
        r = await w.c.takeover('A', 'structured', { immediate: true });
        assert.equal(r.ok, true, JSON.stringify(r));
        r = await w.c.takeover('A', 'pty');
        assert.equal(r.ok, true, JSON.stringify(r));
        const tui = w.sess('A').attachedPid;
        await w.c.submit('A', 'A-typed', 'user', { viewOrigin: 'card' });
        assert.equal(w.sess('A').attachedStructuredSubmits || 0, 0, '挂接期间结构化提交 0 次');
        await bOk(w.c, w.sess, 'B-2');
        const f = await w.c.forceTerminal('A');
        assert.equal(f.ok, true, JSON.stringify(f));
        assert.ok(w.host.killedPids.includes(tui), 'A 的 TUI 按快照结束');
        verify(w, ['A-typed'], ['B-1', 'B-2'], tag);
      });
    }
  }
}
