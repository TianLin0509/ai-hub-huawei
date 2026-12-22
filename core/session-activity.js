'use strict';
// 会话「自己不在干活、但会自己接着干」的三种等待状态：
//   bg    等后台任务：这一轮已答完（或正在阻塞等后台工具/子任务），后台命令 / 子 Agent / Monitor 跑完会自动续跑；
//   timer 定时待唤醒：现在什么都没跑，排了定时唤醒（ScheduleWakeup / 会话定时任务 / Hub 唤醒器），到点自己继续；
//   quota 等额度恢复：账号额度用完或触发日上限，Hub 已排好自动续跑或等重置时间到来后恢复。
// 只读会话已有事实，不改运行真相（running / completed / failed），供侧栏、输入框状态行、卡片和回复三档共用。
const { sessionRuntimeNotice, isQuotaWaitExpired, QUOTA_RESET_GRACE_MS } = require('./session-runtime-issue');

// 常驻型后台命令（监听、开发服务器、tail -f）不会自己结束，也不会把会话叫醒：只挂着它不算在等后台。
const RESIDENT_BACKGROUND_SHELL_RE = /\b(watch(?:er|ing)?|serv(?:e|er|ing)|daemon|listen(?:er|ing)?|nodemon|vite|webpack|live[- ]?reload|live[- ]?server|uvicorn|gunicorn|storybook|electron|next\s+dev|nuxt\s+dev|flask\s+run|tsx\s+watch)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|watch|preview)\b|\b(?:run|start)\b[^\n]{0,24}\b(?:app|server|service)\b|--watch|tail\s+-f|http\.server|常驻|监听|守护|服务器|开发服务|热更新/i;
const DONE = new Set(['completed', 'complete', 'done', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'killed']);
const SHELL_TYPES = new Set(['shell', 'local_bash']);
// 阻塞等待后台结果的工具名（对齐 renderer/channel-status.js LITE_TOOL_LABEL）。
const BACKGROUND_WAIT_TOOLS = new Set(['taskoutput', 'bashoutput', 'task_output', 'bash_output', 'monitor']);
// 计划唤醒时间过了这么久还没开新一轮，就不再显示「定时」（引擎可能已退出或唤醒被取消）。
const TIMER_GRACE_MS = 2 * 60 * 1000;
// 后台任务跑了这么久仍没有结束通知，按丢了通知处理：不再显示「等后台」（只影响显示，任务本身照旧由引擎管）。
const STALE_TASK_MS = 6 * 3600 * 1000;
// 无明确下一次触发时间的一次性 Cron 兜底过期上限，避免永久残留。
const ONESHOT_CRON_FALLBACK_TTL_MS = 24 * 3600 * 1000;

function liveTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter(task => task && !DONE.has(String(task.status || '').toLowerCase()));
}

function isResidentShell(task) {
  return SHELL_TYPES.has(String(task && task.type || '').toLowerCase())
    && RESIDENT_BACKGROUND_SHELL_RE.test(String(task.description || ''));
}

function isTaskStale(task, now, fallbackStartedAt = 0) {
  const startedAt = Number(task && task.startedAt) || Number(fallbackStartedAt) || 0;
  return startedAt > 0 && now - startedAt > STALE_TASK_MS;
}

// 会把会话叫醒的后台工作：除单独一条常驻命令外都算（多条时常驻命令也一起算，和终端方式一致）。
function wakingTasks(tasks, now = Date.now(), { fallbackStartedAt = 0 } = {}) {
  const live = liveTasks(tasks).filter(task => !isTaskStale(task, now, fallbackStartedAt));
  if (live.length > 1) return live;
  return live.filter(task => !isResidentShell(task));
}

const TYPE_LABEL = {
  local_bash: '后台命令',
  shell: '后台命令',
  local_agent: '子 Agent',
  subagent: '子任务',
  local_workflow: '工作流',
  monitor: '监听',
  kimi_background_agent: '后台 Agent',
};

function taskLabel(task) {
  const desc = String(task && (task.description || task.title || task.step) || '').replace(/\s+/g, ' ').trim();
  return desc || TYPE_LABEL[String(task && task.type || '')] || '后台任务';
}

function summarize(tasks) {
  const labels = tasks.map(taskLabel);
  if (!labels.length) return '后台任务';
  return labels.length === 1 ? labels[0] : `${labels[0]} 等 ${labels.length} 项`;
}

function nativeCanShowBackground(native) {
  if (!native || native.connection !== 'connected') return false;
  if ((native.requests || []).length) return false;
  if (native.state === 'unknown') return false;
  if (native.cancellation?.status === 'pending' || native.cancellation?.unresolved) return false;
  return true;
}

