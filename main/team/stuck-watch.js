'use strict';

const WAIT_MS = 3 * 60000;
const fingerprint = text => require('node:crypto').createHash('sha256').update(String(text)).digest('hex').slice(0, 24);
const memberKind = info => /^codeagent(?:-resume)?$/.test(info?.kind || '');

function createStuckWatch(deps, notify) {
  const { sessionManager: manager, transcriptTap: tap, now = Date.now, logger = console } = deps;
  const pending = new Map();
  const dialogs = new WeakMap();
  let screens = new WeakMap();
  const viewed = sid => deps.isMemberViewed ? deps.isMemberViewed(sid)
    : (manager.getFocusedSessionState?.()?.id || manager.focusedSessionId) === sid;
  const log = () => logger.warn?.('[team] 成员等待状态暂不可用');

  // 先于 submitPrompt 记起点，极短的失败可能先于发送回执。只保留分类，不保留原文。
  function track(member, item) {
    // 没有实时回合记录时，不能仅凭侧栏显示空闲判定任务没开工。
    const entry = manager.sessions?.get(member.sid);
    if (!item || !entry || !memberKind(entry.info)) return;
    if (!pending.size) for (const [name, fn] of Object.entries(handlers)) tap?.on?.(name, fn);
    pending.set(member.sid, { member, item, at: item.sendingAt, entry });
  }
  function forget(sid) {
    if (pending.delete(sid) && !pending.size) {
      for (const [name, fn] of Object.entries(handlers)) tap?.off?.(name, fn);
    }
  }
  function event(ev, type) {
    try {
      const id = ev?.hubSessionId, rec = pending.get(id);
      if (!rec || ev.agentId) return;
      const at = Number(ev.failedAt || ev.completedAt || ev.startedAt || ev.at) || now();
      if (at < rec.at || (ev.clientSubmissionId && ev.clientSubmissionId !== rec.item.submissionId)) return;
      if (rec.turn && ev.turnId && ev.turnId !== rec.turn) {
        if (type === 'start') forget(id);
        return;
      }
      if (rec.done) {
        if (type === 'start') forget(id);
        if (!rec.failure?.partial || !['complete', 'error'].includes(type)) return;
      }
      if (ev.turnId) rec.turn = ev.turnId;
      rec.started = true;
      if (type === 'start') return;
      if (type === 'progress' || type === 'abort') { forget(id); return; }
      const items = manager.sessions?.get(id)?.pty?.items;
      const tools = !!ev.toolCalls?.length || !!ev.toolCount || (items instanceof Map && [...items.values()].some(x => x?.type === 'acpTool'));
      rec.done = true;
      if (tools) { forget(id); return; }
      const failure = require('../../core/team-stuck-classify').turnFailure(ev, at, type === 'error');
      if (!rec.failure || (failure && !failure.partial)) rec.failure = failure;
    } catch { log(); }
  }
  const handlers = {
    'turn-started': e => event(e, 'start'), 'turn-complete': e => event(e, 'complete'),
    'turn-error': e => event(e, 'error'), 'turn-aborted': e => event(e, 'abort'),
    'progress-update': e => event(e, 'progress'),
  };
  function say(team, member, reason) {
    notify(team, member.memberId + '（' + (member.title || member.role || '成员') + '）' + reason);
  }
  function dialog(team, m, wait, t) {
    if (!wait) { dialogs.delete(m); return false; }
    // 钩子有到达时间，卡片有请求编号。无编号时按连续显示的题目与选项区分，不用光标位置。
    const key = fingerprint(wait.id || wait.signature || wait.text || 'waiting');
    let d = dialogs.get(m);
    if (!d || d.key !== key || d.sid !== m.sid) {
      const start = +wait.at > 0 && +wait.at <= t ? +wait.at : t;
      d = { key, sid: m.sid, since: Math.max(start, Number(m.joinedAt) || 0) };
      dialogs.set(m, d);
    }
    if (!d.sent && t - d.since >= WAIT_MS && !viewed(m.sid)) {
      const hint = wait.hint || require('../../core/team-stuck-classify').preview(wait.text);
      say(team, m, wait.login ? '等待 CodeAgent 登录已满 3 分钟。请切到该成员会话，核对账号并由用户完成登录。'
        : '等待确认已满 3 分钟' + hint + '。请切到该成员会话，核对请求后手动处理。');
      d.sent = true;
    }
    return true;
  }
  function waiting(info, entry, sid) {
    const hook = entry?.agentTurnActive && deps.getPtyWait?.(sid);
    if (hook) return { id: 'hook:' + hook.at + ':' + hook.tool, text: hook.text, at: hook.at };
    const rt = entry?.pty?.runtime || info.nativeRuntime;
    const request = rt?.state === 'waiting' && rt.requests?.[0];
    if (request) return { id: request.id, text: request.params?.reason || rt.reason };
    if (require('../../core/session-attention-state').sessionNeedsUserInput(info) || info.runtimeTruth?.state === 'waiting')
      return { text: info.waitingText || info.runtimeTruth?.evidence, at: info.runtimeTruth?.observedAt };
    return null;
  }
  // 终端没有上报钩子时只检查末屏，缓存同一版输出。不能调用卡片的 read，它可能按用户设置代答。
  function screenWait(sid, entry) {
    const rev = manager.getSessionOutputRevision?.(sid) ?? entry.lastOutputAt;
    const cached = screens.get(entry);
    if (cached && cached.rev === rev && cached.pty === entry.pty) return cached.wait;
    const raw = manager.getSessionBuffer?.(sid)?.slice(-48000);
    const plain = raw && require('../../core/ansi-utils').stripAnsi(raw);
    if (!plain || (!/Navigate|Select enter|Enter to |Esc to |允许|确认|Allow once|don't ask again/i.test(plain) &&
        !require('../../core/codeagent-model-probe').NEEDS_LOGIN.test(plain))) {
      screens.delete(entry);
      return null;
    }
    const cache = { rev, pty: entry.pty };
    screens.set(entry, cache);
    cache.wait = require('../../core/hub-phone/session-chat').renderRows({
      text: raw, cols: entry.pty.cols, rows: entry.pty.rows,
    }).then(lines => {
      const bottom = lines.filter(line => line.trim()).slice(-6).join('\n');
      if (!entry.info?.lastCompletedAt && require('../../core/codeagent-model-probe').NEEDS_LOGIN.test(bottom))
        return { id: 'login', login: true };
      const menu = require('../../core/pty-choice-menu').describeMenu(lines);
      if (!menu || menu.auto) return null;
      return { id: fingerprint(menu.signature), hint: require('../../core/team-stuck-classify').preview(menu.original) };
    });
    return cache.wait;
  }
  function firstTurn(team, m, info, entry, state, t) {
    const rec = pending.get(m.sid);
    if (!rec || rec.member !== m || rec.item.state !== 'sent') return;
    const { item, at } = rec;
    if (entry !== rec.entry || m.deliveredAt || m.lastReply?.at >= at || entry?.suspendRequestedAt ||
        ['closed', 'dormant', 'suspending'].includes(info.status)) { forget(m.sid); return; }
    const screen = deps.getScreenError?.(m.sid);
    const failure = rec.failure || (!rec.done && screen?.at >= at &&
      require('../../core/team-stuck-classify').classify(screen.message, { at: screen.at, failed: true }));
    const began = Math.max(entry?.agentTurnStartedAt || 0, entry?.serveTurnStartedAt || 0, info.runStartedAt || 0);
    if (rec.done || failure || info.lastCompletedAt >= at || entry?.agentTurnFinishedAt >= at) {
      forget(m.sid);
      if (!failure || viewed(m.sid) || (rec.turn && entry?.agentTurnId && rec.turn !== entry.agentTurnId)) return;
      // 限流已有自动续跑安排，停手时由续跑服务通知一次。
      if (deps.isRatePending?.(m.sid)) return;
      let message = failure.message;
      if (failure.quota) {
        // 号池的 until 可能来自默认重试间隔，不能当成服务端给出的恢复时间。
        message += require('../../core/team-stuck-classify').quotaHint(failure.until);
      }
      say(team, m, '开工第一轮失败。' + message);
    } else if (!rec.started && began < at && state === 'idle' && t - item.sentAt >= WAIT_MS && !viewed(m.sid)) {
      say(team, m, '任务已送达 3 分钟，仍未发现开工记录。请切到成员会话核对输入和登录状态，确认未执行后再决定是否重发。');
      forget(m.sid);
    }
  }
  function check(team, m, state, t) {
    try {
      const info = manager.getSession(m.sid), entry = manager.sessions?.get(m.sid);
      if (state === 'waiting-model') return false; // 已有模型等待通知，确认后仍要观察真正的第一轮。
      if (!info || ['missing', 'dormant'].includes(state) || entry?.suspendRequestedAt) {
        if (entry) screens.delete(entry);
        dialogs.delete(m); forget(m.sid); return false;
      }
      const wait = waiting(info, entry, m.sid);
      if (wait && entry) screens.delete(entry);
      if (!wait && memberKind(info) && entry?.pty && info.agentRuntime === 'pty' && !info.runtimeBackend && !entry.confirmedExit) {
        const sid = m.sid, pty = entry.pty, screen = screenWait(sid, entry);
        if (screen) {
          screen.then(menu => {
            if (m.status !== 'active' || !team.members.includes(m) || team.leadDeletedAt || m.sid !== sid ||
                manager.sessions.get(sid) !== entry || entry.pty !== pty || screens.get(entry)?.wait !== screen ||
                entry.suspendRequestedAt || entry.confirmedExit || deps.getConfig?.()?.team?.antiStall === false ||
                (manager.getSessionOutputRevision?.(sid) ?? entry.lastOutputAt) !== screens.get(entry).rev) return;
            if (dialog(team, m, menu, t)) forget(sid);
            else firstTurn(team, m, entry.info || info, entry, manager.isAgentTurnActive(sid) ? 'running' : 'idle', t);
          }).catch(log);
          return !!dialogs.get(m);
        }
      }
      if (dialog(team, m, wait, t)) { forget(m.sid); return true; }
      firstTurn(team, m, info, entry, state, t);
    } catch { log(); }
    return false;
  }
  function prune(all = false) {
    if (all) screens = new WeakMap();
    for (const [sid, r] of pending) {
      if (all || r.member.status !== 'active' || r.member.sid !== sid || !['sending', 'sent', 'waiting-model'].includes(r.item.state)) forget(sid);
    }
  }
  const hooks = {
    tool: forget,
    failed(id, turnId, at, message, errorInfo, lastAssistantMessage) {
      event({ hubSessionId: id, turnId, failedAt: at, message, errorInfo, lastAssistantMessage }, 'error');
    },
  };
  return { track, check, prune, get hooks() { return pending.size ? hooks : undefined; } };
}

module.exports = { createStuckWatch };
