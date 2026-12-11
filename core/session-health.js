'use strict';
// 会话「详细信息 · 体检」（2026-12-11）：把一段会话的轮次记录汇总成给用户看的体检结论，和随一键反馈附给维护人的开发者指标。
// 取舍（2026-12-11 用户拍板，竞品观测看板「取其精华去其糟粕」）：
//   给用户看：每轮失败与出错轮次、速度与首次响应（带白话原因）、步骤轨迹白话版、额度消耗。
//   不给用户看：缓存读写 token、命中率、按模型调用、错误指纹——只进 devMetricsText()，随一键反馈脱敏后附给维护人。
// 只用记录里已有的结构化数据：拿不到的项给 null，界面写「这个会话没有这项数据」；慢的原因判断不了就写「不确定」，不编。
// 隐私（审查 12-11 返工）：
//   · 失败只按结构化字段判（工具 isError/status/退出码、回答 nativeOutcome/stopReason/error/isApiErrorMessage），不按正文前缀猜；
//   · 报错只取「报错那一行」作指纹（错误类型 + 截短），绝不截回答正文或工具整段输出；
//   · 命令只显示程序名 + 安全子命令，网页只显示协议 + 域名；所有外发文字再过 scrubSecrets（凭据、工号、内网地址与路径）。
// 输入 turns 是 parse-session-transcript / 卡片视图里的轮次（user：{role,text,ts}；assistant：{ts,tsEnd,durationMs,
//   displayMessages[{ts}],toolCalls[{name,input,isError,status,exitCode,startedAt,durationMs,result}],model,thinking,usage,generation,nativeOutcome}）。
const { normalizeToolActivity } = require('./turn-presentation');
const { sanitizeForPublicIssue } = require('./hub-feedback-issue');

const SLOW_MIN_MS = 60 * 1000;        // 一轮超过 1 分钟、且是中位数 1.5 倍以上才算「慢」
const FIRST_TOKEN_SLOW_MS = 15 * 1000; // 首次响应等超过 15 秒值得解释
const TRAIL_ROUNDS = 10; // 界面按高度分页（每页约 5 轮），这里多给几轮供翻页
const TRAIL_LINES = 6;

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const cut = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

