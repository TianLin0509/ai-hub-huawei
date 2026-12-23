'use strict';
// 从 Claude 原生会话记录（transcript jsonl）读出「停在哪一步」（自动续跑 P1 巡逻器）。
// 实时巡逻读记录末尾一段；离线回放读整份记录、截到「用户打继续那一刻之前」。两边共用这一个纯函数，回放量出来的准确率就是线上的准确率。
//
// 输出（summarize）：
//   lastKind   最后一条有意义记录的类型：
//              turn-end 回合正常结束 / api-error 报错后停 / partial-reply 回复写到一半没有回合结束 / tool-pending 工具调用没返回 /
//              tool-result-unanswered 工具结果回来了没下文 / notification-unanswered 后台通知来了没回应 /
//              message-unanswered 消息送达没开工 / compact 压缩后没接上 / local-command 用户刚调过设置（/model 等）/
//              interrupted 用户按 Esc 打断 / none 读不到
//   lastAt     那条记录的时间（毫秒）；errorText / errorClass（quota 额度 / auth 登录 / network 网络或服务端）
//   lastAssistantText  最近一条助手文字（判「在等拍板」「说了等结果」用）
//   turnEndSignal  回合结束的证据：marker 记录里有结束标记（turn_duration / stop_hook_summary）/ reply 只有回复自带的 end_turn / null
//   cutOff     回复异常收尾（max_tokens 截断 / refusal 拒答 / 上下文满），确实没写完
//   bgPending  还挂着的后台任务数（run_in_background 启动、没等到完成通知的）；orphanExit 通知里写着「上个 Claude 进程退出了」
const SKIP_TYPES = new Set(['file-history-snapshot', 'cost-state', 'tools-used', 'last-prompt', 'ai-title', 'mode', 'permission-mode',
  'session-owner', 'atis-latch', 'queue-operation', 'attachment', 'summary', 'custom-title', 'tag']);
const SKIP_SYSTEM = new Set(['away_summary', 'local_command', 'bridge_status']);
// 正常回复：带正文、没异常收尾（结束标记跟在它后面才算回合结束）。
const isNormalReply = k => k.kind === 'reply-end' || (k.kind === 'partial-reply' && !k.cutOff);
// 回复带的结束原因：end_turn / stop_sequence 表示模型自己说完了这一轮（max_tokens 是写到上限被截断，仍算半截）。
const REPLY_END = new Set(['end_turn', 'stop_sequence']);
// 异常收尾：写到长度上限被截断 / 模型拒答 / 上下文窗口满——回合虽然「结束」了，事情没做完，照样算半截（随后的 Stop 回执也不能把它洗成已交卷）。
const ABNORMAL_STOP = new Set(['max_tokens', 'refusal', 'model_context_window_exceeded', 'pause_turn']);
// Hub 续跑消息送到时，模型偶尔只回这一句就收尾：等于续跑没接上，按「消息送达没开工」判（回放 214 次「继续」里 7 次）。
const NO_RESPONSE_RE = /^No response requested\.?$/i;
const ERR_RE = /^API Error|hit your (?:session |5-hour |weekly )?limit|You've hit your|reached your .{0,20}limit|limit · resets|OAuth token|Please run \/login/i;
const { classifyFailure } = require('./decide');
const AUTH_RE = /\b401\b|\b403\b|\/login|OAuth|Verification|authenticat|token (?:revoked|expired)|account .{0,20}(?:disabled|suspended)/i;
const DONE_STATUS = /<status>\s*(completed|failed|killed|stopped|error|cancelled|canceled)\s*<\/status>/i;
const ORPHAN_RE = /previous Claude Code process exited/i;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => part && part.type === 'text' ? String(part.text || '') : '').filter(Boolean).join('\n');
}
// 「[Request interrupted by user…]」及不带 by user 的「[Request interrupted for tool use]」。
const INTERRUPT_RE = /^\[Request interrupted(?: by user)?\b/;
function isUserStopResult(part) {
  if (!part || part.type !== 'tool_result') return false;
  const t = toolResultText(part).trim();
  if (INTERRUPT_RE.test(t)) return true;
  return part.is_error === true && /doesn't want to proceed with this tool use|tool use was rejected|user rejected permission/i.test(t);
}
function toolResultText(part) {
  const c = part && part.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(x => (x && x.type === 'text' ? x.text : '')).join('\n');
  return '';
}
const timeOf = entry => { const t = Date.parse(entry && entry.timestamp); return Number.isFinite(t) ? t : null; };

function parseLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || line[0] !== '{' || line.startsWith('{"type":"api-request')) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

function classifyError(text) {
  const s = String(text || '');
  const cls = classifyFailure(s);
  if (AUTH_RE.test(s) || cls === 'login') return 'auth';
  if (cls === 'rate' || cls === 'quota') return cls;
  if (cls !== 'fatal' && /limit|resets|usage-credits|额度/i.test(s)) return 'quota';
  return 'network';
}

