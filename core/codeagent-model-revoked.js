'use strict';

// CodeAgent 终端把模型权限问题写在屏幕上，通常不会进入 transcript。
// 规则集中放在这里，便于随着 CLI 文案变化补充，而不把普通回答当成错误。
// 账号没有 CodeAgent 权限的关键说法（codeagent-screen-error.js 的读屏粗筛 HEAD_WORDS 复用同一份，保持一致）。
const NO_ACCESS_SRC = '(?:申请|开通|没有|暂无|无|未开通|未获得|未授予)[^。.!?\\n]{0,12}CodeAgent\\s*(?:CLI\\s*)?(?:的\\s*)?(?:模型\\s*)?(?:访问|使用)?\\s*权限'
  + '|CodeAgent[^。.!?\\n]{0,20}(?:access\\s+denied|not\\s+authori[sz]ed|no\\s+access)\\s+(?:for|to)\\s+(?:this|your)\\s+account';
const EXTERNAL_MODEL_POLICY_RE = /外部模型管控|不允许使用外部模型|(?:关闭管控|切换|换成|申请开通)[^。.!?\n]{0,12}内部模型/;
const SERVICE_BUSY_RE = /(?:服务(?:器)?|系统|模型|网关|上游|通道)[^。.!?\n]{0,12}(?:繁忙|正忙|忙碌|过载|暂时不可用|临时不可用)|temporarily\s+(?:unavailable|not available)|(?:service|server)\s+unavailable/i;
const RATE_LIMIT_RE = /\b429\b|too many requests|rate[ _-]?limit|限流|并发超限|请求(?:太|过于)?频繁/i;

// 通用标题不代表撤权。临时故障里只忽略含混的「不可用」，保留同一段里的明确撤权、下线证据。
function modelFailureEvidence(text) {
  if (!/不可用|unavailable|not available/i.test(text)) return text;
  if (!SERVICE_BUSY_RE.test(text) && !RATE_LIMIT_RE.test(text) &&
      !/\b5(?:00|02|03|04|29)\b|overloaded|bad gateway|gateway time-?out|internal server error/i.test(text)) return text;
  return text.replace(/不可用|unavailable|not available/gi, ' ');
}

