'use strict';
// WeLink 助手群聊协议解析、富媒体线性占位与受控准入闸门（参照 we-crew 网关演进协议）：
//   - 正文 7 字段容错提取（先截断 <= 64 KB 防超大载荷）、引用卡片（cardContext）剥离
//   - 前导/内联 @提及 剥离与防误触：严格校验是否命中助手 appName 或网关 @bot 标记，避免 @其他同事 误触发
//   - 富媒体标记 /:um_begin{...}/:um_end 线性 indexOf 单遍扫描（单块 <= 4096、单条 <= 20 块），杜绝平方级正则回溯
//   - 工号比对直接复用 welink-account.same，严禁外包/跨前缀账号冒充正式工号管理员
//   - GroupGate 默认安全锁：群聊默认关闭；开启后须命中群白名单、@机器人触发、管理员/白名单成员分级授权
//   - 审批/提问卡片默认拒绝：群内仅管理员/创建者可操作，私聊在 owner 与创建者均未知时一律拒绝

const welinkAccount = require('./welink-account');

const MAX_MENTIONS = 16;
const MAX_INBOUND_TEXT_CHARS = 64 * 1024;
const MAX_QUOTE_CARD_CHARS = MAX_INBOUND_TEXT_CHARS;
const MAX_UM_BLOCK_CHARS = 4096;
const MAX_UM_BLOCKS = 20;
const DEFAULT_DENY_COOLDOWN_MS = 30000;
const DENY_CACHE_MAX = 500;
const REPORT_MODES = Object.freeze(['all', 'final', 'tool']);

const UM_OPEN = '/:um_begin{';
const UM_CLOSE = '}/:um_end';
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const LEADING_ZERO_WIDTH_RE = /^[\u200B-\u200D\uFEFF]+/;
const SPECIAL_MENTION_RE = /^[ \t]*@([^\n\r@\u2005\u200A\u202F\u3000]{1,80})[\u2005\u200A\u202F]+/;
const SLASH_CMD_RE = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})(?:\s+([\s\S]*))?$/;
// 保留字母前缀（如 x00123456、lwx1234567、00123456），供 welink-account.same 严格校验。
const CREATOR_ACCOUNT_RE = /^[A-Za-z0-9-]+_([A-Za-z]{0,3}\d{5,12})_[A-Za-z0-9_-]+$/;

function clampInboundText(text) {
  const s = String(text ?? '');
  return s.length > MAX_INBOUND_TEXT_CHARS ? s.slice(0, MAX_INBOUND_TEXT_CHARS) : s;
}

function firstNonEmptyString(candidates) {
  for (const v of candidates) {
    if (typeof v === 'string' && v.length > 0) return clampInboundText(v);
  }
  return '';
}

// 7 字段正文容错提取：msg.content -> payload.content -> payload.text -> payload.msgContent -> payload.message -> payload.contentText -> msg.text
function extractChatText(m) {
  if (!m || typeof m !== 'object') return '';
  const p = m.payload && typeof m.payload === 'object' ? m.payload : {};
  return firstNonEmptyString([
    m.content,
    p.content,
    p.text,
    p.msgContent,
    p.message,
    p.contentText,
    m.text,
  ]);
}

function stripZeroWidth(text) {
  return String(text ?? '').replace(ZERO_WIDTH_RE, '');
}

function sanitizeInline(val, maxLen = 64) {
  return String(val ?? '')
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .replace(/[\[\]]/g, '')
    .trim()
    .slice(0, maxLen);
}

// 群内引用历史消息再 @助手时，正文外层常包一层 {"cardType":65,"cardContext":{"preMsg":...,"replyMsg":{"content":...}}}。
function extractQuoteCard(text) {
  const raw = clampInboundText(text);
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith('{') || trimmed.length > MAX_QUOTE_CARD_CHARS || !trimmed.includes('cardContext')) {
    return { text: raw, extracted: false, quoteCard: null };
  }
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return { text: raw, extracted: false, quoteCard: null }; }
  if (!parsed || typeof parsed !== 'object' || !parsed.cardContext || typeof parsed.cardContext !== 'object') {
    return { text: raw, extracted: false, quoteCard: null };
  }
  const reply = parsed.cardContext.replyMsg;
  if (!reply || typeof reply !== 'object' || typeof reply.content !== 'string') {
    return { text: raw, extracted: false, quoteCard: null };
  }
  const pre = parsed.cardContext.preMsg && typeof parsed.cardContext.preMsg === 'object' ? parsed.cardContext.preMsg : null;
  const quotedAuthor = pre && typeof pre.nameZH === 'string' ? sanitizeInline(pre.nameZH, 40) : '';
  const quotedContent = pre && typeof pre.content === 'string' ? sanitizeInline(pre.content, 200) : '';
  return {
    text: clampInboundText(reply.content),
    extracted: true,
    quoteCard: (quotedAuthor || quotedContent) ? { quotedAuthor, quotedContent } : null,
  };
}

