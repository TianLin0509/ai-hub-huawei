'use strict';

// 把本机公司模型反代（CodeAgent 账号权限）无损同步给 HUB-H 外部的原生 Claude Code、Codex、DSH 命令行使用。
// - 开启时：反代随 HUB-H 常驻；向 ~/.claude/settings.json（受管 env 键）、~/.codex/config.toml（仅受管根键与
//   [model_providers.hub-company-proxy] 表，绝不触碰 ~/.codex/auth.json）、~/.dsh/settings.yaml（仅当为 JSON 对象时写入受管 provider）
//   同步指向 127.0.0.1:<port> 的配置，并在 <Hub数据目录>/company-model-proxy/external-cli/ 生成免代理启动脚本；
//   首次开启前的受管字段原值保存在 external-cli-backup.json（重复同步端口或模型不会覆盖初始备份）。
// - 关闭时：先在内存里校验全部目标文件可安全解析，再按受管字段粒度还原（开启期间用户新增的 MCP、hooks、项目信任、
//   Codex 登录态与令牌刷新、DSH 其他配置全部保留）；任何文件解析失败均抛错并保留备份，绝不静默丢备份。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanTomlStatements } = require('./toml-statements');

const STATE_FILE = 'external-cli.json';
const BACKUP_FILE = 'external-cli-backup.json';
const WRAPPER_DIR = 'external-cli';
const WRAPPER_FILES = Object.freeze(['hubh-dsh-patch.yaml', 'hubh-env.ps1', 'hubh-claude.cmd', 'hubh-codex.cmd', 'hubh-dsh.cmd']);
const CODEX_CATALOG_FILE = 'hubh-company-model-catalog.json';

const CLAUDE_MANAGED_ENV_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'API_TIMEOUT_MS',
  'NO_PROXY',
  'no_proxy',
]);

const CODEX_MANAGED_ROOT_KEYS = Object.freeze([
  'disable_response_storage',
  'model',
  'model_provider',
  'model_catalog_json',
  'model_reasoning_effort',
  'web_search',
]);

function proxyModel() { return require('./company-model-proxy'); }
function proxyRoot(dataDir) { return proxyModel().proxyDir(dataDir); }
function statePath(dataDir) { return path.join(proxyRoot(dataDir), STATE_FILE); }
function backupPath(dataDir) { return path.join(proxyRoot(dataDir), BACKUP_FILE); }
function wrapperDir(dataDir) { return path.join(proxyRoot(dataDir), WRAPPER_DIR); }

function resolveUserHome(env = process.env, explicitHome = '') {
  const raw = String(explicitHome || env.CLAUDE_HUB_HOME_DIR || env.USERPROFILE || env.HOME || os.homedir() || '').trim();
  return raw ? path.resolve(raw) : os.homedir();
}

function writeAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    if (Buffer.isBuffer(content)) fs.writeFileSync(tmp, content, { mode });
    else fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function sha256FileIfPresent(file) {
  try {
    const buf = fs.readFileSync(file);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return '';
  }
}

