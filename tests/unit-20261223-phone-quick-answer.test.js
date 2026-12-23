'use strict';
// #2994 手机助理慢：「你是谁」这类不查资料的问题也要新开 CLI 会话（黄区实测会话一问 96 秒、输入 26825 token）。
// 现在先无工具直答一次；要查的、答不了的照旧走会话。模型是假的，数据为合成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { HubTools } = require('../core/company-assistant/hub-tools');
const TL = require('../core/company-assistant/toolloop-job');

const T0 = Date.parse('2026-12-23T10:00:00+08:00');
function fixture(t, { answer, mode = 'toolloop', manual = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-quick-'));
  const sessions = new Map(), prompts = [], calls = [], clock = { now: T0 };
  const a = new CompanyAssistant({
    dataDir: root, now: () => clock.now, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null, closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (id, text) => { prompts.push(text); return { ok: true }; }, readFinals: () => [], isAgentTurnActive: () => false,
    featureRuntime: {
      MODE_LABELS: { pty: '终端' }, resolveRuntime: feature => ({ feature, mode, chain: ['pty'], manual, source: 'company', model: '' }),
      runToolLoop: async () => assert.fail('手机默认不走工具循环'),
      runInterface: async o => { calls.push(o); return answer(o); },
    },
  });
  t.after(() => { a.close(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.tools = new HubTools(a, { getAllSessions: () => [], isAgentTurnActive: () => false, sendPrompt: async () => ({ ok: true }), getSession: () => null });
  const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise(r => setImmediate(r)); };
  const ask = async q => { const c = a.ask(q, { via: 'phone' }); await settle(); return a.chat().find(x => x.id === c.id); };
  return { a, sessions, prompts, calls, clock, settle, ask };
}
const say = (text, extra = {}) => async () => ({ ok: true, text, usage: { prompt_tokens: 600, completion_tokens: 30 }, finish: 'stop', ...extra });

test('手机问「你是谁」：不开会话直接答完，提示很短', async t => {
  const f = fixture(t, { answer: say('我是你的 AI Hub 助理。') });
  const c = await f.ask('你是谁');
  assert.equal(c.state, 'done'); assert.equal(c.a, '我是你的 AI Hub 助理。');
  assert.equal(f.sessions.size, 0); assert.equal(f.prompts.length, 0);
  assert.equal(c.toolLoop.usage.input, 600);
  const size = f.calls[0].system.length + f.calls[0].messages[0].content.length;
  assert.ok(size < 3000, `提示 ${size} 字，3000 字以内按最多一字一 token 算也不到 5 千`);
  assert.equal(f.calls[0].tools, undefined);
  const next = await f.ask('谢谢');
  assert.equal(next.state, 'done', '答完后队列能接着派下一问');
});

test('要查、要做事的问题：不试直答，照旧开会话', async t => {
  const f = fixture(t, { answer: async () => assert.fail('不该直答') });
  for (const q of ['下一场会几点', '这周四前要交什么', '谁在等我回', '周工回我了吗', '停掉 3 号会话', '那第二个呢', '写到文件 a.md 里', '未读有多少', '下午有空吗', '十分钟后叫我喝水', '就这么发吧', '好的', '发吧', '老王的意见是什么', '帮我润色一下再发吧', '我下午的行程是什么', '我的排期是什么']) assert.equal(TL.quickEligible(q), false, q);
  for (const q of ['你是谁', '你是谁？', '你好', '谢谢', '你能做什么', 'MIMO 是什么', '什么是波束赋形', 'TDD 和 FDD 有什么区别', '把 good morning 翻译成中文', '3+5等于几', '帮我润色一下：方案整体可行', '什么是开发板']) assert.equal(TL.quickEligible(q), true, q);
  await f.ask('这周四前要交什么');
  assert.equal(f.sessions.size, 1); assert.equal(f.prompts.length, 1);
});

for (const [name, answer] of [
  ['模型说要查', say('[[需要查]]')], ['空回答', say('')], ['被截断', say('讲到一半', { finish: 'length' })],
  ['自称没法查', say('我无法访问你的数据')], ['说看不到', say('我看不到你的日程')], ['假称办好了', say('已为你设好闹钟')], ['假称发了', say('已经发了')], ['假称发送成功', say('已成功发送')], ['假称发好了', say('帮你发好了')],
  ['断流没有结束标记', say('第一步是', { finish: null })], ['被过滤', say('第一步是', { finish: 'content_filter' })], ['接口报错', async () => ({ ok: false, failure: { kind: 'upstream' } })], ['接口抛错', async () => { throw new Error('x'); }],
]) test(`${name}：接着走会话，这一问只发一次`, async t => {
  const f = fixture(t, { answer });
  const c = await f.ask('MIMO 是什么');
  assert.equal(f.calls.length, 1); assert.equal(f.sessions.size, 1); assert.equal(f.prompts.length, 1);
  assert.equal(c.state, 'running');
  const job = f.a.lanes.chat.job;
  if (name === '模型说要查') assert.equal(job.quickUsage.input, 600, '白问的一次也要记用量');
  assert.ok(job.sentAt); assert.notEqual(job.runtime, 'toolloop', '收答器要能收会话的回答');
});

test('接口不通后 10 分钟内不再试直答，过后恢复', async t => {
  let ok = false;
  const f = fixture(t, { answer: async o => (ok ? say('好的')(o) : { ok: false, failure: { kind: 'timeout' } }) });
  const first = await f.ask('你好'); await f.a.stopChat(first.id); await f.settle();
  ok = true;
  const second = await f.ask('你是谁'); assert.equal(f.calls.length, 1); await f.a.stopChat(second.id); await f.settle();
  f.clock.now += TL.QUICK_PAUSE_MS + 1000;
  assert.equal((await f.ask('你能做什么')).state, 'done'); assert.equal(f.calls.length, 2);
});

test('直答途中点停止：取消请求、不开会话、下一问照常', async t => {
  let n = 0;
  const f = fixture(t, { answer: o => (n++ ? say('在')(o) : new Promise(r => o.signal.addEventListener('abort', () => r({ ok: false, failure: { kind: 'aborted' } })))) });
  const c = await f.ask('你是谁');
  await f.a.stopChat(c.id); await f.settle();
  assert.equal(f.a.chat().find(x => x.id === c.id).stopped, true); assert.equal(f.sessions.size, 0);
  assert.equal((await f.ask('你好')).state, 'done');
});

test('用户把方式改成卡片或终端：不试直答', async t => {
  const f = fixture(t, { mode: 'pty', manual: true, answer: async () => assert.fail('不该直答') });
  await f.ask('你是谁'); assert.equal(f.sessions.size, 1); assert.equal(f.calls.length, 0);
});

// 绿区真实模型：「你是谁」「你能做什么」20 次里 11 次因为回答里有「没有工具」被拦、又转去开会话，那句话就是从提示里照抄的。
test('直答提示里没有会被自己拦下的话：模型照着介绍自己不会白等一趟', () => {
  for (const line of TL.QUICK_RULES.replaceAll(TL.NEED_LOOKUP, '约定标记').split('\n')) assert.equal(TL.quickAnswer({ ok: true, finish: 'stop', text: line }), line);
  assert.equal(TL.quickAnswer({ ok: true, finish: 'stop', text: '我没有工具，查不了' }), '', '真说没工具的照旧不算答完');
});
