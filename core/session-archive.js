/**
 * Scanner for Claude Code's per-session JSONL transcripts.
 *
 * Claude Code persists every session as one JSONL file under
 * ~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl (one event per line).
 * We surface those sessions to the Hub's "Resume" picker.
 *
 * Scope kept tight: list recent + extract headline metadata for display.
 * Full-text search lives in a separate module.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
// DeepSeek 跑的是同一个 claude CLI，只是 CLAUDE_CONFIG_DIR 指向 ~/.claude-deepseek，
// transcript 落在那边的 projects/ 下。Ctrl+Shift+F 的全局搜索原先只扫 ~/.claude，
// DeepSeek 会话一条都搜不到——会话散到多目录之后这个盲区尤其明显。
const { claudeProjectRoots, codeAgentProjectRoots } = require('./claude-transcript-locator.js');
const CACHE_TTL_MS = 30 * 1000;

// 列表结果按「条数 + 来源」分槽缓存（Claude、CodeAgent 各一槽，互不冲掉）；「重新扫描」传 force 跳过。
const _listCache = new Map();
// 单个文件的摘要按「路径 + 修改时间 + 大小」缓存：文件没变就不再读（2026-12-10 恢复页审查 P1-2）。
const _metaCache = new Map();
const META_CACHE_MAX = 3000;
// 同时读的文件数上限：太多会占满句柄、把主进程事件循环挤住。
const SCAN_CONCURRENCY = 8;
// 超过这个大小的记录只读头尾两段解析，轮数用字节匹配数，不逐行 JSON.parse。
const BIG_FILE_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;

// 公司 CodeAgent 的记录目录（<配置目录>/projects）。按它区分一条记录属于哪个提供方。
function codeAgentProjectsRoot() {
  try { return path.resolve(path.join(require('./codeagent-config').resolveCodeAgentConfig(process.env).configDir, 'projects')); }
  catch { return null; }
}

// 添加的多个 CodeAgent 账号各有自己的记录目录（<数据目录>/codeagent-pool/accounts/<id>/projects）。
// 卡片方式的会话可能只记在卡片独立目录或归档里，一并列出（同一会话多份时下游取最新的）。
// 恢复时要用回同一个账号，所以带上账号 id。已移出登记的账号接不上，不列。
function poolProjectRoots() {
  try {
    const pool = require('./codeagent-pool'), dataDir = require('./data-dir').getHubDataDir();
    const { cardHistoryRoots } = require('./codeagent-card-home');
    return pool.readRegistry(dataDir).accounts.flatMap(a => {
      const dir = pool.accountDir(dataDir, a.id);
      return [path.join(dir, 'projects'), ...cardHistoryRoots(dir, { dataDir })].map(root => ({ dir: root, poolAccount: a.id }));
    });
  } catch { return []; }
}

function samePath(a, b) {
  return !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

async function listAllJsonls({ provider = null } = {}) {
  const out = [];
  const seen = new Set();
  // 账号目录和卡片后台独立目录、归档里的记录都算 CodeAgent（卡片会话的记录可能只在后两处）。
  const codeagentRoots = [codeAgentProjectsRoot(), ...codeAgentProjectRoots().slice(1)].filter(Boolean);
  const pools = poolProjectRoots();
  const roots = [...claudeProjectRoots().filter(dir => !pools.some(p => samePath(p.dir, dir))).map(dir => ({ dir })), ...pools];
  for (const { dir: projectsDir, poolAccount } of roots) {
    const rootProvider = poolAccount || codeagentRoots.some(r => samePath(projectsDir, r)) ? 'codeagent' : 'claude';
    if (provider && provider !== rootProvider) continue;
    // DeepSeek 的记录（~/.claude-deepseek）用 Claude 恢复会开错账号，列 Claude 时直接不读，不占 Claude 的名额。
    if (provider === 'claude' && /[\\/]\.claude-deepseek[\\/]/i.test(projectsDir + path.sep)) continue;
    let entries;
    try { entries = await fs.promises.readdir(projectsDir); } catch { continue; }
    for (const proj of entries) {
      const projDir = path.join(projectsDir, proj);
      let stat;
      try { stat = await fs.promises.stat(projDir); } catch { continue; }
      if (!stat.isDirectory()) continue;
      let files;
      try { files = await fs.promises.readdir(projDir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const full = path.join(projDir, f);
        if (seen.has(full)) continue;
        seen.add(full);
        try {
          const s = await fs.promises.stat(full);
          out.push({ path: full, mtime: s.mtimeMs, size: s.size, sessionId: f.slice(0, -6), provider: rootProvider, ...(poolAccount ? { poolAccount } : {}) });
        } catch {}
      }
    }
  }
  return out;
}

// Strip Claude Code's internal wrapper tags so slash commands display as
// "/commit" instead of the raw `<local-command-caveat>...</local-command-caveat>`
// envelope that CC wraps around them.
function cleanUserMessage(text) {
  if (!text) return null;
  let t = String(text);
  t = t.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '');
  t = t.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '');
  t = t.replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g, '');
  t = t.replace(/<command-name>([^<]*)<\/command-name>/g, '$1 ');
  t = t.replace(/<command-message>[^<]*<\/command-message>/g, '');
  t = t.replace(/<command-args>([^<]*)<\/command-args>/g, ' $1');
  t = t.replace(/<[a-z][a-z0-9-]*>|<\/[a-z][a-z0-9-]*>/gi, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t || null;
}

function extractUserText(message) {
  if (!message) return null;
  let raw = null;
  if (typeof message === 'string') raw = message;
  else if (typeof message.content === 'string') raw = message.content;
  else if (Array.isArray(message.content)) {
    // Skip tool_result blocks — those are from the agent loop, not the human.
    const textBlocks = message.content.filter(b => b && b.type === 'text' && b.text);
    if (textBlocks.length === 0) return null;
    raw = textBlocks.map(b => b.text).join(' ');
  }
  return cleanUserMessage(raw);
}

/**
 * Stream-parse a jsonl file to extract summary metadata.
 * Early-terminates lookups that are already resolved; keeps counting turns to EOF.
 */
