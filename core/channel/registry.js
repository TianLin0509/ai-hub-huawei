'use strict';
//
// 四家：claude（Claude Code）、codeagent（CodeAgent serve）、dsh（DSH 原生 ACP，Hub kind 为 deepseek-acp）、codex（Codex app-server）。
// 开关全关时这里的一切判定都返回「不走结构化」，由原有 PTY / Lite / 卡片接力解析照常处理（零影响）。
//
// ── 适配器接口（core/channel/adapters/<file>.js 导出；缺的方法由 noop 补齐）完整语义见 artifacts 里的适配器合同 ──
//   声明（只读属性）
//     kind                         'claude'|'codeagent'|'dsh'|'codex'|<ACP 卡片一族，见 core/acp-cli-families.js>
//     hotAttach: boolean           true：去终端时不停结构化，挂一个 TUI 客户端上去（CodeAgent）；false：冷接（停来源再起目标）
//     sharedHost: boolean          true：结构化进程由多个会话共享（CodeAgent serve、DSH ACP 宿主）。控制器据此：
//                                  不按进程树结束宿主；冷接 / 强制出口 / 重连后只有适配器回报 sourceConfirmedStopped 才自动补发
//     terminalWritesWhenAttached   true：挂接期间所有写入都经 TUI（卡片发话排队，终端空闲且输入框为空时由 typeIntoTerminal 打进去），
//                                  结构化提交次数恒为 0（设计 v2 §0-3、评审 N1）。不用于 CodeAgent（见 serverSerialized）
//     serverSerialized             true：结构化服务自己是唯一串行点（CodeAgent serve，设计 v2.1 R1）。挂接 / 收回终端不是写权交接：
//                                  不切 fence、不进待发箱、不冻结输入，submit 永远直发结构化侧；要求 hotAttach:true，
//                                  与 terminalWritesWhenAttached 互斥
//     ptyReadyTimeoutMs            冷接去终端时等就绪的上限；缺省 90000（Claude 值）
//     structuredReadyTimeoutMs     回结构化 / 原地重连时等就绪的上限；缺省 30000
//     returnIdleTimeoutMs          热挂接收回时等结构化侧本会话回合收尾的上限；缺省 30000
//     hotAttachTimeoutMs           热挂接总时限；缺省 10000
//     handoffBudgetMs              冷接总时限下限；缺省按 max(95000, 就绪上限 + 5000)
//     screenLines                  读屏行数；缺省 12
//   方法
//     nativeId(info) -> string|null
//     structuredPids(ctx) / ptyPids(ctx) -> number[]       本会话独占的进程（killable）；共享宿主不得出现在这里
//     async startStructured(ctx, {resumeId}) / stopStructured(ctx) -> {sourceConfirmedStopped?:boolean}|void
//     async reconnectStructured(ctx, {resumeId}) -> {sourceConfirmedStopped?:boolean}|void
//     async startPty(ctx, {resumeId, attach, cols, rows, force}) / stopPty(ctx, {attach, interrupt}) -> {sourceConfirmedStopped?}|void
//     async forceStop(ctx, {from, timeoutMs}) -> {sourceConfirmedStopped:boolean, resultUnknown?:boolean, killed?:number[]}
//                                  「强制用终端打开」停来源。缺省 ctx.defaultForceStop(o)：只碰 killablePids 的进程树快照，
//                                  共享家族缺省只调 stop*，不结束任何进程
//     prelude(screenText) -> {keys, id, maxRetries, delayMs, blocked}|null
//     async ready(ctx, channel)
//     async transcriptCursor(ctx) / transcriptTail(ctx, {cursor}) -> {messages, complete, danglingTool}
//     remoteTurnActive(ctx) -> boolean        （热挂接）结构化侧本会话是否有回合在跑；「回车后还没转忙」的窗口也算忙
//     async waitRemoteTurnDone(ctx)           （热挂接）等结构化侧本会话回合收尾；本来空闲就立即返回
//     terminalApprovalPending(ctx) -> boolean （热挂接）终端里有待确认的审批
//     terminalInputReady(ctx) -> boolean      （terminalWritesWhenAttached）TUI 空闲、输入框为空、没有菜单 / 审批遮挡
//     async typeIntoTerminal(ctx, text, {source, options}) -> {ok, sendStatus, notSent}
//                                  （terminalWritesWhenAttached）把一句话打进挂接的 TUI 并回车；控制器保证只在 terminalInputReady 时调用
//     async interruptRemote(ctx)              （热挂接）打断本会话回合（abort），永不结束共享宿主
//     unsupportedInStructured(text, ctx, {source}) -> boolean
//     structuredEligibility(opts, env) -> {ok, reason}  （可选）适配器自己的准入补充
//
// ── ctx（由宿主经 core/session-channel-host 提供，控制器补 sessionId/kind/emitStep/onIdChange/defaultForceStop）──
//   只读：sessionId, kind, info, cwd, opts, env, structured, pty, handle
//   停与启：stopCurrent, relaunchStructured, relaunchPty / startPty, stopPty, killPty
//   屏幕与按键：screenText, writeKeys / writeRaw, waitPtyReady, preludeAttempts
//   其他：emitStep, onIdChange, log, channelToken（当前交接代号是否仍有效）
//
// ── 宿主 PID 合同（host.channelPids(sessionId)）──
//   {killablePids:Array<{pid,birth}>, sharedHostPid:number|null, attachedPid:number|null}
//   killablePids：本会话独占（Claude 进程、挂接的 TUI、冷接拉起的终端）= 进程树的授权根，必须带登记时的出生时间（防 PID 复用）；
//                 裸 PID 不授权。停止 / 快照 / 强制结束只碰它们与沿存活祖先链找到的子孙（出生时间晚于根、早于快照时刻）；
//                 根已退出时只认此前快照记录过的子孙身份；
//   sharedHostPid：共享 serve / 共享 DSH ACP 宿主，只用于归属核对，永不进快照、永不被结束。

