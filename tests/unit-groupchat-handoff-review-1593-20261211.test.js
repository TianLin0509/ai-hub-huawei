'use strict';
// #1593 审查返工（#1447「文件交接后补正文即记已完成」）：
// P0-1 成员还在写时文件先到，不能提前记「已完成」；清空文件要退回。
// P0-2 真交接后卡片落终态，不停在「思考中…」「等待开始」；交付流末阶段交接不算被抢占。
// P0-3 「打开回答文件」只认轮次与成员，路径由主进程查并限定在任务目录里的普通文件。
// P1-1 同轮重发复用同一份回答文件，旧尝试的正文不能替新尝试记「已完成」。
// P1-2 整轮状态、实时推送和整轮收尾都按升格后的「已完成」往外发。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { EventEmitter } = require('node:events');
const delay = require('node:timers/promises').setTimeout;
const A = require('../core/group-answer-files'), gc = require('../core/group-chat-orchestrator');
const CardState = require('../renderer/groupchat-answer-card-state');
const { registerGroupchatQueryIpc } = require('../main/ipc/groupchat-query-handlers');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm13-1593-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = gc.getOrchestrator(dir, 'room-1593');
  const begun = orch.beginTurn('写 8 步');
  const runId = begun?.runId || orch.state.activeRun?.runId;
  const prompt = (sid = 's1') => orch.recordTurnPrompt(1, sid, '写 8 步', { runId, memberId: 'm1' }).attemptId;
  const add = (sid = 's1', member = 'm1', extra = {}) => {
    const e = A.entryFor({ dataDir: dir, meetingId: 'room-1593', turnNum: 1, memberId: member, answerId: 'run-1593' });
    fs.mkdirSync(e.dir, { recursive: true }); orch.registerAnswerFile(1, sid, { ...e, writer: 'member', ...extra }); return e;
  };
  const msg = (sid = 's1') => orch.state.messages.find(m => m.sid === sid && m.role === 'assistant');
  return { dir, orch, prompt, add, msg, runId };
}
const MEMBERS = { s1: { sid: 's1', memberId: 'm1', displayLabel: '成员 1' } };

test('P0-1 成员还在写、回答文件先到：不记已完成，卡片仍在跑；清空文件也不会残留已完成', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att = prompt(); const e = add();
  fs.writeFileSync(e.ready, '第 1 步（还在写后续 7 步）');
  A.reconcile(orch);
  assert.notEqual(msg().status, 'completed');
  assert.notEqual(orch.getAttempt(att).status, 'handed_off');
  assert.equal(CardState.memberRunning(orch.state, msg()), true);
  fs.writeFileSync(e.ready, '');
  A.reconcile(orch);
  assert.notEqual(msg().status, 'completed');
});

test('P0-1 真交接后文件补上正文记已完成；文件随后被清空退回「文件已交接」', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att = prompt(); const e = add();
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', attemptId: att, memberId: 'm1', speaker: '成员 1' });
  assert.equal(msg().status, 'handed_off');
  fs.writeFileSync(e.ready, '完整答案');
  A.reconcile(orch);
  assert.equal(msg().status, 'completed');
  fs.writeFileSync(e.ready, '');
  A.reconcile(orch);
  assert.equal(msg().status, 'handed_off');
});

test('P1-1 同轮重发复用回答文件：旧尝试的正文不能让新尝试的交接记成已完成（整轮结算）', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att1 = prompt(); const e = add();
  fs.writeFileSync(e.ready, '旧尝试的半截错误答案');
  A.reconcile(orch);
  orch.completeTurn(1, '写 8 步', [{ sid: 's1', status: 'interrupted', text: '', attemptId: att1 }], MEMBERS);
  const att2 = prompt(); add();
  orch.completeTurn(1, '写 8 步', [{ sid: 's1', status: 'handed_off', text: '', attemptId: att2 }], MEMBERS);
  assert.equal(msg().status, 'handed_off');
  assert.equal(orch.state.turns.find(x => x.n === 1).byStatus.s1, 'handed_off');
});

test('P1-1 同轮重发复用回答文件：单成员先结算（patchTurnResult）同样不记已完成', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att1 = prompt(); const e = add();
  fs.writeFileSync(e.ready, '旧尝试的半截错误答案');
  A.reconcile(orch);
  orch.patchTurnResult(1, 's1', { text: '', status: 'interrupted', attemptId: att1, memberId: 'm1' });
  const att2 = prompt(); add();
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', attemptId: att2, memberId: 'm1' });
  assert.equal(msg().status, 'handed_off');
});

