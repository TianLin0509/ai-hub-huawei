'use strict';
// 会议体检后台（M3）：录制或暂停期间每 10 秒采样一次，按部分归因「这场会让电脑多背了多少」，
// 算出当前等级（ok / warn / bad）与一句人话原因；会后把峰值、结论与每分钟降采样写入 meeting.json。
//
// 口径与约束：
// - 整机物理内存复用 core/physical-memory.js（剩余 = 总内存 × (1 − 占用率)，与任务管理器一致，不看提交量）。
// - 整机 CPU 复用底栏注入的常驻 cpuUtility 采样器 + os.cpus()（按 Windows 版本选口径，不再另起 typeperf）。
// - Hub 自身进程（主进程、界面与录制、显卡进程）用 Electron app.getAppMetrics()，按「当前 − 开录基线」计增量。
// - 伴侣与转写进程复用现有进程盒 broker（core/win32-job-qos.js + scripts/win32-job-qos.cs）：
//   * CodeAgent 终端会话走 pty:<会话> 盒、共享 serve 走 serve:<key> 盒（inspect 读内存，cpu 读整盒累计 CPU，含已退出子进程）；
//   * 转写 worker 是 Hub 直接起的单个 python 进程，按进程号经 broker describe 取，不建进程树；
//   * 开录前已存在的共享 serve 只计入开录后的增长，开录后才起的整份计入，部分名写「共享后台进程（含本场 N 个会话）」；
//   * 进程盒没开时只给 Electron 部分，外部写 null + 「这台电脑没开进程盒，读不到」，不做 CIM/WMI 兜底、不另起常驻 PowerShell；
//   * 采样超时、失败或熔断冷却期一律写 null + 「暂时读不到」，不计入合计与峰值；只有确认进程不在了才写「已退出」。
// - 拿不到的项一律写 null，不造数；meeting.json 与 IPC 回包绝不写入 pid、命令行等敏感信息。

const os = require('node:os');
const { GB, readPhysicalMemory } = require('../physical-memory');
const { getWin32JobQos } = require('../win32-job-qos');

const THRESHOLDS = Object.freeze({
  SAMPLE_INTERVAL_MS: 10_000,
  BASELINE_WINDOW_MS: 10_000,
  MEM_FREE_WARN_PCT: 15,         // 剩余物理内存 < 15% → warn
  MEM_FREE_BAD_PCT: 8,           // 剩余物理内存 < 8%  → bad
  CPU_HIGH_WARN_PCT: 85,         // 整机 CPU > 85%
  CPU_HIGH_STREAK_MS: 30_000,    // 整机 CPU 连续 30 秒 > 85% → warn
  DOWNSAMPLE_INTERVAL_MS: 60_000,
  DOWNSAMPLE_MAX_POINTS: 240,
  EXTERNAL_TIMEOUT_MS: 5_000,
});

const PART_SPECS = Object.freeze([
  Object.freeze({ key: 'hub-main', label: 'Hub 主进程' }),
  Object.freeze({ key: 'hub-ui', label: '界面与录制' }),
  Object.freeze({ key: 'gpu', label: '显卡进程' }),
  Object.freeze({ key: 'asr', label: '本地转写' }),
  Object.freeze({ key: 'companion', label: '会议伴侣' }),
]);

const HUB_PART_KEYS = Object.freeze(['hub-main', 'hub-ui', 'gpu']);
const LEVEL_RANK = Object.freeze({ ok: 0, warn: 1, bad: 2 });
const MB = 1024 ** 2;

const NOTE_JOB_BOX_DISABLED = '这台电脑没开进程盒，读不到';
const NOTE_TEMP_UNREADABLE = '暂时读不到';
const NOTE_EXITED = '已退出';

const round1 = n => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const round2 = n => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
const clampPct = n => (Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null);
const finiteOrNull = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

// 模块级单次退出监听：只清理仍在采样的实例的定时器，不为每个实例重复挂载 process listener。
const ACTIVE_INSTANCES = new Set();
let exitListenerRegistered = false;
function trackActiveInstance(instance) {
  ACTIVE_INSTANCES.add(instance);
  if (!exitListenerRegistered) {
    exitListenerRegistered = true;
    process.once('exit', () => {
      for (const item of ACTIVE_INSTANCES) {
        try { item.disposeSamplers(); } catch {}
      }
      ACTIVE_INSTANCES.clear();
    });
  }
}
function untrackActiveInstance(instance) {
  ACTIVE_INSTANCES.delete(instance);
}

