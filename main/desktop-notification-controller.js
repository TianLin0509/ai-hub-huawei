'use strict';

// 2026-11-11 用户反馈右下角回执太占地方：改成一行标题一行摘要的小卡；出错类多停一会。
const NOTIFICATION_WIDTH = 340;
// 高度随内容：有摘要两行高，没摘要只剩标题一行（2026-11-11 用户：大片空白太丑）。
const NOTIFICATION_HEIGHT = 70;
const NOTIFICATION_HEIGHT_TITLE_ONLY = 52;
const NOTIFICATION_MARGIN = 14;
const AUTO_HIDE_MS = 6000;
const AUTO_HIDE_BAD_MS = 10000;

// 会话里给 Hub 看的内部标记（如 [[hub:no-update]]）不给用户看。
function stripHubMarks(value) {
  return String(value == null ? '' : value).replace(/`?\[\[hub:[^\]\n]{0,80}\]\]`?/g, ' ').replace(/<!--\s*hub:detail\s*-->/gi, ' ');
}

function cleanInline(value, maxLength) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeDesktopNotificationPayload(payload = {}) {
  const sessionId = cleanInline(payload.sessionId, 160);
  if (!sessionId) return null;
  return {
    sessionId,
    ...(sessionId === 'company-assistant' && cleanInline(payload.noticeId, 160) ? { noticeId: cleanInline(payload.noticeId, 160) } : {}),
    title: cleanInline(stripHubMarks(payload.title), 100) || 'AI 会话',
    body: cleanInline(stripHubMarks(payload.body), 240),
    kind: cleanInline(payload.kind, 32),
    ...(cleanInline(payload.noticeKind, 32) ? { noticeKind: cleanInline(payload.noticeKind, 32) } : {}),
    // 提醒定级（core/notice-level.js）：发出方定好的级别原样带着，后面「只留要紧的」「交给桌宠」都按它判断。
    // 这里只剩类别、没有编号和 tone，丢了它就会把「明天到期」「已满工时」又当成要紧的，把出错类的当成不要紧的。
    ...([1, 2, 3].includes(payload.noticeLevel) ? { noticeLevel: payload.noticeLevel } : {}),
    tone: payload.tone === 'bad' ? 'bad' : '',
    completedAt: Number(payload.completedAt) || Date.now(),
    readyCount: Math.max(1, Math.min(99, Number(payload.readyCount) || 1)),
    newCount: Math.max(1, Math.min(99, Number(payload.newCount) || 1)),
    autoHideMs: payload.tone === 'bad' ? AUTO_HIDE_BAD_MS : AUTO_HIDE_MS,
  };
}

function notificationBounds(screen, mainWindow, height = NOTIFICATION_HEIGHT) {
  const fallback = { workArea: { x: 0, y: 0, width: 1280, height: 800 } };
  let display = fallback;
  try {
    if (screen && typeof screen.getDisplayMatching === 'function' && mainWindow && !mainWindow.isDestroyed?.()) {
      display = screen.getDisplayMatching(mainWindow.getBounds()) || fallback;
    } else if (screen && typeof screen.getPrimaryDisplay === 'function') {
      display = screen.getPrimaryDisplay() || fallback;
    }
  } catch (_) {}
  const area = display.workArea || fallback.workArea;
  return {
    x: Math.round(area.x + area.width - NOTIFICATION_WIDTH - NOTIFICATION_MARGIN),
    y: Math.round(area.y + area.height - height - NOTIFICATION_MARGIN),
    width: NOTIFICATION_WIDTH,
    height,
  };
}

