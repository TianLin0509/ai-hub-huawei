'use strict';
// 负责人 #1106 / #1124 S15（cbf6fc750 真机 VDX 4/4）：CodeAgent 成员显式走终端承载（pty）、权限档 default，让它写文件。
// CodeAgent 在终端里弹出写文件的权限确认，群聊这一轮却在「思考中 / 等待时间较长 / 核对最终记录」之间来回跳，挂到被下一条抢占。
// 终端会话的「等你确认」只记在主进程的钩子记账里（main.js hubPetPtyWait ← PermissionRequest 钩子），不会写回 sessionManager。
// 这里用真实的记账（core/hub-pet/pty-wait.js createPtyWaitTracker，按 main.js 收到钩子时的同一调用喂事件）+ 真实 dispatcher 的
// 终端等待 / 结算链路；只把「往终端写」这一步换成成功回执。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const gc = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { createPtyWaitTracker } = require('../core/hub-pet/pty-wait');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(25); } };

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-pty-wait-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sid = 'ca-pty';
  const session = { id: sid, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'running', permissionMode: 'default' };
  const meeting = { id: 'room-pty', groupChat: true, subSessions: [sid], participants: [0], slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] };
  let streamed = '';
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {},
    getStreamingText: () => (streamed ? [{ type: 'text', text: streamed }] : []), getStreamingBlocks: () => [] });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: () => session, getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => true, getSessionBuffer: () => '', getGroupChatLastActivity: () => 0,
  });
  // 主进程的终端等待记账，与 main.js 同一个模块、同一种接法。
  const ptyWait = createPtyWaitTracker();
  const hook = (event, extra = {}) => ptyWait.note(sid, event, { at: Date.now(), ...extra });
  const events = [];
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer: (channel, event) => events.push({ channel, ...event }),
    getPtyInputWaiting: id => ptyWait.get(id), clearPtyInputWaiting: id => ptyWait.clear(id),
  });
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', () => Promise.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' }));
  t.after(() => { try { dispatcher.interruptMeetingTurn(meeting.id); } catch {} });
  const attemptOf = turnNum => Object.values(orch.state.attempts).filter(a => a.sid === sid && (!turnNum || Number(a.turnNum) === turnNum)).at(-1);
  const lastPartial = () => events.filter(e => e.channel === 'groupchat-partial-update' && e.sid === sid).at(-1);
  return { sid, session, meeting, tap, orch, dispatcher, hook, ptyWait, events, attemptOf, lastPartial, setStreamed: v => { streamed = v; } };
}

test('#1124 main.js 把钩子记账接给群聊派发（真机信号源）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /getPtyInputWaiting: sid => hubPetPtyWait\.get\(sid\)/);
  assert.match(src, /clearPtyInputWaiting: sid => hubPetPtyWait\.clear\(sid\)/);
  assert.match(src, /hubPetPtyWait\.note\(parsed\.sessionId, event,/, '收到钩子时记账（PermissionRequest 等）');
});

