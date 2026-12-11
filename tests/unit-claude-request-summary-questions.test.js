'use strict';
// #1021：MCP 工具入参里带非数组 questions 时，等待摘要不能抛错打断运行态与状态行。
const test = require('node:test');
const assert = require('node:assert/strict');
const { claudeRequestSummary, claudeRuntimeTruth } = require('../core/claude-native-runtime');

test('非数组 questions 回落到工具名，不抛错', () => {
  for (const questions of ['abc', 3, { question: 'x' }, true]) {
    assert.equal(claudeRequestSummary({ params: { questions, toolName: 'mcp__x__ask' } }), '等待批准工具 mcp__x__ask');
  }
});

test('questions 只取非空字符串问题', () => {
  const params = { questions: [{ question: '选哪个？' }, 'raw', null, { question: 7 }, { question: '' }, { question: '再确认' }] };
  assert.equal(claudeRequestSummary({ params }), '选哪个？; 再确认');
});

test('toolName 非字符串时回落通用文案', () => {
  assert.equal(claudeRequestSummary({ params: { toolName: { a: 1 } } }), 'Claude 等待你确认');
  assert.equal(claudeRequestSummary(null), 'Claude 等待你确认');
});

test('运行态计算遇非数组 questions 不中断', () => {
  const session = { nativeRuntime: { state: 'waiting', connection: 'connected',
    requests: [{ params: { questions: 'oops', toolName: 'mcp__srv__tool' } }] } };
  assert.match(claudeRuntimeTruth(session).evidence, /等待批准工具 mcp__srv__tool/);
});
