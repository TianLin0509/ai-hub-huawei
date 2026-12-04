'use strict';
// 「引用会话」对 Hermes 这类卡片会话（Issue #143）：它们的记录在 Hub 自己的 ACP 历史库（<数据目录>/acp-history），
// 不在会话搜索的来源里。引用时现场把卡片（readTranscript 的输出）写成和会话搜索同样版式的 md。
const path = require('node:path');
const { formatTime, toolSummary, quoteHeadings } = require('./session-transcript-md');

// 记录在 ACP 历史库、会话搜索不收的会话类型。
const ACP_HISTORY_REFERENCE_KINDS = new Set(['hermes']);

function baseKind(kind) {
  return String(kind || '').replace(/-resume$/, '');
}

function usesAcpHistoryReference(session) {
  return !!session && ACP_HISTORY_REFERENCE_KINDS.has(baseKind(session.kind));
}

function acpReferencePath(transcriptDir, hubId) {
  return path.join(transcriptDir, `acp-${hubId}.md`);
}

function cardText(card) {
  if (card.role === 'assistant' && Array.isArray(card.displayMessages) && card.displayMessages.length && !card.text) {
    return card.displayMessages.filter(m => !m.fromThinking).map(m => m.text || '').filter(Boolean).join('\n\n');
  }
  return String(card.text || '');
}

/** 至少有一条用户发言和一条 AI 正文回复，才算「有可引用的对话」。 */
function hasConversation(cards) {
  const list = Array.isArray(cards) ? cards : [];
  return list.some(c => c && c.role === 'user' && cardText(c).trim())
    && list.some(c => c && c.role === 'assistant' && cardText(c).trim());
}

function renderAcpReferenceMarkdown(cards, { title, kindLabel = 'Hermes', model, cwd, hubSessionId } = {}) {
  const lines = [
    `# ${String(title || '未命名会话').replace(/\s+/g, ' ')}`,
    '',
    `- 来源：${kindLabel}${model ? ' · ' + model : ''}`,
    cwd ? `- 工作目录：${cwd}` : null,
    hubSessionId ? `- Hub 会话：${hubSessionId}` : null,
    `- 生成：${formatTime(Date.now())}，由 AI Hub 从会话记录生成；只含对话，工具调用每条一行摘要，不含工具输出。`,
    '',
  ].filter(line => line !== null);
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card || (card.role !== 'user' && card.role !== 'assistant')) continue;
    for (const tool of card.toolCalls || []) {
      const name = tool && (tool.name || tool.input?.title);
      if (name) lines.push(`> 工具 · ${toolSummary(name)}`, '');
    }
    const text = cardText(card).trim();
    if (!text) continue;
    const speaker = card.role === 'user' ? '我' : kindLabel;
    const time = formatTime(card.ts || card.timestamp);
    lines.push(`## ${speaker}${time ? ' · ' + time : ''}`, '', quoteHeadings(text).trim(), '');
  }
  return lines.join('\n');
}

module.exports = { ACP_HISTORY_REFERENCE_KINDS, acpReferencePath, hasConversation, renderAcpReferenceMarkdown, usesAcpHistoryReference };
