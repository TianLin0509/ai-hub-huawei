'use strict';
// 控制器按子包写、不认识 session-manager；这里把 session-manager 的能力包成控制器要的 HOST 合同，
// 并给适配器拼出 ctx（合同见 core/channel/registry.js 顶部与适配器合同文档）。
// 移植自上游同名文件：PID 合同改为 {killablePids, sharedHostPid, attachedPid}（共享宿主只做归属核对、永不结束）；
// 去掉只对上游某一家生效的「AI 消息只走终端」钩子；结构化后端名按 HUB-H。
// 只对 channelPrimary==='structured' 的会话使用（控制器只登记这类会话），开关全关时这里一行都不执行。

const CHANNEL_ROUTED = Symbol.for('ai-hub.channel-routed');

const { isStructuredBackend } = require('./agent-runtime-mode');

// A direct native write can race terminal attachment. Its refusal is temporary,
// not a persistent runtime failure. Share recovery across all channel families;
// retain unrelated errors (approval, connection, tool failures) for the user.
function clearTerminalSendNotice(info) {
  if (!/^终端接管中，(?:请先交回卡片后再发送|这条消息未发送)/.test(info.nativeActionError || '')) return false;
  info.nativeActionError = null;
  return true;
}

// （发送路由、状态行、换号、问一下、键盘），交接后元数据对了它们就都对。
const STRUCTURED_BACKEND = Object.freeze({ claude: 'claude-stream-json', codeagent: 'acp', dsh: 'acp', codex: 'codex-app-server',
  ...Object.fromEntries(require('./acp-cli-families').kinds().map(k => [k, 'acp'])) });
function followChannelMeta(info, channel) {
  if (channel === 'pty' || channel === 'pty-attached') {
    if (info.agentRuntime === 'pty' && !info.runtimeBackend) return false;
    info.agentRuntime = 'pty';
    info.runtimeBackend = null;
    if (info.nativeRuntime && typeof info.nativeRuntime === 'object') info.nativeRuntime = { ...info.nativeRuntime, connection: 'disconnected' };
    return true;
  }
  if (channel === 'structured' && (info.agentRuntime === 'pty' || !info.runtimeBackend) && info.channelPrimary === 'structured') {
    const backend = STRUCTURED_BACKEND[require('./channel/registry').channelFamily(info.kind)];
    if (!backend) return false;
    info.agentRuntime = null;
    info.runtimeBackend = backend;
    return true;
  }
  return false;
}

// 换到终端：清掉原生后端标记与快照，恢复后 agentRuntime='pty'、runtimeBackend=null，卡片按终端会话读取；
// 换到结构化：runtimeBackend 由 createSession 按 native 后端重新写入。
// relaunchStructured 的 sameIdFallback、relaunchPty 的 channelHandoffId 透传到建会话 opts，由 Claude 启动函数使用。
// 适配器冷接时给的最新 model / effort 也带上（终端里改过模型，交回后不退回旧值）。
function channelLaunchOverrides(channel, options = {}) {
  const { manual = false, sameIdFallback, channelHandoffId, model, effort, newThread, resumeId,
    args, command, env, dsh } = options;
  const sqliteHome=options.sqliteHome || env?.CODEX_SQLITE_HOME;
  return {
    channelRuntime: channel,
    ...(newThread === true ? { codexSid: null, geminiChatId: null, acpSid: null, kimiSid: null, kimiSessionDir: null, channelFreshThread: true } : {}),
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof effort === 'string' && effort ? { effort } : {}),
    ...(newThread === true || resumeId === null ? { channelNewThread: true } : {}),
    ...(Object.hasOwn(options, 'resumeId') ? { channelResumeId: resumeId } : {}),
    ...(Array.isArray(args) ? { channelPtyArgs: [...args] } : {}),
    ...(typeof command === 'string' && command.trim() ? { channelPtyCommand: command } : {}),
    ...(env && typeof env === 'object' ? { channelLaunchEnv: { ...env } } : {}),
    ...(typeof sqliteHome === 'string' && sqliteHome ? { channelSqliteHome: sqliteHome, codexHistorySqliteHome: sqliteHome } : {}),
    channelManual: channel === 'pty' && manual === true,
    ...(sameIdFallback !== undefined ? { sameIdFallback } : {}),
    ...(channelHandoffId ? { channelHandoffId: String(channelHandoffId) } : {}),
    // DSH 适配器给的会话参数（managedByChannel、终端事件日志、就绪参数）：只随这次启动传入，不落盘。
    ...(dsh && typeof dsh === 'object' ? { channelDsh: { ...dsh } } : {}),
    ...(channel === 'pty' ? { runtimeBackend: null, nativeRuntime: null, nativeConfig: null } : { agentRuntime: null }),
  };
}

