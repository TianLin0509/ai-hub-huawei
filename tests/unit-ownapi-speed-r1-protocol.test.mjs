// 自有 API 提速 R1（2026-12-07）：协议层四件事的单测。
//   1. 旧轮次思考不再回放（Claude → chat、Codex → chat），当前没答完的工具链照旧回放；
//   2. 工具调用边收边发：上游 [DONE] 之前就把工具卡片和参数片段转给 Claude Code / Codex；
//   3. 网关后台小请求自动关思考，网关不认 chat_template_kwargs 时无感去掉重发；
//   4. Codex 思考档按请求透传、网关反代复用长连接。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { convertMessagesRequest, convertChatResponse } from '../core/company-proxy/messages-converter.mjs';
import { convertResponsesRequest, convertChatToResponses, customInputDecoder } from '../core/company-proxy/responses-converter.mjs';
import { createGatewayProvider, autoNoThinking, sharedDispatcher } from '../core/company-proxy/gateway-provider.mjs';
import { createCodexAdapter } from '../core/company-proxy/adapters.mjs';

const MARK = 'codeagent-chat-reasoning-v1';

// ---------- 1. 旧轮次思考 ----------
test('Claude → chat：最后一条真实提问之前的思考不回放，之后（当前工具链）照旧回放；纯 tool_result 不算新提问', () => {
  const out = convertMessagesRequest({ model: 'm', messages: [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'old-think', signature: MARK }, { type: 'text', text: 'a1' }] },
    { role: 'user', content: [{ type: 'text', text: 'q2' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'cur-think-1', signature: MARK }, { type: 'tool_use', id: 't1', name: 'Read', input: { p: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'cur-think-2', signature: MARK }, { type: 'tool_use', id: 't2', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok2' }] },
  ] });
  const assistants = out.messages.filter(m => m.role === 'assistant');
  assert.equal(assistants[0].content, 'a1');
  assert.equal('reasoning_content' in assistants[0], false, '上一轮的思考不再带回');
  assert.equal(assistants[1].reasoning_content, 'cur-think-1');
  assert.equal(assistants[2].reasoning_content, 'cur-think-2');
});

test('Codex → chat：最后一条用户消息之前的 reasoning 不回放，只保留它的分段作用；之后的照旧回放', () => {
  const reasons = { r1: 'old-think', r2: 'old-think-b', r3: 'cur-think' };
  const out = convertResponsesRequest({ model: 'm', input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q1' }] },
    { type: 'reasoning', id: 'r1', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    { type: 'reasoning', id: 'r2', summary: [] },
    { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q2' }] },
    { type: 'reasoning', id: 'r3', summary: [] },
    { type: 'function_call', call_id: 'c2', name: 'shell', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c2', output: 'ok' },
  ] }, { resolveReasoning: item => reasons[item.id] });
  const assistants = out.messages.filter(m => m.role === 'assistant');
  assert.equal(assistants.length, 3, '旧 reasoning 仍把「回答」和「后面的工具调用」分成两段');
  assert.equal(assistants[0].content, 'a1');
  assert.equal('reasoning_content' in assistants[0], false);
  assert.equal(assistants[1].tool_calls[0].id, 'c1');
  assert.equal('reasoning_content' in assistants[1], false);
  assert.equal(assistants[2].reasoning_content, 'cur-think');
});

test('Codex → chat：旧轮次的 reasoning 已经找不回原文也不再报错（反正不回放）', () => {
  const out = convertResponsesRequest({ model: 'm', input: [
    { type: 'reasoning', id: 'lost', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q2' }] },
  ] }, { resolveReasoning: () => '' });
  assert.deepEqual(out.messages.map(m => m.role), ['assistant', 'user']);
});

// ---------- 2. 工具调用边收边发 ----------
// 手动推送的上游 SSE：每次 push 一帧，end() 收尾。
function manualStream() {
  let ctrl;
  const enc = new TextEncoder();
  const body = new ReadableStream({ start(c) { ctrl = c; } });
  return { body, push: obj => ctrl.enqueue(enc.encode('data: ' + (typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n\n')), end: () => ctrl.close() };
}
// 读到包含 needle 的位置为止（带超时），返回已读文本。
async function readUntil(reader, state, needle, ms = 2000) {
  const dec = new TextDecoder();
  const deadline = Date.now() + ms;
  const hit = typeof needle === 'function' ? needle : text => text.includes(needle);
  while (!hit(state.text)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('timeout waiting for ' + needle + '\n' + state.text);
    const r = await Promise.race([reader.read(), new Promise(res => setTimeout(() => res({ timeout: true }), left))]);
    if (r.timeout) continue;
    if (r.done) break;
    state.text += dec.decode(r.value, { stream: true });
  }
  return state.text;
}
const chunk = (delta, finish = null) => ({ id: 'c', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] });

test('Claude：上游还没发 [DONE]，工具卡片和参数片段已经逐段转发；结尾 JSON 整体校验通过', async () => {
  const up = manualStream();
  const res = await convertChatResponse(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }));
  const reader = res.body.getReader(), state = { text: '' };
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Write', arguments: '' } }] }));
  up.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"file_path":"a.txt",' } }] }));
  await readUntil(reader, state, '{\\"file_path\\":\\"a.txt\\",');
  assert.match(state.text, /"content_block_start".*"type":"tool_use","id":"call_1","name":"Write"/);
  up.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '"content":"hi"}' } }] }));
  await readUntil(reader, state, '\\"content\\":\\"hi\\"}');
  assert.doesNotMatch(state.text, /message_stop/, '还没收尾');
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  await readUntil(reader, state, 'message_stop');
  const partial = [...state.text.matchAll(/"partial_json":"((?:[^"\\]|\\.)*)"/g)].map(m => JSON.parse('"' + m[1] + '"')).join('');
  assert.deepEqual(JSON.parse(partial), { file_path: 'a.txt', content: 'hi' });
  assert.match(state.text, /"stop_reason":"tool_use"/);
});