test('P1-1 新尝试自己改写了回答文件再交接：记已完成', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att1 = prompt(); const e = add();
  fs.writeFileSync(e.ready, '旧答案');
  A.reconcile(orch);
  orch.patchTurnResult(1, 's1', { text: '', status: 'interrupted', attemptId: att1, memberId: 'm1' });
  const att2 = prompt(); add();
  fs.writeFileSync(e.ready, '新尝试的完整答案');
  A.reconcile(orch);
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', attemptId: att2, memberId: 'm1' });
  assert.equal(msg().status, 'completed');
  assert.equal(msg().content, '新尝试的完整答案');
});

test('P1-2 交接后文件已补正文：整轮状态记已完成，不再报「文件已交接」', t => {
  const { orch, prompt, add } = setup(t);
  const att = prompt(); const e = add();
  fs.writeFileSync(e.ready, '整轮答案');
  A.reconcile(orch);
  orch.completeTurn(1, '写 8 步', [{ sid: 's1', status: 'handed_off', text: '', attemptId: att }], MEMBERS);
  assert.equal(orch.state.turns.find(x => x.n === 1).byStatus.s1, 'completed');
  assert.equal(orch.state.activeRun.status, 'completed');
});

test('P0-2 真交接、整轮未结算：卡片落「阶段文件已交付」，不停在「思考中」', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att = prompt(); const e = add();
  fs.writeFileSync(e.ready, '写过又清空'); A.reconcile(orch); fs.writeFileSync(e.ready, ''); A.reconcile(orch); // 回答文件落过盘
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', attemptId: att, memberId: 'm1', speaker: '成员 1' });
  const state = { ...orch.state, currentMode: 'group', currentTurn: 1, _partialBy: { s1: { status: 'handed_off', text: '' } } };
  const p = CardState.plan({ message: msg(), state });
  assert.equal(p.running, false);
  assert.equal(p.statusText, '阶段文件已交付');
  assert.equal(p.body, 'handedOff');
  assert.ok(p.exposed.includes('openAnswerFile'));
});

test('P0-2 本轮已按交接结算、轮次仍在进行：标题不写「等待开始」，「提取」照旧给', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att = prompt(); const e = add();
  fs.writeFileSync(e.ready, '写过又清空'); A.reconcile(orch); fs.writeFileSync(e.ready, ''); A.reconcile(orch); // 回答文件落过盘
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', attemptId: att, memberId: 'm1', speaker: '成员 1' });
  const state = { ...orch.state, turns: [{ n: 1, byStatus: { s1: 'handed_off' } }], currentMode: 'group', currentTurn: 1 };
  const p = CardState.plan({ message: msg(), state });
  assert.equal(p.statusText, '阶段文件已交付');
  assert.ok(p.exposed.includes('extract'));
});

test('P2-1 交付流按读到的那份文件给路径（需返工的给返工文件）', () => {
  const entry = { kind: 'delivery', ready: 'D:/x/已交付.md', rework: 'D:/x/需返工.md', blocked: 'D:/x/受阻.md', draft: 'D:/x/草稿.md' };
  const message = { id: 'a1', sid: 's1', turnNum: 1, status: 'handed_off', content: '', answer: { state: 'delivered', outcome: 'rework', readError: 'x' } };
  const state = { currentMode: 'idle', turns: [{ n: 1, byStatus: { s1: 'handed_off' } }], answerFiles: { 1: { s1: entry } } };
  // 带 answer 时 running 恒为 false；handedOffEmpty 只看状态与正文
  assert.equal(CardState.plan({ message, state }).answerFilePath, entry.rework);
});

function ipcFixture(t) {
  const f = setup(t);
  const handlers = {};
  registerGroupchatQueryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    getHubDataDir: () => f.dir, groupchat: { getOrchestrator: () => f.orch }, transcriptTap: {},
  });
  const open = (sid = 's1') => handlers['groupchat:open-answer-file']({}, { meetingId: 'room-1593', turnNum: 1, sid });
  return { ...f, open };
}

test('P0-3 打开回答文件：主进程按登记给出任务目录里的普通文件；文件还没生成时报错', t => {
  const f = ipcFixture(t); f.prompt(); const e = f.add();
  const missing = f.open();
  assert.equal(missing.ok, false);
  assert.match(missing.error, /还没有生成/);
  fs.writeFileSync(e.ready, '答案');
  const got = f.open();
  assert.equal(got.ok, true);
  assert.equal(got.path, e.ready);
  assert.equal(f.open('不存在的成员').ok, false);
});

