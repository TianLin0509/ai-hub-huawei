'use strict';
// 群聊「小队模式」的文字协议（2026-11-19，反馈 1574aa0b 与群里「n 个 agent 各答各的、没协作」）。
// 负责人在回答末尾写派工块，Hub 按块叫醒成员；成员做完 Hub 自动交回负责人。
// 纯文字、不依赖 MCP，任何 CLI 成员都能用。这里只放纯函数，状态与派发在 main/groupchat/squad-engine.js。

const { imageInputSupport } = require('./image-input-support');
const DEFAULT_MAX_ROUNDS = 6;
const MAX_TASKS_PER_ROUND = 8;
// 成员每棒时限可选档（#1155）：长任务成员常要跑仿真、跑测试，30 分钟不够；默认仍是 30 分钟。
const MEMBER_TURN_MINUTE_CHOICES = [30, 60, 120];
const DEFAULT_MEMBER_TURN_MINUTES = 30;
const HEADER_RE = /^\s*[【\[]\s*派工\s*[·・:：\-\s]?\s*(依次|顺序|串行|同时|并行)?\s*[】\]]\s*$/;
const TASK_RE = /^\s*[-*]?\s*@([A-Za-z0-9_.\-一-鿿]+)\s*[:：]?\s*(.*)$/;
// 不带【】的派工标题（#2263）：整行只有「派工 / 分工」，可带「如下」、一对括号说明或「·同时」这类模式词、冒号，
// 例如「派工（同时开工，三线独立）」「派工·同时」。只有紧接着下一条非空行是「@成员：任务」、成员对得上时才算派工块。
const BARE_HEADER_RE = /^(?:派工|分工)\s*(?:如下)?\s*(?:[（(]([^（）()]{0,40})[）)]|[·・\-—:：]\s*(依次|顺序|串行|同时|并行))?\s*(?:如下)?\s*[:：]?$/;
// 裸标题下的首条任务行：@成员 后必须带冒号且正文非空（复审 P1-1）；老格式【派工】仍用宽松的 TASK_RE。
const BARE_TASK_RE = /^\s*[-*]?\s*@([A-Za-z0-9_.\-一-鿿]+)\s*[:：]\s*(\S.*)$/;
// 首条正文是汇报、进度或提问，不是派活：负责人验收汇总时写「分工如下：@m2：已完成…」不当新一轮派工。
const BARE_REPORT_RE = /^(?:已(?:经)?(?:交回|完成|做完|验收|结束|确认|核查|排查|提交|修好)|没(?:有)?(?:完成|做完|交回)|还在跑|正在跑|还没)|[？?]\s*$/;
// 模式词前面带否定（不 / 非 / 别，可隔一个「要 / 用 / 必」）的不算：「不同时开工」不是同时。
const NOT_BEFORE = '(?<![不非莫勿别没](?:要|用|必)?)';
const SEQ_WORD_RE = new RegExp(NOT_BEFORE + '(?:依次|顺序|串行)');
const PAR_WORD_RE = new RegExp(NOT_BEFORE + '(?:同时|并行)');

// 小队与已有的编排类工作流互斥：同一个群只能有一种「谁来派工」的规则。
function conflict(meeting) {
  if (!meeting) return '';
  const wf = meeting.serialWorkflow || {};
  if (meeting.orchestration && meeting.orchestration.enabled === true) return '这个群已开负责人编排，小队模式不能同时开';
  if (meeting.scene === 'dev' || wf.enabled || wf.fileFlowVersion || wf.deliveryVersion) return '这个群已开工作流（开发/交付/按顺序发言），小队模式不能同时开；先关掉工作流再开';
  return '';
}

function normalizeConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const rounds = Math.round(Number(value.maxRounds));
  return {
    enabled: value.enabled === true,
    leaderMemberId: value.leaderMemberId ? String(value.leaderMemberId) : '',
    maxRounds: Number.isFinite(rounds) && rounds >= 1 ? Math.min(rounds, 20) : DEFAULT_MAX_ROUNDS,
    memberTurnMinutes: MEMBER_TURN_MINUTE_CHOICES.includes(Number(value.memberTurnMinutes))
      ? Number(value.memberTurnMinutes) : DEFAULT_MEMBER_TURN_MINUTES,
    previousParticipants: Array.isArray(value.previousParticipants)
      ? value.previousParticipants.filter(Number.isInteger) : null,
  };
}