const path = require('path');
const { EXCLUDED_PURPOSES } = require('../codeagent-run-mode');

// 「官方 ACP + 真实终端」一族（opencode 等，core/acp-cli-families.js）：按表追加，族名 = kind = 开关键，共用通用冷交接适配器 acp-cli。
const ACP_CLI = require('../acp-cli-families');
const ACP_CLI_KINDS = ACP_CLI.kinds();
const fromAcpCli = pick => Object.fromEntries(ACP_CLI_KINDS.map(k => [k, pick(ACP_CLI.FAMILIES[k], k)]));
const FAMILIES = Object.freeze(['claude', 'codeagent', 'dsh', 'codex', ...ACP_CLI_KINDS]);
const KIND_TO_FAMILY = Object.freeze({ claude: 'claude', codeagent: 'codeagent', 'deepseek-acp': 'dsh', codex: 'codex', ...fromAcpCli((_, k) => k) });
function channelFamily(kind) {
  const k = String(kind || '').replace(/-resume$/, '');
  return Object.prototype.hasOwnProperty.call(KIND_TO_FAMILY, k) ? KIND_TO_FAMILY[k] : null;
}
// 适配器文件名（core/channel/adapters/<file>.js）
const ADAPTER_FILE = Object.freeze({ claude: 'claude', codeagent: 'codeagent', dsh: 'dsh', codex: 'codex', ...fromAcpCli(f => f.adapter || 'acp-cli') });
// 设置里按家的开关键：config.json runtime.structuredPrimaryByKind.{claude,codeagent,dsh,codex,<ACP 卡片一族>}
const SWITCH_KEY = Object.freeze({ claude: 'claude', codeagent: 'codeagent', dsh: 'dsh', codex: 'codex', ...fromAcpCli((_, k) => k) });
// 各家默认值，全 Hub 只此一处：用户没有显式存过开关时按它走（存过 true / false 的以用户为准）。
// codeagent 由 codeagent-run-mode 默认走常驻 serve，这里保持 false，免得两套机制打架。
const STRUCTURED_DEFAULTS = Object.freeze({ claude: true, codeagent: false, dsh: true, codex: true, ...fromAcpCli(f => f.structuredDefault === true) });
// 设置页里哪几家可以勾（false = 置灰「验收中」）。适配器接入并通过实机验收后在这里放开（P4 / P6 / P7）。
const STRUCTURED_AVAILABLE = Object.freeze({ claude: true, codeagent: false, dsh: true, codex: true, ...fromAcpCli(f => f.available === true) });
// 设置页与启动中心用：族 → 代表 kind、显示名。
const FAMILY_KIND = Object.freeze({ claude: 'claude', codeagent: 'codeagent', dsh: 'deepseek-acp', codex: 'codex', ...fromAcpCli((_, k) => k) });
const FAMILY_LABEL = Object.freeze({ claude: 'Claude Code', codeagent: 'CodeAgent', dsh: 'DSH', codex: 'Codex', ...fromAcpCli(f => f.label) });