function filterFreshTasks(items, now, fallbackStartedAt = 0) {
  return (Array.isArray(items) ? items : []).filter(
    task => task && !isTaskStale(task, now, fallbackStartedAt),
  );
}

function activeCrons(list, now) {
  if (!Array.isArray(list)) return [];
  return list.filter(cron => {
    if (!cron || typeof cron !== 'object') return false;
    if (cron.recurring === false) {
      const expiresAt = Number(cron.expiresAt) || 0;
      if (expiresAt > 0 && now > expiresAt) return false;
      const nextAt = Number(cron.nextAt) || 0;
      if (!expiresAt && nextAt > 0 && now > nextAt + TIMER_GRACE_MS) return false;
      const createdAt = Number(cron.createdAt) || 0;
      if (!expiresAt && !nextAt && createdAt > 0 && now - createdAt > ONESHOT_CRON_FALLBACK_TTL_MS) return false;
    }
    return true;
  });
}

// 后台工作识别（覆盖 HUB-H 全线后端）：
// 1. Claude 结构化（claude-stream-json）：nativeRuntime.background（前台答完后仍有后台任务）。
// 2. CodeAgent 卡片（serve / ACP）与 DSH ACP：
//    - nativeRuntime.background（run_in_background 工具未结束）
//    - nativeRuntime.liteWatch（正在等 TaskOutput / BashOutput / Monitor）
//    - nativeRuntime.liteSubtasks（子任务在跑且主会话不在写前台正文，或正阻塞在 Task 工具上）
// 3. Claude / CodeAgent 终端（PTY）：Stop hook 带来的后台任务（truth.source === 'claude-background-tasks'）。
// 4. 原生记录兜底：session._pendingBackground（core/background-tasks-pending.js）。
function backgroundOf(session, truth, now = Date.now()) {
  if (!session || session.status === 'dormant') return null;
  const native = session.nativeRuntime;

  if (session.runtimeBackend === 'claude-stream-json' && native) {
    const bg = native.background;
    if (!bg || !nativeCanShowBackground(native)) return null;
    const items = Array.isArray(bg.tasks) ? bg.tasks : [];
    const since = Number(bg.since) || 0;
    const tasks = filterFreshTasks(items, now, since);
    if (!tasks.length && (items.length || (since > 0 && now - since > STALE_TASK_MS))) return null;
    return { kind: 'bg', since, tasks, label: summarize(tasks), source: 'claude-stream-json' };
  }

  if ((session.runtimeBackend === 'acp' || session.codeagentRunMode === 'serve') && native) {
    if (nativeCanShowBackground(native)) {
      // 2a. run_in_background 挂起的后台命令 / 子任务（含回合结束后继续挂在后台的任务）
      const bg = native.background;
      if (bg) {
        const items = Array.isArray(bg.tasks) ? bg.tasks : [];
        const bgSince = Number(bg.since) || 0;
        const tasks = wakingTasks(items, now, { fallbackStartedAt: bgSince });
        const since = bgSince || (tasks[0] ? Number(tasks[0].startedAt) || 0 : 0);
        if (tasks.length && !(since > 0 && now - since > STALE_TASK_MS)) {
          return { kind: 'bg', since, tasks, label: summarize(tasks), source: 'codeagent-background' };
        }
      }
      // 2b. CodeAgent-Lite 正在等后台结果工具（TaskOutput / BashOutput / Monitor）
      const watch = native.liteWatch;
      if (watch && watch.phase === 'tool' && BACKGROUND_WAIT_TOOLS.has(String(watch.tool || '').toLowerCase())) {
        const since = Number(watch.since) || 0;
        if (!(since > 0 && now - since > STALE_TASK_MS)) {
          const desc = String(watch.step || '').trim() || '后台任务';
          const tasks = [{ id: watch.turnId || 'lite-watch', type: 'local_bash', description: desc, startedAt: since }];
          return { kind: 'bg', since, tasks, label: desc, source: 'codeagent-lite-watch' };
        }
      }
      // 2c. CodeAgent-Lite 子任务仍在运行（前台已空闲，或主回合正阻塞在 Task/Agent 子任务工具上）
      const sub = native.liteSubtasks;
      if (sub && Number(sub.running) > 0 && Array.isArray(sub.items)) {
        const waitingOnTaskTool = watch && watch.phase === 'tool' && /^(?:task|agent)$/i.test(String(watch.tool || ''));
        if (native.state !== 'running' || waitingOnTaskTool) {
          const runningItems = filterFreshTasks(sub.items.filter(item => item && !item.done), now, Number(watch?.since) || 0);
          if (runningItems.length) {
            const tasks = runningItems.map(item => ({
              id: item.id,
              type: 'subagent',
              description: item.title || item.step || '子任务',
              startedAt: Number(item.startedAt) || 0,
            }));
            const since = tasks.reduce((min, t) => (t.startedAt > 0 && (!min || t.startedAt < min) ? t.startedAt : min), 0)
              || Number(watch?.since) || 0;
            if (!(since > 0 && now - since > STALE_TASK_MS)) {
              return { kind: 'bg', since, tasks, label: summarize(tasks), source: 'codeagent-subtasks' };
            }
          }
        }
      }
    }
  }

  const activeTool = session.channelState && session.channelState.activeTool;
  if (activeTool && BACKGROUND_WAIT_TOOLS.has(String(activeTool.name || activeTool.tool || '').toLowerCase())) {
    const since = Number(activeTool.startedAt || activeTool.since) || 0;
    if (!(since > 0 && now - since > STALE_TASK_MS)) {
      const desc = String(activeTool.description || activeTool.step || '').trim() || '后台任务';
      return { kind: 'bg', since, tasks: [{ id: activeTool.id || 'channel-tool', type: 'local_bash', description: desc, startedAt: since }], label: desc, source: 'channel-tool' };
    }
  }

  const state = truth && truth.state;
  if (state === 'running' && truth.source === 'claude-background-tasks') {
    const since = Number(session.lastCompletedAt) || Number(truth.observedAt) || 0;
    if (since > 0 && now - since > STALE_TASK_MS) return null;
    const tasks = wakingTasks(session._claudeBackgroundTasks, now, { fallbackStartedAt: since });
    if (Array.isArray(session._claudeBackgroundTasks) && session._claudeBackgroundTasks.length && !tasks.length) return null;
    return {
      kind: 'bg',
      since,
      tasks,
      label: tasks.length ? summarize(tasks) : (truth.evidence || '后台任务'),
      source: 'pty-background-tasks',
    };
  }

  // 4. 转录扫描兜底（core/background-tasks-pending.js 挂到会话上的待完成后台计数）
  const pendingBg = session._pendingBackground;
  if (pendingBg && Number(pendingBg.pending) > 0 && state !== 'failed' && state !== 'waiting' && state !== 'unknown') {
    const since = Number(pendingBg.pendingAt) || Number(pendingBg.lastAt) || 0;
    if (!(since > 0 && now - since > STALE_TASK_MS)) {
      const count = Math.floor(Number(pendingBg.pending));
      return { kind: 'bg', since, tasks: [], label: count === 1 ? '后台命令' : `${count} 项后台任务`, source: 'transcript-background' };
    }
  }

  return null;
}

