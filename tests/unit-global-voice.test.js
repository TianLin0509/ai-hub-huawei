'use strict';
// 全桌面按住说话（2026-12-10）：开关关闭零钩子零进程零定时器、按住 / 松开状态机、焦点变化分支、静音段不送识别、设置读写。
// 键盘助手与浮条窗口都用假的（不起 PowerShell、不建窗口）；真进程冒烟见 tests/smoke-global-voice-keys.js。
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { PttMachine } = require('../core/global-voice/ptt-machine');
const { createGate } = require('../renderer/global-voice/capture-gate');
const { createGlobalVoice } = require('../main/global-voice-controller');
const keyHelper = require('../core/global-voice/key-helper');

// ---------- 假定时器 ----------
function clock() {
  let now = 0, seq = 0; const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: id => { timers.delete(id); },
    advance(ms) { now += ms; for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (t.at <= now && timers.has(id)) { timers.delete(id); t.fn(); } },
    count: () => timers.size,
  };
}

test('状态机：按住满 0.3 秒才开始；提前松开、组合键都不开始', () => {
  const c = clock(), log = [];
  const m = new PttMachine({ ...c, onStart: () => log.push('start'), onStop: () => log.push('stop'), onCancel: (_t, r) => log.push('cancel:' + r) });
  m.keyDown({ hwnd: '1' }); c.advance(200); m.keyUp();
  assert.deepEqual(log, []); assert.equal(m.state, 'idle'); assert.equal(c.count(), 0, '轻点：定时器已清');
  m.keyDown({ hwnd: '1' }); c.advance(100); m.other(); c.advance(500);
  assert.deepEqual(log, [], '右 Ctrl+C 这类组合键不触发'); assert.equal(m.state, 'idle'); assert.equal(c.count(), 0);
  m.keyDown({ hwnd: '1' }); c.advance(300);
  assert.deepEqual(log, ['start']); assert.equal(m.state, 'recording'); assert.equal(c.count(), 0, '录音期间不挂定时器');
  c.advance(2000); m.keyUp();
  assert.deepEqual(log, ['start', 'stop']); assert.equal(m.state, 'finishing');
  m.finished(); assert.equal(m.state, 'idle');
});

test('状态机：按住太短视为误按取消；上一段没处理完再按提示忙；abort 回 idle', () => {
  const c = clock(), log = [];
  const m = new PttMachine({ ...c, onStart: () => log.push('start'), onStop: () => log.push('stop'), onCancel: (_t, r) => log.push('cancel:' + r), onBusy: () => log.push('busy') });
  m.keyDown({ hwnd: '1' }); c.advance(300); c.advance(300); m.keyUp();
  assert.deepEqual(log, ['start', 'cancel:too-short']); assert.equal(m.state, 'idle');
  m.keyDown({ hwnd: '1' }); c.advance(300); c.advance(1200); m.keyUp();
  m.keyDown({ hwnd: '1' });
  assert.deepEqual(log.slice(-2), ['stop', 'busy']); assert.equal(m.state, 'finishing');
  m.abort(); assert.equal(m.state, 'idle'); assert.equal(log.at(-1), 'cancel:aborted');
  m.keyDown({ hwnd: '1' }); c.advance(1); m.abort(); assert.equal(c.count(), 0, 'pending 时 abort 清掉定时器');
});

test('静音闸门：没开口前一块也不放行；开口时带上约 0.5 秒前导；整段另存供重试', () => {
  const g = createGate({ threshold: 0.02, prerollChunks: 3 });
  for (let i = 0; i < 10; i++) assert.deepEqual(g.push('s' + i, 0.001), []);
  assert.equal(g.heard(), false, '按住不说话：什么都没送');
  assert.deepEqual(g.push('v0', 0.3), ['s8', 's9', 'v0'], '首次开口连同前 2 块一起放行');
  assert.deepEqual(g.push('s10', 0.0), ['s10'], '开口后静音也照常送（句中停顿）');
  assert.equal(g.recorded().length, 12);
});

