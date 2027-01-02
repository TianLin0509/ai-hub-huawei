'use strict';
// 把 CodeAgent serve 的 HTTP + 事件流翻译成 Hub 卡片驱动（core/acp-session.js）认识的 ACP 消息。
// 事件格式按公司真机 1.2615.02.03 抓取：文字、思考、工具、权限、提问、中断。
// 本轮结束只认 serve 的 session.idle / session.error，不靠静默时长猜。
const { EventEmitter } = require('node:events');
const { SILENCE_MS, timerResumeAt } = require('./session-warning');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { projectSlugOf } = require('./codeagent-transcript-dirs');
const { parseAssistantContent, isClaudeTurnStopReasonTerminal } = require('./claude-transcript-parser');
const { isSyntheticUserEntry } = require('./synthetic-user-filter');
const { rejectsImages } = require('./company-proxy/image-rejection.cjs');

// 同一共享后台 8 张卡片一起起步时，最后一条可能只收到 202，没有消息编号，
// 随后一直没有 busy，后台消息也为空。实测等到首答仍会丢，等一轮结束立即放下一条。
// 以本代后台为界，不跨账号、进程或重启；不缓存正文、不重发。
// 原包单后台连续提交 8 路，第 8 路超过 160 秒无后台记录；间隔 800ms、等 busy、
// 等首答也都只有 7 份记录。等一轮结束再发，实测 8/8。只在此处调节同代在途上限。
const SHARED_PROMPT_LIMIT = 7;
const startingByHost = new WeakMap();
function reservePromptStart(generation, pending) {
  let pool = startingByHost.get(generation);
  if (!pool) startingByHost.set(generation, pool = { active: 0, waiting: new Set() });
  const take = () => {
    pool.active++;
    pending.releaseStart = () => {
      pending.releaseStart = null;
      pool.active--;
      pool.waiting.values().next().value?.();
    };
  };
  if (pool.active < SHARED_PROMPT_LIMIT) { take(); return null; }
  pending.ahead = pool.active;
  return new Promise(resolve => {
    const leave = () => {
      pending.ahead = 0;
      pool.waiting.delete(admit);
      pending.releaseStart = null;
    };
    const admit = () => { leave(); take(); resolve(true); };
    const cancel = () => { leave(); resolve(false); };
    pending.releaseStart = cancel;
    pool.waiting.add(admit);
  });
}

const PERMISSION_OPTIONS = [
  { optionId: 'once', name: '允许一次', kind: 'allow_once' },
  { optionId: 'always', name: '本会话都允许', kind: 'allow_always' },
  { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
];
// Windows 短路径（C:\Users\ABCDEF~1\...）传给 serve 时，会话能建但事件不进这条流（公司真机 1.2615.02.03 实测）：一律换成真实长路径。
function canonicalDir(dir) {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}
// 接回会话时后台报的编号与请求的不同（升级或重启后 CodeAgent 把同一段对话续成了新编号，#3050/#2912）：
// 只有服务端自己把「旧号」的请求答成「新号」、新号不是子 Agent（没有 parentID）、工作目录对得上，才算证明了是接续，改绑新号；
// 其余一律不绑（返回 refuse，由卡片给「重新接上」），子 Agent 和别的目录的会话绝不误接。
function judgeLoadedIdentity({ requested, body, cwd, taken }) {
  const reported = typeof body?.id === 'string' ? body.id : '';
  if (!reported || reported === requested) return { id: requested };
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(reported)) return { id: requested, refuse: 'bad-id', reported: '' };
  if (body.parentID) return { id: requested, refuse: 'subagent', reported };
  if (typeof body.directory === 'string' && body.directory && cwd && !sameDir(body.directory, cwd)) return { id: requested, refuse: 'foreign-directory', reported };
  // 新号已被另一张卡片或另一个开着的 Hub 会话占着：不绑（负责人 #4437 第 1 点）。
  const busy = typeof taken === 'function' ? taken(reported) : '';
  if (busy) return { id: requested, refuse: busy, reported };
  return { id: reported, rebound: { from: requested, why: 'server-mapped' } };
}
const HEAL_WAIT_MS = 10_000;
function isTextEvent(event, p) {
  return (event.type === 'message.part.delta' && p.field === 'text' && !!p.delta)
    || (event.type === 'message.part.updated' && p.part?.type === 'text' && !!p.part.text);
}
function sameDir(a, b) {
  const norm = d => canonicalDir(d).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}
// 精简 / 标准卡片后台可能用独立配置目录（core/codeagent-card-home.js）：这处找不到，再到「另一处」找
// （账号目录 ↔ 它的独立目录），读记录的各处（回执提取、额度看护、恢复核对、会议伴侣）不用各自改。
// 两处都有（独立目录启用前后各续写过一段）：取最全的那份（会话记录只往后追加，较大的较全；一样大取较新的；复核 P1-1）。
function locateCodeAgentTranscript(configDir, cwd, sessionId) {
  const hit = locateIn(configDir, cwd, sessionId);
  if (!configDir) return hit;
  let peer = '';
  try { peer = require('./codeagent-card-home').peerDirOf(configDir); } catch { peer = ''; }
  const other = peer ? locateIn(peer, cwd, sessionId) : null;
  if (!hit || !other) return hit || other;
  try {
    const a = fs.statSync(hit), b = fs.statSync(other);
    return b.size > a.size || (b.size === a.size && b.mtimeMs > a.mtimeMs) ? other : hit;
  } catch { return hit; }
}
function locateIn(configDir, cwd, sessionId) {
  if (!configDir || !cwd || !/^[A-Za-z0-9_-]{8,128}$/.test(String(sessionId || ''))) return null;
  const base = path.join(configDir, 'projects');
  const preferred = new Set([projectSlugOf(cwd), cwd.replace(/[^A-Za-z0-9]/g, '-')]);
  // 常用项目直接命中，恢复时无需在主进程枚举账号下的全部项目。
  for (const dir of preferred) {
    const file = path.join(base, dir, sessionId + '.jsonl');
    if (fs.existsSync(file)) return file;
  }
  let dirs;
  try { dirs = fs.readdirSync(base); } catch { return null; }
  for (const dir of dirs) {
    if (preferred.has(dir)) continue;
    const file = path.join(base, dir, sessionId + '.jsonl');
    if (fs.existsSync(file)) return file;
  }
  return null;
}
const partIndex = id => String(id || '').match(/_(\d+)$/)?.[1] ?? String(id || '');
const PENDING_TIMEOUT_MS = 30 * 60_000;
const RECOVERY_RESULT_MS = SILENCE_MS;
const UNDO_PAGE = 200;
// 发消息前订事件流失败后再试几次、隔多久（2026-12-23）。
const SUBSCRIBE_RETRIES = 2, SUBSCRIBE_RETRY_MS = 300;
const SEED_MAX_PAGES = 10;
const UNKNOWN_RESULT = '连接中断，服务端结果未知，请在后台终端查看。';
// 事件流断过之后，终态（session.idle）可能正好落在断开的空档里，重订后再也等不到（2026-11-25 / 11-27 反馈：前台一直「等待终态」，
// 后台其实早答完了）。这时改看 CodeAgent 自己写的会话记录 <配置目录>/projects/<目录>/<会话号>.jsonl（公司真机 1.2615.02.03 实测：
// serve 会话同样落这份记录，Hub 读 CodeAgent 回答也靠它的 stop_reason）。只在事件流断过或已判结果不明时才看，事件流正在出字时不看。
// After an event-stream gap the idle event may be lost; settle the turn from CodeAgent's own transcript (same file the TUI writes).
const TRANSCRIPT_POLL_MS = 5000;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_LIVE_QUIET_MS = 3000;
// 断过流的一轮收尾前按记录补正文：第一次没认出终点（记录还在写、或要等下一次核对确认），隔这么久再看一次。
const CUT_SETTLE_RETRY_MS = 1200;
const CUT_SETTLE_TRIES = 4;
// 卡片自己发的提问：记录里的提问时间不会早于发出前一刻，只留 2 秒时钟余量；终端里自己发、卡片接管的提问会先落盘，放宽到 30 秒。
const PROMPT_CLOCK_SLACK_MS = 2000;
const ADOPTED_CLOCK_SLACK_MS = 30_000;
// 接管的那一轮：serve 事件里这条用户消息的创建时间和会话记录里同一行的时间同出一个进程，相差不过几百毫秒；按它认起点，
// 不会认成前几轮的同文提问（2026-12-07 审查：只按 30 秒窗口和正文找，会命中上一轮刚答完的同一句）。
const ADOPTED_MATCH_MS = 5000;
// 工具在自己的时限内还没结果不算卡住：工具自带时限（如 Bash 的 timeout 参数）加 1 分钟宽限，没带按 10 分钟，最长 6 小时。
const TOOL_WAIT_DEFAULT_MS = 10 * 60_000;
const TOOL_WAIT_GRACE_MS = 60_000;
const TOOL_WAIT_MAX_MS = 6 * 60 * 60_000;
// 中断标记是方括号括起来的一整句（「[Request interrupted by user]」「…for tool use]」）；只认整句，工具输出里碰巧以它开头的不算
// （2026-12-07 审查 r2：用 grep 查会话记录这类工具输出会被误判成中断，把答完的一轮改判成「已中断」并暂停排队）。
const INTERRUPTED_ROW = /^\s*\[Request interrupted[^\]\n]*\]\s*$/;
// 中途被停下的标记：中断整句的用户行（元信息行、普通行都认），或停在工具上时写进工具结果的同一句（只认报错的工具结果）。
function isInterruptRow(entry) {
  if (entry?.type !== 'user' || entry.isSidechain) return false;
  const content = entry.message?.content;
  if (typeof content === 'string') return INTERRUPTED_ROW.test(content);
  if (!Array.isArray(content)) return false;
  return content.some(block => {
    if (block?.type === 'text') return INTERRUPTED_ROW.test(block.text || '');
    if (block?.type !== 'tool_result' || block.is_error !== true) return false;
    const inner = block.content;
    return INTERRUPTED_ROW.test(typeof inner === 'string' ? inner : Array.isArray(inner) ? inner.map(part => part?.text || '').join('') : '');
  });
}
// serve 消息的创建时间：毫秒数或时间串；看着像秒的按秒换算。
function messageCreatedAt(info) {
  const t = info?.time?.created;
  const n = typeof t === 'number' ? t : Date.parse(t);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}
const squash = text => String(text || '').replace(/\s+/g, '');
// 会话记录里一条用户行的原文（不管是不是系统插入的）；工具结果行返回空。
function transcriptUserText(entry) {
  if (entry?.type !== 'user' || entry.isSidechain) return '';
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some(block => block?.type === 'tool_result')) return '';
  return content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n');
}
// 会话记录里一条用户提问的正文；工具结果、系统插入的元信息不算提问。
function transcriptPromptText(entry) {
  if (entry?.type !== 'user' || entry.isMeta || entry.isSidechain) return '';
  // Stop hook 反馈行（有的版本不带 isMeta）、中断标记行（不一定含 by user）也不是提问：不然接管轮、恢复时倒着找起点会
  // 把它当成「对不上的新提问」停下，答完的一轮认不出（Antigravity 复核 P1-2，活体探针复现）。
  if (isStopHookFeedback(entry) || isInterruptRow(entry)) return '';
  const text = transcriptUserText(entry);
  // 后台任务通知、斜杠命令回显等 CLI 自己写的 user 行不是提问，不能挡住本轮提问的匹配。
  return text && isSyntheticUserEntry(entry, text) ? '' : text;
}
// CodeAgent 每答完一轮都在会话记录里写一行 {type:'system', subtype:'stop_hook_summary'}（公司真机 1.2615.02.05，2026-12-07 黄区实测）。
// 它是「这一轮答完了」的标记：之后若马上出现后台任务通知、再跑一轮，那是 CodeAgent 自己续跑的下一轮。
// 新版本还会在轮末写 {type:'system', subtype:'turn_duration'}，同样当「答完」标记认。
const isTurnEndMark = entry => entry?.type === 'system' && (entry.subtype === 'stop_hook_summary' || entry.subtype === 'turn_duration');
// Stop hook 拦下了结束：CodeAgent 写一条「Stop hook feedback」用户行，接着往下答——前面那个「答完」标记不算这一轮的终点。
const isStopHookFeedback = entry => entry?.type === 'user' && /^\s*Stop hook feedback/i.test(transcriptUserText(entry));
// 回答之后紧跟一条新的用户行（新提问、后台任务通知；不是工具结果、Stop hook 反馈、中断标记）：这一轮到此为止，后面是下一轮
// （2026-12-07 审查：缺「答完」标记时会越过去拿下一轮的回答收尾）。
// 轮中自动压缩写的摘要行（isCompactSummary）是本轮的延续，不是新一轮（复核 855536537 P1-1）。
const isNewTurnRow = entry => entry?.type === 'user' && !entry.isMeta && !entry.isCompactSummary && !!transcriptUserText(entry) && !isStopHookFeedback(entry) && !isInterruptRow(entry);
// 接管轮的正文比对：短句（「继续」「1」）要从头对上，长句才按包含算——短词按包含会命中后台任务通知里的 XML。
const promptMatches = (text, want) => { const have = squash(text); return want.length >= 12 ? have.includes(want) : have.startsWith(want); };
const isApiErrorRow = (entry, text) => entry.isApiErrorMessage || (entry.message?.model === '<synthetic>' && /^\s*API Error/i.test(text));
function transcriptEntries(lines) {
  const entries = [];
  for (const line of lines) {
    if (!line || (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('stop_hook_summary') && !line.includes('turn_duration'))) continue;
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isSidechain) continue;
    if (entry?.type === 'user' || entry?.type === 'assistant' || isTurnEndMark(entry)) entries.push(entry);
  }
  return entries;
}
// 这一轮在会话记录里的起点。卡片自己发的：最后一条真实提问，时间、正文都对得上。
// 卡片接管的（终端里用户自己发的话、CodeAgent 收到后台任务通知后自己续跑）：起点可能是一条系统插入的用户行（<task-notification>），
// 按正文找最近一条对得上的（2026-12-07：以前只认真实提问，续跑那一轮永远收不了尾，卡片一直「进行中」）。
// 认的时候守两条边界（2026-12-07 审查）：有 serve 给的消息创建时间就按它对时间；往前找的路上遇到一条对不上的真实提问就停——
// 再往前对得上的都是更早几轮的，宁可认不出（照原来的「结果未知」处理）也不拿上一轮的回答收尾。
function transcriptTurnStart(entries, { startedAt, promptText, adopted = false, adoptedAt = 0, forward = false }) {
  const want = squash(promptText).slice(0, 200);
  if (adopted) {
    if (!want) return -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== 'user' || entry.isMeta) continue;
      const text = transcriptUserText(entry);
      if (!text) continue;
      const at = Date.parse(entry.timestamp);
      if (!promptMatches(text, want)) {
        if (transcriptPromptText(entry).trim()) return -1;
        continue;
      }
      if (adoptedAt) {
        if (Math.abs(at - adoptedAt) <= ADOPTED_MATCH_MS) return i;
        if (at < adoptedAt - ADOPTED_MATCH_MS) return -1;
        continue;
      }
      return at >= startedAt - ADOPTED_CLOCK_SLACK_MS ? i : -1;
    }
    return -1;
  }
  // 只读了发出之后新写的那段（forward）：正序找第一条对得上的提问——断线期间终端里又发了新提问，也不会把它当成本轮起点。
  if (forward && want) {
    for (let i = 0; i < entries.length; i++) {
      const text = transcriptPromptText(entries[i]).trim();
      if (text && squash(text).includes(want) && Date.parse(entries[i].timestamp) >= startedAt - PROMPT_CLOCK_SLACK_MS) return i;
    }
    return -1;
  }
  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) { if (transcriptPromptText(entries[i]).trim()) { start = i; break; } }
  if (start < 0) return -1;
  const asked = Date.parse(entries[start].timestamp);
  if (!(asked >= startedAt - PROMPT_CLOCK_SLACK_MS)) return -1;
  if (want && !squash(transcriptPromptText(entries[start])).includes(want)) return -1;
  return start;
}
// 会话记录里这一轮最近在跑的工具（按会话记录跟进时给「正在等 X」提示用）：最后一个还没有结果的 tool_use。
function transcriptRunningTool(tail) {
  const done = new Set();
  for (const entry of tail) {
    if (entry.type !== 'user' || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) if (block?.type === 'tool_result' && block.tool_use_id) done.add(block.tool_use_id);
  }
  for (let i = tail.length - 1; i >= 0; i--) {
    const entry = tail[i];
    if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
    const uses = entry.message.content.filter(block => block?.type === 'tool_use' && block.id);
    for (let j = uses.length - 1; j >= 0; j--) {
      const use = uses[j];
      if (done.has(use.id)) continue;
      const timeout = Number(use.input?.timeout);
      return { id: use.id, name: String(use.name || '工具').slice(0, 40), startedAt: Date.parse(entry.timestamp) || 0,
        ...(Number.isFinite(timeout) && timeout >= 1000 ? { timeoutMs: Math.min(timeout, TOOL_WAIT_MAX_MS) } : {}) };
    }
  }
  return null;
}
// 从会话记录判断「这一轮」到哪了。起点认不出返回 null（照原来的「结果未知」处理）。
// 起点之后第一条带终态 stop_reason 的回答，若紧跟「答完」标记、或就是最后一行，就是这一轮的终点：
//   有正文 → completed（按 message.id 收齐正文块）；没有正文但有「答完」标记 → completed（不补正文）；模型接口报错 → failed。
// 中途被停下（后台终端里按停止、别处中断）：CodeAgent 写一条「[Request interrupted…」元信息行，这一轮到此为止 → interrupted
// （2026-12-07 审查 P0：以前不认这一行，断线时收不到 serve 的空闲事件，卡片就一直「进行中」，排队的消息也发不出去）。
// 还没到终点 → { status: 'running' }：说明会话记录确实在记这一轮，卡片可以接着按它跟进。
// 接管的那一轮，终点早于卡片接管前一刻的，是更早一轮的，不认。
// Returns null unless this turn's start is found; 'running' while it is still in progress.
function promptTurnOutcome(lines, { startedAt, promptText, adopted = false, adoptedAt = 0, forward = false }) {
  const entries = transcriptEntries(lines);
  const start = transcriptTurnStart(entries, { startedAt, promptText, adopted, adoptedAt, forward });
  if (start < 0) return null;
  const tail = entries.slice(start + 1);
  const older = entry => adopted && Date.parse(entry.timestamp) < startedAt - PROMPT_CLOCK_SLACK_MS;
  for (let i = 0; i < tail.length; i++) {
    const entry = tail[i];
    if (entry.type === 'user') {
      if (isInterruptRow(entry)) return older(entry) ? null : { status: 'interrupted', id: entry.uuid || '' };
      // 还没认到本轮终点，就出现了一条新的真实提问：本轮其实已经结束、只是记录里没写终点（或这段没读全）。
      // 认不出就不收尾，不能越过去拿下一轮的回答或中断来结算本轮（2026-12-07 审查 r2）。
      if (!isStopHookFeedback(entry) && transcriptPromptText(entry).trim()) return null;
      continue;
    }
    if (entry.type !== 'assistant') continue;
    const message = entry.message || {};
    const text = parseAssistantContent(message.content).text || '';
    // 同一条回答拆成的几行之后的第一行（不切数组：长轮里每条回答都切一次，核对一次能占主进程上百毫秒）。
    let j = i + 1;
    while (j < tail.length && message.id && tail[j].type === 'assistant' && tail[j].message?.id === message.id) j++;
    const next = tail[j];
    const lastRow = !next;
    // 回答后面只剩「答完」标记或什么都没有：Stop hook 可能还在跑、反馈行还没写进来——先记下，下一次核对记录没变才按它收尾。
    const tentative = !isNewTurnRow(next) && !tail.slice(j).some(row => !isTurnEndMark(row));
    // 「答完」标记后面紧跟 Stop hook 的反馈：被拦下接着答，不是终点。
    const marked = (isTurnEndMark(next) && !isStopHookFeedback(tail.slice(j + 1).find(row => !isTurnEndMark(row)))) || isNewTurnRow(next);
    if (isApiErrorRow(entry, text)) {
      if (marked || lastRow) return older(entry) ? null : { status: 'failed', id: entry.uuid || '', error: text.trim().slice(0, 300) || 'CodeAgent 模型接口报错', ...(tentative ? { tentative } : {}) };
      continue;
    }
    if (!isClaudeTurnStopReasonTerminal(message.stop_reason)) continue;
    if (!(marked || lastRow)) continue;
    if (older(entry)) return null;
    // 同一条回答可能拆成几行（每个内容块一行），按 message.id 收齐正文块。
    const rows = message.id ? tail.filter(row => row.type === 'assistant' && row.message?.id === message.id) : [entry];
    const blocks = rows.flatMap(row => (Array.isArray(row.message?.content) ? row.message.content : [{ type: 'text', text: row.message?.content }])
      .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim()).map(block => block.text.replace(/\r\n/g, '\n')));
    // 最后一行、还没写「答完」标记、又没有正文：可能还在写，先不认。
    if (!blocks.length && !marked) continue;
    const stopReason = ['end_turn', 'stop_sequence'].includes(message.stop_reason) ? 'end_turn' : message.stop_reason;
    return { status: 'completed', id: entry.uuid || message.id || '', stopReason, blocks, ...(tentative ? { tentative } : {}) };
  }
  const lastAt = tail.reduce((max, row) => Math.max(max, Date.parse(row.timestamp) || 0), 0);
  return { status: 'running', tool: transcriptRunningTool(tail), lastAt, rows: tail.length };
}

