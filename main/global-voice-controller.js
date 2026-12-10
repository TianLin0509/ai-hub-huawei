'use strict';
// 全桌面按住说话（主进程）：在任何窗口里按住热键说话，松开后把识别出的文字送到当前焦点处。
//  - 开关关闭时：不起键盘助手、不装钩子、不建窗口、不挂定时器（apply 只记下状态）；
//  - 开关打开：起键盘助手（隐藏 PowerShell，见 core/global-voice/key-helper.js），按下热键 → 状态机 → 浮条窗口录音；
//  - 浮条窗口（不抢焦点、置顶）复用现有 voice:start / audio / stop 链路，识别方式跟随 Hub 语音设置（公司版即 WeNote 内网语音）；
//  - 送字前核对前台窗口仍是按下热键时那个，变了就只把文字放在浮条里供复制。
// Hub 自己的窗口在前台时不接管：交给窗口内原有的「按住右 Ctrl 说话」。
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PttMachine } = require('../core/global-voice/ptt-machine');
const { sanitizeForTyping } = require('../core/global-voice/key-helper');

const BAR = { width: 460, height: 64, tall: 132 };
const IDLE_CLOSE_MS = 60000; // 浮条窗口空闲 1 分钟就销毁（开着时也不常驻内存）
const RESTART_LIMIT = 3;
const STABLE_MS = 60000; // 助手稳定运行满 1 分钟才把重起次数清零（防「一启动就被杀软杀掉」无限重起）
// 启动失败的人话提示：策略类（受约束语言模式、编译被拦、装钩子失败、刚起就被结束）统一一句
const POLICY_MESSAGE = '公司安全策略限制了键盘监听，全桌面快捷键不可用；Hub 内按住右 Ctrl 仍可用';
function helperMessage(error) {
  const code = error?.code || '';
  if (code === 'timeout' || code === 'hook-timeout') return '键盘助手启动超时（电脑较忙），会自动再试';
  if (['clm', 'compile', 'hook', 'startup'].includes(code)) return POLICY_MESSAGE;
  return error?.message || String(error);
}
// 送字没成功时浮条上的原因（sent = 已经送进去的字数，剩下的才留在浮条）
function heldReason(reason, sent) {
  const part = sent > 0 ? `已输入前 ${sent} 个字，剩下的` : '文字';
  if (reason === 'focus-changed') return '焦点已换到别的窗口，文字没有自动输入，可复制后粘贴';
  if (reason === 'focus-lost') return `输入到一半焦点切走了，${part}留在这里，可复制后粘贴`;
  if (reason === 'uipi') return '管理员窗口不允许自动输入，可复制后粘贴';
  if (reason === 'modifiers') return '快捷键还没松开，为免误触快捷键没有自动输入，可复制后粘贴';
  if (reason === 'type-timeout') return '输入超时（键盘助手没响应，已重启），可复制后粘贴';
  if (reason === 'helper-exited') return '键盘助手已退出，文字没有自动输入，可复制后粘贴';
  return `这个窗口不接受模拟输入，${part}可复制后粘贴`;
}

