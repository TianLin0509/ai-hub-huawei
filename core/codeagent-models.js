'use strict';
// 公司 CodeAgent 的模型身份：Hub 请求的模型 ≠ CLI 实际用的模型时，以实际为准。
//
// 2026-10-13 公司真机：同事有 DeepSeek 权限、没有 GLM 权限，Hub 按默认带 --model GLM-5.2-WX-Auto 启动，
// CodeAgent 实际用的是 deepseek0731… 这类内部名；卡片（读原生记录里每条回答的 model）是对的，
// 输入框下方和侧栏仍按 Hub 请求的 GLM 显示，头像也一律是 GLM。原因有三：
//   1. 模型名单写死 GLM / MiniMax，不认识的名字（含 deepseek…）被归一成 GLM 再传给 --model；
//   2. 会话的当前模型只记 Hub 请求的那个，从不按回答里的真实模型校正；
//   3. 头像与侧栏图标只看会话类型 codeagent，不看模型。
// 这里集中：模型名是否可以安全地传给命令行、属于哪家（定头像与图标）、显示名，
// 以及收到一条回答后会话模型该怎么改。公司内部模型名的完整列表未知，所以不靠名单校验，
// 只校验字符；实际见过的模型名记在 Hub 数据目录，供下次新建会话时选择。
const fs = require('fs');
const path = require('path');
const { isSafeModelId } = require('./model-id');

const KNOWN = Object.freeze([
  { id: 'GLM-5.2-WX-Auto', label: 'GLM-5.2 Auto' },
  { id: 'MiniMax-M2.7', label: 'MiniMax M2.7' },
]);
const DEFAULT_MODEL = KNOWN[0].id;
const OBSERVED_FILE = 'codeagent-models.json';
const OBSERVED_LIMIT = 24;

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// 别的 CLI 的模型名（从 Claude / Codex 等会话带过来的设置）不是 CodeAgent 的，回到默认。
// 2026-10-13 用户确认：Qwen（含 Qwen3.6-27B-CodeAgent-VL）是他用过的另一个 harness 的模型，不是 CodeAgent 的，
// 即使出现在 .cac.json 里也不认。
const OTHER_CLI_MODEL = /^(?:claude-|fable|opus|sonnet|haiku|gpt-|o\d|gemini|kimi|qwen|chatgpt-web)/i;

// 已知模型按名单的大小写；其余安全的名字原样保留（公司内部名大小写敏感与否未知，不改它）。
function normalizeModel(value) {
  const id = clean(value);
  if (!isSafeModelId(id) || OTHER_CLI_MODEL.test(id)) return DEFAULT_MODEL;
  const known = KNOWN.find(option => option.id.toLowerCase() === id.toLowerCase());
  return known ? known.id : id;
}

// 哪家的模型：决定头像和侧栏图标。认不出的返回空串，界面沿用 CodeAgent 默认的样子。
function modelFamily(value) {
  const id = clean(value).toLowerCase();
  if (!id) return '';
  if (id.includes('deepseek')) return 'deepseek';
  if (id.includes('minimax')) return 'minimax';
  if (id.includes('glm') || id.includes('zhipu') || id.includes('chatglm')) return 'glm';
  if (id.includes('qwen')) return 'qwen';
  return '';
}

// ---------------------------------------------------------------- 本机 CodeAgent 配置里的模型
// 2026-10-13 公司探测：~/.cac/settings.json 的 model 是默认模型，.cac.json 的 tieredModelConfig / tierModelParams /
// modelParam 里列着这台电脑能用的模型（例如 GLM-5.2-WX、MiniMax-M2.7-CodeAgentCLI），
// 每个人的权限不同，列表也不同。只看键名带 model 的那几段（不碰 projects / history 里的聊天记录），
// 收集长得像模型名的字符串（厂商名 + 至少一个数字）。
// 2026-10-13 公司真机：.cac.json 里还存着各项目的历史（几千个会话），超过原来的 8 MB 上限被整个跳过，
// 启动中心只剩内置的两个模型 + 见过的模型。上限放到 64 MB，按 (路径, 修改时间, 大小) 缓存解析结果；
// 超上限或 JSON 读不懂时，退回在原始文本里找：键名含 model 的键后面约 4000 字符内、单独成串的模型名。
// 只认 CodeAgent 自家的三家（GLM / DeepSeek / MiniMax）；Qwen、Kimi 是别的 CLI 的模型（见 OTHER_CLI_MODEL）。
const CONFIG_MODEL_NAME = /^(?:glm|deepseek|minimax).*\d/i;
const CONFIG_MAX_BYTES = 64 * 1024 * 1024;
const CONFIG_SCAN_WINDOW = 4000;
const configFileCache = new Map();

// 原始文本扫描：只认没被反斜杠转义的键（聊天记录里的 JSON 字符串是转义过的 \"model\"，不算），
// 只收前后都是引号、单独成串的模型名（聊天里「试试 GLM-9.9」这种夹在句子里的不算）。
function scanModelNamesInText(text, out) {
  const keyRe = /"((?:[^"\\]|\\.)*)"\s*:/g;
  const nameRe = /(?<!\\)"([^"\\]+)"/g;
  let m;
  while ((m = keyRe.exec(text)) && out.size <= 60) {
    if (m.index > 0 && text[m.index - 1] === '\\') continue;
    if (!/model/i.test(m[1]) || m[1].includes('\\')) continue;
    const windowText = text.slice(keyRe.lastIndex, keyRe.lastIndex + CONFIG_SCAN_WINDOW);
    for (const n of windowText.matchAll(nameRe)) if (CONFIG_MODEL_NAME.test(n[1]) && isSafeModelId(n[1])) out.add(n[1]);
  }
}

function readConfigFile(full, fsModule) {
  const stat = fsModule.statSync(full);
  const cached = configFileCache.get(full);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result;
  const text = String(fsModule.readFileSync(full, 'utf8')).replace(/^﻿/, '');
  const names = new Set();
  let data = null;
  if (stat.size <= CONFIG_MAX_BYTES) { try { data = JSON.parse(text); } catch { data = null; } }
  if (data) collectModelNames(data, false, names);
  else scanModelNamesInText(text, names);
  const rawDefault = data && isSafeModelId(data.model) ? String(data.model).trim() : '';
  const defaultModel = /^default$/i.test(rawDefault) ? '' : rawDefault;
  const result = { names: [...names], defaultModel, parsed: !!data, enterprise: data ? enterpriseModels(data) : null,
    enterpriseRank: data ? (enterpriseOptionEntry(data) || { rank: -1 }).rank : -1,
    windows: data ? enterpriseWindows(data) : {} };
  configFileCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  return result;
}

