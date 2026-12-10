'use strict';
// 启动中心 F1 · 连接管理「添加来源」的整段粘贴识别（2026-12-09）。
// 同事常把部门通知、自建服务说明、环境变量、curl 命令或 JSON 片段整段贴进来：这里只做纯文本识别，
// 从中取出 API Key、接口地址、模型名，并判断是部门网关还是自建服务；不发请求、不存任何东西。
// 部门网关的判断以 core/api-gateway.js 的默认网关地址为准，新代码里不另写公司域名。

const KEY_LABEL = '(?:OPENAI_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY|DASHSCOPE_API_KEY|API_KEY|api[_-]?key|apikey|access[_-]?token|token|key|密钥|秘钥|令牌)';
const URL_LABEL = '(?:OPENAI_BASE_URL|OPENAI_API_BASE|ANTHROPIC_BASE_URL|base[_-]?url|api[_-]?base|endpoint|url|地址|接口地址|网关地址|服务地址)';
const MODEL_LABEL = '(?:OPENAI_MODEL|ANTHROPIC_MODEL|model[_-]?name|model|模型名?|推荐模型|默认模型)';
// 标签与值之间必须有分隔：冒号、等号、「是/为」或空白，免得把 models.example.com 拆成「model」+「s.example.com」。
const SEP = '(?:\\s*["\']?\\s*(?:[:=]|是|为)\\s*["\']?\\s*|["\']?\\s+["\']?)';
const MODEL_FAMILY = /\b((?:GLM|glm|DeepSeek|deepseek|Qwen|qwen|QwQ|Kimi|kimi|MiniMax|minimax|gpt|claude|gemini|ERNIE|ernie|Doubao|doubao|Hunyuan|hunyuan|Pangu|pangu)[\w.:/-]*)/;
const TRAIL = /[.,;:!?'"`)\]}>]+$/;

function defaultGatewayHost() {
  try { return new URL(require('../core/api-gateway').DEFAULT_BASE_URL).host.toLowerCase(); } catch { return ''; }
}

// 全角标点、全角字母数字、中文引号统一成半角，便于后面的正则只写一种。
function normalizeText(text) {
  return String(text == null ? '' : text).normalize('NFKC')
    .replace(/[\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]/g, '"')
    .replace(/\u3002/g, '. ').replace(/[\u3001]/g, ', ')
    .replace(/\r\n?/g, '\n');
}

const cleanToken = v => String(v || '').trim().replace(/^["'`]+/, '').replace(TRAIL, '');

function findKeys(text) {
  const found = [];
  const add = (v, masked = false) => { const k = cleanToken(v); if (k && !found.some(x => x.value === k)) found.push({ value: k, masked }); };
  // Authorization: Bearer xxx（curl 命令、HTTP 头）
  for (const m of text.matchAll(/Bearer\s+([A-Za-z0-9._~+/=-]{12,})/gi)) add(m[1]);
  // 带 sk- 前缀的 key；截断或打码（sk-…abcd、sk-****abcd、sk-abc...）单独记下
  for (const m of text.matchAll(/\bsk-[A-Za-z0-9_-]*(?:\.{3}|…|\*{2,})[A-Za-z0-9_*-]*/g)) add(m[0], true);
  for (const m of text.matchAll(/\bsk-[A-Za-z0-9_-]+/g)) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 3);
    if (/^(?:\.{3}|…|\*{2})/.test(after)) continue;
    add(m[0]);
  }
  // 有标签但不带 sk- 前缀的 key（如 key: 0a1b2c...、"api_key": "xxx"）
  const labeled = new RegExp(`(?:^|[\\s{,;"'])${KEY_LABEL}${SEP}([A-Za-z0-9._~+/=-]{16,})`, 'gim');
  for (const m of text.matchAll(labeled)) {
    const v = cleanToken(m[1]);
    if (/^https?:/i.test(v) || /^Bearer$/i.test(v)) continue;
    if (!found.some(x => x.value === v || v.includes(x.value) || x.value.includes(v))) add(v);
  }
  return found;
}

function findUrls(text) {
  const out = [];
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>`()[\]{}\u0080-\uffff]+/gi)) {
    const v = m[0].replace(TRAIL, '');
    if (!out.includes(v)) out.push(v);
  }
  // 有标签但没写 http(s):// 的地址（「地址 models.example.com/v1」）
  if (!out.length) {
    const re = new RegExp(`${URL_LABEL}${SEP}([A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+(?::\\d+)?(?:/[^\\s"'<>,;]*)?)`, 'i');
    const m = text.match(re);
    if (m) out.push('https://' + m[1].replace(TRAIL, ''));
  }
  return out;
}

function pickUrl(urls, text) {
  if (!urls.length) return '';
  const labeled = urls.find(u => new RegExp(`${URL_LABEL}${SEP}${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(text));
  return labeled || urls.find(u => /\/v\d+\/?$/.test(u)) || urls.find(u => !/\/(?:chat\/completions|messages|completions|responses)\/?$/.test(u)) || urls[0];
}

// 接口地址：去掉 curl 里常见的 /chat/completions 等尾巴，留到 /v1 为止。
function baseOf(url) {
  return String(url || '').replace(/\/(?:chat\/completions|completions|messages|responses|models)\/?$/i, '').replace(/\/+$/, '');
}

function findModel(text) {
  const re = new RegExp(`(?:^|[\\s{,;"'(（])${MODEL_LABEL}${SEP}([A-Za-z][\\w.:/@+-]{1,80})`, 'im');
  const m = text.match(re);
  if (m) {
    const v = cleanToken(m[1]);
    if (v && !/^https?$/i.test(v) && !/^(?:list|name|id)$/i.test(v)) return v;
  }
  const f = text.match(MODEL_FAMILY);
  return f ? cleanToken(f[1]) : '';
}

const PROBLEM_TEXT = {
  no_key: '未识别到 API Key。粘贴内容应包含以 sk- 开头的 Key，或「key: …」「Authorization: Bearer …」形式的令牌。',
  key_masked: 'API Key 显示不完整（含 … 或 *），疑为打码后的预览。请从来源处复制完整的 Key 后重新粘贴。',
  key_short: 'API Key 长度不足，可能复制时被截断。请检查后重新粘贴。',
  multiple_keys: '识别到多个 API Key，已使用第一个。如需使用其他 Key，请只粘贴对应的一段。',
  url_invalid: '接口地址格式不正确，应以 http:// 或 https:// 开头。',
};
const problem = code => ({ code, message: PROBLEM_TEXT[code] });

// 识别整段文本 → { key, url, model, kind: 'dept'|'own'|null, problems: [{ code, message }] }
// kind：没有地址或地址是部门默认网关 → dept；其他地址 → own；没识别到可用 key → null。
function parsePastedSource(text, { defaultHost = defaultGatewayHost() } = {}) {
  const t = normalizeText(text);
  const problems = [];
  const keys = findKeys(t);
  const usable = keys.filter(k => !k.masked);
  let key = '';
  if (usable.length) {
    key = usable[0].value;
    const body = key.startsWith('sk-') ? key.slice(3) : key;
    if (body.length < 12) problems.push(problem('key_short'));
    if (usable.length > 1) problems.push(problem('multiple_keys'));
  } else if (keys.length) problems.push(problem('key_masked'));
  else problems.push(problem('no_key'));

  let url = baseOf(pickUrl(findUrls(t), t));
  if (url) { try { new URL(url); } catch { problems.push(problem('url_invalid')); url = ''; } }
  const model = findModel(t);
  let kind = null;
  if (key && !problems.some(p => p.code === 'key_short')) {
    let host = '';
    try { host = url ? new URL(url).host.toLowerCase() : ''; } catch { host = ''; }
    kind = !url || (defaultHost && host === defaultHost) ? 'dept' : 'own';
  }
  return { key, url, model, kind, problems };
}

// 界面上显示 key 只露末 4 位。
function maskKey(key) {
  const k = String(key || '');
  return k ? (k.startsWith('sk-') ? 'sk-…' : '…') + k.slice(-4) : '';
}

module.exports = { parsePastedSource, maskKey, normalizeText, PROBLEM_TEXT };
