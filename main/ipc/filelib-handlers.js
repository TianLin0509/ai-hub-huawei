'use strict';
// 文件库与统一搜索的主进程入口（2026-12-11，接口契约 v1）。
//   filelib:list / history / pin / open / reveal / add-pins / index-state
//   unisearch:query / cancel；推送 filelib:index-state、unisearch:group
// 文件表和会话搜索在同一个子进程、同一个 SQLite 里（core/session-search-*），这里只做转发、
// 当页 10 条的存在性检查和打开文件；统一搜索的编排在 core/unisearch.js。
const fs = require('node:fs');
const path = require('node:path');
const { createUnisearch } = require('../../core/unisearch.js');

const MISSING_TEXT = '文件已不在原位置（可能被移动、改名或删除）';

/** 子进程状态 → 契约的 IndexState。backgroundHeld：首建还在等电脑空闲。 */
function indexStateFrom(status = {}, backgroundHeld = false) {
  const fl = status.filelib || {};
  const base = { done: Number(fl.done) || 0, total: Number(fl.total) || 0, searchable: Number(fl.searchable) || 0 };
  if (!status.ready && (status.phase === 'child_error' || status.phase === 'error')) {
    return { state: 'error', ...base, ...(status.lastError ? { reason: String(status.lastError).slice(0, 200) } : {}) };
  }
  if (fl.state === 'building' || (!status.ready && status.refreshing)) return { state: 'building', ...base };
  // 旧库升级后待补抽文件（filelib.state = idle）：会话已就绪，但文件库还不能报「就绪 · 0 个」。
  if (!status.ready || fl.state === 'idle') return { state: backgroundHeld && !status.refreshing ? 'waiting-idle' : 'building', ...base };
  return { state: 'ready', ...base };
}

// 子进程回的 index（idle = 还没开始）按主进程知道的情况补全。
function normalizeIndex(index, backgroundHeld) {
  if (!index || typeof index !== 'object') return { state: 'building', done: 0, total: 0, searchable: 0 };
  if (index.state === 'idle') return { ...index, state: backgroundHeld ? 'waiting-idle' : 'building' };
  return index;
}

async function statItem(item) {
  // 网络共享路径不 stat（会触发 SMB 外连），按「在」显示、不给大小；打开时主进程会拒绝。
  if (isUncOrDevicePath(item && item.path)) return { ...item, exists: true, sizeBytes: null };
  try {
    const stat = await fs.promises.stat(item.path);
    return { ...item, exists: true, sizeBytes: stat.isFile() ? stat.size : null };
  } catch {
    return { ...item, exists: false, sizeBytes: null };
  }
}

// 网络共享（\\host\share）和设备路径（\\?\、\\.\）：仅 stat / openPath 就会触发 SMB 外连或直接跑远端程序，一律不碰。
function isUncOrDevicePath(text) {
  return /^[\\/]{2}/.test(String(text || ''));
}

function checkedPath(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 1000 || !path.isAbsolute(text)) throw new Error('请提供文件的完整路径');
  if (isUncOrDevicePath(text)) throw new Error('网络共享或设备路径不能从文件库打开，请先复制到本机');
  const normalized = path.normalize(text);
  if (isUncOrDevicePath(normalized)) throw new Error('网络共享或设备路径不能从文件库打开，请先复制到本机');
  return normalized;
}

// 交给系统「打开」会被直接执行的类型（Windows 可执行、脚本、快捷方式、安装包、注册表等）：文件库一律不经 shell.openPath 打开。
// 其中纯文本类脚本能在 Hub 里预览（与文件面板的预览白名单同口径），其余只能去「所在文件夹」自己处理。
const BLOCKED_OPEN_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.msp', '.msix', '.appx', '.appref-ms', '.application', '.scr', '.pif',
  '.vb', '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.ws', '.wsf', '.wsc', '.wsh', '.ps1', '.psm1', '.psd1', '.ps1xml',
  '.hta', '.lnk', '.url', '.reg', '.msc', '.cpl', '.jar', '.py', '.pyw', '.inf', '.scf', '.gadget', '.settingcontent-ms',
  // 装了 Git for Windows 后 .sh 默认交给 git-bash.exe 执行。
  '.sh', '.bash', '.zsh',
]);
const HUB_PREVIEW_EXTENSIONS = new Set(['.bat', '.ps1', '.js', '.mjs', '.cjs', '.py', '.sh']);