function answerFromTranscript(rows) {
  const items = [];
  // Stop hook 拦下结束：之前的初稿已作废，群聊只要拦下后的回答（与卡片 blocks 一致，审查 8d107edec-1）。
  for (const row of rows.slice(rows.findLastIndex(row => isStopHookFeedback(row)) + 1)) {
    if (row.type !== 'assistant' || row.isApiErrorMessage || row.message?.model === '<synthetic>') continue;
    const { content, stop_reason: stopReason } = row.message || {};
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }];
    let recordedTool = false;
    for (const block of blocks) {
      if (block?.type === 'tool_use') {
        items.push({ type: 'acpTool' });
        recordedTool = true;
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        items.push({ type: 'agentMessage', text: block.text.replace(/\r\n/g, '\n') });
      }
    }
    if (stopReason === 'tool_use' && !recordedTool) items.push({ type: 'acpTool' });
  }
  return require('./acp-session').answerFromItems(items);
}
// 从会话记录尾部判断「这一轮」是否已经结束：最后一条真实提问必须是本轮发的（时间、正文都对得上），
// 它之后的最后一条记录是带终态 stop_reason 且有正文的回答，或模型接口报错。认不出就返回 null，继续按原来的「结果未知」处理。
// 「答完」标记（stop_hook_summary / turn_duration）也收进来，供判断待确认、Stop hook 拦下用（12-08 负责人 #367）。
// Returns null unless the last real prompt is this turn's and is followed by a terminal answer or an API error row.
function createTranscriptTurnReader({ startedAt, promptText, adopted = false, userMessageIds = [], requireTranscriptIdentity = false, verifiedBase = false, uuidOnly = false }) {
  const entries = [];
  const exact = userMessageIds.length > 0;
  const scopedById = uuidOnly || (exact && requireTranscriptIdentity);
  const matchesId = entry => uuidOnly ? userMessageIds.includes(entry.uuid)
    : [entry.uuid, entry.message?.id, entry.id].some(id => userMessageIds.includes(id));
  let inScope = !scopedById;
  let nextUser = false, otherUser = false;
  // 停止后 CodeAgent 那一轮没立刻停住、还在往记录里续写时，新问题的用户行会夹在中间，旧轮续写的行按位置落在新用户行之后，
  // 被当成新问题的回答（真机 SF1 串轮）。照旧按位置读，只剔除「有确凿父链证据属于旧轮」的行：它的父行是本轮用户行之前出现的行，
  // 或是已经剔除的行，或和本轮用户行挂在同一个父行下（和新问题并排、不是它的下文：旧轮行写在本轮起点之前、读不到时也认得出）。
  // 父键缺失、为 null、或指向没见过的行，一律照旧放行（宁可放行、不可错杀：正向按链收录一漏就是整轮丢回答，
  // 复核 855536537 P1-2）。轮中自动压缩的 compact_boundary 父键为 null、用 logicalParentUuid 接回（P1-1）。
  // 认不出的（比如旧轮续写挂在本轮用户行下面）这一层挡不住，靠停止后等 serve 真停下再发下一条（dispatcher）。
  const parentOf = row => row.parentUuid || row.parent_uuid || row.logicalParentUuid || null;
  let before = null, oldRows = null, anchorParent = null;
  const addLine = line => {
    if (!line) return;
    let early = null;
    if (scopedById && (line.includes('"uuid"') || line.includes('"parentUuid"') || line.includes('"parent_uuid"'))) {
      try { early = JSON.parse(line); } catch { early = null; }
      if (early && !oldRows) { if (early.uuid) (before ||= new Set()).add(early.uuid); }
      // 新的真人提问永远不是旧轮续写，不剔除（复核 e4467564a P2-1）；只带父键、自己没有 uuid 的续写行也要剔除（P2-2）。
      else if (early && !matchesId(early) && !transcriptPromptText(early).trim()) {
        const parent = parentOf(early);
        if (parent && (before?.has(parent) || oldRows.has(parent) || parent === anchorParent)) { if (early.uuid) oldRows.add(early.uuid); return; }
      }
    }
    if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('stop_hook_summary') && !line.includes('turn_duration')) return;
    let entry = early;
    if (!entry) { try { entry = JSON.parse(line); } catch { return; } }
    if (entry?.isSidechain || !(['user', 'assistant'].includes(entry?.type) || isTurnEndMark(entry))) return;
    // 本轮之后 CodeAgent 收到后台任务通知、自己续跑的下一轮（isNewTurnRow，同主线口径）也是边界：
    // 不把续跑那一轮的回答串进本轮，也不因续跑还没答完把本轮当成「进行中」（审查 P1-1）。
    if (uuidOnly && entries.length && inScope && isNewTurnRow(entry) && !transcriptPromptText(entry).trim()) {
      nextUser = true;
      inScope = false;
      return;
    }
    if (scopedById && transcriptPromptText(entry).trim()) {
      if (uuidOnly && entries.length) {
        nextUser = true;
        inScope = false;
        return;
      }
      if (matchesId(entry)) {
        entries.length = 0; inScope = true;
        if (scopedById) { oldRows = new Set(); before?.delete(entry.uuid); anchorParent = parentOf(entry); }
      }
      else { inScope = false; otherUser = true; }
    }
    if (inScope) entries.push(entry);
  };
  const read = () => {
    const unmatched = { userMatched: false, outcome: null, nextUser: uuidOnly && verifiedBase && otherUser };
    if (uuidOnly && (!exact || !entries.length)) return unmatched;
    if (!exact && requireTranscriptIdentity && (!verifiedBase || adopted
        || entries.filter(entry => transcriptPromptText(entry).trim()).length !== 1)) return unmatched;
    let start = -1, end = entries.length;
    for (let i = entries.length - 1; i >= 0; i--) {
      const text = transcriptPromptText(entries[i]);
      if (!text.trim()) continue;
      if (!exact || matchesId(entries[i])) {
        start = i;
        break;
      }
      end = i;
    }
    if (start < 0) return unmatched;
    const asked = Date.parse(entries[start].timestamp);
    if (!(asked >= startedAt - (adopted ? ADOPTED_CLOCK_SLACK_MS : PROMPT_CLOCK_SLACK_MS))) return unmatched;
    const recordedPrompt = squash(transcriptPromptText(entries[start]));
    if (!exact && requireTranscriptIdentity && (!recordedPrompt || recordedPrompt !== squash(promptText))) return unmatched;
    const want = exact || requireTranscriptIdentity ? '' : squash(promptText).slice(0, 200);
    if (want && !recordedPrompt.includes(want)) return unmatched;
    const followedByPrompt = nextUser || end < entries.length;
    return { userMatched: true, nextUser, outcome: transcriptAnswerOutcome(entries.slice(start + 1, end), exact, requireTranscriptIdentity, followedByPrompt) };
  };
  return { addLine, read };
}

// 群聊卡片这一轮绑了 CodeAgent 用户消息身份（A 线）：按身份认起点；其余照主线按提问正文认。
function transcriptTurnOutcome(lines, options) {
  if (!(options.requireTranscriptIdentity || options.uuidOnly || options.userMessageIds?.length)) return promptTurnOutcome(lines, options);
  const reader = createTranscriptTurnReader(options);
  for (const line of lines) reader.addLine(line);
  return reader.read().outcome;
}

// 群聊卡片这一轮的终点按「下一条真提问之前的最后一条记录」认（A 线规则），再按主线口径补三样（12-08 负责人 #367）：
//   起点之后出现中断行 → interrupted；
//   最后一条回答后面只剩「答完」标记或什么都没有（后面没有下一条真提问）→ 带 tentative，下一次核对记录没变才收尾，
//   这期间 Stop hook 若拦下结束、写进反馈行，最后一条就成了反馈行 → 按进行中继续等拦下后的回答；
//   还没到终点（最后一条是工具结果、反馈行，或回答的 stop_reason 不是终态）→ running，照主线报进度。
function transcriptAnswerOutcome(tail, exact, requireTranscriptIdentity, followedByPrompt = false) {
  const interrupt = tail.find(entry => entry.type === 'user' && isInterruptRow(entry));
  if (interrupt) return { status: 'interrupted', id: interrupt.uuid || '' };
  let k = tail.length - 1;
  while (k >= 0 && isTurnEndMark(tail[k])) k--;
  const last = tail[k];
  if (!last) return null;
  const tentative = followedByPrompt ? {} : { tentative: true };
  const running = () => followedByPrompt ? null : { status: 'running', tool: transcriptRunningTool(tail),
    lastAt: tail.reduce((max, row) => Math.max(max, Date.parse(row.timestamp) || 0), 0), rows: tail.length };
  if (last.type !== 'assistant') return running();
  const message = last.message || {};
  const lastText = parseAssistantContent(message.content).text || '';
  if (last.isApiErrorMessage || (message.model === '<synthetic>' && /^\s*API Error/i.test(lastText))) {
    return { status: 'failed', id: last.uuid || '', error: lastText.trim().slice(0, 300) || 'CodeAgent 模型接口报错', ...tentative };
  }
  if (!isClaudeTurnStopReasonTerminal(message.stop_reason)) return running();
  if (!exact && !lastText.trim()) return null;
  // 同一条回答可能拆成几行（每个内容块一行），按 message.id 收齐正文块。
  const rows = message.id ? tail.filter(entry => entry.type === 'assistant' && entry.message?.id === message.id) : [last];
  const blocks = rows.flatMap(entry => (Array.isArray(entry.message?.content) ? entry.message.content : [{ type: 'text', text: entry.message?.content }])
    .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim()).map(block => block.text.replace(/\r\n/g, '\n')));
  // 最后一行没有正文、后面也还没写「答完」标记（也没有下一条真提问）：可能还在写，先按进行中（同主线口径，审查 P1-4）。
  if (!blocks.length && k === tail.length - 1 && !followedByPrompt) return running();
  const stopReason = ['end_turn', 'stop_sequence'].includes(message.stop_reason) ? 'end_turn' : message.stop_reason;
  const outcome = { status: 'completed', id: last.uuid || message.id || '', stopReason, blocks, ...tentative };
  if (exact || requireTranscriptIdentity) outcome.answerText = answerFromTranscript(tail);
  return outcome;
}

// 回答用量：assistant 的 message.updated 带 tokens{input,output,reasoning,cache{read,write}}（真机 2026-12-04 探测确认）。
// input 按 opencode 系口径不含缓存（与 Claude usage 的 input_tokens 同口径，缓存读写另列）；没有这个字段、或整轮全为 0 时返回 null，卡片不显示 token 与缓存（不显示 0 或估算值）。
// Per-message token snapshot from serve; absent or all-zero usage yields null so the card shows nothing.
function messageTokens(info) {
  const t = info?.tokens;
  if (!t || typeof t !== 'object') return null;
  const ok = v => Number.isSafeInteger(v) && v >= 0;
  const n = v => (ok(v) ? v : 0);
  // hasCache：serve 真的报了缓存读写才算（缺字段不等于 0，卡片整项不显示缓存）。
  const hasCache = t.cache && typeof t.cache === 'object' && (ok(t.cache.read) || ok(t.cache.write)) ? 1 : 0;
  return { input: n(t.input), output: n(t.output), reasoning: n(t.reasoning), cacheRead: n(t.cache?.read), cacheWrite: n(t.cache?.write), hasCache };
}
function turnTokenUsage(byMessage) {
  const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, hasCache: 0 };
  for (const t of byMessage?.values?.() || []) for (const k of Object.keys(sum)) sum[k] += t[k] || 0;
  if (![sum.input, sum.output, sum.reasoning, sum.cacheRead, sum.cacheWrite].some(Boolean)) return null;
  return { inputTokens: sum.input, outputTokens: sum.output, reasoningTokens: sum.reasoning,
    ...(sum.hasCache ? { cacheReadTokens: sum.cacheRead, cacheWriteTokens: sum.cacheWrite } : {}) };
}

function userText(info) {
  const content = info?.payload?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some(block => block?.type === 'tool_result')) return '';
  return content.filter(block => block?.type === 'text').map(block => block.text || '').join('');
}

// 工具按类型归一（Lite 体验补齐 toolDisplay）：serve 的工具名与参数字段有两种写法（Claude 式 Edit/file_path/old_string，
// 也可能是 edit/filePath/oldString），只认这两种里实际出现的字段，没有的不编。归一后卡片沿用 Claude 卡片的 diff、改动文件标签、待办清单。
// Normalise serve tool parts to the Claude tool shapes the card renderer already understands; absent fields stay absent.
const TOOL_NAMES = { edit: 'Edit', multiedit: 'MultiEdit', write: 'Write', bash: 'Bash', read: 'Read', grep: 'Grep', glob: 'Glob',
  todowrite: 'TodoWrite', task: 'Task', webfetch: 'WebFetch', websearch: 'WebSearch', ls: 'LS', list: 'LS', notebookedit: 'NotebookEdit' };
const ACP_KIND = { Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit', Bash: 'execute', Read: 'read', LS: 'read',
  Grep: 'search', Glob: 'search', WebFetch: 'fetch', WebSearch: 'fetch', Task: 'think', TodoWrite: 'think' };
const pick = (input, ...keys) => { for (const key of keys) if (typeof input?.[key] === 'string') return input[key]; return undefined; };
function normalizeTool(part) {
  const name = TOOL_NAMES[String(part?.tool || '').toLowerCase()];
  if (!name) return null;
  const input = part.state?.input && typeof part.state.input === 'object' ? part.state.input : {};
  const out = {};
  const set = (key, value) => { if (value !== undefined) out[key] = value; };
  set('file_path', pick(input, 'file_path', 'filePath', 'filepath', 'path'));
  if (name === 'Edit') { set('old_string', pick(input, 'old_string', 'oldString')); set('new_string', pick(input, 'new_string', 'newString')); }
  if (name === 'MultiEdit' && Array.isArray(input.edits)) out.edits = input.edits.map(e => ({ old_string: pick(e, 'old_string', 'oldString') ?? '', new_string: pick(e, 'new_string', 'newString') ?? '' }));
  if (name === 'Write') set('content', pick(input, 'content'));
  if (name === 'Bash') { set('command', pick(input, 'command')); set('description', pick(input, 'description')); }
  if (name === 'Grep' || name === 'Glob') set('pattern', pick(input, 'pattern'));
  if (name === 'Task') { set('description', pick(input, 'description')); set('subagent_type', pick(input, 'subagent_type', 'subagentType')); }
  if (name === 'WebFetch' || name === 'WebSearch') { set('url', pick(input, 'url')); set('query', pick(input, 'query')); }
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    out.todos = input.todos.filter(t => t && typeof t === 'object').slice(0, 100).map(t => ({ content: String(t.content || ''),
      status: ['completed', 'in_progress', 'pending'].includes(t.status) ? t.status : 'pending', ...(typeof t.activeForm === 'string' ? { activeForm: t.activeForm } : {}) }));
  }
  // 改动类工具缺了路径或改动正文就不当改动展示，免得画出空 diff。
  const partial = (name === 'Edit' && (out.file_path === undefined || out.old_string === undefined || out.new_string === undefined))
    || (name === 'Write' && (out.file_path === undefined || out.content === undefined));
  return { name, kind: ACP_KIND[name] || 'other', input: out, ...(partial ? { partial: true } : {}) };
}

