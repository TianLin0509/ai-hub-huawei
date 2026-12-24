'use strict';

const path = require('node:path');

const DEFAULT_SIZE = { width: 420, height: 520 };
const MIN_SIZE = { width: 300, height: 240 };
const GAP = 8;
const EMPTY_CLOSE_MS = 3000;
const BOUNDS_SAVE_MS = 200;
const sameBounds = (a, b) => a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const intersects = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

function fit(bounds, area) {
  const width = Math.min(area.width, Math.max(MIN_SIZE.width, bounds.width));
  const height = Math.min(area.height, Math.max(MIN_SIZE.height, bounds.height));
  return {
    x: Math.max(area.x, Math.min(area.x + area.width - width, bounds.x)),
    y: Math.max(area.y, Math.min(area.y + area.height - height, bounds.y)),
    width, height,
  };
}

function beside(body, area, { width, height }) {
  const left = body.x - area.x, right = area.x + area.width - body.x - body.width;
  return {
    width, height,
    x: left >= width + GAP || left >= right ? body.x - width - GAP : body.x + body.width + GAP,
    y: body.y + body.height - height,
  };
}

function createInboxCard({ BrowserWindow, ipcMain, themeState = () => ({}), rendererDir, ensureOwner, petBody, petWorkArea, screen,
  getSavedBounds, saveBounds, getItems, act, onStatus, wantTop, canShow, onCreate = () => {}, logger }) {
  let win = null, shown = false, previousItems = null;
  let emptyTimer = null, boundsTimer = null, areaUsed = null, appliedBounds = null;
  const matchingDisplay = bounds => screen.getDisplayMatching?.(bounds);
  const windowWorkArea = bounds => matchingDisplay(bounds)?.workArea || areaUsed;

  function openingBounds() {
    const saved = getSavedBounds();
    const display = saved && matchingDisplay(saved);
    // The nearest display can be returned even after the saved display was unplugged.
    if (display?.bounds && intersects(saved, display.bounds)) return { bounds: saved, area: display.workArea };
    const area = petWorkArea();
    return { bounds: beside(petBody(), area, saved || DEFAULT_SIZE), area };
  }

  function setBounds(bounds, area) {
    if (!sameBounds(area, areaUsed)) {
      win.setMinimumSize?.(Math.min(area.width, MIN_SIZE.width), Math.min(area.height, MIN_SIZE.height));
      areaUsed = { ...area };
    }
    const next = fit(bounds, area);
    appliedBounds = next;
    if (!sameBounds(win.getBounds(), next)) win.setBounds(next, false);
    appliedBounds = win.getBounds();
  }

  function finishResize() {
    clearTimeout(boundsTimer);
    boundsTimer = null;
    if (!shown || !win || win.isDestroyed()) return;
    const actual = win.getBounds();
    if (sameBounds(actual, appliedBounds)) return;
    setBounds(actual, windowWorkArea(actual));
    saveBounds(appliedBounds);
  }

  function boundsChanged() {
    if (!shown || sameBounds(win.getBounds(), appliedBounds)) return;
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(finishResize, BOUNDS_SAVE_MS);
    boundsTimer.unref?.();
  }

  function close() {
    if (!win || win.isDestroyed()) return;
    finishResize();
    win.destroy();
  }

  function setTop(on) {
    if (!win || win.isDestroyed()) return;
    try { if (on) win.setAlwaysOnTop(true, 'pop-up-menu'); else win.setAlwaysOnTop(false); } catch (_) {}
  }

  function refit() {
    if (!shown) return;
    const bounds = win.getBounds();
    const area = windowWorkArea(bounds);
    if (!sameBounds(area, areaUsed)) setBounds(bounds, area);
  }

  function updateTheme() {
    if (shown) win.webContents.send('hub-pet:theme', themeState());
  }

  function update(items) {
    if (!shown) return;
    if (previousItems && items.length === previousItems.length && items.every((item, i) => item === previousItems[i])) return;
    previousItems = items;
    win.webContents.send('hub-pet-inbox:state', items.map(({ id, kind, receivedAt, err, title, text }) => ({ id, kind, at: receivedAt, err, title, text })));
    clearTimeout(emptyTimer);
    emptyTimer = items.length ? null : setTimeout(close, EMPTY_CLOSE_MS);
    emptyTimer?.unref?.();
  }

  function open() {
    if (win) return;
    const { bounds, area } = openingBounds();
    const parent = ensureOwner();
    const alwaysOnTop = wantTop();
    const card = new BrowserWindow({
      ...(parent ? { parent } : {}), ...fit(bounds, area), show: false, frame: false,
      // A transparent Electron window cannot use native resize handles.
      resizable: true, movable: true, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: true, alwaysOnTop, title: 'AI Hub 桌宠消息',
      webPreferences: { preload: path.join(rendererDir, 'pet-inbox-preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    win = card;
    onCreate(card);
    onStatus('opening');
    if (alwaysOnTop) setTop(true);
    card.setMenuBarVisibility?.(false);
    card.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    card.webContents.on('will-navigate', event => event.preventDefault());
    card.on('move', boundsChanged);
    card.on('resize', boundsChanged);
    card.on('close', finishResize);
    card.on('closed', () => {
      clearTimeout(emptyTimer);
      clearTimeout(boundsTimer);
      emptyTimer = boundsTimer = null;
      previousItems = areaUsed = appliedBounds = null;
      win = null;
      shown = false;
      onStatus('closed');
    });
    function failed(error) {
      if (win !== card || card.isDestroyed()) return;
      logger.warn?.('[hub-pet] inbox window failed:', error);
      close();
      onStatus('error');
    }
    card.webContents.on('render-process-gone', (_event, details) => failed(details?.reason));
    Promise.resolve(card.loadFile(path.join(rendererDir, 'pet-inbox.html'))).then(() => {
      if (win !== card || card.isDestroyed()) return;
      if (!canShow()) { close(); return; }
      const placement = openingBounds();
      setBounds(placement.bounds, placement.area);
      shown = true;
      if (themeState().dark) updateTheme();
      update(getItems());
      card.showInactive();
      onStatus('open');
    }).catch(error => failed(error?.message));
  }

  const fromCard = event => shown && win && !win.isDestroyed() && event?.sender === win.webContents;
  const onClose = event => { if (fromCard(event)) close(); };
  const onAction = (event, request) => fromCard(event) ? act(request) : null;
  ipcMain.on('hub-pet-inbox:close', onClose);
  ipcMain.handle('hub-pet-inbox:act', onAction);

  return {
    open, close, refit, update, updateTheme, setTop, getWindow: () => win,
    dispose() {
      close();
      ipcMain.removeListener?.('hub-pet-inbox:close', onClose);
      ipcMain.removeHandler?.('hub-pet-inbox:act');
    },
  };
}

module.exports = { createInboxCard };
