'use strict';
// 免得在已大幅分叉的 session-manager.js 里散落 20 多处；session-manager.js 只保留小的挂钩调用。
//
// 硬约束：只对 channelPrimary==='structured' 的会话生效。开关全关时 _channelPlan 返回 {primary:null, runtime:null}，
// 后面的方法一个都不会被调用（控制器只登记结构化会话）。
// 进程结束一律走 core/channel/process-tree 的显式名单接口：killablePids = 本会话独占进程，protectedPids = Hub 自己、
// 共享 serve、DSH 共享宿主；没有出生时间证明身份的 PID 不按 PID 结束（PID 可能已被系统回收）。

const NONE = Object.freeze({ primary: null, runtime: null });
const okPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid;
// 出生时间与「首次看到」时刻比较的容差（系统时钟取整）。
const BIRTH_SLACK_MS = 500;
// 已接好主进程接线的家族：只有它们能「新建」进结构化（手改配置打开别家开关也不进未接线路径）。
// 按记录恢复的结构化会话不受此限。CodeAgent 接线完成时由它的任务加入。
// ACP 卡片一族（core/acp-cli-families.js）按表加入：建会话分支和通用适配器已接好。
const WIRED_FAMILIES = new Set(['claude', 'dsh', 'codex', ...require('./acp-cli-families').kinds()]);
const getConfigSafe = () => { try { return require('./hub-config').getConfig() || {}; } catch { return {}; } };

/** 对外视图：写入方在终端时呈现为终端会话（内部 info 不改，见 session-channel-host followChannelMeta 的说明）。 */
function channelMetaView(info) {
  if (!info || info.channelPrimary !== 'structured') return info;
  const view = { ...info, channelPrimary: 'structured', channel: info.channel || 'structured' };
  if (view.channel === 'pty') {
    view.agentRuntime = 'pty';
    view.runtimeBackend = null;
    if (view.nativeRuntime && typeof view.nativeRuntime === 'object') view.nativeRuntime = { ...view.nativeRuntime, connection: 'disconnected' };
  }
  return view;
}

