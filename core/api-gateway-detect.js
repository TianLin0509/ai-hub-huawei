'use strict';
// 自动发现只看白名单中的文件是否存在、环境变量名称。用户明确允许后才读选中来源。
// 不接触浏览器、账号凭据库、CLI 登录文件。明文留在主进程，预览只给一次性编号。
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeBaseUrl, normalizeKey, cleanModels } = require('./api-gateway');
const MAX_BYTES = 2 * 1024 * 1024;
const groups = {
  OPENAI: ['OPENAI_API_KEY'],
  ANTHROPIC: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  DEEPSEEK: ['DEEPSEEK_API_KEY'],
  CLAUDE: ['CLAUDE_API_KEY'],
};
const supported = new Set(Object.values(groups).flat());
const urlNames = prefix => [prefix + '_BASE_URL', prefix + '_API_BASE_URL', prefix + '_API_BASE'];
const fileList = [
  ['Claude Code 设置', '.claude/settings.json'],
  ['Claude Code 本地设置', '.claude/settings.local.json'],
  ['Codex 设置和对应的模型环境变量', '.codex/config.toml'],
  ['Continue 插件', '.continue/config.json'],
  ['OpenCode', '.config/opencode/opencode.json'],
  ['CC Switch', '.cc-switch/config.json'],
  ['VS Code 设置', 'Code/User/settings.json'],
];
function readSmall(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return '';
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch { return ''; }
}
function mask(key) { return key.length > 10 ? '••••' + key.slice(-4) : '••••'; }

