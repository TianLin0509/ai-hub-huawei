'use strict';
// 自动休眠前看一眼：负责人或成员在后台跑编译、测试、合入时回合已经结束，被闲置或内存紧张的自动休眠收走，后台命令跑到一半被杀。
//
// 判定只读原生记录尾部（Claude 与 CodeAgent 格式相同）：
//   启动：assistant 的 tool_use 带 input.run_in_background === true，且对应 tool_result 不是报错；
//   完成：<task-notification> 里带终态 <status>，按 <tool-use-id> 或 <task-id> 对上启动的那一条；
//   「上个进程已退出」的补写通知说明旧进程的后台命令都没了，全部清掉。
// 认不出启动或完成的记录格式时自然得 0（不误拦休眠）。
const fs = require('node:fs');

const TAIL_BYTES = 512 * 1024;
const DONE_STATUS = /<status>\s*(completed|failed|killed|stopped|error|cancelled|canceled)\s*<\/status>/i;
const ORPHAN_RE = /previous .{0,40}process exited|before the previous session ended|__orphan_summary__/i;
const TASK_ID_IN_RESULT = /(?:background with ID|agentId|task[_ -]?id)\s*[:=]\s*([A-Za-z0-9_-]+)/i;

function partText(part) {
  const c = part && part.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(x => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  return '';
}
function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => (p && p.type === 'text' ? String(p.text || '') : '')).join('\n');
}
const timeOf = e => { const t = Date.parse(e && e.timestamp); return Number.isFinite(t) ? t : 0; };

// 返回 { pending, lastAt, pendingAt }：pending 为还没收到完成通知的后台命令数，pendingAt 为其中最近一条的启动时刻
// （6 小时上限按它算：完成通知万一没对上，之后照常聊天也不会让它一直续命）。
function countPendingBackground(entries) {
  const launched = new Map();          // 等结果的 tool_use id -> 启动时刻
  const pending = new Map();           // tool_use id -> { taskId（可能为空）, at }
  let lastAt = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    lastAt = Math.max(lastAt, timeOf(entry));
    const msg = entry && entry.message;
    const content = msg && msg.content;
    if (entry && entry.type === 'assistant' && Array.isArray(content)) {
      for (const p of content) if (p && p.type === 'tool_use' && p.id && p.input && p.input.run_in_background === true) launched.set(p.id, timeOf(entry));
      continue;
    }
    if (!entry || entry.type !== 'user') continue;
    if (Array.isArray(content) && content.some(p => p && p.type === 'tool_result')) {
      for (const p of content) {
        if (!p || p.type !== 'tool_result' || !launched.has(p.tool_use_id)) continue;
        const at = launched.get(p.tool_use_id) || timeOf(entry);
        launched.delete(p.tool_use_id);
        if (p.is_error) continue;
        const m = TASK_ID_IN_RESULT.exec(partText(p));
        pending.set(p.tool_use_id, { taskId: m ? m[1] : '', at });
      }
      continue;
    }
    const text = userText(content);
    const notice = (entry.origin && entry.origin.kind === 'task-notification') || text.trimStart().startsWith('<task-notification>');
    if (!notice) continue;
    if (ORPHAN_RE.test(text)) { pending.clear(); continue; }
    if (!DONE_STATUS.test(text)) continue;
    const toolId = (/<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/.exec(text) || [])[1];
    const taskId = (/<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(text) || [])[1];
    if (toolId && pending.has(toolId)) { pending.delete(toolId); continue; }
    if (taskId) for (const [k, v] of pending) if (v.taskId && v.taskId === taskId) { pending.delete(k); break; }
  }
  let pendingAt = 0;
  for (const v of pending.values()) pendingAt = Math.max(pendingAt, v.at || lastAt);
  return { pending: pending.size, lastAt, pendingAt };
}

function parseLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || line[0] !== '{') continue;
    try { out.push(JSON.parse(line)); } catch { /* 尾部截断的半行 */ }
  }
  return out;
}

const cache = new Map(); // file -> { size, mtimeMs, result }
function readPendingBackground(file, { fsModule = fs, bytes = TAIL_BYTES } = {}) {
  if (!file) return { pending: 0, lastAt: 0, pendingAt: 0 };
  let st;
  try { st = fsModule.statSync(file); } catch { cache.delete(file); return { pending: 0, lastAt: 0, pendingAt: 0 }; }
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.result;
  let text = '';
  const fd = fsModule.openSync(file, 'r');
  try {
    const start = Math.max(0, st.size - bytes), buf = Buffer.alloc(st.size - start);
    fsModule.readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } finally { fsModule.closeSync(fd); }
  const result = countPendingBackground(parseLines(text));
  cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, result });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return result;
}

module.exports = { countPendingBackground, readPendingBackground, parseLines };