// 定时待唤醒识别：Hub 唤醒器、Claude stream-json / CodeAgent serve 的 ScheduleWakeup、会话级定时任务（Cron）。
function timerOf(session, now = Date.now()) {
  if (!session) return null;
  if (session._hubWakeTimer && typeof session._hubWakeTimer === 'object') {
    const rawAt = session._hubWakeTimer.at;
    if (rawAt == null) {
      return { kind: 'timer', at: 0, label: session._hubWakeTimer.label || '定时唤醒', source: 'hub-wake-timer' };
    }
    const at = Number(rawAt);
    if (Number.isFinite(at) && at > 0 && now <= at + TIMER_GRACE_MS) {
      return { kind: 'timer', at, label: session._hubWakeTimer.label || '定时唤醒', source: 'hub-wake-timer' };
    }
  }
  if (session.status === 'dormant') return null;
  const native = session.nativeRuntime;
  if (native && native.connection === 'connected') {
    const w = native.scheduledWakeup;
    if (w) {
      const at = Number(w.at);
      if (Number.isFinite(at) && at > 0 && now <= at + TIMER_GRACE_MS) {
        return { kind: 'timer', at, label: w.reason || '定时唤醒', source: 'scheduled-wakeup' };
      }
    }
    const nativeCrons = activeCrons(native.sessionCrons, now);
    if (nativeCrons.length) {
      const nextAt = Number(nativeCrons[0].nextAt);
      return {
        kind: 'timer',
        at: Number.isFinite(nextAt) && nextAt > 0 ? nextAt : 0,
        label: nativeCrons.length === 1 ? `定时任务 ${nativeCrons[0].schedule || ''}`.trim() : `${nativeCrons.length} 个定时任务`,
        source: 'native-cron',
      };
    }
  }
  const crons = activeCrons(session._claudeSessionCrons, now);
  if (crons.length) {
    const nextAt = Number(crons[0].nextAt);
    return {
      kind: 'timer',
      at: Number.isFinite(nextAt) && nextAt > 0 ? nextAt : 0,
      label: crons.length === 1 ? `定时任务 ${crons[0].schedule || ''}`.trim() : `${crons.length} 个定时任务`,
      source: 'pty-cron',
    };
  }
  return null;
}