function readRawBase64IfPresent(file) {
  try {
    return fs.readFileSync(file).toString('base64');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function normalizeUserModified(raw) {
  return {
    claude: raw?.claude === true,
    codex: raw?.codex === true,
    dsh: raw?.dsh === true,
  };
}

function readState(dataDir, { strict = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(statePath(dataDir), 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { enabled: false, model: '', account: 'auto', appliedPort: 0, appliedAt: 0, dshSynced: true, appliedHashes: {}, userModified: normalizeUserModified(null) };
    }
    if (strict) throw new Error(`外部配置状态文件无法读取（${err?.code || err.message}），为保护原有配置已中止操作`);
    return { enabled: false, model: '', account: 'auto', appliedPort: 0, appliedAt: 0, dshSynced: true, appliedHashes: {}, userModified: normalizeUserModified(null) };
  }
  try {
    const raw = JSON.parse(text);
    return {
      enabled: raw?.enabled === true,
      model: typeof raw?.model === 'string' ? raw.model.trim() : '',
      account: raw?.account === 'personal' ? 'personal' : 'auto',
      appliedPort: Number.isInteger(raw?.appliedPort) ? raw.appliedPort : 0,
      appliedAt: Number(raw?.appliedAt) || 0,
      dshSynced: raw?.dshSynced !== false,
      appliedHashes: raw?.appliedHashes && typeof raw.appliedHashes === 'object' ? { ...raw.appliedHashes } : {},
      userModified: normalizeUserModified(raw?.userModified),
    };
  } catch (err) {
    if (strict) throw new Error(`外部配置状态文件损坏（${err.message}），为保护原有配置已中止操作`);
    return { enabled: false, model: '', account: 'auto', appliedPort: 0, appliedAt: 0, dshSynced: true, appliedHashes: {}, userModified: normalizeUserModified(null) };
  }
}

function writeState(dataDir, next) {
  writeAtomic(statePath(dataDir), JSON.stringify(next, null, 2) + '\n');
  return next;
}

function isEnabled(dataDir) {
  return !!dataDir && readState(dataDir).enabled === true;
}

function readBackup(dataDir) {
  let text;
  try {
    text = fs.readFileSync(backupPath(dataDir), 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new Error(`外部配置备份文件暂时无法读取（${err?.code || err.message}），为保护原有配置已中止操作，请稍后重试`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`外部配置备份文件损坏（${err.message}），为保护原有配置已中止操作`);
  }
  return raw && raw.active === true ? raw : null;
}

/**
 * Merges NO_PROXY / no_proxy from multiple sources (user settings + host env) into a single
 * case-insensitively deduplicated list so Windows case-insensitive env lookup never drops entries.
 */
function mergeNoProxyValues(...sources) {
  const parts = [];
  const seen = new Set();
  for (const src of sources) {
    for (const item of String(src || '').split(',')) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const low = trimmed.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      parts.push(trimmed);
    }
  }
  for (const host of ['127.0.0.1', 'localhost']) {
    if (!seen.has(host)) {
      seen.add(host);
      parts.push(host);
    }
  }
  return parts.join(',');
}

function readJsonStrictIfPresent(file, label) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, data: null, raw: '' };
    throw new Error(`${label} 无法读取：${err.message}`);
  }
  if (!text.trim()) return { exists: true, data: {}, raw: text };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${label} 顶层不是 JSON 对象`);
    }
    return { exists: true, data: parsed, raw: text };
  } catch (err) {
    throw new Error(`${label} 格式有误，为保护你的原有配置未作修改：${err.message}`);
  }
}

function isManagedCodexProviderHeader(stmt, providerId) {
  return stmt.kind === 'table' && stmt.path.length === 2 && stmt.path[0] === 'model_providers' && stmt.path[1] === providerId;
}

function readTomlStrictIfPresent(file, label) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, raw: '', lines: [], statements: [] };
    throw new Error(`${label} 无法读取：${err.message}`);
  }
  if (!raw.trim()) return { exists: true, raw, lines: [], statements: [] };
  try {
    const scanned = scanTomlStatements(raw);
    return { exists: true, raw, lines: raw.split(/\r?\n/), statements: scanned.statements };
  } catch (err) {
    throw new Error(`${label} 格式有误，为保护你的原有配置未作修改：${err.message}`);
  }
}

function extractCodexManagedSlices(toml, providerId) {
  const rootLines = {};
  for (const key of CODEX_MANAGED_ROOT_KEYS) rootLines[key] = null;
  if (!toml.exists || !toml.statements.length) {
    return { existed: toml.exists, rootLines, providerBlock: null };
  }
  const statements = toml.statements;
  const firstTableAt = statements.findIndex(s => s.kind !== 'kv');
  const rootStmts = firstTableAt < 0 ? statements : statements.slice(0, firstTableAt);
  const managedSet = new Set(CODEX_MANAGED_ROOT_KEYS);
  for (const s of rootStmts) {
    if (s.path.length === 1 && managedSet.has(s.path[0])) {
      rootLines[s.path[0]] = toml.lines.slice(s.startLine, s.endLine + 1);
    }
  }
  let providerBlock = null;
  if (firstTableAt >= 0) {
    const headers = statements.filter(s => s.kind !== 'kv');
    for (let i = 0; i < headers.length; i += 1) {
      const h = headers[i];
      if (!isManagedCodexProviderHeader(h, providerId)) continue;
      const next = headers[i + 1];
      const end = next ? next.startLine : toml.lines.length;
      const block = toml.lines.slice(h.startLine, end);
      while (block.length && !block[block.length - 1].trim()) block.pop();
      providerBlock = block;
      break;
    }
  }
  return { existed: toml.exists, rootLines, providerBlock };
}

/**
 * Surgically rewrites only CODEX_MANAGED_ROOT_KEYS and `[model_providers.<providerId>]` in `config.toml`,
 * keeping every other root key, comment, MCP server, project trust, hook, and custom provider intact.
 */
function rewriteCodexToml(toml, providerId, { replacementRootLines, replacementProviderBlock }) {
  const managedSet = new Set(CODEX_MANAGED_ROOT_KEYS);
  const statements = toml.statements;
  const firstTableAt = statements.findIndex(s => s.kind !== 'kv');
  const rootEndLine = firstTableAt < 0 ? toml.lines.length : statements[firstTableAt].startLine;
  const rootStmts = firstTableAt < 0 ? statements : statements.slice(0, firstTableAt);

  // Build root lines: keep unmanaged lines (including comments between unmanaged keys), replace/drop managed root keys.
  const dropRootLines = new Set();
  for (const s of rootStmts) {
    if (s.path.length === 1 && managedSet.has(s.path[0])) {
      for (let ln = s.startLine; ln <= s.endLine; ln += 1) dropRootLines.add(ln);
    }
  }
  const keptRoot = [];
  for (let ln = 0; ln < rootEndLine; ln += 1) {
    if (!dropRootLines.has(ln)) keptRoot.push(toml.lines[ln]);
  }
  while (keptRoot.length && !keptRoot[keptRoot.length - 1].trim()) keptRoot.pop();

  const addedRoot = [];
  for (const key of CODEX_MANAGED_ROOT_KEYS) {
    const lines = replacementRootLines[key];
    if (Array.isArray(lines) && lines.length) addedRoot.push(...lines);
  }

  // Build table blocks: keep all tables except `[model_providers.<providerId>]`, then append replacementProviderBlock if present.
  const keptTables = [];
  if (firstTableAt >= 0) {
    const headers = statements.filter(s => s.kind !== 'kv');
    for (let i = 0; i < headers.length; i += 1) {
      const h = headers[i];
      if (isManagedCodexProviderHeader(h, providerId)) continue;
      const next = headers[i + 1];
      const end = next ? next.startLine : toml.lines.length;
      const block = toml.lines.slice(h.startLine, end);
      while (block.length && !block[block.length - 1].trim()) block.pop();
      if (keptTables.length) keptTables.push('');
      keptTables.push(...block);
    }
  }
  if (Array.isArray(replacementProviderBlock) && replacementProviderBlock.length) {
    if (keptTables.length) keptTables.push('');
    keptTables.push(...replacementProviderBlock);
  }

  const out = [];
  if (addedRoot.length) out.push(...addedRoot);
  if (keptRoot.length) out.push(...keptRoot);
  if (keptTables.length) {
    if (out.length) out.push('');
    out.push(...keptTables);
  }
  return out.length ? out.join('\n') + '\n' : '';
}

function inspectDshBeforeBackup(file, providerId) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (err) {
    if (err?.code === 'ENOENT') {
      return { existed: false, isJson: true, hadLlmPiAi: false, hadProviders: false, prevProvider: null, hadDefaultModel: false, prevDefaultModel: null };
    }
    throw new Error(`DSH settings.yaml 无法读取：${err.message}`);
  }
  const clean = raw.replace(/^\uFEFF/, '');
  if (!clean.trim()) {
    return { existed: true, isJson: true, hadLlmPiAi: false, hadProviders: false, prevProvider: null, hadDefaultModel: false, prevDefaultModel: null };
  }
  try {
    const parsed = JSON.parse(clean);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { existed: true, isJson: false };
    }
    const hadLlmPiAi = Object.prototype.hasOwnProperty.call(parsed, 'llm-pi-ai');
    const llmObj = hadLlmPiAi && parsed['llm-pi-ai'] && typeof parsed['llm-pi-ai'] === 'object' && !Array.isArray(parsed['llm-pi-ai'])
      ? parsed['llm-pi-ai']
      : null;
    const hadProviders = !!(llmObj && Object.prototype.hasOwnProperty.call(llmObj, 'providers'));
    const provObj = hadProviders && llmObj.providers && typeof llmObj.providers === 'object' && !Array.isArray(llmObj.providers)
      ? llmObj.providers
      : null;
    const prevProvider = provObj && Object.prototype.hasOwnProperty.call(provObj, providerId) ? provObj[providerId] : null;
    const hadDefaultModel = Object.prototype.hasOwnProperty.call(parsed, 'agent-default-model');
    const prevDefaultModel = hadDefaultModel ? parsed['agent-default-model'] : null;
    return { existed: true, isJson: true, hadLlmPiAi, hadProviders, prevProvider, hadDefaultModel, prevDefaultModel };
  } catch {
    // Non-JSON hand-written YAML: leave untouched, never overwrite or delete!
    return { existed: true, isJson: false };
  }
}

function captureFreshBackup(dataDir, homeDir) {
  const pm = proxyModel();
  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const claude = readJsonStrictIfPresent(claudeFile, 'Claude Code settings.json');
  const claudeRawBase64 = claude.exists ? readRawBase64IfPresent(claudeFile) : null;
  const claudeEnvHadObject = !!(claude.data && claude.data.env && typeof claude.data.env === 'object' && !Array.isArray(claude.data.env));
  const claudeEnv = {};
  for (const key of CLAUDE_MANAGED_ENV_KEYS) {
    claudeEnv[key] = claudeEnvHadObject && Object.prototype.hasOwnProperty.call(claude.data.env, key)
      ? claude.data.env[key]
      : null;
  }

  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  const codexToml = readTomlStrictIfPresent(codexFile, 'Codex config.toml');
  const codexRawBase64 = codexToml.exists ? readRawBase64IfPresent(codexFile) : null;
  const codexSlices = extractCodexManagedSlices(codexToml, pm.PROVIDER_ID);

  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');
  const dshSlices = inspectDshBeforeBackup(dshFile, pm.PROVIDER_ID);
  const dshRawBase64 = dshSlices.existed && dshSlices.isJson ? readRawBase64IfPresent(dshFile) : null;

  const snap = {
    active: true,
    version: 2,
    capturedAt: Date.now(),
    homeDir,
    claude: { existed: claude.exists, origRawBase64: claudeRawBase64, hadEnvObject: claudeEnvHadObject, env: claudeEnv },
    codex: { ...codexSlices, origRawBase64: codexRawBase64 },
    dsh: { ...dshSlices, origRawBase64: dshRawBase64 },
  };
  writeAtomic(backupPath(dataDir), JSON.stringify(snap, null, 2) + '\n');
  return snap;
}

function readDshForRestore(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, isJson: true, data: null, convertedToYaml: false };
    throw new Error(`DSH settings.yaml 无法读取：${err.message}`);
  }
  const trimmed = text.trim();
  if (!trimmed) return { exists: true, isJson: true, data: {}, convertedToYaml: false };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, isJson: false, data: null, convertedToYaml: true };
    }
    return { exists: true, isJson: true, data: parsed, convertedToYaml: false };
  } catch (err) {
    // If it starts with '{' or '[', it is corrupted JSON -> protect backup!
    // Otherwise (e.g. 'model: ...', '# ...', '---'), DSH or the user rewrote settings.yaml as native YAML -> leave untouched!
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      throw new Error(`DSH settings.yaml 格式有误，为保护你的原有配置未作修改：${err.message}`);
    }
    return { exists: true, isJson: false, data: null, convertedToYaml: true };
  }
}

function applyClaudeExternal(homeDir, { originUrl, token, chosenModel, contextTokens, hostEnv }) {
  const file = path.join(homeDir, '.claude', 'settings.json');
  const current = readJsonStrictIfPresent(file, 'Claude Code settings.json');
  const root = current.data ? { ...current.data } : {};
  const env = root.env && typeof root.env === 'object' && !Array.isArray(root.env) ? { ...root.env } : {};
  const mergedNoProxy = mergeNoProxyValues(env.NO_PROXY, env.no_proxy, hostEnv?.NO_PROXY, hostEnv?.no_proxy);
  delete env.ANTHROPIC_API_KEY;
  Object.assign(env, {
    ANTHROPIC_BASE_URL: originUrl,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_MODEL: chosenModel,
    ANTHROPIC_DEFAULT_OPUS_MODEL: chosenModel,
    ANTHROPIC_DEFAULT_SONNET_MODEL: chosenModel,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: chosenModel,
    ANTHROPIC_SMALL_FAST_MODEL: chosenModel,
    CLAUDE_CODE_SUBAGENT_MODEL: chosenModel,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    API_TIMEOUT_MS: '900000',
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
  });
  if (contextTokens > 0) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextTokens);
  else delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  root.env = env;
  writeAtomic(file, JSON.stringify(root, null, 2) + '\n');
}

function backfillLegacyCodexRootLines(backup, providerId) {
  if (!backup || backup.version !== 2 || !backup.codex || !backup.codex.rootLines) return false;
  const missing = CODEX_MANAGED_ROOT_KEYS.filter(k => !Object.prototype.hasOwnProperty.call(backup.codex.rootLines, k));
  if (!missing.length) return false;
  if (!backup.codex.existed) {
    for (const k of missing) backup.codex.rootLines[k] = null;
    return true;
  }
  if (typeof backup.codex.origRawBase64 !== 'string') {
    throw new Error('旧版外部配置备份缺少原始快照，无法安全迁移新增受管字段，已保留原配置');
  }
  const raw = Buffer.from(backup.codex.origRawBase64, 'base64').toString('utf8').replace(/^\uFEFF/, '');
  const parsed = raw.trim()
    ? { exists: true, raw, lines: raw.split(/\r?\n/), statements: scanTomlStatements(raw).statements }
    : { exists: true, raw, lines: [], statements: [] };
  const slices = extractCodexManagedSlices(parsed, providerId);
  for (const k of missing) backup.codex.rootLines[k] = slices.rootLines[k] ?? null;
  return true;
}

function applyCodexExternal(homeDir, { dataDir, originUrl, token, chosenModel, contextWindowOverride, preserveEffort = false }) {
  const pm = proxyModel();
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexFile = path.join(codexDir, 'config.toml');
  const currentToml = readTomlStrictIfPresent(codexFile, 'Codex config.toml');
  const currentSlices = preserveEffort ? extractCodexManagedSlices(currentToml, pm.PROVIDER_ID) : null;

  const catalogFile = path.join(codexDir, CODEX_CATALOG_FILE);
  const catalog = pm.codexCatalog(pm.companyModelIds(dataDir), 'Company model via AI HUB-H local proxy', pm.companyModels(dataDir), { cap: Infinity, contextWindowOverride, companyDirect: true });
  writeAtomic(catalogFile, JSON.stringify(catalog, null, 2) + '\n');

  const tomlString = v => JSON.stringify(String(v || ''));
  const existingEffortLines = currentSlices?.rootLines?.model_reasoning_effort;
  const replacementRootLines = {
    disable_response_storage: ['disable_response_storage = true'],
    model: [`model = ${tomlString(chosenModel)}`],
    model_provider: [`model_provider = ${tomlString(pm.PROVIDER_ID)}`],
    model_catalog_json: [`model_catalog_json = ${tomlString(catalogFile.replace(/\\/g, '/'))}`],
    model_reasoning_effort: Array.isArray(existingEffortLines) && existingEffortLines.length ? existingEffortLines : ['model_reasoning_effort = "low"'],
    web_search: ['web_search = "disabled"'],
  };
  // Never touch ~/.codex/auth.json: use provider-scoped experimental_bearer_token + requires_openai_auth = false
  // so ChatGPT OAuth sessions and Hub's subscription account runtime continue working cleanly.
  const replacementProviderBlock = [
    `[model_providers.${pm.PROVIDER_ID}]`,
    `name = ${tomlString(pm.LABEL)}`,
    `base_url = ${tomlString(originUrl + '/v1')}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    `experimental_bearer_token = ${tomlString(token)}`,
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 2',
    'stream_idle_timeout_ms = 600000',
  ];
  const nextToml = rewriteCodexToml(currentToml, pm.PROVIDER_ID, { replacementRootLines, replacementProviderBlock });
  writeAtomic(codexFile, nextToml);
}

