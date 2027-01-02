'use strict';

const path = require('path');
const { isGroupChatMemberRunning } = require('../core/groupchat-running-state.js');
const { isAiKind } = require('../core/ai-kinds.js');
const { supportsForkSession } = require('../core/session-capabilities.js');
const {
  sessionHasCompletedUnread,
  sessionNeedsUserInput,
} = require('../core/session-attention-state.js');
const { replyAttention } = require('../core/reply-attention.js');
const { sidebarItemClassification } = require('../core/session-sidebar-state.js');
const {
  RUNTIME_FAILED,
  RUNTIME_DORMANT,
  getSessionRuntimeTruth,
  sessionRuntimeIsActive,
} = require('../core/session-runtime-truth.js');
const { collectPathCandidates } = require('./path-candidates.js');
const {
  beijingEpoch,
  beijingParts,
  formatBeijingDateTime,
} = require('../core/beijing-time.js');

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const LONG_TASK_MS = 10 * 60 * 1000;
const STALLED_TASK_MS = 15 * 60 * 1000;
const STALE_OUTPUT_MS = 5 * 60 * 1000;
const CONTEXT_WARNING_PCT = 70;
const CONTEXT_CRITICAL_PCT = 90;
const MAX_INSIGHT_ITEMS = 6;
const MAX_ARTIFACT_ITEMS = 6;

const PROVIDER_LABELS = {
  claude: 'CLAUDE',
  codex: 'CODEX',
  gemini: 'ANTIGRAVITY',
  deepseek: 'DEEPSEEK',
  kimi: 'KIMI',
  powershell: 'SHELL',
  group: '群聊',
};