test('#1124 S15 权限确认钩子到达：这一轮几秒内落到「等你处理」+「打开 CLI」，已流出的正文保留；turn-pending 不把它改成「核对最终记录」；批准后回到 running、回答照常收进来', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '在当前目录写一个 a.txt' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.setStreamed('我先说明一下要写的内容，然后写文件。');
  // CodeAgent 在终端里弹出写文件的权限确认：主进程收到 PermissionRequest 钩子并记账。
  f.hook('permission-request', { toolName: 'Write', toolInput: { file_path: 'a.txt' } });
  const at = Date.now();
  await until(() => f.attemptOf()?.status === 'waiting', 5000);
  assert.ok(Date.now() - at < 3000, '几秒内落到等你处理');
  assert.equal(f.attemptOf().reason, 'terminal_input_waiting');
  assert.match(f.attemptOf().waitingText, /Write/);
  const pushed = f.lastPartial();
  assert.equal(pushed.status, 'waiting');
  assert.equal(pushed.reason, 'terminal_input_waiting', '原因随推送带给卡片');
  assert.equal(pushed.text, '我先说明一下要写的内容，然后写文件。', '权限框前已流出的正文保留');
  const card = require('../renderer/groupchat-answer-card-state');
  const view = card.plan({ message: { sid: f.sid, turnNum: 1, status: 'waiting', content: pushed.text }, state: { currentMode: 'group', currentTurn: 1 } });
  assert.equal(view.statusText, '等待你的回复');
  assert.ok(view.exposed.includes('openCli'), '有前置正文时「打开 CLI」仍在外面');
  assert.ok(!view.more.includes('openCli'));
  // 转录末尾停在工具调用：turn-pending → 核对最终记录。等你处理期间不改。
  f.tap.emit('turn-pending', { hubSessionId: f.sid, signalSource: 'transcript', reason: 'terminal_without_final_text', at: Date.now() });
  await sleep(1800);
  assert.equal(f.attemptOf().status, 'waiting', 'turn-pending 不覆盖等你处理');
  // 用户在终端里批准：工具跑完的钩子 → 回到 running。
  f.hook('tool-start', { toolName: 'Write', toolInput: { file_path: 'a.txt' } });
  f.hook('tool-complete', { toolName: 'Write' });
  await until(() => f.attemptOf()?.status === 'running', 5000);
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: '已写好 a.txt', completedAt: Date.now() });
  const result = await turn;
  assert.equal(result.results.find(r => r.sid === f.sid).text, '已写好 a.txt');
});

test('#1124 跨轮：第 1 轮停在权限确认后被停止，第 2 轮不会因上一轮的记账误进「等你处理」', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '写 a.txt' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  f.hook('permission-request', { toolName: 'Write' });
  await until(() => f.attemptOf(1)?.status === 'waiting', 5000);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await first;
  // 终端里按 ESC 不发收尾钩子：模拟记账仍在（停止时 Hub 已清，这里再写回一条旧记录，验证按本轮开始时间过滤）。
  f.ptyWait.note(f.sid, 'permission-request', { at: Date.now() - 60_000, toolName: 'Write' });
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '换个问题' });
  await until(() => f.attemptOf(2));
  await sleep(2000);
  assert.notEqual(f.attemptOf(2).status, 'waiting', '第 2 轮不误进等你处理');
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: '第二个回答', completedAt: Date.now() });
  const result = await second;
  assert.equal(result.results.find(r => r.sid === f.sid).text, '第二个回答');
});

test('#1131 卡片：成员先说了一句再停在终端里等你处理，「打开 CLI」不被收进「更多」；正常答完的有正文卡片仍收在「更多」', () => {
  const card = require('../renderer/groupchat-answer-card-state');
  const waiting = card.plan({ message: { sid: 'ca-pty', turnNum: 1, status: 'waiting', content: '我先说明一下要写的内容。' }, state: { currentMode: 'group', currentTurn: 1 } });
  assert.ok(waiting.exposed.includes('openCli'), JSON.stringify(waiting.exposed));
  assert.ok(!waiting.more.includes('openCli'));
  const done = card.plan({ message: { sid: 'ca-pty', turnNum: 1, status: 'completed', content: '写好了。' }, state: { currentMode: 'idle', currentTurn: 1 } });
  assert.ok(!done.exposed.includes('openCli'));
  assert.ok(done.more.includes('openCli'));
});

test('#1131 终端 Codex 的运行真值没有时间戳时不算本轮的等待（不放行旧状态）', { timeout: 30000 }, async t => {
  const f = fixture(t);
  f.session.runtimeTruth = { state: 'waiting', source: 'codex-permission-request', evidence: '旧的等待' };
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '问个问题' });
  await until(() => f.attemptOf(1));
  await sleep(2000);
  assert.notEqual(f.attemptOf(1).status, 'waiting');
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: '回答', completedAt: Date.now() });
  await turn;
});