// 裸标题下一条非空行是不是真派工行（代码块、引用不算）：「@成员：正文」、成员对得上、正文不是汇报或提问（复审 P1-1/P1-2）。
function nextLineIsTask(lines, i, resolve) {
  if (typeof resolve !== 'function') return false;
  for (let j = i + 1; j < lines.length; j += 1) {
    if (!lines[j].trim()) continue;
    if (/^\s*(```|~~~|>)/.test(lines[j])) return false;
    const m = BARE_TASK_RE.exec(lines[j]);
    if (!m || BARE_REPORT_RE.test(m[2].trim())) return false;
    return !!resolve(m[1].replace(/[._-]+$/, ''));
  }
  return false;
}

/**
 * 从负责人的回答里取最后一个派工块；正式【派工】优先，全文没有正式块才回落到最后一个裸标题块（#2263）。
 * resolve(token) → { memberId, label } | null：把 @ 后面的名字认成成员（由调用方按群成员给）。
 * opts.allowBare === false 时只认正式块（调用方先在几份正文里都找正式块，再回落裸标题）。
 * 返回 { mode: 'sequential'|'parallel', tasks: [{ memberId, label, task }], skipped: [token] } 或 null（没有派工块）。
 */
function parseDispatch(text, resolve, { allowBare = true } = {}) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let start = -1;
  let modeWord = '';
  let bareStart = -1;
  let bareMode = '';
  // 代码块和引用里的派工块是举例说明，不算数（Codex 审查 2026-11-20：示例会被当真派工）。
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fenced = !fenced; continue; }
    if (fenced || /^\s*>/.test(lines[i])) continue;
    // 「**派工**：」冒号写在星号外：先剥两端的 # 与 *，再把「**：」收成「：」。
    const head = lines[i].replace(/^[#*\s]+|[*\s]+$/g, '').replace(/\*+\s*([:：])$/, '$1');
    const match = HEADER_RE.exec(head);
    if (match) { start = i; modeWord = match[1] || ''; continue; }
    if (!allowBare) continue;
    const bare = BARE_HEADER_RE.exec(head);
    if (bare && nextLineIsTask(lines, i, resolve)) {
      bareStart = i;
      // 模式说明：写了依次 / 顺序 / 串行按依次，写了同时 / 并行按同时（带否定的不算），没写按依次（与【派工】一致）。
      const note = bare[1] || bare[2] || '';
      bareMode = SEQ_WORD_RE.test(note) ? '依次' : PAR_WORD_RE.test(note) ? '同时' : '';
    }
  }
  if (start < 0 && bareStart >= 0) { start = bareStart; modeWord = bareMode; }
  if (start < 0) return null;
  const mode = /同时|并行/.test(modeWord) ? 'parallel' : 'sequential';
  const raw = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) continue;
    if (/^\s*[【\[]/.test(line)) break;
    const task = TASK_RE.exec(line);
    if (task) {
      current = { token: task[1].replace(/[._-]+$/, ''), text: task[2].trim() };
      raw.push(current);
      continue;
    }
    if (!current) {
      if (line.trim()) break;      // 派工块后面不是 @ 行：块已结束
      continue;
    }
    if (!line.trim()) { current = null; continue; }
    current.text = current.text ? `${current.text}\n${line.trim()}` : line.trim();
  }
  const tasks = [];
  const skipped = [];
  for (const item of raw) {
    const member = typeof resolve === 'function' ? resolve(item.token) : null;
    if (!member || !item.text) { skipped.push(item.token); continue; }
    const same = tasks.find(t => t.memberId === member.memberId);
    if (same) { same.task = `${same.task}\n${item.text}`; continue; }
    if (tasks.length >= MAX_TASKS_PER_ROUND) { skipped.push(item.token); continue; }
    tasks.push({ memberId: member.memberId, label: member.label || member.memberId, task: item.text });
  }
  return { mode, tasks, skipped };
}

// 成员清单里写上每位的后端擅长什么，负责人好按长处分工（R58b 光杆司令修法 G1）。
const KIND_STRENGTHS = Object.freeze({
  codeagent: '擅长实现与改代码，能用公司内网工具',
  claude: '适合异构审查、方案复核、长文档归纳',
  codex: '适合异构审查、代码复核与补测试',
  'deepseek-acp': '适合异构审查与推理复核',
});
function rosterLines(members, leaderMemberId) {
  return members.filter(m => m.memberId !== leaderMemberId)
    // 能看图的成员标出来，用户发了图片时负责人好把看图的活派给他。
    .map(m => {
      const strength = KIND_STRENGTHS[String(m.kind || '').replace(/-(?:resume|lite)$/, '')];
      return `- @${m.memberId}：${m.label}${m.kind ? `（${m.kind}${m.model ? ' / ' + m.model : ''}）` : ''}${imageInputSupport(m) === true ? '，能看图' : ''}${strength ? '，' + strength : ''}`;
    });
}

function leaderPrompt(userText, { members = [], leaderMemberId = '', maxRounds = DEFAULT_MAX_ROUNDS } = {}) {
  const roster = rosterLines(members, leaderMemberId);
  return [
    '【小队模式 · 你是负责人】',
    '用户只和你对话。你理解需求、拆任务、派给成员、验收结果，最后向用户汇报。',
    roster.length ? '小队成员（派工时用 @编号）：\n' + roster.join('\n') : '小队里暂时没有其他成员，直接回答用户。',
    '需要分工时，在回答最后单独写派工块（要求写回答文件时，派工块也写进回答文件末尾），Hub 只认这个格式：',
    '【派工·依次】（或【派工·同时】）',
    '@m2：要做的事，写清目标和交付要求',
    '@m3：……',
    '「依次」按顺序一位做完再叫下一位，后一位能看到前一位的回答；「同时」一起开工。',
    '用户开了小队就是希望分工：能拆开的活至少派给一位成员，你负责拆分、验收和汇总；只有一句话就能答完的问题才直接回答、不写派工块。',
    `成员做完 Hub 会自动把回答交回给你；你验收后可以再写派工块继续，或者不写派工块、直接给用户最终答复（先结论，再依据）。每次用户发话后最多连续派工 ${maxRounds} 轮。`,
    '',
    '## 用户这次说',
    String(userText || ''),
  ].join('\n');
}

function memberPrompt(task, { leaderLabel = '负责人', mode = 'sequential', index = 0, total = 1, others = [] } = {}) {
  const lines = [`【小队任务 · ${leaderLabel} 派给你】`, String(task || '').trim(), ''];
  if (mode === 'sequential' && total > 1) {
    lines.push(`这是本轮第 ${index + 1}/${total} 棒${index > 0 ? '，前面成员的回答见上方群聊记录' : ''}。`);
  }
  if (mode === 'parallel' && others.length) {
    lines.push(`本轮同时开工的还有：${others.join('、')}。你只做派给你的这项。`);
  }
  lines.push('做完直接给出结果：先写结论，再写依据。不需要 @ 别人，Hub 会把你的回答自动交回负责人。没做完就写明还差什么。');
  return lines.join('\n');
}

// 成员仍在跑、已交回部分结果的说法（#1155）。kind：cap = 到了时限的 3 倍总上限；silent = 超过时限后长时间没有新输出但仍在运行。
const nameTasks = tasks => tasks.slice(0, 5).map(t => `「${String(t).slice(0, 60)}」`).join('、') + (tasks.length > 5 ? ` 等 ${tasks.length} 项` : '');
function partialText(kind, tasks = []) {
  // #3144：说完了，但自己开的后台任务到时限仍没回来；或后台回来了，它接着答时出错。
  if (kind === 'background-late') return '后台任务都已回来，但到时限时它还在接着答，已交回已有的部分结果（见上方群聊记录），它还没答完';
  if (kind === 'background-terminal') return `说完了，但还有后台任务没回来：${nameTasks(tasks)}。它用的是终端方式，Hub 没有等，先交回了现有的回答（见上方群聊记录），这件事还没做完`;
  if (kind === 'background') {
    return tasks.length
      ? `到时限时后台任务还没回来：${nameTasks(tasks)}。已交回已有的部分结果（见上方群聊记录），它还没做完`
      : '后台任务已回来，但它接着答时出错或没收到内容，已交回已有的部分结果（见上方群聊记录），它可能还没做完';
  }
  return kind === 'silent'
    ? '超过每棒时限后长时间没有新输出，但仍在运行，已交回已有的部分结果（见上方群聊记录），它可能还没做完'
    : '到总上限仍在干活，已交回已有的部分结果（见上方群聊记录），它可能还没做完';
}

// 派工里的 @ 对不上人（#3182）：以前只在群里留一行，负责人不知道，这一轮就静悄悄结束。
function unmatchedLines(skipped, members, leaderMemberId) {
  const known = new Set(members.map(m => String(m.memberId)));
  const gone = skipped.filter(token => /^m\d+$/i.test(token) && !known.has(token.toLowerCase()));
  const other = skipped.filter(token => !gone.includes(token));
  return [
    ...(gone.length ? [`- @${gone.join('、@')} 不在群里（可能已被移除）`] : []),
    ...(other.length ? [`- @${other.join('、@')} 没对上唯一一位成员、没写要做的事，或一次派得太多`] : []),
    '现在能派的成员：', ...(rosterLines(members, leaderMemberId).length ? rosterLines(members, leaderMemberId) : ['（没有其他成员）']),
  ];
}
function unmatchedPrompt(skipped, { members = [], leaderMemberId = '', round = 1, maxRounds = DEFAULT_MAX_ROUNDS } = {}) {
  return [`【Hub 交回 · 第 ${round}/${maxRounds} 轮】这次派工没有发出去：`, ...unmatchedLines(skipped, members, leaderMemberId), '',
    round >= maxRounds ? '已到连续派工上限，请直接告诉用户哪些事没派出去。' : '请按上面的编号重新写一个派工块；没有合适的人就自己做，或告诉用户缺谁。'].join('\n');
}

function handbackPrompt(outcomes, { round = 1, maxRounds = DEFAULT_MAX_ROUNDS, skipped = [], members = [], leaderMemberId = '' } = {}) {
  const atLimit = round >= maxRounds;
  const lines = [`【Hub 交回 · 第 ${round}/${maxRounds} 轮】`];
  for (const item of outcomes) {
    // 到总上限 / 静默超宽限时仍在跑（#1155）：交回的是部分结果，不是失败。
    const open = item.residents?.length ? `；它还开着常驻的后台命令${nameTasks(item.residents)}，Hub 没有等` : '';
    if (item.partial) { lines.push(`- @${item.memberId} ${item.label}：${partialText(item.partial, item.pendingTasks)}${open}`); continue; }
    lines.push((item.ok
      ? `- @${item.memberId} ${item.label}：已交回（回答见上方群聊记录）`
      : `- @${item.memberId} ${item.label}：没有完成（${reasonText(item.reason)}）`) + open);
  }
  if (skipped.length) lines.push('', '另有派工没有发出去：', ...unmatchedLines(skipped, members, leaderMemberId));
  lines.push('');
  lines.push(atLimit
    ? `已连续派工 ${maxRounds} 轮，到达本次上限，这次不能再派工。请直接给用户汇报：完成了什么、还差什么、建议下一步；用户回话后可以继续。`
    : '请验收：要返工或做下一步，就再写一个派工块（格式同前）；已经完成，就不写派工块，直接给用户最终答复。');
  return lines.join('\n');
}

// 成员没交回时的原因：派发层给的是内部代码，小队提示与交回负责人时换成一句人话（R38）。
const REASON_TEXT = {
  // #3079：成员闲置后被休眠，派工前没能唤醒。
  member_wake_failed: '它在休眠，没能唤醒，任务没送到；可在侧栏点开它唤醒后，让负责人重新派工',
  member_wake_low_memory: '它在休眠，电脑可用内存不够，没有唤醒它，任务没送到；关掉几个不用的会话后，让负责人重新派工',
  hard_timeout: '长时间没收到它答完的信号',
  response_timeout: '长时间没收到它答完的信号',
  cli_not_ready: '它的 CLI 还没启动好，任务没送到',
  session_not_ready: '它的会话还没就绪，任务没送到',
  submission_unknown: '没能确认它收到了任务',
  send_exception: '任务发送出错',
  send_failed: '任务发送出错',
  superseded: '被新的一轮派发打断了',
  provider_aborted: '它的这一轮被中断了',
  provider_error: '它这一轮异常结束了',
  runtime_exited: '它的 CLI 已退出',
  network_interrupted: '网络连接中断',
  provider_unavailable: '模型服务暂时不可用',
  rate_limited: '请求触发限流',
  quota_exceeded: '额度已用尽',
  token_plan_quota: '套餐额度已用完，等重置',
  token_plan_quota_rerouted: '套餐额度已用完，已改走 DeepSeek API',
  auth_required: '登录或授权已失效',
  context_limit: '上下文长度超限',
  trusted_repo_required: '当前目录不在公司可信仓，被风控拦下',
  stuck: '任务可能没送到，没收到它的确认',
  submission_not_received: '没收到这条（终端没接收提交）',
  model_confirmation_timeout: '在等你确认模型，这条没有发出',
};

// 每一棒的上限（负责人 #1363 B）：负责人 20 分钟、成员 30 分钟。
const LEADER_TURN_TIMEOUT_MS = 20 * 60 * 1000;
const MEMBER_TURN_TIMEOUT_MS = 30 * 60 * 1000;

// 负责人这一棒没送到它手里（终端没接收、在等你确认模型）：停下的说明点名是谁、写清下一步（#69）。
function leaderMissText(label, reason) {
  const code = String(reason || '').trim();
  if (code === 'submission_not_received') return `负责人 ${label} 没收到这条（终端没接收提交）`;
  if (code === 'model_confirmation_timeout') return `负责人 ${label} 在等你确认模型，这条没有发出`;
  return '';
}
function leaderMissHint(reason) {
  return String(reason || '').trim() === 'model_confirmation_timeout'
    ? '点它卡片上的「打开 CLI」选好模型，再点「重新交给负责人」。'
    // 不直接重发（复审 a73433f11 P0-1）：正文还在它的输入框里，按回车就发出去了。
    // 小队已停：按回车后负责人的回答会补回卡片，但小队不会自动接着派工（#1614 P1-3，续跑留到下一版），提示里说清楚。
    : '打开负责人的 CLI：需求还在输入框里就按回车发出去，回答回来后小队不会自动续派，请再发一句「继续」；不想要了就点「重启负责人」，重启后回它一句即可继续。';
}

// 负责人的回答像是在说派活（派给、分工、交给某人、@某人），却没有派工块。
function claimsDispatch(text) {
  return /派给|派工|派活|分工|交给\s*@|已经?派|@\S/.test(String(text || ''));
}

// 负责人第一棒没写派工块：在群里说一声，免得以为已经派出去了（#69）。
function noDispatchNote(label) {
  return `负责人 ${label} 这次没有派工（回答里没有【派工·依次】或【派工·同时】块），成员都没有收到任务。需要分工的话，直接回它「请按格式派工」。`;
}
// 派发层的原因可能是内部代码（response_timeout 等）或带本地路径的异常原文：
// 认得的代码换成人话；不认得的代码、带路径的原文一律换成通用说法，不把英文代码和路径露给用户。
function reasonText(reason) {
  const raw = String(reason || '').trim();
  if (!raw) return '没有收到回答';
  if (REASON_TEXT[raw]) return REASON_TEXT[raw];
  if (/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(raw)) return '它这一轮异常结束了';
  if (/[A-Za-z]:[\\/]|(?:^|\s)\/[^\s]+\/|\\\\/.test(raw) || !/[一-鿿]/.test(raw)) return '任务派发出错';
  return raw.slice(0, 120);
}

// 成员没交回时写进群里的一行提示：写明是谁、什么原因，不让失败静默吞掉。
function memberFailureNote(label, reason) {
  return `小队成员 @${label} 的回答没能交回负责人：${reasonText(reason)}。`;
}

// 负责人收不到消息、重启会话就能接上的几类原因（R46）：CLI 退回系统终端、没启动好、进程退出、会话没就绪。
// Leader failures that a session restart fixes (R46): CLI back at the shell, not ready, exited, session not ready.
const LEADER_RESTART_CODES = new Set(['cli_not_ready', 'cli-not-ready', 'cli-exited', 'cli_exited', 'runtime_exited', 'session_not_ready']);
// 终端 CLI 与 DSH / 千问 / pi / CodeAgent serve / 原生连接各自的掉线说法（R46 审查 P1-5）。
// Disconnect wordings of the terminal CLI and the DSH / Qwen / pi / CodeAgent serve / native drivers (R46 review P1-5).
const LEADER_DOWN_RE = /CLI 已退出|(?:DSH|pi|千问)\s*(?:CLI\s*)?已退出|退出到系统终端|CLI 没有启动|会话还没就绪|未找到 .{0,20}CLI|未连接|尚未连接|连接已断开|原生连接不可用|(?:CLI|会话)\s*已关闭/;
// 负责人终端输入框里留着清不掉的旧文字（Issue #928，负责人 #1341/#1372）：CLI 还活着，但不重启就一直发不进去。
// 小队停止时按 Esc 打断，CodeAgent 把被打断的多行任务放回输入框；重发前自动清不掉时报这一类。重启换一个新终端，输入框必定是空的。
const LEADER_INPUT_RESIDUAL_RE = /codeagent-input-residual|终端输入框未能清空|终端输入框有未发送内容|尚未确认终端输入已清空/;
function leaderInputResidual(reason) { return LEADER_INPUT_RESIDUAL_RE.test(String(reason || '')); }
function leaderNeedsRestart(reason) {
  const raw = String(reason || '').trim();
  return LEADER_RESTART_CODES.has(raw) || LEADER_DOWN_RE.test(raw) || leaderInputResidual(raw);
}

// 负责人可能还在跑、或不确定收没收到（超时、粘贴卡住、提交结果不明）：不能直接再发一遍，否则同一棒会双发（R46 审查 P1-2）。
// The leader may still be running or may have received it (timeout, stuck paste, unknown submission): never resend blindly (R46 review P1-2).
const LEADER_UNCERTAIN_CODES = new Set(['hard_timeout', 'response_timeout', 'stuck', 'submission_unknown', 'unconfirmed', 'submission_not_received']);

// 负责人这一棒没接住时的接续方式：restart-resend 重启并重发；restart-only 只重启、不重发；resend 直接重发。
// How to resume a halted leader leg: restart and resend; restart only (no resend); or resend without restart.
function leaderRecoverMode(reason) {
  if (leaderNeedsRestart(reason)) return 'restart-resend';
  if (LEADER_UNCERTAIN_CODES.has(String(reason || '').trim())) return 'restart-only';
  return 'resend';
}

// 重发同一棒：按是否真的重启过说明原因，避免负责人以为是新需求。
// Resend the same leg, explaining whether the session was restarted, so it does not read as a new request.
function resumePrompt(input, { restarted = true } = {}) {
  const head = restarted
    ? '（Hub 提示：你的会话刚重启，上一条消息没有送到，下面原样重发，接着做即可。）'
    : '（Hub 提示：上一条消息你没有给出有效回答，下面原样重发一次，接着做即可。）';
  return `${head}\n\n${String(input || '')}`;
}

function dispatchNote(task) {
  const summary = String(task.task || '').split('\n')[0].slice(0, 120);
  return `负责人派给 @${task.label}：${summary}`;
}

module.exports = {
  LEADER_TURN_TIMEOUT_MS,
  MEMBER_TURN_TIMEOUT_MS,
  MEMBER_TURN_MINUTE_CHOICES,
  leaderMissText,
  leaderMissHint,
  noDispatchNote,
  claimsDispatch,
  DEFAULT_MAX_ROUNDS,
  MAX_TASKS_PER_ROUND,
  normalizeConfig,
  conflict,
  parseDispatch,
  unmatchedPrompt,
  leaderPrompt,
  memberPrompt,
  handbackPrompt,
  partialText,
  nameTasks,
  leaderNeedsRestart,
  leaderInputResidual,
  leaderRecoverMode,
  resumePrompt,
  dispatchNote,
  reasonText,
  memberFailureNote,
};