// ---------- 控制器：假助手 + 假窗口 ----------
function fakeEnv() {
  const spawned = [], windows = [], ipc = new EventEmitter();
  const ipcMain = { on: (ch, fn) => ipc.on(ch, fn), removeListener: (ch, fn) => ipc.removeListener(ch, fn), handle() {} };
  class FakeWin extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.destroyed = false; this.shown = false; this.sent = [];
      const self = this;
      this.webContents = new EventEmitter(); this.webContents.id = windows.length + 100;
      this.webContents.send = (ch, msg) => self.sent.push(msg);
      this.webContents.setWindowOpenHandler = () => {};
      windows.push(this);
    }
    loadFile() { setImmediate(() => this.webContents.emit('did-finish-load')); return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    setAlwaysOnTop() {} setBounds(b) { this.bounds = b; } getBounds() { return this.bounds; } showInactive() { this.shown = true; } hide() { this.shown = false; }
  }
  const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }), getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) };
  const startHelper = opts => {
    const h = new EventEmitter(); h.opts = opts; h.alive = true; h.typed = [];
    h.typeResult = { ok: true, chars: 0 };
    h.type = async (hwnd, text) => { h.typed.push({ hwnd, text }); return h.typeResult.ok ? { ok: true, chars: text.length } : h.typeResult; };
    h.stop = () => { if (!h.alive) return; h.alive = false; h.stopped = true; h.emit('exit', 0); };
    h.isAlive = () => h.alive; h.pid = 4242 + spawned.length;
    spawned.push(h); setImmediate(() => h.alive && h.emit('ready'));
    return h;
  };
  return { spawned, windows, ipc, ipcMain, FakeWin, screen, startHelper };
}
const tick = () => new Promise(r => setImmediate(r));

test('开关关闭：零钩子、零进程、零窗口、零定时器；关掉后立即卸载', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: false });
  assert.equal(e.spawned.length, 0, '关着不起键盘助手（也就没有钩子）');
  assert.equal(e.windows.length, 0); assert.equal(c.count(), 0);
  const st = gv.state();
  assert.equal(st.helper, 'off'); assert.equal(st.machineTimer, false); assert.deepEqual(st.timers, { idle: false, hide: false, restart: false });
  gv.apply({ enabled: true, hotkey: 'rctrl' }); await tick();
  assert.equal(e.spawned.length, 1); assert.equal(gv.status().helper, 'ready');
  gv._test.down({ hwnd: '77', pid: 9 }); await tick();
  assert.equal(e.windows.length, 1, '按下时就准备浮条窗口');
  gv.apply({ enabled: false });
  assert.equal(e.spawned[0].stopped, true, '关闭：助手进程退出，钩子随之卸载');
  assert.equal(e.windows[0].destroyed, true, '关闭：浮条窗口销毁');
  assert.equal(c.count(), 0, '关闭：没有残留定时器');
  assert.equal(gv.status().helper, 'off');
  assert.equal(e.spawned.length, 1, '关闭后不再自动重起');
});

test('完整流程：按住→录音→松开→识别→送字到按下时的窗口', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300);
  const win = e.windows[0];
  assert.equal(win.opts.focusable, false, '浮条不抢焦点'); assert.equal(win.shown, true);
  const start = win.sent.find(m => m.op === 'start'); assert.ok(start);
  c.advance(1500); h.emit('up');
  assert.ok(win.sent.find(m => m.op === 'stop' && m.id === start.id));
  await gv._test.report({ id: start.id, kind: 'text', text: '今天测一下全局语音' });
  assert.deepEqual(h.typed, [{ hwnd: '77', text: '今天测一下全局语音' }]);
  assert.ok(win.sent.find(m => m.op === 'done' && m.chars === 9));
  assert.equal(gv.state().machine, 'idle');
});

test('焦点变化：不送字，文字留在浮条供复制', async () => {
  const e = fakeEnv(), c = clock(); let copied = '';
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1, clipboard: { writeText: t => { copied = t; } } });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0]; h.typeResult = { ok: false, reason: 'focus-changed', hwnd: '88' };
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const win = e.windows[0], id = win.sent.find(m => m.op === 'start').id;
  await gv._test.report({ id, kind: 'text', text: '换窗口了' });
  const held = win.sent.find(m => m.op === 'held');
  assert.ok(held && held.text === '换窗口了' && /焦点已换/.test(held.reason));
  assert.equal(win.bounds.height > 100, true, '浮条展开显示文字与复制按钮');
  gv._test.action({ op: 'copy', text: held.text });
  assert.equal(copied, '换窗口了', '只在用户点「复制」时写剪贴板');
});

