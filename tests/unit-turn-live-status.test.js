'use strict';
// 结构化 Claude 卡片实况（u-02）：阶段判断、计数、改动文件 +x −y、测试结果、结束用量行、卡内批准框。
const test = require('node:test');
const assert = require('node:assert/strict');
const live = require('../renderer/turn-live-status.js');
const { captureClaudeMessage, claudeTranscriptTurns } = require('../core/claude-native-transcript.js');

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const NOW = 1_000_000;
const session = (runtime = {}, extra = {}) => ({ id: 's1', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json',
  nativeRuntime: { state: 'running', turnId: 'u1', startedAt: NOW - 12_000, requests: [], ...runtime }, ...extra });
const tool = (id, name, input, extra = {}) => ({ id, name, input, ...extra });
const done = (t, output = 'ok') => ({ ...t, output, status: 'completed' });

test('非结构化 Claude 会话（纯终端）不产生实况模型，卡片不变', () => {
  const turn = { role: 'assistant', userMessageId: 'u1', toolCalls: [] };
  assert.equal(live.liveCardModel(turn, { runtimeBackend: null, nativeRuntime: { state: 'running', turnId: 'u1' } }), null);
  assert.equal(live.liveCardModel(turn, { kind: 'claude' }), null);
});

test('进行中：工具在跑时显示「工作中 · 正在运行 npm test」，已完成工具按读/搜/改计数，计时从回合开始算', () => {
  const turn = { role: 'assistant', userMessageId: 'u1', toolCalls: [
    done(tool('t1', 'Read', { file_path: 'D:/x/renderer/channel-status.js' })),
    done(tool('t2', 'Grep', { pattern: '引擎已收到' })),
    done(tool('t3', 'Edit', { file_path: 'D:/x/a.js', old_string: 'a\nb\nc', new_string: 'a\nB\nB2\nc' })),
    tool('t4', 'Bash', { command: 'npm test -- channel' }, { status: 'running' }),
  ] };
  const m = live.liveCardModel(turn, session(), NOW);
  assert.equal(m.live, true);
  assert.equal(m.phase, 'run');
  assert.equal(m.badge, '工作中');
  assert.equal(m.action, '正在运行 npm test -- channel');
  assert.equal(m.counts, '读 1 · 搜 1 · 改 1');
  assert.equal(m.since, NOW - 12_000);
  const html = live.renderLiveStrip(m, esc, '<div>steps</div>');
  assert.match(html, /工作中/); assert.match(html, /正在运行 npm test -- channel/); assert.match(html, /data-live-since="988000"/);
});

test('进行中：读文件只显示文件名；流式正文 = 输出中并带光标标记；思考流 = 思考中', () => {
  const reading = { role: 'assistant', userMessageId: 'u1', toolCalls: [tool('t1', 'Read', { file_path: 'C:\\repo\\core\\native-feedback.js' })] };
  assert.equal(live.liveCardModel(reading, session(), NOW).action, '正在读取 native-feedback.js');
  const writing = { role: 'assistant', userMessageId: 'u1', liveStream: 'text', toolCalls: [] };
  const w = live.liveCardModel(writing, session(), NOW);
  assert.deepEqual([w.phase, w.badge, w.streaming], ['out', '输出中', true]);
  const thinking = { role: 'assistant', userMessageId: 'u1', liveStream: 'thinking', toolCalls: [] };
  assert.deepEqual([live.liveCardModel(thinking, session(), NOW).phase, live.liveCardModel(thinking, session(), NOW).action], ['think', '正在思考']);
});