function buildDshProviderPayload(dataDir, originUrl, token, chosenModel, contextWindowOverride) {
  const pm = proxyModel();
  const baseURL = originUrl + '/v1';
  const ids = pm.companyModelIds(dataDir);
  const known = pm.companyModels(dataDir);
  const model = pm.launchModel(chosenModel, { dataDir });
  const providerConfig = {
    api: 'openai-completions',
    baseURL,
    apiKeyEnv: pm.KEY_ENV,
    apiKey: token,
    retryPolicy: { mode: 'normal', maxRetries: 2 },
    reasoning: 'low',
    models: ids.map(id => ({
      id,
      input: ['text', 'image'],
      contextWindow: contextWindowOverride || pm.dshContextOf(known, id),
      maxTokens: 32768,
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
      compat: { supportsDeveloperRole: false, thinkingFormat: 'deepseek', supportsStore: false, maxTokensField: 'max_tokens' },
    })),
  };
  return { providerId: pm.PROVIDER_ID, model, providerConfig };
}

function applyDshExternal(homeDir, backup, { dataDir, originUrl, token, chosenModel, contextWindowOverride }) {
  if (backup?.dsh?.existed && !backup.dsh.isJson) return false;
  const { providerId, model, providerConfig } = buildDshProviderPayload(dataDir, originUrl, token, chosenModel, contextWindowOverride);
  const dshFile = path.join(homeDir, '.dsh', 'settings.yaml');
  let obj = {};
  if (fs.existsSync(dshFile)) {
    const raw = fs.readFileSync(dshFile, 'utf8').replace(/^\uFEFF/, '');
    if (raw.trim()) {
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return false; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      obj = { ...parsed };
    }
  }
  const providers = obj['llm-pi-ai']?.providers && typeof obj['llm-pi-ai'].providers === 'object' && !Array.isArray(obj['llm-pi-ai'].providers)
    ? { ...obj['llm-pi-ai'].providers }
    : {};
  providers[providerId] = providerConfig;
  obj['llm-pi-ai'] = { ...(obj['llm-pi-ai'] && typeof obj['llm-pi-ai'] === 'object' ? obj['llm-pi-ai'] : {}), providers };
  obj['agent-default-model'] = { provider: providerId, model };
  writeAtomic(dshFile, JSON.stringify(obj, null, 2) + '\n');
  return true;
}

