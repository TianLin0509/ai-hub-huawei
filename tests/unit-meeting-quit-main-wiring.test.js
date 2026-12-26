'use strict';
// 会议录制中退出（Issue #148）主进程与会议页接线：
// - 退出被主窗口拦下时，主进程发 hub:quit-blocked 并放行一次 hub:quit-after-meeting；别的窗口拦下不发、不放行。
// - hub:quit-after-meeting 只认主窗口主页面，且必须在 quit-blocked 之后、只能用一次（不绕过「会话正在回答」确认）。
// - 退出没成：主进程发 hub:quit-failed、把最小化的窗口还原并聚焦（确认框看得见），会议页发起的退出可再试一次。
// - 会议页把 quit-blocked / quit-failed / beforeunload 接到 guard 上，dispose 时解绑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createMeetingQuitGate, handleQuitAfterMeeting } = require('../main/meeting-quit-gate');
const { wireMeetingQuit } = require('../renderer/meeting-quit-guard');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function slice(head) {
  const a = source.indexOf(head); assert.ok(a > 0, head);
  const m = /\r?\n}\r?\n/.exec(source.slice(a)); return source.slice(a, a + m.index + m[0].length);
}

function fakeWindow(name, { minimized = false } = {}) {
  const win = new EventEmitter(), contents = new EventEmitter();
  Object.assign(contents, { sent: [], mainFrame: { name }, isDestroyed: () => false, send(ch, data) { this.sent.push([ch, data]); } });
  Object.assign(win, { name, webContents: contents, minimized, visible: !minimized, focused: false, veto: false,
    isDestroyed: () => false, isMinimized() { return this.minimized; }, isVisible() { return this.visible; },
    restore() { this.minimized = false; this.visible = true; }, show() { this.visible = true; }, focus() { this.focused = true; },
    close() { if (this.veto) contents.emit('will-prevent-unload'); else this.emit('closed'); } });
  return win;
}

function mainContext({ windows, mainWindow, gate = createMeetingQuitGate() }) {
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, process: { env: {} }, setTimeout, clearTimeout, Promise, Error, String, Number, Set,
    BrowserWindow: { getAllWindows: () => windows }, mainWindow, meetingQuitGate: gate, shutdownForRestart: false,
    hubPetController: null, desktopNotificationController: null, globalVoice: null, trayController: { resetQuitting() {} },
    companyForumBrowser: null, companyAttendanceBrowser: null, companyW3Browser: null,
    require: name => name === './main/w3-builtin-browser' ? { getBuiltinWindows: () => [] } : {},
    appUpdateControllerRef: null, companyHubAdmin: () => null, createWindow() {}, keepIsolatedE2EWindowHidden: () => false,
    reassertHubWindowIcon() {},
  });
  vm.runInContext('var shutdownDrainState = "idle";\n' + slice('function focusPrimaryWindow()') + slice('function restoreWindowAfterFailedShutdown(') + slice('async function closeWindowsForShutdown('), context);
  return context;
}

test('主窗口（会议页）拦下退出：发 hub:quit-blocked，放行一次 quit-after-meeting', async () => {
  const main = fakeWindow('main'); main.veto = true;
  const gate = createMeetingQuitGate();
  const ctx = mainContext({ windows: [main], mainWindow: main, gate });
  await assert.rejects(ctx.closeWindowsForShutdown(50), /未保存/);
  assert.deepEqual(main.webContents.sent.map(x => x[0]), ['hub:quit-blocked']);
  assert.equal(main.webContents.sent[0][1].updateRestart, false);
  assert.equal(gate.take(), true, '拦下后放行一次'); assert.equal(gate.take(), false, '只能用一次');
});

test('别的窗口拦下退出：不发 quit-blocked，也不放行', async () => {
  const main = fakeWindow('main'), other = fakeWindow('other'); other.veto = true;
  const gate = createMeetingQuitGate();
  const ctx = mainContext({ windows: [other, main], mainWindow: main, gate });
  await assert.rejects(ctx.closeWindowsForShutdown(50), /未保存/);
  assert.deepEqual(other.webContents.sent, []); assert.deepEqual(main.webContents.sent, []); assert.equal(gate.take(), false);
});

test('退出没成：发 hub:quit-failed，最小化的窗口先还原再聚焦；会议页发起的那次可再试一次', () => {
  const main = fakeWindow('main', { minimized: true }); const gate = createMeetingQuitGate();
  gate.arm(); assert.equal(gate.take(), true); // 会议页存完后请求了退出
  const ctx = mainContext({ windows: [main], mainWindow: main, gate });
  ctx.restoreWindowAfterFailedShutdown('有会话没能安全收尾');
  assert.equal(JSON.stringify(main.webContents.sent), JSON.stringify([['hub:quit-failed', { reason: '有会话没能安全收尾' }]]));
  assert.equal(main.minimized, false, '最小化窗口被还原'); assert.equal(main.focused, true);
  assert.equal(gate.take(), true, '「再试一次退出」能用'); assert.equal(gate.take(), false);
});

