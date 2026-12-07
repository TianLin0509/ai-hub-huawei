'use strict';
const { timingSafeEqual } = require('node:crypto');

async function handleTeamRequest({ parsed, hookToken, teamTokenFor, service, unavailable = '组队服务没有启动', serveClaim = null }) {
  if (parsed?.serveClaim === true) {
    if (typeof serveClaim !== 'function') return { statusCode: 403, body: { error: '团队会话身份校验失败' } };
    const claimed = typeof parsed.sessionId === 'string' && /^[\w-]{4,80}$/.test(parsed.sessionId) ? parsed.sessionId : '';
    let verdict;
    try { verdict = await serveClaim(claimed); } catch (error) { verdict = { error: '团队会话身份校验失败：' + String(error?.message || error) }; }
    if (!verdict?.sid) return { statusCode: 403, body: { error: verdict?.error || '团队会话身份校验失败' } };
    return invoke(service, verdict.sid, parsed, unavailable);
  }
  const sid = parsed?.sessionId;
  const supplied = parsed?.teamToken;
  const expected = typeof sid === 'string' && /^[\w-]{4,80}$/.test(sid) ? teamTokenFor(sid) : null;
  if (parsed?.token !== hookToken || typeof supplied !== 'string' || typeof expected !== 'string'
      || !/^[a-f0-9]{64}$/.test(supplied) || !/^[a-f0-9]{64}$/.test(expected)
      || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
    return { statusCode: 403, body: { error: '团队会话身份校验失败' } };
  }
  return invoke(service, sid, parsed, unavailable);
}

async function invoke(service, sid, parsed, unavailable) {
  if (!service) return { statusCode: 503, body: { error: unavailable } };
  try {
    const result = await service.invoke(sid, String(parsed.action || ''), parsed.args && typeof parsed.args === 'object' ? parsed.args : {});
    return { statusCode: 200, body: { result } };
  } catch (error) {
    // 带错误码（foreign-member、cross-project-reason-required、no-front 等）一并回给命令行，调用方好按码处理。
    return { statusCode: 400, body: { error: String(error?.message || error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) } };
  }
}

module.exports = { handleTeamRequest };
