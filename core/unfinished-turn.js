'use strict';

// 「上轮未完成」：会话的 CLI 进程已经不在（一键更新或重启 Hub、CLI 被杀、崩溃），而原生记录
// 显示最后一轮开了头却没有收尾。这类会话以前在侧栏和普通空闲、休眠一模一样，
// 用户都会把它当成"做完了"。
// 和休眠会话（HUB-H 重启后所有会话都是休眠态）。
//
// 只读原生记录尾部，只给出标记，不续跑、不重发（未知提交不自动重发）。
// 有进程在跑的会话由运行时状态机和 cli-exit-watch 负责，这里不判，所以同一会话不会出两种提示。

const fs = require('fs');

const TAIL_BYTES = 512 * 1024;
// 记录最后一次写入距今不足这个时长时不下结论：进程可能刚退出、记录还在落盘。
const MIN_QUIET_MS = 3 * 60 * 1000;

const CODEX_KINDS = new Set(['codex', 'codex-resume']);

// CodeAgent 是 Claude Code 衍生，记录格式相同，走同一套判定。
function familyOf(kind) {
  const k = String(kind || '');
  if (require('./ai-kinds').isClaudeFamily(k)) return 'claude';
  if (CODEX_KINDS.has(k)) return 'codex';
  return null;
}

// 记录路径：会话绑定的路径优先；CodeAgent 会话常没有绑定路径，按原生会话 id 到号的配置目录里找
// （core/codeagent-transcript-dirs.js，与子任务进度同一办法）。不取"最近改过的一份"，免得认错成别的会话。
function locateTranscript(item, fsModule = fs, dataDir) {
  const explicit = String(item?.transcriptPath || '');
  if (explicit && (!dataDir || fsModule.existsSync(explicit))) return explicit;
  if (!item || !require('./ai-kinds').isCodeAgentKind(item.kind) || !item.ccSessionId) return '';
  // 卡片模式记录可能只存在于独立目录或归档，沿用同账号、同会话的恢复选取规则。
  if (dataDir && item.codeagentConfigDir) {
    const copy = require('./codeagent-card-home').bestSessionCopy({ dataDir, fsModule,
      configDir: item.codeagentConfigDir, cwd: item.cwd, sessionId: item.ccSessionId });
    if (copy) return copy.file;
  }
  try {
    const path = require('path');
    for (const dir of require('./codeagent-transcript-dirs').transcriptDirs(item, fsModule)) {
      const file = path.join(dir, `${item.ccSessionId}.jsonl`);
      if (fsModule.existsSync(file)) return file;
    }
  } catch { /* 目录读不到：按没有记录处理 */ }
  return '';
}

function parseLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* 尾部截断的半行 */ }
  }
  return out;
}

function timeOf(entry) {
  const t = Date.parse(entry && entry.timestamp);
  return Number.isFinite(t) ? t : 0;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const first = content.find(part => part && typeof part.text === 'string');
  return first ? first.text : '';
}

// 本地斜杠命令的回显不触发模型，不算开了一轮。
const LOCAL_COMMAND_RE = /^\s*<(command-name|command-message|local-command-stdout|local-command-stderr|local-command-caveat)>/;

function claudeEntryEffect(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.type === 'system') {
    if (entry.subtype === 'turn_duration' || entry.subtype === 'stop_hook_summary') return { close: 'turn-end' };
    // 手动 /compact 结束后 CLI 等用户输入；自动压缩可能发生在一轮中间，之后会接着干。
    if (entry.subtype === 'compact_boundary' && (entry.compactMetadata && entry.compactMetadata.trigger) !== 'auto') return { close: 'manual-compact' };
    return null;
  }
  if (entry.isMeta || entry.isCompactSummary || entry.isVisibleInTranscriptOnly) return null;
  const message = entry.message || {};
  const content = message.content;
  if (entry.type === 'assistant') {
    if (entry.isApiErrorMessage) return { close: 'api-error' };
    const stop = message.stop_reason;
    if (stop === 'tool_use') return { open: 'tool-pending' };
    if (stop === 'end_turn' || stop === 'stop_sequence' || stop === 'max_tokens' || stop === 'refusal') return { close: 'assistant-end' };
    return null;
  }
  if (entry.type === 'user') {
    if (Array.isArray(content) && content.some(part => part && part.type === 'tool_result')) {
      const evidence = textOf(content.map(p => ({ text: typeof p.content === 'string' ? p.content : textOf(p.content) })));
      // 有的 CLI 版本把用户在工具执行中按 Esc 写在工具结果里，不另写一条（审查建议 2）。
      if (String(evidence).trimStart().startsWith('[Request interrupted by user')) return { close: 'user-interrupt' };
      return { open: 'tool-result-unanswered', evidence };
    }
    const text = textOf(content);
    if (text.trimStart().startsWith('[Request interrupted by user')) return { close: 'user-interrupt' };
    if (LOCAL_COMMAND_RE.test(text)) return null;
    if (!text.trim()) return null;
    const notice = entry.origin && entry.origin.kind === 'task-notification' || text.trimStart().startsWith('<task-notification>');
    // 恢复会话时 CLI 补写的「上个进程留下的后台命令没收尾」通知（单条或 orphan 汇总）：
    // 说的是旧进程，之前那一轮已经收尾，本身不是交给 AI 的新任务。2026-11-05 生产样本里
    // 两个会话的上一轮都正常收尾、在等用户点头，只因为这条补写通知而像是"没回复"。
    if (notice && (text.includes('__orphan_summary__') || text.includes('before the previous session ended'))) return null;
    return { open: notice ? 'notification-unanswered' : 'prompt-unanswered', evidence: text };
  }
  return null;
}

