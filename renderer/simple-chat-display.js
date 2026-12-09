'use strict';

const { displayTurns } = require('../core/conversation-display');
const { isPinnedAnswer } = require('../core/answer-marker');

// Ordinary chat is a presentation of provider records, never a rewrite of the
// transcript, delivery evidence or runtime state. Steering user items and
// explicit response identities remain boundaries.
function sameReply(a, b) {
  return a?.role === 'assistant' && b?.role === 'assistant'
    && !!a.logicalTurnId && (a.logicalTurnId === b.logicalTurnId
      // Gemini / Antigravity store one row per model step under the same prompt.
      || (!!a.replyKey && a.replyKey === b.replyKey))
    && a.kind === b.kind && a.sessionId === b.sessionId
    && a.inherited === b.inherited;
}

function mergeReply(group) {
  const first = group[0];
  const finals = group.filter(m => ['final', 'final_answer'].includes(m.phase) && m.text);
  // 📌 开头、对用户说的话（非思考）是写给用户的回答（core/answer-marker.js）：即使协议标成进展，也进白色回答卡片、完整展开。
  // 思考里的 📌 不算：模型常在思考摘要里模仿这个格式，真回答都走对用户说的话。
  const latest = finals.at(-1) || group.findLast(m => m.phase !== 'activity') || first;
  const natural = group.filter(m => m.text && (m.displayVisibility === 'body' || ['final', 'final_answer'].includes(m.phase)));
  const pinned = group.filter(m => m.text && !m.fromThinking && isPinnedAnswer(m.text));
  // 没有标成结果的回合（ACP、旧 Codex）原本拿最后一条说的话当回答；有了 📌 段落后这条也留在回答里。
  // 运行中最后一条普通进展不算（否则它在回答和进展之间来回跳）；回合已结束时最后一条说的话就是回答。
  const ended = group.some(m => m.nativeOutcome || ['completed', 'failed', 'interrupted', 'end_turn', 'stop', 'task_complete'].includes(m.stopReason));
  const running = !ended && group.some(m => ['inProgress', 'in_progress', 'running', 'partial_commentary'].includes(m.stopReason));
  const spokenLast = !natural.length && pinned.length ? group.findLast(m => m.text && !m.fromThinking && m.phase !== 'activity') : null;
  const tail = spokenLast && !pinned.includes(spokenLast) && (spokenLast.phase === 'commentary' ? ended : !running) ? spokenLast : null;
  const bodyRaw = group.filter(m => natural.includes(m) || pinned.includes(m) || m === tail);
  // 同一段 📌 文字原生既记成进展又记成结果时只留结果那份；只比 📌 段落与其后的回答，续跑里两次相同的正式回复都保留。
  const plain = t => String(t || '').replace(/\[\[hub:[^\]]*\]\]/g, '').trim();
  const body = bodyRaw.filter((m, i) => !(pinned.includes(m) && !natural.includes(m)
    && bodyRaw.slice(i + 1).some(n => plain(n.text) === plain(m.text))));
  // Phase-less provider items (ACP, older Codex) before the result are
  // progress too; dropping them lost every note written between tool calls.
  const progress = group.filter(m => m.phase !== 'activity' && m.text && !bodyRaw.includes(m));
  // A thinking note may stand in for the answer only while work runs. A turn
  // that ended without a reply keeps its outcome notice and every note in 过程.
  const endedSilent = latest.fromThinking && ['completed', 'failed', 'interrupted'].includes(latest.stopReason);
  const result = latest.fromThinking ? { ...latest, text: '', ...(endedSilent ? {nativeOutcome: latest.stopReason} : {}) } : latest;
  const activity = group.findLast(m => m.phase === 'activity');
  const owner = group.findLast(m => m.deliveryContext) || result;
  const tools = new Map();
  for (const m of group) for (const tool of m.toolCalls || []) {
    const key = tool.id || tool.toolCallId || tool.callId || tool;
    tools.set(key, tool);
  }
  return {
    ...first, ...result,
    // The same anchor survives a tools-only start, progress and the final reply.
    id: first.logicalTurnId,
    text: body.length ? body.map(m => m.text).join('\n\n') : result.text || '',
    // One card can hold replies sent hours apart (background work resuming the
    // turn); each keeps its own send time. `text` stays the copy/resend source.
    replySegments: body.length && body.every(m => Number.isFinite(m.ts) && m.ts > 0)
      ? body.map(m => ({ id: m.id, text: m.text, ts: m.ts })) : null,
    // 回合还没结束、但已有 📌 回答时按「消息」显示：进展卡是透明底，会把回答又藏回灰色过程里。
    phase: finals.length ? 'final_answer' : body.some(m => isPinnedAnswer(m.text)) && result.phase === 'commentary' ? 'message' : result.phase,
    simpleChat: true,
    chatProcessMessages: (body.length ? progress : progress.filter(m => m !== result))
      .map(m => m.phase === 'commentary' ? m : { ...m, phase: 'commentary' }),
    deliveryContext: owner.deliveryContext,
    toolCalls: [...tools.values()],
    // Claude thinking summaries already appear as timed progress rows.
    thinking: group.some(m => m.fromThinking) ? null : group.map(m => m.thinking).filter(Boolean).join('\n\n') || null,
    nativeOutcome: activity?.nativeOutcome || result.nativeOutcome,
    usage: result.usage || activity?.usage,
    durationMs: result.durationMs ?? activity?.durationMs,
    ts: !body.length && result.phase==='commentary' ? result.ts || first.ts : first.ts,
    tsEnd: result.tsEnd || activity?.tsEnd,
  };
}

function displayChatTurns(turns) {
  const messages = displayTurns(turns);
  const result = [];
  const replySegments = new Set();
  for (let start = 0; start < messages.length;) {
    let end = start + 1;
    while (end < messages.length && sameReply(messages[start], messages[end])) end++;
    const group = messages.slice(start, end);
    if (group[0].role === 'assistant' && group[0].logicalTurnId) {
      const merged = mergeReply(group);
      if (replySegments.has(merged.id)) merged.id = `${merged.id}:chat:${group[0].id}`;
      replySegments.add(group[0].logicalTurnId);
      result.push(merged);
    } else result.push({ ...group[0], simpleChat: true });
    start = end;
  }
  return result;
}

module.exports = { displayChatTurns };
