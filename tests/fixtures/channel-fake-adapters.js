'use strict';
// 模拟停启、投递、挂接 TUI 与共享宿主。真实适配器（P4 / P6 / P7）接入前，控制器单测与一致性测试都跑在这上面。
//
// 共享家族（codeagent、dsh）：结构化侧由共享宿主（sharedHostPid）承载，本会话没有独占的结构化进程；
//   停结构化 = 本会话 abort / strict close，回报 sourceConfirmedStopped = world.confirmStop。
// 世界里记下：结构化提交（structuredSubmits）、终端写入（ptyWrites）、打进挂接 TUI 的话（typed）、被结束的 PID（killed）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChannelController } = require('../../core/channel/handoff-controller');
const { ChannelLease } = require('../../core/channel/channel-lease');
const { FallbackPolicy } = require('../../core/channel/fallback-policy');

const FAMILY_KIND = Object.freeze({ claude: 'claude', codeagent: 'codeagent', dsh: 'deepseek-acp' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let seq = 0;

function newWorld(family, { sharedHostPid = 9001, w: extra = {} } = {}) {
  const shared = family !== 'claude';
  return Object.assign({
    family, kind: FAMILY_KIND[family], shared, channel: 'structured', alive: true,
    transcript: [], dangling: null, structuredSubmits: [], ptyWrites: [], typed: [], killed: [], snapshots: [], treeOptions: [],
    stops: [], starts: [], aborts: 0, remoteBusy: false, inputReady: true, typeStartsTurn: false,
    turnActive: false, wasActive: false, confirmStop: true, nextPid: 5000,
    sharedHostPid: shared ? sharedHostPid : null, structuredPid: shared ? null : 4100, ptyPid: null, attachedPid: null,
    hostListsSharedAsKillable: false, snapshotIncludesShared: false, fail: {},
  }, extra);
}

/**
 * 三家的假适配器。声明按设计 v2 / v2.1：Claude 冷接独占；CodeAgent 热挂接 + 共享 serve + serve 唯一串行点（serverSerialized）；
 * DSH 冷接 + 共享宿主。w.terminalWrites=true 时 CodeAgent 改用「挂接期间写入经 TUI」模式（控制器的通用能力，单独测）。
 * 停止回报由世界开关控制（不恒报已停）：w.confirmStop（结构化侧）、w.ptyConfirmStop（终端侧，缺省 true）。
 */
function fakeAdapter(family, w) {
  const killPid = pid => { if (pid) w.killed.push(pid); };
  const base = {
    kind: family,
    hotAttach: family === 'codeagent',
    sharedHost: family !== 'claude',
    terminalWritesWhenAttached: family === 'codeagent' && !!w.terminalWrites,
    serverSerialized: family === 'codeagent' && !w.terminalWrites,
    nativeId: () => 'native-1',
    structuredPids: () => (w.structuredPid ? [w.structuredPid] : []),
    ptyPids: () => [w.ptyPid, w.attachedPid].filter(Boolean),
    async startStructured(_ctx, o = {}) {
      if (w.fail.startStructured && w.fail.startStructured-- > 0) throw new Error('start structured boom');
      w.starts.push(['structured', o.resumeId]);
      if (!w.shared) w.structuredPid = w.nextPid++;
      w.channel = 'structured'; w.alive = true;
    },
    async stopStructured() {
      if (w.fail.stop) throw new Error('stop boom');
      if (w.fail.stopHang) await new Promise(() => {});
      w.stops.push('structured');
      w.alive = false;
      if (!w.shared) { killPid(w.structuredPid); w.structuredPid = null; return { sourceConfirmedStopped: true }; }
      // 共享家族：只 abort / 释放本会话，绝不结束共享宿主。
      w.aborts++; w.remoteBusy = false;
      return { sourceConfirmedStopped: w.confirmStop === true };
    },
    async reconnectStructured() {
      if (w.fail.reconnect) throw new Error('reconnect boom');
      w.starts.push(['reconnect']); w.alive = true;
      if (!w.shared) return { sourceConfirmedStopped: true };
      return { sourceConfirmedStopped: w.confirmStop === true };
    },
    async startPty(_ctx, o = {}) {
      if (w.fail.startPty && w.fail.startPty-- > 0) throw new Error('start pty boom');
      const pid = w.nextPid++;
      w.starts.push([o.attach ? 'pty-attached' : 'pty', o.resumeId]);
      if (o.attach) { w.attachedPid = pid; w.channel = 'pty-attached'; } else { w.ptyPid = pid; w.channel = 'pty'; }
      w.alive = true;
    },
    async stopPty(_ctx, o = {}) {
      if (w.fail.stopPty) throw new Error('stopPty boom');
      const confirmed = w.ptyConfirmStop !== false;
      if (w.attachedPid && (o.attach || w.channel === 'pty-attached')) {
        killPid(w.attachedPid); w.attachedPid = null; w.channel = 'structured';
        return { sourceConfirmedStopped: confirmed };
      }
      w.stops.push('pty'); killPid(w.ptyPid); w.ptyPid = null; w.alive = false;
      return { sourceConfirmedStopped: confirmed };
    },
    prelude: () => null,
    async ready() { if (w.fail.ready) throw new Error('not ready'); },
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail(_ctx, o = {}) {
      const since = Number.isInteger(o.since) ? o.since : Number.isInteger(o.cursor) ? o.cursor : 0;
      return { userEntries: w.transcript.slice(since).map((text, i) => ({ text, pos: since + i })), danglingTool: w.dangling, complete: true };
    },
    unsupportedInStructured: text => /^\/(?:login|logout)\b/.test(String(text || '').trim()),
  };
  if (family === 'codeagent') Object.assign(base, {
    returnIdleTimeoutMs: 30000,
    hotAttachTimeoutMs: 20000,
    remoteTurnActive: () => !!w.remoteBusy,
    async waitRemoteTurnDone() { while (w.remoteBusy) await sleep(10); },
    async interruptRemote() { w.aborts++; w.remoteBusy = false; },
    terminalApprovalPending: () => false,
    terminalInputReady: () => !!w.inputReady && !w.remoteBusy,
    async typeIntoTerminal(_ctx, text) {
      if (!w.inputReady) return { ok: false, notSent: true, error: 'input-not-empty' };
      w.typed.push(text); w.transcript.push(text);
      if (w.typeStartsTurn) w.remoteBusy = true;
      return { ok: true, sendStatus: 'ok' };
    },
  });
  if (family === 'dsh') Object.assign(base, { ptyReadyTimeoutMs: 150000, structuredReadyTimeoutMs: 150000 });
  return base;
}

function fakeHost(w) {
  return {
    context: () => ({ info: {}, screenText: () => '', writeRaw() {} }),
    async deliver(_sid, text, o = {}) {
      if (!w.alive) return { ok: false, notSent: true };
      if (w.channel === 'pty') w.ptyWrites.push({ text, source: o.source, replay: !!o.replay });
      else w.structuredSubmits.push({ text, channel: w.channel, source: o.source, replay: !!o.replay });
      w.transcript.push(text);
      return { ok: true, sendStatus: 'ok' };
    },
    channelPids: () => ({
      // 宿主合同：每个根都带登记时的出生时间（假进程树里根的出生时间固定为 1）；w.bareKillable 模拟只给裸 PID 的旧宿主。
      killablePids: [w.structuredPid, w.ptyPid, w.attachedPid, w.hostListsSharedAsKillable ? w.sharedHostPid : null].filter(Boolean)
        .map(pid => (w.bareKillable ? pid : { pid, birth: 1 })),
      sharedHostPid: w.sharedHostPid, attachedPid: w.attachedPid,
    }),
    setChannel() {},
    persistHandoff(_sid, mark) { w.lastHandoffMark = mark; },
    isTurnActive: () => !!w.turnActive,
    wasTurnActive: () => !!w.wasActive,
    async interrupt() { w.turnActive = false; },
    holderOf: () => null,
    isChannelDead: () => !w.alive,
  };
}

// 进程树：接口与 core/channel/process-tree 一致——snapshot(rootPid, {killablePids, protectedPids})、
// killFromSnapshot(rows, 同名单)。没给 killablePids 时什么都不做（与真实实现一致，防止调用方漏传名单却测不出来）。
// 快照 = 根 + 一个子进程；snapshotIncludesShared 时故意把共享宿主混进快照（验证控制器自己也剔除）。
function fakeProcessTree(w) {
  const allowed = o => Array.isArray(o?.killablePids) && o.killablePids.length > 0;
  const rootPids = o => (o?.killablePids || []).map(x => (x && typeof x === 'object' ? x.pid : x));
  return {
    snapshot: async (pid, o) => {
      w.treeOptions.push(o || null);
      if (!allowed(o) || !rootPids(o).includes(pid)) return [];
      if (w.fail.snapshot) throw new Error('snapshot boom');
      w.snapshots.push(pid);
      const rows = [{ pid, birth: 1, root: pid }, { pid: pid + 100000, birth: 2, root: pid }];
      if (w.snapshotIncludesShared && w.sharedHostPid) rows.push({ pid: w.sharedHostPid, birth: 3 });
      return rows;
    },
    killFromSnapshot: async (rows, o) => {
      w.treeOptions.push(o || null);
      if (!allowed(o)) return { ok: true, killed: [], skipped: [], failed: [] };
      if (w.fail.kill) return { ok: false, killed: [], skipped: [], failed: rows.map(r => ({ pid: r.pid, error: 'kill refused' })) };
      const pids = rows.map(r => r.pid); w.killed.push(...pids); return { ok: true, killed: pids, skipped: [], failed: [] };
    },
  };
}

/**
 *
 * @returns {{w, c, adapter, host, dir, events}}
 */
function harness(family, { adapter: override = null, w: extra = {}, budgets = null, limits = null, sharedHostPid } = {}) {
  const w = newWorld(family, { sharedHostPid, w: extra });
  const adapter = override || fakeAdapter(family, w);
  const host = fakeHost(w);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chfake-${family}-${++seq}-`));
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir, host, registry: { adapterFor: () => adapter },
    policy: new FallbackPolicy(), processTree: fakeProcessTree(w), logger: { warn() {} }, ...(budgets ? { budgets } : {}), ...(limits ? { limits } : {}) });
  const events = [];
  c.on('channel-state', e => events.push(e));
  c.register('s', { kind: FAMILY_KIND[family], channel: 'structured', key: `${family}:h:native-1` });
  return { w, c, adapter, host, dir, events };
}

async function until(fn, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (fn()) return true; await sleep(10); }
  return !!fn();
}

module.exports = { FAMILY_KIND, newWorld, fakeAdapter, fakeHost, fakeProcessTree, harness, until, sleep };
