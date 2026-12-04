'use strict';
// 结构化会话的后端中途退出收尾（2026-12-05 群反馈：pi/ACP 会话后端已经不在了，卡片还一直「工作中」）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AcpSession } = require('../core/acp-session');
const { backendExitedText } = require('../core/backend-exit-text');
const help = require('../renderer/turn-error-help');

class FakeClient extends EventEmitter {
  constructor() { super(); this.closed = false; this.proc = { pid: 1 }; this.incoming = new Set(); }
  async start() { return { agentCapabilities: {} }; }
  request(method) {
    if (method === 'session/new') return Promise.resolve({ sessionId: 's1' });
    if (method === 'session/prompt') return new Promise((resolve, reject) => { this.prompt = { resolve, reject }; });
    return Promise.resolve({});
  }
  async notify() {}
  async respond() {}
  update(text) { this.emit('notification', { method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }); }
  // 和 main/acp-client.js 的 fail 一致：进程真的退出时带 processExited。
  fail(error) {
    if (this.closed) return; this.closed = true;
    const failure = Object.assign(new Error(error.message), { uncertain: true, processExited: error.processExited === true });
    this.prompt?.reject(failure); this.emit('disconnect', failure);
  }
  close() { this.fail(new Error('ACP 连接已关闭')); }
  exit(code = 3) { this.fail(Object.assign(new Error(`ACP 进程退出 (${code})`), { processExited: true })); }
}

async function session(extra = {}) {
  const client = new FakeClient();
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-exit-'));
  const s = new AcpSession({ id: 'exit-' + Math.random(), kind: 'hermes', cwd: os.tmpdir(), storeDir, clientFactory: () => client, ...extra });
  const events = [];
  s.on('lifecycle', e => events.push(e));
  s.on('action-error', () => {});
  await s.start();
  s._send('hello').catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 5));
  return { s, client, events, storeDir };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const lastTurn = s => [...s.history.values()].at(-1);
const cardText = s => s.readTranscript().filter(c => c.role === 'assistant').at(-1)?.text || '';

test('ACP 后端进程中途退出：立即收尾为失败并写「后端已退出」；提交先记结果不明，落盘记录里也是', async () => {
  const { s, client, events, storeDir } = await session();
  const timer = s.active.timer;
  client.exit(3);
  await wait(5);
  assert.equal(lastTurn(s).status, 'failed');
  assert.equal(s.runtime.state, 'failed');
  assert.equal(s.runtime.connection, 'disconnected');
  assert.equal(s.runtime.submission.status, 'unknown');
  assert.match(cardText(s), /后端已退出，这一轮没有完成/);
  assert.equal(events.filter(e => e.type === 'turn-error').length, 1);
  assert.equal(s.active, null);
  assert.equal(timer._destroyed, true, '回执计时器已清');
  s.historyStore()?.close?.();
  const file = fs.readdirSync(storeDir).find(f => f.endsWith('.json'));
  if (file) {
    const saved = JSON.parse(fs.readFileSync(path.join(storeDir, file), 'utf8'));
    if (saved.submission) assert.equal(saved.submission.status, 'unknown');
  }
  // 重新读历史（相当于重开 Hub）：这一轮仍是失败、提交结果不明
  const again = new AcpSession({ id: s.options.id, kind: 'hermes', cwd: os.tmpdir(), storeDir, clientFactory: () => new FakeClient() });
  again.loadHistory();
  assert.equal([...again.history.values()].at(-1).status, 'failed');
  assert.match(JSON.stringify([...again.history.values()].at(-1).items), /后端已退出，这一轮没有完成/, '重开后卡片上仍是这句原因');
  assert.equal(again.runtime.submission?.status, 'unknown');
  assert.equal(s.readTranscript().find(c => c.role === 'user')?.text, 'hello');
});

test('ACP：Hub 主动关闭、协议出错（不是进程自己退出）都不写「后端已退出」，保持原来的「结果待核对」', async () => {
  const a = await session();
  a.s.kill();
  await wait(5);
  assert.doesNotMatch(cardText(a.s), /后端已退出/);
  const b = await session();
  b.client.fail(new Error('ACP JSON-RPC 消息无效'));
  await wait(5);
  assert.equal(lastTurn(b.s).status, 'inProgress');
  assert.equal(b.s.runtime.state, 'unknown');
  assert.doesNotMatch(cardText(b.s), /后端已退出/);
});