function scanSessionMetadata(filePath) {
  return new Promise((resolve) => {
    const meta = { cwd: null, firstUserMessage: null, model: null, turnCount: 0, slug: null };
    let buf = '';
    let foundFirstUser = false;
    const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
    stream.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (!entry || typeof entry !== 'object') continue;
        if (!meta.cwd && typeof entry.cwd === 'string') meta.cwd = entry.cwd;
        if (!meta.slug && entry.slug) meta.slug = entry.slug;
        if (entry.type === 'custom-title') meta.customTitle = String(entry.customTitle || '').trim() || null; // /rename：后写的为准
        if (entry.type === 'user') {
          meta.turnCount++;
          if (!foundFirstUser) {
            const text = extractUserText(entry.message);
            if (text) { meta.firstUserMessage = text; foundFirstUser = true; }
          }
        } else if (entry.type === 'assistant') {
          if (entry.message && entry.message.model) meta.model = entry.message.model;
        }
      }
    });
    // 等文件句柄真正关掉再返回，并发上限才是真实的同时打开文件数。
    stream.on('close', () => resolve(meta));
    // 读失败：标记出来，调用方不缓存（文件修好后「重新扫描」能读到）。
    stream.on('error', () => { meta.readError = true; resolve(meta); });
  });
}

// 大文件头部找不到 cwd / 第一句（开头是大图等长行）时最多往后读到这里。
const HEAD_SEARCH_MAX = 8 * 1024 * 1024;