test('P0-3 回答文件被换成指向任务目录外的目录联结或软链：拒绝打开', t => {
  const f = ipcFixture(t); f.prompt(); const e = f.add();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'm13-1593-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.md'), '机密');
  fs.symlinkSync(outside, e.ready, 'junction');
  const viaJunction = f.open();
  assert.equal(viaJunction.ok, false);
  fs.unlinkSync(e.ready);
  // 成员目录整体被换成目录联结：文件本身是普通文件，但真实位置已在任务目录外
  fs.rmSync(e.dir, { recursive: true, force: true });
  fs.symlinkSync(outside, e.dir, 'junction');
  fs.writeFileSync(path.join(outside, '回答.md'), '外部文件');
  const viaDir = f.open();
  assert.equal(viaDir.ok, false);
  assert.match(viaDir.error, /重定向/);
});

test('P0-3 按钮不带路径，点击委托只认操作区按钮、排除成员正文', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/meeting-room.js'), 'utf8');
  const tpl = src.split('\n').find(line => line.includes('openAnswerFile: p.answerFilePath'));
  assert.ok(tpl && !tpl.includes('escapeHtml(p.answerFilePath)'), '按钮不再把路径写进属性');
  assert.match(tpl, /data-gc-open-answer-file="\$\{sid\}"/);
  const at = src.indexOf("const answerFileBtn = _closestInPanel(");
  const handler = src.slice(at, at + 1200);
  assert.match(handler, /\.gc-journal-actions button\.mr-gc-open-answer-btn/);
  assert.match(handler, /closest\('\.mr-gc-md'\)/);
  assert.match(handler, /groupchat:open-answer-file/);
  assert.doesNotMatch(handler, /getAttribute\('data-gc-open-answer-file'\)\s*;\s*\n\s*try \{\s*\n\s*const r = typeof window\.openPathInHub === 'function' \? await window\.openPathInHub\(filePath/);
});

// ---- 派发层：交付流末阶段交接不算被抢占；实时推送按升格后的状态 ----
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { AcpSession } = require('../core/acp-session');
async function until(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(3); }
  assert.fail('condition did not arrive');
}
function dispatchFixture(t, opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm13-1593-disp-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sid = 'card1';
  const session = { id: sid, kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', status: 'idle' };
  const meeting = { id: 'room', groupChat: true, subSessions: [sid], participants: [0],
    slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }], ...opts };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {} });
  const native = new AcpSession({ id: sid, cwd: dataDir, kind: 'codeagent' });
  native.ready = Promise.resolve();
  native.threadId = 'thread';
  native.apply({ type: 'snapshot', thread: { id: native.threadId, status: { type: 'idle' }, turns: [] } });
  const requests = [], events = [];
  native.client = { request(method, params) {
    return new Promise((resolve, reject) => requests.push({ text: params.prompt[0].text, resolve, reject }));
  }, fail(error) { throw error; } };
  native.on('lifecycle', event => tap.emit(event.type, event));
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: () => session, getNativeSession: () => native, getGroupChatReady: () => true,
  });
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {} },
    sendToRenderer(channel, event) { events.push({ channel, ...event }); },
  });
  const output = text => native.notification({ method: 'session/update', params: { sessionId: native.threadId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  return { sid, meeting, orch, dispatcher, requests, events, output };
}

test('P0-2 末阶段交接（handoffMeetingTurn）收尾不算被抢占，前端照常清理这一轮', async t => {
  const f = dispatchFixture(t, { scene: 'dev' });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '交付这一步' });
  await until(() => f.requests.length === 1);
  f.output('阶段文件已写好');
  f.dispatcher.handoffMeetingTurn(f.meeting.id);
  f.requests[0].resolve({ stopReason: 'end_turn' });
  const result = await pending;
  const done = f.events.find(e => e.channel === 'groupchat-turn-complete');
  assert.ok(done, '有整轮收尾事件');
  assert.equal(done.superseded, false);
  assert.equal(result.superseded, false);
});

test('P1-2 交接前回答文件已交付：实时推送与整轮收尾都发「已完成」和文件正文', async t => {
  const f = dispatchFixture(t, { scene: 'dev' });
  const pending = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '交付这一步' });
  await until(() => f.requests.length === 1);
  const entry = f.orch.answerFileFor(1, f.sid);
  entry.writer = 'member'; // 成员自己写回答文件（终端成员的常见路径），由文件监视读进来
  fs.writeFileSync(entry.ready, '阶段答案全文');
  A.reconcile(f.orch);
  f.dispatcher.handoffMeetingTurn(f.meeting.id);
  f.requests[0].resolve({ stopReason: 'end_turn' });
  await pending;
  const partial = f.events.filter(e => e.channel === 'groupchat-partial-update').pop();
  assert.equal(partial.status, 'completed');
  assert.equal(partial.text, '阶段答案全文');
  const done = f.events.find(e => e.channel === 'groupchat-turn-complete');
  assert.deepEqual(done.results.map(r => r.status), ['completed']);
  assert.equal(f.orch.state.activeRun.status, 'completed');
});

