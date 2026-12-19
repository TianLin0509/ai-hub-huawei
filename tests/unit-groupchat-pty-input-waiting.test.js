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

// 普通讨论里，成员原本为交回“150分钟”也会请求写文件。复用真实发送前的回执准备和结算流程。
async function terminalAnswer(t, { kind = 'codeagent', room = {}, existing = '', task = '', stop = false, workflowRun, args } = {}) {
  const watcher = require('../core/group-chat-watcher');
  const init = watcher.init;
  let prepare, sent;
  t.mock.method(watcher, 'init', deps => {
    prepare = deps.prepareGroupAnswer;
    init(deps);
  });
  const f = fixture(t);
  Object.assign(f.meeting, { scene: 'general', ...room });
  f.session.kind = kind;
  f.meeting.slotSpecs[0].kind = kind.replace(/-resume$/, '');
  watcher.sendToPty.mock.mockImplementation(async (sid, text, _kind, options) => {
    sent = prepare(options.groupAnswer, sid, text, f.session, null).prompt;
    return { ok: true, sendStatus: 'ok', acknowledgementSource: 'stop_hook' };
  });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    workflowRun, squadMember: workflowRun?.kind === 'squad',
    userInput: task || '这是发布前演练。评审从上午9点持续到11点30分，一共几分钟？只回答代号 T2 和阿拉伯数字结果及单位，不用查资料，直接在本群回答，不联网，不联系群外人员。',
    ...args,
  });
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  const entry = f.orch.answerFileFor(1, f.sid);
  if (stop) {
    f.setStreamed('我先来计算');
    f.dispatcher.interruptMeetingTurn(f.meeting.id);
    await pending;
    return { f, entry };
  }
  if (existing) fs.writeFileSync(entry.ready, existing, 'utf8');
  const answer = 'T2 150分钟';
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: answer, completedAt: Date.now() });
  const result = await pending;
  assert.equal(result.results[0].status, 'completed');
  require('../core/group-answer-files').reconcile(f.orch);
  assert.equal(fs.readFileSync(entry.ready, 'utf8').trim(), existing || answer);
  assert.equal(f.orch.state.turns[0].by[f.sid], existing || answer);
  return { sent, entry, f };
}

function resend(f) {
  return f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: f.orch.state.messages.find(m => m.role === 'user').content,
    targetMemberIds: ['m1'], reuseTurnNum: 1, appendUserMessage: false, dispatchMode: 'retry',
    turnTimeoutMs: 10 * 60 * 1000,
  });
}

for (const second of ['T2 150分钟（2小时30分）', 'T2 150分钟']) {
  test('普通讨论从已完成卡片重新发送，原稿仍可保留，新答为 ' + second, async t => {
    const { f, entry } = await terminalAnswer(t);
    const oldPath = entry.ready;
    const msg = f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === f.sid);
    const card = require('../renderer/groupchat-answer-card-state').plan({ message: msg, state: f.orch.state });
    assert.equal(card.retry, 'resend');
    const retry = resend(f);
    await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
    const prior = entry.runId;
    f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: second, completedAt: Date.now() });
    const result = await retry;
    assert.equal(result.results[0].status, 'completed');
    require('../core/group-answer-files').reconcile(f.orch);
    assert.equal(f.orch.state.turns[0].by[f.sid], second);
    const current = f.orch.answerFileFor(1, f.sid);
    assert.notEqual(current.runId, prior);
    assert.equal(current.answerId, current.runId);
    assert.equal(f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === f.sid).content, second);
    const newPath = current.ready;
    assert.notEqual(newPath, oldPath);
    assert.equal(fs.readFileSync(oldPath, 'utf8').trim(), 'T2 150分钟');
    assert.equal(fs.readFileSync(newPath, 'utf8').trim(), second);
    assert.equal(f.orch.state.messages.filter(m => m.role === 'user').length, 1);
  });
}

