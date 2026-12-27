'use strict';

const { displayTurns } = require('../core/conversation-display');
const { isPinnedAnswer, isTaskStatusOnly } = require('../core/answer-marker');
const { isClaudeFamily } = require('../core/ai-kinds');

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

// 只记进度、不产出内容的工具：说完答复之后只剩这些，才算已经答完（#3169）。
const HOUSEKEEPING = /^(?:todo_?(?:write|read)|task_?(?:create|update|list|get)|update_plan|tool_?search)$/i;
const toolNames = t => [t.input?.hubTool?.name, t.input?.tool, t.name === 'acpTool' ? t.input?.title : t.name].filter(Boolean).map(name => String(name).split(' · ')[0].trim());
// 这句话之后、到最后一句之前，有没有继续用干活的工具。没有先后信息的按有算，保持原来的显示。
function workedAfter(group, said, latest) {
  const tools = group.flatMap(m => m.toolCalls || []);   // toolsBefore 按全部工具计数，先切片再去掉子 Agent 的
  let between;
  if (Number.isFinite(said.toolsBefore) && Number.isFinite(latest.toolsBefore)) between = tools.slice(said.toolsBefore, latest.toolsBefore);
  else if (Number.isFinite(said.itemOrder) && Number.isFinite(latest.itemOrder)) between = tools.filter(t => t.itemOrder > said.itemOrder && t.itemOrder < latest.itemOrder);
  else return true;
  return between.some(t => !t.parentToolUseId && t.input?.type !== 'acpPlan' && !toolNames(t).some(name => HOUSEKEEPING.test(name)));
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
  // 结束后最后一句只是短话（待办已更新、任务完成之类），前面却有明显更完整的答复：那条才是用户要看的，一起留在回答里（#3169）。
  // 模型自己标明进展 / 结果的（Codex）不动。Claude 类（含 CodeAgent 终端记录）的「进展」只表示后面还用了工具，不是它自己标的，照样判。
  // 还在运行时不判，免得在回答和过程之间来回跳。
  // 末句只是 Hub 的「无更新」等标记时不算说话，照旧；末句已写在那条答复里的，不再重复露一遍。
  const plain = t => String(t || '').replace(/\[\[hub:[^\]]*\]\]/g, '').trim();
  // 后台任务带出的续跑会有好几次结果：每次结果各找自己那段里的完整答复，后来再说什么都不影响已经露出的。报错的那次不找，照旧只露报错。
  const sentences = t => plain(t).split(/[\n。！？!?]+/).map(x => x.trim()).filter(Boolean);   // 整句相同才算说过
  const inferred = isClaudeFamily(first.kind) && natural.length > 0 && natural.at(-1) === latest;
  const judged = (inferred || !natural.length && latest.phase === 'message') && !running && !latest.fromThinking;
  const fullers = new Set(), repeated = new Set();
  // 失败标记是整张卡的：最后一次续跑自己没说话时，最后这句是上一次的，不算报错那次。没标结果的来源（卡片会话）失败时没有报错文字，照样判。
  const failedSay = inferred && latest.stopReason === 'failed'
    && (!latest.continuations?.length || latest.continuations.at(-1) === latest.userMessageId) ? latest : null;
  let from = 0;
  for (const answered of judged ? (inferred ? natural : [latest]) : []) {
    const at = group.indexOf(answered), said = plain(answered.text), span = group.slice(from, at);
    from = at + 1;
    if (!said || said.length >= 200 || answered === failedSay || [...span, answered].some(m => pinned.includes(m))) continue;   // 有 📌 的那段已经露出回答
    const spoken = m => m.phase === (inferred ? 'commentary' : 'message') && !m.fromThinking;
    let nearest = span.findLast(m => spoken(m) && plain(m.text).length >= 200);
    // 先保留原本展开的完整答复。中间重新干过活时，只能补回干完活之后的短结论。
    if (!nearest || plain(nearest.text).length < said.length * 3 || workedAfter(group, nearest, answered)) {
      if (!isTaskStatusOnly(said)) continue;
      nearest = span.findLast(m => {
        if (!spoken(m)) return false;
        const text = plain(m.text);
        return text && text.length < 200 && !isTaskStatusOnly(text);
      });
      if (!nearest || workedAfter(group, nearest, answered)) continue;
    }
    fullers.add(nearest);
    if (sentences(said).every(x => sentences(nearest.text).includes(x))) repeated.add(answered);
  }
  const bodyRaw = group.filter(m => !repeated.has(m)
    && (natural.includes(m) || pinned.includes(m) || m === tail || fullers.has(m) || fullers.size > 0 && m === latest));
  // 同一段 📌 文字原生既记成进展又记成结果时只留结果那份；只比 📌 段落与其后的回答，续跑里两次相同的正式回复都保留。
  const body = bodyRaw.filter((m, i) => !(pinned.includes(m) && !natural.includes(m)
    && bodyRaw.slice(i + 1).some(n => plain(n.text) === plain(m.text))));
  // Phase-less provider items (ACP, older Codex) before the result are
  // progress too; dropping them lost every note written between tool calls.
  const progress = group.filter(m => m.phase !== 'activity' && m.text && !bodyRaw.includes(m) && !repeated.has(m));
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