// 2026-10-13 公司真机：可用模型清单在 .cac.json 的 enterpriseModelOptionsCache 里；缓存类的值有时是
// 再编码过一次的 JSON 文本，按 JSON 再解一层再找。
// 2026-10-13 公司真机第二轮排查：.cac.json 的 enterpriseModelOptionsCache 就是 CodeAgent 自己给这个账号的模型清单，
// 每项一个 value（用户的账号只有 GLM-5.2-WX-Auto 与 MiniMax-M2.7）。GLM-5.2-WX、Qwen3.6-27B-CodeAgent-VL 只是
// GLM Auto 那一项里的分档配置（tieredModelConfig），不能单独选；之前在模型段里见名就收，把它们也列了出来。
// 有这份清单时只认清单里的 value；没有（老版本 CodeAgent）才退回在模型段里找名字。
// 2026-10-28 同事 1.2615.02.02 自检报告：没有 enterpriseModelOptionsCache，清单在 enterpriseModelOptionsCacheV3_5（base64 编码的 JSON），
// 同文件还有 enterpriseModelOptionsCacheV2 / enterpriseModelOptionsNewCache。按「越新越先」取清单；值可能是数组、JSON 文本或 base64 的 JSON。
const ENTERPRISE_KEYS = ['enterpriseModelOptionsCacheV3_5', 'enterpriseModelOptionsCacheV2', 'enterpriseModelOptionsNewCache', 'enterpriseModelOptionsCache'];
function parseOptionJson(text) {
  // 2026-11-22 真机：新版缓存的清单数组后带 End。只剥这个已知尾标，其他坏数据仍按解析失败处理。
  return JSON.parse(text.trim().replace(/\]\s*End\s*$/, ']'));
}
function decodeOptionList(value, depth = 0) {
  if (Array.isArray(value)) return value;
  if (depth > 3 || value == null) return null;
  if (typeof value === 'object') {
    for (const key of ['options', 'models', 'data', 'list', 'items', 'value']) { const inner = decodeOptionList(value[key], depth + 1); if (inner) return inner; }
    return null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  try { return decodeOptionList(parseOptionJson(text), depth + 1); } catch { /* 不是 JSON，试 base64 */ }
  if (/^[A-Za-z0-9+/=_\s-]+$/.test(text)) {
    try { return decodeOptionList(parseOptionJson(Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')), depth + 1); } catch { /* 解不开就算没有 */ }
    // 2026-10-29 公司真机（Q-1029-12）：V3_5 是两段 base64 拼在一起——前段解出来是版本标签，
    // 后段才是清单。Node 解 base64 遇到中间的 = 就停，整段解只得到标签。按 = 结尾切段，逐段解，取能解出清单的那段。
    const segments = text.replace(/\s+/g, '').split(/(?<==)(?=[A-Za-z0-9+/_-])/);
    for (const segment of segments.length > 1 ? segments : []) {
      try {
        const inner = decodeOptionList(parseOptionJson(Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')), depth + 1);
        if (inner) return inner;
      } catch { /* 这一段不是清单 */ }
    }
  }
  return null;
}
function enterpriseOptionList(data) {
  const found = enterpriseOptionEntry(data);
  return found ? found.list : null;
}
// rank：ENTERPRISE_KEYS 里的位置，越小存法越新。两个文件都有清单时按它比新旧（configuredModels、contextWindowFor）。
function enterpriseOptionEntry(data) {
  if (!data || typeof data !== 'object') return null;
  // 新字段存在但解不开时仍保留它的优先级，不能用升级前的旧字段冒充当前账号权限。
  for (const [rank, key] of ENTERPRISE_KEYS.entries()) {
    if (data[key] != null) return { list: decodeOptionList(data[key]), rank };
  }
  return null;
}
function enterpriseModels(data) {
  const list = enterpriseOptionList(data);
  if (!Array.isArray(list)) return null;
  const ids = [];
  for (const item of list.slice(0, 100)) {
    const id = clean(typeof item === 'string' ? item : item && (item.value || item.model || item.id));
    if (!isSafeModelId(id) || /^default$/i.test(id) || OTHER_CLI_MODEL.test(id)) continue;
    if (!ids.some(other => other.toLowerCase() === id.toLowerCase())) ids.push(id);
  }
  return ids.length ? ids : null;
}

// 账号清单里每个模型的上下文上限（contextWindow，公司真机：GLM-5.2-WX-Auto 202752、MiniMax-M2.7 192000）。
function enterpriseWindows(data) {
  const list = enterpriseOptionList(data);
  const windows = {};
  if (!Array.isArray(list)) return windows;
  for (const item of list.slice(0, 100)) {
    const id = clean(item && typeof item === 'object' ? (item.value || item.model || item.id) : '');
    const size = Number(item && item.contextWindow);
    if (isSafeModelId(id) && Number.isFinite(size) && size >= 1000) windows[id.toLowerCase()] = Math.round(size);
  }
  return windows;
}

function collectModelNames(node, inModelSection, out, depth = 0) {
  if (depth > 8 || out.size > 60 || node == null) return;
  if (typeof node === 'string') {
    const text = node.trim();
    if (inModelSection && CONFIG_MODEL_NAME.test(text) && isSafeModelId(text)) out.add(text);
    else if (inModelSection && /^[[{]/.test(text) && text.length <= 256 * 1024) {
      let inner = null;
      try { inner = JSON.parse(text); } catch { inner = null; }
      if (inner && typeof inner === 'object') collectModelNames(inner, true, out, depth + 1);
    }
    return;
  }
  if (Array.isArray(node)) { for (const item of node.slice(0, 200)) collectModelNames(item, inModelSection, out, depth + 1); return; }
  if (typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (/^(projects|history|messages|tipsHistory)$/i.test(key)) continue;
    const section = inModelSection || /model/i.test(key);
    if (section && CONFIG_MODEL_NAME.test(key) && isSafeModelId(key)) out.add(key);
    collectModelNames(value, section, out, depth + 1);
  }
}

// authoritative=true：模型来自 CodeAgent 自己的账号清单（enterpriseModelOptionsCache 及其新版字段，见 ENTERPRISE_KEYS），界面只列这些。
function configuredModels(configDir, fsModule = fs) {
  if (!configDir) return { models: [], defaultModel: '', authoritative: false };
  const names = new Set();
  let defaultModel = '';
  let enterprise = null;
  // 个人默认目录 ~/.cac：CodeAgent 不带配置目录变量启动时，账号状态写在用户目录根下的 ~/.cac.json（同 Claude Code 的 ~/.claude.json），
  // 同事 1.2615.02.02 的模型清单就只在那里（~/.cac/.cac.json 只有 4 个键）。
  // 两个文件都有清单时取存法更新的（ENTERPRISE_KEYS 越靠前越新），一样新才用目录里的。2026-10-29 公司真机（Q-1029-12）：
  // ~/.cac/.cac.json 还留着老版本写的 enterpriseModelOptionsCache（GLM + MiniMax），新清单在 ~/.cac.json 的 V3_5，
  // 原来「目录里有就不看根下」一直读到旧清单。
  const files = [path.join(configDir, 'settings.json'), path.join(configDir, '.cac.json')];
  if (path.basename(path.resolve(configDir)).toLowerCase() === '.cac') files.push(path.join(path.dirname(path.resolve(configDir)), '.cac.json'));
  let enterpriseRank = Infinity;
  for (const full of files) {
    const file = path.basename(full);
    try {
      const result = readConfigFile(full, fsModule);
      if (file === 'settings.json' && result.defaultModel) defaultModel = result.defaultModel;
      if (result.enterpriseRank >= 0 && result.enterpriseRank < enterpriseRank) { enterprise = result.enterprise; enterpriseRank = result.enterpriseRank; }
      for (const name of result.names) names.add(name);
    } catch { /* 没有或读不了就跳过 */ }
  }
  if (enterprise) return { models: enterprise, defaultModel, authoritative: true };
  if (defaultModel) names.add(defaultModel);
  return { models: [...names], defaultModel, authoritative: false };
}

function modelLabel(value) {
  const id = clean(value);
  const known = KNOWN.find(option => option.id.toLowerCase() === id.toLowerCase());
  return known ? known.label : id;
}

function isCodeAgentSession(session) {
  return /^codeagent(?:-resume)?$/.test(String(session && session.kind || ''));
}

// 沿用 CodeAgent 当前模型、又不知道预计模型时的显示名（session-manager）。
const PLACEHOLDER_LABEL = 'CodeAgent 当前模型';
// 会话的显示名是不是「没有具体模型」：没有 id，显示名为空或是占位。
function isPlaceholderModel(model) {
  if (!model || typeof model !== 'object') return true;
  if (clean(model.id)) return false;
  const label = clean(model.displayName);
  return !label || label === PLACEHOLDER_LABEL;
}
// Hub 启动时休眠 CodeAgent 会话的显示模型（renderer 加载休眠会话）。2026-10-18 用户反馈 v2.1.11：存下的当前模型为空时
// 以前拿模型清单第一项（GLM-5.2-WX-Auto）顶上，DS 号的会话被标成 GLM。现在：
//   - 存了当前模型：用它；但它和上一轮回答里的实际模型不是同一家、又不是本次明确选的（codeagentModelPick），以实际为准；
//   - 没存：用上一轮回答里的实际模型；也没有就显示占位「CodeAgent 当前模型」。不拿清单第一项顶。
// 返回 { id, displayName }；id 只在本来就存了具体模型时非空（实际模型只作显示名，内部模型仍按原来的空值）。
function dormantDisplayModel(meta) {
  const saved = meta && meta.currentModel && typeof meta.currentModel === 'object' ? meta.currentModel : null;
  const actual = clean(meta && meta.codeagentActualModel);
  const savedId = clean(saved && saved.id);
  if (savedId) {
    // 选的是 Auto（会分流到别家），或启动没切成、先用当前模型发出的：所选仍是用户的，实际作答的另有一行显示。
    // 会话固定的、或用户选过的就是它（界面换了模型却仍由旧模型作答 #3118），也以所选为准。
    const picked = [meta.fixedModel, meta.codeagentUserModel].some(id => clean(id).toLowerCase() === savedId.toLowerCase());
    const conflict = actual && isSafeModelId(actual) && meta.codeagentModelPick !== true && !picked && !isAutoModel(savedId) && !meta.codeagentPickFallback
      && savedId.toLowerCase() !== actual.toLowerCase() && modelFamily(savedId) !== modelFamily(actual);
    return conflict ? { id: actual, displayName: modelLabel(actual) } : { ...saved };
  }
  if (actual && isSafeModelId(actual)) return { id: '', displayName: modelLabel(actual) };
  const label = clean(saved && saved.displayName);
  return { id: '', displayName: label || PLACEHOLDER_LABEL };
}

// 定头像 / 侧栏图标用的模型：当前模型；CodeAgent 当前模型还空着（沿用默认、第一轮回答前或刚恢复）时看上一轮回答里的实际模型。
function iconModelId(session) {
  const current = clean(session && session.currentModel && session.currentModel.id);
  if (current) return current;
  return isCodeAgentSession(session) ? clean(session.codeagentActualModel) : '';
}

// 收到一条回答（原生记录里的 model）后会话元数据怎么改。返回 null 表示不用改。
// - 记下实际模型 codeagentActualModel（界面提示用）；
// - 实际模型和请求的不是同一家（或认不出是同一家）：说明请求没生效（常见原因是没有该模型权限），
//   当前模型改成实际的那个，恢复会话时也按它启动；原来请求的记在 codeagentRequestedModel；
// - 同一家（例如 Auto 在大小模型间分流）：保留用户选的，避免 Auto 被钉成某个具体模型。
const pendingModelSwitches = new Map();
const pendingSettingsOnly = new Map();
function expectModelSwitch(sessionId, modelId, { settingsOnly = false, verbatim = false } = {}) {
  if (!sessionId) return;
  // verbatim：这个名字是会话下拉清单里列着的（含 qwen / kimi），原样核对，不再套「别的 CLI 模型」归一成默认 GLM（2026-12-17 审查 P1-3）。
  const id = verbatim ? clean(modelId) : normalizeModel(modelId);
  if (settingsOnly) pendingSettingsOnly.set(sessionId, { model: id, after: Date.now() });
  else pendingSettingsOnly.delete(sessionId);
  // Auto permits backend routing, but its selection still needs a freshness
  // barrier: the /model Stop hook may otherwise undo it using the prior answer.
  pendingModelSwitches.set(sessionId, { model: id, after: Date.now(), auto: isAutoModel(id) });
}

// 模型名里的版本号（家族名后面第一个「主版本.小版本」）：maas-glm-5-3-260814 → 5.3、GLM-5.2-WX-Auto → 5.2、deepseek-v4.1-flash → 4.1、
// qwen3.8-27b → 3.8、MiniMax-M2.7 → 2.7。主版本只认 1～2 位，deepseek0731 这类日期样的写法认不出就返回空（空的不参与判断）。
const FAMILY_TOKEN = { glm: 'glm', deepseek: 'deepseek', minimax: 'minimax', qwen: 'qwen' };
function modelVersion(value) {
  const id = clean(value).toLowerCase();
  const token = FAMILY_TOKEN[modelFamily(id)];
  const at = token ? id.indexOf(token) : -1;
  if (at < 0) return '';
  const match = /^[\s_.-]{0,2}[vm]?(\d{1,2})(?![\d])(?:[._-](\d{1,2})(?![\d]))?/.exec(id.slice(at + token.length));
  return match ? (match[2] ? `${Number(match[1])}.${Number(match[2])}` : String(Number(match[1]))) : '';
}
// 两个版本号是否算同一代：主版本不同、或两边都带小版本且小版本不同，才算换代。
// 只带主版本的一边（glm-5.1 的后端名 maas-glm-5-260814 只读出 5）和同主版本的任何小版本都算同一代，不判成换代。
function versionsDiffer(a, b) {
  const [majorA, minorA] = String(a || '').split('.'), [majorB, minorB] = String(b || '').split('.');
  if (!majorA || !majorB) return false;
  if (majorA !== majorB) return true;
  return minorA !== undefined && minorB !== undefined && minorA !== minorB;
}
const isAutoModel = value => /(?:^|[-_.(\s])auto(?:$|[-_.)\s(])/i.test(clean(value));

// 后台换了模型、回答里只有后端模型名（maas-glm-5-3-260814）时，对回这个号模型清单里的哪一项：
// 同一家、同版本号的候选里，CodeAgent 配置当前的默认模型（/model 回车会写它）优先，否则只有一个候选才算认出；认不出返回空。
function resolveObservedSwitch(actualId, { options = [], defaultModel = '' } = {}) {
  const id = clean(actualId), family = modelFamily(id), version = modelVersion(id);
  const ids = [...new Set((Array.isArray(options) ? options : []).map(option => clean(option && (option.id ?? option))).filter(isSafeModelId))];
  const exact = ids.find(other => other.toLowerCase() === id.toLowerCase());
  if (exact) return exact;
  const bare = value => value.split('/').pop().toLowerCase();
  const aliases = ids.filter(other => bare(other) === bare(id));
  if (aliases.length) return aliases.length === 1 ? aliases[0] : '';
  if (!family || !version) return '';
  const candidates = ids.filter(other => modelFamily(other) === family && modelVersion(other) && !versionsDiffer(modelVersion(other), version));
  const preferred = candidates.find(other => other.toLowerCase() === clean(defaultModel).toLowerCase());
  return preferred || (candidates.length === 1 ? candidates[0] : '');
}

// resolveSwitch(actualId)：可选，后台换模型时把实际模型对回清单里的一项（main.js 用 resolveObservedSwitch 接账号清单和默认模型）。
// terminalChoice（{ at, label, model }）：这个会话的原生记录里用户最近一次 /model 换成的模型（codeagent-terminal-model-choice.js）；label 是菜单里的名字，model 是对回账号清单的那一项，对不回为空。
function observeModel(session, value, { at = Date.now(), resolveSwitch = null, followActual = false, terminalChoice = null } = {}) {
  if (!isCodeAgentSession(session)) return null;
  const id = clean(value);
  if (!isSafeModelId(id)) return null;
  const sessionId = session.id || session.hubId;
  const pending = pendingModelSwitches.get(sessionId);
  const settingsOnly = pendingSettingsOnly.get(sessionId);
  // A local /model stop hook can still read the previous answer. It cannot
  // consume this request or replace the model before the next real answer.
  if (pending && (!Number.isFinite(at) || at < pending.after)) return null;
  if (settingsOnly && (!Number.isFinite(at) || at < settingsOnly.after)) return null;
  // 回答记录可能补上线路前缀；账号清单唯一对回所选项时，不误报切换失败。
  const observedMatches = wanted => {
    if (wanted.toLowerCase() === id.toLowerCase() || wanted.toLowerCase() === normalizeModel(id).toLowerCase()) return true;
    if (wanted.split('/').pop().toLowerCase() !== id.split('/').pop().toLowerCase() || typeof resolveSwitch !== 'function') return false;
    try { return clean(resolveSwitch(id)).toLowerCase() === wanted.toLowerCase(); } catch { return false; }
  };
  const settingsOnlyVerification = settingsOnly ? { requested: settingsOnly.model, actual: id,
    result: observedMatches(settingsOnly.model) ? 'match' : 'mismatch' } : null;
  pendingSettingsOnly.delete(sessionId);
  const current = session.currentModel && typeof session.currentModel === 'object' ? session.currentModel : {};
  const currentId = clean(session.fixedModel || current.id);
  const fields = {};
  if (session.codeagentActualModel !== id) fields.codeagentActualModel = id;
  const sameId = currentId.toLowerCase() === id.toLowerCase();
  const sameFamily = !!modelFamily(id) && modelFamily(id) === modelFamily(currentId);
  // 用户在终端里换得比 Hub 这次切换还晚：以终端里的为准。
  const picked = followActual && terminalChoice && terminalChoice.at > 0 && Number.isFinite(at) && at > terminalChoice.at
    && !(terminalChoice.at <= Math.max(pending?.after || 0, settingsOnly?.after || 0)) ? terminalChoice : null;
  const expected = picked || pending?.auto ? null : pending?.model;
  pendingModelSwitches.delete(sessionId);
  const switchMismatch = expected && !observedMatches(expected);
  // 用户选的模型只有用户自己能改（2026-12-24）。会话自己的记录里写着用户在终端里换成了清单里的哪个模型：不管这轮由谁作答，都跟着改。
  const same = (a, b) => !!clean(a) && clean(a).toLowerCase() === clean(b).toLowerCase();
  const inList = value => { try { return typeof resolveSwitch === 'function' ? clean(resolveSwitch(value)) : ''; } catch { return ''; } };
  const chosen = clean(picked?.model), label = chosen || clean(picked?.label);
  if (session.codeagentPickFallback && same(label, currentId)) fields.codeagentPickFallback = false;
  if (chosen && !same(chosen, currentId)) {
    Object.assign(fields, { actualModel: { id, launchModel: currentId || chosen, terminalSwitch: true }, currentModel: { id: chosen, displayName: modelLabel(chosen) },
        fixedModel: chosen, modelPinSource: 'cli', modelChange: null, modelSwitchConfirmedAt: picked.at, codeagentUserModel: chosen, codeagentBackendSwitch: null, ...(session.codeagentPickFallback ? { codeagentPickFallback: false } : {}) });
    return { fields, mismatch: null };
  }
  if (label && same(label, currentId)) fields.modelSwitchConfirmedAt = picked.at; // 换成的就是现在所选（启动时 Hub 替用户选的，或换走又换回）：处理过了
  // 用户在终端里换成的模型对不回账号清单（#678）：拿它启动会失败，所选不动；旁边写明实际在用的，也不报没生效。
  const offList = !!label && !chosen && !same(label.split(/\s+/)[0], currentId);
  // 其余情况：作答的不是所选，都只记实际作答的模型，不改所选（Auto 分流到别家、启动没切成先用当前模型发出、界面换了模型却仍由旧模型作答 #3118）。
  // 以前按「终端里换了」处理，会把会话文件和启动设置写回旧模型，重启又用旧模型。
  if (followActual && currentId && !sameId) {
    Object.assign(fields, require('./session-actual-model').actualModelFields(session, id, ''));
    // 清单外标记跟着这一轮重写：重启后又换回同一个、或接着换成另一个清单外模型，都不能沿用上一次的标记。
    if (offList ? fields.actualModel || !session.actualModel?.offList || session.actualModel.restarted : session.actualModel?.offList) fields.actualModel = { ...(fields.actualModel || { id, launchModel: session.actualModel?.launchModel || currentId }), ...(offList ? { offList: true } : {}) };
    if (session.codeagentBackendSwitch) fields.codeagentBackendSwitch = null;
    // 要提示「没生效」的只有两种：Hub 刚发起的切换没成；选的是具体模型、作答的是别家而且清单里也对不回（多半没权限或已下线）。
    const failed = switchMismatch ? expected : !offList && !session.codeagentPickFallback && !isAutoModel(currentId) && !sameFamily && !inList(id) ? currentId : '';
    if (failed) fields.codeagentRequestedModel = failed;
    return Object.keys(fields).length || settingsOnlyVerification ? { fields,
      mismatch: failed ? { requested: failed, requestedLabel: modelLabel(failed), actual: id, ...(switchMismatch ? { manualSwitch: true } : {}) } : null,
      ...(settingsOnlyVerification ? { settingsOnlyVerification } : {}) } : null;
  }
  let mismatch = null;
  let backendSwitch = null;
  // 2026-11-19 反馈（5.6.2 用户）：在后台（终端里 /model）把 maas-glm-5.2… 换成 GLM-5.3 后，回答已是 maas-glm-5-3-…，
  // 输入框下方的模型仍写旧的。原因是同一家一律当作 Auto 分流、保留原选择。具体模型（非 Auto）不会自己换代：
  // 同一家但版本号变了，就是用户换了模型——显示跟着改；能对回清单里的一项时连固定模型一起改，恢复会话也用它。
  // 跨家族同理（Issue #678，2026-12-08「后台已改成 GLM5.3，卡片还是 DeepSeek4.1」）：Hub 没发起切换、原来又不是 Auto 分流项，
  // 回答换成了另一家，只能是用户在后台换了模型，按同一套处理（对得回清单连固定模型一起改，对不回只改显示），不报「切换没有生效」。
  // 只认「这个会话之前已由原模型答过、Hub 也没有待核对的切换」：首轮就偏离（没权限 / 下线被 CLI 静默退回）、
  // 或 Hub 改设置后的切换还没核对（modelSwitchUnverified）时照旧报没生效、不改固定模型（审查 e007c714 P1-1）。
  // 首轮偏离时卡片仍照实显示实际模型（crossFamilyShown），只是保留「没生效」提示、不改固定模型。
  const answeredBefore = !!clean(session.codeagentActualModel) && modelFamily(clean(session.codeagentActualModel)) === modelFamily(currentId);
  const crossFamilyShown = !expected && !sameId && !sameFamily && !!modelFamily(id) && !!currentId && !isAutoModel(currentId);
  const crossFamilySwitch = crossFamilyShown && answeredBefore && !session.modelSwitchUnverified;
  const versionSwitch = crossFamilySwitch || (!expected && !sameId && sameFamily && !isAutoModel(currentId)
    && versionsDiffer(modelVersion(currentId), modelVersion(id)));
  // 同一次换代只记一次：对不回清单时固定模型不动，下一轮 currentId 仍是旧的固定模型，不拦会每轮重写会话信息、每轮记日志。
  const priorSwitch = session.codeagentBackendSwitch && typeof session.codeagentBackendSwitch === 'object' ? session.codeagentBackendSwitch : null;
  const alreadyNoted = versionSwitch && priorSwitch && clean(priorSwitch.from).toLowerCase() === currentId.toLowerCase()
    && clean(priorSwitch.actual).toLowerCase() === id.toLowerCase() && clean(current.id).toLowerCase() === id.toLowerCase();
  if (versionSwitch && !alreadyNoted) {
    let resolved = '';
    try { resolved = typeof resolveSwitch === 'function' ? clean(resolveSwitch(id)) : ''; } catch { resolved = ''; }
    if (resolved && isSafeModelId(resolved) && resolved.toLowerCase() !== currentId.toLowerCase()) {
      fields.currentModel = { id: resolved, displayName: modelLabel(resolved) };
      fields.codeagentUserModel = resolved;
      if (session.fixedModel) { fields.fixedModel = resolved; fields.modelPinSource = 'cli'; }
      if (priorSwitch) fields.codeagentBackendSwitch = null;
    } else if (!resolved || resolved.toLowerCase() !== currentId.toLowerCase()) {
      // 对不回清单：只把显示改成实际模型；固定模型不能换成后端名（拿它启动会失败）。记下这次换代（from＝当时的固定模型），
      // 恢复会话时由 session-model-pin 改用 CodeAgent 自己记着的默认模型（终端里 /model 会写它），不按旧固定模型撤掉用户的选择。
      fields.currentModel = { id, displayName: modelLabel(id) };
      fields.codeagentBackendSwitch = { from: currentId, actual: id, at: Number.isFinite(at) ? at : Date.now() };
      resolved = '';
    }
    if (fields.currentModel) backendSwitch = { from: currentId, to: fields.currentModel.id, resolved: !!resolved };
  } else if (alreadyNoted) {
    // 已记过的换代：什么都不改（codeagentActualModel 也没变），返回 null，不再写会话信息和日志。
  } else if (switchMismatch || !sameId && !sameFamily) {
    if (!session.fixedModel || crossFamilyShown) fields.currentModel = { id, displayName: modelLabel(id) };
    const requested = switchMismatch ? expected : currentId;
    if (requested) {
      fields.codeagentRequestedModel = requested;
      mismatch = { requested, requestedLabel: modelLabel(requested), actual: id,
        ...(session.fixedModel ? { fixedModel: session.fixedModel } : {}), ...(switchMismatch ? { manualSwitch: true } : {}) };
    }
  }
  // 后台又换回了原来的固定模型：上次记下的换代作废，免得休眠恢复时还按它放弃固定模型（审查 e007c714 P2-1）。
  if (sameId && priorSwitch && !('codeagentBackendSwitch' in fields)) fields.codeagentBackendSwitch = null;
  if (followActual) {
    // Keep an Auto/menu alias when it describes this backend. A backend-only
    // name cannot be used as a launch argument unless the account catalog maps it.
    let target = sameId || sameFamily && (isAutoModel(currentId) || !versionsDiffer(modelVersion(currentId), modelVersion(id))) ? currentId : '';
    if (typeof resolveSwitch === 'function' && (!target || !sameId && sameFamily && !isAutoModel(currentId))) {
      try {
        const resolved = clean(resolveSwitch(id));
        // 同版本别名仍沿用原显示；清单里的完整名称或去前缀名称明确相同时才跟随。
        if (!target || resolved && resolved.split('/').pop().toLowerCase() === id.split('/').pop().toLowerCase()) target = resolved;
      } catch { /* 对不回账号清单时保留原有别名。 */ }
    }
    Object.assign(fields, require('./session-actual-model').actualModelFields(session, id, target));
    if (target && target !== currentId) {
      fields.codeagentUserModel = target;
      fields.codeagentBackendSwitch = null;
      if (!switchMismatch) mismatch = null;
      else if (mismatch) { delete mismatch.fixedModel; mismatch.manualSwitch = true; }
    }
  }
  return Object.keys(fields).length || settingsOnlyVerification ? { fields, mismatch, ...(backendSwitch ? { backendSwitch } : {}), ...(settingsOnlyVerification ? { settingsOnlyVerification } : {}) } : null;
}

function mismatchNotice(mismatch) {
  if (!mismatch) return '';
  if (mismatch.fixedModel) return `会话仍固定 ${mismatch.fixedModel}，本轮实际回答使用 ${mismatch.actual}。请核对模型权限或手动重新选择模型。`;
  if (mismatch.manualSwitch) return `模型切换没有生效，实际仍是 ${mismatch.actual}`;
  return `选的是 ${mismatch.requestedLabel}，CodeAgent 实际用的是 ${mismatch.actual}（可能没有所选模型的权限）。`
    + '界面已按实际模型显示，之后恢复这个会话也用它；新建会话时请在模型下拉里改选有权限的模型。';
}

// ---------------------------------------------------------------- 见过的模型（本机）
function observedPath(dataDir) {
  return path.join(dataDir, OBSERVED_FILE);
}

function readObserved(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(observedPath(dataDir), 'utf8'));
    return (Array.isArray(raw && raw.models) ? raw.models : [])
      .filter(entry => entry && isSafeModelId(entry.id))
      .map(entry => ({ id: clean(entry.id), lastSeenAt: Number(entry.lastSeenAt) || 0 }));
  } catch { return []; }
}

// 只在出现新名字时写盘；同名只更新时间不写，避免每轮回答都改文件。
function recordObserved(dataDir, value, now = Date.now()) {
  const id = clean(value);
  if (!dataDir || !isSafeModelId(id)) return false;
  const models = readObserved(dataDir);
  if (models.some(entry => entry.id.toLowerCase() === id.toLowerCase())) return false;
  models.unshift({ id, lastSeenAt: now });
  const next = { schema: 1, models: models.slice(0, OBSERVED_LIMIT) };
  fs.mkdirSync(dataDir, { recursive: true });
  const file = observedPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

// ---------------------------------------------------------------- 模型菜单里实际能选的（按账号）
// 2026-10-16 公司真机第 9 轮：账号清单（.cac.json）列了 GLM-5.2-WX-Auto 和 MiniMax-M2.7，CodeAgent 自己的
// 模型菜单里却只有 GLM-5.2-WX-Auto，搜 MiniMax-M2.7 是「No results found」。菜单才是交互模式下真能选的，
// 只保存完整菜单；配置清单里的额外模型仍可进入真实菜单验证，界面标明尚未确认。
// The legacy machine-wide codeagent-menu-models.json has no account identity.
// Leave it untouched and ignore it rather than importing another account's menu.
const MENU_FILE = 'codeagent-account-menu-models.json';
// Only snapshots read after clipped-menu detection was fixed are complete evidence.
const MODEL_MENU_PARSER_VERSION = 2;
const staleMenusLogged = new Set();

function readMenuEntry(dataDir, key = 'personal') {
  if (!dataDir) return null;
  try {
    const raw = JSON.parse(require('./read-scope').readTextInScope(path.join(dataDir, MENU_FILE)));
    const entry = raw?.accounts?.[key];
    if (entry && entry.parserVersion !== MODEL_MENU_PARSER_VERSION) {
      const logKey = `${path.resolve(dataDir)}\0${key}`;
      if (!staleMenusLogged.has(logKey)) {
        if (appendModelLog(dataDir, { event: 'menu-cache-stale-ignored', account: key, parserVersion: entry.parserVersion ?? 'missing' })) staleMenusLogged.add(logKey);
      }
      return null;
    }
    return entry?.complete === true && Array.isArray(entry.models) ? { ...entry, models: entry.models.map(clean).filter(isSafeModelId) } : null;
  } catch { return null; }
}
function readMenu(dataDir, key = 'personal') { return readMenuEntry(dataDir, key)?.models || []; }

function recordMenu(dataDir, labels, { key = 'personal', complete = false, now = Date.now() } = {}) {
  const models = [...new Set((Array.isArray(labels) ? labels : []).map(clean).filter(isSafeModelId))];
  if (!dataDir || !/^[\w.-]{1,80}$/.test(key)) return false;
  if (!complete || !models.length || models.length !== labels.length || models.some(id => /(?:\.\.\.|…)$/.test(id))) {
    appendModelLog(dataDir, { event: 'menu-cache-skipped', reason: complete ? 'invalid-model-label' : 'incomplete-menu', rows: models.length });
    return false;
  }
  let accounts = {};
  try { accounts = JSON.parse(fs.readFileSync(path.join(dataDir, MENU_FILE), 'utf8')).accounts || {}; } catch { /* First account snapshot. */ }
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, MENU_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schema: 2, accounts: { ...accounts, [key]: { models, seenAt: now, complete: true, parserVersion: MODEL_MENU_PARSER_VERSION } } }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  staleMenusLogged.delete(`${path.resolve(dataDir)}\0${key}`);
  return true;
}

// ---------------------------------------------------------------- 上下文占比
// 2026-10-13 公司版：输入框旁的上下文圆环一直不显示。Claude 的占比来自状态栏回调，CodeAgent 会话没有接状态栏
// （Hub 不改同事 CodeAgent 配置里的状态栏）。改为每轮回答后从原生记录里这一轮的用量算：
// 已用 = 输入 + 缓存写入 + 缓存读取 + 输出 token；上限优先取该账号 serve 清单的 max_context_tokens，再取配置的 contextWindow，
// 按「会话当前模型 → 回答实际模型」的顺序找；没有权威上限时保留未知，不猜窗口和占比。
const DEFAULT_CONTEXT_WINDOW = null;

function contextWindowFor(configDir, modelIds = [], fsModule = fs, { dataDir = null, accountKey = 'personal', provider = '' } = {}) {
  if (dataDir) {
    const probe = require('./codeagent-model-probe');
    const file = accountKey === 'personal' ? require('./codeagent-pool').personalModelsFile(dataDir)
      : configDir ? path.join(configDir, probe.MODELS_FILE) : null;
    const cached = file ? probe.readProbed(file) : null;
    if (cached?.source === 'serve') {
      for (const id of modelIds) {
        const rows = (cached.details || []).filter(row => clean(row.id).toLowerCase() === clean(id).toLowerCase());
        const selected = provider ? rows.filter(row => row.provider === provider) : rows;
        if (rows.length > 1 || provider && rows.length && !rows.some(row => row.provider === provider)) {
          const sizes = selected.map(row => Number(row.contextWindow));
          if (sizes.length && sizes.every(size => Number.isFinite(size) && size >= 1000 && size === sizes[0])) {
            return { window: Math.round(sizes[0]), source: 'serve' };
          }
          return { window: null, source: 'unknown' };
        }
        const size = cached.contextWindows?.[clean(id).toLowerCase()];
        if (size) return { window: size, source: 'serve' };
      }
    }
  }
  let windows = {};
  if (configDir) {
    // 同 configuredModels：目录里的 .cac.json 没有清单时，个人默认目录再看用户目录根下的 ~/.cac.json
    const candidates = [path.join(configDir, '.cac.json')];
    if (path.basename(path.resolve(configDir)).toLowerCase() === '.cac') candidates.push(path.join(path.dirname(path.resolve(configDir)), '.cac.json'));
    // 和 configuredModels 同一口径：取存法更新的那份清单里的上限；一样新时目录里的优先
    let best = Infinity;
    for (const file of candidates) {
      let result = null;
      try { result = readConfigFile(file, fsModule); } catch { result = null; }
      if (result && result.enterpriseRank >= 0 && result.enterpriseRank < best) {
        windows = result.windows; best = result.enterpriseRank;
      }
    }
  }
  for (const id of modelIds) {
    const key = clean(id).toLowerCase();
    if (key && windows[key]) return { window: windows[key], source: 'account' };
  }
  return { window: null, source: 'unknown' };
}

function contextFromUsage(usage, window) {
  if (!usage || typeof usage !== 'object') return null;
  const n = key => (Number.isFinite(Number(usage[key])) && Number(usage[key]) > 0 ? Number(usage[key]) : 0);
  const used = n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens');
  if (!(used > 0)) return null;
  if (!(window > 0)) return { contextUsed: used, contextEffectiveMax: null, contextPct: null };
  return { contextUsed: used, contextEffectiveMax: window, contextPct: Math.round(used / window * 1000) / 10 };
}

// ---------------------------------------------------------------- 模型证据日志（本机）
// 2026-10-13 公司真机：选了 MiniMax 仍显示 GLM，会话里却没留下「请求了谁、命令里带了谁、实际回答用了谁」，
// 只能请同事手工跑排查脚本。这里把这三件事各记一行到 Hub 数据目录 logs/codeagent-model.log，
// 只记会话号前 8 位与模型名，不记提示词和路径；超过 256 KB 时轮转一份。
const MODEL_LOG_MAX = 256 * 1024;

function appendModelLog(dataDir, fields, now = new Date()) {
  if (!dataDir || !fields || typeof fields !== 'object') return false;
  try {
    const dir = path.join(dataDir, 'logs');
    const file = path.join(dir, 'codeagent-model.log');
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(file).size > MODEL_LOG_MAX) fs.renameSync(file, file + '.1'); } catch { /* 还没有文件 */ }
    const parts = Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}=${String(value).replace(/[\r\n\t]/g, ' ').slice(0, 120)}`);
    fs.appendFileSync(file, `${now.toISOString()} ${parts.join(' ')}\n`, 'utf8');
    return true;
  } catch { return false; }
}

function readModelCatalog(dataDir, { configDir = null, accountKey = 'personal' } = {}) {
  if (!dataDir) return null;
  const probe = require('./codeagent-model-probe');
  const file = accountKey === 'personal' ? path.join(dataDir, 'codeagent-pool', 'personal-models.json') : configDir && path.join(configDir, probe.MODELS_FILE);
  const entry = file ? probe.readProbed(file) : null;
  if (entry && (entry.source === 'serve' || entry.source === 'menu' && entry.parserVersion === MODEL_MENU_PARSER_VERSION)) return entry;
  const menu = readMenuEntry(dataDir, accountKey);
  return menu ? { models: menu.models, at: new Date(menu.seenAt).toISOString(), source: 'menu' } : null;
}

// 用户在 CodeAgent 里自配的模型（公司回执 Q-1119-12，官方《自定义模型配置指南》）：settings.json 的 enterprise.providers 是命名 map，
// 每个供应商有 mainModel / smallModel / deepModel / vlModel 四个模型位（modelCapabilities 的键也是模型名）。1.2605.03-IN.3 起全部激活。
// 2026-11-18 反馈（5.6.47）：配了很多内部模型，下拉只出现 serve 报的 5 个。serve 清单之外的自配模型从这里补上，标明来自配置。
// 只读模型名和供应商名，不碰 apiKey / apiBaseUrl。
// vlModel（视觉模型）只负责看图，不能当对话模型选，不进下拉；只出现在 vlModel 位的模型，modelCapabilities 里列了也不收。
const PROVIDER_MODEL_KEYS = ['mainModel', 'smallModel', 'deepModel'];
function settingsProviderModels(configDir, fsModule = fs) {
  if (!configDir) return [];
  let data = null;
  try { data = JSON.parse(String(fsModule.readFileSync(path.join(configDir, 'settings.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { return []; }
  const providers = data && data.enterprise && data.enterprise.providers;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return [];
  const out = [];
  const entries = Object.entries(providers).slice(0, 50).filter(([, entry]) => entry && typeof entry === 'object');
  const chatIds = new Set(entries.flatMap(([, entry]) => PROVIDER_MODEL_KEYS.map(key => clean(typeof entry[key] === 'string' ? entry[key] : '').toLowerCase())));
  const visionOnly = new Set(entries.map(([, entry]) => clean(typeof entry.vlModel === 'string' ? entry.vlModel : '').toLowerCase())
    .filter(id => id && !chatIds.has(id)));
  for (const [name, entry] of entries) {
    const caps = entry.modelCapabilities && typeof entry.modelCapabilities === 'object' && !Array.isArray(entry.modelCapabilities) ? Object.keys(entry.modelCapabilities) : [];
    for (const raw of [...PROVIDER_MODEL_KEYS.map(key => entry[key]), ...caps]) {
      const id = clean(typeof raw === 'string' ? raw : '');
      if (!isSafeModelId(id) || /^default$/i.test(id) || visionOnly.has(id.toLowerCase()) || out.some(row => row.id.toLowerCase() === id.toLowerCase() && row.providerName === clean(name).slice(0, 60))) continue;
      out.push({ id, providerName: clean(name).slice(0, 60) });
    }
  }
  return out;
}

// settings.json 里配了地址（apiBaseUrl）、且没填 key 的自配供应商：小写名 → 原名。只看地址是不是 http(s)；apiKey 只看填没填、不读内容。
// 填了 apiKey 还报 missing_auth，多半是 key 失效，不属于「反代本来就不需要 key」，照旧置灰（复审 P2）。
function settingsProviderRoutes(configDir, fsModule = fs) {
  const out = new Map();
  if (!configDir) return out;
  let data = null;
  try { data = JSON.parse(String(fsModule.readFileSync(path.join(configDir, 'settings.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { return out; }
  const providers = data && data.enterprise && data.enterprise.providers;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return out;
  for (const [name, entry] of Object.entries(providers).slice(0, 50)) {
    const raw = entry && typeof entry === 'object' && typeof entry.apiBaseUrl === 'string' ? entry.apiBaseUrl.trim() : '';
    if (entry && typeof entry === 'object' && entry.apiKey != null && String(entry.apiKey).trim()) continue;
    try { if (raw && /^https?:$/.test(new URL(raw).protocol) && clean(name)) out.set(clean(name).slice(0, 60).toLowerCase(), clean(name).slice(0, 60)); } catch { /* 地址不合法：按没配地址处理 */ }
  }
  return out;
}
const TRIAL_NOTE = '未验证，可试用';

// 目录只来自成功的账号读取；KNOWN 仅供 modelLabel 取显示名，不冒充权限。
function modelOptions(dataDir, { configDir = null, accountKey = 'personal', includeUnavailable = false } = {}) {
  const catalog = readModelCatalog(dataDir, { configDir, accountKey });
  if (!catalog) return [];
  const configured = configuredModels(configDir);
  const details = Array.isArray(catalog.details) ? catalog.details.filter(row => row && isSafeModelId(row.id) && catalog.models.some(id => id.toLowerCase() === row.id.toLowerCase())) : [];
  const providers = new Set(details.map(row => row.provider).filter(Boolean));
  const routed = row => row.provider && (providers.size > 1 || !/^(?:w3|built-in)$/i.test(row.provider));
  const options = catalog.models.filter(isSafeModelId).flatMap(id => {
    const own = details.filter(row => row.id.toLowerCase() === id.toLowerCase());
    return own.length ? own.map(row => ({ id, label: routed(row) ? `${row.label || modelLabel(id)} · ${require('./codeagent-model-choice').providerDisplayLabel(row.provider, row.providerLabel)}` : row.label && row.label !== id ? row.label : modelLabel(id), source: catalog.source,
      contextWindow: catalog.source === 'serve' && Number.isFinite(Number(row.contextWindow || (own.length === 1 && catalog.contextWindows?.[id.toLowerCase()])))
        ? Number(row.contextWindow || (own.length === 1 && catalog.contextWindows?.[id.toLowerCase()])) || null : null,
      ...(routed(row) ? { provider: row.provider, providerLabel: row.providerLabel || row.provider, menuLabel: row.label || id } : {}) }))
      : [{ id, label: modelLabel(id), source: catalog.source }];
  });
  // Auto 路由背后的具体模型不能直接选：2026-10-16 公司真机 `--model GLM-5.2-WX` 报 401「未识别到用户认证信息」，
  // 只有 GLM-5.2-WX-Auto 能用。它出现在回答记录（实际模型）和分档配置里，列出来用户一选就失败，所以有「名字-Auto」时去掉它。
  // 账号清单里明确列出的照留（那是 CodeAgent 自己说这个账号能选的）。
  const ids = new Set(options.map(option => option.id.toLowerCase()));
  const listed = options.filter(option => configured.authoritative && configured.models.some(id => id.toLowerCase() === option.id.toLowerCase())
    || !ids.has(option.id.toLowerCase() + '-auto'));
  // 自配模型里 serve / 菜单清单没有的，排在后面；选它照常走 CodeAgent 自己的 /model 菜单确认，菜单里也没有会就地报失败。
  for (const row of settingsProviderModels(configDir)) {
    if (listed.some(option => option.id.toLowerCase() === row.id.toLowerCase() && option.provider === row.providerName)) continue;
    // 清单只有模型名时也保留自配供应商，避免同名线路被第一条吞掉。
    ids.add(row.id.toLowerCase());
    listed.push({ id: row.id, label: row.providerName ? `${row.id} · ${row.providerName}` : row.id, source: 'settings', provider: row.providerName, providerLabel: row.providerName, menuLabel: row.id,
      description: `CodeAgent 配置里自配的模型${row.providerName ? `（供应商 ${row.providerName}）` : ''}，账号清单里还没读到` });
  }
  // 没有权限 / 用不了的模型（2026-11-19 反馈 3b805ace、群里两次「模型列表只保留能用的」）：不删，排到最后、标 unavailable 并写明原因，
  // 下拉里收进「暂不可用」一组，点了只说明原因、不切换。includeUnavailable 只给界面用；启动选型、后台对回模型名照旧只看能用的。
  // 避让记录是「这个号用它报错」，按账号整体判；供应商停用只说明那一家用不了，同名模型在别的供应商可用时照常可选（Codex 审查 P2-2），
  // 所以停用供应商的模型只在清单里别处都没有时才补成置灰项。
  // 只从 settings.json 补进来的自配模型，清单没证实它可用：它所在供应商被 serve 报停用时同样置灰（Codex 复审 P2）。
  // #153（5.6.207 反馈）：反代供应商本来不要 key，serve 报 missing_auth，但 CodeAgent 命令行照样能调。
  // 状态是 missing_auth、且这家在 settings.json 里配了地址的，不置灰，标「未验证，可试用」。其他不可用状态照旧。
  // 反代不通多半报 401，认不出（复审 P1）。所以说明里让用户自己换回其他模型；报「模型不存在」的仍按避让记录置灰。
  const routes = settingsProviderRoutes(configDir);
  const trialRoute = row => row && String(row.status || '').toLowerCase() === 'missing_auth'
    ? routes.get(String(row.providerId || '').toLowerCase()) || routes.get(String(row.provider || '').toLowerCase()) || '' : '';
  for (const row of (catalog.unavailable || [])) {
    const route = trialRoute(row);
    if (!route || !isSafeModelId(row.id)) continue;
    const hit = listed.find(option => option.id.toLowerCase() === row.id.toLowerCase() && (option.provider || '') === route);
    const note = `供应商「${route}」在 CodeAgent 配置里配了地址，但 CodeAgent 报它缺认证（missing_auth）；反代类供应商不需要 key 也能用，可以先试；真用不了请换回其他模型`;
    if (hit) { if (!hit.trial) { hit.trial = true; hit.label = `${hit.label} · ${TRIAL_NOTE}`; hit.description = note; } continue; }
    ids.add(row.id.toLowerCase());
    listed.push({ id: row.id, label: `${row.id} · ${route} · ${TRIAL_NOTE}`, source: 'settings', provider: route, providerLabel: route, menuLabel: row.id, trial: true, description: note });
  }
  const offCatalog = { ...catalog, unavailable: (catalog.unavailable || []).filter(row => !trialRoute(row)) };
  const avoided = unavailableModels(dataDir, { accountKey });
  const providerOff = unavailableModels(dataDir, { accountKey, catalog: offCatalog, avoid: false });
  const reasonOf = option => avoided.get(option.id.toLowerCase()) || (option.source === 'settings' ? providerOff.get(option.id.toLowerCase()) : '') || '';
  for (const option of listed) {
    if (!(option.contextWindow >= 1000)) option.contextWindow = contextWindowFor(configDir, [option.id], fs, { dataDir, accountKey, provider: option.provider || '' }).window;
  }
  const usable = listed.filter(option => !reasonOf(option));
  if (!includeUnavailable) return usable;
  const greyed = listed.filter(option => reasonOf(option)).map(option => ({ ...option, unavailable: true, unavailableReason: reasonOf(option) }));
  for (const [key, reason] of providerOff) {
    const row = (offCatalog.unavailable || []).find(item => item.id.toLowerCase() === key);
    if (!row || ids.has(key)) continue;
    ids.add(key);
    greyed.push({ id: row.id, label: row.provider ? `${modelLabel(row.id)} · ${row.provider}` : modelLabel(row.id), source: catalog.source, unavailable: true, unavailableReason: reason });
  }
  return [...usable, ...greyed];
}

// 这个号用不了的模型 → 原因（键为小写模型名）。依据只有两条，都是 CodeAgent / 后端亲口说的，不靠猜：
//   1. serve 报了、但所在供应商状态不是 available（codeagent-model-probe.js unavailable）；
//   2. 用它报过「模型不存在或配置有误」、还没恢复的避让记录（codeagent-quota.js markModelAvoid）。
function unavailableModels(dataDir, { accountKey = 'personal', catalog = null, avoid = true } = {}) {
  const out = new Map();
  for (const row of (catalog && Array.isArray(catalog.unavailable) ? catalog.unavailable : [])) {
    if (row && isSafeModelId(row.id)) out.set(row.id.toLowerCase(), `CodeAgent 报这个模型所在的供应商${row.provider ? `「${row.provider}」` : ''}当前不可用${row.status ? `（状态 ${row.status}）` : ''}，这个号暂时用不了；供应商恢复后会自动回到可选列表`);
  }
  if (!avoid) return out;
  try {
    // 只认还在避让期里的记录（probeAt 未到）；过了试探时间的放回可选列表，让一次成功回答能解除。出错时号的清单里本来就有它的，不置灰。
    const list = require('./codeagent-quota').activeModelAvoid(dataDir)[accountKey || 'personal'] || {};
    for (const [key, entry] of Object.entries(list)) {
      if (!entry || key === '*' || !isSafeModelId(entry.model)) continue;
      if (Array.isArray(entry.have) && entry.have.some(m => String(m).toLowerCase() === String(entry.model).toLowerCase())) continue;
      const when = Number(entry.lastHitAt) ? new Date(Number(entry.lastHitAt)) : null;
      const at = when ? `${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}` : '';
      out.set(key, `用它时后端报「模型不存在或配置有误」${at ? `（最近一次 ${at}）` : ''}，多半是这个号没有它的权限；开通后在 CodeAgent 里用它成功回答一次就会回到可选列表`);
    }
  } catch { /* 读不到避让记录：只按供应商状态判断 */ }
  return out;
}

module.exports = {
  KNOWN,
  DEFAULT_MODEL,
  OBSERVED_FILE,
  isSafeModelId,
  normalizeModel,
  modelFamily,
  modelLabel,
  PLACEHOLDER_LABEL,
  isPlaceholderModel,
  iconModelId,
  isCodeAgentSession,
  dormantDisplayModel,
  observeModel,
  modelVersion,
  isAutoModel,
  versionsDiffer,
  resolveObservedSwitch,
  expectModelSwitch,
  mismatchNotice,
  configuredModels,
  scanModelNamesInText,
  readObserved,
  recordObserved,
  readMenu,
  readMenuEntry,
  recordMenu,
  MODEL_MENU_PARSER_VERSION,
  appendModelLog,
  modelOptions,
  unavailableModels,
  settingsProviderModels,
  readModelCatalog,
  contextWindowFor,
  contextFromUsage,
  DEFAULT_CONTEXT_WINDOW,
};
