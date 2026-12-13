'use strict';
// 输入框「@ 引用文件」（#2225）：主进程列文件与渲染进程弹框共用的纯函数。
//   主进程：searchComposerFiles 复用 file-manager-service.walkFiles（跳过 node_modules/.git、链接），
//     限条数、限遍历量、限时（大目录不卡，超时返回已找到的部分并标明 timedOut）。
//   渲染进程：标签块文字（就是发给模型的完整绝对路径）、标签上看到的短名、出错时的人话说明。
const path = require('path');

const RECENT_LIMIT = 8;       // 只打了 @：列工作目录下最近改过的 8 个文件
const QUERY_LIMIT = 30;       // 继续打字：按名字模糊匹配，最多 30 条
const BUDGET_MS = 1500;       // 单次遍历最多用时
const MAX_VISIT = 30000;      // 单次最多看多少个目录项

const norm = value => String(value || '').replace(/\\/g, '/').toLowerCase();

// 子序列匹配：query 的每个字按顺序出现在 name 里（如 rdm 命中 readme）。
function subsequence(text, query) {
  let at = 0;
  for (const ch of query) { at = text.indexOf(ch, at); if (at < 0) return false; at += 1; }
  return true;
}
// 分数越小越靠前，-1 表示不匹配：文件名开头 0 → 文件名包含 1 → 相对路径包含 2 → 文件名按顺序含这些字 3。
function scoreEntry(entry, query) {
  const q = norm(query).trim();
  if (!q) return 0;
  const name = norm(entry?.name), rel = norm(entry?.rel || entry?.name);
  if (name.startsWith(q)) return 0;
  if (name.includes(q)) return 1;
  if (rel.includes(q)) return 2;
  return !q.includes('/') && subsequence(name, q) ? 3 : -1;
}
function rankEntries(entries, query, { limit = QUERY_LIMIT } = {}) {
  const q = norm(query).trim();
  const rows = (entries || []).map((entry, i) => ({ entry, i, s: scoreEntry(entry, q) })).filter(r => r.s >= 0);
  if (!q) rows.sort((a, b) => (b.entry.mtimeMs || 0) - (a.entry.mtimeMs || 0) || a.i - b.i);
  else rows.sort((a, b) => a.s - b.s || String(a.entry.rel || '').length - String(b.entry.rel || '').length || (b.entry.mtimeMs || 0) - (a.entry.mtimeMs || 0) || a.i - b.i);
  return rows.slice(0, limit).map(r => r.entry);
}

// 标签块里的文字：完整绝对路径（目录带结尾分隔符）；含空白时加双引号，免得模型把路径断开。
function fileRefText({ path: full, type } = {}) {
  let value = String(full || '');
  if (type === 'directory' && value && !/[\\/]$/.test(value)) value += value.includes('/') && !value.includes('\\') ? '/' : '\\';
  return /\s/.test(value) ? `"${value}"` : value;
}
function fileChipLabel({ path: full, name, type } = {}) {
  const base = String(name || path.basename(String(full || '')) || full || '');
  return '@' + base + (type === 'directory' ? '/' : '');
}

// 出错的人话说明（显示在弹框里，旁边给「重新查找」）。
function describeScanFailure(result, root) {
  const where = root ? `（${root}）` : '';
  const code = result?.code || '';
  if (code === 'ENOENT') return `工作目录不存在${where}，可能已被移动或删除。换个目录新建会话，或把文件拖进输入框`;
  if (code === 'ENOTDIR') return `工作目录不是文件夹${where}`;
  if (code === 'EACCES' || code === 'EPERM') return `没有权限读取工作目录${where}。可以把文件直接拖进输入框`;
  if (code === 'timeout') return '列文件超时，目录可能太大或磁盘忙。继续打几个字缩小范围再试';
  if (code === 'no-root') return '这个会话没有工作目录，无法列出文件';
  return `列文件失败：${result?.error || '未知原因'}`;
}

// 主进程：列出 root 下的候选（query 为空时按修改时间取最近的文件；否则文件 + 目录按名字模糊匹配）。
async function searchComposerFiles({ root, query = '', walkFiles, fs = require('fs'), now = Date.now, budgetMs = BUDGET_MS, maxVisit = MAX_VISIT } = {}) {
  if (!root || typeof root !== 'string' || !path.isAbsolute(root)) return { ok: false, code: 'no-root', error: 'no-root' };
  root = path.resolve(root);
  try {
    const st = await fs.promises.stat(root);
    if (!st.isDirectory()) return { ok: false, code: 'ENOTDIR', error: 'ENOTDIR' };
  } catch (error) { return { ok: false, code: error.code || 'stat_failed', error: error.message }; }
  const q = String(query || '').slice(0, 200);
  const started = now();
  const walked = await walkFiles(root, {
    includeDirectories: !!q.trim(),
    match: (rel, name, type) => scoreEntry({ rel, name, type }, q) >= 0,
    maxEntries: maxVisit, deadline: started + budgetMs, now,
  });
  const rootSkip = (walked.skipped || []).find(s => s.path === root && s.reason !== 'link' && s.reason !== 'excluded');
  if (rootSkip && !(walked.entries || []).length) return { ok: false, code: rootSkip.reason || 'readdir_failed', error: rootSkip.reason || 'readdir_failed' };
  const entries = (walked.entries || []).map(e => ({ name: e.name, path: e.path, type: e.type || 'file', mtimeMs: e.mtimeMs || 0, rel: path.relative(root, e.path).replace(/\\/g, '/') }));
  const ranked = rankEntries(entries, q, { limit: q.trim() ? QUERY_LIMIT : RECENT_LIMIT });
  return { ok: true, root, query: q, entries: ranked, matched: entries.length, truncated: !!walked.truncated, timedOut: !!walked.timedOut, ms: now() - started };
}

module.exports = { scoreEntry, rankEntries, fileRefText, fileChipLabel, describeScanFailure, searchComposerFiles, RECENT_LIMIT, QUERY_LIMIT, BUDGET_MS, MAX_VISIT };
