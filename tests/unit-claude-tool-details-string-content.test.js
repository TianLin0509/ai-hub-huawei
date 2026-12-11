'use strict';
// #1064：回读完整工具输出时，遇到 content 为字符串的记录行/帧要跳过，不能整趟中止。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readToolResultFromTranscriptFile, readClaudeToolResult } = require('../core/claude-tool-details');

test('JSONL 中先出现字符串 content 的引用行，仍能找到后面的 tool_result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-1064-'));
  const file = path.join(dir, 'transcript.jsonl');
  const id = 'toolu_01ABC';
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', parentToolUseID: id, message: { role: 'user', content: `side note ${id}` } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'FULL OUTPUT' }] } }),
  ].join('\n') + '\n');
  try { assert.equal(await readToolResultFromTranscriptFile(file, id), 'FULL OUTPUT'); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('内存帧 content 为字符串时跳过，继续找后面的帧', async () => {
  const messages = new Map([
    ['a', { message: { role: 'user', content: 'plain text frame' } }],
    ['b', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }],
  ]);
  const session = { sessionId: 's1', records: new Map([['u1', { userMessageId: 'u1', messages }]]),
    activities: { records: new Map() } };
  assert.equal(await readClaudeToolResult(session, { threadId: 's1', userMessageId: 'u1', itemId: 't1' }), 'ok');
});