test('P1-2 「输入未提交」提示在成员已交接时清掉', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/meeting-room.js'), 'utf8');
  const line = src.split('\n').find(l => l.includes("next.sendStatus === 'stuck' &&"));
  assert.match(line, /'handed_off'/);
});

// ---- #1603 复审新 P1 ----
test('#1603 P1-A 上一次尝试已交接、同轮重发后新尝试还在写：回答文件先到不能记已完成', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att1 = prompt(); const e = add();
  orch.completeTurn(1, '写 8 步', [{ sid: 's1', status: 'handed_off', text: '', attemptId: att1 }], MEMBERS);
  assert.equal(msg().status, 'handed_off');
  const att2 = prompt(); add();
  fs.writeFileSync(e.ready, '新尝试第 1 步（还在写）');
  A.reconcile(orch);
  assert.notEqual(orch.getAttempt(att2).status, 'handed_off');
  assert.notEqual(msg().status, 'completed');
  assert.notEqual(orch.state.turns.find(x => x.n === 1).byStatus.s1, 'completed');
  // 新尝试真按交接结算后，文件正文是它自己交的：记已完成
  orch.patchTurnResult(1, 's1', { text: '', status: 'handed_off', attemptId: att2, memberId: 'm1' });
  assert.equal(msg().status, 'completed');
});

test('#1603 P1-B 成员还在写时回答文件被清空：卡片仍在跑，不落「阶段文件已交付」', t => {
  const { orch, prompt, add, msg } = setup(t);
  prompt(); const e = add();
  fs.writeFileSync(e.ready, '第 1 步');
  A.reconcile(orch);
  fs.writeFileSync(e.ready, '');
  A.reconcile(orch);
  assert.equal(msg().filePlaceholder, true);
  const p = CardState.plan({ message: msg(), state: { ...orch.state, currentMode: 'group', currentTurn: 1 } });
  assert.equal(p.running, true);
  assert.notEqual(p.statusText, '阶段文件已交付');
  assert.notEqual(p.body, 'handedOff');
  assert.ok(!p.exposed.includes('openAnswerFile'));
  assert.ok(!p.exposed.includes('extract'));
});

test('#1603 P1-C 编排群新一轮顶掉旧轮：旧轮收尾照旧报被抢占，不清新一轮的运行态', async t => {
  const f = dispatchFixture(t, { orchestration: { enabled: true } });
  const first = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第一轮' });
  await until(() => f.requests.length === 1);
  f.output('第一轮写到一半');
  const second = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二轮', fileHandoff: true });
  f.requests[0].resolve({ stopReason: 'end_turn' });
  const r1 = await first;
  await until(() => f.requests.length === 2);
  f.output('第二轮答案');
  f.requests[1].resolve({ stopReason: 'end_turn' });
  await second;
  const done = f.events.filter(e => e.channel === 'groupchat-turn-complete');
  assert.equal(r1.superseded, true);
  assert.equal(done.find(e => e.turnNum === r1.turnNum).superseded, true);
});

test('#1603 P2 「打开回答文件」查消息跳过过程汇报；按钮宽度按文字按钮', t => {
  const f = ipcFixture(t); f.prompt(); const e = f.add();
  fs.writeFileSync(e.ready, '答案');
  A.reconcile(f.orch);
  f.orch.state.messages.unshift({ role: 'assistant', sid: 's1', turnNum: 1, status: 'progress_update', content: 'UPDATE', answer: { state: 'draft' } });
  const entry = f.orch.answerFileFor(1, 's1'); entry.draft = path.join(e.dir, '草稿.md'); fs.writeFileSync(entry.draft, '草稿');
  assert.equal(f.open().path, e.ready);
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/groupchat-journal.css'), 'utf8');
  assert.match(css, /\.gc-journal-actions > \.mr-gc-open-answer-btn[^{]*\{[^}]*width:auto/);
});

test('316 冒烟：按交接结算但成员没写回答文件（只登记了路径）：卡片是「还没交」并给「提取」，不给「打开回答文件」', t => {
  const { orch, prompt, add, msg } = setup(t);
  const att = prompt(); add();
  orch.completeTurn(1, '写 8 步', [{ sid: 's1', status: 'handed_off', text: '', attemptId: att }], MEMBERS);
  const m = msg();
  assert.equal(m.status, 'handed_off');
  const p = CardState.plan({ message: m, state: orch.state });
  assert.equal(p.body, 'missing');
  assert.notEqual(p.statusText, '阶段文件已交付');
  assert.ok(p.exposed.includes('extract'));
  assert.ok(!p.exposed.includes('openAnswerFile'));
});
