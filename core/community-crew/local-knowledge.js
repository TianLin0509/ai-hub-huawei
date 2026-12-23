'use strict';
// 社区·我的团队 PR A 本机知识检索引擎（2026-12-03）：
// 复用 AI Hub 既有的历史会话全文检索（session-search-service）与本机记忆文件库（hub-memory-service），
// 为「按开关自动查历史会话」和「本人一键查本机起草」提供只读、超时受控、强脱敏的上下文片段与来源清单。
// 安全红线：
// 1. 硬排除 WeLink / 考勤 / 公司助理 / 造梦 / 蒸馏 / 内部私密数据目录下的会话与文件；
// 2. 每个返回片段入模型前必须通过出口安全检查与自定义敏感词黑名单；
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const { sharedProbe } = require('./path-probe');
const { isAutoDispatchPurpose } = require('../auto-dispatch-rules');

const SEARCH_TIMEOUT_MS = 5000;
const MEMORY_TIMEOUT_MS = 4000;
const MEMORY_MAX_FILES = 64;
const MEMORY_MAX_FILE_BYTES = 64 * 1024;
const ALLOWED_MEMORY_BASENAME = /^(?:MEMORY|memory_summary|DREAM_INDEX)\.md$/i;
const PRIVATE_TITLE_RE = /(?:WeLink|企业微信|考勤|造梦|蒸馏自己|公司助理|桌宠提醒|委托·|私聊|工资|绩效|考评)/i;
const PRIVATE_PURPOSE_SET = new Set([
  'company-assistant', 'company-forum', 'company-attendance', 'company-w3',
  'company-ai', 'avatar-agent', 'hub-assistant', 'hub-photo-assistant',
  'self-distill', 'memory-dream', 'hub-pet', 'community-crew-task',
]);
const PRIVATE_CWD_RE = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|accounts|welink|company-assistant|self-distill|profile|hub-pet|credentials?|secrets?|community[\\/]crew[\\/]mailbox)(?:$|[\\/])/i;
// Claude 原生记忆路径会把目录分隔符和点号编码成连字符（如 D--AIHub-data-company-assistant），需兼容连字符边界。
const PRIVATE_ENCODED_MEM_RE = /(?:^|[\\/-])(?:\.?ssh|\.?aws|\.?gnupg|accounts|welink|company-assistant|self-distill|hub-pet|credentials?|secrets?)(?:$|[\\/-])/i;

const CJK_STOPWORDS = new Set([
  '请问', '帮我', '帮忙', '一下', '看看', '看下', '查下', '查一下', '问下', '问一下',
  '怎么', '什么', '为什么', '哪里', '哪个', '多少', '是否', '能不能', '可以', '有没有',
  '现在', '目前', '最近', '今天', '昨天', '上周', '这个', '那个', '我们', '你们', '他们',
  '大家', '同事', '需要', '应该', '知道', '确认', '同步', '一下吗', '怎么用', '怎么做',
]);

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('LOCAL_KNOWLEDGE_TIMEOUT')), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function insideRoot(root, target) {
  if (!root || !target) return false;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpathSync(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p || '')); }
}

