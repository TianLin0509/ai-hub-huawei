'use strict';
// 组件一键卸载的 IPC（2026-12-21）：组件中心每行「卸载…」和「卸载全部外部 Agent…」。
// 实际删什么、能不能删都在 core/component-uninstall.js 里判；界面只传组件 id 和用户勾选的凭据路径。
// 卸完：一键安装器这一项回到「未安装」、定位中心重查，依赖它的入口据此显示「未安装 · 一键安装」。
function registerComponentUninstallIpc(ipcMain, deps) {
  const { createComponentUninstaller, AGENT_IDS } = require('../../core/component-uninstall');
  const locator = () => { try { return require('../../core/harness-locator'); } catch { return null; } };
  const sessions = () => {
    const sm = deps.sessionManager?.();
    if (!sm) return [];
    const out = [];
    for (const s of sm.listSessions?.() || []) {
      try {
        const info = sm.inspectSessionProcess?.(s.id);
        for (const pid of [info?.pid, info?.terminalPid]) if (pid) out.push({ id: s.id, title: s.title || s.name || '', pid, kind: s.kind || '' });
      } catch { /* 单个会话查不到不影响别的 */ }
    }
    return out;
  };
  const uninstaller = createComponentUninstaller({
    dataDir: deps.dataDir,
    assistant: deps.assistant,
    sessions,
    afterUninstall: results => {
      const installer = deps.cliInstaller?.();
      // 只刷新真卸干净的：没卸干净的保留原状态，用户关掉占用后再点一次卸载。
      for (const r of results.filter(x => !x.failed.length)) {
        const cli = { claude: 'claude', codex: 'codex', dsh: 'dsh', kimi: 'kimi', qwen: 'qwen', opencode: 'opencode', hermes: 'hermes', pi: 'pi', zcode: 'zcode', git: 'git', node: 'node' }[r.id];
        if (cli) try { installer?.forget?.(cli); } catch (_) {}
        try { void locator()?.get().refresh(r.id === 'git' ? 'git' : r.id, 'uninstall')?.catch?.(() => {}); } catch (_) {}
      }
      if (results.some(r => r.id === 'welink')) try { void deps.assistant?.()?.findCli?.({ force: true }); } catch (_) {}
    },
  });
  // 正在安装时不让卸：一键安装会顺带装 Node、Git，装哪个不一定等于点的那个，所以 CLI 安装器忙就整体不卸；WeLink 安装中也不卸。
  const installBusy = () => {
    if (deps.cliInstaller?.()?.busy) return true;
    try { const ph = deps.assistant?.()?.cliInstaller?.snapshot?.()?.phase; if (ph && !['idle', 'done', 'error', 'cancelled'].includes(ph)) return true; } catch (_) {}
    return false;
  };
  const cleanIds = raw => [...new Set((Array.isArray(raw) ? raw : []).map(String))];

  // CodeAgent 等系统级安装：打开 Windows「应用」设置页，由用户自己卸（Hub 不代卸）。地址写死，不接受界面传入。
  ipcMain.handle('components:open-apps-settings', async () => {
    try { await (deps.openExternal || (url => require('electron').shell.openExternal(url)))('ms-settings:appsfeatures'); return { ok: true }; }
    catch (error) { return { ok: false, error: '没打开 Windows 应用设置：' + error.message }; }
  });
  ipcMain.handle('components:uninstall-inventory', () => {
    try { return { ok: true, ...uninstaller.inventory(), agentIds: AGENT_IDS }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('components:uninstall-plan', async (_event, request = {}) => {
    try { return { ok: true, ...(await uninstaller.plan(cleanIds(request.ids), Array.isArray(request.credentials) ? { credentials: request.credentials.map(String) } : {})) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  // 勾选变了只重查占用（不重算大小）。
  ipcMain.handle('components:uninstall-usage', async (_event, request = {}) => {
    try {
      const list = cleanIds(request.ids).map(id => uninstaller.describe(id)).filter(Boolean);
      return { ok: true, usage: await uninstaller.inUse(list, { credentialPaths: (Array.isArray(request.credentials) ? request.credentials : []).map(String) }) };
    }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('components:uninstall-run', async (event, request = {}) => {
    const ids = cleanIds(request.ids);
    const credentials = (Array.isArray(request.credentials) ? request.credentials : []).map(String);
    if (deps.cliInstaller?.()?.moving) return { ok: false, error: '正在搬迁工具，请等搬完再卸载' };
    if (installBusy()) return { ok: false, error: '有组件正在安装，请等安装结束或取消后再卸载' };
    try {
      return await uninstaller.uninstall({ ids, credentials,
        onProgress: p => { try { event.sender.send('components:uninstall-progress', p); } catch (_) {} } });
    } catch (error) { return { ok: false, error: error.message }; }
  });
  return uninstaller;
}

module.exports = { registerComponentUninstallIpc };