function createGlobalVoice({ BrowserWindow, screen, ipcMain, clipboard, startHelper = opts => require('../core/global-voice/key-helper').startKeyHelper(opts),
  htmlPath = path.join(__dirname, '..', 'renderer', 'global-voice', 'bar.html'),
  preloadPath = path.join(__dirname, '..', 'renderer', 'global-voice', 'bar-preload.js'),
  keepHidden = false, ownPid = process.pid, showHub = () => {}, testInjected = false, logger = console,
  setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), holdMs = 300, minMs = 700 } = {}) {
  let enabled = false, announce = false, hotkey = 'rctrl', helper = null, helperState = 'off', helperError = '', helperCode = '', restarts = 0, restartTimer = null, readyAt = 0;
  let win = null, ready = false, pending = [], idleTimer = null, hideTimer = null, current = null, visible = false;
  const log = [];
  const note = (event, extra = {}) => { log.push({ at: Date.now(), event, ...extra }); if (log.length > 50) log.shift(); };
  const alive = () => !!win && !win.isDestroyed();

  // ---------- 浮条窗口 ----------
  function placement(height) {
    let display;
    try { display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); } catch { display = screen.getPrimaryDisplay(); }
    const a = display.workArea;
    return { x: Math.round(a.x + (a.width - BAR.width) / 2), y: Math.round(a.y + a.height - height - 96), width: BAR.width, height };
  }
  function ensureWindow() {
    clearTimer(idleTimer); idleTimer = null;
    if (alive()) { armIdleClose(); return win; } // 已有窗口也重挂空闲回收
    win = new BrowserWindow({
      ...placement(BAR.height), show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false, movable: false,
      skipTaskbar: true, focusable: false, alwaysOnTop: true, hasShadow: false, title: 'AI Hub 全局语音',
      webPreferences: { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch { /* 旧系统 */ }
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.on('closed', () => {
      win = null; ready = false; pending = []; visible = false;
      // 被外部关掉（如 Hub 退出流程先关窗口）：状态机别卡在录音 / 识别中
      if (machine.state !== 'idle') { current = null; machine.abort(); }
    });
    // 浮条页崩了：别让状态机卡在「上一段还在识别」，回到空闲，下次按住重新建窗
    win.webContents.on('render-process-gone', () => { note('bar-gone'); current = null; machine.abort(); if (alive()) win.destroy(); });
    win.webContents.once('did-finish-load', () => { if (!alive()) return; ready = true; for (const m of pending.splice(0)) win.webContents.send('gv:cmd', m); });
    Promise.resolve(win.loadFile(htmlPath)).catch(error => logger.warn?.('[global-voice] 浮条加载失败：', error?.message));
    note('window-created');
    armIdleClose(); // 轻点右 Ctrl、右 Ctrl+C 预建的窗口没用上，1 分钟后照样回收
    return win;
  }
  function send(msg) {
    if (!alive()) ensureWindow();
    if (!ready) { pending.push(msg); return; }
    try { win.webContents.send('gv:cmd', msg); } catch { /* 窗口正在关 */ }
  }
  function show(height = BAR.height) {
    clearTimer(hideTimer); hideTimer = null;
    if (!alive()) ensureWindow();
    win.setBounds(placement(height));
    visible = true;
    if (!keepHidden) win.showInactive();
  }
  function hideSoon(ms) {
    clearTimer(hideTimer);
    hideTimer = setTimer(() => { hideTimer = null; hide(); }, ms);
  }
  function hide() {
    clearTimer(hideTimer); hideTimer = null;
    visible = false;
    if (alive()) { win.hide(); send({ op: 'reset' }); }
    armIdleClose();
  }
  function armIdleClose() {
    clearTimer(idleTimer);
    if (!alive()) { idleTimer = null; return; }
    idleTimer = setTimer(() => { idleTimer = null; if (machine.state === 'idle' && !visible && alive()) { win.destroy(); note('window-closed'); } }, IDLE_CLOSE_MS);
  }
  function destroyWindow() {
    clearTimer(idleTimer); clearTimer(hideTimer); idleTimer = hideTimer = null;
    if (alive()) win.destroy();
    win = null; ready = false; pending = []; visible = false;
  }

  // ---------- 状态机 ----------
  const machine = new PttMachine({
    holdMs, minMs, setTimer, clearTimer, now,
    onPrepare: () => ensureWindow(),
    onStart: target => {
      current = { id: randomUUID(), target, at: Date.now() };
      note('start', { pid: target.pid });
      show(); send({ op: 'start', id: current.id });
    },
    onStop: () => { note('stop'); if (current) send({ op: 'stop', id: current.id }); },
    onCancel: (_t, reason) => {
      note('cancel', { reason });
      if (current && alive()) send({ op: 'cancel', id: current.id, reason });
      current = null;
      if (!enabled) return;
      if (reason === 'too-short') { show(); send({ op: 'notice', text: '按住时间太短，已取消（按住说话，说完再松开）' }); hideSoon(1600); } else hide();
    },
    onBusy: () => { show(); send({ op: 'notice', text: '上一段还在识别，请稍候再按' }); },
  });

  function onDown(info) {
    // Hub 自己的窗口在前台：交给窗口内原有的按住右 Ctrl 说话，这里不接管
    if (info.pid === ownPid) { note('skip-own-window'); return; }
    machine.keyDown(info);
  }

  // ---------- 浮条回报 ----------
  async function onReport(report = {}) {
    if (!current || report.id !== current.id) return;
    const target = current.target;
    if (report.kind === 'silent') {
      note('silent'); current = null; machine.finished();
      send({ op: 'notice', text: '没听到说话，什么都没输入' }); hideSoon(2000); return;
    }
    if (report.kind === 'error') {
      note('error', { message: report.message, canRetry: report.canRetry !== false });
      machine.finished();
      // 有录到声音才保留 current 给「重试」用同一段录音重送；麦克风打不开、没配置这类没录到东西的，只给原因
      const canRetry = report.canRetry !== false;
      const id = current.id;
      if (!canRetry) current = null;
      show(BAR.tall); send({ op: 'error', id, message: report.message, login: /登录/.test(report.message || ''), noRetry: !canRetry });
      return;
    }
    if (report.kind !== 'text') return;
    const text = sanitizeForTyping(report.text);
    if (!text) { current = null; machine.finished(); send({ op: 'notice', text: '没识别出文字，什么都没输入' }); hideSoon(2000); return; }
    const id = current.id;
    send({ op: 'typing', chars: text.length });
    const result = helper?.isAlive() ? await helper.type(target.hwnd, text) : { ok: false, reason: 'helper-exited', sent: 0 };
    note('typed', { ok: result.ok, reason: result.reason, chars: text.length, sent: result.sent });
    // 送字期间关了开关 / 已换成下一段：不再碰浮条（否则会在「已关闭」状态下把窗口重新建出来）
    if (!enabled || !current || current.id !== id) return;
    current = null; machine.finished();
    if (result.ok) { send({ op: 'done', chars: result.chars }); hideSoon(1500); return; }
    const sent = Math.max(0, Math.min(text.length, Number(result.sent) || 0));
    if (sent >= text.length) { send({ op: 'done', chars: text.length }); hideSoon(1500); return; } // 其实全送进去了
    show(BAR.tall);
    send({ op: 'held', text: text.slice(sent), reason: heldReason(result.reason, sent) });
  }
  function onAction(action = {}) {
    if (action.op === 'dismiss') { current = null; hide(); }
    else if (action.op === 'copy') { try { clipboard?.writeText(String(action.text || '')); } catch { /* 剪贴板被占用 */ } send({ op: 'notice', text: '已复制，到目标窗口按 Ctrl+V 粘贴' }); hideSoon(1500); current = null; }
    else if (action.op === 'retry') {
      if (!current || machine.state !== 'idle') return;
      machine.state = 'finishing'; // 重试期间同样不接受新的按住
      show(); send({ op: 'retry', id: current.id });
    } else if (action.op === 'open-hub') { showHub(); }
  }
  const fromBar = event => alive() && event?.sender === win.webContents;
  const onReportIpc = (event, report) => { if (fromBar(event)) void onReport(report).catch(error => logger.warn?.('[global-voice] 处理结果失败：', error?.message)); };
  const onActionIpc = (event, action) => { if (fromBar(event)) onAction(action); };
  ipcMain.on('gv:report', onReportIpc);
  ipcMain.on('gv:action', onActionIpc);

  // ---------- 键盘助手 ----------
  function startHelperNow() {
    if (helper || !enabled) return;
    helperState = 'starting'; // 上次的失败原因保留到真正就绪，重起期间设置里仍看得到
    const h = startHelper({ hotkey, testInjected });
    helper = h;
    let failedCode = '';
    h.on('ready', () => {
      if (helper !== h) return;
      helperState = 'ready'; helperError = ''; helperCode = ''; readyAt = now(); note('helper-ready');
      // 用户刚在设置里打开：浮条报一声「已就绪」，告诉他怎么用（开机自动恢复时不打扰）
      if (announce) { announce = false; show(); send({ op: 'notice', text: `全局语音已就绪：在任何窗口${hotkey === 'ctrl+win' ? '按住 Ctrl+Win' : '按住右 Ctrl'} 说话，松开输入` }); hideSoon(3000); }
    });
    h.on('error', error => {
      if (helper !== h) return;
      failedCode = error?.deterministic ? error.code : '';
      helperCode = error?.code || ''; helperError = helperMessage(error);
      note('helper-error', { code: helperCode, detail: String(error?.message || '').slice(0, 200) });
      if (announce) { announce = false; show(BAR.tall); send({ op: 'error', id: '', message: helperError, noRetry: true }); }
    });
    h.on('down', info => { if (helper === h) onDown(info); });
    h.on('up', () => { if (helper === h) machine.keyUp(); });
    h.on('other', () => { if (helper === h) machine.other(); });
    h.on('exit', code => {
      if (helper !== h) return;
      helper = null; helperState = 'off'; note('helper-exit', { code });
      // 已松键、正在识别或送字：不再需要键盘钩子，让这一段走完（送不了字就留在浮条供复制），不丢文字
      if (machine.state !== 'finishing') machine.abort();
      if (!enabled) return;
      // 稳定运行过 1 分钟才算「好过」，重起次数清零；刚起就退的累计计数
      if (readyAt && now() - readyAt >= STABLE_MS) restarts = 0;
      readyAt = 0;
      // 策略类确定性失败（受约束语言模式、编译被拦）重试也没用：直接停，设置里显示原因
      if (failedCode) { helperState = 'failed'; return; }
      // 意外退出：最多连续自动重起 3 次（每次隔 3 秒），仍失败就停
      if (restarts < RESTART_LIMIT) { restarts++; restartTimer = setTimer(() => { restartTimer = null; startHelperNow(); }, 3000); }
      else { helperState = 'failed'; if (!helperError) helperError = '键盘助手多次意外退出，已停止自动重启'; }
    });
  }
  function stopHelper(force = false) {
    clearTimer(restartTimer); restartTimer = null;
    const h = helper; helper = null;
    if (h) { h.stop(force); note('helper-stop'); }
    helperState = 'off'; readyAt = 0;
  }

  // 设置变化：开 → 起助手；关 → 卸钩子、收窗口、清定时器
  // fromUser：用户在设置里刚打开 / 换了热键，就绪后浮条报一声
  function apply(prefs = {}, { fromUser = false } = {}) {
    const want = !!prefs.enabled, key = prefs.hotkey || 'rctrl';
    if (want && enabled && key !== hotkey) { hotkey = key; announce = fromUser; stopHelper(); restarts = 0; startHelperNow(); return status(); }
    if (want && !enabled) { announce = fromUser; helperError = ''; helperCode = ''; }
    enabled = want; hotkey = key;
    if (enabled) { restarts = 0; startHelperNow(); }
    else { machine.abort(); stopHelper(); destroyWindow(); current = null; }
    return status();
  }
  function status() { return { enabled, hotkey, helper: helperState, error: helperError, errorCode: helperCode, helperPid: helper?.pid || null }; }
  function state() {
    return { ...status(), machine: machine.state, machineTimer: machine.hasTimer(), windowExists: alive(), visible,
      timers: { idle: !!idleTimer, hide: !!hideTimer, restart: !!restartTimer }, current: current ? { id: current.id, target: current.target } : null,
      webContentsId: alive() ? win.webContents.id : null, bounds: alive() ? win.getBounds() : null, log: log.slice() };
  }
  // 彻底收尾（关开关或 Hub 退出）：结束助手、销毁浮条、移除 IPC 监听；force = 立即结束助手进程
  function dispose({ force = false } = {}) {
    enabled = false; current = null; machine.abort(); stopHelper(force); destroyWindow();
    ipcMain.removeListener?.('gv:report', onReportIpc); ipcMain.removeListener?.('gv:action', onActionIpc);
  }
  return { apply, status, state, dispose, getWindow: () => (alive() ? win : null),
    // 测试钩子：不经键盘直接驱动状态机
    _test: { down: info => onDown(info), up: () => machine.keyUp(), other: () => machine.other(), report: r => onReport(r), action: a => onAction(a) } };
}

module.exports = { createGlobalVoice, BAR, heldReason, helperMessage, POLICY_MESSAGE };