test('ACP：长时间没有输出（长工具调用）不按计时判死；正常回合不多出报错行', async () => {
  const { s, client } = await session();
  await wait(150);
  assert.equal(s.runtime.state, 'running');
  client.update('hi');
  client.prompt.resolve({ stopReason: 'end_turn' });
  await wait(5);
  assert.equal(s.runtime.state, 'completed');
  assert.equal(cardText(s), 'hi');
});

test('CodeAgent-Lite（serve）实例不按「后端已退出」收尾（它自己重连核对这一轮）', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const lite = new CodeAgentServeSession({ id: 'lite-flags', kind: 'codeagent', cwd: os.tmpdir(), host: {}, model: 'm' });
  assert.equal(lite.finalizeOnDisconnect, false);
  const { s, client } = await session();
  s.finalizeOnDisconnect = lite.finalizeOnDisconnect;
  client.exit(3);
  await wait(5);
  assert.equal(lastTurn(s).status, 'inProgress');
});

test('main/acp-client：进程退出标 processExited；输出先断、退出稍后到时报的也是进程退出；进程不退照旧', async () => {
  const { AcpClient } = require('../main/acp-client');
  const make = () => {
    const proc = new EventEmitter();
    proc.stdin = Object.assign(new EventEmitter(), { write(_d, cb) { if (typeof cb === 'function') cb(); return true; } });
    proc.stdin.destroy = () => {}; proc.stdout = Object.assign(new EventEmitter(), { destroy() {} }); proc.stderr = Object.assign(new EventEmitter(), { destroy() {} });
    proc.pid = 0; proc.exitCode = null; proc.signalCode = null; proc.killed = true;
    const client = new AcpClient({ command: 'x', spawn: () => proc });
    const seen = []; client.on('disconnect', e => seen.push(e));
    client.start().catch(() => {});
    return { proc, seen };
  };
  const a = make();
  a.proc.stdout.emit('end');
  await wait(20);
  a.proc.exitCode = 3; a.proc.emit('exit', 3, null);
  await wait(5);
  assert.equal(a.seen.length, 1);
  assert.equal(a.seen[0].processExited, true);
  const b = make();
  b.proc.stdout.emit('end');
  await wait(400);
  assert.equal(b.seen.length, 1);
  assert.equal(b.seen[0].processExited, false);
});

test('卡片报错行 → 人话与按钮：后端退出给「重启会话并重发」；pi 的 401（本地反代钥匙）认得出', () => {
  const exited = help.classifyError(backendExitedText('Hermes', 'ACP 进程退出 (3)'));
  assert.equal(exited.kind, 'backend-exit');
  assert.deepEqual(exited.actions, ['restart-resend', 'feedback']);
  assert.equal(help.ACTION_LABELS['restart-resend'], '重启会话并重发');
  const { capturePiMessage } = require('../core/pi-cli-session');
  const view = { records: [], _noTrim: true };
  capturePiMessage(view, { role: 'user', content: 'hi', timestamp: 1 }, 'u1');
  capturePiMessage(view, { role: 'assistant', stopReason: 'error', timestamp: 2, content: [],
    errorMessage: '401: {"type":"authentication_error","message":"A valid local proxy key is required"}' }, 'a1');
  assert.equal(view.records[0].finalText, 'API Error（pi 报错）: 401: {"type":"authentication_error","message":"A valid local proxy key is required"}');
  const info = help.classifyError(view.records[0].finalText);
  assert.equal(info.kind, 'local-proxy');
  assert.ok(info.actions.includes('company-api'));
  assert.equal(help.classifyError('API Error（pi 报错）: 401 Unauthorized，请重新登录。').kind, 'auth');
});

function fakeCard({ sessionId = 'sid-1', text = '刚才那条' } = {}) {
  const user = { classList: { contains: c => ['turn-card', 'user'].includes(c) }, querySelector: () => ({ innerText: text }), previousElementSibling: null };
  const button = { textContent: '重启会话并重发', disabled: false, steps: [] };
  const watched = new Proxy(button, { set(t, k, v) { if (k === 'textContent') t.steps.push(v); t[k] = v; return true; } });
  const card = { dataset: { sessionId }, previousElementSibling: user, querySelector: sel => (sel === '[data-teh="restart-resend"]' ? watched : null) };
  return { card, button };
}