test('静音与失败：没说话不送字；识别失败给原因与重试，重试走同一段录音', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const win = e.windows[0];
  let id = win.sent.filter(m => m.op === 'start').at(-1).id;
  await gv._test.report({ id, kind: 'silent' });
  assert.equal(h.typed.length, 0); assert.ok(win.sent.find(m => m.op === 'notice' && /没听到/.test(m.text)));
  h.emit('down', { hwnd: '77', pid: 9 }); c.advance(300); c.advance(1000); h.emit('up');
  id = win.sent.filter(m => m.op === 'start').at(-1).id;
  await gv._test.report({ id, kind: 'error', message: '尚未登录公司 W3 网络，请先在右上角登录 W3 或开启 xGate 免密' });
  const err = win.sent.find(m => m.op === 'error');
  assert.ok(err && err.login === true, '登录类错误带「打开 Hub 登录」按钮');
  gv._test.action({ op: 'retry' });
  assert.ok(win.sent.find(m => m.op === 'retry' && m.id === id), '重试用原录音 id');
  h.emit('down', { hwnd: '77', pid: 9 });
  assert.ok(win.sent.filter(m => m.op === 'notice').some(m => /上一段还在识别/.test(m.text)), '重试期间按住提示忙');
  await gv._test.report({ id, kind: 'text', text: '重试成功' });
  assert.deepEqual(h.typed.at(-1), { hwnd: '77', text: '重试成功' });
});

test('Hub 自己的窗口在前台：不接管，交给窗口内原有的按住右 Ctrl', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 555 });
  gv.apply({ enabled: true }); await tick();
  e.spawned[0].emit('down', { hwnd: '1', pid: 555 }); c.advance(400);
  assert.equal(gv.state().machine, 'idle'); assert.equal(e.windows.length, 0);
});

test('助手意外退出：最多自动重起 3 次；换热键会重起助手', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true, hotkey: 'rctrl' }); await tick();
  for (let i = 0; i < 4; i++) { const h = e.spawned.at(-1); h.alive = false; h.emit('exit', 1); c.advance(3000); }
  assert.equal(e.spawned.length, 4, '首次 + 重起 3 次'); assert.equal(gv.status().helper, 'failed');
  gv.apply({ enabled: false }); gv.apply({ enabled: true, hotkey: 'ctrl+win' }); await tick();
  assert.equal(e.spawned.at(-1).opts.hotkey, 'ctrl+win');
  gv.apply({ enabled: true, hotkey: 'rctrl' }); await tick();
  assert.equal(e.spawned.at(-2).stopped, true); assert.equal(e.spawned.at(-1).opts.hotkey, 'rctrl');
});

test('键盘助手脚本：只上报热键，不含按键名；隐藏窗口启动', () => {
  const script = keyHelper.buildScript('rctrl');
  assert.match(script, /Start\('163', \$false, \$false\)/, '右 Ctrl = VK 0xA3');
  assert.match(keyHelper.buildScript('ctrl+win'), /Start\('162,163;91,92', \$true, \$false\)/);
  assert.doesNotMatch(keyHelper.CSHARP, /Emit\([^)]*vk/, '上报内容里不带虚拟键码');
  let spawnArgs;
  const fakeSpawn = (cmd, args, opts) => {
    spawnArgs = { cmd, opts };
    const child = new EventEmitter(); child.stdin = new EventEmitter(); child.stdin.write = () => true; child.stdin.end = () => {};
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {}; child.kill = () => {}; child.pid = 1;
    setImmediate(() => child.stdout.emit('data', 'READY\nD 123 45\nO\nU\n'));
    return child;
  };
  const h = keyHelper.startKeyHelper({ spawnImpl: fakeSpawn });
  assert.equal(spawnArgs.opts.windowsHide, true, '子进程隐藏窗口');
  const got = [];
  h.on('down', d => got.push(['down', d])); h.on('other', () => got.push(['other'])); h.on('up', () => got.push(['up']));
  return new Promise(resolve => setImmediate(() => { setImmediate(() => {
    assert.deepEqual(got, [['down', { hwnd: '123', pid: 45 }], ['other'], ['up']]);
    resolve();
  }); }));
});

test('设置：全局语音默认关；旧界面保存不带此项时保留原值；非法热键报错', () => {
  const { prefsOf, normalizePrefs } = require('../main/ipc/voice-input-handlers');
  assert.deepEqual(prefsOf({}).globalPtt, { enabled: false, hotkey: 'rctrl' });
  assert.deepEqual(normalizePrefs({ globalPtt: { enabled: true, hotkey: 'ctrl+win' } }).globalPtt, { enabled: true, hotkey: 'ctrl+win' });
  assert.throws(() => normalizePrefs({ globalPtt: { enabled: true, hotkey: 'f13' } }), /快捷键无效/);
});