// ---- 脱敏（界面显示与外发共用）----
// 工号：字母 + 8 位数字（不含 v 开头的版本号）、可带 1–3 位前缀的 wx + 6–7 位数字，不分大小写。
// 内网：私网 IP、公司内网域名（连同后面的整段路径）。域名用转义写，源码里不出现公司域名字样。
const SECRET_RULES = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi, '$1<凭据>@'], // 贪婪到 authority 里最后一个 @：密码里带 @ 也整段隐去
  [/(-H\s*["']?\s*(?:authorization|cookie|x-api-key|api-key|x-auth-token)\s*:\s*)[^"'\r\n]+/gi, '$1<已隐去>'],
  [/(--?(?:token|api[-_]?key|access[-_]?token|password|passwd|secret|auth|key|user|username|cookie)(?:\s+|=))("[^"]*"|'[^']*'|\S+)/gi, '$1<已隐去>'],
  [/(\s-u\s*)("[^"]*"|'[^']*'|\S+)/g, '$1<已隐去>'],
  [/(\s-p)(?!\s)("[^"]*"|'[^']*'|\S+)/g, '$1<已隐去>'], // -p"带 空格 的口令" 整段隐去
  [/\b([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PWD|AUTH|COOKIE)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=<已隐去>'], // 不分大小写、前缀可空：my_api_token=…、auth=…
  [/([?&](?:access_token|token|key|api_key|apikey|sig|signature|password|auth)=)[^&#\s]+/gi, '$1<已隐去>'],
];
const EMPLOYEE_ID = /(?<![A-Za-z0-9])(?:[a-uw-z]\d{8}|[a-z]{0,3}wx\d{6,7})(?![A-Za-z0-9])/gi;
const INTRANET_URL = new RegExp('(?:\\b[a-z][a-z0-9+.-]*://)?(?:[a-z0-9-]+\\.)+(?:in)?(?:\\x68uawei|\\x68isilicon)\\.(?:com|net|cn)(?::\\d+)?(?:/[^\\s"\'<>）)]*)?', 'gi');
function scrubSecrets(text) {
  let out = String(text || '');
  for (const [re, to] of SECRET_RULES) out = out.replace(re, to);
  out = out.replace(INTRANET_URL, '<内网地址>').replace(EMPLOYEE_ID, '<工号>');
  out = sanitizeForPublicIssue(out); // 本机路径、私网 IP、令牌形态等公开级脱敏
  return out.replace(EMPLOYEE_ID, '<工号>');
}

// 命令只留程序名 + 最多 1 个常见子命令（如 npm test、git status），其余参数一律折成「…」，最后再过一遍 scrubSecrets。
const SAFE_SUBS = new Set(['test', 'run', 'install', 'i', 'ci', 'build', 'start', 'lint', 'exec', 'status', 'diff', 'log', 'show', 'add',
  'commit', 'push', 'pull', 'fetch', 'clone', 'checkout', 'switch', 'branch', 'merge', 'rebase', 'reset', 'restore', 'stash', 'init',
  'list', 'ls', 'get', 'describe', 'apply', 'delete', 'logs', 'ps', 'up', 'down', 'auth', 'login', 'config', 'version', 'help', 'check',
  'fmt', 'publish', 'pack', 'update', 'upgrade', 'uninstall', 'remove', 'create', 'view', 'serve', 'dev', 'watch', 'tag', 'remote',
  'worktree', 'grep', 'blame', 'cherry-pick']);
// 前缀环境变量，值可带引号（含空格）；也认 PowerShell 的 $env:K="V"; 写法
const ENV_PREFIX = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=|\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;]+)\s*;?\s+)+/i;
function safeCommand(command) {
  const raw = String(Array.isArray(command) ? command.join(' ') : command || '').trim();
  if (!raw) return '';
  const tokens = raw.replace(ENV_PREFIX, '').split(/\s+/).filter(Boolean);
  const prog = (tokens.shift() || '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  if (!prog) return '';
  const sub = tokens.length && SAFE_SUBS.has(tokens[0]) ? tokens.shift() : '';
  return scrubSecrets(`${prog}${sub ? ' ' + sub : ''}${tokens.length ? ' …' : ''}`);
}
function safeUrl(url) {
  const m = String(url || '').match(/\b([a-z][a-z0-9+.-]*):\/\/(?:[^\s/?#]*@)?([^\s/:?#@]+)/i); // 凭据贪婪到最后一个 @
  return m ? scrubSecrets(`${m[1]}://${m[2]}`) : '';
}
// 一个工具步骤的安全称呼：读写类只留文件名，命令只留程序与子命令，网页只留域名，其余只留工具名。
function safeTarget(activity) {
  const input = activity.input && typeof activity.input === 'object' ? activity.input : {};
  if (activity.kind === 'execute') return safeCommand(input.command ?? input.cmd ?? activity.detail);
  if (activity.kind === 'fetch') return safeUrl(input.url || input.uri || activity.detail) || activity.name;
  if (['read', 'edit', 'delete', 'move'].includes(activity.kind)) {
    const d = String(activity.detail || '').trim();
    return d ? scrubSecrets(d.split(/[\\/]/).filter(Boolean).pop() || '') : '';
  }
  return '';
}

// 工具结果的纯文字：CodeAgent/ACP 的结果是 [{type:'content',content:{type:'text',text}}] 这类结构，只取里面的文字字段。
function plainText(value, depth = 0) {
  if (value == null || depth > 6) return '';
  if (typeof value === 'string') {
    const t = value.trim();
    if (/^[[{]/.test(t)) {
      try { return plainText(JSON.parse(t), depth + 1) || t; } catch { /* 不是 JSON：可能是不带引号的结构写法 */ }
      const m = t.match(/\b(?:text|error|message):\s*([^{}]+?)\s*\}/);
      return m ? m[1] : t;
    }
    return t;
  }
  if (Array.isArray(value)) return value.map(v => plainText(v, depth + 1)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    for (const k of ['error', 'stderr', 'text', 'message', 'output', 'content', 'result']) {
      const t = plainText(value[k], depth + 1);
      if (t) return t;
    }
  }
  return '';
}
// 报错指纹：只取第一行像报错的行（错误类型、状态码、错误码），截到 120 字并脱敏；没有就返回空，不拿正文凑。
const ERROR_LINE = /\b(?:[A-Z][A-Za-z]*Error|\w*_error|Exception|error|failed|failure|fatal|denied|not found|timed? ?out|refused|ECONN\w+|ENOENT|EACCES|HTTP\s*\d{3}|status(?: code)?\s*\d{3}|exit code \d+|Traceback)\b|错误|失败|超时|拒绝|报错/;
// 先找明确的错误头（AssertionError、xxxException、FATAL、HTTP 500、ENOENT 一类），找不到再退回通用报错词；
// 测试框架的代码帧（「12 | 源码」「> 13 | …」）和调用栈（「at fn (file:1:2)」）一律跳过，免得带出业务源码。
// 错误码只认 Node/系统常见的那几个（不用 E 加大写字母泛匹配，免得撞上 ENODEB、EUTRA、EDGE 这类普通词）；
// Python 的 Traceback 只是开头，真正的错误在末行 XxxError，所以不放进错误头，只作兜底。
const ERROR_HEAD = /(?:^|[\s:(\[])(?:[A-Z]\w*(?:Error|Exception)|FATAL|Fatal error|panic|HTTP\s*\d{3}|E(?:NOENT|ACCES|PERM|EXIST|NOTDIR|ISDIR|MFILE|PIPE|ADDRINUSE|CONNREFUSED|CONNRESET|CONNABORTED|TIMEDOUT|HOSTUNREACH|NETUNREACH|AI_AGAIN|NOTFOUND|NOTEMPTY|BUSY))\b/;
const CODE_FRAME = /^(?:>\s*)?\d+\s*\||^at\s|^File\s+"|^\^+$|^~+$/;
function errorFingerprint(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(t => t && !CODE_FRAME.test(t));
  const hit = lines.find(t => ERROR_HEAD.test(t)) || lines.find(t => ERROR_LINE.test(t));
  return hit ? cut(scrubSecrets(hit), 120) : '';
}

function median(list) {
  const xs = list.filter(v => num(v) !== null).sort((a, b) => a - b);
  if (!xs.length) return null;
  const m = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[m] : Math.round((xs[m - 1] + xs[m]) / 2);
}

function secondsText(ms) {
  if (num(ms) === null) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} 毫秒`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} 秒`;
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return r ? `${m} 分 ${r} 秒` : `${m} 分钟`;
}

// 轮次 → 「轮」：一条用户提问加它后面的回答（可能有多条 assistant 记录）。开头没有用户提问的回答不计入。
function groupRounds(turns) {
  const rounds = [];
  let cur = null;
  for (const t of Array.isArray(turns) ? turns : []) {
    if (!t || typeof t !== 'object') continue;
    if (t.role === 'user') { cur = { user: t, answers: [] }; rounds.push(cur); continue; }
    if (t.role === 'assistant' && cur) cur.answers.push(t);
  }
  return rounds.map((r, i) => ({ ...r, index: i + 1 }));
}

// 同一轮「后来重跑成功」的判定键：工具名 + 原始命令/路径/网址（去首尾空白、合并空白）。
// 不能用 safe 摘要：node build.js 失败与 node -v 成功都折成「node …」，会被误当成重跑成功。
function rawKey(act) {
  const input = act.input && typeof act.input === 'object' ? act.input : {};
  const raw = input.command ?? input.cmd ?? input.url ?? input.uri ?? input.file_path ?? input.path ?? act.detail ?? '';
  return String(act.name || '') + '\u0000' + String(Array.isArray(raw) ? raw.join(' ') : raw).replace(/\s+/g, ' ').trim();
}
const healedLater = (tools, i) => tools.slice(i + 1).some(n => n.healKey === tools[i].healKey && n.status === 'completed');
function toolsOf(round) {
  const out = [];
  for (const a of round.answers) for (const [i, tc] of (Array.isArray(a.toolCalls) ? a.toolCalls : []).entries()) {
    const act = normalizeToolActivity(tc, i);
    act.safe = safeTarget(act);
    Object.defineProperty(act, 'healKey', { value: rawKey(act), enumerable: false }); // 只在内存里比对，不进任何输出
    out.push(act);
  }
  return out;
}

// 查询类命令无匹配时退出码 1 是正常结果（rg/grep/findstr 没搜到、git diff --quiet 有差异、test 为假），没有报错文字就不算失败。
const QUERY_PROGS = /^(?:rg|grep|egrep|fgrep|findstr|select-string|git diff|diff|test|\[)$/i;
function isRealFailure(act) {
  if (act.status !== 'failed') return false;
  const prog = act.safe.replace(/ …$/, '');
  const quiet = QUERY_PROGS.test(prog) || QUERY_PROGS.test(prog.split(' ')[0]);
  if (quiet && act.exitCode === 1 && !errorFingerprint(plainText(act.result))) return false;
  return true;
}

// 回答失败只认结构化信号；错误摘要只取报错行（Codex 回合错误前缀之后的那段，或第一行报错），不取正文开头。
const MODEL_FAIL = new Set(['failed', 'error', 'errored']);
const CODEX_ERR_PREFIX = 'API Error（这一轮没有完成）: ';
function modelError(answer) {
  const outcome = String(answer?.nativeOutcome || answer?.stopReason || '').toLowerCase();
  const structured = MODEL_FAIL.has(outcome) || answer?.isApiErrorMessage === true || (answer?.error && typeof answer.error !== 'boolean');
  if (!structured) return null;
  const errField = typeof answer.error === 'string' ? answer.error : answer.error?.message || '';
  const text = String(answer.text || '');
  const at = text.lastIndexOf(CODEX_ERR_PREFIX);
  const tail = at >= 0 ? text.slice(at + CODEX_ERR_PREFIX.length) : '';
  // Codex 回合错误前缀之后就是错误本身：直接取它的第一行。
  const tailLine = tail ? cut(scrubSecrets(tail.split(/\r?\n/)[0]), 120) : '';
  return { fingerprint: errorFingerprint(errField) || tailLine || (answer.isApiErrorMessage ? errorFingerprint(text) : '') || '模型这一轮没正常结束（记录里没有报错行）' };
}

// 一句人话原因 + 报错指纹（原文另不保留）。同一轮里同一条命令后来重跑成功的，不算这轮出错。
function failureOf(round, tools) {
  const failed = tools.filter((t, i) => isRealFailure(t) && !healedLater(tools, i));
  const modelErr = round.answers.map(modelError).find(Boolean) || null;
  if (!failed.length && !modelErr) return null;
  const first = failed[0];
  let reason;
  if (first) {
    const what = first.safe ? `${first.title.split(' · ')[0]}「${cut(first.safe, 40)}」` : first.title.split(' · ')[0] + '步骤';
    const tail = first.exitCode !== null && first.exitCode !== 0 ? `（退出码 ${first.exitCode}）` : '';
    reason = `${what}没成功${tail}${failed.length > 1 ? `，本轮共 ${failed.length} 步失败` : ''}`;
  } else {
    reason = '模型或接口这一轮报错，没有正常答完';
  }
  const prints = [
    ...failed.map(t => `${t.name}${t.safe ? `「${t.safe}」` : ''}${t.exitCode !== null && t.exitCode !== 0 ? ` 退出码 ${t.exitCode}` : ''}：${errorFingerprint(plainText(t.result)) || '（没有报错行）'}`),
    modelErr ? `模型：${modelErr.fingerprint}` : '',
  ].filter(Boolean);
  return { reason, toolFailures: failed.length, modelFailed: !!modelErr, prints };
}

function timingOf(round, tools) {
  const start = num(round.user.ts);
  const answers = round.answers;
  const ends = answers.map(a => num(a.tsEnd) ?? num(a.ts)).filter(v => v !== null);
  let totalMs = start !== null && ends.length ? Math.max(...ends) - start : null;
  if (totalMs !== null && totalMs < 0) totalMs = null;
  if (totalMs === null) {
    const d = answers.map(a => num(a.durationMs)).filter(v => v !== null);
    totalMs = d.length ? d.reduce((x, y) => x + y, 0) : null;
  }
  // 首次响应：模型第一次有动作（第一段可显示内容，或第一个工具开始）的时刻减提问时刻。
  // 有工具却拿不到工具开始时间时，分不清是先跑了工具还是开口慢，给 null，不把工具耗时算成开口慢。
  let firstMs = null;
  if (start !== null && answers.length) {
    const shown = answers.flatMap(a => (Array.isArray(a.displayMessages) ? a.displayMessages : []).map(m => num(m?.ts))).filter(v => v !== null && v > start);
    const toolStarts = tools.map(t => num(t.startedAt)).filter(v => v !== null && v > start);
    const toolsWithoutStart = tools.some(t => num(t.startedAt) === null);
    const candidates = [...shown, ...toolStarts];
    if (candidates.length && !(tools.length && toolsWithoutStart && !toolStarts.length)) firstMs = Math.min(...candidates) - start;
  }
  const toolTimes = tools.map(t => num(t.durationMs)).filter(v => v !== null);
  const toolMs = toolTimes.length ? toolTimes.reduce((x, y) => x + y, 0) : null;
  const slowestTool = tools.filter(t => num(t.durationMs) !== null).sort((x, y) => y.durationMs - x.durationMs)[0] || null;
  const thinking = answers.some(a => String(a.thinking || '').trim().length > 0);
  const outTokens = answers.map(a => num(a.generation?.outputTokens) ?? num(Number(a.usage?.output_tokens))).filter(v => v !== null).reduce((x, y) => x + y, 0);
  return { totalMs, firstMs, toolMs, slowestTool, thinking, outTokens };
}

// 慢的白话原因：按已有数据能判断的给；一条都判断不了时给「不确定」。
function slowReasons(timing) {
  const out = [];
  const { totalMs, firstMs, toolMs, slowestTool, thinking, outTokens } = timing;
  if (num(toolMs) !== null && num(totalMs) && toolMs / totalMs >= 0.5) {
    const label = slowestTool ? (slowestTool.safe ? `${slowestTool.title.split(' · ')[0]}「${cut(slowestTool.safe, 36)}」` : slowestTool.title.split(' · ')[0] + '步骤') : '';
    out.push(`工具耗时占大头：本轮工具共 ${secondsText(toolMs)}${slowestTool ? `，最慢的是${label} ${secondsText(slowestTool.durationMs)}` : ''}`);
  }
  if (num(firstMs) !== null && firstMs >= FIRST_TOKEN_SLOW_MS) {
    out.push(thinking
      ? `开口前等了 ${secondsText(firstMs)}：这一轮模型先做了较长的思考`
      : `开口前等了 ${secondsText(firstMs)}：可能在排队、网络重试或模型思考，记录里分不清`);
  }
  if (outTokens >= 4000) out.push(`回答很长：本轮输出约 ${outTokens.toLocaleString()} token，生成本身就要时间`);
  return out.length ? out : ['不确定：记录里没有能说明原因的数据'];
}

// 一行白话步骤：「读了 a.js」「改了 b.js」「跑了命令 npm test（失败）」「查了网页 https://example.com」。
const VERB = { read: '读了', search: '搜了', fetch: '查了网页', edit: '改了', delete: '删了', move: '挪了', execute: '跑了命令', think: '列了计划', other: '用了工具' };
function stepLine(activity, { healed = false } = {}) {
  if (!activity.safe && activity.safe !== '') activity.safe = safeTarget(activity);
  if (/todo|plan/i.test(activity.name)) return `列了计划${activity.status === 'failed' ? '（失败）' : ''}`;
  const verb = VERB[activity.kind] || VERB.other;
  const failed = activity.status === 'failed' && isRealFailure(activity);
  const status = failed ? (healed ? '（失败，后来重跑成功）' : '（失败）') : activity.status === 'cancelled' ? '（取消）' : activity.status === 'running' ? '（进行中）' : '';
  if (activity.kind === 'search') return `${verb}代码${status}`;
  if (activity.kind === 'other' || !activity.safe) return `${verb} ${activity.name}${status}`;
  return `${verb} ${activity.safe}${status}`;
}

// summarize(turns, { usage, limitReached }) → 体检数据。usage 为 session.sessionUsage（没有就按每轮记录合计）。
function summarize(turns, { usage = null, limitReached = false, now = Date.now() } = {}) {
  const rounds = groupRounds(turns);
  const rows = rounds.map(r => {
    const tools = toolsOf(r);
    const t = timingOf(r, tools);
    const f = failureOf(r, tools);
    const steps = tools.map((a, i) => stepLine(a, { healed: healedLater(tools, i) }));
    return { index: r.index, ts: num(r.user.ts), ask: cut(scrubSecrets(r.user.text), 60), totalMs: t.totalMs, firstMs: t.firstMs, toolMs: t.toolMs, failed: !!f, failure: f, timing: t, steps };
  });
  const failedRows = rows.filter(r => r.failed);
  const p50Total = median(rows.map(r => r.totalMs));
  const p50First = median(rows.map(r => r.firstMs));
  const withFirst = rows.filter(r => num(r.firstMs) !== null);
  const slowestFirst = withFirst.length ? withFirst.reduce((a, b) => (b.firstMs > a.firstMs ? b : a)) : null;
  const withTotal = rows.filter(r => num(r.totalMs) !== null);
  const slowestTotal = withTotal.length ? withTotal.reduce((a, b) => (b.totalMs > a.totalMs ? b : a)) : null;
  const slowLimit = Math.max(SLOW_MIN_MS, (p50Total || 0) * 1.5);
  const slowRows = withTotal.filter(r => r.totalMs >= slowLimit).map(r => ({ index: r.index, totalMs: r.totalMs, reasons: slowReasons(r.timing) }));
  const last = failedRows[failedRows.length - 1] || null;
  const trail = rows.slice(-TRAIL_ROUNDS).map(r => ({
    index: r.index, ask: r.ask,
    lines: r.steps.length ? [...r.steps.slice(0, TRAIL_LINES), ...(r.steps.length > TRAIL_LINES ? [`……还有 ${r.steps.length - TRAIL_LINES} 步`] : [])] : ['只回答，没有动文件或跑命令'],
  }));
  const fromSession = usage && num(usage.total) !== null;
  return {
    generatedAt: now,
    roundCount: rows.length,
    limitReached: !!limitReached,
    failedCount: failedRows.length,
    failedRounds: failedRows.map(r => ({ index: r.index, reason: r.failure.reason, ask: r.ask, prints: r.failure.prints })),
    lastError: last ? { index: last.index, reason: last.failure.reason } : null,
    speed: {
      rows: rows.map(r => ({ index: r.index, totalMs: r.totalMs, firstMs: r.firstMs })),
      p50TotalMs: p50Total, p50FirstMs: p50First,
      slowestFirst: slowestFirst ? { index: slowestFirst.index, ms: slowestFirst.firstMs } : null,
      slowestTotal: slowestTotal ? { index: slowestTotal.index, ms: slowestTotal.totalMs } : null,
      hasTotals: withTotal.length > 0, hasFirst: withFirst.length > 0,
      slowRounds: slowRows,
    },
    trail,
    usage: usageView(fromSession ? usage : usageFromTurns(turns, { limitReached })),
  };
}

// 会话累计用量（session.sessionUsage）还没取到时，按每轮记录里的用量合计（Anthropic 形状：input/output/cache_read/cache_creation）。
// 缓存字段一条都没有时 cached/cacheWrite 为 null（命中率显示「未知」），不当 0 造数。
function usageFromTurns(turns, { limitReached = false } = {}) {
  let input = 0, output = 0, cached = null, cacheWrite = null, seen = false;
  for (const t of Array.isArray(turns) ? turns : []) {
    const u = t?.role === 'assistant' ? t.usage : null;
    if (!u || typeof u !== 'object') continue;
    const val = k => num(Number(u[k]));
    const fresh = val('input_tokens') ?? 0, out = val('output_tokens') ?? 0, read = val('cache_read_input_tokens'), write = val('cache_creation_input_tokens');
    if (!fresh && !read && !write && !out) continue;
    seen = true;
    input += fresh + (read || 0) + (write || 0); output += out;
    if (read !== null) cached = (cached || 0) + read;
    if (write !== null) cacheWrite = (cacheWrite || 0) + write;
  }
  return seen ? { total: input + output, input, output, cached, cacheWrite, fromTurns: true, limitReached: !!limitReached } : null;
}

function usageView(usage) {
  if (!usage || num(usage.total) === null) return null;
  return { total: usage.total, output: num(usage.output), observedAt: num(usage.observedAt), stale: !!usage.stale, partial: !!usage.partial, fromTurns: !!usage.fromTurns, limitReached: !!usage.limitReached };
}

// 「问问 Agent」：把这一轮的报错指纹写成一条提问，发给当前会话。只带安全摘要，不带整段输出。
function askAgentPrompt(failed) {
  if (!failed) return '';
  const prints = (failed.prints || []).slice(0, 3).map(s => `- ${cut(s, 200)}`).join('\n');
  return [
    `请帮我排查第 ${failed.index} 轮的问题：${failed.reason}。`,
    failed.ask ? `那一轮我问的是：「${failed.ask}」。` : '',
    prints ? `记录里的报错摘要：\n${prints}` : '',
    '请先用一两句话说明最可能的原因，再告诉我下一步怎么做；能直接修好的就修好再告诉我。',
  ].filter(Boolean).join('\n');
}

// ---- 开发者指标（只随一键反馈给维护人，不在界面显示）----
// 报错只带结构化指纹（工具名、安全命令、退出码、报错行），不带输出原文；整段再过 scrubSecrets。主进程 hub-feedback-slim 收到后再脱敏一遍。
function devMetricsText(summary, { usage = null, kind = '' } = {}) {
  if (!summary) return '';
  if (!usage || num(usage.total) === null) usage = usageFromTurns(summary._turns, { limitReached: summary.limitReached });
  const lines = [];
  if (kind) lines.push(`- 会话类型：${String(kind).replace(/[^\w-]/g, '').slice(0, 24)}`);
  lines.push(`- 轮数 ${summary.roundCount}${summary.limitReached ? '（最近窗口）' : ''}，失败轮 ${summary.failedCount}${summary.lastError ? `（最近第 ${summary.lastError.index} 轮）` : ''}`);
  const sp = summary.speed;
  if (sp.hasTotals || sp.hasFirst) lines.push(`- 用时中位 ${secondsText(sp.p50TotalMs)}，首次响应中位 ${secondsText(sp.p50FirstMs)}${sp.slowestFirst ? `，首次响应最慢第 ${sp.slowestFirst.index} 轮 ${secondsText(sp.slowestFirst.ms)}` : ''}`);
  if (usage && num(usage.total) !== null) {
    const input = num(usage.input), cached = num(usage.cached), write = num(usage.cacheWrite);
    const hit = input && cached !== null ? `${Math.round((cached / input) * 100)}%` : '未知';
    const scope = usage.fromTurns ? (usage.limitReached ? '（按最近窗口每轮记录合计）' : '（按每轮记录合计）') : '';
    lines.push(`- token：累计 ${usage.total}，输入（含缓存）${input ?? '—'}，输出 ${num(usage.output) ?? '—'}，缓存读 ${cached ?? '未知'}，缓存写 ${write ?? '未知'}，命中率 ${hit}${usage.stale ? '（读取失败，旧值）' : ''}${usage.partial ? '（部分）' : ''}${scope}`);
  } else {
    lines.push('- token：这个会话没有用量数据');
  }
  const byModel = new Map();
  for (const t of summary._turns || []) {
    if (t?.role !== 'assistant') continue;
    const m = String(t.model || '未标注').replace(/[^\w.\-[\]]/g, '').slice(0, 40) || '未标注';
    byModel.set(m, (byModel.get(m) || 0) + (num(t.generation?.calls) ?? 1));
  }
  if (byModel.size) lines.push(`- 按模型调用：${[...byModel].map(([m, n]) => `${m}×${n}`).join('，')}`);
  for (const f of summary.failedRounds.slice(-3)) lines.push(`- 第 ${f.index} 轮报错：${cut((f.prints || []).join(' ｜ '), 220)}`);
  return scrubSecrets(lines.join('\n')).slice(0, 1200);
}

// 便于调用方一步拿到：summarize + 记住原始轮次给 devMetricsText 数按模型调用。
function build(turns, opts = {}) {
  const s = summarize(turns, opts);
  Object.defineProperty(s, '_turns', { value: Array.isArray(turns) ? turns : [], enumerable: false });
  return s;
}

module.exports = {
  build, summarize, groupRounds, slowReasons, stepLine, askAgentPrompt, devMetricsText, usageFromTurns,
  scrubSecrets, scrubIntranet: scrubSecrets, safeCommand, safeUrl, errorFingerprint, plainText, secondsText, median,
};
