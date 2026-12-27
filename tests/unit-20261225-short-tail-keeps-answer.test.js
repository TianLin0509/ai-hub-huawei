'use strict';
// #3169：同一轮里先写完答复，再更新待办、最后补一句短话。卡片只把最后一句当回答，完整答复被收进灰色的「过程」。
// 记录形状照结构化会话（CodeAgent 卡片、ACP）：每段话一条，phase 都是 message，工具单独一条 activity。
const test = require('node:test');
const assert = require('node:assert/strict');
const { displayChatTurns } = require('../renderer/simple-chat-display');
const ANSWER = '延期的是华东项目，原因是两个新接入模块的接口还没定稿，预计下周三补齐，其余两个项目按期。'.repeat(6);
let n = 0;
const say = (text, extra = {}) => ({ id: 'm' + (++n), role: 'assistant', kind: 'codeagent', sessionId: 's', logicalTurnId: 't1', phase: 'message', text, ts: 1000 + n, itemOrder: n, stopReason: 'completed', ...extra });
const tool = (name = 'TodoWrite') => { const m = say('', { phase: 'activity' }); m.toolCalls = [{ id: 'c' + n, name, itemOrder: n }]; return m; };
const show = (...group) => displayChatTurns([{ id: 'u', role: 'user', text: '哪个项目延期了', ts: 1, sessionId: 's' }, ...group])[1];
const process = card => card.chatProcessMessages.map(m => m.text);

test('完整答复后补了中途说明，再更新任务时仍保留完整答复', () => {
  const note = '我再同步一下待办。', state = '任务 #5 有意保持未完成。';
  const kept = show(say(ANSWER), tool('TaskUpdate'), say(note), tool('TaskUpdate'), say(state));
  assert.equal(kept.text, ANSWER + '\n\n' + state);
  assert.deepEqual(process(kept), [note]);
  // 中间确实重新查过数据时，不能拿工具之前的内容覆盖新结论。
  const current = '查了最新交付单，时间改为下周五。';
  const updated = show(say(ANSWER), tool('Read'), say(current), tool('TaskUpdate'), say(state));
  assert.equal(updated.text, current + '\n\n' + state);
  assert.deepEqual(process(updated), [ANSWER]);
});

test('#3169 只有任务状态的收尾不能压掉不足两百字的结论，仍区分进展与真正执行的工具', () => {
  const result = '查过执行记录，作业确实启动过，随后停止。日志中没有启动报错，需检查停止时的调度记录。';
  const state = '任务 #5 保持未完成。';
  const shown = show(say(result), tool('TaskUpdate'), say(state));
  assert.equal(shown.text, result + '\n\n' + state);
  assert.deepEqual(process(shown), []);
  assert.equal(show(say(result), tool('Bash'), say(state)).text, state);
  assert.equal(show(say(result, { fromThinking: true }), say(state)).text, state);
  assert.equal(show(say(result), say('任务 #5 保持未完成，是因为数据还没到。')).text, '任务 #5 保持未完成，是因为数据还没到。');
  assert.equal(show(say(result), say('任务 #5 是否已完成？')).text, '任务 #5 是否已完成？');
  assert.equal(native(['user', '任务启动了吗'], ['mid', result], ['tool', 'TaskUpdate'], ['end', state]).text, shown.text);
});