test('设置保存：打开开关时通知主进程，关掉同样通知；不带 globalPtt 的保存保留原值', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-prefs-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir; t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const handlers = new Map(); const calls = [];
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn), on() {} };
  const app = { on() {} };
  const { registerVoiceInputIpc } = require('../main/ipc/voice-input-handlers');
  const api = registerVoiceInputIpc(ipcMain, { app, safeStorage: { isEncryptionAvailable: () => false }, envStartDelayMs: 1e9, getLocal: () => null, getSpeaker: () => null,
    onGlobalPrefs: p => calls.push(p), globalStatus: () => ({ enabled: true, helper: 'ready' }) });
  const save = handlers.get('voice:save-config');
  save({}, { region: 'beijing', project: '', prefs: { voiceSend: true, globalPtt: { enabled: true, hotkey: 'rctrl' } } });
  assert.deepEqual(calls.at(-1), { enabled: true, hotkey: 'rctrl' });
  save({}, { region: 'beijing', project: '', prefs: { voiceSend: false } });
  assert.deepEqual(calls.at(-1), { enabled: true, hotkey: 'rctrl' }, '旧界面保存不会把开关冲掉');
  assert.deepEqual(api.globalPrefs(), { enabled: true, hotkey: 'rctrl' });
  assert.equal(handlers.get('voice:config')({}, '').globalVoice.helper, 'ready');
  save({}, { region: 'beijing', project: '', prefs: { globalPtt: { enabled: false } } });
  assert.deepEqual(calls.at(-1), { enabled: false, hotkey: 'rctrl' });
});

// ---------- 12-10 审查修复回归（两家审查：P0-1 UIPI、P0-2 受约束语言模式、无限重启、换行、修饰键、部分送字、竞态、重试） ----------
const { heldReason, POLICY_MESSAGE } = require('../main/global-voice-controller');

// 假 PowerShell 子进程：lines 为启动后输出的行，exitCode 不为 null 时随后退出；stderrText 写到 stderr
function fakeChild({ lines = [], exitCode = null, stderrText = '' } = {}) {
  return (cmd, args, opts) => {
    const child = new EventEmitter(); child.opts = opts; child.written = [];
    child.stdin = new EventEmitter(); child.stdin.write = l => { child.written.push(l); return true; }; child.stdin.end = () => {};
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
    child.kill = () => { child.killed = true; }; child.pid = 7;
    setImmediate(() => {
      if (stderrText) child.stderr.emit('data', stderrText);
      if (lines.length) child.stdout.emit('data', lines.join('\n') + '\n');
      if (exitCode !== null) setImmediate(() => { child.emit('exit', exitCode); child.emit('close', exitCode); });
    });
    fakeChild.last = child;
    return child;
  };
}
const once = (em, ev) => new Promise(r => em.once(ev, r));

test('受约束语言模式：脚本第一行就查语言模式并用 Write-Output 报 ERR clm；助手报确定性错误', async () => {
  const script = keyHelper.buildScript('rctrl');
  assert.match(script.split('\n')[0], /LanguageMode -ne 'FullLanguage'.*Write-Output 'ERR clm'.*exit 3/);
  assert.doesNotMatch(script.split('catch')[1].split('\n')[0], /\[Console\]::Out/, 'catch 里不用 [Console]::Out（受约束模式下自己会崩）');
  const h = keyHelper.startKeyHelper({ spawnImpl: fakeChild({ lines: ['ERR clm'], exitCode: 3 }) });
  assert.equal(fakeChild.last.opts.stdio[2], 'pipe', 'stderr 接住，不丢');
  const err = await once(h, 'error');
  assert.equal(err.code, 'clm'); assert.equal(err.deterministic, true);
});

test('READY 前一声不吭就退出（被策略或杀软结束）：也报错误，带上 stderr 摘要', async () => {
  const h = keyHelper.startKeyHelper({ spawnImpl: fakeChild({ exitCode: 1, stderrText: 'MethodInvocationNotSupportedInConstrainedLanguage' }) });
  const err = await once(h, 'error');
  assert.equal(err.code, 'startup'); assert.match(err.message, /ConstrainedLanguage/);
});

