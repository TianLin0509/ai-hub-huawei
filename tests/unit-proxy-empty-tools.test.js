'use strict';
// 空工具表在上游出口统一去掉（core/company-proxy/tool-fields.cjs）。
// 12-09 反馈 B：自有接口 / 公司线路跑 Codex 聊久了报「`tools` must not be an empty array」；
// 12-10 同事截图：Codex 网关会话 pre-sampling compact（上下文压缩）同一句 400。压缩、起标题这类请求本身不带工具。
// 这里用真实转换函数和真实反代进程，喂空 tools，断言发到上游的请求里没有 tools（网关线路连 tool_choice / parallel_tool_calls 也没有）。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const dir = path.join(__dirname, '..', 'core', 'company-proxy');
const load = name => import(pathToFileURL(path.join(dir, name)).href);
const { withoutEmptyTools } = require('../core/company-proxy/tool-fields.cjs');
const userItem = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const TOOL_FIELDS = ['tools', 'tool_choice', 'parallel_tool_calls'];
const shellTool = { type: 'function', function: { name: 'shell', parameters: { type: 'object', properties: {} } } };
// Codex 0.171 上下文压缩实测发出的形态（本机抓包）：tools: []，tool_choice / parallel_tool_calls 照带。
const codexCompact = model => ({ model, stream: true, instructions: 'You are Codex.', input: [userItem('say hello'),
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
  userItem('You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.')],
  tools: [], tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort: 'medium' }, store: false });

test('收口函数：没有工具时整组字段都不发；有工具原样返回同一对象；keepControls 只删 tools', () => {
  for (const tools of [[], undefined, null]) {
    const body = { model: 'm', messages: [], tool_choice: 'auto', parallel_tool_calls: true };
    if (tools !== undefined) body.tools = tools;
    const out = withoutEmptyTools(body);
    for (const k of TOOL_FIELDS) assert.equal(k in out, false, `${k} / tools=${JSON.stringify(tools)}`);
    assert.equal(body.tool_choice, 'auto', '不改调用方手里的请求');
    const kept = withoutEmptyTools(body, { keepControls: true });
    assert.equal('tools' in kept, false); assert.equal(kept.tool_choice, 'auto'); assert.equal(kept.parallel_tool_calls, true);
  }
  const full = { model: 'm', tools: [shellTool], tool_choice: 'auto' };
  assert.equal(withoutEmptyTools(full), full);
  const plain = { model: 'm', messages: [] };
  assert.equal(withoutEmptyTools(plain), plain, '本来就没有工具字段：原样返回');
});

test('网关 chat 出口：Codex 压缩请求经真实 Codex 转换 + gatewayBody 后不带任何工具字段', async () => {
  const { createCodexAdapter, createDshAdapter } = await load('adapters.mjs');
  const { gatewayBody } = await load('gateway-provider.mjs');
  const codex = createCodexAdapter({ defaultModel: 'deepseek-v4.1-flash' });
  const out = gatewayBody(codex.convertRequest(codexCompact('deepseek-v4.1-flash')));
  for (const k of TOOL_FIELDS) assert.equal(k in out, false, k);
  for (const tools of [undefined, [{ type: 'web_search' }]]) { // web_search 等没有对应物的工具会被滤掉，剩下空表
    const body = codexCompact('deepseek-v4.1-flash'); if (tools) body.tools = tools; else delete body.tools;
    const o = gatewayBody(codex.convertRequest(body));
    for (const k of TOOL_FIELDS) assert.equal(k in o, false, `${k} / ${JSON.stringify(tools)}`);
  }
  const dsh = createDshAdapter({ defaultModel: 'm' });
  const d = gatewayBody(dsh.convertRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [], tool_choice: 'auto' }));
  for (const k of TOOL_FIELDS) assert.equal(k in d, false, k);
  const withTools = gatewayBody(codex.convertRequest({ ...codexCompact('m'), tools: [{ type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } }] }));
  assert.equal(withTools.tools.length, 1); assert.equal(withTools.tool_choice, 'auto'); assert.equal(withTools.parallel_tool_calls, true);
});

test('Claude 消息转换：空工具表转出来不带 tools / tool_choice', async () => {
  const { convertMessagesRequest } = await load('messages-converter.mjs');
  const msg = convertMessagesRequest({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], tools: [], tool_choice: { type: 'auto' } });
  for (const k of TOOL_FIELDS) assert.equal(k in msg, false, k);
});

