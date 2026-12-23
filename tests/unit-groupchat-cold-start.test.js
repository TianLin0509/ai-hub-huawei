'use strict';
// 群聊卡片的冷启动提示（2026-12-08，铁律「绝不没有响应」）：
// 成员冷启动（成员进程起来、卡片成员首次 deny 安全自检，最长约 3 分钟）时卡片写正在做哪一步和预计时长；
// 进入回答后照常「思考中 / 正在发言」；启动超时落终态（原因 + 打开 CLI / 重新发送）；
// 一轮刚开始、成员还没开工时写「已发出，等待成员开始」，轮次结束后仍没回答的照旧写「还没交」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const state = require('../renderer/groupchat-answer-card-state');
const { SELFCHECK_WAIT_NOTICE } = require('../core/native-action-notice');

const turnOn = { currentMode: 'running', currentTurn: 1, turns: [] };
const msg = extra => ({ id: 'm-1', role: 'assistant', sid: 's1', turnNum: 1, status: 'thinking', content: '', ...extra });

test('cold start: the card says it is starting the member, with the first-run safety check and its 3-minute bound', () => {
  const session = { id: 's1', codeagentMemberCard: true, nativeActionError: SELFCHECK_WAIT_NOTICE };
  const startup = state.coldStart(session, { now: 31_000, since: 1_000 });
  assert.equal(startup.phase, 'selfcheck');
  const p = state.plan({ message: msg(), opts: { startup }, state: turnOn });
  assert.equal(p.statusText, '正在启动');
  assert.equal(p.body, 'starting');
  assert.match(p.startupText, /安全自检/);
  assert.match(p.startupText, /3 分钟/);
  assert.match(p.startupText, /已用 30 秒/);
  // 成员进程还在连接（还没到自检）：同样说正在启动，卡片成员带上「首次还要做安全自检」。
  const connecting = state.coldStart({ id: 's1', codeagentMemberCard: true, nativeRuntime: { connection: 'connecting' } });
  assert.equal(connecting.phase, 'starting');
  assert.match(connecting.text, /正在启动成员/);
  // 还没开工（一轮刚开始）时也由启动说明接管，不写「还没交」。
  const before = state.plan({ message: msg({ status: 'pending' }), opts: { startup }, state: turnOn });
  assert.equal(before.body, 'starting');
});

test('cold start: once the member starts answering the card switches back to thinking / speaking', () => {
  // 启动信号没了（自检有结论、连接已建立）：不再有启动说明。
  assert.equal(state.coldStart({ id: 's1', codeagentMemberCard: true, nativeRuntime: { connection: 'connected', state: 'running' } }), null);
  const thinking = state.plan({ message: msg(), opts: {}, state: turnOn });
  assert.equal(thinking.statusText, '思考中');
  assert.equal(thinking.body, 'running');
  // 已有正文时，即使启动信号还挂着也按正文显示「正在发言」。
  const startup = state.coldStart({ id: 's1', nativeActionError: SELFCHECK_WAIT_NOTICE });
  const speaking = state.plan({ message: msg({ status: 'streaming', content: '第一段' }), opts: { startup }, state: turnOn });
  assert.equal(speaking.statusText, '正在发言');
  assert.equal(speaking.body, 'text');
});

test('cold start: a safety check that never settles ends in a final state with the reason and next steps', () => {
  const session = { id: 's1', codeagentMemberCard: true, nativeActionError: SELFCHECK_WAIT_NOTICE };
  const startup = state.coldStart(session, { now: 1_000 + state.COLD_START_LIMIT_MS + 1, since: 1_000 });
  assert.equal(startup.phase, 'timeout');
  const p = state.plan({ message: msg(), opts: { startup }, state: turnOn });
  assert.equal(p.statusText, '启动超时');
  assert.equal(p.body, 'failure');
  assert.match(p.failureText, /超过 3 分钟/);
  assert.match(p.failureText, /安全自检/);
  assert.ok(p.exposed.includes('openCli'), 'open CLI to look');
  assert.ok(p.exposed.includes('resend'), 'send again');
  assert.equal(p.cursor, false, 'no blinking "still working" cursor in the final state');
});

test('a turn in progress whose member has not started says "sent, waiting"; after the turn it still says not submitted', () => {
  const waiting = state.plan({ message: msg({ status: 'pending' }), opts: {}, state: turnOn });
  assert.equal(waiting.body, 'dispatched');
  assert.equal(waiting.statusText, '等待开始');
  assert.equal(waiting.exposed.includes('extract'), false, 'nothing to extract yet');
  const over = state.plan({ message: msg({ status: 'pending' }), opts: {}, state: { currentMode: 'idle', currentTurn: 1, turns: [] } });
  assert.equal(over.body, 'missing', 'turn over: the old "not submitted" wording stays');
  // 卡片的渲染：等待开始与启动说明的文字接上了。
  const room = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(room, /dispatched: '已发出，等待成员开始。'/);
  assert.match(room, /p\.body === 'starting' \? `<span class="mr-gc-waiting">\$\{escapeHtml\(p\.startupText\)\}<\/span>`/);
  assert.match(room, /const startup = _gcColdStart\(session, message\.sid\);/);
});