function toolTitle(part) {
  const input = part.state?.input || {};
  const hint = input.description || input.command || input.file_path || input.filepath || input.path || input.pattern || input.query || '';
  return hint ? `${part.tool} · ${String(hint).slice(0, 120)}` : String(part.tool || '工具');
}

// 按 serve 模型清单认一个模型名（启动与中途换模型共用）：同一 id 挂多条线路时按 id 去重（取清单里靠前的那条），
// 先按 id、再按显示名做精确、规范化、目录别名、等价写法匹配；allowSimilar 时再退到同版本相近名。
// 返回 { entries, found, near, hit }：found.index 指向 entries，hit 是认出的清单条目（认不出为 null）。
function matchCatalogModel(models, want, { allowSimilar = false } = {}) {
  let name = String(want || '').trim();
  const key = value => String(value || '').toLowerCase();
  let list = Array.isArray(models) ? models.filter(m => m && m.id) : [];
  // 「供应商/名字」写法（菜单 Custom 组的样子）：前缀是清单里真有的线路时，先限定到这条线路再认，免得同一 id 挂多条线路时去重后落到别的线路（审查 P1）。
  const slash = name.lastIndexOf('/');
  if (slash > 0) {
    const prefix = key(name.slice(0, slash));
    const routed = list.filter(m => key(m.provider) === prefix || key(m.provider).split('/')[0] === prefix);
    if (routed.length && !list.some(m => key(m.id) === key(name))) { list = routed; name = name.slice(slash + 1); }
  }
  const entries = list.filter((m, i) => list.findIndex(x => key(x.id) === key(m.id)) === i);
  const match = require('./model-name-match');
  const catalog = entries.map(m => ({ id: m.id, label: m.label }));
  const ids = entries.map(m => m.id), labels = entries.map(m => m.label || m.id);
  // 先在 id 与显示名里找完全相同（不分大小写）的唯一一条，再走规范化、别名、等价写法：不让 id 的规范化命中盖过显示名的精确命中（审查 P1）。
  const exactIn = names => { const hits = names.map((n, i) => key(n) === key(name) ? i : -1).filter(i => i >= 0); return hits.length === 1 ? hits[0] : -1; };
  let found = { index: -1, kind: 'none' };
  for (const names of [ids, labels]) {
    const index = exactIn(names);
    if (index >= 0) { found = { index, name: names[index], kind: 'exact' }; break; }
  }
  if (found.index < 0) found = match.resolveName(name, ids, { catalog });
  if (found.index < 0) found = match.resolveName(name, labels, { catalog });
  let near = null;
  if (found.index < 0 && allowSimilar) {
    near = match.resolveName(name, ids, { catalog, allowSimilar: true });
    if (near.index < 0 && near.kind !== 'ambiguous') {
      const byLabel = match.resolveName(name, labels, { catalog, allowSimilar: true });
      if (byLabel.index >= 0 || byLabel.kind === 'ambiguous') near = byLabel;
    }
    if (near.index >= 0) found = near;
  }
  return { entries, found, near, hit: found.index >= 0 ? entries[found.index] : null };
}

