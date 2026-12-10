'use strict';
// 群聊冷启动并行（每位成员发出就各自开始收回答）复审意见的回归：
//  1. 发送阶段里点停止：先发出的成员当场停下，不继续把回答收进已停止的一轮，也不再推本轮目标；
//  2. 已答完的成员不因别人后发出而被再推一次「本轮目标」（侧栏会把它重新点亮成运行中）；
//  3. 「等终端就绪」的开始时刻随状态推给界面、发出后清掉，界面各处按同一个起点读秒；停止时卡片写「正在停止…」；
//  4. 某位成员建监听同步出错：按它自己的回答失败结算，仍算已发出，不连带别的成员、不重复记一次「没发出」。
// 真实 dispatcher + 真实 orchestrator；只把「往终端写」换成可控回执。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const gc = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const card = require('../renderer/groupchat-answer-card-state');
const { mergeSnapshotPartials } = require('../renderer/groupchat-partial-merge');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(20); } };
const OK = { ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' };

// hold：这些成员的发送挂住，直到测试放行；慢成员挂住时先报「在等终端就绪」。
function fixture(t, { hold = ['sid-slow'], nativeClaudeThrowOnce = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-coldstart-review-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const FAST = 'sid-fast', SLOW = 'sid-slow';
  const sessions = {
    [FAST]: { id: FAST, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'running', title: '快成员' },
    [SLOW]: { id: SLOW, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'running', title: '慢成员' },
  };
  const meeting = { id: 'room-coldstart-review', groupChat: true, subSessions: [FAST, SLOW], participants: [0, 1],
    slotSpecs: [{ memberId: 'm-fast', kind: 'codeagent' }, { memberId: 'm-slow', kind: 'codeagent' }] };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {},
    getStreamingText: () => [], getStreamingBlocks: () => [] });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const sent = new Set();
  let thrown = false;
  const manager = Object.assign(new EventEmitter(), {
    getSession: sid => sessions[sid], getNativeSession: () => null, getNativeCodex: () => null,
    // 建监听时第一次查原生 Claude 就抛错（模拟监听同步出错），只抛一次、只在该成员发出之后。
    getNativeClaude: sid => {
      if (sid === nativeClaudeThrowOnce && sent.has(sid) && !thrown) { thrown = true; throw new Error('监听建立失败（测试注入）'); }
      return null;
    },
    getGroupChatReady: () => true, getSessionBuffer: () => '', getGroupChatLastActivity: () => 0,
  });
  const events = [];
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer: (channel, event) => events.push({ channel, at: Date.now(), seq: events.length, ...event }),
  });
  const sends = { [FAST]: [], [SLOW]: [] };
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', (sid, _prompt, _kind, options = {}) => {
    if (!hold.includes(sid)) { sent.add(sid); return Promise.resolve(OK); }
    return new Promise(resolve => {
      const pending = { options, released: false, release: (r = OK) => { pending.released = true; if (r.ok) sent.add(sid); resolve(r); } };
      sends[sid].push(pending);
      if (sid === SLOW) options.onWaitingReady?.({ startedAt: Date.now() - 1000 });
    });
  });
  t.after(() => {
    for (const list of Object.values(sends)) for (const s of list) if (!s.released) s.release({ ok: false, notSent: true, stopped: true });
    try { dispatcher.interruptMeetingTurn(meeting.id); } catch {}
  });
  const attemptOf = (sid, turnNum) => Object.values(orch.state.attempts).filter(a => a.sid === sid && (!turnNum || Number(a.turnNum) === turnNum)).at(-1);
  const partials = (sid, status) => events.filter(e => e.channel === 'groupchat-partial-update' && e.sid === sid && (!status || e.status === status));
  const targetsEvents = () => events.filter(e => e.channel === 'groupchat-turn-targets');
  const complete = (sid, text) => tap.emit('turn-complete', { hubSessionId: sid, signalSource: 'stop_hook', text, completedAt: Date.now() });
  return { FAST, SLOW, meeting, orch, dispatcher, events, sends, attemptOf, partials, targetsEvents, complete };
}

test('P1-1 发送阶段点停止：之后才发出的成员当场停下，不再把回答收进已停的一轮，也不再推本轮目标', { timeout: 20000 }, async t => {
  const f = fixture(t, { hold: ['sid-fast', 'sid-slow'] });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '大家说一句' });
  await until(() => f.sends[f.FAST].length === 1 && f.sends[f.SLOW].length === 1);
  // 两位都还在发送里（监听还没建）时用户点停止。
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { reason: 'user_interrupt' });
  const stopSeq = f.events.length;
  // 快成员的写入在停止之前已经过了最后一道检查，晚 0.2 秒报「已发出」。
  await sleep(200);
  f.sends[f.FAST][0].release();
  await until(() => f.attemptOf(f.FAST, 1)?.status === 'interrupted', 3000);
  assert.ok(!f.dispatcher.getActiveWatchers().has(f.FAST), '快成员的监听已随停止收掉');
  f.complete(f.FAST, '不应该收进已停止这一轮的回答');
  await sleep(200);
  assert.equal(f.partials(f.FAST, 'completed').length, 0, '已停的一轮不再出现快成员的完成回答');
  assert.equal(f.targetsEvents().filter(e => e.seq >= stopSeq).length, 0, '停止后不再推本轮目标');
  f.sends[f.SLOW][0].release({ ok: false, notSent: true, stopped: true });
  const result = await turn;
  const by = Object.fromEntries(result.results.map(r => [r.sid, r]));
  assert.equal(by[f.FAST].status, 'interrupted');
  assert.notEqual(by[f.FAST].text, '不应该收进已停止这一轮的回答');
  assert.equal(by[f.SLOW].reason, 'stopped_before_send');
});

