'use strict';

// 长回复「精要速读 + 详细层折叠」切分器：
// 1. 显式分界：围栏代码块与引用块之外独立成行的 <!-- hub:detail -->，前半段为精要，后半段折入详细层；
// 2. 自动兜底：未写显式分界且正文净字数 > autoFoldThreshold（默认 800 字）时，复用 marked.lexer 的
//    GFM 块级 AST 边界，在 O(N) 时间内切出约 160–560 字（理想 ~280 字）的首屏精要，剩余 ≥200 字折入详细层；
//    确保不切碎任何围栏/缩进代码块、有外框/无外框表格、松散父子嵌套列表、Markdown 图片与链接，
//    且仅剥离切点两侧的纯空行（完整保留详情首行 4 空格缩进代码等前导缩进）。

const { marked } = require('marked');
const { isPinnedAnswer } = require('./answer-marker');
const { looksLikeAskingUser } = require('./auto-resume/decide');

// 折叠区里有要用户拍板的内容就不折（宁可整条摊开，不能把要他定的事藏起来）。
// looksLikeAskingUser 是给自动续跑用的，「≥2 条编号 + 出现『选』或『回』字」就算，「回归」「选型」都会命中；
// 用在整段详情上，本机真实长回答约三分之一会因此不折。这里去掉行首编号绕开那一条，换成更准的选项判断，其余说法照旧。
const OPTION_MARK_RE = /^(\s*(?:[-*+]\s+)?[*_]{0,2})(?:[0-9]{1,2}\s*[.、)）:：]|[①-⑩]|[A-Da-d]\s*[.、)）:：]|方案\s*[一二三四五A-Da-d0-9])/;
const OPTION_LETTER_RE = /^\s*(?:[-*+]\s+)?[*_]{0,2}[A-D]\s+\S/; // 「- A 立即上线（推荐）」这种字母后只空一格的写法
const CHOOSE_RE = /[二三四]选一|任选|建议选|请选|要你(?:定|选|拍)|由你(?:定|选|决定)|待你(?:定|选|处理)|🔔/u;
// F1：详细层里要求用户确认、授权、提供/补充/上传信息或发回关键条件时，宁可整条摊开也不折。
// 条件类（若/如果/如/待/等）须带「你/您」或明确配合短语（排除「若授权失败」「等确认帧」「待审批」等技术句）；
// 「需要/需」须带「你/您」（排除「该接口需要提供 token」）；「请/烦请/麻烦/由你」不强制带「你」。
const USER_ACTION_REQ_RE = /(?:(?<![比例诸譬正犹宛恰])(?:(?:若|如果|如|待|等)(?:你|您)(?:确认|同意|批准|审批|授权|放行|认可|点头)|(?:若|如果)(?:确认无误|同意(?:先|这样|上述|该|此|继续|执行|合并|发布|按)|批准后|审批后|授权后))|(?<![不无未没])(?:(?:请|烦请|麻烦)(?:你|您)?|(?:需要|需|由|要)(?:你|您))(?:先)?(?:提供|补充|上传|告知|告诉我|发我|发给我|发过来|发送|授权|批准|审批|放行|解锁|登录)|(?:把|将)[^，。；\n]{1,16}(?:告诉我|发我|发给我|发过来|发送给我|告知我|提供给我|上传给我))/g;
const ACTION_NEGATED_BEFORE_RE = /(?:无需|不需要|不用|不必|无须|没必要|无须再|无需再)[^，。；：:（(\s\n]{0,4}$|(?:不|无|未|没)$/;
// F4：保留「同意灰度回 1 / 先灰度回 A」等真实选型，仅排除「返回/切回/撤回/接口回」等技术复合词、三位数状态码与后接量词。
const OPTION_ASK_RE = /推荐|建议选|任选|[二三四]选一|请选|(?<![勾筛候评初复单多全反所已预自必可抽挑竞推])选\s*[「"'`]?[1-9A-D①-⑩一二三四](?![0-9A-Za-z.%秒分钟天次条个项行字节KMGkmg])|(?<![返退撤找追收传写带发拉切滚落倒取送交调走跳转驳口码帧值])回(?:复|我)?\s*[「"'`]?[1-9A-D①-⑩](?![0-9A-Za-z.%秒分钟天次条个项行字节KMGkmg])/;
const QUESTION_LINE_RE = /(?:你|还是|是否|要不要|吗|哪).*[？?]\s*[*_`）)」』]*$/;
function hasUserActionRequest(text) {
  const s = String(text || '');
  USER_ACTION_REQ_RE.lastIndex = 0;
  let m;
  while ((m = USER_ACTION_REQ_RE.exec(s))) {
    const lineStart = s.lastIndexOf('\n', m.index) + 1;
    const before = s.slice(Math.max(lineStart, m.index - 10), m.index);
    if (ACTION_NEGATED_BEFORE_RE.test(before)) continue;
    return true;
  }
  return false;
}
function detailAsksUser(detail) {
  const text = String(detail || '').replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '');
  const lines = text.split('\n');
  // 直接问用户的整行（标题里的设问不算）。
  if (lines.some(line => !/^\s{0,3}#{1,6}\s/.test(line) && QUESTION_LINE_RE.test(line))) return true;
  // 明说要他选、要他定，或要求他确认/授权/提供信息的（写在选项上方或下方都算）。
  if (CHOOSE_RE.test(text) || hasUserActionRequest(text)) return true;
  // 推荐哪个、回哪个常写在选项上下相邻的一两行里，和选项行一起看。
  const solid = lines.filter(line => line.trim()), isOption = line => OPTION_MARK_RE.test(line) || OPTION_LETTER_RE.test(line);
  const at = solid.flatMap((line, i) => (isOption(line) ? [i] : []));
  if (at.length >= 2 && at.some(i => solid.slice(Math.max(0, i - 2), i + 3).some(line => OPTION_ASK_RE.test(line)))) return true;
  // looksLikeAskingUser 只看末尾 800 字，按重叠窗口扫完整段；窗口中间截断处补句号，免得半句话末尾的问号被当成最后一行。
  const plain = lines.map(line => line.replace(OPTION_MARK_RE, '$1')).join('\n');
  for (let end = Math.min(780, plain.length); ; end = Math.min(end + 400, plain.length)) {
    const last = end >= plain.length;
    if (looksLikeAskingUser(plain.slice(Math.max(0, end - 780), end) + (last ? '' : '\n。'))) return true;
    if (last) return false;
  }
}

// 段落内部下刀时另外要求：行内公式 $…$、加粗 **…** 也已闭合。美元金额会让个数成单，这时只是放弃这个切点。
function inlineClosed(prefix) {
  const plain = prefix.replace(/`[^`\n]*`/g, '');
  const count = re => (plain.match(re) || []).length;
  return mathClosed(prefix) && count(/(?<!\\)\$/g) % 2 === 0 && count(/(?<!\\)\*\*/g) % 2 === 0 && balancedInlinePrefix(prefix);
}

// 切点前的公式（$$ … $$、\\[ … \\]、\\( … \\)）都已闭合。代码里的同样符号不算。
function mathClosed(prefix) {
  const plain = prefix.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '').replace(/`[^`\n]*`/g, '');
  const count = re => (plain.match(re) || []).length;
  return count(/(?<!\\)\$\$/g) % 2 === 0 && count(/(?<!\\)\\\[/g) === count(/(?<!\\)\\\]/g) && count(/(?<!\\)\\\(/g) === count(/(?<!\\)\\\)/g);
}

const DETAIL_MARKER_LINE_RE = /^ {0,3}<!--\s*hub:detail\s*-->\s*$/i;
// 支持列表内任意缩进的围栏代码块跟踪，避免列表内缩进围栏中的示例注释被误判
const FENCE_ANY_INDENT_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const HEADING_LINE_RE = /^\s{0,3}(?:#{1,6}\s+\S|\*\*[^*\n]{1,60}\*\*\s*[:：]?\s*$)/;
const LEADIN_COLON_RE = /[:：]\s*$/;

function trimBlankLines(str) {
  return String(str || '')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
}

function parseFenceOpen(line) {
  const m = line.match(FENCE_ANY_INDENT_OPEN_RE);
  if (!m) return null;
  const marker = m[2];
  const rest = m[3] || '';
  if (marker[0] === '`' && rest.includes('`')) return null;
  return { ch: marker[0], len: marker.length };
}

function isFenceClose(line, fence) {
  if (!fence) return false;
  const m = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
  return !!(m && m[1][0] === fence.ch && m[1].length >= fence.len);
}

function isExplicitMarkerLine(line, fence) {
  if (fence) return false;
  // 排除 4+ 空格/Tab 缩进代码块与 > 引用行
  if (/^(?: {4,}|\t|\s*>)/.test(line)) return false;
  return DETAIL_MARKER_LINE_RE.test(line);
}

// 零正则回溯 O(N) 表格分隔行判定（用于无 AST 极端回退）
function isTableSepLine(line) {
  const t = String(line || '').trim();
  if (!t || !t.includes('|') || !t.includes('-')) return false;
  const inner = t.replace(/^\|/, '').replace(/\|$/, '');
  const cols = inner.split('|');
  if (cols.length < 1) return false;
  if (!t.startsWith('|') && !t.endsWith('|') && cols.length < 2) return false;
  for (const col of cols) {
    const c = col.trim();
    if (!c) return false;
    const start = c.startsWith(':') ? 1 : 0;
    const end = c.endsWith(':') ? c.length - 1 : c.length;
    const dashes = end - start;
    if (dashes < 3) return false;
    for (let i = start; i < end; i++) {
      if (c.charCodeAt(i) !== 45 /* '-' */) return false;
    }
  }
  return true;
}

function summarizeDetail(detailText) {
  const trimmed = String(detailText || '').trim();
  if (!trimmed) return { chars: 0, tables: 0, codeBlocks: 0 };
  let tables = 0;
  let codeBlocks = 0;
  try {
    const tokens = marked.lexer(detailText, { gfm: true });
    const walk = list => {
      if (!Array.isArray(list)) return;
      for (const tok of list) {
        if (!tok) continue;
        if (tok.type === 'table') tables += 1;
        else if (tok.type === 'code') codeBlocks += 1;
        if (Array.isArray(tok.items)) {
          for (const item of tok.items) walk(item.tokens);
        } else if (Array.isArray(tok.tokens)) {
          walk(tok.tokens);
        }
      }
    };
    walk(tokens);
  } catch {
    // 线性无回溯回退统计
    const lines = String(detailText || '').split('\n');
    let fence = null;
    let inTable = false;
    for (const line of lines) {
      if (fence) { if (isFenceClose(line, fence)) fence = null; continue; }
      const open = parseFenceOpen(line);
      if (open) { fence = open; codeBlocks += 1; inTable = false; continue; }
      if (isTableSepLine(line)) { if (!inTable) { tables += 1; inTable = true; } }
      else if (!line.trim() || !line.includes('|')) inTable = false;
    }
  }
  return { chars: trimmed.length, tables, codeBlocks };
}

function isDanglingIntroBlock(token) {
  if (!token) return false;
  if (token.type === 'heading') return true;
  if (token.type === 'paragraph') {
    const t = String(token.text || token.raw || '').trim();
    if (HEADING_LINE_RE.test(t)) return true;
    if (t.length <= 45 && LEADIN_COLON_RE.test(t) && !/[。！？.!?]/.test(t)) return true;
  }
  return false;
}

function isDanglingIntroLine(line) {
  const t = String(line || '').trim();
  if (!t) return false;
  if (HEADING_LINE_RE.test(t)) return true;
  if (t.length <= 45 && LEADIN_COLON_RE.test(t) && !/[。！？.!?]/.test(t)) return true;
  return false;
}

function balancedInlinePrefix(str) {
  // 确保切点左侧：行内反引号闭合、链接/图片 [alt](url)（含 URL 内部成对圆括号）未处在半截状态、末尾不是悬空的图片 '!'
  if (str.endsWith('!')) return false;
  let i = 0;
  let inCodeTicks = 0;
  let squareDepth = 0;
  let waitingParen = false;
  let parenDepth = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') {
      let run = 1;
      while (str[i + run] === '`') run += 1;
      if (inCodeTicks === 0) inCodeTicks = run;
      else if (inCodeTicks === run) inCodeTicks = 0;
      i += run;
      continue;
    }
    if (inCodeTicks === 0) {
      if (waitingParen) {
        if (ch === '(') { parenDepth = 1; waitingParen = false; i += 1; continue; }
        waitingParen = false;
      }
      if (parenDepth > 0) {
        if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === '[') squareDepth += 1;
      else if (ch === ']' && squareDepth > 0) {
        squareDepth -= 1;
        if (squareDepth === 0 && str[i + 1] === '(') waitingParen = true;
      }
    }
    i += 1;
  }
  return inCodeTicks === 0 && squareDepth === 0 && !waitingParen && parenDepth === 0;
}