function openGuard(filePath) {
  // Windows 会忽略文件名末尾的点和空格（foo.bat. 实际打开 foo.bat），先剥掉再取扩展名。
  const ext = path.extname(String(filePath || '').replace(/[\s.]+$/, '')).toLowerCase();
  if (!BLOCKED_OPEN_EXTENSIONS.has(ext)) return null;
  const preview = HUB_PREVIEW_EXTENSIONS.has(ext);
  return {
    ok: false, exists: true, blocked: true, preview,
    error: preview
      ? `${ext} 是脚本，直接打开会被系统执行，已改为在 Hub 里预览`
      : `${ext} 文件直接打开会被系统执行，文件库不替你运行；需要时点「所在文件夹」自己处理`,
  };
}

function registerFilelibIpc(ipcMain, deps = {}) {
  const service = deps.searchService || null;
  const getSnapshot = typeof deps.getSearchSnapshot === 'function' ? deps.getSearchSnapshot : null;
  const shell = deps.shell || null;
  const send = typeof deps.sendToRenderer === 'function' ? deps.sendToRenderer : () => {};
  const logger = deps.logger || console;
  const held = () => !!(service && service.backgroundHeld);
  const unisearch = createUnisearch({
    searchService: service, getSnapshot,
    getMemos: deps.getMemos, getMeetingStore: deps.getMeetingStore, searchMeetings: deps.searchMeetings,
    getPpt: deps.getPpt, getOutlook: deps.getOutlook, timeouts: deps.timeouts,
  });

  // 建索引进度推给界面：用户打开过文件库或统一搜索之后才推，内容变了才推，最快 300ms 一次。
  let watching = false;
  let lastPushed = '';
  let pushTimer = null;
  let pending = null;
  const pushState = state => {
    const key = JSON.stringify(state);
    if (key === lastPushed) return;
    pending = state;
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (!pending) return;
      const next = pending; pending = null;
      const nextKey = JSON.stringify(next);
      if (nextKey === lastPushed) return;
      lastPushed = nextKey;
      send('filelib:index-state', next);
    }, 300);
    pushTimer.unref?.();
  };
  if (service && typeof service.onStatus === 'function') {
    service.onStatus(status => { if (watching) pushState(indexStateFrom(status, held())); });
  }
  const startWatching = () => { watching = true; };

  const call = (op, request, withSnapshot = false) => {
    if (!service || typeof service.filelib !== 'function') throw new Error('文件库没有启用');
    return service.filelib(op, request, withSnapshot ? getSnapshot : null);
  };

  const handle = (name, fn) => ipcMain.handle(name, async (event, request = {}) => {
    try { return await fn(request || {}, event); }
    catch (error) {
      logger.warn?.(`[filelib] ${name} failed:`, error && error.message);
      return { ok: false, error: (error && error.message) || '操作失败' };
    }
  });

  handle('filelib:list', async request => {
    startWatching();
    const result = await call('list', {
      q: typeof request.q === 'string' ? request.q : '',
      kind: request.kind, sessionKey: request.sessionKey, pinnedOnly: request.pinnedOnly === true,
      sort: request.sort, page: request.page, pageSize: request.pageSize,
      ...(request.includeFacets === false ? { includeFacets: false } : {}),
    }, true);
    // 只对当页条目查文件在不在、多大，不全量 stat。
    const items = await Promise.all((result.items || []).map(statItem));
    const index = normalizeIndex(result.index, held());
    pushState(index);
    return { ...result, ok: true, items, index };
  });

  handle('filelib:index-state', async () => {
    startWatching();
    const result = await call('state', {}, true);
    const index = normalizeIndex(result.index, held());
    pushState(index);
    return { ok: true, index };
  });

  handle('filelib:history', async request => call('history', { path: checkedPath(request.path) }));

  handle('filelib:pin', async request => call('pin', { path: checkedPath(request.path), pinned: request.pinned !== false }));

  handle('filelib:add-pins', async request => {
    const raw = (Array.isArray(request.paths) ? request.paths : []).slice(0, 200);
    if (!raw.length) return { ok: false, error: '没有要固定的文件' };
    // 只收本机上真实存在的文件：目录、网络共享、不存在的路径都跳过。
    const checked = await Promise.all(raw.map(async value => {
      try {
        const filePath = checkedPath(value);
        return (await fs.promises.stat(filePath)).isFile() ? filePath : null;
      } catch { return null; }
    }));
    const paths = [...new Set(checked.filter(Boolean))];
    if (!paths.length) return { ok: false, error: '选的不是本机上的文件（文件夹和网络共享不能固定）' };
    const result = await call('add-pins', { paths });
    const skipped = raw.length - paths.length;
    return skipped > 0 && result && typeof result === 'object' ? { ...result, skipped } : result;
  });

  handle('filelib:open', async request => {
    const filePath = checkedPath(request.path);
    let stat;
    try { stat = await fs.promises.stat(filePath); }
    catch { return { ok: false, exists: false, error: MISSING_TEXT }; }
    if (!stat.isFile()) return { ok: false, exists: true, error: '这是文件夹不是文件，可以点「所在文件夹」打开' };
    const blocked = openGuard(filePath);
    if (blocked) return blocked;
    if (!shell || typeof shell.openPath !== 'function') throw new Error('这个环境打不开文件');
    const failure = await shell.openPath(filePath);
    if (failure) return { ok: false, exists: true, error: `打不开：${failure}` };
    let openCount = null;
    try { openCount = (await call('open', { path: filePath })).openCount; }
    catch (error) { logger.warn?.('[filelib] 记录打开次数失败:', error && error.message); }
    return { ok: true, exists: true, openCount };
  });

  handle('filelib:reveal', async request => {
    const filePath = checkedPath(request.path);
    if (!shell) throw new Error('这个环境打不开文件夹');
    try {
      await fs.promises.access(filePath);
      shell.showItemInFolder(filePath);
      return { ok: true, exists: true };
    } catch {
      // 文件不在了：退一步打开原来所在的文件夹（还在的话）。
      const dir = path.dirname(filePath);
      let dirStat = null;
      try { dirStat = await fs.promises.stat(dir); } catch { /* 下面统一说 */ }
      if (!dirStat || !dirStat.isDirectory()) return { ok: false, exists: false, error: `${MISSING_TEXT}，原文件夹也不在了` };
      const failure = await shell.openPath(dir);
      return failure ? { ok: false, exists: false, error: `打不开文件夹：${failure}` } : { ok: true, exists: false, openedFolder: dir };
    }
  });

  handle('unisearch:query', async (request, event) => {
    startWatching();
    const sender = event && event.sender;
    const owner = sender && typeof sender.id === 'number' ? sender.id : null;
    return unisearch.query({ q: request.q, scope: request.scope === 'full' ? 'full' : 'quick', requestId: request.requestId }, {
      owner,
      push: payload => {
        if (sender && typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return;
        if (sender && typeof sender.send === 'function') sender.send('unisearch:group', payload);
        else send('unisearch:group', payload);
      },
    });
  });

  handle('unisearch:cancel', async request => unisearch.cancel(request.requestId));

  return { unisearch, indexStateFrom };
}

module.exports = { registerFilelibIpc, indexStateFrom, normalizeIndex, checkedPath, openGuard, BLOCKED_OPEN_EXTENSIONS };
