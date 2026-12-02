'use strict';
// 结构化会话「工具正在跑」的统一判断（2026-11-30）。
//   Claude（stream-json）：assistant 消息里的 tool_use 开、user 消息里的 tool_result 关，回合结束全部清掉；
//   Codex（app-server）：items 里非对话类、还没 hubCompletedAt 的条目；
//   Antigravity（ACP）：items 里 type='acpTool' 且 status='inProgress' 的条目。
// 只读，不改会话；session-manager 不 require 本文件，由 session-channel-host 一行接线。

const CODEX_NON_TOOL = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction']);
const trackers = new WeakMap(); // manager -> Map(sessionId -> Map(toolUseId -> {name, startedAt}))

function claudeTracker(manager) {
  let map = trackers.get(manager);
  if (map) return map;
  map = new Map();
  trackers.set(manager, map);
  if (typeof manager?.on !== 'function') return map;
  manager.on('native-agent-item', event => {
    if (event?.source !== 'claude-stream-json') return;
    pruneClosed(manager, map);
    const message = event.message;
    // 子 Agent 内部的工具不算主回合的工具（外层的 Task/Agent 调用本身会一直开着）。
    if (!message || message.parent_tool_use_id) return;
    const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
    let open = map.get(event.sessionId);
    const before = open ? open.size : 0;
    for (const block of blocks) {
      if (message.type === 'assistant' && block?.type === 'tool_use' && block.id) {
        if (!open) { open = new Map(); map.set(event.sessionId, open); }
        if (!open.has(block.id)) open.set(block.id, { name: String(block.name || '工具'), startedAt: Date.now(), input: block.input || null });
      } else if (message.type === 'user' && block?.type === 'tool_result' && block.tool_use_id) open?.delete(block.tool_use_id);
    }
    if ((open ? open.size : 0) !== before) refresh(manager, event.sessionId);
  });
  manager.on('native-agent-lifecycle', event => {
    if (event?.type === 'agent-turn-complete' || event?.type === 'agent-turn-started') map.delete(event.sessionId);
    pruneClosed(manager, map);
  });
  return map;
}

// 会话关闭后不会再有它的回合结束事件：按 manager.sessions 清掉已不存在的会话，免得长时间运行时 Map 只增不减。
function pruneClosed(manager, map) {
  if (!map.size || !(manager?.sessions instanceof Map)) return;
  for (const sessionId of map.keys()) if (!manager.sessions.has(sessionId)) map.delete(sessionId);
}

// 工具开始/结束时让状态行立即更新（运行状态平时按输出限频推送）。
function refresh(manager, sessionId) {
  try {
    const controller = typeof manager?.getChannelController === 'function' ? manager.getChannelController() : manager?._channelController;
    controller?.refresh?.(sessionId);
  } catch {}
}

// 侧栏雷达（2026-11-30）：工具在干什么的一句短话（命令 / 文件名 / 搜索词），≤60 字，只读展示用，不参与任何判断。
// 命令里常带凭据（curl -H "Authorization: Bearer …"、--token xxx、API_KEY=…、sk-…），显示前一律打码。
function redactSecrets(text) {
  return String(text)
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, '$1 ***')
    .replace(/\b(sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{6,}/g, '$1-***')
    .replace(/((?:api[_-]?key|access[_-]?key|secret|token|password|passwd|pwd|auth)[A-Za-z0-9_]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&"']+)/gi, '$1***')
    .replace(/(--?(?:api[_-]?key|token|password|secret|auth)[A-Za-z0-9_-]*[ =])("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1***');
}
function shortText(value, max = 60) {
  const flat = redactSecrets(String(value == null ? '' : value).replace(/\s+/g, ' ').trim());
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}
function baseName(value) {
  return String(value || '').split(/[\\/]/).filter(Boolean).pop() || '';
}
function toolDetail(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (input.command != null) return shortText(Array.isArray(input.command) ? input.command.join(' ') : input.command);
  const file = input.file_path || input.notebook_path || input.path;
  if (file && typeof file === 'string') return shortText(baseName(file));
  if (input.pattern) return shortText(input.pattern);
  if (input.description) return shortText(input.description);
  if (input.url) return shortText(input.url);
  if (input.query) return shortText(input.query);
  return '';
}
function itemDetail(item) {
  if (!item) return '';
  if (item.type === 'commandExecution') return shortText(Array.isArray(item.command) ? item.command.join(' ') : item.command);
  if (item.type === 'fileChange' && Array.isArray(item.changes) && item.changes.length) return shortText(baseName(item.changes[0]?.path));
  return '';
}

function toolLabel(item) {
  if (!item) return '工具';
  if (item.type === 'commandExecution') return 'Shell';
  if (item.type === 'mcpToolCall') return [item.server, item.tool].filter(Boolean).join('.') || 'MCP';
  if (item.type === 'acpTool') return String(item.title || item.kind || '工具');
  return String(item.name || item.type || '工具');
}

// 返回正在跑的工具列表 [{name, startedAt}]，按开始时间先后；不是结构化会话或拿不到驱动时返回 []。
function activeTools(manager, sessionId) {
  const entry = manager?.sessions?.get?.(sessionId);
  const backend = entry?.info?.runtimeBackend;
  if (!entry || !backend) return [];
  if (backend === 'claude-stream-json') {
    const open = claudeTracker(manager).get(sessionId);
    const state = entry.info?.nativeRuntime?.state;
    // 回合已经不在跑（漏了结束事件、引擎被打断）：工具不可能还开着。
    if (!open || !open.size || !['running', 'waiting', 'submitting'].includes(state)) return [];
    return [...open.values()].map(t => ({ name: t.name, startedAt: t.startedAt, detail: toolDetail(t.name, t.input) })).sort((a, b) => a.startedAt - b.startedAt);
  }
  // 被打断、断线的回合可能留下没有结束标记的条目：回合不在跑时一律不算。
  if (!['running', 'waiting', 'submitting', 'starting'].includes(entry.info?.nativeRuntime?.state)) return [];
  const items = entry.pty?.items;
  if (!(items instanceof Map)) return [];
  const out = [];
  for (const item of items.values()) {
    if (!item || item.hubCompletedAt) continue;
    if (backend === 'codex-app-server' ? !CODEX_NON_TOOL.has(item.type) && item.status !== 'completed' && item.status !== 'failed'
      : item.type === 'acpTool' && item.status === 'inProgress') {
      out.push({ name: toolLabel(item), startedAt: Number(item.hubRunningAt || item.hubStartedAt) || 0, detail: itemDetail(item) });
    }
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

function isToolRunning(manager, sessionId) {
  return activeTools(manager, sessionId).length > 0;
}

// 提前挂上 Claude 事件监听（建会话时调一次，免得第一个工具开始时还没订阅）。
function attach(manager) { claudeTracker(manager); }

module.exports = { activeTools, isToolRunning, attach, toolLabel, toolDetail, redactSecrets };