// 等额度恢复识别：
// 1. Claude 原生 quotaWait watchdog（armed / resuming，过期自动退出等额度，同步交由侧栏翻红）；
// 2. 自动换号等待态（session.claudeAutoSwitch）；
// 3. 承接第 1 项「报错自愈」里的额度类提示（如 CodeAgent 4 亿上限、Claude 5h/周上限，过点未续自动转回真故障红点）。
function quotaOf(session, truth, now = Date.now()) {
  if (!session || session.status === 'dormant') return null;
  const wait = session.nativeRuntime && session.nativeRuntime.quotaWait;
  if (wait && ['armed', 'resuming'].includes(wait.status)) {
    if (!isQuotaWaitExpired(wait, session, truth || undefined, now)) {
      return {
        kind: 'quota',
        at: Number(wait.resetsAt) || 0,
        resuming: wait.status === 'resuming',
        label: wait.status === 'resuming' ? '额度已恢复，正在继续' : `等${wait.windowLabel || ''}额度恢复`,
        source: 'quota-watchdog',
      };
    }
  }
  const autoSw = session.claudeAutoSwitch;
  if (autoSw && ['waiting', 'switching'].includes(autoSw.status)) {
    const resetsAt = Number(autoSw.resetsAt) || 0;
    if (!(resetsAt > 0 && now >= resetsAt + QUOTA_RESET_GRACE_MS)) {
      return {
        kind: 'quota',
        at: resetsAt,
        resuming: autoSw.status === 'switching',
        label: autoSw.status === 'switching' ? '正在切换账号继续' : '等额度恢复',
        source: 'auto-switch',
      };
    }
  }
  const notice = sessionRuntimeNotice(session, truth || undefined, { now });
  if (notice && notice.selfHeal && notice.quota) {
    return {
      kind: 'quota',
      at: Number(notice.resetAt) || 0,
      resuming: false,
      derived: true,
      label: notice.resetAt ? '等额度恢复' : (notice.selfHeal || '额度受限，等待恢复'),
      source: 'runtime-quota-notice',
    };
  }
  return null;
}

// 综合查询当前等待活动（优先级：等额度 > 等后台 > 定时待唤醒）。
function activityOf(session, truth, now = Date.now()) {
  const safeTruth = truth || undefined;
  return quotaOf(session, safeTruth, now) || backgroundOf(session, safeTruth, now) || timerOf(session, now) || null;
}

// 侧栏归类缓存键用：有多少条后台任务已过 6 小时（过线那一刻归类要变，缓存不能沿用）。
function staleTaskCount(session, now = Date.now()) {
  const native = session && session.nativeRuntime;
  const bg = native && native.background;
  const items = bg?.tasks || bg?.items;
  const subtasks = Array.isArray(native?.liteSubtasks?.items)
    ? native.liteSubtasks.items.filter(item => item && !item.done)
    : [];
  const watchTask = native?.liteWatch?.phase === 'tool' && BACKGROUND_WAIT_TOOLS.has(String(native.liteWatch.tool || '').toLowerCase())
    ? [{ startedAt: Number(native.liteWatch.since) || 0 }]
    : [];
  const tasks = [
    ...(items?.length ? items : (bg?.count > 0 ? [{ startedAt: bg.since }] : [])),
    ...subtasks,
    ...watchTask,
    ...((session && Array.isArray(session._claudeBackgroundTasks)) ? session._claudeBackgroundTasks : []),
  ];
  let n = 0;
  for (const task of tasks) {
    if (task && Number(task.startedAt) > 0 && now - Number(task.startedAt) > STALE_TASK_MS) n += 1;
  }
  return n;
}

module.exports = {
  RESIDENT_BACKGROUND_SHELL_RE,
  BACKGROUND_WAIT_TOOLS,
  TIMER_GRACE_MS,
  STALE_TASK_MS,
  ONESHOT_CRON_FALLBACK_TTL_MS,
  staleTaskCount,
  liveTasks,
  isResidentShell,
  wakingTasks,
  taskLabel,
  summarize,
  backgroundOf,
  timerOf,
  quotaOf,
  activityOf,
};