test('普通讨论重发中途停止，保留原来的回答文件和可见正文', async t => {
  const { f, entry } = await terminalAnswer(t);
  const original = f.orch.state.turns[0].by[f.sid];
  const originalRun = entry.runId;
  const retry = resend(f);
  await until(() => f.dispatcher.getActiveWatchers().has(f.sid));
  assert.notEqual(f.orch.answerFileFor(1, f.sid).runId, originalRun);
  f.dispatcher.interruptMeetingTurn(f.meeting.id);
  await retry;
  assert.equal(fs.readFileSync(entry.ready, 'utf8').trim(), original);
  const msg = f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === f.sid);
  assert.equal(msg.content, original);
  assert.equal(f.orch.answerFileFor(1, f.sid).ready, entry.ready);
});

test('普通讨论在中途停止后不交半段，点提取可把本轮完整记录写入卡片', async t => {
  const { f, entry } = await terminalAnswer(t, { stop: true });
  assert.equal(fs.existsSync(entry.ready), false);
  const handlers = {};
  const full = 'T2 150分钟';
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    dispatchGroupChatTurn: f.dispatcher.dispatchGroupChatTurn, getHubDataDir: () => f.orch.hubDataDir,
    getActiveWatchers: f.dispatcher.getActiveWatchers, groupchat: { getOrchestrator: () => f.orch },
    groupChatWatcher: { extractStreamingText: () => null }, meetingManager: { getMeeting: () => f.meeting },
    sendToRenderer() {}, sessionManager: { getSession: () => f.session },
    transcriptTap: { extractLatestTurn: async () => ({ text: full, source: 'transcript', extractMode: 'final_answer' }) },
  });
  const result = await handlers['groupchat-manual-extract']({}, { meetingId: f.meeting.id, sid: f.sid, turnNum: 1, answerFileFallback: 'transcript' });
  assert.equal(result.mode, 'answer_file_from_transcript');
  assert.equal(fs.readFileSync(entry.ready, 'utf8').trim(), full);
  assert.equal(f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === f.sid).content, full);
});

test('普通讨论的 CodeAgent 终端只交正文，按原流程保存到本轮回答', async t => {
  const { sent, entry } = await terminalAnswer(t);
  assert.doesNotMatch(sent, /把本轮最终回答写入/);
  assert.ok(!sent.includes(entry.ready));
  assert.match(sent, /请把完整回答写在最后/);
});

test('普通讨论恢复后仍直接交正文，保留用户的文件任务和已写回的更正', async t => {
  const task = '请将演练时长写入会议纪要.md，并在群里回复。';
  const { sent } = await terminalAnswer(t, { kind: 'codeagent-resume', existing: 'T2 更正后的原稿', task });
  assert.ok(sent.includes(task));
  assert.doesNotMatch(sent, /把本轮最终回答写入/);
});

for (const [name, options] of [
  ['明确指定文件', { room: { answerSource: 'file' } }],
  ['开发场景', { room: { scene: 'dev' } }],
  ['编排群', { room: { orchestration: { enabled: true, memberId: 'm1' } } }],
  ['小队分工', { workflowRun: { kind: 'squad', runId: 'squad-1', stepIndex: 1, attempt: 1 } }],
  ['其他终端成员', { kind: 'claude' }],
]) {
  test('普通讨论的正文规则不代替文件交答 · ' + name, async t => {
    const { sent, entry } = await terminalAnswer(t, options);
    assert.ok(sent.includes(entry.ready));
    assert.match(sent, /把本轮最终回答写入/);
  });
}

