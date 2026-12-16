'use strict';
//   userTexts    最近若干条用户亲手发的话（不含工具结果、斜杠命令回显、系统注入），待发箱据此判断哪句已落盘；
//   danglingTool 最后一段回答里没有结果的工具调用，或结果是「被用户打断」的工具调用 —— 交接后标「结果不明」。
// 实测：回合中途按进程树结束后，jsonl 里那次工具调用 3/3 没有 tool_result；
// 用户「继续」后模型 6 次里 6 次重新执行，所以这里只报告、不替用户继续。
const fs = require('fs');
const path = require('path');

const DEFAULT_TAIL_BYTES = 1024 * 1024;
// 「The user doesn't want to proceed with this tool use. The tool use was rejected …」——同样算被打断、结果不明。
const INTERRUPTED_RE = /\[Request interrupted by user(?: for tool use)?\]|interrupted by user|doesn't want to proceed with this tool use|tool use was rejected/i;
// CLI 自己写进 user 行的非人类输入：斜杠命令的回显与输出、系统提醒、后台任务通知。
const SYNTHETIC_RE = /^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|task-notification|bash-input|bash-stdout|bash-stderr)>/;

function readTail(file, maxBytes = DEFAULT_TAIL_BYTES) { return readRange(file, null, maxBytes); }
// 从某个字节位置读到文件末尾（待发箱游标之后）。超过 maxBytes 时只取最后 maxBytes。
function readFromOffset(file, offset = 0, maxBytes = 8 * DEFAULT_TAIL_BYTES) {
  return readRange(file, Math.max(0, Number(offset) || 0), maxBytes);
}

function readRange(file, fromOffset, maxBytes) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  try {
    const size = fs.fstatSync(fd).size;
    const tailStart = Math.max(0, size - maxBytes);
    const start = fromOffset === null ? tailStart : Math.max(Math.min(fromOffset, size), tailStart);
    // 游标正好落在行首时第一行是完整的；从文件中间开始读（尾部截断）才丢第一行
    const alignedToLine = fromOffset !== null && start === fromOffset;
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
      if (!n) break;
      read += n;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    // 从文件中间开始读时第一行不完整；最后一行可能还在写（没有换行），都丢掉
    if (start > 0 && !alignedToLine) text = text.slice(text.indexOf('\n') + 1);
    const lines = text.split('\n');
    if (!text.endsWith('\n')) lines.pop();
    const rows = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
    return rows;
  } finally { fs.closeSync(fd); }
}

function blocks(content) { return Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : []; }

// 一行 user 记录是不是用户亲手输入的话；是就返回正文。
function humanText(row) {
  if (!row || row.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary) return null;
  if (row.origin?.kind && row.origin.kind !== 'human') return null;
  const message = row.message;
  if (!message || message.role !== 'user') return null;
  const list = blocks(message.content);
  if (list.some(block => block && block.type === 'tool_result')) return null;
  const text = list.filter(block => block && block.type === 'text').map(block => block.text || '').join('');
  if (!text.trim() || SYNTHETIC_RE.test(text) || (text.trim().startsWith('[') && INTERRUPTED_RE.test(text.trim()))) return null;
  return text;
}

function resultText(block) {
  return blocks(block.content).map(item => typeof item === 'string' ? item : item?.text || '').join('');
}

const entryOf = (row, text) => ({ text, uuid: row.uuid || null, at: Date.parse(row.timestamp || '') || 0 });
// 只读工具：各驱动共用 core/channel/tool-readonly.js 的同一份判断；这里保留 (name, input) 的旧签名。
const ToolReadonly = require('./channel/tool-readonly');
function isReadOnlyTool(name, input = {}) { return ToolReadonly.isReadOnlyTool({ name, input }); }

// 用户原话条目：{text, uuid, at(毫秒，记录里没有时间则为 0)}
function userEntriesOf(rows) {
  const out = [];
  for (const row of rows) { const text = humanText(row); if (text !== null) out.push(entryOf(row, text)); }
  return out;
}

// rows：已解析的 jsonl 行。返回 {userTexts, userEntries, danglingTool}
function summarizeTail(rows, { maxUserTexts = 20 } = {}) {
  const userEntries = [];
  let lastHumanIndex = -1;
  rows.forEach((row, index) => {
    const text = humanText(row);
    if (text !== null) { userEntries.push(entryOf(row, text)); lastHumanIndex = index; }
  });
  // 只看最后一句人话之后的那段回答：更早被打断的工具，用户已经在后面的话里处理过了
  const tools = new Map();
  for (const row of rows.slice(lastHumanIndex + 1)) {
    if (row.isSidechain) continue;
    const list = blocks(row.message?.content);
    if (row.type === 'assistant') {
      for (const block of list) {
        if (block?.type === 'tool_use' && block.id) tools.set(block.id, { id: block.id, name: block.name || 'tool', input: block.input || {}, result: null });
      }
    } else if (row.type === 'user') {
      for (const block of list) {
        if (block?.type !== 'tool_result' || !tools.has(block.tool_use_id)) continue;
        tools.get(block.tool_use_id).result = { error: block.is_error === true, interrupted: INTERRUPTED_RE.test(resultText(block)) };
      }
    }
  }
  let danglingTool = null;
  for (const tool of tools.values()) {
    // 只读工具被打断可以安全重做，不标「结果不明」
    if (isReadOnlyTool(tool.name, tool.input)) continue;
    if (!tool.result || tool.result.interrupted) danglingTool = { id: tool.id, name: tool.name, input: tool.input, interrupted: !!tool.result };
  }
  const recent = userEntries.slice(-maxUserTexts);
  return { userTexts: recent.map(entry => entry.text), userEntries: recent, danglingTool };
}