// 大文件轻扫：头部一段解析 cwd / slug / 第一句提问，尾部一段找最后用的模型，轮数按字节匹配 "type":"user" 计数（不解析 JSON）。
// 和逐行解析的口径一致：每条 type 为 user 的记录算一轮（含工具结果回填）。
async function scanBigSessionMetadata(filePath, size) {
  const meta = { cwd: null, firstUserMessage: null, model: null, turnCount: 0, slug: null };
  const fh = await fs.promises.open(filePath, 'r');
  try {
    // 头部按段往后读：先读 HEAD_BYTES；cwd 或第一句还没找到（如开头一条带大图），接着读下一段，最多读到 HEAD_SEARCH_MAX。
    // 被截断的最后一行留给下一段拼上。
    let offset = 0;
    let carry = Buffer.alloc(0); // 按字节拼接，跨段的中文不会被切坏
    const limit = Math.min(size, HEAD_SEARCH_MAX);
    while (offset < limit && !(meta.cwd && meta.firstUserMessage)) {
      const len = Math.min(HEAD_BYTES, limit - offset);
      const head = Buffer.alloc(len);
      const { bytesRead } = await fh.read(head, 0, len, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      const buf = carry.length ? Buffer.concat([carry, head.subarray(0, bytesRead)]) : head.subarray(0, bytesRead);
      // 读到文件末尾时整段都算完整；否则最后一个换行之后的半行留给下一段。
      const cut = offset < size ? buf.lastIndexOf(0x0a) : buf.length;
      if (cut < 0) { carry = Buffer.from(buf); continue; }
      carry = Buffer.from(buf.subarray(Math.min(cut + 1, buf.length)));
      for (const line of buf.subarray(0, cut).toString('utf-8').split('\n')) {
        if (meta.cwd && meta.slug && meta.firstUserMessage) break;
        const t = line.trim(); if (!t) continue;
        let entry; try { entry = JSON.parse(t); } catch { continue; }
        if (!entry || typeof entry !== 'object') continue;
        if (!meta.cwd && typeof entry.cwd === 'string') meta.cwd = entry.cwd;
        if (!meta.slug && entry.slug) meta.slug = entry.slug;
        if (!meta.firstUserMessage && entry.type === 'user') meta.firstUserMessage = extractUserText(entry.message);
      }
    }
    const tailLen = Math.min(TAIL_BYTES, size);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    const tailLines = tail.toString('utf-8').split('\n');
    if (tailLen < size) tailLines.shift();
    for (let i = tailLines.length - 1; i >= 0 && !meta.model; i--) {
      const t = tailLines[i].trim();
      if (!t || t.indexOf('"assistant"') < 0) continue;
      let entry; try { entry = JSON.parse(t); } catch { continue; }
      if (entry.type === 'assistant' && entry.message && entry.message.model) meta.model = entry.message.model;
    }
  } finally { await fh.close().catch(() => {}); }
  meta.turnCount = await countPattern(filePath, Buffer.from('"type":"user"'), title => { meta.customTitle = title; });
  return meta;
}

const TITLE_NEEDLE = Buffer.from('{"type":"custom-title"');
const TITLE_LINE_MAX = 8 * 1024;
// onTitle：同一遍读里顺带找行首的 /rename 记录（可能在文件任何位置），后写的为准。
function countPattern(filePath, needle, onTitle = null) {
  return new Promise((resolve) => {
    let count = 0;
    let carry = Buffer.alloc(0);
    let titleCarry = Buffer.alloc(0), atStart = true;
    const findTitles = (chunk) => {
      const buf = titleCarry.length ? Buffer.concat([titleCarry, chunk]) : chunk;
      let i = 0, keepFrom = Math.max(0, buf.length - TITLE_NEEDLE.length);
      while ((i = buf.indexOf(TITLE_NEEDLE, i)) >= 0) {
        const end = buf.indexOf(0x0a, i);
        if (end < 0 && buf.length - i < TITLE_LINE_MAX) { keepFrom = Math.min(keepFrom, Math.max(0, i - 1)); break; }
        if (i > 0 ? buf[i - 1] === 0x0a : atStart) {
          try { onTitle(String(JSON.parse(buf.subarray(i, end < 0 ? buf.length : end).toString('utf-8')).customTitle || '').trim() || null); } catch { /* 半行或坏行 */ }
        }
        i += TITLE_NEEDLE.length;
      }
      if (keepFrom > 0) atStart = false;
      titleCarry = Buffer.from(buf.subarray(keepFrom));
    };
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk) => {
      if (onTitle) findTitles(chunk);
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let i = 0, after = 0;
      while ((i = buf.indexOf(needle, i)) >= 0) { count++; i += needle.length; after = i; }
      // 留下末尾不足一个匹配长度的字节和下一块拼接（不含已计过的匹配，避免重复计数）。
      carry = Buffer.from(buf.subarray(Math.max(after, buf.length - needle.length + 1)));
    });
    stream.on('close', () => { if (onTitle && titleCarry.length) findTitles(Buffer.from('\n')); resolve(count); });
    stream.on('error', () => resolve(count));
  });
}

