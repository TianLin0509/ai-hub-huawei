'use strict';
// CodeAgent 普通会话的运行方式：
//   pty   —— 终端里跑真实 CLI；
//   serve —— 卡片走 CodeAgent serve 接口，点「后台」才把真实终端接到同一会话。
// 普通会话与群聊用启动偏好。各功能的运行方式另由功能配置决定。
const PTY = 'pty';
const PPT_FEATURES = new Set(['ppt', 'pptMake', 'pptImgtext']);
const SERVE = 'serve';
const normalizeRunMode = value => (value === SERVE ? SERVE : PTY);
// 组队成员与群聊成员的运行方式（2026-12-05）：card —— 卡片（每成员一个 serve，core/member-card-serve.js，默认）；pty —— 终端（与改动前完全一致）。
// 唯一开关 runtime.memberRunMode（core/hub-config.js），默认开（card）；写成 "pty" 即关：新建与恢复的成员都走终端
//（恢复见 main/ipc/resume-session-handlers.js）。组队计划里给某个成员写 "runMode":"card" / "pty" 可单独指定（explicit），
// 但全局写了 "pty"（关停）时一律终端，计划里的 card 也不放行（终审：关停开关优先级最高）。
const MEMBER_CARD = 'card';
// 不区分大小写；pty / terminal / off / false / 0 都算关（m69 审查 P2-8）。其余值按默认（卡片）。
const MEMBER_OFF = new Set(['pty', 'terminal', 'term', 'off', 'false', '0', 'no']);
const memberRunModeOff = value => value === false || MEMBER_OFF.has(String(value ?? '').trim().toLowerCase());
const normalizeMemberRunMode = value => (memberRunModeOff(value) ? PTY : MEMBER_CARD);
// 建成员时叠加的启动选项：显式标记 codeagentMemberCard 才放行 serve（组队、群聊的其余排除规则不动）。
// 远程设置一律不带（成员不走远程）；非 CodeAgent 后端、开关为 pty 且计划没有显式要卡片时返回空对象，按原样走终端。
function memberCardOpts(kind, config = {}, { explicit = '' } = {}) {
  if (String(kind || '').replace(/-resume$/, '') !== 'codeagent') return {};
  // 走终端时显式写 pty：主线给普通会话、群聊默认填 serve（共享 serve 没有成员守卫），不写就会被填成 serve（终审 4）。
  if (config && memberRunModeOff(config.memberRunMode)) return { codeagentRunMode: PTY };
  const want = explicit === MEMBER_CARD || explicit === PTY ? explicit : MEMBER_CARD;
  if (want !== MEMBER_CARD) return { codeagentRunMode: PTY };
  return { codeagentRunMode: SERVE, codeagentMemberCard: true };
}
const hasRunModePreference = value => value === SERVE || value === PTY;
const configuredRunMode = value => hasRunModePreference(value) ? value : SERVE;
const EXCLUDED_PURPOSES = new Set(['avatar-agent', 'company-assistant', 'company-forum', 'company-ai', 'hub-assistant', 'hub-photo-assistant']);

// 远程 CodeAgent（SSH 试点，core/codeagent-remote-host.js）：只给启动中心手动新建的普通 CodeAgent 会话；
// 组队、会议、助理、功能会话与选择历史恢复入口一律不走远程（带了也去掉，按原样本机运行）。
function remoteAllowed(kind, opts = {}) {
  if (String(kind || '').replace(/-resume$/, '') !== 'codeagent') return false;
  if (!opts.codeagentRemote || typeof opts.codeagentRemote !== 'object') return false;
  if (opts.resumePicker || opts.meetingId || opts.teamId || opts.teamRole || opts.workspaceGuard === true || require('./teammates/visitor-guard').isVisitor(opts)
      || require('./workspace-guard').isMember(opts) || opts.codeagentMemberCard === true || opts.codeagentLiteFeature === true) return false;
  if (opts.purpose && EXCLUDED_PURPOSES.has(opts.purpose)) return false;
  return require('./codeagent-remote-host').normalizeRemote(opts.codeagentRemote).ok;
}

