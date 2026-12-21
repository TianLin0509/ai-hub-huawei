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
const URL_RE = /https?:\/\/[^\s"'<>`()[\]{}\u0080-\uffff]+/gi;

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
  for (const m of text.matchAll(/\bsk-[A-Za-z0-9_-]+(?:[.~+/=][A-Za-z0-9_-]+)*(?:={1,2})?/g)) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 3);
    if (/^(?:\.{3}|…|\*{2})/.test(after)) continue;
    add(m[0]);
  }
  // 有标签但不带 sk- 前缀的 key（如 key: 0a1b2c...、"api_key": "xxx"）
  const labeled = new RegExp(`(?:^|[\\s{,;"'])${KEY_LABEL}${SEP}([A-Za-z0-9._~+/=-]{16,})`, 'gim');
  for (const m of text.matchAll(labeled)) {
    const v = cleanToken(m[1]);
    if (/^https?:/i.test(v) || /^Bearer$/i.test(v)) continue;
    if (!found.some(x => x.masked && x.value.includes(v))) add(v);
  }
  // 整段只有一串像 Key 的令牌（不带 sk-、没有标签）也认（#2733）；地址和「地址：」标签不算在内。
  // 要求 20 位以上、字母数字都有、不含斜杠，且不以「.字母」结尾（排除域名、文件名），普通文字、路径不会命中。
  if (!found.length) {
    // 地址标签（含 OPENAI_BASE_URL=、base_url = 这类写法）、单独的 = / :、不带 http 的「标签:主机/路径」也不算在内。
    const urlLabel = new RegExp(`^${URL_LABEL}$`, 'i'), labeledAddr = new RegExp(`^${URL_LABEL}[:=]\\S+$`, 'i');
    const tokens = text.replace(URL_RE, ' ').split(/\s+/).filter(Boolean);
    const rest = tokens.filter(raw => { const w = cleanToken(raw); return w && !/^[:=]+$/.test(w)
      && !urlLabel.test(w.replace(/[:=]+$/, '')) && !labeledAddr.test(w) && !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?\/\S*$/.test(w); });
    // 打码判断用清洗尾部标点之前的原样（末尾的 ... 会被当句号清掉）。
    const raw = rest.length === 1 ? rest[0].replace(/^["'`]+/, '').replace(/["'`,;)\]}>]+$/, '') : '';
    const w = raw && (/\.{3}|\*{2,}/.test(raw) ? raw : cleanToken(raw));
    // 模型名（claude-3-5-…、Qwen3-…）和 X=Y 配置赋值不当 Key（末尾 = 填充的 Key 照认）。
    const isModel = w.match(MODEL_FAMILY)?.[1] === w, isAssign = /^[A-Za-z_][\w.-]*=[^=]/.test(w);
    const keyish = !isModel && !isAssign && /[A-Za-z]/.test(w) && /\d/.test(w) && !/\.[A-Za-z]{2,}$/.test(w);
    // 打码的裸 Key（含 ... 或 **）按打码提示走，不当可用 Key。
    if (keyish && /^[A-Za-z0-9._~+=*-]{16,}$/.test(w) && /\.{3}|\*{2,}/.test(w)) add(w, true);
    else if (keyish && /^[A-Za-z0-9._~+=-]{20,}$/.test(w) && !/\.\./.test(w)) add(w);
  }
  return found;
}

function findUrls(text) {
  const out = [];
  for (const m of text.matchAll(URL_RE)) {
    const v = m[0].replace(TRAIL, '');
    if (!out.includes(v)) out.push(v);
  }
  // 协议写坏的地址（https:/host、https:host）也取出来，交给后面的格式检查报错，免得被当成没写地址（#2733 二审核对 P1-4）。
  if (!out.length) {
    // 冒号后必须紧跟主机名：带点的域名，或后接端口 / 路径的短主机名（localhost:8000、gpu01/v1），
    // 免得把通知里的「启用 HTTPS：是」当成坏地址（#2733 第三、四轮核对）。
    const bad = text.match(/\bhttps?:\/?(?!\/)[A-Za-z0-9-]+(?:(?:\.[A-Za-z0-9-]+)+|(?=[:/]))[^\s"'<>`]*/i);
    if (bad) out.push(bad[0].replace(TRAIL, ''));
  }
  // 有标签但没写 http(s):// 的地址（「地址 models.example.com/v1」）
  if (!out.length) {
    const re = new RegExp(`${URL_LABEL}${SEP}([A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+(?::\\d+)?(?:/[^\\s"'<>,;]*)?)`, 'i');
    const m = text.match(re);
    if (m) out.push('https://' + m[1].replace(TRAIL, ''));
  }
  return out;
}

// 接口地址：去掉 curl 里常见的 /chat/completions 等尾巴，留到 /v1 为止。
function baseOf(url) {
  return String(url || '').replace(/\/(?:chat\/completions|completions|models)\/?$/i, '').replace(/\/+$/, '');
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
  no_key: '未识别到 API Key。请粘贴完整的 Key（通常以 sk- 开头），只有一串 Key 也可以直接粘贴；不确定格式时，点「看示例」对照。',
  key_masked: 'API Key 显示不完整（含 … 或 *），疑为打码后的预览。请从来源处复制完整的 Key 后重新粘贴。',
  key_short: 'API Key 长度不足，可能复制时被截断。请检查后重新粘贴。',
  multiple_keys: '这段配置里有多把钥匙，请只粘贴要使用的那一组。',
  multiple_urls: '识别到多个地址，请先选择接收钥匙的接口地址。',
  url_invalid: '请填写完整的 http:// 或 https:// 接口地址，去掉账号、查询参数和 # 后的内容。',
  need_url: '还缺接口地址。请填写部门提供的地址，或选择部门模型网关。',
};
const problem = code => ({ code, message: PROBLEM_TEXT[code] });

// 只有用户确认的地址能决定钥匙发往哪里，不能按前缀猜测。
// 地址必须是完整的 http(s):// 地址；无协议、拼错的一律不算（审查 P1-2）。
// 先看原文：必须是 http:// 或 https:// 加主机名；https:/host 这类少一个斜杠的 URL 构造器会放过，这里拦下（#2733 第二家审查 P1-3）。
function isHttpUrl(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\/[^/\s?#]/i.test(u)) return false;
  if (/[\\\s?#]/.test(u)) return false;
  try {
    const parsed = new URL(u);
    return !parsed.username && !parsed.password && !!parsed.hostname;
  } catch { return false; }
}
function kindOf(key, url, defaultHost = defaultGatewayHost()) {
  const u = String(url || '').trim();
  if (!key) return null;
  if (!isHttpUrl(u)) return null;
  return defaultHost && new URL(u).host.toLowerCase() === defaultHost ? 'dept' : 'own';
}

// 识别整段文本 → { key, url, model, kind: 'dept'|'own'|null, assumedUrl, problems: [{ code, message }] }
// defaultURL：只贴了裸 Key、原文里一个地址都没有时，回退到这个地址（公司版传部门模型网关；不传则照旧报「缺地址」）。
function parsePastedSource(text, { defaultHost = defaultGatewayHost(), defaultURL = '' } = {}) {
  const t = normalizeText(text);
  const problems = [];
  const withoutUrls = t.replace(URL_RE, ' ');
  const keys = findKeys(withoutUrls);
  const usable = keys.filter(k => !k.masked);
  let key = '';
  if (usable.length > 1) problems.push(problem('multiple_keys'));
  else if (usable.length) {
    key = usable[0].value;
    const body = key.startsWith('sk-') ? key.slice(3) : key;
    if (body.length < 12) problems.push(problem('key_short'));
  } else if (keys.length) problems.push(problem('key_masked'));
  else problems.push(problem('no_key'));

  const candidates = [...new Set(findUrls(t).map(baseOf))];
  const urls = candidates.filter(u => isHttpUrl(u) && !keys.some(k => u.includes(k.value)));
  const ambiguous = candidates.length > 1;
  const fallback = key && !candidates.length && !problems.length && isHttpUrl(defaultURL) ? baseOf(defaultURL) : '';
  const url = ambiguous ? '' : (urls[0] || fallback);
  if (candidates.length && !urls.length) problems.push(problem('url_invalid'));
  else if (ambiguous) problems.push(problem('multiple_urls'));
  else if (key && !url && !problems.length) problems.push(problem('need_url'));
  // 钥匙片段或服务域名中也可能出现模型系列名，禁止当模型名回显或保存。
  const model = findModel(keys.reduce((text, k) => text.replaceAll(k.value, ' '), withoutUrls));
  const kind = problems.length ? null : kindOf(key, url, defaultHost);
  return { key, url, urls, model, kind, problems, assumedUrl: !!fallback && url === fallback };
}

// 界面上显示 key 只露末 4 位。
function maskKey(key) {
  const k = String(key || '');
  return k ? (k.startsWith('sk-') ? 'sk-…' : '…') + k.slice(-4) : '';
}

module.exports = { parsePastedSource, kindOf, isHttpUrl, baseOf, maskKey, normalizeText, PROBLEM_TEXT };
