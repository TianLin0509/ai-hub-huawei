'use strict';
// 结构化信息展示（2026-11-30）：结构化 Claude 一轮的细节，只取引擎真实给出的字段，拿不到就是 null，绝不估算。
// 字段口径来自真机探针（Claude Code 2.1.x · haiku）：
//   result.usage            —— 本轮（per turn）：input / cache_read / cache_creation / output，output_tokens_details.thinking_tokens；
//   result.total_cost_usd   —— Claude 进程启动以来累计（第二轮 0.00229 = 0.00141 + 0.00088），不是本轮；
//   result.modelUsage       —— 同上，进程累计；result.model_usage_since_last_result 才是本轮（按模型分，含 costUSD / webSearchRequests）；
//   result.duration_api_ms  —— 进程累计（1265 → 12347），不能当本轮模型耗时；本轮模型耗时用逐帧的 generation.activeMs；
//   result.stop_reason      —— API 的停止原因（end_turn / max_tokens / refusal / tool_use…）；subtype / terminal_reason / is_error 说明回合怎么结束。

const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

function sinceLastResult(result) {
  const since = result && result.model_usage_since_last_result;
  return since && typeof since === 'object' ? Object.values(since).filter(v => v && typeof v === 'object') : null;
}

// 本轮费用：优先「上次结果以来」按模型求和；没有这项时，只有进程第一轮（result_index 0）的累计值才等于本轮；
// 老版本 CLI 两项都没有时沿用 total_cost_usd（与改版前一致）。
function turnCostUsd(result) {
  if (!result) return null;
  const since = sinceLastResult(result);
  if (since && since.length) {
    const sum = since.reduce((acc, m) => acc + (num(m.costUSD) || 0), 0);
    return sum > 0 ? sum : null;
  }
  const total = num(result.total_cost_usd);
  if (total === null || total <= 0) return null;
  if (result.result_index === undefined || result.result_index === 0) return total;
  return null;
}

function cacheOf(usage) {
  if (!usage) return null;
  const read = num(usage.cache_read_input_tokens), write = num(usage.cache_creation_input_tokens), fresh = num(usage.input_tokens);
  if (read === null && write === null) return null;
  const total = (read || 0) + (write || 0) + (fresh || 0);
  return { read: read || 0, write: write || 0, fresh: fresh || 0, hitPct: total > 0 ? Math.round((read || 0) / total * 100) : null };
}

const ABNORMAL_API_STOPS = new Set(['max_tokens', 'refusal', 'model_context_window_exceeded', 'pause_turn']);

function stopOf(result, status) {
  if (!result && !status) return null;
  const r = result || {};
  const errors = Array.isArray(r.errors) ? r.errors.filter(Boolean).map(String) : [];
  return {
    status: status || null,                                  // completed / failed / interrupted（Hub 记录）
    apiReason: typeof r.stop_reason === 'string' ? r.stop_reason : null,
    subtype: typeof r.subtype === 'string' ? r.subtype : null,
    terminal: typeof r.terminal_reason === 'string' ? r.terminal_reason : null,
    isError: r.is_error === true,
    apiErrorStatus: num(r.api_error_status),
    error: errors.join('; ') || (r.is_error === true && typeof r.result === 'string' ? r.result.slice(0, 200) : null),
  };
}

// 回合非正常结束的一句话；正常结束返回 null（状态行不显示）。
function abnormalStopText(stop) {
  if (!stop) return null;
  if (stop.apiReason === 'max_tokens') return '上轮输出被截断（达到输出上限）';
  if (stop.apiReason === 'model_context_window_exceeded') return '上轮超出上下文窗口，输出被截断';
  if (stop.apiReason === 'refusal') return '上轮被模型拒答';
  if (stop.status === 'interrupted') return '上轮已中断';
  if (stop.subtype === 'error_max_turns') return '上轮达到最大轮数后停止';
  if (stop.status === 'failed' || stop.isError) return '上轮出错' + (stop.error ? '：' + stop.error : stop.apiErrorStatus ? `（接口 ${stop.apiErrorStatus}）` : '');
  if (stop.apiReason && ABNORMAL_API_STOPS.has(stop.apiReason)) return `上轮停在 ${stop.apiReason}`;
  return null;
}

// 本轮联网：服务端联网工具次数（WebSearch 在 model_usage_since_last_result.webSearchRequests，
// usage.server_tool_use 实测常为 0，两者取大）。
function webOf(usage, result) {
  const since = sinceLastResult(result);
  const sinceSearch = since ? since.reduce((acc, m) => acc + (num(m.webSearchRequests) || 0), 0) : null;
  const server = usage && usage.server_tool_use || null;
  const searches = Math.max(sinceSearch || 0, num(server && server.web_search_requests) || 0);
  const fetches = num(server && server.web_fetch_requests) || 0;
  if (sinceSearch === null && !server) return null;
  return { searches, serverFetches: fetches };
}

function thinkingOf(record, usage) {
  const tokens = num(usage && usage.output_tokens_details && usage.output_tokens_details.thinking_tokens);
  const ms = num(record && record.thinkingMs);
  if (!tokens && !ms) return null;
  return { ms: ms || null, tokens: tokens || null };
}

