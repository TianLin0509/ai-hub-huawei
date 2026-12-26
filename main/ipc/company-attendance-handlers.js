'use strict';
// 公司版「考勤」页的主进程入口（2026-11-07）：页面只经这些 IPC 读状态、手动刷新、改设置；
// 「免密登录」按钮（2026-12-02）：用无头 Edge 免密读一次，不弹 Hub 登录窗口。
function registerCompanyAttendanceIpc(ipcMain, getService, { dataDir = '', sendToRenderer = () => {} } = {}) {
  const svc = () => { const s = getService(); if (!s) throw new Error('考勤功能没有开启'); return s; };
  // 日历背景：第一次用到才建；下载只走公司内源（隔离测试可注入本机源）。
  let bgStore = null;
  const bg = () => bgStore || (bgStore = require('../../core/attendance-backgrounds').createBackgroundStore({ dataDir,
    sources: process.env.CLAUDE_HUB_E2E_WINDOW_MODE && process.env.AI_HUB_ATTENDANCE_BG_SOURCES ? JSON.parse(process.env.AI_HUB_ATTENDANCE_BG_SOURCES) : [],
    fetchImpl: (...args) => require('electron').net.fetch(...args), emit: p => sendToRenderer('company-attendance:bg-progress', p) }));
  const handlers = {
    'bg-list': () => bg().list(),
    'bg-get': (request) => bg().get(String(request?.id || '')),
    'bg-cancel': () => bg().cancel(),
    status: () => svc().status(),
    sync: async () => {
      const s = svc();
      const startedAt = typeof s.now === 'function' ? s.now().getTime() : Date.now();
      const entry = await s.sync({ reason: 'manual' });
      // OD 考勤页或 Hub 窗口兜底路径读考勤不顺路查门禁：若门禁开着、本次未顺路尝试且 HR 未被登录/网络阻断，交给 hicampusSync 按真实缺口规划补读（#3168）。
      const blocked = entry && !entry.ok && (entry.needsLogin || entry.dnsFail || entry.netFail);
      const hc = !blocked ? s.status()?.hicampus : null;
      const lastAt = Date.parse(hc?.lastResult?.at || '') || 0;
      const triedInThisSync = lastAt >= startedAt;
      if (hc?.on && !triedInThisSync) await s.hicampusSync?.({ reason: 'manual' })?.catch(() => {});
      return s.status();
    },
    // 打开考勤页：今天还没成功、且允许每天自动取时，开始取一次（不等结果）。
    // 今天 HR 已读过时，顺带看园区门禁估算要不要补（缺历史月份、今天还没首卡才真去取；见 service.hicampusSync）。
    'ensure-today': () => { const s = svc(); if (s.shouldRun({ allowNight: true })) void s.sync({ reason: 'open' }).catch(() => {}); else if (!s.settings().domain) void s.ensureDomain().then(d => { if (d && s.shouldRun({ allowNight: true })) return s.sync({ reason: 'open' }); }).catch(() => {}); else void s.hicampusSync?.({ reason: 'open' })?.catch(() => {}); return s.status(); },
    login: () => svc().login(),
    'set-settings': (request) => ({ ok: true, settings: svc().setSettings(request || {}) }),
    // 导出 CSV 的目录（终审建议 5）：系统「下载」文件夹，用户改过下载位置也跟着走；隔离测试由环境变量指定。
    'export-dir': () => {
      const env = process.env;
      if (env.CLAUDE_HUB_E2E_WINDOW_MODE && env.AI_HUB_ATTENDANCE_EXPORT_DIR) return { ok: true, dir: env.AI_HUB_ATTENDANCE_EXPORT_DIR };
      const { app } = require('electron');
      for (const name of ['downloads', 'documents', 'home']) { try { const dir = app.getPath(name); if (dir) return { ok: true, dir }; } catch { /* 换下一个 */ } }
      return { ok: true, dir: require('node:os').homedir() };
    },
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle('company-attendance:' + name, async (_event, request = {}) => {
      try { return await handler(request); } catch (error) { return { ok: false, error: error.message }; }
    });
  }
}

module.exports = { registerCompanyAttendanceIpc };
