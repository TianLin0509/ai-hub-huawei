'use strict';
// 从上游 unit-turn-live-status 摘出核心层两条（转录投影 liveStream/costUsd、Edit 类 editDiff）；界面层另行移植。
const test = require('node:test');
const assert = require('node:assert/strict');
const { captureClaudeMessage, claudeTranscriptTurns } = require('../core/claude-native-transcript.js');

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const NOW = 1_000_000;
const session = (runtime = {}, extra = {}) => ({ id: 's1', runtimeBackend: 'claude-stream-json',
  nativeRuntime: { state: 'running', turnId: 'u1', startedAt: NOW - 12_000, requests: [], ...runtime }, ...extra });
const tool = (id, name, input, extra = {}) => ({ id, name, input, ...extra });
const done = (t, output = 'ok') => ({ ...t, output, status: 'completed' });

test('转录投影带上 liveStream（流式中的块类型）与 costUsd，回合结束后 liveStream 为 null', () => {
  const record = { userMessageId: 'u1', submissionId: 'c1', text: 'hi', createdAt: NOW, status: 'running', content: [] };
  captureClaudeMessage(record, { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', role: 'assistant' } } });
  captureClaudeMessage(record, { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  captureClaudeMessage(record, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '改好了' } } });
  let assistant = claudeTranscriptTurns([record]).find(t => t.role === 'assistant');
  assert.equal(assistant.liveStream, 'text');
  Object.assign(record, { status: 'completed', finalText: '改好了', result: { total_cost_usd: 0.012 } });
  assistant = claudeTranscriptTurns([record]).find(t => t.role === 'assistant');
  assert.equal(assistant.liveStream, null);
  assert.equal(assistant.costUsd, 0.012);
});


test('转录给 Edit 类工具附带有上限的 editDiff（按工具块缓存，不传改动原文），其他工具没有', () => {
  const record = { userMessageId: 'u1', submissionId: 'c1', text: 'hi', createdAt: NOW, status: 'running', content: [] };
  const big = Array.from({ length: 5000 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(600)).join(String.fromCharCode(10));
  captureClaudeMessage(record, { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [
    { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'a.js', content: big } },
    { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } }] } });
  const first = claudeTranscriptTurns([record]).find(t => t.role === 'assistant');
  const [write, bash] = first.toolCalls;
  assert.equal(write.editDiff.added, 5000);
  assert.equal(write.editDiff.hunks[0].lines.length, 200);
  assert.equal(write.editDiff.hunks[0].clipped, true);
  assert.ok(write.editDiff.hunks[0].lines[0][1].length <= 401);
  assert.ok(JSON.stringify(write.editDiff).length < 120_000, '刷新时只传有上限的差异');
  assert.equal(write.editInput, undefined);
  assert.equal(bash.editDiff, undefined);
  // 同一工具块第二次投影直接用缓存（同一个对象）
  const second = claudeTranscriptTurns([record]).find(t => t.role === 'assistant');
  assert.equal(second.toolCalls[0].editDiff, write.editDiff);
});