function classifyClaudeEntries(entries) {
  let open = null;
  let lastAt = 0;
  let sawTurn = false;
  for (const entry of entries) {
    lastAt = Math.max(lastAt, timeOf(entry));
    const effect = claudeEntryEffect(entry);
    if (!effect) continue;
    sawTurn = true;
    if (effect.close) open = null;
    else if (effect.open) open = { reason: effect.open, at: timeOf(entry), evidence: effect.evidence || '' };
  }
  if (!sawTurn) return { state: 'unknown', lastAt };
  if (!open) return { state: 'finished', lastAt };
  return { state: 'unfinished', lastAt, reason: open.reason, openedAt: open.at, evidence: cleanEvidence(open.evidence) };
}

function classifyCodexEntries(entries) {
  let open = null;
  let lastAt = 0;
  let sawTurn = false;
  for (const entry of entries) {
    lastAt = Math.max(lastAt, timeOf(entry));
    if (!entry || entry.type !== 'event_msg') continue;
    const type = entry.payload && entry.payload.type;
    if (type === 'task_started') { sawTurn = true; open = { at: timeOf(entry) }; }
    else if (type === 'task_complete' || type === 'turn_aborted') { sawTurn = true; open = null; }
  }
  if (!sawTurn) return { state: 'unknown', lastAt };
  if (!open) return { state: 'finished', lastAt };
  return { state: 'unfinished', lastAt, reason: 'task-not-complete', openedAt: open.at, evidence: '' };
}

function cleanEvidence(text) {
  return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

const REASON_TEXT = {
  'tool-pending': '工具调用发出后没有结果',
  'tool-result-unanswered': '工具已返回结果，AI 没有接着回复',
  'notification-unanswered': '收到后台任务通知，AI 没有处理',
  'prompt-unanswered': '收到消息，AI 没有回复',
  'task-not-complete': '本轮开始后没有完成记录',
};

// 与 cli-exit-watch（CLI 退回终端）、子任务「已中断」同一说法：CLI 退出时没跑完；Hub 不自动重发。
function describeUnfinished(result) {
  return `上一轮没跑完 CLI 就退出了（${REASON_TEXT[result.reason] || '本轮没有收尾'}）。点开会话发「继续」接着做，Hub 不会自动重发。`;
}

const TAIL_CACHE_LIMIT = 600;
const tailCache = new Map(); // path -> { size, mtimeMs, result }

async function readTail(filePath, bytes = TAIL_BYTES) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const length = Math.min(stat.size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, stat.size - length);
    let text = buffer.toString('utf8');
    if (length < stat.size) text = text.slice(text.indexOf('\n') + 1);
    return { text, mtimeMs: stat.mtimeMs, size: stat.size };
  } finally { await handle.close(); }
}

async function classifyTranscript(item, { now = Date.now(), minQuietMs = MIN_QUIET_MS } = {}) {
  const family = familyOf(item && item.kind);
  if (!family) return { state: 'unsupported' };
  const file = locateTranscript(item);
  if (!file || !/\.jsonl$/i.test(file)) return { state: 'unknown' };
  let base;
  try {
    const stat = await fs.promises.stat(file);
    const cached = tailCache.get(file);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.family === family) base = cached.result;
    else {
      const tail = await readTail(file);
      const entries = parseLines(tail.text);
      const parsed = family === 'claude' ? classifyClaudeEntries(entries) : classifyCodexEntries(entries);
      base = { ...parsed, lastAt: Math.max(parsed.lastAt || 0, tail.mtimeMs || 0) };
      tailCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, family, result: base });
      if (tailCache.size > TAIL_CACHE_LIMIT) tailCache.delete(tailCache.keys().next().value);
    }
  } catch { return { state: 'unknown' }; }
  if (base.state === 'unfinished' && minQuietMs > 0 && now - base.lastAt < minQuietMs) return { state: 'settling', lastAt: base.lastAt };
  if (base.state !== 'unfinished') return { state: base.state, lastAt: base.lastAt };
  return { ...base, message: describeUnfinished(base) };
}

// isLive(id) 为真表示 Hub 里有这个会话的进程，交给运行时状态机。
// metaOf(id) 返回主进程里这个会话的信息（CodeAgent 的配置目录、号池账号等），用来补齐找记录要的字段。
async function scanUnfinishedTurns(items, { isLive = () => false, metaOf = () => null, now = Date.now(), minQuietMs = MIN_QUIET_MS } = {}) {
  const out = {};
  for (const item of Array.isArray(items) ? items.slice(0, 400) : []) {
    const id = item && String(item.id || '');
    if (!id) continue;
    if (isLive(id)) { out[id] = { state: 'live' }; continue; }
    let meta = null;
    try { meta = metaOf(id); } catch { meta = null; }
    out[id] = await classifyTranscript(meta ? { ...meta, ...dropEmpty(item) } : item, { now, minQuietMs });
  }
  return out;
}
function dropEmpty(item) {
  const out = {};
  for (const [k, v] of Object.entries(item || {})) if (v !== null && v !== undefined && v !== '') out[k] = v;
  return out;
}

module.exports = {
  MIN_QUIET_MS,
  classifyClaudeEntries,
  classifyCodexEntries,
  classifyTranscript,
  describeUnfinished,
  familyOf,
  locateTranscript,
  parseLines,
  scanUnfinishedTurns,
};