// 全进程共用的读文件名额：Claude、CodeAgent 两类同时读时合计也不超过 SCAN_CONCURRENCY 个文件。
let _activeScans = 0;
const _scanWaiters = [];
async function withScanSlot(fn) {
  while (_activeScans >= SCAN_CONCURRENCY) await new Promise(resolve => _scanWaiters.push(resolve));
  _activeScans++;
  try { return await fn(); }
  finally { _activeScans--; const next = _scanWaiters.shift(); if (next) next(); }
}

async function cachedMetadata(f) {
  const hit = _metaCache.get(f.path);
  if (hit && hit.mtime === f.mtime && hit.size === f.size) return hit.meta;
  const meta = await withScanSlot(async () => {
    try { return f.size > BIG_FILE_BYTES ? await scanBigSessionMetadata(f.path, f.size) : await scanSessionMetadata(f.path); }
    catch { return scanSessionMetadata(f.path); }
  });
  // 读失败的不缓存：文件没变也会在下次「重新扫描」时重读。
  if (meta.readError) return meta;
  if (_metaCache.size >= META_CACHE_MAX && !_metaCache.has(f.path)) _metaCache.delete(_metaCache.keys().next().value);
  _metaCache.set(f.path, { mtime: f.mtime, size: f.size, meta });
  return meta;
}

// 同一会话在多个项目桶里留有副本（续接同步、目录回落、归档搬家）时只留一份：修改时间最新的，一样新取大的。
function dedupeBySession(files) {
  const best = new Map();
  for (const f of files) {
    const key = `${f.provider}:${f.sessionId}`;
    const cur = best.get(key);
    if (!cur || f.mtime > cur.mtime || (f.mtime === cur.mtime && f.size > cur.size)) best.set(key, f);
  }
  return [...best.values()];
}

function activePoolAccountSet() {
  try {
    const pool = require('./codeagent-pool'), dataDir = require('./data-dir').getHubDataDir();
    return new Set(pool.readRegistry(dataDir).accounts.map(a => a.id));
  } catch { return null; }
}

// provider：'codeagent' 只列公司 CodeAgent 的记录，'claude' 只列 Claude 家族，不传就全部（所有项目目录）。
// force：跳过 30 秒的列表缓存（「重新扫描」）；没变的文件仍复用摘要缓存，变了的才重读。
async function listRecent(limit = 50, { provider = null, force = false } = {}) {
  const key = `${limit}|${provider || ''}`;
  const slot = _listCache.get(key);
  if (!force && slot && Date.now() - slot.at < CACHE_TTL_MS) {
    const activePools = activePoolAccountSet();
    return activePools && slot.items.some(it => it.poolAccount && !activePools.has(it.poolAccount))
      ? slot.items.filter(it => !it.poolAccount || activePools.has(it.poolAccount))
      : slot.items;
  }
  const all = dedupeBySession(await listAllJsonls({ provider }));
  all.sort((a, b) => b.mtime - a.mtime);
  // 一句都没问过的记录（在终端里开了 CodeAgent 就用 /sessions 切走，只留下启动行）没有可接的对话：不列，也不占名额。
  const metas = [];
  let cursor = 0, found = 0;
  await Promise.all(new Array(Math.min(SCAN_CONCURRENCY, all.length)).fill(null).map(async () => {
    while (cursor < all.length && found < limit) {
      const i = cursor++;
      const f = all[i];
      const meta = await cachedMetadata(f);
      if (!meta.readError && !meta.turnCount && !meta.firstUserMessage) continue;
      found++;
      metas[i] = {
        sessionId: f.sessionId,
        provider: f.provider,
        ...(f.poolAccount ? { poolAccount: f.poolAccount } : {}),
        path: f.path,
        mtime: f.mtime,
        size: f.size,
        cwd: meta.cwd,
        slug: meta.slug,
        firstUserMessage: meta.firstUserMessage,
        customTitle: meta.customTitle || null,
        model: meta.model,
        turnCount: meta.turnCount,
      };
    }
  }));
  const items = metas.filter(Boolean).slice(0, limit);
  _listCache.set(key, { at: Date.now(), items });
  return items;
}

