'use strict';
// 群聊成员「详细配置」里换了模型、还没重启生效的那个模型（pendingModel）：记在会话记录里，下一次启动（唤醒、重启、换号）时用掉。
// 只记不立刻改「当前模型」：成员还开着时，界面显示的仍是它实际在用的模型。
// 之后用户在会话里又换过模型，以后换的为准（core/session-manager.js updateSessionMeta 会把它撤掉）。
const { isSafeModelId } = require('./codeagent-models');
const isCodeAgent = kind => /^codeagent(?:-resume)?$/.test(String(kind || ''));
// CodeAgent 的线路是跟旧模型配对的，换了模型就一并清空，由它按新模型重新认（#2998）。
const NO_ROUTE = Object.freeze({ codeagentModelProvider: '', codeagentModelProviderLabel: '', codeagentModelMenuLabel: '' });
const clearedRoute = kind => (isCodeAgent(kind) ? { ...NO_ROUTE } : {});

function clean(value) {
  return value && isSafeModelId(value.id) ? { id: String(value.id).trim(), at: Number(value.at) || 0 } : null;
}
// 展开用：有就带一个字段，没有就什么都不带。
function field(record) {
  const pending = clean(record?.pendingModel);
  return pending ? { pendingModel: pending } : {};
}
const same = (a, b) => (clean(a)?.id || '') === (clean(b)?.id || '') && (clean(a)?.at || 0) === (clean(b)?.at || 0);
// 恢复时的启动覆盖：调用方这次明确指定了别的模型，以它为准；指定的就是这个待生效的（「立即重启」），同样把旧线路清掉。
// 调用方自己带了线路的，用它带的。
function withPending(record, overrides) {
  const pending = clean(record?.pendingModel);
  if (!pending || (overrides?.model && overrides.model !== pending.id)) return overrides;
  return { ...clearedRoute(record.kind), ...(overrides || {}), model: pending.id };
}
// 原地重建用：把会话信息换成待生效的模型。没有待生效的原样返回。
function applied(info) {
  const pending = clean(info?.pendingModel);
  if (!pending) return info;
  const { pendingModel: _used, ...rest } = info;
  return { ...rest, model: pending.id, currentModel: { id: pending.id, displayName: pending.id }, fixedModel: pending.id, modelPinSource: 'user',
    ...(isCodeAgent(info.kind) ? { codeagentUserModel: pending.id, ...NO_ROUTE } : {}) };
}
module.exports = { clean, field, same, withPending, applied, clearedRoute };
