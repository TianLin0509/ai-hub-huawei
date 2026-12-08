'use strict';
// 「官方 ACP + 真实终端」一族 CLI（2026-12-08）：同一个会话既能在卡片里跑（CLI 的 `acp` 子命令，由通用 AcpSession 驱动），
// 也能在终端里跑（CLI 自己的 TUI），两边落在 CLI 自己的同一份会话存储里，按同一个会话 id 互相接续。
// 宿主接线（core/session-channel-wiring.js / session-channel-host.js）、建会话（core/session-manager.js）都按这张表取，
// 新接一家只在这里加一行（再写它自己的 profile：终端启动参数 + ACP 启动参数）。
//
// 每行字段：
//   label                设置页与提示里的名字
//   profile              profile 模块（相对 core/），须导出 acpBuild 指名的函数
//   acpBuild             (kind, opts, config, dataDir, env) => AcpSession 启动参数（launch 为 `<cli> acp`）
//   structuredDefault    新建会话默认走卡片（用户在设置里显式存过的以用户为准）
//   available            设置页能否勾选
//   unsupportedInCard    卡片里做不了、要到终端里做的斜杠命令
const FAMILIES = Object.freeze({
  opencode: Object.freeze({ kind: 'opencode', label: 'opencode', profile: './opencode-cli-profile', acpBuild: 'buildOpencodeAcpOptions',
    structuredDefault: true, available: true, unsupportedInCard: /^\/(?:login|logout|connect|share|unshare|editor|exit|quit|themes?)\b/i }),
});

const baseKind = kind => String(kind || '').replace(/-resume$/, '');
function familyOf(kind) { const k = baseKind(kind); return Object.prototype.hasOwnProperty.call(FAMILIES, k) ? FAMILIES[k] : null; }
function isAcpCliKind(kind) { return !!familyOf(kind); }
function kinds() { return Object.keys(FAMILIES); }

// 卡片侧启动参数：交给该家 profile 构建（模型线路、钥匙、权限都在 profile 里）。
function buildCardOptions(kind, opts, config, dataDir, env) {
  const family = familyOf(kind);
  if (!family) throw new Error('不是 ACP 卡片一族：' + kind);
  const build = require(family.profile)[family.acpBuild];
  if (typeof build !== 'function') throw new Error(`${family.label} 缺少卡片启动参数构建函数`);
  return build(baseKind(kind), opts, config, dataDir, env);
}

// Hub 的四档权限 → 卡片里的执行方式：policy 决定 Hub 对 CLI 发来的权限请求怎么答（bypass 全部自动允许、acceptEdits 改文件自动允许、
// ask 交给卡片确认），agentMode 是 CLI 自己的会话模式（plan 只读出方案）。卡片模式下 CLI 一律按「每步都问」启动，
// 由 Hub 按这张表代答，所以四档都能在会话中途即时切换，不用重启进程。
const PERMISSION_PLAN = Object.freeze({
  bypassPermissions: Object.freeze({ policy: 'bypass', agentMode: 'build' }),
  acceptEdits: Object.freeze({ policy: 'acceptEdits', agentMode: 'build' }),
  default: Object.freeze({ policy: 'ask', agentMode: 'build' }),
  // plan：CLI 切到只读规划模式；Hub 侧再兜底——改文件类请求直接拒绝，其余交给卡片确认（core/acp-session.js request）。
  plan: Object.freeze({ policy: 'plan', agentMode: 'plan' }),
});
function permissionPlan(mode) { return PERMISSION_PLAN[mode] || PERMISSION_PLAN.bypassPermissions; }

module.exports = { FAMILIES, familyOf, isAcpCliKind, kinds, buildCardOptions, PERMISSION_PLAN, permissionPlan };
