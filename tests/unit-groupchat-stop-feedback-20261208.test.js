'use strict';
// 群聊「停止」相关的三处体验缺口（2026-12-08 负责人 #544，m18 跑 G7 发现）：
// 1. 停下的卡片写清原因：用户停止的写「已停止：你停止了这一轮」；没有输出写「停止前没有输出内容」；半截正文标「未完成」。
// 2. Claude 结构化成员停止：等引擎确认期间写「正在停止…」；引擎迟迟不确认时按「已停止（没收到确认，稍后可重新发送）」收尾。
// 3. 排队的这条在等唤醒（不是等上一条）时，气泡写「正在唤醒成员…」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Card = require('../renderer/groupchat-answer-card-state');
const { getOrchestrator } = require('../core/group-chat-orchestrator');
const { createClaudeNativeWatcher } = require('../core/claude-native-watcher');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const cardPlan = (message, opts = {}) => Card.plan({ message: { sid: 's1', turnNum: 1, attemptId: 'a1', ...message }, opts,
  state: { turns: [{ n: 1, byStatus: { s1: message.status } }] } });

test('1 停下的卡片：用户停止写原因，没有输出写「停止前没有输出内容」，按钮照旧', () => {
  const empty = cardPlan({ status: 'interrupted', stopReason: 'user_interrupt', content: '' });
  assert.equal(empty.statusText, '已停止：你停止了这一轮');
  assert.equal(empty.body, 'failure');
  assert.equal(empty.failureText, '停止前没有输出内容');
  assert.equal(empty.retry, 'resend', '重新发送照旧收在「更多」');
  assert.deepEqual(empty.exposed, ['extract', 'openCli'], '外露按钮照旧，不因补了说明就露出「重试」');
  const other = cardPlan({ status: 'interrupted', stopReason: 'workflow_stop', content: '' });
  assert.equal(other.statusText, '已停止：工作流已停止', '别的原因停下的写出原因');
  assert.equal(cardPlan({ status: 'interrupted', content: '' }).statusText, '已停止', '没记原因的照旧');
  assert.equal(cardPlan({ status: 'interrupted', failure: { code: 'hub_restart_interrupted' }, content: '' }).statusText, '已中断', '重启类照旧');
});

test('1 停下的卡片有半截正文：标成「停止前的部分内容（未完成）」，不冒充完整回答', () => {
  const partial = cardPlan({ status: 'interrupted', stopReason: 'user_interrupt', content: '写到一半的' });
  assert.equal(partial.body, 'text');
  assert.equal(partial.partial, true);
  assert.equal(cardPlan({ status: 'completed', content: '完整回答' }).partial, false);
  const src = read('renderer/meeting-room.js');
  assert.ok(src.includes("p.partial ? '<div class=\"mr-gc-empty-placeholder\">停止前的部分内容（未完成）</div>'"), '渲染时在正文前标出');
  assert.ok(src.includes('failure: p.failureText || failureText,'), '没有输出时正文用卡片状态给的说明');
});

test('1 停下的原因落盘：成员结果 interrupted 带原因时消息记 stopReason，换成别的结果时清掉', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = getOrchestrator(dir, 'room-stop-' + Math.random().toString(36).slice(2, 8));
  const { turnNum } = orch.beginTurn('问题');
  orch.patchTurnResult(turnNum, 's1', { text: '', status: 'interrupted', statusReason: 'user_interrupt' });
  const msg = () => orch.state.messages.find(m => m.role === 'assistant' && m.sid === 's1');
  assert.equal(msg().stopReason, 'user_interrupt');
  assert.equal(msg().statusReason, undefined, 'statusReason 仍只给报错用');
  orch.patchTurnResult(turnNum, 's1', { text: '后来的回答', status: 'completed' });
  assert.equal(msg().stopReason, undefined);
});

// 修复前停止后永远不收尾：给等待加上限，超时按失败报出来而不是挂住整组测试。
const within = (promise, ms = 3000) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('卡片一直停在进行中')), ms).unref())]);

function fakeClaude() {
  const driver = new EventEmitter();
  driver.records = new Map([['sub-1', { status: 'running', accepted: true, started: true, userMessageId: 'u1' }]]);
  driver.runtime = { reason: null, requests: [] };
  driver.transcript = () => [];
  return driver;
}

test('2 Claude 成员停止：引擎迟迟不确认，按「已停止（没收到确认）」收尾，不一直停在进行中', async () => {
  const driver = fakeClaude();
  const watcher = createClaudeNativeWatcher(driver, { sid: 's1', label: 'Claude', submissionId: 'sub-1', attemptId: 'sub-1', stopConfirmMs: 60 });
  const waiting = watcher.wait();
  assert.equal(watcher.interrupt('', 'user_interrupt'), undefined, '协议停止仍由调度器发');
  const result = await within(waiting);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.reason, 'stop_unconfirmed');
  assert.equal(cardPlan({ status: 'interrupted', stopReason: result.reason, content: '' }).statusText, '已停止：没收到确认，稍后可重新发送');
});

test('2 Claude 成员停止：引擎确认停下时按群聊的停止原因收尾；等确认期间卡片写「正在停止…」', async () => {
  const driver = fakeClaude();
  const watcher = createClaudeNativeWatcher(driver, { sid: 's1', label: 'Claude', submissionId: 'sub-1', attemptId: 'sub-1', stopConfirmMs: 5000 });
  const waiting = watcher.wait();
  watcher.interrupt('', 'user_interrupt');
  driver.runtime.reason = '已中断';
  driver.records.get('sub-1').status = 'interrupted';
  driver.emit('state');
  const result = await within(waiting);
  assert.equal(result.reason, 'user_interrupt');
  const stopping = Card.plan({ message: { sid: 's1', turnNum: 1, attemptId: 'a1', status: 'thinking', content: '' }, opts: { stopping: true }, state: { turns: [] } });
  assert.equal(stopping.statusText, '正在停止…');
  assert.equal(stopping.cursor, false);
  assert.ok(read('renderer/meeting-room.js').includes("const stopping = session?.nativeRuntime?.cancellation?.status === 'pending' ||"), '卡片按引擎的停止状态显示');
});

