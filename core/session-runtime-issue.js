'use strict';
const { getSessionRuntimeTruth } = require('./session-runtime-truth');
const { hasStreamDisconnectIssue } = require('./stream-disconnect');
const { NO_ACCESS_SRC, modelFailureEvidence, classifyModelRevocation, SERVICE_BUSY_RE, RATE_LIMIT_RE } = require('./codeagent-model-revoked');

// 侧栏「出错」投影（不写运行状态）：把报错分为「真故障（需要用户动手，亮红）」与「会自愈（不亮红，只进悬停/等额度/AI 侧）」。
// 校准口径（HUB-H：CodeAgent、DSH、公司模型网关、Claude、Codex）：
//   宁可漏标会自愈，绝不把真故障标成不亮红。
//   - 真故障：权限/管控/风控、安全或插件拦截、模型不可用/下线/配置错、上下文超限(413/prompt too long)、
//     登录或 key 失效(401/403)、欠费/余额不足/网关额度需签到、本地磁盘/权限/命令缺失、网关地址/VPN/证书/本地反代钥匙错误、
//     CLI 缺失或崩溃、签名初始化失败、进程意外退出、启动超时、提交或停止结果不明、上轮未完成、未知原因失败。
//   - 会自愈（均带明确超期翻红窗口，避免自动续跑关闭或放弃后静默卡死）：
//     订阅窗口额度受限/CodeAgent 日上限（至重置时间+10m，无钟点按 5h 兜底）、429 限流（至 Retry-After+10m 或 15m）、
//     网络与服务端临时波动（ECONNRESET/ETIMEDOUT/5xx/overloaded/中途断流等，15m 内未恢复自动翻红）、
//     Hub 重启核对与明确预期断开、后台活动仍在跑的良性标记。

const QUOTA_WINDOW_FALLBACK_MS = 5 * 3600_000;
const QUOTA_RESET_GRACE_MS = 10 * 60_000;
const TRANSIENT_HEAL_WINDOW_MS = 15 * 60_000;

// 内部修订号：当任意自愈/额度等待的翻红截止时间到达时抬高，使侧栏分类缓存失效。
const clockState = { revision: 0, nextFlipAt: 0 };
function runtimeIssueRevision(now = Date.now()) {
  if (clockState.nextFlipAt && now >= clockState.nextFlipAt) {
    clockState.nextFlipAt = 0;
    clockState.revision += 1;
  }
  return clockState.revision;
}
function scheduleFlipAt(at) {
  const ts = Number(at) || 0;
  if (ts > 0 && (!clockState.nextFlipAt || ts < clockState.nextFlipAt)) clockState.nextFlipAt = ts;
}

