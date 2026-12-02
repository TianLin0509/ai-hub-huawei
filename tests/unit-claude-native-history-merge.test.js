'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseClaudeTranscriptText } = require('../core/claude-transcript-parser');
const user = id => ({ type: 'user', uuid: id, message: { role: 'user', content: id } });
const answer = (id, text) => ({ type: 'assistant', uuid: id,
  message: { id: 'api-' + id, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });

test('exact live identities never discard an unjournaled provider answer after a crash', () => {
  const raw = [user('old'), answer('old-answer', 'earlier'), user('live'), answer('unjournaled', 'answer before crash')]
    .map(JSON.stringify).join('\n');
  const turns = parseClaudeTranscriptText(raw, { excludeEntryIds: ['live'] });
  assert.deepEqual(turns.map(turn => turn.id), ['old', 'old-answer', 'unjournaled']);
  assert.equal(turns.at(-1).text, 'answer before crash');
});

test('known streamed messages deduplicate by provider identity and retain unrelated later activity', () => {
  const raw = [user('live'), answer('known', 'live answer'), answer('extra', 'later background')].map(JSON.stringify).join('\n');
  const turns = parseClaudeTranscriptText(raw, { excludeEntryIds: ['live'], excludeMessageIds: ['api-known'] });
  assert.deepEqual(turns.map(turn => turn.text), ['later background']);
});

test('a terminal turn whose answer reuses a live provider message id keeps its answer (P5: proxy ids are not unique)', () => {
  // Structured turn rendered live (user + answer excluded); then a turn typed in the real terminal that is not in the
  // live records. The upstream reused the same message id for both answers.
  const live = { type: 'assistant', uuid: 'live-answer', message: { id: 'chatcmpl-same', role: 'assistant', content: [{ type: 'text', text: '1111' }], stop_reason: 'end_turn' } };
  const term = { type: 'assistant', uuid: 'term-answer', message: { id: 'chatcmpl-same', role: 'assistant', content: [{ type: 'text', text: '2222' }], stop_reason: 'end_turn' } };
  const raw = [user('live'), live, user('terminal'), term].map(JSON.stringify).join('\n');
  const turns = parseClaudeTranscriptText(raw, { excludeEntryIds: ['live', 'live-answer'], excludeMessageIds: ['chatcmpl-same'], messageIdsOwnTurnOnly: true,
    excludeGroups: [{ entryIds: ['live', 'live-answer'], messageIds: ['chatcmpl-same'] }] });
  assert.deepEqual(turns.map(turn => [turn.role, turn.text]), [['user', 'terminal'], ['assistant', '2222']]);
  // 不传选项（非结构化会话）：行为与原来逐条一致。
  const legacy = parseClaudeTranscriptText(raw, { excludeEntryIds: ['live', 'live-answer'], excludeMessageIds: ['chatcmpl-same'] });
  assert.deepEqual(legacy.map(turn => [turn.role, turn.text]), [['user', 'terminal']]);
});

test('a live turn still deduplicates its streamed frames by message id; a tail-cut file before the first user line too', () => {
  const frame = (id, text) => ({ type: 'assistant', uuid: id, message: { id: 'api-live', role: 'assistant', content: [{ type: 'text', text }] } });
  const raw = [frame('cut', 'tail part'), user('live'), frame('f1', 'part 1'), frame('f2', 'part 2')].map(JSON.stringify).join('\n');
  const turns = parseClaudeTranscriptText(raw, { excludeEntryIds: ['live'], excludeMessageIds: ['api-live'], messageIdsOwnTurnOnly: true,
    excludeGroups: [{ entryIds: ['live'], messageIds: ['api-live'] }] });
  assert.deepEqual(turns.map(turn => turn.text).filter(Boolean), []);
});

test('结构化：实况只拥有问句时，落盘回答与上一轮同号不被吞（消息号只在本轮记录内去重，跨轮同号不排）', () => {
  const ans = (id, msg, text) => ({ type: 'assistant', uuid: id, message: { id: msg, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
  const raw = [user('q1'), ans('a1', 'chatcmpl-same', 'first'), user('q2'), ans('a2', 'chatcmpl-same', 'second on disk')].map(JSON.stringify).join('\n');
  const opts = { excludeEntryIds: ['q1', 'a1', 'q2'], excludeMessageIds: ['chatcmpl-same'],
    excludeGroups: [{ entryIds: ['q1', 'a1'], messageIds: ['chatcmpl-same'] }, { entryIds: ['q2'], messageIds: [] }] };
  assert.deepEqual(parseClaudeTranscriptText(raw, { ...opts, messageIdsOwnTurnOnly: true }).map(t => t.text).filter(Boolean), ['second on disk']);
  assert.deepEqual(parseClaudeTranscriptText(raw, opts).map(t => t.text).filter(Boolean), [], '非结构化（不传选项）逐条同旧');
});

test('结构化：用户行被引擎改写（uuid 对不上）的实况轮，靠任一帧 uuid 认出归属，只走流式的同号帧不显示两遍', () => {
  const frame = (id, text) => ({ type: 'assistant', uuid: id, message: { id: 'api-live', role: 'assistant', content: [{ type: 'text', text }] } });
  const rewritten = { type: 'user', uuid: 'engine-rewritten', message: { role: 'user', content: '<command-name>/compact</command-name>' } };
  const raw = [user('old'), frame('known', 'part 1'), rewritten, frame('known-2', 'live part'), frame('stream-only', 'streamed only')].map(JSON.stringify).join('\n');
  const opts = { excludeEntryIds: ['known-2'], excludeMessageIds: ['api-live'], messageIdsOwnTurnOnly: true,
    excludeGroups: [{ entryIds: ['known-2'], messageIds: ['api-live'] }] };
  const texts = parseClaudeTranscriptText(raw, opts).filter(t => t.role === 'assistant').map(t => t.text);
  assert.ok(!texts.some(t => /streamed only|live part/.test(t)), '实况轮的流式帧按本轮消息号去重：' + JSON.stringify(texts));
  assert.ok(texts.some(t => /part 1/.test(t)), '前一轮（不属于任何记录）同号的回答照常保留');
});

test('结构化：回合中途吸收的排队插话（queued_command 缺 source_uuid）不另起一轮，后半段同号流式帧仍按本轮去重、不显示两遍', () => {
  const frame = (id, text) => ({ type: 'assistant', uuid: id, message: { id: 'api-live', role: 'assistant', content: [{ type: 'text', text }] } });
  const queued = { type: 'attachment', uuid: 'att-1', attachment: { type: 'queued_command', origin: { kind: 'human' }, humanTurn: true, commandMode: 'prompt', prompt: '顺便再看一下这个' } };
  const raw = [user('live'), frame('known', 'part 1'), queued, frame('stream-only', 'after steer')].map(JSON.stringify).join('NL');
  const opts = { excludeEntryIds: ['live', 'known'], excludeMessageIds: ['api-live'], messageIdsOwnTurnOnly: true,
    excludeGroups: [{ entryIds: ['live', 'known'], messageIds: ['api-live'] }] };
  const texts = parseClaudeTranscriptText(raw.split('NL').join(String.fromCharCode(10)), opts).filter(t => t.role === 'assistant').map(t => t.text);
  assert.ok(!texts.some(t => /after steer/.test(t)), '插话之后的流式帧仍属实况轮：' + JSON.stringify(texts));
});
