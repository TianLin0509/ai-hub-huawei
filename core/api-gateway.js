'use strict';

// API 网关（部门 API key 用户，2026-11-19 定方案 A）：OpenAI 兼容网关的地址、Key 与模型表。
// 会话仍走本机反代（core/company-proxy/server.mjs），只是反代把这类会话转给网关，不经 CodeAgent 账号。
// Key 只以 Electron safeStorage（Windows 下即 DPAPI，绑定当前 Windows 用户）密文落盘；明文只在主进程内存里，
// 启动反代时经环境变量交给反代进程（main/company-proxy-service.js）。
//
// 多个命名 API 源（2026-12-07 R2）：下面每个函数的第一个参数既可以是数据目录（= 默认源，存 gateway.json，和以前完全一样），
// 也可以是 scope(dataDir, sourceId)（其他源，存 sources.json 里对应的那条，见 core/api-sources.js）。
// 各源的目录缓存、体检结果分目录存放，互不覆盖。
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_BASE_URL = 'http://models.ascend.huawei.com/v1';
// 11-19 黄区实测最快、会调用工具；网关上没有它时退到列表第一个。
const PREFERRED_MODEL = 'deepseek-v4.1-flash';
const PROBE_TIMEOUT_MS = 10_000;
// 首次拉到很多模型时默认只勾几个（2026-12-07 R2）：≤ 8 个全勾；更多时勾 6 个常用主力，免得启动中心一下刷出几十张卡。
const ENABLE_ALL_MAX = 8;
const ENABLE_DEFAULT_COUNT = 6;
const MAIN_MODEL_HINT = /deepseek|glm|qwen3|qwen-?max|qwen-?plus|kimi|claude|gpt-5|gpt-4\.1|gemini-2\.5|minimax/i;
// 模型说明不再写死（2026-11-20）：能力以一键体检结果为准（core/api-gateway-healthcheck.js），
// 上下文取网关公开目录的真实值（core/api-gateway-catalog.js），报错口径见 core/api-gateway-errors.js。
const catalogStore = () => require('./api-gateway-catalog');
const healthStore = () => require('./api-gateway-healthcheck');
const errors = () => require('./api-gateway-errors');
const { authHeaders, validateHeaderAuth, redactAuth } = require('./gateway-auth');
const sourcesStore = () => require('./api-sources');
const DEFAULT_ID = 'default';

// ---------- 作用域：数据目录（默认源）或 { dataDir, sourceId } ----------
const SOURCE_ID = /^[a-z0-9_]{1,24}$/;
function scope(dataDir, sourceId = DEFAULT_ID) {
  if (dataDir && typeof dataDir === 'object') return scope(dataDir.dataDir, sourceId === DEFAULT_ID ? dataDir.sourceId : sourceId);
  const id = String(sourceId || DEFAULT_ID);
  // 源 id 拼进文件路径和反代会话标识：不合法直接报错，不悄悄退回默认源。
  if (!SOURCE_ID.test(id)) throw new Error('API 源标识不对：' + id.slice(0, 40));
  return id === DEFAULT_ID ? String(dataDir || '') : Object.freeze({ dataDir: String(dataDir || ''), sourceId: id });
}
function rootOf(d) { return d && typeof d === 'object' ? d.dataDir : String(d || ''); }
function sourceIdOf(d) { return d && typeof d === 'object' && d.sourceId ? d.sourceId : DEFAULT_ID; }
// 目录缓存与体检结果放哪：默认源沿用 <数据目录>/api-gateway/，其他源 <数据目录>/api-gateway/sources/<id>/api-gateway/。
function cacheRoot(d) {
  const id = sourceIdOf(d);
  return id === DEFAULT_ID ? rootOf(d) : path.join(rootOf(d), 'api-gateway', 'sources', id);
}

function dir(dataDir) { return path.join(rootOf(dataDir), 'api-gateway'); }
function file(dataDir) { return path.join(dir(dataDir), 'gateway.json'); }

function normalizeBaseUrl(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text && !String(value || '').trim()) return DEFAULT_BASE_URL;
  if (!/^https?:\/\/[^/\\]/i.test(text) || /[\\\s]/.test(text)) throw new Error('网关地址必须是完整的 http:// 或 https:// 地址');
  let url;
  try { url = new URL(text); } catch { throw new Error('网关地址必须是完整的 http:// 或 https:// 地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash || url.search) {
    throw new Error('网关地址必须是 http:// 或 https:// 地址，且不能带账号、密码或参数');
  }
  return text;
}
function normalizeKey(value) {
  const key = String(value || '').trim();
  if (!key) throw new Error('请粘贴 API key');
  if (key.length > 1024 || /[\s\u0000-\u001f\u007f]/.test(key)) throw new Error('API key 格式不对：不能包含空格或换行，请重新复制');
  return key;
}
function cleanModels(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id)))];
}
function defaultModelOf(models) { return models.includes(PREFERRED_MODEL) ? PREFERRED_MODEL : (models[0] || PREFERRED_MODEL); }
// 首次拉取时默认勾哪些：少就全勾；多就先推荐模型、再常见主力、再按原顺序补到 6 个。
function defaultEnabled(models) {
  const list = cleanModels(models);
  if (list.length <= ENABLE_ALL_MAX) return list;
  const picked = [];
  const add = id => { if (id && list.includes(id) && !picked.includes(id) && picked.length < ENABLE_DEFAULT_COUNT) picked.push(id); };
  add(PREFERRED_MODEL);
  for (const id of list) if (MAIN_MODEL_HINT.test(id)) add(id);
  for (const id of list) add(id);
  return picked;
}
function cleanNonChat(list) {
  return (Array.isArray(list) ? list : []).map(x => (typeof x === 'string' ? { id: x } : x))
    .filter(x => x && cleanModels([x.id]).length).map(x => ({ id: x.id, kind: String(x.kind || ''), reason: String(x.reason || '') }));
}

