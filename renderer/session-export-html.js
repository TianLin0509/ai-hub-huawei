'use strict';

// 把一个会话存成单个离线 HTML：问答 + 思考 + 工具过程（默认折叠，用 <details>，不靠脚本）。
// 排版是纯函数；读图片由调用方传入 loadImage，便于测试。产物不含任何脚本，消息里的 HTML 一律按原文显示。
const { Marked } = require('marked');
const { installCjkEmphasis } = require('./markdown-cjk-emphasis.js');
const { installCjkAutolink } = require('./markdown-cjk-autolink.js');
const { installConversationRanges } = require('./markdown-conversation-ranges.js');
const { assistantSender } = require('./recent-turn-copy');
const { isCodeAgentKind } = require('../core/ai-kinds');

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOOL_TEXT = 20000;
const FORBIDDEN_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif)[;,]/i;

const pad = value => String(value).padStart(2, '0');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function htmlExportFileName(title, now = new Date()) {
  const clean = String(title || '').replace(FORBIDDEN_NAME_CHARS, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, 40).replace(/[. ]+$/, '');
  const base = !clean || RESERVED_NAME.test(clean) ? '对话' : clean;
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}-${base}.html`;
}

// ── 隐私：本机用户目录、Hub 数据目录、各类密钥、邮箱和调用方给出的账号字样都不进产物 ──
const SECRET_PATTERNS = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const AUTH_SCHEME = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const COOKIE = /\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi;
const KEY_VALUE = /((?:api[_-]?key|access[_-]?token|auth[_-]?token|x-?auth-?token|refresh[_-]?token|id[_-]?token|session[_-]?(?:id|token)|client[_-]?secret|private[_-]?key|token|secret|password|passwd|cookie)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// 路径分隔符和盘符冒号也认 URL 编码（%5C %2F %3A）；用户名遇到引号、括号、反引号、逗号等就停，不吞后面的排版字符。
const SEP = String.raw`(?:[\\/]|%5[cC]|%2[fF])`;
// 中文标点（。，；：！？、）」』）也算路径结束，免得把后面的「。下一句」一起吞掉。
const CJK_STOP = '。，；：！？、）」』';
const NAME = String.raw`[^\\/\s"'<>\x60()\[\]{}|,;%${CJK_STOP}]+(?:%20[^\\/\s"'<>\x60()\[\]{}|,;%${CJK_STOP}]+)*`;
const HOME_ROOT = String.raw`(?:(?:[A-Za-z](?::|%3[aA])|${SEP}{2}[^\\/\s"'<>\x60]+${SEP}[^\\/\s"'<>\x60]+)${SEP}+Users${SEP}+${NAME}|/(?:home|Users)/${NAME})`;
const HUB_DIR = new RegExp(String.raw`(?:~|${HOME_ROOT})${SEP}+\.(?:claude-session-hub|claude${SEP}+projects)(?:${SEP}+[^\s"'<>\x60()\[\]{}|${CJK_STOP}]*)?`, 'gi');
const HOME_DIR = new RegExp(HOME_ROOT, 'gi');
// 账号名里的通用词（default、personal 之类）不当成账号去替换，免得把正文里的普通单词盖掉。
const GENERIC_WORDS = new Set(['default', 'personal', 'main', 'work', 'user', 'users', 'admin', 'account', 'company', 'home',
  'test', 'claude', 'codex', 'codeagent', 'local', 'public', 'root', 'guest', 'owner']);
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function createRedactor(secrets = [], { homeDirs = [] } = {}) {
  const literals = [...new Set((Array.isArray(secrets) ? secrets : []).map(s => String(s || '').trim())
    .filter(s => s.length >= (/^[\x20-\x7e]+$/.test(s) ? 4 : 2) && !GENERIC_WORDS.has(s.toLowerCase())))].sort((a, b) => b.length - a.length);
  // 字母数字开头/结尾的账号名只按整词替换（前后不是字母数字下划线），免得 line、token 这类普通单词被切碎；
  // 纯英文数字的名字不足 4 个字符不按账号替换（误伤太多），含中文的 2 个字起替换（中文人名常就 2–3 个字）；路径和密钥规则照常兜底。
  const WORD = /[A-Za-z0-9_]/;
  const literalPattern = literals.length ? new RegExp(literals.map(s => (WORD.test(s[0]) ? '(?<![A-Za-z0-9_])' : '')
    + escapeRegExp(s) + (WORD.test(s[s.length - 1]) ? '(?![A-Za-z0-9_])' : '')).join('|'), 'gi') : null;
  // 本机主目录按原样整段替换（用户名带空格时通用规则只能认到空格前）。
  const homes = (Array.isArray(homeDirs) ? homeDirs : []).map(h => String(h || '').replace(/[\\/]+$/, '')).filter(h => h.length >= 4)
    .map(h => new RegExp(h.split(/[\\/]+/).map(escapeRegExp).join(String.raw`(?:[\\/]+|%5[cC]|%2[fF])`)
      .replace(/ /g, '(?: |%20)'), 'gi'));
  return function redact(value) {
    let text = String(value ?? '');
    text = text.replace(PEM, '[私钥已隐去]');
    // 先把本机主目录整段缩成 ~（带空格的用户名也能认全），再认 ~ 开头的 Hub 数据目录。
    for (const home of homes) text = text.replace(home, '~');
    text = text.replace(HUB_DIR, '[Hub 内部路径]');
    text = text.replace(HOME_DIR, '~');
    for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[密钥已隐去]');
    text = text.replace(AUTH_SCHEME, '$1[密钥已隐去]').replace(COOKIE, '$1[已隐去]').replace(KEY_VALUE, '$1[已隐去]').replace(EMAIL, '[邮箱已隐去]');
    if (literalPattern) text = text.replace(literalPattern, '[账号已隐去]');
    return text;
  };
}

// ── 记录 → 条目：比 Markdown 导出多带思考、工具和图片 ──
function toolResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) {
    return result.map(block => {
      if (typeof block === 'string') return block;
      if (block?.type === 'text') return block.text || '';
      if (block?.type === 'image') return '[图片]';
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof result === 'object' && typeof result.text === 'string') return result.text;
  try { return JSON.stringify(result, null, 2); } catch { return String(result); }
}

function toolInputText(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
}

function toolBrief(tool) {
  const input = tool?.input && typeof tool.input === 'object' ? tool.input : {};
  const brief = input.description || input.command || input.file_path || input.path || input.pattern || input.url || input.query || '';
  return String(brief).replace(/\s+/g, ' ').trim().slice(0, 90);
}

function normalize(value) { return String(value ?? '').replace(/\r\n?/g, '\n').trim(); }

function htmlEntries(turns, sessionKind) {
  const entries = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (!turn || (turn.role !== 'user' && turn.role !== 'assistant')) continue;
    if (turn.source === 'hub-command') continue;
    const text = normalize(turn.role === 'user' ? (turn.assistantContext?.userText ?? turn.text) : require('../core/brief-detail-split').stripDetailMarkers(turn.text));
    const thinking = turn.role === 'assistant' ? normalize(Array.isArray(turn.thinking) ? turn.thinking.join('\n\n---\n\n') : turn.thinking) : '';
    const tools = turn.role === 'assistant' && Array.isArray(turn.toolCalls) ? turn.toolCalls.filter(Boolean).map(tool => ({
      name: String(tool.name || '工具'), brief: toolBrief(tool), input: toolInputText(tool.input),
      result: toolResultText([tool.result, tool.output, tool.resultDisplay].find(value => value != null && value !== '')), isError: !!tool.isError,
    })) : [];
    const attachments = turn.role === 'user' && Array.isArray(turn.attachments) ? turn.attachments.filter(Boolean).map(a => (typeof a === 'object' ? { ...a, attachmentCwd: turn.attachmentCwd } : { url: String(a) })) : [];
    if (!text && !thinking && !tools.length && !attachments.length) continue;
    const kind = isCodeAgentKind(sessionKind) ? 'codeagent' : (turn.kind || sessionKind);
    const entry = { role: turn.role, text, thinking, tools, attachments, kind, model: turn.model, ts: turn.ts };
    const previous = entries[entries.length - 1];
    if (previous && previous.role === entry.role && previous.text === entry.text && !entry.tools.length && !entry.thinking && !entry.attachments.length
      && assistantSender(previous) === assistantSender(entry)) continue;
    entries.push(entry);
  }
  return entries;
}

