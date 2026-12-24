'use strict';
// 群聊 Claude 结构化成员：后台（claude 进程）在一轮中途退出后，按会话记录给那一轮下结论（2026-12-08 负责人 #739 / #761，真机 S8）。
//
// 引擎在断线时把在途提交记成 unknown（claude-native-session disconnect / _reconnect），群聊派发据此落成「结果待核对」；
// 普通会话连上后会自动按记录核对（_start 里的 reconcileFromHistory），群聊成员被有意排除在外（防止无人看着时重复派工），
// 于是这一轮永远停在「待核对」，会话也一直 unreconciled，之后的重发在 submit 处被拒，又落回「待核对」。
//
// 分工（#761 复核）：
//   - 给卡片下结论（settleFromRecord）：只在旧进程确实不在了（连接已断 / 传输失败 / 正在换代 / 会话已关，或这条已不是在途的那条）时，
//     直接读原生会话记录（jsonl，读文件不需要活进程）：有这条提问 → 被中断；没有 → 没送到。旧进程还活着（例如只是提交确认超时）
//     一律不下结论、不解锁，保持「待核对」交给人。
//   - 解锁会话以便重发（unblockForSend）：只在下过「进程已退出」结论、且控制器已经换代重连（epoch 变了）之后，
//     做和「核对上次任务」按钮相同的登记（reconcileFromHistory：不重发旧消息、不追认成功）。同一会话的并发调用合并成一次。
const { inspect } = require('./claude-recovery-history');

const CONNECT_WAIT_MS = 30_000;
const POLL_MS = 100;
const deaths = new WeakMap();      // native → Map(submissionId → 判定进程已退出时的 epoch)
const reconciling = new WeakMap(); // native → 在途的 reconcileFromHistory

function partialOf(native, record) {
  try { return native.transcript?.().find(item => item.id === record.userMessageId + ':assistant')?.text || ''; }
  catch { return ''; }
}

// 旧进程是否还在执行这一条：连接正常、没在换代、这条仍是在途的那条。
function stillRunning(native, record) {
  return !native.closed && native.runtime?.connection === 'connected' && !native.client?.failure
    && !native.reconnecting && !native.reconnectPending && native.active === record;
}

// 卡片结论。返回 { evidence, partialText } / { alive: true } / { error }。
// evidence：received（记录里有这条提问）/ not-found（记录在、没有这条）/ history-missing（读不到记录）。
// dispatchEpoch：派发这条时会话所在的 epoch（派发器在派发当刻记下）；没给时按当前状态倒推。
async function settleFromRecord(native, submissionId, { dispatchEpoch } = {}) {
  const record = native && submissionId ? native.records?.get(submissionId) : null;
  if (!record) return { error: '找不到这条提交' };
  // 已经有终态（例如确认超时后迟到的回显让活着的进程把这一轮跑完了）：不是中断，不下结论（#783 P2）。
  if (['completed', 'failed', 'interrupted'].includes(record.status)) return { terminal: record.status };
  const partialText = partialOf(native, record);
  if (record.reconciliation?.history) return { evidence: record.reconciliation.history, partialText };
  if (stillRunning(native, record)) return { alive: true };
  if (!deaths.has(native)) deaths.set(native, new Map());
  // 记下旧进程那一代的 epoch：控制器已经换代连上（连接正常、不在重连）时，旧进程是上一代。
  // 优先用派发当刻记下的 epoch（#783 P1：控制器 _reconnect 在 await start() 的空档里 epoch 已经加一，倒推会把新一代错记成旧进程）。
  // 没给时兜底倒推：已换代连上，或已进入新一代正在启动（reconnectPending 但不在 reconnecting），旧进程都是上一代。
  const epoch = Number(native.runtime?.epoch) || 0;
  const inNewEpoch = !native.reconnecting && (native.runtime?.connection === 'connected' ? !native.reconnectPending
    : native.runtime?.connection === 'connecting' && native.reconnectPending);
  const deadEpoch = Number.isFinite(dispatchEpoch) ? dispatchEpoch : inNewEpoch ? epoch - 1 : epoch;
  if (!deaths.get(native).has(submissionId)) deaths.get(native).set(submissionId, deadEpoch);
  try {
    const identity = { submissionId, userMessageId: record.userMessageId, promptFingerprint: record.fingerprint,
      text: record.text, content: record.content, commandName: record.commandName || null };
    const evidence = (await inspect(native, [identity])).get(record.userMessageId) || null;
    return { evidence, partialText };
  } catch (error) {
    return { error: error && error.message || String(error) };
  }
}

function waitReconnected(native, sinceEpoch, timeoutMs) {
  const ready = () => !native.closed && native.runtime?.connection === 'connected' && !native.reconnecting
    && !native.reconnectPending && (Number(native.runtime?.epoch) || 0) > sinceEpoch;
  if (ready()) return Promise.resolve('ready');
  return new Promise(resolve => {
    let poll = null, timer = null;
    const done = result => { clearInterval(poll); clearTimeout(timer); native.off?.('state', check); resolve(result); };
    // 状态事件 + 轮询：reconnect() 在 finally 里才清 reconnectPending，之后不再发 state（#761 P0-2），只靠事件会白等到超时。
    function check() { if (native.closed) done('closed'); else if (ready()) done('ready'); }
    native.on?.('state', check);
    poll = setInterval(check, POLL_MS); poll.unref?.();
    timer = setTimeout(() => done('timeout'), timeoutMs); timer.unref?.();
  });
}

// 重发前解锁。返回 { ok: true } / { ok: false, alive: true }（旧进程还活着或没有下过退出结论：不解锁）/ { ok: false, error }。
async function unblockForSend(native, { connectWaitMs = CONNECT_WAIT_MS, onWaiting } = {}) {
  if (!native || native.closed) return { ok: false, error: '成员会话已关闭' };
  if (!native.unreconciled) return { ok: true };
  const marks = deaths.get(native);
  if (!marks || !marks.size) return { ok: false, alive: true };
  const sinceEpoch = Math.max(...marks.values());
  if ((Number(native.runtime?.epoch) || 0) <= sinceEpoch || native.runtime?.connection !== 'connected'
      || native.reconnecting || native.reconnectPending) {
    try { onWaiting?.(); } catch { /* 提示失败不挡恢复 */ }
    const waited = await waitReconnected(native, sinceEpoch, connectWaitMs);
    if (waited === 'closed') return { ok: false, error: '成员已切到终端' };
    if (waited === 'timeout') return { ok: false, error: 'Claude 后台还没有重新连上' };
  }
  // 新一代进程里又有在途的一条（还在跑）：不在它跑的时候登记核对。
  if (native.active) return { ok: false, alive: true };
  if (native.unreconciled) {
    let pending = reconciling.get(native);
    if (!pending) {
      pending = native.reconcileFromHistory({ source: 'hub-group' }).finally(() => reconciling.delete(native));
      reconciling.set(native, pending);
    }
    try { await pending; } catch (error) { return { ok: false, error: error && error.message || String(error) }; }
  }
  marks.clear();
  return native.unreconciled ? { ok: false, error: '还有旧提交需要核对' } : { ok: true };
}

module.exports = { settleFromRecord, unblockForSend, stillRunning };
