'use strict';
// 来自实测的请求名、回包名和时序。业务内容只用占位，不触及真实账号、地址和配置。
const assert = require('node:assert/strict');
const test = require('node:test');
const client = require('../core/feature-runtime/client');
const proxy = require('../core/company-model-proxy');
const { harness } = require('./helpers/team-tree-harness');
const coding = require('../core/coding-driver').enabled() ? test : test.skip;
const glm = 'GLM-5.3-CodeAgent-Auto', actual = 'Glm-5.3', flash = 'deepseek-v4.1-flash-1017';
const secretAnswer = 'UNTRUSTED_REPLY_MUST_NOT_PASS';
function sse(frame) { return 'data: ' + JSON.stringify(frame) + '\r\n\r\n'; }
function chat(model, content = secretAnswer) {
  return { model, choices: [{ delta: { content }, finish_reason: 'stop' }] };
}
const headers = { 'content-type': 'text/event-stream', 'x-company-proxy-model': flash };
function frames(...chunks) {
  const text = new TextEncoder().encode(chunks.join('') + 'data: [DONE]\n\n');
  return new Response(new ReadableStream({ start(ctrl) {
    for (let i = 0; i < text.length; i += 7) ctrl.enqueue(text.slice(i, i + 7));
    ctrl.close();
  } }), { headers });
}
async function gateway(native, requested, upstream, { strict = true, sessionTag, tail = [] } = {}) {
  const { createGatewayProvider, NATIVE_MESSAGES } = await import('../core/company-proxy/gateway-provider.mjs');
  let attempts = 0;
  const gw = createGatewayProvider({ baseURL: 'https://example.invalid/v1', apiKey: 'fixture',
    strict, retries: 0, ownError: () => { throw new Error('unexpected failure'); },
    fetchImpl: async () => {
      ++attempts;
      return native ? frames('event: message_start\n' + sse({ type: 'message_start', message: { type: 'message', model: upstream } }),
        'event: content_block_delta\n' + sse({ type: 'content_block_delta', delta: { text: secretAnswer } }))
        : frames(sse(chat(upstream)), ...tail);
    } });
  const res = await gw.complete({ model: requested, [NATIVE_MESSAGES]: native, messages: [], stream: true }, { sessionTag });
  const result = await res.text();
  assert.equal(attempts, 1);
  return result;
}
for (const native of [false, true]) coding('公司 API ' + (native ? 'Messages' : 'Chat') + '：选中 GLM 却由 DeepSeek 回答，不改名、不把文字交给客户端', async () => {
  const result = await gateway(native, glm, flash);
  assert.match(result, /MODEL_MISMATCH/);
  assert.doesNotMatch(result, /UNTRUSTED_REPLY_MUST_NOT_PASS/);
  assert.match(await gateway(native, glm, actual), /UNTRUSTED_REPLY_MUST_NOT_PASS/);
  assert.match(await gateway(native, glm, flash, { strict: false }), /UNTRUSTED_REPLY_MUST_NOT_PASS/);
});

coding('网关原有简称与正常同型号不误拦，后续帧变型号立即停止', async () => {
  assert.match(await gateway(false, 'deepseek-v4.1-flash', 'dsv41'), /"model":"deepseek-v4.1-flash"/);
  assert.match(await gateway(false, flash, 'maas-deepseek-v4-1-flash-261017'), /UNTRUSTED_REPLY_MUST_NOT_PASS/);
  const late = await gateway(false, flash, flash, { tail: [sse(chat(glm, 'WRONG_TOOL'))] });
  assert.match(late, /MODEL_MISMATCH/);
  assert.doesNotMatch(late, /WRONG_TOOL/);
  for (const id of ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-pro', 'deepseek-v4.2-flash']) {
    assert.match(await gateway(false, flash, id), /MODEL_MISMATCH/);
  }
});

for (const mode of ['json', 'stream', 'missing', 'changed', 'real-alias']) coding('单次复核独立核对回答模型，代理响应头只代表调度选择：' + mode, async t => {
  const h = harness(t);
  const original = client.deps.fetchImpl;
  proxy.noteLiveEndpoint(h.dir, { port: 24522, key: 'x'.repeat(48) });
  t.after(() => { client.configure({ fetchImpl: original }); proxy.noteLiveEndpoint(h.dir, null); });
  let calls = 0;
  client.configure({ fetchImpl: async () => {
    ++calls;
    if (mode === 'json') return Response.json({ model: actual, choices: [{ finish_reason: 'stop', message: { content: secretAnswer } }] },
      { headers: { 'x-company-proxy-model': flash } });
    if (mode === 'missing') return frames(sse(chat(undefined)));
    if (mode === 'changed') return frames(sse(chat(flash, '')), sse(chat(actual)));
    if (mode === 'real-alias') return frames(sse(chat('maas-deepseek-v4-1-flash-261017', '正常')));
    return frames(sse(chat(actual)));
  } });
  const s = h.add('verify', { kind: 'codex', companyRoute: 'proxy' });
  const { id } = await h.hub.invoke(s.id, 'peer', { sub: 'run', model: flash, task: '请复核同一成员的两次回答能否互相覆盖。' });
  const result = await h.hub.invoke(s.id, 'peer', { sub: 'wait', id });
  assert.equal(calls, 1);
  if (mode === 'real-alias') {
    assert.equal(result.status, 'done');
    assert.equal(result.answer, '正常');
    assert.equal(result.actualModel, 'maas-deepseek-v4-1-flash-261017');
  } else {
    assert.equal(result.status, 'failed');
    assert.match(result.message, /模型/);
    assert.equal(result.answer, undefined);
    assert.doesNotMatch(JSON.stringify(result), /UNTRUSTED_REPLY_MUST_NOT_PASS/);
  }
});
