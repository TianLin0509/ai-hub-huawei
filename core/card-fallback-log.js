'use strict';
// 卡片（CodeAgent serve）会话改走终端的原因落盘（C30，2026-12-13）：<数据目录>/logs/card-fallback.log，每行一条 JSON，满 256 KB 轮换一份。
// 为什么：建会话时直接走终端（冷却、这一版 deny 不生效、成员检查）和运行中改回终端（助理镜像没建成、serve 起不来、断线、守卫越过）
// 以前只打控制台，安装包上看不到；328 包上会议伴侣起成终端，会话里也没有原因（改建出的终端会话把原因丢了）。
// 只记显式字段：会话编号前 8 位、用途、阶段、来源和脱敏后截断到 300 字的原因，不记提示词与回复正文。
// 会话记录里的 codeagentServeFallbackReason 也用同一份（会落进会话文件）。
const path = require('node:path');

const MAX_BYTES = 256 * 1024;
const REASON_MAX = 300;

// 公司主域名与子公司 / 合作方邮箱域名（core/company-domain.js 的 DEFAULT_DOMAIN、PARTNER_MAIL）下的主机名，至少带一级子域。
// 334 发版泄露预检（2026-12-13）：不在这里写域名字面量；取不到域名时这一步跳过，其余脱敏照常。
function companyHostPattern() {
  try {
    const { DEFAULT_DOMAIN, PARTNER_MAIL } = require('./company-domain');
    const list = [...new Set([DEFAULT_DOMAIN, ...(PARTNER_MAIL || [])].filter(d => typeof d === 'string' && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(d)))];
    if (!list.length) return null;
    return new RegExp(`\\b(?:[a-z0-9-]+\\.)+(?:${list.map(d => d.replace(/\./g, '\\.')).join('|')})\\b`, 'gi');
  } catch { return null; }
}

function sanitizeFallbackReason(text) {
  let s = String(text == null ? '' : text);
  // 值的边界（复审 r2 P2-1）：遇到空白、引号、逗号分号、中英文右括号、句号、右方括号花括号就停，后半句人话保留。
  const V = `[^\\s"',;，；。、）)】」\\]}]`;
  // 网址先整段换掉（带 user:pass@host 的不被后面的邮箱规则切成两半）。
  s = s.replace(new RegExp(`\\b(?:https?|wss?|ftp):\\/\\/[^\\s"'<>，；。、）)】」\\]}]+`, 'gi'), '<网址>');
  try { s = require('./env-check').sanitize(s); } catch { /* 体检模块不可用时照下面的通用规则 */ }
  s = s
    .replace(/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>，；。）)]+/gi, '~')
    .replace(/\/(?:home|Users)\/[^/\s"'<>，；。）)]+/g, '~')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '<私钥>')
    // Authorization：键名可带引号，值可带引号，认证方案（Bearer / Basic / Token / Digest …）连同凭据一起换掉（复审 r2 P1-2）。
    .replace(new RegExp(`((["']?)\\b(?:Proxy-)?Authorization\\2\\s*[:=]\\s*)(["']?)(?:(?:Bearer|Basic|Token|Digest|ApiKey|Negotiate)\\s+)?${V}+`, 'gi'), '$1$3<密钥>')
    // 单独出现的 Basic 凭据：后面那串得像 base64（带数字、+ / =，或词中小写后接大写），不误伤「Basic Authentication」这类英文（复审 r2 P2-1）。
    .replace(/(?<![A-Za-z])Basic\s+(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/=]{8,}/g, 'Basic <密钥>')
    // 命令行参数里的令牌：--token <值> / --token=<值>（CodeAgent serve 的真实启动参数，复审 r2 P1-2）；
    // 参数前面得是空白或开头，不误伤 refresh-token、per-token 这类连字符写法（复审 r3 P2）。
    .replace(new RegExp(`(?<![\\w-])(--?[\\w-]*(?:token|secret|password|passwd|api[_-]?key)(?![\\w-])(?:=|\\s+))(["']?)${V}+`, 'gi'), '$1$2<略>')
    // 但要从词首起，不误伤 guardBypass（复审 r2 P2-1）。
    .replace(new RegExp(`((?:(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_-])*(?:pass(?:word|wd|phrase)?|pwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|cookie|credentials?|session[_-]?id)|口令|密码|密钥|令牌)\\s*["']?\\s*[:=：]\\s*["']?)(?!<)${V.slice(0, -1)}&]+`, 'gi'), '$1<略>')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '<密钥>')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9._-]+/g, '<密钥>')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '<密钥>');
  // 不带协议头的公司内网域名（如 DNS 报错里的主机名）：域名取自 core/company-domain.js，这里不另写域名。
  const hosts = companyHostPattern();
  if (hosts) s = s.replace(hosts, '<内网域名>');
  return s.slice(0, REASON_MAX);
}

function recordCardFallback(record = {}, { dataDir = null, maxBytes = MAX_BYTES, now = () => new Date().toISOString() } = {}) {
  try {
    const dir = dataDir || require('./data-dir').getHubDataDir();
    if (!dir) return false;
    const row = { at: now(), sessionId: String(record.sessionId || '').slice(0, 8) };
    for (const key of ['purpose', 'phase', 'source', 'guardReason']) if (record[key]) row[key] = String(record[key]).slice(0, 40);
    row.reason = sanitizeFallbackReason(record.reason);
    // 轮转复用 core/log-rotate.js（直接改名覆盖 .1，不先删旧备份；审查 r1 P2-2）。
    require('./log-rotate').appendRotating(path.join(dir, 'logs', 'card-fallback.log'), JSON.stringify(row) + '\n', { maxBytes });
    return true;
  } catch { return false; } // 诊断记录写不进不影响改走终端
}

module.exports = { recordCardFallback, sanitizeFallbackReason, MAX_BYTES, REASON_MAX };