// 判一条记录是不是「有意义」的，以及是什么。返回 null 表示跳过。
function kindOf(entry) {
  if (!entry || SKIP_TYPES.has(entry.type) || String(entry.type || '').startsWith('api-request')) return null;
  const msg = entry.message && typeof entry.message === 'object' ? entry.message : null;
  if (entry.type === 'system') {
    const sub = entry.subtype;
    if (SKIP_SYSTEM.has(sub)) return null;
    // 回合结束标记：旧版命令行写 turn_duration；新版（2.1.x 起）多数回合只写 stop_hook_summary（Stop 回执），
    // 以前把它当噪声跳过，答完的回合就停在「回复写到一半」，侧栏误报疑似停住（内源 #163、#52）。
    if (sub === 'turn_duration' || sub === 'stop_hook_summary') return { kind: 'turn-end-marker' };
    if (sub === 'compact_boundary') return { kind: 'compact' };
    if (sub === 'api_error') return { kind: 'api-error', text: String(entry.content || JSON.stringify(entry.error || '')) };
    if (sub === 'informational' && /limit/i.test(String(entry.content || ''))) return { kind: 'api-error', text: String(entry.content || '') };
    return null;
  }
  if (entry.type === 'assistant') {
    const content = msg && msg.content;
    const text = textOf(content);
    if (entry.isApiErrorMessage || ERR_RE.test(text.trim())) return { kind: 'api-error', text };
    const parts = Array.isArray(content) ? content : [];
    if (parts.some(p => p && p.type === 'tool_use')) return { kind: 'tool-pending', text };
    if (!text.trim()) return { kind: 'assistant-thinking' };
    if (REPLY_END.has(msg && msg.stop_reason)) return { kind: 'reply-end', text };
    return { kind: 'partial-reply', text, cutOff: ABNORMAL_STOP.has(msg && msg.stop_reason) };
  }
  if (entry.type === 'user') {
    // CodeAgent 后台终端按停止写的是 isMeta 中断行，照样算用户中断（复审 af00c0e4 P1-1）。
    if (entry.isMeta) return INTERRUPT_RE.test(textOf(msg && msg.content).trim()) ? { kind: 'interrupted', text: textOf(msg && msg.content).trim() } : null;
    const content = msg && msg.content;
    const parts = Array.isArray(content) ? content : [];
    if (parts.some(p => p && p.type === 'tool_result')) {
      const text = parts.map(toolResultText).join('\n').slice(0, 400);
      if (parts.some(isUserStopResult)) return { kind: 'interrupted', text };
      return { kind: 'tool-result-unanswered', text };
    }
    const text = textOf(content).trim();
    if (!text) return null;
    if (text.startsWith('<local-command-caveat>') || /^<local-command-stdout><\/local-command-stdout>$/.test(text)) return null;
    if (text.startsWith('<task-notification>')) return { kind: 'notification-unanswered', text: text.slice(0, 600) };
    if (/<command-name>\/compact|Compacted \(ctrl\+o/.test(text) || text.startsWith('This session is being continued from a previous conversation')) return { kind: 'compact', text: text.slice(0, 200) };
    if (text.startsWith('<command-name>') || text.startsWith('<local-command-stdout>')) return { kind: 'local-command', text: text.slice(0, 200) };
    if (INTERRUPT_RE.test(text)) return { kind: 'interrupted', text };
    if (text.startsWith('<system-reminder>')) return null;
    return { kind: 'message-unanswered', text: text.slice(0, 200), prompt: true };
  }
  return null;
}

// until：只看这个时刻之前的记录（离线回放用）；不传 = 全部。
function summarize(entries, { until = Infinity } = {}) {
  const state = { lastKind: 'none', lastAt: null, lastText: '', errorText: '', errorClass: null, lastAssistantText: '',
    lastAssistantAt: null, bgPending: 0, orphanExit: false, turnEnded: false, turnEndSignal: null, cutOff: false, lastPromptAt: null, preCompactKind: null };
  const launched = new Map(); // tool_use id → 等结果里的后台任务 id
  const pendingIds = new Set();
  // realLast：最后一条不是结束标记的有意义记录。结束标记（尤其新版每轮都写的 Stop 回执，常连写两条）只说明「这一轮收尾了」，
  // 不能把它前面的报错、截断、中断顶掉（审查 P0：api-error + 双标记曾被判成已交卷）。
  let last = null, realLast = null;
  for (const entry of entries) {
    const at = timeOf(entry);
    if (at != null && at >= until) break;
    // 后台任务：Bash / Agent 带 run_in_background 的启动；完成通知里带 task-id 和终态。
    const msg = entry && entry.message;
    if (entry && entry.type === 'assistant' && msg && Array.isArray(msg.content)) {
      for (const p of msg.content) if (p && p.type === 'tool_use' && p.input && p.input.run_in_background === true) launched.set(p.id, null);
    }
    if (entry && entry.type === 'user' && msg && Array.isArray(msg.content)) {
      for (const p of msg.content) {
        if (p && p.type === 'tool_result' && launched.has(p.tool_use_id)) {
          const m = /background with ID:\s*([A-Za-z0-9_-]+)/.exec(toolResultText(p));
          if (m) { launched.set(p.tool_use_id, m[1]); pendingIds.add(m[1]); }
        }
      }
    }
    const k = kindOf(entry);
    if (!k) continue;
    if (k.kind === 'notification-unanswered') {
      const id = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(k.text);
      if (id && DONE_STATUS.test(k.text)) pendingIds.delete(id[1]);
      if (ORPHAN_RE.test(k.text)) pendingIds.clear();
    }
    if (k.kind === 'assistant-thinking') continue;
    if (k.kind === 'partial-reply' || k.kind === 'reply-end' || k.kind === 'tool-pending' || k.kind === 'api-error') {
      if (k.text && k.kind !== 'api-error') { state.lastAssistantText = k.text; state.lastAssistantAt = at; }
    }
    if (k.prompt) state.lastPromptAt = at;
    // 压缩前停在哪一步（回合已结束 / 回合中途）：压缩本身不算停住，要看压缩前。
    // 结束标记看它前面的真实记录（同回合结束标记的判法）；压缩后跟着的结束标记不清掉压缩前的状态。
    if (k.kind === 'compact' && last && last.kind !== 'compact') {
      if (last.kind === 'turn-end-marker') state.preCompactKind = !realLast || isNormalReply(realLast) ? 'turn-end' : realLast.kind;
      else state.preCompactKind = last.kind === 'reply-end' ? 'turn-end' : last.kind;
    } else if (k.kind !== 'compact' && k.kind !== 'turn-end-marker') state.preCompactKind = null;
    // 缺时间戳的记录继承前一条的时间，免得 lastAt 变成 null 被当成「读不到记录」。
    last = { ...k, at: at != null ? at : (last ? last.at : null) };
    if (k.kind !== 'turn-end-marker') realLast = last;
  }
  state.bgPending = pendingIds.size;
  if (!last) return state;
  let kind = last.kind, text = last.text || '', lastAt = last.at, cutOff = !!last.cutOff;
  if (kind === 'turn-end-marker') {
    // 回合结束标记：看它前面最后一条真实记录。只有正常回复（带正文、没异常收尾）才算回合结束；工具没返回、工具结果没下文、消息没开工、通知没回应、压缩等都保留原判。
    const real = realLast;
    if (!real || isNormalReply(real)) { kind = 'turn-end'; state.turnEnded = true; }
    else { kind = real.kind; text = real.text || ''; lastAt = real.at; cutOff = !!real.cutOff; }
    state.turnEndSignal = 'marker';
  } else if (kind === 'reply-end') {
    // 回复自带「说完了」，但还没写结束标记（标记稍后才写，或这个命令行不写）：同样算回合结束，只是证据弱一档。
    kind = 'turn-end';
    state.turnEnded = true;
    state.turnEndSignal = 'reply';
  }
  if (kind === 'partial-reply') state.cutOff = cutOff;
  if (kind === 'turn-end' && realLast && NO_RESPONSE_RE.test(String(realLast.text || '').trim())) {
    kind = 'message-unanswered'; text = realLast.text; state.turnEnded = false;
  }
  state.lastKind = kind; state.lastAt = lastAt; state.lastText = String(text).slice(-400);
  if (kind === 'api-error') {
    // 只截短给界面的摘要。末尾可能才写着额度已用完，或真正的恢复时间。
    state.errorText = String(text).slice(0, 300);
    state.errorClass = classifyError(text);
    if (state.errorClass === 'rate') state.rate = require('./patrol-judge').faultFields(text, 'rate', lastAt);
  }
  if (kind === 'notification-unanswered') state.orphanExit = ORPHAN_RE.test(text);
  return state;
}

// 读记录末尾一段（默认 512 KB，丢掉被截断的首行）。按 size+mtime 缓存。
const tailCache = new Map();
function readTailEntries(file, { bytes = 512 * 1024, fsModule = require('node:fs') } = {}) {
  if (!file) return [];
  let st;
  try { st = fsModule.statSync(file); } catch { tailCache.delete(file); return []; }
  const hit = tailCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.entries;
  let text = '';
  const fd = fsModule.openSync(file, 'r');
  try {
    const start = Math.max(0, st.size - bytes), buf = Buffer.alloc(st.size - start);
    fsModule.readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } finally { fsModule.closeSync(fd); }
  const entries = parseLines(text);
  tailCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, entries });
  if (tailCache.size > 64) tailCache.delete(tailCache.keys().next().value); // 只缓存打开着的会话，几十个足够
  return entries;
}

module.exports = { parseLines, summarize, kindOf, classifyError, textOf, readTailEntries };