test('控制器：策略类失败不重试，设置里与浮条上显示中文原因', async () => {
  const e = fakeEnv(), c = clock();
  const startHelper = opts => { const h = keyHelper.startKeyHelper({ ...opts, spawnImpl: fakeChild({ lines: ['ERR clm'], exitCode: 3 }) }); e.spawned.push(h); return h; };
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }, { fromUser: true });
  await tick(); await tick(); await tick();
  c.advance(10000);
  assert.equal(e.spawned.length, 1, '确定性失败不重起');
  const st = gv.status();
  assert.equal(st.helper, 'failed'); assert.equal(st.error, POLICY_MESSAGE); assert.equal(st.errorCode, 'clm');
  await tick();
  const err = e.windows[0].sent.find(m => m.op === 'error');
  assert.ok(err && err.message === POLICY_MESSAGE && err.noRetry, '刚打开开关时浮条给出原因');
});

test('无限重启：就绪后几秒就被结束的，累计计数，3 次后停；稳定跑满 1 分钟才清零', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  for (let i = 0; i < 5; i++) { const h = e.spawned.at(-1); c.advance(2000); h.alive = false; h.emit('exit', 1); c.advance(3000); await tick(); }
  assert.equal(e.spawned.length, 4, '首次 + 3 次重起，之后不再起'); assert.equal(gv.status().helper, 'failed');
  // 稳定跑满 1 分钟后的偶发退出：重新计数
  gv.apply({ enabled: false }); gv.apply({ enabled: true }); await tick();
  const n = e.spawned.length;
  for (let i = 0; i < 4; i++) { const h = e.spawned.at(-1); c.advance(61000); h.alive = false; h.emit('exit', 1); c.advance(3000); await tick(); }
  assert.equal(e.spawned.length, n + 4, '每次都稳定过 1 分钟，就一直允许重起');
});

test('送字清理：换行、制表、控制字符变空格或去掉；不会发出回车', () => {
  assert.equal(keyHelper.sanitizeForTyping('第一句。\n第二句\r\n第三\t句\u0007'), '第一句。 第二句 第三 句');
  assert.doesNotMatch(keyHelper.CSHARP, /vk = 0x0D/, '助手里不再把换行当回车键发');
  assert.match(keyHelper.CSHARP, /c < 0x20 \|\| c == 0x7F\) c = ' '/, '助手里再兜一层控制字符');
});

test('送字前修饰键超时不送、管理员窗口不送、代理对不拆批（脚本层面）', () => {
  assert.match(keyHelper.CSHARP, /if \(still\) return "R fail modifiers 0"/);
  assert.match(keyHelper.CSHARP, /if \(Blocked\(fg\)\) return "R fail uipi 0"/);
  assert.match(keyHelper.CSHARP, /if \(PostMessage\(fg, probeMsg, IntPtr\.Zero, IntPtr\.Zero\)\) return false;\s*return Marshal\.GetLastWin32Error\(\) == 5;/, '只有 UIPI 拒绝投递（错误 5）才判管理员窗口，不查进程 DACL');
  assert.doesNotMatch(keyHelper.CSHARP, /OpenProcessToken|OpenProcess\(/, '不再用进程 / 令牌权限推断（受保护进程、跨用户窗口会误判）');
  assert.match(keyHelper.CSHARP, /if \(i < text\.Length && GetForegroundWindow\(\) != fg\)/, '最后一批送完不再算失焦');
  assert.match(keyHelper.CSHARP, /IsHighSurrogate\(text\[end - 1\]\)\) end\+\+/);
  assert.match(keyHelper.CSHARP, /if \(want == 0\) return "R focus 0"/);
  assert.match(keyHelper.CSHARP, /if \(!ready\.WaitOne\(5000\)\) return "ERR hook-timeout"/);
  assert.doesNotMatch(keyHelper.CSHARP.split('static IntPtr Proc')[1].split('static void Dummy')[0], /SendInput|Dummy\(\)/, '钩子回调里不调 SendInput');
  assert.match(keyHelper.CSHARP, /if \(prune && k != cur && held\[k\] && unchecked\(\(int\)\(now - heldAt\[k\]\)\) > 3000 && \(GetAsyncKeyState\(k\) & 0x8000\) == 0\) held\[k\] = false/, '锁屏后卡住（按下超 3 秒）的键态用真实键态纠正，刚按下的不核对');
});

