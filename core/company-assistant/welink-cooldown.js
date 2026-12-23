'use strict';
// WeLink 限流后的等待时间（2026-12-22）：以前不管连续撞几次都只停 30 秒，到点所有后台取数又按原速一起上，马上再撞。
// 现在连续限流时后台等待逐级加长（30 秒 → 1 → 2 → 5 分钟）；手机对话和本人操作仍只等 30 秒，先恢复。
// 共享黑板（跨进程）和本进程队列用同一套规则。
const LADDER_MS = Object.freeze([30000, 60000, 120000, 300000]);
const URGENT_MS = LADDER_MS[0];
const RECOVER_OKS = 10;            // 连续成功这么多次，才算真的恢复，回到第一级
const FORGET_MS = 10 * 60000;      // 离上次限流这么久，也回到第一级
// 只有会被这条额度限流的查询成功才算恢复：登录状态、版本、邮件和日程走别的接口。
const countsForRecovery = args => !['auth', '--version', 'version', 'mail', 'calendar'].includes(String((args || [])[0] || ''));

function onLimited(prev, now) {
  const streak = prev?.lastLimitedAt && now - prev.lastLimitedAt < FORGET_MS ? Number(prev.consecutive) || 0 : 0;
  return { consecutive: streak + 1, lastLimitedAt: now, okStreak: 0, until: now + LADDER_MS[Math.min(streak, LADDER_MS.length - 1)], urgentUntil: now + URGENT_MS };
}
function onOk(prev) {
  if (!prev?.consecutive) return prev;
  const okStreak = (Number(prev.okStreak) || 0) + 1;
  return okStreak >= RECOVER_OKS ? { ...prev, consecutive: 0, okStreak: 0 } : { ...prev, okStreak };
}
// 旧版写的状态没有 urgentUntil：按原来的口径，所有请求都等到 until。
const pausedUntil = (cool, background) => Number(background ? cool?.until : cool?.urgentUntil ?? cool?.until) || 0;

// 登录失效（2026-12-22）：auth status 说有效、真实查询却一直报缺签名或要登录。以前按普通出错处理，助理一轮逐个会话查完、
// 每条再带出一次核对，黄区掉登录后每 3 秒一次、近 50 分钟没停。现在连续两次就停下，隔 1、2、5 分钟放一条查询试，成功一次即恢复。
const LOST_AFTER = 2, LOST_LADDER_MS = Object.freeze([60000, 120000, 300000]);
const LOST_TEXT = 'WeLink 登录失效，请重新登录';
function onLost(prev, now) {
  const last = prev && (prev.count >= LOST_AFTER || now - prev.at < FORGET_MS) ? prev : null; // 很久前偶发的一次不累计
  const count = (last?.count || 0) + 1, step = last?.step || 0, open = count >= LOST_AFTER;
  return { count, at: now, since: last?.since || now, step: open ? step + 1 : 0, until: open ? now + LOST_LADDER_MS[Math.min(step, LOST_LADDER_MS.length - 1)] : 0 };
}
const isLost = state => (state?.count || 0) >= LOST_AFTER;

module.exports = { LOST_AFTER, LOST_LADDER_MS, LOST_TEXT, onLost, isLost, LADDER_MS, URGENT_MS, RECOVER_OKS, FORGET_MS, countsForRecovery, onLimited, onOk, pausedUntil };
