'use strict';

const { isCodexCliKind, isClaudeFamily } = require('../../core/ai-kinds.js');
const GroupAnswers = require('../../core/group-answer-files');

function registerGroupchatRecoveryIpc(ipcMain, deps) {
  const {
    dispatchGroupChatTurn,
    // Claude 群成员上一轮「待核对」：重发前先按会话记录核对（main/groupchat/dispatcher.js settleClaudeUnknownAttempt，#739）。
    settleClaudeUnknownAttempt = null,
    getHubDataDir,
    getActiveWatchers,
    hasPendingMemberRetry = () => false,
    getUnsentMemberRetry = () => null,
    withdrawUnsentMemberRetry = () => false,
    groupchat,
    groupChatWatcher,
    isWorkflowRunning = () => false,
    logger = console,
    meetingManager,
    roomHasCard = meeting => (meeting.subSessions || []).some(id =>
      require('../../core/groupchat-native-member').isNativeMember(sessionManager.getSession(id))),
    sendToRenderer,
    sessionManager,
    transcriptTap,
  } = deps;
  // Claude 成员（含连续崩溃后被控制器接管到终端的）：上一轮待核对时先按会话记录下结论。
  const isClaudeMember = sid => !!sessionManager.getNativeClaude?.(sid)
    || /^claude(?:-resume)?$/.test(String(sessionManager.getSession?.(sid)?.kind || ''));

  ipcMain.handle('groupchat-manual-extract', async (_e, { meetingId, sid, sincePromptTs, turnNum, answerFileFallback } = {}) => {
    if (!sid) return { ok: false, reason: 'missing_sid' };

    const session = sessionManager.getSession(sid);
    const kind = session?.kind || 'unknown';
    const runtimeKind = session?.transcriptKind || kind;
    const nativeClaude = sessionManager.getNativeClaude?.(sid);
    const isNativeClaude = !!nativeClaude || session?.runtimeBackend === 'claude-stream-json';
    // ACP（DSH/Qwen/GLM/CodeAgent serve）与 CLI 提供方会话和 Codex 原生会话同一套回执接口，按同一路径读本轮结果。
    const nativeCodex = sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid);
    const isNativeCodex = !!nativeCodex || ['codex-app-server', 'acp'].includes(session?.runtimeBackend);

    // 2026-07-12 maintainer：轮次窗口改由 orchestrator 状态推导，不再信 renderer 的
    //   _gcTurnStartTs（那是"当前轮"的开始时间，对旧轮重提取完全错位；Hub 重启后是 0）。
    //   u{n}.createdAt 做下界、u{n+1}（该轮之后首条用户消息）做上界。
    const requestedTurn = Number.isFinite(Number(turnNum)) ? Number(turnNum) : null;
    let orch = null;
    let meeting = null;
    if (meetingId) {
      try {
        meeting = meetingManager.getMeeting(meetingId);
        if (meeting) orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
      } catch (err) {
        logger.warn('[manual-extract] orchestrator load failed:', err && err.message);
      }
      // 二轮加固（多方审查）：群聊调用拿不到 orchestrator 时诚实失败——旧行为会静默
      //   绕过旧轮拒绝/窗口推导，最后走 text_only 假成功（UI"已同步"但气泡不变）。
      if (!orch) {
        return { ok: false, reason: 'meeting_state_unavailable', detail: '群聊状态不可用（meeting 不存在或状态文件读取失败），无法定位轮次写回。' };
      }
    }
    const retryTurnNum = requestedTurn || orch?.state.currentTurn;
    const retry = orch && getUnsentMemberRetry(meetingId, sid, retryTurnNum);
    const originalAttempt = retry && orch.getAttempt(retry.originalAttemptId);
    const retryStillUnsent = () => originalAttempt && getUnsentMemberRetry(meetingId, sid, retryTurnNum) === retry;
    const withdrawRetry = () => !originalAttempt || withdrawUnsentMemberRetry(meetingId, sid, retryTurnNum, retry);
    const staleRetry = { ok: false, reason: 'native_identity_changed', detail: '重发已开始或本次派发已变化，请重新提取。' };
    // 「提取」按钮（answerFileFallback='transcript'）：回答文件仍然没有内容时，改从本轮会话记录取最终回复，
    // 写进这份回答文件——卡片正文照旧只来自回答文件。
    let answerFallbackEntry = null;
    if (orch && GroupAnswers.enabled(meeting)) {
      const n=requestedTurn || orch.state.currentTurn;
      const entry=originalAttempt ? retry.originalAnswer : orch.answerFileFor?.(n,sid);
      if(entry) {
        if (originalAttempt && entry.kind === 'plain' && entry.writer === 'member'
            && answerFileFallback !== 'transcript' && orch.answerFileFor(n, sid) !== entry) {
          let answer;
          try { answer = GroupAnswers.read(entry); }
          catch (error) {
            return { ok: false, reason: 'answer_file_unreadable', detail: `原回答文件暂时读不到：${error.message}。可以再次提取。` };
          }
          if (!answer?.text) return { ok: false, reason: 'answer_file_missing', detail: '本轮原回答文件还没有内容。' };
          if (!withdrawRetry() || orch.answerFileFor(n, sid) !== entry) return staleRetry;
          // Restoring an entry can also restore its hash. The retry cleared the
          // card, so apply the same bytes again and commit the original identity.
          orch.applyAnswerFile(n, sid, answer, { persist: false, force: true });
          entry.sig = GroupAnswers.signature(entry);
          orch.patchTurnResult(n, sid, { status: 'manual_extracted', text: answer.text, attemptId: originalAttempt.attemptId,
            runId: originalAttempt.runId, providerTurnId: originalAttempt.providerTurnId, signalSource: 'manual' });
          sendToRenderer('groupchat:room-state', { meetingId, revision: orch.state.revision });
          return { ok: true, text: answer.text, source: 'answer_file', mode: 'answer_file_recollect' };
        }
        delete entry.sig;
        GroupAnswers.reconcile(orch);
        sendToRenderer('groupchat:answer-file',{meetingId,revision:orch.state.revision});
        if (entry.readError && !(entry.writer === 'hub' && answerFileFallback === 'transcript')) {
          return {ok:false,reason:'answer_file_unreadable',detail:`回答文件暂时读不到：${entry.readError}。已保留上次读到的原文，可再次重新提取。`};
        }
        const message=orch.state.messages.find(m=>m.sid===sid && Number(m.turnNum)===Number(n) && m.role==='assistant');
        if((entry.writer !== 'hub' || answerFileFallback !== 'transcript') && message?.content?.trim()) {
          if (!withdrawRetry()) return staleRetry;
          if (originalAttempt) sendToRenderer('groupchat:room-state', { meetingId, revision: orch.state.revision });
          return {ok:true,text:message.content,source:'answer_file',mode:'answer_file_recollect'};
        }
        if(answerFileFallback!=='transcript' || entry.kind!=='plain' || !entry.ready)return {ok:false,reason:'answer_file_missing',detail:'本轮回答文件还没有内容，未重新发送任务。'};
        answerFallbackEntry=entry;
      }
    }
    if (orch && require('../../core/dev-file-workflow').enabled(meeting)) {
      const n=requestedTurn || orch.state.currentTurn;
      const receipts=Object.values(orch.state.devChatHistory?.receipts || {});
      const receipt=receipts.find(r=>r.sid===sid && r.turnNum===n);
      const sourcePath=receipt?.sourcePath || session?.transcriptPath
        || (typeof transcriptTap.getCodexRolloutPath==='function' && transcriptTap.getCodexRolloutPath(sid));
      if(!sourcePath)return {ok:false,reason:'source_unavailable',detail:'本轮原始记录尚未绑定，无法可靠重新收录；未重新发送任务。'};
      try {
        await require('../../core/dev-chat-history').recollectHistory({orch,sid,kind:receipt?.kind || runtimeKind,sourcePath,speaker:session?.title || 'Agent'});
        const owned=orch.state.messages.filter(m=>m.sourceMessage && m.sid===sid && Number(m.turnNum)===n);
        if(!owned.length)return {ok:false,reason:'source_identity_unavailable',detail:'没有找到与本轮提问匹配的原始发言；未使用最新回答填充旧轮。'};
        sendToRenderer('dev-workbench:progress',{meetingId,revision:orch.state.revision});
        return {ok:true,text:owned.map(m=>m.content).join('\n\n'),source:'transcript',mode:'dev_history_recollect'};
      } catch(error) { return {ok:false,reason:'extract_failed',detail:error.message}; }
    }
    const readCurrentTurn = () => (orch && Number.isFinite(orch.state.currentTurn) && orch.state.currentTurn > 0
      ? orch.state.currentTurn : null);
    let effectiveSince = Math.max(0, Number(sincePromptTs) || 0);
    let untilTs = null;
    let isLatestTurn = true;
    const orchCurrentTurn = readCurrentTurn();
    if (orch && requestedTurn !== null) {
      const msgs = Array.isArray(orch.state.messages) ? orch.state.messages : [];
      const userMsg = msgs.find(m => m && m.id === `u${requestedTurn}` && m.role === 'user');
      if (userMsg && Number.isFinite(userMsg.createdAt)) effectiveSince = userMsg.createdAt;
      const nextUser = msgs.find(m => m && m.role === 'user' && Number(m.turnNum) > requestedTurn);
      if (nextUser && Number.isFinite(nextUser.createdAt)) untilTs = nextUser.createdAt;
      if (orchCurrentTurn !== null && requestedTurn < orchCurrentTurn) isLatestTurn = false;
      // 二轮加固：要精确重提取"旧轮"但该轮用户消息缺失（被回滚/旧 schema 无 turnNum）
      //   → 无法建立轮次窗口，提取必然错位，诚实拒绝。当前轮保留宽松兜底（语义本就是"抓最新"）。
      if (!isLatestTurn && !userMsg) {
        return {
          ok: false,
          reason: 'turn_window_unavailable',
          detail: `第 ${requestedTurn} 轮的用户消息不在群聊记录中，无法建立提取窗口（可能已被回滚或为旧版本数据）。旧轮内容请点「原文」核对。`,
        };
      }
    }

    // 非 Codex 后端只能读"最新回答"，对旧轮重提取会拿到最新轮内容 → 张冠李戴。
    //   诚实拒绝，提示用户用「原文」核对旧轮，而不是静默写错数据。
    if (!isLatestTurn && !isCodexCliKind(runtimeKind) && !isClaudeFamily(runtimeKind) && !isNativeClaude && !isNativeCodex) {
      return {
        ok: false,
        reason: 'old_turn_resync_unsupported',
        detail: `该 AI（kind=${kind}）的 transcript 只能读取最新一轮回答，无法精确重提取第 ${requestedTurn} 轮（会误拿最新轮内容）。旧轮内容请点「原文」核对。`,
      };
    }

    let extracted = null;
    if (isNativeClaude) {
      if (!nativeClaude) return {ok:false,reason:'native_unavailable',detail:'请先打开该 Claude 成员会话，再核对本轮原生记录。'};
      const nativeTurnNum = requestedTurn || orchCurrentTurn;
      const turn = orch?.state.turns?.find(t=>t.n === nativeTurnNum);
      const submissionId = originalAttempt?.attemptId || turn?.attemptIdBy?.[sid] || orch?.state.pendingPrompts?.[nativeTurnNum]?.[sid]?.attemptId;
      const record = submissionId && nativeClaude.records.get(submissionId);
      if (!record) return {ok:false,reason:'native_identity_unavailable',detail:'未找到与本轮派发身份匹配的 Claude 原生提交；请打开成员会话查看历史，不会用最新回答覆盖本轮。'};
      if (record.status !== 'completed') return {ok:false,reason:'native_not_completed',detail:
        nativeClaude.unreconciled ? '该 Claude 提交仍待核对。请打开成员会话查看原生历史，核对后继续；不要重复发送。'
          : 'Claude 本次提交尚无成功完成回执；请打开成员会话查看当前状态，稍后同步。'};
      if (!record.finalText?.trim()) return {ok:false,reason:'native_empty_result',detail:'Claude 本轮已结束，但原生最终回答为空；未使用其他轮次内容填充。'};
      extracted={text:record.finalText,source:'claude-stream-json',extractMode:'native_submission'};
    } else if (isNativeCodex) {
      if (!nativeCodex) return {ok:false,reason:'native_unavailable',detail:'请先打开该成员会话，再核对本轮原生记录。'};
      const nativeTurnNum = requestedTurn || orchCurrentTurn;
      const identity = () => {
        if (retryStillUnsent()) return { submissionId: originalAttempt.attemptId, turnId: originalAttempt.providerTurnId };
        const turn = orch?.state.turns?.find(t=>t.n === nativeTurnNum);
        const pending = orch?.state.pendingPrompts?.[nativeTurnNum]?.[sid];
        const submissionId = pending?.attemptId || turn?.attemptIdBy?.[sid] || answerFallbackEntry?.attemptId;
        return { submissionId, turnId: orch?.getAttempt?.(submissionId)?.providerTurnId
          || (pending ? pending.providerTurnId : turn?.providerTurnIdBy?.[sid]) };
      };
      const expected = identity(), epoch = nativeCodex.runtime.epoch, threadId = nativeCodex.threadId;
      const acpCard = require('../../core/groupchat-native-member').isAcpCard(session);
      if (!expected.submissionId) return {ok:false,reason:'native_identity_unavailable',detail:'本轮缺少原生提交身份；不会用最新回答覆盖本轮。'};
      try {
        // A late ACK may only be recoverable from thread/read. Reconcile is
        // read-only and validates the original client ID and content digest.
        if (acpCard && nativeCodex.runtime.submission?.id === expected.submissionId) {
          await nativeCodex.client?.reconcileNow?.();
        } else if (!expected.turnId && nativeCodex.runtime.submission?.id === expected.submissionId) {
          await nativeCodex.reconcile?.();
        }
        const receipt = nativeCodex.receipts?.get(expected.submissionId)?.result;
        const providerTurnId = acpCard ? nativeCodex.submissionTurnId?.(expected.submissionId) : expected.turnId
          || (receipt?.clientSubmissionId === expected.submissionId && receipt?.threadId === threadId ? receipt.turnId : null);
        if (!providerTurnId) return {ok:false,reason:'native_identity_unavailable',detail:'尚未找到本轮提交对应的原生轮次，请先核对成员会话；未重新发送。'};
        const outcome = await nativeCodex.readOutcome(providerTurnId, { reconcileTranscript: acpCard });
        if (nativeCodex.runtime.epoch !== epoch || nativeCodex.threadId !== threadId || identity().submissionId !== expected.submissionId) {
          return {ok:false,reason:'native_identity_changed',detail:'同步期间会话或派发身份已变化，请重新核对。'};
        }
        if (outcome?.turnId !== providerTurnId || outcome?.threadId !== threadId || outcome.status !== 'completed'
            || (acpCard && outcome.clientSubmissionId !== expected.submissionId)) {
          return {ok:false,reason:'native_not_completed',detail:'本次提交尚无成功完成回执，请在成员会话核对；未使用其他轮次内容。'};
        }
        const text = acpCard && answerFallbackEntry?.writer !== 'member' ? outcome.answerText : outcome.text;
        if (!text?.trim()) return {ok:false,reason:'native_empty_result',detail:'本轮已结束，但原生最终回答为空。'};
        extracted={text, source: session?.runtimeBackend === 'acp' ? 'acp' : nativeCodex?.isCliProvider ? 'provider-cli' : 'codex-app-server',
          extractMode:'native_submission', providerTurnId, attemptId: expected.submissionId,
          ...(acpCard ? { promptDelivered: true } : {}) };
      } catch (error) { return {ok:false,reason:'extract_failed',detail:error.message}; }
    } else {
      try {
        const n=requestedTurn || orchCurrentTurn;
        const turn=orch?.state.turns?.find(t=>t.n===n);
        const pending=orch?.state.pendingPrompts?.[n]?.[sid];
        const attemptId=originalAttempt?.attemptId || turn?.attemptIdBy?.[sid] || pending?.attemptId;
        const attempt=attemptId && orch?.getAttempt?.(attemptId);
        const providerTurnId=turn?.providerTurnIdBy?.[sid] || attempt?.providerTurnId || pending?.providerTurnId;
        const userRecordId=attempt?.userRecordId || pending?.userRecordId;
        const prompt=pending?.prompt || attempt?.prompt;
        extracted = await transcriptTap.extractLatestTurn(sid, effectiveSince, {
          untilTs, ...(providerTurnId ? {providerTurnId} : {}),
          ...(userRecordId ? {userRecordId} : {}), ...(prompt ? {prompt} : {}),
        });
      } catch (err) {
        return { ok: false, reason: 'extract_failed', detail: err.message };
      }
      if (!extracted || !extracted.text) {
        // PTY/streaming 兜底只对"最新轮"有意义：旧轮内容早已不在流式缓冲里。
        if (isLatestTurn && !isClaudeFamily(runtimeKind)) {
          try {
            const fromPty = groupChatWatcher.extractStreamingText(sid, runtimeKind);
            if (fromPty && fromPty.text && fromPty.text.trim().length > 0) {
              extracted = {
                text: fromPty.text,
                source: fromPty.source || 'pty_buffer',
                extractMode: 'pty_buffer_fallback',
              };
            }
          } catch (err) {
            logger.warn('[manual-extract] PTY fallback failed:', err && err.message);
          }
        }
      }
    }
    if (!extracted || !extracted.text) {
      const extractMode = extracted?.extractMode || null;
      let detail;
      if (extractMode === 'no_rollout_bound') {
        detail = `Codex rollout 文件尚未绑定（kind=${kind}）。可能原因：（a）当天目录 ~/.codex/sessions/<今日>/ 还没新文件；（b）codex spawn 时的 cwd 与 rollout session_meta.cwd 不一致；（c）timestamp 超出绑定窗口 [-10s, +5min]。建议：等 5-10s（codex 通常 spawn 后才写 rollout 首行），或点卡片上的「打开 CLI」看 codex 是否真的启动了。`;
      } else if (extractMode === 'no_task_complete_yet') {
        detail = `Codex 已绑定 rollout 但${isLatestTurn ? '' : `第 ${requestedTurn} 轮窗口内`} task_complete 事件${isLatestTurn ? '尚未写入' : '未找到'}（kind=${kind}）。可能原因：（a）codex 仍在思考；（b）codex 在等 MCP 工具确认弹窗（如 ai-team team_respond），需要打开成员 CLI 点"Allow"；（c）codex 多 task 场景含 3s debounce，最后一个 task 完成后才 emit。建议：点卡片上的「打开 CLI」看 codex 当前是否被确认弹窗阻塞。`;
      } else {
        detail = `transcript 中没有可读的 last assistant 内容（kind=${kind}）。可能原因：CLI 还没真正回答 / transcript 路径未绑定 / Stop hook 没触发且 idle-timer 还没到期。建议稍等几秒重试，或点卡片上的「打开 CLI」看成员实际输出。`;
      }
      return {
        ok: false,
        reason: 'no_content',
        extractMode,
        detail,
      };
    }

    const pendingConfirmation = isClaudeFamily(runtimeKind) && !isNativeClaude && !isNativeCodex
      && extracted.extractMode !== 'final_answer';
    if (!pendingConfirmation && !withdrawRetry()) return staleRetry;

    if (answerFallbackEntry) {
      const answerTurnNum = requestedTurn || orchCurrentTurn;
      if (orch.answerFileFor(answerTurnNum, sid) !== answerFallbackEntry) {
        return { ok: false, reason: 'native_identity_changed', detail: '本轮已重新发送，请提取最新发出的那一次。' };
      }
      if (answerFallbackEntry.writer === 'hub') {
        const { attemptId, runId } = answerFallbackEntry;
        try {
          const patched = orch.patchTurnResult(answerTurnNum, sid, {
            text: extracted.text, status: 'manual_extracted', attemptId, runId,
            signalSource: extracted.source, providerTurnId: extracted.providerTurnId, finality: 'provider_final',
            promptDelivered: extracted.promptDelivered,
          });
          if (!patched) return { ok: false, reason: 'native_identity_changed', detail: '本次派发已被替换，请重新提取。' };
          const watcher = getActiveWatchers().get(sid);
          if (watcher?.getAttemptIdentity?.()?.attemptId === attemptId) watcher.manualExtract(extracted.text);
          sendToRenderer('groupchat-turn-patched', { meetingId, sid, turnNum: answerTurnNum, attemptId, runId,
            charCount: extracted.text.length, revision: orch.state.revision });
          return { ok: true, text: extracted.text, source: extracted.source, mode: 'answer_file_from_native' };
        } catch (error) {
          return { ok: false, reason: 'answer_file_write_failed', detail: '已取得本轮回答，但写入失败：' + error.message };
        }
      }
      // 写回答文件（先写临时文件再改名，读的一方不会读到半截）；随后按文件核对一次并通知界面。
      try {
        const fsMod = require('node:fs'), pathMod = require('node:path');
        fsMod.mkdirSync(pathMod.dirname(answerFallbackEntry.ready), { recursive: true });
        const tmp = answerFallbackEntry.ready + '.' + process.pid + '.tmp';
        fsMod.writeFileSync(tmp, `${String(extracted.text).trim()}\n`, 'utf8');
        fsMod.renameSync(tmp, answerFallbackEntry.ready);
        delete answerFallbackEntry.sig;
        require('../../core/group-answer-files').reconcile(orch);
        sendToRenderer('groupchat:answer-file', { meetingId, revision: orch.state.revision });
      } catch (error) {
        return { ok: false, reason: 'answer_file_write_failed', detail: '已从会话记录取到回答，但写入回答文件失败：' + error.message };
      }
      return { ok: true, text: extracted.text, source: extracted.source, mode: 'answer_file_from_transcript', extractMode: extracted.extractMode || null };
    }

    // watcher settle 只允许作用于"当前进行中的轮"：用户点旧轮的「重新提取」时，
    //   绝不能把旧轮文本结算进正在飞行的新轮（watcher 劫持 = 新轮答案被旧内容顶掉）。
    // 二轮加固（多方审查）：currentTurn 在 await extractLatestTurn 之后**重读**——
    //   提取期间用户可能已发下一轮（抢占式连发），旧快照会把旧轮文本 settle 进新轮 watcher。
    //   orch 存在但 currentTurn 无效（如投委会 internal 阶段 currentTurn=0）时，带 turnNum
    //   的请求不放行 watcher（internal watcher 不属于任何编号轮），走 patch 路径。
    const watcher = getActiveWatchers().get(sid);
    const freshCurrentTurn = readCurrentTurn();
    const watcherOwnsRequestedTurn = requestedTurn === null
      || (freshCurrentTurn !== null ? requestedTurn === freshCurrentTurn : !orch);
    if (watcher && watcherOwnsRequestedTurn && !pendingConfirmation) {
      watcher.manualExtract(extracted.text);
      return { ok: true, text: extracted.text, source: extracted.source, mode: 'watcher_settle', extractMode: extracted.extractMode || null };
    }

    if (meetingId) {
      try {
        if (orch) {
          const turns = Array.isArray(orch.state.turns) ? orch.state.turns : [];
          const targetTurn = requestedTurn !== null
            ? turns.find(t => t && t.n === requestedTurn)
            : turns[turns.length - 1];
          if (targetTurn) {
            const attemptId = originalAttempt?.attemptId || targetTurn.attemptIdBy?.[sid];
            const providerTurnId = originalAttempt?.providerTurnId || targetTurn.providerTurnIdBy?.[sid] || extracted.providerTurnId;
            const patched = orch.patchTurnResult(targetTurn.n, sid, {
              text: extracted.text,
              status: pendingConfirmation ? 'awaiting_final_text' : 'manual_extracted',
              ...(pendingConfirmation ? {finality:'pending_confirmation'} : {}),
              ...(attemptId ? { attemptId } : {}),
              ...((originalAttempt?.runId || targetTurn.runId) ? { runId: originalAttempt?.runId || targetTurn.runId } : {}),
              ...(providerTurnId ? { providerTurnId } : {}),
              signalSource: 'manual',
              promptDelivered: extracted.promptDelivered,
            });
            if (patched) {
              const revision = typeof orch.reserveRevision === 'function'
                ? orch.reserveRevision('manual_result_published', {
                    attemptId, runId: targetTurn.runId, turnNum: targetTurn.n, sid, status: 'manual_extracted',
                  })
                : null;
              sendToRenderer('groupchat-turn-patched', {
                meetingId,
                turnNum: targetTurn.n,
                ...(targetTurn.runId ? { runId: targetTurn.runId } : {}),
                ...(attemptId ? { attemptId } : {}),
                sid,
                charCount: (extracted.text || '').length,
                ...(revision ? { revision } : {}),
              });
              return { ok: true, text: extracted.text, source: extracted.source, mode: 'patch_groupchat_turn', extractMode: extracted.extractMode || null };
            }
          }
          // turns 只在全员结算后创建。当前/中断轮已有用户消息时，直接把成功提取的
          // 文本写入该轮的持久消息，优先保住可用结果，而不是误报“状态文件损坏”。
          const recoverTurnNum = requestedTurn !== null ? requestedTurn : freshCurrentTurn;
          const recoverUserMsg = recoverTurnNum !== null
            ? (orch.state.messages || []).find(m => m && m.role === 'user' && Number(m.turnNum) === Number(recoverTurnNum))
            : null;
          if (recoverUserMsg) {
            const memberIndex = meeting && Array.isArray(meeting.subSessions)
              ? meeting.subSessions.indexOf(sid)
              : -1;
            const memberSpec = memberIndex >= 0 && Array.isArray(meeting.slotSpecs)
              ? meeting.slotSpecs[memberIndex]
              : null;
            const pendingReceipt = orch.state.pendingPrompts
              && orch.state.pendingPrompts[String(recoverTurnNum)]
              && orch.state.pendingPrompts[String(recoverTurnNum)][sid];
            const patched = orch.patchTurnResult(recoverTurnNum, sid, {
              text: extracted.text,
              status: pendingConfirmation ? 'awaiting_final_text' : 'manual_extracted',
              ...(pendingConfirmation ? {finality:'pending_confirmation'} : {}),
              memberId: memberIndex >= 0 ? ((memberSpec && memberSpec.memberId) || `m${memberIndex + 1}`) : undefined,
              speaker: session?.title || session?.kind || 'AI',
              ...(pendingReceipt && pendingReceipt.attemptId ? { attemptId: pendingReceipt.attemptId } : {}),
              ...(pendingReceipt && pendingReceipt.runId ? { runId: pendingReceipt.runId } : {}),
              ...(extracted.providerTurnId || extracted.turnId || (pendingReceipt && pendingReceipt.providerTurnId)
                ? { providerTurnId: extracted.providerTurnId || extracted.turnId || pendingReceipt.providerTurnId }
                : {}),
              signalSource: 'manual',
            });
            if (patched) {
              const revision = typeof orch.reserveRevision === 'function'
                ? orch.reserveRevision('manual_result_published', {
                    attemptId: pendingReceipt && pendingReceipt.attemptId,
                    runId: pendingReceipt && pendingReceipt.runId,
                    turnNum: recoverTurnNum,
                    sid,
                    status: 'manual_extracted',
                  })
                : null;
              sendToRenderer('groupchat-turn-patched', {
                meetingId,
                turnNum: recoverTurnNum,
                ...(pendingReceipt && pendingReceipt.runId ? { runId: pendingReceipt.runId } : {}),
                ...(pendingReceipt && pendingReceipt.attemptId ? { attemptId: pendingReceipt.attemptId } : {}),
                sid,
                charCount: (extracted.text || '').length,
                ...(revision ? { revision } : {}),
              });
              return { ok: true, text: extracted.text, source: extracted.source, mode: 'recover_inflight_turn', extractMode: extracted.extractMode || null };
            }
          }
          // 群聊调用（带 meetingId）但目标轮不存在/patch 失败：诚实报错。
          //   旧行为返回 ok:true + mode:'text_only'，UI 显示"已同步"但气泡纹丝不动
          //   ——用户感知就是"重新提取失败/没反应"。
          return {
            ok: false,
            reason: 'turn_not_found',
            detail: `提取到 ${extracted.text.length} 字，但第 ${requestedTurn !== null ? requestedTurn : '(最新)'} 轮不在群聊记录中，无法写回。可能该轮已被回滚或状态文件损坏。`,
          };
        }
      } catch (err) {
        logger.warn('[manual-extract] patch lastTurn failed:', err.message);
        return { ok: false, reason: 'patch_failed', detail: err.message };
      }
    }

    return { ok: true, text: extracted.text, source: extracted.source, mode: 'text_only', extractMode: extracted.extractMode || null };
  });

  ipcMain.handle('groupchat-resend-prompt', async (_e, { meetingId, sid, turnNum: requestedTurnNum } = {}) => {
    if (!meetingId || !sid) return { ok: false, reason: 'invalid_args' };
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting || !meeting.groupChat) return { ok: false, reason: 'group_chat_not_found' };
    const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    const parsedTurnNum = Number(requestedTurnNum);
    const turnNum = Number.isInteger(parsedTurnNum) && parsedTurnNum > 0
      ? parsedTurnNum
      : orch.state.currentTurn;
    if (!turnNum) {
      return { ok: false, reason: 'no_turn_yet' };
    }
    const userMsg = (orch.state.messages || []).find(
      m => m && m.id === `u${turnNum}` && m.role === 'user'
    );
    // Prefer the exact durable prompt prepared by the dispatcher (system
    // instructions + incremental context).  A historical
    // settled message also carries sourcePrompt.  Raw user text is only the
    // final legacy fallback; resending it alone silently changes semantics.
    const activePrompt = typeof orch.getActivePrompt === 'function'
      ? orch.getActivePrompt(turnNum, sid)
      : null;
    const assistantMsg = (orch.state.messages || []).find(
      m => m && m.role === 'assistant' && Number(m.turnNum) === Number(turnNum) && m.sid === sid
    );
    const promptText = activePrompt?.prompt || assistantMsg?.sourcePrompt || (userMsg && userMsg.content);
    if (!promptText) {
      return { ok: false, reason: 'no_user_input' };
    }
    const session = sessionManager.getSession(sid);
    const kind = session ? (session.transcriptKind || session.kind) : 'unknown';
    try {
      return await groupChatWatcher.resendCurrentPrompt({
        sid,
        kind,
        prompt: promptText,
        promptHeader: String(promptText).split(/\r?\n/).find(line => line.trim())?.slice(0, 160) || '',
        timing: { ENTER_RETRY_GAP_MS: 150, POST_ENTER_VERIFY_MS: 500 },
      });
    } catch (err) {
      logger.error('[groupchat-resend-prompt] threw:', err);
      return { ok: false, reason: 'exception', detail: err.message };
    }
  });

  ipcMain.handle('groupchat-skip-participant', async (_e, { sid } = {}) => {
    if (!sid) return { ok: false, reason: 'missing sid' };
    const watcher = getActiveWatchers().get(sid);
    if (!watcher) return { ok: false, reason: 'not_active' };
    watcher.skip();
    return { ok: true };
  });

  // Markdown-answer rooms (core/group-answer-files.js): resend this turn's
  ipcMain.handle('groupchat:retry-room-message', async (_e, { meetingId, messageId } = {}) => {
    if (!meetingId || typeof messageId !== 'string' || !messageId) return { ok: false, reason: '找不到排队的消息' };
    try {
      const result = await dispatchGroupChatTurn(meetingId, { retryRoomMessageId: messageId });
      const ok = ['completed', 'cancelled'].includes(result?.status);
      return { ok, ...(!ok ? { reason: result?.reason || '消息没有发出，请检查成员状态后重试。' } : {}) };
    } catch (error) {
      return { ok: false, reason: error.message };
    }
  });

  // Retry only the requested seat against the original question.
  // 卡片成员已断开（典型：启动中被取消、还没点「重新启动」）：先重新连上再重发，免得「重新发送」一点就同样失败、原地打转
  // （复核 d97355388 P1-3，「绝不没有响应」）。在途、启动中、已关闭、改回终端中、远程断开、结果待核对的都不碰，交给原有路径。
  // 不需要重连时同步返回 null：调用方不多等一拍，连点去重（hasPendingMemberRetry）仍在同一拍里登记。
  function reviveStoppedCard(sid) {
    const native = sessionManager.getNativeSession?.(sid);
    if (!native || typeof native.reconnect !== 'function' || native.runtime?.connection !== 'disconnected') return null;
    if (native.active || native.bootstrapping || native.closed || native.fellBack || native.remoteLostReason
        || native.runtime?.submission?.status === 'unknown') return null;
    return Promise.resolve().then(() => native.reconnect())
      .catch(error => logger.warn?.('[groupchat] reconnect before resend failed:', error?.message || error));
  }

  ipcMain.handle('groupchat:resend-member', async (_e, { meetingId, sid, turnNum: requestedTurnNum, force = false } = {}) => {
    if (!meetingId || !sid) return { ok: false, reason: 'invalid_args' };
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting || !meeting.groupChat) return { ok: false, reason: 'group_chat_not_found' };
    if (!require('../../core/group-answer-files').enabled(meeting)) return { ok: false, reason: 'not_answer_file_room' };
    const memberIndex = Array.isArray(meeting.subSessions) ? meeting.subSessions.indexOf(sid) : -1;
    if (memberIndex < 0) return { ok: false, reason: 'participant_not_in_meeting' };
    const session = sessionManager.getSession(sid);
    const state = session ? require('../../core/session-runtime-truth').getSessionRuntimeTruth(session).state : 'unknown';
    const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    const parsed = Number(requestedTurnNum);
    const turnNum = Number.isInteger(parsed) && parsed > 0 ? parsed : orch.state.currentTurn;
    if (hasPendingMemberRetry(meetingId, sid, turnNum)) return { ok: true, reason: 'retry_already_queued' };
    const findPrior = () => orch.state.messages.find(m => m.role === 'assistant' && m.sid === sid && Number(m.turnNum) === Number(turnNum));
    let prior = findPrior();
    // Claude 群成员上一轮待核对（后台中途退出）：先按会话记录核对，落成「已中断 / 没送到」后直接重发，不再要用户确认。
    if (prior?.failure?.code === 'submission_unknown' && prior.attemptId && settleClaudeUnknownAttempt && isClaudeMember(sid)) {
      try { await settleClaudeUnknownAttempt(meetingId, sid, prior.attemptId); } catch (error) { logger.warn?.('[groupchat:resend-member] record check failed:', error.message); }
      prior = findPrior();
    }
    if (prior?.failure?.code === 'submission_unknown') {
      if (!prior.failure.confirmableRetry) return { ok: false, reason: 'submission_unknown', detail: '请先打开会话核对这条是否已发出。' };
      if (!force) return { ok: false, reason: 'confirm_unknown_retry' };
    }
    const cardRoom = roomHasCard(meeting);
    // 「恢复后重发」（这名成员上一轮没唤醒、这条没发给它）：刚恢复的终端成员还在启动（starting），不算「仍在运行」（#885 P1-2）。
    const restoringNotSent = prior?.failure?.action === 'resume_then_retry' && state === 'starting';
    if (!cardRoom && !force && !restoringNotSent && ['starting', 'running', 'waiting'].includes(state)) return { ok: false, reason: 'member_busy', state };
    const userMsg = (orch.state.messages || []).find(m => m && m.role === 'user' && Number(m.turnNum) === Number(turnNum));
    if (!userMsg || !String(userMsg.content || '').trim()) return { ok: false, reason: 'no_user_input' };
    const memberId = (meeting.slotSpecs?.[memberIndex]?.memberId) || `m${memberIndex + 1}`;
    const reviving = reviveStoppedCard(sid);
    if (reviving) await reviving;
    const task = dispatchGroupChatTurn(meetingId, {
      userInput: userMsg.content, targetMemberIds: [memberId], reuseTurnNum: turnNum,
      appendUserMessage: false, dispatchMode: 'retry', turnTimeoutMs: 30 * 60 * 1000,
    });
    // 派发结果：在新的一次派发落盘前就返回了没发出（没有在线成员、找不到原成员会话、已停止等），如实告诉界面，
    // 不再一律回「已安排重新发送」（m15 #907 P0-2(b)；原来的「一律 ok」是 main 的写法，等落盘的循环是 ec67fe0e4 加的）。
    let outcome = null;
    const settledTask = Promise.resolve(task).then(result => { outcome = result || null; return true; },
      err => { logger.error('[groupchat:resend-member] dispatch failed:', err); outcome = { status: 'error', reason: err && err.message || '重新发送失败' }; return true; });
    // 等新的一次派发落盘（卡片换成新 attempt）再返回，最多 3 秒：秒返会让界面收起「正在重新发送…」、按旧状态重绘，看着像没反应（#761 P1-2）。
    const priorAttemptId = prior?.attemptId || null;
    const replaced = () => {
      const pending = orch.state.pendingPrompts?.[String(turnNum)]?.[sid]?.attemptId;
      return !!pending && pending !== priorAttemptId;
    };
    for (let waited = 0; waited < 3000 && !replaced(); waited += 50) {
      const settled = await Promise.race([settledTask, new Promise(resolve => setTimeout(() => resolve(false), 50))]);
      if (settled) break;
    }
    if (!replaced() && outcome && (outcome.status === 'error' || outcome.status === 'no_subs' || outcome.cancelledBeforeDispatch)) {
      return { ok: false, reason: outcome.reason || '重新发送没有发出', status: outcome.status, turnNum, memberId };
    }
    return { ok: true, turnNum, memberId };
  });

  ipcMain.handle('groupchat-resend-participant', async (_e, { meetingId, sid, turnNum: requestedTurnNum } = {}) => {
    if (!meetingId || !sid) return { ok: false, reason: 'invalid_args' };
    if (typeof dispatchGroupChatTurn !== 'function') return { ok: false, reason: 'retry_unavailable' };
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting || !meeting.groupChat) return { ok: false, reason: 'group_chat_not_found' };
    if (meeting.scene === 'dev') return {ok:false,reason:'dev_workflow_uses_continue',detail:'开发任务请发送“继续”按当前阶段接续，不能重发历史阶段。'};
    if (isWorkflowRunning(meetingId)) return { ok: false, reason: 'workflow_running' };
    const memberIndex = Array.isArray(meeting.subSessions) ? meeting.subSessions.indexOf(sid) : -1;
    if (memberIndex < 0) return { ok: false, reason: 'participant_not_in_meeting' };
    const cardRoom = roomHasCard(meeting);
    const activeWatcher = getActiveWatchers().get(sid);
    if (!cardRoom && activeWatcher && !activeWatcher.isSettled()) return { ok: false, reason: 'participant_still_running' };
    const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    if (!cardRoom && orch.state.currentMode && orch.state.currentMode !== 'idle') {
      return { ok: false, reason: 'turn_still_running' };
    }
    const parsedTurnNum = Number(requestedTurnNum);
    const turnNum = Number.isInteger(parsedTurnNum) && parsedTurnNum > 0
      ? parsedTurnNum
      : orch.state.currentTurn;
    if (hasPendingMemberRetry(meetingId, sid, turnNum)) return { ok: true, reason: 'retry_already_queued' };
    const userMsg = (orch.state.messages || []).find(
      m => m && m.role === 'user' && Number(m.turnNum) === Number(turnNum)
    );
    if (!userMsg || !String(userMsg.content || '').trim()) return { ok: false, reason: 'no_user_input' };
    const findPrior = () => orch.state.messages.find(m => m.role === 'assistant' && m.sid === sid && Number(m.turnNum) === turnNum);
    let prior = findPrior();
    if (prior?.failure?.code === 'submission_unknown' && prior.attemptId && settleClaudeUnknownAttempt && isClaudeMember(sid)) {
      try { await settleClaudeUnknownAttempt(meetingId, sid, prior.attemptId); } catch (error) { logger.warn?.('[groupchat-resend-participant] record check failed:', error.message); }
      prior = findPrior();
    }
    if (prior?.failure?.code === 'submission_unknown') {
      return { ok: false, reason: 'confirm_unknown_retry', detail: '请打开成员会话核对消息，再确认是否重新发送。' };
    }
    const memberSpec = Array.isArray(meeting.slotSpecs) ? meeting.slotSpecs[memberIndex] : null;
    const memberId = (memberSpec && memberSpec.memberId) || `m${memberIndex + 1}`;
    const reviving = reviveStoppedCard(sid);
    if (reviving) await reviving;
    try {
      const result = await dispatchGroupChatTurn(meetingId, {
        userInput: userMsg.content,
        targetMemberIds: [memberId],
        reuseTurnNum: turnNum,
        appendUserMessage: false,
        dispatchMode: 'retry',
        turnTimeoutMs: 10 * 60 * 1000,
      });
      if (result?.status === 'already_queued') return { ok: true, reason: result.reason };
      if (result?.status === 'recovered') return { ok: true, result };
      const participantResult = result && Array.isArray(result.results)
        ? result.results.find(item => item && item.sid === sid)
        : null;
      const success = !!(result && result.status === 'completed'
        && participantResult
        && ['completed', 'manual_extracted'].includes(participantResult.status)
        && String(participantResult.text || '').trim());
      return {
        ok: success,
        result,
        participant: participantResult,
        ...(success ? {} : { reason: participantResult?.reason || participantResult?.status || result?.reason || result?.status || 'retry_failed' }),
      };
    } catch (err) {
      logger.error('[groupchat-resend-participant] threw:', err);
      return { ok: false, reason: 'exception', detail: err && err.message };
    }
  });
}

module.exports = {
  registerGroupchatRecoveryIpc,
};
