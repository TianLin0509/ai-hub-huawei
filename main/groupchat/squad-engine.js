'use strict';
// 群聊「小队模式」引擎（2026-11-19）。
// 用户消息只发负责人 → 负责人回答里的派工块 → 按「依次/同时」叫醒成员 → 成员答完自动交回负责人
// → 负责人再派或直接答复用户。每次用户发话后最多连续派工 maxRounds 轮，到了停下等用户。
// 配置存在 <Hub 数据目录>/squad/<群 id>.json，不改群聊对象；关掉小队模式后群聊照旧。
// 运行状态只在内存：Hub 重启后小队停在原地，用户回话给负责人即可接着做，不自动续派。
// 负责人掉线（R46）：停下时记住这一棒要交给负责人的原文，界面给「重启负责人并继续」，一键重启并重发同一棒。
// Leader offline (R46): keep the pending leader input; the strip offers one click to restart the leader and resend it.
const fs = require('fs');
const path = require('path');
const P = require('../../core/squad-protocol');
// 唤醒前内存闸门拦下时的原因码（core/squad-wake-gate.js，#3079）。
const LOW_MEMORY = 'member_wake_low_memory';

function createSquadEngine(deps) {
  const {
    getHubDataDir, meetingManager, getDispatcher, getMembers, ensureMemberReady,
    interruptMeetingTurn = () => {}, getOrchestrator = () => null, sendToRenderer = () => {}, logger = console,
    restartSession = null, leaderNeedsRestart = () => true,
    // 负责人会话此刻在不在内存里（休眠的不在）：休眠的负责人不能「重启」，按会话记录唤醒就是重新起进程（#3079 审查）。
    isSessionLive = () => true,
    // 每一棒的上限（负责人 #1363 B，2026-12-10 定）：负责人 20 分钟、成员 30 分钟。到时派发器落「等待回答超时」：
    // 成员超时按失败交回负责人；负责人超时小队停下并在群里说明。没有上限时，提交没被接收的一棒会永远停在「进行中」（#69）。
    // 成员这一棒的上限改由小队设置里的「成员每棒时限」决定（#1155，默认 30 分钟不变）；这里显式传值时以传值为准（单测缩短用）。
    leaderTurnTimeoutMs = P.LEADER_TURN_TIMEOUT_MS, memberTurnTimeoutMs = null,
  } = deps;
  const memberLimitMs = cfg => (Number(memberTurnTimeoutMs) > 0 ? Number(memberTurnTimeoutMs)
    : (Number(cfg?.memberTurnMinutes) > 0 ? cfg.memberTurnMinutes * 60_000 : P.MEMBER_TURN_TIMEOUT_MS));
  let frozen = false;
  const runs = new Map();          // meetingId → { token, abort, status, round, maxRounds, steps, note }
  const parseTargets = require('./dispatcher')._parseGroupTargets;

  const file = id => path.join(getHubDataDir(), 'squad', `${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
  function config(id) {
    try { return P.normalizeConfig(JSON.parse(fs.readFileSync(file(id), 'utf8'))); }
    catch { return P.normalizeConfig(null); }
  }
  function saveConfig(id, value) {
    const next = P.normalizeConfig(value);
    fs.mkdirSync(path.dirname(file(id)), { recursive: true });
    const tmp = `${file(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, file(id));
    return next;
  }
  function members(meeting) {
    // 会话标题常被自动起成「成员 2 · 群聊 · <问题前 20 字>」，界面与提示词只用第一段（真机验收 2026-11-19）。
    return (getMembers(meeting) || []).map(m => ({ ...m, label: String(m.displayName || m.memberId).split(' · ')[0].trim() || m.memberId }));
  }
  function leaderOf(meeting, cfg) {
    const list = members(meeting);
    return list.find(m => m.memberId === cfg.leaderMemberId) || null;
  }
  function publicRun(run) {
    if (!run) return null;
    const { token, abort, pending, recover, overruns, background, quitting, ...rest } = run;
    void token; void abort;
    const recoverable = run.status === 'error' && !!pending && !!recover;
    // 超过每棒时限、仍在干活、正在自动续等的成员（#1155）：进度条只读显示。
    const open = Object.entries(overruns || {}).map(([memberId, o]) => [memberId,
      { label: o.label, elapsedMs: o.elapsedMs, autoUntil: o.autoUntil }]);
    return { ...rest, steps: rest.steps.map(step => ({ ...step })), recoverable,
      ...(open.length ? { overruns: Object.fromEntries(open) } : {}),
      // 说完了、在等自己开的后台任务的成员（#3144）。
      ...(Object.keys(background || {}).length ? { background: { ...background } } : {}),
      ...(recoverable ? { recoverMode: recover.mode, restartLeader: recover.mode !== 'resend' } : {}) };
  }
  function view(id) {
    const meeting = meetingManager.getMeeting(id);
    const cfg = config(id);
    const leader = meeting && cfg.enabled ? leaderOf(meeting, cfg) : null;
    const roster = meeting && meeting.groupChat
      ? members(meeting).map(m => ({ memberId: m.memberId, label: m.label, index: m.index, kind: m.kind || '', model: m.model || '' })) : [];
    return { meetingId: id, config: cfg, leaderLabel: leader ? leader.label : '', members: roster, run: publicRun(runs.get(id)) };
  }
  function emit(id) {
    try { sendToRenderer('squad:changed', view(id)); }
    catch (error) { logger.warn?.('[squad] notify renderer failed:', error.message); }
  }
  function note(id, turnNum, text) {
    try {
      const orch = getOrchestrator(id);
      if (orch && turnNum) orch.appendSystemNote(turnNum, text, { kind: 'squad' });
    } catch (error) { logger.warn?.('[squad] note failed:', error.message); }
  }
  // 「没等到哪几件」已写进群里（或用户停了小队）：清掉这一棒记着的名单。Hub 正在退出时没写成，留着，再打开时补写（#3144）。
  function clearBackgroundMark(id, sid, attemptId = '') { // 知道是哪一棒就只清那一棒
    if (frozen || !sid) return;
    try {
      const orch = getOrchestrator(id);
      for (const a of Object.values(orch?.state?.attempts || {})) if (a?.sid === sid && a.backgroundWaiting && (!attemptId || a.attemptId === attemptId)) orch.updateAttempt(a.attemptId, { backgroundWaiting: null }, 'attempt_background_wait');
    } catch (error) { logger.warn?.('[squad] background mark clear failed:', error.message); }
  }
  // 群聊卡片上的正文（回答文件）优先：成员把详细回答和派工块写进回答文件、聊天里只给摘要时，
  // 也按群里看到的那份来读；卡片还没内容才退回聊天里的最终回复。
  function cardText(id, result, sid) {
    try {
      const n = Number(result?.turnNum);
      const msg = n && (getOrchestrator(id)?.state?.messages || []).find(m => m && m.role === 'assistant'
        && m.sid === sid && Number(m.turnNum) === n && !m.supplementReply && m.status !== 'progress_update');
      return String(msg?.content || '').trim();
    } catch { return ''; }
  }
  function textOf(result, sid, id) {
    const item = (result?.results || []).find(r => r && r.sid === sid);
    if (!item || !['completed', 'manual_extracted'].includes(item.status || 'completed')) return '';
    return (id && cardText(id, result, sid)) || String(item.text || '');
  }
  // 负责人这一棒要读的几份正文：回答文件（卡片）在前，CLI 最终回复在后，去重去空。
  // #1686：负责人把结论写进回答文件、派工块只写在之后的聊天回复里时，只读回答文件会漏掉派工。
  function leaderTexts(result, sid, id) {
    const item = (result?.results || []).find(r => r && r.sid === sid);
    if (!item || !['completed', 'manual_extracted'].includes(item.status || 'completed')) return [];
    const list = [id ? cardText(id, result, sid) : '', String(item.text || '').trim()];
    return list.filter((t, i) => t && list.indexOf(t) === i);
  }
  // 先看回答文件，里面没有派工块再看 CLI 回复；回答文件里写了派工块时仍以它为准（老行为不变）。
  // #2263：两份里先找正式【派工】，都没有才回落到不带【】的「派工 / 分工」标题，免得回答文件里的「## 分工」摘要压过 CLI 回复里的正式块。
  function leaderPlan(result, sid, id, resolve) {
    const texts = leaderTexts(result, sid, id);
    for (const allowBare of [false, true]) {
      for (const text of texts) {
        const plan = P.parseDispatch(text, resolve, { allowBare });
        if (plan) return plan;
      }
    }
    return null;
  }
  function failed(result, sid, id) {
    if (!result || result.status !== 'completed') return result?.reason || result?.status || '派发失败';
    if (result.interrupted) return '已停止';
    const item = (result.results || []).find(r => r && r.sid === sid);
    if (!item) return '没有收到回答';
    if (['completed', 'manual_extracted'].includes(item.status || 'completed') && textOf(result, sid, id).trim()) return '';
    if (['completed', 'manual_extracted'].includes(item.status || 'completed')) return '交回的内容是空的';
    // 没送到它手里的两种（终端没接收、在等你确认模型）按代码认，停下的说明要点名是谁（#1363 A/C）。
    if (['submission_not_received', 'model_confirmation_timeout'].includes(item.failure?.code)) return item.failure.code;
    return item.reason || item.status || '没有收到回答';
  }

  function configure(id, patch = {}) {
    const meeting = meetingManager.getMeeting(id);
    if (!meeting || !meeting.groupChat) throw new Error('只有群聊能开小队模式');
    const list = members(meeting);
    const current = config(id);
    const next = { ...current, ...patch };
    if (next.enabled) {
      const conflict = P.conflict(meeting);
      if (conflict) throw new Error(conflict);
      if (list.length < 2) throw new Error('小队至少要两位成员：一位负责人，加至少一位干活的成员');
      if (!list.some(m => m.memberId === next.leaderMemberId)) next.leaderMemberId = list[0].memberId;
      if (!current.enabled) next.previousParticipants = Array.isArray(meeting.participants) ? meeting.participants.slice() : null;
    } else {
      stop(id, { quiet: true });
    }
    const saved = saveConfig(id, next);
    emit(id);
    const leader = saved.enabled ? list.find(m => m.memberId === saved.leaderMemberId) : null;
    return { ok: true, ...view(id), leaderIndex: leader ? leader.index : null };
  }

  function stop(id, { quiet = false } = {}) {
    const run = runs.get(id);
    if (!run || ['done', 'stopped', 'limit', 'error'].includes(run.status)) return false;
    run.abort = true;
    run.status = 'stopped';
    run.note = '已停止小队';
    run.overruns = null;          // 「自动续等」状态随小队停下一起收起（#1155）
    run.background = null;
    for (const step of run.steps) if (['waiting', 'running'].includes(step.state)) step.state = 'stopped';
    if (!quiet) {
      try { interruptMeetingTurn(id, { reason: 'squad_stop' }); }
      catch (error) { logger.warn?.('[squad] interrupt failed:', error.message); }
      note(id, run.turnNum, '你已停止小队：成员不再接力，负责人等你下一句话。');
    }
    emit(id);
    return true;
  }

  // 用户在群里发话（groupchat:turn）。小队没开、或这句话 @ 了别的成员、或是工作流内部派发：照常走。
  async function userTurn(id, args, base) {
    const meeting = meetingManager.getMeeting(id);
    const cfg = config(id);
    if (frozen || !meeting || !meeting.groupChat || !cfg.enabled || args?.silent || args?.workflowRun || P.conflict(meeting)) return base(id, args);
    const list = members(meeting);
    const leader = leaderOf(meeting, cfg);
    if (!leader) return base(id, args);
    const text = String(args.userInput || '');
    // 只有开头就 @ 某位成员（「@m3 你看下」）才算绕过负责人直接找他；句中的 @ 是在跟负责人
    // 交代分工（真机验收 2026-11-19：「先让 @m2 …再让 @m3 …」被当成直达，负责人被跳过）。
    const opening = /^\s*@[^\s@，,：:]+/.exec(text);
    const direct = opening ? parseTargets(opening[0], list, [], true) : { mentions: [] };
    if (direct.mentions.length && !direct.mentions.every(mid => mid === leader.memberId)) return base(id, args);
    stop(id, { quiet: true });                 // 新的一句话 = 新的一次小队任务
    const run = { token: Symbol('squad'), abort: false, status: 'leader', round: 0, maxRounds: cfg.maxRounds, memberLimitMs: memberLimitMs(cfg),
      leaderMemberId: leader.memberId, leaderLabel: leader.label, steps: [], note: `${leader.label} 正在理解需求`, startedAt: Date.now() };
    runs.set(id, run);
    emit(id);
    const leaderInput = P.leaderPrompt(text, { members: list, leaderMemberId: leader.memberId, maxRounds: cfg.maxRounds });
    run.pending = { kind: 'leader', input: leaderInput };
    let result;
    try {
      // 负责人可能已休眠：先唤醒（普通群聊的头像路由会把休眠成员当缺席，这条路径不会自动唤醒）。
      try { await ensureMemberReady(meeting, leader.memberId); }
      catch (error) {
        logger.warn?.('[squad] wake leader failed:', error.message);
        // 内存不够没唤醒（#3079 审查 P1-1）：就地停下说明原因，不交给派发器再唤醒一次（那条路不经内存闸门）。
        if (error && error.code === LOW_MEMORY) { halt(id, run, LOW_MEMORY); return { status: 'error', reason: P.reasonText(LOW_MEMORY), turnNum: null }; }
      }
      // 唤醒负责人期间点了停止、或关了群（#3079 审查 P1-2）：不再发出。
      if (!alive(id, run)) return { status: 'error', cancelledBeforeDispatch: true, reason: '已停止本轮', turnNum: null };
      result = await base(id, {
        ...args,
        shouldDispatch: () => alive(id, run) && (typeof args.shouldDispatch !== 'function' || args.shouldDispatch()),
        turnTimeoutMs: leaderTurnTimeoutMs,
        ...modelWaitHooks(id, run, () => leader.label),
        recipientSids: undefined,                 // 不走「头像 + 句中 @」路由：提示词里有 @m2 这类示例
        targetMemberIds: [leader.memberId],
        userInput: leaderInput,
        displayUserInput: typeof args.displayUserInput === 'string' ? args.displayUserInput : text,
      });
    } catch (error) {
      if (runs.get(id) === run) halt(id, run, error.message, { noteTurn: null });
      throw error;
    }
    if (runs.get(id) === run && !run.abort) {
      run.turnNum = result?.turnNum || null;
      continueFrom(id, run, result).catch(error => {
        logger.warn?.('[squad] run failed:', error.message);
        if (runs.get(id) === run) { run.status = 'error'; run.note = error.message; emit(id); }
      });
    }
    return result;
  }

  const alive = (id, run) => !frozen && runs.get(id) === run && !run.abort;
  // 「在等你确认模型」（复审 a73433f11 P0-2）：等的时候进度条点名；发出去了就换回原来的说明。
  function modelWaitHooks(id, run, labelOf) {
    let saved = null;
    const waiting = new Map();     // memberId → 显示名：同时派工时各记各的
    const show = () => {
      run.note = `${[...waiting.values()].join('、')} 在等你确认模型：点它卡片上的「打开 CLI」选好模型（3 分钟没选这一棒就不发了）`;
      emit(id);
    };
    return {
      onModelWait: ({ memberId } = {}) => {
        if (!alive(id, run)) return;
        if (saved === null) saved = run.note || '';
        waiting.set(memberId || '', labelOf(memberId));
        show();
      },
      onSubmission: ({ memberId } = {}) => {
        if (saved === null || !alive(id, run) || !waiting.delete(memberId || '')) return;
        if (waiting.size) { show(); return; }
        run.note = saved; saved = null;
        emit(id);
      },
    };
  }

  // 成员这一棒到了时限、却还在干活（#1155）：派发器自动续等（最长到时限的 3 倍），不问用户；
  // 进度条只读显示「仍在干活，自动续等至 HH:MM」，这一棒结束时收起。
  function autoExtendHooks(id, run) {
    return {
      squadMember: true,
      onAutoExtend: info => {
        if (!info?.memberId || !alive(id, run)) return;
        run.overruns = run.overruns || {};
        const label = run.steps.find(s => s.memberId === info.memberId)?.label || info.label || info.memberId;
        run.overruns[info.memberId] = { label, elapsedMs: Number(info.elapsedMs) || 0, autoUntil: Number(info.autoUntil) || 0 };
        emit(id);
      },
      squadRunKey: `${id}:${run.startedAt}`,
      // 到时限已按部分结果交回，之后它们才回来：群里说一声，不打断负责人。
      onBackgroundLate: ({ memberId, label, tasks = [] } = {}) => {
        note(id, run.turnNum, `@${run.steps.find(s => s.memberId === memberId)?.label || label || memberId} 的后台任务已回来（${P.nameTasks(tasks)}），可点开它的会话看结果。`);
      },
      onBackgroundWait: ({ memberId, wait } = {}) => {
        if (!memberId || (wait ? !alive(id, run) : !run.background?.[memberId])) return;
        run.background = { ...(run.background || {}) };
        if (wait) run.background[memberId] = { label: run.steps.find(s => s.memberId === memberId)?.label || memberId, ...wait };
        else delete run.background[memberId];
        if (alive(id, run)) emit(id);
      },
      onAutoExtendEnd: info => {
        if (!info?.memberId || !run.overruns?.[info.memberId]) return;
        delete run.overruns[info.memberId];
        if (alive(id, run)) emit(id);
      },
    };
  }

  // 负责人这一棒没接住：停下、就地说明，并留下「接着做」的入口（不自动重试，避免反复重启卡死）。
  // Leader leg failed: stop, explain in place and keep a resume entry (no auto retry, so it cannot loop on restarts).
  function halt(id, run, reason, { noteTurn } = {}) {
    const mode = P.leaderRecoverMode(reason);
    run.status = 'error';
    run.haltedAt = Date.now();
    // 输入框残留：CLI 还活着也要重启（不然按 CLI 状态判断会跳过重启，又发进同一个塞着旧文字的输入框）。
    run.recover = run.pending ? { mode, ...(P.leaderInputResidual(reason) ? { forceRestart: true } : {}) } : null;
    const why = P.reasonText(reason);
    const where = run.round ? `第 ${run.round}/${run.maxRounds} 轮验收` : '理解需求';
    const who = P.leaderMissText(run.leaderLabel, reason);
    run.note = who ? `${who}，小队停在${where}；${P.leaderMissHint(reason)}`
      : !run.recover
      ? `负责人没有给出回答（${why}），小队已停下。`
      : mode === 'restart-resend' && run.recover.forceRestart
        ? `负责人 ${run.leaderLabel} 的终端输入框里留着上次没发出去的文字、自动没清掉，小队停在${where}；点「重启负责人并继续」会换一个干净的终端接着做（对话记录和已完成的成员结果都保留）。`
      : mode === 'restart-resend'
        ? `负责人 ${run.leaderLabel} 的 CLI 掉线了（${why}），小队停在${where}；点「重启负责人并继续」即可接着做，已完成的成员结果都保留。`
        : mode === 'restart-only'
          ? `负责人 ${run.leaderLabel} 这一棒没有结果（${why}），可能还在跑或没收到，小队已停下；可点「重启负责人」结束它这一轮，重启后不会自动重发，看一眼负责人会话后回话即可继续。`
          : `负责人没有给出回答（${why}），小队已停下；点「重新交给负责人」重试，或查看负责人会话后回话。`;
    if (noteTurn !== null) note(id, noteTurn || run.turnNum, run.note);
    emit(id);
  }

  // 群聊「抢救 → 回退上一轮」之后：停下待续的小队任务作废（它要重发的那一棒属于已撤的对话），收起「重启负责人并继续」入口。
  // After the group-chat rescue rolls back a turn, a halted squad run can no longer resume: drop its resume entry.
  function discardRecovery(id) {
    const run = runs.get(id);
    if (!run || run.status !== 'error' || (!run.recover && !run.pending)) return false;
    run.recover = null;
    run.pending = null;
    run.status = 'stopped';
    run.note = '已回退上一轮，小队这次任务不再接着做；重新发话即可。';
    emit(id);
    return true;
  }

  // 「重启负责人并继续」/「重新交给负责人」：立刻返回，后台重启并重发停下时那一棒，再接着原来的轮次走。
  // Resume button: returns at once; restarts the leader in the background, resends the pending leg and continues the same run.
  function resume(id) {
    const run = runs.get(id);
    if (frozen || !run || run.status !== 'error' || !run.pending || !run.recover) throw new Error('现在没有停下待接着做的小队任务');
    const meeting = meetingManager.getMeeting(id);
    const leader = meeting && members(meeting).find(m => m.memberId === run.leaderMemberId);
    if (!leader) throw new Error('负责人已不在群里，请重新设置小队负责人');
    const mode = run.recover.mode;
    const forceRestart = run.recover.forceRestart === true;
    const haltedAt = run.haltedAt || 0;
    run.recover = null;
    run.status = 'leader';
    run.resumes = (run.resumes || 0) + 1;
    run.note = mode === 'resend' ? `正在重新交给 ${run.leaderLabel}` : `正在重启负责人 ${run.leaderLabel}…`;
    emit(id);
    (async () => {
      let result, restarted = false;
      try {
        // restart-only：负责人可能还在跑，一律重启结束它这一轮；restart-resend：按 CLI 真实状态判断，用户已手动重启好的不再重启。
        // restart-only always restarts to end a possibly running turn; restart-resend checks the real CLI state first.
        const asleep = !!leader.sid && !isSessionLive(leader.sid);
        const needRestart = !asleep && (mode === 'restart-only'
          || (mode === 'restart-resend' && leader.sid && (forceRestart || await leaderNeedsRestart(leader.sid, { haltedAt }))));
        if (needRestart) {
          if (typeof restartSession !== 'function') throw new Error('Hub 未提供会话重启能力');
          const fresh = await restartSession(leader.sid);
          // 首轮还没绑定会话记录时不能安全重启（不丢对话，但重启被拒）：输入框残留这种情况说清楚怎么手动处理（#1372 P2-2）。
          if (fresh?.error === 'native-session-id-missing' && forceRestart) throw new Error('负责人这一轮还没绑定会话记录，不能安全重启；请到负责人的终端里删掉输入框里的旧文字，再点「重新交给负责人」');
          if (!fresh || fresh.ok === false) throw new Error(fresh?.message || '重启没有成功');
          restarted = true;
        }
        try { await ensureMemberReady(meeting, leader.memberId); }
        catch (error) {
          logger.warn?.('[squad] wake leader after restart failed:', error.message);
          if (error && error.code === LOW_MEMORY) throw new Error(P.reasonText(LOW_MEMORY));
          // 休眠的负责人没唤醒成：交给下面的恢复失败处理（保留重试入口），不能报「已重启」（#3079 第 2 轮审查）。
          if (asleep) throw new Error(P.reasonText('member_wake_failed'));
        }
        if (asleep) restarted = true;   // 唤醒成功 = 新进程，上一轮已随休眠结束
        if (!alive(id, run)) return;
        if (mode === 'restart-only') {
          // 不确定上一棒有没有送到：只重启、不重发，交给用户看过负责人会话后回话（R46 审查 P1-2）。
          // Unknown delivery: restart only, no resend; the user replies after checking the leader session.
          run.status = 'stopped';
          run.note = `负责人 ${run.leaderLabel} 已重启。上一棒是否送到不确定，没有自动重发；看一眼负责人会话后回话即可继续。`;
          note(id, run.turnNum, run.note);
          emit(id);
          return;
        }
        run.note = `${run.leaderLabel} 已就绪，正在接着做`;
        emit(id);
        const input = P.resumePrompt(run.pending.input, { restarted: restarted || mode === 'restart-resend' });
        // 第一棒的原文是整段负责人协议，群里只放一行说明，全文只发给负责人；验收棒照常显示交回卡片。
        // The first leg is the full leader protocol: the chat card shows one line, the full text goes to the leader only.
        // 没重启就别说「会话重启后」（复审 a73433f11 P1-3）。
        const card = run.pending.kind === 'leader'
          ? `Hub 重发给负责人 @${run.leaderLabel}：${restarted ? '会话重启后，' : ''}把你的需求原样再交给它` : input;
        result = await getDispatcher().dispatchGroupChatTurn(id, {
          shouldDispatch: () => alive(id, run),
          userInput: card,
          turnTimeoutMs: leaderTurnTimeoutMs,
          ...modelWaitHooks(id, run, () => run.leaderLabel),
          perMemberInput: { [leader.memberId]: input },
          targetMemberIds: [leader.memberId],
          appendUserMessage: false,
          dispatchMode: 'squad',
          workflowRun: { kind: 'squad-notice', runId: `squad-${run.startedAt}-${run.round}-resume-${run.resumes}`, stepIndex: 80 + run.round, attempt: run.resumes + 1 },
        });
      } catch (error) {
        logger.warn?.('[squad] resume leader failed:', error.message);
        if (alive(id, run)) {
          run.status = 'error';
          // 输入框残留要强制重启的，再点一次照样强制（首轮没绑会话记录、只能手动清的除外）。
          run.recover = { mode: mode === 'resend' ? 'restart-resend' : mode, ...(forceRestart && !/还没绑定会话记录/.test(error.message) ? { forceRestart: true } : {}) };
          run.haltedAt = Date.now();
          run.note = `重启负责人没有成功（${P.reasonText(error.message)}）；可以再点一次，或打开负责人会话看看。`;
          note(id, run.turnNum, run.note);
          emit(id);
        }
        return;
      }
      if (!alive(id, run)) return;
      await continueFrom(id, run, result);
    })().catch(error => {
      logger.warn?.('[squad] resume run failed:', error.message);
      if (alive(id, run)) { run.status = 'error'; run.note = error.message; emit(id); }
    });
    return { ok: true, ...view(id) };
  }

  // Hub 退出排空时调用：所有小队就地停下，不再派下一棒、不再交回（不发 ESC，退出链自己收尾 PTY）。
  function freeze() {
    frozen = true;
    // 因退出停下的：没等到的名单留着（就算退出又被取消），群里没写过，下次打开时补写。
    for (const [id, run] of runs) if (stop(id, { quiet: true })) run.quitting = true;
  }
  // 退出被取消（窗口拒绝关闭、有会话没收尾）：恢复接活；冻结时停下的那次小队不自动续，用户再发话即可。
  function unfreeze() { frozen = false; }

  async function continueFrom(id, run, leaderResult) {
    let result = leaderResult;
    for (;;) {
      if (!alive(id, run)) return;
      const meeting = meetingManager.getMeeting(id);
      if (!meeting) return;
      const list = members(meeting);
      const leader = list.find(m => m.memberId === run.leaderMemberId);
      // 用户点了「停止本轮」：就地停下，不进错误恢复态、不给重发按钮（R46 审查 P1-1，与 R38 一致）。
      // The user pressed Stop: halt quietly; no error state and no resend button (R46 review P1-1, same as R38).
      const leaderItem = leader && (result?.results || []).find(r => r && r.sid === leader.sid);
      if (result?.interrupted || leaderItem?.status === 'interrupted') { stop(id, { quiet: true }); return; }
      const leaderFailure = leader ? failed(result, leader.sid, id) : '负责人不在群里';
      if (leaderFailure) {
        // 「负责人不在群里」重启也救不了：不留接着做的入口。A leader removed from the group cannot be resumed.
        if (!leader) run.pending = null;
        halt(id, run, leaderFailure, { noteTurn: result?.turnNum || run.turnNum });
        return;
      }
      run.pending = null;
      if (result?.turnNum) run.turnNum = result.turnNum;
      const selfTokens = new Set();   // 负责人把自己也写进派工块（「@m1：我来汇总」）：不算没对上人
      const resolve = token => {
        const r = parseTargets('@' + token, list, [], true) || {};
        // @all/@全部/@所有人 或一次对上多个人：派工块要求一人一行，这里不猜，按跳过提示负责人写具体成员（复审补点）
        if ((r.mentions || []).includes('all') || (r.targets || []).length !== 1) return null;
        const hit = r.targets[0];
        if (hit?.memberId === leader.memberId) selfTokens.add(token);
        return hit && hit.memberId !== leader.memberId ? { memberId: hit.memberId, label: hit.label || hit.displayName } : null;
      };
      const plan = run.round >= run.maxRounds ? null : leaderPlan(result, leader.sid, id, resolve);
      if (plan) plan.skipped = plan.skipped.filter(token => !selfTokens.has(token));
      if (plan && plan.skipped.length) {
        note(id, run.turnNum, `派工里的 @${plan.skipped.join('、@')} 没对上群成员或没写任务，已跳过。`);
      }
      // 一条都没对上人：告诉负责人现在都有谁，让它重派，不静悄悄结束（#3182）。算一轮；连着两次还对不上就停。
      const unmatched = plan && !plan.tasks.length && plan.skipped.length && !run.unmatchedOnce ? plan.skipped : null;
      const gaveUp = !unmatched && !!run.unmatchedOnce && !!plan?.skipped.length && !plan.tasks.length;
      run.unmatchedOnce = !!unmatched;
      if ((!plan || !plan.tasks.length) && !unmatched) {
        run.status = run.round >= run.maxRounds ? 'limit' : 'done';
        run.note = run.status === 'limit'
          ? `已连续派工 ${run.maxRounds} 轮，小队先停下等你；回复负责人即可继续。`
          : gaveUp ? '派工还是没对上人，已停下；请直接告诉负责人派给谁' : (run.round ? '负责人已验收并答复' : '负责人直接答复，没有派工');
        if (run.status === 'limit') note(id, run.turnNum, run.note);
        // 第一棒就没派工、回答里却像在说派活：群里留一行说明（#69：负责人嘴上说「已派活」、其实没写派工块，以前只在进度条上一行灰字）。
        // 正常直接回答简单问题时不打扰（复审 a73433f11 P2-2）。
        else if (!run.round && !selfTokens.size && leaderTexts(result, leader.sid, id).some(text => P.claimsDispatch(text))) note(id, run.turnNum, P.noDispatchNote(run.leaderLabel));
        emit(id);
        return;
      }
      run.round += 1;
      if (unmatched) run.steps = [];
      const outcomes = [];
      if (!unmatched) {
      run.status = 'members';
      // 每轮重新开始：上一轮的「自动续等」状态不带进这一轮。
      run.overruns = null;
      run.background = null;
      run.steps = plan.tasks.map(task => ({ memberId: task.memberId, label: task.label, task: task.task.split('\n')[0].slice(0, 120), state: 'waiting' }));
      run.note = `第 ${run.round}/${run.maxRounds} 轮：${plan.mode === 'parallel' ? '同时' : '依次'}派给 ${plan.tasks.length} 位成员`;
      // 每一棒的派工卡片第一行就是「负责人派给 @X：任务」，不再另起系统提示，免得同一句出现两次。
      emit(id);
      // 派工前逐个唤醒（#3079）：某位唤醒失败只记它自己（原因写成人话交回负责人），其余照常派出；
      // 以前任何一位抛错整批都不发，群里只有一句「任务派发出错」。
      const wakeFailed = new Map();
      const dispatch = async (tasks, inputs, stepBase) => {
        const ready = [];
        for (const task of tasks) {
          try { await ensureMemberReady(meeting, task.memberId); ready.push(task); }
          catch (error) {
            logger.warn?.('[squad] wake member failed:', task.memberId, error && error.message);
            wakeFailed.set(task.memberId, error && error.code === LOW_MEMORY ? LOW_MEMORY : 'member_wake_failed');
          }
          if (!alive(id, run)) return null;
        }
        if (!ready.length) return { status: 'completed', results: [] };
        tasks = ready;
        return getDispatcher().dispatchGroupChatTurn(id, {
          shouldDispatch: () => alive(id, run),     // 排队期间点了停止 / Hub 退出：不再发出
          userInput: tasks.map(task => P.dispatchNote(task)).join('\n'),
          turnTimeoutMs: run.memberLimitMs || memberLimitMs(config(id)),
          ...modelWaitHooks(id, run, memberId => run.steps.find(s => s.memberId === memberId)?.label || memberId),
          ...autoExtendHooks(id, run),
          perMemberInput: inputs,
          targetMemberIds: tasks.map(task => task.memberId),
          appendUserMessage: false,
          dispatchMode: 'squad',
          workflowRun: { kind: 'squad', runId: `squad-${run.startedAt}-${run.round}`, stepIndex: stepBase, attempt: 1 },
        });
      };
      const settle = (tasks, res) => {
        for (const task of tasks) {
          const member = list.find(m => m.memberId === task.memberId);
          const reason = wakeFailed.get(task.memberId) || (res ? failed(res, member && member.sid, id) : '已停止');
          // 到总上限 / 静默超宽限时仍在跑（#1155）：交回的是部分结果，不记成员失败。
          const item = (res?.results || []).find(r => r && member && r.sid === member.sid);
          // 终端成员说完就交，但后台任务还没回来：回答照常收下，也按「没做完」告诉负责人（#3144）。
          const partial = !run.abort && res?.status === 'completed' && (reason || item?.stillRunning === 'background-terminal') ? (item?.stillRunning || '') : '';
          if (run.overruns) delete run.overruns[task.memberId];
          if (run.background) delete run.background[task.memberId];
          const pendingTasks = item?.backgroundPending || [];
          outcomes.push({ memberId: task.memberId, label: task.label, ok: !reason, reason, ...(partial ? { partial, pendingTasks } : {}),
            ...(item?.residents?.length ? { residents: item.residents } : {}) });
          const step = run.steps.find(s => s.memberId === task.memberId);
          if (step) step.state = partial ? 'partial' : reason ? (run.abort ? 'stopped' : 'failed') : 'done';
          if (partial && alive(id, run)) note(id, run.turnNum, `@${task.label} ${P.partialText(partial, pendingTasks).replace('（见上方群聊记录）', '')}；负责人会决定接着等还是改派。`);
          else if (reason && !run.abort && alive(id, run)) note(id, run.turnNum, P.memberFailureNote(task.label, reason));
          if (!run.quitting) clearBackgroundMark(id, member?.sid, item?.attemptId);
        }
        emit(id);
      };
      try {
        if (plan.mode === 'parallel') {
          run.steps.forEach(step => { step.state = 'running'; });
          emit(id);
          const others = task => plan.tasks.filter(t => t !== task).map(t => `@${t.label}`);
          const inputs = Object.fromEntries(plan.tasks.map(task => [task.memberId,
            P.memberPrompt(task.task, { leaderLabel: run.leaderLabel, mode: 'parallel', others: others(task) })]));
          const res = await dispatch(plan.tasks, inputs, 0);
          // 用户点了「停止本轮」：就地停下，不提示「没能交回」、不交回负责人。
          if (res?.interrupted) {
            // 有人早已到时限、有人还在跑时停下：前者的名单也清掉（用户自己停的，不算没等到）。「重启并继续」留着，再打开时补写。
            if (!(res.results || []).some(r => r?.reason === 'hub_restart')) for (const task of plan.tasks) clearBackgroundMark(id, list.find(m => m.memberId === task.memberId)?.sid);
            stop(id, { quiet: true }); return;
          }
          settle(plan.tasks, res);
        } else {
          for (let i = 0; i < plan.tasks.length; i += 1) {
            if (!alive(id, run)) return;
            const task = plan.tasks[i];
            run.steps[i].state = 'running';
            emit(id);
            const input = P.memberPrompt(task.task, { leaderLabel: run.leaderLabel, mode: 'sequential', index: i, total: plan.tasks.length });
            const res = await dispatch([task], { [task.memberId]: input }, i);
            if (res?.interrupted) { stop(id, { quiet: true }); return; }
            settle([task], res);
          }
        }
      } catch (error) {
        logger.warn?.('[squad] member dispatch failed:', error.message);
        run.overruns = null;
        run.background = null;
        const done = new Set(outcomes.map(o => o.memberId));
        for (const task of plan.tasks) if (!done.has(task.memberId)) {
          outcomes.push({ memberId: task.memberId, label: task.label, ok: false, reason: error.message });
          const step = run.steps.find(s => s.memberId === task.memberId);
          if (step) step.state = 'failed';
          if (alive(id, run)) note(id, run.turnNum, P.memberFailureNote(task.label, error.message));
        }
      }
      }
      if (!alive(id, run)) return;
      run.status = 'handback';
      run.note = unmatched ? `派工没对上人，${run.leaderLabel} 正在重新安排` : `成员已交回，${run.leaderLabel} 正在验收`;
      emit(id);
      run.pending = { kind: 'handback', input: (unmatched ? P.unmatchedPrompt : P.handbackPrompt)(unmatched || outcomes,
        { round: run.round, maxRounds: run.maxRounds, skipped: plan.skipped, members: members(meetingManager.getMeeting(id) || meeting), leaderMemberId: leader.memberId }) };
      try { await ensureMemberReady(meeting, leader.memberId); }
      catch (error) {
        logger.warn?.('[squad] wake leader for handback failed:', error.message);
        if (error && error.code === LOW_MEMORY) { halt(id, run, LOW_MEMORY); return; }
      }
      if (!alive(id, run)) return;
      result = await getDispatcher().dispatchGroupChatTurn(id, {
        shouldDispatch: () => alive(id, run),
        userInput: run.pending.input,
        turnTimeoutMs: leaderTurnTimeoutMs,
        ...modelWaitHooks(id, run, () => run.leaderLabel),
        targetMemberIds: [leader.memberId],
        appendUserMessage: false,
        dispatchMode: 'squad',
        workflowRun: { kind: 'squad-notice', runId: `squad-${run.startedAt}-${run.round}-back`, stepIndex: 90 + run.round, attempt: 1 },
      });
      if (result?.interrupted) { stop(id, { quiet: true }); return; }
    }
  }

  return { config, configure, stop, freeze, unfreeze, view, userTurn, resume, discardRecovery, _runs: runs };
}

function registerSquadIpc(ipcMain, getEngine) {
  const call = fn => async (_e, args = {}) => {
    const engine = getEngine();
    if (!engine) return { ok: false, reason: '小队模式尚未就绪' };
    try { return await fn(engine, args || {}); }
    catch (error) { return { ok: false, reason: error.message }; }
  };
  ipcMain.handle('squad:view', call((e, a) => ({ ok: true, ...e.view(String(a.meetingId || '')) })));
  ipcMain.handle('squad:configure', call((e, a) => e.configure(String(a.meetingId || ''), {
    enabled: a.enabled === true,
    ...(a.leaderMemberId ? { leaderMemberId: String(a.leaderMemberId) } : {}),
    ...(a.maxRounds !== undefined ? { maxRounds: a.maxRounds } : {}),
    ...(a.memberTurnMinutes !== undefined ? { memberTurnMinutes: a.memberTurnMinutes } : {}),
  })));
  ipcMain.handle('squad:stop', call((e, a) => ({ ok: true, stopped: e.stop(String(a.meetingId || '')) })));
  ipcMain.handle('squad:resume', call((e, a) => e.resume(String(a.meetingId || ''))));
}

module.exports = { createSquadEngine, registerSquadIpc };