test('Claude：没有参数的工具在结尾补 {}；参数不是合法 JSON 时照旧报错收尾', async () => {
  const up = manualStream();
  const res = await convertChatResponse(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }));
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Now', arguments: '' } }] }));
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  const text = await res.text();
  assert.match(text, /"partial_json":"\{\}"/);
  assert.match(text, /message_stop/);

  const bad = manualStream();
  const res2 = await convertChatResponse(new Response(bad.body, { headers: { 'content-type': 'text/event-stream' } }));
  bad.push(chunk({ tool_calls: [{ index: 0, id: 'call_2', function: { name: 'Write', arguments: '{"a":' } }] }));
  bad.push(chunk({}, 'tool_calls')); bad.push('[DONE]'); bad.end();
  const text2 = await res2.text();
  assert.match(text2, /event: error/);
  assert.doesNotMatch(text2, /message_stop/);
});

const codexRequest = { model: 'm', tools: [
  { type: 'function', name: 'shell', parameters: { type: 'object' } },
  { type: 'custom', name: 'apply_patch', format: { type: 'grammar' } },
] };

test('Codex 普通工具：[DONE] 之前就发 output_item.added 和 arguments.delta；结尾 done 带完整参数', async () => {
  const up = manualStream();
  const res = await convertChatToResponses(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }), { request: codexRequest });
  const reader = res.body.getReader(), state = { text: '' };
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'shell', arguments: '' } }] }));
  up.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":' } }] }));
  await readUntil(reader, state, 'response.function_call_arguments.delta');
  assert.match(state.text, /response\.output_item\.added[^\n]*\n[^\n]*"type":"function_call"[^\n]*"status":"in_progress"/);
  up.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '["ls"]}' } }] }));
  await readUntil(reader, state, '[\\"ls\\"]}');
  assert.doesNotMatch(state.text, /response\.completed/);
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  await readUntil(reader, state, 'response.completed');
  const done = state.text.split('\n\n').find(f => f.includes('response.function_call_arguments.done'));
  assert.match(done, /"arguments":"\{\\"command\\":\[\\"ls\\"\]\}"/);
  const completed = JSON.parse(state.text.split('\n\n').find(f => f.includes('event: response.completed')).split('data: ')[1]);
  assert.equal(completed.response.output[0].status, 'completed');
  assert.equal(completed.response.output[0].arguments, '{"command":["ls"]}');
});