function finiteNumber(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function baseKind(kind) {
  const value = String(kind || '').replace(/-(?:resume|api)$/i, '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, value) ? value : 'group';
}

function numberFromUnreadAnswered(value) {
  if (value instanceof Set) return value.size;
  if (Array.isArray(value)) return value.length;
  if (Number.isFinite(value)) return Math.max(0, Number(value));
  return 0;
}

function itemTime(item) {
  return Number(item.lastMessageTime || item.updatedAt || item.createdAt || 0);
}

function runStartedAtOf(session, now = Date.now()) {
  const runtime = getSessionRuntimeTruth(session, { now });
  if (require('../core/native-agent-runtime').isNativeAgent(session)) return finiteNumber(runtime.startedAt) || 0;
  return finiteNumber(runtime.startedAt || session && (session.runStartedAt || session.cardWorkingSince)) || 0;
}

function makeSessionItem(session, now = Date.now(), { isTeamMember = false } = {}) {
  const rate = session.resumeCandidate?.source === 'rate' && session.resumeCandidate.auto
    && sidebarItemClassification(session, { now }).activity?.kind === 'rate';
  const unreadCount = rate ? 0 : Math.max(0, Number(session.unreadCount || 0));
  const kind = baseKind(session.kind);
  const runtime = getSessionRuntimeTruth(session, { now });
  const running = sessionRuntimeIsActive(session, { now }) || isGroupChatMemberRunning(session, now);
  const runStartedAt = running ? runStartedAtOf(session, now) : 0;
  const channel = require('./channel-status');
  const watch = session.nativeRuntime?.liteWatch;
  const lastActivityAt = Math.max(itemTime(session), finiteNumber(session._lastOutputTs) || 0,
    runStartedAt, channel.lastOutputAt(session));
  const elapsedMs = running && runStartedAt > 0 ? Math.max(0, now - runStartedAt) : null;
  const contextPct = finiteNumber(session.contextPct);
  const rawUnread = !rate && sessionHasCompletedUnread(session);
  const replyLevel = rawUnread ? replyAttention(session, { now, truth: runtime }) : null;
  const completedUnread = rawUnread && replyLevel !== 'quiet';
  // 组队成员的回复对象是负责人，其「等你定」不计入面向用户的底栏/主页「等你」。
  const decideReply = !isTeamMember && completedUnread && replyLevel === 'decide';
  return {
    id: String(session.id || session.hubId || ''),
    type: 'session',
    title: String(session.title || PROVIDER_LABELS[kind] || 'Session'),
    kind,
    providerLabel: PROVIDER_LABELS[kind] || 'AI',
    preview: String(session.waitingText || session.replyReadyText || session.lastOutputPreview || session.workspaceLabel || session.cwd || ''),
    cwd: typeof session.cwd === 'string' ? session.cwd : '',
    lastMessageTime: itemTime(session),
    lastActivityAt,
    checkSilence: channel.hasOwnWatch(session) ? watch?.phase === 'stuck' && session.nativeRuntime?.state === 'running'
      : channel.canCheckSilence(session) && !channel.toolRunning(session),
    lastCompletedAt: finiteNumber(session.lastCompletedAt) || 0,
    lastRunDurationMs: finiteNumber(session.lastRunDurationMs),
    runStartedAt,
    elapsedMs,
    longRunning: elapsedMs != null && elapsedMs >= LONG_TASK_MS,
    status: rate ? 'quota' : runtime.state,
    runtimeSource: runtime.source || '',
    runtimeConfidence: runtime.confidence || '',
    errorText: rate ? '' : String(runtime.state === RUNTIME_FAILED && runtime.evidence
      ? runtime.evidence
      : session.lastError || session.error || session.spawnError || ''),
    running,
    waiting: !rate && (runtime.state === 'waiting' || sessionNeedsUserInput(session) || decideReply),
    decideReply,
    completedUnread,
    unreadCount: completedUnread ? unreadCount : 0,
    contextPct,
    supportsFork: supportsForkSession(session),
    dormant: runtime.state === RUNTIME_DORMANT,
  };
}

function makeMeetingItem(meeting, sessionMap, now = Date.now()) {
  const childIds = Array.isArray(meeting.subSessions) ? meeting.subSessions : [];
  const allChildren = childIds.map(id => sessionMap.get(id)).filter(Boolean);
  const activeChildren = allChildren
    .filter(child => getSessionRuntimeTruth(child, { now }).state !== RUNTIME_DORMANT);
  const childTruths = activeChildren.map(child => ({ child, truth: getSessionRuntimeTruth(child, { now }) }));
  const decideReply = allChildren.some(child => sessionHasCompletedUnread(child) && replyAttention(child, { now }) === 'decide');
  const waiting = childTruths.some(item => item.truth.state === 'waiting') || decideReply;
  const failedChild = childTruths.find(item => item.truth.state === RUNTIME_FAILED) || null;
  const running = (!meeting.groupChat && meeting.status === 'running')
    || activeChildren.some(child => isGroupChatMemberRunning(child));
  const answered = meeting.unreadAnswered instanceof Set
    ? Array.from(meeting.unreadAnswered).filter(sid => {
      const s = sessionMap.get(sid);
      return !(s && sessionHasCompletedUnread(s) && replyAttention(s, { now }) === 'quiet');
    }).length
    : numberFromUnreadAnswered(meeting.unreadAnswered);
  const unreadCount = Math.max(answered, Number(meeting.unreadCount || 0));
  const runStarts = activeChildren
    .filter(child => isGroupChatMemberRunning(child))
    .map(runStartedAtOf)
    .filter(Boolean);
  const runStartedAt = finiteNumber(meeting.runStartedAt)
    || (runStarts.length ? Math.min(...runStarts) : 0);
  const elapsedMs = running && runStartedAt > 0 ? Math.max(0, now - runStartedAt) : null;
  return {
    id: String(meeting.id || ''),
    type: 'meeting',
    title: String(meeting.title || 'AI 群聊'),
    kind: 'group',
    providerLabel: '群聊',
    preview: String(meeting.lastOutputPreview || `${childIds.length} 位 AI 成员`),
    lastMessageTime: itemTime(meeting),
    lastActivityAt: Math.max(itemTime(meeting), ...activeChildren.map(itemTime), 0),
    lastCompletedAt: finiteNumber(meeting.lastCompletedAt) || 0,
    lastRunDurationMs: finiteNumber(meeting.lastRunDurationMs),
    runStartedAt,
    elapsedMs,
    longRunning: elapsedMs != null && elapsedMs >= LONG_TASK_MS,
    status: waiting ? 'waiting' : running ? 'running' : failedChild ? RUNTIME_FAILED : (meeting.status || 'idle'),
    errorText: String(failedChild && failedChild.truth.evidence
      || meeting.lastError || meeting.error || ''),
    running,
    waiting,
    decideReply,
    completedUnread: unreadCount > 0,
    unreadCount,
    contextPct: null,
    supportsFork: false,
    dormant: meeting.status === 'dormant',
  };
}

function buildNightWindow(now = Date.now()) {
  const current = beijingParts(now);
  const hour = current.hour;
  let start;
  let end = now;
  let label;

  if (hour >= 20) {
    start = beijingEpoch({ ...current, hour: 20, minute: 0, second: 0, millisecond: 0 });
    label = '今晚 20:00 至现在';
  } else {
    start = beijingEpoch({ ...current, day: current.day - 1, hour: 20, minute: 0, second: 0, millisecond: 0 });
    if (hour < 8) {
      label = '昨晚 20:00 至现在';
    } else {
      end = beijingEpoch({ ...current, hour: 8, minute: 0, second: 0, millisecond: 0 });
      label = '昨晚 20:00 至今早 08:00';
    }
  }

  return {
    start,
    end,
    label,
  };
}

function buildNightSummary(items, now = Date.now()) {
  const window = buildNightWindow(now);
  const inWindow = timestamp => timestamp >= window.start && timestamp <= window.end;
  const failedStatus = item => /^(?:error|failed|crashed|exited)$/i.test(item.status);
  const completedItems = items
    // A completed session may already have been auto-suspended by morning.
    // Dormancy is a resource state, not evidence that its overnight result
    // should disappear from the digest.
    .filter(item => !item.running && !item.waiting && !failedStatus(item))
    .map(item => ({
      ...item,
      completionAt: item.lastCompletedAt || (item.completedUnread ? item.lastMessageTime : 0),
    }))
    .filter(item => item.completionAt > 0 && inWindow(item.completionAt))
    .sort((a, b) => b.completionAt - a.completionAt);
  const failedItems = items.filter(item => failedStatus(item) && inWindow(item.lastMessageTime));
  const waitingItems = items.filter(item => item.waiting && inWindow(item.lastMessageTime));
  return {
    ...window,
    completed: completedItems.length,
    failed: failedItems.length,
    waiting: waitingItems.length,
    totalDurationMs: completedItems.reduce((total, item) => total + Math.max(0, item.lastRunDurationMs || 0), 0),
    items: completedItems.slice(0, 4),
  };
}

function deriveRecentArtifacts(sessionMap, options = {}) {
  const now = finiteNumber(options.now) || Date.now();
  const pathExists = typeof options.pathExists === 'function' ? options.pathExists : () => true;
  const candidates = [];
  const sessions = Array.from(sessionMap.values())
    // Keep recent outputs visible after automatic session suspension.
    .filter(session => session && session.purpose !== 'xresearch-research')
    .sort((a, b) => itemTime(b) - itemTime(a))
    .slice(0, 30);

  for (const session of sessions) {
    const sessionId = String(session.id || session.hubId || '');
    const kind = baseKind(session.kind);
    const stored = Array.isArray(session.recentArtifacts) ? session.recentArtifacts : [];
    for (const artifact of stored.slice(-8)) {
      if (!artifact || typeof artifact.path !== 'string') continue;
      candidates.push({
        path: artifact.path,
        timestamp: finiteNumber(artifact.timestamp || artifact.ts) || itemTime(session) || now,
        sessionId,
        sessionTitle: String(session.title || PROVIDER_LABELS[kind] || 'Session'),
        kind,
      });
    }

    // Backward-compatible seed for sessions created before recentArtifacts was
    // persisted. Only inspect short sidebar previews; never scan transcripts.
    const preview = String(session.replyReadyText || session.lastOutputPreview || '');
    for (const match of collectPathCandidates(preview, session.cwd || null, { includeDirectories: false })) {
      if (match.isUrl) continue;
      candidates.push({
        path: match.openPath,
        timestamp: finiteNumber(session.lastCompletedAt) || itemTime(session) || now,
        sessionId,
        sessionTitle: String(session.title || PROVIDER_LABELS[kind] || 'Session'),
        kind,
      });
    }
  }

  const seen = new Set();
  return candidates
    .sort((a, b) => b.timestamp - a.timestamp)
    // Runtime defers existence validation to the asynchronous open action.
    // Tests may inject pathExists, but Home never statSyncs a stale network
    // path during render (a previous source of visible UI stalls).
    .slice(0, 24)
    .filter(artifact => {
      if (!artifact.path || !path.extname(artifact.path)) return false;
      let key;
      try { key = path.resolve(artifact.path).toLowerCase(); } catch { key = artifact.path.toLowerCase(); }
      if (seen.has(key) || !pathExists(artifact.path)) return false;
      seen.add(key);
      artifact.name = path.basename(artifact.path);
      return true;
    })
    .slice(0, MAX_ARTIFACT_ITEMS);
}

function buildExceptions(items, options = {}) {
  const now = finiteNumber(options.now) || Date.now();
  const resourceUsage = options.resourceUsage || {};
  const hubConfig = options.hubConfig || {};
  const usageSnapshot = options.usageSnapshot || {};
  const refreshError = String(options.refreshError || '');
  const exceptions = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry || !entry.id || seen.has(entry.id)) return;
    seen.add(entry.id);
    exceptions.push(entry);
  };

  for (const item of items) {
    if (item.dormant) continue;
    if (/^(?:error|failed|crashed|exited)$/i.test(item.status) || item.errorText) {
      add({
        id: `session-error:${item.id}`,
        severity: 'critical',
        title: `${item.title} 执行异常`,
        detail: item.errorText || `状态：${item.status}`,
        type: item.type,
        targetId: item.id,
        timestamp: item.lastMessageTime,
      });
      continue;
    }
    if (item.running && item.checkSilence !== false && item.elapsedMs >= STALLED_TASK_MS
        && now - item.lastActivityAt >= STALE_OUTPUT_MS) {
      add({
        id: `session-stalled:${item.id}`,
        severity: 'warning',
        title: `${item.title} 可能卡住`,
        detail: `已运行 ${formatDurationShort(item.elapsedMs)}，${formatDurationShort(now - item.lastActivityAt)}没有新输出`,
        type: item.type,
        targetId: item.id,
        timestamp: item.lastActivityAt,
      });
    }
    if (item.contextPct != null && item.contextPct >= CONTEXT_CRITICAL_PCT) {
      add({
        id: `session-context:${item.id}`,
        severity: 'warning',
        title: `${item.title} 上下文临界`,
        detail: `已使用 ${Math.round(item.contextPct)}%，建议复制近 3 轮后开分支`,
        type: item.type,
        targetId: item.id,
        timestamp: item.lastMessageTime,
      });
    }
  }

  const egressAlert = hubConfig.egress && hubConfig.egress.alert;
  if (egressAlert) {
    add({
      id: `system-egress:${egressAlert.type || 'alert'}`,
      severity: egressAlert.severity === 'critical' ? 'critical' : 'warning',
      title: egressAlert.title || '网络出口异常',
      detail: egressAlert.message || '请检查当前代理出口',
      type: 'system',
      action: 'refresh',
      timestamp: finiteNumber(hubConfig.egress.checkedAt) || now,
    });
  }

  const cpu = finiteNumber(resourceUsage.cpuPct);
  const memory = finiteNumber(resourceUsage.memoryPct);
  if ((cpu != null && cpu >= 90) || (memory != null && memory >= 90)) {
    add({
      id: 'system-resource-pressure',
      severity: 'warning',
      title: '本机负载过高',
      detail: `CPU ${cpu == null ? '--' : `${Math.round(cpu)}%`} · 内存 ${memory == null ? '--' : `${Math.round(memory)}%`}`,
      type: 'system',
      action: 'refresh',
      timestamp: now,
    });
  }

  for (const provider of ['claude', 'codex', 'kimi']) {
    const pct = finiteNumber(usageSnapshot[provider] && usageSnapshot[provider].usage5h && usageSnapshot[provider].usage5h.pct);
    if (pct != null && pct >= 95) {
      add({
        id: `quota:${provider}`,
        severity: 'warning',
        title: `${PROVIDER_LABELS[provider]} 5h 配额接近耗尽`,
        detail: `当前已使用 ${Math.round(pct)}%`,
        type: 'system',
        action: 'refresh',
        timestamp: now,
      });
    }
  }

  const deepseek = usageSnapshot.deepseek;
  const deepseekBalance = finiteNumber(deepseek && deepseek.totalBalance);
  if (hubConfig.deepseekApiKeySet === true && deepseek && deepseek.available === false) {
    add({
      id: 'quota:deepseek-unavailable',
      severity: 'critical',
      title: 'DEEPSEEK API 余额不可用',
      detail: '官方余额接口返回账号不可用',
      type: 'system',
      action: 'refresh',
      timestamp: finiteNumber(deepseek.observedAt) || now,
    });
  } else if (deepseekBalance != null && deepseekBalance < 10) {
    add({
      id: 'quota:deepseek-low',
      severity: 'warning',
      title: 'DEEPSEEK 余额偏低',
      detail: `当前余额 ¥${deepseekBalance.toFixed(2)}`,
      type: 'system',
      action: 'refresh',
      timestamp: finiteNumber(deepseek.observedAt) || now,
    });
  }

  const lastDelivery = hubConfig.notificationHealth && hubConfig.notificationHealth.lastDelivery;
  const deliveryAt = finiteNumber(lastDelivery && lastDelivery.timestamp);
  const notificationAuditReadError = hubConfig.notificationHealth && hubConfig.notificationHealth.auditReadError;
  const notificationAuditWriteError = hubConfig.notificationHealth && hubConfig.notificationHealth.auditWriteError;
  const notificationAuditError = notificationAuditWriteError || notificationAuditReadError;
  if (notificationAuditError) {
    add({
      id: notificationAuditWriteError ? 'notification:audit-write-failed' : 'notification:audit-read-failed',
      severity: 'warning',
      title: notificationAuditWriteError ? '飞书通知审计写入失败' : '飞书通知审计不可读',
      detail: `错误：${notificationAuditError} · 重启后的持久去重保护已降级`,
      type: 'system',
      action: 'refresh',
      timestamp: now,
    });
  }
  if (lastDelivery && lastDelivery.status === 'failed' && deliveryAt && now - deliveryAt <= RECENT_WINDOW_MS) {
    add({
      id: 'notification:last-failed',
      severity: 'warning',
      title: '飞书通知最近发送失败',
      detail: `错误：${lastDelivery.errorCode || 'unknown_error'} · 可点击刷新后重试任务`,
      type: 'system',
      action: 'refresh',
      timestamp: deliveryAt,
    });
  }

  if (refreshError) {
    add({
      id: 'system:refresh-failed',
      severity: 'warning',
      title: '工作台部分状态刷新失败',
      detail: refreshError,
      type: 'system',
      action: 'refresh',
      timestamp: now,
    });
  }

  const severityRank = { critical: 0, warning: 1, info: 2 };
  return exceptions
    .sort((a, b) => (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9) || b.timestamp - a.timestamp)
    .slice(0, MAX_INSIGHT_ITEMS);
}