// 与结构化启动参数同一份白名单：终端里切到 auto 等新档位后交回结构化也能带上
const PERMISSION_MODES = require('./claude-native-launch').CLAUDE_NATIVE_PERMISSION_MODES;
const FAMILY_RE = /(opus|sonnet|haiku|fable)/i;
// 会话记录里最后实际用的模型（assistant 行）和权限模式（user 行），终端接管期间用户改过时据此带回结构化。
function latestRuntime(rows) {
  let model = null;
  let permissionMode = null;
  for (let i = rows.length - 1; i >= 0 && (!model || !permissionMode); i--) {
    const row = rows[i];
    if (!row || row.isSidechain) continue;
    const m = row.type === 'assistant' && row.message && row.message.model;
    if (!model && typeof m === 'string' && m && !m.startsWith('<')) model = m;
    if (!permissionMode && row.type === 'user' && PERMISSION_MODES.has(row.permissionMode)) permissionMode = row.permissionMode;
  }
  return { model, permissionMode };
}
// 切回结构化时的模型：同一家族（opus/sonnet/haiku/fable）保留原写法（如 opus[1m] 的 1M 上下文）；
// 终端里换了家族（/model）才用记录里的实际模型。
// routeIds：公司版线路（自有接口 / 公司模型 / 网关 / 本机配置）的模型表（claude-route-models，订阅线路为 null）。
// 有表时只认能唯一对回表里一项的名字，对不回（如网关回报的内部名 dsv41）保留原启动模型（G1 复审 P1-1）。
function resumeModel(current, observed, { routeIds = null } = {}) {
  if (!observed) return current;
  if (Array.isArray(routeIds)) return require('./session-actual-model').matchRouteModel(routeIds, observed) || current;
  const a = FAMILY_RE.exec(String(current || ''));
  const b = FAMILY_RE.exec(String(observed));
  if (a && b && a[1].toLowerCase() === b[1].toLowerCase()) return current;
  return observed;
}

// 游标之后的记录（待发箱对账用）。cursor = {file, offset, birth, at}。
// 返回 {rows:[{row, offset}], complete}：complete=false 表示这段历史不完整或对不上（文件被换掉、截短、
// 有坏行），调用方据此把「没找到」归为「可能没送到」交给人，不自动补发。
// 文件换了（/clear 换到新会话）且新文件创建晚于游标时刻：新文件整份都在游标之后，complete 仍为 true。
function readAfterCursor(file, cursor = {}) {
  if (!file) return { rows: [], complete: false };
  let stat;
  try { stat = fs.statSync(file); } catch (error) { return { rows: [], complete: error.code === 'ENOENT' && !cursor.file }; }
  const sameFile = cursor.file && path.resolve(cursor.file).toLowerCase() === path.resolve(file).toLowerCase();
  let from = 0;
  if (sameFile) {
    if (cursor.birth && Math.abs(stat.birthtimeMs - cursor.birth) > 1) return { rows: [], complete: false };
    if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > stat.size) return { rows: [], complete: false };
    from = cursor.offset;
  } else if (cursor.file && !(stat.birthtimeMs >= (Number(cursor.at) || 0) - 1000)) {
    return { rows: [], complete: false };
  }
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return { rows: [], complete: false }; }
  try {
    const buffer = Buffer.alloc(stat.size - from);
    let read = 0;
    while (read < buffer.length) {
      const n = fs.readSync(fd, buffer, read, buffer.length - read, from + read);
      if (!n) break;
      read += n;
    }
    const text = buffer.subarray(0, read).toString('utf8');
    const last = text.lastIndexOf('\n');
    const finished = last < 0 ? '' : text.slice(0, last + 1);
    let complete = read === buffer.length && (!text || last === text.length - 1);
    const rows = [];
    let offset = from;
    for (const line of finished.split('\n')) {
      const bytes = Buffer.byteLength(line, 'utf8') + 1;
      if (line.trim()) {
        try { rows.push({ row: JSON.parse(line), offset }); } catch { complete = false; }
      }
      offset += bytes;
    }
    return { rows, complete };
  } finally { fs.closeSync(fd); }
}

function readClaudeTranscriptTail(file, options = {}) {
  if (!file) return { userTexts: [], userEntries: [], danglingTool: null, file: null };
  return { ...summarizeTail(readTail(file, options.maxBytes), options), file };
}

module.exports = { isReadOnlyTool, readTail, readFromOffset, readAfterCursor, userEntriesOf, humanText, summarizeTail, readClaudeTranscriptTail, latestRuntime, resumeModel };
