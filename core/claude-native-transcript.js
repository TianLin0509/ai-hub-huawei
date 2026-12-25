'use strict';
const { displayUserText, hubAttachedFields } = require('./synthetic-user-filter');
const END = new Set(['completed', 'failed', 'interrupted']);

// Hook 起止与子 Agent 任务帧（--include-hook-events / task_*）由 Hub 归一成一条按 hook / task 编号的
// 系统帧存进本轮记录：同一个 Hook 的开始帧被结果帧替换，同一子 Agent 的进度帧合并成一条。
// 正常放行且没有任何输出的 Hook 结果直接丢掉，本轮记录里只留「运行中」和「拦截 / 出错 / 有话说」的。
const HOOK_TEXT_LIMIT = 2000;
const clip = (value, limit = HOOK_TEXT_LIMIT) => typeof value === 'string' ? value.slice(0, limit) : '';
function hubSystemFrame(frame) {
  if (!frame || frame.type !== 'system') return null;
  const at = Date.now();
  if ((frame.subtype === 'hook_started' || frame.subtype === 'hook_response') && frame.hook_id) {
    const base = { type: 'system', subtype: 'hub_hook', uuid: 'hook:' + frame.hook_id, hookId: frame.hook_id,
      hookName: clip(frame.hook_name, 200), hookEvent: clip(frame.hook_event, 80), providerUuid: frame.uuid || null };
    if (frame.subtype === 'hook_started') return { ...base, status: 'running', startedAt: at };
    const exitCode = Number.isInteger(frame.exit_code) ? frame.exit_code : null;
    const text = [frame.stderr, frame.stdout, frame.output].find(v => typeof v === 'string' && v.trim()) || '';
    // 退出码 2 是 Claude Hook 约定的「拦截」；其余非成功是 Hook 自己出错。
    const ok = frame.outcome === 'success' && (exitCode === 0 || exitCode === null);
    const status = exitCode === 2 ? 'blocked' : ok ? 'completed' : 'failed';
    return { ...base, status, outcome: clip(frame.outcome, 40), exitCode, message: clip(text), completedAt: at };
  }
  if (/^task_(started|progress|updated|notification)$/.test(frame.subtype || '') && frame.task_id) {
    const status = frame.subtype === 'task_started' ? 'running'
      : frame.subtype === 'task_notification' ? frame.status
        : frame.subtype === 'task_updated' ? frame.patch?.status : null;
    const usage = frame.usage && typeof frame.usage === 'object' ? { totalTokens: Number(frame.usage.total_tokens) || 0,
      toolUses: Number(frame.usage.tool_uses) || 0, durationMs: Number(frame.usage.duration_ms) || 0 } : null;
    return { type: 'system', subtype: 'hub_task', uuid: 'task:' + frame.task_id, taskId: frame.task_id,
      ...(frame.tool_use_id ? { toolUseId: frame.tool_use_id } : {}),
      ...(typeof status === 'string' && status ? { status: status.slice(0, 32) } : {}),
      ...(frame.subtype === 'task_started' ? { description: clip(frame.description, 500), startedAt: at,
        subagentType: clip(frame.subagent_type, 120), taskType: clip(frame.task_type, 60),
        backgrounded: frame.is_backgrounded === true } : {}),
      ...(frame.subtype === 'task_progress' ? { progress: clip(frame.description, 500),
        lastToolName: clip(frame.last_tool_name, 120) } : {}),
      ...(usage ? { usage } : {}),
      ...(frame.subtype === 'task_notification' ? { summary: clip(frame.summary, 4000), completedAt: at } : {}),
      updatedAt: at };
  }
  return null;
}
const trivialHook = frame => frame.status === 'completed' && !frame.message;

