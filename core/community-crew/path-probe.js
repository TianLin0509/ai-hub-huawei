'use strict';
// 主进程里检查「某个目录在不在」的唯一安全写法（2026-12-04）。
// 起因：社区 › 我的团队 点开即整窗卡死。Windows 上对一个已断开的网络共享（\\IP\共享、断开的映射盘）
// 做同步 existsSync / statSync / realpathSync，一次要卡约 21 秒；会话列表里有 4 个这样的工作目录，
// 主进程就整整 84 秒不响应。
//
// 做法分两条路：
//   - 本机盘（不是 UNC、也不是映射的网络盘）：本机盘不会卡，直接异步 stat，不占名额、不记负缓存。
//   - 网络路径（UNC 或映射的网络盘）：异步 stat 跑在 libuv 线程池（默认 4 个线程），超时后底层请求
//     仍占着线程约 21 秒，所以
//       1. 网络请求全局最多同时 MAX_SLOTS 个，超时的请求占着名额直到它真正返回——最多占 2 个线程；
//       2. 先探根（\\主机\共享 或盘符）再探子目录；只有根本身用满时限还超时，才把根记为不可达 10 分钟，
//          底层请求后来成功了会立即改回「可达」；时限被截短（调用方余量不够）或拿不到名额时不写任何负缓存；
//       3. 结果分四种：ok / missing（不存在）/ notdir / unknown（超时或名额紧张，没法确定）。
//          调用方只有 missing、notdir 才能当「不存在」，unknown 一律走保守路径。
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

const OK_TTL_MS = 60 * 1000;
const BAD_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 1500;
const MAX_SLOTS = 2;
const NET_DRIVES_TTL_MS = 10 * 60 * 1000;

