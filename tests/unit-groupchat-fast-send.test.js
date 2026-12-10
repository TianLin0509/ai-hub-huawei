'use strict';
// 群聊怎么快怎么来（2026-12-09 定）：群聊的 CodeAgent 卡片成员不做 deny 自检、也不为它等——
// 首条消息直接发出（发出前的等待 beforeSend 立即放行），权限请求不等自检；只读 / 可写、目录限制等本地判定照旧即时做。
// 组队成员仍做自检（行为不变）。用真实的 SessionManager 方法，自检本身换成永远不出结论，看谁还在等。
const test = require('node:test');
const assert = require('node:assert/strict');

const { SessionManager } = require('../core/session-manager');
const selfcheck = require('../core/member-card-selfcheck');
const caps = require('../core/codeagent-capabilities');

const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('__still_waiting__'), ms))]);

function withHangingSelfcheck(t) {
  const realEnsure = selfcheck.ensure, realPrepare = caps.prepare, realVersion = caps.cachedVersion;
  let started = 0;
  selfcheck.ensure = () => { started += 1; return new Promise(() => {}); };   // 一轮真实对话要 2 分钟，这里干脆永远不出结论
  caps.prepare = async () => {};
  caps.cachedVersion = () => '9.9.9';
  t.after(() => { selfcheck.ensure = realEnsure; caps.prepare = realPrepare; caps.cachedVersion = realVersion; });
  return () => started;
}

function manager() {
  const sm = Object.create(SessionManager.prototype);
  sm.memberCardSelfcheckLimitMs = 600_000;
  sm.memberCardChecker = async () => ({ decision: 'allow' });
  return sm;
}

test('group chat card member: the first message goes out within 2 seconds, without waiting for the deny self-check', async t => {
  const started = withHangingSelfcheck(t);
  const sm = manager();
  const driver = { closed: false, guardFallback: async () => {} };
  sm._memberCardSelfcheck('grp-1', driver, { config: { command: 'codeagent' }, env: {}, model: 'm', provider: '', meetingId: 'room-1' });
  const t0 = Date.now();
  // 发出前的等待（codeagent-serve-session send 里的 beforeSend 就是它）。
  assert.equal(await within(sm._memberCardSelfcheckSettled('grp-1'), 2000), '', 'beforeSend clears at once');
  // 权限请求也不等自检：成员守卫即时作答。
  const gate = sm._memberCardGate('grp-1', { meetingId: 'room-1', cwd: process.cwd() });
  const verdict = await within(gate({ toolName: 'Read', toolInput: { file_path: __filename }, raw: { file_path: __filename }, cwd: process.cwd() }), 2000);
  assert.equal(verdict.decision, 'allow');
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(started(), 0, 'no self-check run for a group chat member');
});

test('team card member (not a group chat): the deny self-check and its wait are unchanged', async t => {
  const started = withHangingSelfcheck(t);
  const sm = manager();
  sm._memberCardSelfcheck('team-1', { closed: false, guardFallback: async () => {} }, { config: { command: 'codeagent' }, env: {}, model: 'm', provider: '' });
  assert.equal(await within(sm._memberCardSelfcheckSettled('team-1'), 300), '__still_waiting__', 'team member still waits for the verdict');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started(), 1);
  sm.memberCardSelfcheckWait.delete('team-1');
});

// 真实对象：真实 waitCliReady + 真实就绪检测；终端起来后，建成员时启动的后台检测把它记为就绪，第一条消息就不用再现场等。
// liveManager 定义在下方（函数声明会被提升）。
test('a terminal group member is marked ready in the background once its input box is up, before any message', async () => {
  const detector = require('../core/group-chat-cli-ready-detector');
  const watcher = require('../core/group-chat-watcher');
  const { prewarmGroupMember } = require('../main/ipc/meeting-create-handlers');
  const sid = 'warm-1';
  const live = liveManager(sid);
  detector.cleanup(sid);
  watcher.init({ sessionManager: live.sm, cliReadyDetector: detector });
  const entry = live.entry();
  live.sessions.set(sid, entry);
  const run = prewarmGroupMember(live.sm, sid, 'codex', { picker: { isPicking: () => false } });
  live.showReadyScreen();
  assert.equal(await within(Promise.resolve(run), 8000), true);
  assert.equal(entry.groupChatReady, true);
  // 启动选型进行中的成员不并发再跑一份（由选型自己完成就绪）；原生后端不需要。
  assert.equal(prewarmGroupMember(live.sm, sid + 'p', 'codeagent', { picker: { isPicking: () => true } }), null);
  assert.equal(prewarmGroupMember({ ...live.sm, getNativeCodex: () => ({}) }, sid, 'codex'), null);
  detector.cleanup(sid);
});

