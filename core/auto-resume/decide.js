'use strict';
const { classifyCodeAgentError, SERVICE_BUSY_RE, modelFailureEvidence } = require('../codeagent-model-revoked');
// 续跑用到的几样：最后一条回复是不是在等用户拍板、续跑语、报错属于哪一类、这张续跑卡能不能自动发。
// 自动续跑（W5，2026-12-12）：明显是外壳或 Hub 自己断的（Hub 重启或升级、网络或服务端报错、回复半截、工具没返回进程已退、
// 后台通知没人接、压缩后没接上）卡片倒计时后自动发；靠语义猜的停顿（等结果没叫醒、阶段汇报后停、送达没开工）仍只提醒。
const REASON = { 'hub-restart': 'Hub 重启', 'cli-reopen': 'CLI 进程重开' };
// 最后一条回复在问用户（返工单 2 第 3 条补了漏判）。只看末尾 800 字，命中任一类就算在等他：
//   1) 末行以问号结尾；
//   2) 请他拍板 / 确认 / 决定 / 回复的说法，含「你回 X」「回 1 或 2」「回个数字」「选哪个」「要不要」「行不行」；
//   3) 编号选项：末尾有 ≥2 条编号项（1. / 1、/ ① / A. / 方案一），并带「推荐」或「选 / 回」字眼。
// 宁可多拦：误拦只是不自动发、卡片上多一个「续跑」按钮；漏判才会误发，所以规则往宽里写。
const ASK_RE = new RegExp([
  '拍板', '你回一句', '回一行', '回我一句', '回复一下', '等你(?:的)?(?:确认|回复|决定|拍板|回话|一句)?', '待你', '你说了算', '听你的', '请指示',
  '请你?(?:确认|决定|选择|选|定一下|看一下|回复|回)', '你(?:看|定|选)(?:一下)?(?:哪|行不行|可以吗|如何|吧)',
  '你回\\s*[：:]?\\s*[0-9A-Za-z一二三四五①-⑩「“"]', '回(?:复|我)?\\s*[0-9A-Da-d一二三①-⑩]+\\s*(?:或|还是|\\/|／|、|即可|就行)', '回(?:个|一个)?(?:数字|编号|序号)',
  '选哪', '(?:选|用|走)\\s*\\S{1,12}?\\s*还是', '哪个(?:方案|更好|好)', '要不要', '行不行', '可不可以', '是否(?:需要|同意|继续|可以|要)', '需要你', '待确认',
].join('|'));
const OPTION_LINE = /^\s*(?:[*_]{0,2})(?:[0-9]{1,2}\s*[.、)）:：]|[①-⑩]|[A-Da-d]\s*[.、)）:：]|方案\s*[一二三四五A-Da-d0-9])/;
const OPTION_HINT = /推荐|建议选|选|回/;

