'use strict';
// 用户选的主题存在 <数据目录>/ui-theme.json，启动时以它为准（#3115）。
// 界面的 localStorage 不够：旧 Hub 还占着同一个 userData 时（再开一个，或旧 Hub 崩溃后错误框没关），Chromium 只给新窗口
// 临时的内存存储，读到的是空、写了也不落盘；另外改完约 5 秒内被强行结束，也来不及写进磁盘。
const fs = require('node:fs');
const path = require('node:path');
const { THEME_IDS } = require('./theme-config');
const fileOf = dataDir => path.join(dataDir, 'ui-theme.json');

function readTheme(dataDir) {
  try {
    const { theme } = JSON.parse(fs.readFileSync(fileOf(dataDir), 'utf8'));
    return THEME_IDS.includes(theme) ? theme : '';
  } catch { return ''; } // 没选过或读不了：由界面按 localStorage / 默认主题决定
}
function saveTheme(dataDir, theme) {
  if (!THEME_IDS.includes(theme)) return false;
  fs.mkdirSync(dataDir, { recursive: true });
  require('./atomic-write').writeFileAtomic(fs, fileOf(dataDir), JSON.stringify({ theme }));
  return true;
}
// 建窗口之前注册；读要赶在首帧前，所以两个都走同步消息（与 i18n:get-language 同一做法）。
function registerThemeIpc(ipcMain, { dataDir, logger = console }) {
  ipcMain.on('ui-theme:get', event => { event.returnValue = readTheme(dataDir()); });
  ipcMain.on('ui-theme:set', (event, theme) => {
    try { event.returnValue = saveTheme(dataDir(), theme); }
    catch (error) { logger.warn('[theme] 主题没有存进磁盘：', error && error.message); event.returnValue = false; }
  });
}
module.exports = { readTheme, saveTheme, registerThemeIpc };