test('不是会议页发起的退出失败：不额外放行', () => {
  const main = fakeWindow('main'); const gate = createMeetingQuitGate();
  mainContext({ windows: [main], mainWindow: main, gate }).restoreWindowAfterFailedShutdown('x');
  assert.equal(gate.take(), false);
});

test('hub:quit-after-meeting：只认主窗口主页面，且只在被会议拦下之后放行一次', () => {
  const main = fakeWindow('main'), other = fakeWindow('other'); let quits = 0;
  const gate = createMeetingQuitGate(), deps = { mainWindow: main, gate, quit: () => { quits++; } };
  const fromMain = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  assert.equal(handleQuitAfterMeeting(fromMain, deps).ok, false, '没被拦下过：不放行（防绕过「会话正在回答」确认）');
  gate.arm();
  assert.equal(handleQuitAfterMeeting({ sender: other.webContents, senderFrame: other.webContents.mainFrame }, deps).ok, false, '别的窗口');
  assert.equal(handleQuitAfterMeeting({ sender: main.webContents, senderFrame: { name: 'iframe' } }, deps).ok, false, '主窗口里的子 frame');
  assert.equal(quits, 0);
  assert.deepEqual(handleQuitAfterMeeting(fromMain, deps), { ok: true }); assert.equal(quits, 1);
  assert.equal(handleQuitAfterMeeting(fromMain, deps).ok, false, '一次性'); assert.equal(quits, 1);
});

test('放行 10 分钟过期；新一轮退出开始时作废', () => {
  let t = 0; const gate = createMeetingQuitGate({ now: () => t });
  gate.arm(); t = 10 * 60 * 1000 + 1; assert.equal(gate.take(), false);
  gate.arm(); gate.disarm(); assert.equal(gate.take(), false);
});

test('main.js 接线：IPC 走 handleQuitAfterMeeting，新一轮退出先作废放行', () => {
  assert.match(source, /ipcMain\.handle\('hub:quit-after-meeting', \(event\) => require\('\.\/main\/meeting-quit-gate'\)\.handleQuitAfterMeeting\(event,/);
  assert.match(slice('function beginGracefulHubShutdown('), /meetingQuitGate\.disarm\(\)/);
});

test('会议页接线：quit-blocked 交给 guard，quit-failed 带原因，beforeunload 在录制中拦下、选了仍然退出后放行；dispose 解绑', () => {
  const ipc = new EventEmitter(), win = new EventEmitter(); win.addEventListener = win.on.bind(win); win.removeEventListener = win.off.bind(win);
  const calls = []; let active = true, forced = false;
  const guard = { handle: info => { calls.push(['handle', info]); return Promise.resolve('idle'); }, failed: r => calls.push(['failed', r]), forced: () => forced };
  const unwire = wireMeetingQuit({ ipcRenderer: ipc, window: win, guard, holdsUnload: () => active });
  ipc.emit('hub:quit-blocked', {}, { updateRestart: true }); ipc.emit('hub:quit-failed', {}, { reason: '有会话没能安全收尾' });
  assert.deepEqual(calls, [['handle', { updateRestart: true }], ['failed', '退出被取消：有会话没能安全收尾']]);
  const unload = () => { const e = { prevented: false, preventDefault() { this.prevented = true; } }; win.emit('beforeunload', e); return e.prevented; };
  assert.equal(unload(), true, '录制中拦下关闭'); forced = true; assert.equal(unload(), false, '仍然退出后放行');
  forced = false; active = false; assert.equal(unload(), false, '不在录制不拦');
  unwire(); assert.equal(ipc.listenerCount('hub:quit-blocked') + ipc.listenerCount('hub:quit-failed') + win.listenerCount('beforeunload'), 0);
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(page, /const unwireQuit = wireMeetingQuit\(\{ ipcRenderer, window, guard: quitGuard, holdsUnload, message \}\)/);
  assert.match(page, /dispose: \(\) => \{ unwireQuit\(\);/);
});

test('确认框取消：主进程撤销放行（只认主窗口主页面）；被拒请求带 final，页面不给「再试一次退出」', () => {
  const { handleQuitCancelled } = require('../main/meeting-quit-gate');
  const main = fakeWindow('main'), other = fakeWindow('other'); const gate = createMeetingQuitGate();
  const fromMain = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  gate.arm(); assert.equal(handleQuitCancelled({ sender: other.webContents, senderFrame: other.webContents.mainFrame }, { mainWindow: main, gate }).ok, false);
  assert.equal(handleQuitCancelled(fromMain, { mainWindow: main, gate }).ok, true); assert.equal(gate.take(), false, '取消后不再放行');
  const r = handleQuitAfterMeeting(fromMain, { mainWindow: main, gate, quit: () => {} }); assert.equal(r.ok, false); assert.equal(r.final, true);
  assert.match(source, /ipcMain\.handle\('hub:meeting-quit-cancelled', \(event\) => require\('\.\/main\/meeting-quit-gate'\)\.handleQuitCancelled\(event,/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8'), /cancelled: \(\) => ipcRenderer\.invoke\('hub:meeting-quit-cancelled'\)/);
});