function looksLikeAskingUser(text) {
  const tail = String(text || '').trim().slice(-800);
  if (!tail) return false;
  // 有人把选项写在一行里、用「／」隔开，按换行看待。
  const lines = tail.split(/\n|／/).map(s => s.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  if (/[？?]\s*[*_`）)」』]*$/.test(lastLine) || ASK_RE.test(tail)) return true;
  return lines.filter(l => OPTION_LINE.test(l)).length >= 2 && OPTION_HINT.test(tail);
}

function skip(code, reason, extra = {}) { return { send: false, code, reason, ...extra }; }

// 点「续跑」发的话：按停住的原因带一句说明。
function patrolResumeText(label) {
  return `【Hub 续跑 · 原因：${label || '疑似停住'}】你上一轮在没做完时停住了。先自查再动手：1) 读进展卡和你最后一条回复，列出已完成和未完成；2) 核对最后一个工具操作的实际结果（文件、进程、远端作业），已完成的不要重做；3) 你挂的后台监视或轮询若已丢失，先确认要等的作业还在，再按原参数重挂，不要重跑作业本身；4) 下一步若涉及删除数据、花钱、对外发布或要用户拍板，停下写明待确认；5) 任务其实已完成就只回报完成结果。然后从停住的地方继续。`;
}

// —— 报错归类（Claude 记录末条的报错原文、Codex / DSH「本轮失败」事件的原文 + 计数固定词共用） ——
// login：登录失效，只提醒重新登录；quota：额度用完，沿用等额度规则；rate：本轮限流，留在原会话稍后试。
// fatal：上下文超长、没有模型权限、被插件拦下、可信仓限制、请求本身不对这类，原样再发还会错，只提醒；
// transport：连不上、连接中途断、超时、服务端 5xx / 过载，再发一次大概率就好，可以自动续；unknown：认不出（只提醒）。
// 白名单制（审查 r1 P1-1）：只有原文里有明确的网络 / 连接 / 超时 / HTTP 5xx 证据才算 transport；
// 计数固定词（turn-outcome，给显示用、命中「网关」两字就归连不上）只用来认登录 / 额度 / 致命，不用来放行自动续。
// 致命、额度、登录的说法和 renderer/turn-error-help.js 收录的真实样本对齐（413、token 消耗过快、余额、无 CodeAgent 权限、网关 key 无效等）。
const LOGIN_RE = /\/login|OAuth|token (?:revoked|expired)|\b401\b|Unauthorized|认证(?:过期|失效)|登录(?:失效|过期)|重新登录|key\s*(?:无效|已失效|已过期|invalid)|invalid[_ ]api[_ ]key|key[^\n]{0,12}(?:被|已)[^\n]{0,6}禁用/i;
const QUOTA_RE = /(?:session|usage|weekly|daily|5-hour)[ _-]limit|usage-credits|insufficient_quota|额度(?:已)?(?:耗尽|用完|用尽|不足|上限)|(?:当日|今日|每日|本周|本月)[^\n]{0,32}(?:耗尽|消耗空|用[完尽光]|上限|不足)|credit balance|余额|配额|欠费|quota/i;
// 续跑只在此处认限速。样本见 codeagent-quota.js 的 token-cap 规则和 api-gateway-errors.js。
// 反馈 #2901 区分消耗过快和当日耗尽，窗口不明从 5 分钟开始。号池继续独立避让。
const TOKEN_RATE_RE = /\btokens?\s*消耗\s*过快/i;
const RATE_RE = /(?:^|[^a-z0-9])429\b|\brate[ _-]*limit|too many requests|限流|请求(?:过密|太密|过于频繁|太频繁)|并发超限/i;
// 不认识的疑似限速只记录固定特征。不能把任意报错、路径、账号或句子片段写进日志。
function unclearRateFeature(text, word) {
  if (/消耗\s*过快/.test(text)) return '消耗过快';
  if (/限速|节流|throttl/i.test(text)) return '疑似限速';
  if (/频率|频繁|过快|QPS|RPM|TPM/i.test(text) || word === 'err-rate') return '频率';
  if (/token\s*不足/i.test(text)) return 'token不足';
  return '';
}
const FATAL_RE = /插件拦下|refusal|可信(?:仓|目录)|trusted.?repo|(?:prompt|input|message|context|payload|request (?:body|entity))[^\n]{0,20}too (?:long|large)|too many tokens|exceeds? (?:the )?max(?:imum)?[^\n]{0,30}tokens|\b413\b|请求太大|长度上限|context[_ ](?:length|window)|maximum context|上下文(?:超|满|太长)|无模型权限|没有模型权限|暂无[^\n]{0,12}权限|没有[^\n]{0,12}权限|不让[^\n]{0,20}(?:用|使用)|不对你的分组开放|模型(?:不存在|已下线|不可用)|model[^\n]{0,30}(?:not found|does not exist|not available|no access)|invalid_request|\b400\b|\b403\b|\b404\b|签名(?:初始化|探测)|本地通道钥匙/i;
const TRANSPORT_RE = /连接中途断|在流里报了错|连不上|网络(?:不通|异常|错误|中断|波动)|超时|长时间没有回应|服务(?:繁忙|暂时不可用)|stream disconnected|disconnected|\bterminated\b|premature close|\bECONN[A-Z]+\b|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|other side closed|\bnetwork error\b|time(?:d)?\s*out|timeout|overloaded|Service Unavailable|Bad Gateway|Gateway Time-?out|Internal Server Error|(?:HTTP|status|Error:?|code)\s*[:=]?\s*5\d\d\b|\b5\d\d\s+(?:Internal|Bad|Service|Gateway)|Connection (?:lost|error|reset|closed|refused)|Reconnecting/i;
const WORD_CLASS = {
  'err-auth': 'login', 'err-quota': 'quota',
  'err-context': 'fatal', 'err-no-model': 'fatal', 'err-proxy-key': 'fatal', 'err-signer': 'fatal', 'err-backend': 'fatal',
};
function classifyFailure(text, word, { unclearAsQuota = true } = {}) {
  const t = String(text || '');
  if (LOGIN_RE.test(t) || WORD_CLASS[word] === 'login') return 'login';
  // 明确的撤权、部门管控、未开通和可信仓限制即使伴有服务忙也只提示。
  if (FATAL_RE.test(modelFailureEvidence(t)) || WORD_CLASS[word] === 'fatal' || classifyCodeAgentError(t)) return 'fatal';
  if (QUOTA_RE.test(t) || /(?:hit|reached)\s+your\s+(?!rate[ _-]*limit)[^\n]{0,32}\blimit\b|limit\s*·\s*resets|\bbilling\b|past due|payment(?: is)? required|resource[_ ]exhausted|(?:monthly|spend(?:ing)?)[ _-]limit/i.test(t)) return 'quota';
  // 消耗过快有时也附带总量上限，号池仍避让，当前会话留在原号等待。
  if (TOKEN_RATE_RE.test(t)) return 'rate';
  if (/已\s*达\s*到[^\n]{0,24}上\s*限/.test(t) || WORD_CLASS[word] === 'quota') return 'quota';
  if (RATE_RE.test(t)) return 'rate';
  // 普通续跑对疑似限速保守停手；群聊显示具体失败原因时不能据此宣称额度耗尽。
  if (unclearAsQuota && unclearRateFeature(t, word)) return 'quota';
  return TRANSPORT_RE.test(t) || SERVICE_BUSY_RE.test(t) ? 'transport' : 'unknown';
}

// —— 自动续跑决策（纯函数） ——
const AUTO_DELAY_MS = 60_000;      // 卡片出现后倒计时 60 秒，可取消
const MAX_AUTO_IN_A_ROW = 3;       // 同一会话连续自动续 3 次还没正常答完一轮，第 4 次起只提醒
// 白名单：判停原因 → 可以自动续。hub-restart / cli-reopen 覆盖「Hub 退出带走」「工具没返回进程已退」「后台通知随旧进程退出没人接」。
const AUTO_CAUSES = new Set(['hub-restart', 'cli-reopen', 'api-error', 'partial-reply', 'compact']);
function autoResumeDecision(verdict = {}, { enabled = true, sessionOff = false, count = 0, quotaReady = false } = {}) {
  const off = (code, reason) => ({ auto: false, code, reason });
  if (!verdict || !verdict.stalled) return off('not-stalled', '没有停住');
  const scheduledQuota = quotaReady && verdict.action === 'quota' && verdict.cause === 'quota' && Number.isFinite(verdict.resetAt);
  if (!scheduledQuota && verdict.action !== 'remind') return off(verdict.action || 'not-remind', verdict.action === 'login' ? '登录失效，只提醒重新登录' : '额度用尽，交给等额度 / 换号');
  if (!enabled) return off('global-off', '设置里关了自动续跑');
  if (sessionOff) return off('session-off', '这个会话关了自动续跑');
  if (verdict.cause === 'rate' && verdict.failureClass === 'rate') return { auto: true, code: 'rate', reason: '限流' };
  if (!scheduledQuota && !AUTO_CAUSES.has(verdict.cause)) return off('semantic', '这类停顿靠回复内容推断，只提醒、点了才续');
  if (verdict.cause === 'partial-reply' && verdict.cutOff) return off('cut-off', '回复被截断或拒答，原样续跑还会停在同一处');
  if (verdict.cause === 'api-error') {
    if (verdict.failureClass === 'fatal') return off('fatal', '报错不是网络问题（上下文超长、没有模型权限、被拦截等），续了还会再错');
    // 所有后端一个口径：认不出是网络问题的不自动发（审查 r1 P1-1）。
    if (verdict.failureClass !== 'transport') return off('unknown-failure', '认不出是网络问题，只提醒');
  }
  if (count >= MAX_AUTO_IN_A_ROW) return off('max', `已连续自动续了 ${MAX_AUTO_IN_A_ROW} 次还没接上，改为提醒`);
  return { auto: true, code: 'auto', reason: verdict.label || '外壳或 Hub 中断' };
}

module.exports = { looksLikeAskingUser, patrolResumeText, classifyFailure, unclearRateFeature, autoResumeDecision, TOKEN_RATE_RE, AUTO_CAUSES, AUTO_DELAY_MS, MAX_AUTO_IN_A_ROW };
