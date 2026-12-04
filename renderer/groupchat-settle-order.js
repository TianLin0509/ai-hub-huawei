'use strict';

// 群聊「已结束成员占位」的排序时刻（Issue #124 第 2 轮）。
//
// 本轮还没落成正式消息的成员，渲染层先画一张占位卡。成员说完、出错、中断、缺席后，
// 这张卡按「结束时刻」插回消息流（core/groupchat-timeline-order.js），只有还在说的留在最下方。
// 这里统一回答三件事，推送处理、整面渲染、局部 patch 都走它，口径一致：
//   1. 什么状态算「已结束」：完成、手动提取，加上出错/缺席/被取代/中断/已移交；
//   2. 结束时刻什么时候记、记成多少：进入结束态那一刻记一次，之后不再变（不随心跳或
//      服务端 updatedAt 漂移），回到进行态就清掉；
//   3. 局部 patch 什么时候必须改走整面重画：卡片刚进入结束态、还没被挪到它的时刻位置。

const ENDED_STATUSES = new Set([
  'completed', 'manual_extracted',
  'errored', 'absent', 'superseded', 'interrupted', 'handed_off',
]);

// 服务端 attempt 的终态（core/groupchat-attempt-protocol.js 的 TERMINAL_ATTEMPT_STATES）。
const TERMINAL_ATTEMPT_STATUSES = new Set([
  'completed', 'failed', 'interrupted', 'superseded', 'absent', 'handed_off',
]);

function isEndedStatus(status) {
  return ENDED_STATUSES.has(String(status || ''));
}

function _time(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 服务端 attempt 记录的结束时刻；attempt 还没到终态时它的 updatedAt 只是发送/确认时刻，不能拿来排序。
function attemptEndedAt(attempt) {
  if (!attempt || !TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status || ''))) return 0;
  return _time(attempt.completedAt) || _time(attempt.updatedAt);
}

/**
 * 推送（attempt-changed / partial-update）写缓存时算新的 settledAt。
 * @param {object|undefined} prev 旧的占位缓存
 * @param {string} nextStatus 新的界面状态
 * @param {number} [eventAt] 事件自带的发生时刻（服务端 completedAt / updatedAt）
 * @param {number} [now]
 * @returns {number|undefined} 进行态返回 undefined（清掉）
 */
function settledAtOnUpdate(prev, nextStatus, eventAt, now = Date.now()) {
  if (!isEndedStatus(nextStatus)) return undefined;
  if (prev && isEndedStatus(prev.status) && _time(prev.settledAt)) return _time(prev.settledAt);
  return _time(eventAt) || now;
}

/**
 * 整面渲染时决定一张占位卡放哪。
 * @returns {{ended:boolean, settledAt:number, turnNum:(number|null)}}
 *   ended=false：还在说，放最下方；ended=true：按 settledAt 插回消息流。
 *   缓存里还没记结束时刻（例如从服务端快照恢复）时，先用 attempt 终态时刻，再用 now，并写回 partial，
 *   之后每次重画都用同一个值。
 */
function placePendingCard({ partial, attempt, currentTurn, now = Date.now() } = {}) {
  const turn = Number(currentTurn);
  const turnNum = Number.isFinite(turn) && turn > 0 ? turn : null;
  const status = partial && partial.status;
  if (!partial || !isEndedStatus(status)) {
    if (partial && 'settledAt' in partial) delete partial.settledAt;
    return { ended: false, settledAt: 0, turnNum };
  }
  if (!_time(partial.settledAt)) partial.settledAt = attemptEndedAt(attempt) || now;
  return { ended: true, settledAt: _time(partial.settledAt), turnNum };
}

/**
 * 局部 patch 能否原地替换：结束态的卡片必须已经按同一个结束时刻摆好位置，否则返回 false 让调用方整面重画。
 * @param {number|undefined} placedAt 上次整面渲染时这张卡被摆放用的结束时刻（还在最下方时为 undefined）
 */
function canPatchInPlace(partial, placedAt) {
  if (!partial || !isEndedStatus(partial.status)) return !placedAt;
  return !!placedAt && placedAt === _time(partial.settledAt);
}

module.exports = {
  ENDED_STATUSES,
  isEndedStatus,
  attemptEndedAt,
  settledAtOnUpdate,
  placePendingCard,
  canPatchInPlace,
};