// ── Markdown：沿用卡片的 marked + 中文加粗修正；原始 HTML 当文字显示，链接只留 http(s)/mailto ──
function fileNameOf(ref) {
  const clean = String(ref || '').split(/[?#]/)[0];
  try { return decodeURIComponent(clean.split(/[\\/]/).pop() || '') || '图片'; } catch { return clean.split(/[\\/]/).pop() || '图片'; }
}

// 整个文件内嵌图片的总量上限，超了只留文件名，免得几百张图把网页撑到几百 MB、生成时占满内存。
function createImageBudget(limit = MAX_TOTAL_IMAGE_BYTES) {
  let left = limit;
  return {
    get left() { return left; },
    take(size) { if (size > left) return false; left -= size; return true; },
  };
}

function createMarkdown(redact, budget = createImageBudget()) {
  const md = new Marked({ breaks: true, gfm: true });
  installCjkEmphasis(md);
  installCjkAutolink(md);
  installConversationRanges(md);
  md.use({
    renderer: {
      html(token) { return escapeHtml(token.text); },
      link(token) {
        const label = this.parser.parseInline(token.tokens || []);
        const href = String(token.href || '');
        if (!/^(https?:|mailto:)/i.test(href)) return label;
        return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
      },
      image(token) {
        const href = String(token.href || '');
        const alt = escapeHtml(token.text || '图片');
        const size = Math.ceil(href.length * 0.75);
        if (DATA_IMAGE.test(href) && size <= MAX_IMAGE_BYTES && budget.take(size)) return '<img class="x-img" src="' + escapeHtml(href) + '" alt="' + alt + '">';
        if (DATA_IMAGE.test(href)) return '<span class="x-img-ph">[' + (size > MAX_IMAGE_BYTES ? '图片超过 2 MB 未内嵌：' : '内嵌图片已满 20 MB，未内嵌：') + alt + ']</span>';
        return '<span class="x-img-ph">[图片：' + escapeHtml(redact(fileNameOf(href))) + ']</span>';
      },
      code(token) {
        const lang = String(token.lang || '').trim().split(/\s+/)[0];
        const note = /^mermaid$/i.test(lang) ? '<div class="x-code-note">mermaid 图（离线保留源码）</div>' : '';
        return note + '<pre class="x-code"' + (lang ? ' data-lang="' + escapeHtml(lang) + '"' : '') + '><code>' + escapeHtml(token.text) + '</code></pre>\n';
      },
    },
  });
  return text => md.parse(redact(text), { conversationRanges: true });
}

const CSS = `
:root{color-scheme:light;--x-bg:#f4f6f9;--x-fg:#1f2a37;--x-line:#dde3ea;--x-muted:#5e6d7e;--x-faint:#7b8796;--x-user-bg:#e9eef5;--x-user-line:#d6dee8;--x-accent:#3478f6;--x-soft:#eef2f7;--x-code-bg:#f7f9fb;--x-surface:#fff;--x-danger:#cf0a2c;--x-think-bg:#fbfcfd}
*{box-sizing:border-box}
body{margin:0;background:var(--x-bg);color:var(--x-fg);font:15px/1.8 "Microsoft YaHei","PingFang SC","Segoe UI",sans-serif}
.x-page{max-width:880px;margin:0 auto;padding:28px clamp(14px,4vw,40px) 64px}
.x-head{border-bottom:1px solid var(--x-line);padding-bottom:14px;margin-bottom:20px}
.x-head h1{font-size:22px;line-height:1.4;margin:0 0 8px;overflow-wrap:anywhere}
.x-meta{display:flex;flex-wrap:wrap;gap:6px 16px;color:var(--x-muted);font-size:13px}
.turn-card{margin:0 0 22px}
.turn-head{display:flex;align-items:baseline;gap:10px;margin-bottom:6px}
.turn-who{font-size:13px;font-weight:600;color:var(--x-fg)}
.turn-meta{font-size:11px;color:var(--x-faint)}
.turn-body{overflow-wrap:anywhere;min-width:0}
.turn-card.user .turn-body{background:var(--x-user-bg);border:1px solid var(--x-user-line);border-radius:12px;padding:12px 16px}
.turn-card.assistant .turn-body{border-left:2px solid var(--x-accent);padding:2px 0 2px 16px}
.conversation-user-text{white-space:pre-wrap}
.turn-body p{margin:0 0 10px}
.turn-body p:last-child{margin-bottom:0}
.turn-body h1,.turn-body h2,.turn-body h3,.turn-body h4{line-height:1.4;margin:14px 0 8px}
.turn-body table{border-collapse:collapse;display:block;max-width:100%;overflow-x:auto;margin:8px 0}
.turn-body th,.turn-body td{border:1px solid var(--x-user-line);padding:4px 10px;text-align:left}
.turn-body th{background:var(--x-soft)}
.turn-body blockquote{margin:8px 0;padding:2px 12px;border-left:3px solid var(--x-user-line);color:var(--x-muted)}
.turn-body code{font:13px/1.6 Consolas,"Cascadia Mono",monospace;background:var(--x-soft);border-radius:4px;padding:1px 4px}
pre.x-code,.x-pre{background:var(--x-code-bg);border:1px solid var(--x-line);border-radius:8px;padding:10px 12px;overflow-x:auto;margin:8px 0;white-space:pre;font:13px/1.6 Consolas,"Cascadia Mono",monospace}
pre.x-code code{background:none;padding:0}
.x-pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:none}
.x-code-note{font-size:12px;color:var(--x-faint);margin-top:8px}
.turn-body a{color:var(--x-accent)}
.x-img{display:block;max-width:100%;height:auto;border:1px solid var(--x-line);border-radius:8px;margin:8px 0}
.x-img-ph{color:var(--x-faint);font-size:13px}
.conversation-attachments{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.conversation-attachments .x-img{max-width:min(100%,360px);margin:0}
details.conversation-activity{margin:6px 0;border:1px solid var(--x-line);border-radius:8px;background:var(--x-surface);font-size:13px}
details.conversation-activity>summary{cursor:pointer;padding:6px 12px;color:var(--x-muted);overflow-wrap:anywhere}
details.conversation-activity[open]>summary{border-bottom:1px solid var(--x-soft)}
details.conversation-activity>.x-inner{padding:6px 12px 10px}
.x-label{font-size:12px;color:var(--x-faint);margin-top:6px}
.x-tool-error>summary{color:var(--x-danger)}
.x-thinking .x-pre{color:var(--x-muted);background:var(--x-think-bg)}
.x-foot{margin-top:32px;color:var(--x-faint);font-size:12px;text-align:center}
@media (max-width:600px){body{font-size:14px}.x-head h1{font-size:19px}.turn-card.assistant .turn-body{padding-left:10px}}
@media print{details.conversation-activity{break-inside:avoid}}
`;

function clip(text) {
  const value = String(text || '');
  return value.length > MAX_TOOL_TEXT ? value.slice(0, MAX_TOOL_TEXT) + `\n…（已截断 ${value.length - MAX_TOOL_TEXT} 字）` : value;
}

function timeLabel(ts) {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function renderAttachments(attachments, loadImage, redact, budget) {
  const parts = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const attachment = attachments[i];
    const fallbackName = redact(attachment.name || fileNameOf(attachment.path || attachment.url || '') || `图片 ${i + 1}`);
    let loaded = null;
    const limit = Math.min(MAX_IMAGE_BYTES, budget.left);
    try { loaded = loadImage && limit > 0 ? await loadImage(attachment, { maxBytes: limit }) : null; } catch { loaded = null; }
    const size = loaded?.dataUri ? Math.ceil(loaded.dataUri.length * 0.75) : 0;
    if (loaded?.dataUri && DATA_IMAGE.test(loaded.dataUri) && budget.take(size)) {
      parts.push('<img class="x-img" src="' + escapeHtml(loaded.dataUri) + '" alt="' + escapeHtml(fallbackName) + '">');
    } else {
      const full = limit <= 0 || (loaded?.tooBig && Number.isFinite(loaded.size) && loaded.size <= MAX_IMAGE_BYTES)
        || (!!loaded?.dataUri && DATA_IMAGE.test(loaded.dataUri));
      const reason = full ? '内嵌图片已满 20 MB，未内嵌：' : loaded?.tooBig ? '图片超过 2 MB 未内嵌：' : '图片：';
      parts.push('<span class="x-img-ph">[' + reason + escapeHtml(fallbackName) + ']</span>');
    }
  }
  return parts.length ? '<div class="conversation-attachments">' + parts.join('') + '</div>' : '';
}

function renderTool(tool, redact) {
  const summary = '工具 · ' + escapeHtml(redact(tool.name)) + (tool.brief ? ' · ' + escapeHtml(redact(tool.brief)) : '') + (tool.isError ? ' · 出错' : '');
  const input = tool.input ? '<div class="x-label">输入</div><pre class="x-pre">' + escapeHtml(redact(clip(tool.input))) + '</pre>' : '';
  const result = tool.result ? '<div class="x-label">结果</div><pre class="x-pre">' + escapeHtml(redact(clip(tool.result))) + '</pre>' : '';
  return '<details class="conversation-activity x-tool' + (tool.isError ? ' x-tool-error' : '') + '"><summary>' + summary + '</summary><div class="x-inner">'
    + (input + result || '<div class="x-label">（无详情）</div>') + '</div></details>';
}

const defaultTick = () => new Promise(resolve => setTimeout(resolve, 0));

async function formatSessionHtml({ title, turns, kind, model = '', now = new Date(), loadImage = null, secrets = [], homeDirs = [], onProgress = null, tick = defaultTick, batch = 40 }) {
  const entries = htmlEntries(turns, kind);
  const { hubNotice } = require('../core/hub-notice-identity');
  const rounds = entries.filter(entry => entry.role === 'user' && !hubNotice(entry.text)).length;
  if (!entries.length) return { html: '', rounds: 0, entries: 0, title: '' };
  const redact = createRedactor(secrets, { homeDirs });
  const budget = createImageBudget();
  const markdown = createMarkdown(redact, budget);
  // 回合上没记模型时（部分后端的记录不带），用会话当前模型补上页头。
  const senders = [...new Set(entries.filter(e => e.role === 'assistant')
    .map(e => assistantSender({ ...e, model: e.model || model }).replace(/^AI（|）$/g, '')))].filter(Boolean);
  const cleanTitle = redact(String(title || '对话').replace(/\s+/g, ' ').trim()) || '对话';
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const cards = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const isUser = entry.role === 'user';
    let body = '';
    if (!isUser && entry.thinking) {
      body += '<details class="conversation-activity x-thinking"><summary>思考过程</summary><div class="x-inner"><pre class="x-pre">'
        + escapeHtml(redact(clip(entry.thinking))) + '</pre></div></details>';
    }
    if (!isUser) body += entry.tools.map(tool => renderTool(tool, redact)).join('');
    if (entry.text) body += isUser ? '<div class="conversation-user-text">' + escapeHtml(redact(entry.text)) + '</div>' : markdown(entry.text);
    if (isUser && entry.attachments.length) body += await renderAttachments(entry.attachments, loadImage, redact, budget);
    const who = isUser ? (hubNotice(entry.text) ? 'Hub' : '我') : assistantSender(entry);
    cards.push('<section class="turn-card ' + (isUser ? 'user' : 'assistant') + '"><div class="turn-head"><span class="turn-who">'
      + escapeHtml(redact(who)) + '</span><span class="turn-meta">' + escapeHtml(timeLabel(entry.ts)) + '</span></div><div class="turn-body">'
      + body + '</div></section>');
    if ((i + 1) % batch === 0) {
      onProgress?.(i + 1, entries.length);
      await tick();
    }
  }
  onProgress?.(entries.length, entries.length);
  const html = '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
    + '<title>' + escapeHtml(cleanTitle) + '</title><style>' + CSS + '</style></head><body><main class="x-page">'
    + '<header class="x-head"><h1>' + escapeHtml(cleanTitle) + '</h1><div class="x-meta">'
    + '<span>后端/模型：' + escapeHtml(redact(senders.join('、') || '未知')) + '</span>'
    + '<span>导出时间：' + stamp + '</span><span>共 ' + rounds + ' 轮问答</span></div></header>'
    + cards.join('\n')
    + '<footer class="x-foot">离线存档 · 思考与工具过程默认折叠，点开可看</footer></main></body></html>\n';
  // title 是脱敏后的标题：建议文件名也用它，免得标题里的账号、路径跑进文件名。
  return { html, rounds, entries: entries.length, title: cleanTitle };
}

module.exports = { MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES, createRedactor, formatSessionHtml, htmlEntries, htmlExportFileName };