function writeWrappers(dataDir, { originUrl, claudeToken, codexToken, dshToken, chosenModel, windows }) {
  const dir = wrapperDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const pm = proxyModel();
  const dshPayload = buildDshProviderPayload(dataDir, originUrl, dshToken, chosenModel, windows.dsh);
  const dshPatches = [
    { id: 'llm-pi-ai', config: { providers: { [dshPayload.providerId]: dshPayload.providerConfig } } },
    { id: 'agent-default-model', config: { provider: dshPayload.providerId, model: dshPayload.model } },
  ];
  writeAtomic(path.join(dir, 'hubh-dsh-patch.yaml'), JSON.stringify(dshPatches, null, 2) + '\n');
  writeAtomic(path.join(dir, 'hubh-env.ps1'), [
    '$__hubNoProxy = @($env:NO_PROXY, $env:no_proxy, "127.0.0.1", "localhost") -join ","',
    '$__hubSeen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)',
    '$__hubMerged = ($__hubNoProxy -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $__hubSeen.Add($_) }) -join ","',
    '$env:NO_PROXY = $__hubMerged',
    '$env:no_proxy = $__hubMerged',
    `$env:ANTHROPIC_BASE_URL = ${JSON.stringify(originUrl)}`,
    `$env:ANTHROPIC_AUTH_TOKEN = ${JSON.stringify(claudeToken)}`,
    `$env:ANTHROPIC_MODEL = ${JSON.stringify(chosenModel)}`,
    ...(windows.claude ? [`$env:CLAUDE_CODE_MAX_CONTEXT_TOKENS = "${windows.claude}"`] : []),
    `$env:OPENAI_BASE_URL = ${JSON.stringify(originUrl + '/v1')}`,
    `$env:OPENAI_API_KEY = ${JSON.stringify(codexToken)}`,
    `$env:${pm.KEY_ENV} = ${JSON.stringify(dshToken)}`,
    '',
  ].join('\r\n'));
  const cmdHeader = [
    '@echo off',
    'setlocal',
    'if defined NO_PROXY (set "NO_PROXY=%NO_PROXY%,127.0.0.1,localhost") else if defined no_proxy (set "NO_PROXY=%no_proxy%,127.0.0.1,localhost") else (set "NO_PROXY=127.0.0.1,localhost")',
    'set "no_proxy=%NO_PROXY%"',
    '',
  ].join('\r\n');
  writeAtomic(path.join(dir, 'hubh-claude.cmd'), cmdHeader
    + (windows.claude ? `set "CLAUDE_CODE_MAX_CONTEXT_TOKENS=${windows.claude}"\r\n` : '')
    + `set "ANTHROPIC_BASE_URL=${originUrl}"\r\nset "ANTHROPIC_AUTH_TOKEN=${claudeToken}"\r\nset "ANTHROPIC_MODEL=${chosenModel}"\r\nclaude %*\r\n`, 0o700);
  writeAtomic(path.join(dir, 'hubh-codex.cmd'), cmdHeader
    + `set "OPENAI_API_KEY=${codexToken}"\r\nset "${pm.KEY_ENV}=${codexToken}"\r\ncodex${windows.codex ? ' -c model_context_window=' + windows.codex : ''} %*\r\n`, 0o700);
  writeAtomic(path.join(dir, 'hubh-dsh.cmd'), cmdHeader
    + `set "${pm.KEY_ENV}=${dshToken}"\r\ndsh --patch "%~dp0hubh-dsh-patch.yaml" %*\r\n`, 0o700);
  return dir;
}