const methods = {
  // ── 控制器单例 ───────────────────────────────────────────────────────────────
  getChannelController() {
    if (this._channelController) return this._channelController;
    const { ChannelController } = require('./channel/handoff-controller');
    this._channelController = new ChannelController({
      dataDir: require('./data-dir').getHubDataDir(), host: require('./session-channel-host').createChannelHost(this),
    });
    try { this.emit?.('channel-controller-created', this._channelController); }
    catch (error) { console.warn('[channel] controller-created listener failed:', error.message); }
    return this._channelController;
  },
  hasChannelController() { return !!this._channelController; },
  isChannelManaged(sessionId) { return !!this._channelController?.has(sessionId); },
  setChannelRelauncher(fn) { this._channelRelauncher = typeof fn === 'function' ? fn : null; },
  setChannelPrecheck(fn) { this._channelPrecheck = typeof fn === 'function' ? fn : null; },
  async precheckChannelLaunch(sessionId, channel) {
    if (!this._channelPrecheck) return;
    const s = this.sessions.get(sessionId);
    const meta = s && !s.channelDetached ? require('./session-capabilities').buildSessionResumeMeta({ ...s.info })
      : this._channelResumeMeta?.get(sessionId) || require('./session-capabilities').buildSessionResumeMeta(require('./session-store').loadSessionFile(sessionId) || { id: sessionId });
    if (meta) await this._channelPrecheck(meta, channel);
  },

  /**
   *
   *
   * 准入只管新建（恢复类会话在注册表里一律 not-new），恢复时只看开关。
   */
  _channelPlan(kind, opts = {}, freshLaunch = false, { webRoute = false } = {}) {
    const registry = require('./channel/registry');
    if (!registry.supportsStructured(kind) || webRoute || opts.channelPrimary === 'none') return NONE;
    const config = getConfigSafe();
    const switches = config.structuredPrimaryByKind;
    const enabled = registry.structuredEnabledFor(kind, switches);
    // 开关关着、会话也没有结构化记录：直接走原路，不加载适配器（开关全关零影响）。
    if (opts.channelPrimary !== 'structured' && !(freshLaunch && enabled)) return NONE;
    const adapter = registry.adapterFor(kind);
    if (!adapter || adapter.noop) return NONE; // 适配器还没接入的家族（本期 CodeAgent / DSH）一律走原路
    let primary = opts.channelPrimary === 'structured' ? 'structured' : null;
    if (!primary && freshLaunch && enabled && WIRED_FAMILIES.has(registry.channelFamily(kind))) {
      const verdict = registry.structuredEligibility(kind, opts, { switches, config, codeagentConfigDir: opts.codeagentConfigDir });
      if (verdict.ok) primary = 'structured';
    }
    if (!primary) return NONE;
    // 群聊成员的发版开关（runtime.groupChatCardMembers，core/card-run-mode.js）关着：和结构化开关关一样，这次按终端恢复
    const groupOff = !!opts.meetingId && !require('./card-run-mode').groupChatMembersEnabled(kind, config);
    if ((!enabled || groupOff) && !opts.channelRuntime) {
      const plan = this._channelPlan(kind, { ...opts, channelRuntime: 'pty', channelManual: false }, freshLaunch, { webRoute });
      return { ...plan, reason: 'switch-off' };
    }
    const restoredPty = opts.channel === 'pty' && opts.channelManual === true;
    const runtime = ['structured', 'pty'].includes(opts.channelRuntime) ? opts.channelRuntime : restoredPty ? 'pty' : 'structured';
    return { primary, runtime, reason: opts.channelReason || null,
      epoch: Number.isSafeInteger(opts.channelEpoch) ? opts.channelEpoch : 0,
      handoff: opts.channelHandoff && typeof opts.channelHandoff === 'object' ? opts.channelHandoff : null,
      fence: Number.isSafeInteger(opts.channelFence) ? opts.channelFence : 0,
      manual: runtime === 'pty' && (opts.channelRuntime ? opts.channelManual === true : restoredPty) };
  },

  // 写锁键：沿用 session-open-ownership.nativeKeys 的格式；还没有原生 id 时用 hub:<id>，绑定后换绑。
  _channelKey(id, kind, info) {
    try {
      const keys = require('./session-open-ownership').nativeKeys(String(kind || '').replace(/-resume$/, ''), {
        resumeCCSessionId: info.ccSessionId || undefined, codexSid: info.codexSid || undefined,
        codexSessionsRoot: info.codexSessionsRoot || undefined, acpSid: info.acpSid || undefined,
      }, { ...process.env, ...(info.claudeConfigDir ? { CLAUDE_CONFIG_DIR: info.claudeConfigDir } : {}) });
      if (keys[0]) return keys[0];
    } catch { /* 键算不出时退到 hub:<id> */ }
    return 'hub:' + id;
  },

  // ── PID：本会话独占 vs 共享 ─────────────────────────────────────────────────
  /** 全局保护名单：Hub 自己、共享 serve、DSH 共享宿主。 */
  protectedChannelPids() {
    const out = [process.pid];
    try { out.push(...require('./codeagent-serve-host').livePids()); } catch { /* 模块缺失时少这一类 */ }
    try { out.push(...require('./dsh-card-host').livePids()); } catch { /* 同上 */ }
    return [...new Set(out.map(Number).filter(pid => pid > 0))];
  },

  // ── 进程身份：本会话独占进程的出生时间（防 PID 复用）──────────────────────────────
  // 建会话 / 挂接终端 / 结构化子进程出现时，在后台取一次真实出生时间。取到之前该 PID 不算授权根（不按 PID 结束，只等句柄）。
  // 身份按「句柄 + PID」登记：出生时间必须不晚于第一次在这个句柄上看到该 PID 的时刻（晚于说明 PID 已被复用）；
  // 查询回来时句柄已换（重启、交接）就作废；换了句柄的同号 PID 不沿用旧身份。
  _channelHandleFor(entry, pid) {
    if (!entry || !okPid(pid)) return null;
    const { structured, main, attached } = this._channelRoots(entry);
    if (pid === structured || pid === main) return entry.pty || null;
    if (pid === attached) return entry.attachedPty || null;
    return null;
  },
  _channelBirth(entry, pid) {
    pid = Number(pid);
    const rec = entry?.channelBirths?.get(pid);
    if (!rec || rec.handle !== this._channelHandleFor(entry, pid)) return null;
    return Number.isSafeInteger(rec.birth) && rec.birth > 0 ? rec.birth : null;
  },
  _noteChannelPid(sessionId, pid) {
    const entry = this.sessions.get(sessionId);
    pid = Number(pid);
    const handle = this._channelHandleFor(entry, pid);
    if (!handle) return Promise.resolve(null);
    entry.channelBirths ||= new Map();
    entry.channelBirthProbes ||= new Map();
    const known = this._channelBirth(entry, pid);
    if (known) return Promise.resolve(known);
    const inFlight = entry.channelBirthProbes.get(pid);
    if (inFlight?.handle === handle) return inFlight.pending;
    const seenAt = Date.now(); // 上界：这一刻 PID 已在句柄上，真正的本会话进程不可能比它晚出生
    const probe = typeof this._channelBirthProbe === 'function' ? this._channelBirthProbe : require('./owned-process').startedAtAsync;
    const pending = Promise.resolve().then(() => probe(pid)).catch(() => null).then(birth => {
      if (entry.channelBirthProbes.get(pid)?.pending === pending) entry.channelBirthProbes.delete(pid);
      const sameGeneration = this.sessions.get(sessionId) === entry && this._channelHandleFor(entry, pid) === handle;
      if (sameGeneration && Number.isSafeInteger(birth) && birth > 0 && birth <= seenAt + BIRTH_SLACK_MS) {
        entry.channelBirths.set(pid, { birth, handle });
      } else if (Number.isSafeInteger(birth) && birth > seenAt + BIRTH_SLACK_MS) {
        console.warn('[channel] pid reused before identity was verified, not trusted:', sessionId, pid);
      }
      return this._channelBirth(entry, pid);
    });
    entry.channelBirthProbes.set(pid, { handle, pending });
    return pending;
  },

  // 结构化子进程号只认当前活句柄的运行态；会话信息里的 nativeRuntime 可能是上一代快照（交回后其 PID 可能已被复用）。
  _channelRoots(s) {
    const structured = okPid(Number(s?.pty?.runtime?.childPid)) ? Number(s.pty.runtime.childPid) : null;
    const main = okPid(Number(s?.pty?.pid)) ? Number(s.pty.pid) : null;
    const attached = okPid(Number(s?.attachedPty?.pid)) ? Number(s.attachedPty.pid) : null;
    return { structured, main, attached };
  },

  /**
   * 宿主 PID 合同：{killablePids:{pid,birth}[], sharedHostPid, attachedPid, currentPid, unverifiedPids}。
   * killablePids 只含出生时间已核实的本会话独占进程（授权根）；还没核实的进 unverifiedPids（不授权按 PID 结束）。共享宿主不进。
   */
  channelPids(sessionId) {
    const s = this.sessions.get(sessionId);
    const { structured, main, attached } = this._channelRoots(s);
    const declared = Number(typeof s?.pty?.sharedHostPid === 'function' ? s.pty.sharedHostPid() : s?.pty?.sharedHostPid);
    const sharedHostPid = okPid(declared) ? declared : null;
    const guard = new Set([...this.protectedChannelPids(), ...(sharedHostPid ? [sharedHostPid] : [])]);
    const roots = [...new Set([structured, main, attached].filter(Boolean))].filter(pid => !guard.has(pid));
    const killablePids = [], unverifiedPids = [];
    for (const pid of roots) {
      const birth = this._channelBirth(s, pid);
      if (birth) killablePids.push({ pid, birth });
      else { unverifiedPids.push(pid); if (s) this._noteChannelPid(sessionId, pid); }
    }
    return { killablePids, unverifiedPids, sharedHostPid, attachedPid: attached, currentPid: structured || main || null, at: Date.now() };
  },

  _treeOptions(killablePids) {
    const roots = (killablePids || []).filter(item => item && okPid(Number(item.pid)) && Number(item.birth) > 0)
      .map(item => ({ pid: Number(item.pid), birth: Number(item.birth) }));
    return { killablePids: roots, protectedPids: this.protectedChannelPids(), includeDescendants: true };
  },

  // 句柄建好后在后台取出生时间，再给本会话独占进程拍一次进程树快照，停的时候据此核对身份。
  _captureChannelSnapshots(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const tree = require('./channel/process-tree');
    s.channelSnapshots ||= new Map();
    const { structured, main, attached } = this._channelRoots(s);
    for (const pid of [structured, main, attached].filter(Boolean)) {
      this._noteChannelPid(sessionId, pid).then(birth => {
        if (!birth || s.channelSnapshots.has(pid) || this.sessions.get(sessionId) !== s) return;
        const { killablePids } = this.channelPids(sessionId);
        if (!killablePids.some(item => item.pid === pid)) return;
        s.channelSnapshots.set(pid, tree.snapshot(pid, this._treeOptions(killablePids)).catch(() => null));
      }).catch(() => {});
    }
  },

  // ── 登记与退出 ──────────────────────────────────────────────────────────────
  _registerChannel(id, kind, info, ptyProcess, plan, launch = {}) {
    try { setImmediate(() => { try { this._captureChannelSnapshots(id); } catch { /* 快照失败只影响孤儿清理 */ } }); } catch { /* 同上 */ }
    const controller = this.getChannelController();
    const entry = this.sessions.get(id);
    if (entry) entry.channelLaunch = { kind, opts: launch.opts || {}, cwd: launch.cwd, env: launch.env };
    const existing = controller.getState(id);
    try {
      if (existing) {
        // 交接 / 重连换上了新进程：控制器状态保留，只补登持有进程并刷新键。
        controller.bindHolder(id, this._channelHolder(ptyProcess, entry));
        controller.onIdChange(id, this._channelKey(id, kind, info));
        info.channel = existing.channel; info.channelFence = existing.fence;
      } else {
        controller.register(id, { kind, channel: plan.runtime || 'pty', channelPrimary: plan.primary, key: this._channelKey(id, kind, info),
          fence: Number(plan.fence) || 0, manual: plan.manual === true, epoch: Number(plan.epoch) || 0, handoff: plan.handoff || null });
        controller.bindHolder(id, this._channelHolder(ptyProcess, entry));
      }
      if (entry) delete entry.channelRegisterError;
    } catch (error) {
      // 登记失败（写锁拿不到、fence 落盘失败等）：会话照常打开但拒写——发送入口按 channelPrimary 封拒，不绕过控制器直发。
      info.channelReason = error.code === 'LEASE_UNRECONCILED' || error.code === 'LEASE_HELD'
        ? '上次的写入方还没核对清楚，暂不发送' : '通道登记失败，暂不发送：' + error.message;
      if (entry) entry.channelRegisterError = { code: error.code || null, message: info.channelReason, at: Date.now() };
      console.warn('[channel] register failed:', id, error.message);
    }
    // 写入方的出生时间取到后补登持有身份（写锁里记真实出生时间，不用登记时刻冒充）。
    this._channelTrackHolder(id, ptyProcess);
    // 登记时子进程可能还没起（ACP 卡片在 start 里才拉起 CLI，opencode 终端要先挑端口再起 PTY；重连会换新 PID）：
    // 两侧都在 bound / state 时补登，PID 一出现就核实出生时间，不让它一直停在 unverifiedPids（审查 P1-3）。
    if (typeof ptyProcess?.on === 'function') for (const event of ['bound', 'state']) ptyProcess.on(event, () => this._channelTrackHolder(id, ptyProcess));
    if (plan.runtime === 'structured' && typeof ptyProcess?.on === 'function') {
      const note = () => { if (this.sessions.get(id)?.pty === ptyProcess) this._channelController?.noteOutput(id); };
      for (const event of ['item', 'items', 'data', 'usage']) ptyProcess.on(event, note);
    }
    try { const adapter = require('./channel/registry').adapterFor(kind); adapter?.bindIdChange?.(controller._ctx(controller.states.get(id)), ptyProcess); }
    catch (error) { console.warn('[channel] bindIdChange failed:', id, error.message); }
    // 结构化进程意外断开：交给兜底策略（重连 1 次，10 分钟内第 2 次转终端）。
    if (plan.runtime === 'structured' && typeof ptyProcess?.on === 'function') {
      let wasConnected = false;
      const markConnected = () => { if (ptyProcess.runtime?.connection === 'connected' && !ptyProcess.bootstrapping) wasConnected = true; };
      ptyProcess.on('bound', markConnected);
      ptyProcess.on('state', runtime => {
        if (!runtime) return;
        // 结构化 Claude 先做能力探测再起子进程：登记时还没有 PID，子进程号第一次出现时补登身份与进程树快照。
        if (okPid(Number(runtime.childPid))) this._channelTrackHolder(id, ptyProcess);
        if (runtime.connection === 'connected') { markConnected(); return; }
        if (runtime.connection !== 'disconnected' || !wasConnected) return;
        wasConnected = false;
        this._notifyStructuredExit(id, ptyProcess, runtime.reason || '结构化进程断开');
      });
      ptyProcess.on('exit', () => this._notifyStructuredExit(id, ptyProcess, '结构化进程退出'));
    }
  },

  // 当前写入方句柄的 PID（结构化为子进程号，终端为 PTY 进程号）一出现就登记「首次看到」并后台核实出生时间；
  // 核实后补登写锁持有身份、拍进程树快照。同一句柄同一 PID 只做一次。
  _channelTrackHolder(id, ptyProcess) {
    const entry = this.sessions.get(id);
    const pidOf = () => Number(ptyProcess?.runtime?.childPid || ptyProcess?.pid);
    const pid = pidOf();
    if (!entry || entry.pty !== ptyProcess || !okPid(pid) || ptyProcess._channelTrackedPid === pid) return;
    try { ptyProcess._channelTrackedPid = pid; } catch { /* 冻结对象：每次重查，结果相同 */ }
    this._noteChannelPid(id, pid).then(birth => {
      const controller = this._channelController;
      if (!birth || this.sessions.get(id) !== entry || entry.pty !== ptyProcess || pidOf() !== pid || !controller?.has(id)) return;
      try { controller.bindHolder(id, { pid, birth }); } catch (error) { console.warn('[channel] rebind holder failed:', id, error.message); }
      try { this._captureChannelSnapshots(id); } catch { /* 快照失败只影响孤儿清理 */ }
    }).catch(() => {});
  },

  _notifyStructuredExit(id, ptyProcess, reason) {
    const entry = this.sessions.get(id);
    if (!entry || entry.pty !== ptyProcess || ptyProcess.closed || entry.suspendRequestedAt || entry.closeRequestedAt || entry.channelSwitch) return;
    if (ptyProcess.runtime?.connection === 'unstarted') return;
    const controller = this._channelController;
    if (!controller?.has(id)) return;
    // 同一个子进程的 exit 与 disconnected 只算一次失败；控制器忙时排队后按 PID 判断是不是当前写入方。
    const pid = Number(ptyProcess.runtime?.childPid || ptyProcess.pid) || 0;
    const key = pid ? 'pid:' + pid : 'epoch:' + (ptyProcess.runtime?.epoch ?? 0);
    if (ptyProcess._channelExitNotifiedKey === key) return;
    ptyProcess._channelExitNotifiedKey = key;
    controller.onStructuredExit(id, { reason, dead: true, pid: pid || null }).catch(error => console.warn('[channel] fallback failed:', id, error.message));
  },

  // 释放为冷接管保留的只读后台记录源（关闭底层 store 并从缓存移除，防止句柄/内存泄漏）。
  _releaseBackstageReader(sessionId) {
    const prev = this._channelBackstageReaders?.get(sessionId);
    if (!prev) return;
    this._channelBackstageReaders.delete(sessionId);
    try { prev.close?.(); } catch { /* 已关闭 */ }
  },

  _channelForget(sessionId, entry) {
    const keepingSwitch = entry?.suspendReason === 'channel-switch' || (entry?.channelSwitch && !entry.closeRequestedAt);
    const keepingRestart = !entry?.closeRequestedAt && ['account-switch', 'restart'].includes(entry?.suspendReason) && this._channelController?.isRestarting?.(sessionId);
    if (!keepingSwitch && !keepingRestart) this._releaseBackstageReader(sessionId);
    if (!this._channelController?.has(sessionId)) return;
    if (keepingSwitch) return;
    // 原地重启（换号、带参数重启）经休眠：控制器状态与待发箱保留，恢复后由 _registerChannel 的已有状态分支接上。
    if (keepingRestart) {
      (this._channelRestartKept ||= new Set()).add(sessionId);
      return;
    }
    this._channelController.unregister(sessionId);
  },

  // 写入方身份：出生时间未核实时 birth 为 null（不拿当前时刻冒充，复用 PID 的进程不会被当成原写入方）。
  _channelHolder(ptyProcess, entry = null) {
    const pid = Number(ptyProcess?.runtime?.childPid || ptyProcess?.pid);
    return pid > 0 ? { pid, birth: this._channelBirth(entry, pid) } : {};
  },

  // 低开销（L1 软上限休眠、L7 降速）豁免：受管会话在交接 / 重启中、阶段不是 active、待发箱非空、有结果不明、
  // 有「可能没送到」、或挂着终端时不碰（休眠会打断交接、丢掉排队）。不受管的会话恒为 false。
  channelHoldsSession(sessionId) {
    const controller = this._channelController;
    if (!controller?.has(sessionId)) return false;
    let st = null;
    try { st = controller.getState(sessionId); } catch { return true; }
    if (!st) return false;
    if (controller.isBusy?.(sessionId) || st.phase !== 'active') return true;
    if (Number(st.outboxPending) > 0 || Number(st.outboxInFlight) > 0 || st.blocked || st.unknownTool || (Array.isArray(st.uncertainSends) && st.uncertainSends.length)) return true;
    if (st.channel === 'pty-attached' || this.sessions?.get(sessionId)?.attachedPty) return true;
    return false;
  },

  // 交回结构化后的运行态快照必须比交出前的新：界面按 epoch / revision 丢弃旧快照，新驱动若从 1 重新计数会被挡住。
  _noteChannelNativeEpoch(sessionId, runtime) {
    const epoch = Number(runtime?.epoch);
    if (!Number.isSafeInteger(epoch) || epoch <= 0) return;
    this._channelNativeEpochs ||= new Map();
    this._channelNativeEpochs.set(sessionId, Math.max(epoch, this._channelNativeEpochs.get(sessionId) || 0));
  },
  _channelRestoredRuntime(sessionId, nativeRuntime) {
    const floor = this._channelNativeEpochs?.get(sessionId) || 0;
    const epoch = Number(nativeRuntime?.epoch) || 0;
    if (!floor || epoch >= floor) return nativeRuntime;
    return nativeRuntime ? { ...nativeRuntime, epoch: floor } : { state: 'idle', epoch: floor };
  },

  channelSendRefusal(sessionId) {
    const entry = this.sessions?.get(sessionId);
    if (entry?.info?.channelPrimary !== 'structured') return null;
    if (this._channelController?.has(sessionId)) return null;
    const message = entry.channelRegisterError?.message || entry.info.channelReason || '结构化通道还没就绪，这条没有发出';
    return { ok: false, notSent: true, sendStatus: 'rejected', error: 'channel-unregistered', message };
  },

  // ── 停来源（交接第 3 步）────────────────────────────────────────────────────
  /**
   * 移交专用退出：sessions 条目、open-owners 租约、群成员身份、输出订阅都保留，只换句柄。
   * 前台按句柄结束（node-pty / 子进程句柄，不会误伤 PID 复用的进程）；超时后只对有出生时间证明的 PID 按名单结束；
   * 后台按启动快照清理孤儿子进程（名单内、出生时间匹配）。
   */
  async stopSessionForChannel(sessionId, { timeoutMs = 8000 } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s || s.channelDetached) return true;
    const tree = require('./channel/process-tree');
    const pidInfo = this.channelPids(sessionId);
    const roots = pidInfo.killablePids; // [{pid, birth}]：出生时间已核实的授权根
    const killablePids = [...roots.map(item => item.pid), ...pidInfo.unverifiedPids];
    const registered = new Map(roots.map(item => [item.pid, item.birth]));
    this._channelResumeMeta ||= new Map();
    this._channelBackstageReaders ||= new Map();
    if (s.pty && typeof s.pty.readBackstage === 'function' && s.pty.backstage && typeof s.pty.backstage.read === 'function') {
      // 剥离只读后台记录源使其独立于即将关闭的原生会话对象（Codex / Claude / ACP 均在 kill/close 中关 backstage）。
      this._releaseBackstageReader(sessionId);
      const store = s.pty.backstage;
      s.pty._backstageDetached = true;
      let closed = false;
      this._channelBackstageReaders.set(sessionId, {
        options: s.pty.options ? { ...s.pty.options } : {},
        label: s.pty.label || '',
        isClaude: s.info?.runtimeBackend === 'claude-stream-json',
        readBackstage: options => store.read(options),
        async prepareBackstageExport() {
          let page;
          do { page = store.read({ history: true, limit: 1 }); await new Promise(resolve => setImmediate(resolve)); } while (page?.historyMore);
        },
        close() {
          if (closed) return;
          closed = true;
          try { store.close?.(); } catch { /* 已关闭 */ }
        },
      });
    }
    this._noteChannelNativeEpoch(sessionId, s.info?.nativeRuntime);
    this._channelResumeMeta.set(sessionId, require('./session-capabilities').buildSessionResumeMeta({ ...s.info }));
    if (typeof s._cancelPendingLaunchEnter === 'function') s._cancelPendingLaunchEnter();
    for (const timer of s.pendingTimers || []) clearTimeout(timer);
    const opts = this._treeOptions(roots);
    const bound = s.channelSnapshots || new Map();
    const exitedBeforeStop = !!s.confirmedExit;
    // 已确认退出的 PID 可能已被回收：没有启动快照的不再补拍；身份没核实的 PID 不拍（不授权）。
    const snapshots = killablePids.map(pid => (bound.has(pid)
      ? Promise.resolve(bound.get(pid)).then(snap => ({ pid, snap }))
      : exitedBeforeStop || !registered.has(pid) ? Promise.resolve(null) : tree.snapshot(pid, opts).then(snap => ({ pid, snap })))
      .catch(error => { console.warn('[channel] snapshot failed:', pid, error.message); return null; }));
    let exitedCleanly = false;
    const exited = new Promise(resolve => { s.channelSwitch = { at: Date.now(), resolve: () => { exitedCleanly = true; resolve(); } }; });
    s.outputDelivery?.flush?.();
    // DSH 适配器已自己 closeStrict()+kill() 的托管句柄：不再按进程结束（它的 pid 是共享宿主），直接移交。
    if (s.confirmedExit || (s.pty?.managedByChannel === true && (s.pty.closed || s.pty.killing))) this._detachForChannel(sessionId, s);
    else {
      try { this._terminatePty(s); }
      catch (error) { delete s.channelSwitch; throw Object.assign(new Error('停止原通道失败：' + error.message), { code: 'channel-stop-failed' }); }
    }
    const started = Date.now();
    let timer;
    await Promise.race([exited, new Promise(r => { timer = setTimeout(r, Math.min(3000, Math.floor(timeoutMs / 2))); timer.unref?.(); })]);
    clearTimeout(timer);
    const left = Math.max(1000, timeoutMs - (Date.now() - started));
    const snaps = await Promise.all(snapshots);
    // 只认登记时核实的出生时间；快照里同 PID 的出生时间必须与它一致（否则 PID 已被复用）。
    const birthOf = pid => {
      const birth = registered.get(pid) || null;
      const seen = snaps.find(x => x && x.pid === pid)?.snap?.find?.(row => row.pid === pid)?.birth;
      return birth && (!seen || Number(seen) === birth) ? birth : null;
    };
    // 句柄发了 exit 也逐个核对 PID 确实不在了（AcpSession.kill 同步发 exit，子进程可能还在退出中）：
    void exitedCleanly;
    const results = await Promise.all(killablePids.map(async pid => {
        if (!tree.alive(pid)) return { pid, ok: true };
        const rootBirth = birthOf(pid);
        // 没有出生时间证明身份：不按 PID 结束，只等句柄结束的结果。
        if (!rootBirth) {
          const deadline = Date.now() + left;
          while (tree.alive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
          return { pid, ok: !tree.alive(pid) };
        }
        return { pid, ok: await tree.killTree(pid, { ...opts, rootBirth, timeoutMs: left }) };
      }));
    // 后台清孤儿：快照里的行就是已授权名单（拍快照时已按名单与保护名单过滤）。
    for (const x of snaps) {
      if (!x || !Array.isArray(x.snap) || !x.snap.length) continue;
      const allow = { ...opts, rootPid: x.pid };
      Promise.resolve(tree.killFromSnapshot(x.snap, allow))
        .then(r => { if (r?.killed?.length || r?.failed?.length) console.warn('[channel] orphan cleanup:', sessionId, JSON.stringify({ killed: r.killed, failed: r.failed })); })
        .catch(error => console.warn('[channel] orphan cleanup failed:', sessionId, x.pid, error.message));
    }
    const stuck = results.filter(r => !r.ok).map(r => r.pid);
    if (stuck.length) throw Object.assign(new Error(`原通道进程 ${stuck.join('、')} 未在 ${Math.round(timeoutMs / 1000)} 秒内退出`), { code: 'channel-stop-timeout' });
    if (!s.channelDetached) this._detachForChannel(sessionId, s);
    return true;
  },

  // 用户关会话 / 休眠（closeRequestedAt、suspendRequestedAt）不算；控制器不认识的会话不算。
  _channelHandoffExit(sessionId, entry, handle) {
    if (!entry || entry.closeRequestedAt || entry.suspendRequestedAt || handle?.managedByChannel !== true) return false;
    const controller = this._channelController;
    if (!controller?.has(sessionId)) return false;
    let st = null;
    try { st = controller.getState(sessionId); } catch { return false; }
    return !!st && (st.phase === 'handing-off' || !!st.forcing || !!st.restarting || handle.channelHandoffStop === true);
  },

  _detachForChannel(sessionId, entry, exitInfo = null) {
    entry.confirmedExit = exitInfo || entry.confirmedExit || {};
    entry.channelDetached = true;
    try { require('./session-store').saveSessionFile(sessionId, { ...entry.info, updatedAt: Date.now() }); }
    catch (error) { console.warn('[channel] save before switch failed:', sessionId, error.message); }
    try { entry.channelSwitch?.resolve?.(); } catch { /* 等待方已不在 */ }
  },

  // ── 起目标（交接第 6 步）────────────────────────────────────────────────────
  switchSessionChannel(sessionId, channel, opts = {}) {
    this._channelSwitchChains ||= new Map();
    const prev = this._channelSwitchChains.get(sessionId) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._switchSessionChannel(sessionId, channel, opts));
    const tail = run.catch(() => {});
    this._channelSwitchChains.set(sessionId, tail);
    tail.then(() => { if (this._channelSwitchChains.get(sessionId) === tail) this._channelSwitchChains.delete(sessionId); });
    return run;
  },

  async _switchSessionChannel(sessionId, channel, opts = {}) {
    if (!['structured', 'pty'].includes(channel)) throw new Error('未知通道：' + channel);
    if (!this._channelRelauncher) throw Object.assign(new Error('通道切换服务尚未就绪'), { code: 'CHANNEL_RELAUNCHER_MISSING' });
    const stale = () => typeof opts.channelToken === 'function' && !opts.channelToken();
    const superseded = () => Object.assign(new Error('这次交接已被取代'), { code: 'SUPERSEDED' });
    const current = this.sessions.get(sessionId);
    if (!current || current.closeRequestedAt) throw Object.assign(new Error('会话已关闭，不再切换通道'), { code: 'CHANNEL_SESSION_CLOSED' });
    if (stale()) throw superseded();
    if (opts.restoreHandle) {
      if (!current.channelDetached && current.pty === opts.restoreHandle) return current.pty;
      throw Object.assign(new Error('原结构化句柄已不在，不能原样放回'), { code: 'CHANNEL_RESTORE_MISSING' });
    }
    if (!current.channelDetached) await this.stopSessionForChannel(sessionId);
    if (stale()) throw superseded();
    if (this._isShuttingDown || this.sessions.get(sessionId) !== current || current.closeRequestedAt) {
      throw Object.assign(new Error('会话已关闭，不再切换通道'), { code: 'CHANNEL_SESSION_CLOSED' });
    }
    const meta = this._channelResumeMeta?.get(sessionId)
      || require('./session-capabilities').buildSessionResumeMeta(require('./session-store').loadSessionFile(sessionId) || { id: sessionId });
    if (!meta) throw new Error('找不到会话记录，无法交接');
    // Claude 换到终端必须接回同一段对话：缺省把交接 id 设为本会话的原生 id（buildClaudePtyLaunch 据此强制同 id）。
    if (channel === 'pty' && opts.channelHandoffId === undefined
        && require('./channel/registry').channelFamily(meta.kind || current.info?.kind) === 'claude') {
      const handoffId = opts.resumeId || meta.ccSessionId || current.info?.ccSessionId;
      if (handoffId) opts = { ...opts, channelHandoffId: handoffId };
    }
    const { channelToken: _token, ...launchOpts } = opts;
    void _token;
    const fresh = await this._channelRelauncher(meta, channel, launchOpts);
    if (stale() && fresh && fresh.ok !== false && this.sessions.has(sessionId) && !this.sessions.get(sessionId).channelDetached) {
      try { await this.stopSessionForChannel(sessionId); } catch (error) { console.warn('[channel] stop superseded start failed:', sessionId, error.message); }
      throw superseded();
    }
    if (!fresh || fresh.ok === false || !this.sessions.has(sessionId) || this.sessions.get(sessionId).channelDetached) {
      throw Object.assign(new Error('目标通道启动失败：' + (fresh?.message || fresh?.error || '会话未打开')), { code: 'channel-start-failed' });
    }
    this._channelResumeMeta?.delete(sessionId);
    if (channel === 'structured') this._releaseBackstageReader(sessionId);
    return this.sessions.get(sessionId).pty;
  },

  // PTY 屏幕末尾文本（适配器 prelude 识别信任提示、横幅用）。
  getChannelScreenText(sessionId, o = {}) {
    try { return require('./channel/screen').readSession(this.sessions.get(sessionId), o.lastLines ? { lastLines: o.lastLines } : undefined); }
    catch { return ''; }
  },

  // ── 热挂接终端（CodeAgent 用，P6 接入；Claude 冷接不用）─────────────────────────
  spawnAttachedPty(sessionId, { command, cwd, env } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error('会话不存在');
    if (s.attachedPty) throw new Error('已经有一个挂接的终端');
    if (typeof command !== 'string' || !command.trim()) throw new Error('挂接命令为空');
    const p = require('./pty-host').spawnPty(require('node-pty'), 'powershell.exe', ['-NoLogo', '-NoProfile', '-Command', command], {
      name: 'xterm-256color', cols: s.lastCols || 120, rows: s.lastRows || 30, cwd: cwd || s.info.cwd,
      env: env || s.pty?.options?.env || process.env, useConpty: true, conptyInheritCursor: false,
    });
    try { require('./pty-process-owner').recordPtySpawn(p); } catch { /* 归属登记失败只影响关闭核对 */ }
    s.attachedPty = p;
    this._noteChannelPid(sessionId, p.pid);
    require('./channel/screen').trackPty(p, { cols: s.lastCols || 120, rows: s.lastRows || 30 });
    p.onData(data => {
      if (this.sessions.get(sessionId)?.attachedPty !== p || !data) return;
      this._appendToRingBuffer(sessionId, data);
      const seq = ++this._outputSeq;
      s.lastOutputSeq = seq;
      if (s.terminalSnapshot) s.terminalSnapshot.write(data, seq);
      this.onData?.(sessionId, data, seq);
      this.emit('output', { sessionId, seq, data });
      this._channelController?.noteOutput(sessionId);
    });
    p.onExit(() => {
      if (s.attachedPty === p) s.attachedPty = null;
      this.emit('channel-attached-exit', { sessionId, pid: p.pid });
    });
    return p;
  },

  // 会话关闭 / 休眠时挂接的终端一并结束。同一个 ConPTY 只 kill 一次（node-pty 重复 kill 会重复关句柄）。
  _endAttachedPty(sessionId, session) {
    const p = session?.attachedPty;
    if (!p) return false;
    if (!this._ptyTerminationRequests.has(p)) {
      this._ptyTerminationRequests.add(p);
      try { p.kill(); }
      catch (error) {
        this._ptyTerminationRequests.delete(p);
        console.warn('[channel] end attached pty failed:', sessionId, error.message);
        return false;
      }
    }
    session.attachedPty = null;
    return true;
  },

  async stopAttachedPty(sessionId, { timeoutMs = 8000 } = {}) {
    const s = this.sessions.get(sessionId);
    const p = s?.attachedPty;
    if (!p) return true;
    if (!this._ptyTerminationRequests.has(p)) {
      this._ptyTerminationRequests.add(p);
      try { p.kill(); }
      catch (error) { this._ptyTerminationRequests.delete(p); throw error; }
    }
    const tree = require('./channel/process-tree'), deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && s.attachedPty === p && tree.alive(Number(p.pid))) await new Promise(resolve => setTimeout(resolve, 20));
    const ok = s.attachedPty !== p || !tree.alive(Number(p.pid));
    if (ok && s.attachedPty === p) s.attachedPty = null;
    if (!ok) throw Object.assign(new Error('挂接的终端 ' + Math.round(timeoutMs / 1000) + ' 秒内没有退出'), { code: 'ATTACHED_PTY_STOP_TIMEOUT', pid: p.pid || null });
    return ok;
  },

  // ctx.killTree 的落点：只结束本会话独占名单里、出生时间核对过的进程。
  async killChannelProcessTree(sessionId, pid, opts = {}) {
    const tree = require('./channel/process-tree');
    const { killablePids } = this.channelPids(sessionId);
    const root = killablePids.find(item => item.pid === Number(pid));
    // 不在授权根里（或出生时间还没核实）：不按 PID 结束，只回报它是否已经不在。
    if (!root) return !tree.alive(Number(pid));
    return tree.killTree(root.pid, { ...this._treeOptions(killablePids), rootBirth: root.birth, timeoutMs: opts.timeoutMs || 8000 });
  },

  // begin 返回 {ok, token}；end 带回同一个 token，只释放本次 begin 的标记（不替别人的重启解锁）。
  beginChannelRestart(sessionId, reason = 'restart') { return this._channelController?.beginRestart?.(sessionId, reason) || { ok: true }; },
  endChannelRestart(sessionId, token = null) {
    try { this._channelController?.endRestart?.(sessionId, token || null); } catch { /* 未登记 */ }
    this._channelRestartSettled(sessionId);
  },
  // 换号 / 带参数重启经「休眠 → 恢复」：休眠时保留控制器状态（待发箱不丢）；重启结束时会话没能恢复，才注销。
  _channelRestartSettled(sessionId) {
    if (!this._channelRestartKept?.has(sessionId)) return;
    if (this._channelController?.isRestarting?.(sessionId)) return;
    this._channelRestartKept.delete(sessionId);
    if (!this.sessions?.has(sessionId) && this._channelController?.has(sessionId)) this._channelController.unregister(sessionId);
  },
  isChannelRestarting(sessionId) { try { return !!this._channelController?.isRestarting?.(sessionId); } catch { return false; } },

  /**
   * 群聊里的结构化 Claude 成员：一轮回答进行中不能打开真实终端（冷接会结束 stream-json 进程，本轮回答就收不全）。
   * 空闲时放行；已经在终端里的不拦。返回拦下的说明（人话），放行返回 null。普通会话恒为 null。
   */
  channelTerminalBlock(sessionId) {
    const entry = this.sessions?.get(sessionId);
    // 运行态还没刷新时也拦：驱动上有在途提交（active）就算本轮在跑。
    const busy = entry?.info?.runtimeBackend === 'claude-stream-json' && !!entry.pty?.active;
    return groupTurnTerminalBlock(entry?.info, { busy });
  },
};