function fmtMemMb(mb) {
  if (!Number.isFinite(mb)) return '未知';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function readCpuTotals(osApi) {
  let cpus;
  try { cpus = osApi.cpus(); } catch { return null; }
  if (!Array.isArray(cpus) || cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu && cpu.times;
    if (!times) continue;
    const vals = Object.values(times).filter(Number.isFinite);
    idle += Number.isFinite(times.idle) ? times.idle : 0;
    total += vals.reduce((sum, v) => sum + v, 0);
  }
  return total > 0 ? { idle, total } : null;
}

function classifyAppMetricType(type) {
  const t = String(type || '');
  if (t === 'GPU') return 'gpu';
  if (t === 'Tab' || t === 'Renderer') return 'hub-ui';
  return 'hub-main';
}

// 将 Electron app.getAppMetrics() 汇总到 hub-main / hub-ui / gpu 三桶。
// Electron 的 memory.workingSetSize / privateBytes 单位为 KiB；cpu.cumulativeCPUUsage 单位为秒。
function summarizeAppMetrics(metrics) {
  if (!Array.isArray(metrics) || metrics.length === 0) return null;
  const buckets = {};
  for (const key of HUB_PART_KEYS) {
    buckets[key] = { memKb: 0, memKnown: false, pctSum: 0, pctKnown: false, count: 0 };
  }
  const byPid = new Map();
  const allPids = new Set();
  for (const item of metrics) {
    if (!item || typeof item !== 'object') continue;
    const key = classifyAppMetricType(item.type);
    const b = buckets[key];
    b.count += 1;
    const pid = Number(item.pid);
    if (Number.isFinite(pid) && pid > 0) allPids.add(pid);
    const mem = item.memory || {};
    const wsKb = finiteOrNull(mem.workingSetSize);
    const privKb = finiteOrNull(mem.privateBytes);
    const kb = wsKb != null ? wsKb : privKb;
    if (kb != null && kb >= 0) { b.memKb += kb; b.memKnown = true; }
    const cpu = item.cpu || {};
    const pct = finiteOrNull(cpu.percentCPUUsage);
    if (pct != null && pct >= 0) { b.pctSum += pct; b.pctKnown = true; }
    const cum = finiteOrNull(cpu.cumulativeCPUUsage);
    const createdAt = finiteOrNull(item.creationTime);
    if (Number.isFinite(pid) && pid > 0) {
      byPid.set(pid, {
        bucket: key,
        cumSec: cum != null && cum >= 0 ? cum : null,
        pct: pct != null && pct >= 0 ? pct : null,
        creationTime: createdAt,
      });
    }
  }
  const out = {};
  for (const key of HUB_PART_KEYS) {
    const b = buckets[key];
    out[key] = {
      count: b.count,
      memMb: b.memKnown ? b.memKb / 1024 : null,
      pctCores: b.pctKnown ? b.pctSum / 100 : null,
    };
  }
  return { buckets: out, byPid, allPids };
}

function computeAppCpuCores(currentSummary, prevSummary, prevAt, nowAt) {
  const out = { 'hub-main': null, 'hub-ui': null, gpu: null };
  if (!currentSummary) return out;
  const dtSec = prevSummary && prevAt > 0 && nowAt > prevAt ? (nowAt - prevAt) / 1000 : 0;
  for (const key of HUB_PART_KEYS) {
    const b = currentSummary.buckets[key];
    if (!b || b.count === 0) { out[key] = null; continue; }
    if (dtSec > 0) {
      let sumCores = 0;
      let known = false;
      for (const [pid, cur] of currentSummary.byPid) {
        if (cur.bucket !== key) continue;
        const prev = prevSummary.byPid.get(pid);
        if (prev && cur.cumSec != null && prev.cumSec != null) {
          sumCores += Math.max(0, cur.cumSec - prev.cumSec) / dtSec;
          known = true;
        } else if (cur.cumSec != null && cur.creationTime != null && cur.creationTime >= prevAt) {
          sumCores += Math.max(0, cur.cumSec) / dtSec;
          known = true;
        } else if (cur.pct != null) {
          sumCores += cur.pct / 100;
          known = true;
        }
      }
      if (known) { out[key] = sumCores; continue; }
    }
    out[key] = b.pctCores != null ? b.pctCores : null;
  }
  return out;
}

// 从开录瞬间的 app.getAppMetrics()（及可选开录前样本）计算 Hub 自身各部分的基线。
function computeBaseline(idleSamples, startMetrics, nowAt) {
  const list = (Array.isArray(idleSamples) ? idleSamples : [])
    .filter(s => s && s.summary && Number.isFinite(s.at) && s.at <= nowAt && nowAt - s.at <= THRESHOLDS.BASELINE_WINDOW_MS)
    .sort((a, b) => a.at - b.at);
  const startSummary = startMetrics ? summarizeAppMetrics(startMetrics) : null;
  if (startSummary) list.push({ at: nowAt, summary: startSummary });
  const buckets = {};
  if (!list.length) {
    for (const key of HUB_PART_KEYS) buckets[key] = { memMb: null, cpuCores: 0 };
    return { at: nowAt, buckets, lastSummary: null };
  }
  const first = list[0];
  const last = list[list.length - 1];
  const spanCores = list.length >= 2 && last.at - first.at >= 500
    ? computeAppCpuCores(last.summary, first.summary, first.at, last.at)
    : null;
  for (const key of HUB_PART_KEYS) {
    const memVals = list.map(s => s.summary.buckets[key]?.memMb).filter(Number.isFinite);
    const memMb = memVals.length ? memVals.reduce((a, b) => a + b, 0) / memVals.length : null;
    let cpuCores = spanCores && Number.isFinite(spanCores[key]) ? spanCores[key] : null;
    if (cpuCores == null) {
      const pctVals = list.map(s => s.summary.buckets[key]?.pctCores).filter(Number.isFinite);
      cpuCores = pctVals.length ? pctVals.reduce((a, b) => a + b, 0) / pctVals.length : 0;
    }
    buckets[key] = { memMb, cpuCores: Math.max(0, cpuCores) };
  }
  return { at: nowAt, buckets, lastSummary: last.summary };
}

function computeHubPartDeltas(currentSummary, baseline, prevSummary, prevAt, nowAt) {
  const rawCores = computeAppCpuCores(currentSummary, prevSummary, prevAt, nowAt);
  const out = {};
  for (const key of HUB_PART_KEYS) {
    const cur = currentSummary?.buckets?.[key];
    if (!cur || cur.count === 0) {
      out[key] = { memMb: null, cpuCores: null, note: currentSummary ? '未检测到进程' : '' };
      continue;
    }
    const baseMem = baseline?.buckets?.[key]?.memMb;
    const baseCpu = baseline?.buckets?.[key]?.cpuCores ?? 0;
    const memMb = cur.memMb != null
      ? round1(Math.max(0, baseMem != null ? cur.memMb - baseMem : cur.memMb))
      : null;
    const cpuCores = rawCores[key] != null
      ? round2(Math.max(0, rawCores[key] - baseCpu))
      : null;
    out[key] = { memMb, cpuCores, note: '' };
  }
  return out;
}

function topPartBy(parts, field) {
  let best = null;
  for (const p of parts || []) {
    const val = p?.[field];
    if (!Number.isFinite(val) || val <= 0) continue;
    if (!best || val > best[field]) best = p;
  }
  return best;
}

// 判定健康等级与人话原因（所有阈值来自 THRESHOLDS）。
function evaluateHealthLevel({ system, memFreePct, parts, meeting, highCpuDurationMs = 0 }) {
  const freePct = Number.isFinite(memFreePct)
    ? memFreePct
    : (Number.isFinite(system?.memUsedPct) ? 100 - system.memUsedPct : null);
  const memBad = freePct != null && freePct < THRESHOLDS.MEM_FREE_BAD_PCT;
  const memWarn = !memBad && freePct != null && freePct < THRESHOLDS.MEM_FREE_WARN_PCT;
  const cpuWarn = Number.isFinite(system?.cpuPct)
    && system.cpuPct > THRESHOLDS.CPU_HIGH_WARN_PCT
    && highCpuDurationMs >= THRESHOLDS.CPU_HIGH_STREAK_MS;

  const topMem = topPartBy(parts, 'memMb');
  const topCpu = topPartBy(parts, 'cpuCores');
  const freeText = Number.isFinite(system?.memFreeGb) ? `${system.memFreeGb.toFixed(1)} GB` : '不足';
  const topMemText = topMem ? `，${topMem.label}占 ${fmtMemMb(topMem.memMb)}` : '';
  const topCpuText = topCpu ? `，${topCpu.label}占 ${topCpu.cpuCores.toFixed(2)} 核` : '';
  const streakSec = Math.max(1, Math.round(highCpuDurationMs / 1000));

  if (memBad) {
    const extra = cpuWarn ? `；整机 CPU 持续 ${system.cpuPct}%` : '';
    return { level: 'bad', reason: `内存很紧：剩余 ${freeText}${topMemText}${extra}` };
  }
  if (memWarn && cpuWarn) {
    return { level: 'warn', reason: `内存紧（剩余 ${freeText}${topMemText}），且整机 CPU 连续 ${streakSec} 秒达 ${system.cpuPct}%` };
  }
  if (memWarn) {
    return { level: 'warn', reason: `内存紧：剩余 ${freeText}${topMemText}` };
  }
  if (cpuWarn) {
    return { level: 'warn', reason: `CPU 偏高：整机连续 ${streakSec} 秒达 ${system.cpuPct}%${topCpuText}` };
  }
  if (Number.isFinite(meeting?.memMb) && meeting.memMb > 0 && topMem) {
    return { level: 'ok', reason: `运行平稳：本场多占 ${fmtMemMb(meeting.memMb)}，主要来自${topMem.label}` };
  }
  if (Number.isFinite(system?.memFreeGb)) {
    return { level: 'ok', reason: `运行平稳：物理内存剩余 ${system.memFreeGb.toFixed(1)} GB` };
  }
  return { level: 'ok', reason: '运行平稳' };
}

function formatPeakSummary(peak) {
  if (!peak || !Number.isFinite(peak.memMb)) return '';
  if (peak.memMb > 0 && peak.topLabel) {
    return `本场最高多占 ${fmtMemMb(peak.memMb)}，主要来自${peak.topLabel}`;
  }
  return `本场最高多占 ${fmtMemMb(peak.memMb)}`;
}

function updatePeak(prevPeak, { at, meeting, system, parts }) {
  const memMb = meeting?.memMb;
  if (!Number.isFinite(memMb)) return prevPeak || null;
  const sysMemUsedPct = Number.isFinite(system?.memUsedPct) ? system.memUsedPct : null;
  const shouldReplace = !prevPeak
    || !Number.isFinite(prevPeak.memMb)
    || memMb > prevPeak.memMb
    || (memMb === prevPeak.memMb && (sysMemUsedPct ?? -1) > (prevPeak.sysMemUsedPct ?? -1));
  if (!shouldReplace) return prevPeak;
  const topMem = topPartBy(parts, 'memMb');
  return {
    at,
    memMb,
    sysMemUsedPct,
    topKey: topMem ? topMem.key : null,
    topLabel: topMem ? topMem.label : null,
  };
}

function pickWorsePoint(a, b) {
  if (!a) return b;
  if (!b) return a;
  const rankA = LEVEL_RANK[a.level] ?? 0;
  const rankB = LEVEL_RANK[b.level] ?? 0;
  if (rankB > rankA) return b;
  if (rankB < rankA) return a;
  const memA = Number.isFinite(a.memMb) ? a.memMb : -1;
  const memB = Number.isFinite(b.memMb) ? b.memMb : -1;
  return memB >= memA ? b : a;
}

// 超出上限时把相邻两点两两合并（降分辨率），保留开场、峰值与结尾，不丢开场的点。
function compressPointsPairwise(points, maxPoints = THRESHOLDS.DOWNSAMPLE_MAX_POINTS) {
  let list = Array.isArray(points) ? points.slice() : [];
  while (list.length > maxPoints) {
    const next = [];
    for (let i = 0; i < list.length; i += 2) {
      next.push(i + 1 < list.length ? pickWorsePoint(list[i], list[i + 1]) : list[i]);
    }
    list = next;
  }
  return list;
}

// 每分钟一个点的降采样（上限 240 个点）：同一时间桶内保留等级最重、其次内存最高的点；
// 超过 240 个点时按 2 倍时间桶合并相邻两点（降分辨率），保留开场到结尾全段，不丢开场的点。
function appendDownsampledPoint(points, sample, startedAt) {
  const list = Array.isArray(points) ? points.slice() : [];
  if (!sample || !Number.isFinite(sample.at)) return list;
  const firstAt = list.length && Number.isFinite(list[0]?.at) ? list[0].at : sample.at;
  const base = Number.isFinite(startedAt) && startedAt <= Math.min(firstAt, sample.at)
    ? startedAt
    : Math.min(firstAt, sample.at);

  let bucketMs = THRESHOLDS.DOWNSAMPLE_INTERVAL_MS;
  const span = Math.max(0, sample.at - base);
  while (Math.floor(span / bucketMs) >= THRESHOLDS.DOWNSAMPLE_MAX_POINTS) {
    bucketMs *= 2;
  }
  const bucketOf = ts => Math.max(0, Math.floor((ts - base) / bucketMs));

  const topMem = topPartBy(sample.parts, 'memMb');
  const nextPoint = {
    at: sample.at,
    level: sample.level || 'ok',
    memMb: Number.isFinite(sample.meeting?.memMb) ? sample.meeting.memMb : null,
    cpuCores: Number.isFinite(sample.meeting?.cpuCores) ? sample.meeting.cpuCores : null,
    sysMemUsedPct: Number.isFinite(sample.system?.memUsedPct) ? sample.system.memUsedPct : null,
    sysCpuPct: Number.isFinite(sample.system?.cpuPct) ? sample.system.cpuPct : null,
    topKey: topMem ? topMem.key : null,
  };

  if (bucketMs === THRESHOLDS.DOWNSAMPLE_INTERVAL_MS) {
    const nextBucket = bucketOf(nextPoint.at);
    const last = list[list.length - 1];
    if (last && bucketOf(last.at) === nextBucket) {
      list[list.length - 1] = pickWorsePoint(last, nextPoint);
      return list;
    }
    list.push(nextPoint);
    return list.length > THRESHOLDS.DOWNSAMPLE_MAX_POINTS
      ? compressPointsPairwise(list, THRESHOLDS.DOWNSAMPLE_MAX_POINTS)
      : list;
  }

  // 长会议（> 240 分钟）：按加倍后的时间桶把既有历史与新点合并降分辨率。
  const byBucket = new Map();
  for (const pt of [...list, nextPoint]) {
    if (!pt || !Number.isFinite(pt.at)) continue;
    const b = bucketOf(pt.at);
    const existing = byBucket.get(b);
    byBucket.set(b, existing ? pickWorsePoint(existing, pt) : pt);
  }
  const merged = [...byBucket.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(entry => entry[1]);
  return merged.length > THRESHOLDS.DOWNSAMPLE_MAX_POINTS
    ? compressPointsPairwise(merged, THRESHOLDS.DOWNSAMPLE_MAX_POINTS)
    : merged;
}

// 持久化白名单清洗：保证写入 meeting.json 的 health 绝不出现 pid、命令行等敏感字段。
function sanitizeHealthRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const p = record.peak && typeof record.peak === 'object' ? record.peak : null;
  const peak = p && Number.isFinite(p.memMb) ? {
    at: Number.isFinite(p.at) ? p.at : null,
    memMb: round1(p.memMb),
    sysMemUsedPct: Number.isFinite(p.sysMemUsedPct) ? clampPct(p.sysMemUsedPct) : null,
    topKey: typeof p.topKey === 'string' ? p.topKey : null,
    topLabel: typeof p.topLabel === 'string' ? p.topLabel : null,
  } : null;
  const rawPoints = Array.isArray(record.points) ? record.points : [];
  const cleanPoints = rawPoints.map(pt => ({
    at: Number.isFinite(pt?.at) ? pt.at : null,
    level: pt?.level === 'bad' || pt?.level === 'warn' ? pt.level : 'ok',
    memMb: Number.isFinite(pt?.memMb) ? round1(pt.memMb) : null,
    cpuCores: Number.isFinite(pt?.cpuCores) ? round2(pt.cpuCores) : null,
    sysMemUsedPct: Number.isFinite(pt?.sysMemUsedPct) ? clampPct(pt.sysMemUsedPct) : null,
    sysCpuPct: Number.isFinite(pt?.sysCpuPct) ? clampPct(pt.sysCpuPct) : null,
    topKey: typeof pt?.topKey === 'string' ? pt.topKey : null,
  })).filter(pt => pt.at != null);
  const points = cleanPoints.length > THRESHOLDS.DOWNSAMPLE_MAX_POINTS
    ? compressPointsPairwise(cleanPoints, THRESHOLDS.DOWNSAMPLE_MAX_POINTS)
    : cleanPoints;
  const summary = typeof record.summary === 'string' ? record.summary : formatPeakSummary(peak);
  return { peak, summary, points };
}

// 统一封装进程盒 broker 请求：带超时上限，严格区分「进程盒未开」「临时不可读」与「正常回包」。
async function brokerRequest(jobQos, cmd, fields, timeoutMs = THRESHOLDS.EXTERNAL_TIMEOUT_MS) {
  if (!jobQos || typeof jobQos.enabled !== 'function' || !jobQos.enabled()) {
    return { ok: false, state: 'disabled', code: 'job-box-disabled' };
  }
  let st = null;
  try { st = typeof jobQos.stats === 'function' ? jobQos.stats() : null; } catch { st = null; }
  if (st?.shuttingDown) return { ok: false, state: 'unavailable', code: 'shutting-down' };
  if (st?.breakerOpen) return { ok: false, state: 'unavailable', code: 'broker-unavailable' };
  if (typeof jobQos.request !== 'function') return { ok: false, state: 'unavailable', code: 'no-request' };

  let timer = null;
  try {
    const reqPromise = Promise.resolve()
      .then(() => jobQos.request(cmd, fields))
      .catch(() => ({ ok: false, code: 'exception' }));
    const res = await (timeoutMs > 0
      ? Promise.race([
          reqPromise,
          new Promise(resolve => {
            timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), timeoutMs);
            timer.unref?.();
          }),
        ])
      : reqPromise);
    if (res && res.ok) return { ok: true, state: 'ok', res };
    return { ok: false, state: 'unavailable', code: res?.code || 'broker-error' };
  } catch {
    return { ok: false, state: 'unavailable', code: 'exception' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 进程还在不在（不起新进程）：signal 0 只做存在性检查。ESRCH=确实不在；EPERM=在但没权限；其他情况按「说不准」。
// 打不开进程句柄可能是权限不够，不能据此就写「已退出」。
function pidAlive(pid) {
  if (!(Number(pid) > 0)) return null;
  try { process.kill(Number(pid), 0); return true; } catch (e) {
    if (e && e.code === 'ESRCH') return false;
    if (e && e.code === 'EPERM') return true;
    return null;
  }
}

async function sampleJobBox(jobQos, jobKey, excludePids, timeoutMs, alive = pidAlive) {
  if (!jobQos || typeof jobQos.enabled !== 'function' || !jobQos.enabled()) {
    return { state: 'disabled', code: 'job-box-disabled' };
  }
  let entry = null;
  try { entry = typeof jobQos.get === 'function' ? jobQos.get(jobKey) : null; } catch { entry = null; }
  if (!entry) return { state: 'missing', code: 'unknown-key' };
  if (entry.state !== 'active' || !(entry.handle > 0)) {
    return { state: 'unavailable', code: `job-${entry.state || 'pending'}` };
  }

  const [insp, cpu] = await Promise.all([
    brokerRequest(jobQos, 'inspect', { jobHandle: entry.handle }, timeoutMs),
    brokerRequest(jobQos, 'cpu', { jobHandle: entry.handle }, timeoutMs),
  ]);
  if (!insp.ok) {
    if (insp.code === 'duplicate-handle') {
      let again = null;
      try { again = jobQos.get?.(jobKey) || null; } catch { again = null; }
      if (!again) return { state: 'exited', code: 'job-closed' };
    }
    return { state: insp.state, code: insp.code };
  }

  const rows = Array.isArray(insp.res.processes) ? insp.res.processes : [];
  const openRows = rows.filter(p => p && p.open === true && !excludePids.has(Number(p.pid)));
  if (openRows.length === 0) {
    // 盒里列得出进程但一个都打不开：有还活着的就是没权限读，按「暂时读不到」处理。
    const blocked = rows.some(p => p && p.open !== true && Number(p.pid) > 0 && !excludePids.has(Number(p.pid)) && alive(Number(p.pid)) !== false);
    if (blocked) return { state: 'unavailable', code: 'no-access' };
    return { state: 'exited', code: 'no-open-process' };
  }

  let wsTotal = 0;
  let memKnown = false;
  let minStartMs = Number(entry.startMs) > 0 ? Number(entry.startMs) : 0;
  const pids = new Set();
  for (const p of openRows) {
    const pid = Number(p.pid);
    if (pid > 0) pids.add(pid);
    const ws = finiteOrNull(p.workingSet);
    const priv = finiteOrNull(p.privateBytes);
    const bytes = ws != null ? ws : priv;
    if (bytes != null && bytes >= 0) { wsTotal += bytes; memKnown = true; }
    const born = finiteOrNull(p.startMs);
    if (born != null && born > 0 && (!minStartMs || born < minStartMs)) minStartMs = born;
  }

  const rawCpuMs = cpu.ok ? finiteOrNull(cpu.res.cpuMs) : null;
  const cpuMs = rawCpuMs != null && rawCpuMs >= 0 ? rawCpuMs : null;
  if (!memKnown && cpuMs == null) {
    return { state: 'unavailable', code: 'empty-metrics' };
  }
  return {
    state: 'ok',
    source: 'job',
    memMb: memKnown ? wsTotal / MB : null,
    cpuMs,
    startMs: minStartMs,
    pids,
    cpuFailed: !cpu.ok || cpuMs == null,
  };
}

async function sampleSinglePid(jobQos, pid, excludePids, timeoutMs, alive = pidAlive) {
  if (excludePids && excludePids.has(pid)) return { state: 'excluded' };
  const desc = await brokerRequest(jobQos, 'describe', { pid }, timeoutMs);
  if (!desc.ok) return { state: desc.state, code: desc.code };
  const p = desc.res.process;
  if (!p || typeof p !== 'object') return { state: 'unavailable', code: 'bad-response' };
  if (p.open === false) {
    return alive(pid) === false ? { state: 'exited', code: 'process-exited' } : { state: 'unavailable', code: 'no-access' };
  }
  const ws = finiteOrNull(p.workingSet);
  const priv = finiteOrNull(p.privateBytes);
  const bytes = ws != null ? ws : priv;
  const rawCpu = finiteOrNull(p.cpuMs);
  const cpuMs = rawCpu != null && rawCpu >= 0 ? rawCpu : null;
  const startMs = finiteOrNull(p.startMs) || 0;
  if (bytes == null && cpuMs == null) return { state: 'unavailable', code: 'empty-metrics' };
  return {
    state: 'ok',
    source: 'pid',
    memMb: bytes != null && bytes >= 0 ? bytes / MB : null,
    cpuMs,
    startMs,
    pids: new Set([pid]),
  };
}

class MeetingHealth {
  constructor(companion, deps = {}) {
    this.companion = companion;
    this.deps = deps;
    this.osApi = deps.os || os;
    this.platform = deps.platform || process.platform;
    this.now = deps.now || companion?.now || (() => Date.now());
    this.intervalMs = Number(deps.healthIntervalMs) > 0 ? Number(deps.healthIntervalMs) : THRESHOLDS.SAMPLE_INTERVAL_MS;
    this.externalTimeoutMs = Number(deps.healthExternalTimeoutMs) > 0 ? Number(deps.healthExternalTimeoutMs) : THRESHOLDS.EXTERNAL_TIMEOUT_MS;
    // 不当方法调用：渲染端（e2e 夹具）的 window.setInterval 以别的 this 调会抛 Illegal invocation
    const setIv = deps.setInterval || setInterval, clearIv = deps.clearInterval || clearInterval;
    this.setIntervalFn = (fn, ms) => setIv(fn, ms);
    this.pidAlive = deps.pidAlive || pidAlive;
    this.clearIntervalFn = timer => clearIv(timer);
    this.getAppMetrics = typeof deps.getAppMetrics === 'function' ? deps.getAppMetrics : null;
    this.inspectSessionProcess = typeof deps.inspectSessionProcess === 'function' ? deps.inspectSessionProcess : null;
    this.getJobQos = typeof deps.getJobQos === 'function'
      ? deps.getJobQos
      : (deps.jobQos !== undefined ? () => deps.jobQos : () => getWin32JobQos());

    this.active = null;
    this.timer = null;
    this.runSeq = 0;
    this.inFlight = false;
  }

  resolveCpuUtility() {
    if (this.deps.cpuUtility !== undefined) return this.deps.cpuUtility;
    if (typeof this.deps.getCpuUtility === 'function') {
      try { return this.deps.getCpuUtility() || null; } catch { return null; }
    }
    return null;
  }

  readAppMetricsSafe() {
    if (!this.getAppMetrics) return null;
    try { return this.getAppMetrics(); } catch { return null; }
  }

  disposeSamplers() {
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    untrackActiveInstance(this);
  }

  // 开录瞬间对已在运行的共享 serve 抓一份物理内存与累计 CPU 基线，供后续按「开录后增长」计差值。
  async capturePreRecordingServeBaselines(active) {
    let jobQos = null;
    try { jobQos = this.getJobQos ? this.getJobQos() : null; } catch { jobQos = null; }
    if (!jobQos || typeof jobQos.enabled !== 'function' || !jobQos.enabled()) return;
    let entries = [];
    try { entries = typeof jobQos.list === 'function' ? jobQos.list() : []; } catch { entries = []; }
    const serves = (Array.isArray(entries) ? entries : []).filter(
      e => e && e.state === 'active' && e.handle > 0 && (e.layer === 'serve' || String(e.key || '').startsWith('serve:'))
    );
    if (!serves.length) return;
    const excludeHub = new Set([process.pid, ...(active.baseline?.lastSummary?.allPids || [])]);
    await Promise.all(serves.map(async entry => {
      try {
        const res = await sampleJobBox(jobQos, entry.key, excludeHub, this.externalTimeoutMs, this.pidAlive);
        if (this.active !== active || res.state !== 'ok') return;
        const at = this.now();
        const snap = { memMb: res.memMb, cpuMs: res.cpuMs, at, startMs: res.startMs || entry.startMs || 0 };
        active.serveBaselines.set(entry.key, snap);
        if (Number(entry.pid) > 0) active.serveBaselines.set(`pid:${entry.pid}`, snap);
        if (res.cpuMs != null) active.prevJobCpu.set(entry.key, { cpuMs: res.cpuMs, at });
      } catch { /* 基线抓不到时首拍自动补抓，不影响开录 */ }
    }));
  }

  start(id, existingHealth = null) {
    if (!id) return;
    if (this.active && this.active.id === id) return;
    if (this.active && this.active.id !== id) this.stop();

    const at = this.now();
    const runId = ++this.runSeq;
    const startMetrics = this.readAppMetricsSafe();
    const baseline = computeBaseline(null, startMetrics, at);

    const prevHealth = sanitizeHealthRecord(existingHealth);
    const targets = this.companion?.healthTargets?.(id) || null;
    const startedAt = Number.isFinite(targets?.startedAt) ? targets.startedAt : at;

    const cpuUtil = this.resolveCpuUtility();
    try { cpuUtil?.read?.(this.intervalMs); } catch {}

    const active = {
      id,
      runId,
      startedAt,
      monitoredSince: at,
      baseline,
      prevAppSummary: baseline.lastSummary,
      prevAppAt: at,
      prevCpuTotals: readCpuTotals(this.osApi),
      prevSampleAt: at,
      prevJobCpu: new Map(),
      prevProcCpu: new Map(),
      prevExtAt: at,
      serveBaselines: new Map(),
      baselineReady: null,
      highCpuDurationMs: 0,
      peak: prevHealth?.peak || null,
      points: prevHealth?.points || [],
      lastSavedMinute: -1,
      latest: null,
      sampleCount: 0,
    };
    this.active = active;
    active.baselineReady = this.capturePreRecordingServeBaselines(active);

    const jobQos = this.getJobQos ? this.getJobQos() : null;
    const jobBoxEnabled = !!(jobQos && typeof jobQos.enabled === 'function' && jobQos.enabled());

    // 开录瞬间给一份零外部请求的初始快照，保证页面刚进录制即可读到有效结构。
    const initial = this.buildPayload({
      at,
      system: this.readSystem(at, true),
      hubDeltas: computeHubPartDeltas(baseline.lastSummary, baseline, null, 0, at),
      asrPart: {
        memMb: null,
        cpuCores: null,
        note: !targets?.asrPid ? '未运行' : (jobBoxEnabled ? '待采样' : NOTE_JOB_BOX_DISABLED),
      },
      companionPart: {
        memMb: null,
        cpuCores: null,
        note: targets?.agentVia === 'interface' ? '接口模式（无伴侣进程）' : (jobBoxEnabled ? '待采样' : NOTE_JOB_BOX_DISABLED),
      },
      recordPoint: false,
      advanceStreak: false,
    });
    active.latest = initial;

    trackActiveInstance(this);
    this.timer = this.setIntervalFn(() => { const runId = this.active?.runId; this.sampleNow().catch(() => this.markUnreadable(runId)); }, this.intervalMs);
    this.timer.unref?.();
  }

  readSystem(at, isInitial = false) {
    const mem = readPhysicalMemory(this.osApi);
    const memTotalGb = mem.totalBytes != null ? round1(mem.totalBytes / GB) : null;
    const memUsedPct = mem.usagePct;
    const memFreeGb = mem.totalBytes != null && mem.usage != null
      ? round1((mem.totalBytes * (1 - mem.usage)) / GB)
      : null;
    const memFreePct = mem.usage != null ? (1 - mem.usage) * 100 : null;

    let cpuPct = null;
    if (!isInitial && this.active) {
      const currTotals = readCpuTotals(this.osApi);
      const prevTotals = this.active.prevCpuTotals;
      if (prevTotals && currTotals) {
        const totalDelta = currTotals.total - prevTotals.total;
        const idleDelta = currTotals.idle - prevTotals.idle;
        if (totalDelta > 0) cpuPct = clampPct((1 - Math.max(0, idleDelta) / totalDelta) * 100);
      }
      if (currTotals) this.active.prevCpuTotals = currTotals;

      const cpuUtil = this.resolveCpuUtility();
      const windowMs = Math.max(1_500, Math.min(this.intervalMs, at - (this.active.prevSampleAt || at) || this.intervalMs));
      let utility = null;
      try { utility = cpuUtil ? cpuUtil.read(windowMs) : null; } catch { utility = null; }
      if (utility && Number.isFinite(utility.pct)) cpuPct = clampPct(utility.pct);
    }

    return {
      system: { memTotalGb, memUsedPct, memFreeGb, cpuPct },
      memFreePct,
    };
  }

  resolveCompanionSpecs(targets) {
    const sids = Array.isArray(targets?.sessionIds) ? targets.sessionIds : [];
    const sharedServes = new Map();
    const dedicatedJobs = new Map();
    const standalonePids = new Set();
    let independentSessions = 0;
    let remoteSessions = 0;
    let liveSessions = 0;

    for (const sid of sids) {
      let info = null;
      try { info = this.inspectSessionProcess ? this.inspectSessionProcess(sid) : null; } catch { info = null; }
      if (!info) continue;
      liveSessions += 1;
      if (info.mode === 'remote') {
        remoteSessions += 1;
        if (Number(info.terminalPid) > 0) standalonePids.add(Number(info.terminalPid));
        continue;
      }
      const pid = Number(info.pid) > 0 ? Number(info.pid) : null;
      const jobKey = typeof info.jobKey === 'string' ? info.jobKey.trim() : '';
      const isSharedServe = info.shared === true || (info.mode === 'serve' && info.shared !== false);
      if (isSharedServe) {
        const key = info.serveKey || jobKey || (pid ? `pid:${pid}` : `serve:${sid}`);
        const entry = sharedServes.get(key) || {
          serveKey: key,
          jobKey: '',
          pid: null,
          startedAt: Number(info.startedAt) || 0,
          sessionCount: 0,
        };
        if (!entry.jobKey && jobKey) entry.jobKey = jobKey;
        if (!entry.pid && pid) entry.pid = pid;
        if (!entry.startedAt && Number(info.startedAt) > 0) entry.startedAt = Number(info.startedAt);
        entry.sessionCount += 1;
        sharedServes.set(key, entry);
        if (Number(info.terminalPid) > 0) standalonePids.add(Number(info.terminalPid));
      } else {
        if (jobKey) {
          const entry = dedicatedJobs.get(jobKey) || { jobKey, pid: null, sessionCount: 0 };
          if (!entry.pid && pid) entry.pid = pid;
          entry.sessionCount += 1;
          dedicatedJobs.set(jobKey, entry);
          independentSessions += 1;
        } else if (pid) {
          standalonePids.add(pid);
          independentSessions += 1;
        }
      }
    }

    const sharedList = [...sharedServes.values()];
    const dedicatedList = [...dedicatedJobs.values()];
    const sharedSessions = sharedList.reduce((sum, g) => sum + g.sessionCount, 0);
    const hasLocalTargets = sharedList.some(g => g.jobKey || g.pid)
      || dedicatedList.length > 0
      || standalonePids.size > 0;

    return {
      sharedServes: sharedList,
      dedicatedJobs: dedicatedList,
      standalonePids: [...standalonePids],
      sharedSessions,
      independentSessions,
      remoteSessions,
      liveSessions,
      configuredSessions: sids.length,
      hasLocalTargets,
    };
  }

  computeDeltaCores(map, key, cpuMs, startMs, at, prevExtAt, allowNewBorn) {
    if (cpuMs == null || cpuMs < 0) return null;
    const prev = map.get(key);
    let cores = null;
    if (prev && at > prev.at) {
      cores = Math.max(0, cpuMs - prev.cpuMs) / (at - prev.at);
    } else if (allowNewBorn && startMs > 0 && prevExtAt > 0 && startMs >= prevExtAt && at > prevExtAt) {
      cores = Math.max(0, cpuMs) / (at - prevExtAt);
    }
    map.set(key, { cpuMs, at });
    return cores;
  }

  buildPayload({ at, system: sysWrap, hubDeltas, asrPart, companionPart, recordPoint = true, advanceStreak = true }) {
    const active = this.active;
    const system = sysWrap.system;
    const memFreePct = sysWrap.memFreePct;

    const parts = PART_SPECS.map(spec => {
      const src = spec.key === 'asr' ? asrPart
        : spec.key === 'companion' ? companionPart
        : hubDeltas[spec.key];
      return {
        key: spec.key,
        label: typeof src?.label === 'string' && src.label ? src.label : spec.label,
        memMb: Number.isFinite(src?.memMb) ? round1(src.memMb) : null,
        cpuCores: Number.isFinite(src?.cpuCores) ? round2(src.cpuCores) : null,
        note: typeof src?.note === 'string' ? src.note : '',
      };
    });

    const memValues = parts.map(p => p.memMb).filter(Number.isFinite);
    const cpuValues = parts.map(p => p.cpuCores).filter(Number.isFinite);
    const meeting = {
      memMb: memValues.length ? round1(memValues.reduce((a, b) => a + b, 0)) : null,
      cpuCores: cpuValues.length ? round2(cpuValues.reduce((a, b) => a + b, 0)) : null,
    };

    if (advanceStreak && active) {
      const dtMs = active.prevSampleAt > 0 && at > active.prevSampleAt ? at - active.prevSampleAt : this.intervalMs;
      if (Number.isFinite(system.cpuPct) && system.cpuPct > THRESHOLDS.CPU_HIGH_WARN_PCT) {
        active.highCpuDurationMs += dtMs;
      } else {
        active.highCpuDurationMs = 0;
      }
      active.prevSampleAt = at;
    }

    const { level, reason } = evaluateHealthLevel({
      system,
      memFreePct,
      parts,
      meeting,
      highCpuDurationMs: active ? active.highCpuDurationMs : 0,
    });

    if (active && recordPoint) {
      active.peak = updatePeak(active.peak, { at, meeting, system, parts });
      active.points = appendDownsampledPoint(active.points, { at, level, meeting, system, parts }, active.startedAt);
    }

    const peak = active?.peak || null;
    const summary = formatPeakSummary(peak);

    return { ok: true, at, level, reason, system, meeting, parts, peak, summary };
  }

  async sampleAsr(asrPid, jobQos, jobBoxEnabled, excludeHub, active) {
    if (!asrPid) return { part: { memMb: null, cpuCores: null, note: '未运行' }, pids: new Set() };
    if (!jobBoxEnabled) return { part: { memMb: null, cpuCores: null, note: NOTE_JOB_BOX_DISABLED }, pids: new Set() };

    const res = await sampleSinglePid(jobQos, asrPid, excludeHub, this.externalTimeoutMs, this.pidAlive);
    const at = this.now();
    if (res.state === 'disabled') return { part: { memMb: null, cpuCores: null, note: NOTE_JOB_BOX_DISABLED }, pids: new Set() };
    if (res.state === 'exited') return { part: { memMb: null, cpuCores: null, note: NOTE_EXITED }, pids: new Set() };
    if (res.state !== 'ok') return { part: { memMb: null, cpuCores: null, note: NOTE_TEMP_UNREADABLE }, pids: new Set() };

    const key = `${asrPid}:${res.startMs || 0}`;
    const cores = this.computeDeltaCores(active.prevProcCpu, key, res.cpuMs, res.startMs, at, active.prevExtAt, true);
    return {
      part: { memMb: res.memMb, cpuCores: cores, note: '' },
      pids: res.pids || new Set([asrPid]),
    };
  }

  async sampleCompanion(targets, compSpec, jobQos, jobBoxEnabled, excludePids, active) {
    const label = compSpec.sharedSessions > 0
      ? `共享后台进程（含本场 ${compSpec.sharedSessions} 个会话）`
      : '会议伴侣';

    if (!compSpec.hasLocalTargets) {
      const note = targets.agentVia === 'interface' ? '接口模式（无伴侣进程）'
        : compSpec.remoteSessions > 0 ? '远端会话（无本机进程）'
        : compSpec.configuredSessions > 0 ? NOTE_EXITED : '未启动';
      return { label, memMb: null, cpuCores: null, note };
    }
    if (!jobBoxEnabled) {
      return { label, memMb: null, cpuCores: null, note: NOTE_JOB_BOX_DISABLED };
    }

    const queriedHandles = new Set();
    const seenPids = new Set(excludePids);
    let memSum = 0;
    let memKnown = false;
    let cpuSum = 0;
    let cpuKnown = false;
    let anyOk = false;
    let anyUnavailable = false;
    let anyDisabled = false;
    let anyExited = false;
    let hasPreExistingServe = false;
    let hasNewServe = false;

    const queryTarget = async (jobKey, pid) => {
      if (jobKey) {
        let entry = null;
        try { entry = jobQos.get?.(jobKey) || null; } catch { entry = null; }
        if (entry && entry.state === 'active' && entry.handle > 0) {
          if (queriedHandles.has(entry.handle)) return { state: 'duplicate' };
          queriedHandles.add(entry.handle);
          return sampleJobBox(jobQos, jobKey, seenPids, this.externalTimeoutMs, this.pidAlive);
        }
        if (entry && entry.state !== 'active') {
          return { state: 'unavailable', code: `job-${entry.state}` };
        }
        // jobKey 不在登记表里：若有 pid 且仍存活则按单进程查；若连 pid 都没有则已退出。
        if (!pid) return { state: 'exited', code: 'unknown-key' };
      }
      if (pid > 0) return sampleSinglePid(jobQos, pid, seenPids, this.externalTimeoutMs, this.pidAlive);
      return { state: 'exited', code: 'no-pid' };
    };

    // 1) 共享 serve：按「开录前已存在只计增长，开录后才起整份计入」统计。
    for (const g of compSpec.sharedServes) {
      const res = await queryTarget(g.jobKey, g.pid);
      if (res.state === 'duplicate') continue;
      if (res.state === 'disabled') { anyDisabled = true; continue; }
      if (res.state === 'unavailable') { anyUnavailable = true; continue; }
      if (res.state === 'exited' || res.state === 'missing') { anyExited = true; continue; }
      if (res.state !== 'ok') continue;

      const at = this.now();
      anyOk = true;
      for (const p of res.pids || []) seenPids.add(p);

      const serveId = g.jobKey || (g.pid ? `pid:${g.pid}` : g.serveKey);
      let base = active.serveBaselines.get(serveId) || (g.pid ? active.serveBaselines.get(`pid:${g.pid}`) : null);
      const entryStart = g.jobKey ? (Number(jobQos.get?.(g.jobKey)?.startMs) || 0) : 0;
      const startMs = res.startMs || entryStart || g.startedAt || 0;
      const preExisting = Boolean(base) || (startMs > 0 && startMs < active.startedAt);

      let effMem = null;
      if (preExisting) {
        hasPreExistingServe = true;
        if (!base) {
          base = { memMb: res.memMb, cpuMs: res.cpuMs, at, startMs };
          active.serveBaselines.set(serveId, base);
          if (g.pid) active.serveBaselines.set(`pid:${g.pid}`, base);
        }
        if (res.memMb != null && base.memMb != null) {
          effMem = Math.max(0, res.memMb - base.memMb);
        }
      } else {
        hasNewServe = true;
        effMem = res.memMb;
      }
      if (effMem != null) { memSum += effMem; memKnown = true; }

      const usedJob = res.source === 'job';
      const cores = this.computeDeltaCores(
        usedJob ? active.prevJobCpu : active.prevProcCpu,
        usedJob ? serveId : `${g.pid}:${startMs}`,
        res.cpuMs,
        startMs,
        at,
        active.prevExtAt,
        !preExisting
      );
      if (cores != null) { cpuSum += cores; cpuKnown = true; }
    }

    // 2) 独立伴侣盒子（CodeAgent PTY 盒 / 成员专用 serve 盒）：整份计入。
    for (const d of compSpec.dedicatedJobs) {
      const res = await queryTarget(d.jobKey, d.pid);
      if (res.state === 'duplicate') continue;
      if (res.state === 'disabled') { anyDisabled = true; continue; }
      if (res.state === 'unavailable') { anyUnavailable = true; continue; }
      if (res.state === 'exited' || res.state === 'missing') { anyExited = true; continue; }
      if (res.state !== 'ok') continue;

      const at = this.now();
      anyOk = true;
      for (const p of res.pids || []) seenPids.add(p);
      if (res.memMb != null) { memSum += res.memMb; memKnown = true; }
      const usedJob = res.source === 'job';
      const cores = this.computeDeltaCores(
        usedJob ? active.prevJobCpu : active.prevProcCpu,
        usedJob ? d.jobKey : `${d.pid}:${res.startMs || 0}`,
        res.cpuMs,
        res.startMs,
        at,
        active.prevExtAt,
        true
      );
      if (cores != null) { cpuSum += cores; cpuKnown = true; }
    }

    // 3) 无盒子的独立进程（如未进盒的终端会话或 serve 附带 TUI 终端）：按单进程 describe 查，跳过已在盒内统计过的 PID。
    for (const pid of compSpec.standalonePids) {
      if (seenPids.has(pid)) continue;
      const res = await sampleSinglePid(jobQos, pid, seenPids, this.externalTimeoutMs, this.pidAlive);
      if (res.state === 'excluded') continue;
      if (res.state === 'disabled') { anyDisabled = true; continue; }
      if (res.state === 'unavailable') { anyUnavailable = true; continue; }
      if (res.state === 'exited') { anyExited = true; continue; }
      if (res.state !== 'ok') continue;

      const at = this.now();
      anyOk = true;
      for (const p of res.pids || []) seenPids.add(p);
      if (res.memMb != null) { memSum += res.memMb; memKnown = true; }
      const cores = this.computeDeltaCores(active.prevProcCpu, `${pid}:${res.startMs || 0}`, res.cpuMs, res.startMs, at, active.prevExtAt, true);
      if (cores != null) { cpuSum += cores; cpuKnown = true; }
    }

    if (anyDisabled && !anyOk) {
      return { label, memMb: null, cpuCores: null, note: NOTE_JOB_BOX_DISABLED };
    }
    if (anyUnavailable) {
      // 只要有伴侣目标因超时/熔断/出错拿不到，这一拍一律不造数、不计合计与峰值。
      return { label, memMb: null, cpuCores: null, note: NOTE_TEMP_UNREADABLE };
    }
    if (!anyOk) {
      return { label, memMb: null, cpuCores: null, note: anyExited ? NOTE_EXITED : NOTE_TEMP_UNREADABLE };
    }

    const notes = [];
    if (compSpec.sharedSessions > 0) {
      if (hasPreExistingServe && hasNewServe) notes.push('含开录前增量与新启进程');
      else if (hasPreExistingServe) notes.push('按开录后增长计');
      else if (hasNewServe) notes.push('开录后启动，整份计入');
      if (compSpec.independentSessions > 0) notes.push(`另有 ${compSpec.independentSessions} 个独立会话`);
    } else if (compSpec.independentSessions > 1) {
      notes.push(`${compSpec.independentSessions} 个独立会话`);
    }

    return {
      label,
      memMb: memKnown ? memSum : null,
      cpuCores: cpuKnown ? cpuSum : null,
      note: notes.join('；'),
    };
  }

  async sampleNow() {
    if (!this.active || this.inFlight) return this.active?.latest || null;
    const active = this.active;
    const runId = active.runId;
    const id = active.id;

    // 确认会议仍处于录制中或暂停中；若已结束/不存在则立即停采。
    const targets = this.companion?.healthTargets?.(id);
    if (!targets || !['recording', 'paused'].includes(targets.state)) {
      this.stop();
      return null;
    }

    this.inFlight = true;
    try {
      if (active.baselineReady) {
        try { await active.baselineReady; } catch {}
      }
      if (!this.active || this.active.runId !== runId) return null;

      const appSummary = summarizeAppMetrics(this.readAppMetricsSafe());
      const asrPid = Number(targets.asrPid) > 0 ? Number(targets.asrPid) : null;
      const compSpec = this.resolveCompanionSpecs(targets);
      const jobQos = this.getJobQos ? this.getJobQos() : null;
      const jobBoxEnabled = !!(jobQos && typeof jobQos.enabled === 'function' && jobQos.enabled());

      const excludeHub = new Set([process.pid, ...(appSummary?.allPids || [])]);
      const excludeForCompanion = new Set([...excludeHub, ...(asrPid ? [asrPid] : [])]);
      const [asrRes, companionPart] = await Promise.all([
        this.sampleAsr(asrPid, jobQos, jobBoxEnabled, excludeHub, active),
        this.sampleCompanion(targets, compSpec, jobQos, jobBoxEnabled, excludeForCompanion, active),
      ]);
      if (!this.active || this.active.runId !== runId) return null;

      const at = this.now();
      const sysWrap = this.readSystem(at, false);
      const hubDeltas = computeHubPartDeltas(appSummary, active.baseline, active.prevAppSummary, active.prevAppAt, at);
      if (appSummary) {
        active.prevAppSummary = appSummary;
        active.prevAppAt = at;
      }
      active.prevExtAt = at;

      const payload = this.buildPayload({
        at,
        system: sysWrap,
        hubDeltas,
        asrPart: asrRes.part,
        companionPart,
        recordPoint: true,
        advanceStreak: true,
      });
      active.latest = payload;
      active.sampleCount += 1;


      // 每分钟顺带把降采样和峰值同步到内存正本（合并落盘，不额外刷盘），防断电丢失历史。
      const minuteBucket = Math.max(0, Math.floor((at - active.startedAt) / THRESHOLDS.DOWNSAMPLE_INTERVAL_MS));
      if (minuteBucket !== active.lastSavedMinute) {
        active.lastSavedMinute = minuteBucket;
        this.companion?.saveHealth?.(id, this.buildRecord());
      }

      return payload;
    } finally {
      this.inFlight = false;
    }
  }

  // 某一拍采样整体出错：本拍外部各部分（伴侣、转写）按「暂时读不到」显示，合计与等级按剩下读得到的重算（不计入峰值），下一拍照常重试。
  markUnreadable(runId) {
    const active = this.active, latest = active?.latest;
    if (!active || active.runId !== runId || !latest || !Array.isArray(latest.parts)) return;
    const parts = latest.parts.map(p => (p && (p.key === 'asr' || p.key === 'companion')) ? { ...p, memMb: null, cpuCores: null, note: NOTE_TEMP_UNREADABLE } : p);
    const total = (key, round) => { const v = parts.map(p => p?.[key]).filter(Number.isFinite); return v.length ? round(v.reduce((a, b) => a + b, 0)) : null; };
    const meeting = { memMb: total('memMb', round1), cpuCores: total('cpuCores', round2) };
    const system = latest.system || {};
    const memFreePct = Number.isFinite(system.memUsedPct) ? 100 - system.memUsedPct : null;
    const { level, reason } = evaluateHealthLevel({ system, memFreePct, parts, meeting, highCpuDurationMs: active.highCpuDurationMs });
    active.latest = { ...latest, level, reason, meeting, parts };
  }

  buildRecord() {
    if (!this.active) return null;
    if (!this.active.peak && (!this.active.points || !this.active.points.length)) return null;
    return sanitizeHealthRecord({
      peak: this.active.peak,
      summary: formatPeakSummary(this.active.peak),
      points: this.active.points,
    });
  }

  // 结束 / 中断：立刻停采；如传入会议对象，直接把最终 health 写进该对象待落盘。
  stop(meetingObj = null) {
    const active = this.active;
    if (meetingObj && active && meetingObj.id !== active.id) return;
    const record = active ? this.buildRecord() : null;
    this.active = null;
    this.disposeSamplers();
    if (meetingObj && record) {
      meetingObj.health = record;
    } else if (active && record) {
      this.companion?.saveHealth?.(active.id, record, { flush: true });
    }
  }

  forget(id) {
    if (this.active && this.active.id === id) {
      this.active = null;
      this.disposeSamplers();
    }
  }

  // Hub 退出：把在采会议的体检记录写回正本并停掉定时器（共享的 broker 与 cpuUtility 由各自归属方回收）。
  close() {
    const active = this.active;
    const record = active ? this.buildRecord() : null;
    this.active = null;
    this.disposeSamplers();
    if (active && record) {
      this.companion?.saveHealth?.(active.id, record, { flush: false });
    }
  }

  // IPC company-assistant:meeting-health 返回值。
  snapshot(id) {
    const targetId = id ? String(id) : (this.active?.id || '');
    if (!targetId) return null;
    if (this.active && this.active.id === targetId && this.active.latest) {
      return this.active.latest;
    }
    let m = null;
    try { m = this.companion?.peek?.(targetId) || null; } catch { return null; }
    // 中断后续录：meeting.js「继续录制」时已直接续采；这里兜底页面来问时仍未在采的情况。
    if (!this.active && m && m.state === 'recording' && Array.isArray(m.continuations) && m.continuations.length > 0) {
      this.start(targetId, m.health);
      if (this.active?.latest) return this.active.latest;
    }
    const saved = sanitizeHealthRecord(m?.health);
    if (!saved || (!saved.peak && !saved.points.length)) return null;
    const lastPt = saved.points[saved.points.length - 1] || null;
    return {
      ok: true,
      at: lastPt?.at ?? saved.peak?.at ?? m.endedAt ?? null,
      level: lastPt?.level ?? 'ok',
      reason: saved.summary || '',
      system: null,
      meeting: null,
      parts: [],
      peak: saved.peak,
      summary: saved.summary,
    };
  }
}

module.exports = {
  THRESHOLDS,
  pidAlive,
  PART_SPECS,
  NOTE_JOB_BOX_DISABLED,
  NOTE_TEMP_UNREADABLE,
  NOTE_EXITED,
  MeetingHealth,
  fmtMemMb,
  classifyAppMetricType,
  summarizeAppMetrics,
  computeAppCpuCores,
  computeBaseline,
  computeHubPartDeltas,
  evaluateHealthLevel,
  formatPeakSummary,
  updatePeak,
  pickWorsePoint,
  compressPointsPairwise,
  appendDownsampledPoint,
  sanitizeHealthRecord,
  brokerRequest,
};