test('Codex custom 工具（apply_patch）：首帧就出工具卡片，补丁正文边解边发，拼起来与完整值一字不差', async () => {
  const patch = '*** Begin Patch\n*** Add File: a.txt\n+héllo "q" \\ 😀\tend\n*** End Patch';
  const args = JSON.stringify({ input: patch });
  const up = manualStream();
  const remembered = new Map();
  const res = await convertChatToResponses(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }),
    { request: codexRequest, rememberToolArguments: (id, a) => remembered.set(id, a) });
  const reader = res.body.getReader(), state = { text: '' };
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_p', function: { name: 'apply_patch', arguments: args.slice(0, 3) } }] }));
  await readUntil(reader, state, 'response.output_item.added');
  assert.match(state.text, /"type":"custom_tool_call"/);
  for (let i = 3; i < args.length; i += 4) up.push(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 4) } }] }));
  const streamed = text => text.split('\n\n').filter(f => f.includes('event: response.custom_tool_call_input.delta')).map(f => JSON.parse(f.split('data: ')[1]).delta).join('');
  await readUntil(reader, state, text => streamed(text).endsWith('*** End Patch'));
  assert.doesNotMatch(state.text, /response\.completed/, '补丁正文在 [DONE] 之前已经发出');
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  await readUntil(reader, state, 'response.completed');
  const deltas = state.text.split('\n\n').filter(f => f.includes('event: response.custom_tool_call_input.delta')).map(f => JSON.parse(f.split('data: ')[1]).delta);
  assert.ok(deltas.length > 3, '分多段发出');
  assert.equal(deltas.join(''), patch);
  const done = JSON.parse(state.text.split('\n\n').find(f => f.includes('event: response.custom_tool_call_input.done')).split('data: ')[1]);
  assert.equal(done.input, patch);
  assert.equal(remembered.get('call_p'), args);
});

test('custom 参数解码器：任意切分、转义写到一半、代理对拆开都能拼回原文；不是 {"input": 开头就停发', () => {
  const value = 'line1\n"quoted" \\ back 😀 é \t tab';
  const escaped = JSON.stringify({ input: value }).replace('😀', '\\ud83d\\ude00');
  for (const size of [1, 2, 3, 5, 7, 64]) {
    const d = customInputDecoder();
    let got = '';
    for (let i = 0; i < escaped.length; i += size) {
      const piece = d.push(escaped.slice(i, i + size));
      assert.ok(!/[\ud800-\udbff]$/.test(piece), '高半代理不单独发出');
      got += piece;
    }
    assert.equal(got, value, 'size ' + size);
  }
  const other = customInputDecoder();
  assert.equal(other.push('{"other":1,'), '');
  assert.equal(other.push('"input":"x"}'), '');
});

test('Codex：工具参数不是合法 JSON 时照旧以 response.failed 收尾', async () => {
  const up = manualStream();
  const res = await convertChatToResponses(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }), { request: codexRequest });
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'shell', arguments: '{"command":' } }] }));
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  const text = await res.text();
  assert.match(text, /response\.failed/);
  assert.doesNotMatch(text, /response\.completed/);
});

// ---------- 3. 网关后台小请求关思考 + 400 回退 ----------
function sse(frames) {
  return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const okFrames = [chunk({ content: 'OK' }), chunk({}, 'stop')];

test('后台小请求判定：track=false，或不带工具且输出上限 ≤1024', () => {
  assert.equal(autoNoThinking({ max_tokens: 32000, tools: [{}] }, false), true);
  assert.equal(autoNoThinking({ max_tokens: 512 }), true);
  assert.equal(autoNoThinking({ max_tokens: 1024, tools: [] }), true);
  assert.equal(autoNoThinking({ max_tokens: 2048 }), false);
  assert.equal(autoNoThinking({ max_tokens: 512, tools: [{ type: 'function' }] }), false);
  assert.equal(autoNoThinking({}), false);
});

test('网关：后台小请求注入 enable_thinking=false，正常带工具的请求不注入', async () => {
  const bodies = [];
  const provider = createGatewayProvider({ baseURL: 'http://gw.test/v1', apiKey: 'k', ownError: (s, m) => new Response(m, { status: s }),
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return sse(okFrames); } });
  await (await provider.complete({ model: 'm', max_tokens: 512, messages: [{ role: 'user', content: 'title?' }] })).text();
  await (await provider.complete({ model: 'm', max_tokens: 32000, tools: [{ type: 'function', function: { name: 'x' } }], messages: [{ role: 'user', content: 'go' }] })).text();
  await (await provider.complete({ model: 'm', max_tokens: 32000, messages: [{ role: 'user', content: 'go' }] }, { track: false })).text();
  assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false });
  assert.equal('chat_template_kwargs' in bodies[1], false);
  assert.deepEqual(bodies[2].chat_template_kwargs, { enable_thinking: false });
});

