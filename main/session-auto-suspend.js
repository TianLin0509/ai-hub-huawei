'use strict';

const AUTO_SUSPEND_IDLE_MS = 5 * 60 * 60 * 1000;
const AUTO_SUSPEND_CHECK_MS = 5 * 60 * 1000;
const AUTO_SUSPEND_REASON = 'idle-timeout';
const CODEAGENT_IDLE_MS = 30 * 60 * 1000;
const MEMORY_PRESSURE_REASON = 'memory-pressure';
const MEMORY_CHECK_MS = 60 * 1000;
// 内存感知休眠（2026-11-12 用户）：整机内存占用 ≥85% 时，不等 5 小时，按压力分档提前休眠「已答完、停下来」的会话。
// 越紧张，闲置门槛越低、每分钟收得越多；每分钟收一小批再看内存，降下来就停。
// 顺序：助理会话（用户看不见、随时能重开）优先，其次最早答完的（最不可能马上再用）。
const MEMORY_TIERS = [
  { usage: 0.95, minIdleMs: 3 * 60 * 1000, perTick: 3 },
  { usage: 0.90, minIdleMs: 10 * 60 * 1000, perTick: 2 },
  { usage: 0.85, minIdleMs: 30 * 60 * 1000, perTick: 1 },
];
const ASSISTANT_PURPOSES = new Set(['company-assistant', 'hub-assistant']);
// 按电脑配置分档（2026-12-03，core/hardware-tier.js）：轻载 / 标准档且低开销模式开着时，
// 可用内存低于档位阈值（2.5 / 3.5 GB）就每分钟收 1 个「最久没动、已答完、不在豁免里」的会话，回到阈值 + 1.5 GB 才停。
// 闲置门槛 5 分钟：刚答完就收太急；当前会话、置顶、在跑、待审批、受保护的一律不动（同一道 suspendSession 闸门）。
const RESCUE_MIN_IDLE_MS = 5 * 60 * 1000;
const RESCUE_REASON = 'memory-pressure';

// 物理内存剩余与占用率：和左下角「内存 X%」同一个函数算（core/physical-memory.js）。
// 读不到时返回 NaN：自救按「不知道」跳过这一轮，不当成剩 0 去休眠会话。
function defaultFreeBytes() { const f = require('../core/physical-memory').readPhysicalMemory().freeBytes; return f == null ? NaN : Number(f); }

function memoryTier(usage) {
  return MEMORY_TIERS.find(tier => usage >= tier.usage) || null;
}

function defaultMemoryUsage() {
  return Number(require('../core/physical-memory').readPhysicalMemory().usage) || 0;
}

// 纯函数：从预演结果里挑出这一分钟要休眠的会话。
function rankMemoryPressureCandidates(items, perTick) {
  return (items || [])
    .filter(item => item && item.eligible && item.settled !== false)
    .sort((a, b) => (Number(ASSISTANT_PURPOSES.has(b.purpose)) - Number(ASSISTANT_PURPOSES.has(a.purpose)))
      || ((Number(a.lastActivityAt) || 0) - (Number(b.lastActivityAt) || 0)))
    .slice(0, Math.max(0, perTick));
}