// 路径的「根」：\\host\share、x:\、或 posix 的 /。统一小写、反斜杠。
function rootOf(p) {
  const s = String(p || '').trim().replace(/\//g, '\\');
  const unc = /^\\\\([^\\]+)\\([^\\]+)/.exec(s);
  if (unc) return `\\\\${unc[1]}\\${unc[2]}`.toLowerCase();
  const drive = /^([a-zA-Z]:)/.exec(s);
  if (drive) return drive[1].toLowerCase() + '\\';
  return path.parse(path.resolve(String(p || ''))).root.toLowerCase() || '/';
}
const isUncRoot = root => root.startsWith('\\\\');

// 本机映射的网络盘盘符（net use 的输出，隐藏窗口、限时 3 秒，结果缓存 10 分钟）；拿不到就当没有。
function listNetworkDrives() {
  if (process.platform !== 'win32') return Promise.resolve(new Set());
  return new Promise(resolve => {
    try {
      execFile('net.exe', ['use'], { windowsHide: true, timeout: 3000, encoding: 'utf8' }, (err, out) => {
        const set = new Set();
        for (const line of String(out || '').split(/\r?\n/)) {
          const m = /(?:^|\s)([A-Za-z]):\s+\\\\/.exec(line);
          if (m) set.add(m[1].toLowerCase() + ':\\');
        }
        resolve(set);
      });
    } catch { resolve(new Set()); }
  });
}

function createPathProbe({ stat = p => fsp.stat(p), realpath = p => fsp.realpath(p), now = () => Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS, maxSlots = MAX_SLOTS, networkDrives = listNetworkDrives } = {}) {
  const cache = new Map();      // 网络路径 key -> { at, res } | { promise }
  const rootState = new Map();  // 网络根 -> { at, ok } | { promise }
  const keyOf = p => path.resolve(String(p || '')).toLowerCase();
  const stats = { maxBusy: 0, fsCalls: 0, netCalls: 0 };

  let netDrives = null, netDrivesAt = 0;
  async function isNetwork(root) {
    if (isUncRoot(root)) return true;
    if (!/^[a-z]:\\$/.test(root)) return false;
    if (!netDrives || now() - netDrivesAt > NET_DRIVES_TTL_MS) {
      netDrivesAt = now();
      netDrives = Promise.resolve().then(networkDrives).catch(() => new Set());
    }
    const set = await netDrives;
    return set.has(root);
  }

  // ---- 网络请求的全局名额：一个名额 = 一次底层请求（直到它真正返回才归还） ----
  let busy = 0;
  const waiters = [];
  function release() { busy--; const w = waiters.shift(); if (w) w(); }
  // 在 deadline 前拿到名额就执行 fn 并返回 { p }，拿不到返回 null。
  function withSlot(fn, deadline) {
    return new Promise(resolve => {
      let done = false, t = null;
      const run = () => {
        if (done) { const w = waiters.shift(); if (w) w(); return; }
        done = true; if (t) clearTimeout(t);
        busy++; stats.maxBusy = Math.max(stats.maxBusy, busy); stats.fsCalls++; stats.netCalls++;
        const p = Promise.resolve().then(fn);
        p.then(() => {}, () => {}).finally(release);
        resolve({ p }); // 包一层，免得 resolve 直接吸收 promise
      };
      if (busy < maxSlots) { run(); return; }
      waiters.push(run);
      t = setTimeout(() => { if (done) return; done = true; const i = waiters.indexOf(run); if (i >= 0) waiters.splice(i, 1); resolve(null); }, Math.max(1, deadline - now()));
      t.unref?.();
    });
  }
  async function raceWork(work, deadline) {
    const slot = await withSlot(work, deadline);
    if (!slot) return { reason: 'busy' };
    let t;
    const timed = new Promise(resolve => { t = setTimeout(() => resolve({ reason: 'timeout' }), Math.max(1, deadline - now())); t.unref?.(); });
    const r = await Promise.race([slot.p.then(v => ({ v }), e => ({ e })), timed]);
    clearTimeout(t);
    return r.reason === 'timeout' ? { reason: 'timeout', late: slot.p } : r;
  }

  // 根是否可达：'ok' | 'bad'（确认不可达）| 'unknown'（这次没法确定，不记缓存）。
  function probeRoot(root, deadline, force, full) {
    const st = rootState.get(root);
    if (st && st.promise) return st.promise;
    if (!force && st && now() - st.at < (st.ok ? OK_TTL_MS : BAD_TTL_MS)) return Promise.resolve(st.ok ? 'ok' : 'bad');
    const p = raceWork(() => stat(root), deadline).then(r => {
      if (r.reason === 'busy') { rootState.delete(root); return 'unknown'; }
      if (r.reason === 'timeout') {
        if (!full) { rootState.delete(root); return 'unknown'; } // 时限被截短：不下结论
        rootState.set(root, { at: now(), ok: false });
        // 回写：底层请求后来成功了，立刻改回可达
        r.late.then(() => rootState.set(root, { at: now(), ok: true }), () => {});
        return 'bad';
      }
      // 根能按时返回（哪怕报错，比如共享名不存在）就说明线路通，交给子目录判断。
      rootState.set(root, { at: now(), ok: true });
      return 'ok';
    });
    rootState.set(root, { promise: p });
    return p;
  }

  async function statDir(raw) {
    const st = await stat(raw);
    if (!st || !st.isDirectory()) return { ok: false, reason: 'notdir', path: raw };
    let real = raw;
    try { real = await realpath(raw); } catch { real = path.resolve(raw); }
    return { ok: true, path: raw, real };
  }

  async function probeLocal(raw) {
    stats.fsCalls++;
    try { return await statDir(raw); } catch (e) { return { ok: false, reason: 'missing', path: raw, code: e && e.code }; }
  }

  function probeNetwork(raw, root, { ms, force }) {
    const key = keyOf(raw);
    const hit = cache.get(key);
    if (!force && hit && hit.promise) return hit.promise;
    if (!force && hit && hit.res && now() - hit.at < OK_TTL_MS) return Promise.resolve(hit.res);
    const deadline = now() + Math.max(1, ms);
    const full = ms >= timeoutMs;
    const p = (async () => {
      const rs = await probeRoot(root, deadline, force, full);
      if (rs !== 'ok') return { ok: false, reason: 'unknown', path: raw, why: rs === 'bad' ? 'unreachable' : 'busy' };
      const r = await raceWork(() => statDir(raw), deadline);
      if (r.reason) return { ok: false, reason: 'unknown', path: raw, why: r.reason };
      if (r.e) return { ok: false, reason: 'missing', path: raw, code: r.e && r.e.code };
      return r.v;
    })().then(res => {
      // 只缓存「可用」；不可达由根的记录负责，「不存在 / 没法确定」都不缓存。
      if (res.ok) cache.set(key, { at: now(), res }); else cache.delete(key);
      return res;
    });
    cache.set(key, { promise: p });
    return p;
  }

  // reason: 'missing' | 'notdir' 才是确定不存在；'unknown'（why: unreachable / busy / timeout）表示这次没法确定。
  async function probe(dir, { timeoutMs: ms = timeoutMs, force = false } = {}) {
    const raw = String(dir || '').trim();
    if (!raw) return { ok: false, reason: 'missing', path: raw };
    const root = rootOf(raw);
    if (!(await isNetwork(root))) {
      // 本机盘不会卡；万一认错（没认出的网络盘），也只按时限放弃这一次，不记缓存、不占名额。
      let t;
      const timed = new Promise(resolve => { t = setTimeout(() => resolve({ ok: false, reason: 'unknown', path: raw, why: 'timeout' }), Math.max(1, ms)); t.unref?.(); });
      const r = await Promise.race([probeLocal(raw), timed]);
      clearTimeout(t);
      return r;
    }
    return probeNetwork(raw, root, { ms, force });
  }

  // 按顺序挑出前 limit 个可用目录：整体有截止时间，到点就用已确认的结果收尾。
  // 返回 timedOut：没法确定的个数；unchecked：到截止时间还没轮到的个数。界面据此过几秒再取一次。
  async function firstAvailable(dirs, { limit = 12, concurrency = 3, deadlineMs = 3000, accept = () => true } = {}) {
    const list = [];
    const seen = new Set();
    for (const d of Array.isArray(dirs) ? dirs : []) {
      const raw = String(d || '').trim();
      if (!raw) continue;
      const key = keyOf(raw);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(raw);
    }
    const results = new Array(list.length);
    const deadline = now() + deadlineMs;
    let next = 0, slow = 0;
    const prefixFull = () => {
      let n = 0;
      for (let i = 0; i < list.length && n < limit; i++) { if (!results[i]) return false; if (results[i].ok && results[i].accepted) n++; }
      return n >= limit;
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
      while (next < list.length && now() < deadline) {
        if (prefixFull()) return;
        const i = next++;
        const left = Math.max(1, deadline - now());
        const r = await probe(list[i], { timeoutMs: Math.min(timeoutMs, left) });
        if (r.reason === 'unknown') slow++;
        results[i] = r.ok ? { ...r, accepted: !!accept(r) } : r;
      }
    }));
    const out = [];
    for (const r of results) { if (r && r.ok && r.accepted) out.push(r); if (out.length >= limit) break; }
    return { list: out, timedOut: slow, unchecked: prefixFull() ? 0 : results.filter(r => !r).length };
  }
  return { probe, firstAvailable, rootOf, _cache: cache, _roots: rootState, _stats: stats };
}

let shared = null;
const sharedProbe = () => (shared || (shared = createPathProbe()));

module.exports = { createPathProbe, sharedProbe, rootOf, listNetworkDrives };