test('P1-2 快成员答完后慢成员才发出：不再推含快成员的本轮目标（侧栏不会把答完的成员翻回运行中）', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.FAST));
  // 发送前已推过一次全体目标：冷启动的慢成员也在里面，卡片和侧栏都显示它在忙。
  assert.deepEqual([...f.targetsEvents().at(-1).sids].sort(), [f.FAST, f.SLOW].sort());
  f.complete(f.FAST, '快成员的回答');
  await until(() => f.partials(f.FAST, 'completed').length > 0);
  const doneSeq = f.partials(f.FAST, 'completed').at(-1).seq;
  f.sends[f.SLOW][0].release();
  await until(() => f.dispatcher.getActiveWatchers().has(f.SLOW));
  f.complete(f.SLOW, '慢成员的回答');
  await turn;
  const after = f.targetsEvents().filter(e => e.seq > doneSeq && e.sids.includes(f.FAST));
  assert.equal(after.length, 0, `快成员答完后又收到 ${after.length} 次含它的本轮目标`);
});

test('P1-3 等终端就绪的开始时刻随状态推给界面，发出后清掉；快照合并保留它；停止时卡片写「正在停止…」', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好' });
  await until(() => f.attemptOf(f.SLOW, 1)?.reason === 'cli_starting');
  const waiting = f.events.filter(e => e.channel === 'groupchat-attempt-changed' && e.sid === f.SLOW && e.reason === 'cli_starting').at(-1);
  assert.ok(Number(waiting.waitingReadySince) > 0, '推给界面的状态带开始等待时刻');
  // 切群回来走快照：开始时刻也要跟着进卡片缓存，秒表不归零。
  const snap = { currentMode: 'group', currentTurn: 1, attempts: { a: { ...f.attemptOf(f.SLOW, 1) } } };
  mergeSnapshotPartials(snap, null);
  assert.equal(snap._partialBy[f.SLOW].waitingReadySince, waiting.waitingReadySince);
  f.sends[f.SLOW][0].release();
  await until(() => f.dispatcher.getActiveWatchers().has(f.SLOW));
  assert.equal(f.attemptOf(f.SLOW, 1).waitingReadySince ?? null, null, '发出后清掉开始等待时刻');
  assert.notEqual(f.attemptOf(f.SLOW, 1).reason, 'cli_starting');
  const lastSlow = f.events.filter(e => e.channel === 'groupchat-attempt-changed' && e.sid === f.SLOW).at(-1);
  assert.equal(lastSlow.waitingReadySince ?? null, null);
  // 停止刚点下时，等终端就绪的卡片也写「正在停止…」。
  const message = { sid: f.SLOW, turnNum: 1, status: 'recovering', statusReason: 'cli_starting', role: 'assistant' };
  const view = card.plan({ message, state: { currentMode: 'group', currentTurn: 1 }, opts: { stopping: true, cliStartingText: card.cliStartingText('慢成员', 5000) } });
  assert.equal(view.statusText, '正在停止…');
  f.complete(f.FAST, 'a'); f.complete(f.SLOW, 'b');
  await turn;
});

test('P1-4 成员发出后建监听同步出错：按它自己的回答失败结算、仍算已发出，别的成员结果不受影响', { timeout: 20000 }, async t => {
  const f = fixture(t, { hold: [], nativeClaudeThrowOnce: 'sid-fast' });
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.SLOW));
  f.complete(f.SLOW, '慢成员的回答');
  const result = await turn;
  const fast = result.results.filter(r => r.sid === f.FAST);
  assert.equal(fast.length, 1, '快成员在本轮结果里只出现一次');
  assert.equal(fast[0].status, 'errored');
  assert.match(String(fast[0].reason), /监听建立失败/);
  assert.notEqual(fast[0].promptDelivered, false, '问题已经发到快成员终端，不能记成「没发出」（否则下一轮会重发）');
  const slow = result.results.find(r => r.sid === f.SLOW);
  assert.equal(slow.text, '慢成员的回答');
  assert.equal(slow.attemptId, f.attemptOf(f.SLOW, 1).attemptId);
});
