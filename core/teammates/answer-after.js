'use strict';
// 重启续答认领：在落盘的会话记录（Claude Code / CodeAgent 同格式 jsonl）里找到本问，取紧跟其后的最终回复。
// 本问的定位（审核第十四轮）：提问写入时带一行固定格式的标记「【团队来问编号】<完整消息编号>」，
// 认领时只认「某一行整行等于该标记」的用户消息（不是子串），且整份记录里恰好出现一次；出现多于一次一律按无法确认处理。旧格式（没有这行标记）的记录找不到本问 → 无法确认。
// 返回 { state }：
//   answered —— 找到本问且其后、下一条用户消息之前有最终回复（text 为回复原文）；
//   pending  —— 找到本问，其后既没有最终回复也没有别的用户消息（这一轮被打断，确实没答完）；
//   ambiguous —— 找到本问，但其后先出现了别的用户消息、本问没有对应回复；或标记多次出现且分不清；
//   missing  —— 记录里找不到本问；unreadable —— 记录读不了。
const fs = require('node:fs');

const MAX_BYTES = 64 * 1024 * 1024;
const MARKER_PREFIX = '【团队来问编号】';
const askMarker = mid => MARKER_PREFIX + String(mid || '');

function userText(row) {
  if (!row || row.type !== 'user' || row.isSidechain || row.isMeta) return null;
  const body = row.message && row.message.content;
  if (typeof body === 'string') return body;
  if (!Array.isArray(body) || body.some(c => c && c.type === 'tool_result')) return null;
  const parts = body.filter(c => c && c.type === 'text').map(c => c.text || '');
  return parts.length ? parts.join('\n') : null;
}
function finalText(row) {
  if (!row || row.type !== 'assistant' || row.isSidechain || !row.message || row.message.stop_reason !== 'end_turn') return null;
  const text = (row.message.content || []).filter(c => c && c.type === 'text').map(c => c.text || '').join('\n').trim();
  return text || null;
}
const hasMarkerLine = (text, marker) => String(text).split(/\r?\n/).some(line => line.trim() === marker);

function answerAfterInText(raw, needle) {
  if (!needle || !needle.startsWith(MARKER_PREFIX) || needle.length <= MARKER_PREFIX.length) return { state: 'missing' };
  // 按用户消息切成若干轮：每轮 = 一条用户消息 + 其后到下一条用户消息之前的最终回复
  const turns = [];
  for (const line of String(raw).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    const u = userText(row);
    if (u !== null) { turns.push({ text: u, answer: null }); continue; }
    const f = finalText(row);
    if (f && turns.length) turns[turns.length - 1].answer = { text: f, id: row.uuid || (row.message && row.message.id) || '' };
  }
  const hits = turns.map((t, i) => (hasMarkerLine(t.text, needle) ? i : -1)).filter(i => i >= 0);
  if (!hits.length) return { state: 'missing' };
  // 最保守（审核第十五轮）：整份记录里标记行恰好出现一次才认领；多于一次（本机用户引用了它、被打断后重发等）一律无法确认。
  if (hits.length !== 1) return { state: 'ambiguous' };
  const last = hits[0];
  const t = turns[last];
  if (t.answer) return { state: 'answered', text: t.answer.text, id: t.answer.id };
  return last === turns.length - 1 ? { state: 'pending' } : { state: 'ambiguous' };
}

function answerAfter(transcriptPath, needle, io = fs) {
  if (!transcriptPath) return { state: 'unreadable' };
  try {
    const st = io.statSync(transcriptPath);
    if (st.size > MAX_BYTES) return { state: 'unreadable' };
    return answerAfterInText(io.readFileSync(transcriptPath, 'utf8'), needle);
  } catch { return { state: 'unreadable' }; }
}

module.exports = { answerAfter, answerAfterInText, askMarker, MARKER_PREFIX };