test('「重启会话并重发」：取消确认后按钮复原；确认后重启并重发、按钮说明每一步；失败落到「重发失败，点此再试」', async () => {
  const calls = [];
  const ipc = { invoke: async (channel, arg) => { calls.push([channel, arg]); return { ok: true }; } };
  const toasts = [];
  const win = { showToast: m => toasts.push(m) };
  let { card, button } = fakeCard();
  assert.equal(await help.runAction('restart-resend', { card, window: win, ipcRenderer: ipc, confirm: async () => false }), false);
  assert.equal(button.textContent, '重启会话并重发');
  assert.equal(button.disabled, false);
  assert.equal(calls.length, 0);
  ({ card, button } = fakeCard());
  assert.equal(await help.runAction('restart-resend', { card, window: win, ipcRenderer: ipc, confirm: async () => true }), true);
  assert.deepEqual(calls.map(c => c[0]), ['restart-session', 'session:send-prompt']);
  assert.equal(calls[1][1].text, '刚才那条');
  assert.equal(calls[1][1].sessionId, 'sid-1');
  assert.equal(calls[1][1].waitForCliReady, true);
  assert.ok(button.steps.includes('正在重启会话…') && button.steps.at(-1) === '已重启并重发', JSON.stringify(button.steps));
  ({ card, button } = fakeCard());
  const bad = { invoke: async channel => (channel === 'restart-session' ? { ok: false, error: '进程起不来' } : { ok: true }) };
  assert.equal(await help.runAction('restart-resend', { card, window: win, ipcRenderer: bad, confirm: async () => true }), false);
  assert.equal(button.textContent, '重发失败，点此再试');
  assert.equal(button.disabled, false);
  assert.match(toasts.at(-1), /进程起不来/);
});

test('pi：只有进程自己退出（真实 onExit）才收成「后端已退出」；观察出错、Hub 主动关闭都不算；同一轮不收两次', async () => {
  const { PiCliSession } = require('../core/pi-cli-session');
  const make = () => {
    const s = Object.create(PiCliSession.prototype); EventEmitter.call(s);
    Object.assign(s, { options: { id: 'p' }, records: [], runtime: { connection: 'connected', state: 'running', turnId: 'u1' }, threadId: 'x', seq: 0, pendingSteers: [] });
    s.records.push({ userMessageId: 'u1', turnId: 'u1', text: 'hi', createdAt: Date.now(), accepted: true, status: 'running' });
    s.on('action-error', () => {});
    return s;
  };
  const alive = make(); alive.fail(new Error('pi 输入界面尚未就绪，消息未发送'));
  assert.equal(alive.records[0].status, 'running', '进程还活着时不写后端已退出');
  const ptyHost = require('../core/pty-host'), owner = require('../core/pty-process-owner');
  const spawn0 = ptyHost.spawnPty, record0 = owner.recordPtySpawn;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-exit-'));
  const launch = async s => {
    let exitCb = null;
    const pty = { pid: 9, onData() {}, onExit(cb) { exitCb = cb; }, kill() { exitCb?.({ exitCode: 1 }); } };
    ptyHost.spawnPty = () => pty; owner.recordPtySpawn = () => {};
    s.log = path.join(dir, Math.random() + '.jsonl'); fs.writeFileSync(s.log, '');
    s.options = { id: 'p', launch: { command: 'x', args: [], env: {} }, cwd: dir };
    s.launch().catch(() => {});
    for (let i = 0; i < 50 && !exitCb; i++) await wait(10);
    assert.ok(exitCb, 'launch 挂上了真实的 onExit');
    return () => exitCb({ exitCode: 1 });
  };
  try {
    const s = make(); const events = []; s.on('lifecycle', e => events.push(e.type));
    const exit = await launch(s);
    exit();
    assert.equal(s.records[0].status, 'failed');
    assert.match(s.readTranscript().at(-1).text, /后端已退出/);
    exit(); s.kill();
    assert.equal(events.filter(e => e === 'turn-error').length, 1, '同一轮只收一次');
    const k = make();
    await launch(k);
    k.kill();
    assert.equal(k.records[0].status, 'running');
    assert.doesNotMatch(JSON.stringify(k.records), /后端已退出/);
  } finally { ptyHost.spawnPty = spawn0; owner.recordPtySpawn = record0; fs.rmSync(dir, { recursive: true, force: true }); }
});
