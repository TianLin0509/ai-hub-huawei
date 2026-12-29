'use strict';
//
//
//   active(structured|pty) --takeover(to)--> handing-off --ok--> active(to)
//                                        \--fail--> active(from)；from 已死且拉不起来则 failed
//
// 冷接 10 步：冻结输入 → (用户主动时)interrupt → 停来源并核实进程树退出 → 读记录尾部标「结果不明」
//   → fence+1 → 启动目标（同一原生 id）→ prelude 处理遮挡 → ready → 核对并放行待发箱 → 解冻。
// 热接（adapter.hotAttach=true）：来源不停，挂一个 TUI 客户端上去。两种写入模式由适配器声明：
//   - serverSerialized=true（CodeAgent，设计 v2.1 R1）：serve 是唯一串行点。挂接 / 收回终端不是写权交接——
//     不切 fence、不冻结输入、不进待发箱，卡片发话永远直发结构化侧，由 serve 自己排队。
//   - terminalWritesWhenAttached=true：fence 交给 pty-attached，挂接期间所有写入都经 TUI：卡片发话排队，终端空闲且
//     输入框为空时由适配器 typeIntoTerminal 打进去，结构化提交次数恒为 0。detach 结束 TUI，远端回合还在跑就有界等它收尾。
// 时限全部由适配器声明（ptyReadyTimeoutMs / structuredReadyTimeoutMs / returnIdleTimeoutMs 等），控制器不写家族名。
// 共享家族（adapter.sharedHost=true）：不按进程树结束共享宿主；只有适配器回报 sourceConfirmedStopped 才允许自动补发。
// 「结果不明」是阻塞态：确认前禁止一切自动提交（待发箱放行、群聊 / 组队投递、兜底后的续发）。
// 写权换代一律经 _commitFence：先换代并落盘，落盘成功后才启动目标；落盘失败进 fencePersistFailed（拒写、状态行写原因）。
// 每个 await 之后核对本次操作的代号（epoch）；超时即作废代号，迟到启动的进程由宿主按 ctx.channelToken 自己停掉。
//
// 每一步都发 'channel-state' 事件并写 <HubData>/diagnostics/channel-handoff.jsonl。
// 本文件不 require session-manager：宿主能力经构造参数 host 注入。
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { AsyncLocalStorage } = require('async_hooks');
// 交接中途会话被注销 / 重新登记时记下调用链（排查「交接被取代却没有强制出口事件」），只截短栈。
const callerHint = () => String(new Error().stack || '').split('\n').slice(3, 9)
  .map(l => l.trim().replace(/^at /, '').replace(/\(?[A-Za-z]:[\\/][^()]*[\\/]([^\\/()]+:\d+)(?::\d+)?\)?$/, '($1)')).join(' < ');   // 不打本机全路径（含无括号的匿名帧）
// 放行待发箱时 Hub 自己往终端写的粘贴 / 回车 / Esc 也走 writeToSession，会被「重放期间拒收原始按键」的闸门一并挡掉。
// 放行投递包在这个上下文里，闸门只放它，用户按键照旧挡。
const hubDeliveries = new AsyncLocalStorage();
const { Outbox, MAX_REPLAYS, autoReplayAllowed } = require('./outbox');
const { FallbackPolicy } = require('./fallback-policy');
const { ChannelLease } = require('./channel-lease');
const registry = require('./registry');

const COLD_STEPS = 10;
const HOT_STEPS = 3;
// 实测：带工具的结构化进程停下最长约 17 秒（机器满载时列进程表 1.5–4 秒），9 秒上限偏紧。
const STOP_TIMEOUT_MS = 15000;
// 串行锁内一切等待都有上限：放行一句话（投递 / 打进 TUI）最多等这么久，超时按「结果不明」留待核对，不卡住锁。
const DELIVER_TIMEOUT_MS = require('../session-warning').SILENCE_MS;
// 读适配器状态（远端回合是否在跑等）的上限。
const PROBE_TIMEOUT_MS = 3000;
// 回滚时重新拉起来源的起进程上限（不含就绪）。
const ROLLBACK_START_MS = 30000;
// 写权落盘失败时的阶段名（拒写，状态行写原因）。
const FENCE_PERSIST_FAILED = 'fencePersistFailed';
// 交接总时限：冷接缺省 95 秒（Claude 实测值：去终端「60 秒无输出才回滚」、一直在输出时最多等 90 秒），热挂接 10 秒。
// 按家的时限由适配器声明，控制器不写家族名；构造参数 budgets 只用于测试缩短时限。
const HANDOFF_BUDGET_MS = Object.freeze({ cold: 95000, hot: 10000 });
// 适配器没声明时的缺省时限（沿用 Claude 实测值）。
const DEFAULT_TIMEOUTS = Object.freeze({
  ptyReadyTimeoutMs: 90000,        // 冷接去终端：等就绪上限
  structuredReadyTimeoutMs: 30000, // 回结构化 / 原地重连：等就绪上限
  returnIdleTimeoutMs: 30000,      // 热挂接收回：等结构化侧本会话回合收尾上限
});
const FORCE_STOP_MS = 5000;
// 强制出口起终端的上限（不随适配器放宽的部分：起进程本身）。
const FORCE_START_MS = 30000;
const STOP_SETTLE_AFTER_TIMEOUT_MS = 2000;
// 修订 6 K2：回合进行中的接管 / 交回默认登记延后，回合结束后再冷接；这里是轮询回合状态的间隔。
const DEFER_POLL_MS = 500;
// W-B：离开真实终端满 3 分钟、没有回合在跑、没有排队 → 静默交回结构化
// （热挂接：结束 TUI 客户端）。只切视图永远不收终端、不打断回合。
const TERMINAL_KEEP_MS = 3 * 60 * 1000;
const KEEP_RETURN_MAX_FAILURES = 2; // 自动收起终端连续失败几次后不再自己重试
const TERMINAL_KEEP_CHECK_MS = 10 * 1000;
// F04：真实终端里的 CLI 被杀 / 崩溃 / /exit 后 PowerShell 还活着、PTY 不退出。按这个间隔看屏幕是否回到 shell 提示符，
// 连续两次命中且其间没有新输出才算退出（约 3 秒内发现）。
const TERMINAL_EXIT_CHECK_MS = 1500;
const TERMINAL_EXITED_REASON = '真实终端已退出，点此回到卡片';
// C08/C07：终端里按下回车到 CLI hook 报「在跑」之间有空档（hook 脚本起进程要几百毫秒，忙机更久）。
// 这段时间也算终端回合在跑；看到 hook 报在跑后以它为准，一直没报（空回车、/help 之类不起回合）最多等这么久。
const TERMINAL_SUBMIT_GRACE_MS = 5000;
const TERMINAL_SUBMIT_MAX_MS = 30000;
const PRELUDE_TRIES = 3;
const PRELUDE_GAP_MS = 500;
const PRELUDE_POLL_MS = 250;
const PRELUDE_AFTER_READY_MS = 2000;
const ETA_SEC = { cold: 2, hot: 3 };
const EXPECTED_RESTART_MS = 90 * 1000;
const OUTPUT_EMIT_GAP_MS = 2000;
const SETTLE_MS = 3000;
const STEP_NAMES = ['', '冻结输入', '中断当前回合', '停止来源通道', '核对会话记录', '取得写权',
  '启动目标通道', '处理启动提示', '等待就绪', '核对待发消息', '恢复输入'];

// 点「后台」真的中断了正在跑的一轮时，终端打开后状态行写这一句（挂接的 CodeAgent 不中断，不会出现）。
// 终端没打开成、已退回卡片：会话照常能用，状态行只说这一句。
const NOT_OPENED_REASON = '后台这次没打开，卡片照常可用';
const NOT_OPENED_OFFLINE_REASON = '后台这次没打开，可以再点一次「后台」'; // 卡片那边也断着，不说「照常可用」
const NOT_RETURNED_REASON = '这次没能回到卡片，仍在真实终端';
const QUIET_REASONS = new Set([NOT_OPENED_REASON, NOT_OPENED_OFFLINE_REASON, NOT_RETURNED_REASON]);
const needsUser = error => error?.needsUser === true || error?.code === 'CLAUDE_ONBOARDING_REQUIRED';
// 两边都没接上：只有去后台才能继续，直接指路。
const GO_BACKSTAGE_MESSAGE = '这条还没发出：需要到后台继续，请点「后台」打开真实终端';
const TURN_INTERRUPTED_REASON = '这一轮已中断，输入「继续」可接着做';
const INTERRUPTED_NOTICE_MS = 60000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 修订 5 B8：只读工具停在半路不算「结果不明」——判断只在 ./tool-readonly.js 一处（三家共用）。
const { isReadOnlyTool } = require('./tool-readonly');
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message), { code: 'TIMEOUT' })), ms); timer.unref?.(); }),
  ]);
}
// 打进 TUI 超过投递时限后，「Hub 正在打字」最多再保持这么久（底层一直不结束时不至于永远挡住用户按键）。
const TYPING_HOLD_MS = 120000;
const okResult = r => !!r && r.ok !== false && !r.unconfirmed && (r.sendStatus || 'ok') === 'ok';

