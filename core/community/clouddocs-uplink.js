'use strict';
// 绿区匿名心跳云文档上行调度器（2026-12-01）：
// 本机连不到收件机、但公司内网通畅且内源下发了 pulseCloudDoc 配置时，按低频错峰节奏把匿名心跳写入云文档固定单元格：
//   · 首次不紧贴开机：本次运行启动后 5–45 分钟内随机一刻（按单调时钟算，防系统校时锁死）；
//   · 之后每 2–3 小时（再 ±15 分钟错峰）一次；
//   · 状态只存 { lastSentAt, backoffUntil } 到 community/clouddocs-uplink.json（绝不存令牌、提取码或文档标识）；
//   · 失败静默指数退避：15 分钟起翻倍，最长 6 小时；
//   · 关掉社区统计 / 纯离线 / 收到远程刹车时调 abort()，立即中止在途写入并递增代数。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../atomic-write');
const { cleanPulseCloudDoc } = require('./pulse-envelope');

const FIRST_MIN_MS = 5 * 60 * 1000;
const FIRST_SPAN_MS = 40 * 60 * 1000;
const PERIOD_MIN_MS = 2 * 60 * 60 * 1000;
const PERIOD_SPAN_MS = 60 * 60 * 1000;
const PERIOD_JITTER_MS = 15 * 60 * 1000;
const BACKOFF_MIN_MS = 15 * 60 * 1000;
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
// 2026-12-02（复审 Codex P1-1）：用户主动改名等显式动作允许提前触发覆写，默认最小间隔 35 分钟（大于收件机 30 分钟去重窗）。
const URGENT_MIN_GAP_MS = 35 * 60 * 1000;