const GROUP_TURN_TERMINAL_TEXT = '本轮回答完后可打开';
const GROUP_TURN_ACTIVE_STATES = new Set(['starting', 'running', 'waiting']);
// 逃生口（审查 P2-1）：一轮已经跑了这么久（等权限没人批、卡住），不再拦，用户可以打开终端自己处理。
const GROUP_TURN_BLOCK_MAX_MS = 10 * 60 * 1000;
function groupTurnTerminalBlock(info, { busy = false, now = Date.now() } = {}) {
  if (!info?.meetingId || info.channelPrimary !== 'structured' || info.runtimeBackend !== 'claude-stream-json') return null;
  if (!busy && !GROUP_TURN_ACTIVE_STATES.has(info.nativeRuntime?.state)) return null;
  const startedAt = Number(info.nativeRuntime?.startedAt) || 0;
  if (startedAt > 0 && now - startedAt > GROUP_TURN_BLOCK_MAX_MS) return null;
  return GROUP_TURN_TERMINAL_TEXT;
}

function install(SessionManager) {
  for (const [name, fn] of Object.entries(methods)) {
    if (Object.prototype.hasOwnProperty.call(SessionManager.prototype, name)) throw new Error('session-channel-wiring 与 SessionManager 方法重名：' + name);
    Object.defineProperty(SessionManager.prototype, name, { value: fn, writable: true, configurable: true });
  }
}

module.exports = { install, methods, channelMetaView, NONE, groupTurnTerminalBlock, GROUP_TURN_TERMINAL_TEXT, GROUP_TURN_BLOCK_MAX_MS };