test('助手回执解析：uipi、部分送出、焦点切走都带已送字数', async () => {
  const spawnImpl = fakeChild({ lines: ['READY'] });
  const h = keyHelper.startKeyHelper({ spawnImpl });
  await once(h, 'ready');
  const child = fakeChild.last;
  const p1 = h.type('77', '你好'); child.stdout.emit('data', 'R fail uipi 0\n');
  assert.deepEqual(await p1, { ok: false, reason: 'uipi', sent: 0 });
  const p2 = h.type('77', '一二三四五六'); child.stdout.emit('data', 'R fail focus-lost 4\n');
  assert.deepEqual(await p2, { ok: false, reason: 'focus-lost', sent: 4 });
  const p3 = h.type('77', 'x'); child.stdout.emit('data', 'R ok 1\n');
  assert.deepEqual(await p3, { ok: true, chars: 1 });
});

test('送字超时：10 秒没回音按失败处理并结束卡死的助手', async () => {
  const h = keyHelper.startKeyHelper({ spawnImpl: fakeChild({ lines: ['READY'] }), typeTimeoutMs: 30 });
  await once(h, 'ready');
  const r = await h.type('77', '卡住');
  assert.deepEqual(r, { ok: false, reason: 'type-timeout', sent: 0 }); assert.equal(fakeChild.last.killed, true);
});

test('管理员窗口与部分送出：浮条只留没送进去的部分，原因说对', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  const say = async (text, result) => {
    h.typeResult = result;
    h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
    const win = e.windows[0], id = win.sent.filter(m => m.op === 'start').at(-1).id;
    await gv._test.report({ id, kind: 'text', text });
    return win.sent.filter(m => m.op === 'held').at(-1);
  };
  const a = await say('管理员窗口里说的话', { ok: false, reason: 'uipi', sent: 0 });
  assert.equal(a.text, '管理员窗口里说的话'); assert.match(a.reason, /管理员窗口不允许自动输入/);
  const b = await say('一二三四五六七八', { ok: false, reason: 'focus-lost', sent: 3 });
  assert.equal(b.text, '四五六七八', '只留没送进去的部分，复制粘贴不会重复'); assert.match(b.reason, /已输入前 3 个字/);
  const m = await say('快捷键', { ok: false, reason: 'modifiers', sent: 0 });
  assert.match(m.reason, /快捷键还没松开/);
  assert.match(heldReason('sendinput', 0), /不接受模拟输入/);
  assert.equal(h.typed.at(-1).text, '快捷键');
});

test('识别结果带换行：送出去的是空格，不是回车', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const id = e.windows[0].sent.find(m => m.op === 'start').id;
  await gv._test.report({ id, kind: 'text', text: '第一行\n第二行' });
  assert.equal(h.typed[0].text, '第一行 第二行');
});

test('竞态：送字期间关掉开关不会把浮条重新建出来；浮条被外部关掉状态机回空闲；关闭移除 IPC 监听', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  let release; h.type = (hwnd, text) => new Promise(r => { release = () => r({ ok: false, reason: 'helper-exited', sent: 0 }); h.typed.push({ hwnd, text }); });
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const id = e.windows[0].sent.find(m => m.op === 'start').id;
  const pending = gv._test.report({ id, kind: 'text', text: '说到一半关开关' });
  await tick();
  assert.equal(e.ipc.listenerCount('gv:report'), 1);
  gv.dispose();
  release(); await pending;
  assert.equal(e.windows.length, 1, '没有新建窗口'); assert.equal(e.windows[0].destroyed, true);
  assert.equal(e.ipc.listenerCount('gv:report'), 0, '关闭时移除 IPC 监听'); assert.equal(e.ipc.listenerCount('gv:action'), 0);
  // 浮条被外部关掉
  const e2 = fakeEnv();
  const gv2 = createGlobalVoice({ BrowserWindow: e2.FakeWin, screen: e2.screen, ipcMain: e2.ipcMain, startHelper: e2.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv2.apply({ enabled: true }); await tick();
  e2.spawned[0].emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300);
  assert.equal(gv2.state().machine, 'recording');
  e2.windows[0].destroy();
  assert.equal(gv2.state().machine, 'idle'); assert.equal(gv2.state().current, null);
});

