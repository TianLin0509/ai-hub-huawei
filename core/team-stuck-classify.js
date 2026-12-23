'use strict';

const { parseResetAt } = require('./auto-resume/quota-reset');
const { TURN_ERROR_PREFIX } = require('./backend-exit-text');
const { classifyCodeAgentError } = require('./codeagent-model-revoked');

// 负责人会把通知当作输入。只摘取确认框的固定文案，不把命令、路径、自由输入或工具参数转过去。
function preview(text) {
  const s = require('./hub-feedback').redact(String(text || '').slice(0, 1000));
  const known = s.match(/Do you want to proceed\?|Allow this command\?|(?:Allow|允许)(?: once| always|一次|本次|始终)?[?？]|原生工具请求权限|等待权限确认|确认计划后继续|请在终端回答问题|Navigate\s*↑\s*↓\s*\|\s*Select enter\s*\|\s*Back esc/i);
  return known ? '（屏幕提示「' + known[0].slice(0, 300) + '」）' : '';
}

function quotaTime(text, at) {
  const explicit = parseResetAt(text, at);
  if (explicit) return explicit;
  const match = /(?:预计|恢复时间|重置时间|将于)\s*[:：]?\s*(今天|明天|次日)?\s*([01]?\d|2[0-3]):([0-5]\d)(?:\s*(?:恢复|重置))?/.exec(text);
  if (!match) return null;
  const date = new Date(at + 8 * 3600000);
  if (match[1] === '明天' || match[1] === '次日') date.setUTCDate(date.getUTCDate() + 1);
  date.setUTCHours(+match[2], +match[3], 0, 0);
  const time = date.getTime() - 8 * 3600000;
  return time > at ? time : null;
}

function quotaHint(until) {
  if (!(until > 0) || !Number.isFinite(new Date(until).getTime())) return '未提供恢复时间，请在成员会话核对账号用量。';
  const clock = new Date(until + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
  return '预计北京时间 ' + clock + ' 恢复，请到时核对用量和任务状态。';
}

// 只接收首轮终态。正常答复里引用错误、工具失败后继续工作都不算开工失败。
function classify(text, { at = Date.now(), failed = false, tools = false } = {}) {
  const s = String(text || '').trim();
  if (tools || !s || s.length > 400) return null;
  const line = s.replace(/^[✗×●⚠]\s*/, '');
  const { POLICY_LINE, POLICY_RE, NO_ACCESS_LINE } = require('./codeagent-screen-error');
  if (line.startsWith(POLICY_LINE) || (failed && POLICY_RE.test(line)))
    return { message: '当前模型受部门管控，请核对该账号获准使用的模型。' };
  if (line.startsWith(NO_ACCESS_LINE)) return { message: '账号没有 CodeAgent 使用权限，请核对账号授权。' };
  if (!failed && !/^(?:API\s*Error\b|Error\b|SessionRequestError\b|HTTP\s+[45]\d\d\b|401\b|Unauthorized\b|You do not have a valid license|You.ve (?:hit|reached) your|(?:当前)?(?:账号|账户)?(?:额度|配额)(?:已|用|不)|登录已?失效|许可证|模型.{0,60}不存在|CLI 已退出)/i.test(line)) return null;
  if (!failed && /\n\s*(?!\s|重置时间|恢复时间|reset|retry-after|预计)\S/i.test(line)) return null;
  const kind = classifyCodeAgentError(line)?.kind;
  if (kind === 'trusted-repo-required') return { message: '工作目录不在可信范围，请核对成员的工作目录。' };
  if (kind === 'codeagent-no-access') return { message: '账号没有 CodeAgent 使用权限，请核对账号授权。' };
  if (/valid licen[cs]e|licen[cs]e (?:is )?(?:invalid|expired|missing)|#3501\b|许可证.{0,10}(?:过期|无效|失效)/i.test(line))
    return { message: '许可证无效或已过期，请检查 CodeAgent 授权。' };
  if (line.startsWith(TURN_ERROR_PREFIX) || /^CLI 已退出/.test(line))
    return { message: '后端退出，本轮未完成。请先核对执行记录，再决定是否重启成员。' };
  if (kind === 'model-revoked') return { message: '模型权限或配置不可用，请核对该账号可用的模型。' };
  const word = require('./turn-outcome').categorize(line, { failed: true });
  if (word === 'err-auth' || /login failed|not authenticated|No valid auth token/i.test(line))
    return { message: '账号认证失败，请在成员会话检查登录状态。' };
  if (word === 'err-no-model') return { message: '模型不存在或配置有误，请核对该账号可用的模型。' };
  if (word === 'err-quota' || /quota exceeded|token\s*消耗过快|额度(?:已)?用(?:完|尽)/i.test(line))
    return { message: '账号额度不足。', quota: true, until: quotaTime(line, at) };
  if (word === 'err-context') return { message: '上下文过长，请缩短任务说明后核对是否需要重试。' };
  if (word === 'err-rate' || /^rate_limit\b/i.test(line)) return { message: '请求受到限流，请稍后核对成员状态。', partial: true };
  if (/^(?:API\s*Error|SessionRequestError)\b/i.test(line) || /\b(?:500|502|503)\b.*(?:error|unavailable)/i.test(line))
    return { message: '模型请求失败，请在成员会话查看报错，核对后再决定是否重试。' };
  return null;
}

// StopFailure 的 message 常常只有代号，原文分别在错误详情和助手最后一条消息里。
function turnFailure(ev, at, failed) {
  if (!failed) return classify(ev.answerText || ev.text, { at });
  const info = ev.errorInfo;
  const detail = typeof info === 'string' ? info : info?.message;
  const reply = ev.lastAssistantMessage || ev.answerText || ev.text;
  if (typeof reply === 'string' && reply.trim().length > 400) return null;
  const code = ev.message || ev.reason || ev.error || '';
  const parts = [...new Set([detail, reply, code].filter(x => typeof x === 'string' && x.trim()))];
  // 同一次失败可能同时有 HTTP 429 和服务端的额度原文，优先保留具体原因和重置时刻。
  const hits = parts.map(text => classify(text, { at, failed: true })).filter(Boolean);
  const hit = hits.find(x => x.quota && x.until) || hits.find(x => x.quota)
    || hits.find(x => !x.partial) || hits[0];
  if (hit?.quota) {
    hit.until ||= quotaTime(parts.join('\n'), at);
    if (!hit.until) hit.partial = true;
  }
  return hit || { message: '首轮请求未完成，请切到成员会话核对报错后再决定是否重试。', partial: true };
}

module.exports = { classify, turnFailure, preview, quotaHint };