test('等批准：实况条显示「等你批准」，卡内批准框写明要跑的命令并带三个按钮；观察者只读', () => {
  const turn = { role: 'assistant', userMessageId: 'u1', toolCalls: [tool('t9', 'Bash', { command: 'npm test -- channel' }, { status: 'running' })] };
  const request = { id: 'r1', epoch: 3, submissionId: 'c1', method: 'claude/requestApproval',
    params: { toolName: 'Bash', toolUseId: 't9', suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }] }] },
    raw: { tool_name: 'Bash', input: { command: 'npm test -- channel', description: '跑单测' } } };
  const m = live.liveCardModel(turn, session({ state: 'waiting', requests: [request] }), NOW);
  assert.equal(m.phase, 'wait');
  assert.equal(m.action, '等你批准 · 运行 npm test -- channel');
  const html = live.renderPermBoxes(m, esc);
  assert.match(html, /Claude 想运行 <code[^>]*>npm test -- channel<\/code>/);
  assert.match(html, /data-action="perm-allow"/); assert.match(html, /data-action="perm-allow-session"/); assert.match(html, /data-action="perm-deny"/);
  assert.match(html, /data-request-id="r1"/); assert.match(html, /跑单测/);
  // 没有 Claude 建议的规则时不给「本会话都允许」
  const plain = { ...request, params: { ...request.params, suggestions: undefined } };
  assert.doesNotMatch(live.renderPermBoxes(live.liveCardModel(turn, session({ state: 'waiting', requests: [plain] }), NOW), esc), /perm-allow-session/);
  // AskUserQuestion 走输入框旁的问答表单，不进卡片批准框
  const ask = { ...request, id: 'r2', method: 'claude/requestUserInput' };
  assert.equal(live.liveCardModel(turn, session({ state: 'waiting', requests: [ask] }), NOW).requests.length, 0);
});

test('不是当前在跑的那一轮（旧卡片、别的 turnId）不显示实况条', () => {
  const turn = { role: 'assistant', userMessageId: 'u0', toolCalls: [] };
  assert.equal(live.liveCardModel(turn, session(), NOW), null);
});

test('改过的文件：同一文件多次修改合并，+x −y 按去掉首尾相同行后计算；失败的修改不计', () => {
  const files = live.changedFiles([
    done(tool('e1', 'Edit', { file_path: 'D:/r/renderer/channel-status.js', old_string: 'keep\nold1\nold2\nkeep2', new_string: 'keep\nnew1\nkeep2' })),
    done(tool('e2', 'Edit', { file_path: 'D:/r/renderer/channel-status.js', old_string: 'x', new_string: 'x\ny' })),
    done(tool('w1', 'Write', { file_path: 'D:/r/new.md', content: 'a\nb\nc' })),
    { ...tool('e3', 'Edit', { file_path: 'D:/r/bad.js', old_string: 'q', new_string: 'r' }), output: 'String not found', isError: true, status: 'failed' },
  ]);
  assert.deepEqual(files.map(f => [f.name, f.added, f.removed, f.hunks.length]), [['channel-status.js', 2, 2, 2], ['new.md', 3, 0, 1]]);
  const html = live.renderFileChips({ files }, esc);
  assert.match(html, /channel-status\.js <i>\+2<\/i> <u>−2<\/u>/);
  assert.match(html, /<span class="dr">- old1<\/span>/); assert.match(html, /<span class="da">\+ new1<\/span>/);
});

test('测试结果：node --test / pytest / jest 输出里的通过与失败数；认不出数字时只说跑了几次', () => {
  assert.deepEqual(live.testSummary([done(tool('b1', 'Bash', { command: 'node --test tests/a.test.js' }), '# tests 46\n# pass 46\n# fail 0')]),
    { text: '测试 46 通过 · 0 失败', failed: false });
  assert.deepEqual(live.testSummary([done(tool('b2', 'Bash', { command: 'pytest -q' }), '3 failed, 10 passed in 1.2s')]),
    { text: '测试 10 通过 · 3 失败', failed: true });
  assert.deepEqual(live.testSummary([done(tool('b3', 'Bash', { command: 'npm test' }), 'all good')]), { text: '跑了 1 次测试', failed: false });
  assert.equal(live.testSummary([done(tool('b4', 'Bash', { command: 'ls -la' }), '5 passed')]), null);
});