function structuredSwitchKey(kind) { return SWITCH_KEY[channelFamily(kind)] || null; }

// 默认值版本：R3 起 Claude / DSH / Codex 默认开。写盘时带 defaultsRev，之后用户的显式 false 永久保持。
const STRUCTURED_DEFAULTS_REV = 2;
// 旧版（默认全关时）设置页保存会把三家整表写成 false：没有 defaultsRev、没有 codex 键、claude / dsh 都是 false、CodeAgent 没开——
// 这是旧版整表写盘的特征，不是用户手动关的，按新默认值处理。
function isLegacyFrozenSwitches(source) {
  return !!source && typeof source === 'object' && !Array.isArray(source)
    && !(Number(source.defaultsRev) >= STRUCTURED_DEFAULTS_REV) && source.codex === undefined
    && source.claude === false && source.dsh === false && source.codeagent !== true;
}
/** 写盘用的已存开关：旧版冻结的整表视为没存过（不把旧默认值带进新写入）。 */
function savedStructuredSwitches(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (isLegacyFrozenSwitches(source)) return {};
  return { ...source };
}

/** 归一化开关：用户显式存过的布尔值为准；没存过（缺省、字符串、数字、旧的全局布尔、旧版冻结整表）按 STRUCTURED_DEFAULTS。 */
function normalizeStructuredSwitches(raw) {
  const source = savedStructuredSwitches(raw);
  return Object.fromEntries(FAMILIES.map(f => [f, typeof source[SWITCH_KEY[f]] === 'boolean' ? source[SWITCH_KEY[f]] : STRUCTURED_DEFAULTS[f] === true]));
}

/** 某家的开关是否打开。switches 为 runtime.structuredPrimaryByKind（可未归一化）；显式布尔为准，否则按默认值。 */
function structuredEnabledFor(kind, switches) {
  const key = structuredSwitchKey(kind);
  if (!key) return false;
  if (!switches || typeof switches !== 'object' || Array.isArray(switches)) return STRUCTURED_DEFAULTS[key] === true;
  return normalizeStructuredSwitches(switches)[key] === true;
}

// 结构化线路准入（与旧卡片试点 card-run-mode.routeAllowed 分开：那边仍只认反代线路，旧卡片接力不会抢结构化会话）。
// 只在公司版（companyCli）下放行：反代（公司模型、默认网关、命名网关）、自有接口（含命名 API 账号 cliApiProfileId）、本机配置；
// 网页容器线路（webRoute）不放行。非公司版一律不走结构化，原有 PTY 照常。
const ROUTE_BACKEND_KEY = Object.freeze({ claude: 'claudeBackend', dsh: 'dshBackend', codex: 'codexBackend' });
function structuredRouteAllowed(family, config = {}, opts = {}) {
  const key = ROUTE_BACKEND_KEY[family];
  if (!key || !config || !config.companyCli) return false;
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.webRoute) return false;
  if (o.cliApiProfileId) return true;
  // DSH 没有「本机配置」可用（没配就是没配）：只在反代 / 自有接口 / 点名 API 源时放行。
  if (family === 'dsh') return !!o.companyGatewayId || ['proxy', 'api'].includes(config[key]);
  return ['proxy', 'api', 'local'].includes(config[key] || 'local');
}