// 使用小队引擎实际下发的成员任务、验收、重发参数，只有完整的小队派工才适用。
function realSquadArgs(leg) {
  const P = require('../core/squad-protocol');
  const work = { memberId: 'm1', label: '评审', task: '评审从9点到11点30分，请核算总分钟数。' };
  const member = leg === '成员', resume = leg === '队长重发';
  const input = member ? P.dispatchNote(work) : resume ? 'Hub 重发给负责人' : P.handbackPrompt([{ ...work, memberId: 'm2', ok: true }]);
  return {
    targetMemberIds: ['m1'], appendUserMessage: false, dispatchMode: 'squad', userInput: input,
    perMemberInput: member ? { m1: P.memberPrompt(work.task) } : resume ? { m1: P.resumePrompt(work.task) } : undefined,
    workflowRun: { kind: member ? 'squad' : 'squad-notice', stepIndex: member ? 1 : resume ? 80 : 91,
      attempt: resume ? 2 : 1, runId: member ? 'squad-42-1' : resume ? 'squad-42-0-resume-1' : 'squad-42-1-back' },
  };
}
for (const leg of ['成员', '队长验收', '队长重发']) {
  test('小队终端由群聊保存正文 · ' + leg, async t => {
    const args = realSquadArgs(leg);
    const { sent, entry } = await terminalAnswer(t, { args, kind: leg === '队长重发' ? 'codeagent-resume' : 'codeagent' });
    assert.ok(sent.includes(args.perMemberInput?.m1 || args.userInput));
    assert.ok(!sent.includes(entry.ready), '不要求为汇报写回执文件');
    assert.match(sent, /请把完整回答写在最后/);
  });
}
for (const [name, options] of [
  ['指定写回答文件', { room: { answerSource: 'file' } }],
  ['开发场景', { room: { scene: 'dev' } }],
  ['其他终端', { kind: 'claude' }],
  ['非小队调度', { args: { ...realSquadArgs('成员'), dispatchMode: 'group' } }],
  ['非小队流程', { args: { ...realSquadArgs('成员'), workflowRun: { kind: 'workflow', runId: 'flow', stepIndex: 1, attempt: 1 } } }],
]) {
  test('小队终端仍保留原交付方式 · ' + name, async t => {
    const { sent, entry } = await terminalAnswer(t, { args: realSquadArgs('成员'), ...options });
    assert.ok(sent.includes(entry.ready));
  });
}

// 走真实卡片回落链路，仅拦下最后一步终端输入。缺 “未发出” 的确定证据时绝不重投。
for (const [label, explicit, permission, confirmed] of [
  ['默认群聊', false, 'default', true],
  ['明确文件', true, 'default', true],
  ['允许编辑', false, 'acceptEdits', true],
  ['投递状态不明', false, 'default', false],
]) {
  test('群聊卡片改用终端 · ' + label, async t => {
    const watcher = require('../core/group-chat-watcher');
    const captureInit = watcher.init, realSend = watcher.sendToPty;
    const preparing = [], handed = [];
    let current;
    t.mock.method(watcher, 'init', deps => {
      current = deps.sessionManager;
      const prepare = deps.prepareGroupAnswer;
      captureInit({ ...deps, prepareGroupAnswer(args, sid, prompt, session, native, ...details) {
        const x = prepare(args, sid, prompt, session, native, ...details);
        preparing.push([!!native, x?.prompt?.includes('把本轮最终回答写入'), x?.prompt?.includes('本轮群聊回执由 Hub 保存'), x?.prompt?.includes('请把完整回答写在最后')]);
        // 在真实终端写入前截住，只验证下发的正文；不送外部消息。
        return native ? x : null;
      } });
    });
    const f = fixture(t);
    Object.assign(f.meeting, { scene: 'general', ...(explicit ? { answerSource:'file' } : {}) });
    f.session.permissionMode = permission;
    const native = { isCliProvider: false, async send(prompt) {
      handed.push(prompt.includes('把本轮最终回答写入'));
      throw Object.assign(new Error('未发出，改回终端'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: confirmed });
    } };
    current.waitServeFallback = async () => {
      f.session.codeagentRunMode='pty'; f.session.runtimeBackend='pty'; f.session.channel='pty';
      current.getNativeSession=()=>null;
      return true;
    };
    watcher.sendToPty.mock.mockImplementation(async (sid, text, kind, opts) => {
      Object.assign(f.session, { codeagentRunMode:'serve', runtimeBackend:'acp', channel:'structured', codeagentMemberCard:true });
      current.getNativeSession=()=>native;
      return realSend(sid, text, kind, opts);
    });
    await f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {userInput:'只答评审时长，9点到11点半共多少分钟？',targetMemberIds:['m1'],turnTimeoutMs:1000});
    assert.deepEqual(handed, [explicit]);
    assert.equal(preparing.length, confirmed ? 2 : 1);
    const plain = !explicit && permission === 'default';
    if (confirmed) assert.deepEqual(preparing[1], [false, !plain, plain, plain]);
  });
}

