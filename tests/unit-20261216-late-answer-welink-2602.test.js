'use strict';
// #2602：WeLink 发起的一问判了没答上，后台稍后答完补回助理页时，按原回复路径补发回 WeLink（只发一次，标明是迟到的答复）。
// Hub 里问的照旧只补回页面。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { LATE_REPLY_HEAD } = require('../core/company-assistant/phone');

const NOW = Date.parse('2026-11-05T15:20:00+08:00');
const DAY = '2026-11-05';
const TIMEOUT = 12 * 60000 + 1000;

function fixture(t, { botOk = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-late-2602-'));
  const sessions = new Map(), prompts = [], finals = new Map(), sent = [];
  let clock = NOW;
  const deps = {
    dataDir: root, now: () => clock, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle', ccSessionId: 'cc-' + opts.id }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (id, text) => { prompts.push({ id, text }); return { ok: true }; },
    readFinals: meta => finals.get(meta.id) || [],
    isAgentTurnActive: () => false,
  };
  const a = new CompanyAssistant(deps);
  t.after(() => { a.closed = true; a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: { fetched: 0, known: 0 }, errors: [] });
  // 发送出口换成记录器：私聊助手走 sendBot，群里问的走 send。sendBot 返回 false 模拟发送失败。
  a.phone.settings = () => ({ enabled: true, transport: 'bot', groupId: 'G-1' }); // 私聊助理方式、手机对话开着
  a.bot.hasCred = () => true;
  a.phone.send = async (text, kind, group) => { sent.push({ via: 'send', text, kind, group }); return true; };
  a.phone.sendBot = async (text, kind, entry, opts) => { sent.push({ via: 'bot', text, kind, entry, opts }); return botOk; };
  const markOf = id => ([...prompts].reverse().find(p => p.id === id)?.text.match(/\[助理回执:[^\]]+\]/) || [''])[0];
  const answer = (id, text) => { const list = finals.get(id) || []; list.push({ id: 'f' + (list.length + 1), text }); finals.set(id, list); };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(r => setImmediate(r)); };
  // 模拟手机渠道收到一问：和 phone.js 里一样先 ask 再登记待回路径。
  const askPhone = (text, route) => {
    const item = a.ask(text, { via: 'phone' });
    a.phone.update(cur => ({ pending: { ...cur.pending, [item.id]: { at: clock, acked: false, ...route } } }));
    return item;
  };
  return { a, prompts, sent, answer, markOf, settle, askPhone, advance: ms => { clock += ms; } };
}

async function timeoutThenLate(f, item, text = '今天 2 场会。') {
  await f.settle();
  const p = f.prompts[0];
  f.advance(TIMEOUT);
  await f.a.collectJob('chat');
  assert.equal(f.a.chat().find(c => c.id === item.id).state, 'error');
  f.answer(p.id, `${text}\n${f.markOf(p.id)}`);
  await f.a.collectJob();
  await f.settle();
}

test('私聊助手问的：先回「没答上」，后台稍后答完按同一路径补发一次，带迟到标识，不重复发', async t => {
  const f = fixture(t);
  const entry = { tsid: 'chat-1' };
  const q = f.askPhone('今天有哪些会', { entry });
  await timeoutThenLate(f, q);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0].kind, 'error');
  assert.match(f.sent[0].text, /^这句没答上/);
  assert.equal(f.sent[1].via, 'bot');
  assert.deepEqual(f.sent[1].entry, entry, '补发走原来的私聊路径');
  assert.equal(f.sent[1].kind, 'answer');
  assert.equal(f.sent[1].text, LATE_REPLY_HEAD + '\n\n今天 2 场会。');
  assert.match(LATE_REPLY_HEAD, /迟到/);
  assert.match(LATE_REPLY_HEAD, /Late reply/);
  const item = f.a.chat().find(c => c.id === q.id);
  assert.equal(item.state, 'done');
  assert.ok(item.lateAnswer, '助理页照旧标「后台稍后答完，已补回」');
  // 再收几轮、再触发一次 done：不再补发
  f.advance(60000);
  await f.a.collectJob();
  f.a.patchChat(q.id, { state: 'done' });
  await f.settle();
  assert.equal(f.sent.length, 2);
  assert.equal(f.a.phone.lateRoutes.size, 0);
});

