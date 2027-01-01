'use strict';

// 多个命名 API 源同时启用（2026-12-07 R2）。
// 以前只有一个全局 gateway.json，同事换个接口就得覆盖重填；现在可以存多个源，Claude Code / Codex / DSH、群聊和后台功能共用。
//
// 存储：<数据目录>/api-gateway/sources.json = { schema: 1, sources: [ … ] }。
// - 默认源（id 'default'）仍以 gateway.json 为准（老代码、老会话、老测试零改动），sources.json 里那条是同步过来的镜像；
// - 其他源（id 'src_<8 位十六进制>'）整条存在 sources.json：label、baseURL、encryptedKey（safeStorage 密文，明文不落盘）、
//   enabled、fetchedModels、nonChatModels、enabledModels、customModels、model、fastModel、noThinking、group 等。
// 源 id 只含 [a-z0-9_]，可直接拼进本机反代的会话标识「__gw_<id>」（core/company-proxy/server.mjs parseTag）。
//
// 老用户零迁移：还没有 sources.json 时，migrate() 从 gateway.json 和 config.json 里各工具的「自有接口」
// （providers.claude / codex 的 api 连接、own_api 暂存、api_profiles，以及 DSH 的 acp.companyApi）合成源列表，
// 按「地址 + Key」去重；原配置一个字都不删。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const gateway = () => require('./api-gateway');
const DEFAULT_ID = 'default';
const ID = /^[a-z0-9_]{1,24}$/;
const SOURCE_LIMIT = 20;
const DEFAULT_LABEL = 'API 网关';

function file(dataDir) { return path.join(dataDir, 'api-gateway', 'sources.json'); }
function exists(dataDir) { try { return fs.statSync(file(dataDir)).isFile(); } catch { return false; } }
function readFile(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(file(dataDir), 'utf8').replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || !Array.isArray(value.sources)) return null;
    return { schema: 1, sources: value.sources.filter(s => s && typeof s === 'object' && ID.test(String(s.id || ''))) };
  } catch { return null; }
}
function writeFile(dataDir, value) {
  const target = file(dataDir), tmp = `${target}.${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`; // 同毫秒并发写也不撞名
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try { fs.writeFileSync(tmp, JSON.stringify({ schema: 1, sources: value.sources }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); fs.renameSync(tmp, target); }
  catch (error) { try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉不影响 */ } throw error; }
}
const ORIGIN_RE = /^[a-z0-9-]{1,24}$/;
const newId = () => 'src_' + crypto.randomBytes(4).toString('hex');

// 记录 ⇄ api-gateway 的存盘字段：sources.json 里模型全表叫 fetchedModels，gateway.json 里叫 models。
function toRaw(record) {
  if (!record) return {};
  const { id: _id, fetchedModels, ...rest } = record;
  return { ...rest, models: Array.isArray(fetchedModels) ? fetchedModels : [] };
}
function toRecord(id, raw) {
  const { models, ...rest } = raw || {};
  return { id, ...rest, fetchedModels: Array.isArray(models) ? models : [] };
}
function rawOf(dataDir, id) {
  const found = (readFile(dataDir)?.sources || []).find(s => s.id === id);
  return found ? toRaw(found) : {};
}
// 第一次写 sources.json 时把默认源的镜像一并写进去，文件里的源顺序 = 界面顺序。
function baseFile(dataDir) {
  const current = readFile(dataDir);
  if (current) return current;
  const def = gateway().readRaw(dataDir);
  return { schema: 1, sources: def.encryptedKey ? [toRecord(DEFAULT_ID, def)] : [] };
}
function writeRawOf(dataDir, id, raw, { create = false } = {}) {
  if (id === DEFAULT_ID) { gateway().writeRaw(dataDir, raw); return; }
  const value = baseFile(dataDir);
  const index = value.sources.findIndex(s => s.id === id);
  if (index < 0 && !create && !raw?.encryptedKey) throw new Error('这个 API 源已不存在，请刷新后再试');
  const record = toRecord(id, raw);
  if (index >= 0) value.sources[index] = record; else value.sources.push(record);
  writeFile(dataDir, value);
}
// gateway.json 改了（默认源）：sources.json 已存在时同步镜像。
function syncDefault(dataDir, raw) {
  const value = readFile(dataDir);
  if (!value) return;
  const index = value.sources.findIndex(s => s.id === DEFAULT_ID);
  const record = toRecord(DEFAULT_ID, raw);
  if (index >= 0) value.sources[index] = record; else value.sources.unshift(record);
  writeFile(dataDir, value);
}

