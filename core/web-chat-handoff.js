'use strict';
// CodeAgent → 外部 AI 网页版「去网页深聊 ↗」纯文字上下文拼装与本地基础敏感词替换（2026-12-07）：
// 公司环境中外部 AI 网页版不能上传文件、不能接入本地 Agent，仅可交互纯文字。
// 本模块将单轮或多轮本地问答拼装为免传文件的纯文本，并在写入剪贴板前对常见密钥（含 JSON 键值）、内网 IP（含 7.x 网段）、
// 内部主机名（含 *.inner / *.internal 等）及本地个人路径/工号（字母前缀工号，及上下文标明工号/账号的 8 位纯数字；裸 8 位数字如日期、金额、编号不动）做基础替换。
// 代码逻辑与中文姓名无法自动脱敏，提示语如实告知用户粘贴前务必自行检查信息安全（只复制/填草稿，绝不自动发出）。

const JSON_SECRET_KV_RE = /(['"]\b(?:api[_-]?key|api[_-]?token|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|session[_-]?token|csrf[_-]?token|id[_-]?token|bot[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|app[_-]?secret|webhook[_-]?secret|signing[_-]?secret|secret|password|passwd|pwd|token)\b['"]\s*:\s*['"])([^'"\r\n]{6,})(['"])/gi;
const SECRET_ASSIGN_RE = /\b((?:api[_-]?key|api[_-]?token|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|session[_-]?token|csrf[_-]?token|id[_-]?token|bot[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|app[_-]?secret|webhook[_-]?secret|signing[_-]?secret|secret|password|passwd|pwd|token)\s*[:=]\s*['"]?)([^\s'",;<>}{，。；、！？）】]{6,})/gi;
const CN_SECRET_ASSIGN_RE = /((?:密码|口令|密钥|秘钥|令牌)(?:\s*[（(][^)）]{1,24}[)）])?\s*(?:是|为)?\s*[:：=＝]\s*['"`]?)([^\s'"`,;<>}{，。；、）】]{6,})/g;
const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/g;
const BASIC_AUTH_RE = /((?:\bAuthorization['"]?\s*[:=]\s*['"]?)?\bBasic\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const BARE_TOKEN_NON_SECRET_RE = /^(?:\d+(?:[.,_]\d+)*(?:[kKmMgGbB]|万|亿|个|条)?|count|limit|usage|length|budget|window|size|empty|none|null|true|false|undefined|string|number|boolean|object)$/i;
const SK_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g;
// 含 RFC1918、CGNAT 100.64/10 及企业内网 7.x.x.x 网段
const PRIVATE_IPV4_RE = /\b(?:7\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}|10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}|192\.168(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2})\b/g;
// 内部域名与内网主机后缀（.inner / .internal / .intra / .corp / .lan / .local 等）
const INTERNAL_CORP_SUFFIX = ['hua' + 'wei\\.com', 'hihonor\\.com'].join('|');
const INTERNAL_HOST_RE = new RegExp(`\\b(?:(?:[\\w-]+\\.)*(?:${INTERNAL_CORP_SUFFIX}|openx\\.[\\w.-]+|rnd\\.[\\w.-]+)|(?:[\\w-]+\\.)+(?:inner|internal|intra|corp|lan|local|home\\.arpa))\\b`, 'gi');
const WIN_USER_PATH_RE = /\b([A-Za-z]:[\\/]+Users[\\/]+)([^\\/\s'":<>|]+)/gi;
const UNIX_USER_PATH_RE = /(\/(?:home|Users)\/)([^/\s'":<>|]+)/g;
// 工号认这几类：字母前缀 + 7~8 位数字（v 开头是版本号，不算）；外包账号 wx / lwx / swx 等 + 6~7 位数字；
// 上下文标明是工号/账号/ID 的 8 位纯数字（「工号：」「工号是」「工号(…)」「ID: …」）；以 00 开头的 8 位纯数字；
// 「姓名 + 8 位数字」（2~4 个汉字后跟 8 位数字，中间可隔空格或「、：:（(，,/／」，如「张三 00512345」「王五、30012345」「张三，30012345」「张三 / 30012345」）。
// 其余裸 8 位纯数字（日期、金额、单号、编号、小区号、计数）保持原样。
const STAFF_ID_RE = /(?<![A-Za-z0-9])(?:[a-zA-Z][03]0\d{5,6}|[a-uw-zA-UW-Z]\d{8}|[a-zA-Z]{0,3}[wW][xX]\d{6,7})(?![A-Za-z0-9])/g;
const LABELED_NUMERIC_STAFF_RE = /((?:工号|员工号|账号|帐号|staff[_\s-]*id|emp(?:loyee)?[_\s-]*id|user[_\s-]*id|account(?:[_\s-]*id)?|(?<![A-Za-z])id)\s*(?:[:：#=]|是|为|[（(])?\s*)(\d{8})(?!\d)/gi;
// 00 开头的兜底：前后挨着字母或数字的不算（提交号片段 9f00123456ab 不动），挨着小数点的也不算。
const LEADING_ZERO_STAFF_RE = /(?<![A-Za-z0-9]|\d\.)00\d{6}(?![A-Za-z0-9]|\.\d)/g;
// 汉字串 + 分隔 + 8 位数字；后面紧跟计量字（「12345678 条」）的是计数，不算。
const NAME_NUMERIC_STAFF_RE = /([一-龥]{2,12})(\s*(?:[、：:（(，,/／]\s*)?)(\d{8})(?!\d|\.\d)(?!\s*[条个次件张项行元万亿笔包帧])/g;
// 姓名前面那个字：是金额、日期、编号、计量一类的字眼，说明后面不是人名（只看姓名前的字，不看姓名本身，「金晶」「李明月」照常认）。
const BEFORE_NAME_STOP = /[额期号码价费款算次量数计共约在到于定窗口前后元年月日天时间批单编序版本第钱度率区条]/;
// 紧挨号码的那个字（词尾）：是名词或动词词尾（小区、预算、包含、发货、订单号……），这串汉字整体不是人名。
const WORD_END_STOP = /[额期号码价费款算次量数计共约为是在到于至定含区条批单编序版率度元年间取货收发送拉付欠余剩总值差位个项件张页段帧包]/;
const VALID_YYYYMMDD_RE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

function sanitizeForExternalWeb(input) {
  let text = String(input ?? '').replace(/\r\n?/g, '\n');
  const hits = { secrets: 0, internalIps: 0, internalHosts: 0, pathsOrIds: 0 };

  text = text.replace(BEARER_RE, (_m, prefix) => {
    hits.secrets++;
    return `${prefix}<REDACTED_TOKEN>`;
  });
  text = text.replace(BASIC_AUTH_RE, (m, prefix, val) => {
    if (/^<REDACTED/i.test(val)) return m;
    const hasAuthHeader = /authorization/i.test(prefix);
    const looksBase64Cred = val.length >= 12 && (/={1,2}$/.test(val) || (/[A-Za-z]/.test(val) && /[\d+/]/.test(val)));
    if (!hasAuthHeader && !looksBase64Cred) return m;
    hits.secrets++;
    return `${prefix}<REDACTED_TOKEN>`;
  });
  text = text.replace(SK_TOKEN_RE, () => {
    hits.secrets++;
    return '<REDACTED_KEY>';
  });
  text = text.replace(JSON_SECRET_KV_RE, (m, prefix, val, suffix) => {
    if (/^<REDACTED/i.test(val)) return m;
    if (/^['"]token['"]/i.test(prefix) && BARE_TOKEN_NON_SECRET_RE.test(val)) return m;
    hits.secrets++;
    return `${prefix}<REDACTED_SECRET>${suffix}`;
  });
  text = text.replace(SECRET_ASSIGN_RE, (m, prefix, val) => {
    if (/^<REDACTED/i.test(val)) return m;
    if (/^token\s*[:=]/i.test(prefix) && BARE_TOKEN_NON_SECRET_RE.test(val)) return m;
    hits.secrets++;
    return `${prefix}<REDACTED_SECRET>`;
  });
  text = text.replace(CN_SECRET_ASSIGN_RE, (m, prefix, val) => {
    if (/^<REDACTED/i.test(val)) return m;
    hits.secrets++;
    return `${prefix}<REDACTED_SECRET>`;
  });
  text = text.replace(PRIVATE_IPV4_RE, () => {
    hits.internalIps++;
    return '<INTERNAL_IP>';
  });
  text = text.replace(INTERNAL_HOST_RE, () => {
    hits.internalHosts++;
    return '<INTERNAL_HOST>';
  });
  text = text.replace(WIN_USER_PATH_RE, (m, prefix, user) => {
    if (/^(?:Public|Default|All Users|<USER>)$/i.test(user)) return m;
    hits.pathsOrIds++;
    return `${prefix}<USER>`;
  });
  text = text.replace(UNIX_USER_PATH_RE, (m, prefix, user) => {
    if (/^(?:shared|<USER>)$/i.test(user)) return m;
    hits.pathsOrIds++;
    return `${prefix}<USER>`;
  });
  text = text.replace(STAFF_ID_RE, () => {
    hits.pathsOrIds++;
    return '<STAFF_ID>';
  });
  text = text.replace(LABELED_NUMERIC_STAFF_RE, (_m, prefix) => {
    hits.pathsOrIds++;
    return `${prefix}<STAFF_ID>`;
  });
  text = text.replace(NAME_NUMERIC_STAFF_RE, (m, name, gap, digits) => {
    if (VALID_YYYYMMDD_RE.test(digits) || WORD_END_STOP.test(name.slice(-1))) return m;
    // 姓名取汉字串末尾 2~4 个字，任一种切法前面那个字不是停用字（或前面没有字）就算人名。
    const looksLikeName = [2, 3, 4].some(len => len <= name.length && !BEFORE_NAME_STOP.test(name.charAt(name.length - len - 1)));
    if (!looksLikeName) return m;
    hits.pathsOrIds++;
    return `${name}${gap}<STAFF_ID>`;
  });
  text = text.replace(LEADING_ZERO_STAFF_RE, () => {
    hits.pathsOrIds++;
    return '<STAFF_ID>';
  });

  const count = hits.secrets + hits.internalIps + hits.internalHosts + hits.pathsOrIds;
  return { text, count, hits };
}

function formatSecurityNotice({ count = 0 } = {}) {
  const prefix = count > 0
    ? `已复制纯文字上下文（仅基础替换 ${count} 处常见密钥/内网地址/工号）`
    : '已复制纯文字上下文';
  return `${prefix} · 代码和姓名不会脱敏，请自己检查信息安全后再粘贴到外部网页。`;
}

function buildWebChatHandoff({ userText = '', assistantText = '', entries = null } = {}) {
  let raw = '';
  if (Array.isArray(entries) && entries.length > 0) {
    const blocks = entries
      .map(e => ({ role: e?.role === 'user' ? '提问' : '当前方案 / 回答', text: String(e?.text || '').trim() }))
      .filter(e => e.text);
    if (blocks.length === 1) {
      raw = blocks[0].text;
    } else if (blocks.length > 1) {
      raw = blocks.map((b, idx) => `【第 ${idx + 1} 段 · ${b.role}】\n${b.text}`).join('\n\n')
        + '\n\n请基于以上纯文字上下文帮我审视方案、指出潜在盲区或给出改进思路：';
    }
  } else {
    const q = String(userText || '').trim();
    const a = String(assistantText || '').trim();
    if (q && a) {
      raw = `【背景问题】\n${q}\n\n【当前方案 / 本地 Agent 回答】\n${a}\n\n请基于以上上下文帮我审视方案、指出潜在问题或给出优化思路：`;
    } else {
      raw = a || q;
    }
  }

  if (!raw) return { ok: false, text: '', count: 0, hits: { secrets: 0, internalIps: 0, internalHosts: 0, pathsOrIds: 0 }, notice: '没有可复制的文字内容。' };
  const sanitized = sanitizeForExternalWeb(raw);
  return {
    ok: true,
    text: sanitized.text,
    count: sanitized.count,
    hits: sanitized.hits,
    notice: formatSecurityNotice({ count: sanitized.count }),
  };
}

module.exports = {
  sanitizeForExternalWeb,
  formatSecurityNotice,
  buildWebChatHandoff,
};