test('待回项是带引用的群路由（botGroup）时：迟到回答只回原群并引用原消息（真实受控群走独立队列、不登记迟到回答，这里只验路由）；回落期间群里问的回到原群', async t => {
  const f = fixture(t);
  const entry = { tsid: 'grp-1' };
  const q = f.askPhone('群里问一句', { botGroup: true, entry, quoteMessageId: 'm-9' });
  await timeoutThenLate(f, q, '群里的回答');
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1].opts, { noQueue: true, quoteMessageId: 'm-9' });
  assert.deepEqual(f.sent[1].entry, entry);
  assert.ok(f.sent[1].text.startsWith(LATE_REPLY_HEAD));

  const g = fixture(t);
  const q2 = g.askPhone('回落群里问', { group: 'G-1' });
  await timeoutThenLate(g, q2, '回落群的回答');
  assert.equal(g.sent.length, 2);
  assert.equal(g.sent[1].via, 'send');
  assert.equal(g.sent[1].group, 'G-1');
  assert.ok(g.sent[1].text.endsWith('回落群的回答'));
});

test('原有行为不变：Hub 里问的迟到回答只补回页面，不往 WeLink 发', async t => {
  const f = fixture(t);
  const q = f.a.ask('今天有哪些会');
  await timeoutThenLate(f, q);
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'done');
  assert.equal(f.sent.length, 0);
});

test('原有行为不变：手机问的按时答完，只发一次回答，不带迟到标识', async t => {
  const f = fixture(t);
  const q = f.askPhone('今天有哪些会', { entry: { tsid: 'chat-1' } });
  await f.settle();
  const p = f.prompts[0];
  f.answer(p.id, `今天没有会。\n${f.markOf(p.id)}`);
  await f.a.collectJob();
  await f.settle();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, '今天没有会。');
  assert.equal(f.a.phone.lateRoutes.size, 0);
});

test('超过 30 分钟才出的回答：页面不补，WeLink 也不补发', async t => {
  const f = fixture(t);
  const q = f.askPhone('很慢的一问', { entry: { tsid: 'chat-1' } });
  await f.settle();
  const p = f.prompts[0];
  f.advance(TIMEOUT);
  await f.a.collectJob('chat');
  f.advance(31 * 60000);
  await f.a.collectJob();
  f.answer(p.id, `终于答了\n${f.markOf(p.id)}`);
  await f.a.collectJob();
  await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'error');
  assert.equal(f.sent.length, 1, '只有当初那条「没答上」');
});

test('补发失败：按现有发送失败处理（sendBot 记失败），只尝试一次，不重试', async t => {
  const f = fixture(t, { botOk: false });
  const q = f.askPhone('今天有哪些会', { entry: { tsid: 'chat-1' } });
  await timeoutThenLate(f, q);
  assert.equal(f.sent.length, 2);
  for (let i = 0; i < 3; i += 1) { f.advance(60000); await f.a.collectJob(); }
  f.a.patchChat(q.id, { state: 'done' });
  await f.settle();
  assert.equal(f.sent.length, 2);
});

test('用户自己停下的手机提问：不登记迟到补发', async t => {
  const f = fixture(t);
  const q = f.askPhone('停掉的一问', { entry: { tsid: 'chat-1' } });
  await f.settle();
  const p = f.prompts[0];
  await f.a.stopChat(q.id);
  f.answer(p.id, `停了之后才出的回答\n${f.markOf(p.id)}`);
  f.advance(10000);
  await f.a.collectJob();
  await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'error');
  assert.equal(f.a.phone.lateRoutes.size, 0);
  assert.ok(f.sent.every(s => !s.text.startsWith(LATE_REPLY_HEAD)));
});

// ---- 审查第一轮 P1（#2602）----
// 普通专用群：发送出口不替换，只截住底层 welink 命令，看真正发到了哪个群。
function groupFixture(t) {
  const f = fixture(t);
  delete f.a.phone.send; delete f.a.phone.sendBot; // 用真实发送函数
  let phone = { enabled: true, transport: 'group', groupId: 'G-A' };
  f.a.phone.settings = () => ({ enabled: false, groupId: '', ...phone });
  const out = [];
  const welinkRun = f.a.welink.bind(f.a);
  f.a.welink = async (args, opts) => {
    if (args[0] === 'im' && args[1] === 'send-to-group') { out.push({ group: args[3], text: args[5] }); return { code: 0, stdout: '{}', stderr: '' }; }
    return welinkRun(args, opts);
  };
  // 普通专用群收问（同 poll 里的登记）：不带 entry / group。
  const askGroup = text => {
    const item = f.a.ask(text, { via: 'phone' });
    f.a.phone.update(cur => ({ pending: { ...cur.pending, [item.id]: { at: f.a.now(), acked: false, ...(f.a.phone.origin?.() || {}) } } }));
    return item;
  };
  return { ...f, out, askGroup, setPhone: patch => { phone = { ...phone, ...patch }; } };
}

