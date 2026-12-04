'use strict';

// 「用户此刻是不是真的在看这个会话」（2026-12-04 审查 D12）：只看窗口焦点不够——人走开了窗口仍可能聚焦在前台，
// 这时答完的会话照样要弹桌面小卡。所以再加两条：近 2 分钟内有键鼠操作；对话区没被全屏预览遮住。

const ACTIVITY_IDLE_MS = 2 * 60 * 1000;
const ACTIVITY_EVENTS = ['keydown', 'mousedown', 'mousemove', 'wheel'];

// 在 target（document）上记最近一次键鼠操作的时间；mousemove 这类高频事件按 throttleMs 节流，只记时间不做别的。
function createActivityTracker({ target, now = () => Date.now(), throttleMs = 1000 } = {}) {
  let lastAt = now();
  const onActivity = () => {
    const t = now();
    if (t - lastAt >= throttleMs) lastAt = t;
  };
  for (const name of ACTIVITY_EVENTS) {
    try { target?.addEventListener?.(name, onActivity, { capture: true, passive: true }); } catch { /* 没有 DOM 时只按启动时间算 */ }
  }
  return {
    lastActivityAt: () => lastAt,
    recentlyActive: (idleMs = ACTIVITY_IDLE_MS, at = now()) => at - lastAt < idleMs,
  };
}

// v：hasFocus、visible（窗口没最小化）、pageOpen（应用页 / 工作区 / 会议室遮住了会话）、
// conversationHidden（全屏预览把对话区藏起来了）、recentlyActive（近 2 分钟有键鼠操作）、activeSessionId、focusedSplitId。
function isViewingSession(id, v = {}) {
  if (!id || !v.hasFocus || !v.visible || !v.recentlyActive) return false;
  if (v.pageOpen || v.conversationHidden) return false;
  return id === v.activeSessionId || id === v.focusedSplitId;
}

module.exports = { ACTIVITY_IDLE_MS, ACTIVITY_EVENTS, createActivityTracker, isViewingSession };
