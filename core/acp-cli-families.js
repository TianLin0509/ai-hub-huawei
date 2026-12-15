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
//   adapter              （可选）自带的交接适配器文件（core/channel/adapters/<adapter>.js）；缺省用通用的 acp-cli
// 通用适配器的可选扩展点（终端侧不是 provider CLI 会话类、而是 CLI 自己的 TUI 时用，如 Kimi Code）：
//   nativeId(info)       会话的原生编号（缺省 info.acpSid）
//   terminalReady(text)  终端就绪的屏幕判定（给了就按屏幕判，不调终端句柄的 start()）
//   prelude(screenText)  终端启动时遮挡的处理（返回 {keys, maxRetries, delayMs}，交给控制器按键）
//   screenLines          读屏行数
//   interruptBeforeStop  去终端前先停下卡片里在跑的一轮、等它收尾再结束卡片进程（让 CLI 把这一轮写进会话记录）
const FAMILIES = Object.freeze({
  opencode: Object.freeze({ kind: 'opencode', label: 'opencode', profile: './opencode-cli-profile', acpBuild: 'buildOpencodeAcpOptions',
    structuredDefault: true, available: true, unsupportedInCard: /^\/(?:login|logout|connect|share|unshare|editor|exit|quit|themes?)\b/i, precheckHandoff: true }),
  // Kimi Code（2026-12-08）：终端侧是 kimi 自己的 TUI（kimi --session <id>，会话编号同时记在 kimiSid），按屏幕判就绪、
  // 处理「信任这个目录」提示、切走前先停下在跑的一轮（判定与按键在 core/kimi-acp-profile.js）。
  kimi: Object.freeze({ kind: 'kimi', label: 'Kimi Code', profile: './kimi-acp-profile', acpBuild: 'buildKimiAcpOptions',
    structuredDefault: true, available: true, unsupportedInCard: /^\/(?:login|logout)\b/i,
    nativeId: info => info?.kimiSid || info?.acpSid || null,
    terminalReady: text => require('./kimi-acp-profile').terminalReady(text),
    prelude: text => require('./kimi-acp-profile').terminalPrelude(text),
    screenLines: 40, interruptBeforeStop: true, precheckHandoff: true }),
  // （core/pi-cli-session.js，pi --session-id 同一个编号）。pi 本身没有权限确认，两侧都由 Hub 的权限关卡（core/pi-hub-gate.mjs）按档把关。
  // 只在 pi 交互界面里才有的命令（登录、会话树、设置等）卡片里做不了，到终端里做。
  pi: Object.freeze({ kind: 'pi', label: 'pi', profile: './pi-cli-profile', acpBuild: 'buildPiAcpOptions',
    structuredDefault: true, available: true,
    unsupportedInCard: /^\/(?:login|logout|tree|fork|clone|resume|new|settings|hotkeys|share|export|copy|scoped-models|theme|reload|trust|quit|exit|changelog|session|name|mcp)\b/i,
    interruptBeforeStop: true, precheckHandoff: true }),
  // Qwen Code（2026-12-08）：终端侧是 qwen 自己的 TUI（qwen --resume <id>，编号就是 acpSid），按屏幕判就绪、工作目录在信任清单里记成不信任（不弹信任提示、不用代按键）、切走前先停下在跑的一轮
  // （判定在 core/qwen-acp-profile.js）。只走 Hub 模型线路（qwen 自己的登录已被官方移除）。
  qwen: Object.freeze({ kind: 'qwen', label: 'Qwen Code', profile: './qwen-acp-profile', acpBuild: 'buildQwenAcpOptions',
    structuredDefault: true, available: true, unsupportedInCard: /^\/(?:auth|login|logout|quit|exit|editor|theme|vim|terminal-setup)\b/i,
    terminalReady: text => require('./qwen-acp-profile').terminalReady(text),
    screenLines: 40, interruptBeforeStop: true, precheckHandoff: true }),
  // ZCode（2026-12-12，只在公司版且开关开着时有这一行，core/company-ai-policy.js ZCODE_COMPANY_ENABLED）：卡片是官方 ACP 桥（zcode-acp-server），
  // 终端是 zcode 自己的界面（zcode --resume sess_…）。原生编号是 sess_…：卡片的 ACP 编号经桥的对应表换算，新开终端的从钩子记录里找
  // （core/zcode-acp-profile.js nativeIdFor）。只走公司线路；登录类命令（智谱账号）卡片里不做。其他发行版的 ZCode 仍是原来的 Token Plan 老路。
  ...(require('./zcode-acp-profile').enabled() ? { glm: Object.freeze({ kind: 'glm', label: 'ZCode', profile: './zcode-acp-profile', acpBuild: 'buildZcodeAcpOptions',
    structuredDefault: true, available: true, unsupportedInCard: /^\/(?:login|logout|quota|exit|quit|theme|plugins?|expert|dwf|workflow)\b/i,
    nativeId: info => require('./zcode-acp-profile').nativeIdFor(info),
    sameSession: (expected, actual, info) => require('./zcode-acp-profile').sameSession(expected, actual, info),
    terminalReady: text => require('./zcode-acp-profile').terminalReady(text),
    screenLines: 40, interruptBeforeStop: true, precheckHandoff: true }) } : {}),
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