// ── m19 审查 26bb5818e 返工（真实对象：真实 waitCliReady + 真实就绪检测 + 真实唤醒控制器）──
const fsx = require('node:fs');
const pathx = require('node:path');

function liveManager(sid) {
  const sessions = new Map();
  let buffer = '', lastAt = Date.now();
  const sm = {
    sessions,
    getSession: id => sessions.get(id)?.info || null,
    getSessionBuffer: () => buffer,
    getGroupChatLastActivity: () => lastAt,
    getGroupChatReady: id => sessions.get(id)?.groupChatReady === true,
    setGroupChatReady: (id, v) => { const e = sessions.get(id); if (e) e.groupChatReady = v; },
    getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
  };
  return { sm, sessions, entry: () => ({ info: { id: sid, kind: 'codex' }, groupChatReady: false, closeRequestedAt: 0, suspendRequestedAt: 0 }),
    // 终端画出输入框（就绪检测要求缓冲至少 500 字）。
    showReadyScreen() { buffer = '>_ OpenAI Codex\n  directory: D:/work\n'.repeat(20) + '› Ask Codex to do anything\n'; lastAt = Date.now() - 10_000; } };
}

test('P1-1 a background readiness check started for one session instance never marks a restarted (new) instance with the same id ready', async () => {
  const detector = require('../core/group-chat-cli-ready-detector');
  const watcher = require('../core/group-chat-watcher');
  const { prewarmGroupMember } = require('../main/ipc/meeting-create-handlers');
  const sid = 'rebuild-1';
  const live = liveManager(sid);
  detector.cleanup(sid);
  watcher.init({ sessionManager: live.sm, cliReadyDetector: detector });
  live.sessions.set(sid, live.entry());
  const run = prewarmGroupMember(live.sm, sid, 'codex', { picker: { isPicking: () => false } });
  await new Promise(resolve => setTimeout(resolve, 300));
  // 同一会话号重启：换成新实例，终端随后画出输入框。
  const fresh = live.entry();
  live.sessions.set(sid, fresh);
  live.showReadyScreen();
  await within(Promise.resolve(run), 5000);
  assert.equal(fresh.groupChatReady, false, 'the old check must not mark the new instance ready');
  detector.cleanup(sid);
});

test('P1-1 the background readiness check stops as soon as the session is closed (no 60-second idle polling)', async () => {
  const detector = require('../core/group-chat-cli-ready-detector');
  const watcher = require('../core/group-chat-watcher');
  const { prewarmGroupMember } = require('../main/ipc/meeting-create-handlers');
  const sid = 'closed-1';
  const live = liveManager(sid);
  detector.cleanup(sid);
  watcher.init({ sessionManager: live.sm, cliReadyDetector: detector });
  live.sessions.set(sid, live.entry());
  const run = prewarmGroupMember(live.sm, sid, 'codex', { picker: { isPicking: () => false } });
  await new Promise(resolve => setTimeout(resolve, 200));
  live.sessions.delete(sid);
  const t0 = Date.now();
  assert.equal(await within(Promise.resolve(run), 2000), false, 'stopped instead of polling on');
  assert.ok(Date.now() - t0 < 2000);
  detector.cleanup(sid);
});

