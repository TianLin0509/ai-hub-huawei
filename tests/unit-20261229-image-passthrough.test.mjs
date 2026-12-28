import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createImageRetry, rejectsImages } from '../core/company-proxy/image-retry.mjs';
import { createDshAdapter, createClaudeAdapter, createCodexAdapter } from '../core/company-proxy/adapters.mjs';
import { createGatewayProvider, NATIVE_MESSAGES } from '../core/company-proxy/gateway-provider.mjs';
import { keepsImages, fastRoute } from '../core/company-proxy/server.mjs';
import catalog from '../core/company-proxy/model-catalog.cjs';

const model = 'deepseek-v4.1-flash-1214';
const data = readFileSync(new URL('fixtures/vision-probe.png', import.meta.url)).toString('base64');
const url = 'data:image/png;base64,' + data;
const img = { type: 'image_url', image_url: { url } };
const nativeImg = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
const question = { role: 'user', content: [{ type: 'text', text: '看图' }, img] };
const body = { model, messages: [question], stream: true };
const reject = () => Response.json({ error_msg: 'The request model is not multimodal' }, { status: 406 });
const ok = (native = false) => {
  const frame = native ? { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '文字回答' } }
    : { model, choices: [{ index: 0, delta: { content: '文字回答' } }] };
  return new Response('data: ' + JSON.stringify(frame) + '\r\n\r\ndata: [DONE]\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } });
};
const count = b => JSON.stringify(b).split(data).length - 1;

