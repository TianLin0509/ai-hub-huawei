'use strict';
// 会议实时字幕悬浮窗（主进程）：置顶、透明、无边框、不抢焦点、可拖动；记住位置与字号（2 档）。
// 不改发事件的一方：main.js 的 sendToRenderer 把 meeting-caption:* 事件同时交给这里（onEvent），
// status 为 on/busy/error 时出现、off 时收起；line 原样转给悬浮窗渲染。
const fs = require('node:fs');
const path = require('node:path');

const SIZES = { normal: { height: 132 }, large: { height: 176 } };
const MAX_WIDTH = 960;
const PREFS_FILE = 'meeting-caption-overlay.json';

function readPrefs(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      size: SIZES[raw.size] ? raw.size : 'normal',
      x: Number.isFinite(raw.x) ? Math.round(raw.x) : null,
      y: Number.isFinite(raw.y) ? Math.round(raw.y) : null,
    };
  } catch (_) { return { size: 'normal', x: null, y: null }; }
}

function writePrefs(file, prefs) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(prefs));
    fs.renameSync(tmp, file);
  } catch (_) { /* 记不住位置不影响字幕本身 */ }
}

// 记住的位置要落在某块屏幕的工作区里（拔掉副屏后不能停在看不见的地方），否则回到主屏下方居中。
function placeFor(screen, prefs) {
  const primary = screen.getPrimaryDisplay().workArea;
  const width = Math.min(MAX_WIDTH, Math.max(360, primary.width - 80));
  const height = SIZES[prefs.size].height;
  const fallback = { x: Math.round(primary.x + (primary.width - width) / 2), y: Math.round(primary.y + primary.height - height - 48), width, height };
  if (prefs.x == null || prefs.y == null) return fallback;
  const fits = screen.getAllDisplays().some(({ workArea: a }) => prefs.x >= a.x - 8 && prefs.y >= a.y - 8
    && prefs.x + Math.min(width, 120) <= a.x + a.width && prefs.y + 40 <= a.y + a.height);
  return fits ? { x: prefs.x, y: prefs.y, width, height } : fallback;
}

function createCaptionOverlay({ BrowserWindow, screen, ipcMain, dataDir, htmlPath, preloadPath, keepHidden = false, logger = console }) {
  const prefsFile = path.join(dataDir, PREFS_FILE);
  let prefs = readPrefs(prefsFile);
  let win = null, ready = false, pending = [], visible = false, moveTimer = null, lastStatus = { state: 'off' };
  const alive = () => !!win && !win.isDestroyed();

  function deliver(channel, data) {
    if (!alive()) return;
    if (!ready) { pending.push([channel, data]); if (pending.length > 20) pending.shift(); return; }
    try { win.webContents.send(channel, data); } catch (_) { /* 窗口正在关 */ }
  }

  function create() {
    const bounds = placeFor(screen, prefs);
    win = new BrowserWindow({
      ...bounds, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: false, alwaysOnTop: true, hasShadow: false, title: 'AI Hub 实时字幕',
      webPreferences: { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch (_) {}
    win.setMenuBarVisibility?.(false);
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    // 拖动结束后记位置（Windows 上拖动过程中连续触发 move，停 300 ms 再写盘）。
    win.on('move', () => {
      clearTimeout(moveTimer);
      moveTimer = setTimeout(() => {
        if (!alive()) return;
        const [x, y] = win.getPosition();
        prefs = { ...prefs, x, y }; writePrefs(prefsFile, prefs);
      }, 300);
    });
    win.on('closed', () => { win = null; ready = false; pending = []; visible = false; });
    win.webContents.once('did-finish-load', () => {
      if (!alive()) return;
      ready = true;
      win.webContents.send('meeting-caption-overlay:prefs', { size: prefs.size });
      for (const [channel, data] of pending.splice(0)) win.webContents.send(channel, data);
    });
    Promise.resolve(win.loadFile(htmlPath)).catch(error => logger.warn?.('[meeting-caption] overlay load failed:', error && error.message));
    return win;
  }

  function show() {
    if (!alive()) create();
    visible = true;
    // 隔离测试不在桌面上出现任何窗口；渲染照常进行，供测试读取。
    if (!keepHidden) win.showInactive();
  }

  function hide() {
    visible = false;
    clearTimeout(moveTimer);
    if (alive()) {
      // 收起前补记一次位置，再销毁窗口（字幕关着时不占内存）。
      const [x, y] = win.getPosition(); prefs = { ...prefs, x, y }; writePrefs(prefsFile, prefs);
      win.destroy();
    }
    win = null; ready = false; pending = [];
  }

  function onEvent(channel, data) {
    if (channel === 'meeting-caption:status') {
      lastStatus = data && typeof data === 'object' ? data : { state: 'off' };
      if (lastStatus.state === 'off') { hide(); return; }
      // 只有真正开起来（on）才弹出字幕条；busy / error 只更新已显示的字幕条上的状态点，不凭空建窗（防关不掉的空字幕条）。
      if (lastStatus.state === 'on') show();
      if (visible) deliver(channel, lastStatus);
    } else if (channel === 'meeting-caption:line') {
      if (visible) deliver(channel, data);
    }
  }

  function setSize(size) {
    if (!SIZES[size] || size === prefs.size) return;
    prefs = { ...prefs, size }; writePrefs(prefsFile, prefs);
    if (alive()) {
      const b = win.getBounds(), h = SIZES[size].height;
      // 下沿不动、往上长：字幕条通常贴着屏幕下方。
      win.setBounds({ x: b.x, y: b.y + b.height - h, width: b.width, height: h });
      deliver('meeting-caption-overlay:prefs', { size });
    }
  }

  const fromOverlay = event => alive() && event && event.sender === win.webContents;
  ipcMain.on('meeting-caption-overlay:size', (event, size) => { if (fromOverlay(event)) setSize(String(size || '')); });
  // 会议页自动关字幕时也直接收起，不必等后端回 off（防止会议结束后字幕条一直挂在屏幕上）。
  ipcMain.on('meeting-caption-overlay:hide', () => hide());

  return {
    onEvent, show, hide, setSize,
    dispose: () => hide(),
    state: () => ({ visible, exists: alive(), ready, bounds: alive() ? win.getBounds() : null, prefs: { ...prefs }, status: lastStatus,
      default: placeFor(screen, { ...prefs, x: null, y: null }), webContentsId: alive() ? win.webContents.id : null }),
    moveTo: (x, y) => { if (alive()) win.setPosition(Math.round(x), Math.round(y)); },
  };
}

module.exports = { createCaptionOverlay, placeFor, readPrefs, SIZES };
