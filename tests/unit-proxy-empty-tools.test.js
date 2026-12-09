'use strict';
// 反馈 B（2026-12-09）：自有接口 / 公司线路跑 Codex 聊久了报「`tools` must not be an empty array」——工具表为空时整组工具字段都不发。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const dir = path.join(__dirname, '..', 'core', 'company-proxy');
const load = name => import(pathToFileURL(path.join(dir, name)).href);
const userItem = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

test('Codex 请求 tools 为空：不发 tools（公司 L1 要求的工具开关保留）', async () => {
  const { createCodexAdapter } = await load('adapters.mjs');
  const adapter = createCodexAdapter({ defaultModel: 'deepseek-v4.1-flash-1017' });
  for (const tools of [[], undefined, [{ type: 'web_search' }]]) {
    const body = { model: 'deepseek-v4.1-flash-1017', stream: true, input: [userItem('总结一下')], tool_choice: 'auto', parallel_tool_calls: true };
    if (tools) body.tools = tools;
    const out = adapter.convertRequest(body);
    assert.equal('tools' in out, false, JSON.stringify(tools));
    assert.equal(out.tool_choice, 'auto');
  }
  const out = adapter.convertRequest({ model: 'x', stream: true, input: [userItem('hi')],
    tools: [{ type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } }] });
  assert.equal(out.tools.length, 1);
  assert.equal(out.tool_choice, 'auto');
});

test('DSH 与 Claude 消息转换：空工具表不发', async () => {
  const { createDshAdapter } = await load('adapters.mjs');
  const dsh = createDshAdapter({ defaultModel: 'GLM-5.2-WX' });
  const out = dsh.convertRequest({ model: 'GLM-5.2-WX', messages: [{ role: 'user', content: 'hi' }], tools: [] });
  assert.equal('tools' in out, false);
  const { convertMessagesRequest } = await load('messages-converter.mjs');
  const msg = convertMessagesRequest({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], tools: [] });
  assert.equal('tools' in msg, false);
});

test('网关线路：没有工具时 tools / tool_choice / parallel_tool_calls 都不发，有工具照发', async () => {
  const { gatewayBody } = await load('gateway-provider.mjs');
  const empty = gatewayBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [], tool_choice: 'auto', parallel_tool_calls: true });
  for (const k of ['tools', 'tool_choice', 'parallel_tool_calls']) assert.equal(k in empty, false, k);
  const none = gatewayBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tool_choice: 'auto' });
  assert.equal('tool_choice' in none, false);
  const tools = [{ type: 'function', function: { name: 's', parameters: {} } }];
  const full = gatewayBody({ model: 'm', messages: [], tools, tool_choice: 'auto', parallel_tool_calls: true });
  assert.deepEqual(full.tools, tools); assert.equal(full.tool_choice, 'auto'); assert.equal(full.parallel_tool_calls, true);
});
