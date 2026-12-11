'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { inside } = require('../../core/disk-release-policy');
const { createDiskReleaseService } = require('../../core/disk-release-service');

function registerDiskReleaseIpc(ipcMain, deps = {}) {
  const dataDir = deps.dataDir;
  let owner = null;
  const configuredTestRoot = process.env.HUB_DISK_RELEASE_TEST_ROOT;
  const isIsolated = dataDir && path.resolve(dataDir) !== path.join(os.homedir(), '.ai-hub-community');
  const testRoot = configuredTestRoot && process.env.CLAUDE_HUB_E2E === '1' && isIsolated
    && inside(path.dirname(dataDir), configuredTestRoot) && inside(os.tmpdir(), configuredTestRoot)
    ? configuredTestRoot : undefined;
  if (configuredTestRoot && !testRoot) throw new Error('硬盘释放测试目录未通过隔离验证');
  const service = deps.service || createDiskReleaseService({ dataDir, testRoot,
    onProgress: progress => { if (owner && !owner.isDestroyed()) owner.send('disk-release-progress', progress); },
  });
  const guard = callback => async (event, options) => {
    try { return await callback(event, options || {}); }
    catch (error) { return { ok: false, error: error.message }; }
  };
  ipcMain.handle('get-disk-release-plan', guard(async event => {
    if (service.status().busy) return { ok: false, error: '已有扫描或清理正在进行' };
    owner = event.sender;
    return service.scan();
  }));
  ipcMain.handle('execute-disk-release', guard(async (event, options) => {
    owner = event.sender;
    return service.execute({ scanId: options.scanId, keys: options.keys, confirmed: options.confirmed === true });
  }));
  ipcMain.handle('get-disk-usage-analysis', guard(async event => {
    if (service.status().busy) return { ok: false, error: '已有扫描或清理正在进行' };
    owner = event.sender;
    return service.analyzeUsage();
  }));
  // #995：在资源管理器中打开「查看大目录占用」里的一行。只开最近一次分析结果里列出的目录，不做删除。
  const openPath = deps.openPath || (dir => require('electron').shell.openPath(dir));
  const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  ipcMain.handle('open-disk-usage-folder', guard(async (_event, options) => {
    const target = typeof options.path === 'string' ? options.path : '';
    const items = service.status().lastUsage?.items || [];
    if (!target || !path.isAbsolute(target) || !items.some(item => item?.path && sameDir(item.path, target))) {
      return { ok: false, error: '这个目录不在最近一次分析结果里，点「重新分析」后再打开' };
    }
    let isDir = false;
    try { isDir = fs.statSync(target).isDirectory(); } catch { isDir = false; }
    if (!isDir) return { ok: false, error: '目录已不存在，可能已被移动或删除，点「重新分析」刷新' };
    const err = await openPath(target);
    return err ? { ok: false, error: `资源管理器没能打开：${err}` } : { ok: true };
  }));
  ipcMain.handle('get-disk-release-status', () => service.status());
  ipcMain.handle('cancel-disk-release-scan', () => { service.cancelScan(); return { ok: true }; });
  deps.app?.on?.('will-quit', () => service.stop());
  return service;
}
module.exports = { registerDiskReleaseIpc };