test('结束后：头部「✓ 已完成 · 22s」，底部 token · 上下文 · 改 N 个文件 · 测试 · 费用', () => {
  const turn = { role: 'assistant', userMessageId: 'u1', stopReason: 'completed', durationMs: 22_400, costUsd: 0.0312,
    usage: { input_tokens: 18_200, output_tokens: 1_100, context_tokens: 68_000, context_window: 200_000 },
    toolCalls: [done(tool('e1', 'Edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' })),
      done(tool('b1', 'Bash', { command: 'node --test x.test.js' }), '# pass 46\n# fail 0')] };
  const m = live.liveCardModel(turn, session({ state: 'completed' }), NOW);
  assert.equal(m.live, false);
  assert.equal(live.renderLiveStrip(m, esc, ''), '');
  assert.match(live.renderDoneChip(m, esc), />✓ 已完成 · 22s</);
  const foot = live.renderFootMeta(m, esc);
  for (const part of ['⇡ 18.2k ⇣ 1.1k token', '上下文 34%', '改 1 个文件', '测试 46 通过 · 0 失败', '$0.03']) assert.ok(foot.includes(part), part + ' in ' + foot);
  const stopped = live.liveCardModel({ ...turn, stopReason: 'interrupted', durationMs: 8_000 }, session({ state: 'interrupted' }), NOW);
  assert.match(live.renderDoneChip(stopped, esc), /■ 已中断 · 8s/);
});

test('签名不含计时：同一阶段秒数变化不重画；阶段或请求变化才重画', () => {
  const turn = { role: 'assistant', userMessageId: 'u1', toolCalls: [] };
  const a = live.liveCardSignature(live.liveCardModel(turn, session(), NOW));
  const b = live.liveCardSignature(live.liveCardModel(turn, session(), NOW + 5000));
  assert.equal(a, b);
  const c = live.liveCardSignature(live.liveCardModel({ ...turn, liveStream: 'text' }, session(), NOW));
  assert.notEqual(a, c);
  assert.notEqual(live.runtimeLiveSignature({ state: 'running', requests: [] }), live.runtimeLiveSignature({ state: 'waiting', requests: [{ id: 'r' }] }));
});

test('输入框状态行：阶段 + 当前动作（工具参数取通道 activeTool.detail）+ 计时 + 上下文', () => {
  const s = session({}, { contextPct: 41.6 });
  assert.deepEqual(live.composerLiveStatus(s, { activeTool: { name: 'Bash', startedAt: NOW - 3000, detail: 'npm run build' }, now: NOW }),
    { phase: 'run', tone: 'run', text: '正在运行 npm run build', elapsed: '12s', since: NOW - 12_000, ctx: 42 });
  assert.equal(live.composerLiveStatus(s, { activeTool: { name: 'Edit', detail: 'calc.js' }, now: NOW }).text, '正在修改 calc.js');
  assert.equal(live.composerLiveStatus(s, { activeTool: { name: 'mcp__hub__x', detail: '' }, now: NOW }).text, '正在调用 mcp__hub__x');
  // 等批准优先；流式正文 = 输出中；都没有 = 思考
  const request = { id: 'r', method: 'claude/requestApproval', params: { toolName: 'Bash' }, raw: { input: { command: 'git push' } } };
  assert.equal(live.composerLiveStatus(session({ state: 'waiting', requests: [request] }), { activeTool: { name: 'Bash', detail: 'git push' }, now: NOW }).text, '等你批准 · 运行 git push');
  const writing = { role: 'assistant', userMessageId: 'u1', liveStream: 'text', toolCalls: [], usage: { context_tokens: 50_000, context_window: 200_000 } };
  assert.deepEqual(live.composerLiveStatus(s, { turn: writing, now: NOW }), { phase: 'out', tone: 'run', text: '正在写回答', elapsed: '12s', since: NOW - 12_000, ctx: 25 });
  assert.equal(live.composerLiveStatus(s, { now: NOW }).text, '在想下一步');
  // 回合不在跑、不是结构化 Claude：不接管状态行
  assert.equal(live.composerLiveStatus(session({ state: 'completed' }), { now: NOW }), null);
  assert.equal(live.composerLiveStatus({ runtimeBackend: null, nativeRuntime: { state: 'running' } }, { now: NOW }), null);
});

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