test('没录到声音的失败（麦克风打不开）不给重试；预建的浮条没用上 1 分钟后回收', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const id = e.windows[0].sent.find(m => m.op === 'start').id;
  await gv._test.report({ id, kind: 'error', message: '麦克风权限被拒绝', canRetry: false });
  const err = e.windows[0].sent.find(m => m.op === 'error');
  assert.equal(err.noRetry, true); assert.equal(gv.state().current, null);
  gv._test.action({ op: 'retry' });
  assert.equal(e.windows[0].sent.some(m => m.op === 'retry'), false);
  // 轻点右 Ctrl：预建窗口，没用上
  const e2 = fakeEnv();
  const gv2 = createGlobalVoice({ BrowserWindow: e2.FakeWin, screen: e2.screen, ipcMain: e2.ipcMain, startHelper: e2.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv2.apply({ enabled: true }); await tick();
  e2.spawned[0].emit('down', { hwnd: '77', pid: 9 }); c.advance(100); e2.spawned[0].emit('up');
  assert.equal(e2.windows.length, 1); c.advance(61000);
  assert.equal(e2.windows[0].destroyed, true, '1 分钟后回收');
});

test('浮条页：重试沿用原采样率并分批重放；没录到声音时上报 canRetry=false', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'global-voice', 'bar.js'), 'utf8');
  assert.match(src, /sampleRate: old\.sampleRate \|\| 48000/);
  assert.match(src, /await gv\.start\(rec\.id, rec\.sampleRate\)/);
  assert.match(src, /if \(i % 4 === 3\) \{ await rec\.queue; await new Promise/);
  assert.match(src, /const canRetry = rec\.gate\.heard\(\) && rec\.gate\.recorded\(\)\.length > 0/);
  assert.match(src, /if \(!rec\.stopping\) rec\.maxTimer = setTimeout/);
});

test('同一时间只录一段：Hub 窗口在录音时，全局语音浮条的 voice:start 被拒', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-excl-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir; t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  fs.writeFileSync(path.join(dir, 'voice-input.json'), JSON.stringify({ region: 'beijing', engine: 'tokenplan', profiles: {} }));
  const prevKey = process.env.DASHSCOPE_API_KEY; process.env.DASHSCOPE_API_KEY = 'sk-test'; t.after(() => { if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY; else process.env.DASHSCOPE_API_KEY = prevKey; });
  const handlers = new Map();
  const { registerVoiceInputIpc } = require('../main/ipc/voice-input-handlers');
  registerVoiceInputIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, { app: { on() {} }, safeStorage: { isEncryptionAvailable: () => false }, envStartDelayMs: 1e9,
    getLocal: () => null, getSpeaker: () => null,
    createRecorded: () => ({ ready: Promise.resolve(), cancel() {}, audio() {}, finish: async () => true }),
    createStream: () => ({ ready: Promise.resolve(), cancel() {}, audio() {}, finish: async () => true }),
    createWenote: () => ({ ready: Promise.resolve(), cancel() {}, audio() {}, finish: async () => true }) });
  const sender = id => Object.assign(new EventEmitter(), { id, isDestroyed: () => false, send() {} });
  const start = handlers.get('voice:start');
  const hubWin = sender(1), bar = sender(2);
  await start({ sender: hubWin }, { id: 'a'.repeat(20), project: '', sampleRate: 48000 });
  await assert.rejects(start({ sender: bar }, { id: 'b'.repeat(20), project: '', sampleRate: 48000 }), /另一处正在录音/);
});


// ---------- 12-11 复核修复回归（Antigravity 第二轮：UIPI 探测、close 竞态、助手中途退出、重试卡死、空闲回收、全送完、local 锁） ----------
test('助手退出时 stdout 还剩半行「ERR clm」（没换行）：按 close 收尾时照样认出 clm，不降级成可重试', async () => {
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter(); child.stdin.write = () => true; child.stdin.end = () => {};
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
    child.kill = () => {}; child.pid = 8;
    // 先 exit（数据还没读完），再来数据，最后 close：模拟 Node 的真实先后
    setImmediate(() => { child.emit('exit', 3); child.stdout.emit('data', 'ERR clm'); child.emit('close', 3); });
    return child;
  };
  const h = keyHelper.startKeyHelper({ spawnImpl });
  const err = await once(h, 'error');
  assert.equal(err.code, 'clm'); assert.equal(err.deterministic, true);
});

test('装钩子超时算「电脑忙」，不说成公司策略', () => {
  const { helperMessage } = require('../main/global-voice-controller');
  assert.match(helperMessage(keyHelper.helperError('hook-timeout')), /启动超时/);
  assert.equal(helperMessage(keyHelper.helperError('clm')), POLICY_MESSAGE);
});