test('审查 P1-1：普通专用群问的，等待期间改绑到别的群：迟到答复不发到新群，记一行日志', async t => {
  const f = groupFixture(t);
  const q = f.askGroup('今天有哪些会');
  await f.settle();
  const p = f.prompts[0];
  f.advance(TIMEOUT);
  await f.a.collectJob('chat');
  await f.settle();
  assert.equal(f.out.length, 1);
  assert.equal(f.out[0].group, 'G-A');
  f.setPhone({ groupId: 'G-B' });
  f.answer(p.id, `今天 2 场会。\n${f.markOf(p.id)}`);
  await f.a.collectJob();
  await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'done', '助理页照样补回');
  assert.equal(f.out.length, 1, '不往新群发');
  assert.ok(f.a.phone.state().log.some(l => /迟到的答复没补发/.test(l.text || '')));
});

test('审查 P1-1：普通专用群问的，等待期间关了手机对话（群号还留着）：不外发；没改设置时照常补发到原群', async t => {
  const f = groupFixture(t);
  const q = f.askGroup('今天有哪些会');
  await f.settle();
  const p = f.prompts[0];
  f.advance(TIMEOUT);
  await f.a.collectJob('chat');
  f.setPhone({ enabled: false });
  f.answer(p.id, `今天 2 场会。\n${f.markOf(p.id)}`);
  await f.a.collectJob();
  await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'done');
  assert.equal(f.out.length, 1, '关了就不发');

  const g = groupFixture(t);
  g.askGroup('今天有哪些会');
  await g.settle();
  const p2 = g.prompts[0];
  g.advance(TIMEOUT);
  await g.a.collectJob('chat');
  g.answer(p2.id, `今天 2 场会。\n${g.markOf(p2.id)}`);
  await g.a.collectJob();
  await g.settle();
  assert.equal(g.out.length, 2);
  assert.equal(g.out[1].group, 'G-A');
  assert.ok(g.out[1].text.includes(LATE_REPLY_HEAD));
});

test('审查 P1-2：私聊补发时私聊助理离线，底层回复失败：迟到答复不进离线队列，重连后不再发（只尝试 1 次）；普通消息照旧排队', async t => {
  const f = fixture(t);
  delete f.a.phone.send; delete f.a.phone.sendBot; // 用真实发送函数，只模拟底层
  f.a.phone.settings = () => ({ enabled: true, transport: 'bot', groupId: '' });
  let ready = true;
  const replies = [];
  f.a.bot = { hasCred: () => true, status: () => ({ phase: ready ? 'ready' : 'connecting', talked: true }), reply: (entry, body) => { replies.push(body); return ready; } };
  const entry = { tsid: 'chat-1' };
  const item = f.a.ask('今天有哪些会', { via: 'phone' });
  f.a.phone.update(cur => ({ pending: { ...cur.pending, [item.id]: { at: f.a.now(), acked: false, entry } } }));
  await f.settle();
  const p = f.prompts[0];
  f.advance(TIMEOUT);
  await f.a.collectJob('chat');
  await f.settle();
  assert.equal(replies.length, 1, '「没答上」已发出');
  ready = false;
  f.answer(p.id, `今天 2 场会。\n${f.markOf(p.id)}`);
  await f.a.collectJob();
  await f.settle();
  const lateTries = () => replies.filter(b => b.includes(LATE_REPLY_HEAD)).length;
  assert.equal(lateTries(), 1);
  assert.equal((f.a.phone.state().botQueue || []).length, 0, '迟到答复不排队');
  void f.a.phone.sendBot('一条普通提醒', 'info', entry);
  await f.settle();
  assert.equal((f.a.phone.state().botQueue || []).length, 1, '普通消息离线时照旧排队');
  ready = true;
  f.a.phone.channel();
  await f.settle();
  assert.equal(lateTries(), 1, '重连后不重发迟到答复');
  assert.ok(replies.includes('一条普通提醒'), '普通消息重连后补发');
});
