'use strict';
// #2992（12-22 用户反馈）：Codex CLI + 公司模型必现「stream disconnected」。公司上游在流里回后端真实名
// （maas-deepseek-v4-1-flash-261017），请求里是目录别名（maas-deepseek-v4.1-flash-volcengine-codeagent），
// 反代 responses-converter 严格相等比对直接 502 掐断。旧代码：第一条失败。全部为合成 SSE，不联网。
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path');
const load = () => import('file:///' + path.join(__dirname, '..', 'core', 'company-proxy', 'responses-converter.mjs').replace(/\\/g, '/'));
const sse = model => new Response(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: '好的' }, finish_reason: null }] })}\n\n`
  + `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const drain = async res => { const reader = res.body.getReader(); let text = ''; for (;;) { const r = await reader.read(); if (r.done) break; text += Buffer.from(r.value).toString('utf8'); } return text; };
const REQ = 'maas-deepseek-v4.1-flash-volcengine-codeagent';

test('同一模型的后端真实名：放行并照常出完整回答，记一条别名日志', async () => {
  const { convertChatToResponses } = await load();
  const seen = [];
  const res = await convertChatToResponses(sse('maas-deepseek-v4-1-flash-261017'), { request: { model: REQ }, requireUpstreamModel: true, onModelAlias: x => seen.push(x) });
  const text = await drain(res);
  assert.match(text, /response\.completed/, '回答正常结束（旧代码在第一块就 502 掐断，以 response.failed 收尾）');
  assert.doesNotMatch(text, /response\.failed/);
  assert.match(text, /好的/);
  assert.deepEqual(seen, [{ requested: REQ, upstream: 'maas-deepseek-v4-1-flash-261017' }], '每个响应记一次');
});

test('上游真换了模型（换家族 / 版本 / 规格）照旧拦下', async () => {
  const { convertChatToResponses } = await load();
  for (const other of ['maas-glm-5-3-261017', 'maas-deepseek-v4-2-flash-261017', 'maas-deepseek-v4-1-pro-261017', 'maas-deepseek-v4-1-flash-other-261017']) {
    const seen = [];
    const res = await convertChatToResponses(sse(other), { request: { model: REQ }, requireUpstreamModel: true, onModelAlias: x => seen.push(x) });
    const text = await drain(res);
    // 已发出 response.created 后出错：按协议以 response.failed 收尾（converter catch），不出现 completed、不出正文
    assert.match(text, /response\.failed/, other);
    assert.doesNotMatch(text, /response\.completed/, other);
    assert.doesNotMatch(text, /好的/, other);
    assert.deepEqual(seen, [], '真换模型不记成别名');
  }
});

test('认同一模型的规则：版本段数字保留；只有末尾日期戳可按「同一个」或「目录别名不带戳」放行（重档审查 P1）', async () => {
  const { sameUpstreamModel: same } = await load();
  assert.equal(same('deepseek-v4.1-flash-1017', 'maas-deepseek-v4-1-flash-261017'), true, '1017 是 261017 的末尾');
  assert.equal(same('deepseek-v4.1-flash-0925', 'deepseek-v4-1-flash-261017'), false, '明确点了不同日期版');
  assert.equal(same('glm-5.2615', 'glm-5.2616'), false, '版本段长数字');
  assert.equal(same('kimi-k2-0711', 'kimi-k2-0905'), false, '不同快照');
  assert.equal(same('qwen3-2507', 'qwen3'), false, '只有请求带戳：用户点了那一版');
  assert.equal(same('x-flash', 'x-flash-thinking'), false);
  assert.equal(same('GLM-5.3-Auto', 'glm-5-3'), true, '目录 -Auto 别名与上游基础名一致放行（与 reply-model.cjs 同口径）');
  assert.equal(same('GLM-5.3-Auto', 'glm-5-2'), false, '不同版本仍照旧拦下');
  assert.equal(same('m', ''), false);
  assert.equal(same('same', 'same'), true);
});

const sse2 = (first, later) => new Response(`data: ${JSON.stringify({ model: first, choices: [{ index: 0, delta: { content: '好' }, finish_reason: null }] })}\n\n`
  + `data: ${JSON.stringify({ model: later, choices: [{ index: 0, delta: { content: '的' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });

test('首块回原名、后块回别名：照常放行且别名记一次；流里一直没有模型名仍拦', async () => {
  const { convertChatToResponses } = await load();
  const seen = [];
  const ok = await drain(await convertChatToResponses(sse2(REQ, 'maas-deepseek-v4-1-flash-261017'), { request: { model: REQ }, requireUpstreamModel: true, onModelAlias: x => seen.push(x) }));
  assert.match(ok, /response\.completed/);
  assert.equal(seen.length, 1, '审查：旧实现这里漏记');
  const none = await drain(await convertChatToResponses(sse2(undefined, undefined), { request: { model: REQ }, requireUpstreamModel: true }));
  assert.match(none, /response\.failed/);
});

// 12-23 预检：线路标签只认目录里真实出现的几种（maas / codeagent / volcengine / volcano / ascend）；
// 不认识的供应商标签不剥，照旧当成上游换了模型拦下（宁拦勿放）。
test('unknown vendor tags are not stripped: a name that differs only by such a tag is still blocked', async () => {
  const { sameUpstreamModel } = await load();
  assert.equal(sameUpstreamModel('maas-deepseek-v4.1-flash-volcengine-codeagent', 'maas-deepseek-v4-1-flash-261017'), true);
  assert.equal(sameUpstreamModel('deepseek-v4.1-flash', 'deepseek-v4.1-flash-acme'), false);
  assert.equal(sameUpstreamModel('deepseek-v4.1-flash-acme', 'deepseek-v4.1-flash'), false);
});
