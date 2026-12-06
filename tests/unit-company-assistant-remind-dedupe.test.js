'use strict';
// 提醒复测（5.6.244 全新用户 3/6 次出问题）：中文数字、日期、星期等时间词都要认出；漏写 op 的提醒也按「设提醒」拦时间；
// 同一轮按「内容 + 时间」去重；已设过带时间的提醒后不再设不带时间的；失败的尝试不算已做动作。
// PPT 做页一版没交上就超时：不降级拉起卡片，给终态和「重试」。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TL = require('../core/company-assistant/toolloop-job');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { HubTools } = require('../core/company-assistant/hub-tools');

const NOW = Date.parse('2026-11-05T15:20:00+08:00');
const DAY = '2026-11-05';
const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise(r => setImmediate(r)); };
const remindTool = (question, calls) => TL.buildTools({ feature: 'desk', hubTools: { invoke: async r => { calls.push(r); return { ok: true }; } }, callerId: 'c', question, nowText: '2026-11-05 15:20（北京时间）' })
  .find(x => x.name === 'pet_remind');

test('时间词：中文数字钟点、时段、相对日、星期、日期、相对时长都认得；不带时间的不误判', () => {
  for (const q of ['明天上午九点提醒我开组会', '十点半叫我开会', '三点一刻提醒我', '明早提醒我交周报', '后天提醒我', '大后天下午提醒我',
    '周五提醒我交材料', '下周一提醒我', '晚上提醒我喝药', '12月8日提醒我', '8号提醒我续费', '两天后提醒我', '10分钟后提醒我', '稍后提醒我回王工', '月底提醒我报销']) {
    assert.equal(TL.hasTimeWords(q), true, q);
  }
  for (const q of ['提醒我一下现在去取快递', '记住李娜是群主', '帮我看看有哪些会话']) assert.equal(TL.hasTimeWords(q), false, q);
});

test('漏写 op 的提醒也按「设提醒」看：原话有时间、at 为空就不执行、不算动作', async () => {
  const calls = [];
  const remind = remindTool('明天上午九点提醒我开组会', calls);
  assert.equal(remind.sideEffect({ title: '开组会' }), 'none');
  const r = await remind.run({ title: '开组会' }, {});
  assert.equal(r.notExecuted, true);
  assert.equal(calls.length, 0, '没有马上提醒');
  assert.equal(remind.sideEffect({ op: 'list' }), 'none');
  assert.equal(remind.sideEffect({ op: 'cancel', id: 'x' }), 'action');
});

test('漏写 op 但带了时间：按 add 执行，一次设上', async () => {
  const calls = [];
  const remind = remindTool('明天上午九点提醒我开组会', calls);
  const r = await remind.run({ title: '开组会', at: '2026-11-06T09:00:00' }, {});
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arguments.op, 'add');
  assert.equal(remind.sideEffect({ title: '开组会', at: '2026-11-06T10:00:00' }), 'action');
});

test('时间写在别的字段名里（time、remind_at，或任何像日期时间的值）也认作 at，不被时间拦截挡住', async () => {
  for (const args of [{ title: '开组会', time: '2026-11-06T09:00:00' }, { op: 'add', title: '开组会', remind_at: '2026-11-06 09:00' }, { title: '开组会', 时间: '2026-11-06T09:00:00+08:00' }]) {
    const calls = [];
    const remind = remindTool('明天上午九点提醒我开组会', calls);
    assert.equal(remind.sideEffect(args), 'action', JSON.stringify(args));
    const r = await remind.run(args, {});
    assert.equal(r.notExecuted, undefined, JSON.stringify(args));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments.op, 'add');
    assert.match(calls[0].arguments.at, /^2026-11-06[T ]09:00/);
  }
});

test('同一轮按「内容 + 时间」去重：detail 不同、时区写法不同、标题只差空白标点都算同一条，只设一次', async () => {
  const calls = [];
  const remind = remindTool('明早9点提醒我交周报', calls);
  await remind.run({ op: 'add', title: '交周报', at: '2026-11-06T09:00:00' }, {});
  for (const again of [{ op: 'add', title: '交周报', at: '2026-11-06T09:00:00+08:00', detail: '来自助理' }, { op: 'add', title: '交周报！', at: '2026-11-06 09:00' }, { op: 'add', title: '交 周报。', at: '2026-11-06T01:00:00Z' }]) {
    assert.equal(remind.sideEffect(again), 'none', JSON.stringify(again));
    const r = await remind.run(again, {});
    assert.equal(r.duplicate, true);
  }
  assert.equal(calls.length, 1);
  // 不同时间或不同内容照常设。
  await remind.run({ op: 'add', title: '交周报', at: '2026-11-06T10:00:00' }, {});
  await remind.run({ op: 'add', title: '开组会', at: '2026-11-06T09:00:00' }, {});
  assert.equal(calls.length, 3);
  // 标题互相包含但不是同一件事（开会 / 交开会材料）：都设。
  await remind.run({ op: 'add', title: '开会', at: '2026-11-06T11:00:00' }, {});
  await remind.run({ op: 'add', title: '交开会材料', at: '2026-11-06T11:00:00' }, {});
  assert.equal(calls.length, 5);
});

