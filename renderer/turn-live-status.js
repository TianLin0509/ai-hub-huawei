'use strict';
// 结构化会话卡片「实况」（HUB-H：Claude Code、CodeAgent、DSH 三家，只对 channelPrimary=structured 生效；
// 卡片接力试点、Lite 与纯终端会话一律返回 null，卡片逐字节不变——tests/unit-turn-card-structured-snapshot.test.js）。
// 纯函数：只读会话的 nativeRuntime 与已投影好的回合，不发请求、不改状态。
//   进行中：回答上方一行实况条（状态徽标 · 当前动作 · 已完成计数 · 计时），点开看每一步；
//           等批准时在卡片里直接批；改过的文件做成小标签，点开看那次修改的差异；
//   结束后：头部「✓ 已完成 · 22s」，底部一行 token · 上下文 · 改了几个文件 · 测试结果 · 费用。
// 输入框状态行也可以用 composerLiveStatus() 取同一份「阶段 + 当前动作 + 计时 + 上下文」。
const path = require('path');
const { normalizeToolActivity } = require('../core/turn-presentation.js');
const { clipTip } = require('./hub-tooltip.js');

const LIVE_STATES = new Set(['starting', 'running', 'waiting']);
const isStructured = session => !!session && session.channelPrimary === 'structured';
// CodeAgent-Lite（serve 卡片）也用卡片实况里的改动文件、diff、待办（工具已在主进程归一成 Claude 工具名）；退路 runtime.liteParity.toolDisplay=false。
const isLiteToolCard = session => !!session && session.codeagentRunMode === 'serve' && !!session.nativeRuntime?.liteParity && session.nativeRuntime.liteParity.toolDisplay !== false;
// 三家的显示名（「正在提交给 X」）。
function engineName(session) {
  const kind = String(session?.kind || '').replace(/-resume$/, '');
  return { claude: 'Claude', codeagent: 'CodeAgent', 'deepseek-acp': 'DSH' }[kind] || '引擎';
}
// 待办进度：最近一次 TodoWrite 的 todos（口径与上游 turn-info.todoProgress 相同）。
function todoProgress(toolCalls) {
  const last = (toolCalls || []).filter(t => t && !t.parentToolUseId && t.name === 'TodoWrite' && t.input && Array.isArray(t.input.todos)).at(-1);
  if (!last || !last.input.todos.length) return null;
  const todos = last.input.todos;
  const done = todos.filter(x => x && x.status === 'completed').length;
  const doing = todos.find(x => x && x.status === 'in_progress');
  const current = doing ? String(doing.activeForm || doing.content || '') : '';
  const short = current.length > 24 ? current.slice(0, 23) + '…' : current;
  return { done, total: todos.length, current, text: `待办 ${done}/${todos.length}` + (short ? ` · 当前：${short}` : ''),
    title: todos.map(x => `${x.status === 'completed' ? '✓' : x.status === 'in_progress' ? '▶' : '○'} ${x.content || x.activeForm || ''}`).join('\n') };
}
// 限流 / 过载重试的一句话（Claude system api_retry）。
function retryText(runtime) {
  if (!runtime || !runtime.apiRetry || !(Number(runtime.apiRetry.attempt) > 0)) return '';
  try { return require('../core/claude-native-runtime').claudeApiRetrySummary(runtime); } catch { return ''; }
}
// 批准类请求：Claude can_use_tool、ACP / DSH session/request_permission、CodeAgent permission.asked（适配器映射后的方法名）。
const APPROVAL_METHODS = new Set(['claude/requestApproval', 'session/request_permission', 'permission.asked']);
const END = new Set(['completed', 'failed', 'interrupted']);
const KIND_VERB = { read: '读取', search: '搜索', edit: '修改', delete: '删除', move: '移动', execute: '运行', fetch: '获取', think: '计划' };
const KIND_SHORT = { read: '读', search: '搜', edit: '改', delete: '删', move: '移', execute: '跑', fetch: '取', think: '计划', other: '工具' };

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ':' + String(s % 60).padStart(2, '0');
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
}
function fmtTokens(n) {
  n = Number(n) || 0;
  return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}
