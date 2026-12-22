'use strict';
// Per-session readable chat log derived from the search parse. The native
// transcript and the SQLite index stay the sources of truth; this file is a
// rebuildable export for sharing and for agents that read Markdown.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TOOL_SUMMARY_CHARS = 160;

// The name depends only on the source key, so a shared path survives renames.
function transcriptMdPath(transcriptDir, key) {
  if (!transcriptDir || !key) return null;
  const name = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
  return path.join(transcriptDir, name + '.md');
}

function formatTime(ms) {
  const value = Number(ms) || 0;
  if (!value) return '';
  const d = new Date(value);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toolSummary(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > TOOL_SUMMARY_CHARS ? flat.slice(0, TOOL_SUMMARY_CHARS) + '…' : flat;
}

// A heading line inside a message would break the per-message structure.
// Lines inside fenced code blocks are code (`# comment`), not headings: a backslash
// there is not removed by Markdown and would be copied by whoever reads it (Issue #969).
// Fences follow CommonMark: ``` or ~~~ (3+), up to 3 leading spaces; the closing fence
// uses the same character, is at least as long and carries nothing but spaces.
function quoteHeadings(text) {
  const lines = String(text || '').split('\n');
  let fence = null;
  return lines.map((line, i) => {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      return line;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) { fence = open[1]; return line; }
    // Same match as the former /^#{1,6}\s/m: a bare "#" line counts when a newline follows.
    if (/^#{1,6}\s/.test(line) || (/^#{1,6}$/.test(line) && i < lines.length - 1)) return '\\' + line;
    return line;
  }).join('\n');
}

function renderTranscriptMarkdown(source) {
  const session = source.session || {};
  const docs = (source.docs || [])
    .filter(d => d && d.scope !== 'title' && d.text)
    .slice()
    .sort((a, b) => (Number(a.ordinal) || 0) - (Number(b.ordinal) || 0));
  const lines = [
    `# ${String(session.title || '未命名会话').replace(/\s+/g, ' ')}`,
    '',
    `- 来源：${session.provider || session.kind || '未知'}${session.model ? ' · ' + session.model : ''}`,
    session.cwd ? `- 工作目录：${session.cwd}` : null,
    session.transcriptPath ? `- 原始记录：${session.transcriptPath}` : null,
    session.hubSessionId ? `- Hub 会话：${session.hubSessionId}` : null,
    `- 生成：${formatTime(Date.now())}，由 AI Hub 从原始记录生成；只含对话，工具调用每条一行摘要，不含工具输出。`,
    '',
  ].filter(line => line !== null);
  for (const doc of docs) {
    if (doc.scope === 'tool') {
      lines.push(`> 工具 · ${toolSummary(doc.text)}`, '');
      continue;
    }
    const speaker = doc.scope === 'user' ? '我' : (doc.speaker || 'AI');
    const time = formatTime(doc.timestamp);
    lines.push(`## ${speaker}${time ? ' · ' + time : ''}`, '', quoteHeadings(doc.scope === 'user' ? doc.text : require('./brief-detail-split').stripDetailMarkers(doc.text)).trim(), '');
  }
  return lines.join('\n');
}

function writeTranscriptMarkdown(transcriptDir, source) {
  const file = transcriptMdPath(transcriptDir, source && source.key);
  if (!file) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, renderTranscriptMarkdown(source), 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

module.exports = { transcriptMdPath, renderTranscriptMarkdown, writeTranscriptMarkdown, formatTime, toolSummary, quoteHeadings };
