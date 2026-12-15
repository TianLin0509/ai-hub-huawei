'use strict';
// 公司版「论坛」页的主进程入口（2026-10-18）：页面只经这些 IPC 读状态、同步、改设置；
// 登录窗口只在用户点「登录」时弹出；点帖子用系统浏览器打开，只放行两个站点的网址（core/company-forum/service.js）。
function registerCompanyForumIpc(ipcMain, service, { shell, browser } = {}) {
  const handlers = {
    status: () => service.status(),
    sync: async () => { await service.sync({ reason: 'manual' }); return service.status(); },
    // 打开论坛页：今天还没同步，或当天快照来自旧抽取规则时开始（不等结果）。
    'ensure-today': () => { const st = service.status(); if ((!st.today || st.needsRefresh) && !st.syncing && st.settings.enabled) void service.sync({ reason: 'open' }).catch(() => {}); return service.status(); },
    // 只重看公司发文这一站（定时重看走的同一条路）。
    'check-docs': async () => { await service.sync({ sites: ['w3'], reason: 'docs' }); return service.status(); },
    summarize: () => service.summarize(service.status().day),
    login: request => service.login(String(request?.site || '')),
    // 改了保留天数会删旧存档：等删完再回，页面据此重排的头版就是删后的（复审 P2-1）。
    'set-settings': async request => {
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('设置格式不对');
      const settings = service.setSettings(request);
      await service.pruning;
      return { ok: true, settings };
    },
    'open-url': async request => {
      const url = String(request?.url || '');
      if (!service.allowedUrl(url)) throw new Error('只能打开这几个公司站点的网址');
      await shell.openExternal(url);
      return { ok: true };
    },
    'clear-login': async () => { await browser?.clearLogin?.(); return { ok: true }; },
    // 今日看点头版（第 1 期）：某天的头版（不给日子就是最新一期；markRead 时顺手记「今天看过」）、关注词增删。
    // 入参由 service 校验：日子只认 YYYY-MM-DD，关注词只认字符串数组，不合格就拒绝、原值不动（复审 P1-1）。
    frontpage: request => service.frontpage(request?.day ?? '', { markRead: request?.markRead === true }),
    'set-watch-words': request => ({ ok: true, watchWords: service.setWatchWords(request?.words) }),
    'mark-read': () => ({ ok: true, readDays: service.markRead() }),
    'open-session': async () => ({ ok: true, sessionId: await service.ensureSession() }),
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('company-forum:' + name, async (_event, request = {}) => {
      try { return await handler(request); } catch (error) { return { ok: false, error: error.message }; }
    });
  }
  return service;
}

module.exports = { registerCompanyForumIpc };