test('公司和部门网关的三种协议都传粘贴图、工具图，目录缺失也传', () => {
  const [unknown] = catalog.parseCatalog([{ modelId: model }]);
  assert.equal(unknown.textOnly, null);
  for (const gateway of [false, true]) {
    const keep = id => keepsImages([unknown], id, { gateway, baseURL: 'https://10.1.2.3/v1' });
    const common = { defaultModel: model, resolve: id => id, companyImages: keep };
    const claude = { model, stream: true, max_tokens: 512, messages: [
      { role: 'user', content: [nativeImg] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'r', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r', content: [nativeImg] }] },
    ] };
    assert.equal(fastRoute({ fastModel: 'other' }, claude), null);
    assert.equal(count(createClaudeAdapter(common).convertRequest(claude)), 2);
    const codex = createCodexAdapter({ ...common, companyImages: true, keepImages: keep });
    const picture = { type: 'input_image', image_url: url };
    assert.equal(count(codex.convertRequest({ model, stream: true, input: [
      { role: 'user', content: [picture] }, { type: 'function_call', name: 'view_image', arguments: '{}', call_id: 'r' },
      { type: 'function_call_output', call_id: 'r', output: [picture] },
    ] })), 2);
    const chat = createDshAdapter(common).convertRequest({ model, stream: true, messages: [
      question, { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'r', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'r', content: [img] },
    ] });
    assert.equal(count(chat), 2);
  }
  assert.equal(keepsImages([], model, { gateway: true, baseURL: 'https://example.org/v1' }), false);
});

test('实测 406 只去图重发一次，原始历史不变，换模型、会话、新图不受影响', async () => {
  const send = createImageRetry(), seen = [];
  const complete = async b => { seen.push(count(b)); return seen.length === 1 ? reject() : ok(); };
  const answer = await (await send(body, { route: 'a', complete })).text();
  assert.match(answer, /上游拒收了图片.*文字回答/);
  assert.equal(count(body), 1);
  const next = { ...body, messages: [question, { role: 'assistant', content: '答' }, { role: 'user', content: '17+21' }] };
  for (const [request, route] of [[next, 'a'], [next, 'b'], [{ ...next, model: 'other' }, 'a'], [{ ...next, messages: [...next.messages, question] }, 'a']]) {
    assert.doesNotMatch(await (await send(request, { route, complete })).text(), /上游拒收/);
  }
  assert.deepEqual(seen, [1, 0, 0, 1, 1, 1]);
});

test('部门网关 Chat 与原生 Messages 在网关改写错误前识别拒图，保留工具顺序与请求协议', async () => {
  for (const native of [false, true]) {
    const seen = [];
    const gateway = createGatewayProvider({ baseURL: 'https://10.1.2.3/v1', apiKey: 'synthetic', retries: 0,
      ownError: (status, message) => new Response(message, { status }),
      fetchImpl: async (endpoint, opts) => {
        const sent = JSON.parse(opts.body);
        seen.push([endpoint, count(sent)]);
        if (seen.length === 1) return Response.json({ error: { message: 'This model does not support image input' } }, { status: 400 });
        if (native) assert.equal(sent.messages[0].content[0].tool_use_id, 'r');
        return ok(native);
      } });
    const request = native ? { ...body, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r', content: [nativeImg] }] }] } : body;
    if (native) Object.defineProperty(request, NATIVE_MESSAGES, { value: true });
    const response = await createImageRetry()(request, { route: 'gw', complete: b => gateway.complete(b) });
    assert.match(await response.text(), /上游拒收了图片.*文字回答/);
    const endpoint = 'https://10.1.2.3/v1/' + (native ? 'messages' : 'chat/completions');
    assert.deepEqual(seen, [[endpoint, 1], [endpoint, 0]]);
  }
});

test('无关 4xx、无图、取消不重发，重发失败不循环', async () => {
  for (const [status, text] of [[400, 'context too long'], [406, 'not acceptable'], [422, 'invalid image format'], [415, 'Unsupported image format'], [400, '不支持图片格式'], [403, 'not multimodal'], [429, 'not multimodal']]) {
    let n = 0;
    const r = await createImageRetry()(body, { complete: async () => { n++; return new Response(text, { status }); } });
    assert.equal(await r.text(), text);
    assert.equal(n, 1);
  }
  for (const [request, calls] of [[{ model, messages: [] }, 1], [body, 2]]) {
    let n = 0;
    const r = await createImageRetry()(request, { complete: async () => { n++; return reject(); } });
    assert.equal(r.status, 406);
    assert.equal(n, calls);
  }
  const ac = new AbortController();
  await assert.rejects(createImageRetry()(body, { signal: ac.signal, complete: async () => { ac.abort(); return reject(); } }), /abort/i);
});

test('文档占位说明内容未送达', () => {
  const request = createClaudeAdapter({ defaultModel: model, companyImages: () => true }).convertRequest({
    model, max_tokens: 512, messages: [{ role: 'user', content: [{ type: 'document', source: { media_type: 'application/pdf' } }] }],
  });
  assert.match(JSON.stringify(request.messages), /内容没有传给模型.*PDF.*转成文字/);
});

test('只有工具调用时也能看到提示，不改动参数', async () => {
  const calls = [{ index: 0, id: 'r', type: 'function', function: { name: 'read', arguments: '{}' } }];
  const frame = { model, choices: [{ index: 0, delta: { tool_calls: calls } }] };
  const response = await createImageRetry()(body, { complete: async b => count(b) ? reject()
    : new Response('data: ' + JSON.stringify(frame) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  const [note, tool] = (await response.text()).trim().split('\n\n').map(s => JSON.parse(s.slice(6)));
  assert.match(note.choices[0].delta.content, /上游拒收/);
  assert.deepEqual(tool, frame);
});

const rejected = [
  'At most 0 image(s) may be provided in one prompt.', "Modality 'image' is not supported by model X",
  "'image_url' is not supported", 'image content is not supported', 'multimodal inputs are not supported',
  'Invalid content type. image_url is only supported by certain models.', '该模型不支持视觉输入',
  '当前模型不支持传入图片', '不支持 image_url 输入',
];
for (const msg of rejected) test('明确拒图 ' + msg, () => {
  for (const status of [400, 406, 415, 422]) assert.equal(rejectsImages(status, msg), true);
});
for (const msg of ['You uploaded an unsupported image. Please make sure your image is of one of the following formats: png, jpg.',
  'Unsupported image type: image/heic', 'Unsupported image. Supported formats: png', 'Unsupported image format',
  'Unsupported image: corrupt file', 'Unsupported image dimensions', 'Unsupported image: invalid base64',
  'Unsupported image. Maximum file size 5 MB', '不支持图片格式', 'Bad Request']) {
  test('格式或普通错误不去图 ' + msg, () => assert.equal(rejectsImages(400, msg), false));
}
test('鉴权、地址、限流、超大、服务端错误不重发', () => {
  for (const status of [401, 403, 404, 413, 429, 500, 503]) assert.equal(rejectsImages(status, 'not multimodal'), false);
});

async function retryResponse(response, native = false, log) {
  const request = native ? { ...body, messages: [{ role: 'user', content: [nativeImg] }] } : body;
  if (native) Object.defineProperty(request, NATIVE_MESSAGES, { value: true });
  return createImageRetry({ log })(request, { complete: async b => count(b) ? reject() : response });
}
function eventStream(text) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
for (const delta of [true, false]) test('原生纯工具流独立提示，不改动思考、工具或结束事件 delta=' + delta, async () => {
  const frames = [
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '分析' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'r', name: 'Read', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file":"图片"}' } },
    { type: 'content_block_stop', index: 1 },
    ...(delta ? [{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }] : []),
    { type: 'message_stop' }];
  const raw = frames.map(f => 'event: ' + f.type + '\r\ndata: ' + JSON.stringify(f) + '\r\n\r\n').join('');
  const text = await (await retryResponse(eventStream(raw), true)).text();
  const result = text.trim().split(/\r?\n\r?\n/).map(s => {
    const [event, data] = s.split(/\r?\n/);
    const f = JSON.parse(data.slice(6));
    assert.equal(event, 'event: ' + f.type);
    return f;
  });
  const extra = result.splice(5, 3);
  assert.deepEqual(extra.map(f => [f.type, f.index]), [['content_block_start', 2], ['content_block_delta', 2], ['content_block_stop', 2]]);
  assert.equal(extra[0].content_block.type, 'text');
  assert.equal(extra[1].delta.type, 'text_delta');
  assert.match(extra[1].delta.text, /上游拒收了图片/);
  assert.deepEqual(result, frames);
});

test('Chat 无正文在 length 之前只提示一次，保留用量', async () => {
  const end = { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { completion_tokens: 20 } };
  const raw = 'data: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n';
  const text = await (await retryResponse(eventStream(raw))).text();
  assert.ok(text.endsWith(raw));
  const note = JSON.parse(text.slice(6, -raw.length));
  assert.match(note.choices[0].delta.content, /上游拒收了图片/);
  assert.equal(note.usage, undefined);
});

for (const native of [false, true]) test('非流式 JSON 提示保留工具调用 native=' + native, async () => {
  const value = native ? { content: [{ type: 'tool_use', id: 'r', name: 'Read', input: { file: 'a' } }] }
    : { choices: [{ message: { content: null, tool_calls: [{ id: 'r', function: { arguments: '{}' } }] } }] };
  const reply = await (await retryResponse(Response.json(value), native)).json();
  if (native) assert.match(reply.content.shift().text, /上游拒收了图片/);
  else {
    assert.match(reply.choices[0].message.content, /上游拒收了图片/);
    reply.choices[0].message.content = null;
  }
  assert.deepEqual(reply, value);
});
test('损坏的 JSON 保留原文，拒图重发日志只有状态码和模型', async () => {
  const logs = [];
  const reply = await retryResponse(new Response('{bad', { headers: { 'content-type': 'application/json' } }), false, s => logs.push(s));
  assert.equal(await reply.text(), '{bad');
  assert.deepEqual(logs, ['image retry HTTP 406 ' + model]);
});