function captureClaudeMessage(record, frame) {
  if (!record.messages) record.messages = new Map();
  if (!record.streams) record.streams = new Map();
  if (frame.subtype === 'hub_hook' || frame.subtype === 'hub_task') {
    const previous = record.messages.get(frame.uuid);
    const merged = { ...(previous || {}), ...frame, ...(previous?.startedAt ? { startedAt: previous.startedAt } : {}) };
    // 静默成功的 Hook：之前没记过就不记；记过「运行中」的要留一条已完成记录覆盖它，
    // 否则已落盘的「运行中」在重启后会变成「结果不明」。卡片投影不显示这类静默完成的 Hook。
    if (frame.subtype === 'hub_hook' && trivialHook(merged) && !previous) return;
    record.messages.set(frame.uuid, merged);
    return;
  }
  if (frame.type === 'stream_event') {
    const event = frame.event || {};
    const key = frame.parent_tool_use_id || 'root';
    // 「思考 12s」：主回合思考块从开始到结束的真实时长（子 Agent 的思考不算）。记在回合上、按块序号配对：
    // 实测（CLI 2.1.322）每个块的完整 assistant 帧先于它的 content_block_stop 到达，那时流式草稿已被清掉，不能挂在草稿块上。
    if (key === 'root') {
      if (event.type === 'message_start') record.thinkingOpen = {};
      else if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
        if (!record.thinkingOpen) record.thinkingOpen = {};
        record.thinkingOpen[event.index] = Date.now();
      } else if (event.type === 'content_block_stop' && record.thinkingOpen && record.thinkingOpen[event.index]) {
        record.thinkingMs = (record.thinkingMs || 0) + Math.max(0, Date.now() - record.thinkingOpen[event.index]);
        delete record.thinkingOpen[event.index];
      }
    }
    if (event.type === 'message_start') {
      record.streams.set(key, { type: 'assistant', partial: true, uuid: event.message.id,
        parent_tool_use_id: frame.parent_tool_use_id, message: { ...event.message, content: [] } });
    }
    const stream = record.streams.get(key);
    if (!stream) return;
    if (event.type === 'content_block_start') stream.message.content[event.index] = { ...event.content_block };
    const block = stream.message.content[event.index];
    if (event.type === 'content_block_delta' && block) {
      if (event.delta.type === 'text_delta') block.text = (block.text || '') + event.delta.text;
      else if (event.delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + event.delta.thinking;
      else if (event.delta.type === 'input_json_delta') block.partialInput = (block.partialInput || '') + event.delta.partial_json;
    }
    return;
  }
  if (frame.type === 'assistant' || frame.type === 'user') {
    // Cards show a clock per row and a duration per tool call. The engine
    // stamps most frames; anything unstamped is timed on arrival rather than
    // inheriting the turn's start, which would make every row read alike.
    if (!frame.hubObservedAt) frame.hubObservedAt = Date.parse(frame.timestamp || '') || Date.now();
    record.messages.set(frame.uuid || frame.message?.id, frame);
    if (frame.type === 'assistant') {
      for (const [key, stream] of record.streams) {
        if (stream.message.id === frame.message?.id) record.streams.delete(key);
      }
    }
  }
}

// 卡片「改过的文件」标签的差异。实时转录给界面的工具参数只留白名单字段（core/claude-tool-details.js），
// 这里附一份有上限的行差异；按工具块缓存，同一次修改在每 150 ms 的刷新里只算一次，也不重复传改动原文。
const editDiffCache = new WeakMap();
function editDiffField(block) {
  if (block.partialInput || !block.input || typeof block.input !== 'object') return {};
  if (!editDiffCache.has(block)) editDiffCache.set(block, require('./claude-edit-diff').editDiff(block.name, block.input));
  const diff = editDiffCache.get(block);
  return diff ? { editDiff: diff } : {};
}

// A task-notification turn is the engine resuming work for a background task
// that an earlier human turn started. Codex shows that as more progress rows in
// the same card; Claude used to open a new card per notification and label it
// "后台活动". The activity keeps its own runtime identity (it never settles the
// human submission), but for display it continues the last human turn that had
// already settled when it began. An activity injected while a human turn is
// still running stays standalone: its text must never read as that answer.
const CONTINUATION_ORIGINS = new Set(['task-notification']);
function groupClaudeRecords(records) {
  const groups = [];
  let human = null;
  for (const record of records) {
    // 回合中途的插话（steerOf = 被插话那一轮的 userMessageId）并进那一轮，不单开一张卡。
    if (record.steerOf && human && human.record.userMessageId === record.steerOf) { (human.supplements ||= []).push(record); continue; }
    if (!record.nativeActivity) { human = { record, continuations: [] }; groups.push(human); continue; }
    const settledBefore = human && END.has(human.record.status)
      && (human.record.completedAt || 0) <= (record.createdAt || 0);
    if (settledBefore && CONTINUATION_ORIGINS.has(record.origin?.kind)) human.continuations.push(record);
    else groups.push({ record, continuations: [] });
  }
  return groups;
}
// The live refresh reads a bounded tail. Slicing raw records could cut a
// continuation from its human turn and make it flicker into a standalone card.
function tailClaudeRecords(records, count) {
  return groupClaudeRecords(records).slice(-count).flatMap(group => [group.record, ...(group.supplements || []), ...group.continuations]);
}