test('P1-2 opening an awake group does not wake members the user put to sleep (close / suspend / memory release)', async () => {
  const { createMeetingMemberWake } = require('../renderer/meeting-member-wake');
  const sessions = new Map([
    ['m1', { status: 'dormant', suspendReason: 'idle-timeout', title: 'm1' }],
    ['m2', { status: 'dormant', suspendReason: 'user-close', title: 'm2' }],
    ['m3', { status: 'dormant', suspendReason: 'user-suspend', title: 'm3' }],
    ['m4', { status: 'dormant', suspendReason: 'memory-release', title: 'm4' }],
    ['m5', { status: 'idle', title: 'm5' }],
  ]);
  const resumed = [];
  const wake = createMeetingMemberWake({ getSession: id => sessions.get(id), resumeSession: async id => { resumed.push(id); return { ok: true }; } });
  await wake({ id: 'g-awake', subSessions: ['m1', 'm2', 'm3', 'm4', 'm5'] }, { skipUserSuspended: true });
  assert.deepEqual(resumed, ['m1'], 'only the member that slept on its own');
  // 整个群原本就在休眠（用户打开这个群）：照旧全部唤醒。
  resumed.length = 0;
  await wake({ id: 'g-dormant', subSessions: ['m1', 'm2', 'm3', 'm4'] });
  assert.deepEqual(resumed, ['m1', 'm2', 'm3', 'm4']);
  const renderer = fsx.readFileSync(pathx.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /wakeDormantMeetingMembers\(meeting, \{ skipUserSuspended: groupWasAwake[,} ]/);
});

test('Codex login screen (real last screens): the group message is not sent, and the card says the member needs to sign in again with "Open CLI"', async () => {
  const watcher = require('../core/group-chat-watcher');
  const detector = require('../core/group-chat-cli-ready-detector');
  for (const name of ['20261209-codex-login-device-code-screen.txt', '20261209-codex-login-oauth-screen.txt']) {
    const screen = fsx.readFileSync(pathx.join(__dirname, 'fixtures', name), 'utf8');
    assert.equal(await watcher.codexLoginScreen(screen), true, name);
    const writes = [];
    const sm = {
      getSession: () => ({ id: 'cx', kind: 'codex' }), getSessionBuffer: () => screen, getGroupChatReady: () => true,
      getGroupChatLastActivity: () => Date.now() - 10_000, getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
      writeToSession: (_id, data) => writes.push(data), write: (_id, data) => writes.push(data), sendInput: (_id, data) => writes.push(data),
    };
    watcher.init({ sessionManager: sm, cliReadyDetector: detector });
    let error = null;
    try { await within(watcher.sendToPty('cx', '只回复：收到', 'codex', {}), 5000); } catch (e) { error = e; }
    assert.equal(error?.code, 'codex-login-required', name);
    assert.equal(error?.notSent, true);
    assert.deepEqual(writes, [], 'nothing typed into the login screen');
    const failure = require('../core/groupchat-attempt-protocol').classifyProviderFailure({ code: error.code, message: error.message, notSent: true });
    assert.equal(failure.code, 'codex_login_required');
    const card = require('../renderer/groupchat-answer-card-state');
    const p = card.plan({ message: { id: 'a', role: 'assistant', sid: 'cx', turnNum: 1, status: 'errored', content: '', failure }, opts: {},
      state: { currentMode: 'idle', currentTurn: 1, turns: [] }, failureText: card.answerFailureText({ status: 'errored', failure }) });
    assert.match(p.failureText, /Codex 需要重新登录/);
    assert.ok(p.exposed.includes('openCli'));
  }
  // 普通输入框不误判。
  assert.equal(await watcher.codexLoginScreen('Ask Codex to do anything\n› write a unit test'), false);
});

// ── 复审 72fe68f74 新 P1：登录识别只看当前可见屏（真实无界面终端回放 + 真实发送入口）──
const NORMAL_CODEX = '\x1b[2J\x1b[H>_ OpenAI Codex (v0.159.3)\r\n\r\n  directory: D:/work\r\n\r\n› Ask Codex to do anything\r\n\r\n  gpt-5 · 100% context left\r\n';
async function sendOutcome(screen, kind = 'codex', session = { id: 'cx', kind: 'codex', meetingId: 'room-1' }) {
  const watcher = require('../core/group-chat-watcher');
  const sm = {
    getSession: () => session, getSessionBuffer: () => screen, getGroupChatReady: () => true,
    getGroupChatLastActivity: () => Date.now() - 10_000, getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    writeToSession() {}, write() {}, sendInput() {},
  };
  watcher.init({ sessionManager: sm, cliReadyDetector: require('../core/group-chat-cli-ready-detector') });
  try { await within(watcher.sendToPty('cx', '只回复：收到', kind, {}), 3000); return null; } catch (e) { return e; }
}

test('new P1-1 after signing in (Codex clears the screen and draws its input box) the retry is no longer blocked', async () => {
  const watcher = require('../core/group-chat-watcher');
  for (const name of ['20261209-codex-login-device-code-screen.txt', '20261209-codex-login-oauth-screen.txt']) {
    const loggedIn = fsx.readFileSync(pathx.join(__dirname, 'fixtures', name), 'utf8') + NORMAL_CODEX;
    assert.equal(await watcher.codexLoginScreen(loggedIn), false, name);
    assert.notEqual((await sendOutcome(loggedIn))?.code, 'codex-login-required', name);
  }
});

test('new P1-2 a normal conversation that shows the sign-in URL or quotes the sign-in prompts does not lock the session', async () => {
  const watcher = require('../core/group-chat-watcher');
  const chat = [
    '› 登录报错怎么查？\r\n',
    '• 打开 https://auth.openai.com/oauth/authorize?response_type=code 看看；界面会写 "Sign in with ChatGPT" 和 "Press enter to continue"，',
    '设备码页写 "Finish signing in" 和 "Enter this one-time code"，按 "Press esc to cancel" 取消，地址是 https://auth.openai.com/codex/device 。\r\n\r\n',
    '› Ask Codex to do anything\r\n\r\n  gpt-5 · 88% context left\r\n',
  ].join('');
  assert.equal(await watcher.codexLoginScreen(chat), false);
  assert.notEqual((await sendOutcome(chat))?.code, 'codex-login-required');
  // 正文里孤立的一条授权地址（没有登录框的提示）也不算登录界面。
  assert.equal(await watcher.codexLoginScreen('see https://auth.openai.com/oauth/authorize?client_id=x for details\r\n'), false);
});

test('P2-A a DeepSeek session (Codex shell) on the same screen is not reported as a Codex member needing sign-in; a plain Codex session gets session wording', async () => {
  const screen = fsx.readFileSync(pathx.join(__dirname, 'fixtures', '20261209-codex-login-device-code-screen.txt'), 'utf8');
  assert.notEqual((await sendOutcome(screen, 'deepseek', { id: 'cx', kind: 'deepseek' }))?.code, 'codex-login-required');
  const single = await sendOutcome(screen, 'codex', { id: 'cx', kind: 'codex' });
  assert.equal(single?.code, 'codex-login-required');
  assert.match(single.message, /^这个会话的 Codex 需要重新登录/);
});

test('P2-3 the 5-minute cool-down after a failed wake also applies when the group is opened from the sidebar, and a successful wake clears it', () => {
  const renderer = fsx.readFileSync(pathx.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const sidebar = fsx.readFileSync(pathx.join(__dirname, '..', 'renderer', 'session-list-renderer.js'), 'utf8');
  assert.match(sidebar, /selectMeeting\(intent\.id, \{ forceScrollBottom: true, wakeDormantMembers: true \}\)/, 'sidebar still asks to wake explicitly');
  const i = renderer.indexOf('if (autoWake) shouldWakeMembers = true;');
  const block = renderer.slice(i, renderer.indexOf('MeetingRoom.openMeeting(meetingId', i));
  assert.match(block, /if \(groupWasAwake && Date\.now\(\) - \(memberWakeFailedAt\.get\(meeting\.id\) \|\| 0\) <= 5 \* 60 \* 1000\) shouldWakeMembers = false;/);
  assert.ok(block.indexOf('shouldWakeMembers = false') < block.indexOf('if (shouldWakeMembers)'), 'cool-down applied after the explicit request');
  assert.match(block, /\.then\(\(\) => memberWakeFailedAt\.delete\(meeting\.id\)/);
});

// ── 负责人 #1363 F（Issue #97）：小队群打开时只叫醒负责人（真实唤醒控制器 + 真实小队配置口径）──
test('F a squad group wakes only its leader when opened (sidebar click, auto wake, or a dormant group alike); other groups unchanged', async () => {
  const { createMeetingMemberWake, squadWakeTargets } = require('../renderer/meeting-member-wake');
  const sessions = new Map(['s1', 's2', 's3', 's4'].map(id => [id, { status: 'dormant', suspendReason: 'idle-timeout', title: id }]));
  const meeting = { id: 'squad-room', groupChat: true, subSessions: ['s1', 's2', 's3', 's4'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }, { memberId: 'm3' }, { memberId: 'm4' }] };
  const resumed = [];
  const wake = createMeetingMemberWake({ getSession: id => sessions.get(id), resumeSession: async id => { resumed.push(id); return { ok: true }; } });
  // 负责人是成员 2（不是第一位）。
  const only = squadWakeTargets(meeting, { enabled: true, leaderMemberId: 'm2' });
  assert.deepEqual(only, ['s2']);
  await wake(meeting, { skipUserSuspended: false, onlyIds: only });
  assert.deepEqual(resumed, ['s2'], 'only the leader, even when the whole group was dormant');
  resumed.length = 0;
  assert.equal(squadWakeTargets(meeting, { enabled: false, leaderMemberId: 'm2' }), null, 'squad off: wake as before');
  await wake({ ...meeting, id: 'plain-room' }, { onlyIds: squadWakeTargets(meeting, null) });
  assert.deepEqual(resumed, ['s1', 's2', 's3', 's4']);
  // 渲染层：所有会触发唤醒的入口（侧栏点开传 wakeDormantMembers:true、自动唤醒、整群休眠后打开）都走同一处，带上小队口径。
  const renderer = fsx.readFileSync(pathx.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const i = renderer.indexOf('if (shouldWakeMembers) {');
  const block = renderer.slice(i, renderer.indexOf('MeetingRoom.openMeeting(meetingId', i));
  assert.match(block, /require\('\.\/squad-ui\.js'\)\.load\(meeting\.id\)/);
  assert.match(block, /squadWakeTargets\(meeting, squad\?\.config\)/);
  assert.match(block, /wakeDormantMeetingMembers\(meeting, \{ skipUserSuspended: groupWasAwake, onlyIds \}\)/);
  assert.equal((renderer.match(/wakeDormantMeetingMembers\(meeting/g) || []).length, 1, 'no other wake path bypasses it');
});