// 检测正文内联是否精确 @ 了助手（用于「帮我看下 @MyBot 这个问题」场景，避免误伤 @其他同事）。
function hasInlineBotMention(text, appName) {
  const cleanName = String(appName || '').trim();
  if (!cleanName) return false;
  const s = stripZeroWidth(text);
  const target = '@' + cleanName.toLowerCase();
  const lower = s.toLowerCase();
  let from = 0;
  while (from < lower.length) {
    const idx = lower.indexOf(target, from);
    if (idx < 0) return false;
    const prev = idx === 0 ? '' : lower[idx - 1];
    const afterIdx = idx + target.length;
    const next = afterIdx >= lower.length ? '' : s[afterIdx];
    const prevOk = idx === 0 || /[\s\u2005\u200A\u202F,，。!！?？:：;；(（]/.test(prev);
    const nextOk = next === '' || next === ' ' || next === '\t' || next === '\n' || next === '\r'
      || next === '\u2005' || next === '\u200A' || next === '\u202F';
    if (prevOk && nextOk) return true;
    from = idx + 1;
  }
  return false;
}

// 剥离前导 @提及并严格判断是否真的 @ 了本助手：
//   1. 认客户端特殊分隔符 U+2005 / U+200A / U+202F（标签内允许普通空格，兼容带空格的助手名）；
//   2. 普通 ASCII 空格仅当标签精确等于本助手 appName（忽略首尾空白）时剥离；
//   3. 中文全角空格 U+3000 与普通空格的 @其他同事 不剥离；
//   4. 当 appName 已知时，只有前导提及中真的包含 appName 才剥离前导提及并设 mentionedBot=true；
//      若仅 @ 了其他同事（如 "@某同事\u2005今天开会吗"），不破坏正文且 stripped=false、mentionedBot=false；
//      若正文内联包含精确 @appName，则 mentionedBot=true；
//   5. 当 appName 未知时，仍剥离前导 U+2005 提及供命令提取，但 mentionedBot=false（需网关显式 @bot 标记才能触发群响应）。
function stripLeadingMention(text, appName = '') {
  const original = String(text ?? '');
  let cur = original;
  const cleanName = String(appName || '').trim();
  const cleanLower = cleanName.toLowerCase();
  const mentions = [];
  for (let i = 0; i < MAX_MENTIONS; i += 1) {
    cur = cur.replace(LEADING_ZERO_WIDTH_RE, '');
    const m = SPECIAL_MENTION_RE.exec(cur);
    if (m) {
      mentions.push(m[1].trim());
      cur = cur.slice(m[0].length);
      continue;
    }
    if (cleanName) {
      const lead = cur.match(/^[ \t]*/)[0];
      const rest = cur.slice(lead.length).replace(LEADING_ZERO_WIDTH_RE, '');
      const prefix = '@' + cleanName;
      if (rest.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
        const after = rest.slice(prefix.length);
        if (after === '') {
          mentions.push(cleanName);
          cur = '';
          continue;
        }
        const sp = /^[ \t]+/.exec(after);
        if (sp) {
          mentions.push(cleanName);
          cur = after.slice(sp[0].length);
          continue;
        }
      }
    }
    break;
  }
  const leadingMatchedBot = !!cleanName && mentions.some(x => x.toLowerCase() === cleanLower);
  if (cleanName && mentions.length > 0 && !leadingMatchedBot) {
    // 已知助手名，但前导 @ 全是其他同事：绝不剥离原文，也不当作 @机器人。
    const inlineBot = hasInlineBotMention(original, cleanName);
    return { text: original, stripped: false, mentionedBot: inlineBot, mentions: [] };
  }
  const mentionedBot = leadingMatchedBot || (!!cleanName && hasInlineBotMention(cur, cleanName));
  return { text: cur, stripped: mentions.length > 0, mentionedBot, mentions };
}

function formatByteSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mediaKindFromType(mediaType, filename = '', mimeType = '') {
  const mt = String(mediaType || '').trim();
  if (/^(?:img|image|pic|picture|photo)$/i.test(mt)) return 'image';
  if (/^(?:video|shortvideo|sight)$/i.test(mt)) return 'video';
  if (/^(?:audio|voice)$/i.test(mt)) return 'audio';
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = String(filename || '').trim().toLowerCase();
  if (/\.(?:png|jpe?g|webp|gif|bmp)$/i.test(ext)) return 'image';
  if (/\.(?:mp4|mov|avi|mkv|wmv|flv|webm|m4v|3gp)$/i.test(ext)) return 'video';
  if (/\.(?:mp3|wav|aac|m4a|ogg|amr|silk|flac|opus)$/i.test(ext)) return 'audio';
  return 'file';
}

function parseUmInner(raw, inner) {
  const fields = String(inner || '').split('|');
  let link = String(fields[0] || '').trim();
  let mediaType = String(fields[1] || '').trim();
  // 兼容无 | 分隔的旧式图片/表情标记：/:um_begin{https://...;w:120;h:120;}/:um_end
  if (fields.length === 1 && link.includes(';')) {
    const semi = link.indexOf(';');
    const head = link.slice(0, semi).trim();
    const tail = link.slice(semi + 1);
    if (/^https?:\/\//i.test(head)) {
      link = head;
      if (!mediaType && /(?:^|;)\s*[wh]\s*:\s*\d+/i.test(tail)) mediaType = 'Img';
    }
  }
  mediaType = mediaType || 'File';
  const sizeRaw = fields[2] !== undefined && String(fields[2]).trim() !== '' ? Number(fields[2]) : NaN;
  const size = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : undefined;
  const filename = String(fields[3] || '').trim() || undefined;
  const extra = String(fields[5] || '');
  const segments = extra.split(';').map(s => s.trim()).filter(Boolean);
  const accessCode = segments.length > 0 ? segments[segments.length - 1] : undefined;
  const meta = String(fields[6] || '');
  const md5Match = /(?:^|;)\s*md5:([A-Za-z0-9_-]+)/i.exec(meta);
  const md5 = md5Match ? md5Match[1] : undefined;
  const cdnMatch = /(?:^|;)\s*cdnUrl:\s*([^;]+)/i.exec(meta);
  const cdnUrl = cdnMatch && cdnMatch[1].trim() ? cdnMatch[1].trim() : undefined;
  const kind = mediaKindFromType(mediaType, filename);
  return {
    link,
    mediaType,
    kind,
    ...(size !== undefined ? { size } : {}),
    ...(filename ? { filename } : {}),
    ...(accessCode ? { accessCode } : {}),
    ...(md5 ? { md5 } : {}),
    ...(cdnUrl ? { cdnUrl } : {}),
    raw,
  };
}

// 安全占位提示：隐藏分享访问码与原始链接，保留类型、文件名和大小。
function richMediaPlaceholder(info) {
  const label = info.kind === 'image' ? '图片附件' : info.kind === 'video' ? '视频附件' : info.kind === 'audio' ? '语音附件' : '文件附件';
  const fallbackName = info.kind === 'image' ? '未命名图片' : info.kind === 'video' ? '未命名视频' : info.kind === 'audio' ? '未命名语音' : '未命名文件';
  const name = info.filename ? sanitizeInline(info.filename, 80) : fallbackName;
  const sz = formatByteSize(info.size);
  return sz ? `[${label}: ${name} (${sz})]` : `[${label}: ${name}]`;
}

// 线性单遍扫描 /:um_begin{...}/:um_end（O(n)，无正则回溯；单块 <= 4096 字符，单条最多 20 块）。
function extractAndFormatRichMedia(text) {
  const s = clampInboundText(text);
  if (!s.includes(UM_OPEN)) return { attachments: [], text: s, plainText: s };
  const attachments = [];
  const out = [];
  const plainOut = [];
  let cursor = 0;
  let copyFrom = 0;
  while (cursor < s.length && attachments.length < MAX_UM_BLOCKS) {
    const pos = s.indexOf(UM_OPEN, cursor);
    if (pos < 0) break;
    const innerStart = pos + UM_OPEN.length;
    const end = s.indexOf(UM_CLOSE, innerStart);
    // 后面完全没有闭合标记：立刻结束整次扫描，避免在海量未闭合标记上反复回溯。
    if (end < 0) break;
    // 若在闭合前出现下一个 /:um_begin{，说明当前开头未闭合，线性前进到下一个开头。
    const nextOpen = s.indexOf(UM_OPEN, innerStart);
    if (nextOpen >= 0 && nextOpen < end) {
      cursor = nextOpen;
      continue;
    }
    const blockLen = end - innerStart;
    if (blockLen > MAX_UM_BLOCK_CHARS) {
      cursor = end + UM_CLOSE.length;
      continue;
    }
    const inner = s.slice(innerStart, end);
    if (inner.includes('}')) {
      cursor = end + UM_CLOSE.length;
      continue;
    }
    const blockEnd = end + UM_CLOSE.length;
    const info = parseUmInner(s.slice(pos, blockEnd), inner);
    attachments.push(info);
    const before = s.slice(copyFrom, pos);
    out.push(before, richMediaPlaceholder(info));
    plainOut.push(before);
    copyFrom = blockEnd;
    cursor = blockEnd;
  }
  if (!attachments.length) return { attachments: [], text: s, plainText: s };
  const tail = s.slice(copyFrom);
  out.push(tail);
  plainOut.push(tail);
  return { attachments, text: out.join(''), plainText: plainOut.join('') };
}

function normalizeFrameAttachment(raw, fallbackType = '') {
  if (!raw || typeof raw !== 'object') return null;
  const link = String(raw.link || raw.url || raw.fileUrl || raw.imageUrl || raw.mediaUrl || raw.downloadUrl || '').trim();
  const cdnUrl = String(raw.cdnUrl || '').trim();
  const dataUrl = typeof raw.dataUrl === 'string' && raw.dataUrl.trim() ? raw.dataUrl.trim() : '';
  const dataBase64 = typeof raw.dataBase64 === 'string' && raw.dataBase64.trim()
    ? raw.dataBase64.trim()
    : (typeof raw.base64 === 'string' && raw.base64.trim() ? raw.base64.trim()
      : (typeof raw.data === 'string' && raw.data.trim() && !raw.data.trim().startsWith('http') ? raw.data.trim() : ''));
  if (!link && !cdnUrl && !dataUrl && !dataBase64) return null;
  const filename = String(raw.filename || raw.fileName || raw.name || '').trim() || undefined;
  const mimeType = String(raw.mimeType || raw.contentType || raw.mime || '').trim() || undefined;
  const mediaType = String(raw.mediaType || raw.msgType || raw.messageType || raw.type || fallbackType || '').trim()
    || (raw.imageUrl ? 'Img' : 'File');
  const kind = mediaKindFromType(mediaType, filename, mimeType);
  const sizeNum = Number(raw.size ?? raw.fileSize);
  const size = Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : undefined;
  const accessCode = String(raw.accessCode || raw.plainAccessCode || '').trim() || undefined;
  const md5 = String(raw.md5 || '').trim() || undefined;
  return {
    link,
    mediaType,
    kind,
    ...(size !== undefined ? { size } : {}),
    ...(filename ? { filename } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(accessCode ? { accessCode } : {}),
    ...(md5 ? { md5 } : {}),
    ...(cdnUrl ? { cdnUrl } : {}),
    ...(dataUrl ? { dataUrl } : {}),
    ...(dataBase64 ? { dataBase64 } : {}),
    source: 'frame',
  };
}

// 从入站网关帧的结构化附件字段提取附件元数据（仅用于私聊；严格限制条数防止超大数组攻击）。
function extractFrameAttachments(m) {
  if (!m || typeof m !== 'object') return [];
  const p = m.payload && typeof m.payload === 'object' ? m.payload : {};
  const out = [];
  const seen = new Set();
  const push = (item, fallbackType = '') => {
    if (out.length >= MAX_UM_BLOCKS) return;
    const norm = normalizeFrameAttachment(item, fallbackType);
    if (!norm) return;
    const key = norm.link || norm.cdnUrl || (norm.md5 ? 'md5:' + norm.md5 : '') || `inline:${out.length}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };
  for (const [list, fallbackType] of [
    [p.attachments, ''],
    [p.files, 'File'],
    [p.images, 'Img'],
    [p.mediaList, ''],
    [m.attachments, ''],
    [m.files, 'File'],
    [m.images, 'Img'],
  ]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (out.length >= MAX_UM_BLOCKS) break;
      if (typeof item === 'string' && item.trim()) push({ url: item.trim() }, fallbackType);
      else push(item, fallbackType);
    }
  }
  const singleUrl = p.imageUrl || p.fileUrl || p.mediaUrl || p.downloadUrl || m.imageUrl || m.fileUrl || m.mediaUrl || m.downloadUrl;
  const singleDataUrl = p.dataUrl || m.dataUrl;
  const singleBase64 = p.dataBase64 || p.base64 || m.dataBase64 || m.base64;
  if (singleUrl || singleDataUrl || singleBase64) {
    const inferredType = p.imageUrl || m.imageUrl ? 'Img' : (p.mediaType || p.msgType || p.messageType || m.mediaType || m.msgType || 'File');
    push({
      url: singleUrl || '',
      cdnUrl: p.cdnUrl || m.cdnUrl || '',
      filename: p.filename || p.fileName || m.filename || m.fileName || '',
      size: p.size ?? p.fileSize ?? m.size ?? m.fileSize,
      mimeType: p.mimeType || p.contentType || m.mimeType || m.contentType || '',
      mediaType: inferredType,
      accessCode: p.accessCode || p.plainAccessCode || m.accessCode || m.plainAccessCode || '',
      md5: p.md5 || m.md5 || '',
      dataUrl: singleDataUrl || '',
      dataBase64: singleBase64 || '',
    }, inferredType);
  }
  return out;
}

function parseAllRichMedia(text) {
  return extractAndFormatRichMedia(text).attachments;
}

function parseRichMedia(text) {
  return parseAllRichMedia(text)[0] || null;
}

function formatRichMedia(text) {
  return extractAndFormatRichMedia(text).text;
}

function parseSlashCommand(text) {
  const clean = stripZeroWidth(text).trim();
  const m = SLASH_CMD_RE.exec(clean);
  if (!m) return { isCommand: false, command: '', arg: '' };
  return { isCommand: true, command: m[1].toLowerCase(), arg: String(m[2] || '').trim() };
}

function normalizeGroupId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const idx = s.indexOf('#');
  return (idx >= 0 ? s.slice(0, idx) : s).trim();
}

// 从 assistantAccount（如 dig_x00123456_rand、dig_lwx1234567_rand、dig_00123456_rand）提取保留字母前缀的完整工号 token。
function extractCreatorAccountFromAssistant(assistantAccount) {
  const s = String(assistantAccount ?? '').trim();
  const m = CREATOR_ACCOUNT_RE.exec(s);
  return m ? m[1] : '';
}

// 向后兼容旧导出名：返回保留前缀的创建者工号（不再剥离前缀）。
function extractCreatorDigitsFromAssistant(assistantAccount) {
  return extractCreatorAccountFromAssistant(assistantAccount);
}

function normalizeStringList(list, transform = x => x) {
  const arr = Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[,，\r\n]+/) : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const v = transform(String(item).trim());
    if (v && !seen.has(v)) { seen.add(v); out.push(v); }
  }
  return out;
}

// 复用仓库统一的 welink-account.same：只允许完全相同，或无前缀 ↔ 单字母正式工号、wx ↔ lwx 合作方工号；
// 严禁 wx / 多字母前缀冒充正式工号，严禁跨前缀仅靠数字匹配。
function matchAccount(account, candidates = [], { creatorAccount = '', creatorDigits = '' } = {}) {
  const sender = String(account ?? '').trim();
  if (!sender) return false;
  const creator = String(creatorAccount || creatorDigits || '').trim();
  if (creator && welinkAccount.same(sender, creator)) return true;
  for (const raw of candidates || []) {
    const c = String(raw ?? '').trim();
    if (c && welinkAccount.same(sender, c)) return true;
  }
  return false;
}

// 旧绑定只有上次私聊的 owner。换号时原值会保留到 legacyOwner，
// 此后私聊改写 owner 不能改变群权限。新绑定以扫码或明确授权时的属主为准。
function botGroupOwner(st) {
  return st.boundOwner || st.legacyOwner || st.owner || '';
}

function matchesBotBinding(uid, st) {
  if (!uid) return false;
  if (st.boundOwner) return welinkAccount.same(st.boundOwner, uid);
  return Object.values(st.routes || {}).every(r => {
    const creator = extractCreatorAccountFromAssistant(r?.assistantAccount);
    return !creator || welinkAccount.same(creator, uid);
  });
}

function matchesBotGroupOwner(uid, st) {
  const owner = botGroupOwner(st);
  return (!owner || welinkAccount.same(owner, uid)) && matchesBotBinding(uid, st);
}

function normalizeReportMode(mode, fallback = 'final') {
  const v = String(mode || '').trim().toLowerCase();
  return REPORT_MODES.includes(v) ? v : fallback;
}

function normalizeCommandList(list) {
  return normalizeStringList(list, s => s.replace(/^\/+/, '').toLowerCase());
}

// 群聊环境提示前缀（仅供模型参考，绝不作为代码鉴权依据；已知 / 命令不注入）。
function buildContextPrefix({ kind, groupId = '', sender = '', isCommand = false } = {}) {
  if (isCommand) return '';
  const who = sanitizeInline(sender, 40) || '未知';
  if (kind === 'group') {
    const gid = sanitizeInline(normalizeGroupId(groupId), 40) || '未知';
    return `[WeLink消息 | 群聊（群ID: ${gid}） | 发送者账号: ${who}]`;
  }
  return `[WeLink消息 | 私聊 | 发送者账号: ${who}]`;
}

function normalizeGroupOverride(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (raw.admins !== undefined) out.admins = normalizeStringList(raw.admins);
  if (raw.allowList !== undefined) out.allowList = normalizeStringList(raw.allowList);
  if (typeof raw.allowAllMembers === 'boolean') out.allowAllMembers = raw.allowAllMembers;
  if (typeof raw.requireMention === 'boolean') out.requireMention = raw.requireMention;
  if (raw.commandAllowlist !== undefined) out.commandAllowlist = normalizeCommandList(raw.commandAllowlist);
  if (raw.everyoneCommands !== undefined) out.everyoneCommands = normalizeCommandList(raw.everyoneCommands);
  if (raw.reportMode !== undefined) out.reportMode = normalizeReportMode(raw.reportMode, 'final');
  if (typeof raw.notifyUnauthorizedChat === 'boolean') out.notifyUnauthorizedChat = raw.notifyUnauthorizedChat;
  return out;
}

function normalizeGroupAccess(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const admins = normalizeStringList([...(Array.isArray(src.admins) ? src.admins : []), ...(Array.isArray(src.ownerAccounts) ? src.ownerAccounts : []), ...(src.ownerAccount ? [src.ownerAccount] : [])]);
  const enabledGroups = normalizeStringList(src.enabledGroups || src.allowedGroups || [], normalizeGroupId);
  const groupOverrides = {};
  if (src.groupOverrides && typeof src.groupOverrides === 'object') {
    for (const [k, v] of Object.entries(src.groupOverrides)) {
      const gid = normalizeGroupId(k);
      if (gid) groupOverrides[gid] = normalizeGroupOverride(v);
    }
  }
  const cooldown = Number(src.denyReplyCooldownMs);
  return {
    enabled: src.enabled === true,
    enabledGroups,
    admins,
    allowList: normalizeStringList(src.allowList),
    allowAllMembers: src.allowAllMembers === true,
    requireMention: src.requireMention !== false,
    commandAllowlist: normalizeCommandList(src.commandAllowlist),
    everyoneCommands: normalizeCommandList(src.everyoneCommands),
    reportMode: normalizeReportMode(src.reportMode, 'final'),
    denyReplyCooldownMs: Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : DEFAULT_DENY_COOLDOWN_MS,
    notifyUnauthorizedChat: src.notifyUnauthorizedChat === true,
    groupOverrides,
  };
}

class GroupGate {
  constructor(getConfig, now = Date.now) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => getConfig;
    this.now = typeof now === 'function' ? now : Date.now;
    this.lastDenyByGroup = new Map();
  }

  config() {
    return normalizeGroupAccess(this.getConfig());
  }

  effectivePolicy(groupId) {
    const cfg = this.config();
    const gid = normalizeGroupId(groupId);
    const ov = (gid && cfg.groupOverrides[gid]) || {};
    const groupAllowed = cfg.enabled && !!gid && (ov.enabled === true || (ov.enabled !== false && cfg.enabledGroups.includes(gid)));
    const admins = [...new Set([...cfg.admins, ...(ov.admins || [])])];
    const allowList = ov.allowList !== undefined ? ov.allowList : cfg.allowList;
    const allowAllMembers = ov.allowAllMembers !== undefined ? ov.allowAllMembers : cfg.allowAllMembers;
    const requireMention = ov.requireMention !== undefined ? ov.requireMention : cfg.requireMention;
    const commandAllowlist = ov.commandAllowlist !== undefined ? ov.commandAllowlist : cfg.commandAllowlist;
    const everyoneCommands = ov.everyoneCommands !== undefined ? ov.everyoneCommands : cfg.everyoneCommands;
    const reportMode = ov.reportMode !== undefined ? ov.reportMode : cfg.reportMode;
    const notifyUnauthorizedChat = ov.notifyUnauthorizedChat !== undefined ? ov.notifyUnauthorizedChat : cfg.notifyUnauthorizedChat;
    return {
      globalEnabled: cfg.enabled,
      groupAllowed,
      groupId: gid,
      admins,
      allowList,
      allowAllMembers,
      requireMention,
      commandAllowlist,
      everyoneCommands,
      reportMode,
      denyReplyCooldownMs: cfg.denyReplyCooldownMs,
      notifyUnauthorizedChat,
    };
  }

  isAdmin(sender, { groupId = '', assistantAccount = '', ownerFallback = '' } = {}) {
    const pol = this.effectivePolicy(groupId);
    const adminCandidates = ownerFallback ? [...pol.admins, ownerFallback] : pol.admins;
    const creatorAccount = extractCreatorAccountFromAssistant(assistantAccount);
    return matchAccount(sender, adminCandidates, { creatorAccount });
  }

  consumeDenyReplyQuota(groupId, now = this.now(), cooldownMs = DEFAULT_DENY_COOLDOWN_MS) {
    const key = normalizeGroupId(groupId) || '_unknown';
    if (cooldownMs <= 0) return true;
    const prev = this.lastDenyByGroup.get(key) || 0;
    if (prev && now - prev < cooldownMs) return false;
    this.lastDenyByGroup.set(key, now);
    if (this.lastDenyByGroup.size > DENY_CACHE_MAX) {
      const oldest = this.lastDenyByGroup.keys().next().value;
      if (oldest !== undefined) this.lastDenyByGroup.delete(oldest);
    }
    return true;
  }

  evaluateChat({ groupId = '', sender = '', assistantAccount = '', mentionedBot = false, gatewayAtBot = false, isCommand = false, command = '', ownerFallback = '', now = this.now() } = {}) {
    const pol = this.effectivePolicy(groupId);
    if (!pol.globalEnabled) {
      return {
        allowed: false,
        reason: 'group_disabled',
        role: 'none',
        silent: false,
        replyText: '在群里我先不接话，请直接私聊我。',
        reportMode: pol.reportMode,
      };
    }
    if (!pol.groupAllowed) {
      return {
        allowed: false,
        reason: 'group_not_allowed',
        role: 'none',
        silent: true,
        replyText: '',
        reportMode: pol.reportMode,
      };
    }
    // 严格防误触：要求精确命中助手 appName 或网关显式 @bot 标记（绝不把 @其他同事 当作 @机器人）。
    if (pol.requireMention && !mentionedBot && !gatewayAtBot) {
      return {
        allowed: false,
        reason: 'mention_required',
        role: 'none',
        silent: true,
        replyText: '',
        reportMode: pol.reportMode,
      };
    }
    const admin = this.isAdmin(sender, { groupId: pol.groupId, assistantAccount, ownerFallback });
    const allowListed = admin || matchAccount(sender, pol.allowList);
    const role = admin ? 'admin' : allowListed ? 'member' : 'guest';

    if (isCommand) {
      const cmd = String(command || '').replace(/^\/+/, '').toLowerCase();
      const cmdAllowed = admin
        || (allowListed && pol.commandAllowlist.includes(cmd))
        || (pol.allowAllMembers && pol.everyoneCommands.includes(cmd));
      if (cmdAllowed) {
        return { allowed: true, reason: 'ok', role, silent: false, replyText: '', reportMode: pol.reportMode };
      }
      const canNotify = this.consumeDenyReplyQuota(pol.groupId, now, pol.denyReplyCooldownMs);
      return {
        allowed: false,
        reason: 'command_denied',
        role,
        silent: !canNotify,
        replyText: canNotify ? '群内斜杠命令仅限助手管理员使用。' : '',
        reportMode: pol.reportMode,
      };
    }

    if (admin || allowListed || pol.allowAllMembers) {
      return { allowed: true, reason: 'ok', role, silent: false, replyText: '', reportMode: pol.reportMode };
    }

    const canNotify = pol.notifyUnauthorizedChat && this.consumeDenyReplyQuota(pol.groupId, now, pol.denyReplyCooldownMs);
    return {
      allowed: false,
      reason: 'member_not_allowed',
      role,
      silent: !canNotify,
      replyText: canNotify ? '当前群聊仅对管理员和白名单成员开放。' : '',
      reportMode: pol.reportMode,
    };
  }

  // 卡片答复鉴权：
  //   - 群内：仅管理员或创建者可操作，非授权成员点击一律静默忽略；
  //   - 私聊：默认拒绝——必须已知 owner/admins/creatorAccount 且与 sender 匹配才放行，未知身份绝不放行任意人。
  evaluateCardReply({ kind = 'direct', groupId = '', sender = '', assistantAccount = '', ownerFallback = '' } = {}) {
    if (kind === 'group') {
      const pol = this.effectivePolicy(groupId);
      if (!pol.globalEnabled || !pol.groupAllowed) {
        return { allowed: false, reason: 'card_group_not_allowed', role: 'none', silent: true };
      }
      if (!this.isAdmin(sender, { groupId: pol.groupId, assistantAccount, ownerFallback })) {
        return { allowed: false, reason: 'card_admin_only', role: 'guest', silent: true };
      }
      return { allowed: true, reason: 'ok', role: 'admin', silent: false };
    }
    const cfg = this.config();
    const candidates = ownerFallback ? [...cfg.admins, ownerFallback] : cfg.admins;
    const creatorAccount = extractCreatorAccountFromAssistant(assistantAccount);
    if (!sender || (candidates.length === 0 && !creatorAccount)) {
      return { allowed: false, reason: 'card_owner_unknown', role: 'guest', silent: true };
    }
    if (!matchAccount(sender, candidates, { creatorAccount })) {
      return { allowed: false, reason: 'card_owner_mismatch', role: 'guest', silent: true };
    }
    return { allowed: true, reason: 'ok', role: 'owner', silent: false };
  }
}

module.exports = {
  MAX_MENTIONS,
  MAX_INBOUND_TEXT_CHARS,
  MAX_UM_BLOCK_CHARS,
  MAX_UM_BLOCKS,
  DEFAULT_DENY_COOLDOWN_MS,
  REPORT_MODES,
  clampInboundText,
  extractChatText,
  stripZeroWidth,
  sanitizeInline,
  extractQuoteCard,
  hasInlineBotMention,
  stripLeadingMention,
  extractAndFormatRichMedia,
  extractFrameAttachments,
  parseRichMedia,
  parseAllRichMedia,
  formatRichMedia,
  richMediaPlaceholder,
  parseSlashCommand,
  normalizeGroupId,
  extractCreatorAccountFromAssistant,
  botGroupOwner,
  matchesBotBinding,
  matchesBotGroupOwner,
  extractCreatorDigitsFromAssistant,
  matchAccount,
  normalizeReportMode,
  normalizeGroupAccess,
  buildContextPrefix,
  GroupGate,
};