test('实时转录只给白名单参数时，用转录附带的 editDiff 算改动；并行工具取最早未结束的；命令省掉 cd 前缀', () => {
  const turn = { role: 'assistant', userMessageId: 'u1', toolCalls: [
    tool('e1', 'Edit', { file_path: 'D:/w/calc.js' }, { editDiff: require('../core/claude-edit-diff').editDiff('Edit', { file_path: 'D:/w/calc.js', old_string: '  return a - b;', new_string: '  return a + b;' }) }),
    tool('b1', 'Bash', { command: 'cd "D:/Temp/w s" && node --test calc.test.js' }),
  ] };
  const m = live.liveCardModel(turn, session(), NOW);
  assert.equal(m.action, '正在修改 calc.js');
  assert.deepEqual(m.files.map(f => [f.name, f.added, f.removed]), [['calc.js', 1, 1]]);
  const onlyBash = { role: 'assistant', userMessageId: 'u1', toolCalls: [turn.toolCalls[1]] };
  assert.equal(live.liveCardModel(onlyBash, session(), NOW).action, '正在运行 node --test calc.test.js');
  // 参数还在流式拼的半截 JSON 不显示、不算文件
  const partial = { role: 'assistant', userMessageId: 'u1', toolCalls: [tool('r', 'Read', '{"file_pa')] };
  assert.equal(live.liveCardModel(partial, session(), NOW).action, '正在读取');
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

test('界面侧差异按工具调用 id 缓存：同一次修改反复刷新只算一次', () => {
  const input = { file_path: 'D:/w/big.txt', content: 'a' + String.fromCharCode(10) + 'b' };
  const t = tool('w-cache', 'Write', input);
  const a = live.changedFiles([t]);
  input.content = 'changed';  // 若重新计算会得到不同结果；缓存命中则保持第一次的结果
  const b = live.changedFiles([t]);
  assert.deepEqual(b.map(f => f.added), a.map(f => f.added));
  assert.equal(b[0].added, 2);
});

test('共用的权限回应入口：允许 / 本会话都允许（带 Claude 建议规则）/ 拒绝；请求已结束或引擎未确认时报错', async () => {
  const request = { id: 'r1', epoch: 2, submissionId: 'c1', method: 'claude/requestApproval',
    params: { toolName: 'Bash', suggestions: [{ type: 'addRules' }] }, raw: { input: { command: 'ls' } } };
  const s = session({ state: 'waiting', requests: [request] });
  const calls = [];
  const ipc = { invoke: async (channel, payload) => { calls.push([channel, payload]); return { ok: true }; } };
  await live.respondClaudePermission(ipc, s, 'r1', 'allow-session');
  await live.respondClaudePermission(ipc, s, 'r1', 'allow');
  await live.respondClaudePermission(ipc, s, 'r1', 'deny');
  assert.deepEqual(calls.map(([ch, p]) => [ch, p.sessionId, p.requestId, p.epoch, p.submissionId]), Array(3).fill(['claude-native:respond', 's1', 'r1', 2, 'c1']));
  assert.deepEqual(calls[0][1].decision, { behavior: 'allow', updatedInput: { command: 'ls' }, updatedPermissions: [{ type: 'addRules', destination: 'session' }] });
  assert.deepEqual(calls[1][1].decision, { behavior: 'allow', updatedInput: { command: 'ls' } });
  assert.deepEqual(calls[2][1].decision, { behavior: 'deny' });
  await assert.rejects(live.respondClaudePermission(ipc, s, 'gone', 'allow'), /已结束/);
  await assert.rejects(live.respondClaudePermission({ invoke: async () => ({ ok: false, error: '该轮已失效' }) }, s, 'r1', 'allow'), /该轮已失效/);
});

test('本会话都允许：Claude 建议的规则落点一律改写成 session，不写进项目 settings.local.json', () => {
  const request = { raw: { input: { command: 'npm test' } }, params: { suggestions: [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' },
    { type: 'addDirectories', directories: ['D:/w'], destination: 'projectSettings' },
    { type: 'setMode', mode: 'acceptEdits', destination: 'userSettings' }] } };
  const decision = live.claudePermissionDecision(request, 'allow-session');
  assert.deepEqual(decision.updatedPermissions.map(r => r.destination), ['session', 'session', 'session']);
  assert.deepEqual(decision.updatedPermissions[0].rules, [{ toolName: 'Bash', ruleContent: 'npm test:*' }]);
  assert.equal(request.params.suggestions[0].destination, 'localSettings', '不改动原请求');
  assert.equal(live.claudePermissionDecision(request, 'allow').updatedPermissions, undefined);
});