function invalidateCache() { _listCache.clear(); _metaCache.clear(); }

// Case-insensitive literal substring search (no regex — avoids injection & bad
// patterns from user). Per-file match cap keeps runaway sessions from flooding
// results. Stream line by line so we don't buffer whole files.
function searchFile(filePath, queryLower, perFileCap = 3) {
  return new Promise((resolve) => {
    const hits = [];
    let buf = '';
    let lineNo = 0;
    const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
    const stop = () => { try { stream.destroy(); } catch {} resolve(hits); };
    stream.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        lineNo++;
        if (line.toLowerCase().indexOf(queryLower) === -1) continue;
        // Parse + extract only human-readable text; drop tool_use / tool_result noise.
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        let snippet = null;
        let role = entry.type || '';
        if (entry.type === 'user') snippet = extractUserText(entry.message);
        else if (entry.type === 'assistant') snippet = extractAssistantText(entry.message);
        if (!snippet || snippet.toLowerCase().indexOf(queryLower) === -1) continue;
        hits.push({ lineNo, role, snippet });
        if (hits.length >= perFileCap) { stop(); return; }
      }
    });
    stream.on('end', () => resolve(hits));
    stream.on('error', () => resolve(hits));
  });
}

function extractAssistantText(message) {
  if (!message) return null;
  if (typeof message.content === 'string') return message.content.trim() || null;
  if (Array.isArray(message.content)) {
    const textBlocks = message.content.filter(b => b && b.type === 'text' && b.text);
    if (!textBlocks.length) return null;
    return textBlocks.map(b => b.text).join(' ').trim() || null;
  }
  return null;
}

/**
 * Full-text search across all jsonl transcripts, most recent first.
 * Hard caps: perFileCap=3, globalLimit=50, timeoutMs=8000.
 */
async function searchAcross(query, { limit = 50, timeoutMs = 8000, perFileCap = 3 } = {}) {
  const q = String(query || '').trim();
  if (q.length < 2) return { hits: [], truncated: false };
  const ql = q.toLowerCase();
  const all = await listAllJsonls();
  all.sort((a, b) => b.mtime - a.mtime);
  const deadline = Date.now() + timeoutMs;
  const out = [];
  let truncated = false;
  // Light concurrency — 4 files at a time is plenty for disk-bound work.
  let cursor = 0;
  const workers = new Array(4).fill(null).map(async () => {
    while (true) {
      if (out.length >= limit) { truncated = true; return; }
      if (Date.now() > deadline) { truncated = true; return; }
      const i = cursor++;
      if (i >= all.length) return;
      const f = all[i];
      if (f.size > 10 * 1024 * 1024) continue; // skip giant files
      const hits = await searchFile(f.path, ql, perFileCap);
      if (!hits.length) continue;
      for (const h of hits) {
        out.push({
          sessionId: f.sessionId,
          path: f.path,
          mtime: f.mtime,
          lineNo: h.lineNo,
          role: h.role,
          snippet: h.snippet.length > 300 ? h.snippet.slice(0, 298) + '…' : h.snippet,
        });
        if (out.length >= limit) { truncated = true; return; }
      }
    }
  });
  await Promise.all(workers);
  // Order by recency (file mtime), then by line number inside file.
  out.sort((a, b) => b.mtime - a.mtime || a.lineNo - b.lineNo);
  return { hits: out, truncated };
}

module.exports = { listRecent, scanSessionMetadata, scanBigSessionMetadata, dedupeBySession, invalidateCache, searchAcross, PROJECTS_DIR, SCAN_CONCURRENCY, BIG_FILE_BYTES };