function retryAfterHint(value) {
  return value && /^(?:\d{1,7}|[A-Za-z]{3}, \d\d [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT)$/.test(value)
    ? '\nRetry-After: ' + value : '';
}

class CodeAgentServeClient extends EventEmitter {
  constructor({ host, cwd, model = '', provider = '', permissionMode = 'bypassPermissions', title = '', systemPrompt = '', liteParity = null, guardChildren = false, childQuestions = false, prefetchProvider = false, resumeId = null, dropImagesOnReject = false, meetingLane = false }) {
    super();
    // 卡片会话明确拒图时，本轮去掉图片重发一次。会议伴侣另有截图提示。
    this.dropImagesOnReject = dropImagesOnReject === true;
    this.meetingLane = meetingLane;
    // guardChildren：true = 这台 serve 只给本会话用（卡片成员），别的会话都算它的子 Agent；
    // 'tracked' = 多个会话共用一台 serve，只把按父子关系认出来的子 Agent（含孙一级）归到本会话。
    this.guardChildren = guardChildren === true || guardChildren === 'tracked';
    this.guardTracked = guardChildren === 'tracked';
    // childQuestions：无人值守的自动派活会话走普通卡片（没有成员守卫）：只把按父子关系认出来的子 Agent 的提问交本会话（会话直接拒），
    // 不代答子 Agent 的工具权限；同台共享 serve 上别的会话不受影响（2026-12-17，审查 P1-2）。
    this.childQuestions = childQuestions === true && !this.guardChildren;
    this.liteParity = require('./codeagent-lite-parity').normalizeLiteParity(liteParity);
    this.children = new Map();
    // 供应商可能带分组后缀（providerId/group）：serve 只认 providerId。
    // 远程主机（SSH 试点）的目录在服务器上：不做本机长路径转换，原样给 serve。
    Object.assign(this, { host, cwd: host?.remote ? String(cwd || '') : canonicalDir(cwd), model, provider: String(provider || '').split('/')[0], permissionMode, title, systemPrompt });
    // 调用方给的原始模型名（可能是显示名）：_resolveProvider 认成 id 后 model 会变，启动时据此判断是否已按同一名字认过。
    this.requestedModel = model;
    this.query = '?directory=' + encodeURIComponent(this.cwd);
    this.prefetchProvider = prefetchProvider;
    this.resumeId = resumeId;
    this.sessionId = null;
    this.incoming = new Map();
    this.pending = null;
    this.parts = new Map();
    this.toolsSeen = new Set();
    this.completedTools = new Set(); // 成功上报去重，跨轮次保留
    this.activeTools = new Set();    // 已开始但未收到结束事件的调用
    this.endedBackgroundTasks = new Map();
    this.backgroundTasks = new Map(); // run_in_background 启动后尚未结束的后台任务
    this.sessionCrons = new Map();    // CronCreate 创建的会话级定时任务
    this.userMessages = new Set();
    this.sse = null;
    this.closed = false;
    this.busyWithoutPrompt = false;
    this.pendingTimeoutMs = PENDING_TIMEOUT_MS;
    this.messageIds = new Set();
    this.round = 0;
    this.recoveryResultMs = RECOVERY_RESULT_MS;
    this.snapshotRequired = false;
    this.deltaReady = new Set();
    this.transcriptPollMs = TRANSCRIPT_POLL_MS;
    this.liveQuietMs = TRANSCRIPT_LIVE_QUIET_MS;
    this.transcriptFile = null;
    this.onHostExit = error => this.fail(error);
  }
  get proc() { return this.host?.pid ? { pid: this.host.pid } : null; }

  async start() {
    await this.host.ensure();
    // 等宿主期间连接已被关掉（启动中取消）：不再订阅、不当启动成功（复核 d97355388 P1-1 ③）。
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    this.host.on('exit', this.onHostExit);
    this.retirement = this.host.retirement;
    const releasing = this.retirement?.track(this);
    if (releasing) {
      await releasing;
      if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    }
    // Independent read while SSE opens. A new session still waits for subscription.
    // Consume once on this client only. Never carry a catalog across accounts.
    // 恢复已有会话时，先把独立的元信息查询和事件流握手重叠。
    // 本连接只用一次。等事件流就绪后再取历史，读完前不接受任何会话的事件。
    if (this.resumeId && !this.resumeRead) {
      // 后台用独立配置目录时，CodeAgent 只在它自己的会话记录目录里找：启用前建的会话先复制一份过去，归档了的挪回来（core/codeagent-card-home.js）。
      if (!this.host?.remote && this.host?.runConfigDir && this.host?.configDir) {
        try { require('./codeagent-card-home').ensureResumable({ configDir: this.host.configDir, runDir: this.host.runConfigDir, cwd: this.cwd, sessionId: this.resumeId, dataDir: this.host.dataDir || '' }); }
        catch (error) { console.warn('[codeagent-serve] 恢复前准备会话记录失败：' + (error?.code || error?.message)); }
      }
      this.resumeRead = this.call('GET', `/api/v2/session/${encodeURIComponent(this.resumeId)}${this.query}`).catch(() => null);
    } else if (this.model && !this.providerRead && (this.prefetchProvider && !this.provider
      // 线路已定、普通 id：新建会话要核线路（_checkRoute），清单在连接阶段就先读，和事件流握手重叠，不拖首条消息。
      || this.provider && /^[A-Za-z0-9][A-Za-z0-9._-]{0,163}$/.test(this.model))) {
      this.providerRead = this.call('GET', '/api/v2/config/providers').catch(() => null);
    }
    await this._subscribe();
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    return { agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } };
  }
  call(method, pathname, body, timeoutMs = 20000) {
    // 共享 serve 有新请求：低开销模式下若正节能调度，先同步恢复全速（core/codeagent-serve-host.js noteActivity）。
    try { this.host?.noteActivity?.(); } catch { /* 不影响请求 */ }
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    return new Promise(resolve => {
      const req = http.request({ host: '127.0.0.1', port: this.host.port, path: pathname, method, timeout: timeoutMs,
        headers: { Authorization: `Bearer ${this.host.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* 部分接口只回空文本 */ }
          // 只透传 429 的标准等待时间，不保存其他响应头。
          const retryAfter = res.statusCode === 429 && res.headers['retry-after'];
          resolve({ status: res.statusCode, text, json, ...(retryAfter && { retryAfter }) });
        });
        res.on('error', error => resolve({ status: 0, text: error.message, json: null }));
      });
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', error => resolve({ status: 0, text: error.message, json: null, connectError: error.syscall === 'connect' }));
      if (data) req.write(data);
      req.end();
    });
  }
  // 事件流断开了就按当前代次重订（停止确认要等新状态事件，断着收不到）。
  ensureEvents() {
    if (this.closed || this.sse) return Promise.resolve(true);
    return this._subscribe(this.round).then(() => true, () => false);
  }
  // 断线恢复用：等待重连的空档里新消息可能已自己订好（或正在订）当前代次的事件流，直接用它；再订一次会把它掐掉。
  resubscribe() {
    const own = this.subscription;
    if (this.sse && own?.req === this.sse && own.round === this.round && !this.closed) return own.ready;
    return this._subscribe();
  }
  _subscribe(round = this.round) {
    if (this.closed) return Promise.reject(new Error('CodeAgent serve 连接已关闭'));
    const previous = this.sse;
    this.sse = null;
    previous?.destroy();
    let own = null;
    const ready = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: this.host.port, path: '/api/v2/event' + this.query,
        headers: { Authorization: `Bearer ${this.host.token}`, Accept: 'text/event-stream' } }, res => {
        req.setTimeout(0);
        if (res.statusCode !== 200) {
          if (this.sse === req) this.sse = null;
          const hint = res.statusCode === 429 ? retryAfterHint(res.headers['retry-after']) : '';
          res.resume(); reject(new Error(`CodeAgent 事件流连接失败：HTTP ${res.statusCode}${hint}`)); return;
        }
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          if (this.sse !== req || round !== this.round || this.closed) return;
          buffer += chunk.replace(/\r\n/g, '\n');
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
            if (!data) {
              if (this.pending?.submitted && frame.startsWith(':')) this.pending.heartbeatAt = Date.now();
              continue;
            }
            let event;
            try { event = JSON.parse(data); } catch { continue; }
            try { this.handleEvent(event, round); } catch (error) { this.fail(error); return; }
          }
        });
        res.on('error', () => this.transportLost(req, new Error('CodeAgent 事件流已断开')));
        res.on('close', () => this.transportLost(req, new Error('CodeAgent 事件流已断开')));
        resolve();
      });
      req.on('error', error => { this.transportLost(req, error); reject(error); });
      req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
      this.sse = req;
      own = { req, round };
      req.end();
    });
    this.subscription = own && { ...own, ready };
    return ready;
  }

  // 事件流只是观察连接；断开不代表服务端停止，也不能拒绝正在等待终态的 prompt。
  transportLost(req, error) {
    if (this.closed || this.sse !== req) return;
    this.sse = null;
    this.streamLosses = (this.streamLosses || 0) + 1; // 第几次断流：断线通知晚一拍才到，靠编号认出已经接好的那次
    this.statusFresh = false; // 断开期间的状态变化收不到，空闲不再可信（停止确认用）
    // 缺口后的 delta 没有位置，只能等已证实的 SSE 全文事件重新建立起点。
    this.snapshotRequired = true;
    this.deltaReady.clear();
    if (this.pending?.ahead && !this.pending.submitted) {
      this.rejectBeforeSend('后台连接已断开，这条消息未发出。请重新连接后再发。');
    } else if (this.pending?.submitted) { // 还没发出的（正在订事件流）不记断流：由发送那边重订，订上后从没断过
      if (!this.pending.recoveryTimer) this.armRecovery(this.pending);
      // 断开前的出字不能证明新订阅在送内容：只认重订之后的。会话记录也只认断线之后新写的部分（aliveSize 起算）。
      this.pending.lastLiveAt = 0;
      this.pending.aliveNoted = false;
      this.pending.cutAt = Date.now();
      const size = this.transcriptSize();
      this.pending.aliveSize = Number.isFinite(size) ? size : null;
      this.watchTranscript(this.pending);
    }
    req.destroy();
    this.emit('transport-disconnect', error);
  }
  // 断线后「结果不明」计时：到点仍没有任何新证据就判结果不明。远程主机还在按退避重拨 ssh（最长约 2 分钟）时，到点再看一次。
  armRecovery(pending, delay = this.recoveryResultMs) {
    const expectedAt = Date.now() + delay;
    pending.recoveryTimer = setTimeout(() => {
      if (this.pending !== pending) return;
      if (this.host?.remote && this.host.starting && !this.closed) { this.armRecovery(pending); return; }
      const left = timerResumeAt(pending, expectedAt) + this.recoveryResultMs - Date.now();
      if (left > 0) { this.armRecovery(pending, left); return; }
      pending.recoveryTimer = null;
      this.markUnknown();
    }, delay);
    pending.recoveryTimer.unref?.();
  }

  // 断线之后重订的事件流又送来本轮事件：事件流对这一轮是通的，撤掉断线时起的「结果不明」计时（之后照常按 30 分钟无动静判超时）。
  // 以前重订成功也不撤，只要断线后 30 秒内没答完，就一定误报「连接中断，服务端结果未知」
  // （2026-12-07 黄区实证：长任务里后台终端拆实例，卡片 1.2 秒后已重订上，30 秒后照样报）。
  confirmAlive(pending, source) {
    if (!pending || this.pending !== pending || !pending.recoveryTimer) return;
    clearTimeout(pending.recoveryTimer);
    pending.recoveryTimer = null;
    pending.aliveNoted = true;
    this.emit('turn-alive', { source });
  }
  // 会话记录给出的证据只把计时往后推一个周期（不撤）：断线后记录又长了，或这一轮有工具还在自己的时限内跑着。
  // 证据不再来，到点照旧判「结果不明」；只凭断线前写下的旧记录不推（2026-12-07 审查 P1）。
  extendRecovery(pending, source) {
    if (!pending || this.pending !== pending || !pending.recoveryTimer) return;
    clearTimeout(pending.recoveryTimer);
    this.armRecovery(pending);
    if (pending.aliveNoted) return;
    pending.aliveNoted = true;
    this.emit('turn-alive', { source });
  }

  markUnknown(message = UNKNOWN_RESULT, source) {
    // 还没发出去的不算「结果不明」：重连次数用完也一样，由发送那边报「未发出」。
    if (!this.pending || this.pending.unknown || !this.pending.submitted) return;
    this.pending.unknown = true;
    // 保留 promise、轮次及 Stop，迟到终态仍归原轮；绝不把本地期限当服务端终态。
    this.emit('turn-unknown', message, source);
    // 结果不明期间继续看会话记录：后台答完了就按记录收尾（不是本地期限，是 CodeAgent 写下的终态）。
    if (this.pending) this.watchTranscript(this.pending);
  }

  // 这个 serve 会话的记录文件：先查本工作目录对应的子目录，找不到再扫 projects 下各子目录（公司实测探针同样这么找）。
  locateTranscript() {
    if (this.transcriptFile && path.basename(this.transcriptFile) === this.sessionId + '.jsonl'
        && fs.existsSync(this.transcriptFile)) return this.transcriptFile;
    return this.transcriptFile = locateCodeAgentTranscript(this.host?.runConfigDir || this.host?.configDir, this.cwd, this.sessionId);
  }
  transcriptSize() {
    if (this.transcriptFile && path.basename(this.transcriptFile) === this.sessionId + '.jsonl') {
      try { return fs.statSync(this.transcriptFile).size; } catch { /* 记录迁移或被删除时按原路径重新定位 */ }
    }
    const file = this.locateTranscript();
    if (!file) return this.host?.configDir ? 0 : null;
    try { return fs.statSync(file).size; } catch { return 0; }
  }
  watchTranscript(pending) {
    if (pending.transcriptTimer || this.closed || !this.host?.configDir) return;
    pending.transcriptTimer = setInterval(() => { void this.checkTranscript(pending); }, this.transcriptPollMs);
    pending.transcriptTimer.unref?.();
  }
  // 重订成功后马上核对一次：终态落在断开空档里的，不用再等下一次轮询。
  reconcileNow() { return this.pending ? this.checkTranscript(this.pending) : Promise.resolve(false); }
  async checkTranscript(pending) {
    if (this.pending !== pending || this.closed || pending.checking) return false;
    // 事件流正在送本轮的内容：终态会照常从事件流来，不抢先按记录收尾。
    if (pending.lastLiveAt && Date.now() - pending.lastLiveAt < this.liveQuietMs) return false;
    const file = this.locateTranscript();
    if (!file) return false;
    pending.checking = true;
    try {
      const stat = await fs.promises.stat(file);
      // 等文件信息这一下的空档里，这一轮可能已结束、下一轮已开始或连接已关，事件流也可能又送来了本轮内容：这时不按记录收尾，
      // 免得把上一轮的回答串进下一轮、提前结束下一轮，或抢在事件流前面按旧草稿收尾（Antigravity 复核 P1-1，活体探针复现）。
      if (this.pending !== pending || this.closed) return false;
      const liveNow = () => !!pending.lastLiveAt && Date.now() - pending.lastLiveAt < this.liveQuietMs;
      const stamp = `${stat.size}:${stat.mtimeMs}:${pending.userMessageIds?.join(',') || ''}`;
      if (pending.transcriptStamp === stamp) {
        // 上次按「最后一行」认出的终点，过了一个核对周期记录都没再变：这才按它收尾。
        const held = pending.tentative;
        if (held && held.stamp === stamp) {
          pending.tentative = null;
          if (liveNow()) return false;
          this.settleFromTranscript(pending, held.outcome);
          return true;
        }
        this.keepAliveByTool(pending);
        return false;
      }
      const base = Number.isSafeInteger(pending.transcriptBase) && pending.transcriptBase >= 0 && pending.transcriptBase <= stat.size
        ? pending.transcriptBase : null;
      const start = Math.max(stat.size - TRANSCRIPT_TAIL_BYTES, base ?? 0), length = stat.size - start;
      const handle = await fs.promises.open(file, 'r');
      let text;
      try { const buffer = Buffer.alloc(length); await handle.read(buffer, 0, length, start); text = buffer.toString('utf8'); }
      finally { await handle.close(); }
      const lines = text.split(/\r?\n/);
      // 从行中间开始读的，第一行不完整，丢掉；从发出前的文件末尾开始读的，正好在行首。
      if (start > 0 && start !== base) lines.shift();
      const outcome = pending.requireTranscriptIdentity
        ? transcriptTurnOutcome(lines, { ...pending, verifiedBase: base !== null && start === base, uuidOnly: true })
        : transcriptTurnOutcome(lines, start === base ? { ...pending, forward: true } : pending);
      pending.transcriptStamp = stamp;
      pending.tentative = null;
      // 不再是「进行中」（认不出、或已到终点）：清掉记下的在跑工具，不再按它顺延计时（审查 r2）。
      if (!outcome || outcome.status !== 'running') pending.runningTool = null;
      if (!outcome || this.pending !== pending || this.closed) return false;
      if (outcome.status === 'running') { this.followTranscript(pending, outcome, stat.size); return false; }
      if (outcome.tentative) { pending.tentative = { stamp, outcome }; return false; }
      if (liveNow()) return false;
      this.settleFromTranscript(pending, outcome);
      return true;
    } catch { return false; } finally { pending.checking = false; }
  }
  // 会话记录里这一轮还在进行：断线后记录又长了，或有工具还在自己的时限内跑着，就把「结果不明」计时往后推；
  // 断线后事件流一直没再送来本轮内容时（共享实例被拆掉后，在跑的那一轮的事件到不了新订阅），按会话记录报进度——
  // 有新记录就算有动静，卡片据此显示「正在等 X」而不是「可能卡住」。
  followTranscript(pending, outcome, size = 0) {
    pending.runningTool = outcome.tool || null;
    if (Number.isFinite(pending.aliveSize) && size > pending.aliveSize) { pending.aliveSize = size; this.extendRecovery(pending, 'transcript'); }
    else this.keepAliveByTool(pending);
    if (pending.lastLiveAt) return;
    // 只把断线之后写下的记录算进展：第一次按记录跟进时读到的是断线前的旧行，不能当成新动静把「可能卡住」的计时清零（审查 r1）。
    const progressed = !!outcome.lastAt && outcome.lastAt > Math.max(pending.transcriptLastAt || 0, pending.cutAt || 0);
    pending.followingTranscript = true;
    if (progressed) {
      pending.transcriptLastAt = outcome.lastAt;
      // 按会话记录看到的进度也算活动：不因事件流长时间没事件而在 30 分钟后误判「等待结果超时」。
      pending.lastEventAt = Date.now();
      pending.quietExtended = false;
    }
    this.emit('transcript-progress', { tool: outcome.tool || null, lastAt: outcome.lastAt || 0, progressed });
  }
  // 这一轮有工具还在自己的时限内跑着（长命令、阻塞等后台任务）：这段时间会话记录本来就不长，照样把计时往后推；过了时限不推。
  keepAliveByTool(pending) {
    const tool = pending.runningTool;
    if (!tool?.startedAt) return;
    if (Date.now() < tool.startedAt + (tool.timeoutMs || TOOL_WAIT_DEFAULT_MS) + TOOL_WAIT_GRACE_MS) this.extendRecovery(pending, 'tool');
  }
  // 按记录补齐卡片上缺的正文（断开期间丢掉的增量），再按记录里的终态结束这一轮（中途被停下的按「已中断」收尾）。
  settleFromTranscript(pending, outcome) {
    // 只给还在等的这一轮收尾（Antigravity 复核 P1-1）。
    if (this.pending !== pending || this.closed) return;
    if (outcome.status === 'completed') {
      pending.answerText = outcome.answerText;
      const used = new Set();
      outcome.blocks.forEach((full, index) => {
        let best = null;
        for (const [key, text] of this.parts) {
          if (!key.endsWith(':text') || used.has(key) || !text) continue;
          if (pending.knownMessages.has(key.slice(0, key.indexOf(':')))) continue;
          if (full.startsWith(text) && (!best || text.length > best.text.length)) best = { key, text };
        }
        if (best) {
          used.add(best.key);
          if (best.text.length < full.length) { this.parts.set(best.key, full); this.chunk(true, best.key, full.slice(best.text.length)); }
          return;
        }
        const key = `transcript-${outcome.id}:${index}:text`;
        // 记成已知消息：下一轮按前缀续接时不会把它当成本轮的开头（审查 P2-3）。
        this.rememberMessage(`transcript-${outcome.id}`);
        used.add(key);
        this.parts.set(key, full);
        this.chunk(true, key, full);
      });
      if (outcome.stopReason !== 'end_turn') pending.stopReason = outcome.stopReason;
    } else if (outcome.status === 'interrupted') pending.cancelled = true;
    else pending.error = outcome.error;
    pending.sawBusy = true;
    pending.staleTail = false;
    pending.cutFilling = false;
    pending.cutChecked = true; // 已按记录收尾，不再走一遍断流补读
    this.emit('transcript-settled', { status: outcome.status });
    this.finishTurn();
  }

  async request(method, params = {}) {
    if (this.closed) throw Object.assign(new Error('CodeAgent serve 连接已关闭'), { notSent: true });
    if (method === 'session/new') return this._create();
    if (method === 'session/load') return this._load(params.sessionId);
    if (method === 'session/prompt') return this._prompt(params);
    if (method === 'session/set_model') { this.model = String(params.modelId || ''); return {}; }
    throw new Error('CodeAgent serve 不支持：' + method);
  }
  async _create() {
    await this._resolveProvider();
    const body = { title: this.title || undefined, permission_mode: this.permissionMode,
      ...(this.model && this.provider ? { model: { providerID: this.provider, id: this.model } } : {}) };
    const post = id => this.call('POST', '/api/v2/session' + this.query, id ? { ...body, disposeSessionId: id } : body);
    const res = await (this.retirement && this.personalCard ? this.retirement.create(this, post) : post());
    if (res.status >= 300 || !res.json?.id) throw new Error(`新建 CodeAgent 会话失败：${res.status} ${res.text.slice(0, 160)}`);
    this.sessionId = res.json.id;
    // 刚新建的会话：确定是空闲（卡片成员改回终端前据此确认 serve 已停，core/codeagent-serve-session.js stopServeTurn）。
    this.serveStatus = 'idle';
    if (!this.model && res.json.model?.id) { this.model = res.json.model.id; this.provider = res.json.model.providerID || this.provider; }
    return { sessionId: res.json.id, configOptions: this.extraConfigOptions || [], models: null, modes: null };
  }
  // 模型 id 在多个供应商下可能重名：优先用调用方给的供应商，否则取 serve 模型清单里第一个可用的。
  // checkRoute：新建会话时线路已定也核一次清单（#2998）；接回已有会话不核——会话里已存着模型，
  // 且接回按设计不额外查清单（tests/unit-rsi-ca.test.js「关闭思考开关时恢复不额外查询」），旧线路由档案侧清空兜住。
  async _resolveProvider({ checkRoute = true } = {}) {
    // 已定线路、名字又是普通 id 写法：照旧直接用。已定线路但名字像显示名（带括号、空格等）：在这条线路里按清单认成 id，
    // 认不出就保持原样（与以前一致，由 serve 自己判）。
    if (!this.model) return;
    if (this.provider && /^[A-Za-z0-9][A-Za-z0-9._-]{0,163}$/.test(this.model)) return checkRoute ? this._checkRoute() : undefined;
    const route = this.provider;
    const read = this.providerRead;
    this.providerRead = null;
    // 与中途换模型（switchModel）同一套认名字：先认 id，再认显示名、线路前缀等写法（core/model-name-match.js），不做相近替代。
    // 启动中心与终端菜单给的是显示名（如 GLM-5.3-Auto(Volcano-MaaS)），以前只按 id 原样比，显示名与 id 不同就认不出。
    const find = res => {
      if (!res || res.status < 200 || res.status >= 300 || !res.json) return null;
      const { models } = require('./codeagent-serve').parseProviders(res.json);
      const key = value => String(value || '').toLowerCase().split('/')[0];
      return matchCatalogModel(route ? models.filter(m => key(m.provider) === key(route)) : models, this.model).hit;
    };
    // call() reports network errors as status 0. Treat an incomplete early
    // catalog as a cache miss and run the normal post-subscription lookup.
    let hit = read && find(await read);
    if (!hit) hit = find(await this.call('GET', '/api/v2/config/providers'));
    if (!hit && this.prefetchProvider && !route) throw new Error('CodeAgent 暂时无法确认选定模型，请刷新模型列表后重试。');
    if (hit) { this.model = hit.id; this.provider = String(hit.provider).split('/')[0]; }
  }
  // 线路已定、模型是普通 id：按清单核一次两者配不配套（#2998：档案里留着 rams 线路配 glm-5.3，serve 报模型不存在）。
  // 这条线路里有这个模型：照旧；这条线路没有、别的线路有：改用那条线路；清单读不到或哪条线路都没有：照旧交给 serve 判，不拦。
  async _checkRoute(budgetMs = 2000) {
    const read = this.providerRead;
    this.providerRead = null;
    const list = async res => {
      if (!res || res.status < 200 || res.status >= 300 || !res.json) return null;
      try { return require('./codeagent-serve').parseProviders(res.json); } catch { return null; }
    };
    // 核对最多等 2 秒（总负责人 12-23）：清单慢或卡住就照原线路走，不让新建会话多等（以前这条路不查）。
    const deadline = Date.now() + budgetMs;
    const within = p => Promise.race([Promise.resolve(p).catch(() => null),
      new Promise(resolve => { const t = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); t.unref?.(); })]);
    let parsed = read && await list(await within(read));
    if (!parsed && Date.now() < deadline) parsed = await list(await within(this.call('GET', '/api/v2/config/providers', undefined, budgetMs)));
    const models = parsed?.models;
    if (!models || !models.length) return;
    const key = value => String(value || '').toLowerCase();
    const route = key(this.provider);
    // 原线路这次只是不可用（清单里列在 skipped）：照旧用它，交给 serve 照实报，不悄悄换到别家线路（与 switchModel 同一口径，审查 P1）。
    if ((parsed.skipped || []).some(s => key(s.id).split('/')[0] === route)) return;
    const same = models.filter(m => key(m.id) === key(this.model));
    if (!same.length || same.some(m => key(m.provider).split('/')[0] === route)) return;
    const from = this.provider;
    this.model = same[0].id;
    this.provider = String(same[0].provider).split('/')[0];
    this.emit('diagnostic', `线路 ${from} 里没有模型 ${this.model}，已改用有它的线路 ${this.provider}`);
    this.emit('route-corrected', { from, model: this.model, provider: this.provider });
  }
  // Lite 会话中途换模型：直接按 serve 自己的模型清单（/api/v2/config/providers）认名字，不读终端菜单。
  // 名字写法不同（显示名、大小写、线路前缀、同版本相近名）走统一对照 core/model-name-match.js；
  // 清单里没有就报一行人话、不改当前模型，免得消息悄悄按服务端默认模型发出去。
  async switchModel(want, provider = '') {
    const name = String(want || '').trim();
    const route = String(provider || '').trim();
    const res = await this.call('GET', '/api/v2/config/providers');
    if (res.status < 200 || res.status >= 300 || !res.json) {
      throw Object.assign(new Error(`读不到 CodeAgent 的模型清单（${res.status ? 'HTTP ' + res.status : res.text || '连接失败'}），模型没有切换，请稍后再试`), { code: 'model-list-unavailable' });
    }
    const all = require('./codeagent-serve').parseProviders(res.json).models;
    const optionText = () => {
      const options = [...new Set(all.map(m => m.label || m.id))];
      return options.length ? `（可选：${options.slice(0, 12).join('、')}${options.length > 12 ? ' 等' : ''}）` : '';
    };
    // 指定了线路：只在这条线路里找；线路这次不可用就照实报，不悄悄换到别的线路。
    const key = value => String(value || '').toLowerCase();
    let pool = all;
    if (route) {
      pool = all.filter(m => key(m.provider) === key(route));
      if (!pool.length && !route.includes('/')) pool = all.filter(m => key(m.provider).split('/')[0] === key(route));
      if (!pool.length) throw Object.assign(new Error(`这个账号的 CodeAgent 这次没有报出线路 ${route}，模型没有切换，请换一个${optionText()}`), { code: 'model-route-unavailable' });
    }
    const match = require('./model-name-match');
    const { entries, found, near } = matchCatalogModel(pool, name, { allowSimilar: true });
    if (found.index < 0) {
      // 与 PTY 菜单同一口径（core/model-name-match.js fallbackNote）：同版本几条分不清、或同家族只有别的版本时不替换，保留当前模型并说明一行。
      if (near && (near.kind === 'ambiguous' || (near.sameFamily || []).length)) {
        const note = match.fallbackNote(name, near).replace('模型菜单里没有', '模型清单里没有').replace(/，沿用账号默认模型$/, '');
        throw Object.assign(new Error(`${note}，模型没有切换（仍用 ${this.model || '当前模型'}），请直接选具体的一个`), { code: 'model-name-fallback', nameFallback: true });
      }
      throw Object.assign(new Error(all.length
        ? `这个账号的 CodeAgent 模型清单里没有 ${name}，请换一个${optionText()}`
        : `CodeAgent 这次没报出可用模型，没能切到 ${name}，请稍后再试或换一个`), { code: 'model-not-listed' });
    }
    const hit = entries[found.index];
    if (!require('./model-id').isSafeModelId(hit.id)) throw Object.assign(new Error(`CodeAgent 清单里的模型名 ${hit.id} 无法使用，请换一个`), { code: 'model-not-listed' });
    this.model = hit.id;
    this.provider = String(hit.provider).split('/')[0];
    // 这次切换已经拿到所选线路的最新能力。旧查询即使晚到也不能覆盖它。
    this.thinkingRead = null;
    this.thinkingSupported = hit.thinking ?? null;
    return { id: hit.id, label: hit.label || hit.id, provider: hit.provider, providerLabel: hit.providerLabel || '', kind: found.kind };
  }
  async _load(sessionId) {
    const releasing = this.retirement?.reclaim(sessionId);
    if (releasing) await releasing;
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    // 接上的不是启动时那个会话号：同样先保证记录在后台实际用的配置目录里（启动时那个已在 start() 里做过）。
    if (sessionId !== this.resumeId && !this.host?.remote && this.host?.runConfigDir && this.host?.configDir) {
      try { require('./codeagent-card-home').ensureResumable({ configDir: this.host.configDir, runDir: this.host.runConfigDir, cwd: this.cwd, sessionId, dataDir: this.host.dataDir || '' }); }
      catch (error) { console.warn('[codeagent-serve] 接上会话前准备会话记录失败：' + (error?.code || error?.message)); }
    }
    const read = sessionId === this.resumeId && this.resumeRead;
    this.resumeRead = null;
    let res = read && await read;
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    if (!res || res.status < 200 || res.status >= 300) {
      res = await this.call('GET', `/api/v2/session/${encodeURIComponent(sessionId)}${this.query}`);
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`找不到 CodeAgent 会话：${res.status || '连接失败'}`);
    // 等回复期间连接已被关掉（启动中取消）：不当接上（复核 adc0b1788 P1-1，S4b）。
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    if (!this.model && res.json?.model?.id) { this.model = res.json.model.id; this.provider = res.json.model.providerID || this.provider; }
    // 接回已有会话时也按清单把显示名认成 id、补上线路（与新建会话 _create 一致；普通 id 且已有线路时直接返回，不多查）（审查 P1）。
    // 认不出不在这里报错：启动时 configure 会按「显示名认不出线路」明说。
    else if (this.model) { try { await this._resolveProvider({ checkRoute: false }); } catch { /* 交给 configure */ } }
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    // 后台报的编号和请求的不同：能证明是同一段对话的接续就改绑新号（之后的事件、预读、记录都按新号），证明不了照旧用请求的号并记下，
    // 由卡片原处提示「卡片没跟上后台」（judgeLoadedIdentity）。
    const judged = judgeLoadedIdentity({ requested: sessionId, body: res.json, cwd: this.cwd, taken: id => this.candidateTaken(id) });
    if (judged.rebound) this.emit('trace', 'identity-rebind', { from: String(sessionId).slice(0, 12), to: String(judged.id).slice(0, 12), reason: judged.rebound.why, via: 'load' });
    else if (judged.refuse) {
      this.identityMismatch = { requested: sessionId, reported: judged.reported, why: judged.refuse, at: Date.now() };
      this.emit('trace', 'identity-rebind-refused', { from: String(sessionId).slice(0, 12), to: String(judged.reported || '').slice(0, 12), reason: judged.refuse, via: 'load' });
      // 卡片还没接上（sessionId 未设），先记下；会话层在接上后读 identityMismatch 亮「卡片没跟上后台」。
    }
    const loadedId = judged.id;
    await this.seedKnownMessages(loadedId);
    if (this.closed) throw new Error('CodeAgent serve 连接已关闭');
    // 会话编号在预读完之后才设：预读期间推来的事件（sessionId 为空时一律不处理）不会绕过预载（复核 adc0b1788 P1-1，S1e）。
    this.sessionId = loadedId;
    if (loadedId !== sessionId) this.transcriptFile = null;
    // 换了连接接回已有会话（serve 重启、Hub 重启、卡片接力、取消启动后重新启动）：之后的群聊轮按「答完」收尾前，
    // 先按会话记录核对回答（core/codeagent-serve-session.js verifyRecoveredAnswer，负责人 #958 第二层）。
    this.verifyAnswers = true;
    return { sessionId: loadedId, ...(judged.rebound ? { rebound: judged.rebound } : {}), configOptions: this.extraConfigOptions || [], models: null, modes: null };
  }
  // 接回已有会话（serve 重启、Hub 重启后的新连接）：把会话里已有的消息记成「见过的」。本轮的 knownMessages 直接使用此集合，
  // 接回后 serve 再推上一轮 assistant 消息的事件时，不会被当成本轮正文（负责人 #946，真机 final6 G3 拿到上一轮回答）。
  // 读不全（到了分页上限：接口只有 limit，没有可核实的翻页游标）或读不到（老版本 serve、超时、报错）：一律记 seedFailed，
  // 这条连接上每个群聊轮按「答完」收尾前都按会话记录核对（core/codeagent-serve-session.js，负责人 #970：不再按创建时刻猜本轮）。
  async seedKnownMessages(sessionId) {
    this.seedFailed = false;
    try {
      // 翻页（m4 #1003 绿区实证）：满页时返回里带 cursor.previous，用 ?before=<cursor.previous> 取上一页（?cursor/?page/?previous 都回 400）；
      // 最多读 SEED_MAX_PAGES 页。满页却没有游标、或读满页数仍没读完：照旧记 seedFailed，交给第二层核对。
      let before = '';
      for (let page = 0; page < SEED_MAX_PAGES; page++) {
        const res = await this.call('GET', `/api/v2/session/${encodeURIComponent(sessionId)}/message${this.query}&limit=${UNDO_PAGE}`
          + (before ? `&before=${encodeURIComponent(before)}` : ''), undefined, 10000);
        const rows = Array.isArray(res.json?.data) ? res.json.data : Array.isArray(res.json) ? res.json : null;
        if (res.status >= 300 || !rows) { this.seedFailed = true; this.emit('diagnostic', `接回会话时没读到已有消息清单（${res.status || res.text || '连接失败'}），旧消息的事件无法预先排除`); return; }
        for (const row of rows) {
          const info = row?.info || row;
          if (!info?.id) continue;
          this.rememberMessage(info.id);
          // 旧的用户消息也记上：接回后 serve 重推它时，不当成终端里新打的一问去接管（复核 adc0b1788 P1-1，S1d）。
          if (info.role === 'user') this.userMessages.add(info.id);
        }
        if (rows.length < UNDO_PAGE) return;
        const cursor = res.json?.cursor?.previous;
        if (typeof cursor !== 'string' || !cursor || cursor === before) break;
        before = cursor;
      }
      this.seedFailed = true;
      this.emit('diagnostic', `接回会话时已有消息超过 ${UNDO_PAGE} 条、翻页没读全，旧消息的事件无法全部预先排除`);
    } catch (error) { this.seedFailed = true; this.emit('diagnostic', '接回会话时读已有消息清单失败：' + (error?.message || error)); }
  }
  // 同一客户端只允许一个在途轮次。旧编号在本轮内只读，增量单独记，收尾才合入。
  // 避免每次追问都复制整个会话的历史，仍允许同一新消息分多段送达。
  rememberMessage(id) { (this.pending?.newMessages || this.messageIds).add(id); }
  rejectBeforeSend(message, cancelled = false) {
    const pending = this.pending;
    if (!pending || pending.submitted) return;
    this.releaseTurn();
    clearTimeout(pending.timer);
    clearTimeout(pending.recoveryTimer);
    clearInterval(pending.transcriptTimer);
    pending.reject(Object.assign(new Error(message), { notSent: true, cancelled }));
  }
  releaseTurn() {
    clearTimeout(this.pending?.receiptTimer);
    this.pending?.releaseStart?.();
    if (this.pending?.newMessages) {
      for (const id of this.pending.newMessages) this.messageIds.add(id);
    }
    this.pending = null;
    this.parts.clear();
    this.deltaReady.clear();
  }
  _prompt({ sessionId, prompt, externalPrompt = false, requireTranscriptIdentity = false }) {
    if (this.pending) return Promise.reject(new Error('上一轮结果尚未确认，请在后台终端查看。'));
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, round: this.round, sawBusy: false, error: null, cancelled: false, knownMessages: this.messageIds, newMessages: new Set(),
        startedAt: Date.now(), promptText: '', lastLiveAt: 0, tokens: new Map(), requireTranscriptIdentity };
      this.pending = pending;
      this.snapshotRequired = false;
      this.lastDeltaField = '';
      this.resetChildren();
      // 只在真正失联时判「结果不明」（Lite 体验补齐 activityTimeout）：期限从最近一次事件算起；期满时事件流仍连着，
      // 就只改看会话记录、继续等，不判不明（卡片另有「可能卡住」提示和停止按钮）。退路关掉时按发出时刻固定计时。
      const expire = expectedAt => {
        if (this.pending !== pending) return;
        if (this.liteParity.activityTimeout) {
          const now = Date.now();
          const quiet = now - Math.max(pending.lastEventAt || pending.startedAt, timerResumeAt(pending, expectedAt, now));
          if (quiet < this.pendingTimeoutMs) return arm(this.pendingTimeoutMs - quiet);
          // 事件流还连着：先改看会话记录、再等一个期限；连续两个期限一个事件都没有（serve 假死）才判不明，不无限顺延。
          if (this.sse && !this.closed && !pending.quietExtended) {
            pending.quietExtended = true;
            this.watchTranscript(pending);
            return arm(this.pendingTimeoutMs);
          }
        }
        this.markUnknown('等待结果超时，服务端结果未知，请在后台终端查看。');
      };
      const arm = ms => {
        pending.timer = setTimeout(expire, ms, Date.now() + ms);
        pending.timer.unref?.();
      };
      arm(this.pendingTimeoutMs);
      // 这一轮是用户在真实终端里发的：serve 已经在跑，只接管结果，绝不再发一遍。
      const adopting = this.adopting;
      const promptText = (prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
      pending.promptText = promptText;
      if (externalPrompt && adopting && adopting.text === promptText) {
        this.adopting = null;
        pending.sawBusy = true;
        pending.submitted = true;
        // 接管时不丢弃正在接收的终端事件；同一订阅重新绑定到本轮。
        pending.adopted = true;
        pending.adoptedAt = adopting.at || 0;
        // 触发接管的那条终端用户消息就是本轮自己的提问：assistant 挂在它下面不算「旧消息的回答」（断流复现 e：
        // 它已记进见过的消息，以前整段回答被判成外来，卡片一直空着转圈）。
        if (adopting.id && !pending.userMessageId) pending.userMessageId = adopting.id;
        // 起点只在上一轮结束之后新写的那段里找：前几轮的同文提问读都读不到。
        if (Number.isFinite(this.idleSize)) pending.transcriptBase = this.idleSize;
        if (adopting.idle) setImmediate(() => this.finishTurn());
        return;
      }
      const parts = (prompt || []).map((part, index) => (part.type === 'image'
        ? { type: 'file', mime: part.mimeType, filename: `image-${index}`, url: `data:${part.mimeType};base64,${part.data}` }
        : { type: 'text', text: part.text }));
      // 等候时保留原订阅的代次，取消后终端仍能收到事件。执行超时从实际轮到时开始计算。
      const wait = this.retirement && !externalPrompt && reservePromptStart(this.retirement, pending);
      if (wait) {
        clearTimeout(pending.timer);
        this.emit('receipt-check', `排队中 · 前面 ${pending.ahead} 个在答`, true);
      }
      const subscribe = async () => {
        if (wait) {
          const admitted = await wait;
          if (this.closed || this.pending !== pending) return;
          if (!admitted) return this.rejectBeforeSend('已取消排队，这条消息未发出。', true);
          pending.startedAt = pending.admittedAt = Date.now();
          arm(this.pendingTimeoutMs);
          this.emit('receipt-check', '');
          if (this.serveStatus === 'busy') return this.rejectBeforeSend('后台终端正在处理其他消息，这条未发出。请稍后再发。');
        }
        // 发出前才记录起点并切换订阅，排队期间的终端提问不能认作本轮。
        pending.transcriptBase = this.transcriptSize();
        if (requireTranscriptIdentity) this.emitTranscriptBinding(pending);
        if (this.closed || this.pending !== pending) return;
        pending.round = ++this.round;
        // 事件流没订上时消息还没发出去：再订两次。断线恢复可能同时在重订，之后几次都和它共用同一条，不互相掐断。
        // 有守卫的成员不重试（sendRetry=false）：守卫一见断流就要停下改回终端，等着重试的消息不能在那之后又发出去。
        const retries = this.sendRetry === false ? 0 : SUBSCRIBE_RETRIES;
        for (let left = retries; ; left -= 1) {
          const losses = this.streamLosses || 0; let failure;
          try {
            await (left === retries ? this._subscribe(pending.round) : this.resubscribe());
            if (this.sse || (this.streamLosses || 0) === losses) return;
            failure = new Error('事件流刚接上又断了'); // 没有流就不发：发出去也收不到回答
          }
          catch (error) { failure = error; }
          if (left && !this.closed && this.pending === pending) await new Promise(resolve => setTimeout(resolve, this.subscribeRetryMs ?? SUBSCRIBE_RETRY_MS));
          if (this.closed) return;
          if (this.pending !== pending) {
            // 等着重试时用户点了停止：事件流还断着，而后台回的是 HTTP 错误、没走断流通知，这里补一次，不然不会自己重连。
            if (!this.sse && (this.streamLosses || 0) === losses) { this.streamLosses = losses + 1; this.emit('transport-disconnect', failure); }
            return;
          }
          if (!left && this.sendRetry === false) {
            // 守卫成员：连接留着，停下确认、改回终端都要用它；关掉就永远确认不了停下，切换会卡住。
            if (!this.sse && (this.streamLosses || 0) === losses) { this.streamLosses = losses + 1; this.emit('transport-disconnect', failure); }
            return this.rejectBeforeSend(`CodeAgent 后台连接断了，这条消息未发出（${failure.message}）。`);
          }
          if (!left) throw failure;
        }
      };
      subscribe().then(() => {
        if (this.closed || this.pending !== pending) return null;
        // 发出前断过也不要紧：这一轮的事件流是新订的、从头就全，不用先等到全文才认增量。
        this.snapshotRequired = false;
        pending.submitted = true;
        // 思考强度：模型清单标明不支持思考的不发（审查 P1-4）；发了被 serve 以 4xx 拒收就去掉它重发一次，并记住这个模型不支持。
        const thinking = this.thinkingConfig && this.thinkingSupported !== false ? this.thinkingConfig : null;
        // 发出（含重试）时用当前编号：排队、重试期间改绑过号的，发到新号（负责人 #4437 第 1 点）。
        const post = (withThinking, body = parts) => this.call('POST', `/api/v2/session/${encodeURIComponent(this.sessionId || sessionId)}/prompt_async${this.query}`, { parts: body,
          permission_mode: this.permissionMode, ...(this.systemPrompt ? { append_system_prompt: this.systemPrompt } : {}),
          ...(withThinking ? { thinking_config: withThinking } : {}),
          ...(this.model && this.provider ? { model: { providerID: this.provider, modelID: this.model } } : {}) }, SILENCE_MS);
        const images = this.dropImagesOnReject ? parts.filter(part => part.type === 'file').length : 0;
        const imageRejected = res => images > 0 && rejectsImages(res.status, res.text);
        let sentThinking = thinking;
        return post(thinking).then(res => {
          if (!thinking || ![400, 422].includes(res.status) || this.pending !== pending || this.closed) return res;
          if (imageRejected(res)) return res;
          // 先不带思考重发一次：成功了才说明是思考参数被拒，这时才记「这个模型不支持」；仍失败就照常报错，不误关思考（审查 r2-2）。
          sentThinking = null;
          return post(null).then(retry => {
            if (retry.status >= 200 && retry.status < 300) {
              this.thinkingRead = null;
              this.thinkingSupported = false;
              this.emit('thinking-rejected', { model: this.model, status: res.status });
            }
            return retry;
          });
        }).then(res => {
          // 只在明确拒图时去图一次。回执检查也必须使用最终被接受的消息，不能重新附回原图。
          const watch = (response, sentParts) => {
            if (response.status === 202 && !externalPrompt) {
              require('./codeagent-prompt-receipt').watchReceipt(this, pending, response, () => post(sentThinking, sentParts));
            }
            return response;
          };
          if (this.pending !== pending || this.closed || !imageRejected(res)) return watch(res, parts);
          const text = this.meetingLane
            ? `（上面说的 ${images} 张截图没能附上：CodeAgent 拒收了图片（${res.status}），已按文字发送。涉及截图的内容按材料里的截图文件名说明「见截图，未读」。）`
            : '（CodeAgent 拒收了图片，本轮仅发送文字。请说明未收到图片，不要猜测图片内容。）';
          const textOnly = parts.filter(part => part.type !== 'file').concat({ type: 'text', text });
          return post(sentThinking, textOnly).then(retry => {
            if (retry.status >= 200 && retry.status < 300) this.emit('images-rejected', { status: res.status, count: images });
            return watch(retry, textOnly);
          });
        });
      }).then(res => {
        if (!res) return;
        if (res.status >= 200 && res.status < 300) {
          if (this.pending === pending) pending.receivedAt = Date.now();
          if (this.pending === pending && pending.requireTranscriptIdentity) {
            // 公司真机 1.2615.02.05 回 snake_case 的 message_id（msg_<48hex>），旧写法只读 messageID（复核 9d3f92e95 P0-1）。
            const id = res.json?.message_id || res.json?.messageID;
            if (id) pending.userMessageId = id;
            if (id) this.mergeTranscriptIds(pending, [id, ...(pending.observedUserIds?.get(id) || [])]);
            pending.promptAccepted = true;
            this.emit('prompt-accepted');
          }
          return;
        }
        if (this.pending !== pending) return;
        // 同一条已收到工作事件，发件请求丢失回包不能把正在进行的回复断掉。明确的拒收仍按错误处理。
        if (!res.status && !res.connectError && pending.submitted && !pending.cancelled &&
            (pending.sawBusy || pending.lastLiveAt)) return;
        this.releaseTurn();
        clearTimeout(pending.timer);
        clearTimeout(pending.recoveryTimer);
        clearInterval(pending.transcriptTimer);
        const retry = retryAfterHint(res.retryAfter);
        const error = new Error(res.status ? `CodeAgent 拒绝了这条消息：${res.status} ${res.text.slice(0, 160)}${retry}` : res.connectError ? `连不上 CodeAgent 后台，这条消息未发出（${res.text}）`
          : `消息送出后没等到 CodeAgent 确认（${res.text}）。它可能已经在执行，请先核对，不要直接重发。`);
        if (!res.status) {
          if (res.connectError) error.notSent = true;
          else error.uncertain = true;
        }
        reject(error);
        // 不知道 serve 收没收到：走统一的断线恢复，恢复后也不自动重发。
        if (error.uncertain || res.connectError) this.fail(error);
      }).catch(error => { if (this.pending === pending) this.fail(error); });
    });
  }
  // ---- Lite 斜杠命令与上下文用量（公司真机 1.2615.02.05 实测，见 parity/20261204-serve真机探测-m9.md）----
  // 发消息接口只展开 skill / 自定义命令；/compact /undo /help 这类内置命令会被当普通文字交给模型，命令接口对它们回 404。
  // 所以内置命令改调各自的专用接口，清单以 serve 的 /api/v2/command/all 为准。
  async listCommands({ maxAgeMs = 5 * 60_000 } = {}) {
    if (this.commandCache && Date.now() - this.commandCache.at < maxAgeMs) return this.commandCache.list;
    const res = await this.call('GET', '/api/v2/command/all' + this.query + '&includeAll=true', undefined, 10000);
    if (res.status !== 200 || !Array.isArray(res.json)) throw new Error(`读不到 CodeAgent 的命令清单（${res.status ? 'HTTP ' + res.status : res.text || '连接失败'}）`);
    const list = res.json.filter(item => item && typeof item.name === 'string' && item.name)
      .map(item => ({ name: item.name, description: String(item.description || ''), type: String(item.type || ''), source: String(item.source || '') }));
    this.commandCache = { at: Date.now(), list };
    return list;
  }
  // 上下文用量：serve 自己算好的 totalTokens / maxTokens / percentage（同 CLI 的 /context），不在 Hub 里估。
  async readContext(sessionId = this.sessionId) {
    if (!sessionId) throw new Error('CodeAgent 会话还没建好');
    const res = await this.call('GET', `/api/v2/session/${encodeURIComponent(sessionId)}/context${this.query}`, undefined, 10000);
    const body = res.json;
    if (res.status !== 200 || !body || typeof body !== 'object') throw new Error(`读不到上下文用量（${res.status ? 'HTTP ' + res.status : res.text || '连接失败'}）`);
    const num = value => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null);
    const used = num(body.totalTokens ?? body.token_budget?.used), size = num(body.maxTokens ?? body.token_budget?.available);
    const percent = num(body.percentage ?? body.token_budget?.percentage) ?? (used != null && size ? Math.round(used * 100 / size) : null);
    return { used, size, percent, autoCompactAt: num(body.autoCompactThreshold), autoCompact: body.isAutoCompactEnabled !== false,
      categories: (Array.isArray(body.categories) ? body.categories : []).map(c => ({ name: String(c?.name || ''), tokens: num(c?.tokens) })).filter(c => c.name),
      breakdown: body.messageBreakdown && typeof body.messageBreakdown === 'object' ? body.messageBreakdown : null };
  }
  // 压缩上下文：POST /summarize（serve 要求带 providerID / modelID）；可带保留要点（customInstructions）。
  async compact(sessionId = this.sessionId, instructions = '') {
    if (!sessionId) throw new Error('CodeAgent 会话还没建好');
    if (this.pending) throw Object.assign(new Error('这一轮还没结束，等它答完再压缩'), { notSent: true });
    if (!this.model || !this.provider) await this._resolveProvider();
    if (!this.model || !this.provider) throw new Error('不知道当前模型，没法压缩；先发一句话或用 /model 选一个模型');
    const res = await this.call('POST', `/api/v2/session/${encodeURIComponent(sessionId)}/summarize${this.query}`,
      { providerID: this.provider, modelID: this.model, ...(instructions ? { customInstructions: instructions } : {}) }, 5 * 60_000);
    if (res.status < 200 || res.status >= 300) throw new Error(`压缩失败：${res.status ? 'HTTP ' + res.status : res.text || '连接失败'} ${String(res.json?.error?.message || '').slice(0, 160)}`.trim());
    return res.json;
  }
  // 撤销的目标：还没被撤掉的最近一条用户消息（同 CLI 的 /undo）。
  // 真机：revert 只在会话上记回退点（session.revert.messageID），消息要到下一条发出时才清理；所以连撤时要跳过已记回退点及之后的消息，
  // 否则会反复撤同一条（审查 P1-3）。消息按创建时间排序取最新，不依赖接口返回顺序。
  async undoTarget(sessionId = this.sessionId) {
    if (!sessionId) throw new Error('CodeAgent 会话还没建好');
    const bad = res => `${res.status ? 'HTTP ' + res.status : res.text || '连接失败'}`;
    const session = await this.call('GET', `/api/v2/session/${encodeURIComponent(sessionId)}${this.query}`, undefined, 10000);
    if (session.status !== 200) throw new Error(`读不到会话状态，没有撤销（${bad(session)}）`);
    const list = await this.call('GET', `/api/v2/session/${encodeURIComponent(sessionId)}/message${this.query}&limit=${UNDO_PAGE}`, undefined, 10000);
    if (list.status !== 200) throw new Error(`读不到会话消息，没有撤销（${bad(list)}）`);
    const rows = Array.isArray(list.json?.data) ? list.json.data : Array.isArray(list.json) ? list.json : [];
    const at = info => { const t = info?.time?.created; const n = typeof t === 'number' ? t : Date.parse(t); return Number.isFinite(n) ? n : 0; };
    const all = rows.map((row, index) => ({ info: row?.info || row, parts: Array.isArray(row?.parts) ? row.parts : [], index }))
      .filter(row => row.info?.id).sort((a, b) => (at(a.info) - at(b.info)) || (a.index - b.index));
    const revertedId = session.json?.revert?.messageID;
    const cut = revertedId ? all.findIndex(row => row.info.id === revertedId) : -1;
    // 撤销不可逆：读到的消息不完整（到了 200 条上限，或回退点不在这一页里）就不猜，免得一次撤掉好几轮的文件改动（审查 r2-1）。
    if (rows.length >= UNDO_PAGE || (revertedId && cut < 0)) {
      throw Object.assign(new Error('这个会话消息太多，卡片里没法确定该撤到哪一问，这次没有撤销。请点「后台」，在终端里用 /rewind 选择要回到哪一步。'), { notSent: true, code: 'lite-undo-unsafe' });
    }
    const live = cut >= 0 ? all.slice(0, cut) : all;
    const last = live.filter(row => row.info.role === 'user').at(-1);
    if (!last) return null;
    const text = last.parts.filter(part => part?.type === 'text').map(part => String(part.text || '')).join(' ').replace(/\s+/g, ' ').trim();
    return { id: last.info.id, text: text.length > 40 ? text.slice(0, 40) + '…' : text };
  }
  async revertTo(sessionId, messageId, { operation = 'both' } = {}) {
    if (this.pending) throw Object.assign(new Error('这一轮还没结束，先停止再撤销'), { notSent: true });
    const res = await this.call('POST', `/api/v2/session/${encodeURIComponent(sessionId)}/revert${this.query}`, { messageID: messageId, operation }, 60_000);
    if (res.status < 200 || res.status >= 300) throw new Error(`撤销失败：${res.status ? 'HTTP ' + res.status : res.text || '连接失败'} ${String(res.json?.error?.message || '').slice(0, 160)}`.trim());
    return res.json;
  }
  // 当前模型支不支持思考：读 serve 模型清单的 supports_thinking；清单里没标就当未知（照发，被拒再回落）。
  async checkThinking() {
    const read = this.thinkingRead = this.call('GET', '/api/v2/config/providers', undefined, 10000);
    const res = await read;
    if (this.thinkingRead !== read || this.closed) return this.thinkingSupported ?? null;
    this.thinkingRead = null;
    if (res.status !== 200 || !res.json) return this.thinkingSupported ?? null;
    const models = require('./codeagent-serve').parseProviders(res.json).models;
    const key = value => String(value || '').toLowerCase();
    const hit = models.find(m => key(m.id) === key(this.model) && (!this.provider || key(m.provider).split('/')[0] === key(this.provider)))
      || models.find(m => key(m.id) === key(this.model));
    this.thinkingSupported = hit && typeof hit.thinking === 'boolean' ? hit.thinking : null;
    return this.thinkingSupported;
  }
  async notify(method, params = {}) {
    if (method !== 'session/cancel') return;
    if (this.pending && !this.pending.submitted) {
      this.rejectBeforeSend('已停止，这条消息未发出。', true);
      return;
    }
    if (this.pending) this.pending.cancelled = true;
    const res = await this.call('POST', `/api/v2/session/${encodeURIComponent(params.sessionId)}/abort${this.query}`, {});
    if (res.status >= 300 || !res.status) throw new Error(`停止失败：${res.status} ${res.text.slice(0, 120)}`);
  }
  // 返回实际送出的结果（卡片成员守卫据此记「真的放行了」）：没有这条请求、留给终端时返回 { sent: false }。
  async respond(id, result, error, beforeWrite) {
    const asked = this.incoming.get(id);
    if (!asked) return { sent: false };
    // 卡片这边没有对应的轮次：留给真实终端回答，不替用户拒绝。
    if (error) { this.incoming.delete(id); return { sent: false }; }
    const value = beforeWrite ? beforeWrite(result) : result;
    this.incoming.delete(id);
    let res;
    try {
      if (asked.kind === 'permission') {
        const option = value?.outcome?.outcome === 'selected' ? value.outcome.optionId : 'reject';
        // 拒绝时附原因（卡片成员守卫，core/member-card-gate.js）：serve 认 message 就交给模型，不认也不影响拒绝本身。
        const message = option === 'reject' && typeof value?.message === 'string' && value.message ? { message: value.message.slice(0, 2000) } : {};
        res = await this.call('POST', `/api/v1/permission/${encodeURIComponent(asked.requestId)}/reply${this.query}`, { reply: option, ...message });
      } else if (value?.outcome?.outcome === 'selected' && value.answers) {
        const answers = asked.questions.map((question, index) => {
          const answer = String(value.answers[String(index)] || '').trim();
          return question.multiSelect ? answer.split(/[,，]\s*/).filter(Boolean) : [answer];
        });
        res = await this.call('POST', `/api/v1/question/${encodeURIComponent(asked.requestId)}/reply${this.query}`, { answers });
      } else {
        res = await this.call('POST', `/api/v1/question/${encodeURIComponent(asked.requestId)}/reject${this.query}`, {});
      }
    } catch (error) { this.restoreAsked(id, asked); throw error; }
    if (res.status >= 300 || !res.status) {
      // 只认授权本身失效。路由 404、网关超时或连接中断不能证明授权已失效。
      const reason = res.json?.error?.message ?? res.json?.data?.message ?? res.json?.message ?? res.json?.error ?? res.text;
      if (asked.kind === 'permission' && (res.status === 410 ||
          /^(?:permission request (?:has |is )?(?:expired|timed out|not found|already resolved)|授权请求已(?:过期|失效|超时))[.!。]?$/i.test(String(reason).trim()))) {
        this.noteResolved('permission.replied', asked.requestId);
        throw Object.assign(new Error(require('./native-action-notice').PERMISSION_EXPIRED_NOTICE), { code:'PERMISSION_EXPIRED' });
      }
      this.restoreAsked(id, asked);
      throw new Error(`回复 CodeAgent 失败：${res.status} ${res.text.slice(0, 120)}`);
    }
    return { sent: true, reply: asked.kind === 'permission' ? (value?.outcome?.outcome === 'selected' ? value.outcome.optionId : 'reject') : 'answer' };
  }

  // 回复没送到（断线、超时、serve 报错）：放回待答表，卡片按钮再点能真的重发。不放回的话再点会找不到记录、被当成已答收起卡片，
  // serve 却还在等这条（2026-12-14 复审 r3 P1）。期间别处已经放回或重新登记的不覆盖；期间 serve 已推「已答」的不放回（复审 r4 P2）。
  restoreAsked(id, asked) { if (!this.incoming.has(id) && !this.resolvedIds?.has(id)) this.incoming.set(id, asked); }
  // serve 推来的「已答」按待答表的键记下（只留最近 200 条），供 restoreAsked 判断。
  noteResolved(type, requestId) {
    if (!requestId) return;
    (this.resolvedIds ||= new Set()).add((type === 'permission.replied' ? 'permission:' : 'question:') + requestId);
    if (this.resolvedIds.size > 200) this.resolvedIds.delete(this.resolvedIds.values().next().value);
  }

  update(update) { this.emit('notification', { method: 'session/update', params: { sessionId: this.sessionId, update } }); }

  handleEvent(event, round = this.round) {
    const p = event.properties || {};
    if (round !== this.round || !this.sessionId) return;
    // 共享连接的心跳只能给首字等待留出时间，不能确认某一条消息执行或抹掉断流记录。
    if (event.type === 'server.heartbeat' && !p.sessionID) {
      if (this.pending?.submitted) this.pending.heartbeatAt = Date.now();
      return;
    }
    // statusSeq：本会话收到过几条状态事件（停止确认只认停止请求之后的新状态，core/codeagent-serve-session.js stopServeTurn）。
    // 缺状态类型的 session.status 不算新状态（不推进序号、不改旧状态）。
    if (p.sessionID === this.sessionId && event.type === 'session.status' && p.status?.type) { this.serveStatus = p.status.type; this.statusSeq = (this.statusSeq || 0) + 1; this.statusFresh = true; }
    if (p.sessionID === this.sessionId && event.type === 'session.idle') { this.serveStatus = 'idle'; this.statusSeq = (this.statusSeq || 0) + 1; this.statusFresh = true; }
    if (p.sessionID === this.sessionId && isTextEvent(event, p)) {
      this.mainTextSeq = (this.mainTextSeq || 0) + 1;
      if (!this.pending && !this.adopting) this.unownedText = true;
      // 主对话自己又出字了：之前的「没跟上」是误报或已自行恢复，收起提示。
      if (this.identityMismatch) { this.identityMismatch = null; this.emit('identity-behind', null); }
    }
    if (p.sessionID !== this.sessionId) {
      // 后台把这段对话续成了新编号、卡片还守着旧号：持续收到同一个陌生编号的正文，核一次能否改绑（watchStranger）。
      this.watchStranger(event, p);
      // 子任务（子 Agent）的事件不混进主对话正文，只归到父卡片的进度里（Lite 体验补齐 subtasks）。
      if (this.liteParity.subtasks || this.guardChildren || this.childQuestions) this.onChildEvent(event, p);
      // 卡片成员（core/member-card-serve.js）：这台 serve 只给这一名成员用，上面别的会话都是它派出的子 Agent（含孙一级）。
      // 子 Agent 的权限请求同样交守卫作答、工具执行同样进安全网，免得派个子任务就绕开守卫；不用再查归属。
      const childSid = p.sessionID || p.part?.sessionID;
      if (this.guardChildren && childSid && (!this.guardTracked || this.children.has(childSid))) this.onGuardedChildEvent(event, p);
      else if (this.childQuestions && event.type === 'question.asked' && childSid && this.children.has(childSid)) this.onQuestion(p);
      else if (!this.guardChildren && this.permissionMode === 'bypassPermissions' && event.type === 'permission.asked' && childSid && this.children.has(childSid)) this.onPermission(p);
      return;
    }
    if (p.backgroundQuery === true) return;
    if (this.pending && !this.pending.submitted) return;
    const messageId = p.messageID || p.part?.messageID || p.info?.id;
    if (this.pending && messageId) {
      if (this.pending.knownMessages.has(messageId)) { this.pending.staleTail = true; return; }
      // 排除式：assistant 消息的 parentID 是本轮开始前就见过的旧消息（预读到的、以前轮次见过的），才记成外来——serve 重推的上一轮回答，
      // 它的正文和后续事件都不进本轮。认不出的 parentID 一律收下：真机群聊轮里守卫会在本轮用户消息之后再插一条用户消息，
      // assistant 挂在那一条下，parentID 不等于 prompt_async 的 message_id（负责人 #1004 P0：按「不等于就是外来」把本轮正文整段滤空）。
      const own = this.pending.userMessageId;
      const info = event.type === 'message.updated' ? p.info : null;
      if (info?.role === 'assistant' && info.id && !this.pending.firstAssistantSeen) {
        this.pending.firstAssistantSeen = true;
        // 诊断（只记 id，不记正文）：下一轮真机能看清本轮 message_id、assistant parentID、assistant id 的关系（负责人 #1004）。
        this.emit('trace', 'assistant-first', { own: own || '', parentID: info.parentID || '', id: info.id });
      }
      if (info?.role === 'assistant' && info.parentID && info.parentID !== own && this.pending.knownMessages.has(info.parentID)) {
        (this.pending.foreignMessages ||= new Set()).add(messageId);
      }
      if (this.pending.foreignMessages?.has(messageId)) { this.pending.staleTail = true; return; }
      this.pending.staleTail = false;
    }
    // 本会话最近一次收到事件的时刻：后台忙标记的上限据此计算（#139 审查 P1：只靠空闲事件复位，断线漏掉空闲会永久为真）。
    this.lastEventAt = Date.now();
    // 卡片成员：接上的终端里手打触发的权限请求、工具执行结果（卡片没有在途轮次）同样交守卫作答、进事后核对，不留给终端里的人直接放行。
    if (!this.pending && this.guardChildren && event.type === 'permission.asked') { this.onPermission(p); return; }
    if (!this.pending && this.guardChildren && event.type === 'message.part.updated' && p.part?.type === 'tool') { this.onGuardedChildEvent(event, p); return; }
    if (!this.pending && !['message.updated', 'session.status', 'session.idle'].includes(event.type)) return;
    if (this.pending && ['message.part.delta', 'message.part.updated', 'permission.asked', 'question.asked'].includes(event.type)) {
      // 按会话记录跟进了一阵、实时内容又来了：告诉卡片换回「已自动接上」，「正在等 X」也不再按记录里的旧工具算（审查 r1：状态行会定格）。
      if (!this.pending.lastLiveAt && this.pending.followingTranscript) { this.pending.followingTranscript = false; this.emit('turn-alive', { source: 'events' }); }
      this.pending.lastLiveAt = Date.now();
    }
    // 空闲快照可能反复送来，不能一直推迟当前消息的确认或掩盖卡死。
    const progressing = ['message.part.delta', 'message.part.updated', 'message.updated', 'permission.asked', 'question.asked'].includes(event.type)
      || (event.type === 'session.status' && p.status?.type === 'busy');
    if (this.pending && progressing) { this.pending.lastEventAt = Date.now(); this.pending.quietExtended = false; }
    // 断线重订后事件流又送来本轮的事件：这一轮还活着，撤掉「结果不明」计时。
    // 只认本轮在推进的事件（出字、工具、回答更新、要审批、转忙碌）；空闲之类的状态事件不算（审查 r1：会把丢了忙碌的那一轮挂到超时）。
    if (this.pending?.recoveryTimer && progressing) this.confirmAlive(this.pending, 'events');
    // 给卡片的「正在工作 / 可能卡住」提示用：每个事件报一次活动（只更新时间戳，不触发界面刷新）。
    if (progressing) this.emit('activity', { visible: ['message.part.delta', 'message.part.updated', 'permission.asked', 'question.asked'].includes(event.type) });
    // 低开销模式 L7：转忙碌、要审批、要回答时唤醒共享 serve；其余事件（输出、答完）只刷新活动时间，2 分钟空闲从这时算起。
    try {
      if ((event.type === 'session.status' && p.status?.type === 'busy') || event.type === 'permission.asked' || event.type === 'question.asked') this.host?.noteActivity?.();
      else this.host?.touchActivity?.();
    } catch { /* 不影响事件处理 */ }
    switch (event.type) {
      case 'session.status':
        if (p.status?.type === 'busy') {
          // 服务端转忙碌就是「已收下并开始执行」的证据：卡片据此确认已送达，不再等第一段正文。
          if (this.pending) { this.pending.sawBusy = true; if (this.pending.submitted) this.emit('turn-busy'); }
          else {
            this.busyWithoutPrompt = true;
            this.busySetAt = Date.now();
            if (this.unclaimedUser) { const text = this.unclaimedUser; this.unclaimedUser = ''; this.adopt(text, this.unclaimedUserAt, this.unclaimedUserId); }
          }
        } else if (p.status?.type === 'idle') this.onIdle();
        break;
      case 'session.idle': this.onIdle(); break;
      case 'session.error':
        if (this.pending && !this.pending.staleTail) {
          // 核对未收件时 Hub 主动要求后台停止。只在仍无执行证据、用户也没按停止时忽略其取消回显。
          if ((p.error?.name === 'MessageAbortedError' || p.result === 'aborted') && this.pending.receiptStopping?.()) break;
          this.pending.sawBusy = true;
          if (p.error?.name === 'MessageAbortedError' || p.result === 'aborted') this.pending.cancelled = true;
          else {
            const raw = p.error?.message || p.error?.name || 'CodeAgent 执行出错';
            // 卡片模式（默认）同样认出「账号没有 CodeAgent 权限 / 部门管控外部模型」，公司版改写成结论 + 原话，
            // 状态行与卡片据此给「改用免费模型」（复审 P0-1；读屏路径见 core/codeagent-screen-error.js）。
            let described = null;
            try { described = require('./codeagent-screen-error').describeNoAccessError(raw, { name: p.error?.name || 'SessionRequestError' }); } catch { described = null; }
            this.pending.error = described || raw;
            this.pending.explicitFailure = true;
          }
        }
        break;
      case 'message.updated': this.onMessage(p.info); break;
      case 'message.part.delta': this.onDelta(p); break;
      case 'message.part.updated': this.onPart(p.part); break;
      case 'permission.asked': this.onPermission(p); break;
      case 'question.asked': this.onQuestion(p); break;
      case 'permission.replied': case 'question.replied': this.noteResolved(event.type, p.requestID); this.emit('request-resolved', p.requestID); break;
      default: break;
    }
  }
  onMessage(info) {
    if (info?.id) this.rememberMessage(info.id);
    // 本轮每条回答的用量快照（同一条回答会多次更新，取各字段最大值），整轮结束时合计交给卡片统计行。
    if (info?.role === 'assistant' && info.id && this.pending) {
      const tokens = messageTokens(info);
      if (tokens) {
        const prior = this.pending.tokens.get(info.id);
        this.pending.tokens.set(info.id, prior ? Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, Math.max(v, prior[k])])) : tokens);
      }
    }
    if (info?.role !== 'user' || !info.id) return;
    const seen = this.userMessages.has(info.id);
    this.userMessages.add(info.id);
    // 同一消息编号可能先到空正文、后补 <task-notification> 正文，且删除已完成任务幂等，每次更新均检查。
    if (this.backgroundTasks.size) this.noteTaskNotification(userText(info));
    const pending = this.pending;
    if (pending) {
      if (pending.submitted && pending.requireTranscriptIdentity && !pending.adopted && !pending.knownMessages.has(info.id)) {
        const ids = [info.id, info.payload?.uuid, info.payload?.message?.id].filter(Boolean);
        pending.observedUserIds ||= new Map();
        const observed = [...new Set([...(pending.observedUserIds.get(info.id) || []), ...ids])];
        for (const id of observed) pending.observedUserIds.set(id, observed);
        const content = squash(userText(info));
        const matchesId = pending.matchedSseUserId === info.id || observed.some(id => pending.userMessageIds?.includes(id));
        if (matchesId || (!pending.matchedSseUserId && content && content === squash(pending.promptText))) {
          pending.matchedSseUserId ||= info.id;
          this.mergeTranscriptIds(pending, observed);
        }
      }
      return;
    }
    if (seen) return;
    const text = userText(info).trim();
    // 同一条消息可能先到空正文、后补正文：空的不算见过，否则补来的后台通知没人接，续答不进卡片（#3144）。
    if (!text) { this.userMessages.delete(info.id); return; }
    this.emit('external-user-message', info.id);
    // 事件顺序不保证：用户消息先到时记下来，等 busy 到了再接管。
    if (!this.busyWithoutPrompt) { this.unclaimedUser = text; this.unclaimedUserAt = messageCreatedAt(info); this.unclaimedUserId = info.id; return; }
    this.adopt(text, messageCreatedAt(info), info.id);
  }
  mergeTranscriptIds(pending, ids) {
    const previous = pending.userMessageIds || [];
    const merged = [...new Set([...previous, ...ids])];
    if (merged.length === previous.length) return;
    pending.userMessageIds = merged;
    this.emitTranscriptBinding(pending);
  }
  emitTranscriptBinding(pending) {
    if (!pending.requireTranscriptIdentity) return;
    this.emit('transcript-binding', { transcriptBase: pending.transcriptBase, userMessageIds: pending.userMessageIds || [] });
  }
  // 用户在后台真实终端里自己发的话：卡片接成新一轮，内容照常显示。斜杠命令是终端本地操作，不进卡片。
  adopt(text, at = 0, id = '') {
    if (this.adopting || text.startsWith('/')) return;
    this.adopting = { text, idle: false, at, id: id || '' };
    this.emit('external-prompt', text);
  }
  cancelAdopt(text) { if (this.adopting?.text === text) this.adopting = null; }
  onIdle() {
    // 上一轮结束时会话记录有多长：之后接管的一轮只在这之后新写的部分里找起点（审查 r2：同一句话连发，旧轮离得很近时会认错）。
    this.idleSize = this.transcriptSize();
    // 后台忙过一轮、卡片没接管（没有本卡的一轮、也没在接管）：告诉会话层按记录补（断流复现 c2）。
    const unowned = !this.pending && !this.adopting && (this.busyWithoutPrompt || this.unownedText);
    this.busyWithoutPrompt = false;
    this.unownedText = false;
    this.unclaimedUser = '';
    if (this.adopting) this.adopting.idle = true;
    if (unowned) { this.unownedIdleAt = Date.now(); this.emit('unowned-idle'); }
    // 只给已确认提交、事件流完整、服务端明确报错后回到空闲的空回合出具证据。
    // 超时、断线后补账、工具、权限、任何字块均不能靠“最终文本空”推断未执行。
    // 卡片没跟上后台（identityMismatch：后台可能已换了会话号在跑）时看不全事件，同样不出证据，免得重发成两遍。
    // 本轮已见到陌生编号在出字、10 秒核对还没出结果（等待中或正在问服务端）时也一样：那可能就是本轮的回答。
    const p = this.pending;
    const unproven = !!p && (this.stranger?.pending === p || this.healProbe === p);
    if (p?.explicitFailure && p.promptAccepted && !this.identityMismatch && !unproven && !p.staleTail && !p.cutAt && !p.lastLiveAt
        && !p.receiptUnconfirmed && !p.adopted && !p.followingTranscript && !p.tokens.size) p.emptyRejection = true;
    this.finishTurn();
    this.emit('serve-idle');
  }
  onDelta({ messageID, partID, field, delta }) {
    if (!delta || (field !== 'text' && field !== 'thinking')) return;
    if (this.pending) this.pending.sawBusy = true;
    if (messageID) this.rememberMessage(messageID);
    // 恢复后的 delta 没有位置；等 SSE 全文更新再续接。
    const key = `${messageID}:${partIndex(partID)}:${field === 'text' ? 'text' : 'thinking'}`;
    if (this.snapshotRequired && !this.deltaReady.has(key)) return;
    if (this.lastDeltaField !== field) { this.lastDeltaField = field; this.emit('activity', { visible: true, step: field === 'text' ? '正在写回答' : '正在思考' }); }
    this.parts.set(key, (this.parts.get(key) || '') + delta);
    this.chunk(field === 'text', key, delta);
  }
  chunk(isText, messageId, text) {
    this.update({ sessionUpdate: isText ? 'agent_message_chunk' : 'agent_thought_chunk', messageId, content: { type: 'text', text } });
  }
  onPart(part) {
    if (!part) return;
    if (this.pending) this.pending.sawBusy = true;
    if (part.messageID) this.rememberMessage(part.messageID);
    if (part.type === 'text' || part.type === 'reasoning') {
      const field = part.type === 'text' ? 'text' : 'thinking';
      const key = `${part.messageID}:${partIndex(part.id)}:${field}`;
      const seen = this.parts.get(key) || '';
      const full = String(part.text || '');
      // 流内全文追上旧前缀后，这个 part 后续的 delta 才有可靠的起点。
      if (full.startsWith(seen)) this.deltaReady.add(key);
      if (full.length > seen.length && full.startsWith(seen)) {
        this.parts.set(key, full);
        this.chunk(part.type === 'text', key, full.slice(seen.length));
      }
      return;
    }
    if (part.type !== 'tool' || !part.callID) return;
    const state = part.state || {};
    const status = state.status === 'completed' ? 'completed' : state.status === 'error' ? 'failed' : 'in_progress';
    const output = state.output ?? state.error;
    const failure = state.error || output;
    if (status === 'failed' && /(?:permission|approval|授权|批准)/i.test(failure) && /(?:timed?\s*out|expired|超时|过期|失效)/i.test(failure)) {
      this.emit('permission-timeout', part.callID);
    }
    const first = !this.toolsSeen.has(part.callID);
    this.toolsSeen.add(part.callID);
    if (status !== 'in_progress') this.activeTools.delete(part.callID);
    else if (!this.completedTools.has(part.callID)) this.activeTools.add(part.callID);
    // 工具执行成功（每个调用只报一次）：卡片成员守卫据此核对「受守卫的工具是否都经过了权限请求」。serve 是在工具开始执行之后才发权限请求的
    //（真机 12-05：工具先进 running 再问），所以按「执行成功」核对；被拒的工具以出错收尾，不会被当成越过守卫。
    if (state.status === 'completed' && !this.completedTools.has(part.callID)) {
      this.completedTools.add(part.callID);
      this.emit('tool-finished', { callID: part.callID, tool: String(part.tool || ''), input: state.input || {}, output: String(state.output ?? '').slice(0, 4000) });
      this.noteBackgroundAndTimer(part, state);
    } else if (status === 'failed' && this.endBackgroundTask(part.callID)) {
      this.emit('background-tasks', [...this.backgroundTasks.values()].map(t => ({ ...t })));
    }
    const tool = this.liteParity.toolDisplay ? normalizeTool(part) : null;
    // 派出子任务的工具：serve 在 metadata 里报子会话号时记下，子会话的事件按它归到这张卡（字段待真机样本确认）。
    const childId = state.metadata?.sessionId || state.metadata?.sessionID;
    if ((this.liteParity.subtasks || this.guardChildren) && typeof childId === 'string' && childId && childId !== this.sessionId) {
      this.trackChild(childId, { title: String(state.input?.description || state.title || part.tool || '子任务').slice(0, 80) });
    }
    const title = toolTitle(part);
    this.emit('activity', { visible: true, step: tool ? title.replace(/^[^·]+?(?= · |$)/, tool.name) : title });
    this.update({ sessionUpdate: first ? 'tool_call' : 'tool_call_update', toolCallId: part.callID, title: toolTitle(part),
      kind: tool?.kind || 'other', status, rawInput: state.input || {},
      ...(tool ? { hubTool: { name: tool.name, input: tool.input, ...(tool.partial ? { partial: true } : {}) } } : {}),
      ...(output == null ? {} : { content: [{ type: 'content', content: { type: 'text', text: String(output) } }] }) });
  }
  // 后台命令（run_in_background）与定时唤醒（ScheduleWakeup / CronCreate）的事实采集，供侧栏「等后台 / 定时待唤醒」使用。
  pruneExpiredCrons(now = Date.now()) {
    let changed = false;
    for (const [key, cron] of this.sessionCrons) {
      if (cron && cron.recurring === false && Number(cron.expiresAt) > 0 && now > Number(cron.expiresAt)) {
        this.sessionCrons.delete(key);
        changed = true;
      }
    }
    return changed;
  }
  noteBackgroundAndTimer(part, state) {
    const tool = String(part?.tool || '');
    const input = state?.input && typeof state.input === 'object' ? state.input : {};
    const out = String(state?.output ?? '');
    const now = Date.now();
    if (this.pruneExpiredCrons(now)) {
      this.emit('session-crons', [...this.sessionCrons.values()].map(c => ({ ...c })));
    }
    if (input.run_in_background === true) {
      const idMatch = /(?:background with ID|agentId|task[_ -]?id|taskId|shell[_ -]?id|shellId|bash[_ -]?id|bashId)\s*[:=]\s*["']?([A-Za-z0-9_-]+)/i.exec(out);
      const taskId = idMatch ? idMatch[1] : part.callID;
      const type = /^(?:task|agent)$/i.test(tool) ? 'local_agent' : 'local_bash';
      const desc = String(input.description || input.command || tool || '后台任务').replace(/\s+/g, ' ').trim().slice(0, 160);
      this.backgroundTasks.set(part.callID, { id: taskId, callId: part.callID, type, description: desc, startedAt: now,
        ...(type === 'local_bash' && input.command ? { command: String(input.command).slice(0, 400) } : {}) });
      if (this.backgroundTasks.size > 16) this.backgroundTasks.delete(this.backgroundTasks.keys().next().value);
      this.emit('background-tasks', [...this.backgroundTasks.values()].map(t => ({ ...t })));
      return;
    }
    if (/^(?:task_?output|bash_?output|kill_?shell|task_?stop)$/i.test(tool)) {
      const refId = String(input.task_id || input.taskId || input.bash_id || input.bashId || input.shell_id || input.shellId || input.id || '').trim();
      const killed = /^(?:kill_?shell|task_?stop)$/i.test(tool);
      const settled = killed || (/(?:\bstatus\s*[:=]\s*(?:completed|failed|killed|stopped|error|cancelled)\b|\b(?:exited with code|process exited|finished|completed)\b)/i.test(out)
        && !/\b(?:still running|in_progress|running)\b/i.test(out));
      // 缺少有效编号时绝不误清其他仍在运行的后台任务。
      if (refId && settled && this.backgroundTasks.size) {
        let changed = false;
        for (const [key, task] of this.backgroundTasks) {
          if (key === refId || task.id === refId || task.callId === refId) {
            this.endBackgroundTask(key);
            changed = true;
            break;
          }
        }
        if (changed) this.emit('background-tasks', [...this.backgroundTasks.values()].map(t => ({ ...t })));
      }
      return;
    }
    if (/^schedule_?wakeup$/i.test(tool)) {
      if (input.stop === true) { this.emit('scheduled-wakeup', null); return; }
      const delay = Number(input.delaySeconds);
      if (!Number.isFinite(delay) || delay <= 0) return;
      const seconds = Math.min(3600, Math.max(60, delay));
      this.emit('scheduled-wakeup', { at: now + seconds * 1000, setAt: now, reason: typeof input.reason === 'string' ? input.reason.slice(0, 120) : '' });
      return;
    }
    if (/^cron_?create$/i.test(tool)) {
      const idMatch = /(?:cron[_ -]?id|cronId|job[_ -]?id|jobId|schedule[_ -]?id|["']?id["']?)\s*[:=]\s*["']?([A-Za-z0-9_-]+)/i.exec(out);
      const id = idMatch ? idMatch[1] : part.callID;
      const schedule = String(input.cron || input.schedule || '').slice(0, 60);
      const recurring = input.recurring !== false;
      const nextAt = computeNextCronAt(schedule, now);
      // 一次性定时任务算不出下次时间时设 24h 上限，避免执行后永久挂成「定时待唤醒」。
      const expiresAt = recurring ? 0 : (nextAt > 0 ? nextAt + 2 * 60_000 : now + 24 * 3600_000);
      this.sessionCrons.set(id, {
        id,
        callId: part.callID,
        idUnverified: !idMatch,
        schedule,
        prompt: String(input.prompt || '').slice(0, 120),
        recurring,
        createdAt: now,
        ...(nextAt > 0 ? { nextAt } : {}),
        ...(expiresAt > 0 ? { expiresAt } : {}),
      });
      if (this.sessionCrons.size > 20) this.sessionCrons.delete(this.sessionCrons.keys().next().value);
      this.emit('session-crons', [...this.sessionCrons.values()].map(c => ({ ...c })));
      return;
    }
    if (/^cron_?delete$/i.test(tool)) {
      const id = String(input.id || input.cron_id || input.cronId || input.job_id || input.jobId || '').trim();
      if (!id) return;
      let deleted = this.sessionCrons.delete(id);
      if (!deleted) {
        for (const [key, cron] of this.sessionCrons) {
          if (cron && (cron.id === id || cron.callId === id)) {
            this.sessionCrons.delete(key);
            deleted = true;
            break;
          }
        }
      }
      if (!deleted && this.sessionCrons.size === 1) {
        const [[onlyKey, onlyCron]] = this.sessionCrons.entries();
        if (onlyCron && onlyCron.idUnverified) {
          this.sessionCrons.delete(onlyKey);
          deleted = true;
        }
      }
      if (deleted) this.emit('session-crons', [...this.sessionCrons.values()].map(c => ({ ...c })));
    }
  }
  // 收到结束的后台任务另记一份：断线清空列表不算结束（#3144）。
  endBackgroundTask(key) {
    const task = this.backgroundTasks.get(key);
    if (!task) return false;
    this.endedBackgroundTasks.set(key, { ...task, endedAt: Date.now() });
    if (this.endedBackgroundTasks.size > 64) this.endedBackgroundTasks.delete(this.endedBackgroundTasks.keys().next().value);
    return this.backgroundTasks.delete(key);
  }
  noteTaskNotification(text) {
    const raw = String(text || '');
    if (!this.backgroundTasks.size || !raw.includes('<task-notification')) return;
    if (/previous .{0,40}process exited|before the previous session ended|__orphan_summary__/i.test(raw)) {
      this.backgroundTasks.clear();
      this.emit('background-tasks', []);
      return;
    }
    // 逐块解析 <task-notification>...</task-notification>，禁止把块 1 的编号和块 2 的终态拼在一起。
    let changed = false;
    const blocks = [...raw.matchAll(/<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/gi)];
    for (const match of blocks) {
      const block = match[1] || '';
      if (!/<status>\s*(completed|failed|killed|stopped|error|cancelled|canceled)\s*<\/status>/i.test(block)) continue;
      const toolId = (/<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/i.exec(block) || [])[1];
      const taskId = (/<task-id>\s*([^<\s]+)\s*<\/task-id>/i.exec(block) || [])[1];
      if (toolId && this.endBackgroundTask(toolId)) {
        changed = true;
      } else if (taskId) {
        for (const [k, v] of this.backgroundTasks) {
          if (k === taskId || v.id === taskId || v.callId === taskId) {
            this.endBackgroundTask(k);
            changed = true;
            break;
          }
        }
      }
    }
    if (changed) this.emit('background-tasks', [...this.backgroundTasks.values()].map(t => ({ ...t })));
  }
  // 子任务进度：serve 的 session.created / session.updated 带 parentID，或父会话的派活工具在 metadata 里报子会话号。
  // 只记标题、最近一步、是否结束，供父卡片显示「N 个子任务进行中」；子任务正文不进主对话。
  trackChild(id, patch) {
    const prior = this.children.get(id);
    const next = { ...(prior || { id, title: '子任务', step: '', done: false, startedAt: Date.now() }), ...patch };
    if (prior && JSON.stringify(prior) === JSON.stringify(next)) return;
    this.children.set(id, next);
    if (this.children.size > 50) this.children.delete(this.children.keys().next().value);
    this.emit('subtasks', [...this.children.values()]);
  }
  onChildEvent(event, p) {
    const info = p.info;
    // 孙一级（子 Agent 再派子 Agent）同样归到本卡片。
    if ((event.type === 'session.created' || event.type === 'session.updated') && info?.id && (info.parentID === this.sessionId || (info.parentID && this.children.has(info.parentID)))) {
      this.trackChild(info.id, { title: String(info.title || this.children.get(info.id)?.title || '子任务').slice(0, 80) });
      return;
    }
    const sid = p.sessionID || p.part?.sessionID || p.info?.sessionID;
    if (!sid || !this.children.has(sid)) return;
    if (this.pending) this.pending.lastEventAt = Date.now();
    this.emit('activity', { visible: false });
    if (event.type === 'session.idle' || (event.type === 'session.status' && p.status?.type === 'idle')) this.trackChild(sid, { done: true });
    else if (event.type === 'session.status' && p.status?.type === 'busy') this.trackChild(sid, { done: false });
    else if (event.type === 'session.error') this.trackChild(sid, { done: true, error: String(p.error?.message || p.error?.name || '出错').slice(0, 120) });
    else if (event.type === 'message.part.updated' && p.part?.type === 'tool') this.trackChild(sid, { step: toolTitle(p.part).slice(0, 120), done: false });
    else if ((event.type === 'message.part.delta' && p.field === 'text') || (event.type === 'message.part.updated' && p.part?.type === 'text')) this.trackChild(sid, { step: '正在写回答', done: false });
  }
  onGuardedChildEvent(event, p) {
    if (event.type === 'permission.asked') this.onPermission(p);
    // 共用 serve 时子 Agent 的提问也交本会话处理（无人值守的会话会自动拒绝），免得挂在没人看的地方。
    else if (event.type === 'question.asked' && this.guardTracked) this.onQuestion(p);
    else if (event.type === 'message.part.updated' && p.part?.type === 'tool' && p.part.callID && p.part.state?.status === 'completed' && !this.completedTools.has(p.part.callID)) {
      this.completedTools.add(p.part.callID);
      this.emit('tool-finished', { callID: p.part.callID, tool: String(p.part.tool || ''), input: p.part.state?.input || {}, output: String(p.part.state?.output ?? '').slice(0, 4000), child: true });
    }
  }
  // 新一轮开始时清掉上一轮已结束的子任务，进行中的保留。
  resetChildren() {
    let changed = false;
    for (const [id, child] of this.children) if (child.done) { this.children.delete(id); changed = true; }
    if (changed) this.emit('subtasks', [...this.children.values()]);
  }
  onPermission(p) {
    const id = 'permission:' + p.id;
    this.incoming.set(id, { kind: 'permission', requestId: p.id });
    const file = p.metadata?.filepath || p.metadata?.command || '';
    this.emit('request', { id, method: 'session/request_permission', params: { sessionId: this.sessionId,
      toolCall: { toolCallId: p.tool?.callID || p.id, title: file ? `${p.permission} · ${file}` : String(p.permission || '工具'), rawInput: { ...(p.metadata || {}), ...((() => {
        // 元数据里的 patterns 与顶层 patterns 合并去重：只取一边会漏掉另一边的位置（复审五 P2-1）。
        const merged = [...new Set([].concat(Array.isArray(p.metadata?.patterns) ? p.metadata.patterns : [], Array.isArray(p.patterns) ? p.patterns : []))];
        return merged.length ? { patterns: merged } : {};
      })()) },
        _meta: { servePermission: String(p.permission || '') } },
      options: PERMISSION_OPTIONS } });
  }
  onQuestion(p) {
    const id = 'question:' + p.id;
    const questions = p.questions || [];
    this.incoming.set(id, { kind: 'question', requestId: p.id, questions });
    this.emit('request', { id, method: 'session/request_permission', params: { sessionId: this.sessionId,
      toolCall: { toolCallId: p.tool?.callID || p.id, title: 'CodeAgent 需要你的回答',
        _meta: { qwenInteractionKind: 'user_question', qwenQuestions: questions, questionTitle: 'CodeAgent 需要你的回答' } },
      options: [{ optionId: 'answer', name: '提交回答', kind: 'allow_once' }, { optionId: 'cancel', name: '取消', kind: 'reject_once' }] } });
  }
  finishTurn() {
    const pending = this.pending;
    if (!pending || pending.staleTail || (!pending.sawBusy && !(pending.receiptUnconfirmed && pending.cancelled))) return;
    // 这一轮事件流断过（断流复现 b2）：重订后只来增量、全文快照不再来，断开那段正文就缺了。按「答完」收尾前先按会话记录补一次
    // （settleFromTranscript 只补卡片缺的、再按记录收尾）；记录还没写完或认不出，隔一下再看一次，仍不行就照原样收尾。
    // 补读进行中再来的空闲事件（serve 会连发 session.status idle 和 session.idle）不抢先收尾。
    if (pending.cutFilling) return;
    if (pending.cutAt && !pending.cutChecked && !pending.cancelled && !pending.error && pending.submitted && this.host?.configDir) {
      pending.cutChecked = true;
      pending.cutFilling = true;
      pending.lastLiveAt = 0;
      const fallback = () => { pending.cutFilling = false; if (this.pending === pending && !this.closed) this.finishTurn(); };
      // 记录可能晚落盘、新终点要再核一次才算稳（tentative）：最多核 CUT_SETTLE_TRIES 次，仍认不出才照原样收尾（R21 P1-3）。
      const attempt = tries => {
        if (this.pending !== pending || this.closed) return;
        void this.checkTranscript(pending).then(ok => {
          if (ok || this.pending !== pending) return;
          // 次数用完时若刚认出新终点（待确认），再多核一次确认它，不在最后一刻丢掉（R22 P1-3）。
          if (tries + 1 >= CUT_SETTLE_TRIES && !(pending.tentative && tries + 1 < CUT_SETTLE_TRIES + 2)) { fallback(); return; }
          setTimeout(() => attempt(tries + 1), CUT_SETTLE_RETRY_MS).unref?.();
        }, fallback);
      };
      attempt(0);
      this.emit('trace', 'stream-gap-fill', { reason: 'transport-cut' });
      return;
    }
    this.releaseTurn();
    this.idleSize = this.transcriptSize();
    // 主轮结束时还没收到结束信号的子任务一并收起，进度不一直挂着。
    let settledChildren = false;
    for (const [id, child] of this.children) if (!child.done) { this.children.set(id, { ...child, done: true, step: child.step || '随主任务结束' }); settledChildren = true; }
    if (settledChildren) this.emit('subtasks', [...this.children.values()]);
    clearTimeout(pending.timer);
    clearTimeout(pending.recoveryTimer);
    clearInterval(pending.transcriptTimer);
    // 这一轮在本号上收了尾：卡片跟得上，收起「没跟上」（复审 P1-3：没有正文就结束的轮次以前一直挂着）。
    if (this.identityMismatch) { this.identityMismatch = null; this.emit('identity-behind', null); }
    const usage = turnTokenUsage(pending.tokens);
    if (pending.cancelled) pending.resolve({ stopReason: 'cancelled', ...(usage ? { usage } : {}) });
    else if (pending.error) {
      const error = new Error(pending.error);
      if (pending.emptyRejection) error.emptyRejection = true;
      pending.reject(error);
    }
    else pending.resolve({ stopReason: pending.stopReason || 'end_turn', ...(usage ? { usage } : {}),
      ...(typeof pending.answerText === 'string' ? { answerText: pending.answerText } : {}) });
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.host?.off('exit', this.onHostExit);
    this.retirement?.forget(this);
    try { this.sse?.destroy(); } catch { /* 已断开 */ }
    const failure = error instanceof Error ? error : new Error(String(error));
    this.closeError = failure; // 重连流程可能比「断开」通知先醒：原因留在连接上，不靠通知先到
    // 还没走到发送那一步就断了：消息肯定没送出去，照实说「未发出」，不记成「结果不明」（等记录也等不到）。
    const unsent = !!this.pending && !this.pending.submitted;
    if (unsent) {
      this.rejectBeforeSend(this.pending.ahead ? '后台连接已关闭，这条消息未发出。' : `CodeAgent 后台连接断了，这条消息未发出，请再发一次（${failure.message}）。`);
    }
    const pending = this.pending;
    this.releaseTurn();
    if (this.backgroundTasks.size) { this.backgroundTasks.clear(); this.emit('background-tasks', []); }
    if (this.sessionCrons.size) { this.sessionCrons.clear(); this.emit('session-crons', []); }
    clearTimeout(pending?.timer);
    clearTimeout(pending?.recoveryTimer);
    clearInterval(pending?.transcriptTimer);
    if (pending) { const uncertain = new Error(failure.message); uncertain.uncertain = true; pending.reject(uncertain); }
    // 会话层收到断开会把还开着的一轮记成「结果不明」：未发出的先按「未发出」结算完，再通知断开。
    if (unsent) setImmediate(() => this.emit('disconnect', failure)); else this.emit('disconnect', failure);
  }
  close() { clearTimeout(this.stranger?.timer); this.fail(new Error('CodeAgent serve 连接已关闭')); }

  // ---- 卡片没跟上后台的自愈（#3050/#2912）----
  // 只在本卡有一轮已发出、还没收尾时看（普通卡片共用一台 serve，空闲时别的卡片的正文不能拿来当线索，R19 P0）：
  // 同一个陌生编号持续有正文、而主对话这段时间一个字没有；子 Agent（已登记的子任务、serve 报过 parentID 的）、
  // 成员卡片（guardChildren：这台 serve 上别的会话都是它派出的子 Agent）一律不看。等满 HEAL_WAIT_MS 核一次，每个编号只核一次。
  watchStranger(event, p) {
    if (this.guardChildren || this.closed) return;
    const info = p.info;
    if ((event.type === 'session.created' || event.type === 'session.updated') && info?.id && info.parentID) {
      (this.parented ||= new Set()).add(info.id);
      if (this.stranger?.sid === info.id) { clearTimeout(this.stranger.timer); this.stranger = null; }
      return;
    }
    if (!this.pending?.submitted) return;
    const sid = p.sessionID || p.part?.sessionID;
    if (!sid || sid === this.sessionId || this.children.has(sid) || this.parented?.has(sid) || this.healTried?.has(sid)) return;
    if (!isTextEvent(event, p)) return;
    // 同一台 serve 上别的卡片、或 Hub 里别的会话正在用的号：那是它们自己的正文，不是本卡的线索（复审 P1-3）。
    if (this.candidateTaken(sid)) { (this.healTried ||= new Set()).add(sid); return; }
    const now = Date.now();
    if (this.stranger?.sid !== sid) {
      clearTimeout(this.stranger?.timer);
      this.stranger = { sid, firstAt: now, count: 0, mainSeq: this.mainTextSeq || 0, pending: this.pending };
      const timer = setTimeout(() => this.checkStranger(sid), HEAL_WAIT_MS);
      timer.unref?.();
      this.stranger.timer = timer;
    }
    this.stranger.count += 1;
    this.stranger.lastAt = now;
  }
  async checkStranger(sid) {
    const s = this.stranger;
    if (!s || s.sid !== sid || this.closed) return;
    this.stranger = null;
    // 主对话这段时间有正文、那一轮已收尾：卡片跟得上，陌生编号是别的会话，不动。只来过一条也不算「持续」。
    if ((this.mainTextSeq || 0) !== s.mainSeq || s.count < 2 || this.pending !== s.pending || this.children.has(sid) || this.parented?.has(sid)) return;
    (this.healTried ||= new Set()).add(sid);
    this.healProbe = s.pending;
    try { await this.probeRebind(sid, 'watch'); }
    catch { this.emit('trace', 'identity-rebind-refused', { from: String(this.sessionId).slice(0, 12), to: String(sid).slice(0, 12), reason: 'probe-failed', via: 'watch' }); }
    finally { if (this.healProbe === s.pending) this.healProbe = null; }
  }
  // 这个编号已被别处占着：同一台 serve 上别的卡片（retirement.inUse）、或 Hub 里另一个开着的会话（identityTaken，由会话层给）。
  candidateTaken(sid) {
    if (this.host?.retirement?.inUse?.(sid, this) || this.retirement?.inUse?.(sid, this)) return 'taken-by-card';
    try { if (typeof this.identityTaken === 'function' && this.identityTaken(sid)) return 'taken-by-session'; } catch { return 'taken-check-failed'; }
    return '';
  }
  // 核一次：只认服务端证明——GET 旧号被答成这个新号（同 _load 的判据），且新号没被别处占着。证明不了就不绑，卡片给「重新接上」。
  // expect 为空（用户点「重新接上」）时：服务端答成哪个号就按哪个号核。
  async probeRebind(expect, via) {
    const from = this.sessionId;
    const res = await this.call('GET', `/api/v2/session/${encodeURIComponent(from)}${this.query}`, undefined, 10000);
    if (this.closed || this.sessionId !== from) return false;
    const judged = res.status >= 200 && res.status < 300
      ? judgeLoadedIdentity({ requested: from, body: res.json, cwd: this.cwd, taken: id => this.candidateTaken(id) }) : { id: from, refuse: 'probe-' + (res.status || 'failed') };
    if (judged.rebound && (!expect || judged.id === expect)) { this.adoptSession(judged.id, judged.rebound.why, via); return true; }
    const why = judged.refuse || (judged.rebound ? 'server-mapped-elsewhere' : 'unproven');
    this.emit('trace', 'identity-rebind-refused', { from: String(from).slice(0, 12), to: String(expect || judged.reported || '').slice(0, 12), reason: why, via });
    // 只有「服务端没证明」才亮「卡片没跟上后台」；查明是子 Agent、别的目录、别处占着的号，那正文本来就不是本卡的，不打扰（复审 P1-3）。
    if (why !== 'unproven' && via !== 'user') return false;
    this.identityMismatch = { requested: from, reported: expect || judged.reported || '', why, at: Date.now() };
    this.emit('identity-behind', { ...this.identityMismatch });
    return false;
  }
  adoptSession(sid, why, via) {
    const from = this.sessionId;
    this.sessionId = sid;
    this.transcriptFile = null;
    this.identityMismatch = null;
    // 改绑前漏掉的正文和终态按会话记录补（R19 P1-2）：旧文件的偏移不能用在新文件上，按本轮身份从新记录尾部重认；马上核一次，之后照常轮询。
    this.verifyAnswers = true;
    const pending = this.pending;
    if (pending?.submitted) {
      pending.transcriptBase = null;
      pending.transcriptStamp = null;
      pending.tentative = null;
      pending.lastLiveAt = 0;
      // 改绑前新号的 busy 已被丢掉：本轮视作已开跑，之后的空闲事件能收尾（复审 P1-2b）；
      // 按「断过流」处理：收尾前先按记录补齐改绑前漏掉的正文（finishTurn 的补读，复审 P1-2a）。
      pending.sawBusy = true;
      pending.cutAt ||= Date.now();
      pending.cutChecked = false;
      // 改绑前漏掉了开头：之后的增量没有起点，等全文快照或按记录补（同断流，R21 P1-4：以前末尾增量先进卡片，补读又整段追加成「CABC」）。
      this.snapshotRequired = true;
      this.deltaReady?.clear?.();
      if (pending.requireTranscriptIdentity) this.emitTranscriptBinding(pending);
      this.watchTranscript(pending);
      setImmediate(() => { void this.checkTranscript(pending); });
    }
    this.emit('trace', 'identity-rebind', { from: String(from).slice(0, 12), to: String(sid).slice(0, 12), reason: why, via });
    this.emit('identity-rebind', { from, to: sid, why, via });
  }
}

// 轻量 5 段 cron 表达式下次触发时刻推算（用于一次性 Cron 到期自动清理与展示）。
function parseCronField(field, min, max, isDow = false) {
  const out = new Set();
  const raw = String(field || '').trim();
  if (!raw) return null;
  for (const part of raw.split(',')) {
    const [rangePart, stepPart] = part.trim().split('/');
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
        start = a;
        end = b;
      } else {
        const n = Number(rangePart);
        if (!Number.isInteger(n)) return null;
        start = n;
        end = stepPart !== undefined ? max : n;
      }
    }
    if (start < min || end > (isDow ? 7 : max) || start > end) return null;
    for (let v = start; v <= end; v += step) {
      out.add(isDow && v === 7 ? 0 : v);
    }
  }
  return out.size ? out : null;
}

function computeNextCronAt(expr, fromMs = Date.now()) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return 0;
  const mins = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const doms = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12);
  const dows = parseCronField(parts[4], 0, 6, true);
  if (!mins || !hours || !doms || !months || !dows) return 0;
  const domWild = parts[2].trim() === '*';
  const dowWild = parts[4].trim() === '*';
  const d = new Date(Number(fromMs) || Date.now());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = d.getTime() + 366 * 24 * 3600_000;
  while (d.getTime() <= limit) {
    if (!months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    const domHit = doms.has(d.getDate());
    const dowHit = dows.has(d.getDay());
    const dayOk = domWild && dowWild ? true : domWild ? dowHit : dowWild ? domHit : (domHit || dowHit);
    if (!dayOk) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!mins.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return 0;
}

module.exports = { CodeAgentServeClient, PERMISSION_OPTIONS, canonicalDir, judgeLoadedIdentity, HEAL_WAIT_MS, locateCodeAgentTranscript, transcriptTurnOutcome,
  createTranscriptTurnReader, normalizeTool, messageTokens, turnTokenUsage, computeNextCronAt, TOOL_WAIT_DEFAULT_MS, TOOL_WAIT_GRACE_MS, TOOL_WAIT_MAX_MS };
