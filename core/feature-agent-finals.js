'use strict';
// 后台功能按实际后端读终态；ACP 使用已有原生记录，Claude/Codex 使用绑定过身份的落盘记录。
// 卡片模式的 Claude Code（claude-stream-json）落盘记录还没绑定上时，退回读它在内存里的结构化记录（与卡片区同一份），
// 免得 hub session read / --watch 在绑定前读不到它的回复（2026-12-07）。
const doneCard = card => card.role === 'assistant' && card.stopReason === 'completed';
// 完成时间统一写进 timestamp（和落盘记录同名）：原生卡片只有开始 ts / 完成 tsEnd，取完成时刻，会议等按「本轮发送之后完成」判归属
// 卡片会话（ACP / CodeAgent serve）的终态优先取 answerText：只含最终回答，不含调用工具前后的过程话（core/acp-session.js readTranscript）。
const finalOf = card => ({ ...card, timestamp: Number.isFinite(card.tsEnd) ? card.tsEnd : card.timestamp,
  // 精要与详情的分界标记只给卡片用，转述、播报、发给别人时去掉（落盘记录在 hub-assistant/live-history.js 去）。
  text: require('./brief-detail-split').stripDetailMarkers((typeof card.answerText === 'string' && card.answerText.trim() ? card.answerText : '') || card.text || (card.blocks || []).filter(b => b.type === 'text').map(b => b.text).join('\n')) });
function read(meta, manager, live) {
  if (!meta) return [];
  const id = meta.id || meta.hubId;
  const native = manager.getNativeSession?.(id) || manager.getNativeCodex?.(id);
  if (native?.readTranscript) return native.readTranscript({ limit: 40 }).filter(doneCard).map(finalOf);
  const kind = /^codex/.test(meta.kind || '') ? 'codex' : 'claude';
  const result = live.read({ ...meta, id, kind });
  if (result?.available) return result.records;
  const claude = kind === 'claude' ? manager.getNativeClaude?.(id) : null;
  return claude?.transcript ? claude.transcript({ tailRecords: 40 }).filter(doneCard).map(finalOf).slice(-40) : [];
}
module.exports = { read };
