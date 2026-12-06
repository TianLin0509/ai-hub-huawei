'use strict';

// A group wait can end without the native submission having an outcome. Keep
// that distinction in the persisted failure contract, bound to this attempt.
function nativeUnknownOutcome(result, { claude, codex, acp, submissionId, providerTurnId } = {}) {
  if (!submissionId || result.status !== 'errored') return result;
  const record = claude?.records.get(submissionId);
  const runtime = (acp || codex)?.runtime;
  const submission = runtime?.submission;
  const claudeUnknown = record?.submissionId === submissionId && record.status === 'unknown';
  const nativeUnknown = submission?.id === submissionId && (submission.status === 'unknown'
    || (runtime.state === 'unknown' && providerTurnId && runtime.turnId === providerTurnId
      && submission.turnId === providerTurnId));
  const explicitUnknown = result.unconfirmed === true;
  if (!claudeUnknown && !nativeUnknown && !explicitUnknown) return result;
  const signalSource = claudeUnknown ? 'claude-stream-json' : nativeUnknown ? (acp ? 'acp' : 'codex-app-server') : result.signalSource || null;
  return { ...result, reason: 'submission_unknown', finality: 'unknown',
    ...(explicitUnknown || (acp && nativeUnknown) ? { promptDelivered: null } : {}),
    submissionId, userMessageId: record?.userMessageId || result.userMessageId || null,
    providerTurnId: result.providerTurnId || providerTurnId || null,
    signalSource,
    failure: { code: 'submission_unknown', category: 'reconciliation', retryable: false, autoRetry: false,
      action: 'reconcile_native_history', summary: '本条提交待核对' } };
}

module.exports = { nativeUnknownOutcome };
