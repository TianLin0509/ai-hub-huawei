'use strict';
// 卡片模式（CodeAgent serve）每轮回答下方的统计行：字段解析（有字段 / 缺字段 / 全为 0）与行内各项。
const test = require('node:test');
const assert = require('node:assert/strict');
const live = require('../renderer/turn-live-status.js');
const { messageTokens, turnTokenUsage } = require('../core/codeagent-serve-client.js');
const { nativeTranscriptTurns } = require('../core/codex-native-transcript.js');
const { acpTurnUsage } = require('../core/acp-session.js');
const i18n = require('../core/i18n/index.js');

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const serveSession = { id: 's1', kind: 'codeagent', codeagentRunMode: 'serve',
  nativeRuntime: { state: 'completed', turnId: 't1', requests: [], liteParity: { toolDisplay: true } } };
const done = (id, name, input) => ({ id, name, input, output: 'ok', status: 'completed' });

test('serve 用量解析：有 tokens 才解析，缺字段按 0，跨消息合计；全为 0 或没有返回 null', () => {
  assert.equal(messageTokens({ id: 'm' }), null);
  assert.equal(messageTokens({ id: 'm', tokens: 'x' }), null);
  assert.deepEqual(messageTokens({ tokens: { input: 5, output: 2 } }), { input: 5, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0, hasCache: 0 });
  assert.deepEqual(messageTokens({ tokens: { input: -1, output: 1.5, cache: { read: 7 } } }), { input: 0, output: 0, reasoning: 0, cacheRead: 7, cacheWrite: 0, hasCache: 1 });
  // 没报缓存字段：结果里不带缓存（缺字段不等于 0，卡片不显示「缓存 0%」）
  const noCache = turnTokenUsage(new Map([['a', messageTokens({ tokens: { input: 10, output: 3 } })]]));
  assert.deepEqual(noCache, { inputTokens: 10, outputTokens: 3, reasoningTokens: 0 });
  assert.deepEqual(acpTurnUsage({ kind: 'codeagent' }, 'th', { usage: noCache }, 0, 1, { tokenDetails: true }).hubUsage,
    { input_tokens: 10, output_tokens: 3, context_tokens: null });
  const map = new Map([['a', { input: 10, output: 3, reasoning: 1, cacheRead: 90, cacheWrite: 0, hasCache: 1 }], ['b', { input: 5, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 4, hasCache: 1 }]]);
  assert.deepEqual(turnTokenUsage(map), { inputTokens: 15, outputTokens: 5, reasoningTokens: 1, cacheReadTokens: 90, cacheWriteTokens: 4 });
  assert.equal(turnTokenUsage(new Map([['a', { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }]])), null);
  assert.equal(turnTokenUsage(new Map()), null);
});

test('思考时长：取思考块首尾分片之差；只有一个分片或没有时间戳不记', () => {
  const turn = (items) => ({ id: 't1', status: 'completed', hubStartedAt: 1000, hubCompletedAt: 30_000, items });
  const [card] = nativeTranscriptTurns('th', [turn([
    { id: 'r1', type: 'reasoning', summary: ['想'], hubStartedAt: 2000, hubLastAt: 9000 },
    { id: 'r2', type: 'reasoning', summary: ['再想'], hubStartedAt: 12_000, hubLastAt: 19_000 },
    { id: 'm1', type: 'agentMessage', text: '答' }])]).filter(c => c.role === 'assistant');
  assert.equal(card.thinkingMs, 14_000);
  const [bare] = nativeTranscriptTurns('th', [turn([{ id: 'r1', type: 'reasoning', summary: ['想'], hubStartedAt: 2000 },
    { id: 'm1', type: 'agentMessage', text: '答' }])]).filter(c => c.role === 'assistant');
  assert.equal('thinkingMs' in bare, false);
});

