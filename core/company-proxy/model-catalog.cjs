'use strict';
// 公司模型目录：反代能用的模型跟 CodeAgent 自己的模型目录保持一致（2026-11-20 同事反馈：CodeAgent 里能选 GLM-5.3，
// 经反代的 Claude Code / Codex 只能选写死的 GLM-5.2）。
//
// 来源：CodeAgent 用的同一个目录接口 GET <身份服务域>/codeAgentPro/chat/modles（接口名就是这么拼的），按账号返回该号能用的模型。
// 黄区真机实测（2026-11-20，个人号 + 号池 4 个号）：
// - 每项有 modelId、name、context / input / output、modalities；「…-Auto」项自己不能直接调用（上游回 404「Route missed for model」），
//   它的 routModels 里 modelLevel=large 的那个才是 CodeAgent 实际发给上游的主模型（GLM-5.2-WX-Auto → GLM-5.2-WX）；small 是它自动分流用的小模型。
// - 目录里出现、但从没写进代码的模型（Qwen3.6-27B-CodeAgent-VL）按目录给的 id 走签名链路，直接 200，说明签名不挑模型。
// 所以反代给客户端看的模型 = 各账号目录的并集，每项 id 用「实际发给上游的模型名」，显示名用 CodeAgent 菜单里的名字。
//
// 这个文件同时给反代（server.mjs，ESM）和 Hub 主进程（company-model-proxy.js）用，所以写成 CommonJS、不依赖 Electron。

const fs = require('node:fs');
const path = require('node:path');

