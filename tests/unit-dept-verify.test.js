'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { probeOwnApi } = require('../main/ipc/company-api-probe');
const { probeChat } = require('../core/own-api-chat-probe');
const model = 'deepseek-v4.1-flash';
const baseURL = 'https://api.example.invalid/department/v1';
const apiKey = 'test-only-opaque-key';
const opts = { kind: 'deepseek-acp', model, baseURL, apiKey };
const chat = { choices: [{ message: { content: 'pong' } }] };
const list = { data: [{ id: model }] };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status });
test('部门接口：HTTP 405 不支持列表时按填写的模型试对话', async () => {
  let calls = 0;
  const r = await probeOwnApi(opts, { raw: {}, fetchImpl: async url => {
    calls++;
    return url.endsWith('/models') ? json({}, 405) : json(chat);
  } });
  assert.equal(calls, 2);
  assert.equal(r.chat?.ok, true);
  assert.equal(r.noModelList, true);
});
test('部门接口：200 登录页、错误对象、空应答、列表不能当作对话成功', async () => {
  for (const body of ['<html>login</html>', '{}', '{"error":{"message":"no"}}', JSON.stringify(list),
    'data: {"error":"not registered"}\n\n', 'data: [DONE]\n\n', '{"choices":[{"message":{"content":""}}]}']) {
    const r = await probeChat({ ...opts, fetchImpl: async () => new Response(body) });
    assert.equal(r.ok, false, body);
  }
});
test('部门接口：兼容三种协议的有效回复', async () => {
  for (const [kind, body] of [
    ['deepseek-acp',chat], ['claude',{ content:[{type:'text',text:'ok'}] }],
    ['codex',{output:[{type:'message',content:[{type:'output_text',text:'ok'}]}]}]]) {
    const r = await probeChat({ ...opts, kind, fetchImpl: async () => json(body) });
    assert.equal(r.ok, true,kind);
  }
});