function readRaw(dataDir) {
  if (sourceIdOf(dataDir) !== DEFAULT_ID) return sourcesStore().rawOf(rootOf(dataDir), sourceIdOf(dataDir));
  try {
    const value = JSON.parse(fs.readFileSync(file(dataDir), 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
let writeSeq = 0;
function writeRaw(dataDir, value) {
  if (sourceIdOf(dataDir) !== DEFAULT_ID) { sourcesStore().writeRawOf(rootOf(dataDir), sourceIdOf(dataDir), value); return; }
  fs.mkdirSync(dir(dataDir), { recursive: true });
  // 临时文件名带计数和随机后缀：同一进程里两次写盘并发时各写各的，不会互相 rename 掉对方的临时文件（ENOENT）。
  const target = file(dataDir), tmp = `${target}.${process.pid}.${Date.now().toString(36)}-${(writeSeq += 1)}-${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, target);
  // 默认源同步一份到 sources.json（已有这份文件时），两处口径一致。
  try { sourcesStore().syncDefault(rootOf(dataDir), value); } catch { /* 镜像写不进不影响 gateway.json */ }
}

// 给界面和启动用的视图：不含 Key。
// 从旧版 Claude 自有接口迁移的来源原来使用 Messages + Bearer，直到更换地址都沿用。
function migratedClaude(raw) {
  return /^providers\.claude\b/.test(raw.migratedFrom || '') && !raw.supportsOpenAI && raw.supportsAnthropic === true;
}
function read(dataDir) {
  const raw = readRaw(dataDir);
  const models = cleanModels(raw.models);
  const customModels = cleanModels(raw.customModels).filter(id => !models.includes(id));
  const nonChatModels = cleanNonChat(raw.nonChatModels).filter(x => !models.includes(x.id));
  // 勾选展示的模型（R2）：没存过勾选（老用户）= 全部；存过就按存的，去掉已不在表里的。手填测通的一律算勾上。
  const known = new Set([...models, ...customModels, ...nonChatModels.map(x => x.id)]);
  const enabledModels = Array.isArray(raw.enabledModels)
    ? [...new Set([...cleanModels(raw.enabledModels).filter(id => known.has(id)), ...customModels])]
    : [...models, ...customModels];
  const fastModel = cleanModels([raw.fastModel])[0] || '';
  return {
    id: sourceIdOf(dataDir),
    // 非默认源的地址坏了或没有：给空串（之后请求一律失败），绝不回退到默认网关地址，免得把第三方 Key 发给默认网关。
    baseURL: sourceIdOf(dataDir) === DEFAULT_ID ? (raw.baseURL ? normalizeBaseUrlSafe(raw.baseURL) : DEFAULT_BASE_URL) : (() => { try { return raw.baseURL ? normalizeBaseUrl(raw.baseURL) : ''; } catch { return ''; } })(),
    headerAuth: raw.headerAuth ? { name: raw.headerAuth.name, mode: raw.headerAuth.mode } : null,
    protocol: raw.protocol === 'anthropic' || (!raw.protocol && migratedClaude(raw)) ? 'anthropic' : 'chat',
    keySet: typeof raw.encryptedKey === 'string' && raw.encryptedKey.length > 0,
    models,
    // 默认模型可以是手填测通的（R45）；都不在时退回推荐模型。
    model: models.includes(raw.model) || (customModels.includes(raw.model) && models.length > 0) ? raw.model : defaultModelOf(models),
    checkedAt: Number(raw.checkedAt) || 0,
    unlimited: raw.unlimited === true,
    // 网关目录推出来的分组（free / max / default / vip），保存 key 与一键体检时更新。
    group: typeof raw.group === 'string' ? raw.group : '',
    groupExact: raw.groupExact === true,
    // 用户「对这个模型关闭思考」的模型（本机代理给它们的请求注入 chat_template_kwargs.enable_thinking=false）。
    noThinking: cleanModels(raw.noThinking),
    // 用户在能力表对这个模型点了「改回转 chat」（2026-12-16）：Claude 会话不走自动直通 /v1/messages，也不走目录声明的直通。
    claudeChatOnly: cleanModels(raw.claudeChatOnly),
    // 用户手填、连通检测通过的模型（key 的模型表里没列、网关实际能用，例如带日期后缀的版本）。
    customModels,
    nonChatModels,
    enabledModels,
    fetchedModels: models,
    fastModel: fastModel && (known.has(fastModel) || !models.length) ? fastModel : '',
    supportsAnthropic: raw.supportsAnthropic === true,
    // 来源标记（'ascend-free' = 一键领取的免费令牌）；没有就是用户自己的 key。
    origin: typeof raw.origin === 'string' && /^[a-z0-9-]{1,24}$/.test(raw.origin) ? raw.origin : '',
  };
}
// 非默认源没有可用地址时的统一回答（绝不拿默认网关地址代替）。
const NO_BASE = Object.freeze({ ok: false, code: 'bad_url', title: '接口地址不对', actions: ['rekey'], detail: '', message: '这个 API 源的接口地址不对或为空：请在「连接设置」里填完整的 http(s) 地址并重新粘贴 Key。' });
function normalizeBaseUrlSafe(value) { try { return normalizeBaseUrl(value); } catch { return ''; } }
function configured(dataDir) { return read(dataDir).keySet; }

function decryptKey(dataDir, safeStorage) {
  const raw = readRaw(dataDir);
  if (!raw.encryptedKey || !safeStorage) return '';
  try { return safeStorage.decryptString(Buffer.from(raw.encryptedKey, 'base64')); } catch { return ''; }
}

// 主进程内部使用。不能从界面传回的描述恢复秘密，只有同一个源、同一个完整地址才能复用本机密文。
function resolveConnection(dataDir, { baseURL, apiKey, headerAuth, protocol } = {}, safeStorage) {
  const view = dataDir ? read(dataDir) : null;
  const requested = baseURL === undefined ? view?.baseURL : baseURL;
  if (!String(requested || '').trim()) throw new Error(NO_BASE.message);
  const base = normalizeBaseUrl(requested);
  const same = base === view?.baseURL;
  if (!apiKey && !same && view?.keySet) throw new Error('接口地址已变化，请重新粘贴 API key。');
  const key = normalizeKey(apiKey || (same && decryptKey(dataDir, safeStorage)));
  let header = headerAuth === undefined ? (same ? view.headerAuth : null) : headerAuth;
  if (header?.mode === 'extra' && !header.value && same && view.headerAuth?.mode === 'extra'
    && typeof header.name === 'string' && header.name.toLowerCase() === view.headerAuth.name.toLowerCase()) {
    let value;
    try { value = safeStorage.decryptString(Buffer.from(readRaw(dataDir).headerAuth.encryptedValue, 'base64')); } catch { /* 下方提示补填 */ }
    header = { ...header, value };
  }
  const selected = !protocol || protocol === 'auto' ? (same && view.protocol) : protocol;
  const bearer = same && selected === 'anthropic' && migratedClaude(readRaw(dataDir));
  return { baseURL: base, apiKey: key, ...(bearer ? { bearer: true } : {}), headerAuth: validateHeaderAuth(header), protocol: selected === 'anthropic' ? 'anthropic' : 'chat' };
}

const cancelled = () => ({ ok: false, code: 'cancelled', message: '已取消验证。' });
// 公开目录另有自己的超时。调用方取消时也应立即停止网络请求。
function catalogFetch(fetchImpl = globalThis.fetch, signal) {
  if (!signal) return fetchImpl;
  return (url, init) => {
    signal.throwIfAborted();
    return fetchImpl(url, { ...init, signal: AbortSignal.any([signal, init.signal]) });
  };
}

// 模型名：网关表里有就原样用；没有（已下架、别处带来的公司模型名、Claude Code 后台用的 haiku 名）换成同家族可用的，没有同家族的用默认模型。
// 返回 { id, retired }：retired 是被换掉的原型号（框架自己的后台名不算，但会话明确记着的固定型号除外），调用方据此提示。
function chooseModel(dataDir, model, { recorded = false } = {}) {
  const view = read(dataDir);
  const value = String(model || '').trim();
  if (!value || /^(?:default|auto|inherit)$/i.test(value)) return { id: view.model, retired: '' };
  // 还没拉到模型表：不判断，原样往下传。
  if (!view.models.length) return { id: value, retired: '' };
  const known = [...view.models, ...view.customModels, ...view.nonChatModels.map(x => x.id)];
  const exact = known.find(id => id === value) || known.find(id => id.toLowerCase() === value.toLowerCase());
  if (exact) return { id: exact, retired: '' };
  const catalog = require('./company-proxy/model-catalog.cjs');
  // 替换只在用户勾选展示的对话模型里挑。
  const nonChat = new Set(view.nonChatModels.map(x => x.id));
  const shown = view.enabledModels.filter(id => !nonChat.has(id));
  const id = catalog.closestModel(value, (shown.length ? shown : view.models).map(x => ({ id: x })), view.model);
  // 表里本来就有 Claude / GPT 的源，或这是历史会话明确保存的型号，原型号都是用户选的，照样算下架并提示。
  const framework = !recorded && catalog.isFrameworkName(value) && !view.models.some(catalog.isFrameworkName);
  return { id: catalog.familyOf(value) ? id : view.model, retired: framework ? '' : value };
}
// strict 只给用户当场点名型号的入口：网关已有目录且没有这个型号就抛 MODEL_NOT_IN_CATALOG 并列出可选项，不因非五大家族静默回落默认。
function resolveModel(dataDir, model, { strict = false } = {}) {
  if (strict) {
    const view = read(dataDir), value = String(model || '').trim();
    if (!value || /^default$/i.test(value)) return view.model;
    if (!view.models.length) return value;
    const known = [...view.models, ...view.customModels, ...view.nonChatModels.map(x => x.id)];
    const exact = known.find(id => id === value) || known.find(id => id.toLowerCase() === value.toLowerCase());
    if (exact) return exact;
    const nonChat = new Set(view.nonChatModels.map(x => x.id));
    const shown = view.enabledModels.filter(id => !nonChat.has(id));
    return require('./company-proxy/model-catalog.cjs').unavailable(value, shown.length ? shown : view.models);
  }
  return chooseModel(dataDir, model).id;
}
// 本机代理认的模型：key 的模型表 + 手填检测通过的 + 用户手动勾上的非对话模型。
function allModels(dataDir) {
  const view = read(dataDir);
  const nonChat = view.nonChatModels.map(x => x.id).filter(id => view.enabledModels.includes(id));
  return [...view.models, ...view.customModels, ...nonChat];
}
// 界面上展示的模型（启动中心卡片、会话内切模型）：用户勾选的子集。
function shownModels(dataDir) { return read(dataDir).enabledModels; }

// 手填模型（2026-11-24）：先用一键体检同一套单模型试跑（一句话、带一个工具）测通，通过才记下。
// 不通时返回网关口径的一句人话（core/api-gateway-errors.js），不记。
const CUSTOM_LIMIT = 20;
// 首字等待不低于 150 秒：网关排队时首字可到十几秒以上（实测 0.9–11.3 秒，排队 12–31 秒），等短了会把能用的模型误判成不通。
// 只验连通、不验工具能力（同一模型调不调工具一次测不准）。
async function addCustomModel(dataDir, model, { safeStorage, signal, fetchImpl = globalThis.fetch, firstTimeoutMs = 150_000, totalTimeoutMs = 180_000 } = {}) {
  if (signal?.aborted) return cancelled();
  const id = String(model || '').trim();
  if (!cleanModels([id]).length) return { ok: false, code: 'bad_name', actions: [], message: '模型名格式不对：只能用字母、数字和 . _ : / -，不能有空格。' };
  const view = read(dataDir);
  if (view.models.includes(id) || view.customModels.includes(id)) {
    // 已在表里：顺手勾上，免得「加了却看不到」。
    if (!view.enabledModels.includes(id)) setEnabledModels(dataDir, [...view.enabledModels, id]);
    return { ok: true, model: id, already: true };
  }
  if (!view.baseURL) return { ...NO_BASE };
  const key = decryptKey(dataDir, safeStorage);
  if (!key) return { ok: false, code: 'no_key', actions: ['rekey'], message: '还没保存部门 API key：先到设置里粘贴 key 并保存。' };
  const r = await healthStore().probeModel({ ...resolveConnection(dataDir, { apiKey: key }, safeStorage), signal, model: id, fetchImpl, firstTimeoutMs, totalTimeoutMs,
    ctx: { usable: view.models, group: view.group }, noThinking: view.noThinking.includes(id) });
  if (signal?.aborted || read(dataDir).baseURL !== view.baseURL) return cancelled();
  if (!r.ok) return { ok: false, code: r.error?.code || 'unknown', actions: r.error?.actions || [], message: r.error?.message || '这个模型没有连通。' };
  const raw = readRaw(dataDir);
  writeRaw(dataDir, { ...raw, customModels: cleanModels([...cleanModels(raw.customModels).filter(x => x !== id), id]).slice(-CUSTOM_LIMIT) });
  return { ok: true, model: id, firstMs: r.firstMs };
}
function removeCustomModel(dataDir, model) {
  const raw = readRaw(dataDir);
  writeRaw(dataDir, { ...raw, customModels: cleanModels(raw.customModels).filter(x => x !== String(model || '')) });
  return read(dataDir);
}
// 勾选要展示的模型（R2）：只收这个源认得的名字；默认模型不在勾选里时换成勾选里的第一个。
function setEnabledModels(dataDir, list) {
  const view = read(dataDir);
  const known = new Set([...view.models, ...view.customModels, ...view.nonChatModels.map(x => x.id)]);
  const enabled = cleanModels(list).filter(id => known.has(id));
  const raw = readRaw(dataDir);
  const next = { ...raw, enabledModels: enabled };
  const shown = [...new Set([...enabled, ...view.customModels])];
  if (shown.length && !shown.includes(view.model)) next.model = shown.includes(PREFERRED_MODEL) ? PREFERRED_MODEL : shown[0];
  if (raw.fastModel && !known.has(raw.fastModel)) delete next.fastModel;
  writeRaw(dataDir, next);
  return read(dataDir);
}
// 后台轻任务（起标题等不带工具的小请求）改用的快模型；空串表示不改道。
function setFastModel(dataDir, model) {
  const id = String(model || '').trim();
  const raw = readRaw(dataDir);
  if (id) {
    const view = read(dataDir);
    if (!cleanModels([id]).length || (view.models.length && ![...view.models, ...view.customModels].includes(id))) throw new Error('这个源上没有这个模型');
    writeRaw(dataDir, { ...raw, fastModel: id });
  } else { const { fastModel: _drop, ...rest } = raw; writeRaw(dataDir, rest); }
  return read(dataDir);
}
// 下拉框说明：能力以一键体检结果为准（首字、工具、思考、上下文），没体检过只写目录里的上下文。
function modelChoices(dataDir, { all = false } = {}) {
  const view = read(dataDir);
  const health = healthStore().read(cacheRoot(dataDir))?.results || {};
  const catalog = catalogStore().cached(cacheRoot(dataDir), view.baseURL);
  const ids = all ? view.models : view.models.filter(id => view.enabledModels.includes(id));
  return ids.map(id => {
    const r = health[id];
    const known = catalog?.models?.find(m => m.id === id);
    const ctx = known?.context || 0;
    const note = r ? healthStore().note({ ...r, context: r.context || ctx }) : ctx ? `上下文 ${Math.round(ctx / 1000)}K · 还没体检` : '';
    return { id, label: id, note, ...(r ? { ok: r.ok, firstMs: r.firstMs, tools: r.tools, thinking: r.thinking } : {}) };
  });
}
// 给本机代理和会话配置用：各模型的上下文上限（目录真实值，取不到用保守默认）与最近体检的首字时间。
function contextOf(dataDir, id) {
  const catalog = catalogStore().cached(cacheRoot(dataDir), read(dataDir).baseURL);
  return catalog ? catalogStore().contextOf(catalog, id) : catalogStore().DEFAULT_CONTEXT;
}
// 目录里声明支持 anthropic 接口（supported_endpoint_types 含 anthropic）的模型：本机代理对 Claude 会话原样直通 /v1/messages，
// 能用上网关的提示缓存（2026-11-27 黄区实测 glm-5.3-flash 直通命中 98%，转 chat 命中 0）。目录拿不到就空表，照旧转 chat。
// R2：源本身探测到（或用户标记）原生支持 /v1/messages 时，整个源的模型都直通。
function nativeMessages(dataDir) {
  const view = read(dataDir);
  if (view.supportsAnthropic) return allModels(dataDir);
  const catalog = catalogStore().cached(cacheRoot(dataDir), view.baseURL);
  const anthropic = new Set((catalog?.models || []).filter(m => (m.endpoints || []).some(e => /^anthropic$/i.test(e))).map(m => m.id));
  return allModels(dataDir).filter(id => anthropic.has(id));
}
function firstTokenMs(dataDir) {
  const results = healthStore().read(cacheRoot(dataDir))?.results || {};
  return Object.fromEntries(Object.entries(results).filter(([, r]) => r?.ok && Number(r.firstMs) > 0).map(([id, r]) => [id, Number(r.firstMs)]));
}
// 对话模型过滤：目录里标成生图 / 视频 / 语音的去掉；目录拿不到时只按名字判断。
function chatOnly(ids, catalog) { return catalogStore().partitionChatModels(ids, catalog).chatModels; }

// 网关错误 → 一句人话 + 修复按钮（口径在 core/api-gateway-errors.js，本机代理共用）。
function explainHttp(status, body = '', ctx = {}) {
  const e = errors().classify({ status, body, ...ctx });
  return { code: e.code, message: e.message, title: e.title, actions: e.actions, detail: e.detail };
}

// 超时覆盖到读完正文：网关先回响应头、正文卡住时，「正在验证」也会在 timeoutMs 内结束（11-19 换模型审查发现）。
async function fetchText(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
    signal.throwIfAborted();
    const response = await fetchImpl(url, { ...init, signal, redirect: 'error' });
    return { ok: response.ok, status: response.status, text: await response.text() };
  } finally { clearTimeout(timer); }
}

// 验证地址与 Key：请求一次模型列表（11-19 实测约 0.1 秒）。不发对话、不耗额度。
// 返回 models（对话模型）、nonChatModels（按名字识别出的向量 / 语音 / 生图 / 审核模型，带原因）、keyModels（原始全表，不截断）。
async function probe({ baseURL, apiKey, headerAuth, protocol, bearer, signal, fetchImpl = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const base = normalizeBaseUrl(baseURL);
  const authentication = authHeaders(apiKey, headerAuth, protocol, bearer);
  let response;
  try {
    response = await fetchText(fetchImpl, base + '/models', { signal, headers: { ...authentication, accept: 'application/json' } }, timeoutMs);
  } catch (error) {
    if (signal?.aborted) return cancelled();
    // 超时与连接被拒分开说：被拒是立刻失败，不能写成「N 秒内没有响应」。
    const timedOut = error?.name === 'AbortError';
    return { ok: false, code: 'unreachable', title: '连不上网关', actions: ['retry', 'tutorial'], detail: '', message: `连不上网关：${timedOut ? `${Math.round(timeoutMs / 1000)} 秒内没有响应` : '连接被拒绝或找不到地址'}。常见原因是电脑不在公司内网（例如在家没连 VPN），或网关地址不对。连上内网后点「重试」。` };
  }
  if (signal?.aborted) return cancelled();
  const { text } = response;
  if (!response.ok) return { ok: false, status: response.status, ...explainHttp(response.status, redactAuth(text, apiKey, headerAuth)) };
  let body;
  try { body = JSON.parse(text); } catch { /* 网页、登录页或其他非 JSON 响应 */ }
  if (body?.error || body?.success === false) {
    const status = Number(body.error?.code || body.code);
    return { ok: false, ...explainHttp(status >= 400 && status < 600 ? status : 400, redactAuth(text, apiKey, headerAuth)) };
  }
  const keyModels = Array.isArray(body?.data)
    ? cleanModels(body.data.map(m => m?.id)).filter(id => id !== apiKey && id !== headerAuth?.value) : [];
  if (!Array.isArray(body?.data) || (body.data.length && !keyModels.length)) {
    return { ok: false, code: 'invalid_response', title: '返回内容不对', actions: ['retry'], detail: '',
      message: '接口返回的不是模型列表。请确认填写的是 API 地址，并检查是否需要先登录。' };
  }
  if (!keyModels.length) return { ok: false, code: 'no_models', title: '没有可用模型', actions: ['group-help', 'rekey'], detail: '', message: '网关连上了，但没有返回任何可用模型。请联系网关管理员确认这个 key 的模型权限。' };
  const { chatModels, nonChatModels } = catalogStore().partitionChatModels(keyModels);
  // 一个对话模型都认不出时保留全部，免得表变空。
  return chatModels.length ? { ok: true, models: chatModels, nonChatModels, keyModels } : { ok: true, models: keyModels, nonChatModels: [], keyModels };
}

// 源是否原生支持 Anthropic /v1/messages（R2）：发一个不合法的极小请求（max_tokens 0），只看接口认不认这个路径。
// 404 / 405 = 不支持；400 / 422 且是 anthropic 错误格式（type: error）= 支持。不发真实对话、不耗额度。
async function probeAnthropic({ baseURL, apiKey, headerAuth, protocol, bearer, signal, fetchImpl = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const r = await fetchText(fetchImpl, normalizeBaseUrl(baseURL) + '/messages', { method: 'POST',
      signal, headers: { ...authHeaders(apiKey, headerAuth, protocol, bearer), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: '__probe__', max_tokens: 0, messages: [] }) }, timeoutMs);
    if ([404, 405, 501].includes(r.status)) return false;
    let body = null; try { body = JSON.parse(r.text); } catch { body = null; }
    return !!(body && body.type === 'error' && body.error && typeof body.error.type === 'string');
  } catch { return false; }
}

// 用量（New API 的 /api/usage/token/，11-19 实测可用）。拿不到不算错，界面显示「暂时读不到」。
async function usage({ baseURL, apiKey, headerAuth, protocol, bearer, signal, fetchImpl = globalThis.fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (signal?.aborted) return cancelled();
  if (normalizeBaseUrl(baseURL) !== DEFAULT_BASE_URL) return { ok: false, code: 'unsupported', message: '这个地址不支持查询用量，请到接口服务页面查看。' };
  const origin = new URL(DEFAULT_BASE_URL).origin;
  try {
    const response = await fetchText(fetchImpl, origin + '/api/usage/token/', { signal, headers: { ...authHeaders(apiKey, headerAuth, protocol, bearer), accept: 'application/json' } }, timeoutMs);
    if (signal?.aborted) return cancelled();
    if (!response.ok) return { ok: false, ...explainHttp(response.status, redactAuth(response.text, apiKey, headerAuth)) };
    const data = JSON.parse(response.text)?.data || {};
    const num = v => (Number.isFinite(Number(v)) ? Number(v) : null);
    return { ok: true, used: num(data.total_used), granted: num(data.total_granted), available: num(data.total_available),
      unlimited: data.unlimited_quota === true, expiresAt: num(data.expires_at) || 0 };
  } catch { return signal?.aborted ? cancelled() : { ok: false, code: 'unreachable', message: '暂时读不到用量（网关没响应）。' }; }
}

// 保存：先验证，通过才加密落盘（「保存并继续」一步完成）。apiKey 为空时仅在地址没变时沿用已存的 key。
// 只拉模型表和公开目录，不跑流式体检（R2：保存时自动全量体检会对几十个模型连发请求、触发限流）。
async function save(dataDir, { baseURL, apiKey, model, label, origin, headerAuth, verified } = {}, { safeStorage, signal, fetchImpl = globalThis.fetch, detectAnthropic = sourceIdOf(dataDir) !== DEFAULT_ID } = {}) {
  if (signal?.aborted) return cancelled();
  // 原生 Anthropic 探测只对新增的源做：默认源（部门网关）按公开目录逐模型声明，不改它的老行为。
  if (!safeStorage || !safeStorage.isEncryptionAvailable?.()) throw new Error('系统密钥加密不可用，无法保存 API key');
  // 非默认源必须给出自己的地址：空地址不能落到默认网关。
  if (sourceIdOf(dataDir) !== DEFAULT_ID && !String(baseURL || '').trim()) return { ...NO_BASE };
  const connection = resolveConnection(dataDir, { baseURL, apiKey, headerAuth, protocol: verified?.protocol }, safeStorage);
  const { baseURL: base, apiKey: key, headerAuth: header } = connection;
  const result = verified || await probe({ ...connection, fetchImpl, signal });
  if (signal?.aborted) return cancelled();
  if (!verified && !result.ok) return result;
  if (verified && (!cleanModels([verified.model]).length || !['chat', 'anthropic'].includes(verified.protocol))) {
    throw new Error('验证结果不完整，请重新试连模型。');
  }
  // 正式验证已经试过对话，不再拉目录或发探测请求。
  const catalog = verified ? catalogStore().cached(cacheRoot(dataDir), base)
    : (await catalogStore().refresh(cacheRoot(dataDir), { baseURL: base, fetchImpl: catalogFetch(fetchImpl, signal) })).catalog;
  if (signal?.aborted) return cancelled();
  const raw = readRaw(dataDir);
  const next = { ...raw, baseURL: base, checkedAt: Date.now() };
  const changed = !!raw.baseURL && normalizeBaseUrlSafe(raw.baseURL) !== base;
  if (changed) {
    for (const field of ['protocol', 'supportsAnthropic', 'customModels', 'fastModel', 'noThinking', 'claudeChatOnly', 'enabledModels', 'models', 'migratedFrom']) delete next[field];
  }
  if (changed || apiKey) delete next.verifiedModel;
  let ids = result.keyModels || result.models;
  if (verified) {
    next.protocol = verified.protocol;
    // 同一自建服务可同时支持 Chat 和原生 Messages。仅改标签或钥匙不会取消原来的直通选择。
    next.supportsAnthropic = verified.protocol === 'anthropic' ||
      (!changed && raw.supportsAnthropic === true && read(dataDir).protocol !== 'anthropic');
    next.verifiedModel = verified.model;
    ids = cleanModels([...cleanModels(verified.models), ...cleanNonChat(verified.nonChatModels).map(x => x.id), verified.model]);
  }
  Object.assign(next, modelFields(ids, catalog, next, verified?.model || model));
  if (verified) {
    const nonChat = cleanNonChat(verified.nonChatModels).filter(m => m.id !== verified.model);
    const excluded = new Set(nonChat.map(m => m.id));
    next.nonChatModels = [...nonChat, ...next.nonChatModels.filter(m => !excluded.has(m.id))];
    next.models = next.models.filter(id => !excluded.has(id));
    if (next.enabledModels) {
      next.enabledModels = next.enabledModels.filter(id => !excluded.has(id) || (!changed && raw.enabledModels?.includes(id)));
      if (!next.enabledModels.includes(verified.model)) next.enabledModels.unshift(verified.model);
    }
  }
  if (header) {
    next.headerAuth = { name: header.name, mode: header.mode };
    if (header.mode === 'extra') next.headerAuth.encryptedValue = safeStorage.encryptString(header.value).toString('base64');
  } else delete next.headerAuth;
  if (typeof label === 'string' && label.trim()) next.label = label.trim().slice(0, 40);
  if (apiKey) next.encryptedKey = safeStorage.encryptString(key).toString('base64');
  // 来源标记只跟着 key 走：换了新 key 就按调用方给的重记（一键领取给 'ascend-free'；用户手贴的部门 key 不给 = 清掉），不让免费标记留在付费 key 上。
  if (apiKey) { if (typeof origin === 'string' && /^[a-z0-9-]{1,24}$/.test(origin)) next.origin = origin; else delete next.origin; }
  // 换了 key 或地址、这次又拿不到目录（如自建网关没有目录接口）：旧分组推断不再可信，清掉，免得 'free' 残留被当成免费来源（审查 P2-1）。
  if (!catalog && (apiKey || raw.baseURL !== base)) { next.group = ''; next.groupExact = false; }
  // 原生 Anthropic 接口：目录里没声明时探一次（地址或 key 变了才重探）。
  if (!verified && detectAnthropic && (apiKey || raw.baseURL !== base || raw.supportsAnthropic === undefined)) {
    const declared = (catalog?.models || []).some(m => (m.endpoints || []).some(e => /^anthropic$/i.test(e)));
    next.supportsAnthropic = declared ? false : await probeAnthropic({ ...connection, signal, fetchImpl });
  }
  if (signal?.aborted) return cancelled();
  writeRaw(dataDir, next);
  return { ok: true, ...read(dataDir), choices: modelChoices(dataDir), catalog: catalogSummary(dataDir) };
}
// key 能用的模型（/v1/models）+ 目录 → 存盘字段：对话模型表、非对话模型、默认模型、分组、勾选。对话模型一个都没有时保留全部，免得表变空。
function modelFields(keyModels, catalog, raw, wanted) {
  // 实际已返回对话的模型优先于名字推断；部分网关允许调用未在目录公开的模型。
  const confirmed = cleanModels([raw.verifiedModel]);
  const parts = catalogStore().partitionChatModels(keyModels, catalog);
  const models = confirmed.length ? cleanModels([...parts.chatModels, ...confirmed]) : (parts.chatModels.length ? parts.chatModels : cleanModels(keyModels));
  const nonChatModels = parts.chatModels.length || confirmed.length ? parts.nonChatModels.filter(x => !confirmed.includes(x.id)) : [];
  const custom = cleanModels(raw.customModels);
  const chosen = models.includes(wanted) || custom.includes(wanted) ? wanted : (models.includes(raw.model) || custom.includes(raw.model) ? raw.model : defaultModelOf(models));
  const inferred = catalog ? catalogStore().inferGroup(catalog, keyModels) : { group: raw.group || '', exact: raw.groupExact === true };
  // 勾选：头一次拉到模型（以前没有模型表、也没存过勾选）时按默认规则勾；之后保留用户的勾选，新出的模型不自动勾。
  const fresh = !Array.isArray(raw.enabledModels) && !cleanModels(raw.models).length;
  let enabled = fresh ? defaultEnabled(models) : raw.enabledModels;
  // 头一次勾选时，用户指定的默认模型一定在勾选里。
  if (fresh && models.includes(chosen) && !enabled.includes(chosen)) enabled = [chosen, ...enabled].slice(0, Math.max(ENABLE_DEFAULT_COUNT, 1));
  return { models, keyModels: cleanModels(keyModels), nonChatModels, model: chosen, group: inferred.group || '', groupExact: !!inferred.exact,
    ...(Array.isArray(enabled) ? { enabledModels: cleanModels(enabled) } : {}) };
}
const keyModelsOf = raw => (cleanModels(raw.keyModels).length ? cleanModels(raw.keyModels) : cleanModels(raw.models));
// 界面「分组说明」用：分组、各分组白话、key 看不到的对话模型开给哪些分组、被排除的非对话模型。
function catalogSummary(dataDir) {
  const catalog = catalogStore().cached(cacheRoot(dataDir), read(dataDir).baseURL);
  if (!catalog) return null;
  return { ...catalogStore().summarize(catalog, keyModelsOf(readRaw(dataDir))), at: catalog.at || 0 };
}
// 打开设置时：只刷新公开目录（不用 key、不耗额度）；拿不到保留上一版。
async function refreshCatalog(dataDir, { fetchImpl, signal } = {}) {
  const view = read(dataDir);
  if (!view.baseURL) return { ok: false, stale: false, code: 'bad_url', catalog: null };
  const r = await catalogStore().refresh(cacheRoot(dataDir), { baseURL: view.baseURL, fetchImpl: catalogFetch(fetchImpl, signal) });
  if (signal?.aborted) return cancelled();
  if (r.ok && view.keySet && read(dataDir).baseURL === view.baseURL) {
    const raw = readRaw(dataDir);
    const keyModels = keyModelsOf(raw);
    if (keyModels.length) writeRaw(dataDir, { ...raw, ...modelFields(keyModels, r.catalog, raw, raw.model) });
  }
  return { ok: r.ok, stale: r.stale, code: r.code || '', catalog: catalogSummary(dataDir) };
}

// 一键体检：刷新目录 → 用 key 读模型表 → 流式试跑一句 → 存能力表。
// R2：默认只测已勾选的模型（勾选 + 手填），免得对几十个不用的模型连发请求被限流；all=true 才测全部对话模型。
// 模型表拉取失败不覆盖旧表；单个模型失败只记在它那一行；没测的模型保留上一次的结果。
async function healthcheck(dataDir, { safeStorage, signal, fetchImpl = globalThis.fetch, onProgress, concurrency, firstTimeoutMs, totalTimeoutMs, all = false, models: only } = {}) {
  const view = read(dataDir);
  if (!view.baseURL) return { ...NO_BASE };
  const key = decryptKey(dataDir, safeStorage);
  if (!key) return { ok: false, code: 'no_key', title: '还没填 key', actions: ['rekey'], detail: '', message: '还没保存 API key：先粘贴 key 并保存，再点「测速已勾选模型」。' };
  const connection = resolveConnection(dataDir, { apiKey: key }, safeStorage);
  if (signal?.aborted) return cancelled();
  const started = Date.now();
  const { catalog } = await catalogStore().refresh(cacheRoot(dataDir), { baseURL: view.baseURL, fetchImpl: catalogFetch(fetchImpl, signal) });
  const listed = await probe({ ...connection, fetchImpl, signal });
  if (signal?.aborted || read(dataDir).baseURL !== view.baseURL) return cancelled();
  const raw = readRaw(dataDir);
  // 无列表的接口也能体检已实际试通的模型。认证等错误依然直接显示。
  if (!listed.ok && !(raw.verifiedModel && (listed.code === 'no_models' || [404, 405].includes(listed.status)))) return listed;
  const fields = modelFields(listed.keyModels || listed.models || keyModelsOf(raw), catalog, raw, raw.model);
  writeRaw(dataDir, { ...raw, ...fields, checkedAt: Date.now() });
  const after = read(dataDir);
  const pool = [...fields.models, ...after.customModels, ...after.nonChatModels.map(x => x.id).filter(id => after.enabledModels.includes(id))];
  const wanted = Array.isArray(only) && only.length ? cleanModels(only) : all ? fields.models : after.enabledModels;
  const targets = pool.filter(id => wanted.includes(id));
  const results = await healthStore().run({ ...connection, signal, models: targets, catalog, group: fields.group,
    fetchImpl, onProgress, concurrency, firstTimeoutMs, totalTimeoutMs, noThinking: after.noThinking });
  if (signal?.aborted || read(dataDir).baseURL !== view.baseURL) return cancelled();
  const previous = healthStore().read(cacheRoot(dataDir))?.results || {};
  const record = { schema: 1, at: Date.now(), ms: Date.now() - started, group: fields.group,
    results: { ...previous, ...Object.fromEntries(results.map(r => [r.id, r])) } };
  try { healthStore().write(cacheRoot(dataDir), record); } catch { /* 写不进缓存时这次结果照样返回 */ }
  return { ok: true, tested: targets, health: healthView(dataDir) || { at: record.at, ms: record.ms, group: record.group, rows: results }, ...read(dataDir),
    choices: modelChoices(dataDir), catalog: catalogSummary(dataDir) };
}
// 能力表：按当前模型表排，没体检过的模型标 pending。
function healthView(dataDir) {
  const h = healthStore().read(cacheRoot(dataDir));
  if (!h) return null;
  const view = read(dataDir);
  const route = claudeRouteOf(dataDir, view);
  // 手填模型（customModels，体检同样会测）也进表：之前不列，它们的「Claude 走哪条接口」没有入口（12-16 复核）。
  const rows = [...new Set([...view.models, ...view.customModels])].map(id => ({ ...(h.results[id] || { id, pending: true }), context: h.results[id]?.context || contextOf(dataDir, id), claudeChatOnly: view.claudeChatOnly.includes(id), claude: route(id) }));
  return { at: h.at, ms: h.ms, group: h.group, rows };
}
// Claude 会话对这个模型实际走哪条接口（能力表显示用，和本机反代 server.mjs claudeRoute 的判断一致，2026-12-16）：
//   chat-manual 用户改回 chat；native 目录声明 / 整源支持；off 自动直通被环境变量整体关了；chat-nothink 关了思考（自动直通不接）；
//   chat-auto 网关不支持、已自动转 chat（retryAt 之后再试）；native-ok 自动直通成功过；auto 还没试过（第一条带工具的请求先试）。
// 自动直通的记忆由反代写在 <数据目录>/company-model-proxy/gateway-native.json（core/company-proxy/native-probe.mjs），这里只读。
const NATIVE_NO_TTL_MS = 24 * 60 * 60 * 1000;
// 反代没在跑时「恢复原生」：直接删记忆文件里默认源这些模型的「不支持」条目（反代在跑时经 /admin/gateway 由反代自己删，免得两边同时写）。
function forgetNativeMemory(dataDir, models) {
  const f = path.join(rootOf(dataDir), 'company-model-proxy', 'gateway-native.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return false; }
  if (!raw?.entries || typeof raw.entries !== 'object') return false;
  let host = '';
  try { host = new URL(read(dataDir).baseURL).host.toLowerCase(); } catch { host = ''; }
  let changed = false;
  for (const m of models || []) { const k = `${DEFAULT_ID}|${host}|${m}`; if (raw.entries[k]?.ok === false) { delete raw.entries[k]; changed = true; } }
  if (changed) { const tmp = f + '.hub.tmp'; fs.writeFileSync(tmp, JSON.stringify(raw)); fs.renameSync(tmp, f); }
  return changed;
}
function nativeAuto(dataDir, view = read(dataDir)) {
  // 老网关按原规则自动直通。自建源已按指定协议试通，不再额外向另一路径试发对话。
  return sourceIdOf(dataDir) === DEFAULT_ID && process.env.AI_HUB_API_GATEWAY_NATIVE_AUTO !== '0'
    && (view.baseURL === DEFAULT_BASE_URL || !readRaw(dataDir).verifiedModel);
}
function claudeRouteOf(dataDir, view = read(dataDir)) {
  const isDefault = sourceIdOf(dataDir) === DEFAULT_ID;
  let declared = new Set();
  try { declared = new Set(nativeMessages(dataDir)); } catch { declared = new Set(); }
  let entries = {};
  if (isDefault) { try { entries = JSON.parse(fs.readFileSync(path.join(rootOf(dataDir), 'company-model-proxy', 'gateway-native.json'), 'utf8'))?.entries || {}; } catch { entries = {}; } }
  let host = '';
  try { host = new URL(view.baseURL).host.toLowerCase(); } catch { host = ''; }
  const auto = nativeAuto(dataDir, view);
  return id => {
    if (view.protocol === 'anthropic') return { route: 'native' };
    if (view.claudeChatOnly.includes(id)) return { route: 'chat-manual' };
    if (declared.has(id)) return { route: 'native' };
    if (!auto) return { route: 'off' };
    if (view.noThinking.includes(id)) return { route: 'chat-nothink' };
    const e = entries[`${DEFAULT_ID}|${host}|${id}`];
    if (e && e.ok === false && Date.now() - (Number(e.at) || 0) < NATIVE_NO_TTL_MS) return { route: 'chat-auto', retryAt: (Number(e.at) || 0) + NATIVE_NO_TTL_MS };
    if (e && e.ok === true) return { route: 'native-ok' };
    return { route: 'auto' };
  };
}
// 对某个模型关闭 / 恢复思考（按模型存，各工具共用）。
function setThinking(dataDir, model, enabled) {
  const raw = readRaw(dataDir);
  const id = String(model || '');
  if (!cleanModels([id]).length) throw new Error('模型名不对');
  const list = cleanModels(raw.noThinking).filter(x => x !== id);
  if (!enabled) list.push(id);
  writeRaw(dataDir, { ...raw, noThinking: list });
  return read(dataDir);
}
// 能力表「改回转 chat / 恢复直通」（2026-12-16）：按模型存，只影响 Claude 会话走不走 /v1/messages（Codex、DSH 一直是 chat）。
function setClaudeNative(dataDir, model, enabled) {
  const raw = readRaw(dataDir);
  const id = String(model || '');
  if (!cleanModels([id]).length) throw new Error('模型名不对');
  const list = cleanModels(raw.claudeChatOnly).filter(x => x !== id);
  if (!enabled) list.push(id);
  writeRaw(dataDir, { ...raw, claudeChatOnly: list });
  return read(dataDir);
}
function setModel(dataDir, model) {
  const raw = readRaw(dataDir);
  const models = cleanModels(raw.models);
  // 手填测通的模型也能设成默认（R45）。
  if (models.length && !models.includes(model) && !cleanModels(raw.customModels).includes(model)) throw new Error('网关上没有这个模型');
  writeRaw(dataDir, { ...raw, model: String(model) });
  return read(dataDir);
}
function clear(dataDir) {
  const raw = readRaw(dataDir);
  if (raw.protocol === 'anthropic') delete raw.supportsAnthropic;
  delete raw.encryptedKey; delete raw.headerAuth; delete raw.verifiedModel; delete raw.protocol; delete raw.checkedAt;
  writeRaw(dataDir, raw);
  return read(dataDir);
}

module.exports = { DEFAULT_BASE_URL, PREFERRED_MODEL, DEFAULT_ID, ENABLE_ALL_MAX, ENABLE_DEFAULT_COUNT, scope, cacheRoot, sourceIdOf, file, read, readRaw, writeRaw, configured, decryptKey, resolveConnection, resolveModel, chooseModel, modelChoices,
  normalizeBaseUrl, normalizeKey, cleanModels, defaultEnabled, explainHttp, probe, probeAnthropic, usage, save, setModel, setThinking, setEnabledModels, setFastModel, clear, allModels, shownModels,
  addCustomModel, removeCustomModel, contextOf, nativeMessages, nativeAuto, setClaudeNative, forgetNativeMemory, claudeRouteOf, firstTokenMs, chatOnly, catalogSummary, refreshCatalog, healthcheck, healthView };
