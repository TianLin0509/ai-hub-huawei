'use strict';
// 唤醒途中永久删除会话：不能在删除之后再拉起 CLI（隔离 Hub 实测：唤醒后 0–1.5 秒内删除，claude.exe 留在后台成孤儿）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SessionManager } = require('../core/session-manager');

test('删除登记后 createSession 拒绝再拉起同一会话（不 spawn），code=session-deleted', () => {
  let reached = false;
  const fake = Object.create(SessionManager.prototype);
  fake.reserveSessionOpen = () => { reached = true; };
  fake.markSessionDeleted('s-del');
  assert.equal(fake.isSessionDeleted('s-del'), true);
  assert.throws(() => fake.createSession('claude', { id: 's-del', cwd: 'D:/w' }), e => e.code === 'session-deleted');
  assert.equal(reached, false, '在登记预约、拉进程之前就拒绝');
  assert.equal(fake.isSessionDeleted('s-other'), false, '别的会话不受影响');
});

test('冷启动探测 CLI 能力期间被删除：探测完不再拉起，并释放打开预约', async () => {
  const capabilities = require('../core/cli-capabilities');
  const saved = { providerForKind: capabilities.providerForKind, snapshot: capabilities.snapshot, prepareForKind: capabilities.prepareForKind };
  let finishProbe;
  capabilities.providerForKind = () => 'claude';
  capabilities.snapshot = () => ({});
  capabilities.prepareForKind = () => new Promise(r => { finishProbe = r; });
  try {
    const fake = Object.create(SessionManager.prototype);
    fake.sessions = new Map();
    const released = [];
    fake.openLeases = new Map();
    fake.reserveSessionOpen = id => { fake.openLeases.set(id, { nonce: 'n1' }); return 'n1'; };
    fake._releaseOpenSession = id => { released.push(id); fake.openLeases.delete(id); };
    let spawned = false;
    fake._createSession = () => { spawned = true; return {}; };
    const pending = fake.createSession('claude', { id: 'cold-1', cwd: 'D:/w' });
    assert.ok(pending && typeof pending.then === 'function', '冷启动走异步探测');
    fake.markSessionDeleted('cold-1');   // 删除时会话还不在列表里
    await new Promise(r => setTimeout(r, 10));   // 探测已开始
    finishProbe();
    await assert.rejects(pending, e => e.code === 'session-deleted');
    assert.equal(spawned, false, '探测完不拉起进程');
    assert.deepEqual(released, ['cold-1'], '释放打开预约');
  } finally { Object.assign(capabilities, saved); }
});

test('delete-session：先登记删除再关会话；会话还没在主进程里（正在唤醒）也登记', async () => {
  const handlers = new Map();
  const calls = [];
  const manager = {
    markSessionDeleted: id => calls.push(['mark', id]),
    closeSession: id => calls.push(['close', id]),
    on() {}, removeListener() {}, getSession: () => undefined,
  };
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (n, fn) => handlers.set(n, fn), on() {} }, {
    sessionManager: manager, sendToRenderer() {},
  });
  const result = await handlers.get('delete-session')(null, 'waking-1');
  assert.equal(result.ok, true);
  assert.deepEqual(calls.slice(0, 2), [['mark', 'waking-1'], ['close', 'waking-1']]);
});

test('渲染端：唤醒被拒时会话已从列表删掉就安静返回，不弹「未能启动」', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const i = src.indexOf('async function resumeDormantSession');
  assert.match(src.slice(i, i + 2600), /if \(!sessions\.has\(hubId\)\) return null;\s*throw error;/);
});