// 主页概览与底栏会话胶囊共用的分栏口径：哪些算「等你」「运行中」「刚交付」、哪些有未读（底栏只要这几个数，不必算产物和异常）。
function buildHomeLanes(options = {}) {
  const sessionMap = options.sessions instanceof Map ? options.sessions : new Map();
  const meetings = options.meetings && typeof options.meetings === 'object' ? options.meetings : {};
  const now = Number(options.now || Date.now());

  const teamMemberIds = options.teamMemberIds instanceof Set
    ? options.teamMemberIds
    : (typeof window !== 'undefined' && typeof window.__teamUi?.memberIdSet === 'function'
      ? window.__teamUi.memberIdSet(sessionMap, meetings)
      : null);

  const regularItems = Array.from(sessionMap.values())
    .filter(session => session
      && !session.meetingId
      && !session.hiddenFromSidebar
      && session.kind !== 'xresearch-run'
      // 投研任务席位（xresearch-research）是在投研 Tab 自己的终端里驱动的，不进侧边栏。
      // 作手林铛的每日决策会话不一样：它就是一次完整的对话，用户要在侧边栏点开接着追问。
      && session.purpose !== 'xresearch-research')
    .map(session => makeSessionItem(session, now, { isTeamMember: !!teamMemberIds?.has?.(session.id) }));
  const meetingItems = Object.values(meetings)
    .filter(Boolean)
    .map(meeting => makeMeetingItem(meeting, sessionMap, now));
  const items = regularItems.concat(meetingItems)
    .filter(item => item.id)
    .sort((a, b) => b.lastMessageTime - a.lastMessageTime);

  // 未读「等你定」在会话自动休眠或重启后仍待用户拍板，与侧栏/顶栏/Ctrl+J 保持一致。
  const waiting = items.filter(item => item.waiting && (!item.dormant || item.decideReply));
  // 子任务（Issue #181）：不进侧栏的隐藏会话（如组队派出的 [Team] 成员）正在跑时也算「运行中」，标 subTask，
  // 与退出前「还有任务在跑」的提醒同一口径；它们只进运行中这一栏，不进「等你」「刚交付」。
  const subTasks = Array.from(sessionMap.values())
    .filter(session => session && session.hiddenFromSidebar && !session.meetingId && session.kind !== 'xresearch-run' && session.purpose !== 'xresearch-research'
      && isAiKind(String(session.kind || '').replace(/-resume$/, '')))
    .map(session => ({ ...makeSessionItem(session, now), subTask: true }))
    .filter(item => item.id && item.running && !item.waiting && !item.dormant);
  const running = items.filter(item => item.running && !item.waiting && !item.dormant).concat(subTasks);
  const delivered = items.filter((item) => {
    if (item.waiting || item.running || item.dormant) return false;
    return item.completedUnread || (item.lastMessageTime > 0 && now - item.lastMessageTime <= RECENT_WINDOW_MS);
  });
  const unread = items.filter(item => item.unreadCount > 0);
  return { now, sessionMap, regularItems, items, waiting, running, delivered, unread };
}

