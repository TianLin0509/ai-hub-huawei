'use strict';
// 工具循环提前收尾时追问一次：做页一问要交多版、模型只交了一部分或最后一步空回答时，接着追问补缺的版本；
// 追问后仍缺的版本写明没生成，已交的照常交付，不把整问判失败。全部为合成数据，不调真实模型、不跑出页引擎。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { HubTools } = require('../core/company-assistant/hub-tools');

const NOW = Date.parse('2026-11-05T15:20:00+08:00');
const DAY = '2026-11-05';
const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise(r => setImmediate(r)); };

function assistant(t, runToolLoop) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-fu-'));
  const sessions = new Map();
  const rt = { MODE_LABELS: { pty: '终端' }, resolveRuntime: f => ({ feature: f, mode: 'toolloop', chain: ['pty'], manual: false, source: 'company', model: '' }),
    noteFallback: () => {}, noteDowngrade: () => {}, runToolLoop };
  const a = new CompanyAssistant({ dataDir: root, now: () => NOW, noTimer: true, noTools: true, noPrewarm: true, logToolTiming: false, bus: { latest: () => [], publish: () => true },
    welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }), createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null, closeSession: async () => {}, sendPrompt: async () => ({ ok: true }), readFinals: () => [], isAgentTurnActive: () => false, featureRuntime: rt });
  t.after(() => { a.close(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: {}, errors: [] });
  a.tools = new HubTools(a, {});
  // 不跑真实出页引擎：提交直接得到一个文件路径、没有自查提醒。
  a.ppt.make.render = () => ({ path: path.join(root, 'page.pptx'), report: { warnings: [] } });
  return { a, sessions };
}
const submit = (o, jobId) => o.tools.find(x => x.name === 'ppt_make').run({ jobId, spec: { title: '吞吐增益 7.6%' } }, {});

test('做页两版只交了一版、最后一步空回答：接着追问一次，只补没交的那版，两版都交付', async t => {
  const calls = [];
  let ids = [];
  const { a, sessions } = assistant(t, async o => {
    calls.push(o);
    if (calls.length === 1) {
      await submit(o, ids[0]);
      return { ok: true, text: '', steps: [{}, {}, {}], actions: [], messages: [{ role: 'system', content: 's' }, ...o.messages, { role: 'assistant', content: '' }] };
    }
    await submit(o, ids[1]);
    return { ok: true, text: '方案 A 讲增益阶梯，方案 B 讲问题到方案，推荐 A。', steps: [{}, {}], actions: [] };
  });
  const r = a.ppt.make.startAuto({ brief: '吞吐增益 7.6%', count: 2 }); ids = r.jobs.map(j => j.id);
  for (let i = 0; i < 100 && calls.length < 2; i++) await settle();
  await settle();
  assert.equal(calls.length, 2, '追问了一次');
  const last = calls[1].messages.at(-1);
  assert.equal(last.role, 'user');
  assert.match(last.content, new RegExp(ids[1]));
  assert.doesNotMatch(last.content, new RegExp(ids[0]), '已交的版本不再要求重交');
  assert.ok(!calls[1].messages.some(m => m.role === 'system'), '系统提示照常单独传，不重复进对话');
  assert.ok(!calls[1].messages.some(m => m.role === 'assistant' && !m.content && !m.tool_calls), '空回答那一步不带进追问');
  assert.ok(calls[1].maxSteps >= 4);
  for (const id of ids) assert.equal(a.ppt.make.status(id).state, 'done');
  const chat = a.chat().find(c => c.id === r.jobs[0].chatId);
  assert.equal(chat.state, 'done');
  assert.match(chat.a, /推荐 A/);
  assert.equal(chat.toolLoop.steps, 5, '两段的步数合在一起记');
  assert.equal(sessions.size, 0, '没有降级去开 CodeAgent 会话');
});

test('追问后第二版仍没交：已交的那版照常交付，整问不判失败，写明哪一版没生成', async t => {
  const calls = [];
  let ids = [];
  const { a } = assistant(t, async o => {
    calls.push(o);
    if (calls.length === 1) await submit(o, ids[0]);
    return { ok: true, text: '', steps: [{}], actions: [], messages: [...o.messages, { role: 'assistant', content: '' }] };
  });
  const r = a.ppt.make.startAuto({ brief: '吞吐增益 7.6%', count: 2 }); ids = r.jobs.map(j => j.id);
  for (let i = 0; i < 100 && a.chat().find(c => c.id === r.jobs[0].chatId)?.state !== 'done'; i++) await settle();
  assert.equal(calls.length, 2, '只追问一次');
  const chat = a.chat().find(c => c.id === r.jobs[0].chatId);
  assert.equal(chat.state, 'done');
  assert.match(chat.a, /已生成 方案 A/);
  assert.match(chat.a, /方案 B 这次没有生成出来/);
  assert.equal(a.ppt.make.status(ids[0]).state, 'done');
  const b = a.ppt.make.status(ids[1]);
  assert.equal(b.state, 'error');
  assert.match(b.error, /没有提交页面内容/);
});

test('做页交了一版后模型把调用写进正文（protocol）：从原提问重来一次补另一版，不重复交已交的', async t => {
  const calls = [];
  let ids = [];
  const { a } = assistant(t, async o => {
    calls.push(o);
    if (calls.length === 1) { await submit(o, ids[0]); return { ok: false, failure: { kind: 'protocol', fallback: true, message: '模型把工具调用写在了正文里' }, steps: [{}, {}], actions: [] }; }
    await submit(o, ids[1]);
    return { ok: true, text: '两版都交了。', steps: [{}], actions: [] };
  });
  const r = a.ppt.make.startAuto({ brief: '吞吐增益 7.6%', count: 2 }); ids = r.jobs.map(j => j.id);
  for (let i = 0; i < 100 && a.chat().find(c => c.id === r.jobs[0].chatId)?.state !== 'done'; i++) await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].messages.length, 2, '原提问 + 补交要求');
  assert.equal(calls[1].messages[0].content, calls[0].messages[0].content);
  for (const id of ids) assert.equal(a.ppt.make.status(id).state, 'done');
});

test('电脑助理最后一步空回答：带着已拿到的工具结果追问一次，拿到回答就交付；代理连不上不追问', async t => {
  const calls = [];
  const { a } = assistant(t, async o => {
    calls.push(o);
    if (calls.length === 1) return { ok: true, text: '', steps: [{}], actions: [], messages: [...o.messages, { role: 'assistant', content: '' }] };
    return { ok: true, text: '今天没有新的待办。', steps: [{}], actions: [] };
  });
  const item = a.ask('今天有什么待办');
  for (let i = 0; i < 100 && a.chat().find(c => c.id === item.id)?.state !== 'done'; i++) await settle();
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages.at(-1).content, /直接用中文给出回答/);
  assert.equal(a.chat().find(c => c.id === item.id).a, '今天没有新的待办。');

  const calls2 = [];
  const { a: b } = assistant(t, async o => { calls2.push(o); return { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' }, steps: [], actions: [] }; });
  b.ask('今天有什么待办'); await settle(); await settle();
  assert.equal(calls2.length, 1, '代理类失败不追问，照常降级');
});