function shortDetail(activity, max = 60) {
  const raw = String(activity?.detail || '').split('\n')[0].trim();
  // 参数还在流式拼（半截 JSON）或只有工具名时，不显示半截内容。
  if (!raw || raw === activity.name || raw.startsWith('{')) return '';
  // 文件只留文件名：状态条要一眼读完，完整路径在展开的步骤里。
  const isPath = ['read', 'edit', 'delete', 'move'].includes(activity.kind) && !/\s/.test(raw);
  // 命令开头的「cd 某目录 &&」只是定位工作目录，状态条上省掉，留真正要跑的命令。
  const text = isPath ? path.basename(raw.replace(/\\/g, '/'))
    : activity.kind === 'execute' ? raw.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/i, '') || raw : raw;
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
// 等批准的那一步：CodeAgent / DSH 的请求只有「工具 · 参数」一行标题、没有原始参数时，照标题写，免得只剩「运行」两个字。
function approvalText(request, target) {
  const title = String(request?.params?.toolCall?.title || '').trim();
  if (title && !request?.raw?.input && !request?.params?.toolUseId) return '等你批准 · ' + (title.length > 60 ? title.slice(0, 59) + '…' : title);
  return '等你批准 · ' + actionText(target).replace(/^正在/, '');
}
function actionText(activity) {
  const verb = KIND_VERB[activity.kind];
  const detail = shortDetail(activity);
  if (!verb) return '正在调用 ' + activity.name + (detail ? ' ' + detail : '');
  return '正在' + verb + (detail ? ' ' + detail : '');
}

// 要用户回答（而不是批准工具）的请求：AskUserQuestion 提问、MCP 填表或登录。
const ASK_METHODS = new Set(['claude/requestUserInput', 'claude/elicitation']);
function askText(request) {
  if (request.method === 'claude/elicitation') {
    const server = request.params?.serverName ? request.params.serverName + ' ' : '';
    return '等你回答 · ' + server + (request.params?.mode === 'url' ? '需要登录验证' : '需要填写信息');
  }
  const first = (request.params?.questions || [])[0];
  const q = String(first?.question || first?.header || '').split('\n')[0].trim();
  return '等你回答' + (q ? ' · ' + (q.length > 40 ? q.slice(0, 39) + '…' : q) : '');
}

// 这一轮是不是结构化会话里正在跑的那一轮。
function isLiveTurn(turn, session) {
  const runtime = session?.nativeRuntime;
  if (!runtime || !LIVE_STATES.has(runtime.state)) return false;
  if (END.has(turn?.stopReason) || END.has(turn?.deliveryContext?.stopReason)) return false;
  if (!turn?.userMessageId) return false;
  if (turn.userMessageId === runtime.turnId) return true;
  // 后台活动回合（任务通知、定时唤起等 Claude 自行开的回合，还没并进用户回合时是单独一张「后台」卡）：
  // runtime.turnId 仍是上一条用户提问，按正在跑的后台活动认。
  return !!turn.nativeActivity && (runtime.backgroundActivities || [])
    .some(a => a && a.id === turn.userMessageId && a.state === 'running');
}

const { EDIT_TOOLS, hunk, editDiff } = require('../core/claude-edit-diff.js');
// 差异按工具调用 id 缓存：同一次修改在每 150 ms 的刷新里不重复解析、不重复算（大 Write 也只算一次）。
const diffCache = new Map();
function cachedDiff(tool) {
  if (tool.editDiff) return tool.editDiff;
  let input = tool.input;
  const key = tool.id && typeof input !== 'string' ? tool.id : null;
  if (key && diffCache.has(key)) return diffCache.get(key);
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { return null; } } // 参数还没流完整
  const diff = editDiff(tool.name, input);
  if (key) {
    diffCache.set(key, diff);
    if (diffCache.size > 300) diffCache.delete(diffCache.keys().next().value);
  }
  return diff;
}
// 改过的文件：同一文件多次修改合成一个标签，点开按次序看每次的差异。
function changedFiles(toolCalls) {
  const files = new Map();
  for (const tool of toolCalls || []) {
    // 认 Claude 改文件工具，也认已带结构化差异的工具（ACP 的 diff 内容由 core/acp-tool-preview.js 算成 editDiff）。
    if ((!EDIT_TOOLS.has(tool?.name) && !tool?.editDiff) || tool.parentToolUseId) continue;
    const diff = cachedDiff(tool);
    if (!diff) continue;
    const status = normalizeToolActivity(tool).status;
    // 一次调用改多个文件时（ACP），每个文件各成一个标签。
    for (const part of Array.isArray(diff.files) && diff.files.length ? diff.files : [diff]) {
      const key = String(part.file_path).replace(/\\/g, '/').toLowerCase();
      const entry = files.get(key) || { path: String(part.file_path), name: path.basename(String(part.file_path).replace(/\\/g, '/')),
        added: 0, removed: 0, hunks: [], failed: false, running: false };
      if (tool.dshFileChange) entry.dshFileChange = true;
      if (status === 'failed') { entry.failed = true; files.set(key, entry); continue; }
      if (status === 'running' || status === 'pending') entry.running = true;
      entry.added += part.added; entry.removed += part.removed;
      for (const h of part.hunks || []) entry.hunks.push({ tool: tool.name, lines: h.lines, clipped: h.clipped });
      files.set(key, entry);
    }
  }
  return [...files.values()].filter(f => f.hunks.length);
}

