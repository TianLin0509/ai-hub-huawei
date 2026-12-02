'use strict';
//
// 本期只有三家：claude（Claude Code）、codeagent（CodeAgent serve）、dsh（DSH 原生 ACP，Hub kind 为 deepseek-acp）。
// 开关全关时这里的一切判定都返回「不走结构化」，由原有 PTY / Lite / 卡片接力解析照常处理（零影响）。
//
// ── 适配器接口（core/channel/adapters/<file>.js 导出；缺的方法由 noop 补齐）完整语义见 artifacts 里的适配器合同 ──
//   声明（只读属性）
//     kind                         'claude'|'codeagent'|'dsh'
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
const cardRunMode = require('../card-run-mode');

const FAMILIES = Object.freeze(['claude', 'codeagent', 'dsh']);
const KIND_TO_FAMILY = Object.freeze({ claude: 'claude', codeagent: 'codeagent', 'deepseek-acp': 'dsh' });
function channelFamily(kind) {
  const k = String(kind || '').replace(/-resume$/, '');
  return Object.prototype.hasOwnProperty.call(KIND_TO_FAMILY, k) ? KIND_TO_FAMILY[k] : null;
}
// 适配器文件名（core/channel/adapters/<file>.js）
const ADAPTER_FILE = Object.freeze({ claude: 'claude', codeagent: 'codeagent', dsh: 'dsh' });
// 设置里按家的开关键：config.json runtime.structuredPrimaryByKind.{claude,codeagent,dsh}
const SWITCH_KEY = Object.freeze({ claude: 'claude', codeagent: 'codeagent', dsh: 'dsh' });
// 各家默认值，全 Hub 只此一处。验收通过的那家才改成 true。
const STRUCTURED_DEFAULTS = Object.freeze({ claude: false, codeagent: false, dsh: false });
// 设置页里哪几家可以勾（false = 置灰「验收中」）。适配器接入并通过实机验收后在这里放开（P4 / P6 / P7）。
const STRUCTURED_AVAILABLE = Object.freeze({ claude: true, codeagent: false, dsh: false });

function structuredSwitchKey(kind) { return SWITCH_KEY[channelFamily(kind)] || null; }

/** 归一化开关：只有严格 true 才算开，其余（缺省、字符串、数字、旧的全局布尔）一律 false。 */
function normalizeStructuredSwitches(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.fromEntries(FAMILIES.map(f => [f, source[SWITCH_KEY[f]] === true]));
}

/** 某家的开关是否打开。switches 为 runtime.structuredPrimaryByKind（可未归一化）；非 true 一律 false。 */
function structuredEnabledFor(kind, switches) {
  const key = structuredSwitchKey(kind);
  if (!key) return false;
  if (!switches || typeof switches !== 'object' || Array.isArray(switches)) return STRUCTURED_DEFAULTS[key] === true;
  return switches[key] === true;
}

function noopAdapter(family) {
  return {
    kind: family, hotAttach: false, sharedHost: false, terminalWritesWhenAttached: false, serverSerialized: false, noop: true,
    nativeId(info) {
      if (!info) return null;
      if (family === 'claude') return info.ccSessionId || info.resumeCCSessionId || null;
      if (family === 'codeagent') return info.acpSid || info.ccSessionId || null;
      if (family === 'dsh') return info.acpSid || null;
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
  const impl = loadAdapterFile(family);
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
  if (String(kind).endsWith('-resume') || o.resumeCCSessionId || o.forkCCSessionId || o.acpSid) return { ok: false, reason: 'not-new' };
  // 组队、群聊、恢复选择器、继续上次：一律 PTY（这些会话要各自一个进程、各带一份身份）。
  if (COLLAB_KEYS.some(k => !!o[k])) return { ok: false, reason: 'collab' };
  // 排除清单引用 codeagent-run-mode（含公开树剪裁段），不复制。
  if (EXCLUDED_PURPOSES.has(o.purpose)) return { ok: false, reason: 'excluded-purpose' };
  // 功能会话显式选了 CodeAgent-Lite：留给原有 Lite 放行路径，结构化不接手。
  if (o.codeagentLiteFeature === true) return { ok: false, reason: 'lite-feature' };
  const config = env?.config || {};
  if (family === 'claude' || family === 'dsh') {
    const cardKind = family === 'claude' ? 'claude' : 'deepseek-acp';
    if (!cardRunMode.routeAllowed(cardKind, config, o)) return { ok: false, reason: 'route' };
  }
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
  STRUCTURED_DEFAULTS, STRUCTURED_AVAILABLE, structuredSwitchKey, structuredEnabledFor, normalizeStructuredSwitches,
  registerAdapter, registerStructuredFactory, resetRegistry, ADAPTER_FILE };