// 界面与启动用的视图（不含 Key）：每个源 = api-gateway 的 read() + label + enabled。默认源排第一。
function view(dataDir, id) {
  const scope = gateway().scope(dataDir, id);
  const raw = gateway().readRaw(scope);
  const base = gateway().read(scope);
  const anthropicOnly = base.protocol === 'anthropic';
  return { ...base, id, label: String(raw.label || '').trim() || (id === DEFAULT_ID ? DEFAULT_LABEL : id), enabled: raw.enabled !== false,
    ...(raw.migratedFrom ? { migratedFrom: raw.migratedFrom } : {}), ...(anthropicOnly ? { anthropicOnly: true } : {}) };
}
function ids(dataDir) {
  const others = (readFile(dataDir)?.sources || []).map(s => s.id).filter(id => id !== DEFAULT_ID);
  return [DEFAULT_ID, ...new Set(others)];
}
// 全部源。默认源没配 key 且已有别的源时不列出（它只是空位）；一个源都没有时列出空的默认源，界面据此显示「添加第一个源」。
function list(dataDir) {
  const all = ids(dataDir).map(id => view(dataDir, id));
  return all.filter(s => s.id !== DEFAULT_ID || s.keySet || all.length === 1);
}
function get(dataDir, id) {
  const key = String(id || DEFAULT_ID);
  if (key !== DEFAULT_ID && !ids(dataDir).includes(key)) return null;
  return view(dataDir, key);
}
// 已启用且配好 Key 的源（启动中心并排展示、反代多源路由都用它）。
function enabledSources(dataDir) { return list(dataDir).filter(s => s.enabled && s.keySet); }
function labelOf(dataDir, id) { try { return get(dataDir, id)?.label || DEFAULT_LABEL; } catch { return DEFAULT_LABEL; } }
const validId = id => ID.test(String(id || ''));