// ---------- 报错分类词表（按 HUB-H 真实报错样本校准） ----------
const NO_ACCESS_RE = new RegExp(
  '^(?:你的账号暂无 CodeAgent 权限)|' + NO_ACCESS_SRC,
  'i',
);
const POLICY_RE = /部门已启用外部模型管控|部门不让 CodeAgent 用外部模型|不允许使用外部模型|非(?:公司)?可信仓|不在[^。.!?\n]{0,40}可信(?:仓|目录)|(?:目录|仓库)[^。.!?\n]{0,40}(?:不受信任|未受信任|未被信任)|(?:当前目录|当前仓库)[^。.!?\n]{0,40}(?:被风控|触发风控|风控拦截)|\buntrusted\s+(?:repo(?:sitory)?|director(?:y|ies))\b|RiskControl/i;
const SAFETY_RE = /safeguards? (?:have )?flagged|usage polic|policy violation|violat\w* (?:our|the) |content (?:filter|policy)|安全拦截|安全策略|这一轮被 DSH 的插件拦下了|\brefusal\b/i;
const CONTEXT_RE = /(?:status|HTTP|Error:?)\s*413(?!\d)|payload\s*too\s*large|request[\s_]*(?:entity[\s_]*)?too[\s_]*large|prompt\s+is\s+too\s+long|maximum\s+context\s+length|context[_\s-]*(?:length|window|limit)[_\s-]*exceeded|too\s+many\s+(?:input\s+)?tokens|max_model_len|请求太大|上下文[^\n]{0,20}(?:超|过长|太长|满)/i;
const BILLING_RE = /past due|payment (?:is )?(?:required|failed|overdue)|billing|credit balance|insufficient_quota|欠费|付款逾期|余额不足|余额用完/i;
const GATEWAY_QUOTA_RE = /API 网关：[^\n]{0,40}额度|AccessDenied\.Unpurchased|Access to model denied\. Please make sure you are eligible/i;
const MODEL_RE = /API 网关：[^\n]*?(?:不对你的[^\n]*?分组开放|没有[^\n]*?使用权限|网关上已经没有)|未提供该模型|不支持(?:该|此|这个)?模型|模型(?!上游|服务|反代|通道|网关)[^\n]{0,50}(?:不存在|不可用|配置有误|已下线|已停用|已移除|无权|无权限|没有[^\n]{0,20}权限|权限不足|权限已被调整|收回)|CodeAgent 认为没有可用的模型|CodeAgent 账号读不到任何可用模型|MODEL_NOT_ALLOWED|MODEL_UNVERIFIED|MODEL_MAPPING|model_not_found|unknown model|invalid model|no such model|model[^\n]{0,40}(?:not (?:found|supported|available)|does not exist|is not supported)|no available channel|无可用渠道|没有可用(?:的)?渠道/i;
// 本地系统/磁盘/权限/可执行文件缺失：即使外层包了 HTTP 500 也必须优先按真故障报红。
const SYSTEM_LOCAL_FAULT_RE = /\bENOSPC\b|no space left on device|磁盘(?:空间)?(?:已满|不足)|\bEACCES\b|\bEPERM\b|permission denied|spawn\s+[^\n]{1,60}\bENOENT\b|\bENOENT\b|command denied|命令被拒|executable[^\n]{0,30}not found/i;
const ENV_CONFIG_RE = /API 网关：key 无效|A valid local proxy key is required|本地模型通道没拿到钥匙|网关地址不对|(?:HTTP|status)\s*405\b|Method Not Allowed|连不上网关：|ECONNREFUSED|connection\s*refused|证书校验失败|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|self[- ]signed certificate|未找到\s*(?:CodeAgent|Claude Code|Codex|Gemini CLI|Kimi Code)\s*CLI|CodeAgent\s*未安装|CodeAgent\s*版本(?:较旧|过旧|太旧)|没有找到\s*(?:Qwen Code|Kimi Code|ZCode)|DSH\s*CLI\s*终端运行环境(?:不完整|[^\n]*请先安装)|请先安装\s*DSH\s*CLI\s*终端运行环境|桌面版不是终端版|DSH\s*需要本机的\s*Node\.js\s*22|缺少原生 ZCode 后端路径|Git Bash was not found|首次签名初始化没完成|请求签名（CodeAgent 签名模块）|SIGNER|公司模型反代(?:没能启动|反复退出|启动失败)|CodeAgent 未收到签名初始化所需的测试输入|终端输入框未能清空|终端输入行已有内容|EADDRINUSE|端口\s*\d*\s*(?:已)?被(?:其他程序)?占用|整理请求（请求里有公司接口不支持的内容）|invalid_request_error|(?:HTTP|status)\s*400\b|接口地址不对|(?:HTTP|status)\s*404\b/i;

// 明确鉴权/权限拒绝（硬鉴权故障）：即使同条报错顺带出现 rate limit / quota 字样，也必须优先报红。
const HARD_AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid[_ ]?(?:api[_ ]?)?(?:token|key)|authentication[_ ]?error|无效的令牌|令牌(?:已过期|已被禁用|不存在|无效)|token (?:has been )?(?:revoked|expired|invalid)|invalid[_ ]grant|account (?:has been )?(?:disabled|suspended|deactivated|banned|blocked)|account_blocked|登录(?:已)?(?:过期|失效)|未登录|打开 CodeAgent (?:重新)?登录|所选账号当前不可用|公司服务不认这次登录|公司服务拒绝了这次调用/i;
// 泛化登录/凭证提示（软提示）：纯额度提示末尾偶尔附带「/login」「重新登录」建议，仅在未命中硬鉴权且非额度提示时才归鉴权。
const SOFT_AUTH_RE = /\/login|please (?:run )?\/?login|log ?in again|re-?authenticat|authenticat|OAuth|refresh token|重新登录|读取登录信息|ACCESS_TOKEN|CREDENTIAL|IDENTITY|授权|凭据|凭证/i;
// 保留聚合正则导出，供既有调用方与单测引用。
const AUTH_RE = new RegExp(`${HARD_AUTH_RE.source}|${SOFT_AUTH_RE.source}`, 'i');

