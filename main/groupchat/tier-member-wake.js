'use strict';
// 派发前唤醒休眠的目标成员（2026-12-03 按电脑配置分档）：轻载 / 标准档且低开销模式开着时，闲置的群聊成员会被自动休眠，
// 普通派发（dispatcher groupMembersForMeeting）会把休眠成员当作缺席。所以每一轮派发开跑前（dispatcher runGroupChatTurn，
// 用户发消息、重试、命令行、编排、重启续发都经过这里），先按派发器同一套规则解出这轮真正要发给的成员，只唤醒其中休眠的：
//   - 唤醒开始立刻推「正在唤醒 N 位成员…」（groupchat-member-wake，phase=start），群聊顶部横幅显示；
//   - 唤醒失败的成员给一句人话原因，其余成员照常派发；目标里一个都发不出去时，本轮直接返回这句原因（不派发、不丢话）；
//   - 唤醒期间点「停止本轮」：唤醒完不再派发；
//   - 只唤醒「档位允许成员休眠」或「本来就是被自动休眠收走」的成员：高配档、从没被自动休眠过的群聊，行为与原来逐字相同。

const { parseGroupTargets } = require('../../core/group-mentions');

const WAKE_TIMEOUT_MS = 60 * 1000;
// 被自动休眠收走的原因（闲置巡检、内存紧张）：高配档里群聊成员从不会因这两条被收，见到就说明是档位收的，切回高配后也要唤醒。
const AUTO_SUSPEND_REASONS = new Set(['idle-timeout', 'memory-pressure']);
// 因 Hub 关闭 / 重启而休眠的原因（关机收尾、进程意外退出、没记原因的旧记录）；用户手动休眠是 'user-suspend'，不在其中。
const RESTART_SUSPEND_REASONS = new Set(['', 'shutdown-cancelled', 'process-exit']);
// prepareTurn 不再按它筛选；留着给别处判断「这名成员按原生方式恢复」用。
// DSH / Claude 只在群聊发版开关打开时算（开关关时它们按终端恢复，core/card-run-mode.js groupChatMembersEnabled）。
function nativeGroupMember(meta, config) {
  if (!meta) return false;
  const acpCard = meta.runtimeBackend === 'acp' && meta.channel !== 'pty' && !meta.cardTerminal
    && (meta.codeagentRunMode === 'serve' || meta.cardRunMode === 'card');
  const structured = (meta.runtimeBackend === 'claude-stream-json' || meta.channelPrimary === 'structured') && meta.channel !== 'pty';
  if (!acpCard && !structured) return false;
  try { return require('../../core/card-run-mode').groupChatMembersEnabled(meta.kind, config || {}); } catch { return false; }
}
const REASON = {
  'no-meta': '找不到它的会话记录',
  'resume-failed': '没有恢复成功',
  timeout: '唤醒超过 60 秒没完成',
};
function reasonText(error) {
  const code = String(error && error.message || error || '');
  return REASON[code] || (code ? `唤醒出错：${code.slice(0, 80)}` : '唤醒出错');
}

// 纯函数：按派发器同一套规则（dispatcher runGroupChatTurn 的 targetMemberIds / recipientSids / @点名）解出这轮目标 sid。
// roster：醒着的成员（groupMembersForMeeting）+ 休眠成员的替身（sid、index、memberId、标题）。
// mentionOverride：正文点名能否盖过头像快照（派发器按房型算好传进来；编排房、工作流等为 false）。没传按 true（旧调用方）。
function resolveTargetSids(meeting, { targetMemberIds, recipientSids, userInput, mentionOverride = true } = {}, roster = []) {
  const subs = Array.isArray(meeting && meeting.subSessions) ? meeting.subSessions : [];
  let ids = targetMemberIds;
  if (recipientSids !== undefined) {
    try { ids = require('../../core/groupchat-recipients').memberIds(meeting, recipientSids); } catch { ids = []; }
  }
  const explicit = Array.isArray(ids) ? ids.map(x => String(x || '').toLowerCase()).filter(Boolean) : [];
  let routed = explicit.length
    ? { targets: roster.filter(m => explicit.includes(String(m.memberId || '').toLowerCase())), mentions: explicit }
    : parseGroupTargets(userInput || '', roster, meeting && meeting.participants);
  if (recipientSids !== undefined && mentionOverride !== false) {
    const mentioned = parseGroupTargets(userInput || '', roster, meeting && meeting.participants, true);
    if (mentioned.mentions.length && !mentioned.mentions.includes('all')) routed = mentioned;
  }
  return [...new Set((routed.targets || []).map(m => m.sid))].filter(sid => subs.includes(sid));
}

