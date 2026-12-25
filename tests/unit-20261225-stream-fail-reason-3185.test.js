'use strict';
// #3185：Codex 走公司模型，回答中途失败一律写成「和公司上游的连接中途断开」。上游自己报错、模型名对不上、结束原因不认识都被说成断线，日志里也不留原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const load = name => import(pathToFileURL(path.join(__dirname, '..', 'core', 'company-proxy', name)).href);
const body = (chunks, { done = true, cut = null } = {}) => new Response(new ReadableStream({ start(c) {
  for (const x of chunks) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(x)}\n\n`));
  if (cut) { setTimeout(() => c.error(cut), 5); return; }
  if (done) c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
  c.close();
} }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const word = (text, finish = null, model = 'glm-5.2') => ({ model, choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finish }] });
const reset = Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
const CASES = [
  ['上游在流里报错', [word('先说一段'), { error: { message: 'model is overloaded, key ' + 'sk-' + 'abcdefghijklmnop1234567890' } }], {}, /上游在流里报了错（model is overloaded/, 'kind=upstream-error'],
  ['结束原因不认识', [word('先说一段'), word('', 'odd_reason')], {}, /用不认识的原因结束了回答/, 'kind=bad-finish'],
  ['流没有结束标记', [word('先说一段')], { done: false }, /上游的流没有正常结束/, 'kind=truncated'],
  ['连接真的断了', [word('先说一段')], { cut: reset }, /和公司上游的连接中途断开/, 'kind=disconnected code=UND_ERR_SOCKET'],
];
test('Codex：中途失败按真实原因说，日志留下类别', async () => {
  const { convertChatToResponses } = await load('responses-converter.mjs');
  for (const [name, chunks, opts, want, line] of [...CASES,
    ['模型名对不上', [word('先说一段', null, 'maas-other-9')], {}, /上游回答里的模型名和请求的不一致/, 'kind=model-mismatch']]) {
    const log = [];
    const text = await (await convertChatToResponses(body(chunks, opts), { request: { model: 'glm-5.2' }, requireUpstreamModel: true, onStreamFailure: x => log.push(x) })).text();
    assert.match(text, want, name);
    assert.match(text, /response\.failed/);
    assert.doesNotMatch(text, /sk-abcdef/, '报错里的钥匙要遮掉');
    assert.deepEqual(log, [line], name);
    if (!/断开|没有正常结束/.test(String(want))) assert.match(text, /还不行就换个模型/, name);
  }
});
test('被内容审核拦下，单独说明，不建议换模型硬试', async () => {
  const chunks = [word('先说一段'), word('', 'content_filter')];
  const { convertChatToResponses } = await load('responses-converter.mjs'), { convertChatResponse } = await load('messages-converter.mjs');
  for (const res of [await convertChatToResponses(body(chunks), { request: { model: 'glm-5.2' } }), await convertChatResponse(body(chunks))]) assert.match(await res.text(), /回答被上游的内容审核拦下[^"]*请换个说法再试/);
});
test('上游临时报错：和以前一样能自动续跑、侧栏按会恢复显示；登录、额度、内容过长不混进来', async () => {
  const { midStreamMessage, upstreamStreamError } = await load('failure-text.mjs');
  const { classifyFailure } = require('../core/auto-resume/decide');
  const { selfHealOf } = require('../core/session-runtime-issue');
  const say = message => midStreamMessage(upstreamStreamError({ message }));
  for (const m of ['系统繁忙', 'InternalServerError', '引擎异常，请稍后再试', '']) {
    assert.equal(classifyFailure(say(m)), 'transport', m);
    assert.ok(selfHealOf(say(m)), m);
  }
  assert.notEqual(classifyFailure(say('401 unauthorized, please login')), 'transport');
  assert.notEqual(classifyFailure(say('maximum context length exceeded')), 'transport');
});
test('上游报错原话里的工号、地址、路径、口令都遮掉', async () => {
  const { upstreamStreamError } = await load('failure-text.mjs');
  const { detail } = upstreamStreamError({ message: 'fail lwx1234567 at example.com and gw-server:8080 C:\\Users\\alice\\a.txt key sk-abc12345 password is hunter2' });
  assert.doesNotMatch(detail, /lwx1234567|example\.com|gw-server|alice|sk-abc|hunter2/, detail);
  assert.match(detail, /^fail /);
  // 说明原因的话不能遮：限流、登录、过长都靠它判断
  for (const m of ['error code:429', 'code:401', 'status:403', 'Your API key is invalid', 'token is expired', 'input token is too long']) assert.equal(upstreamStreamError({ message: m }).detail, m);
});
test('Claude：同样按真实原因说', async () => {
  const { convertChatResponse } = await load('messages-converter.mjs');
  for (const [name, chunks, opts, want, line] of CASES) {
    const log = [];
    const text = await (await convertChatResponse(body(chunks, opts), { onStreamFailure: x => log.push(x) })).text();
    assert.match(text, want, name);
    assert.deepEqual(log, [line], name);
  }
});
