'use strict';
// 从 WeLink 导出全年消息时，WeLink 所在那块屏幕右下角的小条：导到第几位、这一位做到哪一步，随时能接手、继续、停止。
// 置顶但不接收焦点：点它不会让 WeLink 退到后面，也不打断用户在别处打字。只在用户自己点了开始之后出现，做完或停下可以关掉。
const path = require('node:path');
const { exportView } = require('../core/company-assistant/welink-export-view');
const WIDTH = 396, HEIGHT = 236, EDGE = 20;
const DIR = path.join(__dirname, '..', 'renderer', 'annual-export-strip');
const BY_USER = /^(已停止|已撤销|Hub 已关闭)/; // 本人停的、Hub 关了：直接收起，不再报一遍

function createExportStrip({ BrowserWindow, screen, ipcMain, act, keepHidden = false, logger = console }) {
  let win = null, ready = false, main = null, last = null, over = false, at = null, moved = false;
  const gone = new Set();
  const alive = () => !!win && !win.isDestroyed();
  const send = () => { if (alive() && ready && last) win.webContents.send('annual-export-strip:view', last); };
  function hide() { const w = win; win = null; ready = false; last = null; if (w && !w.isDestroyed()) w.destroy(); }
  // 出现在 WeLink 所在的那块屏幕右下角，看着它做的时候不用转头；还不知道 WeLink 在哪时先放主窗口那块
  const onScreen = () => { try { return at && screen.getDisplayMatching(screen.screenToDipRect ? screen.screenToDipRect(null, at) : at); } catch { return null; } };
  function place() { const a = (onScreen() || (main && !main.isDestroyed() ? screen.getDisplayMatching(main.getBounds()) : screen.getPrimaryDisplay())).workArea; return { x: a.x + a.width - WIDTH - EDGE, y: a.y + a.height - HEIGHT - EDGE, width: WIDTH, height: HEIGHT }; }
  function create() {
    const w = win = new BrowserWindow({ ...place(), show: false, frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: false, alwaysOnTop: true, hasShadow: false, title: '导出全年消息',
      webPreferences: { preload: path.join(DIR, 'strip-preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    w.setMenuBarVisibility?.(false);
    w.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', e => e.preventDefault());
    w.on('will-move', () => { moved = true; }); // 本人拖到别处了，就不再替他挪
    w.on('closed', () => { if (win === w) { win = null; ready = false; } });
    w.webContents.once('did-finish-load', () => { if (win !== w) return; ready = true; send(); if (!keepHidden) w.showInactive(); });
    Promise.resolve(w.loadFile(path.join(DIR, 'strip.html'))).catch(e => logger.warn?.('[annual-export] strip load failed:', e && e.message));
  }
  // 主窗口关了：停下导出、收起小条，之后不再冒出来
  function attach(w) { if (!w || w === main) return; main = w; over = false; w.once('closed', () => { if (main !== w) return; main = null; over = true; hide(); act('stop', null, { all: true }); }); }
  function update(state) {
    if (over || !state?.visible || gone.has(state.startedAt)) return hide();
    const v = exportView(state);
    if (!v.live && (!alive() || BY_USER.test(state.why))) return hide();
    const was = JSON.stringify(at); if (state.at) at = state.at;
    if (!alive()) moved = false;
    last = { ...v, key: state.startedAt }; if (!alive()) return create();
    if (!moved && was !== JSON.stringify(at)) {
      const p = place(), b = win.getBounds();
      if (b.x !== p.x || b.y !== p.y || b.width !== p.width || b.height !== p.height) {
        win.setBounds(p);
        // 跨不同缩放比例屏幕时 Windows 可能按新旧 DPI 二次缩放尺寸：立刻复核一次，不符再纠正
        const b2 = win.getBounds();
        if (b2.width !== p.width || b2.height !== p.height || b2.x !== p.x || b2.y !== p.y) win.setBounds(p);
      }
    }
    send();
  }
  ipcMain.on('annual-export-strip:act', (event, name) => {
    if (!alive() || event.sender !== win.webContents || !last) return;
    const allowed = last.live ? (last.single || last.stopping ? ['stop'] : ['pause', 'resume', 'stop']) : ['see', 'report', 'close'];
    if (!allowed.includes(name)) return;
    if (['stop', 'see', 'report', 'close'].includes(name)) { if (last?.key) gone.add(last.key); hide(); }
    // 刚才在用 WeLink 的话，前台还是它，一继续又会当成你在用：把前台接到小条上。
    // 等用户点了别处再改回不接收焦点：接到就改，Windows 会立刻把前台还给 WeLink（真窗口测过）
    if (name === 'resume' && !keepHidden) {
      const w = win; w.setFocusable(true); w.focus(); w.setSkipTaskbar(true);
      w.once('blur', () => { if (!w.isDestroyed()) { w.setFocusable(false); w.setSkipTaskbar(true); } });
    }
    if (name !== 'close') act(name, main);
  });
  return { attach, update, dispose: hide, state: () => ({ exists: alive(), ready, view: last }) };
}
module.exports = { createExportStrip };