test('统计行（全字段）：上下文 · ⇡⇣ 缓存 · 思考 · ≈速度 · ▸ 工具 N 条 · 时间，不显示金额', () => {
  const turn = { id: 'c1', role: 'assistant', stopReason: 'completed', durationMs: 30_000, thinkingMs: 14_000,
    usage: { input_tokens: 2000, output_tokens: 4300, cache_read_input_tokens: 3_298_200, cache_creation_input_tokens: 0, reasoning_output_tokens: 1000,
      context_tokens: 90_000, context_window: 204_800 },
    turnSpeed: { tokensPerSecond: 40, outputTokens: 4300, elapsedMs: 30_000, generation: { outputTokens: 4300, activeMs: 102_000, tokensPerSecond: 42, method: 'minus-tools' } },
    toolCalls: [done('b1', 'Bash', { command: 'ls' })] };
  const m = live.liveCardModel(turn, serveSession);
  const foot = live.renderFootMeta(m, esc, { toolCount: 7, failures: 1, time: '13:59' });
  for (const part of ['上下文 44%', '⇡ 3300.2k ⇣ 4.3k', '缓存 100%', '思考 14s · 1.0k', '≈42 tok/s', '▸ 工具 7 条', '1 项失败', '13:59', 'data-foot-tools'])
    assert.ok(foot.includes(part), part + ' in ' + foot);
  assert.ok(!foot.includes('$'), 'CodeAgent 不计费，不显示金额');
  const order = ['上下文', '⇡', '缓存', '思考', '≈', '工具', '13:59'].map(x => foot.indexOf(x));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '顺序同结构化卡片');
});

test('统计行（缺字段）：serve 只给了上下文——只显示上下文与时间；什么都没有就不出这一行', () => {
  const base = { id: 'c2', role: 'assistant', stopReason: 'completed', durationMs: 5000, toolCalls: [] };
  const onlyCtx = live.liveCardModel({ ...base, usage: { context_tokens: 20_480, context_window: 204_800 } }, serveSession);
  const foot = live.renderFootMeta(onlyCtx, esc, { toolCount: 0, time: '09:01' });
  assert.ok(foot.includes('上下文 10%'));
  assert.ok(foot.includes('09:01'));
  for (const absent of ['⇡', '缓存', '思考', 'tok/s', '工具', '$']) assert.ok(!foot.includes(absent), absent + ' should be absent: ' + foot);
  assert.equal(live.renderFootMeta(live.liveCardModel(base, serveSession), esc, { time: '09:01' }), '', '只有时间一项不另起一行');
});

test('统计行（有 token 无缓存字段）：不显示缓存命中，不把 0 当数据', () => {
  const m = live.liveCardModel({ id: 'c3', role: 'assistant', stopReason: 'completed', usage: { input_tokens: 1200, output_tokens: 80 }, toolCalls: [] }, serveSession);
  const foot = live.renderFootMeta(m, esc, {});
  assert.ok(foot.includes('⇡ 1.2k ⇣ 80'));
  assert.ok(!foot.includes('缓存'));
  assert.ok(!foot.includes('思考'));
});

test('签名带上用量与思考：用量晚到时卡片会重画', () => {
  const base = { id: 'c4', role: 'assistant', stopReason: 'completed', toolCalls: [] };
  const a = live.liveCardSignature(live.liveCardModel(base, serveSession));
  const b = live.liveCardSignature(live.liveCardModel({ ...base, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 } }, serveSession));
  const c = live.liveCardSignature(live.liveCardModel({ ...base, thinkingMs: 3000 }, serveSession));
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test('用量映射只给 CodeAgent serve：DSH 等其他 ACP 会话照旧只记输入输出，不清掉上下文', () => {
  const result = { usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 800, cacheWriteTokens: 10, reasoningTokens: 5 } };
  assert.deepEqual(acpTurnUsage({ kind: 'deepseek-acp' }, 'th', result, 0, 1).hubUsage, { input_tokens: 900, output_tokens: 40 });
  assert.deepEqual(acpTurnUsage({ kind: 'codeagent' }, 'th', result, 0, 1, { tokenDetails: true }).hubUsage,
    { input_tokens: 900, output_tokens: 45, cache_read_input_tokens: 800, cache_creation_input_tokens: 10, reasoning_output_tokens: 5, context_tokens: null });
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session.js');
  const { AcpSession } = require('../core/acp-session.js');
  assert.equal(CodeAgentServeSession.prototype.reportsTokenDetails, true);
  assert.notEqual(AcpSession.prototype.reportsTokenDetails, true);
});

test('英文界面：缓存与思考的多行提示逐行有译文', () => {
  const before = i18n.getLanguage();
  i18n.setLanguage('en');
  try {
    const cache = i18n.translate('缓存命中率 = 缓存读取 / 本轮输入\n缓存读取 3,000 · 缓存写入 0 · 新输入 12');
    assert.equal(cache, 'Cache hit rate = cache reads / turn input\nCache reads 3,000 · cache writes 0 · new input 12');
    const think = i18n.translate('思考内容流式输出用时约 14s\n引擎报告的思考 token 1,000');
    assert.ok(!i18n.hasCjk(think), think);
  } finally { i18n.setLanguage(before); }
});