// ── m14 复核 8014228f9 ──
test('P0 real order: the member connects first, the safety-check notice arrives later; the panel is told to repaint, and again when it clears', () => {
  let now = 10_000;
  const tracker = state.coldStartTracker(() => now);
  const session = { id: 's1', codeagentMemberCard: true, nativeRuntime: { connection: 'connected', epoch: 1, state: 'starting' } };
  assert.equal(tracker.observe('s1', session), false, 'connected, no notice yet: nothing to repaint');
  // 0.5 秒后经 session-updated 挂上自检提示：阶段变了，要重绘。
  session.nativeActionError = SELFCHECK_WAIT_NOTICE;
  now += 500;
  assert.equal(tracker.observe('s1', session), true, 'notice attached: repaint');
  now += 30_000;
  assert.match(tracker.state('s1', session).text, /安全自检[\s\S]*已用 30 秒/);
  assert.equal(tracker.observe('s1', session), false, 'same phase: no extra repaint');
  // 自检有结论、提示收起：再重绘一次，计时清掉；下次冷启动从 0 计时。
  session.nativeActionError = null;
  assert.equal(tracker.observe('s1', session), true, 'notice cleared: repaint');
  assert.equal(tracker.active(), false);
  session.nativeActionError = SELFCHECK_WAIT_NOTICE;
  now += 600_000;
  assert.notEqual(tracker.state('s1', session).phase, 'timeout', 'a stale start time is not reused');
  // 阶段变化只更新对应成员的启动卡片，不能重建消息区。
  const room = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  const fn = room.slice(room.indexOf('  function refreshSessionMetrics('), room.indexOf('  function refreshSessionMetrics(') + 1500);
  assert.match(fn, /_gcColdStarts\.observe\(sid, session\)/);
  const update = room.slice(room.indexOf('  function refreshSessionMetrics('), room.indexOf('  function refreshNativeCancellation('));
  assert.match(update, /patchStartupCards\(panel, meeting, state, members, startup\)/);
  // The only body render is for a member that exited (its roster row and card must go);
  // startup-phase changes never rebuild the message area.
  assert.match(update, /if \(visible && exited && !split\) _renderActivePanelFromCache\(meeting\);/);
  const rest = update.replace('if (visible && exited && !split) _renderActivePanelFromCache(meeting);', '');
  assert.doesNotMatch(rest, /_renderActivePanelFromCache|_renderGcPanelInto|renderToolbar\(/);
});

test('P1-1 a plain reconnect or a hand-over to the terminal is not reported as a first-run safety check; queued / recovering keep their own wording', () => {
  assert.equal(state.coldStart({ id: 's1', codeagentMemberCard: true, nativeRuntime: { connection: 'connecting', epoch: 5 } }), null, 'reconnect');
  assert.equal(state.coldStart({ id: 's1', codeagentMemberCard: true, status: 'starting', serveFallbackPending: true }), null, 'hand-over to terminal');
  // 自检提示明确挂着时照报。
  assert.equal(state.coldStart({ id: 's1', nativeActionError: SELFCHECK_WAIT_NOTICE, nativeRuntime: { connection: 'connecting', epoch: 5 } }).phase, 'selfcheck');
  const startup = state.coldStart({ id: 's1', codeagentMemberCard: true, nativeRuntime: { connection: 'connecting', epoch: 1 } });
  for (const status of ['recovering', 'queued']) {
    const p = state.plan({ message: msg({ status, statusReason: status === 'recovering' ? 'native_record_checking' : null }), opts: { startup }, state: turnOn });
    assert.notEqual(p.body, 'starting', status);
    assert.notEqual(p.statusText, '正在启动', status);
  }
});

test('P1-2 a start-up timeout shows one resend button (not both resend and retry), and the 5-second repaint stops at the final state', () => {
  const session = { id: 's1', codeagentMemberCard: true, nativeActionError: SELFCHECK_WAIT_NOTICE };
  const startup = state.coldStart(session, { now: 1_000 + state.COLD_START_LIMIT_MS + 1, since: 1_000 });
  const p = state.plan({ message: msg({ status: 'pending' }), opts: { startup }, state: turnOn });
  const resends = p.exposed.filter(key => ['resend', 'retryFailed', 'resumeAndRetry'].includes(key));
  assert.equal(resends.length, 1, p.exposed.join(','));
  assert.notEqual(p.retry === 'resend' && p.exposed.includes('resend'), true, 'no second resend in "more"');
  const room = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(room, /if \(startup && startup\.phase !== 'timeout' && !_gcColdStartTimer\)/);
});