class ChannelController extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir           HubData 目录（待发箱与诊断日志在这下面）
   * @param {object} o.host               宿主能力，见下方 HOST 合同
   * @param {ChannelLease} [o.lease]      进程内写锁（默认新建）
   * @param {FallbackPolicy} [o.policy]
   * @param {object} [o.registry]
   *
   * HOST 合同：
   *   context(sessionId) -> ctx                       给适配器用的上下文（registry.js 顶部说明）
   *   deliver(sessionId, text, {source, options, replay}) -> Promise<result>
   *                                                    走现有闭环发送（结构化 native / PTY sendToPty）
   *   setChannel(sessionId, {channel, fence, channelPrimary, manual})   写回会话 info 并持久化
   *   isTurnActive(sessionId) -> boolean
   *   interrupt(sessionId) -> Promise
   *   holderOf(sessionId) -> {pid, birth}|null          当前写入方进程
   *   isChannelDead(sessionId) -> boolean
   *   rebindOwner(sessionId)                            把新写入方 PID 重新绑定到 open-owners
   *   channelPids(sessionId) -> {killablePids:{pid,birth}[], sharedHostPid:number|null, attachedPid:number|null}
   *                                                    killablePids 是本会话独占进程（授权根），必须带登记时的出生时间；
   *                                                    裸 PID（没有登记出生时间）一律不授权，停止 / 快照 / 强制结束只碰带身份的根；
   *                                                    sharedHostPid（共享 serve / DSH 宿主）只做归属核对，永不进快照、永不被结束
   *   isProtectedPid(pid) -> boolean                    （可选）全局保护判定（共享宿主等），命中的 PID 一律不结束
   *   protectedPids() -> number[]                       （可选）全局保护名单，原样交给 process-tree 的 protectedPids
   */
  constructor({ lease = new ChannelLease(), dataDir, host, policy = new FallbackPolicy(), registry: reg = registry, now = Date.now, logger = console, budgets = HANDOFF_BUDGET_MS, processTree = null, limits = null } = {}) {
    super();
    if (!host || !dataDir) throw new Error('ChannelController 需要 host、dataDir');
    this.lease = lease; this.host = host; this.policy = policy; this.registry = reg; this.now = now; this.logger = logger;
    this.budgets = { ...HANDOFF_BUDGET_MS, ...(budgets || {}) };
    // 固定时限（停来源、强制出口、放行一句话等）；构造参数 limits 只用于测试缩短。
    this.limits = { stopMs: STOP_TIMEOUT_MS, forceStopMs: FORCE_STOP_MS, forceStartMs: FORCE_START_MS,
      settleAfterTimeoutMs: STOP_SETTLE_AFTER_TIMEOUT_MS, deliverMs: DELIVER_TIMEOUT_MS, probeMs: PROBE_TIMEOUT_MS,
      rollbackStartMs: ROLLBACK_START_MS, typingHoldMs: TYPING_HOLD_MS, terminalSubmitGraceMs: TERMINAL_SUBMIT_GRACE_MS, terminalSubmitMaxMs: TERMINAL_SUBMIT_MAX_MS, ...(limits || {}) };
    // 进程树快照与按快照结束（core/channel/process-tree，B3）；测试可替换。
    const tree = require('./process-tree');
    this.snapshotTree = processTree?.snapshot || tree.snapshot;
    this.killFromSnapshot = processTree?.killFromSnapshot || tree.killFromSnapshot;
    this.terminalKeepMs = TERMINAL_KEEP_MS;
    this.terminalKeepCheckMs = TERMINAL_KEEP_CHECK_MS;
    this.terminalExitCheckMs = TERMINAL_EXIT_CHECK_MS;
    this.outboxDir = path.join(dataDir, 'channel-outbox');
    this.diagFile = path.join(dataDir, 'diagnostics', 'channel-handoff.jsonl');
    this.states = new Map();
    this.locks = new Map();
    this.pendingOps = new Map();
  }

  /** 适配器声明的时限；没声明的沿用缺省（Claude 实测值）。 */
  _timeouts(st) {
    const a = st.adapter || {};
    const pick = key => (Number(a[key]) > 0 ? Number(a[key]) : DEFAULT_TIMEOUTS[key]);
    return { ptyReadyTimeoutMs: pick('ptyReadyTimeoutMs'), structuredReadyTimeoutMs: pick('structuredReadyTimeoutMs'),
      returnIdleTimeoutMs: pick('returnIdleTimeoutMs'),
      hotBudgetMs: Number(a.hotAttachTimeoutMs) > 0 ? Number(a.hotAttachTimeoutMs) : this.budgets.hot };
  }

  // 共享家族（serve / DSH 宿主由多个会话共用）：停「来源」只是释放本会话，不代表来源确认停下。
  _sharedHost(st) { return !!st.adapter?.sharedHost; }
  // 设计 v2.1 R1：serve 是唯一串行点（CodeAgent）。挂接终端不是写权交接，提交永远直发结构化侧。
  _serverSerialized(st) { return !!st.adapter?.serverSerialized; }
  // 挂接期间所有写入都经 TUI（评审 N1）；serverSerialized 的适配器不走这条。
  _terminalWrites(st) { return st.channel === 'pty-attached' && !!st.adapter?.terminalWritesWhenAttached && !this._serverSerialized(st); }
  _leaseChannel(st) { return st.channel === 'pty-attached' && this._serverSerialized(st) ? 'structured' : st.channel; }
  /**
   * 停来源后能否按「来源已确认退出」自动补发。
   *   失败（抛错、超时、按快照结束有失败，调用方记为 {failed:true}）一律不算；
   *   共享家族必须明确回报 sourceConfirmedStopped===true；独占进程停成功即视为已退出，除非明确回报 false。
   */
  _sourceConfirmed(st, stopResult) {
    const r = stopResult && typeof stopResult === 'object' ? stopResult : null;
    if (r && (r.failed === true || (Array.isArray(r.failed) && r.failed.length > 0))) return false;
    if (this._sharedHost(st)) return !!r && r.sourceConfirmedStopped === true;
    return !r || r.sourceConfirmedStopped !== false;
  }

  /**
   * 宿主 PID 合同归一化：killable 去掉共享宿主与保护名单。
   * killablePids 元素可为 PID，或 {pid, birth}（登记时的出生时间，快照按它核对身份，防 PID 复用）；
   * 也接受 births: {pid: birth}。返回 births 映射供快照用。
   */
  _channelPids(st) {
    let p = null;
    try { p = this.host.channelPids?.(st.sessionId) || null; } catch { p = null; }
    const shared = Number(p?.sharedHostPid) > 0 ? Number(p.sharedHostPid) : null;
    const attached = Number(p?.attachedPid) > 0 ? Number(p.attachedPid) : null;
    const raw = Array.isArray(p?.killablePids) ? p.killablePids : [];
    const births = new Map();
    const validBirth = b => Number.isSafeInteger(b) && b > 0;
    const pidOf = item => {
      if (item && typeof item === 'object') {
        const pid = Number(item.pid), birth = Number(item.birth);
        if (Number.isSafeInteger(pid) && pid > 0 && validBirth(birth)) births.set(pid, birth);
        return pid;
      }
      return Number(item);
    };
    const candidates = [...new Set(raw.map(pidOf).filter(n => Number.isInteger(n) && n > 0))].filter(pid => !this._protectedPid(st, pid, shared));
    // 写入方进程的登记身份（open-owners 里记的 pid + 出生时间）同样是登记身份，可补上同一 PID 的出生时间。
    try {
      const holder = this.host.holderOf?.(st.sessionId);
      const hp = Number(holder?.pid), hb = Number(holder?.birth);
      if (candidates.includes(hp) && !births.has(hp) && validBirth(hb)) births.set(hp, hb);
    } catch {}
    // 没有登记出生时间的裸 PID 不授权：PID 可能已被复用，拿它当根会误杀别人的进程树。
    const bare = candidates.filter(pid => !births.has(pid));
    if (bare.length && st.lastBareKillable !== bare.join(',')) { st.lastBareKillable = bare.join(','); this._diag(st, 'killable-without-birth', { pids: bare }); }
    const killable = candidates.filter(pid => births.has(pid));
    return { killable, shared, attached, births };
  }

  /**
   * 给 process-tree 的名单：killablePids 是授权根（只含本会话独占 PID；知道登记出生时间的带上 {pid, birth}），
   * 根的子孙由 process-tree 按树关系授权；protectedPids = 共享宿主 + 宿主声明的全局保护名单（整棵子树都不碰）。
   */
  _treeOptions(st, killable, shared = null, births = new Map()) {
    let extra = [];
    try { extra = this.host.protectedPids?.() || []; } catch { extra = []; }
    const protectedPids = [...new Set([shared, ...(Array.isArray(extra) || extra instanceof Set ? [...extra] : [])]
      .map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
    return { killablePids: killable.filter(pid => births.has(pid)).map(pid => ({ pid, birth: births.get(pid) })), protectedPids };
  }

  _protectedPid(st, pid, shared = null) {
    if (pid === process.pid || (shared && pid === shared)) return true;
    try { return !!this.host.isProtectedPid?.(pid); } catch { return true; }
  }

  /**
   * 强制出口停来源的缺省实现（适配器 forceStop 缺省走这里）：
   *   先给 killablePids（授权根）拍进程树快照（在停根之前；根已退出时按登记出生时间顺父 PID 补找孤儿）
   *   → 适配器 stop*（短时限）→ 按快照逐个核对出生时间后结束（共享宿主 / 保护名单及其子树一律不碰）。
   *   确认停下的条件（共享与独占一致）：所有 stop 都没抛错 / 超时、每个 stop 都确认停下（共享家族要明确回报
   *   sourceConfirmedStopped===true），且快照与按快照结束都没有失败。否则 resultUnknown，待发箱不自动补发。
   */
  async _defaultForceStop(st, ctx, { from = st.channel, timeoutMs = this.limits.forceStopMs } = {}) {
    const { killable, shared: sharedPid, births } = this._channelPids(st);
    const treeOpts = this._treeOptions(st, killable, sharedPid, births);
    let failed = false;
    // 快照在停根之前拍完（有上限）：停下之后根没了，只能靠登记的出生时间补找。
    let snaps = [];
    if (killable.length) {
      try {
        snaps = await withTimeout(Promise.all(killable.map(pid => Promise.resolve(this.snapshotTree(pid, treeOpts))
          .catch(error => { failed = true; this._diag(st, 'force-snapshot-failed', { pid, error: error.message }); return null; }))),
        timeoutMs, '进程树快照超时');
      } catch (error) { failed = true; snaps = []; this._diag(st, 'force-snapshot-failed', { error: error.message }); }
    }
    const stops = [];
    if (from === 'pty-attached') stops.push(() => st.adapter.stopPty(ctx, { attach: true }), () => st.adapter.stopStructured(ctx));
    else if (from === 'structured') stops.push(() => st.adapter.stopStructured(ctx));
    else stops.push(() => st.adapter.stopPty(ctx));
    let allConfirmed = true;
    for (const stop of stops) {
      try {
        const r = await withTimeout(stop(), timeoutMs, '停止超时');
        if (!this._sourceConfirmed(st, r)) allConfirmed = false;
      } catch (error) { failed = true; allConfirmed = false; this._diag(st, 'force-stop-failed', { error: error.message }); }
    }
    const killed = [];
    try {
      for (const [i, snap] of snaps.entries()) {
        const rows = (snap || []).filter(row => !this._protectedPid(st, Number(row?.pid), sharedPid));
        if (!rows.length) continue;
        const r = await withTimeout(Promise.resolve(this.killFromSnapshot(rows, { ...treeOpts, rootPid: killable[i] })), timeoutMs, '按快照结束超时');
        if (r?.failed?.length) { failed = true; this._diag(st, 'force-kill-failed', { failed: r.failed }); }
        if (Array.isArray(r?.killed)) killed.push(...r.killed);
      }
    } catch (error) { failed = true; this._diag(st, 'force-kill-failed', { error: error.message }); }
    const confirmed = allConfirmed && !failed;
    return { sourceConfirmedStopped: confirmed, resultUnknown: !confirmed, killed, failed };
  }

  /**
   * 重启 / 重连标记的唯一安全用法：begin 与 end 成对，fn 抛错也在 finally 释放。
   * busy 时不执行 fn，返回 {ok:false, busy:true}。结束后「预期退出」只对重启前的旧进程有效，新进程退出照常算故障。
   */
  async withRestart(sessionId, reason, fn) {
    const begun = this.beginRestart(sessionId, reason);
    if (!begun.ok) return begun;
    try { return await fn(); }
    finally { this.endRestart(sessionId, begun.token); }
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────────

  /**
   *
   * @param {string} sessionId
   * @param {{kind:string, channel:'structured'|'pty', channelPrimary?:string, key:string, fence?:number, manual?:boolean}} o
   *   fence：会话记录里持久化的上一个 fence（新授权一定更大）；manual：用户上次主动接管到终端
   */
  register(sessionId, { kind, channel, channelPrimary = channel, key, fence = 0, manual = false, epoch = 0, handoff = null } = {}) {
    if (!registry.supportsStructured(kind)) return null;
    if (this.states.has(sessionId)) {
      // 上次登记没拿到写权（留下的是拒写态）：允许重新登记。
      if (!this.states.get(sessionId).registerFailed) return this.getState(sessionId);
      this.states.delete(sessionId);
    }
    const adapter = this.registry.adapterFor(kind);
    // 待发箱读不出来（文件被占用）时抛给调用方，不当成损坏清空；此时还没登记，也没拿写权。
    const outbox = new Outbox({ directory: this.outboxDir, sessionId });
    const st = { sessionId, kind, adapter, key: key || 'hub:' + sessionId, channel, channelPrimary,
      fence: 0, phase: 'active', step: 0, stepTotal: 0, etaSec: 0, reason: null, stepDetail: null, unknownTool: null,
      manual: channel === 'pty' && !!manual, lastOutputAt: null, lastOutputEmit: 0, expectedRestart: null, epoch: Number(epoch) || 0,
      outbox };
    this.states.set(sessionId, st);
    this._diag(st, 'register', { channel, epoch: st.epoch, handoff: !!handoff, caller: callerHint() });
    this.lease.seed(st.key, fence);
    try {
      st.fence = this.lease.acquire(st.key, this._leaseChannel(st), this.host.holderOf?.(sessionId) || {}).fence;
    } catch (error) {
      // 拿不到写权：留在受控表里但是拒写态（fence=0 不能被输入闸门放行），可以重新登记。
      st.phase = 'failed'; st.registerFailed = true;
      st.reason = '会话正由另一个写入方使用，这次没有接管写入';
      this._diag(st, 'lease-denied', { code: error.code, error: error.message });
      this._emit(st);
      throw error;
    }
    // 写权落盘失败：释放刚拿到的写锁、撤销登记，由调用方按原有路径处理（不留下一个能写却没落盘的写入方）。
    try { this.host.setChannel?.(sessionId, { channel: st.channel, fence: st.fence, manual: st.manual, channelPrimary }); }
    catch (error) {
      this.lease.release(st.key, st.fence);
      this.states.delete(sessionId);
      st.closed = true;
      this._diag(st, 'register-persist-failed', { error: error.message });
      throw Object.assign(new Error('写权没能落盘：' + error.message), { code: 'FENCE_PERSIST', cause: error });
    }
    if (st.outbox.loadError) this._diag(st, 'outbox-corrupt', { error: st.outbox.loadError });
    // 上次没核对完的发出记录（Hub 崩溃、重启）：先按会话记录静默核对，对上的直接确认（不弹提示）；
    // 核对不出的才交给人判断——来源进程状态不明，不自动重发。
    const recover = st.outbox.pendingCount() > 0;
    // 状态行说明；交接中收下的输入仍在待发箱里，按序放行；未确认的结果不明保留为阻塞。
    if (handoff && ['handing-off', 'attached'].includes(handoff.phase)) {
      // 已经自己恢复好了，用户不用做什么：只记诊断，不在状态行提示（2026-12-29）。
      if (handoff.unknownTool) st.unknownTool = { ...handoff.unknownTool };
      this._diag(st, 'handoff-recovered', { from: handoff.from, to: handoff.to, epoch: handoff.epoch });
      this.host.persistHandoff?.(sessionId, null);
    }
    if (recover || handoff) queueMicrotask(() => this._serial(sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {}));
    this._emit(st);
    return this.getState(sessionId);
  }

  /** 会话关闭：释放写权。待发箱文件保留（下次打开同一会话仍可处理）。 */
  unregister(sessionId) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    this.states.delete(sessionId);
    this._diag(st, 'unregister', { phase: st.phase, step: st.step, channel: st.channel, pending: st.outbox.pendingCount(), caller: callerHint() });
    st.epoch += 1; st.closed = true; // 评审 N3：在途交接醒来后看到会话已关闭，就此停手，不再重新拉起
    this._clearDeferred(st, 'closed');
    this._stopAttachedRelease(st);
    this._stopTerminalKeep(st);
    this._stopExitWatch(st);
    this._clearReturnUnsettled(st, 'gone');
    this.lease.release(st.key, st.fence);
    for (const e of st.outbox.list().filter(x => x.state === 'pending')) this._settled(st, e, 'dropped', { ok: false, error: 'session-closed' });
    for (const id of [...(st.waiters?.keys() || [])]) this._settleWaiter(st, id, { ok: false, notSent: true, error: 'session-closed', message: '会话已关闭，未发送' });
    this.policy.forget(sessionId);
    return true;
  }

  bindHolder(sessionId, holder) {
    const st = this.states.get(sessionId);
    return st ? this.lease.bindHolder(st.key, st.fence, holder || {}) : false;
  }

  /**
   * 原生 id 换绑（/clear、conversation_reset、首次绑定）：同步写锁键。写锁按新旧两键的最大 fence 换代
   * （不让新键上更早的写入方凭旧 fence 复活），写权存好才允许发送；落盘失败进拒写态。
   */
  onIdChange(sessionId, newKey) {
    const st = this.states.get(sessionId);
    if (!st || !newKey || newKey === st.key) return false;
    let fence = false;
    try { fence = this.lease.rekey(st.key, newKey, st.fence); } catch (error) { this._diag(st, 'rekey-failed', { error: error.message }); }
    if (!fence) return false;
    this._diag(st, 'rekey', { from: st.key, to: newKey, fence });
    st.key = newKey;
    if (Number.isSafeInteger(fence) && fence !== st.fence) {
      st.fence = fence;
      if (st.phase === 'active' && st.channel === 'structured' && !st.forcing) {
        const current = () => this.states.get(sessionId) === st && !st.closed && st.key === newKey && st.fence === fence;
        const queued = this.host.enqueueBinding?.(sessionId, fence, sameOwner => {
          if (!current()) return; // 已关闭、重开或再次换绑，不能代新会话落盘
          if (!sameOwner || !this.lease.check(newKey, this._leaseChannel(st), fence)) throw new Error('会话已变更');
          this._persistFence(st);
        });
        if (queued) {
          const saving = queued.catch(error => {
            if (current() && st.phase !== FENCE_PERSIST_FAILED) this._recordPersistFailure(st, error, '写权');
          }).finally(() => { if (st.binding === saving) st.binding = null; });
          st.binding = saving;
          this._fenceAfter(sessionId, saving);
          return true;
        }
      }
      try { this._persistFence(st); } catch { return false; }
    }
    return true;
  }

  has(sessionId) { return this.states.has(sessionId); }

  /** 正在交接 / 重连（事件来自交接自己停掉的进程时不当成故障）。 */
  isBusy(sessionId) { const st = this.states.get(sessionId); return !!st && (this.pendingOps.has(sessionId) || st.phase === 'handing-off' || !!st.restarting || !!st.forcing); }

  /**
   * 非用户发起的重启（账号切换、额度用完改道、token-plan 兜底、原地 reconnect）先登记：
   * 期间的进程退出 / 断开不算意外，兜底策略不计数。
   */
  expectedRestart(sessionId, reason = 'restart', ms = EXPECTED_RESTART_MS) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    st.expectedRestart = { reason, until: this.now() + ms };
    this._diag(st, 'expected-restart', { reason });
    return true;
  }

  /**
   * 修订 5 B9：原地重启（换号、额度改道、token-plan 兜底、reconnect、relaunch）的唯一入口。
   *
   * @returns {{ok:boolean, busy?:boolean, message?:string}}
   */
  beginRestart(sessionId, reason = 'restart') {
    const st = this.states.get(sessionId);
    if (!st) return { ok: true };
    if (this.isBusy(sessionId) || st.forcing) {
      this._diag(st, 'restart-refused', { reason });
      return { ok: false, busy: true, error: 'channel-busy', message: '正在切换通道，稍后再重启' };
    }
    this.expectedRestart(sessionId, reason);
    // 预期退出标记绑定到重启前的旧进程：结束重启后只认它的退出，新进程退出照常算故障。
    const token = Symbol('restart');
    let oldPid = null;
    try { oldPid = Number(this.host.currentPid?.(sessionId)) || null; } catch { oldPid = null; }
    st.expectedRestart.token = token; st.expectedRestart.oldPid = oldPid;
    st.restarting = { reason, at: this.now(), token };
    return { ok: true, token };
  }

  /** 是否正在原地重启（换号、额度改道等）：自动换号 / 自动续跑据此避免重复触发。 */
  isRestarting(sessionId) { return !!this.states.get(sessionId)?.restarting; }

  endRestart(sessionId, token = null) {
    const st = this.states.get(sessionId);
    if (!st?.restarting) return false;
    if (token && st.restarting.token !== token) return false; // 不是本次 begin 的标记，不替别人释放
    st.restarting = null;
    // 释放预期退出标记：知道旧进程号的只保留「旧进程迟到的退出」；不知道的直接清掉。
    const exp = st.expectedRestart;
    if (exp && (!token || exp.token === token)) st.expectedRestart = exp.oldPid ? { ...exp, onlyPid: exp.oldPid, token: null } : null;
    this._diag(st, 'restart-done', {});
    return true;
  }

  /** 真实输出（结构化事件或 PTY 字节）到达：更新 lastOutputAt，限频推送。 */
  noteOutput(sessionId, at = this.now()) {
    const st = this.states.get(sessionId);
    if (!st) return;
    st.lastOutputAt = at;
    if (at - st.lastOutputEmit >= OUTPUT_EMIT_GAP_MS) { st.lastOutputEmit = at; this._emit(st); }
  }

  /** m22：状态变了（工具开始/结束）立即推一次 channel-state，不受输出限频影响。 */
  refresh(sessionId) { const st = this.states.get(sessionId); if (st) this._emit(st); }

  getState(sessionId) {
    const st = this.states.get(sessionId);
    if (!st) return null;
    const uncertain = st.outbox.unsure().map(e => ({ id: e.id, text: String(e.text).slice(0, 120), source: e.source, ...(e.unsureWhy ? { why: e.unsureWhy } : {}) }));
    return { sessionId, channel: st.channel, phase: st.phase, handoffTo: st.phase === 'handing-off' ? st.handoffTo || null : null, step: st.step, stepTotal: st.stepTotal,
      etaSec: st.etaSec, reason: st.reason, stepDetail: st.stepDetail, fence: st.fence, unknownTool: st.unknownTool,
      // 只把这一次原地重连的起点交给界面。手动接管、超时换代、完成后都不沿用。
      ...(st.phase === 'handing-off' && st.reconnectProgress && st.reconnectProgress.epoch === st.epoch
        ? { reconnectStartedAt: st.reconnectProgress.at } : {}),
      // 合同：outboxPending 只计真正等投递的条目（pending）；已发出在途待核对的单列 outboxInFlight，
      // 不进「待发 / 排队 N 条」（空闲发首句时在途 0.5 秒也不该显示排队）。「可能没送到」见 uncertainSends。
      blocked: !!st.unknownTool, outboxPending: st.outbox.waitingCount(), outboxInFlight: st.outbox.inFlightCount(),
      // 组队等投递方自己扣着、没交给待发箱的条数（只记一本账），界面并进「待发 N 条」显示。
      heldElsewhere: Object.values(st.heldElsewhere || {}).reduce((a, n) => a + n, 0),
      // 「这句话可能没送到」：uncertainSends 是 UI 合同名（m8），undelivered 为同一份数据的旧名。
      // 合同：undelivered 为条数（「可能没送到」的条目数），明细看 uncertainSends。
      uncertainSends: uncertain, undelivered: uncertain.length,
      // 合同：需要在终端里做的命令（结构化不支持），用户接管终端或下一条正常提交后清空。
      needsTerminal: st.needsTerminal || null,
      auto: !!st.auto,
      deferredTo: st.deferred?.to || null,
      // 'turn'：等本轮结束；'terminal-approval'：终端里有待确认的审批，确认且回合结束后自动交回。
      deferReason: st.deferred?.why || null,
      // W-B：卡片里发、等终端这一轮结束后发送的条数（气泡标「排队中」）。
      cardQueued: this._cardQueued(st).length,
      // 挂接中终端里有没有待确认的审批（适配器 terminalApprovalPending），延后轮询中变化会推送。
      approvalPending: st.channel === 'pty-attached' && this._approvalPending(st),
      // W-B：Claude 真实终端里在等你确认（权限 / 选择）——卡片排队提示「终端在等你确认」。
      terminalNeedsInput: this._terminalNeedsInput(st),
      // F04：真实终端里的 CLI 已退出（屏幕回到 shell 提示符），没能自动回到卡片——状态行提示「点此回到卡片」。
      terminalExited: !!st.terminalExited && st.channel === 'pty',
      // 合同：交接完成时带过去的模型与思考档；toolRunning 为宿主报告的「工具正在跑」。
      carried: st.carried || null,
      toolRunning: (() => { try { return !!this.host.isToolRunning?.(sessionId); } catch { return false; } })(),
      // m22：正在跑的工具 {name, startedAt}（结构化事件判断），状态行写「正在执行 Bash」。
      activeTool: (() => { try { return this.host.activeTool?.(sessionId) || null; } catch { return null; } })(),
      // 修订 6 K5：回合进行中热接失败，等用户选「本轮结束后冷接 / 立即冷接」。
      hotAttachFailed: st.hotAttachFailed || null,
      // 状态行那句话背后的原始原因，只给悬停说明；换了别的原因就不再带。
      reasonDetail: QUIET_REASONS.has(st.reason) ? st.reasonDetail || null : null,
      // 评审 N5：收回终端后结构化侧那一轮还没收尾（待发箱暂挡）。
      returnUnsettled: !!st.returnUnsettled,
      // 写权没能落盘：拒写，状态行 reason 写原因。
      fencePersistFailed: st.phase === FENCE_PERSIST_FAILED,
      // 设计 v2.1 R1：serve 是唯一串行点（挂接不切写权）；attaching 为正在挂终端（输入照常）。
      serverSerialized: this._serverSerialized(st), attaching: !!st.attaching,
      lastOutputAt: st.lastOutputAt, channelPrimary: st.channelPrimary, manual: st.manual, epoch: st.epoch };
  }

  // ── 输入 ───────────────────────────────────────────────────────────────────

  /**
   * 所有发往会话的输入都经这里：fence 校验、待发箱、交接 / 挂接 / 结果不明期间排队。
   * @param {string} sessionId
   * @param {string} text
   * @param {'user'|'group'|'auto'} source
   * @param {object} [options]  原样交给投递
   * @param {(text, options)=>Promise} [deliver]  覆盖默认投递（sendToPty 用它回到原有闭环）
   */
  async submit(sessionId, text, source = 'user', options = {}, deliver = null) {
    const send = deliver || ((t, o) => this.host.deliver(sessionId, t, { source, options: o }));
    const st = this.states.get(sessionId);
    if (!st) return send(text, options);
    if (st.binding) {
      const fence = st.fence;
      await st.binding;
      if (this.states.get(sessionId) !== st || st.closed || st.fence !== fence) {
        return { ok: false, notSent: true, error: 'session-changed', message: '会话已变更，这句话没有发出' };
      }
    }
    if (source === 'user' && st.reason === TURN_INTERRUPTED_REASON) { st.reason = null; this._emit(st); }
    // W-A + W-B 闭环：破坏性 / 换线程斜杠命令（/logout /exit /resume 等）在控制器提交边界统一拦下——
    // 卡片、真实终端视图、代输入（openTerminalAndType）、组队投递都经这里。判定用 W-A 的 blockedForSession（宿主可选加载，W-A 未合入时不拦）。
    const blocked = this._slashBlocked(st, text);
    if (blocked) return { ok: false, notSent: true, blocked: true, error: 'slash-blocked', message: blocked };
    // 结构化 / 热挂接但仍经结构化发的，报「需要在终端里做」；真实终端（冷接）开着、或挂接期间写入经 TUI 时，卡片里发的直接送进终端。
    if (this._unsupportedInStructured(st, text, source, options)) {
      const attachedViaStructured = st.channel === 'pty-attached' && options?.viewOrigin !== 'terminal' && !this._terminalWrites(st);
      if (st.channel === 'structured' || attachedViaStructured) return this._needsTerminalResult(st, text);
      if ((st.channel === 'pty' || st.channel === 'pty-attached') && options?.viewOrigin === 'card') options = { ...(options || {}), viewOrigin: 'terminal' };
    }
    // 评审 N1：挂接期间写入只经 TUI——卡片 / 群聊 / 终端视图来的话一律先进待发箱，终端空闲且输入框为空时由适配器 typeIntoTerminal 打进去。
    // 结构化提交（host.deliver）在挂接期间一次都不调用；serve 上始终只有 TUI 一个提交者。
    // F04：要往真实终端写之前先查一次进程凭据（CLI 刚被杀、轮询还没轮到时），已退出就按下面的规则扣下或先回卡片，不写进空 shell。
    if (st.channel === 'pty' && st.phase === 'active' && options?.viewOrigin !== 'terminal' && typeof this.host.probeTerminalCli === 'function') {
      const fresh = !!st.terminalExited || this._terminalCliExited(st);
      try { await withTimeout(Promise.resolve(this._checkTerminalExit(st, { fresh }) || st.exitProbe), this.limits.probeMs, '终端进程核对超时'); } catch {}
    }
    if (this._terminalWrites(st) && st.phase === 'active') return this._submitViaTerminal(st, text, source, options);
    // W-B「在哪发走哪」。真实终端开着（冷接，终端是写入方）时，
    // 卡片视图里亲手发的话：终端没有回合在跑 → 先自动交回结构化（约 1 秒）再发；终端回合在跑 → 排队，
    // 登记「本轮结束后交回」，交回后由 _flush 发出。终端视图里发的（viewOrigin=terminal）照旧送进终端。
    if (source === 'user' && options?.viewOrigin === 'card' && st.phase === 'active' && this._cardHandback(st)) {
      if (this._terminalTurnActive(st)) {
        const queued = this._queue(st, text, source, options, 'terminal-turn');
        (st.cardDeferTried ||= new Set()).add(queued.outboxId);
        this._defer(st, 'structured', null, { why: 'card-queued' });
        return queued;
      }
      // 这一句先进待发箱再交回——交回期间又进来的卡片话排在它后面；交回成功由结构化按先后顺序发出，
      // 交回没成（极少）则连同之前排队的卡片话一并改送进终端，同样按先后顺序，不丢、不扣留。
      const queued = this._queue(st, text, source, options, 'card-handback');
      (st.cardDeferTried ||= new Set()).add(queued.outboxId);
      (st.cardHandbackIds ||= new Set()).add(queued.outboxId);
      const done = new Promise(resolve => { st.waiters ||= new Map(); st.waiters.set(queued.outboxId, resolve); });
      const back = await this.takeover(sessionId, 'structured', { reason: null, when: 'now' });
      if (!back?.ok) {
        this._diag(st, 'card-handback-failed', { error: back?.error || null });
        this._releaseCardQueue(st, back);
      }
      await this._serial(sessionId, () => null).catch(() => {});
      const left = st.outbox.get(queued.outboxId);
      if (left && left.state === 'pending' && st.waiters?.has(queued.outboxId)) {
        // 还没发出（例如交接失败停在 failed）：如实回「排队中」，气泡带撤回 / 打断并立即发送；放行后照常结算。
        st.waiters?.delete(queued.outboxId);
        return { ...queued, holdReason: 'terminal-turn', message: '排队中 · 稍后发送' };
      }
      return done.finally(() => st.cardHandbackIds?.delete(queued.outboxId));
    }
    // W-B：热挂接且仍经结构化发时卡片发的话直接走结构化（不再先交回）；终端那边回合在跑时由 _holdReason 排到本轮结束。
    const hold = this._holdReason(st, source, options);
    const reject = hold ? null : this._rejectReason(st);
    if (reject) return { ok: false, notSent: true, ...reject };
    if (hold) {
      const queued = this._queue(st, text, source, options, hold);
      if (hold === 'attached-turn') this._watchAttachedRelease(st);
      // 修订 2 第 10 条：群聊 / 组队投递排队时「暂停投递超时计时」——等这条真正放行发出后再返回，
      // 调用方的回答计时从真实送达开始。界面输入立即返回 queued，由输入框提示。
      if (source === 'group' && options?.channelWait !== false) return this._waitRelease(st, queued);
      return queued;
    }
    if (st.needsTerminal) { st.needsTerminal = null; this._emit(st); }
    // 提交在途（等游标、已进 send、回合开始事件还没到）都算忙：这时点「后台」按 K2 延后，等它落定再交接，不能把这一句打掉。
    // 在途要在等游标之前登记；条目在醒来复核之后才建并同步标为已发（认领），等待期间不会被别的冲刷当成待发再发一次。
    const epoch = st.epoch, fence = st.fence;
    st.inflightSends = (st.inflightSends || 0) + 1;
    let entry = null, result;
    try {
      const cursor = await this._cursor(st);
      if (!this._sendStillValid(st, { epoch, fence, forcing: true })) {
        if (this.states.get(st.sessionId) !== st) return { ok: false, notSent: true, error: 'session-closed', message: '会话已关闭，未发送' };
        const holdNow = this._holdReason(st, source, options);
        const rejectNow = holdNow ? null : this._rejectReason(st);
        if (rejectNow && st.phase !== 'handing-off' && !st.forcing) return { ok: false, notSent: true, ...rejectNow };
        const queued = this._queue(st, text, source, options, holdNow || 'handing-off');
        this._diag(st, 'send-window-changed', { id: queued.outboxId });
        if (!holdNow && !rejectNow) this._serial(st.sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
        if (source === 'group' && options?.channelWait !== false) return this._waitRelease(st, queued);
        return queued;
      }
      // 建条目与「已发出」一次落盘，成功后才投递：落盘失败就不发（没留下任何条目，不会恢复后再发一次）。
      try { entry = st.outbox.add(text, source, { clientSubmissionId: options?.clientSubmissionId, payload: options, sent: { cursor } }); }
      catch (error) {
        this._diag(st, 'outbox-write-failed', { error: error.message });
        return { ok: false, notSent: true, error: 'outbox-write-failed', message: '待发箱写不进磁盘，这句没有发出，请稍后再发' };
      }
      try { result = await send(text, options); }
      catch (error) { result = { ok: false, error: error.code || 'send-threw', message: error.message, notSent: !!error.notSent }; }
    } finally { st.inflightSends = Math.max(0, (st.inflightSends || 1) - 1); }
    return this._afterSend(st, entry, result);
  }

  /**
   *
   * forcing=true 时正在强制打开也算失效（提交用；冲刷由强制出口自己发起，靠代号判断）。
   */
  _sendStillValid(st, { epoch, fence, forcing = false }) {
    if (this.states.get(st.sessionId) !== st || st.closed) return false;
    if (st.epoch !== epoch || st.fence !== fence || st.phase !== 'active') return false;
    if (forcing && st.forcing) return false;
    return this.lease.check(st.key, this._leaseChannel(st), st.fence);
  }

  /**
   * 评审 N7：受管会话发送前的原生恢复（断线重连 + 核对历史）也进串行锁，和交接 / 兜底重连不并发。
   * 交接或兜底进行中、写入方不是结构化、或排队期间换了代（epoch）时不做恢复，抛 channel-busy，
   * 调用方据此 queueForRecovery 进待发箱——断线后的恢复只由控制器做。不受管的会话照旧直接 prepare。
   */
  async prepareStructuredSend(sessionId, prepare) {
    const st = this.states.get(sessionId);
    if (!st) return prepare();
    const busy = () => Object.assign(new Error('正在切换通道，消息会在恢复后发出'), { code: 'channel-busy' });
    // W-B：热挂接且仍经结构化发（terminalWritesWhenAttached=false）时结构化仍是活的写入方，卡片发话照常准备、直接发；
    // 写入经 TUI 的挂接期间不做结构化发送准备（评审 N1）。
    const live = () => st.channel === 'structured' || (st.channel === 'pty-attached' && !this._terminalWrites(st));
    if (this.isBusy(sessionId) || st.forcing || !live()) throw busy();
    const epoch = st.epoch;
    return this._serial(sessionId, async () => {
      if (st.forcing || !live() || st.epoch !== epoch || st.phase === 'handing-off') throw busy();
      // 恢复期间算忙（pendingOps）：reconnect 让旧进程退出时兜底不会当成故障；不另登记预期重启，免得掩盖随后的真实崩溃
      return prepare();
    });
  }

  /**
   * 写入方已断开、发送前的准备就失败了：不报错，收进待发箱并交给兜底策略。
   * 供 session:send-prompt 的原生准备步骤（prepareForNewPrompt）失败时调用。
   */
  /**
   * 评审 N1：挂接期间（terminalWritesWhenAttached）的唯一发送路径：排队 → 终端空闲且输入框为空 → 适配器 typeIntoTerminal。
   * 终端空闲时当场放行并返回放行结果；终端忙（回合在跑 / 回车后还没转忙 / 输入框有草稿或菜单）时返回「排队中」，
   * 群聊来源（channelWait）等真正放行后才返回。
   */
  async _submitViaTerminal(st, text, source, options) {
    if (st.needsTerminal) { st.needsTerminal = null; }
    const busy = this._attachedTerminalBusy(st);
    const queued = this._queue(st, text, source, options, busy ? 'attached-turn' : 'attached-terminal');
    const waitGroup = source === 'group' && options?.channelWait !== false;
    const done = new Promise(resolve => {
      st.waiters ||= new Map();
      st.waiters.set(queued.outboxId, r => resolve(waitGroup ? { ...r, queued: true, outboxId: queued.outboxId, holdReason: queued.holdReason } : r));
    });
    this._watchAttachedRelease(st);
    let flushError = null;
    if (!busy) await this._serial(st.sessionId, () => this._flush(st, { sourceExited: false })).catch(error => { flushError = error; });
    const left = st.outbox.get(queued.outboxId);
    if (left && left.state === 'pending' && !waitGroup) {
      st.waiters?.delete(queued.outboxId);
      return { ...queued, holdReason: 'attached-turn', message: '排队中 · 终端空闲后发送' };
    }
    // 冲刷中途抛错、这一句已离开待发（已发待核对或被撤下）却没人结算：如实回「结果不明」，不让调用方永远等。
    if (flushError && st.waiters?.has(queued.outboxId) && !(left && left.state === 'pending')) {
      this._diag(st, 'flush-threw', { id: queued.outboxId, error: flushError.message });
      this._settleWaiter(st, queued.outboxId, { ok: false, unconfirmed: !!left, outboxId: queued.outboxId, error: 'flush-threw',
        message: left ? '已送出，但没能确认是否送达，可在「可能没送到」里核对' : '没有发出：' + flushError.message });
    }
    return done;
  }

  // 挂接且写入经 TUI 时，终端能不能现在接一句话：结构化侧本会话没有回合（含回车后还没转忙的窗口）、
  // 没有正在打字的放行、TUI 输入框为空且没有菜单 / 审批遮挡（适配器 terminalInputReady，没实现按「不能」）。
  _attachedTerminalBusy(st) {
    if (st.typing || st.inflightSends > 0) return true;
    if (this._attachedTurnActive(st)) return true;
    try { return !st.adapter.terminalInputReady?.(this._ctx(st)); } catch { return true; }
  }

  // 挂接时的忙判定（两种写入模式统一入口）。
  _attachedBusy(st) { return this._terminalWrites(st) ? this._attachedTerminalBusy(st) : this._attachedTurnActive(st); }

  /** W-B 热挂接：一边回合在跑时，另一边（卡片）发的话排到这一轮结束再发。 */
  queueWhileAttachedTurn(sessionId, text, source = 'user', options = {}) {
    const st = this.states.get(sessionId);
    if (!st) return null;
    const r = this._queue(st, text, source, options, 'attached-turn');
    this._watchAttachedRelease(st);
    return r;
  }

  attachedTurnActive(sessionId) {
    const st = this.states.get(sessionId);
    return !!st && st.channel === 'pty-attached' && this._attachedTurnActive(st);
  }

  queueForRecovery(sessionId, text, source = 'user', options = {}, reason = '结构化进程已断开') {
    const st = this.states.get(sessionId);
    if (!st) return null;
    const r = this._queue(st, text, source, options, 'structured-dead');
    if (st.channel === 'structured' && !this.isBusy(sessionId)) {
      queueMicrotask(() => this.onStructuredExit(sessionId, { reason }).catch(() => {}));
    }
    return { ...r, message: '结构化通道断开，正在恢复，消息会在恢复后发出' };
  }

  // 待发箱只在「交接进行中」和「结果不明阻塞」时使用；PTY 是写入方时卡片 / 群聊直接送进 PTY。
  // 例外是热挂接：远端有回合在跑（或写入经 TUI 而终端不空闲）时进待发箱，等本轮结束后发出。
  _holdReason(st, source, options = null) {
    if (st.phase === 'handing-off') return 'handing-off';
    if (st.unknownTool && source !== 'user') return 'unknown-tool';
    // 收回终端时结构化侧那一轮在时限内没收尾：结果不明，等它收尾（或用户点「打断并立即发送」）再放行。
    if (st.returnUnsettled) return 'return-unsettled';
    // F04：真实终端里的 CLI 已退出——不往没有 CLI 的空 shell 里写（终端视图里亲手敲的照旧送进 shell）；回到卡片后发出。
    if (st.channel === 'pty' && options?.viewOrigin !== 'terminal' && this._terminalUnusable(st)) return 'terminal-exited';
    // W-B：卡片里发、正在等终端这一轮结束的话，终端还是写入方时不放行（交回结构化后才发）。
    if (options?.viewOrigin === 'card' && source === 'user' && this._cardHandback(st)) return 'terminal-turn';
    // W-B：热挂接时结构化与终端同时活着，两边谁的回合在跑，另一边发来的话就排到这一轮结束。
    // 写入经 TUI（评审 N1）时还要等 TUI 输入框为空、没有遮挡。serverSerialized：serve 自己排队，Hub 不扣。
    if (st.channel === 'pty-attached') return !this._serverSerialized(st) && this._attachedBusy(st) ? 'attached-turn' : null;
    return null;
  }

  // 自动兜底开的终端（结构化坏了才转过去），卡片发的话直接送进终端。
  // 自动兜底开的终端里 CLI 已经退出（F04）：卡片发话等于要回卡片，同样先交回结构化再发，不送进空 shell。
  _cardHandback(st) {
    return st.channel === 'pty' && st.channelPrimary === 'structured' && (!st.auto || this._terminalGone(st));
  }

  // 终端里没有可用的 CLI：进程凭据说已退出，或退出后提示过、还没确认 CLI 重新起来并就绪（窄审 r2 N1）。
  // 「退出后提示过」这一条在两种情况下作废：进程凭据看到 CLI 已重新起来（cliBack，等就绪中），
  // 或退出之后又有新的 hook 回合（用户在 shell 里重新拉起并发了话）——这时 CLI 活着，卡片发话不能再当「回卡片」把它收掉（窄审 r2 Codex）。
  _terminalGone(st) {
    if (st.channel !== 'pty') return false;
    if (this._terminalCliExited(st)) return true;
    if (!st.terminalExited || st.cliBack) return false;
    if (this._turnSeq(st) > (st.exitSeq ?? Infinity)) {
      st.cliBack = { seq: this._turnSeq(st) };
      queueMicrotask(() => this._checkTerminalExit(st, { fresh: true }));
      return false;
    }
    return true;
  }

  // 终端里暂时不能写：CLI 已退出，或重新拉起后还没确认就绪。扣话用它；「卡片发话 = 回卡片」只看 _terminalGone（CLI 真的不在）。
  _terminalUnusable(st) {
    return st.channel === 'pty' && (!!st.terminalExited || this._terminalCliExited(st));
  }

  _turnSeq(st) {
    try { return typeof this.host.turnStartSeq === 'function' ? Number(this.host.turnStartSeq(st.sessionId)) || 0 : 0; } catch { return 0; }
  }

  _terminalCliExited(st) {
    if (st.channel !== 'pty' || st.channelPrimary !== 'structured' || st.phase !== 'active' || st.forcing || st.restarting) return false;
    try { return !!this.host.terminalCliExited?.(st.sessionId); } catch { return false; }
  }

  _syncExitWatch(st) {
    const want = this.states.get(st.sessionId) === st && st.channel === 'pty' && st.channelPrimary === 'structured'
      && typeof this.host.probeTerminalCli === 'function';
    if (!want) { this._stopExitWatch(st); return; }
    if (st.exitWatchTimer) return;
    st.exitWatchTimer = setInterval(() => this._checkTerminalExit(st), this.terminalExitCheckMs);
    st.exitWatchTimer.unref?.();
  }

  _stopExitWatch(st) {
    if (st.exitWatchTimer) { clearInterval(st.exitWatchTimer); st.exitWatchTimer = null; }
    if (st.terminalExited) { st.terminalExited = false; if (st.reason === TERMINAL_EXITED_REASON) st.reason = null; }
    st.cliBack = null;
  }

  // 一次只查一个（列进程可能要一两秒）；只认进程凭据（宿主 probeTerminalCli），屏幕上的 shell 提示符不触发交回。
  // fresh：要据此动手前现查一次（不限频）；正在查时排在它后面再查。
  _checkTerminalExit(st, { fresh = false } = {}) {
    if (this.states.get(st.sessionId) !== st || st.channel !== 'pty') return this._stopExitWatch(st);
    if (st.phase !== 'active' || st.forcing || st.restarting) return;
    if (st.exitProbe) return fresh ? st.exitProbe.then(() => this._checkTerminalExit(st, { fresh })) : undefined;
    if (!fresh && this.isBusy(st.sessionId)) return;
    st.exitProbe = Promise.resolve().then(() => this.host.probeTerminalCli(st.sessionId, { match: st.adapter.cliProcessPattern || null, fresh }))
      .then(r => this._afterExitProbe(st, r || {}))
      .catch(error => this._diag(st, 'terminal-exit-probe-failed', { error: error.message }))
      .finally(() => { st.exitProbe = null; });
    return st.exitProbe;
  }

  _afterExitProbe(st, r) {
    if (this.states.get(st.sessionId) !== st || st.channel !== 'pty' || st.phase !== 'active') return;
    if (r.exited) {
      if (!st.terminalExited) this.onTerminalExit(st.sessionId, { pid: r.pid || null }).catch(error => this._diag(st, 'terminal-exit-failed', { error: error.message }));
      return;
    }
    // 用户在 shell 里重新拉起了 CLI（进程名 / 命令行认得出是 CLI 本身）：等它就绪再撤提示、放行扣着的话（Claude 窄审 P2-3、r2 N1）。
    if (st.terminalExited && !r.unknown) { st.cliBack ||= { pid: r.pid || null }; this._cliBackWhenReady(st, r.pid || null); }
  }

  // 重新拉起的 CLI 就绪（适配器 ready：输入框出来）后才放行；不替用户按任何键（preludeManaged）。没就绪就继续扣着，下次轮询再试。
  _cliBackWhenReady(st, pid) {
    if (st.cliBackWait) return st.cliBackWait;
    const ctx = this._ctx(st);
    ctx.preludeManaged = true;
    const limit = Number(st.adapter.ptyReadyTimeoutMs) || 60000;
    st.cliBackWait = withTimeout(Promise.resolve().then(() => st.adapter.ready?.(ctx, 'pty')), limit, 'CLI 重新拉起后没有就绪')
      .then(() => {
        if (this.states.get(st.sessionId) !== st || st.channel !== 'pty' || st.phase !== 'active' || !st.terminalExited) return;
        if (this._terminalCliExited(st)) return; // 刚起来又退了
        st.terminalExited = false; st.cliBack = null;
        if (st.reason === TERMINAL_EXITED_REASON) st.reason = null;
        this._diag(st, 'terminal-cli-back', { pid });
        this._emit(st);
        if (st.outbox.waitingCount() > 0) this._serial(st.sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
      })
      .catch(error => this._diag(st, 'terminal-cli-back-not-ready', { pid, error: error.message }))
      .finally(() => { st.cliBackWait = null; if (st.terminalExited) st.cliBack = null; }); // 没就绪：下次轮询重新核对进程
    return st.cliBackWait;
  }

  /**
   * F04：真实终端里的 CLI 退出了（被杀、崩溃、/exit），PowerShell 还在。先清掉「正在工作」残留，
   * 用户手动开的终端 → 直接交回结构化；自动兜底开的终端（按兜底策略钉在终端）→ 不自动切，状态行提示「点此回到卡片」，
   * 卡片发话视为要回卡片（先交回再发）。两种情况下卡片 / 组队的话都不写进空 shell。
   */
  onTerminalExit(sessionId, { reason = '真实终端里的 CLI 已退出', pid = null } = {}) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (!st || !this._terminalCliExited(st)) return { ok: false, ignored: true };
      // 动手前现查一次进程（不限频）：凭据之后几秒内又拉起了 CLI，就不按退出处理。
      try {
        const again = await withTimeout(Promise.resolve(this.host.probeTerminalCli?.(sessionId, { match: st.adapter.cliProcessPattern || null, fresh: true })), this.limits.probeMs, '终端进程核对超时');
        if (again && !again.exited) return { ok: false, ignored: true, alive: true };
      } catch {}
      if (!this._terminalCliExited(st)) return { ok: false, ignored: true };
      this._diag(st, 'terminal-exit', { reason, pid, auto: !!st.auto, pending: st.outbox.waitingCount() });
      try { this.host.noteTerminalExit?.(sessionId); } catch {}
      if (st.deferred?.to === 'pty') this._clearDeferred(st, 'terminal-exited');
      if (!st.auto) {
        const r = await this._takeover(sessionId, 'structured', { reason: null, auto: false });
        if (r?.ok) return { ...r, terminalExited: true };
        if (st.channel !== 'pty') return r;
      }
      st.terminalExited = true; st.cliBack = null; st.exitSeq = this._turnSeq(st);
      st.reason = TERMINAL_EXITED_REASON;
      this._emit(st);
      return { ok: false, terminalExited: true, channel: st.channel };
    });
  }

  _slashBlocked(st, text) {
    try { return this.host.slashBlocked?.(st.sessionId, text) || null; } catch { return null; }
  }

  // source 交给适配器：「!命令」只对用户亲手输入转终端，组队等派来的照常发（W-E）。
  // options.literal（用户确认按原文发送，随待发箱条目保存）交给适配器放行。
  _unsupportedInStructured(st, text, source = 'user', options = null) {
    try { return !!st.adapter.unsupportedInStructured?.(text, this._ctx(st), { source, literal: options?.literal === true }); } catch { return false; }
  }

  _needsTerminalResult(st, text) {
    const command = String(text).trim().split(/\s+/)[0];
    st.needsTerminal = { text: command, at: this.now() };
    this._emit(st);
    return { ok: false, needsTerminal: true, command, notSent: true, error: 'needs-terminal', message: '这条需要在终端里做' };
  }

  // Claude 终端里在等用户确认（权限 / 选择），宿主按 CLI hook 的 needs-input 报告。
  _terminalNeedsInput(st) {
    if (st.channel !== 'pty') return false;
    try { return !!this.host.terminalNeedsInput?.(st.sessionId); } catch { return false; }
  }

  // 终端（PTY 写入方）这一轮是否还在跑；在途提交没落定也算在跑。
  // C08/C07：终端里刚回车提交、hook 还没报在跑的空档也算在跑（见 _terminalSubmitPending）。
  _terminalTurnActive(st) {
    if (st.inflightSends > 0) return true;
    let active = false;
    try { active = !!this.host.isTurnActive?.(st.sessionId); } catch { active = false; }
    return this._terminalSubmitPending(st, active) || active;
  }

  // 终端里的回车提交还没被 hook 认领：按序号认领——每次回车记下「要等到第几轮开始」（need），
  // CLI hook 报的回合开始序号（turnStartSeq）到了 need 才算这次回车被接住；上一轮的在跑 / 结束不算它的。
  // 等待上限只在终端空闲时计时（前一轮还在跑时回车排在 Claude 里，不计时）；到点若终端还在持续输出就顺延，最长 terminalSubmitMaxMs。
  // 没有序号的宿主退回旧口径（见过在跑即认领）。CLI 已退出时不算。
  _terminalSubmitPending(st, active) {
    const subs = st.terminalSubmits;
    if (!subs || !subs.length) return false;
    if (st.channel !== 'pty' || this._terminalCliExited(st)) { st.terminalSubmits = null; return false; }
    const now = this.now();
    let seq = null;
    try { seq = typeof this.host.turnStartSeq === 'function' ? Number(this.host.turnStartSeq(st.sessionId)) : null; } catch { seq = null; }
    let mark = null;
    try { mark = typeof this.host.outputMark === 'function' ? Number(this.host.outputMark(st.sessionId)) : null; } catch { mark = null; }
    if (Number.isFinite(mark) && mark !== st.submitOutMark) { st.submitOutMark = mark; st.submitOutAt = now; }
    // 空闲计时只给排在最前、还没被认领的那次回车，且从「亲眼看到终端空闲」那一刻起算（窄审 r2 Codex：
    // 旧轮静默跑了很久、期间没被采样到，刚 Stop 就收起时不能拿回车时刻算超时）；后面排着的等它前面的被认领或超时后再计。
    const left = [];
    for (const sub of subs) {
      if (Number.isFinite(seq) && seq !== null && sub.need != null) { if (seq >= sub.need) continue; }
      else if (active) { sub.seenActive = true; continue; }
      else if (sub.seenActive) continue;
      if (active || left.length) { sub.waitFrom = null; left.push(sub); continue; }
      if (sub.waitFrom == null) sub.waitFrom = now;
      const quietFrom = Math.max(sub.waitFrom, st.submitOutAt || 0);
      if (now - quietFrom >= this.limits.terminalSubmitGraceMs || now - sub.waitFrom >= this.limits.terminalSubmitMaxMs) continue;
      left.push(sub);
    }
    st.terminalSubmits = left.length ? left : null;
    return left.length > 0;
  }

  // 热挂接：结构化侧或终端任一边有回合在跑（适配器 remoteTurnActive 须把「回车后还没转忙」的窗口算作忙）。
  _attachedTurnActive(st) {
    let busy = false;
    try { busy = !!this.host.isTurnActive?.(st.sessionId); } catch {}
    if (!busy) { try { busy = !!st.adapter.remoteTurnActive?.(this._ctx(st)); } catch { busy = true; } }
    return busy;
  }

  // 卡片里发、排着等终端这一轮结束的条目。
  _cardQueued(st) {
    return st.outbox.list().filter(e => e.state === 'pending' && e.source === 'user' && e.payload?.viewOrigin === 'card' && st.channel !== 'structured');
  }

  _rejectReason(st) {
    if (st.binding) return { error: 'channel-binding', message: '正在保存会话，请稍后再试' };
    if (st.phase === 'failed') return { error: 'channel-failed', message: GO_BACKSTAGE_MESSAGE };
    if (st.phase === FENCE_PERSIST_FAILED) return { error: 'fence-persist-failed', message: st.reason || '写权没能落盘，这个会话暂停发送' };
    if (!this.lease.check(st.key, this._leaseChannel(st), st.fence)) return { error: 'channel-fence', message: '写权已经交给另一个通道，本条未发送' };
    return null;
  }

  _waitRelease(st, queued) {
    return new Promise(resolve => {
      st.waiters ||= new Map();
      st.waiters.set(queued.outboxId, r => resolve({ ...r, queued: true, outboxId: queued.outboxId, holdReason: queued.holdReason }));
    });
  }

  _settleWaiter(st, id, result) {
    const done = st.waiters?.get(id);
    if (!done) return;
    st.waiters.delete(id);
    try { done(result); } catch {}
  }

  _queue(st, text, source, options, why) {
    const entry = st.outbox.add(text, source, { clientSubmissionId: options?.clientSubmissionId, payload: options });
    this._diag(st, 'queued', { why, id: entry.id, source });
    this._emit(st);
    const waiting = why === 'attached' ? st.outbox.list().filter(e => e.state === 'pending').length : 0;
    const message = why === 'attached' ? `待发 ${waiting} 条 · 交回后发出`
      : why === 'terminal-turn' ? '排队中 · 终端这一轮结束后发送'
      : why === 'attached-turn' ? '排队中 · 这一轮结束后发送'
      : why === 'unknown-tool' ? '等你确认上一步，确认后再发出'
      : why === 'attached-terminal' ? '正在送进终端'
      : why === 'return-unsettled' ? '排队中 · 终端那一轮收尾后发送'
      : why === 'terminal-exited' ? '真实终端已退出 · 回到卡片后发送'
        : '正在切换，消息会在切好后自动发出';
    return { ok: true, queued: true, sendStatus: 'queued', outboxId: entry.id, holdReason: why, message };
  }

  _afterSend(st, entry, result) {
    const r = result || { ok: false };
    // 已经投递过了：之后的待发箱记账写不进磁盘时不改变投递结果（条目在盘上仍是「已发待核对」，恢复时按会话记录核对）。
    try { return this._afterSendInner(st, entry, r); }
    catch (error) { this._diag(st, 'outbox-write-failed', { id: entry?.id, after: 'send', error: error.message }); this._emit(st); return r; }
  }

  _afterSendInner(st, entry, r) {
    if (okResult(r)) { st.outbox.markConfirmed(entry.id); this._emit(st); return r; }
    // W-E 回合中插话：已写进引擎但引擎还没读到（要等当前工具结束）。条目保持「已发未确认」，
    // 等会话回显后由宿主调 confirmSubmitted() 确认；回显前断线则按会话记录对账、必要时补发。
    // 2026-12-15：CLI 正在跑工具时，CodeAgent / DSH 卡片把新消息收进自己的排队（sendStatus=queued），
    // 本轮结束才开新回合写进会话记录。它和插话一样是「写入方已收下、等回显」，不是结果不明：
    // 记下「已收下」，对账时同一连接还活着就继续等回显，不翻成「可能没送到」（虚警根治）。
    if (this._noteAccepted(st, entry, r, false)) { this._emit(st); return r; }
    if (r.userMessageId) st.outbox.note(entry.id, { userMessageId: r.userMessageId });
    if (r.notSent) {
      // 写入方已经死了：不报错，留在待发箱交给兜底策略。
      if ((st.channel === 'structured' || (st.channel === 'pty-attached' && this._serverSerialized(st))) && this.host.isChannelDead?.(st.sessionId)) {
        st.outbox.markNotSent(entry.id);
        this._diag(st, 'queued', { why: 'structured-dead', id: entry.id });
        if (!this.isBusy(st.sessionId)) queueMicrotask(() => this.onStructuredExit(st.sessionId, { reason: '结构化进程已断开' }).catch(() => {}));
        this._emit(st);
        return { ok: true, queued: true, sendStatus: 'queued', outboxId: entry.id, holdReason: 'structured-dead',
          message: '结构化通道断开，正在恢复，消息会在恢复后发出' };
      }
      // 被挂接拒收（结构化侧 notSent）：条目不删，退回待发，交回后发出。
      if (st.channel === 'pty-attached') {
        st.outbox.markNotSent(entry.id);
        this._diag(st, 'queued', { why: 'attached-rejected', id: entry.id });
        this._emit(st);
        const waiting = st.outbox.list().filter(e => e.state === 'pending').length;
        return { ok: true, queued: true, sendStatus: 'queued', outboxId: entry.id, holdReason: 'attached', message: `待发 ${waiting} 条 · 交回后发出` };
      }
      st.outbox.remove(entry.id);
      return r;
    }
    // 结果不明（stuck / unconfirmed）：保持 sent，等下次交接时按游标核对。
    this._emit(st);
    return r;
  }

  /**
   * 会话自己确认某次提交已被引擎收到（目前用于回合中插话的回显，W-E）：把待发箱里同一提交号、仍是「已发」的条目记为已确认。
   */
  /**
   * 清掉「这条需要在终端里做」的提示（用户关掉提示卡、或已在别处处理）。有提示被清掉返回 true 并推送状态；
   * 会话不在控制下或本来就没有提示返回 false。
   */
  clearNeedsTerminal(sessionId) {
    const st = this.states.get(sessionId);
    if (!st || !st.needsTerminal) return false;
    st.needsTerminal = null;
    this._emit(st);
    return true;
  }

  /**
   * 写入方亲口收下了（原生排队 queued / 插话 steered）：只记在内存里、只对当前这条连接有效（复审 P1-1）——
   * Hub 重启后内存清空、结构化重连（_reconnect）时清掉：原生队列可能已随旧连接丢失，这时没有证据，照旧交给人核对。
   * flushed=true：经待发箱放行发出的，界面还没收到这条的结算，回显时补发送达结算（复审 P1-2）。
   */
  _noteAccepted(st, e, r, flushed) {
    if (!e || !r || r.ok === false || !['queued', 'steered'].includes(r.sendStatus)) return false;
    (st.accepted ||= new Map()).set(e.id, { via: r.sendStatus });
    // 「还欠界面一次送达结算」单独记：原生队列暂停只撤销「已收下」证据，不撤这一条（复审第二轮 P1）。
    if (flushed) (st.settleOnEcho ||= new Set()).add(e.id);
    // 调用方没带提交号时用原生会话生成的那个回填，回显才对得上号（复审 Antigravity P1-4）。
    const fill = { ...(r.userMessageId ? { userMessageId: r.userMessageId } : {}),
      ...(!e.clientSubmissionId && r.clientSubmissionId ? { clientSubmissionId: r.clientSubmissionId } : {}) };
    if (Object.keys(fill).length) st.outbox.note(e.id, fill);
    return true;
  }

  /** 原生排队把这条暂停或派发失败（queue-held / queue-dispatch-failed）：不再算「已收下」，之后按原规则对账、交给人。 */
  unacceptSubmitted(sessionId, clientSubmissionId) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId || !st.accepted?.size) return false;
    const e = st.outbox.list().find(x => x.clientSubmissionId === clientSubmissionId && x.state === 'sent');
    if (!e || !st.accepted.delete(e.id)) return false;
    this._diag(st, 'unaccepted', { id: e.id });
    return true;
  }

  confirmSubmitted(sessionId, clientSubmissionId) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId) return false;
    const e = st.outbox.list().find(x => x.clientSubmissionId === clientSubmissionId && (x.state === 'sent' || x.state === 'unsure'));
    if (!e) return false;
    const wasUnsure = e.state === 'unsure';
    st.accepted?.delete(e.id);
    const owed = !!st.settleOnEcho?.delete(e.id);
    st.outbox.markConfirmed(e.id);
    // 已被标成「可能没送到」的，或经放行发出后进了原生排队的：回显证明送到了，补一次送达结算，
    // 界面据此收起「可能没送到」卡和重发条、补上送达小标（2026-12-15）。
    if (wasUnsure || owed) {
      const r = { ok: true, sendStatus: 'ok', lateConfirmed: true };
      this._diag(st, 'late-confirmed', { id: e.id, wasUnsure });
      this._settleWaiter(st, e.id, r);
      this._settled(st, e, 'delivered', r);
      try { this.emit('outbox-delivered', { sessionId: st.sessionId, outboxId: e.id, clientSubmissionId: e.clientSubmissionId || null,
        source: e.source, replay: false, result: { ok: true, sendStatus: 'ok', unconfirmed: false, error: null } }); } catch {}
    }
    this._emit(st);
    return true;
  }

  /** 会话把某次已写出的提交换了 uuid 重新排队（插话「打断并发送」）：同步到待发箱条目，重连对账按新 uuid。 */
  noteSubmitted(sessionId, clientSubmissionId, fields = {}) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId || !fields.userMessageId) return false;
    const e = st.outbox.list().find(x => x.clientSubmissionId === clientSubmissionId && x.state === 'sent');
    if (!e) return false;
    st.outbox.note(e.id, { userMessageId: fields.userMessageId });
    return true;
  }

  /** 会话确认某次已写出的提交其实没发出（如停止时撤回的插话）：从待发箱拿掉，不再补发（W-E）。 */
  withdrawSubmitted(sessionId, clientSubmissionId) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId) return false;
    const e = st.outbox.list().find(x => x.clientSubmissionId === clientSubmissionId && x.state === 'sent');
    if (!e) return false;
    st.outbox.remove(e.id);
    this._emit(st);
    return true;
  }

  async _cursor(st) {
    if (typeof st.adapter.transcriptCursor !== 'function') return undefined;
    try { return await withTimeout(st.adapter.transcriptCursor(this._ctx(st)), 1000, 'cursor'); }
    catch { return undefined; }
  }

  // ── 交接 ───────────────────────────────────────────────────────────────────

  _serial(sessionId, fn) {
    const prev = this.locks.get(sessionId) || Promise.resolve();
    // 排队与执行中的交接数：isBusy 据此判断（locks 的收尾在微任务里，不能直接拿来判断）。
    this.pendingOps.set(sessionId, (this.pendingOps.get(sessionId) || 0) + 1);
    const done = () => { const n = (this.pendingOps.get(sessionId) || 1) - 1; if (n > 0) this.pendingOps.set(sessionId, n); else this.pendingOps.delete(sessionId); };
    const next = prev.then(fn).finally(done);
    const tail = next.catch(() => {});
    this.locks.set(sessionId, tail);
    tail.then(() => { if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId); });
    return next;
  }

  // 手点终端入口时先核对同步前提。此时还没开始交接，只需就地提示，不改原卡状态或待发内容。
  _terminalRequestError(st) {
    if (typeof st.adapter.checkTerminalRequest !== 'function') return null;
    try { st.adapter.checkTerminalRequest(this.host.context?.(st.sessionId), 'pty'); }
    catch (error) { return { ok: false, error: error.message, channel: st.channel }; }
    return null;
  }

  /**
   * @param {string} sessionId
   * @param {'pty'|'structured'} to
   * @param {{reason?:string, auto?:boolean}} [o]
   * @returns {Promise<{ok:boolean, error?:string, channel?:string}>}
   */
  takeover(sessionId, to, { reason = null, auto = false, when = null, immediate = undefined, cols = null, rows = null, cold = false, keep = false } = {}) {
    const st = this.states.get(sessionId);
    if (st && !auto && to === 'pty' && st.channel === 'structured' && st.phase === 'active') {
      const denied = this._terminalRequestError(st);
      if (denied) return Promise.resolve(denied);
    }
    if (st && (cols || rows)) st.dims = { cols: cols || null, rows: rows || null };
    // 修订 6 K2：用户点「接管 / 交回」时回合在跑，默认等本轮结束（when='after-turn'）；immediate / when='now' 才打断。
    const now = when === 'now' || immediate === true;
    if (st && !auto && !now && this._shouldDefer(st, to, { cold })) {
      const r = this._defer(st, to, reason, { cold });
      // 由「离开终端 3 分钟」发起的延后收起，用户回到终端视图就撤销（noteView）。
      if (keep && st.deferred && st.deferred.why !== 'card-queued') st.deferred.byKeep = true;
      return Promise.resolve(r);
    }
    if (st?.deferred) this._clearDeferred(st, 'superseded');
    if (st?.hotAttachFailed) { st.hotAttachFailed = null; this._emit(st); }
    // serverSerialized 的挂接 / 收回不是写权交接：不进串行锁（卡片发话的发送准备不被它挡住），只与自己单飞。
    if (st && this._sharedAttachRoute(st, to, { auto, cold })) return this._attachOp(st, () => this._takeover(sessionId, to, { reason, auto, cold, interrupt: now, keep }));
    return this._serial(sessionId, () => this._takeover(sessionId, to, { reason, auto, cold, interrupt: now, keep }));
  }

  // 「这一轮已中断」留一会儿就收起，不常驻状态行；用户接着发话时由 submit 立刻收起。
  _expireInterruptedNotice(st) {
    const epoch = st.epoch;
    setTimeout(() => { if (this.states.get(st.sessionId) === st && st.epoch === epoch && st.reason === TURN_INTERRUPTED_REASON) { st.reason = null; this._emit(st); } }, INTERRUPTED_NOTICE_MS).unref?.();
  }

  _sharedAttachRoute(st, to, { auto = false, cold = false } = {}) {
    if (!this._serverSerialized(st) || st.phase !== 'active') return false;
    if (to === 'structured') return st.channel === 'pty-attached';
    return to === 'pty' && st.channel === 'structured' && !!st.adapter.hotAttach && !auto && !cold;
  }

  // serverSerialized 挂接 / 收回的单飞：同一会话一次只做一件，后来的排在后面。
  _attachOp(st, fn) {
    const prev = st.attachOp || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    st.attachOp = tail;
    tail.then(() => { if (st.attachOp === tail) st.attachOp = null; });
    return next;
  }

  // 延后用于冷接（会停掉正在跑的进程）；热接不打断回合，不延后。挂接后的交回：终端里有待确认审批时延后；
  // 写入经 TUI 的挂接（评审 N5 第 2、3 点）回合在跑（含回车后还没转忙）时也延后，本轮结束后再收回，不误标结果不明。
  _shouldDefer(st, to, { cold = false } = {}) {
    if (!['pty', 'structured'].includes(to) || st.phase !== 'active' || st.channel === to) return false;
    // 挂接中终端里有待确认的审批 → 交回不迁移审批、不杀 TUI，按 K2 延后：确认且该回合结束后自动交回。
    if (st.channel === 'pty-attached') {
      if (to !== 'structured') return false;
      // serverSerialized：收回只结束 TUI 客户端，审批与回合都在 serve 上、卡片看得见，不延后。
      if (this._serverSerialized(st)) return false;
      if (this._approvalPending(st)) return true;
      return !!st.adapter.terminalWritesWhenAttached && (st.typing || this._attachedTurnActive(st));
    }
    if (to === 'pty' && st.adapter.hotAttach && st.channel === 'structured' && !cold) return false;
    if (st.channel === 'pty') return this._terminalTurnActive(st);
    if (st.inflightSends > 0) return true;
    try { return !!this.host.isTurnActive?.(st.sessionId); } catch { return false; }
  }

  _defer(st, to, reason, { cold = false, why: forced = null } = {}) {
    const why = forced || (st.channel === 'pty-attached' && this._approvalPending(st) ? 'terminal-approval' : 'turn');
    if (st.deferred && st.deferred.to === to) {
      if (why === 'card-queued' && st.deferred.why !== 'card-queued') { st.deferred.why = 'card-queued'; st.deferred.byKeep = false; this._emit(st); }
      return { ok: true, deferred: true, deferredTo: to, deferReason: st.deferred.why };
    }
    this._clearDeferred(st, 'replaced');
    if (st.hotAttachFailed) st.hotAttachFailed = null;
    st.deferred = { to, reason, cold, why, at: this.now() };
    st.deferTimer = setInterval(() => this._checkDeferred(st), DEFER_POLL_MS);
    st.deferTimer.unref?.();
    this._diag(st, 'deferred', { to, why });
    this._emit(st);
    return { ok: true, deferred: true, deferredTo: to, deferReason: why };
  }

  // 适配器（热挂接）报告终端里是否有待确认的审批；没实现按没有。
  _approvalPending(st) {
    try { return !!st.adapter.terminalApprovalPending?.(this._ctx(st)); } catch { return false; }
  }

  _checkDeferred(st) {
    const d = st.deferred;
    if (!d || this.states.get(st.sessionId) !== st) return this._clearDeferred(st, 'gone');
    let active = true;
    try { active = !!this.host.isTurnActive?.(st.sessionId); } catch { active = false; }
    if (st.channel === 'pty' && this._terminalSubmitPending(st, active)) active = true; // 终端刚回车、hook 还没报在跑
    if (st.inflightSends > 0 && st.channel !== 'pty-attached') active = true; // 在途提交没落定前不交接
    // 挂接中的延后交回：审批确认了、且终端那一轮也结束了才交回。
    if (st.channel === 'pty-attached') {
      const pending = this._approvalPending(st);
      if (pending !== !!st.lastApprovalPending) { st.lastApprovalPending = pending; this._emit(st); }
    }
    // Claude 终端里等你确认的变化推给界面（卡片排队提示「终端在等你确认」）。
    if (st.channel === 'pty') {
      const needs = this._terminalNeedsInput(st);
      if (needs !== !!st.lastNeedsInput) { st.lastNeedsInput = needs; this._emit(st); }
    }
    if (!active && st.channel === 'pty-attached') {
      active = this._approvalPending(st);
      if (!active) { try { active = !!st.adapter.remoteTurnActive?.(this._ctx(st)); } catch { active = true; } }
    }
    if (active || st.phase !== 'active' || st.restarting || st.forcing) return;
    this._clearDeferred(st, 'turn-ended');
    this._diag(st, 'deferred-run', { to: d.to });
    this._serial(st.sessionId, () => this._takeover(st.sessionId, d.to, { reason: d.reason, auto: false, cold: !!d.cold, keep: !!d.byKeep }))
      .then(r => { if (d.to === 'structured' && (!r || r.ok === false)) this._releaseCardQueue(st, r); })
      .catch(error => { if (d.to === 'structured') this._releaseCardQueue(st, { error: error?.message }); });
  }

  // 卡片里排队等「本轮结束交回」的话，交回没成、仍在真实终端时不再扣着——改为送进终端（不丢、不重复），
  // 状态行写明原因。
  _releaseCardQueue(st, result = null) {
    if (!this._cardQueueToTerminal(st, result)) return false;
    this._serial(st.sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
    return true;
  }

  // 交回没成、仍在真实终端——所有卡片来源、还没发的话一律改为送进终端（不论是交回前排的还是交回期间进来的），
  // 并撤掉为它们登记的「本轮结束后交回」（否则会无谓地再交回一次）。只改来源，发出由调用方的冲刷负责。
  _cardQueueToTerminal(st, result = null) {
    if (this.states.get(st.sessionId) !== st || st.channel !== 'pty') return false;
    // 只在健康的真实终端里改送——交接中 / 失败 / 重启中 / 正在强制打开时不动（等它落定后由冲刷处理）。
    if (st.phase !== 'active' || st.restarting || st.forcing) return false;
    // F04：终端里的 CLI 已退出——不改送进空 shell，留在待发箱，提示点此回到卡片（回卡片后发出）。
    if (this._terminalUnusable(st)) {
      if (!st.terminalExited || st.reason !== TERMINAL_EXITED_REASON) { if (!st.terminalExited) st.exitSeq = this._turnSeq(st); st.terminalExited = true; st.reason = TERMINAL_EXITED_REASON; this._emit(st); }
      return false;
    }
    const ids = this._cardQueued(st).map(e => e.id);
    if (!ids.length) return false;
    for (const id of ids) { st.outbox.note(id, { payload: { viewOrigin: 'terminal' } }); (st.cardDeferTried ||= new Set()).add(id); }
    if (st.deferred?.why === 'card-queued') this._clearDeferred(st, 'card-queue-to-terminal');
    const why = result?.error || result?.message || null;
    st.reason = `没能回到卡片${why ? `（${String(why).slice(0, 80)}）` : ''}：排队的话已改送进真实终端`;
    this._diag(st, 'card-queue-to-terminal', { count: ids.length, error: result?.error || null });
    this._emit(st);
    return true;
  }

  _clearDeferred(st, why) {
    if (st.deferTimer) { clearInterval(st.deferTimer); st.deferTimer = null; }
    if (!st.deferred) return false;
    this._diag(st, 'deferred-cleared', { to: st.deferred.to, why });
    st.deferred = null;
    this._emit(st);
    return true;
  }

  /** 宿主看到回合结束事件时调用：延后的接管立即执行（不必等下一次轮询）。 */
  noteTurnEnded(sessionId) { const st = this.states.get(sessionId); if (st?.deferred) this._checkDeferred(st); }

  /**
   *
   * 只用于状态行显示「待发 N 条 · 交回后发出」，不参与放行。n=0 清掉。
   */
  setHeldElsewhere(sessionId, key, n) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    const count = Math.max(0, Number(n) || 0);
    st.heldElsewhere ||= {};
    if ((st.heldElsewhere[key] || 0) === count) return true;
    if (count) st.heldElsewhere[key] = count; else delete st.heldElsewhere[key];
    this._emit(st);
    return true;
  }

  /**
   * W-B：排队气泡上的「打断并立即发送」。冷接终端：打断终端这一轮并立即交回，交回后发出排队的话；
   * 热挂接：打断正在跑的那一轮（abort 本会话，永不结束共享宿主），结束后由放行发出。
   */
  async sendQueuedNow(sessionId) {
    const st = this.states.get(sessionId);
    if (!st) return { ok: false, error: '会话不在通道控制下' };
    this._diag(st, 'send-now', { channel: st.channel });
    if (st.phase === 'handing-off') {
      await this._serial(sessionId, () => null).catch(() => {});
      if (this.states.get(sessionId) !== st || st.phase === 'handing-off') return { ok: false, error: '正在切换通道，稍后再试' };
    }
    if (st.returnUnsettled && st.channel === 'structured') {
      try { await st.adapter.interruptRemote?.(this._ctx(st)); } catch {}
      this._clearReturnUnsettled(st, 'send-now');
      await this._serial(sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
      return { ok: true };
    }
    if (st.channel === 'pty') {
      const r = await this.takeover(sessionId, 'structured', { when: 'now' });
      if ((!r || r.ok === false) && st.channel === 'pty') this._releaseCardQueue(st, r);
      return r;
    }
    if (st.channel === 'pty-attached') {
      try { await this.host.interrupt?.(sessionId); } catch {}
      try { await st.adapter.interruptRemote?.(this._ctx(st)); } catch {}
      this._watchAttachedRelease(st);
      return { ok: true };
    }
    await this._serial(sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
    return { ok: true };
  }

  /**
   * W-B：界面报告用户是不是正看着这个会话的真实终端。离开后满 TERMINAL_KEEP_MS、没有回合在跑、没有排队
   * → 静默交回结构化（热挂接：结束 TUI 客户端）。只切视图永远不收终端、不打断回合。
   */
  noteView(sessionId, viewing) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    const now = this.now();
    if (viewing) {
      st.viewingTerminal = true; st.terminalLeftAt = null; st.keepReturnFailures = 0;
      // 3 分钟收起碰上回合被登记成「本轮结束后收起」，用户回到终端视图就撤销它。
      if (st.deferred?.byKeep && st.deferred.to === 'structured') this._clearDeferred(st, 'viewing-terminal');
    }
    else if (st.viewingTerminal !== false) { st.viewingTerminal = false; st.terminalLeftAt = now; }
    this._diag(st, 'view', { viewing: !!viewing });
    if (['pty', 'pty-attached'].includes(st.channel)) this._watchTerminalKeep(st);
    return true;
  }

  _watchTerminalKeep(st) {
    if (st.terminalKeepTimer) return;
    if (st.terminalLeftAt == null && st.viewingTerminal !== true) st.terminalLeftAt = this.now();
    st.terminalKeepTimer = setInterval(() => this._checkTerminalKeep(st), this.terminalKeepCheckMs || TERMINAL_KEEP_CHECK_MS);
    st.terminalKeepTimer.unref?.();
  }

  _stopTerminalKeep(st) {
    if (st.terminalKeepTimer) { clearInterval(st.terminalKeepTimer); st.terminalKeepTimer = null; }
  }

  _stopAttachedRelease(st) {
    if (st.attachedReleaseTimer) { clearInterval(st.attachedReleaseTimer); st.attachedReleaseTimer = null; }
  }

  _checkTerminalKeep(st) {
    if (this.states.get(st.sessionId) !== st || !['pty', 'pty-attached'].includes(st.channel)) return this._stopTerminalKeep(st);
    this._syncTerminalSignals(st);
    if (st.channelPrimary !== 'structured') return;
    // 自动收起连续失败 2 次就不再自己重试，等用户下次看过终端再说：每次失败都会把终端关掉重开，不停手就会一直循环。
    if ((st.keepReturnFailures || 0) >= KEEP_RETURN_MAX_FAILURES) return;
    // 离开终端后一直没收起时，诊断里要看得出卡在哪一条（变化时记一次）。
    const wait = why => { if (st.keepWaitWhy !== why) { st.keepWaitWhy = why; if (why) this._diag(st, 'terminal-keep-wait', { why }); } };
    const blockedBy = st.viewingTerminal ? 'viewing' : st.phase !== 'active' ? 'phase' : st.restarting ? 'restarting'
      : st.forcing ? 'forcing' : st.deferred ? 'deferred' : st.unknownTool ? 'unknown-tool' : null;
    if (blockedBy) return wait(blockedBy);
    const now = this.now();
    // 先判忙——回合在跑的每一刻都刷新离开时刻，3 分钟从这一轮结束才开始算（不会结束 5 秒就收起）。
    const busy = st.channel === 'pty' ? this._terminalTurnActive(st) : (st.typing || this._attachedTurnActive(st));
    if (busy) { if (st.terminalLeftAt != null) st.terminalLeftAt = now; return wait(st.inflightSends > 0 ? 'inflight-send' : 'turn'); }
    const last = Math.max(st.terminalLeftAt || 0, st.lastTerminalInputAt || 0);
    if (!last || now - last < (this.terminalKeepMs ?? TERMINAL_KEEP_MS)) return wait(st.lastTerminalInputAt > (st.terminalLeftAt || 0) ? 'recent-input' : 'counting');
    // 只等还没发出的排队条目；已发出待核对的（sent / unsure）交回时由冲刷按会话记录核对，不挡收起。
    if (this._queuedCount(st) > 0) return wait('outbox');
    wait(null);
    this._stopTerminalKeep(st);
    this._diag(st, 'terminal-keep-return', { idleMs: now - last, channel: st.channel });
    const failed = error => { st.keepReturnFailures = (st.keepReturnFailures || 0) + 1; this._diag(st, 'terminal-keep-failed', { times: st.keepReturnFailures, error: error || null }); };
    this.takeover(st.sessionId, 'structured', { reason: null, keep: true }).then(r => {
      if (r?.ok) st.keepReturnFailures = 0;
      else if (r && !r.skipped && !r.busy && !r.superseded && !r.deferred) failed(r.error);
    }, error => failed(error.message));
  }

  // 评审 N5：收回终端后结构化侧这一轮在 returnIdleTimeoutMs 内没收尾——不卡在交接中，也不误判送达：
  // 挡住待发箱（_holdReason 'return-unsettled'），轮询到回合结束自动放行；用户可点「打断并立即发送」解除。
  _markReturnUnsettled(st) {
    st.returnUnsettled = { at: this.now() };
    st.reason = '终端那一轮还没收尾，结果暂时不明；收尾后自动发出排队的话，也可以点「打断并立即发送」';
    this._emit(st);
    if (st.returnUnsettledTimer) return;
    st.returnUnsettledTimer = setInterval(() => {
      if (this.states.get(st.sessionId) !== st || !st.returnUnsettled) return this._clearReturnUnsettled(st, 'gone');
      if (st.phase !== 'active') return;
      let busy = true;
      try { busy = !!st.adapter.remoteTurnActive?.(this._ctx(st)); } catch { busy = true; }
      if (busy) return;
      this._clearReturnUnsettled(st, 'turn-ended');
      this._serial(st.sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
    }, DEFER_POLL_MS);
    st.returnUnsettledTimer.unref?.();
  }

  _clearReturnUnsettled(st, why) {
    if (st.returnUnsettledTimer) { clearInterval(st.returnUnsettledTimer); st.returnUnsettledTimer = null; }
    if (!st.returnUnsettled) return false;
    st.returnUnsettled = null;
    if (why !== 'gone') { st.reason = null; this._diag(st, 'return-settled', { why }); this._emit(st); }
    return true;
  }

  // 待发箱里还没发出的条数（pending）；已发出待核对的不算。
  _queuedCount(st) { return st.outbox.list().filter(e => e.state === 'pending').length; }

  // 终端里待确认（挂接终端的审批、冷接终端等你确认）有变化就推给界面——不只在登记了延后时同步。
  _syncTerminalSignals(st) {
    if (st.channel === 'pty-attached') {
      const pending = this._approvalPending(st);
      if (pending !== !!st.lastApprovalPending) { st.lastApprovalPending = pending; this._emit(st); }
    } else if (st.channel === 'pty') {
      const needs = this._terminalNeedsInput(st);
      if (needs !== !!st.lastNeedsInput) { st.lastNeedsInput = needs; this._emit(st); }
    }
  }

  // 静默交回的条件（串行段内复核用）：不满足时返回原因。
  _keepAbortReason(st) {
    if (!['pty', 'pty-attached'].includes(st.channel)) return 'channel';
    if (st.phase !== 'active' || st.forcing) return 'phase';
    if (st.viewingTerminal) return 'viewing';
    if (st.deferred) return 'deferred';
    if (st.unknownTool) return 'unknown-tool';
    if (st.channel === 'pty' ? this._terminalTurnActive(st) : (st.typing || this._attachedTurnActive(st))) return 'turn';
    if (this._queuedCount(st) > 0) return 'outbox';
    const last = Math.max(st.terminalLeftAt || 0, st.lastTerminalInputAt || 0);
    if (!last || this.now() - last < (this.terminalKeepMs ?? TERMINAL_KEEP_MS)) return 'recent';
    return null;
  }

  // 交回没成、回到（或留在）真实终端——3 分钟计时从现在重新开始。
  _restartTerminalKeep(st) {
    if (!['pty', 'pty-attached'].includes(st.channel)) return;
    st.terminalLeftAt = st.viewingTerminal ? null : this.now();
    this._watchTerminalKeep(st);
  }

  // 热挂接：「这一轮结束后发送」的放行——轮询到两边都空闲（写入经 TUI 时还要输入框为空）就冲刷待发箱。
  _watchAttachedRelease(st) {
    if (st.attachedReleaseTimer) return;
    st.attachedReleaseTimer = setInterval(() => {
      if (this.states.get(st.sessionId) !== st || st.channel !== 'pty-attached' || !st.outbox.list().some(e => e.state === 'pending')) {
        clearInterval(st.attachedReleaseTimer); st.attachedReleaseTimer = null; return;
      }
      if (st.phase !== 'active' || this._attachedBusy(st) || st.attachedReleasing) return;
      // 放行一条会开新回合，后面的又被忙态挡住——不停表，直到待发箱清空或离开挂接。
      st.attachedReleasing = true;
      this._serial(st.sessionId, () => this._flush(st, { sourceExited: false }))
        .catch(() => {}).finally(() => { st.attachedReleasing = false; });
    }, DEFER_POLL_MS);
    st.attachedReleaseTimer.unref?.();
  }

  /**
   * W-B → W-A：打开真实终端并把 text 送进终端（text 为空只打开）。结构化时：空闲冷接；回合进行中自动等本轮结束再开。
   * 已在真实终端：直接送进终端。等待上限 10 分钟。
   */
  async openTerminalAndType(sessionId, text = '', { cols = null, rows = null, timeoutMs = 10 * 60 * 1000 } = {}) {
    const st = this.states.get(sessionId);
    // 要拦的命令不先打开终端。
    const blocked = st && text ? this._slashBlocked(st, text) : null;
    if (blocked) return { ok: false, notSent: true, blocked: true, typed: false, error: 'slash-blocked', message: blocked };
    if (!st) return text ? { ok: true, typed: true, ...(await this.host.deliver(sessionId, text, { source: 'user', options: { viewOrigin: 'terminal' } })) } : { ok: true };
    if (st.channel === 'structured') {
      const r = await this.takeover(sessionId, 'pty', { cols, rows });
      if (r && r.ok === false && !r.deferred) return { ok: false, error: r.error || 'open-failed', message: r.message || r.error || '真实终端没打开' };
      const deadline = this.now() + timeoutMs;
      while (!(['pty', 'pty-attached'].includes(st.channel) && st.phase === 'active')) {
        if (this.states.get(sessionId) !== st) return { ok: false, error: 'session-closed', message: '会话已关闭' };
        if (this.now() > deadline) return { ok: false, error: 'timeout', message: '等这一轮结束超过 10 分钟，真实终端没打开' };
        if (!st.deferred && st.phase === 'active' && st.channel === 'structured') return { ok: false, error: 'open-failed', message: st.reason || '真实终端没打开' };
        await sleep(300);
      }
    }
    if (!text) return { ok: true, typed: false };
    const sent = await this.submit(sessionId, text, 'user', { viewOrigin: 'terminal', waitForCliReady: true });
    if (sent?.blocked) return { ...sent, typed: false };
    return { ...(sent || {}), ok: sent?.ok !== false, typed: sent?.ok !== false };
  }

  /** 取消「本轮结束后接管 / 交回」。 */
  cancelDeferred(sessionId) {
    const st = this.states.get(sessionId);
    return !!st && this._clearDeferred(st, 'cancelled');
  }

  async _takeover(sessionId, to, { reason, auto, cold = false, interrupt = false, keep = false }) {
    const st = this.states.get(sessionId);
    if (st?.binding) return { ok: false, busy: true, error: '正在保存会话，请稍后再切换' };
    if (!st) return { ok: false, error: '会话不在通道控制下' };
    if (!['pty', 'structured'].includes(to)) return { ok: false, error: '未知目标通道：' + to };
    if (st.restarting) return { ok: false, busy: true, error: '会话正在重启（' + st.restarting.reason + '），稍后再切换' };
    // 强制出口进行中：不与它并发启动第二个写入方（排在强制出口之前进锁的交接走到这里）。
    if (st.forcing) return { ok: false, busy: true, error: '正在强制用终端打开，稍后再切换' };
    // 静默交回（离开终端满 3 分钟）进了串行段再复核一次——排队等锁期间用户回到终端、
    // 终端开始了一轮、或有话待发，就放弃这次交回，绝不打断、关终端；3 分钟从现在重新计。
    if (keep) {
      const why = this._keepAbortReason(st);
      if (why) {
        this._diag(st, 'terminal-keep-skip', { why });
        this._restartTerminalKeep(st);
        return { ok: false, skipped: true, why, channel: st.channel };
      }
    }
    if (to === 'structured') { this.policy.reset(sessionId); st.auto = false; }
    if (st.channel === to && st.phase === 'active') {
      if (to === 'pty' && !auto && !st.manual) { st.manual = true; this._setChannel(st); }
      this._emit(st);
      return { ok: true, channel: to };
    }
    if (to === 'structured' && st.channel === 'pty-attached') return this._serverSerialized(st) ? this._detachShared(st, { interrupt }) : this._detach(st, { interrupt });
    if (to === 'pty' && st.adapter.hotAttach && !auto && !cold && st.channel === 'structured') {
      const shared = this._serverSerialized(st);
      const hot = shared ? await this._attachShared(st, reason) : await this._hotAttach(st, reason);
      if (hot.ok || hot.superseded || hot.failed || hot.fencePersistFailed) return hot;
      // serverSerialized：挂接失败只说明 TUI 没挂上，serve 照常可用——保留结构化，告诉用户可重试，不退冷接（冷接要停 serve 上的会话、换写权）。
      if (shared) {
        this._diag(st, 'hot-attach-failed', { error: hot.error, retryable: true });
        st.reason = `终端没挂上（${hot.error}），卡片照常可用，可以再试一次`;
        this._emit(st);
        return { ok: false, attachFailed: true, retryable: true, error: hot.error, channel: st.channel };
      }
      // 修订 6 K5：回合进行中热接失败 → 不静默改冷接（冷接会打断回合），停下给两个选择；空闲时直接退到冷接。
      let busy = hot.turnActive;
      if (busy == null) {
        // 探测有上限（在串行锁里）：适配器卡住或超时一律按「忙」，不退冷接。
        try { busy = !!(this.host.isTurnActive?.(sessionId) || await withTimeout(Promise.resolve(st.adapter.remoteTurnActive?.(this._ctx(st))), this.limits.probeMs, '回合状态探测超时')); }
        catch { busy = true; }
      }
      const allowCold = hot.coldFallbackAllowed ?? !busy;
      this._diag(st, 'hot-attach-failed', { error: hot.error, busy: !!busy, allowCold });
      if (!allowCold) {
        st.hotAttachFailed = { error: hot.error, at: this.now(), choices: ['cold-after-turn', 'cold-now'] };
        st.reason = `终端没挂上（${hot.error}）。可以选「本轮结束后冷接」或「立即冷接（会打断）」`;
        this._emit(st);
        return { ok: false, hotAttachFailed: true, turnActive: true, coldFallbackAllowed: false,
          choices: ['cold-after-turn', 'cold-now'], error: hot.error, channel: st.channel };
      }
      // 退冷接前复核：探测期间会话被关闭、开始重启、被强制出口接手或已不在结构化，就不再停来源。
      if (this.states.get(sessionId) !== st || st.closed || st.restarting || st.forcing || st.phase !== 'active' || st.channel !== 'structured') {
        this._diag(st, 'hot-attach-cold-skipped', { phase: st.phase, channel: st.channel });
        return { ok: false, busy: true, error: '会话状态已变化，没有改走冷接', channel: st.channel };
      }
    }
    return this._cold(st, to, { reason, auto, idleOnly: keep });
  }

  // idleOnly：静默交回只在空闲时做，这里绝不打断回合（锁内复核已保证空闲，这是第二道保险）。
  async _cold(st, to, { reason, auto, idleOnly = false }) {
    const from = st.channel === 'pty-attached' ? 'structured' : st.channel;
    const started = this.now();
    const ctx = this._ctx(st);
    // 时限全部来自适配器声明（缺省为 Claude 实测值）；适配器显式声明了更长的就绪上限时，总时限随之放宽（留 5 秒给停与启）。
    const limits = this._timeouts(st);
    const readyCap = to === 'pty' ? limits.ptyReadyTimeoutMs : limits.structuredReadyTimeoutMs;
    const declaredReady = Number(st.adapter[to === 'pty' ? 'ptyReadyTimeoutMs' : 'structuredReadyTimeoutMs']) > 0 ? readyCap + 5000 : 0;
    const budgetMs = Math.max(this.budgets.cold, Number(st.adapter.handoffBudgetMs) || 0, declaredReady);
    let bounded = (p, capMs, msg) => withTimeout(p, capMs, msg);
    // 交接完成（phase 回到 active）后状态行的原因改由结果决定，后续步骤不再覆盖。
    const step = (n, extra) => this._step(st, n, COLD_STEPS, ETA_SEC.cold, st.phase === 'active' && n > 8 ? undefined : reason, extra);
    let sourceStopped = false;
    let stopping = null;
    let turnInterrupted = false;
    let coldLive = () => true;
    st.lastStopConfirmed = false;
    try {
      st.phase = 'handing-off';
      st.handoffTo = to;
      st.epoch += 1;
      coldLive = this._token(st, ctx);
      bounded = this._budgeted(st, started + budgetMs, budgetMs);
      // 适配器可选的交接前检查（公司版 ZCode：终端进不了只读、公司线路的本机反代没就绪）：在打断回合、停来源之前做，
      if (typeof st.adapter.precheck === 'function') {
        const checked = (async () => st.adapter.precheck(ctx, to))().catch(error => {
          throw error && typeof error === 'object' && error.code !== 'SUPERSEDED' ? Object.assign(error, { needsUser: true }) : error;
        });
        await bounded(checked, budgetMs, '交接前检查超时');
      }
      // 退出前 Hub 记录的回合状态（自动兜底时进程已死，记录的是死前最后一次状态）。
      const turnWasActive = !!(this.host.isTurnActive?.(st.sessionId) || this.host.wasTurnActive?.(st.sessionId));
      // 修订 4 第 2 条：停来源之前先把移交状态落盘（重启后能核对）。
      this._persistHandoff(st, from, to);
      step(1);
      step(2);
      // 静默交回（idleOnly）到这里发现终端刚起了新一轮——直接放弃，不停终端、不收起，3 分钟重新计。
      if (idleOnly && (st.inflightSends > 0 || this.host.isTurnActive?.(st.sessionId))) {
        throw Object.assign(new Error('终端开始了新的一轮，这次不收起'), { code: 'KEEP_ABORT' });
      }
      if (!auto && !idleOnly && this.host.isTurnActive?.(st.sessionId)) {
        turnInterrupted = to === 'pty';
        try { await bounded(this.host.interrupt?.(st.sessionId), 3000, 'interrupt 超时'); }
        catch (error) { if (error.code === 'HANDOFF_TIMEOUT' || error.code === 'SUPERSEDED') throw error; this._diag(st, 'interrupt-failed', { error: error.message }); }
        // 修订 3 B3：interrupt 之后有界等待来源落盘收尾（≤3 秒），再按进程树结束。
        await bounded(this._waitSettled(st, SETTLE_MS), SETTLE_MS + 1000, '等待收尾超时');
      }
      step(3);
      const stopSec = Math.round(this.limits.stopMs / 1000);
      stopping = Promise.resolve(from === 'structured' ? st.adapter.stopStructured(ctx) : st.adapter.stopPty(ctx));
      const stopResult = await bounded(stopping, this.limits.stopMs, `${from === 'structured' ? '结构化' : '终端'}进程未在 ${stopSec} 秒内退出`);
      sourceStopped = true;
      // 共享家族：停来源只是释放本会话，适配器回报 sourceConfirmedStopped 才允许待发箱自动补发（热接失败退冷接同样适用）。
      const sourceExited = this._sourceConfirmed(st, stopResult);
      st.lastStopConfirmed = sourceExited;
      step(4);
      const tail = await bounded(this._tail(st, ctx), 6000, '读取会话记录超时');
      this._markUnknown(st, tail.danglingTool, turnWasActive);
      step(5);
      // 写权换代并落盘，必须先于启动目标；落盘失败直接进拒写态（不回滚、不起目标）。
      this._commitFence(st, to);
      this._persistHandoff(st, from, to);
      step(6);
      const resumeId = st.adapter.nativeId(ctx.info);
      if (to === 'structured') await bounded(st.adapter.startStructured(ctx, { resumeId }), budgetMs, '目标通道启动超时');
      else await bounded(st.adapter.startPty(ctx, { resumeId, attach: false, ...(st.dims || {}) }), budgetMs, '目标通道启动超时');
      this._bindAfterStart(st);
      step(7);
      step(8);
      // 去终端时目标 CLI 停在只能由用户本人处理的画面（首次设置 / 登录，适配器标 userAction），
      // 不再回退卡片——交接完成、停在终端，状态行告诉用户在下方终端做完再交回。有排队待发的消息时仍回退（不能把消息打进设置页）。
      let userAction = null;
      // 去终端时状态行显示「正在启动真实终端 · 已 N 秒」；无输出多久算失败由适配器的 ready 判，上限为 ptyReadyTimeoutMs。
      const toPty = to === 'pty';
      const readyMsg = toPty ? '真实终端一直没有就绪' : `目标通道 ${Math.round(readyCap / 1000)} 秒内未就绪`;
      let readyTick = null, readyEpoch = null;
      if (toPty) {
        const t0 = this.now(); readyEpoch = st.epoch;
        // 只刷这次交接自己的状态——会话被注销 / 换了状态对象 / 被新交接取代就停
        const live = () => this.states.get(st.sessionId) === st && st.phase === 'handing-off' && st.epoch === readyEpoch;
        const show = () => { if (!live()) { clearInterval(readyTick); return; } st.stepDetail = `正在启动真实终端 · 已 ${Math.round((this.now() - t0) / 1000)} 秒`; this._emit(st); };
        show(); readyTick = setInterval(show, 1000); readyTick.unref?.();
      }
      try { await bounded(this._readyWithPrelude(st, ctx, to, readyCap, readyMsg), readyCap, readyMsg); }
      catch (error) {
        if (to !== 'pty' || !error?.userAction || st.outbox.pendingCount() > 0) throw error;
        userAction = error;
        this._diag(st, 'ready-needs-user', { code: error.code || null, reason: error.reason || null });
      } finally { if (readyTick) { clearInterval(readyTick); if (st.epoch === readyEpoch) st.stepDetail = null; } }
      st.phase = 'active';
      st.manual = to === 'pty' && !auto;
      st.auto = to === 'pty' && !!auto;
      if (to === 'pty') st.needsTerminal = null;
      st.carried = this._carried(ctx);
      if (to === 'pty') this._watchTerminalKeep(st); else { this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null; }
      st.reason = userAction ? `${userAction.message}（就在下方终端）。完成后点「后台」交回卡片`
        : auto && to === 'pty' ? `已转到终端继续 · 原因：${reason || '结构化通道失败'}` : turnInterrupted ? TURN_INTERRUPTED_REASON : null;
      if (st.reason === TURN_INTERRUPTED_REASON) this._expireInterruptedNotice(st);
      this._setChannel(st);
      step(9);
      st.accepted?.clear(); // 冷交接换了写入方：旧连接收下的排队不再作为「已收下」的证据（复审 Antigravity P1-2）
      if (!userAction) await this._flush(st, { sourceExited });
      // 冲刷期间被强制出口取代 / 会话关闭：交接标记与状态归新操作，不清、不改。
      if (!coldLive()) return this._superseded(st, Object.assign(new Error('冷接已被取代'), { code: 'SUPERSEDED' }), to);
      step(10);
      st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._diag(st, 'done', { from, to, ms: this.now() - started });
      this._emit(st);
      return { ok: true, channel: to };
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !coldLive()) return this._superseded(st, error, to);
      if (error.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true, channel: null };
      if (error.code === 'KEEP_ABORT' && !sourceStopped && !stopping) {
        st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null; st.reason = null;
        this.host.persistHandoff?.(st.sessionId, null);
        this._diag(st, 'terminal-keep-skip', { why: 'turn-started', inner: true });
        this._restartTerminalKeep(st);
        this._emit(st);
        return { ok: false, skipped: true, why: 'turn', channel: st.channel };
      }
      // 评审 N2：超时即真取消——作废这次交接的代号，还在后台跑的启动 / 停止迟到完成时由宿主自己停掉，不留第二个写入方。
      // 作废号当场取到，之后每次醒来都核对（回滚开始前就被强制出口取代的，不再改状态、不抢写权）。
      if (error.code === 'HANDOFF_TIMEOUT' || error.code === 'TIMEOUT') { st.epoch += 1; this._diag(st, 'timeout-cancel', { to, step: st.step }); }
      const live = this._liveCheck(st);
      // 评审 N2：停来源超时不等于来源还活着——停止还在后台进行。先把这次停止有上限地等完，按真实结果决定回到哪。
      if (!sourceStopped && stopping) {
        const settled = await Promise.race([stopping.then(() => true, () => false), sleep(this.limits.settleAfterTimeoutMs).then(() => null)]);
        if (!live()) return this._superseded(st, error, to);
        if (settled === true) sourceStopped = true;
        this._diag(st, 'stop-after-timeout', { settled });
        if (settled === null) {
          st.phase = 'failed'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
          st.reason = `${error.message}，原通道是否还在说不清。可以在「后台」菜单里点「强制用终端打开」`;
          this._emit(st);
          return { ok: false, error: st.reason, channel: null, failed: true, stopUnsettled: true };
        }
      }
      this._diag(st, 'failed', { from, to, step: st.step, error: error.message, code: error.code || null, ms: this.now() - started });
      return this._rollback(st, from, to, sourceStopped, error, live, { background: !!(auto || idleOnly) });
    }
  }

  /**
   * 每一步的等待都与「剩余总时限」取小：总时限到了抛 HANDOFF_TIMEOUT（回来源，人话说明）；
   * 等待期间被 forceTerminal 作废（epoch 变了）抛 SUPERSEDED，后续步骤一步都不再做。
   */
  _budgeted(st, deadline, budgetMs) {
    const epoch = st.epoch;
    const sec = Math.max(1, Math.round(budgetMs / 1000));
    return async (p, capMs, msg) => {
      const remaining = deadline - this.now();
      const useBudget = remaining <= capMs;
      let value;
      try {
        value = await withTimeout(p, Math.max(1, useBudget ? remaining : capMs), useBudget ? `交接超过 ${sec} 秒没完成` : msg);
      } catch (error) {
        if (st.epoch !== epoch) throw Object.assign(new Error('已被「强制用终端打开」取代'), { code: 'SUPERSEDED' });
        if (error.code === 'TIMEOUT' && useBudget) error.code = 'HANDOFF_TIMEOUT';
        throw error;
      }
      if (st.epoch !== epoch || this.states.get(st.sessionId) !== st) throw Object.assign(new Error('已被「强制用终端打开」取代'), { code: 'SUPERSEDED' });
      return value;
    };
  }

  _superseded(st, error, to) {
    this._diag(st, 'superseded', { to, step: st.step, error: error.message });
    if (to === 'structured' && st.channel === 'pty' && !st.forcing && this.host.isChannelDead && !this.host.isChannelDead(st.sessionId)) {
      // 宿主仍认为结构化活着：迟到的启动可能顶掉了强制出口起的终端。
      queueMicrotask(() => this.forceTerminal(st.sessionId, st.lastForce || {}).catch(() => {}));
    }
    return { ok: false, superseded: true, error: error.message, channel: st.channel };
  }

  /**
   * 修订 6 K6（落实 B1）：「强制用终端打开」——不等当前交接：作废当前交接（epoch+1），
   *
   * 交接卡死、来源停不下、反复失败时的最后出口，入口常驻。
   * 与串行锁的关系（等价互斥）：它不排在前一个操作后面（要能打断卡住的交接，前一个操作醒来见代号已变即停手），
   * 但之后进串行锁的操作都排在它后面；交接入口见 forcing 直接回 busy。
   * @param {string} sessionId
   * @param {{cols?:number, rows?:number}} [o]
   */
  forceTerminal(sessionId, { cols = null, rows = null } = {}) {
    const st = this.states.get(sessionId);
    if (st?.binding) return Promise.resolve({ ok: false, busy: true, error: '正在保存会话，请稍后再切换' });
    if (!st) return Promise.resolve({ ok: false, error: '会话不在通道控制下' });
    if (st.forcing) return st.forcing;
    const denied = this._terminalRequestError(st);
    if (denied) return Promise.resolve(denied);
    st.lastForce = { cols, rows };
    this._clearDeferred(st, 'forced');
    st.forcing = this._forceTerminal(st, { cols, rows }).finally(() => { st.forcing = null; });
    this._fenceAfter(sessionId, st.forcing);
    return st.forcing;
  }

  // 让之后进串行锁的操作排在 p 之后（p 本身不等前面的操作）。
  _fenceAfter(sessionId, p) {
    const prev = this.locks.get(sessionId) || Promise.resolve();
    this.pendingOps.set(sessionId, (this.pendingOps.get(sessionId) || 0) + 1);
    const done = () => { const n = (this.pendingOps.get(sessionId) || 1) - 1; if (n > 0) this.pendingOps.set(sessionId, n); else this.pendingOps.delete(sessionId); };
    Promise.resolve(p).then(done, done);
    const tail = Promise.allSettled([prev, p]).then(() => {});
    this.locks.set(sessionId, tail);
    tail.then(() => { if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId); });
  }

  async _forceTerminal(st, { cols, rows }) {
    const started = this.now();
    const ctx = this._ctx(st);
    const from = st.channel;
    st.epoch += 1;
    let live = this._token(st, ctx);
    st.phase = 'handing-off';
    st.handoffTo = 'pty';
    this._step(st, 1, 3, 3, '正在强制用终端打开');
    this._diag(st, 'force-terminal', { from });
    // 1. 停当前一切：交给适配器 forceStop（缺省 _defaultForceStop：只碰 killablePids 的进程树快照，共享宿主永不结束）。
    const { killable, shared } = this._channelPids(st);
    // 与正常冷接一致，开始即落盘交接标记（只含本会话独占 PID；共享宿主只记作归属核对），中途崩溃后重启能识别「上次强制没走完」。
    const pidMark = { force: true, pids: killable, ...(shared ? { sharedHostPid: shared } : {}) };
    try { this._persistHandoff(st, from, 'pty', 'handing-off', pidMark); }
    catch { return { ok: false, error: st.reason, fencePersistFailed: true, channel: null }; }
    let stopped;
    try {
      const o = { from, timeoutMs: this.limits.forceStopMs };
      stopped = await withTimeout(Promise.resolve(typeof st.adapter.forceStop === 'function' ? st.adapter.forceStop(ctx, o) : this._defaultForceStop(st, ctx, o)), this.limits.forceStopMs * 3, '强制停止超时');
    } catch (error) {
      // 抛错 / 超时：来源是否停下说不清，一律不算已退出（待发箱不自动补发）。
      this._diag(st, 'force-stop-failed', { error: error.message });
      stopped = { sourceConfirmedStopped: false, resultUnknown: true, failed: true, error: error.message };
    }
    // 停的过程中会话已关闭：不抢写锁、不起终端（关闭时写锁已释放）。
    if (!live()) return this._forceGone(st, from);
    const sourceExited = this._sourceConfirmed(st, stopped);
    if (!sourceExited) this._diag(st, 'force-stop-unconfirmed', { resultUnknown: !!stopped?.resultUnknown, failed: !!stopped?.failed });
    // 收回后「结构化侧那一轮没收尾」的阻塞由这次强制停止接手（已 abort），不再挡待发箱；没确认停下的照旧交人核对。
    this._clearReturnUnsettled(st, 'forced');
    // 2. 写权直接交给终端（force：不论当前持有方是谁，同一 Hub 内），先落盘再起终端。
    try { this._commitFence(st, 'pty', { force: true }); }
    catch (error) {
      if (error.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true, channel: null };
      st.phase = 'failed'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      st.reason = `强制用终端打开没有成功：${error.message}。可以再点一次「强制用终端打开」`;
      this._emit(st);
      return { ok: false, error: st.reason, channel: null };
    }
    // 写权已换代：标记带上新 fence；写不进去不起终端。
    try { this._persistHandoff(st, from, 'pty', 'handing-off', pidMark); }
    catch { return { ok: false, error: st.reason, fencePersistFailed: true, channel: null }; }
    this._step(st, 2, 3, 3, '正在强制用终端打开');
    try {
      const startMs = Math.max(this.limits.forceStartMs, Number(st.adapter.forceStartTimeoutMs) || 0);
      await withTimeout(st.adapter.startPty(ctx, { resumeId: st.adapter.nativeId(ctx.info), attach: false, cols, rows, force: true }), startMs, `终端 ${startMs / 1000} 秒内没起来`);
      if (!live()) throw Object.assign(new Error('强制打开已被取代'), { code: 'SUPERSEDED' });
      this._bindAfterStart(st);
      this._step(st, 3, 3, 0, '正在强制用终端打开');
      const readyMs = this._timeouts(st).ptyReadyTimeoutMs;
      await this._readyWithPrelude(st, ctx, 'pty', readyMs, `终端 ${Math.round(readyMs / 1000)} 秒内未就绪`);
      if (!live()) throw Object.assign(new Error('强制打开已被取代'), { code: 'SUPERSEDED' });
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !live()) return this._forceGone(st, from);
      // 超时即作废代号：迟到起来的终端由宿主按 ctx.channelToken 自己停掉。
      if (error.code === 'TIMEOUT') { st.epoch += 1; live = this._liveCheck(st); this._diag(st, 'timeout-cancel', { to: 'pty', force: true }); }
      st.phase = 'failed'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      st.reason = `强制用终端打开没有成功：${error.message}。可以再点一次「强制用终端打开」`;
      // 失败时保留交接标记：Hub 若在这之后重启，register 会按「上次交接没有完成」恢复。
      this._diag(st, 'force-terminal-failed', { error: error.message, ms: this.now() - started });
      this._emit(st);
      return { ok: false, error: st.reason, channel: 'pty' };
    }
    st.phase = 'active'; st.manual = true; st.auto = false; st.reason = null; st.needsTerminal = null;
    st.carried = this._carried(ctx);
    st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    this._diag(st, 'force-terminal-done', { from, ms: this.now() - started, sourceExited });
    this._emit(st);
    st.accepted?.clear(); // 强制打开终端：结构化写入方已停或被取代（复审 Antigravity P1-2）
    await this._flush(st, { sourceExited });
    return { ok: true, channel: 'pty' };
  }

  // 强制出口途中会话已关闭（或被更新的操作取代）：不再改状态。
  _forceGone(st, from) {
    this._diag(st, 'force-terminal-superseded', { from, closed: !!st.closed });
    return { ok: false, superseded: true, error: st.closed ? '会话已关闭' : '强制打开已被取代', channel: st.channel };
  }

  async _rollback(st, from, to, sourceStopped, error, live, options) {
    st.step = 0; st.stepTotal = 0; st.stepDetail = null;
    try { return await this._rollbackInner(st, from, to, sourceStopped, error, live, options); }
    finally { if (live()) this.host.persistHandoff?.(st.sessionId, null); }
  }

  async _rollbackInner(st, from, to, sourceStopped, error, live, { background = false } = {}) {
    // 退回原来的方式后会话照常能用：不报错、不弹窗（quiet），原始原因放悬停说明和诊断日志（2026-12-29 用户定）。
    // 例外：不先处理就打不开的，原因照说、照弹；用户主动点「收起」没成也要有一句；离开后的自动收起没成不提示。
    const quiet = !needsUser(error);
    const settled = () => {
      let offline = false;
      if (to !== 'structured' && !sourceStopped) { try { offline = !!this.host.isChannelDead?.(st.sessionId); } catch { offline = true; } }
      st.reason = !quiet ? error.message : to === 'structured' ? (background ? null : NOT_RETURNED_REASON)
        : offline ? NOT_OPENED_OFFLINE_REASON : NOT_OPENED_REASON;
      st.reasonDetail = quiet && st.reason ? error.message : null;
    };
    if (!live()) return this._superseded(st, error, from);
    if (!sourceStopped) {
      st.phase = 'active'; st.channel = from;
      settled();
      this._restartTerminalKeep(st);
      this._emit(st);
      // 留在真实终端，卡片排队的话不再扣着——改送进终端。
      if (from === 'pty') this._releaseCardQueue(st, { error: error.message });
      return { ok: false, error: error.message, channel: from, ...(quiet ? { quiet: true } : {}) };
    }
    const ctx = this._ctx(st);
    ctx.channelToken = live;
    const check = () => { if (!live()) throw Object.assign(new Error('回滚已被取代'), { code: 'SUPERSEDED' }); };
    try {
      // 来源在交接第 3 步已停（sourceStopped），补发条件沿用那次停止的结论；这里再停目标只为不留第二个写入方。
      if (st.channel === to) {
        try { await withTimeout(Promise.resolve(to === 'structured' ? st.adapter.stopStructured(ctx) : st.adapter.stopPty(ctx)), this.limits.stopMs, '目标通道没停下'); } catch {}
      }
      check();
      this._commitFence(st, from);
      // 终端已停，当前在接回原卡片。复用原地重连的计时，不再展示终端的最后一次进度。
      if (from === 'structured' && st.phase === 'handing-off') {
        st.handoffTo = from;
        st.reconnectProgress = { epoch: st.epoch, at: this.now() };
        this._emit(st);
        check();
      }
      const resumeId = st.adapter.nativeId(ctx.info);
      const limits = this._timeouts(st);
      const backMs = from === 'pty' ? limits.ptyReadyTimeoutMs : limits.structuredReadyTimeoutMs;
      const startMs = Math.max(this.limits.rollbackStartMs, backMs);
      if (from === 'structured') await withTimeout(st.adapter.startStructured(ctx, { resumeId }), startMs, '来源通道没能重新拉起');
      else await withTimeout(st.adapter.startPty(ctx, { resumeId, attach: false }), startMs, '来源通道没能重新拉起');
      check();
      await this._readyWithPrelude(st, ctx, from, backMs, `来源通道 ${Math.round(backMs / 1000)} 秒内未就绪`);
      check();
      this._bindAfterStart(st);
      st.phase = 'active';
      settled();
      this._setChannel(st);
      this._restartTerminalKeep(st);
      // 交回结构化没成、回到真实终端——交回前后进队的卡片话统一改送进终端，下面的冲刷按先后顺序发出。
      if (from === 'pty' && to === 'structured') this._cardQueueToTerminal(st, { error: error.message });
      this._emit(st);
      // 共享家族：只有确认停下的才自动补发（交接第 3 步的停止结论由 _cold 记在 st.lastStopConfirmed）。
      await this._flush(st, { sourceExited: st.lastStopConfirmed === true });
      return { ok: false, error: error.message, channel: from, ...(quiet ? { quiet: true } : {}) };
    } catch (again) {
      if (again.code === 'SUPERSEDED' || !live()) return this._superseded(st, again, from);
      if (again.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true, channel: null };
      // 回滚的启动 / 就绪超时也作废代号：迟到起来的进程由宿主自己停掉。
      if (again.code === 'TIMEOUT') { st.epoch += 1; this._diag(st, 'timeout-cancel', { to: from, rollback: true }); }
      st.phase = 'failed';
      st.reason = `${error.message}；原来的方式也没能恢复：${again.message}。可以在「后台」菜单里点「强制用终端打开」`;
      this._diag(st, 'failed-hard', { error: again.message });
      this._emit(st);
      return { ok: false, error: st.reason, channel: null, failed: true };
    }
  }

  async _hotAttach(st, reason) {
    const ctx = this._ctx(st);
    const started = this.now();
    let live = () => true;
    try {
      st.phase = 'handing-off';
      st.handoffTo = 'pty-attached';
      st.epoch += 1;
      live = this._token(st, ctx);
      const hotMs = this._timeouts(st).hotBudgetMs;
      const bounded = this._budgeted(st, started + hotMs, hotMs);
      this._persistHandoff(st, 'structured', 'pty-attached');
      this._diag(st, 'hot-started', { budgetMs: hotMs });
      this._step(st, 1, HOT_STEPS, ETA_SEC.hot, reason);
      this._commitFence(st, 'pty-attached');
      this._step(st, 2, HOT_STEPS, ETA_SEC.hot, reason);
      await bounded(st.adapter.startPty(ctx, { resumeId: st.adapter.nativeId(ctx.info), attach: true }), hotMs, '终端没挂上');
      this._diag(st, 'hot-launch-returned', { elapsedMs: this.now() - started });
      this._step(st, 3, HOT_STEPS, ETA_SEC.hot, reason);
      const attachReadyMs = Math.max(15000, hotMs);
      await bounded(this._readyWithPrelude(st, ctx, 'pty-attached', attachReadyMs, `终端 ${Math.round(attachReadyMs / 1000)} 秒内未挂上`, { deadline: started + hotMs, startedAt: started }), attachReadyMs, `终端 ${Math.round(attachReadyMs / 1000)} 秒内未挂上`);
      st.phase = 'active'; st.manual = true; st.reason = null; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      // W-B：挂接的收起改由「离开终端满 3 分钟」决定（_watchTerminalKeep），不再按 5 分钟无按键。
      this._watchTerminalKeep(st);
      st.needsTerminal = null;
      this._setChannel(st);
      // 挂接期间重启 Hub 要能核对：记下本会话独占 PID（TUI 等）与共享宿主 PID（只作归属核对）（phase=attached）。
      const { killable, shared } = this._channelPids(st);
      this.host.persistHandoff?.(st.sessionId, { phase: 'attached', from: 'structured', to: 'pty-attached', epoch: st.epoch,
        fence: st.fence, pids: killable, sharedHostPid: shared });
      this._diag(st, 'done', { from: 'structured', to: 'pty-attached', ms: this.now() - started });
      // 交接期间进了待发箱的话（含 structured-dead），挂上后立即核对放行——终端开着时卡片的话照常发
      // （写入经 TUI 时打进 TUI），不等下次交回；这一轮在跑则排到本轮结束。
      if (st.outbox.pendingCount() > 0) {
        await this._flush(st, { sourceExited: false });
        if (st.outbox.pendingCount() > 0) this._watchAttachedRelease(st);
      }
      this._emit(st);
      return { ok: true, channel: 'pty-attached' };
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !live()) return this._superseded(st, error, 'pty-attached');
      if (error.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true, hotAttachFailed: true };
      // 评审 N2：挂接超时也真取消——迟到挂上的终端由宿主按作废的代号自己摘掉。
      if (error.code === 'HANDOFF_TIMEOUT' || error.code === 'TIMEOUT') { st.epoch += 1; this._diag(st, 'timeout-cancel', { to: 'pty-attached', step: st.step }); }
      const cleanup = this._liveCheck(st);
      try { await withTimeout(Promise.resolve(st.adapter.stopPty(ctx, { attach: true })), this.limits.stopMs, '终端没摘下'); } catch {}
      if (!cleanup()) return this._superseded(st, error, 'pty-attached');
      try { this._commitFence(st, 'structured'); }
      catch (again) {
        if (again.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true, hotAttachFailed: true };
        // 写权没能交回结构化：进 failed（不退回旧 fence——旧 fence 已被换代，退回去之后的提交都会被拒）。
        st.phase = 'failed'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
        st.reason = `终端没挂上（${error.message}），写权也没能交回卡片（${again.message}）。可以在「后台」菜单里点「强制用终端打开」`;
        this._emit(st);
        return { ok: false, error: st.reason, failed: true, hotAttachFailed: true };
      }
      st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._emit(st);
      return { ok: false, error: error.message, hotAttachFailed: true,
        ...(typeof error.turnActive === 'boolean' ? { turnActive: error.turnActive } : {}),
        ...(typeof error.coldFallbackAllowed === 'boolean' ? { coldFallbackAllowed: error.coldFallbackAllowed } : {}) };
    }
  }

  /**
   * 设计 v2.1 R1（serverSerialized）：打开真实终端 = 给 serve 挂第二个客户端。不切 fence、不冻结输入、不进待发箱：
   * phase 保持 active，卡片发话照常直发结构化侧；进度用 attaching 显示。超时即作废挂接代号，迟到挂上的 TUI 由宿主自己摘掉。
   */
  async _attachShared(st, reason) {
    const ctx = this._ctx(st);
    const started = this.now();
    const epoch = st.epoch, fence = st.fence;
    const token = Symbol('attach');
    st.attachToken = token;
    const live = () => this.states.get(st.sessionId) === st && !st.closed && st.epoch === epoch && st.attachToken === token;
    ctx.channelToken = live;
    st.attaching = { at: started };
    // 与热挂接同一口径：起 TUI 与等就绪共用适配器声明的挂接总时限（hotAttachTimeoutMs）。
    const hotMs = this._timeouts(st).hotBudgetMs;
    const attachReadyMs = Math.max(15000, hotMs);
    const deadline = started + hotMs;
    const left = () => Math.max(1, deadline - this.now());
    this._diag(st, 'attach-shared-started', { budgetMs: hotMs });
    this._step(st, 1, HOT_STEPS, ETA_SEC.hot, reason);
    try {
      await withTimeout(st.adapter.startPty(ctx, { resumeId: st.adapter.nativeId(ctx.info), attach: true }), left(), '终端没挂上');
      if (!live()) throw Object.assign(new Error('挂接已被取代'), { code: 'SUPERSEDED' });
      this._step(st, 2, HOT_STEPS, ETA_SEC.hot, reason);
      await withTimeout(this._readyWithPrelude(st, ctx, 'pty-attached', attachReadyMs, `终端 ${Math.round(hotMs / 1000)} 秒内未挂上`,
        { deadline, startedAt: started }), left(), `终端 ${Math.round(hotMs / 1000)} 秒内未挂上`);
      if (!live()) throw Object.assign(new Error('挂接已被取代'), { code: 'SUPERSEDED' });
      st.attaching = null; st.attachToken = null;
      st.channel = 'pty-attached'; st.manual = true; st.reason = null; st.needsTerminal = null;
      st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this._watchTerminalKeep(st);
      this._setChannel(st);
      this._diag(st, 'done', { from: 'structured', to: 'pty-attached', shared: true, fence, ms: this.now() - started });
      this._emit(st);
      return { ok: true, channel: 'pty-attached' };
    } catch (error) {
      const superseded = error.code === 'SUPERSEDED' || !live();
      if (st.attachToken === token) st.attachToken = null; // 作废挂接代号：迟到挂上的 TUI 由宿主自己摘掉
      st.attaching = null;
      if (!superseded) {
        try { await withTimeout(Promise.resolve(st.adapter.stopPty(ctx, { attach: true, attachedOnly: true })), this.limits.stopMs, '终端没摘下'); } catch {}
      }
      if (this.states.get(st.sessionId) === st && st.epoch === epoch) { st.step = 0; st.stepTotal = 0; st.stepDetail = null; this._emit(st); }
      this._diag(st, 'attach-shared-failed', { error: error.message, superseded });
      if (superseded) return { ok: false, superseded: true, error: error.message, channel: st.channel };
      return { ok: false, error: error.message, hotAttachFailed: true,
        ...(typeof error.turnActive === 'boolean' ? { turnActive: error.turnActive } : {}),
        ...(typeof error.coldFallbackAllowed === 'boolean' ? { coldFallbackAllowed: error.coldFallbackAllowed } : {}) };
    }
  }

  /** serverSerialized 的收回 = 只结束 TUI 客户端（独占 PID）；不切 fence、不等回合、不挡待发箱。 */
  async _detachShared(st, { interrupt = false } = {}) {
    const ctx = this._ctx(st);
    const epoch = st.epoch;
    try {
      await withTimeout(Promise.resolve(st.adapter.stopPty(ctx, interrupt ? { attach: true, interrupt: true } : { attach: true })),
        this.limits.stopMs, `终端进程未在 ${Math.round(this.limits.stopMs / 1000)} 秒内退出`);
    } catch (error) {
      if (this.states.get(st.sessionId) === st && st.epoch === epoch) { st.reason = '终端没能关掉：' + error.message; this._emit(st); }
      this._diag(st, 'detach-shared-failed', { error: error.message });
      return { ok: false, error: error.message };
    }
    if (this.states.get(st.sessionId) !== st || st.epoch !== epoch || st.channel !== 'pty-attached') return { ok: false, superseded: true, channel: st.channel };
    st.channel = 'structured'; st.manual = false; st.reason = null;
    this._stopAttachedRelease(st);
    this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null;
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    this._diag(st, 'done', { from: 'pty-attached', to: 'structured', shared: true });
    this._emit(st);
    return { ok: true, channel: 'structured' };
  }

  // 「立即交回」才 interrupt:true（适配器先打断远端回合、清掉终端审批再销毁 TUI）；默认交回不打断。
  async _detach(st, { interrupt = false } = {}) {
    const ctx = this._ctx(st);
    let live = () => true;
    try {
      st.phase = 'handing-off';
      st.handoffTo = 'structured';
      st.epoch += 1;
      live = this._token(st, ctx);
      this._persistHandoff(st, 'pty-attached', 'structured');
      this._step(st, 1, 2, 0, null);
      const stopped = await withTimeout(st.adapter.stopPty(ctx, interrupt ? { attach: true, interrupt: true } : { attach: true }), this.limits.stopMs, `终端进程未在 ${Math.round(this.limits.stopMs / 1000)} 秒内退出`);
      if (!live()) throw Object.assign(new Error('交回已被取代'), { code: 'SUPERSEDED' }); // 评审 N1
      // 适配器发现终端里有待确认审批时不杀 TUI，回 {notSent, deferUntilTurnEnd}（返回或抛出都认）→ 改走 K2 延后。
      if (stopped?.deferUntilTurnEnd) throw Object.assign(new Error(stopped.error || stopped.message || '终端里有待确认的审批'), { deferUntilTurnEnd: true });
      this._commitFence(st, 'structured');
      st.manual = false;
      this._stopAttachedRelease(st);
      this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null;
      // 结构化侧本会话回合还在跑：有界等它收尾（returnIdleTimeoutMs）再放行待发箱，免得卡片侧的话并进终端那一轮。
      // 等不到：不卡在交接中——回到结构化、标「结果不明」挡住待发箱（不补发），收尾后自动放行（评审 N5）。
      let unsettled = false;
      let busy = false;
      if (typeof st.adapter.remoteTurnActive === 'function') {
        try { busy = !!(await withTimeout(Promise.resolve(st.adapter.remoteTurnActive(ctx)), this.limits.probeMs, '读不到回合状态')); }
        catch { busy = true; }
      }
      if (!live()) throw Object.assign(new Error('交回已被取代'), { code: 'SUPERSEDED' });
      if (busy) {
        this._step(st, 2, 2, 0, '终端那一轮还在收尾');
        if (typeof st.adapter.waitRemoteTurnDone === 'function') {
          const idleMs = this._timeouts(st).returnIdleTimeoutMs;
          try { await withTimeout(st.adapter.waitRemoteTurnDone(ctx), idleMs, '终端那一轮没在时限内收尾'); }
          catch (error) { if (error.code !== 'TIMEOUT') throw error; unsettled = true; this._diag(st, 'return-idle-timeout', { idleMs }); }
        } else unsettled = true;
      } else this._step(st, 2, 2, 0, null);
      // 等远端回合收尾期间可能被「强制用终端打开」取代（epoch 已变），不能再改写它的状态。
      if (!live()) throw Object.assign(new Error('交回已被取代'), { code: 'SUPERSEDED' });
      st.phase = 'active'; st.reason = null;
      if (unsettled) this._markReturnUnsettled(st);
      // 热接时来源进程从没停过：判断不了的条目交给人，不自动补发。
      await this._flush(st, { sourceExited: false });
      st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._diag(st, 'done', { from: 'pty-attached', to: 'structured' });
      this._emit(st);
      return { ok: true, channel: 'structured' };
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !live()) return this._superseded(st, error, 'structured');
      if (error.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true };
      if (error.deferUntilTurnEnd && !interrupt) {
        st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
        this._persistHandoff(st, 'pty-attached', 'structured', 'attached', null, { strict: false });
        return this._defer(st, 'structured', null, { why: 'terminal-approval' });
      }
      // 停 TUI 超时也作废代号：迟到的退出 / 启动不再算数。
      if (error.code === 'TIMEOUT') { st.epoch += 1; live = this._liveCheck(st); this._diag(st, 'timeout-cancel', { to: 'structured', detach: true }); }
      const forced = await this._detachAfterError(st, ctx, error, live);
      if (forced) return forced;
      if (!live()) return this._superseded(st, error, 'structured');
      st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null; st.reason = '回到卡片失败：' + error.message;
      this._persistHandoff(st, 'pty-attached', 'structured', 'attached', null, { strict: false });
      this._emit(st);
      return { ok: false, error: error.message };
    }
  }

  // 热挂接的终端只是挂在结构化服务上的客户端。收起时出错（如新建还没发过话的
  // 会话没有 rollout，回查报 list_turns 不支持）不留在半挂 / 交接中：尽力结束 TUI、解除挂接标记，TUI 确实没了就照样
  // 回到结构化（结构化服务一直活着）。TUI 还活着才保留原来的失败提示。
  async _detachAfterError(st, ctx, error, live) {
    const attachedNow = () => this._channelPids(st).attached;
    // 只停仍挂着的 TUI（attachedOnly：宿主找不到挂接句柄就什么都不停，绝不落到停结构化服务 / 共享宿主）。
    if (attachedNow()) {
      try { await withTimeout(Promise.resolve(ctx.stopPty?.(null, { attachedOnly: true })), this.limits.forceStopMs, 'TUI 未退出'); } catch {}
    }
    if (!live() || this.states.get(st.sessionId) !== st) return null;
    if (attachedNow()) return null;
    // 结构化服务必须仍在线才算回到结构化；否则保留失败，交给原有兜底。
    let dead = false;
    try { dead = !!this.host.isChannelDead?.(st.sessionId); } catch { dead = true; }
    if (dead) return null;
    try { (ctx.structured || ctx.handle)?.setTerminalAttached?.(false); } catch {}
    if (st.channel !== 'structured') {
      try { this._commitFence(st, 'structured'); }
      catch (again) {
        if (again.code === 'FENCE_PERSIST') return { ok: false, error: st.reason, fencePersistFailed: true };
        return null;
      }
    }
    st.manual = false; st.phase = 'active'; st.reason = null;
    st.step = 0; st.stepTotal = 0; st.stepDetail = null;
    this._stopAttachedRelease(st);
    this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null;
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    this._diag(st, 'detach-forced', { error: error.message });
    await this._flush(st, { sourceExited: false }).catch(() => {});
    this._emit(st);
    return { ok: true, channel: 'structured', forced: true, warning: error.message };
  }

  // 合同：遮挡可能晚出现。ready 期间持续调用 prelude，之后在总预算内最多再监视 2 秒；
  // ctx.preludeAttempts 记累计按键次数；同一种遮挡按 action.maxRetries（缺省 3）封顶，间隔 action.delayMs。
  async _readyWithPrelude(st, ctx, channel, timeoutMs, message, { deadline = Infinity, startedAt = this.now() } = {}) {
    if (channel === 'structured') return withTimeout(st.adapter.ready(ctx, channel), timeoutMs, message);
    st.prelude = { counts: new Map(), lastAt: 0 };
    ctx.preludeAttempts = 0;
    // 修订 6 K3：控制器是唯一按键人；适配器的 ready / waitPtyReady 见到这个标记只判就绪。
    const managedBefore = ctx.preludeManaged;
    ctx.preludeManaged = true;
    let stop = false, stopPoll = null;
    const watch = (async () => { while (!stop) {
      this._preludeOnce(st, ctx);
      await new Promise(resolve => {
        const timer = setTimeout(() => { stopPoll = null; resolve(); }, PRELUDE_POLL_MS);
        stopPoll = () => { clearTimeout(timer); stopPoll = null; resolve(); };
      });
    } })();
    const started = this.now();
    try {
      try { await withTimeout(st.adapter.ready(ctx, channel), timeoutMs, message); } catch (error) {
        // #2314：就绪失败时留下当时屏幕末尾约 12 行（截断 600 字），远程才能定因。只写本机诊断，不进一键反馈。
        let screenTail = '';
        try { screenTail = String(ctx.screenText?.({ lastLines: 12 }) || '').slice(-600); } catch { screenTail = ''; }
        const failedAt = this.now();
        this._diag(st, 'terminal-ready-failed', { channel, waitMs: failedAt - started, elapsedMs: failedAt - startedAt,
          error: String(error?.message || error).slice(0, 200), screenTail });
        throw error;
      }
      const readyAt = this.now();
      this._diag(st, 'terminal-ready', { channel, waitMs: readyAt - started, elapsedMs: readyAt - startedAt,
        remainingMs: Number.isFinite(deadline) ? Math.max(0, deadline - readyAt) : null });
      // Extra late-overlay observation must not close a terminal already ready
      // within the hard hot-handoff deadline. Keep the normal two seconds when
      // budget permits, leaving one polling interval for the final handoff.
      const until = Math.min(readyAt + PRELUDE_AFTER_READY_MS, deadline - PRELUDE_POLL_MS);
      while (this.now() < until) await sleep(Math.min(PRELUDE_POLL_MS, Math.max(0, until - this.now())));
      this._preludeOnce(st, ctx);
      this._diag(st, 'prelude-observed', { channel, ms: this.now() - readyAt, elapsedMs: this.now() - startedAt });
    } finally { stop = true; stopPoll?.(); await watch; ctx.preludeManaged = managedBefore; }
  }

  _preludeOnce(st, ctx) {
    let action = null;
    // 适配器声明 screenLines 时按它读屏（引导页整页才认得出），否则沿用默认末尾 12 行。
    try { action = st.adapter.prelude(String(ctx.screenText?.(st.adapter.screenLines ? { lastLines: st.adapter.screenLines } : undefined) || '')); } catch { action = null; }
    // 出现过不可代按的画面（如服务条款页）后，本次交接剩余按键一律作废，排队的回车不落到条款页上。
    if (action?.blocked && !st.prelude.blockedAt) { st.prelude.blockedAt = this.now(); this._diag(st, 'prelude-blocked', { reason: action.reason || null }); }
    if (st.prelude.blockedAt || !action?.keys) return;
    const now = this.now();
    if (now - st.prelude.lastAt < (action.delayMs ?? PRELUDE_GAP_MS)) return;
    const key = String(action.id || action.keys);
    const used = st.prelude.counts.get(key) || 0;
    const max = action.maxRetries ?? PRELUDE_TRIES;
    // 有屏幕的真实 PTY：次数按句柄记在 screen（同一终端多次 ready 共用预算，新终端清零）；否则用本次的计数表。
    let allowed = null;
    try { allowed = typeof ctx.consumePreludeRetry === 'function' ? ctx.consumePreludeRetry(key, max) : null; } catch { allowed = null; }
    if (allowed === false || (allowed == null && used >= max)) return;
    // 画面每变一次就换一个 id 的遮挡（引导页），另按 budgetKey 封顶本次交接的总按键数。
    const budget = action.budgetKey ? 'budget:' + action.budgetKey : null;
    if (budget && (st.prelude.counts.get(budget) || 0) >= (action.budgetMax ?? PRELUDE_TRIES)) return;
    try { ctx.writeRaw?.(action.keys); } catch {}
    if (budget) st.prelude.counts.set(budget, (st.prelude.counts.get(budget) || 0) + 1);
    st.prelude.counts.set(key, used + 1);
    st.prelude.lastAt = now;
    ctx.preludeAttempts = (ctx.preludeAttempts || 0) + 1;
    this._diag(st, 'prelude', { key: key.slice(0, 20), try: used + 1, total: ctx.preludeAttempts });
  }

  async _tail(st, ctx, since) {
    try {
      const tail = await withTimeout(st.adapter.transcriptTail(ctx, since === undefined ? {} : { since, cursor: since }), 5000, '读取会话记录超时');
      // 统一形状：messages:[{id,text,ts,clientSubmissionId,sourceIndex}]；也接受 userEntries / userTexts。
      const userEntries = Array.isArray(tail?.messages)
        ? tail.messages.map(m => ({ id: m.id || null, text: m.text, at: Number(m.ts) || null,
          clientSubmissionId: m.clientSubmissionId || null, pos: m.sourceIndex ?? null }))
        : Array.isArray(tail?.userEntries) ? tail.userEntries
          : Array.isArray(tail?.userTexts) ? tail.userTexts.map(text => ({ text })) : null;
      // complete：适配器确认这段记录读全了（没有截断、没有正在写的半行）。缺省视为不完整。
      return { userEntries, danglingTool: tail?.danglingTool || null, complete: tail?.complete === true && !!userEntries };
    } catch (error) {
      this._diag(st, 'tail-failed', { error: error.message });
      return { userEntries: null, danglingTool: null, complete: false };
    }
  }

  // 修订 3 B3：「结果不明」只在三条同时成立时标：退出前回合在跑（running / submitting）、尾部有工具没返回、没有正常终态。
  // 第三条由适配器的 danglingTool 判定（有终态事件就不报 danglingTool）。修订 4 第 5 条：带 unknownId + epoch。
  _markUnknown(st, tool, turnWasActive = true) {
    if (!tool || !turnWasActive) return;
    if (isReadOnlyTool(tool)) { this._diag(st, 'dangling-read-only', { name: tool.name || null }); return; }
    st.unknownTool = { id: tool.id || null, name: tool.name || '工具', unknownId: require('crypto').randomUUID(), epoch: st.epoch };
    this._diag(st, 'unknown-tool', st.unknownTool);
  }

  /**
   * 核对并放行待发箱。
   *   - 结果不明（阻塞态）：只核对，不放行；
   *   - sent：游标之后找到 → confirmed；没找到且来源进程树已确认退出、补发次数没用完 → 补发 1 次；
   *     其余（读不到记录、来源还活着、次数用完）→ unsure，交给人；
   *   - pending：按序发出。
   * @param {{sourceExited:boolean}} o
   */
  async _flush(st, opts = {}) {
    // 重放期间终端原始按键一律拒收（inputGate），免得手打的字插进正在分块粘贴的那句中间。
    st.replaying = true;
    try { return await this._flushInner(st, opts); }
    finally { st.replaying = false; }
  }

  async _flushInner(st, { sourceExited = false } = {}) {
    const ctx = this._ctx(st);
    const sent = st.outbox.list().filter(e => e.state === 'sent');
    if (sent.length) {
      const bySince = new Map();
      for (const e of sent) {
        const k = JSON.stringify(e.cursor ?? null);
        if (!bySince.has(k)) bySince.set(k, e.cursor == null ? { userEntries: null, complete: false } : await this._tail(st, ctx, e.cursor));
      }
      // 修订 4 第 7 条：一条证据只能被一个条目消费，按发出顺序串行对账。
      const used = new Set();
      for (const e of sent.sort((a, b) => (a.sentAt || 0) - (b.sentAt || 0))) {
        const tail = bySince.get(JSON.stringify(e.cursor ?? null));
        const verdict = Outbox.judge(e, tail.userEntries, used, { cleanText: this.host.cleanUserText });
        if (verdict === 'confirmed') {
          st.outbox.markConfirmed(e.id);
          st.accepted?.delete(e.id);
          if (st.settleOnEcho?.delete(e.id)) this._settled(st, e, 'delivered', { ok: true, sendStatus: 'ok', lateConfirmed: true });
        }
        // 写入方亲口收下了（原生排队 / 插话），只是这一轮还没结束、会话记录里还没有：来源活着就继续等回显
        // （回显时 confirmSubmitted 结清），不打扰用户；来源死了才按下面的规则补发或交给人。
        else if (st.accepted?.has(e.id) && !sourceExited) this._diag(st, 'awaiting-echo', { id: e.id, accepted: st.accepted.get(e.id).via, verdict });
        // 自动补发只限「来源确认已死 + 对账完整 + 确实缺这一条」；其余交给人。
        else if (verdict === 'missing' && sourceExited && tail.complete === true && (e.replayCount || 0) < MAX_REPLAYS
            && autoReplayAllowed(e)) {
          st.outbox.markReplayDue(e.id); // 退回 pending，下面按序补发（计一次补发）
        } else {
          st.outbox.markUnsure(e.id);
          this._diag(st, 'unsure', { id: e.id, verdict, replayCount: e.replayCount || 0, sourceExited });
        }
      }
    }
    if (st.unknownTool) { this._emit(st); return; }
    let cardDefer = false;
    for (const e of st.outbox.list().filter(x => x.state === 'pending').sort((a, b) => a.createdAt - b.createdAt)) {
      // 待发箱回放不经 submit——旧版本排进来的破坏性斜杠命令在这里同样拦下，撤下并如实结算「没执行」。
      const blocked = this._slashBlocked(st, e.text);
      if (blocked) {
        const r = { ok: false, notSent: true, blocked: true, error: 'slash-blocked', message: blocked };
        st.outbox.remove(e.id);
        this._diag(st, 'release-blocked', { id: e.id, source: e.source });
        this._settleWaiter(st, e.id, r);
        this._settled(st, e, 'not-sent', r);
        continue;
      }
      // 真实终端开着（或挂接期间写入经 TUI）：卡片里发的改送进终端；写入方是结构化 / 经结构化发的热挂接：不发，撤下并报「需要在终端里做」。
      if (st.phase === 'active' && !this._rejectReason(st) && this._unsupportedInStructured(st, e.text, e.source, e.payload)) {
        if ((st.channel === 'pty' || this._terminalWrites(st)) && e.payload?.viewOrigin === 'card') {
          st.outbox.note(e.id, { payload: { viewOrigin: 'terminal' } });
          e.payload = { ...(e.payload || {}), viewOrigin: 'terminal' };
        } else if (st.channel === 'structured' || (st.channel === 'pty-attached' && e.payload?.viewOrigin !== 'terminal' && !this._terminalWrites(st))) {
          const r = this._needsTerminalResult(st, e.text);
          st.outbox.remove(e.id);
          this._diag(st, 'release-needs-terminal', { id: e.id, source: e.source });
          this._settleWaiter(st, e.id, r);
          this._settled(st, e, 'not-sent', r);
          continue;
        }
      }
      let why = this._holdReason(st, e.source, e.payload) || (this._rejectReason(st) ? 'rejected' : null);
      if (why === 'attached-turn') this._watchAttachedRelease(st); // 被回合挡住的留着继续盯
      // 卡片里发、等终端这一轮结束交回再发的话——
      // 没登记「本轮结束后交回」（交接中排进来的）就补登记一次；登记过、交回却没成（回滚 / 被强制打开等）就改送进终端；
      // 不论哪种都不挡后面的消息（跳过它继续冲刷）。
      if (why === 'terminal-turn' && !this._rejectReason(st)) {
        if (st.phase !== 'active' || st.deferred?.to === 'structured') continue;
        st.cardDeferTried ||= new Set();
        if (!st.cardDeferTried.has(e.id)) { st.cardDeferTried.add(e.id); cardDefer = true; continue; }
        st.outbox.note(e.id, { payload: { viewOrigin: 'terminal' } });
        e.payload = { ...(e.payload || {}), viewOrigin: 'terminal' };
        st.reason = '没能回到卡片：排队的话已改送进真实终端';
        this._diag(st, 'card-queue-to-terminal', { count: 1, id: e.id, inFlush: true });
        why = null;
      }
      if (why) break;
      const replay = !!e.replayDue;
      // 评审 N1：挂接期间写入经 TUI——放行一律交给适配器 typeIntoTerminal（Hub 自身写入上下文），绝不调结构化提交。
      const typed = this._terminalWrites(st);
      // 再同步标为已发（认领）。撤回返回 true 的条目到这里一定不是 pending，绝不再投递。
      const epoch = st.epoch, fence = st.fence;
      st.inflightSends = (st.inflightSends || 0) + 1;
      let r, claimed = false;
      try {
        const cursor = await this._cursor(st);
        if (!this._sendStillValid(st, { epoch, fence })) { this._diag(st, 'release-stale', { id: e.id }); break; }
        if (st.outbox.get(e.id)?.state !== 'pending') { this._diag(st, 'release-skipped', { id: e.id }); continue; }
        // 认领（标「已发」）先落盘成功才投递：写不进去就停下这次冲刷，条目留在待发，等磁盘恢复后再放行，绝不盲发。
        try { claimed = st.outbox.markSent(e.id, { cursor }); }
        catch (error) { this._diag(st, 'outbox-write-failed', { id: e.id, error: error.message }); break; }
        if (!claimed) continue;
        st.accepted?.delete(e.id); st.settleOnEcho?.delete(e.id); // 补发 / 重发是新的一次尝试，上一次的标记不沿用
        this._diag(st, 'release', { id: e.id, replay, ...(typed ? { via: 'terminal' } : {}) });
        const opts = { ...(e.payload || {}), ...(e.clientSubmissionId ? { clientSubmissionId: e.clientSubmissionId } : {}) };
        if (typed) st.typing = true;
        let raw = null, timedOut = false;
        try {
          // 串行锁里的等待有上限：超时按「结果不明」留待核对（条目保持已发），锁照常释放。
          raw = Promise.resolve(hubDeliveries.run({ sessionId: st.sessionId }, () => (typed
            ? st.adapter.typeIntoTerminal(ctx, e.text, { source: e.source, options: opts, replay: true })
            : this.host.deliver(st.sessionId, e.text, { source: e.source, options: opts, replay: true }))));
          r = await withTimeout(raw, this.limits.deliverMs, '发送没有回音');
        }
        catch (error) {
          timedOut = error.code === 'TIMEOUT';
          r = timedOut ? { ok: false, unconfirmed: true, sendStatus: 'stuck', error: 'deliver-timeout', message: error.message } : { ok: false, error: error.message };
        }
        finally {
          if (typed && timedOut && raw) {
            // 超时只是不再等它；底层可能还在往 TUI 里打字——「Hub 正在打字」保持到它真正结束（最长 typingHoldMs），
            // 期间用户按键照旧被挡，不会插进正在粘贴的那句中间。
            const release = () => { if (st.typing === marker) { st.typing = false; this._emit(st); } };
            const marker = st.typing = { since: this.now() };
            raw.then(release, release);
            setTimeout(release, this.limits.typingHoldMs).unref?.();
          } else if (typed) st.typing = false;
        }
      } finally { st.inflightSends = Math.max(0, (st.inflightSends || 1) - 1); }
      if (okResult(r)) st.outbox.markConfirmed(e.id);
      // 放行后原生会话收进自己的排队 / 插话（复审 P1-2）：等回显再结算送达（confirmSubmitted 补发），这里不报「已送达」；
      // 等结果的调用方（群聊 / 组队）照旧拿到这次回执。
      else if (this._noteAccepted(st, e, r, true)) {
        this._settleWaiter(st, e.id, r);
        this._emit(st);
        if (typed) { if (st.outbox.pendingCount() > 0) this._watchAttachedRelease(st); break; }
        continue;
      }
      else if (r?.notSent) {
        // 打进 TUI 时被拒（输入框突然有了草稿、遮挡出现）：本人的话不丢，留在待发箱，等终端再次空闲时重来。
        if (typed && e.source === 'user') {
          st.outbox.markNotSent(e.id, { replay });
          this._diag(st, 'terminal-type-rejected', { id: e.id, error: r?.error || null });
          this._settleWaiter(st, e.id, { ok: true, queued: true, sendStatus: 'queued', outboxId: e.id, holdReason: 'attached-turn',
            message: '排队中 · 终端空闲后发送', notSentReason: r?.message || r?.error || null });
          this._watchAttachedRelease(st);
          break;
        }
        // 放行时被拒收。卡片里亲手打的话留在待发箱，下次放行再发；群聊 / 组队等有人在等结果的，
        // 如实结算「未发送」并撤下（否则 waitQueuedDelivery 永远等不到；撤下防止对方按失败处理后又被补发一遍）。
        if (e.source === 'user' && !st.waiters?.has(e.id)) { st.outbox.markNotSent(e.id, { replay }); break; }
        // 卡片发（终端空闲）先交回再发的那一句，交回后被拒收——不撤下、不丢：留在待发箱，
        // 回给界面「排队中」气泡（撤回 / 打断并立即发送可重发），说明没发出的原因。
        if (e.source === 'user' && st.cardHandbackIds?.has(e.id)) {
          st.outbox.markNotSent(e.id, { replay });
          st.cardHandbackIds.delete(e.id);
          this._diag(st, 'card-handback-rejected', { id: e.id, error: r?.error || null });
          this._settleWaiter(st, e.id, { ok: true, queued: true, sendStatus: 'queued', outboxId: e.id, holdReason: 'terminal-turn',
            message: '没发出 · 留在待发区，可撤回或点「打断并立即发送」重发', notSentReason: r?.message || r?.error || null });
          break;
        }
        st.outbox.remove(e.id);
        this._diag(st, 'release-not-sent', { id: e.id, source: e.source });
        this._settleWaiter(st, e.id, r);
        this._settled(st, e, 'not-sent', r);
        break;
      }
      else if (r?.userMessageId) st.outbox.note(e.id, { userMessageId: r.userMessageId });
      this._settleWaiter(st, e.id, r || { ok: false });
      this._settled(st, e, r?.notSent ? 'not-sent' : 'delivered', r || { ok: false });
      // 修订 4 第 4 条：「已排队」与「最终送达」两个回执分开；这是最终送达的那一个。
      try { this.emit('outbox-delivered', { sessionId: st.sessionId, outboxId: e.id, clientSubmissionId: e.clientSubmissionId || null,
        source: e.source, replay, result: { ok: r?.ok !== false, sendStatus: r?.sendStatus || null, unconfirmed: !!r?.unconfirmed, error: r?.error || null } }); } catch {}
      this._emit(st);
      // 打进 TUI 的一句会起一个回合：一次冲刷只放一句，后面的等这一轮结束、输入框再次为空（放行计时器继续盯）。
      if (typed) { if (st.outbox.pendingCount() > 0) this._watchAttachedRelease(st); break; }
    }
    if (cardDefer && this.states.get(st.sessionId) === st && this._cardQueued(st).length) this._defer(st, 'structured', null, { why: 'card-queued' });
    this._emit(st);
  }

  /**
   * 合同：撤回还没发出的排队条目（组队 / 群聊「停止」用，避免两本账各发一次）。
   * @returns {boolean} 撤下了返回 true；已发出 / 不存在返回 false
   */
  cancelQueued(sessionId, outboxId) {
    const st = this.states.get(sessionId);
    const e = st?.outbox.get(outboxId);
    if (!e || e.state !== 'pending') return false;
    st.outbox.drop(outboxId);
    this._diag(st, 'cancel-queued', { id: outboxId });
    // W-B：卡片排队的话都撤回了，就不再等本轮结束交回（终端照常开着）。
    if (st.deferred?.why === 'card-queued' && !this._cardQueued(st).length) this._clearDeferred(st, 'card-queue-empty');
    this._settleWaiter(st, outboxId, { ok: false, notSent: true, error: 'cancelled', message: '已撤回，未发送' });
    this._settled(st, e, 'dropped', { ok: false, error: 'cancelled' });
    this._emit(st);
    return true;
  }

  // 合同：待发箱条目最终结算时发一次 submission-settled。text 是条目原文：没发出时界面据此把原文放回输入框。
  _settled(st, e, outcome, result) {
    try {
      this.emit('submission-settled', { sessionId: st.sessionId, outboxId: e.id, clientSubmissionId: e.clientSubmissionId || null,
        outcome, result: result || null, text: typeof e.text === 'string' ? e.text : null });
    } catch (error) { this.logger.warn?.('[channel] submission-settled listener failed:', error.message); }
  }

  // ── 需要用户决定的事 ─────────────────────────────────────────────────────────

  /**
   * 结果不明：「已核对，继续」只解除阻塞，不替用户发话（修订 2 第 4 条）；「放弃这一步」同样解除阻塞。
   * 两者都放行待发箱；要不要让模型继续由用户自己打字决定。
   */
  async resolveUnknown(sessionId, action, { unknownId, epoch } = {}) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (!st) return { ok: false, error: '会话不在通道控制下' };
      if (!['continue', 'discard'].includes(action)) return { ok: false, error: '未知操作：' + action };
      if (!st.unknownTool) return { ok: false, stale: true, error: '这张卡已经处理过了' };
      // CAS：旧卡上的按钮一律失效。
      if (unknownId !== st.unknownTool.unknownId || (epoch != null && Number(epoch) !== st.unknownTool.epoch)) {
        return { ok: false, stale: true, error: '这张卡已过期，请看最新的提示' };
      }
      this._diag(st, 'resolve-unknown', { action, tool: st.unknownTool });
      st.unknownTool = null;
      this._emit(st);
      if (st.phase === 'active') await this._flush(st);
      return { ok: true };
    });
  }

  /** 「这句话可能没送到」：resend 回到待发箱按序发出；drop 不再发。 */
  async resolveUndelivered(sessionId, id, action) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (!st) return { ok: false, error: '会话不在通道控制下' };
      if (!['resend', 'drop'].includes(action)) return { ok: false, error: '未知操作：' + action };
      const e = st.outbox.get(id);
      if (!e || e.state !== 'unsure') return { ok: false, error: '这条已经处理过了' };
      this._diag(st, 'resolve-undelivered', { id, action });
      if (action === 'drop') {
        st.outbox.drop(id);
        this._settleWaiter(st, id, { ok: false, notSent: true, error: 'dropped', message: '用户选择不发' });
        this._settled(st, e, 'dropped', { ok: false, error: 'dropped' });
      }
      else st.outbox.requeue(id);
      this._emit(st);
      if (action === 'resend' && st.phase === 'active') await this._flush(st);
      return { ok: true };
    });
  }

  // ── 自动兜底 ───────────────────────────────────────────────────────────────

  /**
   * 结构化进程意外退出 / 断开。由宿主在 native exit / disconnected 时调用。
   * dead=true：调用方亲眼看到进程退出（状态字段可能还没来得及改），不再核对。
   */
  onStructuredExit(sessionId, { reason = '结构化进程退出', dead = false, pid = null } = {}) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      // serverSerialized 挂接态：卡片的话直发 serve，serve 退出同样要恢复（先摘下挂在旧 serve 上的 TUI，再重连）。
      const attachedServe = st && st.channel === 'pty-attached' && this._serverSerialized(st);
      if (!st || (st.channel !== 'structured' && !attachedServe) || st.phase !== 'active') return { ok: false, ignored: true };
      // 预期退出：重启进行中一律算预期；重启结束后只认重启前那个旧进程迟到的退出（新进程退出照常算故障）。
      const exp = st.expectedRestart;
      if (exp && exp.until > this.now() && (!exp.onlyPid || (pid && Number(pid) === exp.onlyPid))) {
        this._diag(st, 'structured-exit-expected', { reason, expected: exp.reason });
        return { ok: false, ignored: true, expected: exp.reason };
      }
      // 退出的不是当前写入方（交接 / 重连已经换上了新进程）：不算失败。通知不因控制器忙而丢弃，排队到这里再判断。
      if (pid && typeof this.host.currentPid === 'function' && this.host.currentPid(sessionId) !== pid) return { ok: false, ignored: true, replaced: true };
      // 排队期间已经重连好了（同一次断开触发了多次通知）：不再算一次失败。
      if (!dead && this.host.isChannelDead && !this.host.isChannelDead(sessionId)) return { ok: false, ignored: true, alive: true };
      const decision = this.policy.onStructuredFailure(sessionId, reason);
      this._diag(st, 'structured-exit', { reason, action: decision.action, attempt: decision.attempt });
      if (decision.action === 'reconnect') {
        if (await this._reconnect(st, reason)) return { ok: true, action: 'reconnect' };
        const again = this.policy.onStructuredFailure(sessionId, '重连失败：' + reason);
        if (again.action === 'reconnect') return { ok: false, action: 'reconnect' };
      }
      return this._takeover(sessionId, 'pty', { reason, auto: true });
    });
  }

  async _reconnect(st, reason) {
    st.accepted?.clear(); // 换了连接：旧连接收下的排队不再作为「已收下」的证据（复审 P1-1）
    const ctx = this._ctx(st);
    let live = () => true;
    const check = () => { if (!live()) throw Object.assign(new Error('重连已被取代'), { code: 'SUPERSEDED' }); };
    let restarting = false;
    try {
      st.phase = 'handing-off';
      st.handoffTo = 'structured';
      st.epoch += 1;
      live = this._token(st, ctx);
      st.reconnectProgress = { epoch: st.epoch, at: this.now() };
      const turnWasActive = !!(this.host.isTurnActive?.(st.sessionId) || this.host.wasTurnActive?.(st.sessionId));
      this._persistHandoff(st, 'structured', 'structured');
      if (st.channel === 'pty-attached') {
        // serverSerialized 挂接态下 serve 退出：挂在旧 serve 上的 TUI 已失联，先有界摘下，重连后回到结构化（用户可再挂）。
        try { await withTimeout(Promise.resolve(st.adapter.stopPty(ctx, { attach: true, attachedOnly: true })), this.limits.stopMs, '挂接终端没摘下'); }
        catch (error) { this._diag(st, 'reconnect-detach-failed', { error: error.message }); }
        check();
      }
      this._step(st, 1, 2, 2, '正在重连 · ' + reason);
      const tail = await this._tail(st, ctx);
      check(); // 读记录期间被强制出口取代 / 会话已关闭：不抢写权
      this._markUnknown(st, tail.danglingTool, turnWasActive);
      // 写权换代并落盘，必须先于重新拉起。
      this._commitFence(st, 'structured');
      const resumeId = st.adapter.nativeId(ctx.info);
      // 起进程（含 session/new|load 与配置）和就绪共用一个截止时间：适配器声明的结构化时限（structuredReadyTimeoutMs），缺省 30 秒。
      const readyMs = this._timeouts(st).structuredReadyTimeoutMs;
      const deadline = this.now() + readyMs;
      const left = () => Math.max(1, deadline - this.now());
      restarting = true;
      const restart = typeof st.adapter.reconnectStructured === 'function' ? st.adapter.reconnectStructured(ctx, { resumeId })
        : (async () => {
          // 缺省「停 + 起」：停失败不吞掉——如实回报没确认停下，待发箱不自动补发。
          let stopResult, stopError = null;
          try { stopResult = await withTimeout(Promise.resolve(st.adapter.stopStructured(ctx)), this.limits.stopMs, '结构化进程没停下'); }
          catch (error) { stopError = error; }
          check(); // 等停期间被强制出口取代 / 会话已关闭：不再拉起结构化
          await st.adapter.startStructured(ctx, { resumeId });
          return stopError ? { failed: true, sourceConfirmedStopped: false, error: stopError.message } : stopResult;
        })();
      const restarted = await withTimeout(restart, left(), '重连后未在期限内就绪');
      check(); // 评审 N1
      await withTimeout(st.adapter.ready(ctx, 'structured'), left(), '重连后未在期限内就绪');
      check();
      this._bindAfterStart(st);
      this._step(st, 2, 2, 0, null);
      st.phase = 'active'; st.reason = null;
      this._setChannel(st);
      // 共享家族：重连只是重新接回同一对话，旧连接上的回合未必停下——适配器确认才自动补发。
      await this._flush(st, { sourceExited: this._sourceConfirmed(st, restarted) });
      check(); // 冲刷期间被取代：交接标记归新操作，不清
      st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._diag(st, 'reconnected', {});
      this._emit(st);
      return true;
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !live()) { this._diag(st, 'reconnect-superseded', {}); return true; }
      // 写权没能落盘：停在拒写态（状态行写原因），不再自动改道。
      if (error.code === 'FENCE_PERSIST') { this._diag(st, 'reconnect-fence-persist-failed', {}); return true; }
      let cleanup = live;
      if (error.code === 'TIMEOUT') {
        // 超时即作废代号（迟到起来的进程由宿主按 ctx.channelToken 自己停掉），并主动停掉半起的结构化进程。
        st.epoch += 1;
        cleanup = this._liveCheck(st); // 收尾代号：等停期间被强制出口取代 / 会话关闭，就不再改状态
        this._diag(st, 'timeout-cancel', { to: 'structured', reconnect: true });
        if (restarting) {
          try { await withTimeout(Promise.resolve(st.adapter.stopStructured(this._ctx(st))), this.limits.stopMs, '半起的进程没停下'); }
          catch (stopError) { this._diag(st, 'reconnect-stop-half-failed', { error: stopError.message }); }
        }
      }
      if (!cleanup()) { this._diag(st, 'reconnect-superseded', { after: error.code || 'error' }); return true; }
      this._diag(st, 'reconnect-failed', { error: error.message });
      this.host.persistHandoff?.(st.sessionId, null);
      st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      return false;
    }
  }

  // ── 内部 ───────────────────────────────────────────────────────────────────

  // 交接标记落盘。strict（缺省）：标记是「起新进程 / 换写入方」之前的凭据，写不进去就进 fencePersistFailed 拒写并抛
  // FENCE_PERSIST，调用方不得再起目标、不得放行待发箱；只在失败收尾时补记的标记用 strict:false（尽力而为）。
  _persistHandoff(st, from, to, phase = 'handing-off', extra = null, { strict = true } = {}) {
    try {
      this.host.persistHandoff?.(st.sessionId, { phase, from, to, epoch: st.epoch, fence: st.fence,
        pending: st.outbox.list().map(e => e.id), unknownTool: st.unknownTool || null, at: this.now(), ...(extra || {}) });
    } catch (error) {
      this._diag(st, 'persist-handoff-failed', { error: error.message, strict });
      if (strict) this._persistFailed(st, error, '交接标记');
    }
  }

  // 这一次操作的交接代号：给宿主的启动 / 停止带上（ctx.channelToken），作废或会话关闭后迟到的启动自己停掉（评审 N1/N2/N3）。
  _token(st, ctx) {
    const epoch = st.epoch;
    const live = () => this.states.get(st.sessionId) === st && st.epoch === epoch;
    if (ctx) ctx.channelToken = live;
    return live;
  }

  // 取当前代号的核对函数，但不交给宿主（超时作废后取的「收尾代号」，迟到的启动仍按旧代号自己停掉）。
  _liveCheck(st) {
    const epoch = st.epoch;
    return () => this.states.get(st.sessionId) === st && !st.closed && st.epoch === epoch;
  }

  /**
   * 写权换代的唯一入口：取新 fence（force=强制换代，否则要求从当前 fence 移交）→ 立即落盘。
   * 落盘失败：进 fencePersistFailed（拒写，状态行写原因），抛 FENCE_PERSIST；调用方不得再启动目标进程。
   */
  _commitFence(st, channel, { force = false } = {}) {
    const leaseChannel = channel === 'pty-attached' && this._serverSerialized(st) ? 'structured' : channel;
    const grant = this.lease.acquire(st.key, leaseChannel, {}, force ? { force: true } : { fromFence: st.fence });
    st.fence = grant.fence;
    st.channel = channel;
    this._persistFence(st);
    return grant.fence;
  }

  _persistFence(st) {
    try { this.host.setChannel?.(st.sessionId, { channel: st.channel, fence: st.fence, manual: st.manual }); }
    catch (error) { this._persistFailed(st, error, '写权'); }
  }

  _persistFailed(st, error, what) {
    this._recordPersistFailure(st, error, what);
    throw Object.assign(new Error(st.reason), { code: 'FENCE_PERSIST', cause: error });
  }

  _recordPersistFailure(st, error, what) {
    st.phase = FENCE_PERSIST_FAILED; st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
    st.reason = `${what}没能存盘（${String(error.message || error).slice(0, 80)}），为防两个写入方同时写，这个会话暂停发送。` +
      '可以再切换一次，或在「后台」菜单里点「强制用终端打开」';
    this._diag(st, 'fence-persist-failed', { what, channel: st.channel, fence: st.fence, error: error.message });
    this._emit(st);
  }

  async _waitSettled(st, ms) {
    const deadline = this.now() + ms;
    while (this.now() < deadline) {
      if (!this.host.isTurnActive?.(st.sessionId)) return true;
      await sleep(100);
    }
    return false;
  }

  /** 迟到的回调 / 审批 / 按键核对：句柄所属的 epoch 还是不是当前这一代。 */
  isCurrentEpoch(sessionId, epoch) { const st = this.states.get(sessionId); return !!st && Number(epoch) === st.epoch; }

  /**
   * 原始按键、审批、配置等非 prompt 写入的闸门（修订 4 第 3 条）。
   * 交接进行中一律丢弃并提示（不把按键串当成 prompt 排队）；写权不在 channel 时拒绝。
   * @returns {{ok:boolean, reason?:string}}
   */
  inputGate(sessionId, channel = null, data = null) {
    const st = this.states.get(sessionId);
    if (st?.binding) return { ok: false, reason: '正在保存会话，这次操作没有发出' };
    if (!st) return { ok: true };
    if ((st.channel === 'pty' || st.channel === 'pty-attached') && channel !== 'structured' && channel !== 'pty-attached') st.lastTerminalInputAt = this.now();
    if (st.phase === 'handing-off') return { ok: false, reason: '正在切换，这次按键没有发出' };
    const hubWrite = hubDeliveries.getStore()?.sessionId === sessionId;
    // 重放期间（冷接终端分块粘贴、挂接时 Hub 正往 TUI 里打字）用户按键一律拒收，免得插进那句中间；Hub 自己的写入放行。
    if (((st.replaying && st.channel === 'pty') || (st.channel === 'pty-attached' && st.typing)) && !hubWrite) return { ok: false, reason: '正在把排队的话送进终端，送完再打字' };
    if (st.phase === 'failed') return { ok: false, reason: '终端没打开成，点「后台」重新打开后再输入' };
    if (st.phase === FENCE_PERSIST_FAILED) return { ok: false, reason: st.reason || '写权没能存盘，这个会话暂停发送' };
    // serverSerialized 挂接时写权仍在结构化侧：卡片（structured）与终端（pty）都可写。
    const sharedAttached = st.channel === 'pty-attached' && this._serverSerialized(st);
    if (channel && channel !== st.channel && !(channel === 'pty' && st.channel === 'pty-attached') && !(channel === 'structured' && sharedAttached)) {
      return { ok: false, reason: '写权已经交给另一个通道，这次操作没有发出' };
    }
    if (!this.lease.check(st.key, this._leaseChannel(st), st.fence)) return { ok: false, reason: '写权已经交给另一个通道，这次操作没有发出' };
    // C08/C07：放行之后才记——真实终端（冷接）里按了回车（粘贴块里的换行不算）就记一次提交，直到 hook 按序号接上。
    if (st.channel === 'pty' && channel == null && st.phase === 'active' && typeof data === 'string' && data && this._keysSubmit(st, data)) {
      this._noteTerminalSubmit(st);
      if (st.reason === TURN_INTERRUPTED_REASON) { st.reason = null; this._emit(st); } // 直接在终端里接着做了
    }
    return { ok: true };
  }

  // 按键里有没有「提交」的回车：跨按键记住是否在括号粘贴里（开始、结束标记可能分在两次写入），粘贴里的换行不算。
  _keysSubmit(st, data) {
    let paste = !!st.terminalPasting, submitted = false;
    for (let i = 0; i < data.length; i++) {
      if (data.startsWith('\x1b[200~', i)) { paste = true; i += 5; continue; }
      if (data.startsWith('\x1b[201~', i)) { paste = false; i += 5; continue; }
      if (!paste && (data[i] === '\r' || data[i] === '\n')) submitted = true;
    }
    st.terminalPasting = paste;
    return submitted;
  }

  // 序号：接在还没认领的上一次回车之后（连按两次回车要等两轮开始）；宿主没有序号时为 null（退回旧口径）。
  _noteTerminalSubmit(st) {
    let base = null;
    try { base = typeof this.host.turnStartSeq === 'function' ? Number(this.host.turnStartSeq(st.sessionId)) : null; } catch { base = null; }
    const prev = st.terminalSubmits?.[st.terminalSubmits.length - 1];
    const need = Number.isFinite(base) ? Math.max(base, prev?.need ?? base) + 1 : null;
    const now = this.now();
    let active = false;
    try { active = !!this.host.isTurnActive?.(st.sessionId); } catch { active = false; }
    // 回车时终端还有回合在跑（这句排在 Claude 里）：空闲计时等看到空闲再开始。
    (st.terminalSubmits ||= []).push({ at: now, waitFrom: active || prev ? null : now, need, seenActive: false });
  }

  // 交接后实际生效的模型与思考档（读会话 info：交接时由适配器 / 建会话写回）。
  _carried(ctx) {
    const info = ctx?.info || {};
    const model = info.currentModel?.id || info.currentModel?.displayName || info.model || null;
    const effort = info.effort || info.reasoningEffort || null;
    return model || effort ? { model: model ? String(model) : null, effort: effort ? String(effort) : null } : null;
  }

  _bindAfterStart(st) {
    const holder = this.host.holderOf?.(st.sessionId);
    if (holder) this.lease.bindHolder(st.key, st.fence, holder);
    try { this.host.rebindOwner?.(st.sessionId); } catch (error) { this._diag(st, 'rebind-owner-failed', { error: error.message }); }
  }

  _setChannel(st, extra = {}) {
    try { this.host.setChannel?.(st.sessionId, { channel: st.channel, fence: st.fence, manual: st.manual, ...extra }); }
    catch (error) { this._diag(st, 'set-channel-failed', { error: error.message }); }
  }

  _ctx(st) {
    // 不展开宿主给的对象：handle 等是取值器，交接过程中会换成新进程。
    const ctx = (this.host.context && this.host.context(st.sessionId)) || {};
    if (!('sessionId' in ctx)) ctx.sessionId = st.sessionId;
    if (!('kind' in ctx)) ctx.kind = st.kind;
    if (!('info' in ctx)) ctx.info = {};
    const hostIdChange = ctx.onIdChange;
    ctx.onIdChange = key => { this.onIdChange(st.sessionId, key); hostIdChange?.(key); };
    // 适配器 forceStop 的缺省实现（只碰 killablePids；共享宿主永不结束），适配器可在自己的 forceStop 里先做 cancel 再调它。
    ctx.defaultForceStop = (o = {}) => this._defaultForceStop(st, ctx, o);
    ctx.emitStep = (step, detail) => {
      if (ctx.channelToken?.() === false) return;
      st.stepDetail = detail == null ? null : String(detail).slice(0, 200);
      this._diag(st, 'adapter-step', { step, detail: st.stepDetail });
      this._emit(st);
    };
    return ctx;
  }

  _step(st, n, total, eta, reason, extra) {
    st.step = n; st.stepTotal = total; st.etaSec = eta;
    if (reason !== undefined) st.reason = reason;
    this._diag(st, 'step', { step: n, total, name: total === COLD_STEPS ? STEP_NAMES[n] : undefined, ...(extra || {}) });
    this._emit(st);
  }

  _emit(st) {
    this._syncExitWatch(st);
    const payload = this.getState(st.sessionId) || { sessionId: st.sessionId, channel: st.channel, phase: st.phase };
    try { this.emit('channel-state', payload); } catch (error) { this.logger.warn?.('[channel] state listener failed:', error.message); }
  }

  _diag(st, event, detail = {}) {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), sessionId: st.sessionId, kind: st.kind,
      channel: st.channel, fence: st.fence, phase: st.phase, event, ...detail });
    try { require('../log-rotate.js').appendRotating(this.diagFile, line + '\n'); }
    catch (error) { this.logger.warn?.('[channel] diagnostics write failed:', error.message); }
  }
}

module.exports = { ChannelController, TERMINAL_KEEP_MS, COLD_STEPS, HOT_STEPS, STEP_NAMES, STOP_TIMEOUT_MS, EXPECTED_RESTART_MS, HANDOFF_BUDGET_MS, DEFAULT_TIMEOUTS, isReadOnlyTool };
