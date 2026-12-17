'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { verify, createVerifier } = require('../core/gateway-verification');
const apiKey = 'testing-opaque-value';
const baseURL = 'https://models.example.invalid/proxy/v1';
const model = 'chat-lite';
const list = () => Response.json({ data: [{ id: model }] });
const success = () => new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
const run = (input, fetchImpl, commit) => verify(null, { baseURL, apiKey, ...input }, { fetchImpl, signal: new AbortController().signal, commit });

test('新用户只填地址和钥匙，补版本并验证，服务端结果优先于界面传来的 verified', async () => {
  const calls = [];
  let saved;
  const r = await run({ baseURL: baseURL.slice(0, -3), verified: { model: 'fake' } }, async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.authorization, 'Bearer ' + apiKey);
    calls.push(url);
    if (calls.length === 1) return new Response('', { status: 404 });
    if (url.endsWith('/models')) return list();
    assert.equal(JSON.parse(opts.body).model, model);
    return success();
  }, input => { saved = input; return { ok: true }; });
  assert.deepEqual(calls, [baseURL.slice(0, -3) + '/models', baseURL + '/models', baseURL + '/chat/completions']);
  assert.equal(saved.baseURL, baseURL);
  assert.equal(saved.verified.model, model);
  assert.equal(saved.verified.protocol, 'chat');
  assert.deepEqual(r, { ok: true });
});
test('自定义头对目录和推理一致。空表、405、404 均可手填，不替用户改模型', async () => {
  for (const mode of ['replace', 'extra']) for (const status of [200, 404, 405]) {
    let count = 0;
    const input = { baseURL: baseURL + '/chat/completions', headerAuth: { name: 'X-Department-Token', mode, value: 'opaque-second' } };
    const fetchImpl = async (url, { headers, body }) => {
      count++;
      assert.equal(headers['x-department-token'], mode === 'replace' ? apiKey : 'opaque-second');
      assert.equal(headers.authorization, mode === 'extra' ? 'Bearer ' + apiKey : undefined);
      if (url.endsWith('/models')) return Response.json({ data: [] }, { status });
      assert.equal(url, baseURL + '/chat/completions');
      assert.equal(JSON.parse(body).model, 'manual');
      return success();
    };
    assert.equal((await run(input, fetchImpl)).code, 'model_needed');
    const r = await run({ ...input, model: 'manual' }, fetchImpl);
    assert.equal(r.model, 'manual');
    assert.equal(count, 3);
    assert.doesNotMatch(JSON.stringify(r), /opaque/);
  }
});
test('原生 Messages 路径、版本头及 x-api-key 和持久协议一致', async () => {
  const r = await run({ baseURL: baseURL + '/messages' }, async (url, opts) => {
    assert.equal(opts.headers['x-api-key'], apiKey);
    assert.ok(opts.headers['anthropic-version']);
    assert.equal(opts.headers.authorization, undefined);
    if (url.endsWith('/models')) return list();
    assert.equal(url, baseURL + '/messages');
    return new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n');
  });
  assert.equal(r.protocol, 'anthropic');
});
test('未取得有效回复不落盘，401/403/429 不更换认证重试，错误回显不带秘密', async () => {
  for (const status of [200, 401, 403, 429]) for (const atList of [true, false]) {
    let calls = 0;
    const r = await run({ model }, async url => {
      calls++;
      if (!atList && url.endsWith('/models')) return list();
      return new Response('<html>' + apiKey + '</html>', { status });
    }, () => assert.fail('禁止保存'));
    assert.equal(r.ok, false);
    assert.equal(calls, atList ? 1 : 2);
    assert.ok(!JSON.stringify(r).includes(apiKey));
  }
});
test('同一窗口取消试连，即使收到迟到的有效回复也不落盘', async t => {
  const router = createVerifier(() => null);
  const event = { sender: { id: 1 } };
  const request = { requestId: 'one', baseURL, apiKey };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/models')) return list();
    assert.equal(router.cancel({ sender: { id: 2 } }, request).ok, false);
    assert.equal(router.cancel(event, request).ok, true);
    return success();
  });
  const r = await router.run(event, null, request, () => assert.fail('不得落盘'));
  assert.equal(r.code, 'cancelled');
  assert.equal(router.cancel(event, request).ok, false);
});

test('根目录返回控制台，补 /v1 后有推理阶段，再等到正文才通过', async () => {
  const r = await run({ baseURL: baseURL.slice(0, -3) }, async (url, opts) => {
    if (url === baseURL.slice(0, -3) + '/models') return new Response('<html>console</html>');
    if (url.endsWith('/models')) return list();
    const { max_tokens } = JSON.parse(opts.body);
    const output = max_tokens >= 256 ? 'OK' : '';
    return Response.json({ choices: [{ message: { reasoning_content: 'think', content: output } }] });
  });
  assert.equal(r.ok, true);
  const truncated = await run({}, async url => url.endsWith('/models') ? list() :
    Response.json({ choices: [{ message: { reasoning_content: 'think' }, finish_reason: 'length' }] }));
  assert.equal(truncated.ok, false);
});