// 订阅窗口额度 / CodeAgent 每日 token 上限 / 号池避让提示 / 429 限流（会自动换号、排队或到点重置）。
// 注：CodeAgent 「4 亿上限」在 core/codeagent-quota.js 与 core/codeagent-screen-stats.js 中未记录确切重置钟点
// （codeagent-quota.js 按默认 1 小时重试，仅通用提示文案写「一般第二天 0 点」），无钟点时暂沿用 5 小时兜底并记入已知限制，不猜测次日 0 点。
const QUOTA_RE = /hit your .{0,24}limit|reached your .{0,24}limit|usage[ _]limit|rate[ _-]?limit|limit · resets|resets \d|resource[_ ]exhausted|too many requests|\b429\b|token\s*消耗\s*过快|已\s*达\s*到\s*[\d.,，]+\s*(?:亿|万|千)?\s*(?:tokens?\s*)?上\s*限|网关限流了|请求(?:太频繁|过于频繁)|被限流|限流了|quota_exceeded|额度上限[^\n]{0,40}预计\s*\d\d-\d\d\s+\d\d:\d\d\s*恢复/i;

// 进程崩溃 / 意外退出 / 启动超时 / 结果不明：即使同时带断网或重连字样，绝不算自愈。
// 不裸匹配「待核对」（「Hub 已重新启动，等待核对」含「待核对」字样但属于重启核对），只匹配明确的提交/停止待核对。
const CRASH_RE = /stdout ended|EPIPE|stream (?:ended|closed)|后端已退出|退出到系统终端|CodeAgent (?:程序自己崩溃了|就退出了|后台服务中途退出)|意外退出|exited unexpectedly|\bcrash(?:ed)?\b|启动超时|startup failed|停止当前回合失败|DSH_CANCEL_FAILED|DSH_TURN_UNSETTLED|结果未确认|结果不明|结果未知|不明：|需要核对|停止结果待核对|是否送达待核对|状态待核对|非 JSON 输出|返回数据异常/i;

// 会自动恢复的网络与服务端临时故障（不含裸「超时」、不含 ECONNREFUSED / 连不上网关 / 进程退出）。
const NETWORK_RE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|\bnetwork error\b|Connection (?:dropped|reset|error|closed)|overloaded|Service Unavailable|Bad Gateway|Gateway Time-?out|Internal Server Error|\b5(?:00|02|03|04|29)\b|transport error|网关排队太久|网关太久没开始回答|网关可能正在排队|模型网关超时|网关出错了|公司服务端出错|公司模型反代(?:还没准备好|正在启动|意外退出，正在自动重启)|公司上游还没准备好|FIRST_FRAME_TIMEOUT|STREAM_BROKEN_BEFORE_FIRST_FRAME|EMPTY_STREAM|等待公司上游超时|公司模型的回复中途超时断开|和公司上游的连接中途断开|上游在流里报了错|上游的流没有正常结束|和模型服务的连接中途断了|模型服务长时间没有回应|模型服务暂时连不上|连接断过一次，已自动接上|服务繁忙|网络波动|断网/i;

