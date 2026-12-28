'use strict';
const { runInstall, cancelInstall } = require('./skill-install-task');

// 技能广场（2026-11-27）：skill-plaza:list / preview / import / remove / delegate / open-manage / cloud-overview / cloud-search / cloud-install。
// 统一返回 {ok:true,data} 或 {ok:false,error:'一句中文'}。
function registerSkillPlazaIpc(ipcMain, getService) {
  const readers = new WeakMap();
  ipcMain.handle('skill-plaza:catalog', async ({ sender }, req = {}) => {
    if (!req || typeof req !== 'object') return { error: '请重新打开市场' };
    const source = req.source ?? 'official';
    if (!['official', 'inner', 'weclaw'].includes(source)) return { error: '请选择有效的市场来源' };
    const active = readers.get(sender) || {};
    readers.set(sender, active);
    active[source]?.abort();
    if (req.stop) return { aborted: true };
    const controller = active[source] = new AbortController();
    const abort = () => controller.abort();
    sender.once?.('destroyed', abort);
    try {
      const service = getService();
      if (source === 'weclaw') {
        if (!service?.cloud) return { enabled: false, items: [] };
        return await require('../../core/skill-plaza/weclaw-catalog').weclawCatalog(service, controller.signal);
      }
      return await require('../../core/skill-plaza/full-catalog').catalog(service?.cloud, {
        signal: controller.signal, source, refresh: req.refresh === true,
        notify: data => {
          if (!controller.signal.aborted) sender.send('skill-plaza:catalog-progress', { source, request: req.request, data });
        },
      });
    } catch { return { error: '市场目录未能更新，请重新扫描' }; }
    finally {
      sender.removeListener?.('destroyed', abort);
      if (active[source] === controller) delete active[source];
    }
  });
  const handlers = {
    list: (service, request) => service.list({ refresh: request.refresh === true }),
    preview: (service, request) => service.preview({ id: request.id }),
    attachments: (service, request) => require('../../core/skill-plaza/attachments').attachments(service, request),
    import: (service, request, task) => service.import({ id: request.id, targets: request.targets, acknowledgeRewrite: request.acknowledgeRewrite === true }, task),
    remove: (service, request) => service.remove({ id: request.id, ...(request.archivePool === true ? { archivePool: true } : {}), ...(request.targets !== undefined ? { targets: request.targets } : {}) }),
    delegate: (service, request) => service.delegate({ id: request.id }),
    'open-manage': service => service.openManage(),
    // 超级广场第三层（2026-12-09）：全公司官方市场目录与官方命令行安装
    'cloud-overview': (service, request) => service.cloudOverview({ refresh: request.refresh === true }),
    'cloud-login': service => {
      if (!service.cloudStatus().enabled || !service.agc) throw new Error('官方市场尚未启用');
      return service.agc.login();
    },
    'cloud-search': (service, request) => service.cloudSearch({ query: typeof request.query === 'string' ? request.query : '',
      page: request.page, scope: request.scope, browse: request.browse === true }),
    'cloud-install': (service, request, task) => service.cloudInstall({ kind: request.kind, id: request.id, targets: request.targets, setupAgc: request.setupAgc === true }, task),
  };
  ipcMain.handle('skill-plaza:cancel', (event, body) => ({ ok: cancelInstall(event.sender, body?.requestId) }));
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('skill-plaza:' + name, async (_event, request) => {
      try {
        const service = getService();
        if (!service) return { ok: false, error: '技能广场还没准备好，请稍后再试' };
        const body = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
        const data = name === 'import' || name === 'cloud-install'
          ? await runInstall(_event.sender, body.requestId, task => handler(service, body, task))
          : await handler(service, body);
        return { ok: true, data };
      } catch (error) {
        // 界面只留一行：多行系统报错压成一行，过长截断（全文在界面悬停里看）
        const text = String(error && error.message || error || '没有成功').replace(/\s*\n\s*/g, '；').trim();
        return { ok: false, error: text.length > 300 ? text.slice(0, 300) + '…' : text };
      }
    });
  }
}

module.exports = { registerSkillPlazaIpc };
