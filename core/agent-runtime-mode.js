'use strict';

// Claude / Codex 用哪条后端跑，只在这里决定。
//
// 2026-09-25 用户拍板回到「CLI 为核心 + 卡片视图」：默认 pty，即 PowerShell 里跑真实
// TUI，状态靠 CLI hook，卡片读 CLI 自己落盘的 transcript / rollout。
// native（Claude stream-json / Codex App Server）保留为回退开关，UI 不暴露：
//   CLAUDE_HUB_AGENT_RUNTIME=native，或 config.json 的 runtime.agent = "native"。
// 非法值一律按 pty 处理并告警，不静默切到另一套路径以外的第三种状态。

const PTY = 'pty';
const NATIVE = 'native';
const AGENT_KINDS = new Set(['claude', 'claude-resume', 'codex', 'codex-resume']);

let warnedValue = null;
function agentRuntimeMode(config) {
  let raw;
  try { raw = (config || require('./hub-config').getConfig()).agentRuntime; } catch { raw = process.env.CLAUDE_HUB_AGENT_RUNTIME; }
  const value = String(raw == null || raw === '' ? PTY : raw).trim().toLowerCase();
  if (value === PTY || value === NATIVE) return value;
  if (warnedValue !== value) {
    warnedValue = value;
    console.warn(`[agent-runtime] 未知的 runtime.agent=${value}，按 pty 处理`);
  }
  return PTY;
}

// DeepSeek 旧 Claude 兼容会话、ACP profile 等不受这个开关影响。
function usesNativeAgentRuntime(kind, config) {
  return AGENT_KINDS.has(kind) && agentRuntimeMode(config) === NATIVE;
}

function usesPtyAgentRuntime(kind, config) {
  return AGENT_KINDS.has(kind) && agentRuntimeMode(config) === PTY;
}

// 这一条已经按 PTY 启动的 Claude / Codex 会话（看会话自己的标记，不看当前开关）。
function isPtyAgentSession(session) {
  return !!session && session.agentRuntime === PTY && !session.runtimeBackend;
}

// ── 结构化后端统一判断（2026-11-29）───────────────────────────
// 结构化后端：Claude stream-json、Codex app-server、ACP（千问 / 智谱 / DeepSeek 等 provider）、Antigravity agy acp。
// Antigravity 用独立的 'agy-acp'，不走千问 / 智谱的 acp 专用分支（思考档表、图片校验、/quota）。
// 凡是「是不是结构化会话」「是不是 ACP 一族」的判断都经这里，不在各处写死后端名。
const CLAUDE_STREAM = 'claude-stream-json';
const CODEX_APP_SERVER = 'codex-app-server';
const ACP = 'acp';
const AGY_ACP = 'agy-acp';
const STRUCTURED_BACKENDS = new Set([CLAUDE_STREAM, CODEX_APP_SERVER, ACP, AGY_ACP]);
const backendOf = x => (typeof x === 'string' ? x : x?.runtimeBackend ?? x?.info?.runtimeBackend ?? null);
/** 会话（或后端名）的结构化后端；不是结构化返回 null。 */
function structuredBackendOf(x) { const b = backendOf(x); return STRUCTURED_BACKENDS.has(b) ? b : null; }
/** 三家 + provider 的结构化后端（含 Claude stream-json）。 */
function isStructuredBackend(x) { return !!structuredBackendOf(x); }
/** 事件流型结构化后端（Codex app-server 与 ACP 一族）：共用 nativeRuntime 快照、reconnect、idle 等接口。 */
function isEventStreamBackend(x) { const b = backendOf(x); return b === CODEX_APP_SERVER || b === ACP || b === AGY_ACP; }
/** ACP 一族（千问 / 智谱 / DeepSeek provider 与 Antigravity agy acp）。 */
function isAcpFamily(x) { const b = backendOf(x); return b === ACP || b === AGY_ACP; }
/** 只属于千问 / 智谱 / DeepSeek provider 的 ACP 分支（思考档表、图片校验、/quota、Token Plan）。 */
function isQwenLikeAcp(x) { return backendOf(x) === ACP; }
function isAgyAcp(x) { return backendOf(x) === AGY_ACP; }

// 交接到一半时后端字段暂时为空也算），三者共用同一份草稿。
function draftPersistable(session) {
  if (!session) return false;
  return [CLAUDE_STREAM, CODEX_APP_SERVER, ACP].includes(session.runtimeBackend) || isPtyAgentSession(session)
    || session.channelPrimary === 'structured';
}

// 主进程草稿库收不收这条会话的草稿：只拒纯终端（没有输入框）。会话不在主进程里（休眠、还没唤醒、Hub 刚重启）照收——
// 草稿按 Hub 会话 id 存在本机，与会话活不活无关。必须是 draftPersistable 的超集，否则渲染端会把草稿交来、主进程却拒收。
function draftStoreAccepts(session) {
  return session?.kind !== 'powershell';
}

module.exports = { draftStoreAccepts, PTY, NATIVE, AGENT_KINDS, agentRuntimeMode, usesNativeAgentRuntime, usesPtyAgentRuntime, isPtyAgentSession,
  STRUCTURED_BACKENDS, CLAUDE_STREAM, CODEX_APP_SERVER, ACP, AGY_ACP,
  structuredBackendOf, isStructuredBackend, isEventStreamBackend, isAcpFamily, isQwenLikeAcp, isAgyAcp, draftPersistable };
