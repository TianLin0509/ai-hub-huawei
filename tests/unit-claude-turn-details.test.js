'use strict';
// 结构化 Claude 一轮细节的解析（字段形状取自真机探针），含字段缺失。
const assert = require('assert');
const d = require('../core/claude-turn-details');

// 第一轮：since 与 total 一致
const r1 = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', terminal_reason: 'completed', total_cost_usd: 0.00140554, result_index: 0,
  duration_ms: 1572, duration_api_ms: 1265, num_turns: 1, permission_denials: [],
  usage: { input_tokens: 2, cache_read_input_tokens: 14364, cache_creation_input_tokens: 6301, output_tokens: 3, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } },
  model_usage_since_last_result: { 'claude-haiku-5-5': { costUSD: 0.00140554, webSearchRequests: 0 } } };
// 第二轮：total 是进程累计，本轮费用取 since
const r2 = { ...r1, total_cost_usd: 0.00229009, result_index: 1, duration_api_ms: 12347,
  model_usage_since_last_result: { 'claude-haiku-5-5': { costUSD: 0.00088455, webSearchRequests: 0 } } };
assert.strictEqual(d.turnCostUsd(r1), 0.00140554);
assert.strictEqual(d.turnCostUsd(r2), 0.00088455, '本轮费用不是进程累计');
assert.strictEqual(d.turnCostUsd({ total_cost_usd: 0.5, result_index: 3 }), null, '没有 since 且不是第一轮：不知道本轮费用就不显示');
assert.strictEqual(d.turnCostUsd({ total_cost_usd: 0.5 }), 0.5, '老 CLI 两项都没有：沿用 total');
assert.strictEqual(d.turnCostUsd(null), null);

// 缓存命中率 = read / (fresh + read + write)
const c = d.cacheOf(r1.usage);
assert.deepStrictEqual(c, { read: 14364, write: 6301, fresh: 2, hitPct: Math.round(14364 / (14364 + 6301 + 2) * 100) });
assert.strictEqual(d.cacheOf({ input_tokens: 10, output_tokens: 1 }), null, '没有缓存字段就不显示');
assert.strictEqual(d.cacheOf(null), null);

// 整轮细节
const frames = [
  { type: 'assistant', hubObservedAt: 1000, message: { id: 'a', usage: { input_tokens: 2, cache_read_input_tokens: 150000, cache_creation_input_tokens: 30000 } } },
  { type: 'assistant', hubObservedAt: 5000, message: { id: 'b', usage: { input_tokens: 2, cache_read_input_tokens: 38000, cache_creation_input_tokens: 2000 } } },
];
const record = { status: 'completed', thinkingMs: 12400, compactions: [{ trigger: 'auto', preTokens: 180000, at: 3000 }],
  result: { ...r2, usage: { ...r1.usage, output_tokens_details: { thinking_tokens: 1200 } },
    model_usage_since_last_result: { m: { costUSD: 0.01, webSearchRequests: 2 } } } };
const det = d.claudeTurnDetails(record, frames, { generation: { activeMs: 4200, outputTokens: 10, calls: 2, method: 'per-call' } });
assert.deepStrictEqual(det.thinking, { ms: 12400, tokens: 1200 });
assert.strictEqual(det.web.searches, 2, 'WebSearch 次数取 since 里的 webSearchRequests（server_tool_use 实测为 0）');
assert.strictEqual(det.modelMs, 4200);
assert.strictEqual(det.sessionCostUsd, 0.00229009);
assert.deepStrictEqual(det.compactions, [{ trigger: 'auto', preTokens: 180000, postTokens: 40002, at: 3000 }], '压缩后取紧接着的第一次调用输入');
assert.strictEqual(det.stop.apiReason, 'end_turn');
assert.strictEqual(d.abnormalStopText(det.stop), null, '正常结束不显示');

// 字段缺失：一律 null / 空，不估算
const bare = d.claudeTurnDetails({ status: 'running' }, [], {});
assert.deepStrictEqual(bare, { cache: null, thinking: null, stop: null, web: null, compactions: [], modelMs: null, sessionCostUsd: null, numTurns: null, permissionDenials: null });
assert.strictEqual(d.claudeTurnDetails(null), null);
assert.deepStrictEqual(d.claudeTurnDetails({ status: 'completed', compactions: [{ trigger: 'manual', at: 1 }] }, []).compactions,
  [{ trigger: 'manual', preTokens: null, postTokens: null, at: 1 }]);