test('本轮已设过带时间的提醒：再来不带时间的那条不执行（它会马上弹出）', async () => {
  const calls = [];
  const remind = remindTool('提醒我开组会', calls); // 原话没有时间词，时间拦截不生效，靠去重兜住
  await remind.run({ op: 'add', title: '开组会', at: '2026-11-06T09:00:00' }, {});
  assert.equal(remind.sideEffect({ op: 'add', title: '开组会' }), 'none');
  const r = await remind.run({ op: 'add', title: '开组会' }, {});
  assert.equal(r.duplicate, true);
  assert.equal(calls.length, 1);
});

function assistant(t, runToolLoop) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-dd-'));
  const sessions = new Map();
  const rt = { MODE_LABELS: { card: '卡片' }, resolveRuntime: f => ({ feature: f, mode: 'toolloop', chain: ['card'], manual: false, source: 'company', model: '' }),
    noteFallback: () => {}, noteDowngrade: () => {}, runToolLoop };
  const a = new CompanyAssistant({ dataDir: root, now: () => NOW, noTimer: true, noTools: true, noPrewarm: true, logToolTiming: false, bus: { latest: () => [], publish: () => true },
    welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }), createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null, closeSession: async () => {}, sendPrompt: async () => ({ ok: true }), readFinals: () => [], isAgentTurnActive: () => false, featureRuntime: rt });
  t.after(() => { a.close(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: {}, errors: [] });
  a.tools = new HubTools(a, {});
  return { a, sessions };
}

test('失败的提醒尝试不算已做动作：回答照常交，「已做」里只有真正设上的那条', async t => {
  const { a } = assistant(t, async () => ({ ok: true, text: '已设好明早 9 点提醒你开组会。', steps: [{ step: 0, ms: 2000 }, { step: 1, ms: 1500 }],
    actions: [{ name: 'pet_remind', args: { title: '开组会' }, ok: false }, { name: 'pet_remind', args: { op: 'add', title: '开组会', at: '2026-11-06T09:00:00' }, ok: true }] }));
  const item = a.ask('明天上午九点提醒我开组会');
  for (let i = 0; i < 100 && a.chat().find(c => c.id === item.id)?.state !== 'done'; i++) await settle();
  const c = a.chat().find(x => x.id === item.id);
  assert.deepEqual(c.toolLoop.actions, ['设提醒「开组会」，时间 2026-11-06T09:00:00']);
  assert.deepEqual(c.toolLoop.stepMs, [2000, 1500], '每步模型耗时记在这一问上');
});

test('PPT 做页一版都没交上就超时：不降级拉起卡片，两版给终态（重试），写明每步耗时', async t => {
  const { a, sessions } = assistant(t, async () => ({ ok: false, failure: { kind: 'timeout', fallback: true, message: '模型响应超时', detail: '整轮超过 300 秒' },
    steps: [{ step: 0, ms: 48000, usage: { completion_tokens: 900 } }, { step: 1, ms: 61000, usage: { completion_tokens: 1500 } }], actions: [] }));
  const r = a.ppt.make.startAuto({ brief: '吞吐增益 7.6%', count: 2 });
  for (let i = 0; i < 100 && a.chat().find(c => c.id === r.jobs[0].chatId)?.state !== 'error'; i++) await settle();
  const chat = a.chat().find(c => c.id === r.jobs[0].chatId);
  assert.equal(chat.state, 'error');
  assert.match(chat.error, /每步 48\/61 秒/);
  assert.match(chat.error, /重试/);
  assert.equal(sessions.size, 0, '没有拉起卡片会话');
  assert.equal(chat.runtimeNotice ?? null, null, '没有「已改用卡片」');
  for (const j of r.jobs) assert.equal(a.ppt.make.status(j.id).state, 'error');
  assert.deepEqual(chat.toolLoop.stepOut, [900, 1500]);
});

test('PPT 做页单步输出上限放到 8192（两版并行提交不被截断）；其他功能用默认', async t => {
  const seen = [];
  const { a } = assistant(t, async o => { seen.push(o); return { ok: true, text: '好了', steps: [], actions: [] }; });
  a.ppt.make.startAuto({ brief: '吞吐增益 7.6%', count: 2 }); await settle();
  a.ask('今天有什么会'); await settle(); await settle();
  assert.equal(seen.find(o => o.feature === 'pptMake').maxTokens, 8192);
  assert.equal(seen.find(o => o.feature === 'desk').maxTokens, undefined);
  assert.equal(seen.find(o => o.feature === 'pptMake').thinking, false, '做页关掉思考段');
  assert.equal('thinking' in seen.find(o => o.feature === 'desk'), false);
});