function noopAdapter(family) {
  return {
    kind: family, hotAttach: false, sharedHost: false, terminalWritesWhenAttached: false, serverSerialized: false, noop: true,
    nativeId(info) {
      if (!info) return null;
      if (family === 'claude') return info.ccSessionId || info.resumeCCSessionId || null;
      if (family === 'codeagent') return info.acpSid || info.ccSessionId || null;
      if (family === 'dsh') return info.acpSid || null;
      if (family === 'codex') return info.codexSid || null;
      if (ACP_CLI_KINDS.includes(family)) return info.acpSid || info.kimiSid || null;
      return null;
    },
    structuredPids(ctx) { const p = Number(ctx?.handle?.pid); return p > 0 ? [p] : []; },
    ptyPids(ctx) { const p = Number(ctx?.handle?.pid); return p > 0 ? [p] : []; },
    async startStructured(ctx, o = {}) { return ctx.relaunchStructured(o); },
    async stopStructured(ctx) { return ctx.stopCurrent({ timeoutMs: 8000 }); },
    async reconnectStructured(ctx, o = {}) {
      if (typeof ctx.handle?.reconnect === 'function') return ctx.handle.reconnect({ stopActive: true });
      await ctx.stopCurrent({ timeoutMs: 8000 });
      return ctx.relaunchStructured(o);
    },
    async startPty(ctx, o = {}) { return ctx.startPty ? ctx.startPty(o) : ctx.relaunchPty(o); },
    async stopPty(ctx, o = {}) { return ctx.stopPty ? ctx.stopPty(null, { timeoutMs: 8000, ...o }) : ctx.stopCurrent({ timeoutMs: 8000 }); },
    // 强制出口停来源：交给控制器的缺省实现（只碰 killablePids；共享家族不结束任何进程）。
    async forceStop(ctx, o = {}) { return ctx.defaultForceStop ? ctx.defaultForceStop(o) : { sourceConfirmedStopped: false }; },
    prelude() { return null; },
    async ready() {},
    async transcriptCursor() { return undefined; },
    async transcriptTail() { return { userEntries: null, danglingTool: null }; },
    unsupportedInStructured(text) { return /^\/(?:login|logout)\b/i.test(String(text || '').trim()); },
  };
}

const adapterOverrides = new Map();
const factoryOverrides = new Map();
const adapterCache = new Map();

function loadAdapterFile(family) {
  const file = ADAPTER_FILE[family];
  if (!file) return null;
  try { return require(path.join(__dirname, 'adapters', file + '.js')); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' && String(error.message).includes(path.join('adapters', file))) return null;
    throw error;
  }
}

/** 取交接适配器；没实现的部分用 noop 补齐。不支持的 kind 返回 null。 */
function adapterFor(kind) {
  const family = channelFamily(kind);
  if (!family) return null;
  if (adapterOverrides.has(family)) return adapterOverrides.get(family);
  if (adapterCache.has(family)) return adapterCache.get(family);
  const base = noopAdapter(family);
  const file = loadAdapterFile(family);
  // 通用适配器（acp-cli）按族参数化：导出 forFamily(family) 的先取这一族的实例。
  const impl = typeof file?.forFamily === 'function' ? file.forFamily(family) : file;
  const adapter = impl ? Object.assign(Object.create(base), impl, { noop: false }) : base;
  adapterCache.set(family, adapter);
  return adapter;
}

function structuredFactory(kind) {
  const family = channelFamily(kind);
  if (!family) return null;
  if (factoryOverrides.has(family)) return factoryOverrides.get(family);
  const impl = loadAdapterFile(family);
  return typeof impl?.structuredFactory === 'function' ? impl.structuredFactory : null;
}

/** 这种会话是否属于结构化家族（不代表开关已开）。 */
function supportsStructured(kind) { return !!channelFamily(kind); }

const COLLAB_KEYS = ['teamId', 'teamRole', 'meetingId', 'hubTeamMember', 'resumePicker', 'useContinue'];
// 群聊放行的家族（2026-12-06）：只对普通群聊成员（建群时带 groupChatMember:true）放行，圆桌、交付、赛马、小队等其他会议类型仍排除。
// Claude 结构化进程按会话各起一个（不共用），群聊成员不带组队身份；
// 群聊派发经 getNativeClaude 认成原生 Claude，等待路径拿到的是本轮最终回答（result 那条），不靠成员写回答文件。
const GROUP_CHAT_FAMILIES = new Set(['claude']);
// 发版开关（core/card-run-mode.js groupChatMembersEnabled）关着时，群聊成员与改动前一样不走结构化。
const collabKeysFor = (family, o, config = {}) => (GROUP_CHAT_FAMILIES.has(family) && o.groupChatMember === true
  && require('../card-run-mode').groupChatMembersEnabled(family, config) ? COLLAB_KEYS.filter(k => k !== 'meetingId') : COLLAB_KEYS);

