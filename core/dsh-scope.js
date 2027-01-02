'use strict';
// 共享 ACP 宿主和交接拉起的真实终端必须用同一个 DSH 家目录，才能读写同一份会话记录；
// 所以 dshScope 在会话创建时生成一次、落盘，之后一律读落盘值（换模型、换权限档也不变）。
// 给接线层（session-manager / resume / session-store）调用；本文件不读也不写任何全局状态。
const { dshCardScope } = require('./card-run-mode');

const SCOPE_RE = /^[a-f0-9]{24}$/;
const isDshKind = kind => String(kind || '').replace(/-resume$/, '') === 'deepseek-acp';
const validScope = value => (typeof value === 'string' && SCOPE_RE.test(value) ? value : null);

// 已落盘的范围优先（新字段 dshScope，兼容旧试点的 cardScope）；都没有时按线路、模型、账号、权限档算一个。
function dshScopeFor(meta = {}, config = {}) {
  return validScope(meta.dshScope) || validScope(meta.cardScope) || dshCardScope(config, meta);
}

// 回到卡片时要读回的终端事件日志：结构化会话记在 dshTerminalLog；旧会话按 transcriptPath 兜底（与 resume 现状一致）。
function dshTerminalLogFor(meta = {}) {
  if (typeof meta.dshTerminalLog === 'string' && meta.dshTerminalLog) return meta.dshTerminalLog;
  if (isDshKind(meta.kind) && typeof meta.transcriptPath === 'string' && meta.transcriptPath) return meta.transcriptPath;
  return null;
}

// 建会话时要落盘的字段（只对 DSH 结构化会话；其他会话返回空对象，调用方直接展开即可）。
function dshStructuredMeta(meta = {}, config = {}) {
  if (!isDshKind(meta.kind)) return {};
  const log = dshTerminalLogFor(meta);
  return { dshScope: dshScopeFor(meta, config), ...(log ? { dshTerminalLog: log } : {}) };
}

// 启动共享宿主 / 交接终端时透传给 buildDshCliOptions 与 DshCardSession 的参数。
// dshCardScope 是 acp-profiles 认的目录名参数（dataDir/acp/card-<scope>），两侧传同一个值即共用家目录。
function dshLaunchOpts(meta = {}, config = {}) {
  const scope = dshScopeFor(meta, config);
  const log = dshTerminalLogFor(meta);
  return { dshScope: scope, dshCardScope: scope, ...(log ? { dshTerminalLog: log } : {}) };
}

// 落盘读回时的清洗（session-store 白名单用）：只收合法范围与非空路径。
function sanitizeDshStructuredFields(data = {}) {
  const out = {};
  const scope = validScope(data.dshScope);
  if (scope) out.dshScope = scope;
  if (typeof data.dshTerminalLog === 'string' && data.dshTerminalLog && data.dshTerminalLog.length < 4096) out.dshTerminalLog = data.dshTerminalLog;
  return out;
}

module.exports = { validScope, dshScopeFor, dshTerminalLogFor, dshStructuredMeta, dshLaunchOpts, sanitizeDshStructuredFields, isDshKind };
