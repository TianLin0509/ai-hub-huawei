'use strict';
// 卡片「改过的文件」标签的差异：Edit / MultiEdit / Write / NotebookEdit 的每次修改算成一段带上下文的行差异。
// 只做展示：去掉首尾相同的行，剩下的旧行算删、新行算加，不是通用 diff 算法。
// 结果有上限（每段 200 行、每行 400 字、每次最多 20 段），实时卡片每 150 ms 刷新时只传这份小结果，不传改动原文。
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const MAX_LINES = 200, MAX_LINE_CHARS = 400, MAX_HUNKS = 20;

function hunk(oldText, newText) {
  const a = oldText === '' || oldText == null ? [] : String(oldText).split('\n');
  const b = newText === '' || newText == null ? [] : String(newText).split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const removed = a.slice(head, a.length - tail), added = b.slice(head, b.length - tail);
  const lines = [...a.slice(Math.max(0, head - 2), head).map(t => [' ', t]), ...removed.map(t => ['-', t]),
    ...added.map(t => ['+', t]), ...a.slice(a.length - tail, a.length - tail + 2).map(t => [' ', t])];
  return { added: added.length, removed: removed.length, clipped: lines.length > MAX_LINES,
    lines: lines.slice(0, MAX_LINES).map(([sign, text]) => [sign, text.length > MAX_LINE_CHARS ? text.slice(0, MAX_LINE_CHARS) + '…' : text]) };
}

function editDiff(name, input) {
  if (!EDIT_TOOLS.has(name) || !input || typeof input !== 'object') return null;
  const file = input.file_path || input.notebook_path;
  if (!file || typeof file !== 'string') return null;
  let hunks;
  if (name === 'Write') hunks = [hunk('', input.content)];
  else if (name === 'NotebookEdit') hunks = [hunk('', input.new_source)];
  else if (name === 'MultiEdit') hunks = (Array.isArray(input.edits) ? input.edits : []).map(e => hunk(e?.old_string, e?.new_string));
  else hunks = [hunk(input.old_string, input.new_string)];
  const shown = hunks.slice(0, MAX_HUNKS);
  return { file_path: file, added: hunks.reduce((n, h) => n + h.added, 0), removed: hunks.reduce((n, h) => n + h.removed, 0),
    hunks: shown, moreHunks: hunks.length - shown.length };
}

module.exports = { EDIT_TOOLS, hunk, editDiff };
