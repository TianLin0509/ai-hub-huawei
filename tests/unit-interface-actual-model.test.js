'use strict';
// 接口功能显示的模型名必须是代理实际调用的模型（2026-12-06 全新用户验收：会中「问一下」显示 deepseek-v4.1-flash-1017，
// 代理日志里实际调用的是 Glm-5.3）。链路：代理在响应头 x-company-proxy-model 写解析后的模型 → 运行时客户端以它为准
// （没有响应头时用上游流里自报的 model，再没有才用请求名）→ 各功能显示 r.model。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const rt = require('../core/feature-runtime');
const { createAskAsideService } = require('../main/ask-aside/service');

const enc = new TextEncoder();
const sse = (frames, headers = {}) => new Response(new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`)); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } }),
  { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
function upstream(response) {
  for (const f of rt.FEATURES) rt.revert(f.id);
  rt.scheduler.reset?.(); rt.scheduler.configure?.({ slots: 4, reserveForCaption: 1, batchMax: 1 });
  rt.configure({ fetchImpl: async () => response(), route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || 'deepseek-v4.1-flash-1017' }),
    ensureProxy: async () => {}, dataDir: 'X', detect: () => ({ company: true, gateway: false }),
    routes: () => ({ featurePreference: () => null, featureMode: () => '', setFeatureMode: () => {} }) });
}

test('代理：响应头写这次实际发给上游的模型（协议转换后解析出的名字）', async () => {
  const { createProxy } = await import(pathToFileURL(path.join(__dirname, '..', 'core', 'company-proxy', 'transport.mjs')).href);
  const key = 'k'.repeat(24);
  const proxy = createProxy({ provider: { listModels: async () => ['Glm-5.3'], complete: async () => sse([{ choices: [{ delta: { content: 'hi' } }] }]) }, accessKey: key, timeoutMs: 5000,
    protocolAdapters: { '/v1/chat/completions': { convertRequest: b => ({ ...b, model: 'Glm-5.3' }), convertResponse: r => r } } });
  const { port } = await proxy.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash-1017', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.headers.get('x-company-proxy-model'), 'Glm-5.3'); await res.text();
  } finally { await proxy.close(); }
});

test('运行时：r.model 取代理响应头，其次上游流里的 model，都没有才用请求名', async () => {
  upstream(() => sse([{ model: 'other', choices: [{ delta: { content: '答' } }] }], { 'x-company-proxy-model': 'Glm-5.3' }));
  assert.equal((await rt.runInterface({ feature: 'help', messages: [{ role: 'user', content: 'q' }] })).model, 'Glm-5.3');
  upstream(() => sse([{ model: 'Glm-5.3', choices: [{ delta: { content: '答' } }] }]));
  assert.equal((await rt.runInterface({ feature: 'help', messages: [{ role: 'user', content: 'q' }] })).model, 'Glm-5.3');
  upstream(() => sse([{ choices: [{ delta: { content: '答' } }] }]));
  assert.equal((await rt.runInterface({ feature: 'help', messages: [{ role: 'user', content: 'q' }] })).model, 'deepseek-v4.1-flash-1017');
});

test('会中问一下：显示的模型是代理实际调用的，不是入队时 CLI 会话的猜测值', async t => {
  upstream(() => sse([{ choices: [{ delta: { content: '结论：下周复核' } }] }], { 'x-company-proxy-model': 'Glm-5.3' }));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actual-model-')), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'actual-model-cwd-'));
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dataDir, 'personal'));
  const svc = createAskAsideService({ sessionManager: { getSession: id => (id === 's1' ? { kind: 'codeagent', cwd, ccSessionId: '0f1d0937-bf2e-4347-9348-56b3a37ff7bc', currentModel: { id: 'deepseek-v4.1-flash-1017' } } : null) },
    getHubDataDir: () => dataDir, featureRuntime: rt, hasHistory: () => true,
    resolveConfig: () => ({ command: 'x', configDir: path.join(dataDir, 'personal') }), resolveMode: () => ({ input: 'stdin' }), run: async () => { throw new Error('不该起进程'); } });
  const M = '11111111-1111-4111-8111-111111111111', Q = '22222222-2222-4222-8222-222222222222';
  const r = svc.askMeeting({ sessionId: 's1', meetingId: M, questionId: Q, question: '结论？', context: '材料', preferInterface: true });
  await svc.drain();
  const item = svc.meetingResult({ sessionId: 's1', meetingId: M, id: r.id });
  assert.equal(item.status, 'done', item.error); assert.equal(item.model, 'Glm-5.3');
  assert.ok(item.steps.some(s => /Glm-5\.3/.test(s.text)));
});