// 非正常结束
const stop = (status, extra) => d.claudeTurnDetails({ status, result: { ...r1, ...extra } }, []).stop;
assert.strictEqual(d.abnormalStopText(stop('completed', { stop_reason: 'max_tokens' })), '上轮输出被截断（达到输出上限）');
assert.strictEqual(d.abnormalStopText(stop('completed', { stop_reason: 'refusal' })), '上轮被模型拒答');
assert.strictEqual(d.abnormalStopText(stop('interrupted', { terminal_reason: 'aborted_streaming' })), '上轮已中断');
assert.strictEqual(d.abnormalStopText(stop('failed', { is_error: true, subtype: 'error_during_execution', errors: ['API Error: 500'] })), '上轮出错：API Error: 500');
assert.strictEqual(d.abnormalStopText(stop('failed', { is_error: true, subtype: 'error_max_turns' })), '上轮达到最大轮数后停止');
assert.strictEqual(d.abnormalStopText(null), null);

// 续跑合并
const m = d.mergeTurnDetails(det, { ...det, cache: { read: 10, write: 0, fresh: 0, hitPct: 100 }, thinking: { ms: 600, tokens: null }, sessionCostUsd: 0.05, compactions: [] });
assert.strictEqual(m.thinking.ms, 13000);
assert.strictEqual(m.thinking.tokens, 1200);
assert.strictEqual(m.cache.read, 14374);
assert.strictEqual(m.sessionCostUsd, 0.05);
assert.strictEqual(m.compactions.length, 1);
assert.strictEqual(d.mergeTurnDetails(null, det), det);

// get_context_usage 精简
const ctx = d.compactContextUsage({ categories: [{ id: 'system_prompt', name: 'System prompt', tokens: 2727, kind: 'used' }, { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 2313, isDeferred: true, kind: 'deferred' },
  { id: 'free_space', name: 'Free space', tokens: 775025, kind: 'free' }], totalTokens: 24975, maxTokens: 833000, percentage: 3, autoCompactThreshold: 800000, isAutoCompactEnabled: true,
  memoryFiles: [{ path: 'C:/x/CLAUDE.md', type: 'Project', tokens: 900 }], mcpTools: [{ name: 'a', serverName: 'docs', tokens: 161 }, { name: 'b', serverName: 'docs', tokens: 39 }],
  messageBreakdown: { toolCallsByType: [{ name: 'WebSearch', callTokens: 35, resultTokens: 652 }] }, model: 'claude-haiku-5-5' }, 42);
assert.strictEqual(ctx.categories.length, 3);
assert.strictEqual(ctx.categories[1].kind, 'deferred');
assert.strictEqual(ctx.autoCompactThreshold, 800000);
assert.deepStrictEqual(ctx.mcpServers, [{ name: 'docs', tokens: 200 }]);
assert.deepStrictEqual(ctx.toolCalls, [{ name: 'WebSearch', tokens: 687 }]);
assert.strictEqual(ctx.observedAt, 42);
assert.strictEqual(d.compactContextUsage({ totalTokens: 1 }), null, '没有分类就不给');

// 投影：思考块流式起止计时、卡片上的本轮费用（不是进程累计）与细节
const { captureClaudeMessage: capture, claudeTranscriptTurns: cards } = require('../core/claude-native-transcript');
const realNow = Date.now;
let clock = 10_000;
Date.now = () => clock;
try {
  const rec = { userMessageId: 'u', text: 'q', status: 'accepted', createdAt: 9_000 };
  capture(rec, { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', content: [] } } });
  capture(rec, { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
  clock = 13_500;
  // 实测顺序：这个块的完整 assistant 帧先到（会清掉流式草稿），之后才是 content_block_stop
  capture(rec, { type: 'assistant', uuid: 'm1-think', message: { id: 'm1', content: [{ type: 'thinking', thinking: '…' }] } });
  capture(rec, { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  capture(rec, { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }); // 重复的 stop 不重复计
  // 子 Agent 的思考不算主回合
  capture(rec, { type: 'stream_event', parent_tool_use_id: 't1', event: { type: 'message_start', message: { id: 's1', content: [] } } });
  capture(rec, { type: 'stream_event', parent_tool_use_id: 't1', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } });
  clock = 20_000;
  capture(rec, { type: 'stream_event', parent_tool_use_id: 't1', event: { type: 'content_block_stop', index: 0 } });
  assert.strictEqual(rec.thinkingMs, 3500);
  capture(rec, { type: 'assistant', uuid: 'm1', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }], usage: r1.usage } });
  Object.assign(rec, { status: 'completed', completedAt: 20_000, finalText: 'hi', usage: r2.usage, result: r2 });
  const answer = cards([rec]).find(t => t.role === 'assistant');
  assert.strictEqual(answer.costUsd, 0.00088455, '卡片本轮费用取 since，不是进程累计 0.00229');
  assert.strictEqual(answer.claudeDetails.thinking.ms, 3500);
  assert.strictEqual(answer.claudeDetails.sessionCostUsd, 0.00229009);
  assert.strictEqual(answer.claudeDetails.cache.read, 14364);
} finally { Date.now = realNow; }
console.log('unit-claude-turn-details: ok');