// 自动压缩：compact_boundary 帧记下的压缩前 token；压缩后取紧接着的第一次主回合模型调用的输入（真实上下文）。
function compactionsOf(record, frames) {
  const list = Array.isArray(record && record.compactions) ? record.compactions : [];
  if (!list.length) return [];
  const { inputTokens } = require('./claude-turn-metrics');
  const calls = (frames || []).filter(f => f && f.type === 'assistant' && !f.parent_tool_use_id && f.message && f.message.usage && Number.isFinite(f.hubObservedAt))
    .sort((a, b) => a.hubObservedAt - b.hubObservedAt);
  return list.map(c => {
    const after = calls.find(f => f.hubObservedAt >= c.at);
    return { trigger: c.trigger || null, preTokens: num(c.preTokens), postTokens: after ? inputTokens(after.message.usage) : null, at: c.at || null };
  });
}

function claudeTurnDetails(record, frames, metrics = {}) {
  if (!record) return null;
  const result = record.result || null;
  const usage = record.usage || (result && result.usage) || null;
  const terminal = ['completed', 'failed', 'interrupted'].includes(record.status);
  const details = {
    cache: cacheOf(usage),
    thinking: thinkingOf(record, usage),
    stop: terminal ? stopOf(result, record.status) : null,
    web: webOf(usage, result),
    compactions: compactionsOf(record, frames),
    modelMs: metrics.generation && !metrics.generation.invalid ? num(metrics.generation.activeMs) : null,
    sessionCostUsd: result && num(result.total_cost_usd) > 0 ? num(result.total_cost_usd) : null,
    numTurns: num(result && result.num_turns),
    permissionDenials: Array.isArray(result && result.permission_denials) ? result.permission_denials.length : null,
  };
  return details;
}

// 后台续跑并入同一张卡：数量相加，停止原因 / 会话累计取最后一段。
function mergeTurnDetails(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const add = (x, y) => (x === null || x === undefined) && (y === null || y === undefined) ? null : (x || 0) + (y || 0);
  const cache = a.cache || b.cache ? (() => {
    const read = add(a.cache?.read, b.cache?.read) || 0, write = add(a.cache?.write, b.cache?.write) || 0, fresh = add(a.cache?.fresh, b.cache?.fresh) || 0;
    const total = read + write + fresh;
    return { read, write, fresh, hitPct: total > 0 ? Math.round(read / total * 100) : null };
  })() : null;
  const thinking = a.thinking || b.thinking ? { ms: add(a.thinking?.ms, b.thinking?.ms), tokens: add(a.thinking?.tokens, b.thinking?.tokens) } : null;
  const web = a.web || b.web ? { searches: add(a.web?.searches, b.web?.searches) || 0, serverFetches: add(a.web?.serverFetches, b.web?.serverFetches) || 0 } : null;
  return { cache, thinking, web, stop: b.stop || a.stop, compactions: [...(a.compactions || []), ...(b.compactions || [])],
    modelMs: add(a.modelMs, b.modelMs), sessionCostUsd: b.sessionCostUsd || a.sessionCostUsd, numTurns: add(a.numTurns, b.numTurns),
    permissionDenials: add(a.permissionDenials, b.permissionDenials) };
}

// get_context_usage 的精简版（进 nativeRuntime.contextBreakdown 给界面画条形图）。
function compactContextUsage(usage, now = Date.now()) {
  if (!usage || !Array.isArray(usage.categories)) return null;
  const mcp = new Map();
  for (const tool of Array.isArray(usage.mcpTools) ? usage.mcpTools : []) {
    const key = String(tool && tool.serverName || '');
    if (key) mcp.set(key, (mcp.get(key) || 0) + (num(tool.tokens) || 0));
  }
  return {
    categories: usage.categories.filter(c => c && c.name).map(c => ({ id: String(c.id || c.name), name: String(c.name), tokens: num(c.tokens) || 0,
      kind: String(c.kind || (c.isDeferred ? 'deferred' : 'used')) })),
    totalTokens: num(usage.totalTokens), maxTokens: num(usage.maxTokens), percentage: num(usage.percentage),
    autoCompactThreshold: num(usage.autoCompactThreshold), autoCompactEnabled: usage.isAutoCompactEnabled === true,
    memoryFiles: (Array.isArray(usage.memoryFiles) ? usage.memoryFiles : []).slice(0, 30).map(f => ({ path: String(f.path || ''), type: String(f.type || ''), tokens: num(f.tokens) || 0 })),
    mcpServers: [...mcp].map(([name, tokens]) => ({ name, tokens })).sort((x, y) => y.tokens - x.tokens).slice(0, 20),
    toolCalls: (usage.messageBreakdown && Array.isArray(usage.messageBreakdown.toolCallsByType) ? usage.messageBreakdown.toolCallsByType : [])
      .slice(0, 12).map(t => ({ name: String(t.name || ''), tokens: (num(t.callTokens) || 0) + (num(t.resultTokens) || 0) })),
    model: typeof usage.model === 'string' ? usage.model : null,
    observedAt: now,
  };
}

module.exports = { claudeTurnDetails, mergeTurnDetails, turnCostUsd, abnormalStopText, compactContextUsage, cacheOf };