function projectClaudeRecord(record) {
  const source = 'claude-stream-json';
  const id = record.userMessageId;
  const user = record.nativeActivity ? null : { id, role: 'user', text: displayUserText(record.text), ts: record.createdAt,
    source, clientSubmissionId: record.submissionId, deliveryStatus: record.status, receiptAccepted: record.accepted === true,
    attachments: (record.content || []).filter(block => block.type !== 'text'),
    ...(record.queuedSupplement ? { queuedSupplement: true } : {}), ...hubAttachedFields(record.text) };
  const frames = [...(record.messages?.values() || []), ...(record.streams?.values() || [])];
  const toolCalls = new Map();
  const results = new Map();
  const text = []; const thinking = [];
  const displayByMessage = new Map();
  const thinkingCount = new Map();
  const subagents = new Map();
  const hooks = [];
  const subagentEntry = id => {
    if (!subagents.has(id)) subagents.set(id, { text: [], lastAt: null, task: null });
    return subagents.get(id);
  };
  for (const frame of frames) {
    if (frame.subtype === 'hub_hook') {
      if (trivialHook(frame)) continue;
      hooks.push({ id: frame.hookId, name: frame.hookName, event: frame.hookEvent,
        status: frame.status === 'running' && END.has(record.status) ? 'unknown' : frame.status,
        exitCode: frame.exitCode ?? null, message: frame.message || '',
        startedAt: frame.startedAt || null, completedAt: frame.completedAt || null });
      continue;
    }
    if (frame.subtype === 'hub_task') {
      if (frame.toolUseId) subagentEntry(frame.toolUseId).task = frame;
      continue;
    }
    // 子 Agent 自己的正文（--forward-subagent-text）归到发起它的那次工具调用，不混进主回答和主思考。
    if (frame.type === 'assistant' && frame.parent_tool_use_id) {
      const entry = subagentEntry(frame.parent_tool_use_id);
      for (const block of frame.message?.content || []) {
        if (block?.type === 'text' && block.text) entry.text.push(block.text);
      }
      entry.lastAt = frame.hubObservedAt || entry.lastAt;
    }
    if (frame.type === 'assistant' && !frame.parent_tool_use_id) {
      const messageId = frame.message?.id || frame.uuid;
      // Claude writes its running commentary as short thinking summaries
      // (often with no text block at all). Each one is a timed progress row,
      // like Codex commentary, instead of one blob in a closed drawer.
      for (const block of frame.message?.content || []) {
        if (block?.type !== 'thinking' || !block.thinking?.trim() || !messageId) continue;
        const n = thinkingCount.get(messageId) || 0;
        thinkingCount.set(messageId, n + 1);
        displayByMessage.set(`${messageId}:thinking:${n}`, { id: `${id}:thinking:${messageId}:${n}`,
          itemId: messageId, clientSubmissionId: record.submissionId, userMessageId: id, providerTurnId: null,
          text: block.thinking.trim(), phase: 'commentary', displayVisibility: 'process', fromThinking: true,
          ts: frame.hubObservedAt || record.createdAt, tsEnd: frame.hubObservedAt || record.createdAt });
      }
      const body = (frame.message?.content || []).filter(b => b?.type === 'text').map(b => b.text || '').join('\n\n');
      if (messageId && body) {
        const previous = displayByMessage.get(messageId);
        displayByMessage.set(messageId, { id: `${id}:message:${messageId}`, itemId: messageId,
          clientSubmissionId: record.submissionId, userMessageId: id, providerTurnId: null,
          text: previous ? previous.text + '\n\n' + body : body,
          phase: frame.message.stop_reason === 'end_turn' ? 'final_answer' : 'commentary',
          // 2026-10-20 用户要求所有 agent 都像 Codex：工具之间的说明是带时间的
          // 进展行，正文只放回合结束的答复。运行中最新一条进展仍临时顶在正文位置。
          displayVisibility: frame.message.stop_reason === 'end_turn' ? 'body' : 'process',
          toolsBefore: previous?.toolsBefore ?? toolCalls.size,   // 与 claude-transcript-parser 同一口径（#3169）
          // A message is an instant, not an interval: without its own end the
          // row would inherit the turn's and show a meaningless sub-second
          // duration next to the answer.
          ts: frame.hubObservedAt || record.createdAt,
          tsEnd: frame.hubObservedAt || record.createdAt });
      }
    }
    for (const block of frame.message?.content || []) {
      if (!block) continue;
      if (block.type === 'tool_result') results.set(block.tool_use_id, { block, at: frame.hubObservedAt || null });
      if (frame.type !== 'assistant') continue;
      if (block.type === 'text' && !frame.parent_tool_use_id) text.push(block.text || '');
      if (block.type === 'thinking' && !frame.parent_tool_use_id) thinking.push(block.thinking || '');
      if (block.type === 'tool_use') toolCalls.set(block.id, { id: block.id, callId: block.id,
        name: block.name, input: block.partialInput || block.input, startedAt: frame.hubObservedAt || null,
        ...editDiffField(block),
        parentToolUseId: frame.parent_tool_use_id || null, status: END.has(record.status) ? 'unknown' : 'running' });
    }
  }
  for (const [toolId, tool] of toolCalls) {
    const entry = results.get(toolId);
    if (!entry) continue;
    const result = entry.block;
    Object.assign(tool, { output: result.content, isError: result.is_error === true,
      status: result.is_error ? 'failed' : 'completed', completedAt: entry.at,
      ...(tool.startedAt && entry.at && entry.at >= tool.startedAt ? { durationMs: entry.at - tool.startedAt } : {}) });
  }
  for (const [toolId, entry] of subagents) {
    const tool = toolCalls.get(toolId);
    if (!tool) continue;
    const task = entry.task;
    tool.subagent = { text: entry.text.join('\n\n'), lastAt: entry.lastAt,
      ...(task ? { taskId: task.taskId, status: task.status || null, description: task.description || '',
        subagentType: task.subagentType || '', progress: task.progress || '', lastToolName: task.lastToolName || '',
        summary: task.summary || '', usage: task.usage || null, startedAt: task.startedAt || null,
        completedAt: task.completedAt || null, backgrounded: task.backgrounded === true } : {}) };
  }
  const terminal = END.has(record.status);
  const answer = terminal ? record.finalText || '' : text.join('\n\n');
  const displayMessages = [...displayByMessage.values()];
  const finalMessage = terminal && displayMessages.findLast(m => !m.fromThinking && m.text === answer);
  // Each native end_turn reply remains a visible answer, including when the
  // engine later resumes work. Mark a fallback settled answer without
  // demoting already delivered replies into the process drawer.
  if (finalMessage) finalMessage.phase = 'final_answer';
  const spoken = displayMessages.filter(m => !m.fromThinking);
  if (terminal && answer && !spoken.some(m => m.text === answer)
      && spoken.map(m => m.text).join('\n\n') !== answer) {
    displayMessages.push({ id: `${id}:result`, text: answer, phase: 'final_answer',
      clientSubmissionId: record.submissionId, userMessageId: id, providerTurnId: null,
      ts: record.completedAt || record.createdAt, tsEnd: record.completedAt || record.createdAt });
  }
  // 卡片实况条（2026-11-30 U2）：正在流式输出的那一块是什么（回答正文 / 思考 / 工具参数），回合结束后为 null。
  const rootStream = !terminal ? record.streams?.get('root') : null;
  const liveBlock = rootStream?.message?.content?.filter(Boolean).at(-1)?.type || null;
  const liveStream = liveBlock === 'text' || liveBlock === 'thinking' || liveBlock === 'tool_use' ? liveBlock : null;
  // 本轮费用：total_cost_usd 是 Claude 进程累计，本轮取 model_usage_since_last_result（core/claude-turn-details.js）。
  const costUsd = Number(require('./claude-turn-details').turnCostUsd(record.result));
  const metrics = require('./claude-turn-metrics').claudeTurnMetrics(record, frames);
  const assistant = (answer || thinking.length || toolCalls.size || terminal) ? { id: id + ':assistant',
    role: 'assistant', kind: 'claude', text: answer, thinking: thinking.join('\n\n'),
    toolCalls: [...toolCalls.values()], ts: record.createdAt, tsEnd: record.completedAt || null,
    source, displayMessages, clientSubmissionId: record.submissionId, userMessageId: id,
    ...(record.queuedSupplement ? { queuedSupplement: true } : {}),
    ...metrics, claudeDetails: require('./claude-turn-details').claudeTurnDetails(record, frames, metrics),
    nativeActivity: record.nativeActivity || false, nativeOrigin: record.origin || null,
    stopReason: terminal ? record.status : null, nativeOutcome: terminal ? record.status : null,
    liveStream, ...(hooks.length ? { hooks } : {}), ...(Number.isFinite(costUsd) && costUsd > 0 ? { costUsd } : {}) } : null;
  return { user, assistant };
}