// 测试结果：只认「像测试的命令」的输出里明确写出的通过/失败数；认不出就只说跑了几次测试。
const TEST_CMD = /(?:^|[;&|\s])(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test\b|(?:^|[;&|\s])(?:pytest|jest|vitest|mocha|cargo\s+test|go\s+test|dotnet\s+test)\b|node\s+(?:--test\b|[^\r\n]*\btests?[\\/])/i;
function testSummary(toolCalls) {
  let passed = 0, failed = 0, runs = 0, parsed = 0, broke = 0;
  for (const tool of toolCalls || []) {
    if (tool?.name !== 'Bash' || tool.parentToolUseId) continue;
    const command = String(tool.input?.command || '');
    if (!TEST_CMD.test(command)) continue;
    const activity = normalizeToolActivity(tool);
    if (activity.status === 'running' || activity.status === 'pending') continue;
    runs++;
    const out = activity.result;
    const num = re => { const m = out.match(re); return m ? Number(m[1]) : null; };
    const p = num(/(?:^|\n)#\s*pass\s+(\d+)/i) ?? num(/ℹ\s*pass\s+(\d+)/i) ?? num(/(\d+)\s+(?:passed|passing)\b/i) ?? num(/(\d+)\s*(?:个)?通过/);
    const f = num(/(?:^|\n)#\s*fail\s+(\d+)/i) ?? num(/ℹ\s*fail\s+(\d+)/i) ?? num(/(\d+)\s+(?:failed|failing)\b/i) ?? num(/(\d+)\s*(?:个)?失败/);
    if (p !== null || f !== null) { parsed++; passed += p || 0; failed += f || 0; }
    else if (activity.isError || activity.status === 'failed') broke++;
  }
  if (!runs) return null;
  if (parsed) return { text: `测试 ${passed} 通过 · ${failed + broke} 失败`, failed: failed + broke > 0 };
  return broke ? { text: `测试失败 ${broke} 次`, failed: true } : { text: `跑了 ${runs} 次测试`, failed: false };
}

function contextPct(turn, session) {
  const u = turn?.usage;
  const tokens = u && Number.isFinite(u.context_tokens) ? u.context_tokens : null;
  const win = Number(u?.context_window) || Number(session?.contextEffectiveMax || session?.contextMax) || 0;
  if (tokens !== null && win > 0) return Math.min(100, Math.round(tokens / win * 100));
  return null;
}

// 统计行的输入与缓存，按 Claude usage 口径：input_tokens 是新输入，缓存读写另列；本轮输入 = 三者之和。
// 引擎没报缓存就不显示缓存。
function inputTotal(usage) {
  return (Number(usage?.input_tokens) || 0) + (Number(usage?.cache_read_input_tokens) || 0) + (Number(usage?.cache_creation_input_tokens) || 0);
}
function cacheStat(usage) {
  if (!usage || (!Object.hasOwn(usage, 'cache_read_input_tokens') && !Object.hasOwn(usage, 'cache_creation_input_tokens'))) return null;
  const total = inputTotal(usage);
  if (!(total > 0)) return null;
  const read = Number(usage.cache_read_input_tokens) || 0, write = Number(usage.cache_creation_input_tokens) || 0;
  return { read, write, fresh: Math.max(0, total - read - write), hitPct: Math.round(read / total * 100) };
}
// 统计行的思考：时长取思考块流式输出首尾之差（Hub 实测），token 取引擎报告；两样都没有就不显示。
function thinkingStat(turn) {
  const ms = Number(turn?.thinkingMs) > 0 ? Number(turn.thinkingMs) : 0;
  const tokens = Number(turn?.usage?.reasoning_output_tokens) > 0 ? Number(turn.usage.reasoning_output_tokens) : 0;
  return ms || tokens ? { ms, tokens } : null;
}
function fmtSeconds(ms) {
  const s = ms / 1000;
  return s < 10 ? s.toFixed(1) + 's' : fmtElapsed(ms);
}

// 卡片用的整份模型；signature 不含计时（计时由卡片渲染器每秒原地刷新，不重画整卡）。
// 三家共用一份：Claude 来自 stream-json，CodeAgent 来自共享服务的事件流（含 origin:'terminal' 的他端回合），DSH 来自 ACP。
// 卡片里能直接批的只有 Claude 的工具审批；CodeAgent / DSH 的批准在输入框上方的原生请求面板里答，卡片只显示「等你批准」。
function liveCardModel(turn, session, now = Date.now()) {
  if (!turn || turn.role !== 'assistant' || !(isStructured(session) || isLiteToolCard(session))) return null;
  const tools = (turn.toolCalls || []).filter(t => !t.parentToolUseId);
  const activities = tools.map((t, i) => normalizeToolActivity(t, i));
  const files = changedFiles(turn.toolCalls);
  if (isLiveTurn(turn, session)) {
    const runtime = session.nativeRuntime;
    const pendingRequests = runtime.cancellation?.status === 'pending' ? [] : runtime.requests || [];
    // 卡片里只批工具；提问（AskUserQuestion）与 MCP 填表在输入框旁的表单里答，但同样算「等你回答」。
    const requests = pendingRequests.filter(r => r.method === 'claude/requestApproval');
    const approvals = pendingRequests.filter(r => APPROVAL_METHODS.has(r.method));
    const asking = pendingRequests.find(r => ASK_METHODS.has(r.method) || r.method === 'elicitation/create');
    // 并行发出的几个工具按顺序执行：最早那个没结束的才是正在做的事。
    const running = activities.find(a => a.status === 'running' || a.status === 'pending');
    let phase, action;
    if (approvals.length) {
      const first = approvals[0];
      const target = activities.find(a => a.id === first.params?.toolUseId)
        || normalizeToolActivity({ name: first.params?.toolName || String(first.params?.toolCall?.title || '工具').split(' · ')[0], input: first.raw?.input || {} });
      phase = 'wait'; action = approvalText(first, target);
    } else if (asking) { phase = 'wait'; action = askText(asking); }
    else if (running && turn.liveStream !== 'text') { phase = 'run'; action = actionText(running); }
    else if (turn.liveStream === 'text') { phase = 'out'; action = '正在写回答'; }
    else if (runtime.state === 'starting') { phase = 'think'; action = '正在提交给 ' + engineName(session); }
    else { phase = 'think'; action = turn.liveStream === 'thinking' ? '正在思考' : '在想下一步'; }
    const counts = {};
    for (const a of activities) if (a.status === 'completed' || a.status === 'failed') {
      const k = KIND_SHORT[a.kind] || KIND_SHORT.other; counts[k] = (counts[k] || 0) + 1;
    }
    const since = Number(runtime.startedAt) || Number(turn.ts) || now;
    return { live: true, phase, badge: phase === 'wait' && !approvals.length ? '等你回答' : { think: '思考中', run: '工作中', wait: '等你批准', out: '输出中' }[phase], action,
      counts: Object.entries(counts).map(([k, v]) => k + ' ' + v).join(' · '), since,
      todo: todoProgress(turn.toolCalls),
      // CodeAgent：这一轮是在真实终端（或别的客户端）里发起的，卡片只读投影（v2.1 R1）。
      fromTerminal: turn.origin === 'terminal',
      streaming: turn.liveStream === 'text', requests, files, ctx: contextPct(turn, session),
      viewer: require('../core/session-observer-policy').isSessionViewer(session) || turn.origin === 'terminal' };
  }
  const outcome = turn.deliveryContext?.stopReason || turn.stopReason || turn.nativeOutcome;
  if (!END.has(outcome)) return files.length ? { live: false, files } : null;
  const durationMs = Number.isFinite(turn.durationMs) ? turn.durationMs
    : (turn.tsEnd > turn.ts ? turn.tsEnd - turn.ts : null);
  return { live: false, outcome, durationMs, files, tests: testSummary(turn.toolCalls), ctx: contextPct(turn, session),
    usage: turn.usage || null, costUsd: Number(turn.costUsd) > 0 ? Number(turn.costUsd) : null,
    cache: cacheStat(turn.usage), thinking: thinkingStat(turn),
    speed: require('./turn-speed-display').speedDisplay(turn.turnSpeed),
    fromTerminal: turn.origin === 'terminal', turnId: turn.id || '' };
}

function liveCardSignature(model) {
  if (!model) return '';
  return JSON.stringify([model.live, model.phase, model.action, model.counts, model.streaming, model.viewer, model.fromTerminal,
    (model.requests || []).map(r => [r.id, r.epoch]), (model.files || []).map(f => [f.path, f.added, f.removed, f.running]),
    model.outcome, model.durationMs, model.tests?.text, model.ctx, model.costUsd,
    model.usage ? [inputTotal(model.usage), model.usage.output_tokens] : null, model.cache?.hitPct, model.thinking ? [model.thinking.ms, model.thinking.tokens] : null, model.speed?.rate,
    model.todo ? [model.todo.done, model.todo.total, model.todo.current] : null]);
}

// 会话运行态里影响卡片实况的部分（阶段、批准请求、当前轮）；变了就要重画那张卡。
function runtimeLiveSignature(runtime) {
  if (!runtime) return '';
  return JSON.stringify([runtime.state, runtime.turnId || null, runtime.cancellation?.status || null,
    (runtime.requests || []).map(r => r.id), (runtime.backgroundActivities || []).map(a => a && [a.id, a.state])]);
}

// 输入框状态行：状态点 + 当前动作 + 计时 + 上下文；只给结构化 Claude 正在跑的回合用，其他情况返回 null。
function composerLiveStatus(session, { activeTool = null, turn = null, now = Date.now() } = {}) {
  // 与侧栏雷达同一份），不从回合记录另算；turn 只用来判断「输出中 / 思考中」和取上下文占用，可不传。
  const runtime = session?.nativeRuntime;
  if (!isStructured(session) || !runtime || !LIVE_STATES.has(runtime.state)) return null;
  const liveTurn = turn && isLiveTurn(turn, session) ? turn : null;
  const pendingRequests = runtime.cancellation?.status === 'pending' ? [] : runtime.requests || [];
  const requests = pendingRequests.filter(r => APPROVAL_METHODS.has(r.method));
  const asking = pendingRequests.find(r => ASK_METHODS.has(r.method) || r.method === 'elicitation/create');
  let phase, text;
  if (requests.length) {
    const target = normalizeToolActivity({ name: requests[0].params?.toolName || String(requests[0].params?.toolCall?.title || '工具').split(' · ')[0], input: requests[0].raw?.input || {} });
    phase = 'wait'; text = approvalText(requests[0], target);
  } else if (asking) { phase = 'wait'; text = askText(asking); }
  else if (activeTool?.name && liveTurn?.liveStream !== 'text') {
    const kind = normalizeToolActivity({ name: activeTool.name, input: {} }).kind;
    const verb = KIND_VERB[kind];
    const detail = String(activeTool.detail || '').trim();
    phase = 'run'; text = verb ? '正在' + verb + (detail ? ' ' + detail : '') : '正在调用 ' + activeTool.name + (detail ? ' ' + detail : '');
  } else if (liveTurn?.liveStream === 'text') { phase = 'out'; text = '正在写回答'; }
  else if (runtime.state === 'starting') { phase = 'think'; text = '正在提交给 ' + engineName(session); }
  else { phase = 'think'; text = liveTurn?.liveStream === 'thinking' ? '正在思考' : '在想下一步'; }
  // 限流 / 过载重试（system api_retry，下一帧输出到来时引擎侧自动清掉）。
  const retry = retryText(runtime);
  if (retry) text += ' · ' + retry;
  const since = Number(runtime.startedAt) || now;
  const ctx = (liveTurn && contextPct(liveTurn, session)) ?? (Number.isFinite(session?.contextPct) ? Math.round(session.contextPct) : null);
  return { phase, tone: phase === 'wait' ? 'wait' : 'run', text, elapsed: fmtElapsed(now - since), since, ctx, ...(retry ? { retry } : {}) };
}

// ── 渲染（HTML 字符串，和卡片渲染器同一风格） ──
// 权限卡参数的悬停提示：命令就放命令（截断到约 200 字），其他工具放紧凑 JSON 截断；不塞整段多行 JSON。
function permTip(request) {
  const input = request.raw?.input || {};
  return clipTip(typeof input.command === 'string' && input.command.trim() ? input.command : JSON.stringify(input));
}
function permText(request) {
  const input = request.raw?.input || {};
  const tool = request.params?.toolName || request.raw?.tool_name || '工具';
  if (tool === 'Bash') return ['想运行', String(input.command || '').split('\n')[0]];
  if (EDIT_TOOLS.has(tool)) return ['想修改', path.basename(String(input.file_path || input.notebook_path || '').replace(/\\/g, '/'))];
  if (tool === 'WebFetch') return ['想打开', input.url || ''];
  const detail = normalizeToolActivity({ name: tool, input }).detail;
  return ['想使用 ' + tool, detail || ''];
}
// 拒绝时附的一句意见：卡片每次重画都会重建批准框，打了一半的字按请求 id 记在这里，重画后原样填回。
const permNotes = new Map();
function setPermNote(requestId, text) {
  const key = String(requestId);
  if (text) permNotes.set(key, String(text)); else permNotes.delete(key);
  if (permNotes.size > 50) permNotes.delete(permNotes.keys().next().value);
}
function permNote(requestId) { return permNotes.get(String(requestId)) || ''; }
function diffPre(h, esc) {
  return `<pre class="turn-diff" data-copy-exclude>${h.lines.map(([sign, text]) => `<span class="d${sign === '+' ? 'a' : sign === '-' ? 'r' : 'c'}">${esc(sign + ' ' + text)}</span>`).join('\n')}${h.clipped ? '\n<span class="dc">… 只显示前 200 行</span>' : ''}</pre>`;
}
// 批准框里「要做什么」的完整内容：多行命令给全文、改文件给差异、其余工具给参数，都可折叠。
function permDetail(request, esc) {
  const input = request.raw?.input || {};
  const tool = request.params?.toolName || request.raw?.tool_name || '';
  if (tool === 'Bash') {
    const command = String(input.command || '');
    const lines = command.split('\n').length;
    if (lines < 2 && command.length <= 120) return '';
    return `<details class="turn-perm-full"${lines <= 12 ? ' open' : ''}><summary>完整命令${lines > 1 ? '（' + lines + ' 行）' : ''}</summary><pre class="turn-perm-pre" data-copy-exclude>${esc(command)}</pre></details>`;
  }
  if (EDIT_TOOLS.has(tool)) {
    const diff = editDiff(tool, input);
    if (!diff || !diff.hunks.length) return '';
    const shown = diff.hunks.reduce((n, h) => n + h.lines.length, 0);
    return `<details class="turn-perm-full turn-perm-diff"${shown <= 40 ? ' open' : ''}><summary>改动预览 <i>+${esc(diff.added)}</i> <u>−${esc(diff.removed)}</u> · ${esc(diff.file_path)}</summary>${diff.hunks.map(h => diffPre(h, esc)).join('<hr class="turn-diff-sep">')}${diff.moreHunks ? `<div class="turn-perm-desc">另有 ${esc(diff.moreHunks)} 处改动未显示</div>` : ''}</details>`;
  }
  const keys = Object.keys(input).filter(k => k !== 'description');
  if (!keys.length) return '';
  return `<details class="turn-perm-full"><summary>查看参数</summary><pre class="turn-perm-pre" data-copy-exclude>${esc(JSON.stringify(input, null, 2))}</pre></details>`;
}
function isPlanApproval(request) {
  return (request.params?.toolName || request.raw?.tool_name) === 'ExitPlanMode';
}
// options.renderMarkdown：卡片渲染器传入的 Markdown 渲染（计划正文用）；不传时按纯文本显示。
function renderPermBoxes(model, esc, options = {}) {
  if (!model?.requests?.length) return '';
  return model.requests.map(request => {
    const disabled = model.viewer ? ' disabled' : '';
    const attrs = `data-request-id="${esc(request.id)}" data-epoch="${esc(request.epoch)}" data-submission-id="${esc(request.submissionId || '')}"`;
    const note = esc(permNote(request.id));
    const error = '<span class="turn-perm-error" role="alert"></span>';
    if (isPlanApproval(request)) {
      // 计划审批（ExitPlanMode）：给计划正文与终端同样的三个选择；批准后 Claude 自己退出计划模式（2.1.322 实测）。
      const plan = String(request.raw?.input?.plan || '');
      const body = plan ? (typeof options.renderMarkdown === 'function' ? options.renderMarkdown(plan) : `<pre class="turn-perm-pre">${esc(plan)}</pre>`)
        : '<div class="turn-perm-desc">Claude 没有附上计划正文</div>';
      return `<div class="turn-perm turn-perm-plan" role="group" aria-label="Claude 计划待批准" ${attrs}>
      <div class="turn-perm-line">Claude 拟好了计划，请你审阅</div>
      <div class="turn-perm-plan-body">${body}</div>
      <textarea class="turn-perm-note" rows="2" placeholder="修改意见（点「带意见打回」时发给 Claude，可不填）" aria-label="计划修改意见"${disabled}>${note}</textarea>
      <div class="turn-perm-acts"><button type="button" class="turn-perm-btn primary" data-action="perm-allow"${disabled} title="退出计划模式开始执行，改文件前仍逐个询问">批准并执行</button><button type="button" class="turn-perm-btn" data-action="perm-allow-edits"${disabled} title="退出计划模式开始执行，本会话内改文件不再询问">批准并自动编辑</button><button type="button" class="turn-perm-btn" data-action="perm-deny"${disabled} title="留在计划模式，把意见发给 Claude 重新规划">带意见打回</button>${error}</div>
    </div>`;
    }
    const [verb, what] = permText(request);
    const suggestions = Array.isArray(request.params?.suggestions) && request.params.suggestions.length;
    const desc = request.raw?.input?.description ? `<div class="turn-perm-desc">${esc(request.raw.input.description)}</div>` : '';
    return `<div class="turn-perm" role="group" aria-label="Claude 请求权限" ${attrs}>
      <div class="turn-perm-line">Claude ${esc(verb)} <code title="${esc(permTip(request))}">${esc(what || '（无参数）')}</code></div>${desc}${permDetail(request, esc)}
      <div class="turn-perm-acts"><button type="button" class="turn-perm-btn primary" data-action="perm-allow"${disabled}>允许</button>${suggestions ? `<button type="button" class="turn-perm-btn" data-action="perm-allow-session"${disabled} title="按 Claude 建议的规则，本会话内同类操作不再询问">本会话都允许</button>` : ''}<button type="button" class="turn-perm-btn" data-action="perm-deny"${disabled}>拒绝</button><input type="text" class="turn-perm-note" placeholder="拒绝理由（可选，发给 Claude）" aria-label="拒绝理由" value="${note}"${disabled}>${error}</div>
    </div>`;
  }).join('');
}
function renderLiveStrip(model, esc, stepsHtml) {
  if (!model?.live) return '';
  const icon = model.phase === 'wait' ? '<span class="turn-live-pause">⏸</span>' : '<span class="turn-live-spin" aria-hidden="true"></span>';
  return `<details class="turn-live" data-live-phase="${esc(model.phase)}">
    <summary class="turn-live-line" title="点开看每一步"><span class="turn-live-badge ${esc(model.phase)}">${icon}${esc(model.badge)}</span>${model.fromTerminal ? '<span class="turn-live-origin" title="这一轮是在真实终端里发起的，卡片只读同步">来自真实终端</span>' : ''}<span class="turn-live-now">${esc(model.action)}</span>${model.todo ? `<span class="turn-live-todo" title="${esc(model.todo.title)}">${esc(model.todo.text)}</span>` : ''}<span class="turn-live-done">${esc(model.counts || '刚开始')} · <span class="turn-live-timer" data-live-since="${esc(model.since)}">${esc(fmtElapsed(Date.now() - model.since))}</span></span></summary>
    <div class="turn-live-steps">${stepsHtml || '<div class="turn-live-empty">还没有工具步骤</div>'}</div>
  </details>`;
}
function renderFileChips(model, esc) {
  if (!model?.files?.length) return '';
  return `<div class="turn-files" aria-label="本轮改过的文件">${model.files.map(file => `<details class="turn-file${file.dshFileChange ? ' dsh-file-change' : ''}${file.running ? ' running' : ''}"><summary class="turn-file-chip" title="${esc(file.path)}">${esc(file.name)} <i>+${esc(file.added)}</i> <u>−${esc(file.removed)}</u></summary>
    <div class="turn-file-diff"><div class="turn-file-path"><a href="#" class="rt-file-link" data-path="${esc(file.path)}">${esc(file.path)}</a></div>${file.hunks.map((h, i) => `<pre class="turn-diff" data-copy-exclude>${h.lines.map(([sign, text]) => `<span class="d${sign === '+' ? 'a' : sign === '-' ? 'r' : 'c'}">${esc(sign + ' ' + text)}</span>`).join('\n')}${h.clipped ? '\n<span class="dc">… 只显示前 200 行</span>' : ''}</pre>${i < file.hunks.length - 1 ? '<hr class="turn-diff-sep">' : ''}`).join('')}</div></details>`).join('')}</div>`;
}
function renderDoneChip(model, esc) {
  if (!model || model.live || !model.outcome) return '';
  const label = { completed: '✓ 已完成', interrupted: '■ 已中断', failed: '✗ 失败' }[model.outcome];
  const time = Number.isFinite(model.durationMs) ? ' · ' + fmtElapsed(model.durationMs) : '';
  return `<span class="turn-done-chip ${esc(model.outcome)}">${esc(label + time)}</span>`;
}
// 结束后卡片底部的统计行（版式同结构化 Claude 卡片）：上下文 · ⇡输入 ⇣输出 缓存 · 思考 · 改文件 · 测试 · 费用 · ≈速度 · ▸ 工具 N 条 · 时间。
// 每项只在引擎或 Hub 真实拿到数据时出现，拿不到整项不写。extra：{ toolCount, failures, time }，由卡片渲染器给
// （toolCount 只在卡片头画了「工具 N 条」明细时给，底部按钮点了展开那份明细）。
function renderFootMeta(model, esc, extra = {}) {
  if (!model || model.live || !model.outcome) return '';
  const parts = [];
  if (model.fromTerminal) parts.push('<span>来自真实终端</span>');
  if (model.ctx !== null && model.ctx !== undefined) parts.push(`<span title="本轮结束时上下文占用">上下文 ${esc(model.ctx)}%</span>`);
  if (model.usage && (inputTotal(model.usage) || model.usage.output_tokens)) {
    const c = model.cache;
    const cache = c ? ` <span class="turn-foot-cache" title="${esc(`缓存命中率 = 缓存读取 / 本轮输入\n缓存读取 ${c.read.toLocaleString()} · 缓存写入 ${c.write.toLocaleString()} · 新输入 ${c.fresh.toLocaleString()}`)}">缓存 ${esc(c.hitPct)}%</span>` : '';
    parts.push(`<span title="本轮输入 / 输出 token（一轮内多次调用模型时为合计）">⇡ ${esc(fmtTokens(inputTotal(model.usage)))} ⇣ ${esc(fmtTokens(model.usage.output_tokens))}</span>${cache}`);
  }
  const t = model.thinking;
  if (t) {
    const text = '思考' + (t.ms ? ' ' + fmtSeconds(t.ms) : '') + (t.tokens ? (t.ms ? ' · ' : ' ') + fmtTokens(t.tokens) : '');
    const tip = [t.ms ? `思考内容流式输出用时约 ${fmtSeconds(t.ms)}` : '', t.tokens ? `引擎报告的思考 token ${t.tokens.toLocaleString()}` : ''].filter(Boolean).join('\n');
    parts.push(`<span class="turn-foot-think" title="${esc(tip)}">${esc(text)}</span>`);
  }
  if (model.files?.length) parts.push(`<span>改 ${esc(model.files.length)} 个文件</span>`);
  if (model.tests) parts.push(`<span class="${model.tests.failed ? 'bad' : 'good'}">${esc(model.tests.text)}</span>`);
  if (model.costUsd) parts.push(`<span class="turn-info-cost" title="本轮费用（引擎报告）">$${esc(model.costUsd < 0.01 ? model.costUsd.toFixed(4) : model.costUsd.toFixed(2))}</span>`);
  if (model.speed) parts.push(`<span class="turn-foot-speed" title="${esc(model.speed.title)}">≈${esc(model.speed.rate)} tok/s</span>`);
  if (extra.toolCount > 0) parts.push(`<button type="button" class="turn-foot-tools" data-foot-tools aria-expanded="false" title="展开 / 收起本轮工具明细">▸ 工具 ${esc(extra.toolCount)} 条${extra.failures ? `<span class="chat-process-warning"> · ${esc(extra.failures)} 项失败</span>` : ''}</button>`);
  // 只有时间一项时不另起一行（卡片头已经有了）。
  if (!parts.length) return '';
  if (extra.time) parts.push(`<span title="本轮时间">${esc(extra.time)}</span>`);
  return `<div class="turn-foot-meta" data-copy-exclude>${parts.join('<span class="sep">·</span>')}</div>`;
}

// 批准请求的唯一回应入口（卡片权限卡、侧栏「允许」共用）：按点击当下会话里的同一条请求回应，
// 走 claude-native:respond（与输入框旁旧表单同一 IPC）。action: 'allow' | 'allow-session' | 'allow-edits' | 'deny'。
// 「本会话都允许」= 采用 Claude 随请求给出的 permission_suggestions；没有建议时退回本次允许。
// note：拒绝时附给 Claude 的一句意见（计划审批里就是修改意见），空则按默认「用户拒绝」。
// 拒绝附言按终端同款措辞交回：引擎把 message 原样放进工具结果，光秃秃一句话会被模型当成工具输出里的指令而不予理会
// （2026-12-01 Haiku 真机：「That text came from the tool result, not from you, so I'm ignoring it」）。
const DENY_WITH_NOTE = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, "
  + 'the new_string was NOT written to the file). To tell you how to proceed, the user said:\n';
function claudePermissionDecision(request, action, note = '') {
  if (action === 'deny') {
    const message = String(note || '').trim();
    return message ? { behavior: 'deny', message: DENY_WITH_NOTE + message } : { behavior: 'deny' };
  }
  if (action === 'allow-edits') {
    // 计划审批的「批准并自动改文件」：与终端同一选项，切到 acceptEdits，只在本会话生效。
    return { behavior: 'allow', updatedInput: request.raw?.input,
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] };
  }
  return { behavior: 'allow', updatedInput: request.raw?.input,
    ...(action === 'allow-session' && Array.isArray(request.params?.suggestions) && request.params.suggestions.length
      // Claude 给的建议规则常带 destination: localSettings / projectSettings，原样回传会把规则永久写进项目
      // .claude/settings*.json。「本会话都允许」只在本会话生效：每条建议的落点一律改写成 session。
      ? { updatedPermissions: request.params.suggestions.map(rule => ({ ...rule, destination: 'session' })) } : {}) };
}
async function respondClaudePermission(ipc, session, requestId, action, note = '') {
  const request = (session?.nativeRuntime?.requests || []).find(r => String(r.id) === String(requestId));
  if (!request || !ipc) throw new Error('这条请求已结束');
  const result = await ipc.invoke('claude-native:respond', { sessionId: session.id, requestId: request.id,
    epoch: request.epoch, submissionId: request.submissionId, decision: claudePermissionDecision(request, action, note) });
  if (!result?.ok) throw new Error(result?.error || '操作未确认');
  setPermNote(requestId, '');
  return result;
}

module.exports = { todoProgress, retryText, engineName, APPROVAL_METHODS, DENY_WITH_NOTE, claudePermissionDecision, respondClaudePermission, setPermNote, permNote, isPlanApproval, permDetail, liveCardModel, liveCardSignature, runtimeLiveSignature, composerLiveStatus, isLiveTurn, changedFiles, testSummary, hunk, fmtElapsed,
  renderLiveStrip, renderPermBoxes, renderFileChips, renderDoneChip, renderFootMeta };
