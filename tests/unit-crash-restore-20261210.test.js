'use strict';
// 负责人 #1362（Issue #713 / #82）：界面崩溃或卡死被救援、自动重新载入后，回到原来打开的群 / 会话，
// 顶部提示「界面刚才卡住了，已自动恢复」；同一个群 10 分钟内第 2 次出事不再自动打开，回主页并说明是哪个群。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { installRendererCrashRecovery, HEARTBEAT_CHANNEL } = require('../core/renderer-crash-recovery.js');
const { createCrashRestorePlanner, createRecoveryMailbox, recoveryNotice, REPEAT_WINDOW_MS } = require('../core/crash-restore-plan.js');
const payload = (reason, restore) => { const m = createRecoveryMailbox(); m.put(reason, restore); return m.take(); };

function harness() {
  const win = new EventEmitter();
  const contents = new EventEmitter();
  Object.assign(contents, { loadURL() {}, getOSProcessId: () => 42, isCrashed: () => false, forcefullyCrashRenderer() {} });
  Object.assign(win, { webContents: contents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true });
  const ipcMain = new EventEmitter();
  const reloads = [], timers = [];
  let t = 1_000_000;
  installRendererCrashRecovery(win, {
    app: { getAppMetrics: () => [] }, ipcMain, log: () => {}, reload: info => reloads.push(info), now: () => t,
    setTimeoutFn: fn => { timers.push(fn); return timers.length; }, setIntervalFn: () => ({ unref() {} }), hangStacks: false,
  });
  return {
    beat: view => ipcMain.emit(HEARTBEAT_CHANNEL, { sender: contents }, { visibility: 'visible', view }),
    crash: (reason = 'crashed') => { contents.emit('render-process-gone', {}, { reason, exitCode: 2 }); timers.shift()(); return reloads.at(-1); },
    advance: ms => { t += ms; },
  };
}

test('出事时记下打开的群：重新载入带 restoreMeeting；同一个群 10 分钟内第 2 次改为 blockedMeeting', () => {
  const h = harness();
  h.beat({ meetingId: 'g-long', sessionId: null });
  const first = h.crash();
  assert.deepEqual(first.restore, { meetingId: 'g-long', sessionId: null, blocked: false });
  assert.deepEqual(payload('stall', first.restore), { reason: 'stall', restore: { meetingId: 'g-long', sessionId: null, blocked: false } });
  h.advance(60_000);
  h.beat({ meetingId: 'g-long', sessionId: null });
  const second = h.crash();
  assert.equal(second.restore.blocked, true, '第 2 次不再自动打开');
  assert.equal(payload('crashed', second.restore).restore.blocked, true);
});

test('超过 10 分钟再出事、或换了群：照常恢复；旧版心跳（只发可见性字符串）不恢复也不报错；会话同样恢复', () => {
  const planner = createCrashRestorePlanner({ now: (() => { let t = 0; return () => (t += REPEAT_WINDOW_MS + 1); })() });
  assert.equal(planner.plan({ meetingId: 'a' }).blocked, false);
  assert.equal(planner.plan({ meetingId: 'a' }).blocked, false, '隔了 10 分钟以上');
  const h = harness();
  h.beat({ meetingId: 'a' }); h.crash();
  h.beat({ meetingId: 'b' });
  assert.equal(h.crash().restore.meetingId, 'b');
  assert.equal(h.crash().restore.meetingId, null, '这次没有新心跳，不拿上一次的页面去恢复');
  const old = harness();
  old.beat(undefined);
  assert.deepEqual(payload('crashed', old.crash().restore), { reason: 'crashed', restore: null });
  const s = harness();
  s.beat({ meetingId: null, sessionId: 'sess-1' });
  assert.equal(payload('stall', s.crash().restore).restore.sessionId, 'sess-1');
});

test('一次性载荷：取一次就清空（页面自己刷新、相对链接都拿不到第二次）', () => {
  const m = createRecoveryMailbox();
  assert.equal(m.take(), null);
  m.put('stall', { meetingId: 'g', sessionId: null, blocked: false });
  assert.equal(m.take().reason, 'stall');
  assert.equal(m.take(), null);
});

test('界面开机：恢复时提示「界面刚才卡住了，已自动恢复」并打开原来的群；第 2 次说明是哪个群；群已删除时不说已恢复', () => {
  const exists = (kind, id) => kind === 'meeting' && id === 'g-long';
  const nameOf = (kind, id) => (exists(kind, id) ? 'OLLA 长讨论' : '');
  const ok = recoveryNotice(payload('stall', { meetingId: 'g-long', sessionId: null, blocked: false }), { exists, nameOf });
  assert.match(ok.text, /^界面刚才卡住了，已自动恢复到原来的页面/);
  assert.deepEqual(ok.open, { meetingId: 'g-long' });
  const blocked = recoveryNotice(payload('stall', { meetingId: 'g-long', sessionId: null, blocked: true }), { exists, nameOf });
  assert.equal(blocked.open, null);
  assert.match(blocked.text, /「OLLA 长讨论」10 分钟内连续两次让界面卡住，这次没有自动打开它，先回到主页/);
  const gone = recoveryNotice(payload('crashed', { meetingId: 'deleted', sessionId: null, blocked: false }), { exists, nameOf });
  assert.equal(gone.open, null);
  assert.doesNotMatch(gone.text, /已自动恢复/, '群已删除：不先弹「已自动恢复」');
  assert.match(gone.text, /原来打开的群已不存在/);
  assert.match(recoveryNotice(payload('crashed', null)).text, /^界面刚才崩溃了，已自动恢复/);
  assert.equal(recoveryNotice(null), null);
});

test('接线（m16 审查 P1-1/P1-2/P1-3）：主进程一次性 IPC 下发、不进地址；界面在启动默认视图之后用 selectMeeting / selectSession 恢复', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /ipcMain\.handle\('hub:crash-recovery-take', event => \(!win\.isDestroyed\(\) && event\.sender === win\.webContents \? crashMailbox\.take\(\) : null\)\)/);
  assert.match(main, /crashMailbox\.put\(reason, restore\);\s*hangStackOptIn\?\.arm\(\); return win\.loadFile\(path\.join\(__dirname, 'renderer', 'index\.html'\)\);/);
  assert.doesNotMatch(main, /query: \{ recovered:|recoveryQuery/, '恢复信息不放进页面地址');
  const r = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
  assert.match(r, /ipcRenderer\.send\('hub:renderer-heartbeat', \{ visibility: pageState\(\), view: \{ meetingId,/);
  assert.doesNotMatch(r, /location\.search[^\n]*recover/, '不从地址读恢复信息');
  const take = r.indexOf("ipcRenderer.invoke('hub:crash-recovery-take')");
  assert.ok(take > r.indexOf("applyViewMode('pty', { remember: false });") && take > r.indexOf('if (startupOnHome) escapeToHome();'), '恢复在启动默认视图之后');
  const body = r.slice(take, take + 2000);
  assert.match(body, /escapeToHome\(\); await selectMeeting\(notice\.open\.meetingId\);/, '群走 selectMeeting（会唤醒休眠群、不和主页各占半屏）');
  assert.match(body, /await selectSession\(notice\.open\.sessionId\)/);
  assert.match(body, /Object\.hasOwn\(meetings, id\)/);
  assert.doesNotMatch(body, /MeetingRoom\.openMeeting/);
});