test('网关不认 chat_template_kwargs（400 extra_forbidden）：当场去掉重发一次，之后的请求都不再带', async () => {
  const bodies = [];
  const logs = [];
  const provider = createGatewayProvider({ baseURL: 'http://gw.test/v1', apiKey: 'k', ownError: (s, m) => new Response(m, { status: s }), log: l => logs.push(l),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body); bodies.push(body);
      if ('chat_template_kwargs' in body) return new Response('{"detail":[{"type":"extra_forbidden","loc":["body","chat_template_kwargs"]}]}', { status: 400 });
      return sse(okFrames);
    } });
  const first = await provider.complete({ model: 'm', max_tokens: 256, messages: [{ role: 'user', content: 'title?' }] });
  assert.equal(first.status, 200);
  assert.match(await first.text(), /OK/);
  assert.equal(bodies.length, 2);
  assert.equal('chat_template_kwargs' in bodies[1], false);
  const second = await provider.complete({ model: 'm', max_tokens: 256, messages: [{ role: 'user', content: 'title?' }] });
  assert.equal(second.status, 200);
  assert.equal(bodies.length, 3, '记住了，不再先撞一次 400');
  assert.equal('chat_template_kwargs' in bodies[2], false);
  assert.ok(logs.some(l => /chat_template_kwargs not accepted/.test(l)));
});

test('网关别的 400（例如超上下文）不当成字段不认，不重发', async () => {
  let calls = 0;
  const provider = createGatewayProvider({ baseURL: 'http://gw.test/v1', apiKey: 'k', ownError: (s, m) => new Response(m, { status: s }),
    fetchImpl: async () => { calls++; return new Response('{"error":{"message":"maximum context length exceeded"}}', { status: 400 }); } });
  const res = await provider.complete({ model: 'm', max_tokens: 256, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(res.status, 400);
  assert.equal(calls, 1);
});

// ---------- 4. 思考档透传、长连接 ----------
test('Codex 适配：思考档按请求的 reasoning.effort 透传（low / medium），没给时仍是 high', () => {
  const adapter = createCodexAdapter({ defaultModel: 'm', resolve: x => x });
  const low = adapter.convertRequest({ model: 'm', input: 'hi', reasoning: { effort: 'low', summary: 'auto' } });
  assert.equal(low.reasoning_effort, 'low');
  const medium = adapter.convertRequest({ model: 'm', input: 'hi', reasoning: { effort: 'medium' } });
  assert.equal(medium.reasoning_effort, 'medium');
  const none = adapter.convertRequest({ model: 'm', input: 'hi' });
  assert.equal(none.reasoning_effort, 'high');
});

test('网关长连接：用默认 fetch 时两次请求间隔 5 秒仍复用同一条连接', async t => {
  assert.equal(typeof (await sharedDispatcher())?.dispatch, 'function');
  let connections = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(okFrames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n');
    });
  });
  server.keepAliveTimeout = 65_000;
  server.on('connection', () => connections++);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const provider = createGatewayProvider({ baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k', ownError: (s, m) => new Response(m, { status: s }) });
  await (await provider.complete({ model: 'm', max_tokens: 4096, messages: [{ role: 'user', content: 'a' }] })).text();
  await new Promise(r => setTimeout(r, 5200));
  await (await provider.complete({ model: 'm', max_tokens: 4096, messages: [{ role: 'user', content: 'b' }] })).text();
  assert.equal(connections, 1);
});

test('反代对客户端的空闲连接保持 65 秒（Node 默认 5 秒），请求头超时配齐 70 秒', () => {
  const src = readFileSync(new URL('../core/company-proxy/transport.mjs', import.meta.url), 'utf8');
  assert.match(src, /server\.keepAliveTimeout = 65_000;\s*server\.headersTimeout = 70_000;/);
  const bridge = readFileSync(new URL('../core/codex-chat-bridge.js', import.meta.url), 'utf8');
  assert.match(bridge, /s\.keepAliveTimeout = 65_000;\s*s\.headersTimeout = 70_000;/);
});

// ---------- 主审返工（2026-12-07） ----------
test('[P1-1] 工具回传里附带 <system-reminder> 文字块：仍算工具回传，当前工具链的思考照旧回放', () => {
  const out = convertMessagesRequest({ model: 'm', messages: [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'cur-1', signature: MARK }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: '<system-reminder>\nfile changed\n</system-reminder>' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'cur-2', signature: MARK }, { type: 'tool_use', id: 't2', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok2' }] },
  ] });
  const assistants = out.messages.filter(m => m.role === 'assistant');
  assert.equal(assistants[0].reasoning_content, 'cur-1');
  assert.equal(assistants[1].reasoning_content, 'cur-2');
});

