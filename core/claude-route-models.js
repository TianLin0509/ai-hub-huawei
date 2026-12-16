'use strict';
// 结构化 Claude 会话「本线路」的模型目录（只给自动投递的 /model 核对用，见 claude-native-session modelChoiceAllowed）。
// 与界面会话内换模型的口径一致（main/ipc/session-handlers.js companySwitchModels）：
//   公司模型 / API 网关（companyRoute=proxy）→ 反代模型表；沿用本机 CLI 配置（local）或命名 API 账号 → 本机目录 / 账号模型表；
//   自有接口（companyRoute=api）→ 它的模型表。
// 返回 null：不是公司版线路（订阅），由引擎 initialize 报的模型表核对。
// 返回数组（可能为空）：公司版线路，读不到目录时为空数组——自动投递的 /model 只认目录里有的和 Claude 别名，不再放行（窄审 r2）。
// allGateway：API 网关 / 命名 API 源取这个源放行的全部模型（反代按 allModels 放行），不只是启动中心勾选展示的几个。
// 核对回答里的模型决定下次启动模型时用（G1 复审：终端 /model 切到已放行但没勾选的模型，不能判成对不回、重启回弹）。
function routeModelIds(kind, session = {}, { allGateway = false } = {}) {
  const base = String(kind || session.kind || '').replace(/-resume$/, '');
  if (base !== 'claude') return null;
  const route = session.companyRoute;
  const company = route === 'proxy' || route === 'local' || route === 'api' || !!session.cliApiProfileId;
  if (!company) return null;
  try {
    const dataDir = () => require('./data-dir').getHubDataDir();
    let ids = [];
    if (route === 'proxy') {
      const proxy = require('./company-model-proxy');
      ids = session.companyUpstream === 'gateway' ? (allGateway ? proxy.gatewayModelIds : proxy.gatewayShownIds)(dataDir(), session.companyGatewayId) : proxy.MODEL_IDS;
    } else if (session.cliApiProfileId) {
      const profiles = require('./cli-api-profiles');
      const profile = profiles.readConnection(base, session, dataDir());
      let current = null;
      try { current = profiles.profiles(require('./hub-config').readConfigJsonForUpdate(), base).find(p => p.id === profile.id); } catch { current = null; }
      ids = [profile.model, ...(current && current.baseURL === profile.baseURL && Array.isArray(current.modelList) ? current.modelList : [])];
    } else if (route === 'local') {
      const result = require('./local-cli-models').readLocalCliModels(base, { configDir: session.claudeConfigDir || session.claudeRuntimeHome });
      ids = (result?.models || []).map(m => m?.id);
    } else if (route === 'api') {
      const own = require('./company-api-config').ownSource(require('./hub-config').readConfigJsonForUpdate(), base);
      ids = [own.model, ...(own.models || [])];
    }
    return [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean).map(String))];
  } catch { return []; }
}
module.exports = { routeModelIds };