const CATALOG_PATH = '/codeAgentPro/chat/modles';
const CACHE_FILE = 'model-catalog.json';
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// 目录拉不到、也没有缓存时（新装、断网）用的兜底：2026-11-06 起一直在用、真机验证过的两个模型。
const BUILTIN = Object.freeze([
  Object.freeze({ id: 'GLM-5.2-WX', label: 'GLM-5.2-WX', menuId: 'GLM-5.2-WX-Auto', input: 169984, output: 32768 }),
  Object.freeze({ id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash', menuId: 'deepseek-v4.1-flash-1017', input: 344064, output: 65536 }),
]);
// 按模型维护的能力表。目录里没有「是否支持思考」这一项，只能按家族定：
// GLM-5.2-WX、deepseek-v4.1-flash-1017 的 thinking + reasoning_effort=high 已在黄区实测（11-06）；同家族的新版本沿用同一协议。
// 其他家族（Qwen 等）不发思考参数，避免上游因为不认识这两个字段报错——思考关掉，回答照常。
const FAMILIES = Object.freeze([
  { family: 'glm', test: /glm/i, thinking: true },
  { family: 'deepseek', test: /deepseek|(^|[^a-z])ds([^a-z]|$)/i, thinking: true },
  { family: 'qwen', test: /qwen/i, thinking: false },
  { family: 'kimi', test: /kimi/i, thinking: false },
  { family: 'minimax', test: /minimax/i, thinking: false },
]);
const text = v => (typeof v === 'string' ? v.trim() : '');
const num = v => (Number.isSafeInteger(v) && v > 0 ? v : null);
function familyOf(name) { const hit = FAMILIES.find(f => f.test.test(String(name || ''))); return hit ? hit.family : ''; }
// 5.3、5-3、v4.1 都认；没有版本号返回 ''。
function versionOf(name) {
  const m = /(?:^|[^0-9])(\d+)[.-](\d+)(?=$|[^0-9])/.exec(String(name || '').replace(/^.*?(glm|deepseek|qwen|kimi|minimax)[-_ ]?v?/i, ' '));
  return m ? `${Number(m[1])}.${Number(m[2])}` : '';
}
const cmpVersion = (a, b) => { const [a1, a2] = a.split('.').map(Number), [b1, b2] = b.split('.').map(Number); return a1 - b1 || a2 - b2; };
function capabilities(id) {
  const family = familyOf(id), hit = FAMILIES.find(f => f.family === family);
  return { family, thinking: hit ? hit.thinking : false };
}
// 菜单名去掉 -Auto 和括号里的线路名，当显示名：GLM-5.2-WX-Auto → GLM-5.2-WX；GLM-5.3-Auto(Volcano-MaaS) → GLM-5.3（Volcano-MaaS）。
function labelOf(menuName) {
  const raw = text(menuName); const m = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(raw);
  const base = (m ? m[1] : raw).replace(/-auto$/i, '');
  return m && m[2] ? `${base}（${m[2]}）` : base;
}

// 部分自动路由的分层列表以 JSON 文本放在菜单配置里，只认模型标识及层级。
function nestedRoutes(entry) {
  const raw = entry.customConfig?.route_models;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const rows = JSON.parse(raw);
    return Array.isArray(rows) ? rows.map(r => ({ modelId: r?.model_id, modelLevel: r?.model_level })) : [];
  } catch { return []; }
}

/** 目录接口的原始回答 → [{ id, label, menuId, input, output, family, thinking }]，按目录顺序、id 去重。 */
function parseCatalog(data, { includeRoutes = false } = {}) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data
    : includeRoutes && Array.isArray(data?.models) ? data.models : null;
  if (!list) throw Object.assign(new Error('CATALOG_SHAPE_INVALID'), { code: 'CATALOG_SHAPE_INVALID' });
  const out = [], seen = new Set(), routes = [];
  const usable = id => SAFE_ID.test(id) && !/^\d+$/.test(id) && !/-auto(\(|$)/i.test(id);
  function add(entry, src, menuId, routeOnly = false) {
    const id = text(src.modelId);
    const key = id.toLowerCase();
    if (!SAFE_ID.test(id) || (includeRoutes && !usable(id)) || seen.has(key)) return;
    seen.add(key);
    const input = num(src.input) || num(entry.input), output = num(src.output) || num(entry.output);
    let textOnly = null; // 未标注能力不能推断为纯文字。仅供展示。
    try {
      const raw = src.modalities ?? entry.modalities;
      const mod = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(mod?.input) && mod.input.length) textOnly = !mod.input.some(x => String(x || '').trim().toLowerCase() === 'image');
    } catch { /* 保持未知 */ }
    const contextWindow = num(src.context) || num(entry.context);
    out.push({ id, label: labelOf(text(entry.name) || menuId), menuId, input, output, contextWindow, textOnly,
      ...(routeOnly ? { routeOnly: true } : {}), ...capabilities(id) });
  }
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const menuId = text(entry.modelId) || (includeRoutes ? text(entry.id) || text(entry.name) : '');
    const children = Array.isArray(entry.routModels) ? entry.routModels.filter(c =>
      c && (includeRoutes ? usable(text(c.modelId)) : SAFE_ID.test(text(c.modelId)))) : [];
    if (includeRoutes) {
      for (const child of nestedRoutes(entry)) if (usable(text(child.modelId))) children.push(child);
      for (const child of children) routes.push(child);
    }
    if (!menuId || /^\d+$/.test(menuId)) continue;
    const main = children.find(c => text(c.modelLevel).toLowerCase() === 'large') || children[0] || null;
    if (!main && /-auto(\(|$)/i.test(menuId)) continue;
    add(entry, main || (entry.modelId ? entry : { ...entry, modelId: menuId }), menuId);
  }
  // 同一个模型可能另有独立菜单，先保留其名称与能力。分流项不继承父菜单的图片或上下文能力。
  for (const child of routes) add(child, child, text(child.modelId), true);
  return out;
}

