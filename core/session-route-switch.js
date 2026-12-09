'use strict';
// 会话内跨线路切模型（2026-12-09，Issue #826 / 反馈雷达 #2）：会话固定在建会话时的线路上（core/api-source-route.js companyPinned / carryFields），
// 「公司模型（经本机反代 → CodeAgent 账号）⇄ API 网关（部门 key / 免费 key）」原来只能新建会话或重启软件。
// 这里只定口径（纯函数）：这个会话能换到哪条线路、列哪些模型、重启时带哪些覆盖字段、重启后怎么核对。
// 真正的重启走 main/ipc/session-handlers.js 的 restartSession（休眠 → 按原对话恢复，覆盖字段在恢复时生效）。
// 组队成员、群聊、来访、只读、后台功能、专用会话不给（这些会话的线路由各自的守卫决定）。

const baseKind = kind => String(kind || '').replace(/-resume$/, '');
// 与 main/ipc/resume-session-handlers.js PROTECTED_OVERRIDE_KEYS 对齐的超集（审查 fe217b24 P1-3）。
const PROTECTED = ['meetingId', 'hubTeamMember', 'memberGuard', 'teamId', 'teamRole', 'groupChatMember', 'memberReadOnly', 'visitorAccess', 'visitorFp',
  'readOnly', 'featureAgent', 'pptGuard', 'workspaceGuard', 'autonomous', 'purpose', 'cliApiProfileId', 'nativeSharedControl', 'researchSessionId'];

// companyCli：公司版且本机装了 CodeAgent（主进程判断）；gatewayConfigured：默认 API 源有 key 且没被停用。
function crossRouteTarget(session, { companyCli = false, gatewayConfigured = false, companyModels = [], gatewayModels = () => [], restartable } = {}) {
  if (!session || baseKind(session.kind) !== 'claude' || session.companyRoute !== 'proxy') return null;
  if (PROTECTED.some(key => session[key])) return null;
  const canRestart = restartable === undefined ? (!session.runtimeBackend || session.runtimeBackend === 'pty') : !!restartable;
  if (!canRestart) return null;
  if (session.companyUpstream === 'gateway') {
    if (!companyCli) return null;
    const models = (companyModels || []).filter(Boolean);
    return models.length ? { target: 'company', gatewayId: '', models, label: '公司模型' } : null;
  }
  if (!gatewayConfigured) return null;
  const models = (gatewayModels('default') || []).filter(Boolean);
  return models.length ? { target: 'gateway', gatewayId: 'default', models, label: 'API 网关' } : null;
}

function overridesFor(target, modelId) {
  return target?.target === 'gateway'
    ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: target.gatewayId || 'default', model: modelId }
    : { companyRoute: 'proxy', companyUpstream: '', companyGatewayId: '', model: modelId };
}

function verify(session, target, modelId) {
  if (!session || session.companyRoute !== 'proxy') return false;
  const onGateway = session.companyUpstream === 'gateway';
  if ((target?.target === 'gateway') !== onGateway) return false;
  if (onGateway && (session.companyGatewayId || 'default') !== (target.gatewayId || 'default')) return false;
  return String(session.currentModel?.id || '') === String(modelId || '');
}

module.exports = { crossRouteTarget, overridesFor, verify };
