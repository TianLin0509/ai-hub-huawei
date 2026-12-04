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

test('main/acp-client：进程退出标 processExited；输出先断、退出稍后到时报的也是进程退出', async () => {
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
});

// 包装进程（cmd 等）下：真正的后端退了、输出已断，包装进程的 exit 迟迟不到。Hub 结束自己起的进程树，等到真实 exit（或最多 3 秒）收尾。
function makeAcpClient(options = {}) {
  const { AcpClient } = require('../main/acp-client');
  const proc = new EventEmitter();
  proc.stdin = Object.assign(new EventEmitter(), { write(_d, cb) { if (typeof cb === 'function') cb(); return true; }, destroy() {} });
  proc.stdout = Object.assign(new EventEmitter(), { destroy() {} }); proc.stderr = Object.assign(new EventEmitter(), { destroy() {} });
  proc.pid = 4321; proc.exitCode = null; proc.signalCode = null; proc.killed = true;
  const kills = [];
  const client = new AcpClient({ command: 'x', spawn: () => proc, killTree: async pid => { kills.push(pid); return true; }, ...options });
  const seen = []; client.on('disconnect', e => seen.push({ error: e, at: Date.now() }));
  client.start().catch(() => {});
  return { proc, seen, kills, client };
}

test('main/acp-client 包装进程：输出断开、exit 晚到 1 秒——只结束自己起的进程树（按 PID），3 秒内按「进程退出」收尾', async () => {
  const a = makeAcpClient();
  const t0 = Date.now();
  a.proc.stdout.emit('end');
  await wait(400);
  assert.deepEqual(a.kills, [4321], '只按自己起的进程 PID 结束进程树');
  assert.equal(a.seen.length, 0, '等真实 exit，不先按「连接关闭」报');
  await wait(600);
  a.proc.exitCode = 1; a.proc.emit('exit', 1, null);
  await wait(5);
  assert.equal(a.seen.length, 1);
  assert.equal(a.seen[0].error.processExited, true);
  assert.ok(a.seen[0].at - t0 < 3000, '3 秒内收尾');
  // exit 一直不来：最晚 3 秒也按进程退出收尾。
  const b = makeAcpClient();
  const t1 = Date.now();
  b.proc.stdout.emit('end');
  await wait(3100);
  assert.equal(b.seen.length, 1);
  assert.equal(b.seen[0].error.processExited, true);
  assert.ok(b.seen[0].at - t1 >= 2900 && b.seen[0].at - t1 < 3300, String(b.seen[0].at - t1));
  assert.deepEqual(b.kills, [4321]);
});

