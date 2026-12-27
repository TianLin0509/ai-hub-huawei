'use strict';
function registerLanPoolIpc(ipcMain, { service, readConfig, saveConfig, clearConfig, changed, proxyService }) {
  const pool = require('../../core/lan-pool');
  const api = require('../../core/company-api-config');
  service.onCatalogChanged = () => {
    require('../../core/hub-config').clearConfigCache();
    clearConfig();
    changed();
  };
  const handle = (name, fn) => ipcMain.handle('lan-pool:' + name, async (_event, payload = {}) => {
    try { return await fn(payload); } catch (error) { return { ok: false, error: error.message }; }
  });
  handle('settings', () => service.settings());
  handle('snapshot', async payload => await service.snapshot({ force: payload.refresh === true }) || { ok: true, shared: false });
  handle('host', payload => service.configureHost(payload));
  handle('add-member', payload => service.add(payload));
  handle('revoke-member', payload => service.revoke(payload.id));
  handle('connect', async payload => {
    const raw = readConfig();
    // Validate connectivity before changing any CLI route; the restore point is saved in the same write as the connection.
    await service.connect(payload, {
      previous: { claude: raw.providers?.claude || null, codex: raw.providers?.codex || null, dsh: raw.acp?.companyApi || null },
      saveRoutes(ids) {
        let next = raw;
        for (const kind of api.KINDS) {
          const preferred = api.connection(raw, kind).model;
          const model = ids.includes(preferred) ? preferred : require('../../core/company-model-proxy').companyDefaultModel(service.dataDir);
          next = api.withSettings(next, { kind, backend: 'proxy', model });
        }
        saveConfig(next);
      },
    });
    clearConfig(); changed(); void proxyService.syncWithConfig();
    return service.settings();
  });
  handle('dashboard', () => service.dashboard());
  handle('refresh', async () => { await service.snapshot({ force: true }); return service.settings(); });
  handle('disconnect', async () => {
    const current = pool.read(service.dataDir), previous = pool.openPrevious(current.client?.previous);
    const raw = readConfig(); const next = { ...raw, providers: { ...raw.providers }, acp: { ...raw.acp } };
    if (previous) {
      for (const kind of ['claude', 'codex']) if (next.providers[kind]?.backend === 'proxy') {
        if (previous[kind]) next.providers[kind] = previous[kind]; else delete next.providers[kind];
      }
      if (next.acp.companyApi?.backend === 'proxy') {
        if (previous.dsh) next.acp.companyApi = previous.dsh; else delete next.acp.companyApi;
      }
    }
    saveConfig(next); await service.disconnect(); clearConfig(); changed(); void proxyService.syncWithConfig();
    return service.settings();
  });
}
module.exports = { registerLanPoolIpc };