function isByteUnchangedOrRestored(file, appliedHash, origRawBase64, isModified) {
  if (isModified) return false;
  const cur = sha256FileIfPresent(file);
  if (!cur) return false;
  if (appliedHash && cur === appliedHash) return true;
  if (typeof origRawBase64 === 'string') {
    const origHash = crypto.createHash('sha256').update(Buffer.from(origRawBase64, 'base64')).digest('hex');
    if (cur === origHash) return true;
  }
  return false;
}

/**
 * Plans and validates all restore operations in memory BEFORE modifying any file or deleting backup.
 * - If a file's SHA-256 still matches `appliedHashes` (or already matches `origRawBase64` on an idempotent retry),
 *   restores the exact original raw bytes (`Buffer.compare === 0` byte-for-byte identity, preserving CRLF/indent/comments).
 * - If the user added new MCP servers / hooks / settings while sync was active, falls back to surgical
 *   field/statement-level restore so user additions are preserved.
 * - Throws if any target file has invalid syntax so backup is preserved (H1).
 */
function planRestoreOperations(backup, resolvedHome, appliedHashes = {}, userModified = {}) {
  const pm = proxyModel();
  const ops = [];
  let dshSkippedYaml = false;

  // 1. Plan Claude Code settings.json restore
  const claudeFile = path.join(resolvedHome, '.claude', 'settings.json');
  const claudeCurrent = readJsonStrictIfPresent(claudeFile, 'Claude Code settings.json');
  if (claudeCurrent.exists) {
    const unchangedSinceApply = isByteUnchangedOrRestored(claudeFile, appliedHashes?.claude, backup.claude?.origRawBase64, userModified?.claude);
    if (unchangedSinceApply && backup.claude) {
      if (backup.claude.existed && typeof backup.claude.origRawBase64 === 'string') {
        ops.push({ type: 'write', file: claudeFile, content: Buffer.from(backup.claude.origRawBase64, 'base64') });
      } else if (!backup.claude.existed) {
        ops.push({ type: 'unlink', file: claudeFile });
      }
    } else {
      const parsed = { ...claudeCurrent.data };
      const envObj = parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env) ? { ...parsed.env } : {};
      for (const key of CLAUDE_MANAGED_ENV_KEYS) {
        const prev = backup.claude?.env ? backup.claude.env[key] : null;
        if (prev === null || prev === undefined) delete envObj[key];
        else envObj[key] = prev;
      }
      if (Object.keys(envObj).length === 0 && !backup.claude?.hadEnvObject) delete parsed.env;
      else parsed.env = envObj;
      if (!backup.claude?.existed && Object.keys(parsed).length === 0) {
        ops.push({ type: 'unlink', file: claudeFile });
      } else {
        ops.push({ type: 'write', file: claudeFile, content: JSON.stringify(parsed, null, 2) + '\n' });
      }
    }
  }

  // 2. Plan Codex config.toml restore (never touches auth.json!)
  const codexDir = path.join(resolvedHome, '.codex');
  const codexConfigFile = path.join(codexDir, 'config.toml');
  if (backup.version === 2 && backup.codex && backup.codex.rootLines) {
    backfillLegacyCodexRootLines(backup, pm.PROVIDER_ID);
    const currentToml = readTomlStrictIfPresent(codexConfigFile, 'Codex config.toml');
    if (currentToml.exists) {
      const unchangedSinceApply = isByteUnchangedOrRestored(codexConfigFile, appliedHashes?.codex, backup.codex?.origRawBase64, userModified?.codex);
      if (unchangedSinceApply) {
        if (backup.codex.existed && typeof backup.codex.origRawBase64 === 'string') {
          ops.push({ type: 'write', file: codexConfigFile, content: Buffer.from(backup.codex.origRawBase64, 'base64') });
        } else if (!backup.codex.existed) {
          ops.push({ type: 'unlink', file: codexConfigFile });
        }
      } else {
        const restoredToml = rewriteCodexToml(currentToml, pm.PROVIDER_ID, {
          replacementRootLines: backup.codex.rootLines,
          replacementProviderBlock: backup.codex.providerBlock || null,
        });
        if (!backup.codex.existed && !restoredToml.trim()) {
          ops.push({ type: 'unlink', file: codexConfigFile });
        } else {
          ops.push({ type: 'write', file: codexConfigFile, content: restoredToml });
        }
      }
    }
  } else if (backup.codex) {
    if (backup.codex.configExisted) ops.push({ type: 'write', file: codexConfigFile, content: backup.codex.configText });
    else ops.push({ type: 'unlink', file: codexConfigFile });
  }
  ops.push({ type: 'unlink', file: path.join(codexDir, CODEX_CATALOG_FILE) });

  // 3. Plan DSH settings.yaml restore
  const dshFile = path.join(resolvedHome, '.dsh', 'settings.yaml');
  if (backup.dsh?.isJson) {
    const dshCurrent = readDshForRestore(dshFile);
    if (dshCurrent.convertedToYaml) {
      dshSkippedYaml = true;
    } else if (dshCurrent.exists) {
      const unchangedSinceApply = isByteUnchangedOrRestored(dshFile, appliedHashes?.dsh, backup.dsh?.origRawBase64, userModified?.dsh);
      if (unchangedSinceApply && backup.version === 2) {
        if (backup.dsh.existed && typeof backup.dsh.origRawBase64 === 'string') {
          ops.push({ type: 'write', file: dshFile, content: Buffer.from(backup.dsh.origRawBase64, 'base64') });
        } else if (!backup.dsh.existed) {
          ops.push({ type: 'unlink', file: dshFile });
        }
      } else if (backup.version === 2) {
        const obj = { ...dshCurrent.data };
        const llm = obj['llm-pi-ai'] && typeof obj['llm-pi-ai'] === 'object' && !Array.isArray(obj['llm-pi-ai'])
          ? { ...obj['llm-pi-ai'] }
          : null;
        if (llm) {
          const provs = llm.providers && typeof llm.providers === 'object' && !Array.isArray(llm.providers)
            ? { ...llm.providers }
            : null;
          if (provs) {
            if (backup.dsh.prevProvider !== null && backup.dsh.prevProvider !== undefined) provs[pm.PROVIDER_ID] = backup.dsh.prevProvider;
            else delete provs[pm.PROVIDER_ID];
            if (Object.keys(provs).length === 0 && !backup.dsh.hadProviders) delete llm.providers;
            else llm.providers = provs;
          }
          if (Object.keys(llm).length === 0 && !backup.dsh.hadLlmPiAi) delete obj['llm-pi-ai'];
          else obj['llm-pi-ai'] = llm;
        }
        const curDef = obj['agent-default-model'];
        if (!curDef || (typeof curDef === 'object' && curDef.provider === pm.PROVIDER_ID)) {
          if (backup.dsh.hadDefaultModel) obj['agent-default-model'] = backup.dsh.prevDefaultModel;
          else delete obj['agent-default-model'];
        }
        if (!backup.dsh.existed && Object.keys(obj).length === 0) {
          ops.push({ type: 'unlink', file: dshFile });
        } else {
          ops.push({ type: 'write', file: dshFile, content: JSON.stringify(obj, null, 2) + '\n' });
        }
      } else if (backup.dsh.existed) {
        ops.push({ type: 'write', file: dshFile, content: backup.dsh.text });
      } else {
        ops.push({ type: 'unlink', file: dshFile });
      }
    }
  }
  return { ops, dshSkippedYaml };
}

