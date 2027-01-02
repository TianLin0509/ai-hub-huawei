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

// 复用启动时已算好的输入预算（已扣除输出和安全余量），界面刷新不再读取模型目录。
function proxyLaunchWindow(env) {
  const value = Number(env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// 优先用用户按「provider + modelId」设置的自定义上下文覆盖；其次用 CLI 回报的实际值；
// 尚未回报时，按本次启动的手动值、模型标志和默认值依次推算。
function contextWindowFor(session, options = {}) {
  const pool = require('./unified-model-pool');
  const overrides = Object.prototype.hasOwnProperty.call(options, 'modelContextOverrides')
    ? options.modelContextOverrides
    : pool.getRuntimeContextOverrides();
  const { provider, modelId } = pool.sessionProviderAndModel(session);
  let modelOverride = pool.resolveModelContextOverride(overrides, provider, modelId);
  if (!modelOverride && (session?.companyGatewayId || session?.companyUpstream === 'gateway')) {
    const gwSource = `api-source:${String(session.companyGatewayId || 'default').trim()}`;
    modelOverride = pool.resolveModelContextOverride(overrides, gwSource, modelId);
  }
  if (modelOverride) return modelOverride;
  const reported = Number(session?.contextMax);
  if (Number.isFinite(reported) && reported > 0) return reported;
  if (require('./agent-context-windows').valid(session?.contextWindowOverride)) return session.contextWindowOverride;
  const model = String(session?.currentModel?.id || session?.currentModel?.displayName || '');
  return /\[1m\]|(?:^|[-_\s])1m\b/i.test(model) ? LONG_WINDOW : DEFAULT_WINDOW;
}

// 部分状态栏只有用量，窗口缺失或为 0。沿用已知内置/启动分母（不把自定义覆盖写回 session.contextMax），
// 避免切回客户端猜的默认百分比或覆盖反代真实的启动预算。
function withStatusWindow(session, payload) {
  if (!isClaudeSession(session) || payload.contextMax > 0 || payload.contextEffectiveMax > 0) return payload;
  const automatic = session.companyRoute === 'proxy' && session.contextMax > 0;
  if (!session.contextWindowOverride && !automatic) return payload;
  const contextMax = contextWindowFor(session, { modelContextOverrides: {} });
  // 状态栏可能只更新模型名或额度。无效的窗口不能清空启动预算，已有实测百分比优先。
  if (!(payload.contextUsed > 0) || (!session.contextWindowOverride && Number.isFinite(payload.contextPct))) {
    return Object.hasOwn(payload, 'contextMax') ? { ...payload, contextMax } : payload;
  }
  return { ...payload, contextMax, contextPct: Math.min(100, payload.contextUsed / contextMax * 100) };
}

// 仅真实终端的状态栏用量由界面单独接收，改名、记账的启动快照不能覆盖它。
// 卡片的 get_context_usage 由主进程上报，此时 session-updated 本身就带着新读数。
function preserveLiveContext(local, update) {
  if (local.companyRoute !== 'proxy' || !isClaudeSession(local) || local.contextSource !== 'statusline'
      || local.runtimeBackend === 'claude-stream-json' || update.runtimeBackend === 'claude-stream-json'
      || !(local.contextMax > 0) || (update.kind && !isClaudeSession(update))
      || (update.companyRoute && update.companyRoute !== local.companyRoute)
      || (update.id && local.id && update.id !== local.id)
      || (update.companyGatewayId && local.companyGatewayId && update.companyGatewayId !== local.companyGatewayId)
      || (update.channelFence != null && local.channelFence != null && update.channelFence !== local.channelFence)
      || (update.nativeRuntime && local.nativeRuntime && update.nativeRuntime.epoch !== local.nativeRuntime.epoch)) return update;
  let merged = update;
  for (const key of ['contextMax', 'contextPct', 'contextUsed']) {
    if (Object.hasOwn(update, key) && update[key] !== local[key] && typeof local[key] === 'number') {
      if (merged === update) merged = { ...update };
      merged[key] = local[key];
    }
  }
  return merged;
}

// 从会话累计用量（含最近一次请求的输入量 context）推出上下文占用；推不出返回 null。
function transcriptContext(session, usage, options = {}) {
  if (!isClaudeSession(session)) return null;
  const used = Number(usage?.context);
  if (!Number.isFinite(used) || used <= 0) return null;
  const window = contextWindowFor(session, options);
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

function contextSourceNote(session, options = {}) {
  if (session?.contextSource !== 'transcript') return '';
  const window = contextWindowFor(session, options);
  const label = session.contextWindowOverride ? require('./agent-context-windows').display(window) || String(window)
    : require('./unified-model-pool').formatContextWindow(window);
  return `按会话记录里最近一次回复估算（窗口 ${label}）`;
}

module.exports = { DEFAULT_WINDOW, LONG_WINDOW, isClaudeSession, proxyLaunchWindow, contextWindowFor, transcriptContext, withStatusWindow, preserveLiveContext,
  shouldApplyTranscript, contextUnknownReason, contextSourceNote };
