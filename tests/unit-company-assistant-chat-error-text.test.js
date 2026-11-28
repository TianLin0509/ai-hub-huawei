'use strict';
// 退出 Hub 打断的一问不把 Electron 内部报错「Object has been destroyed」显示、存进对话历史；旧记录读出时也换成人话。全部为合成数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { INTERRUPTED_TEXT, friendlyChatError, friendlyChatItem } = require('../core/company-assistant/chat-error-text');

const NOW = Date.parse('2026-11-29T10:00:00+08:00');
const DAY = '2026-11-29';

test('换算：销毁类报错换成人话，其他原因原样保留', () => {
  assert.equal(friendlyChatError('Object has been destroyed'), INTERRUPTED_TEXT);
  assert.equal(friendlyChatError('Error: Object has been destroyed at WebContents.send'), INTERRUPTED_TEXT);
  assert.equal(friendlyChatError('助理会话忙了太久'), '助理会话忙了太久');
  assert.match(INTERRUPTED_TEXT, /重问/);
  assert.doesNotMatch(INTERRUPTED_TEXT, /destroyed/i);
  const item = { id: 'c1', q: '问', state: 'error', error: '已停止这一问', stopped: true };
  assert.equal(friendlyChatItem(item), item, '没改动返回原对象');
});

function fixture(t, sendPrompt) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-destroyed-'));
  const sessions = new Map();
  const deps = {
    dataDir: root, now: () => NOW, noTimer: true, noTools: true, noPrewarm: true, bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (kind, opts) => { sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle' }); return { id: opts.id, cwd: opts.cwd }; },
    getSession: id => sessions.get(id) || null,
    getSessionMetadata: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt, readFinals: () => [], isAgentTurnActive: () => false, isSessionProcessAlive: () => true,
  };
  const a = new CompanyAssistant(deps);
  t.after(() => { a.closed = true; a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: { fetched: 0, known: 0 }, errors: [] });
  return { a, root };
}
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(r => setImmediate(r)); await new Promise(r => setTimeout(r, 5)); };

test('退出时发送报 Object has been destroyed：历史和落盘都是人话，不自动重发', async t => {
  let sent = 0;
  const f = fixture(t, async () => { sent += 1; throw new Error('Object has been destroyed'); });
  const q = f.a.ask('今天有哪些会');
  await settle();
  const item = f.a.chat().find(c => c.id === q.id);
  assert.equal(item.state, 'error');
  assert.equal(item.error, INTERRUPTED_TEXT);
  const raw = fs.readFileSync(f.a.file('chat.json'), 'utf8');
  assert.doesNotMatch(raw, /Object has been destroyed/);
  assert.ok(sent <= 2, '不反复重发');
});

test('旧记录里已存的原始报错：读出时换成人话', t => {
  const f = fixture(t, async () => ({ ok: true }));
  f.a.write('chat.json', [{ id: 'old1', q: '上次的问题', state: 'error', error: 'Object has been destroyed', askedAt: NOW - 3600000 }]);
  const item = f.a.chat().find(c => c.id === 'old1');
  assert.equal(item.error, INTERRUPTED_TEXT);
  assert.equal(item.q, '上次的问题');
});