// ---------------------------------------------------------------- 缓存文件（反代写、Hub 读）
// <数据目录>/company-model-proxy/model-catalog.json：{ schema, at, accounts: { <账号 id>: { at, models: [...] } } }
// 账号 id 是号池的内部编号（或 personal），不含工号、名字。
function cacheFile(dataDir) { return path.join(dataDir, 'company-model-proxy', CACHE_FILE); }
function readCache(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(dataDir), 'utf8'));
    if (!raw || raw.schema !== 1 || !raw.accounts || typeof raw.accounts !== 'object') return null;
    return raw;
  } catch { return null; }
}
function writeCache(dataDir, cache) {
  const file = cacheFile(dataDir); fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), 'utf8');
  try { fs.renameSync(tmp, file); } catch (error) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw error; }
}
// 目录里的菜单名就是上游名（如 deepseek-v4.1-flash-1017）时，沿用以前界面上的好读名字（DeepSeek V4.1 Flash）。
function friendlyLabel(m) {
  const known = BUILTIN.find(b => b.id === m.id);
  return known && (!m.label || m.label === m.id) ? known.label : (m.label || m.id);
}
/** 各账号目录的并集（个人号在前）；一个都没有时用兜底。 */
function unionModels(cache) {
  const out = [];
  const ids = cache && cache.accounts ? Object.keys(cache.accounts).sort((a, b) => (a === 'personal' ? -1 : b === 'personal' ? 1 : 0)) : [];
  const seen = new Set();
  const all = ids.flatMap(id => cache.accounts[id]?.models || []);
  for (const m of [...all.filter(m => !m?.routeOnly), ...all.filter(m => m?.routeOnly)]) {
    if (typeof m?.id !== 'string' || !SAFE_ID.test(m.id) || seen.has(m.id.toLowerCase())) continue;
    seen.add(m.id.toLowerCase());
    out.push({ ...m, label: friendlyLabel(m), ...capabilities(m.id) });
  }
  return out.length ? out : BUILTIN.map(m => ({ ...m, textOnly: null, ...capabilities(m.id) }));
}
function modelsFor(dataDir) { return unionModels(readCache(dataDir)); }
// 本机拉到过目录没有。没有时 modelsFor 给的是内置的两个，只够列选项，不能用来判断某个型号下没下架。
function hasCatalog(dataDir) {
  const accounts = dataDir ? readCache(dataDir)?.accounts : null;
  return !!accounts && Object.values(accounts).some(a => Array.isArray(a?.models) && a.models.some(m => typeof m?.id === 'string' && SAFE_ID.test(m.id)));
}
// 目录明确声明能收图片的模型（textOnly === false）；旧缓存没这个字段、内置兜底均不标记（Issue #191）。
function seesImages(models, id) {
  const want = text(id).toLowerCase();
  return !!want && Array.isArray(models) && models.some(m => m && String(m.id || '').toLowerCase() === want && m.textOnly === false);
}

// ---------------------------------------------------------------- 客户端给的名字 → 上游模型
// 顺序：精确 id → 菜单名 / 显示名 → 同家族同版本 → 同家族（只往新版本换，且要求的版本比目录里最新的还新时报错）→ 默认模型。
// 不认识的名字（如 Claude Code 后台用的 claude-haiku-*）落到默认模型，和以前一样。
// 以前任何带 glm 的名字都落到 GLM-5.2-WX：用户要 5.3 也悄悄给 5.2。现在要的版本没有就明说（error.code = MODEL_NOT_IN_CATALOG）。
function unavailable(name, ids) {
  throw Object.assign(new Error('公司模型里没有 ' + name + '（当前可用：' + ids.slice(0, 12).join('、') +
    (ids.length > 12 ? ' 等' : '') + '）。请刷新模型列表或重新选择。'), { code: 'MODEL_NOT_IN_CATALOG', status: 422, notSent: true });
}

// 公司 API 的目录按 ID 选取。不要把一次明确的型号选择改成另一个型号。
// 无目录时保留已配置的 ID 交给上游校验；框架自己的后台别名仍按默认值处理。
function gatewayChoice(name, ids, fallback) {
  const value = text(name);
  if (!value || /^default$/i.test(value)) return fallback;
  if (!ids.length) return value;
  const exact = ids.find(id => id.toLowerCase() === value.toLowerCase());
  if (exact) return exact;
  if (familyOf(value)) unavailable(value, ids);
  return fallback;
}

