'use strict';
// RSI r1-b（Issue #149 / #197 / #191）：Codex 自有接口选 chat 协议时，经 Hub 本机的 chat 协议转换口发到 /chat/completions。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bridge = require('../core/codex-chat-bridge');

// 只认 /v1/chat/completions 的假接口；/v1/responses 回 404（Codex 默认协议发过去就是这样失败的）。
function mockChatUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', accept: req.headers.accept || '', body });
      if (req.method === 'GET' && req.url === '/v1/models' && req.headers.authorization === 'Bearer bad') {
        res.writeHead(401, { 'content-type': 'text/html' }); return res.end('<html>invalid key 0123456789abcdef0123456789abcdef0123 for you</html>');
      }
      if (req.method === 'GET' && req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"m"}]}'); }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        if (body.model === 'stricteffort' && 'reasoning_effort' in body) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}'); }
        if (body.model === 'broken') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"model broken not found"}}'); }
        if (body.model === 'html504') { res.writeHead(504, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>504 Gateway Timeout</title> key sk-abcdefghijklmnop'); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // alias：接口回别名；nomodel：流里不带模型名（自有接口常见）。
        const model = body.model === 'alias' ? 'vendor/alias-v2' : body.model === 'nomodel' ? undefined : body.model;
        const chunk = d => res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', ...(model ? { model } : {}), choices: [d] }) + '\n\n');
        if (body.model === 'midfail') { chunk({ index: 0, delta: { role: 'assistant', content: '半截' } }); return setTimeout(() => res.destroy(), 50); }
        chunk({ index: 0, delta: { role: 'assistant', content: '你好' } });
        chunk({ index: 0, delta: { content: '，世界' } });
        chunk({ index: 0, delta: {}, finish_reason: 'stop' });
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(404, { 'content-type': 'text/html' }); res.end('<!doctype html>404');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, base: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}

test('Codex 的 responses 请求经转换口发成 chat：文字、Key、去掉思考开关、流式回答改写回 responses 事件', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const base = bridge.baseUrlFor(up.base);
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/c\/[0-9a-f]{24}\/v1$/);
  assert.equal(bridge.baseUrlFor(up.base + '/'), base, '同一个接口地址复用同一个路由号');
  const r = await post(base + '/responses', { model: 'qwen-own', stream: true, instructions: '你是助手',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '说一句话' }] }], reasoning: { effort: 'medium' } },
  { authorization: 'Bearer sk-fixture-1' });
  assert.equal(r.status, 200);
  assert.match(r.text, /response\.output_text\.delta/);
  assert.match(r.text, /response\.completed/);
  assert.match(r.text, /你好/);
  const sent = up.seen.find(x => x.url === '/v1/chat/completions');
  assert.ok(sent, '发到了 /chat/completions');
  assert.equal(sent.auth, 'Bearer sk-fixture-1');
  assert.equal(sent.body.model, 'qwen-own', '模型名按用户填的原样发');
  assert.equal(sent.body.stream, true);
  // 2026-12-07：公司上游专用的 thinking 开关不发；标准字段 reasoning_effort 照发，用户在 Codex 里调的档位生效。
  assert.equal('thinking' in sent.body, false); assert.equal(sent.body.reasoning_effort, 'medium');
  assert.deepEqual(sent.body.messages.map(m => m.role), ['system', 'user']);
  assert.equal(sent.body.messages[1].content, '说一句话');
  assert.equal(up.seen.some(x => x.url === '/v1/responses'), false);
});

test('接口不认 reasoning_effort（400 未知字段）：当场去掉重发一次，之后对这个接口不再发', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const base = bridge.baseUrlFor(up.base);
  const ask = () => post(base + '/responses', { model: 'stricteffort', stream: true, input: 'hi', reasoning: { effort: 'low' } });
  const first = await ask();
  assert.equal(first.status, 200, first.text);
  assert.match(first.text, /response.completed/);
  const posts = () => up.seen.filter(x => x.url === '/v1/chat/completions');
  assert.equal(posts().length, 2);
  assert.equal(posts()[0].body.reasoning_effort, 'low');
  assert.equal('reasoning_effort' in posts()[1].body, false);
  assert.equal((await ask()).status, 200);
  assert.equal(posts().length, 3, '记住了，不再先撞一次 400');
  assert.equal('reasoning_effort' in posts()[2].body, false);
});

test('发图：用户消息里的图片按 chat 的 image_url 发给自有接口（Issue #191）', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const r = await post(bridge.baseUrlFor(up.base) + '/responses', { model: 'vl-own', stream: true,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '这是什么' }, { type: 'input_image', image_url: img }] }] });
  assert.equal(r.status, 200);
  const user = up.seen.find(x => x.url === '/v1/chat/completions').body.messages.at(-1);
  assert.deepEqual(user.content, [{ type: 'text', text: '这是什么' }, { type: 'image_url', image_url: { url: img } }]);
});

test('上游报错原样交回（Codex 里能看到真实原因）；不认识的路由号一律 404', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const base = bridge.baseUrlFor(up.base);
  const r = await post(base + '/responses', { model: 'broken', stream: true, input: 'hi' });
  assert.equal(r.status, 400); assert.match(r.text, /model broken not found/);
  const other = base.replace(/\/c\/[0-9a-f]{24}\//, '/c/' + '0'.repeat(24) + '/');
  assert.equal((await post(other + '/responses', { model: 'x', input: 'hi' })).status, 404);
  const down = bridge.baseUrlFor('http://127.0.0.1:1/v1');
  const d = await post(down + '/responses', { model: 'x', stream: true, input: 'hi' });
  assert.equal(d.status, 502); assert.match(d.text, /连不上/);
});

