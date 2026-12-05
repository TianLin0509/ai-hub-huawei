'use strict';
// 工具循环确认闸门的三处补充（助理接入时需要）：提问里已内联外部内容时一开始就算「已读外部」；
// sideEffect 可按参数判定（提醒的 list 不算动作）；等用户确认的时间不占整轮时限。
const test = require('node:test');
const assert = require('node:assert/strict');
const rt = require('../core/feature-runtime');
const scheduler = require('../core/feature-runtime/scheduler');

const enc = new TextEncoder();
function sse(frames) {
  const stream = new ReadableStream({ async start(ctrl) {
    for (const f of frames) { ctrl.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`)); await new Promise(r => setImmediate(r)); }
    ctrl.enqueue(enc.encode('data: [DONE]\n\n')); ctrl.close();
  } });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const text = s => sse([{ choices: [{ delta: { content: s } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
const call = (name, args) => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c' + name, function: { name, arguments: JSON.stringify(args || {}) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
function setup(responses) {
  const queue = [...responses];
  scheduler.reset(); scheduler.configure({ slots: 4, reserveForCaption: 1, batchMax: 1 });
  rt.configure({ fetchImpl: async () => { const n = queue.shift(); if (!n) throw new Error('no more'); return n; },
    route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || 'm' }), ensureProxy: async () => {}, dataDir: 'X',
    detect: () => ({ company: true, gateway: false }), routes: () => ({ featurePreference: () => null, featureMode: () => '', setFeatureMode: () => {} }) });
}
const remind = (log) => ({ name: 'pet_remind', description: '提醒', parameters: { type: 'object', properties: { op: { type: 'string' } } },
  sideEffect: args => (args.op === 'add' ? 'action' : 'none'), run: async args => { log.push(args.op); return { ok: true }; } });

test('tainted：提问已内联外部内容，第一个动作也要确认', async () => {
  setup([call('pet_remind', { op: 'add' }), text('没设')]);
  const log = [], asked = [];
  const r = await rt.runToolLoop({ feature: 'desk', messages: [{ role: 'user', content: 'x' }], tools: [remind(log)], tainted: true,
    confirmAction: async c => { asked.push(c.name); return false; } });
  assert.equal(r.ok, true);
  assert.deepEqual(asked, ['pet_remind']);
  assert.deepEqual(log, [], '没确认就不执行');
});

test('sideEffect 按参数判定：list 不算动作、不弹确认；add 才算', async () => {
  setup([call('pet_remind', { op: 'list' }), call('pet_remind', { op: 'add' }), text('好了')]);
  const log = [], asked = [];
  const r = await rt.runToolLoop({ feature: 'desk', messages: [{ role: 'user', content: 'x' }], tools: [remind(log)], tainted: true,
    confirmAction: async c => { asked.push(c.args.op); return true; } });
  assert.equal(r.ok, true);
  assert.deepEqual(asked, ['add']);
  assert.deepEqual(log, ['list', 'add']);
  assert.equal(r.actions.length, 1);
});

test('等用户确认的时间不占整轮时限', async () => {
  setup([call('pet_remind', { op: 'add' }), text('设好了')]);
  const log = [];
  const r = await rt.runToolLoop({ feature: 'desk', messages: [{ role: 'user', content: 'x' }], tools: [remind(log)], tainted: true, timeoutMs: 300,
    confirmAction: () => new Promise(res => setTimeout(() => res(true), 400)) });
  assert.equal(r.ok, true, JSON.stringify(r.failure || {}));
  assert.equal(r.text, '设好了');
});
