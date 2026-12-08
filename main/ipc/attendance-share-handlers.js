'use strict';
// 考勤分享卡「保存图片」（2026-12-08）：弹系统「另存为」，默认存到「图片」文件夹，文件名「YYYY-MM 考勤.png」。
// 用户取消返回 { ok:false, canceled:true }（界面不报错）；写盘失败给一句人话原因。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../core/atomic-write');

const NAME_RE = /^\d{4}-\d{2} 考勤\.png$/;

function picturesDir(getPath, homedir = require('node:os').homedir) {
  for (const name of ['pictures', 'documents', 'downloads', 'home']) {
    try { const dir = getPath(name); if (dir) return dir; } catch { /* 换下一个 */ }
  }
  return homedir();
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_BYTES = 40 * 1024 * 1024; // 一张约 2 倍像素的卡片实测 150 KB 上下，40 MB 足够宽裕又挡住异常大块

// 只收 Buffer / Uint8Array 等字节视图，别的（字符串、数组、对象、null）一律视为没生成成功。
function toPngBuffer(png) {
  if (Buffer.isBuffer(png)) return png;
  if (ArrayBuffer.isView(png)) return Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (png instanceof ArrayBuffer) return Buffer.from(png);
  return null;
}

async function saveSharePng(payload, { showSaveDialog, pictures, env = process.env, fsModule = fs } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const buf = toPngBuffer(p.png);
  if (!buf || buf.length <= PNG_SIG.length || !buf.subarray(0, 8).equals(PNG_SIG)) return { ok: false, error: '图片没有生成成功，请重试' };
  if (buf.length > MAX_BYTES) return { ok: false, error: '图片太大，没有保存，请重试' };
  const ym = /^\d{4}-\d{2}$/.test(String(p.ym || '')) ? p.ym : new Date().toISOString().slice(0, 7);
  const name = NAME_RE.test(String(p.suggestedName || '')) ? p.suggestedName : `${ym} 考勤.png`;
  // 隔离实例没有人点对话框，由测试直接给出保存路径；日常运行不走这条路。
  const scripted = env.CLAUDE_HUB_E2E_WINDOW_MODE && env.AI_HUB_ATTENDANCE_SHARE_PATH;
  const selected = scripted ? { canceled: false, filePath: scripted } : await showSaveDialog({
    title: '保存考勤分享图', defaultPath: path.join(pictures, name), filters: [{ name: 'PNG 图片', extensions: ['png'] }],
  });
  if (!selected || selected.canceled || !selected.filePath) return { ok: false, canceled: true };
  const filePath = /\.png$/i.test(selected.filePath) ? selected.filePath : selected.filePath + '.png';
  try { writeFileAtomic(fsModule, filePath, buf); } catch (error) {
    const code = error?.code;
    return { ok: false, error: code === 'EPERM' || code === 'EACCES' ? `没有权限写入 ${filePath}，换个位置再试`
      : code === 'ENOSPC' ? '磁盘空间不够，清理一下或换个盘再试'
        : code === 'ENOENT' ? '保存位置不存在，换个文件夹再试'
          : code === 'EBUSY' ? '同名文件正被别的程序打开，关掉它或换个文件名再试'
            : `保存失败：${error?.message || error}` };
  }
  return { ok: true, filePath };
}

function registerAttendanceShareIpc(ipcMain) {
  ipcMain.handle('attendance-share:save-png', async (event, payload) => {
    const { app, dialog, BrowserWindow } = require('electron');
    const win = BrowserWindow.fromWebContents?.(event.sender);
    try { return await saveSharePng(payload, { showSaveDialog: options => (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)),
      pictures: picturesDir(name => app.getPath(name)) }); } catch (error) { return { ok: false, error: `保存失败：${error?.message || error}` }; }
  });
}

module.exports = { registerAttendanceShareIpc, saveSharePng, picturesDir };
