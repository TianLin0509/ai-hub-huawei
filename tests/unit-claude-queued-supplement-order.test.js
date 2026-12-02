'use strict';
// Issue #49：回答进行中插话（Claude 把它落盘成 queued_command 附件），从会话记录回放时
// 插话卡片必须排在这一轮回答之前；按时间排序（合并历史/命令卡片）后顺序也不能变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claudeDiskRecords, parseClaudeTranscriptToNativeTurns } = require('../core/claude-disk-transcript');
const { claudeTranscriptTurns } = require('../core/claude-native-transcript');

function entries() {
  return [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-03T01:00:00Z', message: { role: 'user', content: '先读一下代码' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-03T01:00:05Z',
      message: { id: 'm1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'x.js' } }] } },
    { type: 'user', uuid: 'r1', parentUuid: 'a1', timestamp: '2026-12-03T01:00:10Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'attachment', uuid: 'q1', parentUuid: 'r1', timestamp: '2026-12-03T01:00:20Z',
      attachment: { type: 'queued_command', origin: { kind: 'human' }, humanTurn: true, commandMode: 'prompt', prompt: '顺便 跑一下测试', source_uuid: 'u2' } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'q1', timestamp: '2026-12-03T01:00:40Z',
      message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '读完了，测试也跑过了' }] } },
  ];
}

const byTs = turns => turns.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
const order = turns => turns.map(t => t.role === 'user' ? 'user:' + t.text : 'assistant');

test('#49 disk replay: interjection card sits before the answer, also after a ts sort', () => {
  const turns = claudeTranscriptTurns(claudeDiskRecords(entries()));
  const expected = ['user:先读一下代码', 'user:顺便 跑一下测试', 'assistant'];
  assert.deepEqual(order(turns), expected);
  // transcript-handlers 合并历史与实时、命令卡片追加都会按 ts 稳定排序。
  assert.deepEqual(order(byTs(turns)), expected);
  const steer = turns.find(t => t.text === '顺便 跑一下测试');
  assert.equal(steer.queuedSupplement, true);
  assert.equal(steer.steer, true);
  assert.equal(steer.sentAt, Date.parse('2026-12-03T01:00:20Z'), 'real send time is kept for display');
});

test('#49 file parse (refresh / switch back / history) keeps the same order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-49-'));
  const file = path.join(dir, 's.jsonl');
  try {
    fs.writeFileSync(file, entries().map(e => JSON.stringify(e)).join('\n') + '\n');
    for (const opts of [{}, { limit: 50, fromTail: true }]) {
      const turns = parseClaudeTranscriptToNativeTurns(file, opts);
      assert.deepEqual(order(byTs(turns)), ['user:先读一下代码', 'user:顺便 跑一下测试', 'assistant']);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#49 a later normal question still follows the previous answer', () => {
  const list = entries().concat([
    { type: 'user', uuid: 'u3', parentUuid: 'a2', timestamp: '2026-12-03T01:01:00Z', message: { role: 'user', content: '下一个问题' } },
    { type: 'assistant', uuid: 'a3', parentUuid: 'u3', timestamp: '2026-12-03T01:01:05Z',
      message: { id: 'm3', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '好' }] } },
  ]);
  const turns = byTs(claudeTranscriptTurns(claudeDiskRecords(list)));
  assert.deepEqual(order(turns), ['user:先读一下代码', 'user:顺便 跑一下测试', 'assistant', 'user:下一个问题', 'assistant']);
});