function buildHomeSnapshot(options = {}) {
  const { now, sessionMap, regularItems, items, waiting, running, delivered, unread } = buildHomeLanes(options);
  const contextRisk = regularItems
    .filter(item => !item.dormant && item.contextPct != null && item.contextPct >= CONTEXT_WARNING_PCT)
    .sort((a, b) => b.contextPct - a.contextPct || b.lastMessageTime - a.lastMessageTime)
    .slice(0, MAX_INSIGHT_ITEMS);

  const allSessions = Array.from(sessionMap.values()).filter(Boolean);
  if (options.lanesOnly) {
    // 主页工作清单只要三条泳道和计数：跳过产物、异常、夜间汇总，随会话列表重画也不费事。
    return {
      generatedAt: now,
      items,
      lanes: { waiting, running, delivered },
      metrics: {
        active: allSessions.filter(session => session.status !== 'dormant').length,
        waiting: waiting.length,
        unread: items.filter(item => item.unreadCount > 0).length,
        dormant: items.filter(item => item.dormant).length,
      },
    };
  }
  const providerActive = { claude: 0, codex: 0, gemini: 0, deepseek: 0, kimi: 0, powershell: 0 };
  for (const session of allSessions) {
    if (getSessionRuntimeTruth(session, { now }).state === RUNTIME_DORMANT) continue;
    const kind = baseKind(session.kind);
    if (Object.prototype.hasOwnProperty.call(providerActive, kind)) providerActive[kind] += 1;
  }

  const exceptions = buildExceptions(items, {
    now,
    resourceUsage: options.resourceUsage,
    hubConfig: options.hubConfig,
    usageSnapshot: options.usageSnapshot,
    refreshError: options.refreshError,
  });
  const artifacts = deriveRecentArtifacts(sessionMap, {
    now,
    pathExists: options.pathExists,
  });
  const night = buildNightSummary(items, now);

  // 「今天该续哪个」：休眠会话有 674 个，给一个数字等于没给。这里挑真正值得
  // 回去的——有未读回复的排最前，其次是最近还动过的；只留 4 条。
  const resumeCandidates = items
    .filter(item => item.dormant && item.lastMessageTime > 0)
    .map(item => ({
      ...item,
      resumeScore: (item.unreadCount > 0 ? 1e15 : 0) + item.lastMessageTime,
    }))
    .sort((a, b) => b.resumeScore - a.resumeScore)
    .slice(0, 4);

  return {
    generatedAt: now,
    items,
    lanes: { waiting, running, delivered },
    contextRisk,
    resumeCandidates,
    exceptions,
    artifacts,
    night,
    metrics: {
      active: allSessions.filter(session => session.status !== 'dormant').length,
      waiting: waiting.length,
      unread: unread.length,
      dormant: items.filter(item => item.dormant).length,
    },
    providerActive,
  };
}

