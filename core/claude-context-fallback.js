'use strict';

// Claude 会话的上下文占用兜底（Issue #45，2026-12-03）。
// 正常来源是 Claude 状态栏上报（scripts/claude-hub-statusline.js）。成员版在两种情况下不接管状态栏
// （core/claude-hook-integration.js）：电脑上找不到 Node.js，或用户已经配了自己的状态栏——这时侧栏一直是「—」。
// 兜底：读会话记录里最近一次回复的输入量（主进程 core/session-token-usage.js 的 context），按上下文窗口折成百分比。
// 只用于 Claude 本体会话；CodeAgent 由屏幕 Stats 面板读（core/codeagent-screen-stats.js），不在这里改。

const DEFAULT_WINDOW = 200000;
const LONG_WINDOW = 1000000;

function isClaudeSession(session) {
  return /^claude(?:-resume)?$/.test(String(session?.kind || ''));
}

// 上下文窗口：状态栏报过就用它；模型名带 [1m] 的是百万窗口；其余按 Claude Code 默认的 200K。
function contextWindowFor(session) {
  const reported = Number(session?.contextMax);
  if (Number.isFinite(reported) && reported > 0) return reported;
  const model = String(session?.currentModel?.id || session?.currentModel?.displayName || '');
  return /\[1m\]|(?:^|[-_\s])1m\b/i.test(model) ? LONG_WINDOW : DEFAULT_WINDOW;
}

// 从会话累计用量（含最近一次请求的输入量 context）推出上下文占用；推不出返回 null。
function transcriptContext(session, usage) {
  if (!isClaudeSession(session)) return null;
  const used = Number(usage?.context);
  if (!Number.isFinite(used) || used <= 0) return null;
  const window = contextWindowFor(session);
  return { contextPct: Math.min(100, used / window * 100), contextUsed: used, contextWindow: window, contextSource: 'transcript' };
}

// 状态栏的读数优先：本次运行收到过状态栏读数就不再用会话记录覆盖。
// 重启后从存档读回的占用不知道来源（contextSource 不存档），照样允许会话记录刷新，否则会一直停在旧值。
function shouldApplyTranscript(session) {
  return typeof session?.contextPct !== 'number' || session.contextSource !== 'statusline';
}

// 读不到占用时，悬停说明原因（「上下文 未知」）。
function contextUnknownReason(session) {
  const usage = session?.sessionUsage;
  if (isClaudeSession(session)) {
    if (usage && Number(usage.total) === 0) return '这条模型线路回报的 token 用量为 0，算不出上下文占用';
    if (usage && usage.context === 0) return '这条模型线路没有回报输入 token，算不出上下文占用';
    return '还没读到上下文占用：Claude 状态栏没有上报（电脑上没找到 Node.js，或已有自己的状态栏，Hub 不覆盖），会话记录里也还没有带用量的回复；收到一次回复后会自动显示';
  }
  return '这个会话还没有上报上下文占用；收到一次回复后会自动显示';
}

function contextSourceNote(session) {
  if (session?.contextSource !== 'transcript') return '';
  const window = contextWindowFor(session);
  return `按会话记录里最近一次回复估算（窗口 ${window >= LONG_WINDOW ? '1M' : Math.round(window / 1000) + 'K'}）`;
}

module.exports = { DEFAULT_WINDOW, LONG_WINDOW, isClaudeSession, contextWindowFor, transcriptContext,
  shouldApplyTranscript, contextUnknownReason, contextSourceNote };
