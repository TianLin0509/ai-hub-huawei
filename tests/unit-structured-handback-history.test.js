'use strict';
// 结构化 Claude「⋯ 收起真实终端」回卡片后的整页读（真机 P5：问句在、回答不在）。
// 走主进程 parse-session-transcript 的结构化分支：会话记录 jsonl + 新句柄的实况记录与排除名单。
// REAL 的 4 条取自真实 Claude Code 2.1.322 写的会话记录（结构化 -p 一轮 + 终端 --resume 一轮，只留解析需要的字段）。
// 经公司反代时 message.id 取上游的 chunk.id，不保证唯一：终端那轮的回答若与结构化那轮同号，旧逻辑会把它当重复吞掉。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { parseSessionTranscript } = require('../main/ipc/transcript-handlers');
const { parseClaudeTranscriptToTurns } = require('../core/claude-transcript-parser');

const REAL = [
  {"type":"user","uuid":"3e144735-68f9-4875-b093-611e1391014b","parentUuid":null,"sessionId":"00000000-0000-4000-8000-000000000001","timestamp":"2026-12-02T00:14:16.761Z","userType":"external","entrypoint":"sdk-cli","version":"2.1.322","message":{"role":"user","content":[{"type":"text","text":"S1 请只回复数字 1111"}]}},
  {"type":"assistant","uuid":"ea81812a-8de4-4ca0-8ac5-395f6a5b70be","parentUuid":"15380126-8802-432c-9234-34872874143c","sessionId":"00000000-0000-4000-8000-000000000001","timestamp":"2026-12-02T00:14:16.880Z","userType":"external","entrypoint":"sdk-cli","version":"2.1.322","message":{"id":"msg_0040f851c77b485f84d97d70","type":"message","role":"assistant","model":"claude-haiku-4-5","content":[{"type":"text","text":"1111"}],"stop_reason":"end_turn","stop_sequence":null}},
  {"type":"user","uuid":"527a9420-bad6-409e-abf5-1f8e66cf398d","parentUuid":"d42f6dfb-ba3b-40c9-a941-04b7008aacf6","sessionId":"00000000-0000-4000-8000-000000000001","timestamp":"2026-12-02T00:14:19.250Z","userType":"external","entrypoint":"cli","version":"2.1.322","message":{"role":"user","content":"T1 请只回复数字 2222"}},
  {"type":"assistant","uuid":"46a55570-fed8-4dd7-b395-817e23628020","parentUuid":"856ff288-a8f8-474a-b0fd-b8d6aa942956","sessionId":"00000000-0000-4000-8000-000000000001","timestamp":"2026-12-02T00:14:19.332Z","userType":"external","entrypoint":"cli","version":"2.1.322","message":{"id":"msg_12827d8ac00a4a0eb1294d49","type":"message","role":"assistant","model":"claude-haiku-4-5","content":[{"type":"text","text":"2222"}],"stop_reason":"end_turn","stop_sequence":null}},
];
const [s1User, s1Answer, , t1Answer] = REAL;

async function readAfterHandback({ sameId, structured = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-p5-handback-'));
  const file = path.join(dir, 'session.jsonl');
  const entries = REAL.map(entry => (entry === t1Answer && sameId ? { ...entry, message: { ...entry.message, id: s1Answer.message.id } } : entry));
  fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  // 新句柄恢复了结构化那一轮的提交记录：实况里画它，整页读时按它的用户行 uuid、助手帧 uuid 与消息号排除。
  const native = {
    sessionId: s1User.sessionId,
    historyPath: () => file,
    historyExclusions: () => ({ excludeEntryIds: [s1User.uuid, s1Answer.uuid], excludeMessageIds: [s1Answer.message.id],
      excludeGroups: [{ entryIds: [s1User.uuid, s1Answer.uuid], messageIds: [s1Answer.message.id] }] }),
    transcript: () => [
      { id: s1User.uuid, role: 'user', text: 'S1 请只回复数字 1111', ts: Date.parse(s1User.timestamp) },
      { id: s1Answer.uuid, role: 'assistant', text: '1111', ts: Date.parse(s1Answer.timestamp), stopReason: 'end_turn' },
    ],
  };
  const deps = {
    defer: async () => {}, dataDir: dir, parseClaudeTranscriptToTurns, commandTranscriptStore: { read: () => [] },
    sessionManager: {
      getSession: () => ({ id: 'hub-1', kind: 'claude', ...(structured ? { channelPrimary: 'structured' } : {}) }), getNativeClaude: () => native,
      getNativeSession: () => null, getNativeCodex: () => null,
    },
  };
  try { return await parseSessionTranscript({ hubSessionId: 'hub-1', kind: 'claude', opts: { limit: 51, fromTail: true } }, deps); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const view = result => result.turns.map(turn => `${turn.role}:${String(turn.text || '').trim()}`);
const EXPECTED = ['user:S1 请只回复数字 1111', 'assistant:1111', 'user:T1 请只回复数字 2222', 'assistant:2222'];

test('收起真实终端回卡片：终端那一轮的问句和回答都在整页结果里（上游消息号唯一）', async () => {
  assert.deepEqual(view(await readAfterHandback({ sameId: false })), EXPECTED);
});

test('收起真实终端回卡片：上游消息号与结构化那轮相同时，终端那轮的回答不被当重复吞掉（真机 P5）', async () => {
  assert.deepEqual(view(await readAfterHandback({ sameId: true })), EXPECTED);
});

test('旧原生卡片（非结构化）整页读的去重逐条同旧：同号回答仍按原口径排除（门控只放开结构化）', async () => {
  assert.deepEqual(view(await readAfterHandback({ sameId: true, structured: false })),
    ['user:S1 请只回复数字 1111', 'assistant:1111', 'user:T1 请只回复数字 2222']);
});