test('main/acp-client：Hub 主动关闭（关会话、退出 Hub）后输出才断开——不结束进程树以外的东西、不按进程退出收尾', async () => {
  const a = makeAcpClient();
  a.client.close();
  a.proc.stdout.emit('end');
  await wait(3200);
  assert.equal(a.seen.length, 1);
  assert.equal(a.seen[0].error.processExited, false);
  assert.deepEqual(a.kills, [], '关闭路径不走包装进程的补 kill');
  // 输出断开后、等待期间 Hub 关闭：计时器随之停掉，不再补发收尾。
  const b = makeAcpClient();
  b.proc.stdout.emit('end');
  await wait(50);
  b.client.close();
  await wait(3100);
  assert.equal(b.seen.length, 1);
  assert.equal(b.seen[0].error.processExited, false);
  assert.deepEqual(b.kills, []);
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

let fakeTurn = 0;
function fakeCard({ sessionId = 'sid-1', text = '刚才那条', turnId = 'turn-' + (++fakeTurn) } = {}) {
  const user = { classList: { contains: c => ['turn-card', 'user'].includes(c) }, querySelector: () => ({ innerText: text }), previousElementSibling: null };
  const button = { textContent: '重启会话并重发', disabled: false, steps: [] };
  const watched = new Proxy(button, { set(t, k, v) { if (k === 'textContent') t.steps.push(v); t[k] = v; return true; } });
  const card = { dataset: { sessionId, turnId }, previousElementSibling: user, querySelector: sel => (sel === '[data-teh="restart-resend"]' ? watched : null) };
  button.closest = () => card;
  return { card, button, watched };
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

test('同一条只重发一次：「重启会话并重发」成功后收起输入框上方的重发条；先点了重发条，卡片按钮变为不可用并写「已重发」', async () => {
  const calls = [];
  const ipc = { invoke: async (channel, arg) => { calls.push([channel, arg]); return { ok: true }; } };
  // ① 卡片按钮先生效：确认后就收起同一段原文的重发条（主界面 __hubForgetResendText），之后再点卡片按钮也不再发。
  const forgot = [];
  const win = { showToast() {}, __hubForgetResendText: (sid, text) => forgot.push([sid, text]) };
  const one = fakeCard({ text: '算一下 1+1' });
  assert.equal(await help.runAction('restart-resend', { card: one.card, window: win, ipcRenderer: ipc, confirm: async () => true }), true);
  assert.deepEqual(forgot, [['sid-1', '算一下 1+1']]);
  assert.equal(calls.filter(c => c[0] === 'session:send-prompt').length, 1);
  one.button.disabled = false; // 卡片重绘后按钮是新的：照样不再发
  assert.equal(await help.runAction('restart-resend', { card: one.card, window: win, ipcRenderer: ipc, confirm: async () => true }), false);
  assert.equal(calls.filter(c => c[0] === 'session:send-prompt').length, 1, '两处都点只发一次');
  assert.equal(one.button.disabled, true);
  assert.equal(one.button.textContent, '已重启并重发');
  // ② 重发条先生效：同会话、同一段原文那张卡的按钮变为不可用并写「已重发」；别的会话、别的原文不动。
  const two = fakeCard({ text: '写首诗' }), other = fakeCard({ sessionId: 'sid-2', text: '写首诗' }), diff = fakeCard({ text: '别的话' });
  const doc = { querySelectorAll: () => [two.watched, other.watched, diff.watched] };
  assert.equal(help.markResentByText({ document: doc, window: {}, sessionId: 'sid-1', text: ' 写首诗 ' }), 1);
  assert.equal(two.button.disabled, true);
  assert.equal(two.button.textContent, '已重发');
  assert.match(two.button.title, /重发条重发过/);
  assert.equal(other.button.disabled, false);
  assert.equal(diff.button.disabled, false);
  let before = calls.length;
  two.button.disabled = false;
  assert.equal(await help.runAction('restart-resend', { card: two.card, window: win, ipcRenderer: ipc, confirm: async () => true }), false);
  assert.equal(calls.length, before, '重发条发过后卡片按钮不再重启、不再发');
  // ②b 重发条那次没发出去（重发条又挂出同一段原文）：卡片按钮恢复可点；别的原文的标记不动。
  const five = fakeCard({ text: '没发出去的那条' });
  five.button.removeAttribute = k => { delete five.button[k]; };
  const doc5 = { querySelectorAll: () => [five.watched, two.watched] };
  help.markResentByText({ document: doc5, window: {}, sessionId: 'sid-1', text: '没发出去的那条' });
  assert.equal(five.button.disabled, true);
  assert.equal(help.unmarkResentByText({ document: doc5, sessionId: 'sid-1', text: '没发出去的那条' }), 1);
  assert.equal(five.button.disabled, false);
  assert.equal(five.button.textContent, '重启会话并重发');
  assert.equal(two.button.textContent, '已重发', '别的原文的标记不动');
  assert.equal(await help.runAction('restart-resend', { card: five.card, window: win, ipcRenderer: ipc, confirm: async () => true }), true);
  // ③ 确认框开着时点了重发条：确认后也不再发。
  before = calls.length;
  const three = fakeCard({ text: '查天气' });
  const confirm = async () => { help.markResentByText({ document: { querySelectorAll: () => [three.watched] }, window: {}, sessionId: 'sid-1', text: '查天气' }); return true; };
  assert.equal(await help.runAction('restart-resend', { card: three.card, window: win, ipcRenderer: ipc, confirm }), false);
  assert.equal(calls.length, before);
  assert.equal(three.button.textContent, '已重发');
  // ④ 重发失败：不记为已重发，按钮可再试（仍是唯一的重发入口）。
  const four = fakeCard({ text: '失败那条' });
  const bad = { invoke: async channel => (channel === 'restart-session' ? { ok: false, error: '起不来' } : { ok: true }) };
  assert.equal(await help.runAction('restart-resend', { card: four.card, window: win, ipcRenderer: bad, confirm: async () => true }), false);
  assert.equal(four.button.disabled, false);
  assert.equal(await help.runAction('restart-resend', { card: four.card, window: win, ipcRenderer: ipc, confirm: async () => true }), true);
});

test('互斥标记跟着卡片走：重发条在会话切走时失败也能撤回标记；重启等待期间卡片重绘，终态写到新按钮上', async () => {
  const ipcOk = { invoke: async () => ({ ok: true }) };
  const win = { showToast() {}, __hubForgetResendText() {} };
  // ① 点重发条后切走（卡片不在页面上），这次没发成：按会话撤回标记；切回来卡片重绘后按钮可点，能照常重启并重发。
  const a = fakeCard({ sessionId: 'sid-sw', text: '切走那条', turnId: 'sw-1' });
  help.markResentByText({ document: { querySelectorAll: () => [a.watched] }, window: {}, sessionId: 'sid-sw', text: '切走那条' });
  assert.equal(a.button.disabled, true);
  assert.equal(help.unmarkResentByText({ document: { querySelectorAll: () => [] }, sessionId: 'sid-sw', text: '切走那条' }), 1, '卡片不在页面上也清掉标记');
  const back = fakeCard({ sessionId: 'sid-sw', text: '切走那条', turnId: 'sw-1' });
  assert.equal(await help.runAction('restart-resend', { card: back.card, window: win, ipcRenderer: ipcOk, confirm: async () => true }), true);
  assert.equal(back.button.textContent, '已重启并重发');
  // 别的会话同一段原文的标记不受影响
  const other = fakeCard({ sessionId: 'sid-other', text: '切走那条', turnId: 'o-1' });
  help.markResentByText({ document: { querySelectorAll: () => [other.watched] }, window: {}, sessionId: 'sid-other', text: '切走那条' });
  assert.equal(help.unmarkResentByText({ document: { querySelectorAll: () => [] }, sessionId: 'sid-sw', text: '切走那条' }), 0);
  assert.equal(other.button.textContent, '已重发');
  // ② 重启等待期间卡片重绘：完成后新按钮写「已重启并重发」且不可点；失败时新按钮写「重发失败，点此再试」且可点。
  for (const outcome of ['ok', 'fail']) {
    const old = fakeCard({ sessionId: 'sid-rd', text: '重绘那条', turnId: 'rd-' + outcome });
    let fresh = null, release;
    const gate = new Promise(r => { release = r; });
    const doc = { querySelectorAll: () => (fresh ? [fresh.watched] : [old.watched]) };
    old.card.ownerDocument = doc;
    const ipc = { invoke: async channel => {
      if (channel === 'restart-session') {
        old.card.isConnected = false;
        fresh = fakeCard({ sessionId: 'sid-rd', text: '重绘那条', turnId: 'rd-' + outcome });
        await gate;
        return outcome === 'ok' ? { ok: true } : { ok: false, error: '起不来' };
      }
      return { ok: true };
    } };
    const run = help.runAction('restart-resend', { card: old.card, window: win, ipcRenderer: ipc, confirm: async () => true });
    await wait(5);
    release();
    assert.equal(await run, outcome === 'ok');
    if (outcome === 'ok') { assert.equal(fresh.button.textContent, '已重启并重发'); assert.equal(fresh.button.disabled, true); }
    else { assert.equal(fresh.button.textContent, '重发失败，点此再试'); assert.equal(fresh.button.disabled, false); }
  }
});

test('两个入口认同一条：带图片附件时按会话记录里的原文（含图片路径）比对，与重发条里的原文一致；卡片上显示的附件小标不参与', () => {
  const text = '看看这张图 D:/pics/a.png';
  const user = { classList: { contains: c => ['turn-card', 'user'].includes(c) }, dataset: { turnId: 'u-att' },
    querySelector: () => ({ innerText: '看看这张图\na.png（图片）' }), previousElementSibling: null };
  const button = { textContent: '重启会话并重发', disabled: false };
  const card = { dataset: { sessionId: 'sid-att', turnId: 'a-att' }, previousElementSibling: user, querySelector: () => button };
  button.closest = () => card;
  const win = { _sessionTurns: new Map([['u-att', { role: 'user', text, attachments: [{ type: 'localImage', path: 'D:/pics/a.png' }] }]]) };
  assert.equal(help.markResentByText({ document: { querySelectorAll: () => [button] }, window: win, sessionId: 'sid-att', text }), 1);
  assert.equal(button.textContent, '已重发');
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