function collectProtectedSessionIds({ agentLeagueBridge, groupChatDispatcher, loopEngine, meetingManager, studyBridge, getCompanyMeetings, getWelinkLinkedIds } = {}) {
  const protectedIds = new Set();

  // 连接随终端进程生死，休眠一收走，手机那头就离线了——这是「静置几小时就断开」的直接原因。
  try {
    const ids = typeof getWelinkLinkedIds === 'function' ? getWelinkLinkedIds() : null;
    if (ids && typeof ids[Symbol.iterator] === 'function') for (const sessionId of ids) if (sessionId) protectedIds.add(String(sessionId));
  } catch {}

  // 公司助理「会议」：录制中或有在途理解/问答的会议会话（core/company-assistant/meeting.js protectedSessionIds）。
  // 助理会话在内存紧张时排最先休眠，不保护的话会议开到一半理解会话被收走，纪要停住。
  try {
    const companyMeetings = typeof getCompanyMeetings === 'function' ? getCompanyMeetings() : null;
    const ids = companyMeetings && typeof companyMeetings.protectedSessionIds === 'function' ? companyMeetings.protectedSessionIds() : null;
    if (ids && typeof ids[Symbol.iterator] === 'function') for (const sessionId of ids) if (sessionId) protectedIds.add(String(sessionId));
  } catch {}

  try {
    const watchers = groupChatDispatcher
      && typeof groupChatDispatcher.getActiveWatchers === 'function'
      ? groupChatDispatcher.getActiveWatchers()
      : null;
    if (watchers && typeof watchers[Symbol.iterator] === 'function') {
      for (const [sessionId, watcher] of watchers) {
        const settled = watcher && typeof watcher.isSettled === 'function'
          ? watcher.isSettled()
          : false;
        if (!settled && sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  try {
    const meetings = meetingManager && typeof meetingManager.getAllMeetings === 'function'
      ? meetingManager.getAllMeetings()
      : [];
    for (const meeting of meetings || []) {
      if (!meeting || !meeting.id || !loopEngine || typeof loopEngine.isRunning !== 'function') continue;
      if (!loopEngine.isRunning(meeting.id)) continue;
      for (const sessionId of meeting.subSessions || []) {
        if (sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  try {
    const leagueIds = agentLeagueBridge
      && typeof agentLeagueBridge.getProtectedSessionIds === 'function'
      ? agentLeagueBridge.getProtectedSessionIds()
      : null;
    if (leagueIds && typeof leagueIds[Symbol.iterator] === 'function') {
      for (const sessionId of leagueIds) {
        if (sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  // 学习 Tab：某一棒正在跑时，对应的 Claude / Codex Session 不能被休眠收走，
  // 否则自动 prompt 发出去后会话就没了，这一棒只能等超时失败。
  try {
    const studyIds = studyBridge
      && typeof studyBridge.getProtectedSessionIds === 'function'
      ? studyBridge.getProtectedSessionIds()
      : null;
    if (studyIds && typeof studyIds[Symbol.iterator] === 'function') {
      for (const sessionId of studyIds) {
        if (sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  return protectedIds;
}

function createSessionAutoSuspendScheduler(options = {}) {
  const sessionManager = options.sessionManager;
  if (!sessionManager || typeof sessionManager.suspendIdleSessions !== 'function') {
    throw new TypeError('sessionManager.suspendIdleSessions is required');
  }

  const logger = options.logger || console;
  const idleMs = Math.max(60 * 1000, Number(options.idleMs) || AUTO_SUSPEND_IDLE_MS);
  const checkIntervalMs = Math.max(10 * 1000, Number(options.checkIntervalMs) || AUTO_SUSPEND_CHECK_MS);
  const getProtectedSessionIds = typeof options.getProtectedSessionIds === 'function'
    ? options.getProtectedSessionIds
    : () => new Set();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const getMemoryUsage = typeof options.getMemoryUsage === 'function' ? options.getMemoryUsage : defaultMemoryUsage;
  const onMemorySuspend = typeof options.onMemorySuspend === 'function' ? options.onMemorySuspend : null;
  // 档位策略（core/hardware-tier.js effectivePolicy）；不给或读失败 = 高配 = 现状。
  const tierLib = require('../core/hardware-tier');
  const getTierPolicy = typeof options.getTierPolicy === 'function' ? options.getTierPolicy : () => tierLib.HIGH_POLICY;
  const getFreeBytes = typeof options.getFreeBytes === 'function' ? options.getFreeBytes : defaultFreeBytes;
  const onMemoryRescue = typeof options.onMemoryRescue === 'function' ? options.onMemoryRescue : null;
  // 群聊成员可否被收（轻载 / 标准档）：调用方判「这个成员有没有在途的回合」；不给就一律不收（现状）。
  const isMeetingMemberBusy = typeof options.isMeetingMemberBusy === 'function' ? options.isMeetingMemberBusy : null;
  function tierPolicy() { try { return getTierPolicy() || tierLib.HIGH_POLICY; } catch { return tierLib.HIGH_POLICY; } }
  let rescuing = false;
  // 连续几次读数低于阈值才开始收（提交量等读数可能瞬时偏低，单次就收会多收）。
  let lowStreak = 0;
  const RESCUE_CONFIRM_READINGS = 2;
  let timer = null;
  let memoryTimer = null;

  // sweep 和 preview 必须用同一份参数，否则「预演说会休眠」和「实际会休眠」
  // 会各说各话。这里集中一处产出，两边都从它取。
  function sweepOptions() {
    const tp = tierPolicy();
    const lowTier = tp.tier !== 'high';
    // 高配档就是原值（5 小时 / 30 分钟）；调用方显式传了 idleMs（测试）以它为准。
    return {
      idleMs: !options.idleMs && lowTier && Number(tp.idleMs) > 0 ? Number(tp.idleMs) : idleMs,
      codeagentIdleMs: lowTier && Number(tp.codeagentIdleMs) > 0 ? Number(tp.codeagentIdleMs) : CODEAGENT_IDLE_MS,
      // 轻载 / 标准档：群聊成员闲置够久、没有在途回合也可收（会话管理器里与 excludeMeeting 配合）。
      ...(lowTier && Number(tp.groupMemberIdleMs) > 0 && isMeetingMemberBusy
        ? { meetingMemberIdleMs: Number(tp.groupMemberIdleMs), isMeetingMemberBusy } : {}),
      requireSettledCodeAgent: true,
      now: now(),
      excludePinned: true,
      excludeFocused: true,
      // 在等用户确认或回答（PTY 审批时状态是 idle、本轮可能已结算）、要确认模型的会话不收（2026-12-03 审查 P0：基线漏传，档位缩短闲置时长后风险放大）。
      excludeNeedsInput: true,
      // 2026-09-07：会议室成员一律不参与闲置巡检。
      //
      // 这里原本是 false，理由是「闲置群聊成员也应释放 PTY，真正在工作的由
      // excludeSessionIds 单独保护」。那个理由站不住：excludeSessionIds 保护的是
      // **正在工作的那一个**，而群聊里最典型的形态恰恰是「一号位在跑、二号位在等它
      // 说完」—— 二号位自己既没有输入也没有输出，watcher 也不挂在它头上，5 小时一到
      // 就被单独收走。房间缺一个人，整条流程就断在那里，这正是用户反复遇到的现象。
      //
      // 试过一版「按房间共享最近活动时间」，同样不够：watcher 长时间不吐字时，
      // 全房间的活动时间都是旧的，等待的队友照样被收走（复现见
      // tests/unit-meeting-room-suspend.test.js 里那条 watcher 场景）。
      // 会议室成员的 PTY 由「循环 pass 后整间休眠」和用户手动休眠回收，不靠闲置巡检。
      excludeMeeting: true,
      excludeSessionIds: getProtectedSessionIds() || new Set(),
    };
  }

  // 只报结论、不动任何 PTY。用来回答「我这些会话到底会不会自动休眠、
  // 不会的话是卡在哪一关、还差多久」——在此之前这些信息全被丢掉了。
  function preview() {
    if (typeof sessionManager.previewIdleSuspend !== 'function') {
      return { ok: false, error: 'preview-unsupported' };
    }
    return sessionManager.previewIdleSuspend({ ...sweepOptions(), excludeServe: true });
  }

  function sweep() {
    // 闲置巡检不收 CodeAgent Lite（2026-12-04）：单收一个 Lite 省得有限（共享 serve 不退），醒来要原生恢复、看着像「在重启」。
    // Lite 只在内存真紧（占用 ≥ 90% 的分档）时可收，手动休眠照常。
    const result = sessionManager.suspendIdleSessions({
      ...sweepOptions(),
      excludeServe: true,
      reason: AUTO_SUSPEND_REASON,
    });
    if (result && result.count > 0 && logger && typeof logger.log === 'function') {
      logger.log(`[session-auto-suspend] requested ${result.count} session(s) after ${idleMs}ms idle: ${(result.requested || []).map(id => String(id).slice(0, 8)).join(',')}`);
    }
    return result;
  }

  // 每分钟看一次整机内存；不紧张时什么都不做（只读一次 os.freemem，开销可忽略）。
  const meetingOpts = base => (base.meetingMemberIdleMs ? { meetingMemberIdleMs: base.meetingMemberIdleMs, isMeetingMemberBusy: base.isMeetingMemberBusy } : {});

  // 轻载 / 标准档：按可用内存绝对值自救。返回 null 表示这一分钟不归它管（走原来的百分比分档）。
  function rescueSweep(usage) {
    const tp = tierPolicy();
    if (!tp.memoryRescue || !(Number(tp.memoryFloorBytes) > 0)) { rescuing = false; return null; }
    let free = NaN;
    try { free = Number(getFreeBytes()); } catch { free = NaN; }
    const below = tierLib.rescueActive({ freeBytes: free, floorBytes: tp.memoryFloorBytes, wasActive: rescuing });
    if (rescuing) { rescuing = below; if (!below) lowStreak = 0; }
    else { lowStreak = below ? lowStreak + 1 : 0; rescuing = lowStreak >= RESCUE_CONFIRM_READINGS; }
    if (!rescuing || typeof sessionManager.previewIdleSuspend !== 'function' || typeof sessionManager.suspendSession !== 'function') return null;
    const base = sweepOptions();
    const preview = sessionManager.previewIdleSuspend({ ...base, idleMs: RESCUE_MIN_IDLE_MS, codeagentIdleMs: RESCUE_MIN_IDLE_MS, excludeServe: true });
    const picks = rankMemoryPressureCandidates(preview && preview.items, 1);
    const requested = [];
    for (const item of picks) {
      const result = sessionManager.suspendSession(item.sessionId, {
        now: base.now, minIdleMs: RESCUE_MIN_IDLE_MS, excludePinned: true, excludeFocused: true, excludeMeeting: true,
        excludeNeedsInput: true, excludeServe: true,   // Lite 共用后台进程，单收一个腾不出内存
        requireSettledCodeAgent: true, excludeSessionIds: base.excludeSessionIds, reason: RESCUE_REASON, ...meetingOpts(base),
      });
      if (result && result.ok) requested.push({ sessionId: item.sessionId, title: item.title, purpose: item.purpose, idleMs: item.idleMs });
    }
    if (requested.length) {
      logger?.log?.(`[session-auto-suspend] free ${Math.round(free / 1048576)}MB < ${Math.round(tp.memoryFloorBytes / 1048576)}MB (${tp.tier}): suspended ${requested.map(r => String(r.sessionId).slice(0, 8)).join(',')}`);
      try { onMemoryRescue?.({ freeBytes: free, tier: tp.tier, requested }); } catch {}
    }
    return { ok: true, usage, tier: null, rescue: true, freeBytes: free, requested };
  }

  function memorySweep() {
    const usage = Number(getMemoryUsage()) || 0;
    const tier = memoryTier(usage);
    // 占用到 90% 以上（每分钟收 2–3 个）仍走原分档；其余紧张由档位自救接管（每分钟 1 个）。高配档 rescueSweep 恒为 null。
    if (!tier || tier.usage < 0.90) {
      const rescued = rescueSweep(usage);
      if (rescued) return rescued;
    }
    if (!tier || typeof sessionManager.previewIdleSuspend !== 'function' || typeof sessionManager.suspendSession !== 'function') {
      return { ok: true, usage, tier: null, requested: [] };
    }
    const base = sweepOptions();
    // 85–89%（自救没接管的情况，如高配档）也不收 Lite；≥ 90% 才算真紧，可收已答完闲置的 Lite（审查 P2）。
    const liteOpts = tier.usage < 0.90 ? { excludeServe: true } : {};
    const preview = sessionManager.previewIdleSuspend({ ...base, idleMs: tier.minIdleMs, ...liteOpts });
    const picks = rankMemoryPressureCandidates(preview && preview.items, tier.perTick);
    // ≥90% 可收 Lite：被「回答中不收」挡下的也留一笔（预演里挡下的不会走到 suspendSession；#139 审查 P2）。
    if (!liteOpts.excludeServe && typeof sessionManager._auditSuspend === 'function') {
      for (const item of (preview && preview.items) || []) {
        if (item && (item.reason === 'codeagent-lite-turn' || item.reason === 'codeagent-background-busy')) {
          try { sessionManager._auditSuspend('suspend-refused', item.sessionId, sessionManager.sessions?.get?.(item.sessionId), { reason: MEMORY_PRESSURE_REASON, minIdleMs: tier.minIdleMs }, { error: item.reason }); } catch { /* 留痕失败不影响休眠 */ }
        }
      }
    }
    const requested = [];
    for (const item of picks) {
      const result = sessionManager.suspendSession(item.sessionId, {
        now: base.now, minIdleMs: tier.minIdleMs, excludePinned: true, excludeFocused: true, excludeMeeting: true, excludeNeedsInput: true,
        requireSettledCodeAgent: true,
        excludeSessionIds: base.excludeSessionIds, reason: MEMORY_PRESSURE_REASON, ...meetingOpts(base), ...liteOpts,
      });
      if (result && result.ok) requested.push({ sessionId: item.sessionId, title: item.title, purpose: item.purpose, idleMs: item.idleMs });
    }
    if (requested.length) {
      if (logger && typeof logger.log === 'function') {
        logger.log(`[session-auto-suspend] memory ${Math.round(usage * 100)}% ≥ ${Math.round(tier.usage * 100)}%: suspended ${requested.length} session(s) idle ≥ ${Math.round(tier.minIdleMs / 60000)}min: ${requested.map(r => String(r.sessionId).slice(0, 8)).join(',')}`);
      }
      try { onMemorySuspend?.({ usage, tier, requested }); } catch {}
    }
    return { ok: true, usage, tier, requested };
  }

  function start() {
    if (!memoryTimer && options.memoryAware !== false) {
      memoryTimer = setIntervalFn(() => {
        try { memorySweep(); }
        catch (error) { logger?.warn?.('[session-auto-suspend] memory sweep failed:', error && error.message ? error.message : error); }
      }, Math.max(10 * 1000, Number(options.memoryCheckMs) || MEMORY_CHECK_MS));
      if (memoryTimer && typeof memoryTimer.unref === 'function') memoryTimer.unref();
    }
    if (timer) return timer;
    timer = setIntervalFn(() => {
      try { sweep(); }
      catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn('[session-auto-suspend] sweep failed:', error && error.message ? error.message : error);
        }
      }
    }, checkIntervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop() {
    if (memoryTimer) { clearIntervalFn(memoryTimer); memoryTimer = null; }
    if (!timer) return false;
    clearIntervalFn(timer);
    timer = null;
    return true;
  }

  return {
    idleMs,
    effectiveIdleMs: () => sweepOptions().idleMs,
    rescueActive: () => rescuing,
    checkIntervalMs,
    start,
    stop,
    sweep,
    memorySweep,
    preview,
    isStarted: () => !!timer,
  };
}

module.exports = {
  AUTO_SUSPEND_CHECK_MS,
  AUTO_SUSPEND_IDLE_MS,
  AUTO_SUSPEND_REASON,
  CODEAGENT_IDLE_MS,
  MEMORY_PRESSURE_REASON,
  MEMORY_TIERS,
  RESCUE_MIN_IDLE_MS,
  memoryTier,
  rankMemoryPressureCandidates,
  collectProtectedSessionIds,
  createSessionAutoSuspendScheduler,
};