const FAULT_KINDS = Object.freeze([
  { kind: 'no-access', re: NO_ACCESS_RE, title: '账号暂无权限', hint: '这个账号暂无 CodeAgent 模型权限，可先改用免费模型或联系部门开通', action: 'free-model' },
  { kind: 'policy', re: POLICY_RE, title: '受管控或风控拦截', hint: '触发部门外部模型管控或可信仓风控，需切换目录、换允许的模型或改用免费模型', action: 'view' },
  { kind: 'safety', re: SAFETY_RE, title: '被安全或规则拦截', hint: '模型或插件拦截了这一轮请求，调整说法、换模型或新开会话后再继续', action: 'view' },
  { kind: 'context', re: CONTEXT_RE, title: '上下文超上限', hint: '对话内容超过了模型单次上限，压缩上下文（/compact）或新开会话后再继续', action: 'compact' },
  { kind: 'plan', re: GATEWAY_QUOTA_RE, title: '配额或套餐需处理', hint: 'API 网关 key 额度用完或套餐未开通，需签到续额、换模型或处理套餐后继续', action: 'account' },
  { kind: 'billing', re: BILLING_RE, title: '账号欠费或余额不足', hint: '账号余额不足或付款逾期，换一个账号或处理余额后继续', action: 'account' },
  { kind: 'model', re: MODEL_RE, title: '模型不可用', hint: '当前通道或账号不可用这个模型，换一个模型后即可继续', action: 'model' },
  { kind: 'system', re: SYSTEM_LOCAL_FAULT_RE, title: '本地系统或权限异常', hint: '磁盘空间不足、文件权限不足或所需命令缺失，不会自动恢复，请打开会话查看并处理', action: 'view' },
  { kind: 'config', re: ENV_CONFIG_RE, title: '环境或通道配置异常', hint: '本地环境、代理、证书、网关地址或 API key 配置异常，不会自动恢复，请打开会话按提示处理', action: 'view' },
]);

function faultOf(text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  for (const f of FAULT_KINDS) {
    const matches = f.kind === 'model'
      ? f.re.test(modelFailureEvidence(s)) || !!classifyModelRevocation(s)
      : f.re.test(s);
    if (matches) return { kind: f.kind, title: f.title, hint: f.hint, action: f.action };
  }
  if (HARD_AUTH_RE.test(s) || (!QUOTA_RE.test(s) && !RATE_LIMIT_RE.test(s) && SOFT_AUTH_RE.test(s))) {
    return { kind: 'auth', title: '登录或鉴权失效', hint: '账号登录已过期或凭证无效，重新登录后即可继续', action: 'login' };
  }
  return null;
}

function selfHealOf(text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  if (faultOf(s) || CRASH_RE.test(s)) return null;
  if (QUOTA_RE.test(s) || RATE_LIMIT_RE.test(s)) {
    const rateOnly = RATE_LIMIT_RE.test(s)
      && !/hit your|reached your|limit · resets|resets \d|token\s*消耗\s*过快|已\s*达\s*到/i.test(s);
    return {
      why: rateOnly ? '请求过于频繁被限流，稍后会自动重试或可换模型' : '额度受限，会自动换号或等重置后继续',
      quota: !rateOnly,
      rateLimited: rateOnly,
    };
  }
  if (NETWORK_RE.test(s) || SERVICE_BUSY_RE.test(s)) {
    return { why: '网络或服务端临时波动，会自动重试或续跑', transient: true };
  }
  return null;
}

// 统一分类出口：供交卷核对表和单测直接调用。
function classifyRuntimeError(text) {
  const s = String(text || '');
  const fault = faultOf(s);
  if (fault) return { category: 'fault', fault, selfHeal: null };
  if (CRASH_RE.test(s)) {
    return {
      category: 'fault',
      fault: { kind: 'crash', title: '进程退出或结果不明', hint: '后台进程退出、启动超时或结果未确认，请打开会话核对后继续', action: 'reconnect' },
      selfHeal: null,
    };
  }
  const heal = selfHealOf(s);
  if (heal) return { category: 'self-heal', fault: null, selfHeal: heal };
  return {
    category: 'fault',
    fault: { kind: 'other', title: '运行出错', hint: '这一轮执行失败，未识别为可自愈故障，请打开会话查看原因', action: 'view' },
    selfHeal: null,
  };
}

function onTerminalChannel(session) {
  return (session.agentRuntime === 'pty' && !session.runtimeBackend)
    || (session.channelPrimary === 'structured' && (session.channel === 'pty' || session.channel === 'pty-attached'));
}