test('先答完、更新待办、最后一句短话：完整答复留在回答里，两段都看得到', () => {
  const card = show(say('先看三个项目的进度。'), tool(), say(ANSWER), tool(), say('待办已全部更新完成。'));
  assert.ok(card.text.includes(ANSWER) && card.text.includes('待办已全部更新完成。'), card.text);
  assert.deepEqual(process(card), ['先看三个项目的进度。'], '普通进展仍在过程里');
  assert.equal(card.replySegments.length, 2);
});
test('还在运行、最后一段本来就完整、或前面只是短进展：和以前一样只取最后一段', () => {
  const running = { stopReason: 'inProgress' };
  assert.equal(show(say(ANSWER, running), say('正在更新待办', running)).text, '正在更新待办');
  assert.equal(show(say(ANSWER), tool(), say(ANSWER + '完')).text, ANSWER + '完');
  assert.equal(show(say('先看三个项目的进度，再对照上周的问题单。'), tool(), say('华东延期。')).text, '华东延期。');
});
test('协议标明了进展和结果的（Codex）、思考内容：不改', () => {
  const codex = { kind: 'codex' };
  assert.equal(show(say(ANSWER, { phase: 'commentary', ...codex }), say('完成。', { phase: 'final_answer', ...codex })).text, '完成。');
  assert.equal(show(say(ANSWER, { phase: 'commentary' }), say('完成。')).text, '完成。');
  assert.equal(show(say(ANSWER, { fromThinking: true }), say('完成。')).text, '完成。');
});
test('末句只是 Hub 标记：和以前一样；末句已写在完整答复里：只露答复，不重复', () => {
  assert.equal(show(say(ANSWER), say('[[hub:no-update]]')).text, '[[hub:no-update]]');
  const card = show(say(ANSWER + '待办已更新。'), tool(), say('待办已更新。'));
  assert.equal(card.text, ANSWER + '待办已更新。'); assert.deepEqual(process(card), []);
});
test('正常单条回答：和以前完全一样，不分段、过程里也没有多出内容', () => {
  const card = show(say(ANSWER)); assert.equal(card.text, ANSWER); assert.equal(card.replySegments, null); assert.deepEqual(process(card), []);
});
test('Claude 类终端记录：用工具前的完整答复被记成进展，后面只剩短句时也留在回答里', () => {
  const mid = (text, extra) => say(text, { phase: 'commentary', ...extra }), end = (text, extra) => say(text, { phase: 'final_answer', ...extra });
  for (const kind of ['codeagent', 'claude']) {
    const card = show(mid('先看三个项目的进度。', { kind }), mid(ANSWER, { kind }), end('待办已全部更新完成。', { kind }));
    assert.ok(card.text.includes(ANSWER) && card.text.includes('待办已全部更新完成。'), kind);
    assert.deepEqual(process(card), ['先看三个项目的进度。']);
    assert.equal(card.phase, 'final_answer');
  }
  assert.equal(show(mid('先看进度。'), end(ANSWER)).text, ANSWER);
  assert.equal(show(mid(ANSWER), end(ANSWER + '完')).text, ANSWER + '完');
  assert.equal(show(mid(ANSWER, { fromThinking: true }), end('完成。')).text, '完成。');
});
test('说完以后又去干活的（跑命令、读文件），那段是中途说明，照旧收在过程里；只更新待办的才算已经答完', () => {
  for (const work of ['Bash', 'Read', 'Agent', 'Edit']) assert.equal(show(say(ANSWER), tool(), tool(work), say('等结果。')).text, '等结果。', work);
  assert.ok(show(say(ANSWER), tool('TaskUpdate'), tool('todowrite · 三项'), say('待办已更新。')).text.includes(ANSWER));
  const plan = tool('执行计划'); plan.toolCalls[0].input = { type: 'acpPlan' };
  assert.ok(show(say(ANSWER, { itemOrder: plan.itemOrder - 1 }), plan, say('完成。')).text.includes(ANSWER), '计划条目不算干活');
  assert.ok(show(tool('Bash'), say(ANSWER), say('完成。')).text.includes(ANSWER), '干完活再答的，前面的工具不影响');
  assert.equal(show(say(ANSWER, { itemOrder: undefined }), say('完成。')).text, '完成。', '没有先后信息：保持原来的显示');
});
test('终端记录文件里读出来的一轮：认得出答复之后用了什么工具', () => {
  const { parseClaudeTranscriptText } = require('../core/claude-transcript-parser');
  const lines = after => { let i = 0; const row = (type, content, stop) => JSON.stringify({ type, uuid: 'u' + (++i), timestamp: new Date(1766500000000 + i * 1000).toISOString(), sessionId: 's', message: { role: type, ...(stop ? { id: 'm' + i, model: 'x', stop_reason: stop } : {}), content } });
    const use = (id, name) => [row('assistant', [{ type: 'tool_use', id, name, input: {} }], 'tool_use'), row('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])];
    return [row('user', '问'), ...use('k1', 'Bash'), row('assistant', [{ type: 'text', text: ANSWER }], 'tool_use'), ...use('k2', after), row('assistant', [{ type: 'text', text: '完成。' }], 'end_turn')].join('\n'); };
  const card = after => { const r = parseClaudeTranscriptText(lines(after)); return displayChatTurns((r.turns || r).map(t => ({ ...t, kind: 'codeagent', sessionId: 's' }))).at(-1); };
  assert.ok(card('TodoWrite').text.includes(ANSWER));
  assert.equal(card('Bash').text, '完成。');
});
// 真实卡片走的是原生投影（claude-disk-transcript），续跑时前一次结果仍是结果；下面几条都从记录文件读起，不手写分段标记。
function native(...steps) {
  const fs = require('node:fs'), file = require('node:path').join(require('node:os').tmpdir(), 'short-tail-' + process.pid + '.jsonl');
  let i = 0; const row = (type, content, message = {}, extra = {}) => JSON.stringify({ type, uuid: 'e' + (++i), timestamp: new Date(1766500000000 + i * 60000).toISOString(), sessionId: 's', cwd: 'C:/x', message: { role: type, ...(type === 'assistant' ? { id: 'msg' + i, model: 'glm' } : {}), ...message, content }, ...extra });
  const make = { user: v => [row('user', v)], mid: v => [row('assistant', [{ type: 'text', text: v }], { stop_reason: 'tool_use' })], end: v => [row('assistant', [{ type: 'text', text: v }], { stop_reason: 'end_turn' })],
    tool: v => { const id = 'k' + i; return [row('assistant', [{ type: 'tool_use', id, name: v, input: {} }], { stop_reason: 'tool_use' }), row('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])]; },
    back: () => [row('user', '<task-notification>\n<task-id>b1</task-id><status>completed</status>\n</task-notification>', {}, { origin: { kind: 'task-notification' } })],
    error: v => [row('assistant', [{ type: 'text', text: v }], { stop_reason: 'stop_sequence', model: '<synthetic>' }, { isApiErrorMessage: true })] };
  fs.writeFileSync(file, steps.flatMap(([k, v]) => make[k](v)).join('\n') + '\n');
  try { return displayChatTurns(require('../core/claude-disk-transcript').parseClaudeTranscriptToNativeTurns(file, { limit: Infinity })).filter(x => x.role === 'assistant').at(-1); } finally { fs.unlinkSync(file); }
}
test('记录文件：后台回来续跑、又补一句短话，完整答复一直留着；续跑里干了活也不影响', () => {
  const start = [['user', '哪个延期'], ['tool', 'Bash'], ['mid', ANSWER], ['tool', 'TodoWrite'], ['end', '待办已更新。']];
  assert.ok(native(...start).text.includes(ANSWER));
  const more = native(...start, ['back'], ['tool', 'Bash'], ['end', '后台任务已完成。']);
  for (const text of [ANSWER, '待办已更新。', '后台任务已完成。']) assert.ok(more.text.includes(text), text);
  const second = native(['user', '问'], ['tool', 'Bash'], ['end', '已派出。'], ['back'], ['mid', ANSWER], ['tool', 'Bash'], ['end', '好了。']);
  assert.ok(!second.text.includes(ANSWER), '续跑里说完又去干活的，不算答复');
});
test('记录文件：报错结束的一轮只露报错；末句恰好是答复里的一个词，末句照样看得到', () => {
  const failed = native(['user', '问'], ['mid', ANSWER], ['tool', 'TodoWrite'], ['error', 'API Error: 500']);
  assert.ok(!failed.text.includes(ANSWER)); assert.match(failed.text, /API Error/);
  const word = native(['user', '能按期吗'], ['mid', ANSWER], ['tool', 'TodoWrite'], ['end', '按期。']);
  assert.ok(word.text.endsWith('\n\n按期。') && word.text.includes(ANSWER));
});
test('同一条消息里先说一段、跑命令、又说一段：按第一段算先后，命令不漏算', () => {
  const { claudeDisplayMessages } = require('../core/claude-native-transcript');
  const frame = (id, content) => ({ type: 'assistant', uuid: id, hubObservedAt: 1, message: { id: 'same', role: 'assistant', stop_reason: 'tool_use', content } });
  const record = { userMessageId: 'u', status: 'completed', createdAt: 1, content: [{ type: 'text', text: '问' }], finalText: '', messages: new Map([
    ['a', frame('a', [{ type: 'text', text: '先说' }])], ['b', frame('b', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }])], ['c', frame('c', [{ type: 'text', text: '再说' }])]]) };
  assert.equal(claudeDisplayMessages(record).find(m => m.text.includes('先说')).toolsBefore, 0);
});
test('记录文件：续跑里才给出的完整答复也留在回答里；已露出的答复不因后来的话再收回去', () => {
  const NEXT = '后台跑完了，三个扇区的结果如下，吞吐差异来自天线配置，建议下一步先补测。'.repeat(7);
  const seen = card => card.replySegments.map(s => s.text), tail = [['tool', 'ToolSearch'], ['tool', 'TaskUpdate'], ['end', '待办已更新。']];
  assert.deepEqual(seen(native(['user', '问'], ['tool', 'Bash'], ['end', '已派到后台。'], ['back'], ['mid', NEXT], ...tail)), ['已派到后台。', NEXT, '待办已更新。']);
  assert.deepEqual(seen(native(['user', '问'], ['tool', 'Bash'], ['end', ANSWER], ['back'], ['mid', NEXT], ...tail)), [ANSWER, NEXT, '待办已更新。']);
  assert.deepEqual(seen(native(['user', '问'], ['mid', ANSWER], ...tail, ['back'], ['end', NEXT])), [ANSWER, '待办已更新。', NEXT]);
  assert.deepEqual(seen(native(['user', '问'], ['mid', ANSWER], ...tail, ['back'], ['mid', NEXT], ['tool', 'Bash'], ['end', '好了。'])), [ANSWER, '待办已更新。', '好了。']);
  const failed = seen(native(['user', '问'], ['mid', ANSWER], ...tail, ['back'], ['error', 'API Error: 500']));
  assert.deepEqual(failed.slice(0, 2), [ANSWER, '待办已更新。'], '续跑报错，先前的答复不收回'); assert.match(failed.at(-1), /API Error/);
});
test('答复之后只有后台子 Agent 还在用工具：不算又去干活', () => {
  const sub = tool('Bash'); sub.toolCalls[0].parentToolUseId = 'agent1';
  assert.ok(show(say(ANSWER, { itemOrder: sub.itemOrder - 1 }), sub, say('完成。')).text.includes(ANSWER));
});
test('续跑里出现 📌 回答：先前没带 📌 的完整答复不收回', () => {
  const card = native(['user', '问'], ['mid', ANSWER], ['tool', 'TodoWrite'], ['end', '待办已更新。'], ['back'], ['mid', '📌 **后台跑完**'], ['tool', 'Bash'], ['end', '📌 全部完成']);
  assert.deepEqual(card.replySegments.map(s => s.text), [ANSWER, '待办已更新。', '📌 **后台跑完**', '📌 全部完成']);
});
test('卡片会话一轮失败、没有报错文字：完整答复照样露出', () => {
  const failed = { stopReason: 'failed' };
  assert.ok(show(say(ANSWER, failed), tool(), say('待办已更新。', failed)).text.includes(ANSWER));
});
test('实时会话续跑失败又没说话：上一次的完整答复不收回', () => {
  const { claudeTranscriptTurns } = require('../core/claude-native-transcript');
  const frame = (id, content) => ({ type: 'assistant', uuid: id, hubObservedAt: 1, message: { id, role: 'assistant', stop_reason: null, content } });
  const record = (id, at, status, finalText, frames, extra) => ({ userMessageId: id, status, createdAt: at, completedAt: at + 1, content: [{ type: 'text', text: '问' }], text: '问', finalText, messages: new Map(frames.map(f => [f.uuid, f])), streams: new Map(), ...extra });
  const head = record('h', 1, 'completed', '待办已更新。', [frame('a', [{ type: 'text', text: ANSWER }]), frame('b', [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: {} }]), frame('c', [{ type: 'text', text: '待办已更新。' }])]);
  const card = status => displayChatTurns(claudeTranscriptTurns([head, record('n', 10, status, '', [], { nativeActivity: true, origin: { kind: 'task-notification' } })]).map(t => ({ ...t, sessionId: 's' }))).filter(x => x.role === 'assistant').at(-1);
  for (const status of ['running', 'failed', 'interrupted']) assert.ok(card(status).text.includes(ANSWER), status);
});