function executeRestoreOps(ops) {
  for (const op of ops) {
    if (op.type === 'write') writeAtomic(op.file, op.content);
    else if (op.type === 'unlink') {
      try { fs.unlinkSync(op.file); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
  }
}

function captureFileSnapshot(file) {
  try {
    return { file, existed: true, buf: fs.readFileSync(file) };
  } catch (err) {
    if (err?.code === 'ENOENT') return { file, existed: false, buf: null };
    throw err;
  }
}

function captureWrapperSnapshots(dataDir) {
  const dir = wrapperDir(dataDir);
  const out = [];
  for (const name of WRAPPER_FILES) {
    const file = path.join(dir, name);
    try {
      if (fs.lstatSync(file).isFile()) out.push({ file, existed: true, buf: fs.readFileSync(file) });
    } catch (err) {
      if (err?.code === 'ENOENT') out.push({ file, existed: false, buf: null });
    }
  }
  return out;
}

function applySyncInternal(dataDir, { env = process.env, homeDir = '', endpoint = null, model = '', account = '', forceEnable = false } = {}) {
  const prevState = readState(dataDir, { strict: true });
  if (!forceEnable && !prevState.enabled) return { ok: true, enabled: false };
  const pm = proxyModel();
  const ep = endpoint || pm.readEndpoint(dataDir);
  if (!ep || !(ep.port > 0) || !ep.key) throw new Error('公司模型反代端口尚未就绪，未修改外部命令行配置');
  const resolvedHome = resolveUserHome(env, homeDir);

  const claudeFile = path.join(resolvedHome, '.claude', 'settings.json');
  const codexFile = path.join(resolvedHome, '.codex', 'config.toml');
  const codexCatalogFile = path.join(resolvedHome, '.codex', CODEX_CATALOG_FILE);
  const dshFile = path.join(resolvedHome, '.dsh', 'settings.yaml');

  let backup;
  let freshBackup = false;
  let nextUserModified;
  if (!prevState.enabled) {
    // Fresh enable from disabled state: ALWAYS snapshot current files fresh (never reuse any stale leftover backup).
    backup = captureFreshBackup(dataDir, resolvedHome);
    freshBackup = true;
    nextUserModified = { claude: false, codex: false, dsh: false };
  } else {
    backup = readBackup(dataDir);
    if (!backup || !backup.homeDir || path.resolve(backup.homeDir).toLowerCase() !== path.resolve(resolvedHome).toLowerCase()) {
      throw new Error('外部配置备份文件缺失或目录不一致，为保护原有配置已停止自动同步');
    }
    if (backfillLegacyCodexRootLines(backup, pm.PROVIDER_ID)) {
      writeAtomic(backupPath(dataDir), JSON.stringify(backup, null, 2) + '\n');
    }
    // Pre-validate all target files in memory BEFORE modifying any file on disk (P1-2 Case A).
    readJsonStrictIfPresent(claudeFile, 'Claude Code settings.json');
    readTomlStrictIfPresent(codexFile, 'Codex config.toml');
    if (backup.dsh?.isJson) readDshForRestore(dshFile);

    const curClaudeHash = sha256FileIfPresent(claudeFile);
    const curCodexHash = sha256FileIfPresent(codexFile);
    const curDshHash = sha256FileIfPresent(dshFile);
    nextUserModified = {
      claude: prevState.userModified?.claude === true || !prevState.appliedHashes?.claude || curClaudeHash !== prevState.appliedHashes.claude,
      codex: prevState.userModified?.codex === true || !prevState.appliedHashes?.codex || curCodexHash !== prevState.appliedHashes.codex,
      dsh: prevState.userModified?.dsh === true || (prevState.dshSynced && (!prevState.appliedHashes?.dsh || curDshHash !== prevState.appliedHashes.dsh)),
    };
  }

  const preWriteFiles = [claudeFile, codexFile, codexCatalogFile, dshFile].map(captureFileSnapshot);
  const preWriteWrappers = freshBackup ? [] : captureWrapperSnapshots(dataDir);

  const chosenAccount = account ? (account === 'personal' ? 'personal' : 'auto') : prevState.account;
  const pin = chosenAccount === 'personal' ? 'personal' : '';
  // 这次点名了型号才严格核对；只是重新同步时，存着的旧型号下架了就换成可用的，外部终端不停在旧端口上。
  const chosenModel = model ? pm.launchModel(model, { dataDir, strict: true }) : pm.launchModel(prevState.model, { dataDir });
  const originUrl = `http://127.0.0.1:${ep.port}`;
  const claudeToken = pm.sessionKey(ep, 'ext_claude', pin, { effort: 'low' });
  const codexToken = pm.sessionKey(ep, 'ext_codex', pin, { effort: 'low' });
  const dshToken = pm.sessionKey(ep, 'ext_dsh', pin);
  // 只读当前实例的偏好；临时目录不能借用另一个实例的配置。
  const windows = path.resolve(dataDir) === path.resolve(require('./data-dir').getHubDataDir())
    ? require('./hub-config').getConfig().agentContextWindows || {} : {};
  const contextTokens = windows.claude || pm.claudeContextOf(dataDir, chosenModel, false);

  let dshSynced = false;
  let wrappers = '';
  let next = null;
  try {
    applyClaudeExternal(resolvedHome, { originUrl, token: claudeToken, chosenModel, contextTokens, hostEnv: env });
    applyCodexExternal(resolvedHome, { dataDir, originUrl, token: codexToken, chosenModel, contextWindowOverride: windows.codex, preserveEffort: !freshBackup && nextUserModified.codex });
    dshSynced = applyDshExternal(resolvedHome, backup, { dataDir, originUrl, token: dshToken, chosenModel, contextWindowOverride: windows.dsh });
    wrappers = writeWrappers(dataDir, { originUrl, claudeToken, codexToken, dshToken, chosenModel, windows });
    next = writeState(dataDir, {
      enabled: true,
      model: chosenModel,
      account: chosenAccount,
      appliedPort: ep.port,
      appliedAt: Date.now(),
      dshSynced,
      userModified: nextUserModified,
      appliedHashes: {
        claude: sha256FileIfPresent(claudeFile),
        codex: sha256FileIfPresent(codexFile),
        ...(dshSynced ? { dsh: sha256FileIfPresent(dshFile) } : {}),
      },
    });
  } catch (err) {
    // Restore exact pre-write file bytes: on fresh enable failure (including writeState ENOSPC/lock),
    // revert to pre-enable state & clean wrappers (and backup ONLY if every file rollback succeeded);
    // on re-sync failure while already enabled (P1-2 Case B), restore exact pre-resync proxy & wrapper bytes!
    let rollbackFailed = false;
    for (const item of preWriteFiles) {
      try {
        if (item.existed) writeAtomic(item.file, item.buf);
        else fs.unlinkSync(item.file);
      } catch {
        rollbackFailed = true;
      }
    }
    if (freshBackup) {
      try { fs.rmSync(wrapperDir(dataDir), { recursive: true, force: true }); } catch {}
      if (!rollbackFailed) {
        try { fs.unlinkSync(backupPath(dataDir)); } catch {}
      }
    } else {
      for (const item of preWriteWrappers) {
        try {
          if (item.existed) writeAtomic(item.file, item.buf, item.file.endsWith('.cmd') ? 0o700 : 0o600);
          else fs.unlinkSync(item.file);
        } catch { /* best-effort wrapper byte rollback */ }
      }
    }
    throw err;
  }
  return { ok: true, ...next, wrapperDir: wrappers };
}

function syncExternalCli(dataDir, options = {}) {
  return applySyncInternal(dataDir, { ...options, forceEnable: false });
}

function enableExternalCli(dataDir, options = {}) {
  return applySyncInternal(dataDir, { ...options, forceEnable: true });
}

function disableExternalCli(dataDir, { env = process.env, homeDir = '' } = {}) {
  const prev = readState(dataDir, { strict: true });
  const backup = readBackup(dataDir);
  if (prev.enabled && !backup) {
    throw new Error('当前外部命令行接入处于开启状态，但未找到备份文件（external-cli-backup.json），为避免残留失效的反代配置已中止关闭，请手动检查 ~/.claude/settings.json 与 ~/.codex/config.toml');
  }
  const resolvedHome = backup?.homeDir ? path.resolve(backup.homeDir) : resolveUserHome(env, homeDir);
  let dshSkippedYaml = false;
  if (prev.enabled && backup) {
    // Validate & compute every restored file in memory first; any syntax error throws BEFORE touching files or backup (H1).
    const planned = planRestoreOperations(backup, resolvedHome, prev.appliedHashes || {}, prev.userModified || {});
    dshSkippedYaml = planned.dshSkippedYaml === true;
    executeRestoreOps(planned.ops);
  }
  // Persist enabled=false BEFORE removing backup/wrappers: if writeState fails (e.g. ENOSPC/lock),
  // backup stays intact so retrying disable never hits the enabled=true && !backup deadlock.
  writeState(dataDir, { ...prev, enabled: false, appliedPort: 0, appliedAt: 0, appliedHashes: {}, userModified: { claude: false, codex: false, dsh: false } });
  if (backup) {
    try { fs.unlinkSync(backupPath(dataDir)); } catch { /* best-effort cleanup after state is disabled */ }
  }
  try { fs.rmSync(wrapperDir(dataDir), { recursive: true, force: true }); } catch {}
  return { ok: true, enabled: false, dshSkippedYaml };
}

function publicStatus(dataDir) {
  const state = readState(dataDir);
  const ep = dataDir ? proxyModel().readEndpoint(dataDir) : null;
  const port = ep?.port || state.appliedPort || proxyModel().DEFAULT_PORT;
  return {
    enabled: state.enabled,
    model: state.model || (dataDir ? proxyModel().companyDefaultModel(dataDir) : ''),
    account: state.account,
    port,
    anthropicUrl: `http://127.0.0.1:${port}`,
    openaiUrl: `http://127.0.0.1:${port}/v1`,
    appliedPort: state.appliedPort,
    appliedAt: state.appliedAt,
    dshSynced: state.dshSynced,
    wrapperDir: dataDir ? wrapperDir(dataDir) : '',
  };
}

/**
 * Generates the local snippet (with the local loopback session key) ONLY when the user explicitly requests copy.
 */
function connectionSnippet(dataDir) {
  const pm = proxyModel();
  const state = readState(dataDir);
  const ep = pm.readEndpoint(dataDir);
  if (!ep || !(ep.port > 0) || !ep.key) throw new Error('公司模型反代尚未就绪');
  const pin = state.account === 'personal' ? 'personal' : '';
  const model = pm.launchModel(state.model, { dataDir });
  const key = pm.sessionKey(ep, 'ext_cli', pin, { effort: 'low' });
  const base = `http://127.0.0.1:${ep.port}`;
  const noProxy = mergeNoProxyValues(process.env.NO_PROXY, process.env.no_proxy);
  return [
    `# AI HUB-H 本机公司模型反代（仅本机 127.0.0.1 可访问，需保持 HUB-H 运行）`,
    `NO_PROXY=${noProxy}`,
    `no_proxy=${noProxy}`,
    `ANTHROPIC_BASE_URL=${base}`,
    `ANTHROPIC_AUTH_TOKEN=${key}`,
    `OPENAI_BASE_URL=${base}/v1`,
    `OPENAI_API_KEY=${key}`,
    `MODEL=${model}`,
  ].join('\n');
}

module.exports = {
  STATE_FILE,
  BACKUP_FILE,
  CODEX_CATALOG_FILE,
  CLAUDE_MANAGED_ENV_KEYS,
  CODEX_MANAGED_ROOT_KEYS,
  mergeNoProxyValues,
  readState,
  isEnabled,
  enableExternalCli,
  disableExternalCli,
  syncExternalCli,
  publicStatus,
  connectionSnippet,
  resolveUserHome,
};