const SETTLED = new Set(['completed', 'idle', 'interrupted']);
const EXPECTED_DISCONNECT = /Hub 已重新启动|等待核对|已核对旧提交，不会自动重发|后台活动仍在进行|用户回合已单独结算|空闲|交接|休眠|换号|切换账号|已关闭|正在连接|启动已取消|切换显示方式|正在重新连接|开始输入后准备/;
const UNEXPECTED_DISCONNECT = /意外退出|启动超时|结果未确认|结果不明|结果未知|需要核对|停止结果待核对|是否送达待核对|非 JSON 输出|返回数据异常/;
const HUB_RESTART_RE = /Hub 已重新启动，等待核对|已核对旧提交，不会自动重发/;
const BENIGN_FAILURE = /后台活动仍在进行|用户回合已单独结算|Hub 已重新启动|归属核对超时|等待核对|已核对旧提交，不会自动重发/;
const ACP_RESTART_NOTE = '上次对话意外中断，直接发新消息即可继续（不会重发旧话）';

function benignFailure(message) {
  const s = String(message || '');
  if (!BENIGN_FAILURE.test(s) || faultOf(s) || CRASH_RE.test(s)) return null;
  return /后台活动|单独结算/.test(s) ? '后台活动仍在跑，不是故障' : 'Hub 重启后的核对，发消息即恢复';
}

function parseQuotaResetAt(message, since) {
  try { return Number(require('./auto-resume/quota-reset').parseResetAt(message, since)) || 0; }
  catch { return 0; }
}

// 取得稳定的失败起点：legacyRuntimeTruth 每次读取都会用当前时间生成 observedAt（source='legacy-error'），
// 不能拿它当失败起点，否则翻红窗口会不断往后滑动导致永不亮红。
function stableFailureAnchor(session, truth) {
  const fromTruth = Number(truth && truth.completedAt)
    || (truth && truth.source !== 'legacy-error' ? Number(truth.observedAt) : 0)
    || 0;
  if (fromTruth > 0) return fromTruth;
  return Number(session && (
    session.lastRuntimeErrorAt
    || session.lastErrorAt
    || session.lastCompletedAt
    || session.updatedAt
    || session.savedAt
    || session.createdAt
  )) || 0;
}

// 原生 quotaWait（armed / resuming）的翻红截止判定：供 sessionRuntimeIssue 与 session-activity.quotaOf 共用。
function quotaWaitDeadline(quotaWait, session, truth) {
  if (!quotaWait || !['armed', 'resuming'].includes(quotaWait.status)) return 0;
  const resetAt = Number(quotaWait.resetsAt) || 0;
  if (resetAt > 0) return resetAt + QUOTA_RESET_GRACE_MS;
  const since = Number(quotaWait.armedAt || quotaWait.since || quotaWait.startedAt || quotaWait.updatedAt)
    || stableFailureAnchor(session, truth);
  return since > 0 ? since + QUOTA_WINDOW_FALLBACK_MS : 0;
}

function isQuotaWaitExpired(quotaWait, session, truth, now = Date.now()) {
  const deadline = quotaWaitDeadline(quotaWait, session, truth);
  if (!deadline) return true;
  if (now >= deadline) return true;
  scheduleFlipAt(deadline);
  return false;
}

// 所有自愈分支共用统一超期判定：有重置时间按 resetAt+10m，额度无钟点按 5h，网络/429 瞬断按 15m；
// 无稳定失败起点或自动续跑已放弃时直接判已过期翻红，绝不拿当前时间现算相对期限导致永久滑动不翻红。
function evaluateSelfHealWindow(heal, message, failedAt, now, session) {
  const gaveUp = !!(session && (session.autoResumeGaveUp === true || session.nativeRuntime?.quotaWait?.status === 'failed'));
  if (gaveUp || !(Number(failedAt) > 0)) return { expired: true, resetAt: 0, deadline: 0 };
  const resetAt = (heal.quota || heal.rateLimited) ? parseQuotaResetAt(message, failedAt) : 0;
  let deadline = 0;
  if (resetAt > 0) {
    deadline = resetAt + QUOTA_RESET_GRACE_MS;
  } else if (heal.quota) {
    deadline = failedAt + QUOTA_WINDOW_FALLBACK_MS;
  } else {
    deadline = failedAt + TRANSIENT_HEAL_WINDOW_MS;
  }
  if (!deadline || now >= deadline) {
    return { expired: true, resetAt, deadline };
  }
  scheduleFlipAt(deadline);
  return { expired: false, resetAt, deadline };
}