// 框架自己带来的名字（Claude Code 后台的 haiku、Codex 的默认 gpt 等），不是用户选的公司型号：换成默认模型不算「下架」，也不提示。
const FRAMEWORK_NAME = /^(?:default|auto|inherit|best|opus|sonnet|haiku|fable|opusplan)(?:$|\[)|claude|codex|gemini|(?:^|[^a-z0-9])(?:gpt|o\d)(?:[^a-z]|$)/i;
const isFrameworkName = name => FRAMEWORK_NAME.test(text(name));

// 型号下架后替它挑同线路可用的一个：同版本 → 同家族更新的版本 → 同家族版本最高的 → 该线路默认（defaultId，没给用 defaultModel）。
// 只负责挑，不抛错；要不要接受替换、要不要提示由调用方定。
function closestModel(name, models, defaultId = '') {
  const all = Array.isArray(models) && models.length ? models : unionModels(null);
  const family = familyOf(name), isSame = m => !!family && (familyOf(m.id) === family || familyOf(m.menuId) === family);
  // 分流用的小模型只在同家族没有正式菜单时才考虑。
  const primary = all.filter(m => !m.routeOnly);
  const list = primary.some(isSame) || !all.some(isSame) ? (primary.length ? primary : all) : all;
  const same = list.filter(isSame);
  if (!same.length) return ((defaultId && all.find(m => m.id === defaultId)) || defaultModel(all)).id;
  try { return resolveModel(name, same, '').id; }
  catch (error) {
    if (error.code !== 'MODEL_NOT_IN_CATALOG') throw error;
    // 要的版本比现有的都新：取同家族里版本最高的。
    const version = m => versionOf(m.id) || versionOf(m.menuId) || '0.0';
    return same.reduce((a, b) => (cmpVersion(version(b), version(a)) > 0 ? b : a)).id;
  }
}

// 只对没有精确 ID/菜单匹配的简写做此检查。目录里声明的菜单名可直接映射到内部 ID。
function fitsSelection(name, m) {
  const version = versionOf(name);
  if (version && version !== (versionOf(m.id) || versionOf(m.menuId))) return false;
  const words = value => String(value || '').toLowerCase().split(/[^a-z0-9]+/);
  const pins = words(name).filter(w => /^(?:flash|pro|air|lite|light|mini|nano|turbo|ultra|plus|max|coder|vl|wx|r\d+|\d+b|\d{4,8})$/.test(w));
  const have = new Set([...words(m.id), ...words(m.menuId)]);
  return pins.every(p => have.has(p));
}
function resolveModel(name, models, defaultId, { strict = false } = {}) {
  const want = text(name), lower = want.toLowerCase();
  const list = Array.isArray(models) && models.length ? models : unionModels(null);
  const fallback = (defaultId && list.find(m => m.id === defaultId)) || defaultModel(list);
  if (!want) return { id: fallback.id, how: 'default' };
  const exact = list.find(m => m.id.toLowerCase() === lower);
  if (exact) return { id: exact.id, how: 'exact' };
  const strip = v => String(v || '').toLowerCase().replace(/\s*[(（].*$/, '').replace(/-auto$/, '');
  const byMenu = list.find(m => [m.menuId, m.label].some(v => v && (String(v).toLowerCase() === lower || strip(v) === strip(want))));
  if (byMenu) return { id: byMenu.id, how: 'menu' };
  const family = familyOf(want);
  if (!family) return { id: fallback.id, how: 'default' };
  const same = list.filter(m => (familyOf(m.id) === family || familyOf(m.menuId) === family)
    && (!strict || fitsSelection(want, m)));
  if (strict && !same.length) unavailable(want, list.map(m => m.id));
  const version = versionOf(want);
  if (!same.length) {
    const error = new Error(`公司模型里没有 ${want}（当前可用：${list.map(m => m.id).join('、')}）`);
    throw Object.assign(error, { code: 'MODEL_NOT_IN_CATALOG', status: 422 });
  }
  if (!version) return { id: same[0].id, how: 'family' };
  const withVersion = same.map(m => ({ m, v: versionOf(m.id) || versionOf(m.menuId) })).filter(x => x.v);
  if (!withVersion.length) return { id: same[0].id, how: 'family' }; // 目录里这一家都不带版本号：认不出新旧，用这一家
  // 同版本有几个变体（flash / pro…）时，挑和要的名字共用词最多的那个，不默认第一个。
  const words = v => new Set(String(v || '').toLowerCase().split(/[^a-z]+/).filter(w => w.length > 1 && !familyOf(w)));
  const wanted = words(want);
  const score = m => [...words(m.id + ' ' + (m.menuId || ''))].filter(w => wanted.has(w)).length;
  const dateTag = m => {
    const matches = [...String(m.id || '').matchAll(/(?:^|[^a-z0-9])(\d{4}|\d{6}|\d{8})(?=$|[^a-z0-9])/gi)];
    if (!matches.length) return null;
    const raw = matches[matches.length - 1][1];
    const hasYear = raw.length === 6 || raw.length === 8;
    const ymd = raw.length === 8 ? Number(raw) : raw.length === 6 ? 20000000 + Number(raw) : 0;
    const mmdd = raw.length === 4 ? Number(raw) : Number(raw) % 10000;
    return { hasYear, ymd, mmdd };
  };
  const newerDateTag = (b, a) => {
    const tb = dateTag(b), ta = dateTag(a);
    if (!tb) return false;
    if (!ta) return true;
    if (tb.hasYear && ta.hasYear) return tb.ymd > ta.ymd;
    return tb.mmdd > ta.mmdd;
  };
  const best = xs => xs.reduce((a, b) => {
    const sa = score(a.m), sb = score(b.m);
    if (sb !== sa) return sb > sa ? b : a;
    return newerDateTag(b.m, a.m) ? b : a;
  });
  const sameVersion = withVersion.filter(x => x.v === version);
  if (sameVersion.length) return { id: best(sameVersion).m.id, how: 'version' };
  const newer = withVersion.filter(x => cmpVersion(x.v, version) > 0).sort((a, b) => cmpVersion(a.v, b.v));
  if (newer.length) { const next = newer.filter(x => x.v === newer[0].v); return { id: best(next).m.id, how: 'retired-upgrade' }; }
  const error = new Error(`公司模型里没有 ${want}（当前可用：${list.map(m => m.id).join('、')}）`);
  throw Object.assign(error, { code: 'MODEL_NOT_IN_CATALOG', status: 422 });
}
// 默认模型（不认识的名字、Claude Code 后台小请求都落到它）：目录里有 GLM-5.2-WX 就一直是它（11-06 起验证过、以前的默认），
// 不因为目录顺序变了就悄悄换；没有就取版本最高的 GLM，再没有取目录第一个。
function defaultModel(models) {
  const all = Array.isArray(models) && models.length ? models : unionModels(null);
  const primary = all.filter(m => !m.routeOnly);
  const list = primary.length ? primary : all;
  const keep = list.find(m => m.id === BUILTIN[0].id);
  if (keep) return keep;
  const glm = list.filter(m => familyOf(m.id) === 'glm' || familyOf(m.menuId) === 'glm')
    .map(m => ({ m, v: versionOf(m.id) || versionOf(m.menuId) || '0.0' })).sort((a, b) => cmpVersion(b.v, a.v));
  return glm.length ? glm[0].m : list[0];
}

module.exports = { CATALOG_PATH, CACHE_FILE, BUILTIN, SAFE_ID, parseCatalog, capabilities, familyOf, versionOf, labelOf,
  cacheFile, readCache, writeCache, unionModels, modelsFor, hasCatalog, seesImages, resolveModel, gatewayChoice, closestModel, isFrameworkName, unavailable, defaultModel };
