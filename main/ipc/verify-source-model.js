'use strict';

const proxy = require('../../core/company-model-proxy');
const { verifySingleChat } = require('../../core/own-api-chat-probe');
const { readCache } = require('../../core/company-proxy/model-catalog.cjs');

// 仅向当前 Hub 自己的本机反代发固定短句。界面不能指定地址、请求内容或账号凭据。
async function verifySourceModel(request, service, shared) {
  const { kind, model, gatewayId, source } = request || {};
  const failed = code => ({ ok: false, code });
  if (!['claude', 'deepseek-acp', 'codex'].includes(kind) || typeof model !== 'string' || !model.trim()) return failed('invalid');
  const personal = source === 'company';
  if (personal && gatewayId !== undefined) return failed('invalid');
  if (!personal && (source !== 'gateway' || typeof gatewayId !== 'string' || !/^[a-z0-9_]{1,24}$/.test(gatewayId))) return failed('invalid');
  try {
    if (!service || (personal && shared())) return failed('not_ready');
    const status = personal ? await service.ensureReady({ timeoutMs: 30000 }) : await service.ensureRunning();
    const endpoint = service.endpoint;
    if (!endpoint?.port || !endpoint.key || endpoint.origin || !service.child || endpoint.pid !== service.child.pid) return failed('not_ready');
    if (personal) {
      if (shared() || status?.state !== 'running') return failed('not_ready');
      const entry = readCache(service.dataDir)?.accounts?.personal;
      if (!entry?.models?.some(m => m.id === model)) return failed('changed');
    } else {
      const s = require('../../core/api-sources').get(service.dataDir, gatewayId);
      if (!s?.keySet || s.enabled === false || ((s.anthropicOnly || s.protocol === 'anthropic') && kind !== 'claude')
          || !Array.isArray(s.enabledModels) || !s.enabledModels.includes(model)) return failed('changed');
      const live = await service.request('/admin/status');
      if (service.endpoint !== endpoint || !live?.gateway?.sources?.[gatewayId]?.models?.includes(model)) return failed('changed');
    }
    const apiKey = proxy.sessionKey(endpoint, 'verify-' + require('node:crypto').randomUUID(), personal ? 'personal' : '',
      { gateway: !personal, gatewayId });
    const baseURL = 'http://127.0.0.1:' + endpoint.port + (kind === 'claude' ? '' : '/v1');
    return await verifySingleChat({ kind, baseURL, apiKey, model, timeoutMs: 60000 });
  } catch { return failed('failed'); }
}
module.exports = { verifySourceModel };