function expiredSelfHealFault(heal) {
  if (heal && heal.quota) {
    return { kind: 'quota-expired', title: '额度恢复后未继续', hint: '已过预计额度恢复时间但仍停在失败态，请打开会话检查或继续', action: 'view' };
  }
  return { kind: 'heal-expired', title: '临时故障未自动恢复', hint: '超过自愈等待时间后仍停在失败态（可能自动续跑已关闭或已放弃），请打开会话查看或重试', action: 'view' };
}

// 「上轮未完成」由 core/unfinished-turn.js 扫原生记录得出，只对没有进程的会话下结论。
// 之后只要出现了新一轮（开工或收工时间晚于记录最后一次写入），或用户已点开看过，就撤掉。
const UNFINISHED_LABEL = '上轮未完成';
function unfinishedIssue(session) {
  return {
    rule: 'unfinished',
    label: UNFINISHED_LABEL,
    message: session.unfinishedTurn.message || '上一轮没跑完 CLI 就退出了',
    fault: { kind: 'unfinished', title: '上轮没做完', hint: '上一轮没做完进程就停了，打开会话确认并继续', action: 'view' },
  };
}
function unfinishedTurnPending(session, truth) {
  const mark = session && session.unfinishedTurn;
  if (!mark || mark.acknowledged) return false;
  if (session._resumePending) return false;
  if (truth && (truth.state === 'running' || truth.state === 'starting' || truth.state === 'waiting')) return false;
  const lastAt = Number(mark.lastAt) || 0;
  if ((Number(session.runStartedAt) || 0) > lastAt) return false;
  if ((Number(session.lastCompletedAt) || 0) > lastAt) return false;
  return true;
}