function createTierMemberWake({
  isEnabled = () => false,            // 档位是否允许群聊成员休眠（currentTierPolicy().groupMemberIdleMs > 0）
  getSession, loadMeta, resumeSession,
  setMeetingIdle = () => {},
  emit = () => {},                     // (channel, payload) → 推给界面
  logger = console,
  timeoutMs = WAKE_TIMEOUT_MS,
  getConfig = () => require('../../core/hub-config').getConfig(),
} = {}) {
  function enabled() { try { return isEnabled() === true; } catch { return false; } }
  function metaOf(sid) { try { return loadMeta(sid) || null; } catch { return null; } }
  const asleepNow = sid => { const s = getSession(sid); return !s || s.status === 'dormant'; };

  function dormantRoster(meeting) {
    const subs = Array.isArray(meeting && meeting.subSessions) ? meeting.subSessions : [];
    const out = [];
    subs.forEach((sid, index) => {
      if (!asleepNow(sid)) return;
      const memberId = (meeting.slotSpecs && meeting.slotSpecs[index] && meeting.slotSpecs[index].memberId) || `m${index + 1}`;
      const meta = metaOf(sid);
      const title = meta && (meta.title || meta.name);
      out.push({ sid, index, memberId, displayName: title || memberId, aliases: [memberId, title].filter(Boolean), meta });
    });
    return out;
  }

  function withTimeout(promise) {
    let timer = null;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); timer.unref?.(); })])
      .finally(() => clearTimeout(timer));
  }

  // 派发器开跑前调。返回 null = 不用管（同原来）；{ abort, reason } = 目标全都发不出去，本轮直接返回这句原因；
  // 其余返回 { woke, failed, interrupted }，interrupted 表示唤醒期间用户点了停止。
  async function prepareTurn(meeting, { targetMemberIds, recipientSids, userInput, mentionOverride = true, awakeMembers = [], restartCardSids = [],
    isInterrupted = () => false } = {}) {
    if (!meeting || !meeting.groupChat) return null;
    const dormant = dormantRoster(meeting);
    if (!dormant.length) return null;
    const tierOn = enabled();
    // 档位没开、也没有被自动休眠收走的成员：一个都不碰（高配档默认路径）。
    // 例外：因 Hub 关闭 / 重启而休眠的成员，被点名或群发时先唤醒再派发，手动休眠（user-suspend）仍按档位规则。
    //   原生成员（卡片、结构化）见 624a4711b；终端成员（#827，2026-12-16）同样唤醒——以前它们不在此列，
    //   重启后群发整条落成「当前没有在线成员，消息未发出」，要用户再点「唤醒并重发」；那个按钮走的也是同一个 resumeSession，
    //   唤醒后首条消息由 core/group-chat-watcher.js waitCliReady 等终端就绪再贴（含 Kimi 信任框等）。
    const wakeable = dormant.filter(d => {
      const reason = String(d.meta && d.meta.suspendReason || '');
      return tierOn || AUTO_SUSPEND_REASONS.has(reason)
        || (RESTART_SUSPEND_REASONS.has(reason) && !!d.meta);
    });
    if (!wakeable.length) return null;
    const targets = resolveTargetSids(meeting, { targetMemberIds, recipientSids, userInput, mentionOverride }, [...awakeMembers, ...dormant]);
    const asleep = wakeable.filter(d => targets.includes(d.sid));
    if (!asleep.length) return null;
    const meetingId = meeting.id;
    emit('groupchat-member-wake', { meetingId, phase: 'start', count: asleep.length });
    if (meeting.status === 'dormant') { try { setMeetingIdle(meetingId); } catch { /* 状态改不了也照常唤醒成员 */ } }
    const results = await Promise.allSettled(asleep.map(async d => {
      if (!d.meta) throw new Error('no-meta');
      if (!await withTimeout(Promise.resolve(resumeSession({ ...d.meta, hubId: d.sid, meetingId })))) throw new Error('resume-failed');
    }));
    const failed = [];
    results.forEach((r, i) => { if (r.status === 'rejected') failed.push({ sid: asleep[i].sid, label: asleep[i].displayName || String(asleep[i].sid).slice(0, 8), reason: reasonText(r.reason) }); });
    const woke = asleep.length - failed.length;
    // 这条话还能送到几位：目标里本来醒着的 + 刚唤醒的。
    const reachable = woke + targets.filter(sid => !asleep.some(d => d.sid === sid) && !asleepNow(sid)).length;
    let interrupted = false;
    try { interrupted = isInterrupted() === true; } catch { interrupted = false; }
    const done = { meetingId, phase: 'done', count: asleep.length, woke, reachable, interrupted, failed: failed.map(f => ({ label: f.label, reason: f.reason })) };
    emit('groupchat-member-wake', done);
    logger?.log?.(`[hardware-tier] 群聊 ${String(meetingId).slice(0, 8)} 派发前唤醒休眠成员 ${asleep.length} 位，失败 ${failed.length} 位${interrupted ? '，期间用户已停止' : ''}`);
    // 目标一个都发不出去：群里还有醒着的成员时不整轮失败，交回派发器按「休眠目标」逐个结算（卡片写原因、给「恢复后重发」，#885）；
    // 全群都没人醒着才整轮返回这句原因。
    if (reachable === 0 && !interrupted && !awakeMembers.length) return { abort: true, reason: bannerText(done).text, woke, failed };
    return { woke, failed, interrupted };
  }

  return { prepareTurn, dormantRoster };
}

// 群聊顶部横幅文字（界面侧用；纯函数便于单测）。返回 null = 收起横幅。
function bannerText(payload = {}) {
  if (payload.phase === 'start') return { level: 'info', text: `正在唤醒 ${Number(payload.count) || 0} 位成员…` };
  if (payload.interrupted) return { level: 'info', text: '已停止本轮，唤醒的成员保持运行，这条没有发出去' };
  const failed = Array.isArray(payload.failed) ? payload.failed : [];
  if (!failed.length) return null;
  const list = failed.map(f => `${f.label}（${f.reason}）`).join('、');
  if (Number(payload.reachable) > 0) return { level: 'warn', text: `${list} 没唤醒，这条已照常发给其余成员；可点开该成员会话手动恢复后再发` };
  return { level: 'error', text: `${list} 没唤醒，这条没有发出去；请点开成员会话手动恢复后再发` };
}

module.exports = { createTierMemberWake, bannerText, reasonText, resolveTargetSids, nativeGroupMember, AUTO_SUSPEND_REASONS, RESTART_SUSPEND_REASONS, WAKE_TIMEOUT_MS };
