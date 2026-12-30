'use strict';
// 唤醒失败不能让会话从左侧消失（2026-12-30，421 与 417 都有）：
// 卡片会话唤醒时后台回 404 → 改回终端走了「关掉再新建」→ 旧对象没退完报「已在本 Hub 打开」→ 会话被当成用户关闭拿掉。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.CLAUDE_HUB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-keep-'));
test.after(() => fs.rmSync(process.env.CLAUDE_HUB_DATA_DIR, { recursive: true, force: true }));
const { SessionManager } = require('../core/session-manager');
const store = require('../core/session-store');
const { keepsRecordOnExit } = require('../core/session-capabilities');
const tick = ms => new Promise(r => setTimeout(r, ms));

function setup() {
  const m = new SessionManager(), closed = [], suspended = [];
  m._openOwners = () => null;
  m._terminateWithTreeSweep = (_id, s) => s.pty.kill();
  m.onSessionClosed = id => closed.push(id);
  m.onSessionSuspended = (id, _meeting, info) => suspended.push([id, info.status, info.suspendReason]);
  // 和真进程一样：kill 之后过一会儿才退出。
  const add = (id, info) => {
    const pty = { kill() { setTimeout(() => m._handlePtyExit(id, pty, { exitCode: 0 }), 30); } };
    m.sessions.set(id, { info: { id, cwd: 'D:/w', title: 't', status: 'idle', ...info }, pty, pendingTimers: [] });
  };
  return { m, closed, suspended, add };
}
function handlers(m, resumeSession) {
  const sent = [];
  const api = require('../main/ipc/session-handlers').registerSessionIpc({ handle() {}, on() {} },
    { sessionManager: m, sendToRenderer: (channel, payload) => sent.push({ channel, payload }), resumeSession, registerSessionForTap() {} });
  return { sent, api };
}
const card = { kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', ccSessionId: 'ses_main_1', acpSid: 'ses_main_1' };
const fallback = m => m.emit('codeagent-serve-fallback', { sessionId: 'c1', reason: '找不到 CodeAgent 会话：404', phase: 'startup', hasThread: true, pendingPrompts: [] });

test('卡片唤醒回 404（还没有能力表）：先休眠，再按原会话号用终端接上，不关掉会话', async () => {
  const { m, closed, suspended, add } = setup();
  add('c1', card);
  const resumed = [];
  const { sent } = handlers(m, meta => { resumed.push([meta.hubId, meta.ccSessionId, meta.codeagentRunMode, m.sessions.has('c1')]); return { id: 'c1' }; });
  fallback(m);
  for (let i = 0; i < 100 && !sent.some(s => s.channel === 'session-notice'); i++) await tick(20);
  assert.deepEqual(closed, []);
  assert.deepEqual(suspended, [['c1', 'dormant', 'serve-fallback']]);
  assert.deepEqual(resumed, [['c1', 'ses_main_1', 'pty', false]]);
  assert.equal(sent.find(s => s.channel === 'session-notice').payload.level, 'info');
});

test('改回终端也失败：会话留在休眠，只给出错提示', async () => {
  const { m, closed, suspended, add } = setup();
  add('c1', card);
  const { sent } = handlers(m, () => Promise.reject(new Error('终端起不来')));
  fallback(m);
  for (let i = 0; i < 100 && !sent.some(s => s.channel === 'session-notice'); i++) await tick(20);
  assert.deepEqual(closed, []);
  assert.equal(suspended.length, 1);
  assert.equal(sent.find(s => s.channel === 'session-notice').payload.level, 'error');
});

test('唤醒已有会话时启动中途抛错：收回休眠；新建会话中途抛错：照旧关掉', async () => {
  const { m, closed, suspended, add } = setup();
  m._createSession = (_kind, opts) => { add(opts.id, { kind: 'powershell' }); throw new Error('启动中途失败'); };
  store.saveSessionFile('old1', { id: 'old1', hubId: 'old1', kind: 'powershell', title: '旧会话' });
  assert.throws(() => m.createSession('powershell', { id: 'old1' }), /启动中途失败/);
  assert.throws(() => m.createSession('powershell', { id: 'new1' }), /启动中途失败/);
  await tick(80);
  assert.deepEqual(suspended, [['old1', 'dormant', 'launch-failed']]);
  assert.deepEqual(closed, ['new1']);
});

test('重启终端：等旧进程退完再建；新的没起来时会话仍在', async () => {
  for (const fail of [false, true]) {
    const { m, closed, suspended, add } = setup();
    add('p1', { kind: 'powershell' });
    m.createSession = (_kind, opts) => { assert.equal(m.sessions.has('p1'), false); if (fail) throw new Error('起不来'); return { id: opts.id }; };
    const { sent, api } = handlers(m, null);
    const result = await api.restartSession('p1');
    assert.equal(result.ok === false, fail);
    assert.equal(sent.some(s => s.channel === 'session-created'), !fail);
    assert.deepEqual([closed, suspended], [[], [['p1', 'dormant', 'restart']]]);
  }
});

test('进程意外退出：正在唤醒的、没有能力表但有原生会话号的都留下；群聊成员不被移出', async () => {
  assert.equal(keepsRecordOnExit({ ...card, status: 'idle' }), true);
  assert.equal(keepsRecordOnExit({ kind: 'powershell', status: 'dormant' }), true);
  assert.equal(keepsRecordOnExit({ kind: 'powershell', status: 'idle' }), false);
  const { m, closed, suspended, add } = setup();
  add('g1', { ...card, meetingId: 'room' });
  m._handlePtyExit('g1', m.sessions.get('g1').pty, { exitCode: 1 });
  await tick(20);
  assert.deepEqual([closed, suspended], [[], [['g1', 'dormant', 'process-exit']]]);
});
