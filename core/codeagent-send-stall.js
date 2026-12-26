'use strict';
// CodeAgent 收消息时卡住（#171，2026-12-10）：卡片模式（serve）的后台服务没接下这条消息（prompt_async 请求超时，
// core/codeagent-serve-client.js）。绿区全新用户（装了 CodeAgent 没登录、领了免费模型）5 次里 5 次：
// 服务起来了，收第一句时卡住。以前的提示叫人「到终端看一眼」（卡片模式没有终端可看），只给「确认没收到，重发」，重发还会撞上同一个卡住的服务。
// 这里给重发条一段说明和出路：重新发送；以及「改用 Claude Code 继续」——打开现成的新建会话窗口（预选 Claude Code、沿用工作目录），
// 建好后把原文放进新会话的输入框，由用户自己点发送（负责人 #183 拍板：不在后台自动建会话、自动发送，权限和接入方式全走新建窗口原流程）。
const { NO_REPLY } = require('./session-warning');
const TIMEOUT = /请求超时|timed?\s*out|ETIMEDOUT|没有确认开始处理/i;
const TEXT = 'CodeAgent 还没确认收到消息，请先查看会话记录，再检查是否已登录或公司网络是否正常';
const ALT = '改用 Claude Code 继续';

const isServe = session => session?.codeagentRunMode === 'serve' || session?.acpProfileId === 'codeagent-serve';

/**
 * session：会话信息；reason：发送失败原因。
 * deps.guardReason(session, { isMember }) 非空 = 受守卫（组队、群聊、PPT、只读、远程旁观等），deps.kindAllowed('claude') 为假 = 本版本没有 Claude Code。
 * -> null（不是这种情况）| { text, primary, alt? }，alt 只在可以安全换到 Claude Code 时给。
 */
function stallHelp(session, reason, { isMember = null, guardReason = () => '', kindAllowed = () => true } = {}) {
  const kind = String(session?.kind || '').replace(/-resume$/, '');
  if (kind !== 'codeagent' || !isServe(session)) return null;
  const message = String(reason || '');
  if (!message.includes(NO_REPLY) && !TIMEOUT.test(message)) return null;
  let guarded = true;
  try { guarded = !!guardReason(session, { isMember }); } catch { guarded = true; }
  let allowed = false;
  try { allowed = !!kindAllowed('claude'); } catch { allowed = false; }
  const switchable = allowed && !guarded && !session.codeagentRemote && !session.codeagentMemberCard && !session.codeagentLiteFeature;
  return { text: TEXT, primary: '重新发送', ...(switchable ? { alt: ALT } : {}) };
}

// 新建会话窗口要带的参数：预选 Claude Code、沿用工作目录、建好后放进输入框的原文。
function handoffModalOptions(session, text) {
  const cwd = typeof session?.cwd === 'string' ? session.cwd : '';
  return { kind: 'claude', handoffDraft: String(text || ''),
    ...(cwd ? { workspace: { path: cwd, label: session.workspaceLabel || session.title || '' } } : {}) };
}

// 防连点：间隔 ms 内只放行第一次。
function clickGate(ms = 1500, now = () => Date.now()) {
  let last = -Infinity;
  return () => { const t = now(); if (t - last < ms) return false; last = t; return true; };
}

module.exports = { stallHelp, handoffModalOptions, clickGate, STALL_TEXT: TEXT, STALL_ALT: ALT };