test('助手在送字途中退出：不丢文字，浮条留全文并说明原因', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  // 模拟真实先后：助手退出时先把等待中的送字回成 helper-exited，再发 exit 事件；controller 的 await 之后才恢复
  h.type = () => new Promise(resolve => setImmediate(() => { resolve({ ok: false, reason: 'helper-exited', sent: 0 }); h.alive = false; h.emit('exit', 1); }));
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const win = e.windows[0], id = win.sent.find(m => m.op === 'start').id;
  await gv._test.report({ id, kind: 'text', text: '助手中途退出也别丢' });
  const held = win.sent.filter(m => m.op === 'held').at(-1);
  assert.ok(held, '浮条留字'); assert.equal(held.text, '助手中途退出也别丢'); assert.match(held.reason, /键盘助手已退出/);
});

test('助手在识别中（已松键）退出：这一段照样走完，不被中止', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const win = e.windows[0], id = win.sent.find(m => m.op === 'start').id;
  h.alive = false; h.emit('exit', 1);
  assert.equal(gv.state().machine, 'finishing'); assert.equal(win.sent.some(m => m.op === 'cancel'), false);
  await gv._test.report({ id, kind: 'text', text: '识别结果' });
  assert.equal(win.sent.filter(m => m.op === 'held').at(-1).text, '识别结果');
});

test('全部送进去后才失焦（sent = 全长）：按成功处理，不弹空浮条', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0]; h.typeResult = { ok: false, reason: 'focus-lost', sent: 4 };
  h.emit('down', { hwnd: '77', pid: 9 }); await tick(); c.advance(300); c.advance(1000); h.emit('up');
  const win = e.windows[0], id = win.sent.find(m => m.op === 'start').id;
  await gv._test.report({ id, kind: 'text', text: '一二三四' });
  assert.equal(win.sent.some(m => m.op === 'held'), false); assert.ok(win.sent.find(m => m.op === 'done' && m.chars === 4));
});

test('轻点右 Ctrl 两次：已存在的浮条窗口也重挂空闲回收，1 分钟后销毁', async () => {
  const e = fakeEnv(), c = clock();
  const gv = createGlobalVoice({ BrowserWindow: e.FakeWin, screen: e.screen, ipcMain: e.ipcMain, startHelper: e.startHelper, setTimer: c.setTimer, clearTimer: c.clearTimer, now: c.now, ownPid: 1 });
  gv.apply({ enabled: true }); await tick();
  const h = e.spawned[0];
  h.emit('down', { hwnd: '77', pid: 9 }); c.advance(100); h.emit('up');
  c.advance(30000);
  h.emit('down', { hwnd: '77', pid: 9 }); c.advance(100); h.emit('up');
  assert.equal(e.windows.length, 1); assert.equal(gv.state().timers.idle, true, '第二次轻点后仍挂着回收定时器');
  c.advance(61000);
  assert.equal(e.windows[0].destroyed, true);
});

test('浮条页：重试中途失败后不再进入「重新识别中」把错误页盖掉', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'global-voice', 'bar.js'), 'utf8');
  assert.match(src, /async function finishRecognition\(rec, label\) \{\s*if \(rec\.ended\) return;/);
});

test('local 识别等背景的间隙：窗口已关或别处开始录音就不占全局录音锁', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'voice-input-handlers.js'), 'utf8');
  const i = src.indexOf('background = voiceText.localBackground(');
  const after = src.slice(i, i + 400);
  assert.match(after, /if \(sender\.isDestroyed\(\)\) throw/); assert.match(after, /if \(streams\.size\) throw/);
});

test('按住 Ctrl+Win 说话超过 3 秒：只在尚未激活、正要按下时才用键态纠偏，正按着说话时不清键（防管理员窗口下被自动重复截断）', () => {
  assert.match(keyHelper.CSHARP, /bool now = AllDown\(vk, k\.time, !active && down\);/);
  assert.match(keyHelper.CSHARP, /unchecked\(\(int\)\(now - heldAt\[k\]\)\) > 3000/, '有符号差值，时间戳倒退不会下溢');
  assert.match(keyHelper.CSHARP, /static bool Blocked\(IntPtr fg\) \{\s*if \(fg == IntPtr\.Zero\) return false;/);
});
