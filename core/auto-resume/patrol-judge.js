'use strict';
// 只凭会话记录的结构 + 运行事实判；能不能自动续由 decide.js autoResumeDecision 按原因白名单定（W5），靠末句语义的几类只提醒。
//
// 输入：state（transcript-state.summarize 的结果）+ facts（运行事实，线上由主进程填；回放里能推的推、推不了的留空）：
//   now, role('lead'|'member'|null), kind（后端）, processAlive(true/false/null), interruption('hub-restart'|'cli-reopen'|null),
//   turnActive, needsInput, userInputAt, draftPending, intent（停止意图）, closed, autoResumeDisabled,
//   turnCompletedAt（Hub 收到的本回合完成事件时刻：Stop 回执 / 回合完成；0 = 没收到）, backgroundTasks（引擎报的在跑后台任务数）
// 输出：{ stalled:false, code, reason } 或
//       { stalled:true, action:'remind'|'login'|'quota', cause, label, evidence, thresholdMs, since }
//       action=remind 给「续跑」按钮；login 只提醒重新登录；quota 只显示「等额度」（交给已有额度续跑 / 换号）。
const { parseResetAt } = require('./quota-reset');
function faultFields(text, cause, at) {
  if (cause === 'rate') {
    const reset = parseResetAt(text, at);
    const delay = /请稍等半分钟再发/.test(text) ? 30000 : 0;
    return { failureClass: 'rate', tokenRate: TOKEN_RATE_RE.test(text), retryAt: reset || (delay ? at + delay : null) };
  }
  if (cause === 'quota') {
    const resetAt = parseResetAt(text, at);
    return resetAt && resetAt - at <= 32 * 86400000 ? { resetAt } : {};
  }
  if (cause !== 'api-error') return {};
  const sig = /\b5\d\d\b|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|overloaded|socket hang up|connection (?:lost|error|closed)|fetch failed/i.exec(String(text || ''));
  if (sig) return { faultSig: sig[0].toLowerCase() };
  if (classifyFailure(text) !== 'transport') return {};
  const faultSig = /超时|长时间没有回应|time(?:d)?\s*-?out/i.test(text) ? 'timeout'
    : /服务(?:繁忙|暂时不可用)|Bad Gateway|Internal Server Error|Service Unavailable/i.test(text) ? 'unavailable' : 'disconnect';
  return { faultSig };
}
const { looksLikeAskingUser, classifyFailure, TOKEN_RATE_RE } = require('./decide');

const VERSION = 'patrol-v1';
const MIN = 60_000;
// wait：说了在等外部结果的，结果常经别的渠道（公司回执、团队消息）几分钟后送到，判停线放宽到 30 分钟（回放：这类手打继续前中位空等 67 分钟以上）。
// teamWait：组队成员 / 负责人在等队友（见下方 TEAM_ROLES）；加上二次确认，约 3 小时才提醒。
const THRESHOLD = { fault: 2 * MIN, exited: 1 * MIN, normal: 5 * MIN, lead: 10 * MIN, wait: 30 * MIN, teamWait: 90 * MIN };
const USER_QUIET_MS = 10 * MIN;
// Hub 收到的回合完成事件和记录最后一条的时间差容忍（钩子与写记录不同步，通常不到 1 秒）。
const END_SLACK_MS = 5000;
const LABEL = {
  'hub-restart': 'Hub 重启', 'cli-reopen': 'CLI 重开', 'api-error': '网络或服务端错误', 'partial-reply': '回复半截',
  'not-started': '送达未开工', compact: '压缩后没接上', 'wait-lost': '等结果没叫醒', 'stage-stop': '阶段汇报后停',
  login: '需重新登录', quota: '等额度', rate: '限流',
};
// 说了在等外部结果 / 会被自动叫醒（最后一段）。
const WAIT_RE = /等.{0,24}(?:结果|回执|跑完|完成|合入|交卷|出来|到齐|回来|结束)|自动(?:叫醒|提醒|送到|通知|回报)|收到.{0,8}(?:就|再|后)(?:接着|继续)?|回来(?:查|看|再)|到时(?:候)?(?:我|再)|(?:完成|跑完|结束|出来)(?:后|之后|了)(?:我|再)|稍后(?:我|再)|过.{0,6}(?:分钟|小时)(?:后|再)/;
// 说了自己接着做却停了（只看最后一段，排除写给用户的「下一步」建议清单）。
const CONT_RE = /(?:接下来|然后|现在|马上|这就)我(?:会|将|去|来|就|先)?(?:接着|继续)?(?:做|跑|改|写|推进|处理|实现|动手|开始)|我(?:接着|继续|马上|这就)(?:做|跑|改|写|推进|处理|实现|动手|开始|干)/;
const COMPACT_CONTINUE = /\[\[hub:compact-continue\]\]\s*$/;

