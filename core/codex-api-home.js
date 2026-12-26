'use strict';
// Codex「自有接口 / 自有 API 账号」的 CODEX_HOME：写 config.toml（模型、供应商、接口地址）和 auth.json（Key）。
// 启动中心会话（core/session-manager.js ensureCodexApiProfile）和后台功能单次任务（core/harness-route.js）共用这一份写法。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tomlString = value => JSON.stringify(String(value || ''));
// 自有接口的模型 Codex 不认识：给一份模型目录（同目录 api-model-catalog.json），卡片里 model/list 能列出全部模型、
// 每个都带 low / medium / high / xhigh / max 思考档（默认 low，最快出字），切模型和调思考档不会被判成「不支持」。
// 自有接口常见多模态模型：允许贴图；读不到上下文上限的未知模型按 256000 算，免得过早压缩历史。
const REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const UNKNOWN_CONTEXT_WINDOW = 256000;
function apiModelCatalog(ids, contextWindowOverride) {
  const window = require('./agent-context-windows').valid(contextWindowOverride) ? contextWindowOverride : UNKNOWN_CONTEXT_WINDOW;
  const base = require('./company-model-proxy').codexCatalog(ids, 'Own API model', [], { cap: Infinity });
  return { models: base.models.map(m => ({ ...m, default_reasoning_level: 'low', input_modalities: ['text', 'image'],
    context_window: window, max_context_window: window,
    supported_reasoning_levels: REASONING_LEVELS.map(effort => ({ effort, description: effort })) })) };
}
function writeCodexApiHome(codexHome, { provider = 'openai-api', baseUrl, model = '', apiKey = '', wireApi = 'responses', projectDir, requiresAuth = true, reasoningEffort = 'low', modelList = null, contextWindowOverride }) {
  if (!baseUrl) throw new Error('Codex 自有 API 请填写接口地址');
  const projectKey = path.resolve(projectDir || os.homedir());
  const chat = require('./company-api-config').wireApi(wireApi || 'responses') === 'chat';
  const upstreamUrl = chat ? require('./codex-chat-bridge').baseUrlFor(baseUrl) : baseUrl;
  // 自有接口（非 OpenAI 官方）没有托管联网搜索：关掉，免得 Codex 带上 web_search 工具被上游拒收（2026-12-07）。
  const officialOpenAI = /^https:\/\/api\.openai\.com(?:\/|$)/i.test(String(baseUrl));
  fs.mkdirSync(codexHome, { recursive: true });
  const ids = [...new Set([model, ...(Array.isArray(modelList) ? modelList : [])].map(id => String(id || '').trim()).filter(Boolean))];
  const catalogPath = Array.isArray(modelList) && ids.length ? path.join(codexHome, 'api-model-catalog.json') : null;
  if (catalogPath) fs.writeFileSync(catalogPath, JSON.stringify(apiModelCatalog(ids, contextWindowOverride), null, 2), 'utf8');
  // 只接管 Hub 生成的顶层键，Codex 写下的 [hooks.state.*]、[tui] 等保留（同 DeepSeek profile）。
  require('./codex-managed-config').writeHubManagedCodexConfig(path.join(codexHome, 'config.toml'), [
    'disable_response_storage = true',
    ...(model ? [`model = ${tomlString(model)}`] : []),
    `model_provider = ${tomlString(provider)}`,
    ...(catalogPath ? [`model_catalog_json = ${tomlString(catalogPath.replace(/\\/g, '/'))}`] : []),
    `model_reasoning_effort = ${tomlString(reasoningEffort)}`,
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    ...(officialOpenAI ? [] : ['web_search = "disabled"']),
    'check_for_update_on_startup = false',
    '',
    '[notice]',
    'hide_rate_limit_model_nudge = true',
    'hide_full_access_warning = true',
    '',
    '[windows]',
    'sandbox = "unelevated"',
    '',
    `[model_providers.${provider}]`,
    `base_url = ${tomlString(upstreamUrl)}`,
    `name = ${tomlString(provider)}`,
    `requires_openai_auth = ${requiresAuth ? 'true' : 'false'}`,
    'wire_api = "responses"',
    // 不走 WebSocket、空闲 10 分钟才算断流：自有模型长思考时中间可能好几分钟没有数据。
    'supports_websockets = false',
    'stream_idle_timeout_ms = 600000',
    '',
    `[projects.${tomlString(projectKey)}]`,
    'trust_level = "trusted"',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: apiKey || '' }), 'utf8');
  return codexHome;
}
module.exports = { writeCodexApiHome, apiModelCatalog, REASONING_LEVELS };