function createChannelHost(manager) {
  const session = id => manager.sessions?.get(id) || null;
  // 挂接终端迟到完成（交接已超时 / 被强制出口取代）时，立刻摘掉自己挂上的终端，不留第二个写入方。
  const attachLive = async (ctx, pending) => {
    const token = ctx.channelToken;
    const superseded = () => Object.assign(new Error('这次挂接已被取代'), { code: 'SUPERSEDED' });
    if (typeof token === 'function' && !token()) throw superseded();   // 已作废：不再挂
    const handle = await pending();
    if (typeof token === 'function' && !token()) {
      // 只摘自己挂上的那个（之后的新交接若已挂了别的终端，不动它）。
      try { const s = session(ctx.sessionId); if (!s?.attachedPty || s.attachedPty === handle) await manager.stopAttachedPty(ctx.sessionId, {}); } catch (error) { console.warn('[channel] stop superseded attach failed:', ctx.sessionId, error.message); }
      throw superseded();
    }
    return handle;
  };
  const isStructured = s => !!s && isStructuredBackend(s.info);
  try { require('./channel/tool-activity').attach(manager); } catch {}
  const host = {
    context(sessionId) {
      // 取值器：交接中会话对象会被换成新进程，适配器每次读到的都是当前这一份。
      const info = () => session(sessionId)?.info || manager._channelResumeMeta?.get(sessionId) || {};
      const ctx = {
        sessionId,
        get kind() { const i = info(); return i.transcriptKind || i.kind; },
        get info() { return info(); },
        get cwd() { return info().cwd; },
        get handle() { return session(sessionId)?.pty || null; },
        // 修订 1：当前结构化句柄 / 当前 PTY 句柄（挂接的 TUI 优先），不存在为 null。
        get structured() { const s = session(sessionId); return isStructured(s) ? s.pty : null; },
        get pty() { const s = session(sessionId); return s?.attachedPty || (s && !isStructured(s) ? s.pty : null); },
        // 构建结构化 session 用的启动参数（建会话时的 opts、cwd、env）。
        get options() { return session(sessionId)?.channelLaunch || null; },
        get transcriptPath() { return info().transcriptPath || null; },
        // 建会话时的 opts / env，以及 HubData 目录。
        get opts() { return session(sessionId)?.channelLaunch?.opts || null; },
        get env() { return session(sessionId)?.channelLaunch?.env || null; },
        get dataDir() { return require('./data-dir').getHubDataDir(); },
        stopCurrent: (o = {}) => manager.stopSessionForChannel(sessionId, o),
        precheckLaunch: channel => manager.precheckChannelLaunch?.(sessionId, channel),
        // 带上控制器给的交接代号，作废的交接不再启动、启动了也会自己停掉。
        relaunchStructured: (o = {}) => manager.switchSessionChannel(sessionId, 'structured', { ...o, channelToken: ctx.channelToken }),
        // 统一入口：relaunchPty({resumeId, attach, command|args, env, remoteUrl}) 与 startPty 同义。
        relaunchPty: (o = {}) => ctx.startPty(o),
        // 修订 1：PTY 的启动与结束都交给 core（node-pty、隐藏窗口、进程树结束）。
        //   attach=false：以终端重开同一会话（冷接）；attach=true：在会话上挂第二个终端（热接，command 或 args 必填）。
        startPty: (o = {}) => (o.attach
          ? attachLive(ctx, () => manager.spawnAttachedPty(sessionId, { command: o.command || [].concat(o.args || []).join(' '), cwd: o.cwd, env: o.env }))
          : manager.switchSessionChannel(sessionId, 'pty', { ...o, channelToken: ctx.channelToken })),
        stopPty: (handle = null, o = {}) => {
          const s = session(sessionId);
          if (s?.attachedPty && (!handle || handle === s.attachedPty)) return manager.stopAttachedPty(sessionId, o);
          // 只收挂接终端的调用（attachedOnly）找不到挂接句柄时什么都不停——绝不落到停主进程（共享 serve / 宿主）。
          if (o.attachedOnly) return true;
          return manager.stopSessionForChannel(sessionId, o);
        },
        // 适配器可要更多行（引导页标题在屏幕上半时，默认末尾 12 行看不到）。
        screenText: (o = {}) => manager.getChannelScreenText?.(sessionId, o) || '',
        writeRaw: data => { const s = session(sessionId); const p = s?.attachedPty || s?.pty; if (p && typeof p.write === 'function') p.write(data); },
        // 真实按键（prelude 处理信任提示、横幅、🔒）；与 writeRaw 同义。
        writeKeys: keys => ctx.writeRaw(keys),
        // 修订 6 K3：按键次数按当前 PTY 句柄记（新终端从 0 开始）；句柄没登记屏幕时返回 null，由调用方自己计数。
        consumePreludeRetry: (key, max = 3) => {
          const s = session(sessionId); const p = s?.attachedPty || s?.pty;
          const screen = require('./channel/screen');
          return p && screen.hasPty(p) ? screen.consumeRetry(p, key, max) : null;
        },
        // 在会话上挂一个终端跑 command（等同 startPty({attach:true, command})），返回 {pid}。
        spawnPty: (command, o = {}) => { const p = manager.spawnAttachedPty(sessionId, { command, env: o.env, cwd: o.cwd }); return { pid: p.pid, handle: p }; },
        killPty: (o = {}) => ctx.stopPty(null, o),
        // 等 PTY 就绪：循环读屏幕，prelude 认出遮挡就按键，isReady 为真时返回。
        // 修订 4 第 9 条签名 waitPtyReady(handle, {prelude, maxRetries, retryDelayMs})；也接受只传选项对象。
        async waitPtyReady(handleOrOpts = {}, maybeOpts = undefined) {
          const opts = maybeOpts || (handleOrOpts && typeof handleOrOpts.write !== 'function' ? handleOrOpts : {});
          const { timeoutMs = 30000, prelude = null, isReady = null, intervalMs = 300, maxRetries = 10, retryDelayMs = 500, screenLines = 0 } = opts;
          const deadline = Date.now() + timeoutMs;
          let presses = 0;
          while (Date.now() < deadline) {
            const text = ctx.screenText(screenLines ? { lastLines: screenLines } : undefined);
            const action = typeof prelude === 'function' ? prelude(text) : null;
            // 控制器在 ready 期间已有持续监视（ctx.preludeManaged）：这里只判就绪，不另按键，免得两边都按 R。
            const budget = action?.keys && !ctx.preludeManaged
              ? (ctx.consumePreludeRetry(String(action.id || action.keys), action.maxRetries ?? maxRetries) ?? presses < (action.maxRetries ?? maxRetries))
              : false;
            if (budget) {
              ctx.writeRaw(action.keys); presses++;
              await new Promise(r => setTimeout(r, action.delayMs ?? retryDelayMs)); continue;
            }
            const ready = typeof isReady === 'function' ? await isReady(text) : !!manager.getGroupChatReady?.(sessionId);
            if (ready) return true;
            await new Promise(r => setTimeout(r, intervalMs));
          }
          throw Object.assign(new Error(`终端 ${Math.round(timeoutMs / 1000)} 秒内未就绪`), { code: 'TIMEOUT' });
        },
        killTree: (pid, o = {}) => manager.killChannelProcessTree(sessionId, pid, o),
        log: (event, detail) => manager.emit?.('channel-log', { sessionId, event, detail }),
      };
      return ctx;
    },
    async deliver(sessionId, text, { source = 'user', options = {} } = {}) {
      const s = session(sessionId);
      if (!s) return Promise.resolve({ ok: false, notSent: true, error: 'no-session' });
      const kind = s.info.transcriptKind || s.info.kind;
      const watcher = require('./group-chat-watcher');
      const result = await watcher.sendToPty(sessionId, text, kind, { requireReady: false, ...options, channelSource: source, [CHANNEL_ROUTED]: true });
      if (result?.ok && !result.queued && !result.notSent && !result.needsTerminal && result.sendStatus !== 'stuck'
          && session(sessionId) === s && clearTerminalSendNotice(s.info)) {
        manager.emit('session-updated', manager._toPublic(s.info));
      }
      return result;
    },
    // session/new 可能正好赶上自己的后台备份。不要在主线程同步等自己释放名称锁。
    // 先让后续快照带上新编号的写权，再排到同一会话已有的写入后面，真正落盘时重读当前 info。
    enqueueBinding(sessionId, fence, commit) {
      const store = require('./session-store');
      const owner = session(sessionId);
      if (!owner || !store.hasPendingWrite(sessionId)) return null;
      owner.info.channelFence = fence;
      return store.withWriteLock(sessionId, () => commit(session(sessionId) === owner));
    },
    setChannel(sessionId, { channel, fence, channelPrimary, manual, unknownTool = null } = {}) {
      const s = session(sessionId);
      if (!s) return;
      const epoch = manager._channelController?.getState(sessionId)?.epoch;
      Object.assign(s.info, { channel, channelFence: fence, channelManual: channel === 'pty' && manual === true,
        ...(Number.isSafeInteger(epoch) ? { channelEpoch: epoch } : {}), ...(channelPrimary ? { channelPrimary } : {}), channelUnknown: unknownTool || null });
      if (channel === 'structured') clearTerminalSendNotice(s.info);
      // 热挂接时结构化后端仍在用，改掉 runtimeBackend 会让宿主把它当成已不是结构化会话。
      // fence 持久化必须先于任何新的写入：同步落盘；落盘失败抛给控制器，拒绝这次写权变更，不静默继续。
      if (require('./session-store').saveSessionFile(sessionId, { ...s.info, updatedAt: Date.now() }) === false) {
        throw new Error('会话名称已更新，本次记录未保存，请重新打开会话');
      }
      try { manager.emit('session-updated', manager._toPublic(s.info)); } catch {}
      // 交回结构化：起结构化时补进来的终端轮次发生在界面还当它是终端会话的时候，那次刷新信号被按终端处理。
      const handle = s.pty;
      if (channel === 'structured' && handle && typeof handle === 'object' && 'threadId' in handle) {
        // catchUp：终端可能连聊了几轮，卡片按整段历史补齐（不按单轮 / 旧 turnId 裁剪），所以不带 turnId。
        try { manager.emit('codex-content-updated', { sessionId, threadId: handle.threadId, turnId: null, catchUp: true,
          epoch: handle.runtime?.epoch, revision: handle.contentRevision, reason: 'channel-structured' }); } catch {}
      }
    },
    // 交接进行中的状态落盘（停来源之前），结束时清掉。
    persistHandoff(sessionId, handoff) {
      const s = session(sessionId);
      if (!s) return;
      s.info.channelHandoff = handoff || null;
      require('./session-store').saveSessionFile(sessionId, { ...s.info, updatedAt: Date.now() });
    },
    // PID 合同：{killablePids:{pid,birth}[], sharedHostPid, attachedPid}；出生时间没核实的 PID 不进 killablePids；共享宿主只做归属核对，控制器永不结束它。
    channelPids: sessionId => manager.channelPids?.(sessionId) || { killablePids: [], sharedHostPid: null, attachedPid: null },
    currentPid: sessionId => { const p = manager.channelPids?.(sessionId); return p ? (p.currentPid || p.killablePids?.[0]?.pid || null) : null; },
    // 全局保护名单（共享 serve、DSH 卡片宿主）：原样交给 process-tree 的 protectedPids。
    protectedPids: () => manager.protectedChannelPids?.() || [],
    isProtectedPid: pid => (manager.protectedChannelPids?.() || []).includes(Number(pid)),
    wasTurnActive: sessionId => ['running', 'waiting', 'submitting'].includes(session(sessionId)?.info?.nativeRuntime?.state)
      || session(sessionId)?.info?.status === 'running',
    // 状态行「工具正在跑」——结构化运行态里有未结束的工具调用。
    // 按结构化事件判断（Claude tool_use/tool_result、Codex/ACP items），见 core/channel/tool-activity.js。
    isToolRunning: sessionId => { const r = session(sessionId)?.info?.nativeRuntime; return !!(r && (r.activeTool || r.toolRunning || (Array.isArray(r.activeTools) && r.activeTools.length))) || require('./channel/tool-activity').isToolRunning(manager, sessionId); },
    activeTool: sessionId => require('./channel/tool-activity').activeTools(manager, sessionId)[0] || null,
    // Claude 结构化「正在提交给 Claude」（state=starting，首个输出前）也算本轮在跑——
    // 此时点「后台」要登记延后，不能直接冷接把刚提交的这一轮打断。
    // 走终端时 CLI 已退回宿主 shell（被杀 / 崩溃 / /exit）：hook 记下的「在跑」是残留，不算回合在跑。
    isTurnActive: sessionId => !host.terminalCliExited(sessionId) && (!!manager.isAgentTurnActive?.(sessionId)
      || ['running', 'waiting'].includes(session(sessionId)?.info?.nativeRuntime?.state)
      // 提交中只在结构化在线时认（走终端时 nativeRuntime 是停下前的旧快照，别让它一直挂成在跑）。
      || (!!session(sessionId)?.info?.runtimeBackend && ['starting', 'submitting'].includes(session(sessionId)?.info?.nativeRuntime?.state))
      // 走终端时以 CLI hook 报的会话状态为准（终端里跑 ping 等长命令时 status=running）：漏判会让卡片发话直接抢切。
      || (!session(sessionId)?.info?.runtimeBackend && session(sessionId)?.info?.status === 'running')),
    // 真实终端（冷接，终端是写入方）里的 CLI 已退出（PowerShell 还活着，PTY 没关）——只认进程凭据：
    // probeTerminalCli 记下过 shell 下面的 CLI 进程，它已退出、且 shell 下面没有新的子进程。屏幕上的 shell 提示符不算凭据。
    // 只看走终端的会话；挂接终端、结构化在线时恒为 false。
    terminalCliExited(sessionId) {
      const s = session(sessionId);
      if (!s?.pty || s.pty.closed || s.attachedPty || s.info?.runtimeBackend) return false;
      const rec = s.terminalCli;
      if (!(rec && rec.handle === s.pty && rec.gone)) return false;
      // 退出凭据之后又有新的 hook 回合（用户在 shell 里重新拉起并发了话）：旧凭据立即作废（窄审 r2 Codex）。
      if (host.turnStartSeq(sessionId) > (rec.gone.seq ?? Infinity)) { rec.gone = null; rec.listedAt = 0; return false; }
      return true;
    },
    /**
     * 查一次真实终端里的 CLI 进程（控制器走终端期间轮询）：记下 shell（PTY 根进程）的子进程；记下的都已退出时
     * 再列一次子进程（限频），没有新的才记为「已退出」并带上退出的 PID；有新的（用户在 shell 里重新拉起）就换成新的。
     * 列进程失败、从没见过 CLI 进程时一律按「不知道」，不算退出。
     * match（适配器的 cliProcessPattern，按进程名 + 命令行认）：只把认得出是 CLI 本身的子进程当 CLI——
     * 用户在 shell 里跑 ping、git 之类不算「CLI 回来了」（窄审 r2 N1）；没给时任何子进程都算（旧口径）。
     * @returns {Promise<{exited:boolean, pid?:number, unknown?:boolean}>}
     */
    async probeTerminalCli(sessionId, { tree = require('./channel/process-tree'), now = Date.now, listGapMs = 3000, match = null, fresh = false } = {}) {
      const s = session(sessionId);
      if (!s?.pty || s.pty.closed || s.attachedPty || s.info?.runtimeBackend) { if (s) s.terminalCli = null; return { exited: false, unknown: true }; }
      const shellPid = Number(s.pty.pid);
      if (!(shellPid > 0)) return { exited: false, unknown: true };
      let rec = s.terminalCli;
      if (!rec || rec.handle !== s.pty) rec = s.terminalCli = { handle: s.pty, pids: [], gone: null, listedAt: 0 };
      const live = rec.pids.filter(p => tree.alive(p.pid));
      if (live.length) { rec.pids = live; rec.gone = null; return { exited: false, pid: live[0].pid }; }
      // fresh：要据此动手（交回、扣话）前不限频，现查一次——退出后几秒内重新拉起的 CLI 不能被旧凭据压掉。
      if (fresh || now() - rec.listedAt >= listGapMs) {
        rec.listedAt = now();
        let children;
        try { children = await tree.childrenOf(shellPid); } catch { return rec.gone ? { exited: true, pid: rec.gone.pid } : { exited: false, unknown: true }; }
        if (s.terminalCli !== rec) return { exited: false, unknown: true };
        const isCli = row => !(match instanceof RegExp) || match.test(String(row.name || '')) || match.test(String(row.cmd || ''));
        const cli = children.filter(isCli);
        if (cli.length) { rec.pids = cli.map(({ pid, birth }) => ({ pid, birth })); rec.gone = null; return { exited: false, pid: cli[0].pid, cli: true }; }
        // 退出凭据绑定到具体进程（pid + 出生时间）与当时的 hook 回合序号。
        if (rec.pids.length) { rec.gone = { pid: rec.pids[0].pid, birth: rec.pids[0].birth, at: now(), seq: host.turnStartSeq(sessionId) }; rec.pids = []; }
      }
      if (rec.gone && !host.terminalCliExited(sessionId)) return { exited: false, unknown: true };
      return rec.gone ? { exited: true, pid: rec.gone.pid } : { exited: false, unknown: true };
    },
    // 终端输出计数（C08：回车后的等待上限到点时终端仍在输出就顺延）。
    outputMark: sessionId => { try { return Number(manager.getSessionOutputMark?.(sessionId)) || 0; } catch { return 0; } },
    // CLI hook（UserPromptSubmit）报的回合开始序号，每起一轮加 1（C08：终端里每次回车按序号认领）。
    turnStartSeq: sessionId => { try { return Number(manager.getAgentTurnStartSeq?.(sessionId)) || 0; } catch { return 0; } },
    // 真实终端里的 CLI 退出：清掉 hook 留下的「正在工作」（被杀时不会再有 Stop hook），状态行如实变化。
    noteTerminalExit(sessionId) {
      const s = session(sessionId);
      if (!s?.info) return false;
      const changed = s.agentTurnActive === true || s.info.status === 'running';
      s.agentTurnActive = false;
      if (s.info.status === 'running') s.info.status = 'idle';
      if (changed) { try { manager.emit('session-updated', manager._toPublic(s.info)); } catch {} }
      return changed;
    },
    // 破坏性 / 换线程斜杠命令（/logout /exit /resume 等）判定：core/slash-command-route.js blockedForSession。
    // 控制器只对受管会话调用；source 缺省按用户亲手输入写说明。
    // 「按原文发送」（literal）不豁免这里：CLI 只认首个词，/logout 按原文送进去照样会被执行。
    slashBlocked(sessionId, text, source = 'user') {
      return require('./slash-command-route').blockedForSession(session(sessionId)?.info || null, text, { source }) || null;
    },
    // 走终端时 CLI 在等用户确认（权限 / 选择，Claude Notification hook 记成 needs-input）。
    terminalNeedsInput: sessionId => {
      const info = session(sessionId)?.info;
      return !!info && !info.runtimeBackend && (info.needsUserInput === true || info.attentionState === 'needs-input');
    },
    async interrupt(sessionId) {
      const p = session(sessionId)?.pty;
      if (typeof p?.interrupt === 'function') return p.interrupt();
      if (p && typeof p.write === 'function') p.write('\x1b');
      return null;
    },
    holderOf(sessionId) {
      const s = session(sessionId);
      const pid = Number(s?.pty?.runtime?.childPid || s?.pty?.pid);
      // 真实出生时间（建会话后后台核实并缓存）；还没核实时为 null，不拿当前时刻冒充。
      return pid > 0 ? { pid, birth: manager._channelBirth?.(s, pid) || null } : null;
    },
    isChannelDead(sessionId) {
      const s = session(sessionId);
      if (!s?.pty || s.pty.closed) return true;
      const state = s.info?.nativeRuntime?.connection;
      return ['disconnected', 'exited', 'failed', 'closed'].includes(String(state || ''));
    },
    // 待发箱对账：剥掉 Hub 自己附的规则 / 工作区规则 / 梦境索引块与粘贴外壳，只比用户的话。
    cleanUserText: text => require('./synthetic-user-filter').splitHubEnvelopes(text).text,
    rebindOwner(sessionId) { manager._refreshOpenIdentity?.(sessionId); },
  };
  return host;
}

module.exports = { followChannelMeta, STRUCTURED_BACKEND, createChannelHost, channelLaunchOverrides, CHANNEL_ROUTED };
