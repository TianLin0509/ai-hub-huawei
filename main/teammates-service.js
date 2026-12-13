'use strict';
// 团队 tab v2 主进程接线：队友层（core/teammates/service.js）+ 来访会话执行器（main/teammates-visitor.js）+ 主页「团队」目录 + IPC。
const path = require('node:path');
const { createTeammatesService } = require('../core/teammates/service');
const { createVisitorRunner } = require('./teammates-visitor');

const FOLDER_NAME = '团队';

function createTeammatesMain({ dataDir, crew, tokenUsage = null, isEnabled = () => true, appVersion = '', profile = () => ({}), getConfig = () => ({}),
  sendToRenderer = () => {}, sidebarFolderStore = null, hubCli = () => null, sessionDeps = {}, onNotice = () => {}, pickDir = null, logger = console } = {}) {
  let folderId = '';
  async function ensureFolder() {
    if (!sidebarFolderStore) return '';
    try {
      let st = await sidebarFolderStore.list();
      let f = (st.folders || []).find(x => x.name === FOLDER_NAME);
      if (!f) { st = await sidebarFolderStore.create(FOLDER_NAME); f = st.folders.find(x => x.name === FOLDER_NAME); sendToRenderer('sidebar-folders:changed', { state: st }); }
      folderId = f ? f.id : '';
    } catch (e) { logger.warn?.('[teammates] 建「团队」目录失败', e.message); }
    return folderId;
  }
  async function putInFolder(sessionId) {
    const id = folderId || await ensureFolder();
    if (!id || !sidebarFolderStore) return;
    const st = await sidebarFolderStore.assign('session:' + sessionId, id);
    sendToRenderer('sidebar-folders:changed', { state: st });
  }
  const visitor = createVisitorRunner({ ...sessionDeps, onCreated: id => putInFolder(id) });
  function defaultLaunch() {
    const cfg = (() => { try { return getConfig() || {}; } catch { return {}; } })();
    const kind = 'codeagent';
    const tuning = (cfg.launch && cfg.launch.defaults && cfg.launch.defaults[kind]) || {};
    const model = cfg.models && cfg.models.defaults && cfg.models.defaults[kind];
    return { kind, opts: { ...tuning, ...(typeof model === 'string' && model ? { model } : {}) } };
  }
  function sessionLaunch(sessionId) {
    const s = sessionDeps.getSession?.(sessionId) || sessionDeps.getSessionMetadata?.(sessionId);
    if (!s) return null;
    const info = s.info || {};
    const kind = String(s.kind || info.kind || 'codeagent').replace(/-resume$/, '');
    const opts = { ...(info.opts || {}), model: s.fixedModel || s.currentModel?.id || info.model || undefined, permissionMode: info.permissionMode || s.permissionMode || undefined };
    return { kind, cwd: s.cwd || info.cwd || '', title: s.title || '', opts };
  }
  const svc = createTeammatesService({
    dataDir, appVersion, logger, isEnabled, profile, onNotice, tokenUsage,
    bridge: () => (crew() && crew().mateBridge) || null,
    emit: (type, data) => { try { sendToRenderer('teammates:' + type, data); } catch { /* 窗口没开 */ } },
    runVisitor: req => visitor.run(req),
    deliverToSession: req => { const h = hubCli(); return h && h.deliver ? h.deliver(req) : Promise.resolve({ ok: false, error: 'hub 命令服务没有启动' }); },
    defaultLaunch, sessionLaunch,
    closeSession: id => (sessionDeps.closeSession ? sessionDeps.closeSession(id) : Promise.reject(new Error('停不了会话'))),
    stopSessionNow: id => sessionDeps.stopSessionNow?.(id),
    // 进程还在＝会话管理器里还有这个活会话（结束进程树后 onExit 才把它删掉）。
    sessionAlive: id => !!sessionDeps.getSession?.(id),
    turnState: id => ({ active: !!sessionDeps.isAgentTurnActive?.(id), lastFinalId: sessionDeps.lastFinal?.(id)?.id || null }),
    sessionTitle: id => { const s = sessionDeps.getSession?.(id) || sessionDeps.getSessionMetadata?.(id); return (s && (s.title || s.name)) || ''; },
  });
  function registerIpc(ipcMain) {
    for (const [name, fn] of Object.entries(svc.handlers)) {
      ipcMain.handle('teammates:' + name, async (_e, req = {}) => {
        if (!isEnabled() && name !== 'local-roster') return { ok: false, state: 'disabled', error: '已开启纯离线模式' };
        try {
          if (name === 'snapshot') void ensureFolder();
          const r = await fn(req || {});
          return r && typeof r === 'object' ? { ok: true, ...r } : { ok: true, value: r };
        } catch (e) { return { ok: false, error: e.message }; }
      });
    }
    ipcMain.handle('teammates:pick-dir', async () => {
      if (!isEnabled()) return { ok: false, state: 'disabled', error: '已开启纯离线模式' };
      try {
        if (typeof pickDir === 'function') return await pickDir();
        const { dialog } = require('electron');
        const r = await dialog.showOpenDialog({ properties: ['openDirectory'], title: '选择分身工作目录' });
        return r.canceled || !r.filePaths[0] ? { ok: false, canceled: true } : { ok: true, path: r.filePaths[0] };
      } catch (e) { return { ok: false, error: e.message }; }
    });
  }
  return { ...svc, registerIpc, ensureFolder, FOLDER_NAME, dataRoot: path.join(dataDir, 'teammates') };
}

module.exports = { createTeammatesMain, FOLDER_NAME };