function createCloudDocsUplink({
  stateFile = '',
  sendPulse,
  now = Date.now,
  random = Math.random,
  isAllowed = () => true,
  allowedHost = undefined,
  firstDelayMs = 0,
  periodMs = 0,
  urgentMinGapMs = URGENT_MIN_GAP_MS,
  logger = console,
  monotonicNow = undefined,
} = {}) {
  const mono = typeof monotonicNow === 'function'
    ? monotonicNow
    : (now === Date.now ? () => Number(process.hrtime.bigint() / 1000000n) : now);
  const startedMono = mono();
  const firstDelay = firstDelayMs > 0 ? firstDelayMs : FIRST_MIN_MS + random() * FIRST_SPAN_MS;
  const firstAtWall = () => now() + Math.max(0, firstDelay - (mono() - startedMono));
  const pickGap = () => (periodMs > 0 ? periodMs : PERIOD_MIN_MS + random() * PERIOD_SPAN_MS + (random() * 2 - 1) * PERIOD_JITTER_MS);

  let gap = pickGap();
  let fails = 0;
  let inFlight = null;
  let inFlightNick = '';
  let inFlightUrgent = false;
  let pendingUrgent = null;
  let pendingFollow = null;
  let epoch = 0;
  const controllers = new Set();
  let last = { ok: false, at: 0, reason: '还没发过', lastOkAt: 0 };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
      return { lastSentAt: n(raw.lastSentAt), backoffUntil: n(raw.backoffUntil) };
    } catch { return { lastSentAt: 0, backoffUntil: 0 }; }
  }
  function save() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      writeFileAtomic(fs, stateFile, JSON.stringify(state) + '\n');
    } catch { /* 存不下：本次运行内照样按内存节流 */ }
  }
  function repair(t = now()) {
    let changed = false;
    if (state.lastSentAt > t + 60 * 1000) {
      state.lastSentAt = 0;
      changed = true;
      if (last.lastOkAt > t + 60 * 1000) last.lastOkAt = 0;
    }
    if (state.backoffUntil > t + BACKOFF_MAX_MS) {
      state.backoffUntil = t + BACKOFF_MAX_MS;
      changed = true;
    }
    if (changed) save();
  }

  let state = stateFile ? load() : { lastSentAt: 0, backoffUntil: 0 };
  repair();
  if (state.lastSentAt) last.lastOkAt = state.lastSentAt;

  const dueAt = () => {
    const f = firstAtWall();
    return state.lastSentAt ? Math.max(state.lastSentAt + gap, f) : f;
  };
  function backoff(reason) {
    fails += 1;
    const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(10, fails - 1));
    state.backoffUntil = now() + wait;
    save();
    last = { ...last, ok: false, at: now(), reason };
    return wait;
  }

  async function maybeSend(pulse, rawCloudDoc, { urgent = false, bypassMinGap = false } = {}) {
    const cloudDoc = cleanPulseCloudDoc(rawCloudDoc, allowedHost !== undefined ? { allowedHost } : {});
    if (!cloudDoc) return { sent: false, reason: 'no-clouddoc' };
    if (typeof sendPulse !== 'function') return { sent: false, reason: 'no-transport' };
    if (!isAllowed()) return { sent: false, reason: 'disabled' };
    if (inFlight) {
      if (!urgent) return inFlight;
      if (!pulse || typeof pulse !== 'object') return { sent: false, reason: 'bad-pulse' };
      // 复审 Codex P1-2 + P2-1：加急改名撞上在途请求时按代次排队；仅撞上「非加急定时心跳」允许免一次 35 分钟最小间隔，
      // 撞上已在途的加急改名则照常受 35 分钟节流，防连续绕过；跨 abort 的旧回调凭对象引用判过期，绝不清掉新代次队列。
      const collidedWithScheduled = !inFlightUrgent;
      const myEpoch = epoch;
      pendingUrgent = { pulse, cloudDoc, epoch: myEpoch, allowBypass: collidedWithScheduled };
      if (!pendingFollow) {
        const awaited = inFlight;
        let follow;
        follow = awaited.then(async prevRes => {
          if (pendingFollow !== follow) return { sent: false, reason: 'aborted' };
          const job = pendingUrgent;
          pendingUrgent = null;
          pendingFollow = null;
          if (myEpoch !== epoch || !isAllowed()) return { sent: false, reason: 'aborted' };
          if (!job) return prevRes;
          if (job.epoch !== epoch) return { sent: false, reason: 'aborted' };
          return maybeSend(job.pulse, job.cloudDoc, { urgent: true, bypassMinGap: !!job.allowBypass });
        });
        pendingFollow = follow;
      }
      return pendingFollow;
    }
    const t = now();
    repair(t);
    if (t < state.backoffUntil) return { sent: false, reason: 'backoff', until: state.backoffUntil };
    if (urgent) {
      const minGap = Math.max(0, Number(urgentMinGapMs) || 0);
      if (!bypassMinGap && state.lastSentAt && t - state.lastSentAt < minGap) {
        return { sent: false, reason: 'not-due', at: state.lastSentAt + minGap };
      }
    } else if (t < dueAt()) {
      return { sent: false, reason: 'not-due', at: dueAt() };
    }
    if (!pulse || typeof pulse !== 'object') return { sent: false, reason: 'bad-pulse' };

    const my = epoch;
    const ctl = new AbortController();
    controllers.add(ctl);
    const runNick = typeof pulse.nick === 'string' ? pulse.nick : '';
    inFlightNick = runNick;
    inFlightUrgent = !!urgent;
    let run;
    run = (async () => {
      try {
        const r = await sendPulse(pulse, cloudDoc, { signal: ctl.signal, now });
        if ((r && r.aborted) || ctl.signal.aborted || my !== epoch || !isAllowed()) {
          return { sent: false, reason: 'aborted' };
        }
        if (r && r.ok) {
          fails = 0;
          const okAt = now();
          state = { lastSentAt: okAt, backoffUntil: 0 };
          gap = pickGap();
          save();
          last = { ok: true, at: okAt, reason: '', lastOkAt: okAt };
          // 若同代排队的加急内容恰好与刚成功发出的昵称一致，无需重复覆写。
          if (pendingUrgent && pendingUrgent.epoch === my && pendingUrgent.pulse && pendingUrgent.pulse.nick === runNick) {
            pendingUrgent = null;
          }
          return { sent: true, ...(r.cellKey ? { cellKey: r.cellKey } : {}) };
        }
        const reason = String((r && r.reason) || '发送失败').slice(0, 120);
        const wait = backoff(reason);
        logger.info?.(`[community-clouddocs-uplink] 本次未上报（${reason}），${Math.round(wait / 60000)} 分钟后再试`);
        return { sent: false, reason: 'failed', detail: reason, retryInMs: wait };
      } catch (e) {
        if (ctl.signal.aborted || my !== epoch || !isAllowed()) return { sent: false, reason: 'aborted' };
        const reason = String((e && e.message) || e || '发送出错').slice(0, 120);
        const wait = backoff(reason);
        logger.info?.(`[community-clouddocs-uplink] 本次上报出错（${reason}），${Math.round(wait / 60000)} 分钟后再试`);
        return { sent: false, reason: 'failed', detail: reason, retryInMs: wait };
      } finally {
        controllers.delete(ctl);
        if (inFlight === run) {
          inFlight = null;
          inFlightNick = '';
          inFlightUrgent = false;
        }
      }
    })();
    inFlight = run;
    return run;
  }

  function abort() {
    epoch += 1;
    pendingUrgent = null;
    pendingFollow = null;
    inFlight = null;
    inFlightNick = '';
    inFlightUrgent = false;
    for (const ctl of controllers) ctl.abort();
  }

  return {
    maybeSend,
    abort,
    status: () => ({ ...last, ...state, fails, dueAt: dueAt() }),
    hasSent: () => last.lastOkAt > 0,
    _inFlight: () => inFlight,
  };
}

module.exports = {
  createCloudDocsUplink,
  FIRST_MIN_MS,
  FIRST_SPAN_MS,
  PERIOD_MIN_MS,
  PERIOD_SPAN_MS,
  PERIOD_JITTER_MS,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
  URGENT_MIN_GAP_MS,
};
