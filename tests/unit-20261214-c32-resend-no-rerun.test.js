'use strict';
// 335 交叉复审 P1（2026-12-14）：工具循环已经决定改走会话（模型调 need_write_session 转交写文件，或失败后降级）之后，
// 会话没起来 / 问题没送进去触发 resendOrFail 换新会话重发时，同一问不能再从头跑一遍工具循环——
// 白耗一轮模型、可能多做一次动作，而且第二轮残留的「要写文件」标记会抢在 C32「读过外部内容且动作被拒不降级」门禁前面放行。
// 模型一侧用假的模型接口，工具循环与助理服务都是真的。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { HubTools } = require('../core/company-assistant/hub-tools');
const toolLoop = require('../core/feature-runtime/tool-loop');
const client = require('../core/feature-runtime/client');

const NOW = Date.parse('2026-11-05T15:20:00+08:00');
const DAY = '2026-11-05';
const snapshot = () => ({ at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [],
  scope: { fetched: 0, known: 0 }, meetingCoverage: { status: 'complete' }, calendarCoverage: { status: 'complete' }, mailCoverage: { status: 'complete' }, errors: [] });

function fixture(t, { script } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c32-resend-'));
  const sessions = new Map(), prompts = [], calls = [], created = [];
  const deps = {
    dataDir: root, now: () => NOW, noTimer: true, noTools: true, noPrewarm: true, logToolTiming: false,
    bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (kind, opts) => { created.push(opts.id); sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (id, text) => { prompts.push({ id, text }); return { ok: true }; },
    readFinals: () => [], isAgentTurnActive: () => false,
    featureRuntime: {
      MODE_LABELS: { pty: '终端', card: '卡片', toolloop: '接口 + 工具' },
      resolveRuntime: feature => ({ feature, mode: 'toolloop', chain: ['pty'], manual: false, source: 'company', model: '' }),
      runToolLoop: async opts => { calls.push(opts); return script(opts, calls.length); },
      noteDowngrade: () => {}, noteFallback: () => {},
    },
  };
  const a = new CompanyAssistant(deps);
  t.after(() => { a.close(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, snapshot());
  a.tools = new HubTools(a, { getAllSessions: () => [], isAgentTurnActive: () => false, sendPrompt: async () => ({ ok: true }), getSession: () => null });
  const settle = async () => { for (let i = 0; i < 80; i += 1) await new Promise(r => setImmediate(r)); };
  return { a, sessions, prompts, calls, created, settle };
}

function fakeModel(t, steps) {
  const origRoute = client.routeFor, origCall = client.call;
  let n = 0;
  client.routeFor = async () => ({ source: 'company', model: 'mock-model', url: 'http://mock' });
  client.call = async () => { const s = steps[Math.min(n, steps.length - 1)]; n += 1; return { ms: 1, usage: {}, ...s }; };
  t.after(() => { client.routeFor = origRoute; client.call = origCall; });
  return () => n;
}
const callTool = (id, name, args) => ({ id, function: { name, arguments: JSON.stringify(args || {}) } });
const toolStep = (...toolCalls) => ({ finish: 'tool_calls', content: '', toolCalls });

test('335 P1：转交写文件会话后会话没起来、换新会话重发：不再重跑工具循环，只换会话重发', async t => {
  const steps = fakeModel(t, [toolStep(callTool('tc1', 'need_write_session', { reason: '写 c30.txt' }))]);
  const f = fixture(t, { script: opts => toolLoop.runToolLoop(opts) });
  f.a.ask('帮我整理一下今天的事，顺便落个文件'); await f.settle();
  assert.equal(f.calls.length, 1, '前置：走过一次工具循环');
  assert.equal(f.prompts.length, 1, '前置：问题送进了 CodeAgent 会话');
  const lane = f.a.lanes.chat, job = lane.job;
  assert.ok(job && job.sessionId, '前置：这一问在等会话作答');
  f.a.resendOrFail(job, lane, 'chat'); await f.settle();
  assert.equal(f.calls.length, 1, '重发不再跑工具循环');
  assert.equal(steps(), 1, '没有再问一次模型');
  assert.equal(f.prompts.length, 2, '换了新会话重发');
  assert.notEqual(f.prompts[1].id, f.prompts[0].id);
});

test('335 P1：工具循环失败降级到会话后重发：同样不再重跑工具循环', async t => {
  fakeModel(t, [{ finish: 'stop', content: '', toolCalls: [] }]);
  const f = fixture(t, { script: async () => ({ ok: false, failure: { kind: 'upstream', fallback: true, message: '模型接口出错' }, steps: [{}], actions: [] }) });
  f.a.ask('37 乘 29 等于几？'); await f.settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.prompts.length, 1, '前置：降级后送进会话');
  const lane = f.a.lanes.chat;
  f.a.resendOrFail(lane.job, lane, 'chat'); await f.settle();
  assert.equal(f.calls.length, 1, '重发不再跑工具循环');
  assert.equal(f.prompts.length, 2);
});
