'use strict';
// 终端（PTY）会话「等你确认」的主进程记账（2026-12-05 桌宠专项）。
// 原生会话在主进程有结构化的等待请求；终端会话的等待只在钩子事件里出现，过去只交给界面进程判断，
// 桌宠（主进程）看不到。这里只认回合内真正阻塞的信号：权限审批（PermissionRequest），
// 以及提问类工具开始（AskUserQuestion / ExitPlanMode / request_user_input）。
// 不用「答完后最后一句以问号结尾」这类推测：那只是在等下一句话，不是卡住。
//
// 钩子到达顺序不可靠（AG 复审）：PreToolUse 是异步钩子，可能晚于同一次调用的 PermissionRequest 到；
// 所以同名工具的第一次「开始」当作这次审批自己的那条，不清记录；之后再有工具开始、跑完、失败才算放行。
// 子代理（agentId）的事件只清子代理自己记的审批；主会话的新一轮、结束、出错清全部。

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'request_user_input']);
const TURN_END_EVENTS = new Set(['prompt', 'stop', 'stop-failure', 'session-end', 'session-start', 'pre-compact']);
const MOVED_EVENTS = new Set(['tool-complete', 'tool-failed']);
const RECENT_START_MS = 5000;

function parseInput(input) {
  if (typeof input !== 'string') return input && typeof input === 'object' ? input : null;
  try { return JSON.parse(input); } catch { return { command: input }; }
}
function clip(text, n = 80) { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, n); }

// 提问类工具要问的话：AskUserQuestion 取第一个问题，ExitPlanMode 是「确认计划」。
function questionText(toolName, toolInput) {
  if (!QUESTION_TOOLS.has(String(toolName || ''))) return '';
  const input = parseInput(toolInput);
  if (toolName === 'ExitPlanMode') return '确认计划后继续';
  const q = Array.isArray(input && input.questions) ? input.questions[0] : null;
  return clip((q && (q.question || q.header)) || (input && (input.question || input.prompt)) || '请在终端回答问题');
}
// 权限审批要批的事：工具名加命令、文件或地址。
function permissionText(toolName, toolInput) {
  const q = questionText(toolName, toolInput);
  if (q) return q;
  const input = parseInput(toolInput);
  const target = input && (input.command || input.cmd || input.file_path || input.path || input.url || input.pattern);
  const detail = clip(Array.isArray(target) ? target.join(' ') : target, 60);
  return clip(toolName ? `要不要允许 ${toolName}${detail ? '：' + detail : ''}` : '等待权限确认');
}

function createPtyWaitTracker({ max = 200, now = () => Date.now() } = {}) {
  const map = new Map();        // Hub 会话 id → { at, text, tool, agent, started }
  const lastStart = new Map();  // `${会话 id}|${agentId}` → { tool, input, at }（权限审批的载荷不带工具参数，从这里补）
  const key = (id, agent) => id + '|' + agent;
  function note(sessionId, event, { at = now(), toolName = '', toolInput = null, agentId = '' } = {}) {
    const id = String(sessionId || '');
    if (!id) return;
    const agent = String(agentId || '');
    const tool = String(toolName || '');
    const t = Number(at) || now();
    const rec = map.get(id);
    if (event === 'permission-request') {
      const prev = lastStart.get(key(id, agent));
      const recent = prev && prev.tool === tool && t - prev.at < RECENT_START_MS;
      map.set(id, { at: t, text: permissionText(tool, toolInput ?? (recent ? prev.input : null)), tool, agent, started: !!recent });
    } else if (event === 'tool-start') {
      lastStart.set(key(id, agent), { tool, input: toolInput, at: t });
      const q = questionText(tool, toolInput);
      if (q) { map.set(id, { at: t, text: q, tool, agent, started: true }); }
      else if (rec && rec.agent === agent) {
        // 同名工具第一次开始：是这次审批自己的那条（晚到），补上参数，不清；其余说明已经放行、接着跑了。
        if (!rec.started && rec.tool === tool) map.set(id, { ...rec, started: true, text: permissionText(tool, toolInput) });
        else map.delete(id);
      }
    } else if (MOVED_EVENTS.has(event)) {
      if (rec && rec.agent === agent) map.delete(id);
    } else if (TURN_END_EVENTS.has(event)) {
      if (!agent || (rec && rec.agent === agent)) map.delete(id);
    }
    while (map.size > max) map.delete(map.keys().next().value);
    while (lastStart.size > max) lastStart.delete(lastStart.keys().next().value);
  }
  return { note, get: id => map.get(String(id || '')) || null, clear: id => map.delete(String(id || '')), size: () => map.size };
}

module.exports = { createPtyWaitTracker, questionText, permissionText, QUESTION_TOOLS };