test('群聊卡片改用终端后完整结算：默认权限口头回答落盘并更新卡片', async t => {
  const watcher = require('../core/group-chat-watcher');
  const captureInit = watcher.init, realSend = watcher.sendToPty;
  const prompts = [];
  let current, activeReceipt;
  t.mock.method(watcher, 'init', deps => {
    current = deps.sessionManager;
    const prepare = deps.prepareGroupAnswer;
    captureInit({ ...deps, prepareGroupAnswer(args, sid, prompt, session, native, ...details) {
      const prepared = prepare(args, sid, prompt, session, native, ...details);
      if (prepared) prompts.push({ native: !!native, prompt: prepared.prompt });
      // 仅在转终端完成真实 prepareGroupAnswer 后，模拟终端已接收提交，接着跑真实结算落盘链路。
      if (!native && activeReceipt) activeReceipt.resolved = true;
      return prepared;
    } });
  });
  const f = fixture(t);
  Object.assign(f.meeting, { scene: 'general' });
  f.session.permissionMode = 'default';
  const native = { isCliProvider: false, async send() {
    throw Object.assign(new Error('未发出，改回终端'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: true });
  } };
  current.waitServeFallback = async () => {
    delete f.session.codeagentRunMode;
    delete f.session.runtimeBackend;
    delete f.session.channel;
    current.getNativeSession = () => null;
    return true;
  };
  watcher.sendToPty.mock.mockImplementation(async (sid, text, kind, opts) => {
    Object.assign(f.session, { codeagentRunMode: 'serve', runtimeBackend: 'acp', channel: 'structured', codeagentMemberCard: true });
    current.getNativeSession = () => native;
    activeReceipt = opts.submissionReceipt || { resolved: false, status: 'ok', acknowledgement: { source: 'stop_hook' } };
    return realSend(sid, text, kind, { ...opts, submissionReceipt: activeReceipt });
  });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, {
    userInput: '只答评审时长，9点到11点半共多少分钟？', targetMemberIds: ['m1'], turnTimeoutMs: 5000,
  });
  await until(() => prompts.length === 2 && f.dispatcher.getActiveWatchers().has(f.sid), 5000);
  assert.equal(prompts[0].native, true);
  assert.equal(prompts[1].native, false);
  assert.doesNotMatch(prompts[1].prompt, /把本轮最终回答写入/);
  assert.match(prompts[1].prompt, /本轮群聊回执由 Hub 保存/);
  f.tap.emit('turn-complete', { hubSessionId: f.sid, signalSource: 'stop_hook', text: 'T2 150分钟', completedAt: Date.now() });
  const result = await pending;
  assert.equal(result.results[0].status, 'completed');
  const entry = f.orch.answerFileFor(1, f.sid);
  require('../core/group-answer-files').reconcile(f.orch);
  assert.equal(fs.readFileSync(entry.ready, 'utf8').trim(), 'T2 150分钟');
  assert.equal(f.orch.state.turns[0].by[f.sid], 'T2 150分钟');
  const card = f.orch.state.messages.find(m => m.role === 'assistant' && m.sid === f.sid && Number(m.turnNum) === 1);
  assert.equal(card?.content, 'T2 150分钟');
});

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
