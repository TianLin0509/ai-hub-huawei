'use strict';
// 提醒丢时间（实机诊断复现）：用户说「明早 9 点 / 下午 3 点 / 半小时后提醒我」，模型没把时间填进 pet_remind 的 at。
// 原话带时间而 at 为空：不执行、不弹确认卡；先回喂模型补一次，仍补不上就在页面给时间框让用户填，不默认马上提醒。全部为合成数据。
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
const CASES = [
  ['明早9点提醒我提交 BP 初稿', '2026-11-06T09:00:00'],
  ['下午3点提醒我去开信道评审会', '2026-11-06T15:00:00'], // 现在 15:20，今天下午 3 点已过；这里只看补齐了 at
  ['半小时后提醒我喝水', '2026-11-05T15:50:00'],
];

test('原话里的时间词能认出来；不带时间的提醒不拦（可以马上提醒）', () => {
  for (const [q] of CASES) assert.equal(TL.hasTimeWords(q), true, q);
  for (const q of ['周五上午十点提醒我', '10:30 提醒我交周报', '待会提醒我回王工']) assert.equal(TL.hasTimeWords(q), true, q);
  assert.equal(TL.hasTimeWords('提醒我一下现在去取快递'), false);
});

for (const [q, at] of CASES) {
  test(`「${q}」：第一次漏了 at 不执行、不算动作、回喂补齐；补上后正常执行`, async () => {
    const calls = [];
    const tools = TL.buildTools({ feature: 'desk', hubTools: { invoke: async r => { calls.push(r); return { ok: true }; } }, callerId: 'c', question: q, nowText: '2026-11-05 15:20（北京时间）' });
    const remind = tools.find(x => x.name === 'pet_remind');
    assert.match(remind.description, /现在是 2026-11-05 15:20/);
    const empty = { op: 'add', title: '提醒' };
    assert.equal(remind.sideEffect(empty), 'none', '不弹确认卡、不占动作名额');
    const r1 = await remind.run(empty, {});
    assert.equal(r1.notExecuted, true);
    assert.match(r1.error, /填进 at/);
    assert.equal(calls.length, 0, '没有马上提醒');
    const full = { op: 'add', title: '提醒', at };
    assert.equal(remind.sideEffect(full), 'action');
    await remind.run(full, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments.at, at);
  });
}

function assistant(t, script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remind-time-'));
  const sessions = new Map(), reminders = [];
  const a = new CompanyAssistant({ dataDir: root, now: () => NOW, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true },
    welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }), createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null, closeSession: async () => {}, sendPrompt: async () => ({ ok: true }), readFinals: () => [], isAgentTurnActive: () => false,
    featureRuntime: { resolveRuntime: f => ({ feature: f, mode: 'toolloop', chain: [], manual: true, source: 'company', model: '' }), runToolLoop: script } });
  t.after(() => { a.close(); a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: {}, errors: [] });
  a.tools = new HubTools(a, {});
  a.petReminders.execute = args => { reminders.push(args); return { ok: true, id: 'r1' }; };
  return { a, reminders };
}

test('两次都没填时间：不设提醒、不出确认卡；回答下面给时间框，用户填好将来时间才设', async t => {
  const { a, reminders } = assistant(t, async o => {
    const remind = o.tools.find(x => x.name === 'pet_remind');
    await remind.run({ op: 'add', title: '提交 BP 初稿' }, {});
    await remind.run({ op: 'add', title: '提交 BP 初稿' }, {});
    return { ok: true, text: '没听清提醒时间，请在卡片上改一下', steps: [{}, {}], actions: [] };
  });
  const item = a.ask('下个月提醒我提交 BP 初稿'); await settle();
  const c = a.chat().find(x => x.id === item.id);
  assert.equal(c.state, 'done');
  assert.equal(c.pendingAction ?? null, null, '没有「执行后会马上提醒」的确认卡');
  assert.deepEqual(c.pendingReminder, { title: '提交 BP 初稿', detail: '' });
  assert.equal(reminders.length, 0, '没有马上提醒');
  assert.throws(() => a.remindWithTime({ chatId: item.id, at: '2026-11-05T09:00' }), /已经过了/);
  assert.throws(() => a.remindWithTime({ chatId: item.id, at: '' }), /选一个提醒时间/);
  a.remindWithTime({ chatId: item.id, at: '2026-11-06T09:00' });
  assert.deepEqual(reminders[0], { op: 'add', title: '提交 BP 初稿', at: '2026-11-06T09:00:00' });
  const done = a.chat().find(x => x.id === item.id);
  assert.equal(done.pendingReminder, null);
  assert.equal(done.reminderSet.at, '2026-11-06T09:00:00');
});

test('页面：没听清时间的卡片有时间框、「设提醒」「不设了」；设好后写一行已设', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  const a = src.indexOf('  function chatList() {'), b = src.indexOf('  // 进行中的已用秒数', a);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ctx = { data: { chat: [] }, esc, noEngine: () => false, needsSetupHtml: () => '', backstage: require('../renderer/backstage-jump'), visibleChat: l => l, labelFor: () => () => '',
    dayOf: () => '', USER_AVATAR_SRC: '', ASSISTANT_AVATAR_SRC: '', secondsText: () => '', waitPhase: require('../renderer/wait-progress').assistantChatPhase, window: {},
    when: () => '', body: t => esc(t), tagSources: h => h, answerCoverage: c => ({ body: c.a, coverage: null }), coverageLine: () => '', openCoverage: new Set() };
  vm.createContext(ctx); vm.runInContext(src.slice(a, b), ctx);
  ctx.data.chat = [{ id: 'q1', q: 'x', state: 'done', a: '没听清', pendingReminder: { title: '交 <BP>' } }];
  const html = ctx.chatList();
  assert.match(html, /没听清提醒时间，请改一下：「交 &lt;BP&gt;」/);
  assert.match(html, /type="datetime-local"[^>]*data-remind-at="q1"/);
  assert.match(html, /data-ca="remind-at:q1">设提醒</);
  assert.match(html, /data-ca="remind-skip:q1">不设了</);
  ctx.data.chat = [{ id: 'q1', q: 'x', state: 'done', a: '好', reminderSet: { title: '交 BP', at: '2026-11-06T09:00:00' } }];
  assert.match(ctx.chatList(), /已设提醒「交 BP」：2026-11-06 09:00/);
});