function formatDurationShort(ms) {
  const totalMinutes = Math.max(0, Math.round((Number(ms) || 0) / 60_000));
  if (totalMinutes < 1) return '不到 1 分钟';
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours} 小时${minutes ? ` ${minutes} 分钟` : ''}`;
}

// ---------- 主页工作清单（2026-11-27 主页工作台） ----------
// 页签 = buildHomeSnapshot 的三条泳道；只在主页可见、会话列表重画时跟着算，不另起定时器。
const WORKLIST_LIMIT = 5;
const WORKLIST_TABS = Object.freeze([
  Object.freeze({ id: 'waiting', label: '需要你处理' }),
  Object.freeze({ id: 'running', label: '运行中' }),
  Object.freeze({ id: 'delivered', label: '刚完成' }),
]);
// 新用户的示例：点了打开启动中心（群聊那个打开群聊），新建出来的会话输入框里预填这句，不替用户发送。
const STARTER_EXAMPLES = Object.freeze([
  Object.freeze({ label: '读懂一个代码仓', intent: 'session', prompt: '帮我读懂这个代码仓：先讲整体结构和入口，再列出最关键的几个模块各管什么。' }),
  Object.freeze({ label: '粘贴报错，查根因', intent: 'session', prompt: '下面是报错，帮我查根因并给出修复办法：\n' }),
  Object.freeze({ label: '两个 AI 对比方案', intent: 'group', prompt: '' }),
  Object.freeze({ label: '整理会议纪要', intent: 'session', prompt: '把下面的会议记录整理成纪要：结论、待办（负责人和时间）、遗留问题。\n' }),
]);

function greetingText(hour) {
  const h = Number(hour);
  if (h >= 5 && h < 12) return '早上好';
  if (h >= 12 && h < 18) return '下午好';
  return '晚上好';
}

function greetingLine(greeting, name) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  // 「个人」是左栏还没读到名字时的占位，不当名字用。
  return clean && clean !== '个人' ? `${greeting}，${clean}` : greeting;
}

function folderNameOf(cwd) {
  const parts = String(cwd || '').split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return /^[A-Za-z]:$/.test(last) ? '' : last;
}

function sinceText(ms) {
  const text = formatDurationShort(ms);
  return text === '不到 1 分钟' ? '刚刚' : `${text}前`;
}

function worklistRow(item, lane, now) {
  let statusText;
  if (lane === 'waiting') {
    statusText = `等你拍板 · ${formatDurationShort(now - (item.lastActivityAt || item.lastMessageTime || now))}`;
  } else if (lane === 'running') {
    statusText = item.elapsedMs != null ? `已跑 ${formatDurationShort(item.elapsedMs)}` : '运行中';
  } else {
    const at = item.lastCompletedAt || item.lastMessageTime || now;
    statusText = item.completedUnread ? '刚完成 · 未读' : `已完成 · ${sinceText(now - at)}`;
  }
  return {
    id: item.id,
    type: item.type,
    lane,
    title: item.title,
    folder: folderNameOf(item.cwd),
    statusText,
    unread: !!item.completedUnread,
    action: lane === 'waiting' ? '去回复' : '查看',
  };
}

// 默认页签：有等你的选「需要你处理」，否则「运行中」。
function defaultWorklistTab(counts) {
  return counts && counts.waiting > 0 ? 'waiting' : 'running';
}

function buildWorklist(snapshot, { tab = null, now = Date.now(), limit = WORKLIST_LIMIT } = {}) {
  const lanes = (snapshot && snapshot.lanes) || {};
  const pick = id => (Array.isArray(lanes[id]) ? lanes[id] : []);
  const counts = { waiting: pick('waiting').length, running: pick('running').length, delivered: pick('delivered').length };
  const items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
  const active = WORKLIST_TABS.some(t => t.id === tab) ? tab : defaultWorklistTab(counts);
  const list = pick(active).slice();
  // 等你的：等得最久的排前面（和侧栏「待你看」同一个顺序）；完成的未读排在已读前面。
  if (active === 'waiting') list.sort((a, b) => (a.lastActivityAt || a.lastMessageTime) - (b.lastActivityAt || b.lastMessageTime));
  if (active === 'delivered') list.sort((a, b) => Number(b.completedUnread) - Number(a.completedUnread) || b.lastMessageTime - a.lastMessageTime);
  return {
    isNewUser: items.length === 0,
    counts,
    tab: active,
    defaultTab: defaultWorklistTab(counts),
    tabs: WORKLIST_TABS.map(t => ({ ...t, count: counts[t.id] })),
    rows: list.slice(0, limit).map(item => (item.subTask ? { ...worklistRow(item, active, now), subTask: true } : worklistRow(item, active, now))),
    more: Math.max(0, list.length - limit),
  };
}

function statusLineText(worklist) {
  if (!worklist || worklist.isNewUser) return '点新建会话开始，AI 在后台干活，你随时回来看';
  const { waiting, running } = worklist.counts;
  if (!waiting && !running) return '现在没有等你的事，也没有在跑的任务';
  return `${waiting} 件事等你，${running} 件在跑`;
}

const EMPTY_TAB_TEXT = {
  waiting: '没有等你处理的事',
  running: '现在没有在跑的任务',
  delivered: '最近一天没有完成的任务',
};

function escapeText(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function worklistHtml(worklist) {
  const esc = escapeText;
  const tabs = worklist.tabs.map(t => `<button type="button" role="tab" class="home-worklist-tab" data-home-tab="${t.id}" aria-selected="${t.id === worklist.tab}" tabindex="${t.id === worklist.tab ? 0 : -1}">${esc(t.label)} <span class="home-worklist-count">${t.count}</span></button>`).join('');
  const rows = worklist.rows.length
    ? worklist.rows.map(row => {
      const inner = '<span class="home-worklist-dot" aria-hidden="true"></span>'
        + `<span class="home-worklist-title">${esc(row.title)}</span>`
        + (row.folder ? `<span class="home-worklist-folder">${esc(row.folder)}</span>` : '')
        + `<span class="home-worklist-state">${esc(row.statusText)}</span>`;
      // 子任务（Issue #181）：不在侧栏列出的隐藏会话，只计数、悬停看名字，不给「查看」（打开会跳到侧栏里找不到的会话）。
      if (row.subTask) return `<li><div class="home-worklist-row home-worklist-subtask" data-lane="${row.lane}" title="${esc(`子任务：${row.title}（不在侧栏列出，到派出它的会话里查看）`)}">`
        + inner + `<span class="home-worklist-action">${esc('子任务')}</span></div></li>`;
      return `<li><button type="button" class="home-worklist-row" data-home-open="${esc(row.id)}" data-home-type="${esc(row.type)}" data-lane="${row.lane}"${row.unread ? ' data-unread="1"' : ''}>`
        + inner + `<span class="home-worklist-action">${esc(row.action)}</span></button></li>`;
    }).join('')
    : `<li class="home-worklist-empty">${esc(EMPTY_TAB_TEXT[worklist.tab] || '')}</li>`;
  return `<div class="home-worklist-head"><div class="home-worklist-tabs" role="tablist" aria-label="工作清单">${tabs}</div>`
    + '<button type="button" class="home-worklist-all" data-home-all>全部会话 ›</button></div>'
    + `<ul class="home-worklist-rows" role="tabpanel">${rows}</ul>`
    + (worklist.more ? `<p class="home-worklist-more">还有 ${worklist.more} 个，在左侧会话列表里</p>` : '');
}

function starterHtml() {
  return '<div class="home-starter-chips">' + STARTER_EXAMPLES.map((example, index) =>
    `<button type="button" class="home-starter-chip" data-home-example="${index}">${escapeText(example.label)}</button>`).join('') + '</div>';
}

// 主页：只在可见时随会话列表重画；新建一律走现有启动中心（onCreate），点清单行走侧栏同一套选中流程。
function createHomeWorkbench({
  document: doc,
  onCreate,
  getSessions = null,
  getMeetings = null,
  selectSession = null,
  selectMeeting = null,
  showAllSessions = null,
  ipcRenderer = null,
  now = () => Date.now(),
} = {}) {
  const root = doc && doc.getElementById('empty-state');
  if (!root) throw new Error('Welcome page root missing');
  if (typeof onCreate !== 'function') throw new TypeError('Welcome page requires a creation handler');
  const $ = id => doc.getElementById(id);
  let userTab = null;
  let lastListHtml = '';
  let lastStarter = null;
  let pendingPrompt = null; // { text, until, known:Set }

  function isVisible() {
    return root.isConnected !== false && root.style.display !== 'none';
  }

  function render() {
    if (!isVisible()) return;
    // The same notification control is shared with the session header.
    const slot = $('home-notification-slot');
    const toggle = $('completion-notification-toggle');
    if (slot && toggle && toggle.parentElement !== slot) slot.appendChild(toggle);
    const at = now();
    const title = $('home-welcome-title');
    // 主页 v3：一行问候小字，带上左栏显示的用户名（读不到就只问候）。
    const nameEl = doc.querySelector && doc.querySelector('#btn-profile [data-slot="name"]');
    const hello = greetingText(beijingParts(at).hour);
    const { t } = require('../core/i18n');
    const greeting = doc.documentElement?.dataset?.paperPage
      ? t('{0}，今天想做什么？', t(hello))
      : greetingLine(hello, nameEl ? nameEl.textContent : '');
    if (title && title.textContent !== greeting) title.textContent = greeting;
    // 工作清单只在页面上还有挂点时画（v3 主页已改由会话侧栏承担）。
    if (typeof getSessions === 'function' && $('home-worklist')) {
      let worklist = null;
      try {
        const snapshot = buildHomeSnapshot({
          sessions: getSessions(),
          meetings: typeof getMeetings === 'function' ? getMeetings() : {},
          now: at,
          lanesOnly: true,
        });
        worklist = buildWorklist(snapshot, { tab: userTab, now: at });
      } catch (error) {
        console.error('[home] worklist failed:', error);
      }
      if (worklist) paint(worklist);
    }
    root.dataset.homeReady = 'true';
  }

  function paint(worklist) {
    const line = $('home-status-line');
    const text = statusLineText(worklist);
    if (line && line.textContent !== text) line.textContent = text;
    root.dataset.homeUser = worklist.isNewUser ? 'new' : 'returning';
    const list = $('home-worklist');
    const starter = $('home-starter');
    const connect = $('home-connect-line');
    if (list) {
      list.hidden = worklist.isNewUser;
      const html = worklist.isNewUser ? '' : worklistHtml(worklist);
      if (html !== lastListHtml) {
        const active = doc.activeElement;
        const focused = active && list.contains(active) && active.dataset ? active.dataset.homeTab : null;
        list.innerHTML = html;
        lastListHtml = html;
        if (focused) { const again = list.querySelector(`[data-home-tab="${focused}"]`); if (again) again.focus(); }
      }
    }
    if (starter) {
      starter.hidden = !worklist.isNewUser;
      if (worklist.isNewUser && lastStarter !== true) starter.innerHTML = starterHtml();
      lastStarter = worklist.isNewUser;
    }
    // 连接状态行只给新用户看；内容由 home-connect-hint.js 填，填之前不占位。
    if (connect) connect.hidden = !worklist.isNewUser || !connect.textContent;
  }

  async function create(intent, button) {
    const errorEl = $('home-welcome-error');
    if (errorEl) { errorEl.hidden = true; errorEl.textContent = ''; }
    try {
      // Let the launcher capture the focused trigger before disabling it;
      // otherwise closing the dialog cannot restore keyboard focus.
      const opening = onCreate(intent);
      if (button) button.disabled = true;
      await opening;
    } catch (error) {
      console.error('[home-welcome] creation failed:', error);
      if (errorEl) {
        errorEl.textContent = `创建面板打开失败：${error && error.message ? error.message : String(error)}`;
        errorEl.hidden = false;
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  function openRow(button) {
    const id = button.dataset.homeOpen;
    if (!id) return;
    if (button.dataset.homeType === 'meeting' && typeof selectMeeting === 'function') selectMeeting(id);
    else if (typeof selectSession === 'function') selectSession(id);
  }

  function rememberPrompt(text) {
    if (!text) { pendingPrompt = null; return; }
    const known = new Set();
    try { for (const id of (typeof getSessions === 'function' ? getSessions() : new Map()).keys()) known.add(id); } catch { /* 拿不到就只靠时间窗 */ }
    pendingPrompt = { text, until: now() + 10 * 60 * 1000, known };
  }

  async function handleClick(event) {
    const target = event.target && event.target.closest ? event.target : null;
    if (!target || !root.contains(target)) return;
    const createButton = target.closest('[data-home-create]');
    if (createButton) {
      if (createButton.disabled) return;
      const intent = createButton.dataset.homeCreate;
      if (intent !== 'session' && intent !== 'group') return;
      event.preventDefault();
      event.stopPropagation();
      rememberPrompt('');
      await create(intent, createButton);
      return;
    }
    const tab = target.closest('[data-home-tab]');
    if (tab) { userTab = tab.dataset.homeTab; render(); return; }
    const row = target.closest('[data-home-open]');
    if (row) { openRow(row); return; }
    if (target.closest('[data-home-all]')) { if (typeof showAllSessions === 'function') showAllSessions(); return; }
    const example = target.closest('[data-home-example]');
    if (example) {
      const item = STARTER_EXAMPLES[Number(example.dataset.homeExample)];
      if (!item) return;
      rememberPrompt(item.prompt);
      await create(item.intent, null);
    }
  }

  function handleKeydown(event) {
    const tab = event.target && event.target.closest ? event.target.closest('[data-home-tab]') : null;
    if (!tab || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const ids = WORKLIST_TABS.map(t => t.id);
    const next = ids[(ids.indexOf(tab.dataset.homeTab) + (event.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
    event.preventDefault();
    userTab = next;
    render();
    const again = root.querySelector(`[data-home-tab="${next}"]`);
    if (again) again.focus();
  }

  // 示例胶囊：新建出来的那个会话，输入框里预填示例这句（启动中心本身不改）。
  function onSessionCreated(_event, payload) {
    const id = payload && payload.session && payload.session.id;
    const pending = pendingPrompt;
    if (!pending || !id || now() > pending.until || pending.known.has(id)) return;
    pendingPrompt = null;
    let tries = 0;
    const fill = () => {
      const input = doc.querySelector(`.floating-input-bar[data-session-id="${String(id).replace(/["\\]/g, '\\$&')}"] .floating-input-box`);
      if (!input) { if (++tries < 40) setTimeout(fill, 250); return; }
      if (input.textContent.trim()) return;
      input.textContent = pending.text;
      const View = doc.defaultView || globalThis;
      input.dispatchEvent(new View.Event('input', { bubbles: true }));
    };
    fill();
  }

  root.addEventListener('click', handleClick);
  root.addEventListener('keydown', handleKeydown);
  if (ipcRenderer && typeof ipcRenderer.on === 'function') ipcRenderer.on('session-created', onSessionCreated);
  return {
    render,
    isVisible,
    dispose: () => {
      root.removeEventListener('click', handleClick);
      root.removeEventListener('keydown', handleKeydown);
      if (ipcRenderer && typeof ipcRenderer.removeListener === 'function') ipcRenderer.removeListener('session-created', onSessionCreated);
    },
  };
}

module.exports = {
  STARTER_EXAMPLES,
  WORKLIST_LIMIT,
  WORKLIST_TABS,
  buildWorklist,
  defaultWorklistTab,
  folderNameOf,
  greetingLine,
  greetingText,
  statusLineText,
  worklistHtml,
  CONTEXT_CRITICAL_PCT,
  CONTEXT_WARNING_PCT,
  LONG_TASK_MS,
  RECENT_WINDOW_MS,
  baseKind,
  buildHomeLanes,
  buildHomeSnapshot,
  buildNightSummary,
  buildNightWindow,
  createHomeWorkbench,
  deriveRecentArtifacts,
  formatDurationShort,
};
