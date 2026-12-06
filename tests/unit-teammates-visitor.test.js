'use strict';
// 团队 tab v2 来访会话执行器：新建用分身配置与专用用途、后台打开；复用已有会话；对方会话忙时等空闲再送；取这一轮的最终回复；关闭与超时给明确失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createVisitorRunner } = require('../main/teammates-visitor');

function harness({ busyTurns = 0 } = {}) {
  const live = new Map(), created = [], sent = [], placed = [];
  let finals = [], turn = 0, busyLeft = busyTurns;
  const runner = createVisitorRunner({
    createSession: async (kind, opts) => { created.push({ kind, opts }); const s = { id: 'v-' + created.length, info: { visitorAccess: opts.visitorAccess } }; live.set(s.id, s); return s; },
    sendPrompt: async (id, text) => { sent.push({ id, text }); turn = 2; return { ok: true }; },
    getSession: id => live.get(id) || null,
    resumeSession: async () => null,
    isAgentTurnActive: () => { if (busyLeft > 0) { busyLeft -= 1; return true; } if (turn > 0) { turn -= 1; if (turn === 0) finals = [...finals, { id: 'f' + (finals.length + 1), text: '答：' + sent.at(-1).text.slice(-4) }]; return true; } return false; },
    lastFinal: () => finals.at(-1) || null,
    onCreated: id => placed.push(id),
    pollMs: 1, sleep: () => new Promise(r => setImmediate(r)),
  });
  return { runner, live, created, sent, placed };
}

test('新建：按分身配置、专用用途、后台打开，放进「团队」目录，取到这一轮回复', async () => {
  const h = harness();
  const ids = [];
  const r = await h.runner.run({ sessionId: '', avatar: { kind: 'codeagent', cwd: 'D:/x', opts: { model: 'm1' }, access: 'full' }, title: '队友 → 默认分身', prompt: '问题abcd', onSession: id => ids.push(id) });
  assert.equal(r.sessionId, 'v-1');
  assert.equal(r.text, '答：abcd');
  assert.equal(h.created[0].opts.purpose, 'teammate-visitor');
  assert.equal(h.created[0].opts.openInBackground, true);
  assert.equal(h.created[0].opts.cwd, 'D:/x');
  assert.equal(h.created[0].opts.model, 'm1');
  assert.equal(h.created[0].opts.visitorAccess, 'full');
  assert.deepEqual(h.placed, ['v-1']);
  assert.deepEqual(ids, ['v-1']);
  const r2 = await h.runner.run({ sessionId: 'v-1', avatar: { kind: 'codeagent', access: 'full' }, title: 't', prompt: '第二问wxyz' });
  assert.equal(h.created.length, 1, '复用已有会话');
  assert.equal(r2.text, '答：wxyz');
});

test('会话正忙时等它空闲再送，不打断', async () => {
  const h = harness({ busyTurns: 5 });
  h.live.set('v-9', { id: 'v-9', info: { visitorAccess: 'full' } });
  const r = await h.runner.run({ sessionId: 'v-9', avatar: { access: 'full' }, title: 't', prompt: 'q1234' });
  assert.equal(r.text, '答：1234');
});

test('来访会话被关闭：给明确失败', async () => {
  const h = harness();
  const runner = createVisitorRunner({
    createSession: async () => ({ id: 'v-1' }), sendPrompt: async () => ({ ok: true }), getSession: (() => { let n = 0; return () => (n++ < 1 ? { id: 'v-1' } : null); })(),
    isAgentTurnActive: () => false, lastFinal: () => null, pollMs: 1, sleep: () => Promise.resolve(),
  });
  void h;
  await assert.rejects(runner.run({ sessionId: 'v-1', avatar: { access: 'full' }, title: 't', prompt: 'q' }), /被关闭/);
});

test('重启续答：停机前已答完直接取回复、不重复发；会话还开着只等新回复；被重启打断的会话恢复后重发一次', async () => {
  const sent = [];
  const live = new Map([['v-1', { id: 'v-1', info: { visitorAccess: 'full' } }]]);
  let finals = [{ id: 'f1', text: '旧' }, { id: 'f2', text: '停机前答完的' }];
  const mk = (over = {}) => createVisitorRunner({
    createSession: async () => ({ id: 'v-new' }), sendPrompt: async (id, text) => { sent.push({ id, text }); finals = [...finals, { id: 'f9', text: '重发后的回答' }]; return { ok: true }; },
    getSession: id => live.get(id) || null, resumeSession: async id => { live.set(id, { id, info: { visitorAccess: 'full' } }); }, isAgentTurnActive: () => false, getSessionMetadata: id => ({ id, visitorAccess: 'full' }),
    lastFinal: () => finals.at(-1) || null, pollMs: 1, sleep: () => Promise.resolve(),
    // 落盘记录里本问之后：已答完 / 被打断（什么都没有）
    answerAfter: () => (finals.some(f => f.id === 'f2') ? { state: 'answered', text: '停机前答完的' } : { state: 'pending' }), ...over,
  });
  const r1 = await mk().run({ sessionId: 'v-1', avatar: { access: 'full' }, title: 't', prompt: 'q', resume: { baseline: 'f1', needle: '消息编号 abcd1234' } });
  assert.equal(r1.text, '停机前答完的');
  assert.equal(sent.length, 0, '不重复发');
  live.delete('v-1'); finals = [{ id: 'f1', text: '旧' }];
  const r2 = await mk().run({ sessionId: 'v-1', avatar: { access: 'full' }, title: 't', prompt: 'q', resume: { baseline: 'f1', needle: '消息编号 abcd1234' } });
  assert.equal(sent.length, 1, '被重启打断：恢复后重发一次');
  assert.equal(r2.text, '重发后的回答');
});
