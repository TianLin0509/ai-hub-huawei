'use strict';
// 负责人 #1481：群聊里一位成员终端冷启动（发送前等输入框，最长 60 秒），别的成员早答完了也收不到回答——
// 调度器先等所有人发完、才开始收各人的回答。修法：每位成员一发送成功就地开始收自己的回答，谁也不等谁；
// 冷启动成员的卡片写「正在等 <成员> 的终端就绪，出现输入框后自动发出（已用 N 秒）」。
// 真实 dispatcher + 真实 orchestrator；只把「往终端写」换成可控的回执：慢成员的发送一直挂着，直到测试放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const gc = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const card = require('../renderer/groupchat-answer-card-state');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(20); } };

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-coldstart-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const FAST = 'sid-fast', SLOW = 'sid-slow';
  const sessions = {
    [FAST]: { id: FAST, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'running', title: '快成员' },
    [SLOW]: { id: SLOW, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'running', title: '慢成员' },
  };
  const meeting = { id: 'room-coldstart', groupChat: true, subSessions: [FAST, SLOW], participants: [0, 1],
    slotSpecs: [{ memberId: 'm-fast', kind: 'codeagent' }, { memberId: 'm-slow', kind: 'codeagent' }] };
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {},
    getStreamingText: () => [], getStreamingBlocks: () => [] });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const manager = Object.assign(new EventEmitter(), {
    getSession: sid => sessions[sid], getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => true, getSessionBuffer: () => '', getGroupChatLastActivity: () => 0,
  });
  const events = [];
  const dispatcher = createGroupChatDispatcher({
    sessionManager: manager, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {}, error() {} },
    sendToRenderer: (channel, event) => events.push({ channel, at: Date.now(), ...event }),
  });
  // 慢成员每次发送都挂住：先报「在等终端就绪」，等测试 release 才返回（模拟 60 秒冷启动）。
  const slowSends = [];
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', (sid, _prompt, _kind, options = {}) => {
    if (sid !== SLOW) return Promise.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' });
    return new Promise(resolve => {
      const pending = { options, released: false, release: (r = { ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' }) => { pending.released = true; resolve(r); } };
      slowSends.push(pending);
      options.onWaitingReady?.({ startedAt: Date.now() - 1000 });
    });
  });
  t.after(() => { for (const s of slowSends) if (!s.released) s.release({ ok: false, notSent: true, stopped: true }); try { dispatcher.interruptMeetingTurn(meeting.id); } catch {} });
  const attemptOf = (sid, turnNum) => Object.values(orch.state.attempts).filter(a => a.sid === sid && (!turnNum || Number(a.turnNum) === turnNum)).at(-1);
  const partials = (sid, status) => events.filter(e => e.channel === 'groupchat-partial-update' && e.sid === sid && (!status || e.status === status));
  const complete = (sid, text) => tap.emit('turn-complete', { hubSessionId: sid, signalSource: 'stop_hook', text, completedAt: Date.now() });
  return { FAST, SLOW, meeting, orch, dispatcher, events, slowSends, attemptOf, partials, complete };
}

test('#1481 慢成员发送挂住时，快成员发出后立刻开始收回答、答完当场推给卡片，不等慢成员', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '大家各说一句' });
  await until(() => f.slowSends.length === 1);
  // 修前：快成员的监听要等慢成员发完才注册，这里等不到。
  await until(() => f.dispatcher.getActiveWatchers().has(f.FAST), 3000);
  assert.ok(!f.slowSends[0].released, '慢成员还挂在发送里');
  // 本轮目标里两位都在：快成员已发出，慢成员还在发（卡片和侧栏仍显示它在忙）。
  const targets = f.events.filter(e => e.channel === 'groupchat-turn-targets').at(-1);
  assert.deepEqual([...targets.sids].sort(), [f.FAST, f.SLOW].sort());
  f.complete(f.FAST, '快成员的回答');
  await until(() => f.partials(f.FAST, 'completed').length > 0, 3000);
  const done = f.partials(f.FAST, 'completed').at(-1);
  assert.equal(done.text, '快成员的回答');
  assert.equal(done.turnNum, 1);
  assert.ok(!f.slowSends[0].released, '快成员答完时慢成员仍未发出——谁也不等谁');
  assert.equal(f.attemptOf(f.FAST, 1).status, 'completed');
  // 慢成员终于就绪发出，再答完：这一轮两位各自的回答各归各。
  f.slowSends[0].release();
  await until(() => f.dispatcher.getActiveWatchers().has(f.SLOW));
  f.complete(f.SLOW, '慢成员的回答');
  const result = await turn;
  assert.equal(result.status, 'completed');
  const by = Object.fromEntries(result.results.map(r => [r.sid, r]));
  assert.equal(by[f.FAST].text, '快成员的回答');
  assert.equal(by[f.SLOW].text, '慢成员的回答');
  assert.equal(by[f.FAST].attemptId, f.attemptOf(f.FAST, 1).attemptId);
  assert.equal(by[f.SLOW].attemptId, f.attemptOf(f.SLOW, 1).attemptId);
  const finalTargets = f.events.filter(e => e.channel === 'groupchat-turn-targets').at(-1);
  assert.deepEqual([...finalTargets.sids].sort(), [f.FAST, f.SLOW].sort());
});