// 构造原始问题条目（区分真故障与自愈/良性提示）。
function rawRuntimeIssue(session, truth, now = Date.now()) {
  if (!session) return null;
  const resolvedTruth = truth || getSessionRuntimeTruth(session);
  // HUB-H 重启后所有会话都是休眠态；休眠会话只认「上轮未完成」这一种提示。
  if (session.status === 'dormant' || resolvedTruth.state === 'dormant') {
    return unfinishedTurnPending(session, resolvedTruth) ? unfinishedIssue(session) : null;
  }
  if (resolvedTruth.state === 'failed') {
    const message = resolvedTruth.evidence || resolvedTruth.reason || session.lastError || '本轮执行失败';
    const quotaWait = session.nativeRuntime && session.nativeRuntime.quotaWait;
    if (quotaWait && ['armed', 'resuming'].includes(quotaWait.status)) {
      const resetAt = Number(quotaWait.resetsAt) || 0;
      if (!isQuotaWaitExpired(quotaWait, session, resolvedTruth, now)) {
        return {
          rule: 'failed',
          label: '等额度',
          message,
          selfHeal: quotaWait.status === 'resuming' ? '额度已恢复，正在自动继续' : '额度用完，到点后会自动继续',
          quota: true,
          ...(resetAt ? { resetAt } : {}),
          fault: null,
        };
      }
      return {
        rule: 'failed',
        label: '运行异常',
        message,
        fault: expiredSelfHealFault({ quota: true }),
      };
    }
    const soft = benignFailure(message);
    if (soft) {
      return { rule: 'failed', label: '运行异常', message, selfHeal: soft, soft, fault: null };
    }
    const cls = classifyRuntimeError(message);
    if (cls.category === 'self-heal') {
      const heal = cls.selfHeal;
      const failedAt = stableFailureAnchor(session, resolvedTruth);
      const win = evaluateSelfHealWindow(heal, message, failedAt, now, session);
      if (!win.expired) {
        return {
          rule: 'failed',
          label: heal.quota ? '等额度' : '运行异常',
          message,
          selfHeal: heal.why,
          ...(heal.quota ? { quota: true, ...(win.resetAt ? { resetAt: win.resetAt } : {}) } : {}),
          ...(heal.rateLimited ? { rateLimited: true, ...(win.resetAt ? { resetAt: win.resetAt } : {}) } : {}),
          fault: null,
        };
      }
      return {
        rule: 'failed',
        label: '运行异常',
        message,
        fault: expiredSelfHealFault(heal),
      };
    }
    return { rule: 'failed', label: '运行异常', message, fault: cls.fault };
  }
  if (hasStreamDisconnectIssue(session)) {
    const message = session.connectionIssue.message || '连接已中断';
    const cls = classifyRuntimeError(message);
    if (cls.category === 'self-heal') {
      const failedAt = Number(session.connectionIssue && session.connectionIssue.at) || stableFailureAnchor(session, resolvedTruth);
      const win = evaluateSelfHealWindow(cls.selfHeal, message, failedAt, now, session);
      if (!win.expired) {
        return {
          rule: 'connection',
          label: cls.selfHeal.quota ? '等额度' : '连接异常',
          message,
          selfHeal: cls.selfHeal.why,
          ...(cls.selfHeal.quota ? { quota: true, ...(win.resetAt ? { resetAt: win.resetAt } : {}) } : {}),
          fault: null,
        };
      }
      return {
        rule: 'connection',
        label: '连接异常',
        message,
        fault: expiredSelfHealFault(cls.selfHeal),
      };
    }
    return {
      rule: 'connection',
      label: '连接异常',
      message,
      fault: cls.fault.kind === 'other'
        ? { kind: 'disconnect', title: '连接断了', hint: '终端连接中断且未自动恢复，打开会话查看并按需重连', action: 'reconnect' }
        : cls.fault,
    };
  }
  if (unfinishedTurnPending(session, resolvedTruth)) return unfinishedIssue(session);
  const native = session.nativeRuntime;
  if (!native || onTerminalChannel(session)) return null;
  const resumed = native.progressAfterUnknown && native.progressAfterUnknown === native.submission?.id && native.connection === 'connected';
  const submissionUnknown = !resumed && (native.submission?.status === 'unknown' || native.submission?.sendStatus === 'unknown');
  const cancellationUnknown = native.cancellation?.status === 'unknown';
  const acpRestartNote = submissionUnknown && !cancellationUnknown && native.submission?.error === ACP_RESTART_NOTE;
  const blockingSubmissionUnknown = submissionUnknown && !acpRestartNote;

  if (native.connection === 'disconnected' && native.state !== 'interrupted' && !session._resumePending) {
    const reason = String(native.reason || '').trim();
    const settled = SETTLED.has(native.state) || (native.state === 'unknown' && SETTLED.has(native.lastKnownState));
    const fault = faultOf(reason);
    // 空断开原因不视作预期断开，保持基线「连接已断开，状态待核对」报红口径。
    const expected = !!reason && EXPECTED_DISCONNECT.test(reason) && !UNEXPECTED_DISCONNECT.test(reason) && !fault && !CRASH_RE.test(reason);
    // 回合已正常结束后的明确预期断开（空闲退出、换号、交接、休眠等）：不报异常。
    if (settled && expected && !blockingSubmissionUnknown && !cancellationUnknown) return null;
    if (!blockingSubmissionUnknown && !cancellationUnknown && !fault && !CRASH_RE.test(reason)) {
      const benign = benignFailure(reason);
      if (benign) {
        return { rule: 'disconnected', label: '连接异常', message: reason, selfHeal: benign, soft: benign, fault: null };
      }
      if (reason && HUB_RESTART_RE.test(reason) && !UNEXPECTED_DISCONNECT.test(reason)) {
        return { rule: 'disconnected', label: '连接异常', message: reason, selfHeal: 'Hub 重启后的核对，发消息会自动重连', fault: null };
      }
      const heal = selfHealOf(reason);
      if (heal) {
        const failedAt = Number(native.disconnectedAt || native.updatedAt) || stableFailureAnchor(session, resolvedTruth);
        const win = evaluateSelfHealWindow(heal, reason, failedAt, now, session);
        if (!win.expired) {
          return {
            rule: 'disconnected',
            label: heal.quota ? '等额度' : '连接异常',
            message: reason,
            selfHeal: heal.why,
            ...(heal.quota ? { quota: true, ...(win.resetAt ? { resetAt: win.resetAt } : {}) } : {}),
            fault: null,
          };
        }
        return {
          rule: 'disconnected',
          label: '连接异常',
          message: reason,
          fault: expiredSelfHealFault(heal),
        };
      }
    }
    return {
      rule: 'disconnected',
      label: '连接异常',
      message: reason || '连接已断开，状态待核对',
      fault: fault || { kind: 'disconnect', title: '连接断了', hint: '会话进程中途断开且未自动恢复，打开会话后点「重连」接上', action: 'reconnect' },
    };
  }
  // Claude 的一条提交没拿到收到证据、连接仍在：下一次发送会自动恢复，侧栏不亮「待核对」。
  const quietClaudeReceipt = session.runtimeBackend === 'claude-stream-json' && native.connection === 'connected'
    && !cancellationUnknown;
  if ((!quietClaudeReceipt && submissionUnknown) || cancellationUnknown) {
    const message = require('./session-warning').warningText(native.submission?.error || native.reason || '发送或停止还未确认，请查看会话记录');
    if (acpRestartNote) {
      return { rule: 'pending', label: '状态待核对', message, selfHeal: '上次对话随重启中断，发新消息即可继续', fault: null };
    }
    return {
      rule: 'pending',
      label: '状态待核对',
      message,
      fault: {
        kind: 'pending',
        title: '结果待核对',
        hint: cancellationUnknown ? '停止操作尚未获得确认，请打开会话查看是否仍在运行' : '消息是否送达尚未确认，请打开会话核对后再决定是否重发',
        action: 'view',
      },
    };
  }
  return null;
}

