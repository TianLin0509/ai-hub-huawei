'use strict';

// 卡片 Ctrl+F 的全会话检索：卡片只挂最近几页，更早的部分在主进程读会话记录后按正文检索，
// 只把命中的回合 id 和它离最新一条有多远交回界面，由界面按需加载那附近的卡片。
// 回合来自和卡片同一条解析路径（parseSessionTranscript + displayChatTurns），所以 CodeAgent、DSH、
// Claude、Codex 以及 ACP 一族都按各自的记录格式解析好了；这里只认解析后的显示回合。
// 只索引卡片上看得到的正文（回答、提问、思考、过程里的说话），不含工具原始输出。

function turnSearchText(turn) {
  if (!turn || typeof turn !== 'object') return '';
  const parts = [];
  if (typeof turn.text === 'string') parts.push(turn.text);
  if (typeof turn.thinking === 'string') parts.push(turn.thinking);
  // 合并显示后的回合：中间的进展说话收在卡片「过程」里，展开后能看到，也要能搜到。
  if (Array.isArray(turn.chatProcessMessages)) {
    for (const m of turn.chatProcessMessages) if (m && typeof m.text === 'string') parts.push(m.text);
  }
  return parts.join('\n');
}

function buildSearchIndex(turns) {
  const list = Array.isArray(turns) ? turns : [];
  return list.map(turn => ({ id: String(turn?.id || ''), role: turn?.role || '', text: turnSearchText(turn).toLocaleLowerCase() }));
}

function countOccurrences(haystack, needle) {
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

// fromEnd：0 表示最新一条回合；界面按「最近 N 条」分页，fromEnd < N 即已加载。
function searchIndex(index, query, { maxHits = 500 } = {}) {
  const needle = String(query || '').toLocaleLowerCase();
  const total = Array.isArray(index) ? index.length : 0;
  if (!needle || !total) return { totalTurns: total, totalMatches: 0, hits: [], truncated: false };
  const hits = [];
  let totalMatches = 0;
  for (let i = 0; i < total; i += 1) {
    const count = countOccurrences(index[i].text, needle);
    if (!count) continue;
    totalMatches += count;
    hits.push({ id: index[i].id, role: index[i].role, fromEnd: total - 1 - i, count });
  }
  // 命中太多时保留最新的那部分（离已加载区最近，最可能被翻到）。
  const truncated = hits.length > maxHits;
  return { totalTurns: total, totalMatches, hits: truncated ? hits.slice(-maxHits) : hits, truncated };
}

// 同一会话连续敲字时只解析一次：记录文件大小和修改时间没变就复用上次的索引。
// 没有单一记录文件的会话（ACP 历史库、ZCode 钩子记录、原生会话等）按时间复用 ttlMs，避免每敲一个字都整段重读。
// 有记录文件的也最多复用 fileTtlMs：活会话的新内容可能不在这份文件里（换号、切副本、内存里的增量），不能无限期信它。
function createTranscriptSearchCache({ stat = file => require('fs').statSync(file), max = 4, ttlMs = 10_000, fileTtlMs = 120_000, now = Date.now } = {}) {
  const entries = new Map();
  function fingerprint(file) {
    if (!file) return null;
    try { const s = stat(file); return `${s.size}:${s.mtimeMs}`; } catch { return null; }
  }
  function get(key, file) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.file) {
      // 界面还不知道记录路径时（file 为空）按上次解析出的那份文件判断；换了文件就重建。
      if (file && entry.file !== file) return null;
      const print = fingerprint(entry.file);
      if (!print || print !== entry.print || now() - entry.at > fileTtlMs) return null;
    } else if (file || now() - entry.at > ttlMs) return null;
    entries.delete(key); entries.set(key, entry);
    return entry.index;
  }
  function set(key, file, index) {
    if (!key) return;
    const print = fingerprint(file);
    if (file && !print) return;
    entries.delete(key);
    entries.set(key, { file: file || null, print, index, at: now() });
    while (entries.size > max) entries.delete(entries.keys().next().value);
  }
  return { get, set, clear: () => entries.clear() };
}

module.exports = { buildSearchIndex, searchIndex, createTranscriptSearchCache, turnSearchText };
