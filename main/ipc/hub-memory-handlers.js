"use strict";
function registerHubMemoryIpc(ipcMain, service) {
  const handle = (name, fn) =>
    ipcMain.handle("memory:" + name, async (_event, request = {}) => {
      try {
        return { ok: true, data: await fn(request) };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    });
  // 造梦（dream-state/candidates/start/finalize/abandon）已于 2026-12-05 下线，旧数据保留在原位。
  handle("snapshot", (r) => service.snapshot(r.sessionId));
  handle("context", (r) => service.context(r.sessionId, r.refresh === true));
  handle("library", (r) => service.catalog(r.refresh === true));
  handle("scan", (r) => service.scan(r));
  handle("transcript", (r) => service.transcript(r.sessionId));
}
module.exports = { registerHubMemoryIpc };