test('没起好转换口就写 chat 配置：给一句人话，不写出坏配置', async () => {
  await bridge.stop();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-codex-chat-'));
  try {
    assert.throws(() => require('../core/codex-api-home').writeCodexApiHome(home, { baseUrl: 'https://own.example/v1', wireApi: 'chat', apiKey: 'k' }), /没能启动/);
    assert.equal(fs.existsSync(path.join(home, 'config.toml')), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('公司反代的 Codex 适配默认仍把图片换成占位文字（公司上游的图片格式未核实，不放行）', async () => {
  const { createCodexAdapter } = await import('../core/company-proxy/adapters.mjs');
  const out = createCodexAdapter({ defaultModel: 'm', resolve: n => n }).convertRequest({ model: 'm', stream: true,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'a' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] });
  const user = out.messages.at(-1);
  assert.equal(typeof user.content, 'string');
  assert.doesNotMatch(user.content, /base64/);
});

test('Codex 用 view_image 读会话里贴的图：工具结果里的图片补成紧随其后的 user 消息（chat 的 tool 消息只收文字）', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const r = await post(bridge.baseUrlFor(up.base) + '/responses', { model: 'vl-own', stream: true, input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看图 C:/x/a.png' }] },
    { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"C:/x/a.png"}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: img }] },
  ] });
  assert.equal(r.status, 200);
  const msgs = up.seen.find(x => x.url === '/v1/chat/completions').body.messages;
  assert.deepEqual(msgs.slice(-3).map(m => m.role), ['assistant', 'tool', 'user']);
  assert.equal(typeof msgs.at(-2).content, 'string');
  assert.deepEqual(msgs.at(-1).content.at(-1), { type: 'image_url', image_url: { url: img } });
});

test('审查 r2：接口回别名或不带模型名照常出字；多条 system 合并成开头一条；没有工具时不发 tool_choice；/models 不带 SSE 头', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const base = bridge.baseUrlFor(up.base);
  for (const model of ['alias', 'nomodel']) {
    const r = await post(base + '/responses', { model, stream: true, instructions: '甲', tools: [], tool_choice: 'auto', parallel_tool_calls: true, // 同 Codex 上下文压缩请求
      input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: '乙' }] }, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] });
    assert.equal(r.status, 200, model); assert.match(r.text, /你好/, model); assert.match(r.text, /response\.completed/, model);
  }
  const sent = up.seen.filter(x => x.url === '/v1/chat/completions').at(-1).body;
  assert.deepEqual(sent.messages.map(m => m.role), ['system', 'user']);
  assert.match(sent.messages[0].content, /甲[\s\S]*乙/);
  assert.equal('tool_choice' in sent, false); assert.equal('tools' in sent, false); assert.equal('parallel_tool_calls' in sent, false);
  const models = await fetch(base + '/models');
  assert.equal(models.status, 200);
  assert.equal(up.seen.find(x => x.url === '/v1/models').accept, 'application/json');
});

test('审查 r2：上游报错回 JSON、状态码不变、去掉 HTML 与 Key；中途断流说的是「自有接口」不是公司模型', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const base = bridge.baseUrlFor(up.base);
  const r = await post(base + '/responses', { model: 'html504', stream: true, input: 'hi' });
  assert.equal(r.status, 504);
  const msg = JSON.parse(r.text).error.message;
  assert.match(msg, /自有接口回 HTTP 504：504 Gateway Timeout/);
  assert.doesNotMatch(msg, /<|abcdefghijklmnop/);
  const mid = await post(base + '/responses', { model: 'midfail', stream: true, input: 'hi' });
  assert.match(mid.text, /response\.failed/);
  assert.match(mid.text, /自有接口的回复中途失败/);
  assert.doesNotMatch(mid.text, /公司模型/);
});

test('复审 r3：两个并行工具调用、第一个返回图——tool 消息仍连续，补图的 user 消息只在最后一条 tool 之后', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const r = await post(bridge.baseUrlFor(up.base) + '/responses', { model: 'vl-own', stream: true, input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看图并列目录' }] },
    { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"C:/x/a.png"}' },
    { type: 'function_call', call_id: 'c2', name: 'exec_command', arguments: '{"cmd":"dir"}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: img }] },
    { type: 'function_call_output', call_id: 'c2', output: 'a.png' },
  ] });
  assert.equal(r.status, 200);
  const msgs = up.seen.find(x => x.url === '/v1/chat/completions').body.messages;
  assert.deepEqual(msgs.slice(-4).map(m => m.role), ['assistant', 'tool', 'tool', 'user']);
  assert.deepEqual(msgs.at(-4).tool_calls.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(msgs.slice(-3, -1).map(m => m.tool_call_id), ['c1', 'c2']);
  assert.ok(msgs.slice(-3, -1).every(m => typeof m.content === 'string'));
  assert.deepEqual(msgs.at(-1).content.at(-1), { type: 'image_url', image_url: { url: img } });
  assert.equal(msgs.filter(m => m.role === 'user' && Array.isArray(m.content)).length, 1);
});

test('复审 r3：/models 出错也脱敏；无前缀的 32 位以上长串（十六进制 / Base64 类 Key）抹掉', async t => {
  const up = await mockChatUpstream();
  t.after(() => { up.server.close(); return bridge.stop(); });
  await bridge.ensure();
  const r = await fetch(bridge.baseUrlFor(up.base) + '/models', { headers: { authorization: 'Bearer bad' } });
  assert.equal(r.status, 401);
  const msg = (await r.json()).error.message;
  assert.match(msg, /自有接口回 HTTP 401：invalid key … for you/);
  assert.doesNotMatch(msg, /0123456789abcdef|<html>/);
});