test('[P1-3] Claude：工具名分两帧到达时，等名字完整（参数开始到）才开工具块', async () => {
  const up = manualStream();
  const res = await convertChatResponse(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }));
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Multi', arguments: '' } }] }));
  up.push(chunk({ tool_calls: [{ index: 0, function: { name: 'Edit', arguments: '' } }] }));
  up.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] }));
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  const text = await res.text();
  const starts = [...text.matchAll(/"content_block_start".*?"name":"([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(starts, ['MultiEdit']);
});

test('[P1-3] Claude：0 参数、名字只来一帧的工具由结尾兜底开块补 {}', async () => {
  const up = manualStream();
  const res = await convertChatResponse(new Response(up.body, { headers: { 'content-type': 'text/event-stream' } }));
  up.push(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Now' } }] }));
  up.push(chunk({}, 'tool_calls')); up.push('[DONE]'); up.end();
  const text = await res.text();
  assert.match(text, /"name":"Now"/);
  assert.match(text, /"partial_json":"\{\}"/);
});

test('[P2] 网关 400 带字段报错但去掉后仍失败（其实是别的原因）：不记住，下次照旧带 chat_template_kwargs', async () => {
  const bodies = [];
  const provider = createGatewayProvider({ baseURL: 'http://gw.test/v1', apiKey: 'k', ownError: (s, m) => new Response(m, { status: s }),
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response('{"error":{"message":"Unrecognized model name"}}', { status: 400 }); } });
  const r1 = await provider.complete({ model: 'm', max_tokens: 256, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r1.status, 400);
  assert.equal(bodies.length, 2);
  assert.equal('chat_template_kwargs' in bodies[1], false);
  await provider.complete({ model: 'm', max_tokens: 256, messages: [{ role: 'user', content: 'x' }] });
  assert.ok('chat_template_kwargs' in bodies[2], '没有误记成「网关不认」');
});

test('[P2] 并发的两条请求同时撞到字段 400：两条都各自去掉字段重发成功', async () => {
  const bodies = [];
  const provider = createGatewayProvider({ baseURL: 'http://gw.test/v1', apiKey: 'k', ownError: (s, m) => new Response(m, { status: s }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body); bodies.push(body);
      await new Promise(r => setTimeout(r, 20));
      return 'chat_template_kwargs' in body ? new Response('extra_forbidden: chat_template_kwargs', { status: 422 }) : sse(okFrames);
    } });
  const [a, b] = await Promise.all([0, 1].map(() => provider.complete({ model: 'm', max_tokens: 256, messages: [{ role: 'user', content: 'x' }] })));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
});

test('[P3-1] 请求显式开了思考且输出上限大于 1024：track=false 也不强关思考', () => {
  assert.equal(autoNoThinking({ max_tokens: 8000, thinking: { type: 'enabled' } }, false), false);
  assert.equal(autoNoThinking({ max_tokens: 512, thinking: { type: 'enabled' } }, false), true, '上限不到 1024 的仍关');
});