test('3 排队的这条在等唤醒：气泡写「正在唤醒成员…」，唤醒完收起；真有上一条时照原文', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-wake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = getOrchestrator(dir, 'room-wake-' + Math.random().toString(36).slice(2, 8));
  const queued = orch.queueRoomMessage({ userInput: '唤醒期间的问题' });
  assert.equal(orch.setRoomQueueWaking(queued.id, true), true);
  assert.equal(orch.roomQueueMessage(queued.id).roomQueueWaking, true);
  assert.equal(orch.setRoomQueueWaking(queued.id, false), true);
  assert.equal(orch.roomQueueMessage(queued.id).roomQueueWaking, undefined);
  orch.setRoomQueueWaking(queued.id, true);
  orch.finishRoomQueue('cancelled', queued.id);
  assert.equal(orch.roomQueueMessage(queued.id).roomQueueWaking, undefined, '结束排队时一并收起');
  // 停止刚点下或成员正在停下时另写「等成员停下上一轮后发送」（负责人 #689），其余照原文。
  assert.ok(read('renderer/meeting-room.js').includes("queued: message.roomQueueWaking ? '正在唤醒成员…' : _gcMeetingStopping(meeting) ? '等成员停下上一轮后发送' : '排队中 · 上一条结束后发送',"));
});

// ---------------------------------------------------------------- 复核 d4dee40ff（m14）
test('复核 d4dee-1 Claude 停止 30 秒兜底：保留已经流出的半截正文，卡片标「未完成」', async () => {
  const driver = fakeClaude();
  let partialText = '';
  driver.transcript = () => [{ id: 'u1:assistant', text: partialText }];
  const watcher = createClaudeNativeWatcher(driver, { sid: 's1', label: 'Claude', submissionId: 'sub-1', attemptId: 'sub-1', stopConfirmMs: 60, onPartial() {} });
  const waiting = watcher.wait();
  partialText = '流出来的前半段';
  driver.emit('item', { userMessageId: 'u1' });
  watcher.interrupt('', 'user_interrupt');
  const result = await within(waiting);
  assert.equal(result.reason, 'stop_unconfirmed');
  assert.equal(result.text, '流出来的前半段');
  assert.equal(cardPlan({ status: 'interrupted', stopReason: result.reason, content: result.text }).partial, true);
  // 没订阅流式输出时回落读会话记录
  const quiet = fakeClaude();
  quiet.transcript = () => [{ id: 'u1:assistant', text: '记录里的半截' }];
  const w2 = createClaudeNativeWatcher(quiet, { sid: 's1', label: 'Claude', submissionId: 'sub-1', attemptId: 'sub-1', stopConfirmMs: 60 });
  const waiting2 = w2.wait();
  w2.interrupt('', 'user_interrupt');
  assert.equal((await within(waiting2)).text, '记录里的半截');
});

function stopRoom(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-stop2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orch = getOrchestrator(dir, 'room-stop2-' + Math.random().toString(36).slice(2, 8));
  const { turnNum } = orch.beginTurn('问题');
  const msg = () => orch.state.messages.find(m => m.role === 'assistant' && m.sid === 's1');
  return { dir, orch, turnNum, msg };
}

test('复核 d4dee-2 同一轮重发换了回答文件：上一次停下的原因一并清掉，不残留', t => {
  const { dir, orch, turnNum, msg } = stopRoom(t);
  const A = require('../core/group-answer-files');
  orch.registerAnswerFile(turnNum, 's1', A.entryFor({ dataDir: dir, meetingId: 'room', turnNum, memberId: 'm1', answerId: 'run-1' }));
  orch.patchTurnResult(turnNum, 's1', { text: '', status: 'interrupted', statusReason: 'user_interrupt' });
  assert.equal(msg().stopReason, 'user_interrupt');
  orch.registerAnswerFile(turnNum, 's1', A.entryFor({ dataDir: dir, meetingId: 'room', turnNum, memberId: 'm1', answerId: 'run-2' }));
  assert.equal(msg().status, 'thinking');
  assert.equal(msg().stopReason, undefined);
});

test('复核 d4dee-3 整轮结算：新建的成员消息也记停下原因；迟到的无原因 interrupted 不抹掉已记的原因', t => {
  const { orch, turnNum, msg } = stopRoom(t);
  orch.completeTurn(turnNum, '问题', [{ sid: 's1', status: 'interrupted', text: '', reason: 'workflow_stop' }], { s1: { memberId: 'm1' } });
  assert.equal(msg().stopReason, 'workflow_stop', '新建分支写上原因');
  orch.completeTurn(turnNum, '问题', [{ sid: 's1', status: 'interrupted', text: '' }], { s1: { memberId: 'm1' } });
  assert.equal(msg().stopReason, 'workflow_stop', '空原因不抹掉');
});

test('复核 d4dee P2 没收到停止确认：文案不承诺立刻能重发', () => {
  assert.equal(cardPlan({ status: 'interrupted', stopReason: 'stop_unconfirmed', content: '' }).statusText, '已停止：没收到确认，稍后可重新发送');
});