// All delivered replies keep their phases and ids as background work resumes.
// The compact chat renderer combines these answers in one stable message.
function mergeContinuations(head, continuations) {
  if (!continuations.length) return head;
  const merged = { ...head, displayMessages: [...head.displayMessages], toolCalls: [...head.toolCalls],
    continuations: continuations.map(c => c.record.userMessageId) };
  const thinking = [head.thinking];
  for (const { assistant, record } of continuations) {
    if (!assistant) continue;
    // 续跑的工具接在前面那些之后，先后计数跟着顺延（#3169）。
    const shift = merged.toolCalls.length;
    merged.displayMessages.push(...assistant.displayMessages.map(m => (Number.isFinite(m.toolsBefore) ? { ...m, toolsBefore: m.toolsBefore + shift } : m)));
    merged.toolCalls.push(...assistant.toolCalls);
    // 续跑轮次的 Hook（拦截、出错、运行中）也并进这张卡片。
    if (assistant.hooks?.length) merged.hooks = [...(merged.hooks || []), ...assistant.hooks];
    if (assistant.thinking) thinking.push(assistant.thinking);
    if (assistant.model) merged.model = assistant.model;
    if (assistant.usage) {
      merged.usage = { ...assistant.usage,
        input_tokens: (merged.usage?.input_tokens || 0) + assistant.usage.input_tokens,
        output_tokens: (merged.usage?.output_tokens || 0) + assistant.usage.output_tokens };
    }
    merged.outputUsageComplete = merged.outputUsageComplete && assistant.outputUsageComplete;
    merged.generation = require('./turn-speed-metrics').sumGenerations(merged.generation, assistant.generation);
    if (merged.speedTier !== assistant.speedTier) merged.speedTier = null;
    merged.liveStream = assistant.liveStream;
    if (assistant.costUsd) merged.costUsd = (merged.costUsd || 0) + assistant.costUsd;
    merged.claudeDetails = require('./claude-turn-details').mergeTurnDetails(merged.claudeDetails, assistant.claudeDetails);
    // A continuation is part of this displayed turn; preserve the elapsed
    // interval rather than retaining only the first query's engine duration.
    delete merged.durationMs;
    const terminal = END.has(record.status);
    if (terminal && assistant.text) merged.text = assistant.text;
    merged.tsEnd = terminal ? record.completedAt || merged.tsEnd : null;
    merged.stopReason = terminal ? record.status : null;
    merged.nativeOutcome = terminal ? record.status : null;
  }
  merged.thinking = thinking.filter(Boolean).join('\n\n');
  return merged;
}