function pair(url, key, model, protocol = 'auto') {
  if (typeof url !== 'string' || typeof key !== 'string' || !/^https?:\/\//i.test(url.trim()) || /[{}$]/.test(key) || /[^\x21-\x7e]/.test(key.trim())) return null;
  try {
    const baseURL = normalizeBaseUrl(url);
    const apiKey = normalizeKey(key);
    if (baseURL.includes(apiKey) || /[{}$\\]/.test(baseURL) || model === apiKey) return null;
    return { baseURL, key: apiKey, model: cleanModels([model])[0] || '', protocol };
  } catch { return null; }
}

// fallbackURL：只给 DEEPSEEK_API_KEY 没写地址时用（公司版 = 部门模型网关，DSH 读的也是这个变量）。
function fromEnv(env, prefix, fallbackURL = '') {
  let urls = [...new Set(urlNames(prefix).map(n => env[n]).filter(Boolean))];
  const keys = [...new Set(groups[prefix].map(n => env[n]).filter(Boolean))];
  if (!urls.length && fallbackURL && prefix === 'DEEPSEEK') urls = [fallbackURL];
  if (urls.length !== 1 || keys.length !== 1) return [];
  return [pair(urls[0], keys[0], env[prefix + '_MODEL'], prefix === 'ANTHROPIC' && env.ANTHROPIC_API_KEY ? 'anthropic' : 'auto')].filter(Boolean);
}
function jsonPairs(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return []; }
  const out = [];
  function walk(item, depth) {
    if (!item || typeof item !== 'object' || depth > 15 || out.length >= 32) return;
    for (const prefix of Object.keys(groups)) out.push(...fromEnv(item, prefix));
    const values = re => [...new Set(Object.entries(item).filter(([k,v]) => re.test(k) && typeof v === 'string' && v.trim()).map(([,v]) => v))];
    const urls = values(/^(apiBase|baseURL|base_url|apiBaseUrl|api_base_url|api_base|endpoint)$/i);
    const keys = values(/^(apiKey|api_key|authToken|apiToken)$/i);
    if (urls.length === 1 && keys.length === 1) {
      const entry = pair(urls[0], keys[0], item.model);
      if (entry) out.push(entry);
    }
    for (const v of Object.values(item)) walk(v, depth + 1);
  }
  walk(obj, 0);
  return out;
}
function tomlPair(text, env) {
  const current = text.match(/^\s*model_provider\s*=\s*["']([A-Za-z0-9_-]+)["']/m)?.[1];
  if (!current) return null;
  const parts = text.split(/^\s*(?=\[)/m);
  const section = parts.find(p => p.match(/^\[model_providers\.["']?([A-Za-z0-9_-]+)["']?\]/)?.[1] === current);
  if (!section) return null;
  const key = section.match(/^\s*env_key\s*=\s*["']([A-Z_]+)["']/m)?.[1];
  if (!supported.has(key)) return null;
  const url = section.match(/^\s*base_url\s*=\s*["']([^'"\r\n]+)["']/m)?.[1];
  return pair(url, env[key], text.match(/^\s*model\s*=\s*["']([^'"]+)["']/m)?.[1]);
}

function createDetector({ env = process.env, home = os.homedir(), appData, now = Date.now, fallbackURL = '' } = {}) {
  const locations = new Map(), grants = new Map();
  const ownerOf = e => e?.sender?.id ?? 0;
  function hold(map, event, entry) {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => map.delete(id), 300000);
    timer.unref();
    map.set(id, { ...entry, owner: ownerOf(event), expires: now() + 300000, timer });
    if (map.size > 128) remove(map, map.keys().next().value);
    return id;
  }
  function remove(map, id) {
    clearTimeout(map.get(id)?.timer);
    map.delete(id);
  }
  function consume(map, event, id) {
    const v = map.get(id);
    if (!v || v.owner !== ownerOf(event)) return null;
    remove(map, id);
    return now() < v.expires ? v : null;
  }
  function detect(event) {
    const out = [];
    const offer = (source, entry, hintOnly = false) => out.push({ id: hold(locations, event, { ...entry, source }), source, ...(hintOnly ? { hintOnly } : {}) });
    const names = new Set(Object.keys(env));
    for (const [prefix, keys] of Object.entries(groups)) {
      if (!keys.some(n => names.has(n))) continue;
      if (urlNames(prefix).some(n => names.has(n))) offer(prefix + ' 环境变量', { prefix });
      // 只有 DEEPSEEK_API_KEY、没写地址：按部门模型网关配（12-20 用户：能自动识别就自动识别）。去向已知，界面可一键使用。
      // 只看变量名，不读值（读之前先问）；值为空的情况在用户点了之后由 preview 说明。
      else if (prefix === 'DEEPSEEK' && fallbackURL) out.push({ id: hold(locations, event, { prefix, fallback: true, source: 'DEEPSEEK_API_KEY 环境变量' }), source: 'DEEPSEEK_API_KEY 环境变量', gateway: true });
    }
    for (const [source, relative] of fileList) {
      const root = relative.startsWith('Code/') ? appData || process.env.APPDATA || path.join(home, 'AppData/Roaming') : home;
      const file = path.join(root, relative);
      // 新用户启动时也可能由 Hub 自动生成通用设置文件。保留入口，无需中断手填。
      if (fs.existsSync(file)) offer(source, { file }, relative.endsWith('settings.json'));
    }
    return out;
  }
  function preview(event, id) {
    const selected = consume(locations, event, id);
    if (!selected) return { ok: false, error: '发现结果已过期，请重新打开连接管理。' };
    const { prefix, file, source, fallback } = selected;
    let pairs;
    if (prefix) pairs = fromEnv(env, prefix, fallback ? fallbackURL : '');
    else {
      const text = readSmall(file);
      pairs = file.endsWith('.toml') ? [tomlPair(text, env)].filter(Boolean) : jsonPairs(text);
    }
    const choices = [];
    const seen = new Set();
    for (const item of pairs) {
      const fingerprint = JSON.stringify(item);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      const { key, baseURL, model, protocol } = item;
      choices.push({ id: hold(grants, event, { item, source, batch: id }), source, baseURL, model, protocol, masked: mask(key) });
    }
    if (!choices.length && fallback) return { ok: false, error: 'DEEPSEEK_API_KEY 环境变量是空的，请手动填写或粘贴部门发的 Key。' };
    return choices.length ? { ok: true, choices } : { ok: false, error: '没有找到能配对的地址和 API Key。请改用手填，或粘贴部门提供的配置。' };
  }
  function take(event, id) {
    const v = consume(grants, event, id);
    if (!v) return null;
    for (const [other, g] of grants) if (g.batch === v.batch) remove(grants, other);
    return { ...v.item, source: v.source };
  }
  function discard(event, ids) {
    if (Array.isArray(ids)) for (const id of ids) consume(grants, event, id);
    return { ok: true };
  }
  return { detect, preview, take, discard };
}

module.exports = { createDetector, jsonPairs, tomlPair, mask };
