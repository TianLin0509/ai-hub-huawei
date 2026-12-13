'use strict';

const path = require('path');

// 仅使用当前会话已记录的路径。提到时间与磁盘修改时间是两个不同的字段。
function conversationFiles(records) {
  const byPath = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const raw = record?.path;
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
    const full = path.normalize(raw);
    const key = full.toLowerCase();
    const name = path.basename(full);
    const mentionedAt = Number(record.timestamp) || 0;
    if (!name || (byPath.get(key)?.mentionedAt ?? -1) > mentionedAt) continue;
    byPath.set(key, { path: full, name, extension: path.extname(name), hidden: name.startsWith('.'), type: 'file', mentionedAt });
  }
  return [...byPath.values()].sort((a, b) => b.mentionedAt - a.mentionedAt).slice(0, 8);
}

function fileKey(value) {
  return path.normalize(value).toLowerCase();
}

function matchConversation(files, query, matchesType) {
  const q = query.trim().replace(/\\/g, '/').toLowerCase();
  return files.filter(item => matchesType(item) && (!q || item.path.replace(/\\/g, '/').toLowerCase().includes(q)));
}

function groupSearchResults(files, scanned) {
  const mentioned = new Set(files.map(item => fileKey(item.path)));
  return scanned.filter(item => !mentioned.has(fileKey(item.path)));
}

function isExternal(root, target) {
  const relative = path.relative(root, target);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

function sourceLabel(root, entry, list = []) {
  const dir = path.dirname(entry.path);
  const outside = isExternal(root, entry.path);
  const label = outside ? dir : (path.relative(root, dir) || dir);
  if (label.length <= 24) return label;
  // 长路径从父目录往上找，保留足以区分同名报告的最短部分。完整路径在标题里。
  const parts = label.split(path.sep);
  const peers = list.filter(other => other !== entry && other.path !== entry.path &&
    other.name.toLowerCase() === entry.name.toLowerCase()).map(other => path.dirname(other.path).toLowerCase());
  for (let depth = 1; depth < parts.length; depth++) {
    const suffix = parts.slice(-depth).join(path.sep);
    if (!peers.some(parent => parent.endsWith(path.sep + suffix.toLowerCase()))) {
      return (outside ? '目录外 · ' : '') + '…' + path.sep + suffix;
    }
  }
  return label;
}

// 只简写展示名，同名或简写后有冲突就保留原名。所有操作使用完整路径。
function displayName(entry, list) {
  const shorten = name => name.replace(/^(?:19|20)\d{6}[-_](?=.+\.)/, '');
  const short = shorten(entry.name);
  return list.some(other => other.path !== entry.path &&
    shorten(other.name).toLowerCase() === short.toLowerCase()) ? entry.name : short;
}

function initialMode(sessionId, files) {
  if (!sessionId) return 'tree';
  return files.length ? 'conversation' : 'recent';
}

module.exports = { conversationFiles, matchConversation, groupSearchResults, isExternal, sourceLabel, displayName, initialMode };