function pickBestCut(cuts, idealBrief) {
  if (!cuts.length) return null;
  let best = cuts[0];
  let bestDist = Math.abs(best.briefLen - idealBrief);
  for (let i = 1; i < cuts.length; i++) {
    const dist = Math.abs(cuts[i].briefLen - idealBrief);
    if (dist < bestDist) {
      best = cuts[i];
      bestDist = dist;
    }
  }
  return best;
}

function sliceAtCut(src, cutOffset, minBrief, minDetail) {
  const brief = trimBlankLines(src.slice(0, cutOffset));
  const detail = trimBlankLines(src.slice(cutOffset));
  const briefLen = brief.trim().length;
  const detailLen = detail.trim().length;
  if (briefLen < minBrief || detailLen < minDetail) return null;
  return { brief, detail, briefLen, detailLen };
}

function splitGiantParagraph(src, paraStart, paraEnd, opts) {
  const { minBrief, idealBrief, maxBrief, minDetail, totalTrimLen } = opts;
  const paraRaw = src.slice(paraStart, paraEnd);

  // 2a. 段落内部有单换行时：优先在安全行边界切分
  if (paraRaw.includes('\n')) {
    const pLines = paraRaw.split('\n');
    const idealCuts = [];
    let pos = paraStart;
    for (let i = 0; i < pLines.length - 1; i++) {
      const line = pLines[i];
      pos += line.length + 1; // +1 for '\n'
      const approxBriefLen = pos;
      if (approxBriefLen < minBrief) continue;
      if (approxBriefLen > maxBrief + 64) break;
      if (isDanglingIntroLine(line)) continue;
      const prefix = trimBlankLines(src.slice(0, pos));
      const bl = prefix.trim().length;
      const approxRest = totalTrimLen - bl;
      if (bl >= minBrief && bl <= maxBrief && approxRest >= minDetail && inlineClosed(prefix)) {
        idealCuts.push({ cutOffset: pos, briefLen: bl });
      }
    }
    const chosenLine = pickBestCut(idealCuts, idealBrief);
    if (chosenLine) {
      const sliced = sliceAtCut(src, chosenLine.cutOffset, minBrief, minDetail);
      if (sliced) return sliced;
    }
  }

  // 2b. 单行超长纯文字自然段：仅在前 460 字常数窗口内找安全句末标点（排除 ![ 图片语法与未闭合行内元素）
  const scanLimit = Math.min(paraRaw.length, Math.max(460, maxBrief));
  const windowStr = paraRaw.slice(0, scanLimit);
  const sentenceCuts = [];
  const sentenceRe = /[。！？；.!?;]/g;
  let m;
  while ((m = sentenceRe.exec(windowStr)) !== null) {
    const ch = m[0];
    const nextCh = paraRaw[m.index + 1] || '';
    const prevCh = m.index > 0 ? paraRaw[m.index - 1] : '';
    // 排除转义标点、Markdown 图片 ![alt]、小数点 3.14、网址或括号紧邻字符
    if (prevCh === '\\') continue;
    if (ch === '!' && nextCh === '[') continue;
    if (/[`*_)\]\[\dA-Za-z/]/.test(nextCh)) continue;

    const cutOffset = paraStart + m.index + ch.length;
    if (cutOffset < minBrief) continue;
    const prefix = src.slice(0, cutOffset);
    const bl = prefix.trim().length;
    if (bl > 460) break;
    if (bl >= minBrief && totalTrimLen - bl >= minDetail && inlineClosed(prefix)) {
      sentenceCuts.push({ cutOffset, briefLen: bl });
    }
  }
  const chosenSent = pickBestCut(sentenceCuts, idealBrief);
  if (chosenSent) return sliceAtCut(src, chosenSent.cutOffset, minBrief, minDetail);
  return null;
}

function findAutoFoldSplit(src, opts) {
  const {
    minBrief = 160,
    idealBrief = 280,
    maxBrief = 560,
    hardMaxBrief = 680,
    minDetail = 200,
  } = opts || {};

  let tokens;
  try {
    tokens = marked.lexer(src, { gfm: true });
  } catch {
    return null;
  }
  if (!Array.isArray(tokens) || !tokens.length) return null;

  const totalTrimLen = src.trim().length;
  const idealBlockCuts = [];
  const wideBlockCuts = [];
  let offset = 0;
  let firstContentBlock = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const rawLen = typeof tok.raw === 'string' ? tok.raw.length : 0;
    // 解析器偶尔不把某一段（如重复的链接定义）放进结果：按原文对齐，对不上就不切。
    if (rawLen && !src.startsWith(tok.raw, offset)) { offset = src.indexOf(tok.raw, offset); if (offset < 0) return null; }
    const tokStart = offset;
    const tokEnd = offset + rawLen;
    offset = tokEnd;

    if (tok.type === 'space') continue;
    if (!firstContentBlock) {
      firstContentBlock = { tok, start: tokStart, end: tokEnd };
    }

    // 检查后面是否还有实质内容块
    let hasMoreContent = false;
    for (let j = i + 1; j < tokens.length; j++) {
      if (tokens[j].type !== 'space') { hasMoreContent = true; break; }
    }
    if (!hasMoreContent) break;
    if (isDanglingIntroBlock(tok)) continue;

    // O(1) 估算前缀净字数（仅对 <= hardMaxBrief + 128 的前缀做短切片，杜绝大字符串反复拷贝）
    if (tokEnd > hardMaxBrief + 256) break;
    const prefixTrimLen = src.slice(0, tokEnd).trim().length;
    if (prefixTrimLen > hardMaxBrief) break;
    if (prefixTrimLen < minBrief) continue;
    if (totalTrimLen - prefixTrimLen < minDetail) continue;
    if (!mathClosed(src.slice(0, tokEnd))) continue;

    if (prefixTrimLen <= maxBrief) idealBlockCuts.push({ cutOffset: tokEnd, briefLen: prefixTrimLen });
    else wideBlockCuts.push({ cutOffset: tokEnd, briefLen: prefixTrimLen });
  }

  const chosenBlock = pickBestCut(idealBlockCuts, idealBrief) || wideBlockCuts[0];
  if (chosenBlock) {
    const sliced = sliceAtCut(src, chosenBlock.cutOffset, minBrief, minDetail);
    if (sliced) return sliced;
  }

  // 若第一个实质块本身就超过了 hardMaxBrief：仅在纯文本 paragraph 内降级切分；
  // 若第一个实质块是巨型 list / code / table / html / blockquote，绝不向内硬切，保证 Markdown 100% 完好。
  if (!firstContentBlock) return null;
  const { tok: firstTok, start: fStart, end: fEnd } = firstContentBlock;

  if (firstTok.type === 'paragraph') {
    const sliced = splitGiantParagraph(src, fStart, fEnd, {
      minBrief,
      idealBrief,
      maxBrief,
      minDetail,
      totalTrimLen,
    });
    if (sliced && mathClosed(sliced.brief)) return sliced;
  }

  return null;
}

function splitBriefAndDetail(text, opts = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return { folded: false, unchanged: true, text: raw };
  const src = raw.replace(/\r\n?/g, '\n');

  const lines = src.split('\n');
  let fence = null;
  let markerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isExplicitMarkerLine(line, fence)) {
      markerIndex = i;
      break;
    }
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
    } else {
      const open = parseFenceOpen(line);
      if (open) fence = open;
    }
  }

  if (markerIndex >= 0) {
    const brief = trimBlankLines(lines.slice(0, markerIndex).join('\n'));
    const restLines = [];
    let restFence = null;
    for (let j = markerIndex + 1; j < lines.length; j++) {
      const line = lines[j];
      if (isExplicitMarkerLine(line, restFence)) continue;
      if (restFence) {
        if (isFenceClose(line, restFence)) restFence = null;
      } else {
        const open = parseFenceOpen(line);
        if (open) restFence = open;
      }
      restLines.push(line);
    }
    const detail = trimBlankLines(restLines.join('\n'));
    if (!brief.trim() || !detail.trim()) {
      const cleaned = [brief, detail].filter(s => s.trim()).join('\n\n');
      return { folded: false, unchanged: false, text: cleaned };
    }
    if (detailAsksUser(detail)) return { folded: false, unchanged: false, text: `${brief}\n\n${detail}` };
    return {
      folded: true,
      mode: 'explicit',
      brief,
      detail,
      stats: summarizeDetail(detail),
    };
  }

  const allowAutoFold = opts.allowAutoFold !== false;
  const threshold = Number.isFinite(opts.autoFoldThreshold) ? opts.autoFoldThreshold : 800;
  if (!allowAutoFold || src.trim().length <= threshold) {
    return { folded: false, unchanged: true, text: raw };
  }

  const autoSplit = findAutoFoldSplit(src, opts);
  if (!autoSplit || detailAsksUser(autoSplit.detail)) return { folded: false, unchanged: true, text: raw };

  return {
    folded: true,
    mode: 'auto',
    brief: autoSplit.brief,
    detail: autoSplit.detail,
    stats: summarizeDetail(autoSplit.detail),
  };
}

// 去掉分界标记那一行（代码、引用里的示例保留），给复制、引用、导出、通知预览这些看原文的地方用。
function stripDetailMarkers(text) {
  const raw = String(text ?? '');
  if (!/hub:detail/i.test(raw)) return raw;
  let fence = null, dropped = false;
  const out = [];
  for (const line of raw.split('\n')) {
    const plain = line.replace(/\r$/, '');
    if (isExplicitMarkerLine(plain, fence)) { dropped = true; continue; }
    // 标记上下各有一个空行，去掉标记后只留一个；其余空行（包括代码里的）逐字保留。
    if (dropped && !plain.trim() && (!out.length || !out[out.length - 1].trim())) continue;
    dropped = false;
    if (fence) { if (isFenceClose(plain, fence)) fence = null; } else fence = parseFenceOpen(plain);
    out.push(line);
  }
  return out.join('\n');
}

function splitPinnedHead(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && !lines[firstNonEmpty].trim()) firstNonEmpty += 1;
  if (firstNonEmpty >= lines.length) return { head: '', body: src };
  if (!isPinnedAnswer(lines[firstNonEmpty])) return { head: '', body: src };
  return {
    head: lines[firstNonEmpty],
    body: lines.slice(firstNonEmpty + 1).join('\n'),
  };
}

function formatDetailSummaryLabel(stats) {
  const s = stats || { chars: 0, tables: 0, codeBlocks: 0 };
  const parts = [`${Number(s.chars || 0).toLocaleString('zh-CN')} 字`];
  if (s.tables > 0) parts.push(`含 ${s.tables} 张表`);
  if (s.codeBlocks > 0) parts.push(`含 ${s.codeBlocks} 段代码`);
  return `展开详情 · ${parts.join('，')}`;
}

function extractReferenceDefinitions(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const defs = [];
  let fence = null;
  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const open = parseFenceOpen(line);
    if (open) { fence = open; continue; }
    // CommonMark 单行链接引用定义: [id]: url "optional title"（排除 [^1]: 脚注）
    // 「[错误]: build failed」这类日志行后面跟着普通文字，不是定义，不能搬。
    if (/^ {0,3}\[(?!\^)[^\]\n]{1,200}\]:[ \t]*(?:<[^<>\n]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$/.test(line)) {
      defs.push(line);
    }
  }
  return defs.join('\n');
}

module.exports = {
  splitBriefAndDetail,
  splitPinnedHead,
  stripDetailMarkers,
  summarizeDetail,
  formatDetailSummaryLabel,
  extractReferenceDefinitions,
  isTableSepLine,
  DETAIL_MARKER_LINE_RE,
};
