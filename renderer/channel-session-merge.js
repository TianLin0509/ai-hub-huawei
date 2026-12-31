'use strict';
// 结构化 ↔ 真实终端每切一次，主进程换一个引擎句柄：新句柄的原生运行态从 epoch=1 / revision=0 重新数起。
// 渲染端如果还留着上一代的 nativeRuntime（epoch / revision 更大），按「旧快照不覆盖新快照」的门槛会把新一代的
// 切到真实终端时不回填任何结构化后端（终端里没有原生运行态）。
// 纯函数：只改传进来的本地会话对象，返回这次是否换代。

const CHANNEL_KEYS = ['channelPrimary', 'channel', 'channelFence', 'channelEpoch', 'channelReason', 'channelState'];
// 属于「某一代引擎句柄」的原生元数据：换代时整体替换，不与上一代合并。
const NATIVE_KEYS = ['runtimeBackend', 'nativeRuntime', 'nativeFeedback', 'nativeThreadChoices', 'nativeActionError', 'nativeActionErrorKind',
  'nativeSharedControl', 'codexSharedControl'];

function isStructured(session) { return session?.channelPrimary === 'structured'; }
function isPtyView(session) { return session?.agentRuntime === 'pty' || session?.channel === 'pty'; }

// 交回结构化后的新快照能否进来，由主进程保证：新句柄的 nativeRuntime.epoch 严格变大、revision 从 0 重计，
// 界面沿用「next.epoch < old.epoch 才丢」的门槛，不依赖 channelEpoch。
function channelGeneration(session) {
  if (!session) return '';
  return [session.channel || '', session.channelFence ?? '', isPtyView(session) ? 'pty' : (session.runtimeBackend || '')].join('|');
}

// 合并主进程推来的结构化会话字段。force=true（收到 channel-session-swapped）时不比较代号、直接换代。
function mergeChannelMeta(local, incoming, { force = false } = {}) {
  if (!local || !incoming || (!isStructured(local) && !isStructured(incoming))) return { swapped: false };
  const before = channelGeneration(local);
  const after = channelGeneration({ ...local, ...pick(incoming, [...CHANNEL_KEYS, 'agentRuntime', 'runtimeBackend']) });
  for (const key of CHANNEL_KEYS) if (Object.hasOwn(incoming, key)) local[key] = incoming[key];
  // 「用户手动切的」只在为真时记；不写 false（没有这个字段就是自动）。
  if (incoming.channelManual === true) local.channelManual = true;
  else if (Object.hasOwn(incoming, 'channelManual')) delete local.channelManual;
  if (Object.hasOwn(incoming, 'agentRuntime')) local.agentRuntime = incoming.agentRuntime;
  const swapped = force || before !== after;
  if (!swapped) return { swapped: false };
  // 收回终端后，状态栏不再负责上报。保留最后读数到卡片的首次更新。
  if (local.companyRoute === 'proxy' && incoming.runtimeBackend === 'claude-stream-json'
      && local.contextSource === 'statusline') delete local.contextSource;
  for (const key of NATIVE_KEYS) delete local[key];
  if (!isPtyView(incoming) && incoming.runtimeBackend) {
    local.runtimeBackend = incoming.runtimeBackend;
    if (incoming.nativeRuntime) local.nativeRuntime = incoming.nativeRuntime;
    for (const key of NATIVE_KEYS.slice(2)) if (Object.hasOwn(incoming, key)) local[key] = incoming[key];
  }
  return { swapped: true, from: before, to: after };
}

function pick(obj, keys) {
  const out = {};
  for (const key of keys) if (Object.hasOwn(obj, key)) out[key] = obj[key];
  return out;
}

// Claude 原生快照的新旧门槛（同一代里旧快照不覆盖新快照）；换代由 mergeChannelMeta 先把旧一代丢掉。
function staleClaudeSnapshot(old, next) {
  return !!(old && next && (next.epoch < old.epoch || (next.epoch === old.epoch && next.revision < old.revision)));
}

module.exports = { mergeChannelMeta, channelGeneration, staleClaudeSnapshot, NATIVE_KEYS };