const tailOf = text => { const s = String(text || '').trim(); const paras = s.split(/\n\s*\n/); return paras.slice(-2).join('\n').slice(-500); };
const fmt = ms => ms >= 3600_000 ? `${Math.round(ms / 3600_000 * 10) / 10} 小时` : `${Math.max(1, Math.round(ms / MIN))} 分钟`;
const no = (code, reason) => ({ stalled: false, code, reason });
// 组队里的成员 / 负责人说「等 X 跑完、等结果」：叫醒它的通常是队友经 Hub 发来的消息（hub-team / hub session send），
// 不是本会话挂着的后台任务；30 分钟就判停是误报（2026-11-26 用户反馈：多个 SRS 对齐成员在侧栏亮 ⚠
// 「疑似停住 · 等结果没叫醒」，点进去一切正常）。所以判停线放到 teamWait，不永久沉默：真丢了叫醒照样会提醒。
// 但说了「过 N 分钟回来查 / 稍后我再看」这类自己定时回来的，没人会替它叫醒，仍按 30 分钟判（Codex 审查 11-26）。
const TEAM_ROLES = new Set(['member', 'lead']);
const SELF_TIMED_RE = /回来(?:查|看|再)|到时(?:候)?(?:我|再)|稍后(?:我|再)|过.{0,6}(?:分钟|小时)(?:后|再)|自动(?:叫醒|提醒)/;
const waitGroup = (said, role) => (TEAM_ROLES.has(role) && !SELF_TIMED_RE.test(said) ? 'teamWait' : 'wait');

function thresholdFor(group, role) {
  if (group === 'normal' && (role === 'lead' || role === 'member')) return THRESHOLD.lead;
  if (group === 'wait') return THRESHOLD.wait;
  if (group === 'teamWait') return THRESHOLD.teamWait;
  return THRESHOLD[group];
}

