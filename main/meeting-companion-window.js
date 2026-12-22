'use strict';
// 全天伴侣的隐藏录音窗口（2026-12-21）：只在云会议进行中存在，离会即销毁。
// 不显示、不进任务栏、不抢焦点；页面只能经 preload 交录音块和状态（mcomp:*），不能导航、不能开新窗口。
// 系统声音要借一个屏幕源才能采（Chromium 的限制）：取第一个屏幕的编号，拿到声音后页面立刻停掉画面轨道，不录画面。
const path = require('node:path');

const HTML = path.join(__dirname, '..', 'renderer', 'meeting-companion', 'recorder.html');
const PRELOAD = path.join(__dirname, '..', 'renderer', 'meeting-companion', 'recorder-preload.js');
const READY_MS = 15000;

function createCompanionWindowFactory({ BrowserWindow, ipcMain, screenSourceId, logger = console }) {
  return function openWindow({ onChunk, onEvent }) {
    const win = new BrowserWindow({ show: false, skipTaskbar: true, focusable: false, width: 320, height: 200, title: 'HUB-H 全天伴侣录音',
      webPreferences: { preload: PRELOAD, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    const id = win.webContents.id;
    let stopped = null, started = null, closed = false, destroying = false;
    const mine = event => event?.sender?.id === id;
    const onMsg = (event, msg = {}) => {
      if (!mine(event)) return;
      if (msg.type === 'chunk') { try { onChunk(msg.data); } catch (error) { logger.warn?.('[全天伴侣] 写入失败：', error?.message); } return; }
      if (msg.type === 'started') started?.resolve(msg);
      if (msg.type === 'error' && started) started.reject(new Error(msg.message || '录音没开起来'));
      if (msg.type === 'stopped') stopped?.resolve();
      try { onEvent(msg); } catch { /* 上层自己兜底 */ }
    };
    ipcMain.on('mcomp:event', onMsg);
    const cleanup = () => { if (closed) return; closed = true; ipcMain.removeListener('mcomp:event', onMsg); stopped?.resolve(); started?.reject(new Error('录音窗口已关闭')); };
    // 不是我们自己销毁的关闭（例如别的代码关了所有窗口）：告诉控制器，按「录音窗口意外退出」收尾，不让界面一直显示录音中。
    win.on('closed', () => { const unexpected = !destroying && !closed; cleanup(); if (unexpected) { try { onEvent({ type: 'gone', message: '录音窗口被关闭，已录部分已保存' }); } catch { /* 忽略 */ } } });
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('render-process-gone', (_e, details) => { try { onEvent({ type: 'gone', message: `录音窗口意外退出（${details?.reason || '未知原因'}），已录部分已保存` }); } catch { /* 忽略 */ } });
    const loaded = win.loadFile(HTML);
    const defer = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); p.catch(() => {}); return { p, resolve, reject }; };
    return {
      async start(opts) {
        await loaded;
        const sourceId = await screenSourceId().catch(() => '');
        started = defer();
        win.webContents.send('mcomp:cmd', { op: 'start', ...opts, sourceId });
        const timer = setTimeout(() => started.reject(new Error('录音页 15 秒没响应')), READY_MS);
        try { return await started.p; } finally { clearTimeout(timer); }
      },
      stop() {
        if (closed || win.isDestroyed()) return Promise.resolve();
        stopped = defer();
        try { win.webContents.send('mcomp:cmd', { op: 'stop' }); } catch { stopped.resolve(); }
        return stopped.p;
      },
      destroy() { destroying = true; cleanup(); if (!win.isDestroyed()) win.destroy(); },
      window: win,
      pid: () => { try { return win.webContents.getOSProcessId(); } catch { return 0; } },
    };
  };
}

// 第一个屏幕的编号：复用会议页取窗口列表的独立小进程（不卡主进程），只取屏幕、不要缩略图。
function firstScreenSource(reader) {
  return async () => {
    const { sources } = await reader.read({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    return sources?.[0]?.id || 'screen:0:0';
  };
}

module.exports = { createCompanionWindowFactory, firstScreenSource, HTML, PRELOAD };
