'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function findNativeClaudeHistory(sessionId, { cwd, env = process.env } = {}) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) throw new Error('Invalid Claude session identity');
  const config = env.CLAUDE_CONFIG_DIR || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.claude');
  const projects = path.join(config, 'projects');
  const slug = path.resolve(cwd || process.cwd()).replace(/[^A-Za-z0-9]/g, '-');
  const local = path.join(projects, slug, sessionId + '.jsonl');
  if (fs.existsSync(local)) return local;
  let entries;
  try { entries = fs.readdirSync(projects, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(projects, entry.name, sessionId + '.jsonl');
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; return true; }
}

// Same metadata contract as the official SDK's session_mutations.rename_session:
// https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/session_mutations.py
// Append to an existing history only; never create a metadata-only fake session.
function renameNativeClaudeHistory(sessionId, title, options) {
  const clean = typeof title === 'string' ? title.trim() : '';
  if (!clean || clean.includes('\0')) throw new Error('Claude 会话名称不能为空');
  const file = findNativeClaudeHistory(sessionId, options);
  if (!file) return { status: 'deferred' };
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND); }
  catch (error) { if (error.code === 'ENOENT') return { status: 'deferred' }; throw error; }
  try {
    if (!fs.fstatSync(fd).size) return { status: 'deferred' };
    const data = Buffer.from(JSON.stringify({ type: 'custom-title', customTitle: clean, sessionId }) + '\n', 'utf8');
    if (fs.writeSync(fd, data) !== data.length) throw new Error('Claude 历史名称写入不完整');
    fs.fsyncSync(fd);
    return { status: 'synced' };
  } finally { fs.closeSync(fd); }
}

// 分叉（换号 --fork-session）后的卡片显示用历史：新 id 的记录第一轮才写出，那一轮进行中可能还没写全；
// 这时用分叉来源的记录（本轮实时内容由内存记录补），否则卡片会被清空或只剩新的一轮。
// 回合不在进行中就一律用新记录（分叉文件比来源小也是它的真实历史，审查 P2）。来源路径找到才缓存。
function displayHistoryFile(own, options = {}, sessionId = null, holder = null, { turnActive = false } = {}) {
  const sourceId = options && options.fork ? options.resumeSessionId : null;
  if (!sourceId || sourceId === sessionId) return own || null;
  // 分叉记录一旦在回合外确认过（第一轮写完），之后一直用它（Codex 审查 P1：不再每轮按大小来回切）。
  if (own && holder && holder._forkHistoryConfirmed === own) return own;
  if (own && !turnActive) { if (holder) holder._forkHistoryConfirmed = own; return own; }
  let source = holder && holder._forkSourceHistory;
  if (!source || !fs.existsSync(source)) {
    try { source = findNativeClaudeHistory(sourceId, { cwd: options.cwd, env: options.env || process.env }); } catch { source = null; }
    if (holder && source) holder._forkSourceHistory = source;
  }
  if (!own) return source || null;
  if (!source) return own;
  try { if (fs.statSync(own).size < fs.statSync(source).size) return source; } catch {}
  return own;
}

module.exports = { findNativeClaudeHistory, processExists, renameNativeClaudeHistory, displayHistoryFile };