function createDesktopNotificationController({
  BrowserWindow,
  screen,
  ipcMain,
  htmlPath,
  preloadPath,
  getMainWindow,
  focusPrimaryWindow,
  sendToRenderer,
  canShow = () => true,
  // route(payload) 返回 true 表示这条通知已有别处接手（开着桌宠时由桌宠举卡片说，2026-11-09），这里就不再弹卡。
  route = null,
  logger = console,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  waitForPaint = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  if (typeof BrowserWindow !== 'function') throw new Error('BrowserWindow is required');
  if (!ipcMain || typeof ipcMain.on !== 'function') throw new Error('ipcMain is required');
  let notificationWindow = null;
  let readyPromise = null;
  let autoHideTimer = null;
  let disposed = false;
  let generation = 0;
  const recent = new Map();

  function hide() {
    generation++;
    if (autoHideTimer) clearTimeoutFn(autoHideTimer);
    autoHideTimer = null;
    if (notificationWindow && !notificationWindow.isDestroyed()) notificationWindow.hide();
  }

  function dismiss() {
    hide();
    if (notificationWindow && !notificationWindow.isDestroyed()) notificationWindow.destroy();
    notificationWindow = null;
    readyPromise = null;
  }

  function ensureWindow() {
    if (notificationWindow && !notificationWindow.isDestroyed()) return notificationWindow;
    notificationWindow = new BrowserWindow({
      width: NOTIFICATION_WIDTH,
      height: NOTIFICATION_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      hasShadow: true,
      webPreferences: {
        preload: preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    try { notificationWindow.setAlwaysOnTop(true, 'floating'); } catch (_) {}
    notificationWindow.setMenuBarVisibility?.(false);
    notificationWindow.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    let settleReady = null;
    readyPromise = new Promise((resolve) => {
      let settled = false;
      settleReady = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      notificationWindow.webContents.once('did-finish-load', () => settleReady(true));
      notificationWindow.webContents.once('did-fail-load', (_event, code, description) => {
        logger.warn?.(`[desktop-notification] UI load failed (${code}): ${description}`);
        settleReady(false);
      });
    });
    notificationWindow.on('closed', () => {
      settleReady?.(false);
      notificationWindow = null;
      readyPromise = null;
    });
    try {
      Promise.resolve(notificationWindow.loadFile(htmlPath)).catch(error => {
        logger.warn?.('[desktop-notification] loadFile failed:', error && error.message);
        settleReady?.(false);
      });
    } catch (error) {
      logger.warn?.('[desktop-notification] loadFile threw:', error && error.message);
      settleReady?.(false);
    }
    return notificationWindow;
  }

  async function show(payload) {
    if (disposed) return false;
    const normalized = normalizeDesktopNotificationPayload(payload);
    if (!normalized || !canShow(normalized)) return false;
    // Claim before the first await and before routing to the pet. A renderer
    // reload or parallel completion reports must not replay the same event.
    const stable = Number(payload.completedAt) > 0 || !!normalized.noticeId;
    const key = JSON.stringify([normalized.sessionId, normalized.kind, normalized.noticeKind, normalized.tone,
      normalized.noticeId || (stable ? normalized.completedAt : [normalized.title, normalized.body])]);
    if (recent.has(key) && (stable || now() - recent.get(key) < 15000)) return false;
    recent.set(key, now());
    while (recent.size > 2048) recent.delete(recent.keys().next().value);
    const request = ++generation;
    if (typeof route === 'function') {
      let taken = false;
      try { taken = route(normalized) === true; }
      catch (error) { logger.warn?.('[desktop-notification] route failed:', error && error.message); }
      if (taken) return true;
    }
    const win = ensureWindow();
    const loaded = await readyPromise;
    if (!loaded || disposed || !win || win.isDestroyed() || request !== generation || !canShow(normalized)) {
      recent.delete(key); return false;
    }
    const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
    win.setBounds(notificationBounds(screen, mainWindow, normalized.body ? NOTIFICATION_HEIGHT : NOTIFICATION_HEIGHT_TITLE_ONLY), false);
    win.webContents.send('desktop-notification:payload', normalized);
    // Transparent Windows surfaces can expose a partially invalidated first
    // frame when shown in the same tick as the DOM update. Give Chromium one
    // short compositor window, then show without taking keyboard focus.
    await waitForPaint(48);
    if (disposed || !notificationWindow || notificationWindow !== win || win.isDestroyed() || request !== generation || !canShow(normalized)) {
      recent.delete(key); return false;
    }
    win.showInactive();
    if (autoHideTimer) clearTimeoutFn(autoHideTimer);
    // Destroy after the visible lifetime instead of retaining a hidden
    // BrowserWindow. A hidden auxiliary window can otherwise keep Electron
    // alive after the primary webContents is closed by recovery/CDP tooling.
    autoHideTimer = setTimeoutFn(dismiss, normalized.autoHideMs);
    return true;
  }

  function isMainRenderer(sender) {
    const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
    return !!(mainWindow && !mainWindow.isDestroyed?.() && sender === mainWindow.webContents);
  }

  function isNotificationRenderer(sender) {
    return !!(notificationWindow && !notificationWindow.isDestroyed() && sender === notificationWindow.webContents);
  }

  const onShow = (event, payload) => {
    if (!event || !isMainRenderer(event.sender)) return;
    void show(payload);
  };
  const onOpen = (event, payload = {}) => {
    if (!event || !isNotificationRenderer(event.sender)) return;
    const sessionId = cleanInline(payload.sessionId, 160);
    if (!sessionId) return;
    dismiss();
    try { focusPrimaryWindow?.(); } catch (_) {}
    // 指向某一页的通知（如考勤提醒 page:attendance）：按左栏按钮打开那一页，和桌宠卡片同一条路（hub-pet:open-page）。
    const page = /^page:([a-z-]{1,40})$/.exec(sessionId);
    if (page) { try { sendToRenderer?.('hub-pet:open-page', { page: page[1] }); } catch (_) {} return; }
    try { sendToRenderer?.('desktop-notification:open-session', { sessionId,
      ...(sessionId === 'company-assistant' && cleanInline(payload.noticeId, 160) ? { noticeId: cleanInline(payload.noticeId, 160) } : {}) }); } catch (_) {}
  };
  // 小卡上的齿轮：回到 Hub 设置里的「桌面回执」（右下角小卡 / 交给桌宠 / 关闭）。
  const onSettings = (event) => {
    if (!event || !isNotificationRenderer(event.sender)) return;
    dismiss();
    try { focusPrimaryWindow?.(); } catch (_) {}
    try { sendToRenderer?.('desktop-notification:open-settings', {}); } catch (_) {}
  };
  const onDismiss = (event) => {
    if (!event || !isNotificationRenderer(event.sender)) return;
    dismiss();
  };

  ipcMain.on('desktop-notification:show', onShow);
  ipcMain.on('desktop-notification:open', onOpen);
  ipcMain.on('desktop-notification:dismiss', onDismiss);
  ipcMain.on('desktop-notification:settings', onSettings);

  function dispose() {
    if (disposed) return;
    disposed = true;
    dismiss();
    ipcMain.removeListener?.('desktop-notification:show', onShow);
    ipcMain.removeListener?.('desktop-notification:open', onOpen);
    ipcMain.removeListener?.('desktop-notification:dismiss', onDismiss);
    ipcMain.removeListener?.('desktop-notification:settings', onSettings);
  }

  return {
    dispose,
    dismiss,
    hide,
    show,
    getWindow: () => notificationWindow,
  };
}

module.exports = {
  AUTO_HIDE_BAD_MS,
  AUTO_HIDE_MS,
  NOTIFICATION_HEIGHT,
  NOTIFICATION_HEIGHT_TITLE_ONLY,
  NOTIFICATION_MARGIN,
  NOTIFICATION_WIDTH,
  createDesktopNotificationController,
  normalizeDesktopNotificationPayload,
  notificationBounds,
  stripHubMarks,
};