const MODEL_REVOKED_RULES = Object.freeze([
  // 反馈未保留 CLI 原文：以目录限制关键词兜底，优先于同一错误里的模型权限文案。
  { id: 'untrusted-repo', kind: 'trusted-repo-required', test: /(?:非(?:公司)?可信仓|不在[^。.!?]{0,40}可信(?:仓|目录)|(?:目录|仓库)[^。.!?]{0,40}(?:不受信任|未受信任|未被信任)|\buntrusted\s+(?:repo(?:sitory)?|director(?:y|ies))\b|\bnot\s+(?:in\s+(?:a\s+|the\s+)?|a\s+)?trusted\s+(?:repo(?:sitory)?|directory)\b|(?:repo(?:sitory)?|directory)[^。.!?]{0,40}\b(?:is\s+not|isn't|not)\s+trusted\b)/i, reason: '当前目录不在公司可信仓，CodeAgent 被风控' },
  { id: 'repo-risk-control', kind: 'trusted-repo-required', test: /(?:(?:可信仓|trusted\s+(?:repo(?:sitory)?|directory))[^。.!?]{0,80}(?:风控|拒绝|禁止|denied|blocked|required)|(?:风控|拒绝|禁止|denied|blocked|requires?)[^。.!?]{0,80}(?:可信仓|trusted\s+(?:repo(?:sitory)?|directory)))/i, reason: '当前目录不在公司可信仓，CodeAgent 被风控' },
  { id: 'directory-risk-control', kind: 'trusted-repo-required', test: /(?:当前目录|当前仓库)[^。.!?]{0,60}(?:被风控|触发风控|风控拦截)/, reason: '当前目录不在公司可信仓，CodeAgent 被风控' },
  // 账号根本没有 CodeAgent 模型权限（WeLink 12-09/12-10 多人反馈「每次都提示申请开通 CodeAgent CLI 模型访问权限」）：
  // 换模型也没用，不走「点此换模型」，界面就地给「改用免费模型」（core/known-issues.js codeagent-session-no-access）。
  // 排在模型权限规则前；可信仓规则仍最先（「当前模型无权限：非可信仓目录禁止使用」属于目录限制）。
  // 复审 P1-1 收窄：只认「申请/开通/没有…CodeAgent（CLI）（模型）（访问/使用）权限」紧挨着的说法和账号级英文；
  // 文件、目录、工具读写的权限错，以及「当前/所选模型…」单模型权限（仍交换模型处理）都不算。
  { id: 'codeagent-no-access', kind: 'codeagent-no-access',
    test: new RegExp(NO_ACCESS_SRC, 'i'),
    unless: /当前模型|所选模型|该模型|请求的模型|EACCES|EPERM|目录|文件|写入|读取|路径|\.git\b|[A-Za-z]:[\\/]/i,
    reason: '这个账号没有 CodeAgent 模型权限' },
  { id: 'external-model-policy', kind: 'external-model-policy', test: EXTERNAL_MODEL_POLICY_RE, reason: '部门已启用外部模型管控' },
  { id: 'permission-adjusted', test: /(?:当前|所选|请求的|该)?\s*(?:模型|model)[^\n]{0,100}(?:(?:升级|调整|收回|撤销|变更)[^\n]{0,80}(?:权限|使用权限|访问权限)|权限(?:已被|被|已)?(?:调整|收回|撤销|变更)|(?:upgraded|updated|changed)[^\n]{0,80}permissions?)/i, reason: '模型权限已被调整或收回' },
  // 「公司模型上游返回 403」的排查建议会同时列举登录、权限和额度。只认具体模型的拒绝信息。
  { id: 'permission-denied', test: /(?:模型(?!上游|服务|反代|通道|网关)|model)[^\n]{0,100}(?:无权|无权限|没有[^\n]{0,20}权限|权限不足|not\s+allowed|access\s+denied|permission\s+denied|forbidden)/i, reason: '当前账号没有这个模型的使用权限' },
  { id: 'model-retired', test: /(?:模型|model)[^\n]{0,100}(?:已下线|下线|已停用|停用|已移除|移除|不存在|找不到|not\s+found|does\s+not\s+exist|retired|deprecated|disabled|removed|unavailable)/i, reason: '模型已下线或当前不可用' },
]);

const SYSTEM_ERROR_SOURCES = new Set([
  'codeagent-screen-error', 'screen-error', 'cli-error-card', 'session-record-error', 'codeagent-output-error',
  'codeagent-stream', 'cli-output', 'terminal-error', 'transcript-error',
]);

function classifyCodeAgentError(text, { source = 'codeagent-screen-error', role = 'system', error = true } = {}) {
  if (!SYSTEM_ERROR_SOURCES.has(source) || !error || role === 'assistant' || role === 'user') return null;
  const value = String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!value) return null;
  const evidence = modelFailureEvidence(value);
  for (const rule of MODEL_REVOKED_RULES) {
    if (rule.test.test(rule.kind ? value : evidence) && !(rule.unless && rule.unless.test(value)) && (rule.kind || /(?:模型|model)/i.test(value))) {
      return { kind: rule.kind || 'model-revoked', rule: rule.id, reason: rule.reason, text: value.slice(0, 500) };
    }
  }
  return null;
}

function classifyModelRevocation(text, options) {
  const result = classifyCodeAgentError(text, options);
  return result?.kind === 'model-revoked' ? result : null;
}

const detectModelRevocation = classifyModelRevocation;
const isModelRevocationText = (text, options) => !!classifyModelRevocation(text, options);

module.exports = { NO_ACCESS_SRC, EXTERNAL_MODEL_POLICY_RE, SERVICE_BUSY_RE, RATE_LIMIT_RE, modelFailureEvidence, MODEL_REVOKED_RULES, SYSTEM_ERROR_SOURCES, classifyCodeAgentError, classifyModelRevocation, detectModelRevocation, isModelRevocationText };