// 从自然语言提问中抽取 1–3 个高区分度检索词（适配 session-search 需命中全部词的语义，避免整句搜返回 0 条）。
function extractSearchKeywords(question, maxTerms = 3) {
  const raw = String(question || '').replace(/[\r\n]+/g, ' ').trim();
  if (!raw) return [];
  const candidates = [];
  const seen = new Set();
  const push = (word, weight) => {
    const w = String(word || '').trim();
    if (!w) return;
    const low = w.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    candidates.push({ word: w, weight });
  };
  // 1) 优先提取英文标识符 / 文件名 / 错误码 / 版本号（区分度最高）
  for (const m of raw.matchAll(/[A-Za-z][A-Za-z0-9._/-]{2,32}|[A-Za-z0-9_-]*\d+[A-Za-z0-9._-]*/g)) {
    const tok = m[0].replace(/^[./_-]+|[./_-]+$/g, '');
    if (tok.length >= 2 && !/^(?:http|https|www|the|and|for|with|from|this|that)$/i.test(tok)) {
      push(tok, 10 + Math.min(8, tok.length));
    }
  }
  // 2) 提取中文有效短语（去掉常见口语助词和疑问前缀后按实词切段）
  const cjkCleaned = raw
    .replace(/请问|帮我|帮忙|麻烦|能不能|可不可以|有没有|为什么|怎么样|怎么|什么|一下吗|一下|看下|看看|查下|查一下|问下|问一下|知道吗|知道|确认下|确认|现在|目前|最近|今天|昨天|上周|这里|那里|这个|那个|你们|我们|他们|吗|呢|啊|吧|呀|的|了|在|是|有|和|与|给|把|被|对|从|到/g, ' ');
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
    const seg = m[0];
    if (CJK_STOPWORDS.has(seg)) continue;
    // 过长连续汉字同时保留整段和前 4 字高信号核心词
    const picked = seg.length > 6 ? seg.slice(0, 6) : seg;
    if (!CJK_STOPWORDS.has(picked)) push(picked, 6 + Math.min(6, picked.length));
  }
  candidates.sort((a, b) => b.weight - a.weight);
  return candidates.slice(0, maxTerms).map(x => x.word);
}

function encodedPathMatch(fp, targetRoot) {
  if (!fp || !targetRoot) return false;
  const norm = s => path.resolve(String(s)).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const needle = norm(targetRoot);
  if (needle.length < 4) return false;
  const hay = String(fp).replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
  return hay.includes(needle);
}

// Claude 原生记忆按项目目录编码（非字母数字都换成连字符）；目录名恰好等于「用户主目录」编码的，就是用户级记忆。
function isUserLevelMemory(fp, home = (() => { try { return os.homedir(); } catch { return ''; } })()) {
  if (!home) return false;
  const enc = String(home).replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
  if (enc.replace(/-/g, '').length < 3) return false;
  return String(fp || '').split(/[\\/]+/).some(seg => seg.toLowerCase() === enc);
}

// realOf：可选，按 cwd 返回事先异步解析好的真实路径（见 resolveRealDirs）；返回 null 表示没法在时限内核对（多半是断开的网络盘），按私密处理、宁漏勿泄。
// 不给 realOf 时退回同步 realpath（只给单测和离线工具用；主进程里请先 resolveRealDirs，免得网络路径卡死界面）。
function isPrivateSessionRow(row, dataDir = '', privateMailbox = '', realOf = null) {
  if (!row || typeof row !== 'object') return true;
  if (row.hiddenFromSidebar === true) return true;
  const purpose = String(row.purpose || '').trim().toLowerCase();
  if (purpose && (PRIVATE_PURPOSE_SET.has(purpose) || isAutoDispatchPurpose(purpose))) return true;
  const title = String(row.title || '');
  if (title && PRIVATE_TITLE_RE.test(title)) return true;
  const cwd = String(row.cwd || '').trim();
  if (cwd) {
    if (PRIVATE_CWD_RE.test(cwd)) return true;
    const realCwd = typeof realOf === 'function' ? realOf(cwd) : safeRealpathSync(cwd);
    if (realCwd == null) return true;
    if (PRIVATE_CWD_RE.test(realCwd)) return true;
    if (privateMailbox && (insideRoot(privateMailbox, realCwd) || insideRoot(realCwd, privateMailbox))) return true;
    if (dataDir) {
      const realData = safeRealpathSync(dataDir);
      if (insideRoot(realData, realCwd) && !require('../data-dir').isUserWorkspaceRelative(path.relative(realData, realCwd))) return true;
    }
  }
  return false;
}