// ---------- 真实反代进程 + 严格的模拟网关（空 tools、孤立 tool_choice 都回 400，同真实网关） ----------
const MODELS = ['deepseek-v4.1-flash', 'glm-5.3-flash'];
function strictGateway() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ url: req.url, body });
      const empty = Array.isArray(body.tools) && !body.tools.length;
      const orphan = body.tool_choice !== undefined && !(Array.isArray(body.tools) && body.tools.length);
      if (empty || orphan) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: empty ? '`tools` must not be an empty array. Either provide at least one tool or omit the field entirely. (parameter=tools)' : 'When using `tool_choice`, `tools` must be set.' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (req.url.endsWith('/messages')) {
        const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } });
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'SUMMARY' } });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
        ev('message_stop', {});
        return res.end();
      }
      const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
      send({ id: 'c1', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'SUMMARY' } }] });
      send({ id: 'c1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      send({ id: 'c1', model: body.model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, seen, origin: `http://127.0.0.1:${server.address().port}` })));
}
async function startProxy(t, env) {
  const { main } = await load('server.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-tools-'));
  const key = 'b'.repeat(48);
  const running = main(['--data-dir', dataDir, '--port', '0', '--mock-upstream'], { env: { AI_HUB_COMPANY_PROXY_KEY: key, ...env } });
  const stateFile = path.join(dataDir, 'company-model-proxy', 'proxy-state.json');
  let port = 0;
  for (let i = 0; i < 200 && !port; i++) { try { port = JSON.parse(fs.readFileSync(stateFile, 'utf8')).port; } catch { await new Promise(r => setTimeout(r, 50)); } }
  assert.ok(port, 'proxy listening');
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await fetch(origin + '/admin/shutdown', { method: 'POST', headers: { authorization: 'Bearer ' + key } }).catch(() => {});
    await running.catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { origin, key, dataDir };
}

test('真实反代 + 网关：Codex 压缩、DSH、Claude（转 chat 与 /v1/messages 直通）的空工具请求都成功，网关收不到工具字段', async t => {
  const gw = await strictGateway(); t.after(() => gw.server.close());
  const p = await startProxy(t, { AI_HUB_API_GATEWAY_URL: gw.origin + '/v1', AI_HUB_API_GATEWAY_KEY: 'sk-x', AI_HUB_API_GATEWAY_MODELS: MODELS.join(','),
    AI_HUB_API_GATEWAY_MODEL: 'deepseek-v4.1-flash', AI_HUB_API_GATEWAY_NATIVE: 'glm-5.3-flash' });
  const post = (route, body, auth) => fetch(p.origin + route, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}.s1__gw`, 'anthropic-version': '2023-06-01', ...auth }, body: JSON.stringify(body) });
  const cases = [
    ['/v1/responses', codexCompact('deepseek-v4.1-flash'), /SUMMARY/],
    ['/v1/chat/completions', { model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'title?' }], tools: [], tool_choice: 'auto', parallel_tool_calls: true }, /SUMMARY/],
    ['/v1/messages', { model: 'deepseek-v4.1-flash', max_tokens: 4096, stream: true, messages: [{ role: 'user', content: 'compact' }], tools: [], tool_choice: { type: 'auto' } }, /SUMMARY/],
    ['/v1/messages', { model: 'glm-5.3-flash', max_tokens: 4096, stream: true, messages: [{ role: 'user', content: 'compact' }], tools: [], tool_choice: { type: 'auto' } }, /SUMMARY/],
  ];
  for (const [route, body, want] of cases) {
    const before = gw.seen.length;
    const r = await post(route, body);
    const text = await r.text();
    assert.equal(r.status, 200, `${route} ${body.model}: ${text.slice(0, 300)}`);
    assert.match(text, want, route);
    const sent = gw.seen.slice(before);
    assert.equal(sent.length, 1, `${route} 只发一次`);
    for (const k of TOOL_FIELDS) assert.equal(k in sent[0].body, false, `${route} ${body.model} 发给网关的请求不该带 ${k}`);
  }
  assert.ok(gw.seen.some(x => x.url === '/v1/messages'), 'glm-5.3-flash 走了 /v1/messages 直通');
});

test('真实反代 + 公司上游：Codex 压缩请求（tools 为空）成功，上游收不到空 tools', async t => {
  const p = await startProxy(t, {});
  const r = await fetch(p.origin + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}.s2` },
    body: JSON.stringify(codexCompact('deepseek-v4.1-flash-1017')) });
  const text = await r.text();
  assert.equal(r.status, 200, text.slice(0, 300));
  const status = await (await fetch(p.origin + '/admin/status', { headers: { authorization: 'Bearer ' + p.key } })).json();
  assert.equal(status.mockUpstream.emptyTools || 0, 0, '模拟公司上游没收到空 tools');
  assert.ok(status.mockUpstream.chat >= 1);
});

