'use strict';

// 群聊里请 Claude 成员停下后，最多等这么久的引擎确认；还没确认就按「已停止（没收到确认，可重新发送）」收尾，
// 不让卡片一直停在进行中（引擎自己的停止期限 60 秒到了只把会话标成待核对，不会结算这条提交）。
const STOP_CONFIRM_MS = 30_000;

function createClaudeNativeWatcher(driver, { sid, label, submissionId, attemptId, runId, onPartial, onProgress, stopConfirmMs = STOP_CONFIRM_MS, squadBackground = null }) {
  if (!submissionId) throw new Error('Native watcher requires the dispatched submission ID');
  let settled = false;
  let stopTimer = null;
  // 小队派给成员的这一棒（#3144）：说完了但自己开的后台任务没回来，先等着；等待期间这一条仍算没结算，停止、超时照常管用。
  let hold = null, holdSource = null;
  let stopReason = null;
  let streamedText = '';
  // 已经流出的正文：兜底收尾时引擎还没给最终文本（finalText 为空），用它保留「停止前的部分内容」。
  const answerSoFar = record => streamedText
    || driver.transcript?.().find(item => item.id === record?.userMessageId + ':assistant')?.text || '';
  let resolveWait;
  let started = false;
  let lastProgress = '';
  let lastActivityAt = 0;   // 这一条最近一次出内容 / 换状态的时间：小队每棒时限据此判断「还在干活」（#1155）
  const promise = new Promise(resolve => { resolveWait = resolve; });
  const cleanup = () => {
    clearTimeout(stopTimer);
    hold?.cancel();
    driver.off('lifecycle', onLifecycle); driver.off('state', onState); driver.off('item', onItem);
  };
  const settle = (status, record, reason = null, partialText = '', squad = null) => {
    if (settled) return;
    settled = true; cleanup();
    // Group members share one failure vocabulary, so a Claude seat says
    // "额度中断" / "限流中断" / "网络中断" like a Codex seat instead of showing a
    // raw reason string. The engine's own transport message is the best input.
    const protocol = require('./groupchat-attempt-protocol');
    const failure = status === 'errored'
      ? protocol.classifyProviderFailure({
        // 每棒时限到点是 Hub 自己的结论：不拿引擎残留的错误字样（如旧的网络报错）去改判（#1155 复审 P1-1）。
        reason, message: reason === 'response_timeout' ? null : driver.runtime?.reason, force: true })
      : status === 'completed' ? protocol.assistantLimitRefusal(squad?.lastText ?? record?.finalText) : null;
    if (status === 'completed' && failure) {
      status = 'errored';
      reason = failure.code;
    }
    // Token cost per member turn, from the usage the engine reports on its
    // result frame. Absent usage stays absent rather than being shown as zero.
    const usage = record && record.usage;
    const tokens = usage ? {
      total: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0),
      input: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
      output: usage.output_tokens || 0,
    } : null;
    resolveWait({ sid, label, attemptId, runId, submissionId, status,
      ...(failure ? { failure } : {}), ...(tokens ? { tokens } : {}),
      displayMessages: [record, ...(holdSource?.followRecords() || [])].flatMap(r => require('./claude-native-transcript').claudeDisplayMessages(r) || []),
      ...(squad?.extra || {}),
      text: squad ? squad.text : record?.finalText || partialText || '', reason, completedAt: record?.completedAt || Date.now(),
      providerTurnId: null, userMessageId: record?.userMessageId || null,
      signalSource: 'claude-stream-json', finality: status === 'completed' ? 'provider_final' : status });
  };
  // 说完之后：有后台没回来就等；没有就看要不要把前面那条完整答复一起交。返回 true = 已接手。
  const settleSquad = record => {
    const bg = require('./squad-background-wait');
    if (!hold) {
      holdSource = bg.claudeSource(driver, record, squadBackground);
      const said = (require('./claude-native-transcript').claudeDisplayMessages(record) || []).filter(m => !m.fromThinking && m.text).map(m => m.text);
      const first = bg.withFullerAnswer(said.filter(text => text !== record.finalText), record.finalText || '');
      hold = bg.createBackgroundWait({ firstText: first, ...holdSource, ...squadBackground,
        onSettle: ({ text, pending, failed, late, residents }) => {
          const extra = { ...(pending.length || failed ? { stillRunning: late ? 'background-late' : 'background', backgroundPending: pending } : {}), ...(residents.length ? { residents } : {}) };
          const lastText = holdSource.readFollowups().at(-1)?.text || record.finalText;
          settle(pending.length || failed ? 'errored' : 'completed', record, pending.length || failed ? 'response_timeout' : driver.runtime.reason, '', { text, extra, lastText });
        } });
      if (!hold.start() && !settled) {
        const residents = bg.residentLabels(holdSource.readTasks());
        settle('completed', record, driver.runtime.reason, '', { text: first, extra: residents.length ? { residents } : {}, lastText: record.finalText });
      }
    } else hold.check();
  };
  const inspect = () => {
    const record = driver.records.get(submissionId);
    if (!record) throw new Error('Native submission record is missing');
    if (hold && driver.closed) return hold.expire();   // 等着时会话关了：按部分结果交，写明哪几件没回来
    if (squadBackground && record.status === 'completed' && !stopReason && !driver.closed) return settleSquad(record);
    if (['completed', 'failed', 'interrupted'].includes(record.status)) {
      // 群聊停下的（引擎确认了）：原因记成群聊给的停止原因（谁停的），引擎的停止文字不覆盖它。
      settle(record.status === 'failed' ? 'errored' : record.status, record,
        record.status === 'interrupted' && stopReason ? stopReason : driver.runtime.reason);
    } else if (['unknown', 'content-mismatch', 'rejected'].includes(record.status)
        || driver.closed || (driver.unreconciled && record.status === 'queued')) {
      settle('errored', record, 'native_submission_requires_reconciliation');
    } else if (onProgress) {
      const status = record.status === 'queued' ? 'queued' : !record.accepted ? 'submitting'
        : driver.active === record && driver.runtime.requests.length ? 'waiting'
          : record.started ? 'running' : 'accepted';
      const key = status + ':' + record.userMessageId;
      if (key !== lastProgress) {
        lastProgress = key;
        lastActivityAt = Date.now();
        try {
          onProgress({ status, submissionId, userMessageId: record.userMessageId, providerTurnId: null,
            nativePromptFingerprint: record.fingerprint, acceptedAt: record.acceptedAt || null,
            startedAt: record.startedAt || null, signalSource: 'claude-stream-json' });
        } catch (error) {
          settle('errored', record, 'native_progress_delivery_failed: ' + error.message);
          driver.emit('action-error', '群聊状态保存失败：' + error.message);
        }
      }
    }
  };
  function onLifecycle(event) { if (event.clientSubmissionId === submissionId) inspect(); }
  function onState() { inspect(); }
  function onItem(event) {
    const record = driver.records.get(submissionId);
    if (hold && record) lastActivityAt = Date.now();
    if (!record || event.userMessageId !== record.userMessageId) return;
    lastActivityAt = Date.now();
    if (!onPartial) return;
    const answer = driver.transcript().find(item => item.id === record.userMessageId + ':assistant');
    if (answer?.text) streamedText = answer.text;
    try {
      onPartial({ sid, label, attemptId, runId, submissionId, status: 'streaming',
        displayMessages: require('./claude-native-transcript').claudeDisplayMessages(record),
        source: 'claude-stream-json', text: answer?.text || '', blocks: [], cleanBufLen: answer?.text?.length || 0 });
    } catch (error) {
      // A display/persistence consumer failure does not prove the engine disconnected.
      settle('errored', record, 'native_partial_delivery_failed: ' + error.message);
      driver.emit('action-error', '群聊输出传递失败：' + error.message);
    }
  }
  return {
    wait() {
      if (!started) {
        started = true;
        driver.on('lifecycle', onLifecycle); driver.on('state', onState); driver.on('item', onItem);
        // Completion may precede the send RPC response / watcher registration.
        try { inspect(); } catch (error) { cleanup(); throw error; }
      }
      return promise;
    },
    isSettled: () => settled,
    supersede() { settle('superseded', driver.records.get(submissionId), 'new_dispatch'); },
    // Dispatcher sends one protocol interrupt; its result normally confirms stopping. Without a confirmation
    // within stopConfirmMs the card settles as stopped-unconfirmed so it never stays in progress.
    interrupt(_text, reason) {
      if (settled) return undefined;
      stopReason = reason || 'user_interrupt';
      // 这一轮早已答完、只是在等后台：引擎不会再为它回停止确认，当场收尾。
      if (hold) { settle('interrupted', driver.records.get(submissionId), stopReason, '', { text: hold.text(), extra: {} }); return undefined; }
      if (!stopTimer) {
        stopTimer = setTimeout(() => {
          const record = driver.records.get(submissionId);
          if (!settled) settle('interrupted', record, 'stop_unconfirmed', answerSoFar(record));
        }, stopConfirmMs);
        stopTimer.unref?.();
      }
      return undefined;
    },
    markProcessExit() { if (hold) hold.expire(); else settle('errored', driver.records.get(submissionId), 'native_connection_lost'); },
    // 小队每棒时限（#1155）：这一条现在是否在跑、是否停在等用户（审批 / 提问）、最近一次活动时间。
    activity() {
      const record = driver.records.get(submissionId);
      const mine = !!record && driver.active === record && !driver.closed && driver.runtime?.connection !== 'disconnected';
      const waiting = !!hold?.waitingOnAgents();
      return { lastAt: waiting ? Date.now() : lastActivityAt, running: mine || waiting, waiting: (mine || !!hold?.active) && !!driver.runtime?.requests?.length, stopping: !!stopReason };
    },
    // 到了每棒时限：按「等待回答超时」落终态，已流出的正文保留；不替用户打断引擎这一轮（迟到的回答由派发器补回卡片）。
    markTimedOut() {
      // 用户点了停止、在等引擎确认：让停止走完，不抢写超时、不交回负责人（#1155 复审 P1-1）。
      if (settled || stopReason) return;
      if (hold) { hold.expire(); return; }
      const record = driver.records.get(submissionId);
      settle('errored', record, 'response_timeout', answerSoFar(record));
    },
    getAttemptIdentity: () => ({ attemptId, runId, submissionId }),
  };
}

module.exports = { createClaudeNativeWatcher };