function judgeStall(state = {}, facts = {}) {
  const now = facts.now ?? Date.now();
  const role = facts.role || null;
  const kind = String(facts.kind || 'claude').replace(/-resume$/, '');
  if (facts.closed) return no('closed', '会话已关闭');
  if (facts.autoResumeDisabled) return no('session-disabled', '这个会话关了自动续跑');
  // 软压缩进行中（main/soft-compact-controller.js 压完会自己发「继续」）：不判停，免得两边各发一次（审查 r1 P2-2）。
  if (facts.compacting) return no('compacting', '正在压缩上下文');
  // hubExitInterrupt：「[Request interrupted by user]」是 Hub 退出那一刻 CLI 自己收尾时写的（父进程没了、CLI 跟着退出），
  // 不是用户按的停止（Issue #24）。由断了的会话判定（core/resume-candidates.js）按 Hub 退出时刻核对后传入。
  if (facts.intent || (state.lastKind === 'interrupted' && !facts.hubExitInterrupt)) return no('user-stop', '用户主动停的（按了 Esc 或主动关闭）');
  const lastAt = state.lastAt ?? null;
  const rate = state.lastKind === 'api-error' && state.errorClass === 'rate';
  if (facts.userInputAt && ((!rate && now - facts.userInputAt < USER_QUIET_MS) || (lastAt != null && facts.userInputAt > lastAt))) return no('user-active', '用户最近在这个会话里操作过');
  if (facts.draftPending) return no('draft', '输入框里有没发出去的内容');
  if (facts.needsInput) return no('needs-input', '在等授权或选择');
  if (state.lastKind === 'local-command') return no('user-active', '用户刚调过设置');
  if (lastAt == null) return no('unknown', '读不到会话记录');
  const exited = facts.processAlive === false;
  const where = facts.interruption === 'hub-restart' ? 'hub-restart' : 'cli-reopen';
  // 非 Claude 后端（Codex、Antigravity 等）：会话记录读法一期只接了 Claude，其余只判进程退出 / 启动失败。
  // HUB-H：CodeAgent 是 Claude Code 衍生、记录同格式，按 Claude 家族判。
  if (!require('../ai-kinds').isClaudeFamily(kind) && !exited) return no('backend-limited', '这个后端一期只看进程退出');
  if (facts.turnActive && !exited && (rate || state.lastKind !== 'api-error')) return no('working', '正在干活');
  if (rate && (facts.turnStartedAt > lastAt || facts.turnCompletedAt > lastAt)) return no('resolved', '失败之后又跑起来了');
  // 回合结束的硬证据：记录里的结束标记（Stop 回执 stop_hook_summary / turn_duration），或 Hub 收到的回合完成事件
  // 不早于记录最后一条（之后没有新消息、新通知进来）。没写结束原因的末条回复有它就算答完，不再当「回复半截」（内源 #163、#52 的误报）。
  const hubDone = Number(facts.turnCompletedAt) > 0 && Number(facts.turnCompletedAt) >= lastAt - END_SLACK_MS;
  const bgPending = Math.max(Number(state.bgPending) || 0, Number(facts.backgroundTasks) || 0);
  // 只认「回复没写结束原因」的半截：Hub 已收到完成事件就是答完了（有的命令行不写结束原因）；写到长度上限截断的仍算半截。
  // 结束标记 / 完成事件只说明「这一轮说完了」，不说明该做的事做完了：压缩后继续、说了等结果、说了接着做仍按末段说法判（审查 P0）。
  const lastKind = state.lastKind === 'partial-reply' && hubDone && !state.cutOff ? 'turn-end' : state.lastKind;

  let cause = null, group = 'normal', action = 'remind', evidence = '';
  switch (lastKind) {
    case 'api-error': {
      const cls = state.errorClass || 'network';
      if (cls === 'quota') { cause = 'quota'; action = 'quota'; group = 'fault'; }
      else if (cls === 'auth') { cause = 'login'; action = 'login'; group = 'fault'; }
      else { cause = rate ? 'rate' : 'api-error'; group = 'fault'; }
      evidence = rate ? '本轮限流' : `最后一条是报错：${String(state.errorText).slice(0, 80)}`;
      break;
    }
    case 'partial-reply': cause = 'partial-reply'; group = 'fault'; evidence = '回复写到一半，没有回合结束记录'; break;
    case 'interrupted': cause = where; group = 'exited'; evidence = '回答到一半时 Hub 退出，命令行随之结束；记录里的「用户中断」是命令行收尾时写的，不是你按的停止'; break;
    case 'tool-pending':
      if (!exited) return no('tool-running', '工具还在执行');
      cause = where; group = 'exited'; evidence = '工具调用没返回，CLI 进程已退出'; break;
    // Hub 退出时进程确定没了：结果 / 消息刚到、AI 还没来得及接，是被 Hub 退出带走的，按 Hub 中断判（绿区真包 E 用例 12-13）。
    case 'tool-result-unanswered':
      if (exited && where === 'hub-restart' && facts.hubExitInFlight && !state.turnEndSignal) { cause = where; group = 'exited'; evidence = '工具结果刚回来、AI 还没接着回复时 Hub 退出，命令行随之结束'; break; }
      cause = 'not-started'; evidence = '工具结果回来了，之后没有下文'; break;
    case 'message-unanswered':
      if (exited && where === 'hub-restart' && facts.hubExitInFlight && !state.turnEndSignal) { cause = where; group = 'exited'; evidence = '消息刚送达、还没开出新回合时 Hub 退出，命令行随之结束'; break; }
      cause = 'not-started'; evidence = '消息送达了，没开出新回合'; break;
    case 'notification-unanswered':
      if (state.orphanExit) { cause = where; group = 'exited'; evidence = '后台任务随上一个 Claude 进程退出，通知来了没人接'; }
      else { cause = 'wait-lost'; evidence = '后台任务的结果通知来了，没有回应'; }
      break;
    case 'compact':
      // 压缩前回合已正常结束：按回合结束那一套判（已交卷 / 等拍板 / 说了等结果），只有写了「压缩后继续」才算没接上。
      if (state.preCompactKind === 'turn-end') {
        if (looksLikeAskingUser(state.lastAssistantText)) return no('asking-user', '最后一条回复在等用户拍板');
        // 挂着后台任务压缩的：进程没了就没人接结果（同回合结束分支）。
        if (bgPending > 0 && (exited || facts.interruption)) { cause = facts.interruption ? where : 'cli-reopen'; group = 'exited'; evidence = `挂着 ${bgPending} 个后台任务，进程已经没了`; break; }
        if (COMPACT_CONTINUE.test(String(state.lastAssistantText || '').trim())) { cause = 'compact'; evidence = '写了压缩后继续的标记，压缩完没接上'; break; }
        if (WAIT_RE.test(tailOf(state.lastAssistantText)) && !(bgPending > 0)) {
          cause = 'wait-lost'; group = waitGroup(tailOf(state.lastAssistantText), role);
          evidence = group === 'teamWait' ? '组队中说了在等队友结果，压缩后很久没被叫醒' : '说了在等结果，压缩后没有能叫醒它的后台任务'; break;
        }
        return no('delivered', '压缩前回合已正常结束（已交卷）');
      }
      cause = 'compact'; evidence = '回合中途压缩，之后没有接着干'; break;
    case 'turn-end': {
      const said = tailOf(state.lastAssistantText);
      if (looksLikeAskingUser(state.lastAssistantText)) return no('asking-user', '最后一条回复在等用户拍板');
      if (bgPending > 0) {
        if (exited || facts.interruption) { cause = facts.interruption ? where : 'cli-reopen'; group = 'exited'; evidence = `挂着 ${bgPending} 个后台任务，进程已经没了`; break; }
        return no('waiting-background', `挂着 ${bgPending} 个后台任务，进程还在，正常等待`);
      }
      // 软压缩标记先于其他说法判：软压缩收尾的回合必带 Stop 回执，标记写了就是要压缩后接着干。
      if (COMPACT_CONTINUE.test(String(state.lastAssistantText || '').trim())) { cause = 'compact'; evidence = '写了压缩后继续的标记，之后没接上'; break; }
      if (WAIT_RE.test(said)) {
        cause = 'wait-lost'; group = waitGroup(said, role);
        evidence = group === 'teamWait' ? '组队中说了在等队友结果，很久没被叫醒' : '说了在等结果 / 会被叫醒，但没挂着能叫醒它的后台任务'; break;
      }
      if (CONT_RE.test(said)) { cause = 'stage-stop'; evidence = '说了自己接着做，回合却结束了'; break; }
      return no('delivered', '回合正常结束，没有挂着的事（已交卷）');
    }
    default: return no('not-stalled', '');
  }
  const thresholdMs = rate ? 0 : thresholdFor(group, role);
  const idle = now - lastAt;
  if (idle < thresholdMs) return no('below-threshold', `停了 ${fmt(idle)}，还没到 ${fmt(thresholdMs)} 的判停线`);
  // 自动续跑（W5）要用的两样：报错属于哪一类、回复半截是不是被截断 / 拒答（这两种原样续跑还会停在同一处）。
  const extra = cause === 'api-error' ? { failureClass: classifyFailure(state.errorText) } : cause === 'partial-reply' ? { cutOff: !!state.cutOff } : {};
  const fields = cause === 'rate' && state.rate ? state.rate : faultFields(state.errorText, cause, lastAt);
  return { stalled: true, action, cause, label: LABEL[cause], evidence, thresholdMs, since: lastAt, idleMs: idle, idleText: fmt(idle), version: VERSION, ...extra, ...fields };
}

