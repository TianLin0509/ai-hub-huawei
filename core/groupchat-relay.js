'use strict';

// AI 群聊协作模式（并行快答 vs 按序接力）与运行中局部打断目标解析的纯逻辑。
// 默认模式恒为 'parallel'（并行快答），绝不拖慢默认多 AI 并行对比体验；

const REPLY_MODE_PARALLEL = 'parallel';
const REPLY_MODE_RELAY = 'relay';
const RELAY_PRIOR_REPLY_MAX_CHARS = 3000;
const RELAY_TOTAL_PRIOR_MAX_CHARS = 12000;

function normalizeReplyMode(mode) {
  return mode === REPLY_MODE_RELAY ? REPLY_MODE_RELAY : REPLY_MODE_PARALLEL;
}

function normalizeRelayOrder(order) {
  if (!Array.isArray(order)) return null;
  const out = [];
  const seen = new Set();
  for (const item of order) {
    const token = String(item || '').trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out.length ? out : null;
}

function matchesOrderToken(member, token) {
  if (!member || !token) return false;
  const raw = String(token).trim();
  if (!raw) return false;
  if (member.sid && String(member.sid) === raw) return true;
  if (member.memberId && String(member.memberId).toLowerCase() === raw.toLowerCase()) return true;
  return false;
}

/**
 * 解析「按序接力」时的成员发言顺序。
 * 优先级：
 *   1. 本条消息里用户显式 @ 多个成员时的出现顺序（explicitMentionOrder === true）
 *
 *   3. 本轮临时职责帽的分工先后顺序（dutyHatOrder）
 *   4. 成员在群聊中的默认槽位顺序
 */
function resolveRelayTargets({
  targetMembers = [],
  relayOrder = null,
  dutyHatOrder = null,
  explicitMentionOrder = false,
} = {}) {
  const list = Array.isArray(targetMembers) ? targetMembers.filter(Boolean) : [];
  if (list.length <= 1 || explicitMentionOrder) return list.slice();

  const preferredOrder = normalizeRelayOrder(relayOrder) || normalizeRelayOrder(dutyHatOrder);
  if (!preferredOrder || !preferredOrder.length) return list.slice();

  const ordered = [];
  const used = new Set();
  for (const token of preferredOrder) {
    for (const member of list) {
      if (used.has(member.sid)) continue;
      if (matchesOrderToken(member, token)) {
        ordered.push(member);
        used.add(member.sid);
      }
    }
  }
  for (const member of list) {
    if (!used.has(member.sid)) ordered.push(member);
  }
  return ordered;
}

/**
 * 为「按序接力」中的某一步构建简洁、清晰的接力提示块。
 * 后序成员能直接看到本轮前序成员的结论，避免凭记忆猜测或重复劳动。
 */
function buildRelayPromptSection({
  stepIndex = 0,
  totalSteps = 1,
  priorReplies = [],
  remainingMembers = [],
  maxReplyChars = RELAY_PRIOR_REPLY_MAX_CHARS,
  maxTotalChars = RELAY_TOTAL_PRIOR_MAX_CHARS,
} = {}) {
  const total = Math.max(1, Number(totalSteps) || 1);
  const pos = Math.min(total, Math.max(1, (Number(stepIndex) || 0) + 1));
  const nextNames = (remainingMembers || [])
    .map(m => (m && (m.displayName || m.label || m.memberId)) || '')
    .filter(Boolean);
  const lines = [`## 本轮按序接力（第 ${pos}/${total} 位发言）`];
  if (pos === 1) {
    lines.push(nextNames.length
      ? `你是本轮第 1 位发言成员，请先给出你的独立分析与结论；你完成后，后续成员（${nextNames.join(' → ')}）将依次基于你的回答继续接力。`
      : '你是本轮第 1 位发言成员，请给出你的独立分析与结论。');
    return lines.join('\n');
  }

  const validPriors = (priorReplies || []).filter(item => item && typeof item.text === 'string' && item.text.trim());
  if (validPriors.length > 0) {
    lines.push('以下是本轮排在你前面的成员刚给出的发言结论，请在此基础上衔接、核验、补充或给出下一步结论，避免重复前序已经说透的内容：');
    let budget = Math.max(500, Number(maxTotalChars) || RELAY_TOTAL_PRIOR_MAX_CHARS);
    for (let i = 0; i < validPriors.length; i += 1) {
      const item = validPriors[i];
      const speaker = item.speaker || item.memberId || `前序成员 ${i + 1}`;
      let body = item.text.trim();
      const limit = Math.min(Math.max(200, Number(maxReplyChars) || RELAY_PRIOR_REPLY_MAX_CHARS), budget);
      if (body.length > limit) {
        body = `${body.slice(0, Math.max(100, limit - 40))}\n…（内容较长已节选，完整内容见群聊记录）`;
      }
      lines.push(`\n### 第 ${item.step || (i + 1)} 位 · ${speaker}\n${body}`);
      budget = Math.max(300, budget - body.length);
    }
  } else {
    lines.push('排在你前面的成员未能产出有效回答，请直接基于用户问题给出你的完整回答。');
  }
  if (nextNames.length) {
    lines.push(`\n你发言完成后，后续成员（${nextNames.join(' → ')}）将继续接力。`);
  }
  return lines.join('\n');
}

/**
 * 运行中用户点击「打断当前轮立即改方向」时的收件人收敛策略：
 *   - 如果新消息里显式 @ 了成员（hasExplicitMention=true），尊重 @ 点名（即使对方刚答完也会发）；
 *   - 否则若存在刚被打断的未完成成员（interruptedSids 非空），只发给这些未完成成员，
 *     不重复打扰本轮已经答完好内容的成员；
 *   - 若没有可收敛的未完成成员，则回退到当前勾选成员。
 */
function resolveInterruptFollowUpSids({
  interruptedSids = [],
  selectedSids = [],
  mentionedSids = [],
  hasExplicitMention = false,
  onlyInterruptedIfNoMention = true,
} = {}) {
  if (hasExplicitMention && Array.isArray(mentionedSids) && mentionedSids.length) {
    return [...new Set(mentionedSids.filter(Boolean))];
  }
  const interrupted = Array.isArray(interruptedSids) ? [...new Set(interruptedSids.filter(Boolean))] : [];
  if (onlyInterruptedIfNoMention && interrupted.length) return interrupted;
  return Array.isArray(selectedSids) ? [...new Set(selectedSids.filter(Boolean))] : [];
}

module.exports = {
  REPLY_MODE_PARALLEL,
  REPLY_MODE_RELAY,
  RELAY_PRIOR_REPLY_MAX_CHARS,
  RELAY_TOTAL_PRIOR_MAX_CHARS,
  normalizeReplyMode,
  normalizeRelayOrder,
  resolveRelayTargets,
  buildRelayPromptSection,
  resolveInterruptFollowUpSids,
};
