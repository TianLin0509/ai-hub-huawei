'use strict';
// 自动休眠前看一眼：负责人或成员在后台跑编译、测试、合入时回合已经结束，被闲置或内存紧张的自动休眠收走，后台命令跑到一半被杀。
//
// 判定只读原生记录尾部（Claude 与 CodeAgent 格式相同）：
//   启动：assistant 的 tool_use 带 input.run_in_background === true，且对应 tool_result 不是报错；没带这个参数的看结果文字：
//         子 Agent 默认就在后台跑（Async agent launched），前台命令超时会被转到后台（moved to the background）；
//   完成：<task-notification> 里带终态 <status>，按 <tool-use-id> 或 <task-id> 对上启动的那一条。成员空闲时来的通知是一条 user 记录，
//         干活途中来的是 attachment（queued_command）；成员自己停掉的（TaskStop）、自己取到终态的（TaskOutput）也算；
//   「上个进程已退出」的补写通知说明旧进程的后台命令都没了，全部清掉。
// 认不出启动或完成的记录格式时自然得 0（不误拦休眠）。
const fs = require('node:fs');

const TAIL_BYTES = 512 * 1024;
const DONE_STATUS = /<status>\s*(completed|failed|killed|stopped|error|cancelled|canceled)\s*<\/status>/i;
const ORPHAN_RE = /previous .{0,40}process exited|before the previous session ended|__orphan_summary__/i;
const TASK_ID_IN_RESULT = /(?:background with ID|background \(ID|agentId|task[_ -]?id)\s*[:=]\s*([A-Za-z0-9_-]+)/i;
// 没带后台参数、结果却说已在后台：只认这两类工具自己的固定句子（转后台那句写在输出末尾），别的输出里碰巧提到不算。
// 返回 null = 没在后台；否则 { id }（编号可能为空）。
const MOVED = /(?:^|\n)Command (?:did not complete within [^\n]{0,40}moved to the background \(ID: ([\w-]+)\)|was moved to the background \(ID: ([\w-]+)\) after running for)/;
function wentBackground(task, text) {
  // 已结束的子 Agent 收到消息会被重新叫起，做完再来一次通知
  if (task.name === 'SendMessage') { const id = (/"resumedAgentId"\s*:\s*"([\w-]+)"/.exec(text) || [])[1]; return id ? { id } : null; }
  if (task.type === 'local_agent') return /^\s*Async agent launched/i.test(text) ? { id: (TASK_ID_IN_RESULT.exec(text) || [])[1] || '' } : null;
  const m = /^(?:Bash|PowerShell)$/.test(task.name) && MOVED.exec(text.slice(-1200));
  return m ? { id: m[1] || m[2] } : null;
}
const STOP_TOOLS = /^(?:TaskStop|KillShell|KillBash)$/, READ_TOOLS = /^(?:TaskOutput|BashOutput|AgentOutputTool)$/;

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
  const asked = new Map();             // 停止 / 取结果的 tool_use id -> { target, stop }
  const finish = id => { if (id) for (const [k, v] of pending) if (k === id || (v.taskId && v.taskId === id)) { pending.delete(k); return; } };
  let lastAt = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    lastAt = Math.max(lastAt, timeOf(entry));
    const msg = entry && entry.message;
    const content = msg && msg.content;
    if (entry && entry.type === 'assistant' && Array.isArray(content)) {
      for (const p of content) if (p && p.type === 'tool_use' && p.id && p.input) {
        const stop = STOP_TOOLS.test(p.name || '');
        if (stop || READ_TOOLS.test(p.name || '')) asked.set(p.id, { target: String(p.input.task_id || p.input.shell_id || p.input.bash_id || ''), stop });
        else launched.set(p.id, { name: String(p.name || ''), flagged: p.input.run_in_background === true, at: timeOf(entry), type: /^(?:Task|Agent|SendMessage)$/i.test(p.name || '') ? 'local_agent' : 'local_bash', description: String(p.input.description || ''), command: String(p.input.command || '') });
      }
      continue;
    }
    const queued = entry && entry.type === 'attachment' && entry.attachment && entry.attachment.type === 'queued_command'
      ? (typeof entry.attachment.prompt === 'string' ? entry.attachment.prompt : userText(entry.attachment.prompt)) : '';
    if (!entry || (entry.type !== 'user' && !queued.trimStart().startsWith('<task-notification>'))) continue;
    if (Array.isArray(content) && content.some(p => p && p.type === 'tool_result')) {
      for (const p of content) {
        if (!p || p.type !== 'tool_result') continue;
        const ask = asked.get(p.tool_use_id);
        if (ask) { asked.delete(p.tool_use_id); if (!p.is_error && (ask.stop || DONE_STATUS.test((/<status>[^<]*<\/status>/i.exec(partText(p)) || [''])[0]))) finish(ask.target); continue; }
        if (!launched.has(p.tool_use_id)) continue;
        const task = launched.get(p.tool_use_id), at = task.at || timeOf(entry);
        launched.delete(p.tool_use_id);
        const said = partText(p);
        const began = task.flagged ? (p.is_error ? null : { id: (TASK_ID_IN_RESULT.exec(said) || [])[1] || '' }) : wentBackground(task, said);
        if (began && task.name === 'SendMessage') finish(began.id); // 同一个子 Agent 只算一件
        if (began) pending.set(p.tool_use_id, { taskId: began.id, at, task });
      }
      continue;
    }
    const text = queued || userText(content);
    const notice = (entry.origin && entry.origin.kind === 'task-notification') || text.trimStart().startsWith('<task-notification>');
    if (!notice) continue;
    if (ORPHAN_RE.test(text.replace(/<result>[\s\S]*?(?:<\/result>|$)/g, ''))) { // 结果正文里引用这句话不算
      pending.clear(); continue;
    }
    for (const one of text.split(/(?=<task-notification>)/)) { // 几件一起回来时会并在一条里
      if (!DONE_STATUS.test(one)) continue;
      const toolId = (/<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/.exec(one) || [])[1];
      const taskId = (/<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(one) || [])[1];
      finish(toolId && pending.has(toolId) ? toolId : taskId);
    }
  }
  let pendingAt = 0;
  for (const v of pending.values()) pendingAt = Math.max(pendingAt, v.at || lastAt);
  return { pending: pending.size, lastAt, pendingAt, tasks: [...pending].map(([id, v]) => ({ id, type: v.task.type, description: v.task.description, command: v.task.command, startedAt: v.at })) };
}

function parseLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || line[0] !== '{') continue;
    try { out.push(JSON.parse(line)); } catch { /* 尾部截断的半行 */ }
  }
  return out;
}

const cache = new Map(); // 文件＋读取量 -> { size, mtimeMs, result }：两处读的长短不同，不能互相用
function readPendingBackground(file, { fsModule = fs, bytes = TAIL_BYTES } = {}) {
  if (!file) return { pending: 0, lastAt: 0, pendingAt: 0 };
  const key = `${bytes}|${file}`;
  let st;
  try { st = fsModule.statSync(file); } catch { cache.delete(key); return { pending: 0, lastAt: 0, pendingAt: 0 }; }
  const hit = cache.get(key);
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
  cache.set(key, { size: st.size, mtimeMs: st.mtimeMs, result });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return result;
}

module.exports = { countPendingBackground, readPendingBackground, parseLines };