/**
 * 设计 v2 §2.2 准入：这次「新建」能否走结构化。只在新建、单独会话、该家开关开时为真；否则返回原因，调用方走原有解析。
 * @param {string} kind   Hub 会话 kind
 * @param {object} opts   建会话 opts
 * @param {object} env    {switches: runtime.structuredPrimaryByKind, config: hub-config 规范化后的配置,
 *                         codeagentConfigDir?: 选号后生效的 CodeAgent 账号目录, cooldown?: 测试替换的冷却查询}
 * @returns {{ok:boolean, reason?:string}}  reason 为稳定代码：not-supported / switch-off / not-new / collab /
 *                                          excluded-purpose / lite-feature / route / cooldown / adapter
 */
function structuredEligibility(kind, opts = {}, env = {}) {
  const family = channelFamily(kind);
  if (!family) return { ok: false, reason: 'not-supported' };
  if (!structuredEnabledFor(kind, env?.switches)) return { ok: false, reason: 'switch-off' };
  const o = opts && typeof opts === 'object' ? opts : {};
  // 只管新建：恢复已有会话按记录里的 channelPrimary 走，不经准入。
  // 分叉（forkCCSessionId）也是接着已有会话往下走，同样不算新建。
  if (String(kind).endsWith('-resume') || o.resumeCCSessionId || o.forkCCSessionId || o.acpSid || o.kimiSid) return { ok: false, reason: 'not-new' };
  // 组队、恢复选择器、继续上次：一律 PTY（这些会话要各自一个进程、各带一份身份）；群聊只对 GROUP_CHAT_FAMILIES 放行。
  if (collabKeysFor(family, o, env?.config || {}).some(k => !!o[k])) return { ok: false, reason: 'collab' };
  // 排除清单引用 codeagent-run-mode（含公开树剪裁段），不复制。
  if (EXCLUDED_PURPOSES.has(o.purpose)) return { ok: false, reason: 'excluded-purpose' };
  // 功能会话显式选了 CodeAgent-Lite：留给原有 Lite 放行路径，结构化不接手。
  if (o.codeagentLiteFeature === true) return { ok: false, reason: 'lite-feature' };
  const config = env?.config || {};
  if (ROUTE_BACKEND_KEY[family] && !structuredRouteAllowed(family, config, { ...o, webRoute: o.webRoute || env?.webRoute })) return { ok: false, reason: 'route' };
  if (family === 'codeagent') {
    // 账号冷却只读不写：serve 起不来的账号，新会话直接 PTY，不白等。
    let cooling = null;
    try {
      const check = typeof env?.cooldown === 'function' ? env.cooldown
        : dir => require('../codeagent-serve-fallback').isCoolingDown(dir);
      const r = check(env?.codeagentConfigDir);
      cooling = r?.cooling ? r : null;
    } catch { cooling = null; }
    // 冷却原因原样带给状态行（为什么这次走终端）。
    if (cooling) return { ok: false, reason: 'cooldown', ...(cooling.reason ? { detail: String(cooling.reason) } : {}) };
  }
  const adapter = adapterFor(kind);
  if (adapter && typeof adapter.structuredEligibility === 'function') {
    try {
      const verdict = adapter.structuredEligibility(o, env);
      if (verdict && verdict.ok === false) return { ok: false, reason: 'adapter', detail: String(verdict.reason || '这次只能在终端里打开') };
    } catch (error) { return { ok: false, reason: 'adapter', detail: error.message }; }
  }
  return { ok: true };
}

// 测试与适配器注册用
function registerAdapter(family, adapter) { adapterOverrides.set(family, adapter); adapterCache.delete(family); }
function registerStructuredFactory(family, factory) { factoryOverrides.set(family, factory); }
function resetRegistry() { adapterOverrides.clear(); factoryOverrides.clear(); adapterCache.clear(); }

module.exports = { FAMILIES, adapterFor, structuredFactory, supportsStructured, structuredEligibility, channelFamily, noopAdapter,
  STRUCTURED_DEFAULTS, STRUCTURED_AVAILABLE, STRUCTURED_DEFAULTS_REV, savedStructuredSwitches, isLegacyFrozenSwitches, structuredSwitchKey, structuredEnabledFor, normalizeStructuredSwitches, structuredRouteAllowed,
  registerAdapter, registerStructuredFactory, resetRegistry, ADAPTER_FILE, FAMILY_KIND, FAMILY_LABEL, ACP_CLI_KINDS, GROUP_CHAT_FAMILIES };
