'use strict';
// Issue #161（助理对话一条消息在会话里出现两遍）：全部为合成数据，不起 CodeAgent。
// 根因：CLI 收到的原文只差空白（content-mismatch）时，公司助理当成「没发进去」报失败，同事重问后会话里就有两条同样的问题。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');

const NOW = Date.parse('2026-12-04T16:57:00+08:00');
const DAY = '2026-12-04';

function fixture(t, { receipt = () => ({ ok: true }), bound = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-no-double-'));
  const sessions = new Map(), prompts = [];
  let clock = NOW;
  const deps = {
    dataDir: root, now: () => clock, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle', ...(bound ? { ccSessionId: 'cc-' + opts.id } : {}) }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (id, text) => { prompts.push({ id, text }); return receipt(prompts.length); },
    readFinals: () => [],
    isAgentTurnActive: () => false,
  };
  const a = new CompanyAssistant(deps);
  t.after(() => { a.closed = true; a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: { fetched: 0, known: 0 }, errors: [] });
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(r => setImmediate(r)); };
  return { a, prompts, settle, advance: ms => { clock += ms; } };
}
const MISMATCH = { ok: false, sendStatus: 'content-mismatch', mode: 'closed-loop', acknowledgementSource: 'claude-user-prompt-submit' };

test('#161 原文只差空白（终端 CLI 回报对不上）：按已送达等回答，不报「没发进去」', async t => {
  const f = fixture(t, { receipt: () => MISMATCH });
  const q = f.a.ask('帮我看看今天的群消息');
  await f.settle();
  assert.equal(f.prompts.length, 1);
  const item = f.a.chat().find(c => c.id === q.id);
  assert.notEqual(item.state, 'error', '问题已进会话，不能报失败引导重问');
  assert.ok(item.answeringAt, '界面切到「正在查」');
});

test('#161 原文只差空白、会话还没绑定记录：90 秒后也不换新会话重发同一问', async t => {
  const f = fixture(t, { receipt: () => MISMATCH, bound: false });
  f.a.ask('帮我看看今天的群消息');
  await f.settle();
  f.advance(95000);
  await f.a.collectJob('chat');
  await f.settle();
  assert.equal(f.prompts.length, 1, '同一问只发一遍');
});

test('#161 原生后端的内容不符、明确失败仍按失败报（不放宽）', async t => {
  const f = fixture(t, { receipt: () => ({ ...MISMATCH, mode: 'native', acknowledgementSource: 'claude-stream-json' }) });
  const q = f.a.ask('原生后端');
  await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q.id).state, 'error');
  const g = fixture(t, { receipt: () => ({ ok: false, error: 'send-failed' }) });
  const q2 = g.a.ask('明确失败');
  await g.settle();
  assert.equal(g.a.chat().find(c => c.id === q2.id).state, 'error');
});

test('#161 同一句 3 秒内连进两次只记一条、只发一遍；换一句照常', async t => {
  const f = fixture(t);
  const q1 = f.a.ask('同时触发的一句');
  const q2 = f.a.ask('同时触发的一句');
  assert.equal(q2.id, q1.id);
  const q3 = f.a.ask('另一句');
  assert.notEqual(q3.id, q1.id);
  await f.settle();
  assert.equal(f.a.chat().filter(c => c.q === '同时触发的一句').length, 1);
  assert.equal(f.prompts.filter(p => p.text.includes('同时触发的一句')).length, 1);
});

test('#161 不影响有意重问：隔 3 秒再问、上一条失败后马上重问、手机入口同一句都照常记', async t => {
  const f = fixture(t, { receipt: n => (n === 1 ? { ok: false, error: 'send-failed' } : { ok: true }) });
  const q1 = f.a.ask('重问这一句');
  await f.settle();
  assert.equal(f.a.chat().find(c => c.id === q1.id).state, 'error');
  const q2 = f.a.retryChat(q1.id);
  assert.notEqual(q2.id, q1.id, '失败后马上重问照常');
  const q3 = f.a.ask('重问这一句', { via: 'phone' });
  assert.notEqual(q3.id, q2.id, '不同入口不合并');
  f.advance(3001);
  const q4 = f.a.ask('重问这一句');
  assert.notEqual(q4.id, q2.id, '隔 3 秒照常');
});

test('#161 原文只差空白后一直没有回答：12 分钟照常转失败，不会永远「正在查」', async t => {
  const f = fixture(t, { receipt: () => MISMATCH });
  const q = f.a.ask('一直没回答的一问');
  await f.settle();
  assert.notEqual(f.a.chat().find(c => c.id === q.id).state, 'error');
  f.advance(12 * 60000 + 1000);
  await f.a.collectJob('chat');
  await f.settle();
  const item = f.a.chat().find(c => c.id === q.id);
  assert.equal(item.state, 'error');
  assert.equal(f.prompts.length, 1, '转失败也不自动重发');
});