test('#1481 冷启动成员：卡片写「正在等 <成员> 的终端就绪，出现输入框后自动发出（已用 N 秒）」，发出后回到发送中', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好' });
  await until(() => f.slowSends.length === 1);
  await until(() => f.attemptOf(f.SLOW, 1)?.reason === 'cli_starting');
  const changed = f.events.filter(e => e.channel === 'groupchat-attempt-changed' && e.sid === f.SLOW).at(-1);
  assert.equal(changed.status, 'recovering');
  assert.equal(changed.reason, 'cli_starting', '原因随推送带给卡片');
  const message = { sid: f.SLOW, turnNum: 1, status: 'recovering', statusReason: 'cli_starting', role: 'assistant' };
  const state = { currentMode: 'group', currentTurn: 1 };
  const view = card.plan({ message, state, opts: { cliStartingText: card.cliStartingText('慢成员', 12_400) } });
  assert.equal(view.statusText, '等终端就绪');
  assert.equal(view.body, 'starting');
  assert.equal(view.startupText, '正在等 慢成员 的终端就绪，出现输入框后自动发出（已用 12 秒）');
  assert.match(card.waitingText('recovering', 'cli_starting'), /正在等终端就绪/);
  f.slowSends[0].release();
  await until(() => f.dispatcher.getActiveWatchers().has(f.SLOW));
  assert.notEqual(f.attemptOf(f.SLOW, 1).status, 'recovering', '就绪发出后不再停在「等终端就绪」');
  assert.notEqual(f.attemptOf(f.SLOW, 1).reason, 'cli_starting');
  f.complete(f.FAST, 'a'); f.complete(f.SLOW, 'b');
  await turn;
});

test('#1481 60 秒仍没就绪：慢成员按人话原因落终态，快成员的回答照样收进本轮', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const turn = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '你好' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.FAST));
  f.complete(f.FAST, '快成员的回答');
  await until(() => f.partials(f.FAST, 'completed').length > 0);
  const message = '会话还没就绪（可能在等登录或确认），本条消息未发送；请打开助理会话处理。';
  f.slowSends[0].release({ ok: false, notSent: true, sendStatus: 'rejected', error: 'cli-not-ready', message });
  const result = await turn;
  const by = Object.fromEntries(result.results.map(r => [r.sid, r]));
  assert.equal(by[f.FAST].status, 'completed');
  assert.equal(by[f.FAST].text, '快成员的回答');
  assert.equal(by[f.SLOW].status, 'errored');
  assert.equal(by[f.SLOW].reason, message, '人话原因原样保留');
  assert.equal(f.attemptOf(f.SLOW, 1).status, 'failed');
  const finalTargets = f.events.filter(e => e.channel === 'groupchat-turn-targets').at(-1);
  assert.deepEqual(finalTargets.sids, [f.FAST], '发送阶段结束后目标只剩真正发出的成员');
});

test('#1481 慢成员还在发时用户停止、再问下一轮：快成员两轮的回答各归各轮，慢成员按「没发出」结算', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const turn1 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第一问' });
  await until(() => f.dispatcher.getActiveWatchers().has(f.FAST));
  f.complete(f.FAST, '第一轮的回答');
  await until(() => f.partials(f.FAST, 'completed').length > 0);
  f.dispatcher.interruptMeetingTurn(f.meeting.id, { reason: 'user_interrupt' });
  f.slowSends[0].release({ ok: false, notSent: true, stopped: true });
  const r1 = await turn1;
  const by1 = Object.fromEntries(r1.results.map(r => [r.sid, r]));
  assert.equal(by1[f.FAST].text, '第一轮的回答');
  assert.equal(by1[f.SLOW].status, 'interrupted');
  assert.equal(by1[f.SLOW].reason, 'stopped_before_send');

  const turn2 = f.dispatcher.dispatchGroupChatTurn(f.meeting.id, { userInput: '第二问' });
  await until(() => f.slowSends.length === 2);
  await until(() => f.dispatcher.getActiveWatchers().has(f.FAST));
  f.complete(f.FAST, '第二轮的回答');
  f.slowSends[1].release();
  await until(() => f.dispatcher.getActiveWatchers().has(f.SLOW));
  f.complete(f.SLOW, '慢成员第二轮的回答');
  const r2 = await turn2;
  const by2 = Object.fromEntries(r2.results.map(r => [r.sid, r]));
  assert.equal(by2[f.FAST].text, '第二轮的回答');
  assert.equal(by2[f.SLOW].text, '慢成员第二轮的回答');
  const turns = f.orch.state.turns;
  const t1 = turns.find(x => Number(x.turnNum ?? x.n) === r1.turnNum) || turns[0];
  const t2 = turns.find(x => Number(x.turnNum ?? x.n) === r2.turnNum) || turns[1];
  assert.equal(t1.by[f.FAST], '第一轮的回答', '第一轮只放第一轮的回答');
  assert.equal(t2.by[f.FAST], '第二轮的回答');
  assert.notEqual(t1.by[f.SLOW], '慢成员第二轮的回答');
});