function claudeTranscriptTurns(records) {
  const cards = [];
  for (const group of groupClaudeRecords(records)) {
    const head = projectClaudeRecord(group.record);
    if (head.user) cards.push(head.user);
    // Mid-turn human commands belong to this answer without creating a second
    // model turn. Persist their own cards while preserving tool/result pairing.
    for (const record of [group.record, ...(group.supplements || []), ...group.continuations]) {
      if (record.steerOf) {
        const user = projectClaudeRecord(record).user;
        // 排在这一轮的回答之前（回答已照顾到它）：时间取被插话那一轮的开始时刻，按时间排序时与回答并列、保持本投影顺序；
        // 真实发出时刻留在 sentAt。
        if (user) cards.push({ ...user, steer: true, sentAt: user.ts, ts: group.record.createdAt || user.ts });
        continue;
      }
      // 从会话记录回放的插话（queued_command 附件）与实时插话同样处理：排在回答之前，
      // 否则按时间排序时插话的真实时刻晚于回答卡片的开始时刻，会被挪到回答下方（Issue #49）。
      for (const supplement of record.userSupplements || []) {
        const user = projectClaudeRecord(supplement).user;
        if (user) cards.push({ ...user, steer: true, sentAt: user.ts, ts: Math.min(user.ts || Infinity, group.record.createdAt || user.ts) });
      }
    }
    const continuations = group.continuations.map(record => ({ record, assistant: projectClaudeRecord(record).assistant }));
    if (head.assistant) cards.push(mergeContinuations(head.assistant, continuations));
    else for (const { assistant } of continuations) if (assistant) cards.push(assistant);
  }
  return require('./codeagent-command-records').appendCommandRecords(
    cards.map(require('./turn-speed-metrics').withTurnSpeed), records.codeagentCommands || []);
}

function claudeDisplayMessages(record) {
  return record ? require('./conversation-display').displayTurns(claudeTranscriptTurns([record]))
    // Group-chat sequences keep thinking out of member replies.
    .filter(m => m.role === 'assistant' && !m.fromThinking && (m.text || m.toolCalls?.length || m.thinking)) : [];
}

module.exports = { CONTINUATION_ORIGINS, hubSystemFrame, captureClaudeMessage, claudeTranscriptTurns, claudeDisplayMessages, groupClaudeRecords, tailClaudeRecords };
