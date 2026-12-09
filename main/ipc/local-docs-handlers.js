'use strict';
// 「规则 › 本地资料夹」页的主进程接口（服务见 core/local-docs/service.js）。
// 怠速零开销：注册本身只挂几个 ipcMain.handle；没有 folders.json 时连「读快照」都不加载服务，直接回空状态。
const fs = require('node:fs');

function registerLocalDocsIpc(ipcMain, { facade, dialog, getWindow = () => null, shell = null }) {
  const { foldersFile } = require('../../core/local-docs/gate');
  const handle = (name, fn) =>
    ipcMain.handle('local-docs:' + name, async (_event, request = {}) => {
      try { return { ok: true, data: await fn(request || {}) }; }
      catch (error) { return { ok: false, error: (error && error.message) || String(error) }; }
    });
  const idleSnapshot = () => {
    const { LIMITS, SUPPORTED_EXTS } = require('../../core/local-docs/policy');
    return { folders: [], active: 0, totalDocs: 0, limits: LIMITS, supported: SUPPORTED_EXTS, bridge: false, dbOpen: false, indexBytes: 0, syncing: false, loaded: false };
  };

  handle('snapshot', () => {
    if (!facade.loaded() && !fs.existsSync(foldersFile(facade.dataDir))) return idleSnapshot();
    return { ...facade.service().snapshot(), loaded: true };
  });
  handle('pick-folder', async () => {
    const got = await dialog.showOpenDialog(getWindow() || undefined, { title: '选择要加入检索的工作资料夹', properties: ['openDirectory'] });
    if (got.canceled || !got.filePaths?.[0]) return null;
    return facade.service().addFolder(got.filePaths[0]);
  });
  handle('add-folder', r => facade.service().addFolder(String(r.path || '')));
  handle('remove', r => facade.service().removeFolder(String(r.id || '')));
  handle('set-enabled', r => facade.service().setEnabled(String(r.id || ''), r.enabled !== false));
  handle('refresh', async () => { await facade.service().sync(); return facade.service().snapshot(); });
  handle('search', r => facade.service().search({ query: r.query, limit: Math.min(5, Number(r.limit) || 5) }));
  handle('open-folder', async r => {
    const f = facade.service().folders().find(x => x.id === r.id);
    if (!f || !shell) throw new Error('这个资料夹已经不在列表里');
    const error = await shell.openPath(f.path);
    if (error) throw new Error(error);
    return true;
  });
}

module.exports = { registerLocalDocsIpc };
