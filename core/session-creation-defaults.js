'use strict';
// Shared with the ordinary new-session UI. Assistant-created work must not
// acquire a second, drifting table of model/effort/tool/speed defaults.
const DEFAULT_EFFORT = 'max';
// DeepSeek on Claude Code 沿用 Claude Code 的 --effort，默认 high（2026-10-11）。
const DEFAULT_EFFORT_BY_KIND = { claude: 'high', codex: 'high', codeagent: 'high', 'deepseek-claude': 'high' };
// Code Agent 默认沿用使用者自己配好的 MCP（公司代码检索等），所以是 full。
const DEFAULT_MCP_BY_KIND = { claude: 'none', codex: 'none', deepseek: 'none', 'deepseek-claude': 'none', codeagent: 'full' };
const DEFAULT_CODEX_SPEED_BY_KIND = { codex: 'standard', deepseek: 'inherit' };
// 公司版走自有 API / 反代的 Claude、Codex 默认 low（2026-12-07）：自有模型高档思考常常几十秒才出第一个字；用户选了别的档照选的走。
const COMPANY_API_DEFAULT_EFFORT = 'low';
const COMPANY_API_EFFORT_KINDS = new Set(['claude', 'codex']);
function defaultEffortFor(kind, { companyApi = false } = {}) {
  if (companyApi && COMPANY_API_EFFORT_KINDS.has(kind)) return COMPANY_API_DEFAULT_EFFORT;
  return DEFAULT_EFFORT_BY_KIND[kind] || DEFAULT_EFFORT;
}
function creationDefaults(kind, config = {}) {
  const model = require('./default-model-preference').resolveDefaultModel(kind, config);
  const opts = { model, effort: defaultEffortFor(kind, { companyApi: !!config.companyCli }), mcpProfile: DEFAULT_MCP_BY_KIND[kind] || 'none' };
  if (DEFAULT_CODEX_SPEED_BY_KIND[kind]) opts.codexSpeedTier = DEFAULT_CODEX_SPEED_BY_KIND[kind];
  const saved = require('./launch-defaults').readLaunchDefaults(config)[kind] || {};
  Object.assign(opts, saved);
  if (kind === 'codex') {
    const contextMax = require('./codex-context-window').defaultCodexContextWindow(model);
    if (typeof contextMax === 'number') opts.contextMax = contextMax;
    if (config.codexSubscriptionProfile) opts.codexProfile = config.codexSubscriptionProfile;
  }
  return opts;
}
module.exports = { DEFAULT_EFFORT, DEFAULT_EFFORT_BY_KIND, COMPANY_API_DEFAULT_EFFORT, DEFAULT_MCP_BY_KIND, DEFAULT_CODEX_SPEED_BY_KIND, defaultEffortFor, creationDefaults };