function usesServeRuntime(kind, opts = {}) {
  if (String(kind || '').replace(/-resume$/, '') !== 'codeagent') return false;
  if (remoteAllowed(kind, opts)) return true;
  if (normalizeRunMode(opts.codeagentRunMode) !== SERVE) return false;
  if (opts.resumePicker) return false;
  // 组队、群聊成员只认 Hub 建成员时加的显式标记（memberCardOpts）：每成员一个专用 serve，守卫在进程内作答（core/member-card-serve.js）。
  // 带标记的也不越过 PPT 页与助理一类用途的排除（终审 4 建议：拒绝在前）；这两条只约束成员，Lite 功能会话照旧由 codeagentLiteFeature 放行。
  if (opts.codeagentMemberCard === true) {
    if (require('./teammates/visitor-guard').isVisitor(opts)) return false; // 来访会话不进卡片（m69 审查 P2-6，纵深防御）
    if (opts.purpose && EXCLUDED_PURPOSES.has(opts.purpose)) return false;
    return !(PPT_FEATURES.has(opts.featureAgent) || require('./workspace-guard').pptGuard(opts, opts.cwd));
  }
  if (opts.teamId || opts.teamRole) return false;
  // 组队成员和 PPT 页的会话不走共享 serve（2026-12-05）：serve 里挂不上 Hub 的 PreToolUse 守卫（成员危险动作、PowerPoint 检查），
  // 恢复旧的 PPT Lite 会话、启动中心选 Lite 建出的成员也一样改走终端 CodeAgent。
  const guard = require('./workspace-guard');
  // 队友来访会话（只读、全开都算）只走每会话独立进程，不进共享 serve：撤销时能按它自己的进程号当场停掉，不存在「已交给 serve、本地撤不回」。
  if (opts.workspaceGuard === true || guard.isMember(opts) || require('./teammates/visitor-guard').isVisitor(opts)) return false;
  if (PPT_FEATURES.has(opts.featureAgent) || guard.pptGuard(opts, opts.cwd)) return false;
  if (opts.codeagentLiteFeature === true) return true;
  return !EXCLUDED_PURPOSES.has(opts.purpose);
}

function withRunModeInJson(raw, mode) {
  const runtime = raw && typeof raw.runtime === 'object' && !Array.isArray(raw.runtime) ? raw.runtime : {};
  return { ...raw, runtime: { ...runtime, codeagentRunMode: normalizeRunMode(mode) } };
}

// 新建会话时的远程设置：允许且有效 → 规范化后的远程目标；用户明确选了远程（codeagentRemoteRequired）却缺失或无效 → 报错拦下，
// 绝不悄悄建成本机会话；组队、助理等不允许远程的会话 → 去掉远程设置按本机运行（这些入口本来就不出现远程选项）。
const REMOTE_INVALID_MESSAGE = '远程设置缺失或无效，没有创建会话：请在「远程（SSH，试点）」里重新点「检查连接」，通过后再创建。';
function resolveRemote(kind, opts = {}) {
  if (!opts.codeagentRemote && opts.codeagentRemoteRequired !== true) return { remote: null };
  const isCodeAgent = String(kind || '').replace(/-resume$/, '') === 'codeagent';
  const norm = require('./codeagent-remote-host').normalizeRemote(opts.codeagentRemote);
  if (opts.codeagentRemoteRequired === true && isCodeAgent && !norm.ok) return { error: REMOTE_INVALID_MESSAGE };
  return { remote: remoteAllowed(kind, opts) ? norm.remote : null };
}
// 重建会话（「核对连接」、首连失败后重开）：远程会话带上原远程目标并标成必须远程，仍走远程主机，不落本机。
function remoteRelaunchOpts(old = {}) {
  return old && old.codeagentRemote ? { codeagentRemote: old.codeagentRemote, codeagentRemoteRequired: true, codeagentRunMode: SERVE } : {};
}

module.exports = { PTY, SERVE, MEMBER_CARD, EXCLUDED_PURPOSES, normalizeRunMode, normalizeMemberRunMode, memberRunModeOff, memberCardOpts, hasRunModePreference, configuredRunMode, usesServeRuntime, remoteAllowed, resolveRemote, remoteRelaunchOpts, REMOTE_INVALID_MESSAGE, withRunModeInJson };
