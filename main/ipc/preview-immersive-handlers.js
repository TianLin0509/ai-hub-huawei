'use strict';

// Preview guests have their own keyboard event stream. Capture Escape before
// the guest page/preload so an embedded page cannot trap the fullscreen user.
function bindPreviewImmersiveWindow(win) {
  if (win.__previewImmersiveInputBound) return;
  win.__previewImmersiveInputBound = true;
  const bind = contents => contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape' || !win.__exitPreviewImmersive) return;
    event.preventDefault();
    win.__exitPreviewImmersive();
  });
  bind(win.webContents);
  win.webContents.on('did-attach-webview', (_event, guest) => bind(guest));
}

// Own only the native fullscreen transition made by preview. Existing native
// fullscreen and maximized/windowed bounds remain Electron's responsibility.
function registerPreviewImmersiveIpc(ipcMain, { getMainWindow }) {
  let owner = null;
  let ownerGen = 0;
  let previousFullscreen = false;
  let leaving = null;   // 正在还原窗口：等「已退出」到了才能再进，否则迟到的它会把新的全屏冲掉
  let requests = 0;
  let stateSeq = 0;     // 单调状态代次：渲染层据此丢弃上一轮退出的迟到事件，防覆写新的进入请求
  let unsettled = false;   // 要过退出、系统还没确认：窗口原来的样子以上次记的为准
  const leave = win => {
    if (!previousFullscreen && win.isFullScreen()) {
      unsettled = true;
      const mine = leaving = new Promise(resolve => {
        const done = () => { clearTimeout(timer); win.removeListener('leave-full-screen', done); resolve(); };
        const timer = setTimeout(done, 1500);
        win.once('leave-full-screen', done);
      }).then(() => { if (leaving === mine) leaving = null; });
    }
    win.setFullScreen(previousFullscreen);
  };
  // 以窗口的真实状态为准：迟到或多报的「已退出」不算数；真退出了界面一定跟着退出。
  const reconcile = (win, gen) => {
    if (owner !== win || gen !== ownerGen || win.isDestroyed() || win.isFullScreen()) return;
    owner = null;
    win.__exitPreviewImmersive = null;
    publish(win, false);
  };
  const later = (win, ms, gen = ownerGen) => { setTimeout(reconcile, ms, win, gen).unref?.(); };
  const publish = (win, active) => {
    const seq = ++stateSeq;
    if (!win.isDestroyed()) win.webContents.send('preview:immersive-state', { active, seq });
    return seq;
  };
  ipcMain.handle('preview:set-immersive', async (event, active) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents) {
      return { ok: false, error: '预览窗口不可用' };
    }
    if (typeof active !== 'boolean') return { ok: false, error: '无效的沉浸模式请求' };
    const request = ++requests;
    try {
      if (active && leaving) {
        await leaving;
        if (request !== requests || win.isDestroyed()) return { ok: false, error: '全屏请求已被后一次操作取代' };
      }
      if (active && owner !== win) {
        if (!unsettled || !win.isFullScreen()) { previousFullscreen = win.isFullScreen(); unsettled = false; }
        const gen = ++ownerGen;
        win.setFullScreen(true);
        owner = win;
        later(win, 1500, gen);
        win.__exitPreviewImmersive = () => {
          leave(win);
          owner = null;
          win.__exitPreviewImmersive = null;
          publish(win, false);
        };
        if (!win.__previewImmersiveBound) {
          win.__previewImmersiveBound = true;
          win.on('leave-full-screen', () => {
            unsettled = false;
            if (owner === win) later(win, 120, ownerGen);
          });
          win.on('closed', () => { if (owner === win) owner = null; });
        }
      } else if (!active && owner === win) {
        leave(win);
        owner = null;
        win.__exitPreviewImmersive = null;
      }
      const seq = publish(win, active);
      return { ok: true, active, nativeFullscreen: win.isFullScreen(), seq };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
}

module.exports = { registerPreviewImmersiveIpc, bindPreviewImmersiveWindow };
