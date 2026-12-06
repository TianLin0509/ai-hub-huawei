'use strict';

// A logical turn is a workflow unit; a display message is a provider item.
// Keep this projection out of final-answer extraction and runtime decisions.
function displayTurns(turns) {
  const projected = (turns || []).flatMap(turn => {
    const hasThinking=turn.role==='assistant' && typeof turn.thinking==='string' && turn.thinking.trim();
    if (!Array.isArray(turn.displayMessages) && !hasThinking) return [turn];
    const { displayMessages: originalMessages, ...base } = turn;
    const displayMessages=Array.isArray(originalMessages)?originalMessages.slice():turn.text?
      [{id:`${turn.id}:text`,text:turn.text,phase:'message',displayVisibility:'body',ts:turn.ts}]:[];
    // Providers with per-item timestamps supply fromThinking rows themselves.
    // Older records still expose their stored text at the known record time.
    if(hasThinking && !displayMessages.some(m=>m.fromThinking)) displayMessages.unshift({
      id:`${turn.id}:thinking`,text:turn.thinking,phase:'commentary',fromThinking:true,ts:turn.ts});
    const cards = displayMessages.filter(m => m && m.id && m.text).map(m => ({
      ...base, ...m, role: 'assistant', logicalTurnId: turn.id,
      thinking: null, toolCalls: [], usage: undefined, durationMs: undefined,
      nativeOutcome: null, presentation: undefined,
    }));
    // Tools and reasoning have their own stable, collapsed activity row. They
    // must never migrate between progress and final messages as items arrive.
    // 思考已经单独成了带时间的一行、又没有工具时，不再补一张空的活动卡（它没东西可显示，只会落成「没有正文」占位）。
    const thinkingShown = cards.some(m => m.fromThinking);
    if ((turn.thinking && !thinkingShown) || turn.toolCalls?.length || !cards.length) cards.push({
      ...base, id: `${turn.id}:activity`, logicalTurnId: turn.id,
      text: '', phase: 'activity',
      // Claude thinking summaries are already their own timed rows.
      thinking: cards.some(m => m.fromThinking) ? null : turn.thinking,
      nativeOutcome: cards.length && turn.nativeOutcome === 'completed' ? null : turn.nativeOutcome,
    });
    // Message completion is not turn completion. Keep one display-only link
    // to the logical turn, owned by its last result (never each progress item).
    const owner = [...cards].reverse().find(m => ['final_answer', 'final'].includes(m.phase))
      || [...cards].reverse().find(m => !['commentary', 'activity'].includes(m.phase));
    if (owner) owner.deliveryContext = {
      id: turn.id, source: turn.source, nativeOutcome: turn.nativeOutcome,
      stopReason: turn.stopReason, text: turn.text, toolCalls: turn.toolCalls,
    };
    if (owner && turn.source === 'claude-stream-json') {
      owner.usage = turn.usage;
      owner.durationMs = turn.durationMs ?? (turn.tsEnd > turn.ts ? turn.tsEnd - turn.ts : undefined);
      for (const card of cards) if (card.phase === 'activity') {
        card.usage = undefined; card.durationMs = undefined; card.tsEnd = card.ts;
      }
    }
    return cards;
  });
  // Steering inserts another user item inside the same App Server turn.
  // Restore provider item order instead of moving every user above every AI.
  for(let start=0;start<projected.length;) {
    const key=projected[start].displayTurnKey;
    let end=start+1;
    if(key)while(end<projected.length && projected[end].displayTurnKey===key)end++;
    if(key)projected.splice(start,end-start,...projected.slice(start,end)
      .sort((a,b)=>(a.itemOrder ?? Infinity)-(b.itemOrder ?? Infinity)));
    start=end;
  }
  return projected;
}

// Only provider-generated attachment envelopes are stripped. A literal <image>
// in a user prompt or code sample remains ordinary user text.
// Hub 自己附带的块（规则、工作区规则、记忆索引）也不算用户的话：同一条消息在原生记录里
// 常有两份（Codex 的 message + item_completed），卡片那份已剥掉附带块，比对前两边都剥。
function userTextIdentity(text) {
  const { splitHubEnvelopes, skillCommandText } = require('./synthetic-user-filter');
  const raw = splitHubEnvelopes(text).text;
  return (skillCommandText(raw) ?? raw)
    .replace(/<image\b(?=[^>]*\bname=)(?=[^>]*\bpath=)[^>]*>\s*<\/image>/gi, ' ')
    .replace(/<image\b[^>]*\b(?:name|path)=[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

// 只留字母和十进制数字的比对口径（①² 这类也会被吞）：系统 ConPTY 会吞掉引号、破折号、箭头等符号（见 core/pty-host.js），
// 发出去的原文和 CLI 落盘的文字可能只差这些符号。只用于「这条落盘消息是不是刚发的那条」的兜底比对。
function userTextLooseIdentity(text) {
  return userTextIdentity(text).replace(/[^\p{L}\p{Nd}]+/gu, '');
}

// recorded 是否就是 sent 去掉了若干符号（只删不改、删的都不是字母数字）。
// 比单纯比字母数字严：「x>0」不会被当成「x<0」。
function isSentWithDroppedSymbols(sent, recorded) {
  const a = [...userTextIdentity(sent).replace(/\s+/g, '')], b = [...userTextIdentity(recorded).replace(/\s+/g, '')];
  if (!b.length || b.length >= a.length) return false;
  let j = 0;
  for (const ch of a) {
    if (j < b.length && ch === b[j]) j++;
    else if (/[\p{L}\p{Nd}]/u.test(ch)) return false;
  }
  return j === b.length;
}

function groupDisplayMessages(message, stored) {
  if(!Array.isArray(stored) || !stored.length)return undefined;
  const messages=stored.slice().sort((a,b)=>Number(a.phase==='activity')-Number(b.phase==='activity'));
  const text=String(message.content || '').trim();
  const settled=['completed','manual_extracted','errored','interrupted'].includes(message.status);
  if(settled && text && !messages.some(m=>m.text.trim()===text)
    && messages.map(m=>m.text).join('\n\n').trim()!==text) {
    messages.push({id:`${message.id}:result`,text,phase:'final_answer',ts:message.updatedAt || message.createdAt});
  }
  return messages.sort((a,b)=>Number(a.phase==='activity')-Number(b.phase==='activity'));
}

module.exports = { displayTurns, userTextIdentity, userTextLooseIdentity, isSentWithDroppedSymbols, groupDisplayMessages };