// 红色提醒（侧栏出错红点、顶部出错数、注意力跳转）：默认只返回真故障，会自愈的返回 null。
// opts.includeSelfHeal=true 供 AI 侧（hub-team status）保留自愈前全量口径。
function sessionRuntimeIssue(session, truth, opts = {}) {
  const now = Number(opts && opts.now) || Date.now();
  const issue = rawRuntimeIssue(session, truth || getSessionRuntimeTruth(session), now);
  if (!issue) return null;
  // 只延长本次限流的自愈窗口。新出现的断连、鉴权、送达不明仍按原规则显示。
  if (!opts?.includeSelfHeal && session?.resumeCandidate?.source === 'rate' && session.resumeCandidate.auto &&
      issue.rule === 'failed' && session.nativeRuntime?.submission?.status !== 'unknown' &&
      session.nativeRuntime?.connection !== 'disconnected' &&
      require('./auto-resume/decide').classifyFailure(issue.message) === 'rate') return null;
  if (issue.selfHeal && !opts?.includeSelfHeal) return null;
  return readableIssue(issue);
}

function readableIssue(issue) {
  if (!issue?.message) return issue;
  const message = require('./session-warning').warningText(issue.message);
  return message === issue.message ? issue : { ...issue, message };
}

// 完整提示（含会自愈原因与等额度信息）：供侧栏悬停说明与「等额度」状态判定使用，不触发红点。
function sessionRuntimeNotice(session, truth, opts = {}) {
  const now = Number(opts && opts.now) || Date.now();
  return readableIssue(rawRuntimeIssue(session, truth || getSessionRuntimeTruth(session), now));
}

module.exports = {
  sessionRuntimeIssue,
  sessionRuntimeNotice,
  unfinishedTurnPending,
  UNFINISHED_LABEL,
  faultOf,
  selfHealOf,
  classifyRuntimeError,
  runtimeIssueRevision,
  isQuotaWaitExpired,
  quotaWaitDeadline,
  FAULT_KINDS,
  HARD_AUTH_RE,
  SOFT_AUTH_RE,
  AUTH_RE,
  SYSTEM_LOCAL_FAULT_RE,
  QUOTA_RE,
  NETWORK_RE,
  CRASH_RE,
  BENIGN_FAILURE,
  HUB_RESTART_RE,
  EXPECTED_DISCONNECT,
  UNEXPECTED_DISCONNECT,
  QUOTA_WINDOW_FALLBACK_MS,
  QUOTA_RESET_GRACE_MS,
  TRANSIENT_HEAL_WINDOW_MS,
};