// Codex / DSH 等非 Claude 后端（W5）：不读会话记录，只凭 Hub 收到的结构化事件判——
//   facts.lastFailure = { at, message, word }：最近一次「本轮失败」事件（Codex 的 task_complete 报错、DSH 的 turn/end 失败等，
//   主进程在广播 turn-failed-event 时记下；word 是对话结果计数的失败固定词）；
//   facts.turnStartedAt / turnCompletedAt：本会话最近一次开工 / 答完的时刻，晚于失败就说明之后又跑起来了。
// 进程退出（CLI 退回系统终端）由错误提示上的「重启并重发」负责，这里不判（W5 第二步再接）。
function judgeStructured(facts = {}) {
  const now = facts.now ?? Date.now();
  if (facts.closed) return no('closed', '会话已关闭');
  if (facts.autoResumeDisabled) return no('session-disabled', '这个会话关了自动续跑');
  // 软压缩进行中（main/soft-compact-controller.js 压完会自己发「继续」）：不判停，免得两边各发一次（审查 r1 P2-2）。
  if (facts.compacting) return no('compacting', '正在压缩上下文');
  if (facts.intent) return no('user-stop', '用户主动停的');
  const f = facts.lastFailure;
  const at = Number(f && f.at) || 0;
  if (!at) return no('no-failure', '没有收到失败事件');
  const cls = classifyFailure(f.message, f.word);
  if (facts.userInputAt && ((cls !== 'rate' && now - facts.userInputAt < USER_QUIET_MS) || facts.userInputAt > at)) return no('user-active', '用户最近在这个会话里操作过');
  if (facts.draftPending) return no('draft', '输入框里有没发出去的内容');
  if (facts.needsInput) return no('needs-input', '在等授权或选择');
  if (facts.turnActive && facts.processAlive !== false) return no('working', '正在干活');
  if (Number(facts.turnStartedAt) > at + END_SLACK_MS || Number(facts.turnCompletedAt) > at + END_SLACK_MS) return no('resolved', '失败之后又跑起来了');
  if (cls === 'rate') {
    if (facts.turnStartedAt > at || facts.turnCompletedAt > at) return no('resolved', '失败之后又跑起来了');
    return { stalled: true, action: 'remind', cause: 'rate', label: LABEL.rate, evidence: '本轮限流',
      thresholdMs: 0, since: at, idleMs: now - at, idleText: fmt(now - at), version: VERSION,
      structured: true, ...(f.rate || faultFields(f.message, 'rate', at)) };
  }
  const action = cls === 'login' ? 'login' : cls === 'quota' ? 'quota' : 'remind';
  const cause = action === 'remind' ? 'api-error' : action;
  const idle = now - at;
  if (idle < THRESHOLD.fault) return no('below-threshold', `停了 ${fmt(idle)}，还没到 ${fmt(THRESHOLD.fault)} 的判停线`);
  return { stalled: true, action, cause, label: LABEL[cause], evidence: `本轮失败：${String(f.message || '').slice(0, 80)}`, thresholdMs: THRESHOLD.fault,
    since: at, idleMs: idle, idleText: fmt(idle), version: VERSION, structured: true, failureClass: cls, ...faultFields(f.message, cause, at) };
}

module.exports = { judgeStall, judgeStructured, faultFields, VERSION, THRESHOLD, LABEL, WAIT_RE, CONT_RE };