// ---------- 老配置合成（零迁移） ----------
const normBase = value => String(value || '').trim().replace(/\/+$/, '');
const sameKey = (base, key) => normBase(base).toLowerCase() + '\n' + key;
function listOf(list, model) {
  const out = [];
  for (const id of [model, ...(Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[\n,，;；]+/) : [])]) {
    const v = String(id || '').trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return gateway().cleanModels(out);
}
// config.json 里各处的自有接口连接（内存里可能是明文 api_key，磁盘上是 encrypted_api_key 密文，两种都认）。
function configCandidates(config = {}) {
  const out = [];
  const take = (entry, { label, kind, baseField = 'base_url', keyField = 'api_key', cipherField = 'encrypted_api_key', from }) => {
    if (!entry || typeof entry !== 'object') return;
    const baseURL = normBase(entry[baseField]);
    if (kind === 'dsh' && baseURL === normBase(config.acp?.dshImportedEndpoint)) return;
    if (!/^https?:\/\//i.test(baseURL)) return;
    const key = typeof entry[keyField] === 'string' ? entry[keyField].trim() : '';
    const cipher = typeof entry[cipherField] === 'string' ? entry[cipherField] : '';
    if (!key && !cipher) return;
    const modelList = entry.model_list ?? entry.modelList;
    out.push({ label, kind, baseURL, key, cipher, model: String(entry.model || '').trim(), models: listOf(modelList, entry.model), from });
  };
  const names = { claude: 'Claude Code', codex: 'Codex' };
  for (const kind of ['claude', 'codex']) {
    const p = config.providers?.[kind];
    if (!p || typeof p !== 'object') continue;
    if (p.backend === 'api') take(p, { label: `${names[kind]} 自有接口`, kind, from: `providers.${kind}` });
    take(p.own_api, { label: `${names[kind]} 自有接口`, kind, from: `providers.${kind}.own_api` });
    for (const profile of Array.isArray(p.api_profiles) ? p.api_profiles : []) {
      take(profile, { label: String(profile?.label || '').trim() || `${names[kind]} API 账号`, kind, baseField: 'baseURL', keyField: 'apiKey', cipherField: 'encryptedApiKey', from: `providers.${kind}.api_profiles` });
    }
  }
  const dsh = config.acp?.companyApi;
  if (dsh && typeof dsh === 'object') {
    if (dsh.backend !== 'proxy') take(dsh, { label: 'DSH 自有接口', kind: 'dsh', baseField: 'baseURL', keyField: 'apiKey', cipherField: 'encryptedApiKey', from: 'acp.companyApi' });
    take(dsh.own_api, { label: 'DSH 自有接口', kind: 'dsh', from: 'acp.companyApi.own_api' });
  }
  return out;
}
// Claude Code 的自有接口说的是 Anthropic 协议：地址补成 …/v1，标记原生 /v1/messages 直通。
function claudeBase(base) { return /\/v\d+$/.test(base) ? base : base + '/v1'; }

// 还没有 sources.json 时合成一次并写盘（不删任何原文件）；已有就什么都不做。返回 { migrated, count }。
function migrate(dataDir, { config = {}, safeStorage = null } = {}) {
  if (exists(dataDir)) return { migrated: false, count: 0 };
  // 系统加密不可用时不写盘：下次加密可用时再合成，免得把源写成解不开的半成品。
  if (!safeStorage?.isEncryptionAvailable?.()) return { migrated: false, count: 0, reason: 'no_encryption' };
  const sources = [];
  const seen = new Set();
  const defRaw = gateway().readRaw(dataDir);
  if (defRaw.encryptedKey) {
    sources.push(toRecord(DEFAULT_ID, defRaw));
    const plain = decrypt(safeStorage, defRaw.encryptedKey);
    seen.add(sameKey(gateway().read(dataDir).baseURL, plain || defRaw.encryptedKey));
  }
  for (const c of configCandidates(config)) {
    // 解不开的旧密文（换了电脑或 Windows 账户）不迁成启用的源：Key 用不了，迁过去只会每次报错。
    const plain = c.key || decrypt(safeStorage, c.cipher);
    if (!plain) continue;
    let baseURL;
    try { baseURL = gateway().normalizeBaseUrl(c.kind === 'claude' ? claudeBase(c.baseURL) : c.baseURL); } catch { continue; }
    const dedupe = sameKey(baseURL, plain);
    const existing = sources.find(s => s._dedupe === dedupe);
    if (seen.has(dedupe) && !existing) continue;
    if (existing) {
      // 同一个接口在多处配过：模型表合并，名字用第一次见到的；若非 Claude 处也配了同一源，说明它兼容 OpenAI。
      existing.fetchedModels = gateway().cleanModels([...existing.fetchedModels, ...c.models]);
      existing.enabledModels = gateway().cleanModels([...existing.enabledModels, ...c.models]);
      if (c.kind !== 'claude') existing.supportsOpenAI = true;
      continue;
    }
    const encryptedKey = c.key ? safeStorage.encryptString(c.key).toString('base64') : c.cipher;
    seen.add(dedupe);
    sources.push({ id: newId(), _dedupe: dedupe, label: c.label, baseURL, encryptedKey, enabled: true,
      fetchedModels: c.models, nonChatModels: [], enabledModels: c.models, customModels: [], model: c.model || c.models[0] || '',
      noThinking: [], group: '', groupExact: false, checkedAt: 0, migratedFrom: c.from, ...(c.kind === 'claude' ? { supportsAnthropic: true } : {}) });
    if (sources.length >= SOURCE_LIMIT) break;
  }
  if (!sources.length) return { migrated: false, count: 0 };
  writeFile(dataDir, { schema: 1, sources: sources.map(({ _dedupe, ...s }) => s) });
  return { migrated: true, count: sources.length };
}
function decrypt(safeStorage, cipher) {
  if (!cipher || !safeStorage?.decryptString) return '';
  try { return safeStorage.decryptString(Buffer.from(cipher, 'base64')); } catch { return ''; }
}

// ---------- 增删改 ----------
// 添加一个源：先验证（拉 /models），通过才落盘。默认源还空着时，第一个源就放进默认源（gateway.json），老入口照常认得。
// named：一律另存成命名源、不占默认源（如网关 default 分组令牌按 1 倍率扣赠送额度，不该成为所有会话的默认线路）。
async function add(dataDir, { label, baseURL, apiKey, model, origin, headerAuth, verified } = {}, { safeStorage, fetchImpl, signal, named = false } = {}) {
  if (signal?.aborted) return { ok: false, code: 'cancelled', message: '已取消验证。' };
  const settings = { baseURL, apiKey, model, origin, headerAuth, verified };
  const def = gateway().read(dataDir);
  const existing = ids(dataDir).length - 1;
  if (existing + 1 >= SOURCE_LIMIT) return { ok: false, code: 'too_many', message: `最多保存 ${SOURCE_LIMIT} 个 API 源，请先删掉不用的。` };
  if (!def.keySet && !named) {
    const r = await gateway().save(dataDir, { ...settings, label: label || DEFAULT_LABEL }, { safeStorage, fetchImpl, signal });
    if (r.ok) gateway().writeRaw(dataDir, { ...gateway().readRaw(dataDir), enabled: true });
    return r.ok ? { ...r, id: DEFAULT_ID, source: get(dataDir, DEFAULT_ID) } : r;
  }
  const id = newId();
  writeRawOf(dataDir, id, { label: String(label || '').trim().slice(0, 40) || '新的 API 源', enabled: true }, { create: true });
  try {
    const r = await gateway().save(gateway().scope(dataDir, id), { ...settings, label }, { safeStorage, fetchImpl, signal });
    if (!r.ok) { removeRecord(dataDir, id); return r; }
    return { ...r, id, source: get(dataDir, id) };
  } catch (error) { removeRecord(dataDir, id); throw error; }
}
function removeRecord(dataDir, id) {
  const value = readFile(dataDir);
  if (!value) return;
  value.sources = value.sources.filter(s => s.id !== id);
  writeFile(dataDir, value);
}
// 改名、启用 / 停用（停用不删密文和勾选，再启用原样回来）。
function update(dataDir, id, patch = {}) {
  const sid = String(id || DEFAULT_ID);
  if (!get(dataDir, sid)) throw new Error('这个 API 源已不存在，请刷新后再试');
  const scope = gateway().scope(dataDir, sid);
  const raw = gateway().readRaw(scope);
  const next = { ...raw };
  if (typeof patch.label === 'string') next.label = patch.label.trim().slice(0, 40) || raw.label || '';
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.supportsAnthropic === 'boolean') next.supportsAnthropic = patch.supportsAnthropic;
  // 来源标记（如一键领取的免费令牌 'ascend-free'），启动中心与 Token 页据此认出免费来源；只收短标识。
  if (typeof patch.origin === 'string' && ORIGIN_RE.test(patch.origin)) next.origin = patch.origin;
  gateway().writeRaw(scope, next);
  return get(dataDir, sid);
}
// 删除：默认源只清掉 Key（gateway.json 原样保留其余字段）；其他源整条删掉，连同它的目录缓存与体检结果。
function remove(dataDir, id) {
  const sid = String(id || DEFAULT_ID);
  if (sid === DEFAULT_ID) { gateway().clear(dataDir); return list(dataDir); }
  if (!validId(sid)) throw new Error('源标识不对');
  removeRecord(dataDir, sid);
  const cache = path.join(dataDir, 'api-gateway', 'sources', sid);
  try { fs.rmSync(cache, { recursive: true, force: true }); } catch { /* 缓存删不掉不影响 */ }
  return list(dataDir);
}

module.exports = { DEFAULT_ID, DEFAULT_LABEL, SOURCE_LIMIT, file, exists, readFile, rawOf, writeRawOf, syncDefault, list, get, ids, enabledSources,
  labelOf, validId, configCandidates, migrate, add, update, remove };
