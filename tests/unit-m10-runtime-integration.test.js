'use strict';
// 数据与会议批 × 真实功能运行时（core/feature-runtime）联调：上游用假 fetch 回 SSE，走真实的兜底链、失败分类、工具循环。
// 运行时模块不在（地基没合入的分支）时整份跳过。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let rt = null;
try { rt = require('../core/feature-runtime'); } catch { rt = null; }
const skip = !rt && '功能运行时模块不在（地基未合入）';

const enc = new TextEncoder();
function sse(frames, status = 200) {
  return new Response(new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`)); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } }),
    { status, headers: { 'content-type': 'text/event-stream' } });
}
const text = s => sse([{ choices: [{ delta: { content: s } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
const toolCall = (name, args = {}) => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c0', function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
const httpErr = status => new Response(JSON.stringify({ error: { message: 'x' } }), { status, headers: { 'content-type': 'application/json' } });
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'm10-rt-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function upstream(responses) {
  const bodies = [], queue = [...responses];
  rt.scheduler.reset?.(); rt.scheduler.configure?.({ slots: 4, reserveForCaption: 1, batchMax: 1 });
  for (const f of rt.FEATURES) rt.revert(f.id);
  rt.configure({
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); const next = queue.shift(); if (!next) throw new Error('no more responses'); return typeof next === 'function' ? next() : next; },
    route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || 'GLM-5.2-WX' }),
    ensureProxy: async () => {}, dataDir: 'X', detect: () => ({ company: true, gateway: false }),
    routes: () => ({ featurePreference: () => null, featureMode: () => '', setFeatureMode: () => {} }),
  });
  return bodies;
}

test('问问 Hub：真实运行时一次请求作答，请求带系统提示与 ≤15000 字节选', { skip }, async t => {
  const bodies = upstream([text('设置菜单 →「⚙️ 设置」→「回车键」')]);
  const { createHelpAskEngine } = require('../core/help-ask/engine');
  const engine = createHelpAskEngine({ dataDir: tmp(t), edition: 'member', env: {}, runtime: rt, getConfig: () => ({}), findCommand: () => null, runOnce: async () => { throw new Error('不该起进程'); } });
  const r = await engine.ask({ question: '回车键怎么设置成换行' });
  assert.equal(r.ok, true, r.error); assert.equal(r.mode, 'interface'); assert.match(r.answer, /回车键/);
  assert.equal(bodies[0].messages[0].role, 'system'); assert.ok(bodies[0].messages.at(-1).content.length < 17000);
});

test('问问 Hub：上游 401 直停，提示重新登录，不起进程', { skip }, async t => {
  upstream([httpErr(401)]);
  const { createHelpAskEngine } = require('../core/help-ask/engine');
  let spawned = 0;
  const engine = createHelpAskEngine({ dataDir: tmp(t), edition: 'member', env: {}, runtime: rt, getConfig: () => ({}), findCommand: () => 'x', runOnce: async () => { spawned++; return { code: 1 }; } });
  const r = await engine.ask({ question: 'Hub 日志在哪' });
  assert.equal(r.ok, false); assert.equal(r.needLogin, true); assert.match(r.error, /重新登录/); assert.equal(spawned, 0);
});

// 上游 500（模型侧错误）才升工具循环；503 / 限流 / 超时属代理级失败，同一代理的工具循环必然同样失败，运行时直接跳到卡片（bddf3b37d）。
test('每日简报：接口 500 → 升工具循环，模型调 welink_inbox 后给 JSON，交 finishBrief', { skip }, async () => {
  const bodies = upstream([httpErr(500), toolCall('welink_inbox', { hours: 36 }), text('```json\n{"awaiting":[]}\n```')]);
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const done = [], queried = [];
  const a = Object.create(CompanyAssistant.prototype);
  let resolve; const finished = new Promise(r => { resolve = r; });
  Object.assign(a, { deps: { dataDir: 'X', featureRuntime: rt }, memory: { active: () => [] },
    query: { inbox: async args => { queried.push(args); return { items: [], coverage: 'complete' }; }, message: async () => ({}), meetings: async () => ({}) },
    finishBrief: (job, txt, err) => { done.push({ job, txt, err }); resolve(); }, enqueueBriefAgent: () => { throw new Error('不该交回会话'); } });
  const snap = { at: Date.now(), login: { ok: true }, conversations: [], messages: {}, mails: [], meetings: [], calendar: [], errors: [] };
  assert.equal(a.briefByRuntime({ day: '2026-12-05', now: Date.now(), snap, settings: {}, commitments: [] }), true);
  await finished;
  assert.equal(queried.length, 1); assert.equal(done[0].err, null); assert.match(done[0].txt, /awaiting/);
  assert.match(done[0].job.notice, /已改用/);
  assert.ok(bodies[1].tools.some(x => x.function?.name === 'welink_inbox'));
});

test('数字分身挂资料：模型调了只读以外的工具 → 判越权，交分身会话重跑', { skip }, async t => {
  upstream([toolCall('send_message', { text: 'hi' })]);
  const { FleetService } = require('../core/avatar/fleet');
  const root = tmp(t), work = path.join(root, 'w'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'rules.md'), '# 分身规则\n- memory.md：历史问答，共 1 条。', 'utf8');
  const f = Object.create(FleetService.prototype);
  Object.assign(f, { d: { dataDir: root, featureRuntime: rt }, now: () => 1, jobs: new Map(), work: () => work, material: () => ({ items: [{ id: 'i1' }] }), stage() {} });
  const raw = await f.draftByRuntime('me', { id: 'a', name: 'x', sources: [{ path: root, type: 'dir', name: 'r' }] }, [{ id: 'i1' }], work);
  assert.equal(raw, null); assert.match(f.runtimeNotice, /已改用分身会话/);
});

test('会中问一下：真实运行时流式作答，不起进程', { skip }, async t => {
  upstream([text('结论：下周复核 [事件 1]')]);
  const { createAskAsideService } = require('../main/ask-aside/service');
  const dataDir = tmp(t); fs.mkdirSync(path.join(dataDir, 'personal'));
  let runs = 0;
  const svc = createAskAsideService({ sessionManager: { getSession: () => null }, getHubDataDir: () => dataDir, featureRuntime: rt,
    resolveConfig: () => ({ command: 'x', configDir: path.join(dataDir, 'personal') }), resolveMode: () => ({ input: 'stdin' }), run: async () => { runs++; return { answer: 'x' }; } });
  const M = '11111111-1111-4111-8111-111111111111', Q = '22222222-2222-4222-8222-222222222222';
  const r = svc.askMeeting({ sessionId: 's1', meetingId: M, questionId: Q, question: '结论？', context: '最近转写：[事件 1] 下周复核。', preferInterface: true });
  await svc.drain();
  const item = svc.meetingResult({ sessionId: 's1', meetingId: M, id: r.id });
  assert.equal(item.status, 'done', item.error); assert.match(item.a, /下周复核/); assert.equal(runs, 0);
});