// 把一批 cwd 异步解析成真实路径（单个限时），结果给 isPrivateSessionRow 的 realOf 用。
// 不存在的目录照旧用 path.resolve（和同步写法一致）；没法确定的（超时、名额紧张）记 null。
async function resolveRealDirs(cwds, probe = sharedProbe(), timeoutMs = 1500) {
  const map = new Map();
  const list = [...new Set((cwds || []).map(c => String(c || '').trim()).filter(Boolean))];
  await Promise.all(list.map(async c => {
    const r = await probe.probe(c, { timeoutMs });
    // 只有确定不存在（missing / notdir）才退回 path.resolve；超时、名额紧张等没法确定的一律 null，按私密处理。
    map.set(c, r.ok ? r.real : (r.reason === 'missing' || r.reason === 'notdir') ? path.resolve(c) : null);
  }));
  return c => { const k = String(c || '').trim(); return map.has(k) ? map.get(k) : null; };
}

function clipText(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function createLocalKnowledge({
  searchSessions = null,
  listMemoryFiles = null,
  resolveSessionMeta = null,
  dataDir = '',
  privateMailbox = '',
  guardText = () => '',
  hitBlocked = () => false,
  logger = console,
} = {}) {
  const isBlocked = (text, blockedTerms) => {
    if (!text) return true;
    if (guardText(text)) return true;
    if (hitBlocked(text, blockedTerms)) return true;
    return false;
  };

  async function searchHistory(question, { blockedTerms = [], limit = 4, maxChars = 6000, timeoutMs = SEARCH_TIMEOUT_MS } = {}) {
    if (typeof searchSessions !== 'function') return { text: '', sources: [] };
    const keywords = extractSearchKeywords(question, 3);
    if (!keywords.length) return { text: '', sources: [] };

    // 先用前 2 个高信号词组合精确查；未命中或全部被隐私过滤时依次退回单个核心词，兼顾精准与召回。
    const attempts = [];
    if (keywords.length >= 2) attempts.push(keywords.slice(0, 2).join(' '));
    attempts.push(keywords[0]);
    if (keywords.length >= 2) attempts.push(keywords[1]);

    const blocks = [];
    const sources = [];
    const seenIds = new Set();
    let totalLen = 0;

    for (const q of attempts) {
      if (sources.length >= limit || totalLen >= maxChars) break;
      let list = [];
      try {
        const res = await withTimeout(searchSessions({ query: q, limit: Math.max(6, limit * 2), scopes: ['user', 'assistant'] }), timeoutMs);
        list = Array.isArray(res && res.results) ? res.results : [];
      } catch (e) {
        logger.warn?.('[crew-knowledge] 历史会话检索失败：', e && e.message);
        break;
      }
      if (!list.length) continue;
      const realOf = await resolveRealDirs(list.map(r => r && r.cwd));

      for (const row of list) {
        if (sources.length >= limit || totalLen >= maxChars) break;
        if (isPrivateSessionRow(row, dataDir, privateMailbox, realOf)) continue;
        const sid = String((row && (row.hubSessionId || row.sessionKey || row.key)) || '');
        if (sid && seenIds.has(sid)) continue;
        // 索引查询层不持久化 purpose：用主进程真实 session 元数据复核 purpose / cwd / title / hiddenFromSidebar。
        let meta = null;
        if (row.hubSessionId && typeof resolveSessionMeta === 'function') {
          try {
            meta = await resolveSessionMeta(String(row.hubSessionId));
          } catch {
            continue; // 元数据损坏或读取异常时 fail-closed，宁漏勿泄
          }
          const metaRealOf = meta && meta.cwd && meta.cwd !== row.cwd ? await resolveRealDirs([meta.cwd]) : realOf;
          if (meta && isPrivateSessionRow(meta, dataDir, privateMailbox, metaRealOf)) continue;
        }
        const effectiveTitle = (meta && meta.title) || row.title || '历史会话';
        const effectiveCwd = (meta && meta.cwd) || row.cwd || '';
        const title = clipText(effectiveTitle, 48);
        if (isBlocked(title, blockedTerms)) continue;

        const pieces = [];
        const qEx = clipText(row.questionExcerpt || '', 450);
        const aEx = clipText(row.answerExcerpt || '', 900);
        const bestEx = clipText((row.bestMatch && row.bestMatch.text) || '', 800);
        if (qEx && !isBlocked(qEx, blockedTerms)) pieces.push('当时提问：' + qEx);
        if (aEx && !isBlocked(aEx, blockedTerms)) pieces.push('当时结论：' + aEx);
        if (!pieces.length && bestEx && !isBlocked(bestEx, blockedTerms)) pieces.push('命中摘录：' + bestEx);
        if (!pieces.length) continue;

        const proj = clipText(row.projectLabel || (effectiveCwd ? path.basename(effectiveCwd) : ''), 32);
        const header = `【历史会话：${title}${proj ? ' · ' + proj : ''}】`;
        const block = `\n\n${header}\n${pieces.join('\n')}`;
        if (totalLen + block.length > maxChars && blocks.length > 0) continue;
        blocks.push(block);
        totalLen += block.length;
        if (sid) seenIds.add(sid);
        sources.push({
          kind: 'history',
          id: sid,
          label: title,
          detail: proj,
          at: Number(row.updatedAt || row.lastConversationAt) || 0,
        });
      }
      if (sources.length > 0) break;
    }

    return { text: blocks.join('').slice(0, maxChars), sources };
  }

  async function searchMemories(question, { blockedTerms = [], limit = 3, maxChars = 3000, timeoutMs = MEMORY_TIMEOUT_MS } = {}) {
    if (typeof listMemoryFiles !== 'function') return { text: '', sources: [] };
    const keywords = extractSearchKeywords(question, 6).map(k => k.toLowerCase());
    if (!keywords.length) return { text: '', sources: [] };

    let catalog = null;
    try {
      catalog = await withTimeout(listMemoryFiles(), timeoutMs);
    } catch (e) {
      logger.warn?.('[crew-knowledge] 本机记忆读取失败：', e && e.message);
      return { text: '', sources: [] };
    }
    const rawFiles = Array.isArray(catalog && catalog.files) ? catalog.files : [];
    const projectsById = new Map((Array.isArray(catalog && catalog.projects) ? catalog.projects : []).map(p => [p.id, p]));

    // 优先扫描「Hub 梦境」（DREAM_INDEX.md 最先），再扫非私密原生记忆，避免大量 Claude/Codex 记忆把梦境饿死。
    const rankOf = f => {
      const fp = String((f && f.path) || '');
      const base = path.basename(fp).toLowerCase();
      if (f && f.group === 'Hub 梦境') return base === 'dream_index.md' ? 0 : 1;
      return 2;
    };
    const files = rawFiles.slice().sort((a, b) => rankOf(a) - rankOf(b));

    const scored = [];
    let inspected = 0;
    for (const f of files) {
      if (inspected >= MEMORY_MAX_FILES) break;
      const fp = String((f && f.path) || '').trim();
      if (!fp) continue;
      const base = path.basename(fp);
      const isHubDream = f.group === 'Hub 梦境';
      if (!isHubDream && !ALLOWED_MEMORY_BASENAME.test(base)) continue;
      if (PRIVATE_TITLE_RE.test(String(f.label || '')) || PRIVATE_TITLE_RE.test(base)) continue;

      // 校验关联项目元数据（Hub 梦境目录名为 24 位哈希，必须通过 projectsById 核对原项目 cwd 与名称；无法核对则 fail-closed）。
      const linkedProjs = (Array.isArray(f.projectIds) ? f.projectIds : [])
        .map(pid => projectsById.get(pid))
        .filter(Boolean);
      if (isHubDream && !linkedProjs.length) continue;
      const projRealOf = linkedProjs.length ? await resolveRealDirs(linkedProjs.map(proj => proj.cwd)) : null;
      if (linkedProjs.some(proj => isPrivateSessionRow({ title: proj.label, cwd: proj.cwd }, dataDir, privateMailbox, projRealOf))) continue;

      // 非梦境的 Claude/Codex 原生记忆路径（含连字符编码路径）同步拦截私密目录与 Hub 数据目录。
      if (!isHubDream) {
        if (PRIVATE_CWD_RE.test(fp) || PRIVATE_ENCODED_MEM_RE.test(fp) || PRIVATE_TITLE_RE.test(fp)) continue;
        if (encodedPathMatch(fp, dataDir) || encodedPathMatch(fp, privateMailbox)) continue;
        // 用户级记忆（在主目录下开的会话，如 C--Users-xxx/memory/MEMORY.md）记的是个人习惯与私事，不拿来给同事作答。
        if (isUserLevelMemory(fp)) continue;
      }
      inspected++;

      let st, content;
      try {
        const lstat = await fsp.lstat(fp);
        if (lstat.isSymbolicLink()) continue;
        st = await fsp.stat(fp);
        if (!st.isFile() || st.size <= 0 || st.size > MEMORY_MAX_FILE_BYTES) continue;
        content = await fsp.readFile(fp, 'utf8');
      } catch { continue; }

      const projLabel = (linkedProjs[0] && linkedProjs[0].label) || String(f.group || '本机记忆');
      // 按段落切块，只取命中关键词且通过安全检查的段落
      const chunks = content.split(/\n{2,}/).map(x => x.trim()).filter(Boolean);
      for (const ch of chunks) {
        const clipped = ch.slice(0, 900);
        if (isBlocked(clipped, blockedTerms)) continue;
        const low = clipped.toLowerCase();
        let score = 0;
        for (const k of keywords) {
          if (low.includes(k)) score += 3;
        }
        if (score <= 0) continue;
        scored.push({ score, base, projLabel, text: clipped });
      }
    }

    if (!scored.length) return { text: '', sources: [] };
    scored.sort((a, b) => b.score - a.score);

    const blocks = [];
    const sources = [];
    const seenSrc = new Set();
    let totalLen = 0;
    for (const hit of scored) {
      if (blocks.length >= limit || totalLen >= maxChars) break;
      const block = `\n\n【本机记忆：${hit.projLabel}/${hit.base}】\n${hit.text}`;
      if (totalLen + block.length > maxChars && blocks.length > 0) continue;
      blocks.push(block);
      totalLen += block.length;
      const key = `${hit.projLabel}/${hit.base}`;
      if (!seenSrc.has(key)) {
        seenSrc.add(key);
        sources.push({ kind: 'memory', label: hit.base, detail: hit.projLabel });
      }
    }
    return { text: blocks.join('').slice(0, maxChars), sources };
  }

  async function queryAll(question, { blockedTerms = [], includeHistory = false, includeMemory = false, maxChars = 8000 } = {}) {
    const parts = [];
    const sources = [];
    let remain = maxChars;
    if (includeHistory && remain > 400) {
      const h = await searchHistory(question, { blockedTerms, limit: 4, maxChars: Math.min(5500, remain) });
      if (h.text) { parts.push(h.text); remain -= h.text.length; }
      sources.push(...h.sources);
    }
    if (includeMemory && remain > 400) {
      const m = await searchMemories(question, { blockedTerms, limit: 3, maxChars: Math.min(2500, remain) });
      if (m.text) { parts.push(m.text); remain -= m.text.length; }
      sources.push(...m.sources);
    }
    return { text: parts.join('').slice(0, maxChars), sources };
  }

  return {
    searchHistory,
    searchMemories,
    queryAll,
    hasHistory: typeof searchSessions === 'function',
    hasMemory: typeof listMemoryFiles === 'function',
  };
}

module.exports = {
  createLocalKnowledge,
  extractSearchKeywords,
  isPrivateSessionRow,
  isUserLevelMemory,
  resolveRealDirs,
};