test('唤醒的登录检查期间被删除：登录完立即短路，不再预约、不再启动', async () => {
  const os = require('os');
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-del-'));
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const caps = require('../core/codeagent-capabilities');
  const savedPrepare = caps.prepareForKind;
  caps.prepareForKind = async () => {};   // 不在单测里真去探测本机 CLI
  try {
    const deleted = new Set();
    const calls = [];
    const manager = {
      isSessionDeleted: id => deleted.has(id),
      reserveSessionOpen: id => { calls.push(['reserve', id]); return 'n'; },
      cancelReservedOpen: id => calls.push(['cancel', id]),
      createSession: () => { calls.push(['create']); return { id: 'x' }; },
      getSession: () => undefined, hasLiveSession: () => false,
    };
    let finishAuth;
    const resume = require('../main/ipc/resume-session-handlers').createResumeSessionHandler({
      fs, os, path, getHookPort: () => 0, getHubDataDir: () => dir, sessionManager: manager,
      isClaudeFamily: () => true, isCodexBaseKind: () => false, findTranscriptByCCSessionId: () => null,
      meetingManager: { getAllMeetings: () => [] }, registerSessionForTap() {}, sendToRenderer() {}, slotIds: [],
      ensureLaunchAuth: () => new Promise(r => { finishAuth = r; }),
    });
    const pending = resume({ hubId: 'waking-auth', kind: 'claude', cwd: dir });
    for (let i = 0; i < 100 && !finishAuth; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(typeof finishAuth, 'function', '正在等登录检查');
    deleted.add('waking-auth');
    finishAuth();
    await assert.rejects(pending, e => e.code === 'session-deleted');
    assert.deepEqual(calls, [], '没有预约、没有启动');
  } finally {
    caps.prepareForKind = savedPrepare;
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('群聊删成员、关会议室：关成员前先登记删除', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'meeting-handlers.js'), 'utf8');
  assert.match(src, /sessionManager\.markSessionDeleted\?\.\(sessionId\);\s*sessionManager\.closeSession\(sessionId\);/);
  assert.match(src, /for \(const sid of subIds\) \{\s*sessionManager\.markSessionDeleted\?\.\(sid\);\s*sessionManager\.closeSession\(sid\);/);
});

test('群聊成员唤醒：唤醒途中被删的成员不算「唤醒失败」，其他失败照常汇总', async () => {
  const { createMeetingMemberWake } = require('../renderer/meeting-member-wake.js');
  const sessions = new Map([['m1', { title: '成员1', status: 'dormant' }], ['m2', { title: '成员2', status: 'dormant' }], ['m3', { title: '成员3', status: 'dormant' }]]);
  const wake = createMeetingMemberWake({
    getSession: id => sessions.get(id),
    resumeSession: async id => {
      if (id === 'm1') { sessions.delete('m1'); return null; }                 // 删成员：渲染端已移除
      if (id === 'm2') throw new Error("Error invoking remote method 'resume-session': Error: 会话已删除，不再启动"); // 关群聊
      throw new Error('登录失败');
    },
  });
  await assert.rejects(wake({ id: 'room', subSessions: ['m1', 'm2', 'm3'] }), e => {
    assert.equal(e.message, '成员3：登录失败', '只汇总真正的失败');
    return true;
  });
  sessions.set('m1', { title: '成员1', status: 'dormant' });
  const ok = createMeetingMemberWake({ getSession: id => sessions.get(id), resumeSession: async id => { sessions.delete(id); return null; } });
  await ok({ id: 'room2', subSessions: ['m1'] });   // 全部是删掉的成员：不报错
});

test('删群（meeting-closed）：休眠 / 正在唤醒的成员一并移除，单独打开过的成员主区与唤醒读秒一起收尾', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const i = src.indexOf("ipcRenderer.on('meeting-closed'");
  const body = src.slice(i, src.indexOf('renderSessionList();', i));
  const at = needle => { const k = body.indexOf(needle); assert.ok(k >= 0, needle); return k; };
  // 成员取并集：群记录里的 + 本地标着属于这个群的
  at('new Set(meetings[meetingId]?.subSessions || [])');
  at('if (s?.meetingId === meetingId) dormantMembers.add(sid)');
  // 顺序：先摘草稿控制器（免得收尾清草稿时又存一份）→ 收起唤醒读秒 → 和在线会话关掉同一套收尾
  assert.ok(at('nativeDraftControllers.delete(sid)') < at('finishClosedSession(sid)'));
  assert.ok(at('releaseClosedSessionView(sid)') < at('finishClosedSession(sid)'));
  // 删群不再因为引用别的模块的私有集合抛错（原来抛 ReferenceError，关主区、重绘侧栏都没执行）
  assert.doesNotMatch(body, /_expandedMeetings/);
  at('sessionListRenderer.forgetMeeting(meetingId)');
  // 共用收尾里：清草稿在删会话记录之前，正打开着就回主页
  const fin = src.slice(src.indexOf('function finishClosedSession('), src.indexOf('function finishClosedSession(') + 3000);
  assert.ok(fin.indexOf('clearFloatingInputDraft(sessionId)') < fin.indexOf('sessions.delete(sessionId)'));
  assert.ok(fin.indexOf('wakeSurface.clear(sessionId)') >= 0, '收尾里收起唤醒读秒');
  assert.match(fin, /if \(activeSessionId === sessionId\) \{\s*activeSessionId = null;\s*returnHomeAfterActiveClosed\(\);/);
  // 回主页复用 Esc 回主页的同一套主区收尾，不手写半套
  const home = src.slice(src.indexOf('function returnHomeAfterActiveClosed('), src.indexOf('function returnHomeAfterActiveClosed(') + 1200);
  assert.match(home, /shellController\.restoreLauncherShell\(\);/);
  assert.match(home, /if \(covered\) terminalPanelEl\.style\.display = priorDisplay;/);
  assert.match(home, /if \(!covered\) \{\s*setShellNavActive\('home'\);/);
  // 删当前打开的群也走同一个回主页
  // （#1153：外层选中或群聊面板正显示着它都算，统一走 leaveMeetingView → returnHomeAfterActiveClosed）
  assert.match(body, /leaveMeetingView\(meetingId\);/);
  assert.match(src, /function leaveMeetingView\(meetingId\) \{[\s\S]{0,500}goHome: returnHomeAfterActiveClosed/);
  // 关会话不再碰从未定义的 memberCardDefaults
  assert.doesNotMatch(src, /memberCardDefaults\.delete/);
  assert.ok(at('finishClosedSession(sid)') < at('delete meetings[meetingId]'), '先按会议室取成员再删会议室');
});

test('唤醒读秒：clear 后不再留 waking 项和 250ms 定时器（checking 阶段删群也能收住）', () => {
  const { createWakeSurface } = require('../renderer/wake-surface');
  const timers = new Set();
  let n = 0;
  const doc = { hidden: true, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
  const ws = createWakeSurface({ document: doc, getSession: () => null, getActiveSessionId: () => 'm1',
    setTick: () => { const t = ++n; timers.add(t); return t; }, clearTick: t => timers.delete(t),
    setTimer: () => 0, clearTimer: () => {} });
  ws.begin('m1', 'checking');
  assert.equal(timers.size, 1, 'checking 阶段在走秒');
  ws.clear('m1');
  assert.equal(timers.size, 0, '定时器应已清掉');
  assert.equal(ws.isWaking('m1'), false);
});
