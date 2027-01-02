'use strict';

const { planSessionFork } = require('../../core/session-fork-plan.js');
const {
  buildSessionResumeMeta,
  nativeSessionIdentity,
  runtimeKindForSession,
  sessionModelId,
  supportsRecoverableSession,
} = require('../../core/session-capabilities.js');
const {
  isClaudeModelSelection,
  isCodexConversationModelId,
} = require('../../core/model-options.js');
const {
  captureClaudeModelPreference,
  restoreClaudeModelPreference,
} = require('../../core/claude-model-preference-guard.js');

const NATIVE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_MODEL_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function isSafeNativeSessionId(value) {
  return typeof value === 'string' && NATIVE_SESSION_ID_RE.test(value);
}

// 旧 PTY 的退出回调把会话从 SessionManager 里删掉，才算收尾完成（归属已释放）。
function waitForSessionGone(sessionManager, sessionId, { timeoutMs = 15000, intervalMs = 50 } = {}) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    // 过渡中的会话（CodeAgent-Lite 改回终端）getSession 仍有值，这里只看真实的会话对象是否已退出。
    const live = () => (typeof sessionManager.hasLiveSession === 'function' ? sessionManager.hasLiveSession(sessionId) : !!sessionManager.getSession(sessionId));
    const check = () => {
      if (!live()) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function registerSessionIpc(ipcMain, deps) {
  const {
    app = null,
    registerSessionForTap = () => {},
    sendToRenderer,
    sessionManager,
    meetingManager,
    workspaceService,
    resumeSession,
    getTerminalOutputBatchStats = () => null,
    getPersistedSessions = () => [],
    ensureLaunchAuth,
    prepareLaunchAuth,
    requestModelConfirmation,
    cancelModelConfirmation,
    // 登录窗口打开后多久看一次凭证（单测可缩短）；获取模型权限的实现（单测可替换）。
    codeagentLoginPollMs = 3000,
    codeagentProbeModels = null,
    codeagentCommandVersionProbe = null,
    // 经 CodeAgent serve 读模型清单与额度的实现（单测可替换，core/codeagent-serve.js readAccount）
    codeagentServeRead = null,
    codeagentQuotaNow = Date.now,
    // 开 Hub 后多久在后台补读模型清单（单测可缩短）
    codeagentStartupProbeMs = 20000,
    // 终端会话换权限档冷重启后，等新 CLI 真正能接收输入（单测可替换；缺省用首句发送同一套就绪判定）。
    permissionRestartReady = (sessionId, kind, maxMs) => require('../../core/group-chat-watcher').waitCliReady(sessionId, kind, maxMs),
    permissionRestartReadyMs = 45000,
    // 启动中心选中 CodeAgent 时预热卡片共享 serve（单测可替换）
    codeagentServePrewarm = options => require('../../core/codeagent-serve-prewarm').prewarm(options),
  } = deps;
  require('./codex-backstage-handlers').registerCodexBackstageIpc(ipcMain, { sessionManager });
  require('./session-export-handlers').registerSessionExportIpc(ipcMain);
  require('./attendance-share-handlers').registerAttendanceShareIpc(ipcMain);
  require('../../core/codex-fast-command').registerCodexSpeedIpc(ipcMain,{sessionManager,sendToRenderer});
  ipcMain.on('hub:ui-theme', (_event, theme) => sessionManager.setPresentationTheme?.(theme));

  const lastResizeBySid = new Map();
  ipcMain.handle('hub:feedback-ping', () => ({ok:true}));
  ipcMain.handle('session:open-status', async (_event, sessionId, options = {}) => {
    // 核对占用要用进程启动时间：先异步查好（同步核对只读缓存，主线程不同步等 powershell，2026-12-04）。
    const owners = sessionManager._openOwners?.();
    if (owners?.needsBirthCheck?.(sessionId)) { try { await owners.prefetchBirths(); } catch { /* 查不到按身份不明走安全分支 */ } }
    let owner;
    try { owner = owners?.owner(sessionId, true); }
    catch (error) {
      // 进程身份还没查好（预查失败、或查完后又有别的 Hub 写入新 PID）：说一句人话，不把原始 IPC 错误抛给界面（审查 P1-3）。
      return { available: false, message: error?.code === 'BIRTH_PENDING' ? '正在核对会话占用状态，请稍后重试' : (error?.message || String(error)) };
    }
    // 本 Hub 的预约允许普通重复选择；显式重试另由 resume-session:status 判断。
    if (!owner || owner.pid === process.pid) {
      // 重选时核对运行表：进程已启动但原回包尚未完成时，直接接回已有会话。
      const live = options.reconcile ? sessionManager.getSession(sessionId) : null;
      if (live) sendToRenderer('session-created', { session: live });
      return {available:true};
    }
    return {available:false, message:require('../../core/session-open-ownership').occupied(owner).message};
  });
  const claudeModelPreferenceGuards = new Map();
  let claudeFastQueue = Promise.resolve();

  // Only affects the next new user submission. Never restart a process or replay a turn.
  ipcMain.on('codeagent:prepare-on-input', (_event, id) => {
    const driver = sessionManager.sessions?.get(id)?.pty;
    if (driver?.runtime?.connection !== 'unstarted' || !driver.prepareOnInput) return;
    driver.prepareOnInput().catch(error => console.warn('[codeagent] prepare on input failed:', id, error.message));
  });

  ipcMain.handle('session:set-task-mode', (_event, payload = {}) => {
    const { composerModeFor, normalizeTaskMode } = require('../../core/task-mode');
    const sessionId = payload?.sessionId, taskMode = normalizeTaskMode(payload?.taskMode);
    const session = sessionManager.getSession(sessionId);
    if (!taskMode || !composerModeFor(session)) {
      return { ok: false, message: '当前会话无法切换任务模式，请从启动中心新建。' };
    }
    const updated = sessionManager.updateSessionMeta(sessionId, { taskMode });
    if (!updated) return { ok: false, message: '没有保存成功，请重新打开会话后再试。' };
    // 当场落盘（与切模型一致）：不等界面防抖存盘，进程先退出或 Hub 崩溃后重启也是新档（三档补审）。
    try { const saved = sessionManager.getSession(sessionId); if (saved) require('../../core/session-store').saveSessionFile(sessionId, saved); }
    catch (error) { console.warn('[task-mode] 切档后落盘失败：' + error.message); }
    return { ok: true, taskMode };
  });

  ipcMain.handle('session:set-fast', (_event, payload = {}) => {
    const task = async () => {
      const {sessionId,enabled} = payload;
      const session = sessionManager.getSession(sessionId);
      if (typeof enabled !== 'boolean' || !session) return {ok:false,message:'会话或速度设置无效'};
      const {claudeSupportsFast,pendingSpeedSwitches} = require('../../core/session-speed');
      // A connected native engine already said whether it serves Fast. Trusting
      // only the model table would refuse to turn Fast back off on a model the
      // table does not know yet.
      const engineServesFast = session.nativeRuntime?.fastMode === true;
      if (String(session.kind).replace(/-resume$/, '') !== 'claude'
          || !(claudeSupportsFast(session.currentModel?.id) || engineServesFast)) {
        return {ok:false,message:'当前 Claude 型号未确认支持 Fast，请先选择明确的受支持型号'};
      }
      if (require('../../core/session-runtime-truth').sessionRuntimeIsActive(session) || session.status === 'running' || session.autonomous || process.env.CLAUDE_HUB_NO_FAST === '1') {
        return {ok:false,message:'请在会话空闲且允许 Fast 时切换'};
      }
      // Native sessions carry a protocol control for this. They have no
      // terminal to type `/fast` into, and apply_flag_settings never touches
      // the user's settings files, so the restore dance below is not needed.
      const nativeClaude = sessionManager.getNativeClaude?.(sessionId);
      if (nativeClaude) {
        pendingSpeedSwitches.add(sessionId);
        try {
          const result = await nativeClaude.setFastMode(enabled);
          const updated = sessionManager.updateSessionMeta(sessionId,{fastMode:enabled});
          if (!updated) return {ok:false,message:'Claude 已切换，但会话信息保存失败'};
          sendToRenderer('session-updated',{session:updated});
          return {ok:true,result:{fastMode:enabled},...(result?.warning ? {warning:result.warning} : {})};
        } catch (error) {
          return {ok:false,message:error.message};
        } finally { pendingSpeedSwitches.delete(sessionId); }
      }
      const {claudeSettingsPath,readJsonObject,writeJsonAtomic} = require('../../core/claude-model-preference-guard');
      const file = claudeSettingsPath();
      const previous = readJsonObject(file);
      const observer = require('../../core/claude-fast-command').observeClaudeFastCommand(sessionManager,sessionId,enabled);
      pendingSpeedSwitches.add(sessionId);
      try {
        const result = await require('../../core/group-chat-watcher').sendToPty(sessionId,`/fast ${enabled ? 'on' : 'off'}`,session.kind,
          {requireReady:false,localCommandObserver:observer});
        if (!result?.ok) return {ok:false,message:result?.message || 'Claude 未确认速度切换'};
        const updated = sessionManager.updateSessionMeta(sessionId,{fastMode:enabled});
        if (!updated) return {ok:false,message:'Claude 已切换，但会话信息保存失败'};
        sendToRenderer('session-updated',{session:updated});
        return {ok:true,result:{fastMode:enabled}};
      } finally {
        pendingSpeedSwitches.delete(sessionId);
        observer.dispose();
        // /fast persists a user default. Restore only our field, preserving
        // unrelated concurrent edits, just like the existing model guard.
        const current = readJsonObject(file);
        if (current.fastMode === enabled && previous.fastMode !== enabled) {
          if (Object.hasOwn(previous,'fastMode')) current.fastMode = previous.fastMode;
          else delete current.fastMode;
          writeJsonAtomic(file,current);
        }
      }
    };
    const pending = claudeFastQueue.then(task).catch(error=>({ok:false,message:error.message}));
    claudeFastQueue = pending;
    return pending;
  });

  const web = require('../../core/chatgpt-web-integration');
  ipcMain.handle('chatgpt-web:status', () => web.webStatus());
  ipcMain.handle('chatgpt-web:settings', () => web.openWebSettings());
  // 用户在界面上手动新建（IPC create-session）不受暂停影响，成功一次即解除（core/session-start-backoff.js）。
  const autoStartBackoff = require('../../core/session-start-backoff').createSessionStartBackoff({
    onPause: ({ kind, reason, waitMs }) => {
      console.warn(`[create-session] 自动新建 ${kind} 会话连续失败，暂停 ${Math.round(waitMs / 1000)} 秒：${reason}`);
      try { sendToRenderer('session-notice', { level: 'error', noticeKind: 'blocking',
        message: `后台自动新建 ${kind} 会话连续 3 次失败，已暂停重试：${reason}` }); } catch {}
    },
  });
  const createAutoSession = (arg) => {
    const kind = typeof arg === 'string' ? arg : arg?.kind;
    // 同步/异步形态与 createSession 保持一致：同步抛出的照旧同步抛出，返回 Promise 的照旧返回 Promise。
    let result;
    // 正式环境（有启动前检查）建会话本来就返回 Promise，暂停和启动前的同步检查失败也一律用 Promise 拒绝，调用方 .catch 能接住。
    try { autoStartBackoff.assertAllowed(kind); }
    catch (error) { if (ensureLaunchAuth) return Promise.reject(error); throw error; }
    try { result = createSession(arg, 'auto'); }
    catch (error) { autoStartBackoff.failed(kind, error); if (ensureLaunchAuth) return Promise.reject(error); throw error; }
    if (result && typeof result.then === 'function') {
      return result.then(session => { autoStartBackoff.succeeded(kind); return session; },
        error => { autoStartBackoff.failed(kind, error); throw error; });
    }
    autoStartBackoff.succeeded(kind);
    return result;
  };
  const notifyLocatorCreateFailed = (kind) => {
    try { void require('../../core/harness-locator').onSessionCreateFailed(kind).catch(() => {}); } catch {}
  };
  const createSession = (arg, source = 'user') => {
    const started = Date.now();
    try { return createSessionChecked(arg, source, started); }
    catch (error) {
      const kind = (typeof arg === 'string' ? arg : arg?.kind) || 'powershell';
      recordLaunchTiming({ kind, source, checksMs: Date.now() - started, ok: false, ...launchFailureFields(error) });
      notifyLocatorCreateFailed(kind);
      throw error;
    }
  };
  const createSessionChecked = (arg, source, started) => {
    // Back-compat: legacy callers pass just a kind string; newer callers pass { kind, opts }.
    let kind;
    let opts;
    if (typeof arg === 'string') {
      kind = arg;
      opts = {};
    } else if (arg && typeof arg === 'object') {
      kind = arg.kind;
      opts = { ...(arg.opts || {}) };
    } else {
      kind = 'powershell';
      opts = {};
    }
    // 后台自动开的会话带上来源，选模型时按「无人值守」处理（core/session-model-pin.js），不只靠 AUTO_PURPOSES 名单兜底（审查 P1-5）。
    if (source === 'auto' && !opts.source) opts.source = 'auto';
    require('../../core/company-ai-policy').assertKind(kind || 'powershell');
    if (require('../../core/company-ai-policy').companyOnly() && require('../../core/chatgpt-web-models').isChatgptWebModel(opts.model)) throw new Error('公司版只使用 CodeAgent');
    if (kind === 'chatgpt') {
      if (!require('../../core/chatgpt-web-models').isChatgptWebModel(opts.model)) throw new Error('请选择可用的 ChatGPT 模型');
      kind = 'codex';
    }
    if (require('../../core/chatgpt-web-models').isChatgptWebModel(opts.model)) {
      web.requireWebTools(opts.model);
      return require('../../core/chatgpt-web-startup').ensureWebReady(opts.model).then(() => {
        return createResolvedSession(kind, opts);
      });
    }
    // 社区版：缺少 CLI 先说清楚，再查登录（2026-10-28：没装 Claude 时，账号凭据检查先报「Claude 登录或配置文件无法读取」，
    // 盖过了「未找到 Claude Code CLI」，用户以为是登录问题）。session-manager 创建前同样检查一次。
    require('../../core/community-provider').assertProviderAvailable(kind || 'powershell');
    require('../../core/company-api-config').assertLaunchConfigured(kind || 'powershell', require('../../core/hub-config').getConfig(), opts || {});
    if (ensureLaunchAuth) {
      let checked = started;
      return ensureLaunchAuth(kind,opts).then(()=>require('../../core/codeagent-capabilities').prepareForKind(kind)).then(()=>{ checked = Date.now(); return createResolvedSession(kind,opts); })
        .then(session => { if (source === 'user') autoStartBackoff.succeeded(kind); recordLaunchTiming({kind, source, checksMs:checked-started, createMs:Date.now()-checked, ok:true, sessionId:session?.id || null}); return session; },
          error => { recordLaunchTiming({kind, source, checksMs:Date.now()-started, ok:false, ...launchFailureFields(error)}); notifyLocatorCreateFailed(kind); throw error; });
    }
    const resolved = createResolvedSession(kind, opts);
    if (resolved && typeof resolved.then === 'function') {
      return resolved.catch(error => { notifyLocatorCreateFailed(kind); throw error; });
    }
    return resolved;
  };
  // 失败行一定带原因：没有错误码的普通 Error 也记下第一行原文（截 200 字）；SQLite 错误另记 errcode，
  // 才分得清是锁忙（5）、损坏（11）还是别的。2026-11-11 的 24 次失败只记了 code:null，事后查不到原因。
  function launchFailureFields(error) {
    const message = String(error?.message || error || '').split(/\r?\n/)[0].slice(0, 200);
    return { code: error?.code || null, message: message || null,
      ...(Number.isInteger(error?.errcode) ? { errcode: error.errcode } : {}),
      ...(error?.cause && typeof error.cause !== 'object' ? { cause: String(error.cause) } : {}) };
  }
  // Where a launch spends its time: pre-launch checks versus building the session.
  function recordLaunchTiming(entry) {
    try {
      const file = require('node:path').join(require('../../core/data-dir.js').getHubDataDir(), 'diagnostics', 'launch-timings.jsonl');
      const fs = require('node:fs');
      fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
      try { if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.old'); } catch {}
      fs.appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', () => {});
    } catch {}
  }
  ipcMain.handle('session:prepare-launch-auth', async (_event, request = {}) => {
    // 公司 Claude 卡片只提前读可选参数。执行体由主进程定位，不做登录或通用命令探测。
    if (request.capabilitiesOnly === true) {
      if (request.kind === 'claude') setImmediate(() => {
        void require('../claude-preflight').prepareClaudeCapabilities().catch(() => {});
      });
      return { ok: true };
    }
    void require('../../core/codeagent-capabilities').prepareForKind(request.kind);
    await prepareLaunchAuth?.(request.kind, { launchProfile: request.launchProfile });
    // 选中 CodeAgent：后台预热卡片共享 serve（core/codeagent-serve-prewarm.js），不等它、失败静默。
    if (request.kind === 'codeagent') Promise.resolve().then(() => codeagentServePrewarm({ kind: request.kind, hints: request.codeagentHints, sessionManager })).catch(() => {});
    return { ok: true };
  });
  // 卡片成员标记只由 Hub 建成员时加（组队、群聊），界面层传来的不认（终审 4 建议）。
  ipcMain.handle('create-session', (_e, arg) => {
    // 原生入口早于模型策略、工具勾选和规则注入。个人 CLI 从自己的配置读取账号和权限。
    if (arg?.opts?.taskMode === 'native') {
      if (arg.kind !== 'codeagent') throw new Error('只有本机 CodeAgent 可选择原生终端。');
      require('../../core/company-ai-policy').assertKind(arg.kind);
      return createSession(require('../../core/codeagent-native-terminal').nativeTerminal(arg.opts));
    }
    if (arg && typeof arg === 'object' && arg.opts && typeof arg.opts === 'object' && 'codeagentMemberCard' in arg.opts) {
      arg = { ...arg, opts: { ...arg.opts } };
      delete arg.opts.codeagentMemberCard;
    }
    // Hub 小工具勾选（包2 第二版）：新建面板显式传了就记住（下次新建沿用）；快捷键、最近配置等没传的，新建时用记住的那组，
    // 恢复已有会话由 session-manager 按会话记录沿用。程序化入口（组队、hub session new、助理）不经这里，默认都不挂。
    try {
      const selection = require('../../core/hub-tools-mcp/selection');
      const dataDir = require('../../core/data-dir.js').getHubDataDir();
      // 命令面板、快捷键只传字符串 kind（复审#4）：先规整成 { kind, opts }，同样注入记住的勾选。
      if (typeof arg === 'string') arg = { kind: arg, opts: {} };
      else if (arg && typeof arg === 'object' && !(arg.opts && typeof arg.opts === 'object')) arg = { ...arg, opts: {} };
      if (arg && typeof arg === 'object' && arg.opts && typeof arg.opts === 'object') {
        const picked = selection.normalize(arg.opts.hubTools);
        if (picked) selection.savePick(dataDir, picked);
        else arg = { ...arg, opts: { ...arg.opts, hubToolsRemembered: selection.loadPick(dataDir) } };
      }
    } catch (error) { console.warn('[hub-tools] 勾选读写失败：', error && error.message); }
    return createSession(arg);
  });

  function createResolvedSession(kind, opts) {
    const isResumePicker = typeof kind === 'string' && kind.endsWith('-resume');
    // Native resume pickers must start in their historical/default scope when
    // the caller has no known cwd. Creating a fresh scratch here makes the CLI
    // picker unable to see the sessions it is supposed to resume.
    if (workspaceService && !opts.meetingId && (!isResumePicker || opts.cwd)) {
      const workspaceMeta = { label: opts.workspaceLabel, select: false };
      if (typeof opts.workspaceDraft === 'boolean') workspaceMeta.draft = opts.workspaceDraft;
      const workspace = workspaceService.resolveForSession(opts.cwd, workspaceMeta);
      opts.cwd = workspace.path;
    }
    return require('../session-model-creation').createSessionWithModelPolicy({ kind, opts,
      contextLabel: opts.modelCreationContext || (opts.title ? `新建会话 ${opts.title}` : '新建会话'),
      requestConfirmation: requestModelConfirmation, sendToRenderer,
      create: (runtimeKind, launchOpts) => {
        // 会话进程已建好后的登记步骤没成，不能让整次创建报「创建失败」（会话已在侧栏、用户会重复点）：
        // 照常通知界面，并把没成的一步带回，由界面给一行提示（renderer/session-create-outcome.js）。
        // createRequestId 是新建弹窗这次请求的标识，不交给会话本身，只随 session-created 事件带回，界面据此认出「这次建的那个」。
        const { createRequestId, ...sessionOpts } = launchOpts;
        // 只给用户从启动中心打开的新卡。后台任务、重启和恢复无需等待用户输入。
        if (createRequestId && runtimeKind === 'codeagent') sessionOpts.prepareOnInput = true;
        const created = session => {
          let createWarning = null;
          try {
            const tap = registerSessionForTap(session);
            if (tap && tap.ok === false) createWarning = { step: tap.step || 'tap', message: tap.message || '未知原因' };
          } catch (error) {
            createWarning = { step: 'tap', message: error?.message || String(error) };
            console.warn('[create-session] tap register failed:', error);
          }
          sendToRenderer('session-created', { session, ...(createRequestId ? { createRequestId } : {}) });
          return createWarning ? { ...session, createWarning } : session;
        };
        const result = require('../../core/session-open-ownership').retryWhenOwnershipBusy(() => sessionManager.createSession(runtimeKind, sessionOpts));
        return result?.then ? result.then(created) : created(result);
      },
    });
  }

  // 分支编号要看「现存 + 已持久化」两边，否则重启后分支序号会从头再来一遍。
  function forkSiblingPool() {
    const persistedSessions = getPersistedSessions();
    return [
      ...(typeof sessionManager.getAllSessions === 'function' ? sessionManager.getAllSessions() : []),
      ...(Array.isArray(persistedSessions) ? persistedSessions : []),
    ];
  }

  const forkSession = (request, verifiedSource = null) => {
    const sourceSessionId = request && typeof request === 'object'
      ? request.sourceSessionId
      : request;
    const rendererTitle = request && typeof request === 'object'
      ? request.sourceTitle
      : null;
    // Only internal callers can pass an already verified persisted source.
    // The public IPC below still accepts just its original request argument.
    const source = verifiedSource || (typeof sourceSessionId === 'string'
      ? sessionManager.getSession(sourceSessionId)
      : null);
    const plan = planSessionFork({
      source,
      siblingPool: forkSiblingPool(),
      meeting: source && source.meetingId && meetingManager && typeof meetingManager.getMeeting === 'function'
        ? meetingManager.getMeeting(source.meetingId)
        : null,
      rendererTitle,
      runtimeKind: source ? runtimeKindForSession(source) : '',
    });
    if (!plan.ok) return plan;
    // 分支沿用源会话的场景（core/session-scenes.js）：同一份系统提示，接着同一段对话
    if (source && require('../../core/session-scenes').isScenePurpose(source.purpose)) plan.opts.purpose = source.purpose;

    const { kind, opts } = plan;
    const createFork = (preparedOpts = opts) => {
      const created = session => {
        registerSessionForTap(session);
        sendToRenderer('session-created', { session });
        return { ok: true, session };
      };
      // 模型不可用时和新建会话同一套处理（main/session-model-creation.js）：默认模型下线自动换推荐模型，指定的模型照旧确认。
      const cancelled = error => {
        if (error?.code === 'SESSION_CREATION_CANCELLED') return { ok: false, error: 'fork-cancelled', message: error.message };
        throw error;
      };
      let result;
      try {
        result = require('../session-model-creation').createSessionWithModelPolicy({ kind, opts: preparedOpts,
          contextLabel: preparedOpts.title ? `分支会话 ${preparedOpts.title}` : '分支会话', modelLabel: '原会话的模型',
          requestConfirmation: requestModelConfirmation, sendToRenderer, dataDir: deps.dataDir || null,
          create: (runtimeKind, launchOpts) => require('../../core/session-open-ownership').retryWhenOwnershipBusy(() => sessionManager.createSession(runtimeKind, launchOpts)) });
      } catch (error) { return cancelled(error); }
      return result?.then ? result.then(created, cancelled) : created(result);
    };
    if (plan.needsAcpFork) {
      const native=sessionManager.getNativeSession(source.id);
      const turnId=request?.dshTurnId;
      if (!native?.fork || (turnId!==undefined && (typeof turnId!=='string'||!turnId ||
          kind!=='deepseek-acp'||!source.acpCapabilities?.sessionCapabilities?.fork?.dshNative)))
        return {ok:false,error:'fork-unavailable',message:'当前会话不支持从回答创建分支。'};
      return native.fork(...(turnId===undefined?[]:[turnId]))
        .then(fork => { opts.acpFork = fork; return createFork(); })
        .catch(error => ({ ok: false, error: 'acp-fork-failed', message: error.message }));
    }
    if (kind === 'codex' && opts.codexForkSid && sessionManager.prepareCodexFork) {
      return sessionManager.prepareCodexFork(opts).then(createFork)
        .catch(error => ({ ok: false, error: 'codex-fork-failed', message: error.message }));
    }
    return createFork();
  };
  ipcMain.handle('fork-session', (_e, request) => forkSession(request));

  require('./codeagent-prefix-fork-handlers').registerPrefixForkIpc(ipcMain, { ...deps, forkSiblingPool, forkSession });

  ipcMain.handle('close-session', async (_e, sessionId) => {
    cancelModelConfirmation?.(sessionId);
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, error: 'invalid-session-id', message: '缺少会话 ID' };
    }
    // 用户关闭：撤掉这个会话排着的重建类操作，并留下「用户已关闭」墓碑（之后到的回落也不再把它拉起来）。
    // 关闭成功时会话管理器自己已撤；会话正在重建空窗里（不在）时在这里撤。关闭被拒绝（会话还开着）不撤。
    const result = await sessionManager.closeSessionRecoverably(sessionId, { reason: 'user-close' });
    if (result?.error === 'session-not-found') sessionManager.cancelRebuilds?.(sessionId, 'closed');
    if (result && result.ok) lastResizeBySid.delete(sessionId);
    // 用户关掉的会话不再被自动续跑唤醒（W5 审查 r1 P1-3）。
    if (result && result.ok) { try { global.__resumeCandidates?.forgetSession(sessionId); } catch { /* 只影响自动续跑 */ } }
    return result;
  });

  // “关闭”在用户语义上等同于可恢复休眠。真正移除卡片/历史入口必须走
  // 明确命名的永久删除，内部 restart/workspace 迁移仍可直接调用 closeSession。
  // 参数可以是会话号（右键「永久删除」），也可以是 { sessionId, trash: true }（侧栏批量删除，Issue #89：先收进「最近删除」，见 trashSessionBeforeDelete）。
  ipcMain.handle('delete-session', async (_e, arg) => {
    const { sessionId, toTrash } = deleteArg(arg);
    cancelModelConfirmation?.(sessionId);
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, error: 'invalid-session-id', message: '缺少会话 ID' };
    }
    // 还在群里的成员：要走群里的「移除成员」（remove-meeting-sub，有最后一位、本轮进行中的检查和下标重排），这里不直接删（复核 0f43577fe P1-3③）。
    // 休眠的成员不在会话表里，所以按群聊名单查（负责人 #1099 P2）。
    const inMeeting = (meetingManager?.getAllMeetings?.() || []).some(m => (m?.subSessions || []).includes(sessionId));
    if (inMeeting) {
      return { ok: false, error: 'meeting-member', message: '这是群聊里的成员，请在群里用「移除成员」，或删除整个群聊。' };
    }
    const result = await runDelete(sessionId, toTrash);
    // 永久删除连带删掉这条会话的输入框草稿（休眠会话也一样）；草稿清理失败不影响删除本身。
    if (result?.ok) {
      try { require('../../core/native-draft-store').forgetSessionDraft(sessionId); }
      catch (error) { console.warn('[native-draft] 删除会话草稿失败：', error.message); }
      afterSessionDeleted(sessionId);
      try { global.__resumeCandidates?.forgetSession(sessionId, { deleted: true }); } catch { /* 只影响自动续跑 */ }
    }
    return result;
  });
  // 删除本体（跨 Hub 会话锁内）。回滚口径（复核 r2 P1-5）：还没发出关闭就失败，撤掉回收记录和删除登记；
  // 已经发出关闭（进程在退、文件可能已删），回收站里那份就是唯一备份，一律留着。锁被别的 Hub 占着时按退避重试。
  async function runDelete(sessionId, toTrash) {
    if (toTrash) await settleSessionWrites(sessionId);
    let trashed = null, stage = 'start';
    const edit = () => {
      if (stage !== 'start') throw Object.assign(new Error('删除已执行，登记没有提交成功'), { code: 'session-edit-failed' });
      if (toTrash && (trashed = trashSessionBeforeDelete(sessionId)) && !trashed.ok) return trashed;
      lastResizeBySid.delete(sessionId);
      // 先登记删除再关：正在唤醒的会话（CLI 还没起）关不到，靠这个登记拦住随后的拉起，不留孤儿进程。
      sessionManager.markSessionDeleted?.(sessionId);
      const undoCancel = sessionManager.cancelRebuilds?.(sessionId, 'closed');
      try { sessionManager.closeSession(sessionId); }
      catch (error) {
        // 没关成（复核 r4 P2-1）：会话照常活着，撤掉删除登记、删除标记和「已关闭」的重建拦截，免得它之后休眠漏落盘、重建被拒。
        sessionManager.unmarkSessionDeleted?.(sessionId);
        try { if (typeof undoCancel === 'function') undoCancel(); } catch { /* 只影响之后的重建 */ }
        throw error;
      }
      stage = 'closed';
      if (trashed) removeTrashedSessionFile(sessionId);
      return { ok: true, sessionId, action: 'deleted' };
    };
    try {
      const owners = sessionManager._openOwners?.();
      const result = await require('../../core/session-open-ownership').retryWhenOwnershipBusy(() => (owners ? owners.editSessions([sessionId], edit, { allowOwn: true }) : edit()));
      if (!result?.ok && result !== trashed && stage === 'start') dropTrashEntry(trashed);
      return result;
    } catch (error) {
      if (stage === 'start') { dropTrashEntry(trashed); return { ok: false, error: error.code || 'session-edit-failed', message: error.message }; }
      return { ok: false, error: error.code || 'session-edit-failed', message: `${error.message}（会话已关闭，记录留在「最近删除」里，可以恢复）` };
    }
  }
  // 删除成功后理组队登记（复核 r2 P0-2）：放在主进程，批量删除和右键单删共用，不依赖界面里的会话表。
  function afterSessionDeleted(sessionId) {
    try { global.__teamService?.onSessionDeleted?.(sessionId); }
    catch (error) { console.warn('[team] 删除会话后整理组队登记失败：', error.message); }
  }
  // { sessionId, trash: true } 是侧栏批量删除（先收进「最近删除」）；只给会话号是右键「永久删除」。
  function deleteArg(arg) {
    return arg && typeof arg === 'object' ? { sessionId: arg.sessionId, toTrash: arg.trash === true } : { sessionId: arg, toTrash: false };
  }
  function dataDirOf() { return require('../../core/data-dir.js').getHubDataDir(); }
  // 删除没成：刚收进去的回收记录撤掉，免得「最近删除」里多一条其实还在的会话（留着也能「彻底删除」）。
  function dropTrashEntry(trashed) {
    if (trashed?.entry) { try { require('../../core/meeting-trash.js').purgeTrash(dataDirOf(), trashed.entry.id); } catch { /* 见上 */ } }
  }
  // 收进了「最近删除」的：当场删掉会话文件并登记删除（同群聊 closeMeetingConfirmed）。不等界面下一次存盘，
  // 否则删完马上点「恢复」会因为原处还有文件被拒，重启 Hub 前它也还会被启动自愈合回来。
  function removeTrashedSessionFile(sessionId) {
    const store = require('../../core/session-store.js');
    require('../../core/state-store.js').markRemovedSession?.(sessionId);
    store.deleteSessionFile?.(sessionId);
    store.cancelDirty?.(sessionId);
  }
  // 收进「最近删除」前先等这条会话在途的异步写落定（它拿着标题备份锁；同步复制会拷到旧版本），再把防抖里的写盘。
  async function settleSessionWrites(sessionId) {
    try { await require('../../core/session-store.js').flushDirty?.(sessionId); } catch { /* 下面在锁内按内存再写一份 */ }
  }
  // 删除前把会话记录收进「最近删除」（在跨 Hub 的会话锁内调用）：会话表里有它就按内存最新状态写一份；
  // 会话表里没有（休眠）且盘上也没有文件时，用上次存盘的会话总表补写；输入框草稿一并备份。
  function trashSessionBeforeDelete(sessionId) {
    const trash = require('../../core/meeting-trash.js');
    const dataDir = dataDirOf();
    if (!dataDir) return trash.trashFailure(new Error('找不到数据目录'), 'trash', 'session');
    const path = require('node:path'), fs = require('node:fs');
    const store = require('../../core/session-store.js');
    const file = path.join(dataDir, 'sessions', `${sessionId}.json`);
    try { store.flushDirtySync?.(sessionId); } catch { /* 下面按内存补 */ }
    const live = sessionManager.getSession?.(sessionId);
    const onDisk = fs.existsSync(file);
    let backup = null;
    if (onDisk) { try { backup = store.loadSessionFile?.(sessionId) || null; } catch { backup = null; } }
    const persisted = !live && !onDisk ? (getPersistedSessions() || []).find(m => m && (m.hubId === sessionId || m.id === sessionId)) : null;
    // 内存里只有主进程那部分字段：叠在盘上那份之上（没值的字段不盖），界面存过的字段（预览、未读、产物等）不丢（复核 r2 P1-4）。
    // 还有在途的异步写时不同步写：它拿着标题备份锁，同步去抢会把主线程自己锁住；盘上那份就是它刚写完的。
    const fresh = live ? Object.fromEntries(Object.entries(live).filter(([, v]) => v !== undefined)) : persisted;
    if (fresh && !(onDisk && store.hasPendingWrite?.(sessionId))) {
      const snapshot = { ...(backup || {}), ...fresh };
      try { store.saveSessionFile(sessionId, { ...snapshot, hubId: snapshot.hubId || sessionId }); } catch (error) { if (!onDisk) return trash.trashFailure(error, 'save', 'session'); }
    }
    const title = fresh?.title || backup?.title || '';
    let draft = null;
    try { draft = require('../../core/native-draft-store').sharedDraftStore().read(sessionId); } catch { draft = null; }
    try { return { ok: true, entry: trash.trashSession({ dataDir, sessionId, title, files: [file], draft }) }; }
    catch (error) { return trash.trashFailure(error, 'trash', 'session'); }
  }

  ipcMain.handle('suspend-session', (_e, arg) => {
    const sessionId = arg && typeof arg === 'object' ? arg.sessionId : arg;
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, error: 'invalid-session-id', message: '缺少会话 ID' };
    }
    const result = sessionManager.suspendSession(sessionId, { reason: 'user-suspend' });
    // 会话正在重建空窗里（不在）时用户点休眠：同样撤掉排着的重建类操作（休眠成功时 suspendSession 自己已撤）。
    if (result?.error === 'session-not-found') sessionManager.cancelRebuilds?.(sessionId, 'suspended');
    if (result && result.ok) lastResizeBySid.delete(sessionId);
    return result;
  });

  ipcMain.handle('suspend-idle-sessions', (_e, arg = {}) => {
    const idleMs = arg && typeof arg === 'object' ? arg.idleMs : undefined;
    const result = sessionManager.suspendIdleSessions({ idleMs });
    for (const sessionId of (result && result.requested) || []) lastResizeBySid.delete(sessionId);
    return result;
  });

  ipcMain.on('terminal-input', (_e, { sessionId, data, userStop }) => {
    const native = sessionManager.getNativeClaude?.(sessionId);
    if (native) {
      native.emit('action-error', '原生 Claude 会话请通过 Hub 输入框发送消息或停止按钮操作');
      return;
    }
    // 用户亲手在终端里按的键：启动选模型据此判断「有人接手了」，不再替他重开菜单、删字。
    try { require('../../core/codeagent-model-picker').noteUserInput(sessionId, data); } catch { /* 只影响选模型重试 */ }
    // 主进程入口的兜底：在终端里敲 codex 会当场重拉 CLI，写入本身也可能抛错。ipcMain.on 里没接住的异常会让整个软件退出，
    // 单个会话的问题只记日志并在它自己的会话里提示。
    let sent;
    try { sent = sessionManager.writeToSession(sessionId, data); }
    catch (error) {
      console.error('[terminal-input] 会话输入处理失败：', sessionId, error?.stack || error);
      sendToRenderer('session-notice', { sessionId, level: 'error', noticeKind: 'user-action', message: `这次输入没有处理成功：${error?.message || error}` });
      return;
    }
    // 普通 Esc 也能关菜单，仅停止按钮发出的中断键表达了停止意图。
    if (sent !== false && userStop === true && (data === '\x1b' || data === '\x03')) {
      try { global.__resumeCandidates?.noteTurnAborted(sessionId); } catch { /* 只影响自动续跑 */ }
    }
  });

  const structuredPrimary = sessionId => require('../../core/channel/backing').isStructuredPrimary(sessionManager.getSession?.(sessionId) || sessionManager.sessions?.get?.(sessionId)?.info);
  const STRUCTURED_REFUSED = { ok: false, structured: true, message: '这个会话走结构化主通道，请用「⋯ 打开真实终端」' };

  ipcMain.handle('codeagent-serve:terminal', async (_event, { sessionId, action, cols, rows } = {}) => {
    if (structuredPrimary(sessionId)) return STRUCTURED_REFUSED;
    const driver = sessionManager.getNativeSession?.(sessionId);
    if (!driver?.attachTerminal) return { ok: false, message: '当前会话无法打开后台终端' };
    try {
      if (action === 'attach') return await driver.attachTerminal({ cols, rows });
      driver.detachTerminal();
      return { ok: true };
    } catch (error) { return { ok: false, message: error.message }; }
  });

  // 卡片视图里直接回答终端选择菜单（core/pty-choice-menu.js）：读屏认菜单、核对后按键，认不出就不按。
  const ptyChoice = require('../../core/pty-choice-menu').createPtyChoiceMenu(sessionManager);
  ipcMain.handle('pty-choice:read', async (_event, { sessionId } = {}) => {
    try { return await ptyChoice.read(sessionId); }
    catch (error) { return { ok: false, reason: 'error', message: error.message }; }
  });
  ipcMain.handle('pty-choice:answer', async (_event, { sessionId, signature, key } = {}) => {
    try { return await ptyChoice.answer(sessionId, { signature, key }); }
    catch (error) { return { ok: false, reason: 'error', message: error.message }; }
  });

  const cardRelay = new (require('../../core/card-relay').CardRelay)({
    sessions: { getRaw: id => sessionManager.sessions?.get(id), updateMeta: (id, fields) => sessionManager.updateSessionMeta(id, fields) },
    restart: id => restartAuthorizedSession(id, null, { relaunch: true, cardSwitch: true }),
    notify: (sessionId, level, message, extra) => sendToRenderer('session-notice', { sessionId, level, persistent: level === 'error', ...extra, message }),
    onSwitch: (sessionId, phase, terminal) => sendToRenderer('card-relay-switch', { sessionId, phase, terminal }),
    ...(Number(process.env.AI_HUB_CARD_TERMINAL_KEEP_MS) > 0 ? { keepMs: Number(process.env.AI_HUB_CARD_TERMINAL_KEEP_MS) } : {}),
  });
  ipcMain.handle('card-relay:terminal', async (_event, { sessionId, action } = {}) => {
    if (structuredPrimary(sessionId)) return STRUCTURED_REFUSED;
    try { return action === 'attach' ? await cardRelay.attach(sessionId) : cardRelay.detach(sessionId); }
    catch (error) { return { ok: false, message: error.message }; }
  });
  // DSH 卡片多次断线 → 改回终端（core/dsh-card-fallback.js）：过渡态、保留卡片家目录、未绑定时原地改建、结果事件。
  sessionManager.on?.('card-run-fallback', event => {
    require('../../core/dsh-card-fallback').handleCardRunFallback(event, {
      sessionManager, cardRelay, structuredPrimary, sendToRenderer,
      // 回落本身已是会话重建队列里的一个操作：这里的重启 / 改建直接做（inQueue），不再排一次队。
      restart: (sessionId, extra = {}) => restartAuthorizedSession(sessionId, null, { relaunch: true, serveFallback: true, cardSwitch: true, inQueue: true, ...extra }),
      rebuild: (sessionId, kind, opts, extra = {}) => { lastResizeBySid.delete(sessionId); return rebuildAndAnnounce(sessionId, kind, opts, extra); },
    }).catch(error => console.warn('[card-relay] 改回 PTY 失败：', error?.message || error));
  });

  // CodeAgent-Lite（serve）起不来或连续断线：无感改回独立 PTY。
  // 已有原生会话 ID 的按原历史恢复；首轮就没连上（还没有 ID）的用同一会话 ID、原启动参数原地改建终端会话。
  // （core/group-chat-watcher.js sendToPty），这里不另行补发，避免规则回执错位或重复。
  // 提示按提示闸门口径（core/notice-gate.js）：自动改道成功的不打扰（只进日志），用户亲手点 Lite 的给一行；改道失败才算真失败。
  const SERVE_FALLBACK_NOTICE = '卡片模式暂不可用，已自动改用终端方式继续';
  // 助理卡片会话不是组队成员：守卫改回终端的提示说「这个助理会话」，失败时让用户在助理页重开（审查 F11 S3）。
  const assistantWords = (info, text) => (['company-assistant', 'hub-assistant'].includes(info?.purpose)
    ? String(text).replace('请负责人重开该成员', '请在助理页重开助理会话').replace(/这个成员/g, '这个助理会话') : text);
  const serveFallbackNoticeKey = 'codeagent-serve-fallback';
  sessionManager.on?.('codeagent-serve-fallback', (event = {}) => {
    const { sessionId, reason } = event;
    if (structuredPrimary(sessionId)) return; // 同上：不改写结构化会话的元数据、不改道 PTY
    console.warn('[codeagent-serve] 改回 PTY：', sessionId, event.phase || 'runtime', reason);
    const launchOpts = sessionManager.getServeLaunchOptions?.(sessionId) || null;
    const explicit = launchOpts?.explicitCodeagentLite === true;
    // 卡片成员事件流在进行中断开（core/codeagent-serve-session.js recover）：叫醒负责人（守卫判出的越过已由守卫自己通知）。
    if (event.guardBypass === true && event.guardReason === 'disconnect') {
      try {
        const team = global.__teamService, found = team?.teamOfMember?.(sessionId);
        if (found?.member) team.notifyLead?.(found.team.leadSid, `【守卫存疑】${found.member.memberId}（${found.member.title || found.member.role || ''}）卡片方式这一轮进行中和后台断开，断开期间的操作没法确认都经过了守卫；已自动改用终端方式继续（终端方式有守卫），必要时核对它最近的改动。`, { wake: true });
      } catch (error) { console.warn('[member-card-gate] 通知负责人失败：', error.message); }
    }
    // 恢复路径按会话元数据决定运行方式，所以先标成终端；终端没起来就按原样改回（界面、名册不报一个没起来的终端）。
    // 改回用的是「真改之前那一刻」现读的值，只有真改过（mutated）才改回；队列里的回落在轮到时才读、才改。
    const restoreOf = info => ({ codeagentRunMode: info?.codeagentRunMode || 'serve', codeagentLiteFeature: info?.codeagentLiteFeature === true, codeagentMemberCard: info?.codeagentMemberCard === true, codeagentServeFallbackReason: info?.codeagentServeFallbackReason || null, meetingLane: info?.meetingLane || null });
    let restore = null, mutated = false;
    // 用户主动切换不记「回落原因」：否则界面会说「卡片方式这次没起来，已自动改用终端」（R20 P2）。
    const fallbackMeta = { codeagentRunMode: 'pty', codeagentLiteFeature: false, codeagentMemberCard: false, meetingLane: null, codeagentServeFallbackReason: event.userSwitch === true ? null : require('../../core/card-fallback-log').sanitizeFallbackReason(reason) }; // 会落进会话文件：先脱敏（C30 审查 r1 P1-1）
    // 留在 serve 待发队列里、等你确认的消息不自动重发，回执里如实报数。
    const pending = Array.isArray(event.pendingPrompts) ? event.pendingPrompts.length : 0;
    const head = sessionManager.sessions?.get?.(sessionId)?.info || sessionManager.getSession?.(sessionId);
    const queued = queuesRebuilds(head) && typeof sessionManager.enqueueRebuild === 'function';
    let task;
    if (queued) {
      // 群聊 / 会议成员：回落是会话重建队列里的一个操作，轮到时现读会话、在那时才标成终端；已经是终端（排在前面的操作建成了终端）就不再建。
      // 旧对象已经不在（前面的操作失败）时，按回落自己入队时的信息照常建终端（fallbackInfo）。
      const fallbackInfo = { ...head, ...fallbackMeta };
      task = sessionManager.enqueueRebuild(sessionId, () => {
        const entry = sessionManager.sessions?.get?.(sessionId);
        // 排在前面的操作已经建成了终端：确认它真的活着，不改记录（不把那次切换误记成回落）。
        if (entry && entry.cardDriver === false) {
          return sessionManager._rebuildLiveOk?.(sessionId) === false ? { ok: false, message: '终端会话没有正常起来' } : sessionManager.getSession(sessionId);
        }
        if (entry) { restore = restoreOf(entry.info); sessionManager.updateSessionMeta(sessionId, fallbackMeta); mutated = true; }
        return restartAuthorizedSession(sessionId, null, { relaunch: true, serveFallback: true, inQueue: true, fallbackInfo,
          launchOpts: sessionManager.getServeLaunchOptions?.(sessionId) || launchOpts });
      }, { info: head });
      // 转发事件前同步挂上的那份过渡态交给队列（队列入队时已经挂上自己的一份）。
      sessionManager.endServeFallback?.(sessionId, true);
    } else {
      restore = restoreOf(sessionManager.getSession?.(sessionId));
      sessionManager.updateSessionMeta(sessionId, fallbackMeta);
      mutated = true;
      task = Promise.resolve().then(() => restartAuthorizedSession(sessionId, null, { relaunch: true, serveFallback: true, launchOpts }));
    }
    let ok = false;
    // 改建抛错（reject）与「没起来」同样处理：运行方式改回原样，并给一行出错提示（AG 审查 5a）。
    task.catch(error => { console.warn('[codeagent-serve] 改回 PTY 失败：', error?.message || error); return { ok: false, message: error?.message || String(error) }; })
      .then(result => {
      ok = !!result && result.ok !== false;
      // 成员已被用户关闭 / 休眠，回落被撤掉：什么都没改过，不回写、不报错（只记日志）。
      if (!ok && (result?.error === 'session-closed' || result?.error === 'session-suspended')) {
        console.warn('[codeagent-serve] 回落已撤销：', sessionId, result.message);
        return;
      }
      // 终端没起来：运行方式记录改回原样。会话还在就改内存里的，已经休眠的改它落盘的那份（恢复时按它决定运行方式）。
      // 改建期间有过渡态，getSession 可能仍有值：内存里的（若有）与落盘的两份都改，不按有没有内存条目二选一。
      if (!ok && mutated && restore) {
        try { if (sessionManager.getSession?.(sessionId)) sessionManager.updateSessionMeta(sessionId, restore); }
        catch (error) { console.warn('[codeagent-serve] 改回内存里的运行方式失败：', error.message); }
        try {
          const store = require('../../core/session-store');
          const saved = store.loadSessionFile(sessionId);
          if (saved) store.saveSessionFile(sessionId, { ...saved, ...restore });
        } catch (error) { console.warn('[codeagent-serve] 改回落盘的运行方式失败：', error.message); }
      }
      const left = ok && pending > 0 ? `；有 ${pending} 条待发消息未自动发送，请重新发送` : '';
      // 用户主动切换失败（旧卡片已休眠、终端没起来）：让界面退出「正在切换」，落到可重试的休眠说明（R20 P1-3）。
      if (!ok && event.userSwitch === true) sendToRenderer('card-to-terminal-failed', { sessionId, message: result?.message || '终端没有起来' });
      sendToRenderer('session-notice', { sessionId: result?.id || sessionId, level: ok ? 'info' : 'error', persistent: !ok, reasonKey: serveFallbackNoticeKey,
        noticeKind: ok ? (explicit || left || event.guardBypass === true || event.userSwitch === true ? 'user-action' : 'auto') : 'blocking',
        // 卡片成员守卫失效（core/member-card-gate.js 安全网）：照实说原因，不说成服务不可用。
        message: event.guardBypass === true
          ? assistantWords(head, ok ? (event.guardReason === 'deny-drift' ? '这一版 CodeAgent 的后台不认 Hub 的禁用规则，这个成员已改用终端方式继续（终端方式有守卫）' + left
            : /-mirror$/.test(String(event.guardReason || '')) ? String(event.reason || '镜像用户目录没建起来，已改用终端方式运行') + left
            : event.guardReason === 'guard-error' ? '这个成员的卡片方式守卫判定出错，已改用终端方式继续（终端方式有守卫）' + left
            : '这个成员的卡片方式守卫没有拦住一步操作，已改用终端方式继续（终端方式有守卫）' + left) : `卡片方式守卫失效，自动改用终端方式失败：${result?.message || '未知错误'}，请负责人重开该成员`)
          : event.userSwitch === true
            ? (ok ? '已改用终端模式，接着原对话继续' + left : `没能改用终端模式：${result?.message || '未知错误'}；会话保持卡片模式`)
            : ok ? SERVE_FALLBACK_NOTICE + left : `卡片模式暂不可用，自动改用终端方式失败：${result?.message || '未知错误'}，可新建会话重试` });
    }).catch(error => console.warn('[codeagent-serve] 改回 PTY 收尾出错：', error?.message || error))
      .finally(() => { if (!queued) sessionManager.endServeFallback?.(sessionId, ok); });
  });

  // 右键菜单「改用终端模式继续」（#3050）：本机卡片模式会话原地改成终端，接着原对话（不新建会话、不重发）。
  ipcMain.handle('codeagent:card-to-terminal', (_event, { sessionId } = {}) => {
    const id = String(sessionId || '');
    if (structuredPrimary(id)) return STRUCTURED_REFUSED;
    const info = sessionManager.getSession?.(id);
    if (!require('../../core/codeagent-lite-limits').isLocalCardSession(info)) return { ok: false, message: '这个会话不是本机卡片模式会话' };
    if (typeof sessionManager.switchCardToTerminal !== 'function') return { ok: false, message: '这一版不支持原地改用终端模式' };
    return sessionManager.switchCardToTerminal(id);
  });

  // 卡片成员改回终端被挡住（serve 没确认停下）时卡片上的「重试 / 强制切换」。
  ipcMain.handle('member-card:switch', (_event, { sessionId, force = false } = {}) => {
    const native = sessionManager.getNativeSession?.(String(sessionId || ''));
    if (!native || typeof native.retryGuardSwitch !== 'function') return { ok: false, message: '这个会话不是卡片成员，或已经切换过了' };
    return native.retryGuardSwitch({ force: force === true });
  });

  // 首轮就没连上的 Lite 会话：按原启动参数、同一会话 ID 原地改建终端会话（session-manager replaceServeWithPty：
  // 旧对象按休眠收尾，界面不收到「会话被删除」，草稿与侧栏位置保留、不抢焦点）。
  // 还没绑定原生会话的群聊 / 会议成员重启：同一会话 ID 原地重建（经休眠替换，等旧会话真正退出再建，不发 session-closed），
  // 运行方式、号池账号、权限档等按建会话时记下的原始启动参数，再用会话当前配置覆盖；没有记录时按会话信息拼。
  // 只在会话重建队列里调用（同一会话一次一个），不再按会话 ID 或形态合并并发请求。
  // 会话当前的配置（详细配置里改过的模型、权限档等）覆盖建会话时记下的启动参数（core/session-launch-config.js）。
  const { overlayLaunchConfig } = require('../../core/session-launch-config');
  function rebuildAndAnnounce(sessionId, kind, opts, extra = {}) {
    return Promise.resolve(sessionManager.replaceServeWithPty(sessionId, kind, opts, extra)).then(session => {
      registerSessionForTap(session);
      sendToRenderer('session-created', { session });
      return session;
    });
  }
  function relaunchInPlace(old, options = {}) {
    // 待生效的模型：用户重启时用掉；自动回落、或这次另外指定了模型时不用（回落的带进新会话，留给下一次）。
    const pendingMember = require('../../core/pending-member-model');
    const keepPending = options.serveFallback === true ? pendingMember.field(old) : {};
    if (options.serveFallback !== true && !options.overrides?.model) old = pendingMember.applied(old);
    const launch = sessionManager.getServeLaunchOptions?.(old.id) || null;
    const base = launch || {
      cwd: old.cwd, title: old.title, model: sessionModelId(old), effort: old.effort, permissionMode: old.permissionMode, workspaceGuard: old.workspaceGuard === true,
      purpose: old.purpose, autonomous: old.autonomous, addDirs: old.addDirs, workspaceLabel: old.workspaceLabel, hubTeamMember: old.hubTeamMember === true,
      pinned: old.pinned, bottomed: old.bottomed, meetingId: old.meetingId || undefined, mcpProfile: require('../../core/claude-mcp-profile').carriedMcpProfile(old.kind, old), contextMax: old.contextMax,
      ...(old.contextWindowOverride ? { contextWindowOverride: old.contextWindowOverride } : {}),
      completionNotificationEnabled: old.completionNotificationEnabled === true,
      ...(old.taskMode ? { taskMode: old.taskMode } : {}),
      ...(/^codeagent(?:-resume)?$/.test(String(old.kind || '')) ? { codeagentTools: old.codeagentTools === 'none' ? 'none' : 'all' } : {}),
      codeagentRunMode: old.codeagentRunMode, codeagentPoolAccount: old.codeagentPoolAccount, companyProxyAccount: old.companyProxyAccount,
      deepseekRoute: old.deepseekRoute, ...require('../../core/codeagent-model-choice').routeFields(old),
      // 点名了 API 源的会话（R2）：改建后仍走同一个源，口径同 resume-session-handlers 的恢复（没有源 id 的老网关会话 = 默认源）。
      ...(old.companyRoute === 'proxy' && old.companyUpstream === 'gateway' && /^(?:claude|codex|deepseek-acp)(?:-resume)?$/.test(String(old.kind || ''))
        ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: old.companyGatewayId || 'default' } : {}),
      // 公司模型（CodeAgent 账号）会话：改建后仍在公司模型线路上（core/api-source-route.js companyPinned）。
      ...(old.companyRoute === 'proxy' && old.companyUpstream !== 'gateway' && /^(?:claude|codex|deepseek-acp)(?:-resume)?$/.test(String(old.kind || ''))
        ? { companyRoute: 'proxy' } : {}),
      // 本机配置线路、命名 API 账号、Claude 账号身份、关掉的快速模式：口径同 resume-session-handlers 的恢复。
      ...(old.companyRoute === 'local' ? { companyRoute: 'local' } : {}),
      ...require('../../core/cli-api-profiles').metadata(old),
      ...require('../../core/session-capabilities').claudeSessionAccountMeta(old),
      ...(old.fastMode === false ? { fastMode: false } : {}),
      ...(old.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}),
    };
    const opts = launch ? overlayLaunchConfig(base, old) : { ...base };
    // Hub 小工具勾选以会话当前记下的为准（包2 第二版），原地重建不退回全挂。
    if (Array.isArray(old.hubTools)) opts.hubTools = old.hubTools.slice();
    if (old.taskMode && require('../../core/task-mode').modeFor(old)) opts.taskMode = old.taskMode;
    if (/^codeagent(?:-resume)?$/.test(String(old.kind || ''))) opts.codeagentTools = old.codeagentTools === 'none' ? 'none' : 'all';
    // 运行方式以会话当前值为准（serve 回落后已标成 pty，不能被旧启动参数里的 serve 带回去）。
    if (old.codeagentRunMode) opts.codeagentRunMode = old.codeagentRunMode;
    for (const key of ['resumeCCSessionId', 'acpSid', 'nativeRuntime', '_openLeaseNonce', 'id', 'launchConfigPending']) delete opts[key];
    if (old.meetingId && old.groupChatMember === true) opts.groupChatMember = true;
    if (old.cardRunMode === 'card') Object.assign(opts, { cardRunMode: 'card', ...(old.cardScope ? { cardScope: old.cardScope } : {}),
      ...(old.cardTerminal === true || old.cardFallback === true ? { cardTerminal: true } : {}), ...(old.cardFallback === true ? { cardFallback: true } : {}) });
    if (old.codeagentPoolAccount && !opts.codeagentPoolAccount) opts.codeagentPoolAccount = old.codeagentPoolAccount;
    if (old.title) opts.title = old.title;
    // 成员守卫与访客身份以会话记录为准（有没有启动记录都一样）：只读群聊成员改建后仍是只读，口径同 relaunchServeAsPty 与恢复。
    // 两个方向都以会话记录为准：启动快照（serveLaunchOpts）里建群时的只读标记，用户在讨论群里放开后不能借重建复活（复核 d6be230b3 P0-1）。
    if (old.memberReadOnly === true) opts.memberReadOnly = true; else delete opts.memberReadOnly;
    if (old.memberMcpScope === 'full') opts.memberMcpScope = 'full';
    if (Array.isArray(old.memberMcpRoots) && old.memberMcpRoots.length) opts.memberMcpRoots = old.memberMcpRoots.slice(0, 8).map(String);
    if (old.visitorAccess !== undefined) opts.visitorAccess = old.visitorAccess;
    if (old.visitorFp !== undefined) opts.visitorFp = old.visitorFp;
    // 卡片成员标记只跟着 serve 走；成员运行方式开关（runtime.memberRunMode）关成 pty 时，卡片成员改建也走终端（口径同恢复）。
    if (opts.codeagentMemberCard === true && opts.codeagentRunMode === 'serve'
        && require('../../core/codeagent-run-mode').normalizeMemberRunMode(require('../../core/hub-config').getConfig()?.memberRunMode) === 'pty') opts.codeagentRunMode = 'pty';
    if (opts.codeagentRunMode !== 'serve') delete opts.codeagentMemberCard;
    // 成员详细配置「立即重启」带来的新配置（用户这次明确选的，含运行方式）最后覆盖；换了模型时旧的钉选与供应商路由字段一起去掉。
    if (options.overrides && typeof options.overrides === 'object') {
      if (options.overrides.model) for (const key of ['fixedModel', 'codeagentUserModel', 'modelPinSource', 'codeagentModelProvider', 'codeagentModelProviderLabel', 'codeagentModelMenuLabel', 'codeagentRouteModel']) delete opts[key];
      Object.assign(opts, options.overrides);
    }
    delete opts.pendingModel; Object.assign(opts, keepPending);
    opts.openInBackground = true;
    for (const key of Object.keys(opts)) if (opts[key] === undefined) delete opts[key];
    const kind = String(old.kind || '').replace(/-resume$/, '');
    lastResizeBySid.delete(old.id);
    return rebuildAndAnnounce(old.id, kind, opts, options.fallbackInfo ? { allowMissing: true } : {});
  }

  // 清掉「启动配置待生效」：活会话的记录改掉，磁盘上的会话文件同步改写（恢复时从磁盘合并，不能留着）。
  // 清不掉（例如登记库忙）只记一行诊断，不打断重启和恢复；标记留着，下次重启再清。
  function clearLaunchConfigPending(sessionId) {
    try { if (sessionManager.hasLiveSession?.(sessionId)) sessionManager.updateSessionMeta(sessionId, { launchConfigPending: undefined }); }
    catch (error) { console.warn('[session] 清除启动配置待生效标记失败（会话记录）：', error?.message || error); }
    try {
      const store = require('../../core/session-store');
      const saved = store.loadSessionFile(sessionId);
      if (saved && saved.launchConfigPending === true) {
        const { launchConfigPending: _drop, ...rest } = saved;
        store.saveSessionFile(sessionId, rest);
      }
    } catch (error) { console.warn('[session] 清除启动配置待生效标记失败：', error?.message || error); }
  }

  // 重建时保住会话身份（不 closeSession + 新建）：只用于群聊 / 会议成员（带 meetingId，被关掉就会被踢出群）。
  // 普通会话（含普通 CodeAgent serve、普通 DSH 卡片）的重启走原路径；DSH 卡片的自动回落另由 core/dsh-card-fallback.js 保住身份。
  // 这一期只有 CodeAgent，以及发版开关（groupChatCardMembers）开着时的 DSH、Claude 群聊 / 会议成员走这里；
  // Codex、千问、智谱、Kimi 等其余种类的会议成员保持改动前的重启路径，留到各自的适配阶段统一再做。
  const IDENTITY_KINDS = new Set(['codeagent', 'deepseek-acp', 'claude']);
  function keepsSessionIdentity(old) {
    if (old.codeagentRemote || !old.meetingId) return false;
    const base = String(old.kind || '').replace(/-resume$/, '');
    if (!IDENTITY_KINDS.has(base)) return false;
    return base === 'codeagent' || require('../../core/card-run-mode').groupChatMembersEnabled(base, require('../../core/hub-config').getConfig());
  }
  // 进会话重建队列（session-manager enqueueRebuild）的会话：同上，群聊 / 会议成员。
  function queuesRebuilds(info) {
    return !!info && keepsSessionIdentity(info);
  }

  function relaunchServeAsPty(old, options = {}) {
    // 建会话时的启动参数 + 会话当前配置（用户改成「每步确认」后回落仍是「每步确认」，模型钉选整体以当前为准）。
    const base = options.launchOpts ? overlayLaunchConfig(options.launchOpts, old) : {
      cwd: old.cwd, title: old.title, model: sessionModelId(old), permissionMode: old.permissionMode, workspaceGuard: old.workspaceGuard === true, purpose: old.purpose, visitorAccess: old.visitorAccess, visitorFp: old.visitorFp,
      featureAgent: old.featureAgent, featureAgentChoice: old.featureAgentChoice, autonomous: old.autonomous, noInheritCursor: old.noInheritCursor,
      openInBackground: old.openInBackground, addDirs: old.addDirs, workspaceLabel: old.workspaceLabel, hubTeamMember: old.hubTeamMember === true, pinned: old.pinned, codeagentPoolAccount: old.codeagentPoolAccount,
      ...(/^codeagent(?:-resume)?$/.test(String(old.kind || '')) ? { codeagentTools: old.codeagentTools === 'none' ? 'none' : 'all' } : {}),
      // 群聊卡片成员改回终端仍留在原群聊里（组队成员靠 hubTeamMember 与名册认回）。
      ...(old.meetingId ? { meetingId: old.meetingId } : {}),
      ...(old.meetingId && old.groupChatMember === true ? { groupChatMember: true } : {}),
      ...(old.memberReadOnly === true ? { memberReadOnly: true } : {}),
      ...(old.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(old.memberMcpRoots) && old.memberMcpRoots.length ? { memberMcpRoots: old.memberMcpRoots.slice(0, 8).map(String) } : {}),
      ...require('../../core/codeagent-model-choice').routeFields(old),
    };
    const opts = { ...base, ...require('../../core/pending-member-model').field(old), codeagentRunMode: 'pty' };
    // 启动等待期间用户可能切过档，以当前会话为准。
    if (require('../../core/task-mode').modeFor(old)) opts.taskMode = old.taskMode;
    if (Array.isArray(old.hubTools)) opts.hubTools = old.hubTools.slice();
    if (old.memberReadOnly === true) opts.memberReadOnly = true; else delete opts.memberReadOnly;
    for (const key of ['codeagentLiteFeature', 'codeagentMemberCard', 'meetingLane', 'explicitCodeagentLite', 'lowOverheadServe', 'resumeCCSessionId', 'acpSid', 'nativeRuntime', '_openLeaseNonce', 'id']) delete opts[key];
    for (const key of Object.keys(opts)) if (opts[key] === undefined) delete opts[key];
    // 号池会话回到原来那个号，不重新挑号。
    if (old.codeagentPoolAccount && !opts.codeagentPoolAccount) opts.codeagentPoolAccount = old.codeagentPoolAccount;
    if (old.title) opts.title = old.title;
    // 改建出来的会话在后台接上：用户正看着它时照常显示终端，切去别处的不被拉回来。
    opts.openInBackground = true;
    const kind = String(old.kind || 'codeagent').replace(/-resume$/, '');
    lastResizeBySid.delete(old.id);
    // 实际建出的必须是终端：建出来不是终端就如实报回落失败。
    return rebuildAndAnnounce(old.id, kind, opts, options.fallbackInfo ? { allowMissing: true } : {}).then(session => {
      const live = sessionManager.getSession?.(old.id) || session;
      if (sessionManager.sessions?.get?.(old.id)?.cardDriver === true || live?.codeagentRunMode === 'serve') {
        return { ok: false, error: 'serve-fallback-not-terminal', message: '改回终端没有完成：会话仍是卡片方式' };
      }
      return session;
    });
  }

  ipcMain.handle('codex:native-action', async (_event, payload = {}) => {
    const native = sessionManager.getNativeSession?.(payload.sessionId) || sessionManager.getNativeCodex?.(payload.sessionId);
    if (!native) return {ok:false,message:'该 Codex 会话尚未接管'};
    try {
      let result;
      const requestedAt = Date.now();
      let stopped = payload.action === 'interrupt' && !payload.queuedOnly;
      if (payload.action === 'reply') {
        // ACP 成功答复后会移除请求，先按选项 ID 读出实际选择，不从按钮标题猜。
        const reply = payload.result, outcome = reply?.outcome;
        const options = native.runtime?.requests?.find(r => r.id === payload.requestId)?.params?.options;
        stopped = ['decline', 'cancel'].includes(reply?.decision) || ['decline', 'cancel'].includes(reply?.action) ||
          outcome?.outcome === 'cancelled' || (outcome?.outcome === 'selected' &&
            options?.some(o => o.optionId === outcome.optionId && /^reject/.test(o.kind)));
        result = await native.reply(payload.requestId, reply, payload.epoch);
      } else if (payload.action === 'choose-thread') result = await native.chooseThread(payload.threadId);
      else if (payload.action === 'reconnect') result = await native.reconnect();
      else if (payload.action === 'rejoin-backstage' && typeof native.rejoinBackstage === 'function') result = await native.rejoinBackstage();
      else if (payload.action === 'restart-empty') result = await native.restartEmpty(payload);
      else if (payload.action === 'interrupt' && payload.queuedOnly) {
        result = await native.cancelQueuedPrompt?.(payload) || { ok: false, message: '排队已结束，未取消。' };
      } else if (payload.action === 'interrupt') result = await native.interrupt();
      else if (payload.action === 'configure') {
        const session = sessionManager.getSession?.(payload.sessionId);
        const model = payload.model || session?.currentModel?.id;
        if (!require('../../core/chatgpt-web-models').isChatgptWebModel(model)) {
          const message = require('../../core/api-source-route').companyEffortError(session, payload.effort);
          if (message) return { ok: false, message };
        }
        result = await native.configure(payload);
      }
      else if (payload.action === 'collaboration-mode') result = await native.configureMode(payload.mode, payload.epoch);
      else if (payload.action === 'snapshot') result = native.runtime;
      else if (payload.action === 'review-submission') result = await Promise.resolve(native.reviewUnknownSubmission(payload.submissionId,payload.epoch));
      else return {ok:false,message:'不支持的 Codex 操作'};
      if (stopped && result?.ok !== false && result?.interrupted !== false && !result?.notSent) {
        try { global.__resumeCandidates?.noteTurnAborted(payload.sessionId, requestedAt); } catch { /* 只影响自动续跑 */ }
      }
      if (payload.action === 'configure' && result?.modelId) {
        const updated = sessionManager.updateSessionMeta(payload.sessionId, { fixedModel: result.modelId, modelPinSource: 'user', modelChange: null });
        if (updated) sendToRenderer('session-updated', { session: updated });
      }
      return {ok:true,result};
    } catch (error) {
      return {ok:false,message:error.message};
    }
  });

  ipcMain.on('terminal-resize', (_e, { sessionId, cols, rows, force }) => {
    if (typeof sessionId !== 'string' || typeof cols !== 'number' || typeof rows !== 'number') return;
    if (cols <= 0 || rows <= 0) return;
    const last = lastResizeBySid.get(sessionId);
    // Normal ResizeObserver chatter remains deduplicated. Snapshot hydration is
    // the one intentional exception: a same-size ConPTY resize asks a live TUI
    // to repaint a complete authoritative frame after historical ANSI replay.
    if (!force && last && last.cols === cols && last.rows === rows) return;
    lastResizeBySid.set(sessionId, { cols, rows });
    sessionManager.resizeSession(sessionId, cols, rows);
  });

  ipcMain.on('focus-session', (_e, { sessionId } = {}) => {
    if (typeof sessionId === 'string' && (sessionId.startsWith('web:') || sessionId.startsWith('wrt:'))) return;
    sessionManager.setFocusedSession(sessionId);
    sessionManager.markRead(sessionId);
  });

  // 侧栏「全部已读」。刻意不复用 focus-session：那条会顺带改 focusedSessionId，
  // 而批量标已读不该把焦点挪到列表里最后一个会话上（焦点还决定谁不被批量休眠）。
  ipcMain.on('mark-sessions-read', (_e, payload = {}) => {
    const ids = Array.isArray(payload && payload.sessionIds) ? payload.sessionIds : [];
    for (const sessionId of ids) {
      if (typeof sessionId === 'string' && sessionId) sessionManager.markRead(sessionId);
    }
  });

  // 经本机反代的会话可切的模型：API 网关会话按网关模型表（2026-11-19），公司模型会话按公司模型表。
  // 多源（R2）：只列这个会话所属 API 源已勾选展示的模型（没有 companyGatewayId 的老会话 = 默认源）。
  // 公司版各线路的会话内模型表：与卡片（claude-native:set-model）共用 core/session-route-models.js。
  const { companySwitchModels, localCliModels } = require('../../core/session-route-models');

  ipcMain.handle('prepare-session-model-switch', async (_event, payload = {}) => {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const targetModel = typeof payload.modelId === 'string' ? payload.modelId.trim() : '';
    const session = sessionId ? sessionManager.getSession(sessionId) : null;
    const kind = String(session && session.kind || '').replace(/-resume$/, '').toLowerCase();
    // 公司版各线路（R49）：能切到的是这条线路的模型表，不是 Claude 官方模型名。
    let routeModels = null;
    try { routeModels = companySwitchModels(session, kind); } catch { routeModels = []; }
    const validModel = routeModels ? routeModels.includes(targetModel) : isClaudeModelSelection(targetModel);
    if (!session || kind !== 'claude' || !validModel) {
      return { ok: false, error: 'invalid-claude-switch', message: '无法为当前会话准备 Claude 模型切换' };
    }
    try {
      if (claudeModelPreferenceGuards.has(sessionId)) {
        await restoreClaudePreferenceGuard(sessionId, { waitForWrite: false });
      }
      const snapshot = captureClaudeModelPreference(targetModel, session.companyRoute === 'proxy' || (routeModels && (session.claudeConfigDir || session.claudeRuntimeHome))
        ? { configDir: session.claudeConfigDir || session.claudeRuntimeHome } : undefined);
      const timer = setTimeout(() => {
        void restoreClaudePreferenceGuard(sessionId).then(restored => {
          if (restored && restored.status === 'restore-failed') {
            console.warn('[model-switch] timed Claude default restoration failed:', restored.error);
          }
        });
      }, 20_000);
      timer.unref?.();
      claudeModelPreferenceGuards.set(sessionId, { snapshot, timer });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: 'preference-snapshot-failed', message: `无法保护 Claude 默认模型：${error.message}` };
    }
  });

  async function restoreClaudePreferenceGuard(sessionId, options = {}) {
    const entry = claudeModelPreferenceGuards.get(sessionId);
    if (!entry) return { restored: false, status: 'missing-snapshot' };
    if (entry.timer) clearTimeout(entry.timer);
    const waitForWrite = options.waitForWrite !== false;
    const deadline = Date.now() + (waitForWrite ? 2500 : 0);
    while (true) {
      let result;
      try { result = restoreClaudeModelPreference(entry.snapshot); }
      catch (error) {
        claudeModelPreferenceGuards.delete(sessionId);
        return { restored: false, status: 'restore-failed', error: error.message };
      }
      if (result.restored || result.status !== 'changed-externally') {
        claudeModelPreferenceGuards.delete(sessionId);
        return result;
      }
      const original = entry.snapshot.hadModel ? entry.snapshot.previousModel : undefined;
      if (result.currentModel !== original) {
        claudeModelPreferenceGuards.delete(sessionId);
        return result;
      }
      if (!waitForWrite || Date.now() >= deadline) {
        claudeModelPreferenceGuards.delete(sessionId);
        return { restored: true, status: 'unchanged' };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  ipcMain.handle('cancel-session-model-switch', async (_event, payload = {}) => {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    return { ok: true, preference: await restoreClaudePreferenceGuard(sessionId, { waitForWrite: false }) };
  });

  ipcMain.handle('session:local-models', (_event, payload = {}) => {
    try {
      const session = sessionManager.getSession(payload.sessionId);
      if (!session) throw new Error('会话不存在或已经休眠');
      return localCliModels(session);
    } catch (error) { return { ok: false, models: [], error: error.message }; }
  });
  // Renderer calls this only after the provider-owned TUI confirms the switch.
  // Keeping metadata confirmation separate from terminal-input prevents a
  // failed picker interaction from making Hub claim a model that never became active.
  ipcMain.handle('confirm-session-model-switch', async (_event, payload = {}) => {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    let modelId = typeof payload.modelId === 'string' ? payload.modelId.trim() : '';
    const session = sessionId ? sessionManager.getSession(sessionId) : null;
    if (!session) return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠' };
    // pi / opencode 等 provider CLI 的终端会话：configure 由 CLI 确认后会发 bound 更新 currentModel，这里按原生会话核对 currentModel，
    // 不再落到按 kind 的模型目录校验（以前报「该模型不属于当前 CLI 的会话模型目录」，CLI 其实已切换，2026-12-17）。
    const cliProvider = session.agentRuntime === 'pty' && !!sessionManager.getNativeSession?.(sessionId)?.isCliProvider;
    if (['codex-app-server','acp'].includes(session.runtimeBackend)
      || session.agentRuntime === 'pty' && /^deepseek-acp(?:-resume)?$/.test(session.kind) || cliProvider) {
      const current = session.currentModel || {};
      if (current.id !== modelId || (payload.effort && payload.effort !== session.effort)) {
        return {ok:false,message:'原生会话尚未确认该模型或思考档'};
      }
      return {ok:true,model:current.id === modelId ? current : {id:modelId,displayName:typeof payload.displayName === 'string' && payload.displayName ? payload.displayName : modelId},effort:session.effort};
    }
    const kind = String(session.kind || '').replace(/-resume$/, '').toLowerCase();
    let routeModels;
    try { routeModels = companySwitchModels(session, kind); }
    catch (error) { return { ok: false, message: error.message }; }
    const valid = routeModels ? routeModels.includes(modelId) : kind === 'codex'
      ? isCodexConversationModelId(modelId)
      : kind === 'claude'
        ? isClaudeModelSelection(modelId)
        : kind==='deepseek'&&!session.deepseekLegacyClaude
          ? require('../../core/deepseek-codex-profile').DEEPSEEK_CODEX_MODELS.includes(modelId)
        : kind === 'deepseek-claude'
          ? require('../../core/deepseek-claude-profile').isKnownModel(modelId)
        // agy slugs; the CLI itself already accepted it with "Model set to".
        : kind === 'gemini'
          ? /^(?:gemini|claude|gpt-oss)[\w.-]+$/.test(modelId)
        : false;
    if (!valid) return { ok: false, error: 'invalid-model', message: '该模型不属于当前 CLI 的会话模型目录' };
    if (kind === 'codex' && !routeModels) modelId = require('../../core/model-options').normalizeCodexSessionModel(modelId);
    // DeepSeek on Claude Code：终端里切的是接入方式对应的真实模型名，Hub 记显示用的 id。
    if (kind === 'deepseek-claude') {
      const profile = require('../../core/deepseek-claude-profile');
      modelId = profile.normalizeModel(modelId);
      payload = { ...payload, displayName: profile.displayName(modelId, session.deepseekActiveRoute || session.deepseekRoute) };
    }

    const displayName = String(payload.displayName || modelId)
      .replace(/[\0\r\n]+/g, ' ')
      .trim()
      .slice(0, 120) || modelId;
    const fields = { currentModel: { id: modelId, displayName }, fixedModel: modelId, modelPinSource: 'user', modelChange: null };
    const effort = String(payload.effort || '').toLowerCase();
    if (['codex','deepseek'].includes(kind) && CODEX_MODEL_EFFORTS.has(effort)) fields.effort = effort;
    const updated = sessionManager.updateSessionMeta(sessionId, fields);
    if (!updated) {
      if (kind === 'claude') await restoreClaudePreferenceGuard(sessionId);
      return { ok: false, error: 'update-failed', message: '模型已切换，但 Hub 元数据更新失败' };
    }
    sendToRenderer('session-updated', { session: updated });
    const preference = kind === 'claude' ? await restoreClaudePreferenceGuard(sessionId) : null;
    return {
      ok: true,
      model: fields.currentModel,
      effort: fields.effort || updated.effort || null,
      ...(preference ? { preference } : {}),
    };
  });

  // 会话内跨线路切模型（2026-12-09，Issue #826 / 反馈雷达 #2；口径见 core/session-route-switch.js）：
  // 菜单先问这个会话能换到哪条线路、列哪些模型；选了就按新线路重启本会话、接着原对话，重启后核对线路与模型都对上才报成功。
  function crossRouteTargetOf(session) {
    const dataDir = require('../../core/data-dir').getHubDataDir();
    const proxy = require('../../core/company-model-proxy');
    let companyCli = false;
    // 公司模型要本机真装了 CodeAgent（只用免费 API 的新人看不到「换到公司模型」）；网关要默认源有 key 且没被停用（审查 fe217b24 P1-1）。
    try { companyCli = !!require('../../core/hub-config').getConfig().companyCli && !!require('../../core/codeagent-config').isCodeAgentInstalled(); } catch { companyCli = false; }
    let gatewayConfigured = false;
    try { gatewayConfigured = require('../../core/api-sources').enabledSources(dataDir).some(source => source.id === 'default'); } catch { gatewayConfigured = false; }
    return require('../../core/session-route-switch').crossRouteTarget(session, {
      restartable: !session.runtimeBackend || session.runtimeBackend === 'pty' || (session.runtimeBackend === 'claude-stream-json' && !!sessionManager.isChannelManaged?.(session.id)),
      companyCli, gatewayConfigured, companyModels: (() => { try { return proxy.MODEL_IDS; } catch { return []; } })(),
      gatewayModels: id => { try { return proxy.gatewayShownIds(dataDir, id); } catch { return []; } },
    });
  }
  ipcMain.handle('session:cross-route-models', (_event, payload = {}) => {
    const session = sessionManager.getSession(String(payload.sessionId || ''));
    if (!session) return { ok: false, target: null };
    try { return { ok: true, target: crossRouteTargetOf(session) }; } catch (error) { return { ok: false, target: null, message: error.message }; }
  });
  const routeSwitching = new Set();
  ipcMain.handle('session:switch-route', async (_event, payload = {}) => {
    const sessionId = String(payload.sessionId || '');
    const modelId = typeof payload.modelId === 'string' ? payload.modelId.trim() : '';
    const session = sessionManager.getSession(sessionId);
    if (!session) return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠，唤醒后再切' };
    const target = crossRouteTargetOf(session);
    if (!target || !target.models.includes(modelId)) return { ok: false, error: 'invalid-target', message: '这个会话不能换到所选的线路或模型，请新建会话' };
    if (routeSwitching.has(sessionId)) return { ok: false, error: 'busy', message: '上一次切换还没结束，请稍候' };
    const busyNow = s => !!s && (require('../../core/session-permission-switch').turnBusy(s, { turnActive: sessionManager.isAgentTurnActive?.(sessionId) === true })
      || require('../../core/session-runtime-truth').sessionRuntimeIsActive(s) || s.status === 'running');
    if (busyNow(session)) return { ok: false, error: 'busy', message: 'AI 正在回答，等这一轮结束再换线路' };
    routeSwitching.add(sessionId);
    try {
      const rs = require('../../core/session-route-switch');
      const guard = ({ allowSuspended = false } = {}) => allowSuspended || !busyNow(sessionManager.getSession(sessionId));
      const fresh = await restartSession(sessionId, rs.overridesFor(target, modelId), { reason: 'route-switch', guard });
      if (fresh?.notSwitched) return { ok: false, error: 'busy', message: '准备期间 AI 开始回答了，这次没换线路；等这一轮结束再换' };
      if (!fresh || fresh.ok === false) return { ok: false, error: fresh?.error || 'restart-failed', message: fresh?.message || '会话重启失败，线路没有换' };
      const current = sessionManager.getSession(sessionId);
      if (!rs.verify(current, target, modelId)) {
        return { ok: false, error: 'restart-mismatch', message: `会话已重启，但没换到「${target.label} · ${modelId}」（现在是 ${current?.companyUpstream === 'gateway' ? 'API 网关' : '公司模型'} · ${current?.currentModel?.id || '未知'}），请新建会话` };
      }
      // 换回公司模型后会话信息里没有 companyUpstream / companyGatewayId 这两个键，界面按「合并」更新会留着旧的 gateway：显式写成空串。
      sendToRenderer('session-updated', { session: { ...current, companyUpstream: current.companyUpstream || '', companyGatewayId: current.companyGatewayId || '' } });
      return { ok: true, target: target.target, model: current.currentModel };
    } catch (error) {
      return { ok: false, error: 'restart-failed', message: `换线路失败：${error?.message || error}` };
    } finally { routeSwitching.delete(sessionId); }
  });

  // Sidebar placement lives in renderer state for dormant cards, but a live
  // SessionManager must learn it immediately too. Restart and the bulk-idle
  // guard read this authority before the debounced state.json write completes.
  ipcMain.on('update-session-placement', (_e, payload = {}) => {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    if (!sessionId || typeof sessionManager.updateSessionMeta !== 'function') return;
    const pinned = payload.pinned === true;
    sessionManager.updateSessionMeta(sessionId, {
      pinned,
      bottomed: payload.bottomed === true && !pinned,
    });
  });

  ipcMain.handle('rename-session', (_e, { sessionId, title, userRenamed }) => {
    if (userRenamed && deps.getTitleService?.()) return deps.getTitleService().rename({ type: 'session', id: sessionId, title });
    const codexNative = sessionManager.getNativeCodex?.(sessionId) || sessionManager.getNativeClaude?.(sessionId);
    if (codexNative?.control?.shared && codexNative.control.role !== 'controller') return null;
    if (!userRenamed && sessionManager.getSession(sessionId)?.userRenamed) return sessionManager.getSession(sessionId);
    const session = sessionManager.renameSession(sessionId, title, { userRenamed: !!userRenamed });
    const claudeNative = sessionManager.getNativeClaude?.(sessionId);
    const finish = () => {
      if (session) sendToRenderer('session-updated', { session });
      return session;
    };
    if (claudeNative && userRenamed && session) {
      return (async () => {
        try { session.nativeRename = await claudeNative.rename(title); }
        catch (error) {
          claudeNative.emit('action-error', 'Hub 名称已保存；Claude 历史同步失败：' + error.message);
          session.nativeRename = { status: 'failed', message: error.message };
        }
        return finish();
      })();
    }
    return finish();
  });

  // Only explicit history navigation calls this. Previewing search results
  // must not manufacture activity or a completed model response.
  ipcMain.handle('session:record-history-open', (_e, { sessionId } = {}) => {
    const session = sessionManager.getSession(sessionId);
    if (!session) return { ok: false, message: '会话不存在或未成功恢复' };
    const at = Math.max(Date.now(), Number(session.lastMessageTime) || 0);
    const updated = sessionManager.updateSessionMeta(sessionId, { lastMessageTime: at, hiddenFromSidebar: false });
    if (!updated) return { ok: false, message: '侧栏活动时间更新失败' };
    return { ok: true, at };
  });

  ipcMain.handle('get-sessions', () => {
    return sessionManager.getAllSessions();
  });

  // 公司电脑上装了 CodeAgent 时，新建会话 / 群聊默认用它（只查文件是否存在，不代表已登录）。
  // CodeAgent 模型菜单：已知模型 + 本机回答里实际出现过的模型（core/codeagent-models.js）。
  ipcMain.handle('codeagent:models', (_event, payload) => codeagentModelList(payload));
  ipcMain.handle('codeagent:skills', async (_event, payload = {}) => {
    try {
      const session = sessionManager.getSession(payload.sessionId);
      if (!session || !require('../../core/ai-kinds').isCodeAgentKind(session.kind)) throw new Error('当前会话不是可用的 CodeAgent 会话');
      if (payload.probeCommands === true) void commandsProbeScheduler.request(session, { force: payload.retryCommands === true });
      const dataDir = require('../../core/data-dir').getHubDataDir();
      const configDir = require('../../core/codeagent-default-model-guard').sessionConfigDir(session, { dataDir });
      const inventory = await new Promise((resolve, reject) => setImmediate(() => {
        try {
          const scan = require('../../core/capability-catalog').scanCodeAgentSkills;
          const inventory = scan(configDir);
          if (session.cwd) {
            const project = scan(require('node:path').join(session.cwd, '.cac'));
            inventory.skills = [...new Map([...inventory.skills, ...project.skills].map(skill => [skill.name, skill])).values()];
            inventory.warnings = [...new Set([...inventory.warnings, ...project.warnings])];
          }
          resolve(inventory);
        } catch (error) { reject(error); }
      }));
      return { ok: true, ...inventory, commands: require('../../core/codeagent-command-cache').readCommands(dataDir, session), commandsProbe: commandsProbeScheduler.state(session) };
    } catch (error) { return { ok: false, error: '读取技能失败：' + require('../../core/capability-catalog').fsReason(error), skills: [] }; }
  });
  const slashCatalogCache = new Map();
  // 输入框「/」选择框（2026-11-20）：Claude Code、Codex、DSH、pi 的命令与技能清单；CodeAgent 仍走 codeagent:skills。
  ipcMain.handle('composer:slash-catalog', async (_event, payload = {}) => {
    try {
      const session = sessionManager.getSession(payload.sessionId);
      if (!session) return { ok: false, reason: 'no-session' };
      const driver = sessionManager.sessions?.get?.(payload.sessionId)?.pty;
      const acpCommands = driver?.commands || null;
      const dshSkillRoots = driver?.options?.dshSkillRoots || null;
      // 同一会话 15 秒内重复打开直接用上次的清单（读目录约 20 ms，打开一次读一次没必要）；新装的技能最多晚 15 秒出现。
      const hit = slashCatalogCache.get(payload.sessionId);
      if (hit && hit.dshSkillRoots === dshSkillRoots && Date.now() - hit.at < 15000 && hit.acpCommands === acpCommands) return hit.result;
      const result = await new Promise((resolve, reject) => setImmediate(() => {
        try { resolve(require('../../core/composer-slash-catalog').catalogFor(session, { dataDir: require('../../core/data-dir').getHubDataDir(), acpCommands, dshSkillRoots })); }
        catch (error) { reject(error); }
      }));
      if (result.ok) slashCatalogCache.set(payload.sessionId, { at: Date.now(), acpCommands, dshSkillRoots, result });
      if (slashCatalogCache.size > 50) slashCatalogCache.delete(slashCatalogCache.keys().next().value);
      return result;
    } catch (error) { return { ok: false, error: '读取命令与技能失败：' + require('../../core/capability-catalog').fsReason(error) }; }
  });
  const skillInstaller = require('../../core/codeagent-skill-install').createSkillInstaller({
    getSession: id => sessionManager.getSession(id), dataDir: require('../../core/data-dir').getHubDataDir(),
    openExternal: url => require('electron').shell.openExternal(url),
  });
  ipcMain.handle('codeagent:skill-install', (_event, payload) => skillInstaller(payload));
  ipcMain.handle('codeagent:commands-open', async (_event, payload = {}) => {
    try { return await require('../../core/group-chat-watcher').openCodeAgentCommands(payload.sessionId); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  // /model 菜单用量快照（core/codeagent-usage-menu.js）：界面取全部；界面每轮结束读屏读到菜单时交回来记。
  const CODEAGENT_QUOTA_DEFAULT_CACHE_MS = 30000;
  let quotaDefaults = {}, quotaDefaultsAt = 0;
  const quotaDefaultModels = keys => {
    if (Date.now() - quotaDefaultsAt >= CODEAGENT_QUOTA_DEFAULT_CACHE_MS || keys.some(key => !Object.hasOwn(quotaDefaults, key))) {
      quotaDefaults = Object.fromEntries(keys.map(key => [key, codeagentModelList(key === 'personal' ? { account: 'personal' } : { account: 'pool', poolAccount: key }, { refresh: false }).defaultModel || '']));
      quotaDefaultsAt = Date.now();
    }
    return quotaDefaults;
  };
  ipcMain.handle('codeagent:usage', () => {
    try {
      const accounts = require('../../core/codeagent-usage-menu').readUsage(require('../../core/data-dir').getHubDataDir());
      return { ok: true, accounts, defaultModels: quotaDefaultModels(Object.keys(accounts)) };
    }
    catch (error) { return { ok: false, accounts: {}, error: error.message }; }
  });
  ipcMain.handle('codeagent:usage-record', (_event, payload = {}) => {
    const key = typeof payload.key === 'string' && /^[\w.-]{1,80}$/.test(payload.key) ? payload.key : '';
    if (!key || !payload.usage || typeof payload.usage !== 'object') return { ok: false };
    if (!require('../../core/codeagent-usage-menu').hasModelTokens(payload.usage)) {
      const diagnostic = require('../../core/codeagent-usage-menu').appendUsageDiagnostic(require('../../core/data-dir').getHubDataDir(), payload.menuLines, { source: 'screen' });
      payload.usage.modelsRead = { status: 'unrecognized', diagnostic };
    }
    recordCodeAgentUsage(key, payload.usage, { label: typeof payload.label === 'string' ? payload.label.slice(0, 80) : '', source: 'screen' });
    return { ok: true };
  });
  // 运行中会话的模型菜单（2026-10-28）：只列这个会话所在的号能用的模型——个人号会话列个人号的清单（例如 GLM-5.2 和 DeepSeek），
  // 号池会话列那个号的。以前菜单用所有 CodeAgent 会话共用的一份列表，取决于启动中心最后选的是哪个号。
  // automatic：无人值守的自动会话不在中途切模型（runCodeAgentPick 同一份名单），菜单只显示、不让点。
  ipcMain.handle('codeagent:session-models', (_event, payload = {}) => {
    const session = typeof payload.sessionId === 'string' ? sessionManager.getSession(payload.sessionId) : null;
    if (!session) return { options: [], error: 'session-not-found' };
    // 分身启动没选上所选模型（codeagentPickMiss）时放开下拉：用户点「打开后台手动选」过来就是要在这里选（R53b）。
    const automatic = isAutomaticCodeAgent(session) && !session.modelConfirmationRequired && !session.codeagentPickMiss;
    const list = session.codeagentPoolAccount
      ? codeagentModelList({ account: 'pool', poolAccount: session.codeagentPoolAccount })
      : codeagentModelList({ account: 'personal' });
    return { ...list, automatic, account: session.codeagentPoolAccount ? 'pool' : 'personal' };
  });
  function codeagentModelList(payload, { refresh = true } = {}) {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const pool = require('../../core/codeagent-pool');
      const asOptions = (key, dir) => {
        const models = require('../../core/codeagent-models');
        return models.modelOptions(getHubDataDir(), { accountKey: key, configDir: dir, includeUnavailable: true });
      };
      const catalogFor = (key, dir) => {
        const catalog = require('../../core/codeagent-models').readModelCatalog(getHubDataDir(), { accountKey: key, configDir: dir });
        const error = codeagentProbeFailures.get(key) || '';
        const state = codeagentProbing.has(key) ? 'loading' : error ? 'failed' : catalog ? 'ready' : 'loading';
        const updated = catalog?.at ? `更新于 ${new Date(catalog.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}` : '';
        return { state, at: catalog?.at || null, source: catalog?.source || null, error,
          message: [updated, error ? `本次读取失败：${error}` : state === 'loading' ? '正在读取 CodeAgent 模型清单…' : ''].filter(Boolean).join(' · ') };
      };
      // defaultModel：不选具体模型时这个号启动会用的模型（启动中心把「沿用」那一项标成它，2026-10-19 用户：选了号就默认选中该号的默认模型）。
      const sameCase = (list, id) => (list || []).find(m => String(m).toLowerCase() === String(id || '').toLowerCase()) || '';
      if (payload && payload.account === 'pool' && payload.poolAccount) {
        const account = codeagentPoolAccounts().find(a => a.id === payload.poolAccount);
        if (!account) return { options: [] };
        if (refresh && account.state === 'ready' && !account.sameAsPersonal && !account.duplicateOf && codeagentProbeStale(account.modelsProbedAt, account.modelsSource, { opening: true, parserVersion: account.modelsParserVersion })) {
          try { autoProbeCodeAgentAccount(account.id); } catch { /* 只影响下次 */ }
        }
        const options = asOptions(account.id, account.dir);
        return { options, catalog: catalogFor(account.id, account.dir), defaultModel: sameCase(options.map(option => option.id), pool.plannedModel(account.dir, { idle: !account.activeSessions })) };
      }
      if (payload && payload.account === 'pool') {
        // 自动挑号：各个可用号的默认模型都一样时才能说定
        const usable = codeagentPoolAccounts().filter(a => a.state === 'ready' && !a.sameAsPersonal && !a.duplicateOf);
        const defaults = [...new Set(usable.map(a => sameCase(a.models, pool.plannedModel(a.dir, { idle: !a.activeSessions }))))];
        const options = [];
        for (const account of usable) for (const option of asOptions(account.id, account.dir)) {
          // #117：同名不同供应商是两条线路，按「模型名＋供应商」合并，自配线路不被别的号的同名模型吞掉。
          const at = options.findIndex(item => item.id.toLowerCase() === option.id.toLowerCase() && String(item.provider || '').toLowerCase() === String(option.provider || '').toLowerCase());
          // 同名模型：只要有一个号能用就算能用（自动挑号会挑能用的号），可用项替换先到的置灰项（Codex 审查 P2-3）。
          if (at < 0) options.push(option);
          else if (options[at].unavailable && !option.unavailable) options[at] = option;
        }
        const catalogs = usable.map(account => catalogFor(account.id, account.dir));
        const error = [...new Set(catalogs.map(catalog => catalog.error).filter(Boolean))].join('；');
        const catalog = usable.length === 1 ? catalogs[0] : {
          state: catalogs.some(item => item.state === 'loading') ? 'loading' : error ? 'failed' : options.length ? 'ready' : 'loading',
          error, message: [...new Set(catalogs.map(item => item.message).filter(Boolean))].join('；') || '正在读取 CodeAgent 模型清单…',
        };
        return { options, catalog, defaultModel: defaults.length === 1 ? defaults[0] : '' };
      }
      const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
      let defaultModel = '';
      // single：权限清单权威且只有一个模型时，不选具体模型启动就走它（core/codeagent-pool.js personalDefaultModel 的例外）。
      // 2026-10-22 起手动新建的会话也按这个模型启动（session-manager 的启动核对），所以这里和启动口径一致地把「默认」那一项写成它，
      // 用户开之前就能看到会用什么模型；清单有多个或未知时仍为空，界面照旧写「沿用 CodeAgent 当前模型」。
      try { defaultModel = require('../../core/codeagent-model-route').personalModels({ dataDir: getHubDataDir(), personalDir, single: true }).defaultModel || ''; } catch { defaultModel = ''; }
      // 多个模型时（2026-10-29）：和新建会话的启动判断（core/codeagent-launch-model.js）同一口径算出不选模型时会用哪个——
      // CodeAgent 记着的、或这个号上次选的；只能「选菜单第一个」时说不出名字，留空。
      if (!defaultModel) {
        try {
          const launchModel = require('../../core/codeagent-launch-model');
          const known = pool.accountModels(personalDir, undefined, pool.personalModelsFile(getHubDataDir()));
          const last = launchModel.lastEntry(getHubDataDir(), 'personal');
          let settingsAt = 0;
          try { settingsAt = require('fs').statSync(require('path').join(personalDir, 'settings.json')).mtimeMs; } catch { settingsAt = 0; }
          // 这里只计算“沿用”的显示名，不据此跳过新会话的菜单检查。
          const choice = launchModel.chooseLaunchModel({ models: known.models, authoritative: known.authoritative, singleModelReliable: true, current: pool.readSettingsModel(personalDir),
            currentNewer: settingsAt > last.at, last: last.model, first: require('../../core/codeagent-model-picker').FIRST_MENU_MODEL });
          if (choice.model && !require('../../core/codeagent-model-picker').isFirstMenuModel(choice.model)) defaultModel = choice.model;
        } catch { /* 说不定就留空，界面写「自动」 */ }
      }
      // 个人账号：一键获取过模型权限就用读到的菜单，否则沿用原来的清单
      const probed = require('../../core/codeagent-model-probe').readProbed(pool.personalModelsFile(getHubDataDir()));
      // 清单过期时后台补读；旧解析版本不参与下拉过滤，等新结果替换。
      if (refresh && codeagentProbeStale(probed?.at, probed?.source, { opening: true, parserVersion: probed?.parserVersion })) { try { autoProbeCodeAgentAccount('personal'); } catch { /* 只影响下次 */ } }
      const options = asOptions('personal', personalDir);
      return { options, catalog: catalogFor('personal', personalDir), defaultModel: sameCase(options.map(o => o.id), defaultModel) };
    } catch (error) { return { options: [], error: error.message }; }
  }
  // CodeAgent 号池（core/codeagent-pool.js）：列表、添加（开登录窗口）、重新登录、备注、移出。
  function codeagentPoolAccounts() {
    const { getHubDataDir } = require('../../core/data-dir');
    const pool = require('../../core/codeagent-pool');
    const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
    return pool.listAccounts(getHubDataDir(), { activeCounts: sessionManager.codeagentPoolActiveCounts(),
      personalAccountId: pool.readCredentials(personalDir).accountId });
  }
  // 同一次快照里，共享的模型菜单和暂停状态文件只读一次（core/read-scope.js）。
  function codeagentPoolStatus() { return require('../../core/read-scope').withReadScope(buildCodeagentPoolStatus); }
  function buildCodeagentPoolStatus() {
    const { getHubDataDir } = require('../../core/data-dir');
    const pool = require('../../core/codeagent-pool');
    const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
    const personal = pool.readCredentials(personalDir);
    const personalModels = pool.accountModels(personalDir, undefined, pool.personalModelsFile(getHubDataDir()));
    const accounts = codeagentPoolAccounts().map(({ dir, ...rest }) => ({ ...rest,
      modelOptions: require('../../core/codeagent-models').modelOptions(getHubDataDir(), { configDir: dir, accountKey: rest.id }) }));
    // 本机各账号进行中的 CodeAgent 会话数（休眠的不算）：个人账号 = 没有号池标记的 CodeAgent 会话
    const personalActive = sessionManager.getAllSessions().filter(s => /^codeagent(?:-resume)?$/.test(String(s.kind || ''))
      && !s.codeagentPoolAccount && s.status !== 'dormant' && s.status !== 'closed').length;
    // 额度感知（2026-10-18，core/codeagent-quota.js）：每个号的避让状态（原因、预计恢复）与最近的 Credit 读数，页签上显示并可手动暂停 / 恢复。
    const quota = require('../../core/codeagent-quota');
    let avoid = {}, credit = {}, rules = null;
    try { avoid = quota.activeAvoid(getHubDataDir()); credit = quota.creditReadings(getHubDataDir()); } catch { /* 读不到就都按可用显示 */ }
    // 默认模型和权限不符（个人账号）：只显示，不改 settings.json
    let personalCheck = null;
    try { personalCheck = require('../../core/codeagent-model-route').personalModels({ dataDir: getHubDataDir(), personalDir }); } catch { personalCheck = null; }
    // 模型配置避让（2026-10-19）：整号没在避让时，显示和这个号此刻会请求的模型对得上的那条（含已到试探时间的）；
    // 配置已改成别的模型、或只是某个会话里临时换过的不显示（审核 2026-10-19）
    try {
      const all = quota.modelAvoidAll(getHubDataDir());
      const configModelOf = key => {
        if (key === 'personal') return personalCheck ? (personalCheck.written || personalCheck.defaultModel || '') : '';
        const a = codeagentPoolAccounts().find(x => x.id === key);
        // 账号即模型（切号开关关着）：号此刻会请求的就是它自己写的值，不推断
        return a ? (require('../../core/codeagent-model-route').routeSwitchEnabled() ? pool.effectiveModel(a.dir) : pool.readSettingsModel(a.dir)) : null;
      };
      for (const key of Object.keys(all)) {
        if (avoid[key]) continue;
        const cm = configModelOf(key);
        if (cm == null) continue;
        const e = quota.modelAvoidEntry(all, key, cm);
        if (e) avoid[key] = e;
      }
    } catch { /* 读不到就按可用显示 */ }
    try { const loaded = quota.loadRules(getHubDataDir()); rules = { count: loaded.rules.length, file: loaded.file, errors: loaded.errors }; } catch { rules = null; }
    const quotaOf = key => ({ avoid: avoid[key] ? { ...avoid[key], label: quota.describeAvoid(avoid[key]) } : null, credit: credit[key] || null });
    return { ok: true, accounts: accounts.map(a => ({ ...a, ...quotaOf(a.id) })), checkedAt: new Date().toISOString(),
      usable: accounts.filter(a => a.state === 'ready' && !a.sameAsPersonal && !a.duplicateOf).length, quotaRules: rules,
      personal: { accountLabel: pool.maskAccountId(personal.accountId), method: personal.method || null, present: !!personal.present,
        modelOptions: require('../../core/codeagent-models').modelOptions(getHubDataDir(), { configDir: personalDir }),
        // 登录状态（2026-10-19）：ready / expired / login-required / unreadable；启动中心据此提示「个人账号要重新登录」
        state: pool.accountState(personal), expiresAt: personal.expiresAt || null, ...(personal.detail ? { credentialsNote: personal.detail } : {}),
        activeSessions: personalActive, models: personalModels.models, modelsProbedAt: personalModels.probedAt || null, modelsSource: personalModels.probedSource || null, modelsParserVersion: personalModels.probedParserVersion, ...quotaOf('personal'),
        ...(personalCheck && personalCheck.configMismatch ? { configNote: require('../../core/codeagent-model-route').describeMismatch(personalCheck.configMismatch) } : {}) } };
  }
  // 一键获取模型权限：后台起这个账号的 CodeAgent 读 /model 菜单（core/codeagent-model-probe.js），一次只跑一个。
  // v2.1.6（2026-10-16 用户「按计划推进」）：新添加的号登录完成、导入本机已登录的号、以及从没获取过的号（含个人账号），
  // Hub 自动在后台获取一次，不用手动点；每个号每次运行 Hub 只自动试一次，失败了仍可手动点「获取」。
  let codeagentProbeChain = Promise.resolve();
  let codeagentProbeJobs = 0;
  const codeagentProbing = new Set();
  // CodeAgent /model 菜单里读到的用量：记快照后通知界面刷新额度条（失败只影响显示）。
  function recordCodeAgentUsage(key, usage, options = {}) {
    try {
      const entry = require('../../core/codeagent-usage-menu').recordUsage(require('../../core/data-dir').getHubDataDir(), key, usage, options);
      if (entry) sendToRenderer('codeagent-usage-changed', { key });
    } catch { /* 只影响用量显示 */ }
  }
  const codeagentAutoTried = new Map(); // 号 → { at: 上次自动获取的时间, serveOk: 那次是否经 serve 读成功 }
  const codeagentLastSource = new Map(); // 号 → 上次获取成功走的路（serve / menu）
  const codeagentProbeFailures = new Map();
  const codeagentServeEnabled = dataDir => require('../../core/codeagent-serve').serveEnabled(dataDir);
  const codeagentProbePending = new Map();
  const codeagentServePending = new Map();
  function queueCodeAgentProbe(run) {
    codeagentProbeJobs += 1;
    const next = codeagentProbeChain.then(run, run);
    codeagentProbeChain = next.catch(() => {});
    return next.finally(() => { codeagentProbeJobs -= 1; });
  }
  // The timer, sidebar and usage/model popup share a queued account read and
  // publish it once. Only the model probe may subsequently fall back to PTY.
  function readCodeAgentServeAccount(key, options, label, reason = 'models') {
    if (codeagentServePending.has(key)) return codeagentServePending.get(key);
    const task = queueCodeAgentProbe(async () => {
      const menu = require('../../core/codeagent-usage-menu');
      const serve = require('../../core/codeagent-serve');
      const cleanVersion = menu.readUsage(options.dataDir)[key]?.dirtyVersion || 0;
      usageRefresher.noteAttempt(key);
      let served;
      try { served = await (codeagentServeRead || serve.readAccount)({ ...options, readyTimeoutMs: 20000 }); }
      catch (error) { served = { ok: false, error: error.message }; }
      require('../../core/codeagent-models').appendModelLog(options.dataDir, {
        event: 'serve-read', account: key, ok: !!served?.ok, ms: served?.readyMs, reason,
        ...(served?.ok ? { models: (served.models || []).join('+') } : { error: served?.error || '未知' }),
        ...(served?.skipped?.length ? { skippedProviders: served.skipped.map(p => `${p.id}:${p.status}:${p.models}`).join('+') } : {}),
      });
      if (served?.ok) {
        if (served.models?.length) {
          const pool = require('../../core/codeagent-pool');
          const probe = require('../../core/codeagent-model-probe');
          const current = pool.readSettingsModel(options.configDir);
          const file = key === 'personal' ? pool.personalModelsFile(options.dataDir) : require('path').join(options.configDir, probe.MODELS_FILE);
          probe.writeProbed(file, { ...served, source: 'serve',
            defaultModel: served.models.find(model => model.toLowerCase() === String(current || '').toLowerCase()) || '' });
          codeagentLastSource.set(key, 'serve');
          codeagentProbeFailures.delete(key);
        }
        const entry = menu.recordUsage(options.dataDir, key, serve.toUsageSnapshot(served), { label, source: 'serve', cleanVersion });
        if (entry) sendToRenderer('codeagent-usage-changed', { key });
      } else if (served?.error === serve.SERVE_EMPTY_MODELS) {
        // serve 连上了、清单是空的：记一笔，「没有可用 CodeAgent」的判断要认出这种号（R49-2 审查 P1-1）。
        const pool = require('../../core/codeagent-pool'), probe = require('../../core/codeagent-model-probe');
        probe.writeEmptyCatalog(key === 'personal' ? pool.personalModelsFile(options.dataDir) : require('path').join(options.configDir, probe.MODELS_FILE));
      }
      return served;
    }).finally(() => { codeagentServePending.delete(key); });
    codeagentServePending.set(key, task);
    return task;
  }
  const quotaPanel = require('../../core/codeagent-quota-panel').createCodeAgentQuotaPanel({
    now: codeagentQuotaNow,
    getStatus: codeagentPoolStatus,
    readUsage: () => require('../../core/codeagent-usage-menu').readUsage(require('../../core/data-dir').getHubDataDir()),
    serveEnabled: () => require('../../core/codeagent-serve').quotaReadEnabled(),
    getDefaultModels: quotaDefaultModels,
    describeError: error => require('../../core/codeagent-quota').redactSnippet(error?.message || String(error)),
    refreshAccount: async key => {
      const dataDir = require('../../core/data-dir').getHubDataDir();
      if (!require('../../core/codeagent-serve').quotaReadEnabled()) throw new Error('当前未启用 CodeAgent serve 读取');
      const pool = require('../../core/codeagent-pool');
      const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
      const account = key === 'personal' ? null : codeagentPoolAccounts().find(row => row.id === key);
      if (key !== 'personal' && !account) throw new Error('号池里没有这个账号');
      const configDir = account ? account.dir : config.configDir;
      const state = account ? account.state : pool.accountState(pool.readCredentials(configDir));
      if (state !== 'ready') throw new Error('这个账号需要先登录才能刷新额度');
      const serve = require('../../core/codeagent-serve');
      const served = await readCodeAgentServeAccount(key, { command: config.command,
        configDirEnv: config.configDirEnv, configDir, dataDir, cwd: pool.probeCwd(dataDir) }, account ? pool.label(account) : '个人账号', 'quota');
      if (!served?.ok) throw new Error(served?.error || 'CodeAgent serve 读取失败');
      const usage = serve.toUsageSnapshot(served);
      if (!usage?.credit && !require('../../core/codeagent-usage-menu').hasModelTokens(usage)) throw new Error('本次未读到额度，保留上次读数');
      const entry = require('../../core/codeagent-usage-menu').readUsage(dataDir)[key];
      if (!entry) throw new Error('本次未读到有效额度，保留上次读数');
    },
  });
  // 额度低频自动读取（2026-11-05 用户定）。隔离实例和单测默认不跑，免得多起 CLI；要测时设 CLAUDE_HUB_CODEAGENT_QUOTA_AUTO_MS。
  const quotaAutoMs = Number(process.env.CLAUDE_HUB_CODEAGENT_QUOTA_AUTO_MS) || 0;
  let quotaAutoRefresh = null;
  if (require('../../core/distribution').kindAllowed('codeagent') && (quotaAutoMs > 0
    || (!process.env.CLAUDE_HUB_DATA_DIR && process.env.CLAUDE_HUB_E2E !== '1' && !process.env.NODE_TEST_CONTEXT))) {
    quotaAutoRefresh = require('../../core/codeagent-quota-auto-refresh').createQuotaAutoRefresh({
      // 低开销模式（2026-11-23）：设置页「资源与后台」关了这项就跳过这一轮，不起临时 serve；手动刷新不受影响。
      run: async () => (require('../../core/optional-features').backgroundOn('quotaRefresh') ? quotaPanel.refreshDue() : { skipped: 'off' }),
      log: entry => { try { require('../../core/codeagent-models').appendModelLog(require('../../core/data-dir').getHubDataDir(), entry); } catch { /* 日志写不了不影响读取 */ } },
      ...(quotaAutoMs > 0 ? { intervalMs: quotaAutoMs, firstDelayMs: quotaAutoMs } : {}),
    });
    quotaAutoRefresh.start();
  }
  // 上次 Hub 被强行结束、退出清理没跑到时留下的 serve：按启动登记的 token 清掉（只清登记它的 Hub 已不在的，C4）。
  try { require('../../core/codeagent-serve-registry').sweepLeftovers(); } catch (error) { console.warn('[codeagent-serve] 清扫上次残留失败：' + error.message); }
  // 清扫是后台结束、不等结果：30 秒后按 token 再查一次，确认没了才撤登记，还在的下次启动再收（撤登记漏洞 2，2026-12-12）。
  // 两个启动后台定时器留着句柄：用户启动后马上退出时，before-quit 里取消，不在退出途中再查进程、结束进程（m18 审查 P2-2）。
  const startupTimers = [];
  if (!process.env.NODE_TEST_CONTEXT) {
    const confirmTimer = setTimeout(() => { require('../../core/codeagent-serve-registry').confirmSwept().catch(() => 0); }, 30_000);
    confirmTimer.unref?.();
    startupTimers.push(confirmTimer);
  }
  try { app?.once?.('before-quit', () => { for (const timer of startupTimers) clearTimeout(timer); }); } catch { /* 没有 app（单测）就不挂 */ }
  // 真正退出时停掉自动读取，并结束正在跑的临时 serve（手动刷新、读模型清单起的也算），否则它会留在后台。
  require('../../core/codeagent-quota-auto-refresh').installQuotaQuitCleanup({ app,
    stopAutoRefresh: () => quotaAutoRefresh?.stop(), shutdownServes: () => {
      // 每一步单独兜错：前一步出错不跳过后面的结束动作（C4）。
      let temp = 0;
      require('../../core/codeagent-quit-cleanup').runQuitSteps([
        ['dsh-card-hosts', () => require('../../core/dsh-card-host').shutdownDshCardHosts()],
        ['serve-hosts', () => require('../../core/codeagent-serve-host').shutdownHosts()],
        // 工具按需网关拉起的 MCP 进程（core/codeagent-mcp-gateway.js）：serve 之后收，免得还在答的调用先断。
        ['mcp-gateway', () => require('../../core/codeagent-mcp-gateway').shutdownGatewaySync()],
        ['remote-hosts', () => require('../../core/codeagent-remote-host').shutdownRemoteHosts()],
        ['temp-serves', () => { temp = require('../../core/codeagent-serve').shutdownTempServes(); }],
      ]);
      return temp;
    } });
  if (deps.lanPoolService) deps.lanPoolService.quotaReader = () => quotaPanel.snapshot();
  ipcMain.handle('codeagent:quota-panel', async (_event, payload = {}) => {
    try {
      if (!require('../../core/distribution').kindAllowed('codeagent')) throw new Error('当前发行版未开放 CodeAgent');
      const shared = await deps.lanPoolService?.snapshot({ force: payload.refresh === true });
      return shared || await quotaPanel.snapshot(payload);
    } catch (error) {
      return { ok: false, rows: [], usage: {}, creditReadings: {},
        error: require('../../core/codeagent-quota').redactSnippet(error.message) };
    }
  });
  const { createUsageRefresher, CODEAGENT_SERVE_MAX_AGE_MS } = require('../../core/codeagent-usage-menu');
  const commandsProbeScheduler = require('../../core/codeagent-commands-probe').createCommandsProbeScheduler({
    dataDir: require('../../core/data-dir').getHubDataDir(),
    getVersion: () => {
      const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
      return (codeagentCommandVersionProbe || require('../../core/codeagent-version-probe').codeagentVersion)(config.command);
    },
    probe: (session, version, { trace, force }) => {
      const run = async () => {
        const dataDir = require('../../core/data-dir').getHubDataDir();
        const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
        const configDir = require('../../core/codeagent-default-model-guard').sessionConfigDir(session, { dataDir });
        const result = await (codeagentProbeModels || require('../../core/codeagent-model-probe').probeModels)({
          ...config, configDir, dataDir, accountKey: session.codeagentPoolAccount || 'personal', cliVersion: version,
          cwd: require('../../core/codeagent-pool').probeCwd(dataDir), commandsOnly: true, probeTrace: trace, forceCommands: force,
        });
        return result.commandsProbe || { ok: false, reason: 'commands-unavailable' };
      };
      const previous = codeagentProbeChain;
      const task = require('../../core/codeagent-commands-probe').queueCommandsProbe(previous, run, { trace, pending: codeagentProbeJobs > 0 });
      codeagentProbeJobs += 1;
      // A timed-out job never starts later. Keep the prior PTY barrier so a
      // still-running probe cannot overlap the next account's hidden process.
      codeagentProbeChain = Promise.all([previous.catch(() => {}), task.catch(() => {})]).then(() => {});
      return task.finally(() => { codeagentProbeJobs -= 1; });
    },
    onResult: result => require('../../core/codeagent-models').appendModelLog(require('../../core/data-dir').getHubDataDir(), {
      event: 'commands-probe', result: result.skipped ? 'skipped' : result.ok ? 'read' : 'failed', reason: result.reason || '',
    }),
  });
  const usageRefresher = createUsageRefresher({
    read: key => require('../../core/codeagent-usage-menu').readUsage(require('../../core/data-dir').getHubDataDir())[key],
    probe: key => probeCodeAgentAccount(key),
  });
  ipcMain.handle('codeagent:usage-refresh', async (_event, payload = {}) => {
    let result;
    try {
      const pool = require('../../core/codeagent-pool');
      const accounts = codeagentPoolAccounts();
      const key = typeof payload.key === 'string' && payload.key ? payload.key
        : payload.label === '个人账号' ? 'personal'
          : accounts.find(account => pool.label(account) === payload.label)?.id;
      if (key !== 'personal' && !accounts.some(account => account.id === key)) throw new Error('找不到这个 CodeAgent 账号');
      const dir = key === 'personal' ? require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir : accounts.find(account => account.id === key).dir;
      const models = require('../../core/codeagent-models').readModelCatalog(require('../../core/data-dir').getHubDataDir(), { configDir: dir, accountKey: key })?.models || [];
      result = { ...await (payload.open || payload.force ? usageRefresher.open(key, { models, force: payload.force === true }) : usageRefresher.refresh(key)), key };
    } catch (error) { result = { ok: false, outcome: 'failed', reason: error.message, error: error.message }; }
    require('../../core/codeagent-models').appendModelLog(require('../../core/data-dir').getHubDataDir(), {
      event: 'usage-refresh', result: result.outcome || (result.ok ? 'read' : 'failed'), reason: result.reason || '',
    });
    return result;
  });
  function probeCodeAgentAccount(id) {
    if (codeagentProbePending.has(id)) return codeagentProbePending.get(id);
    const run = async () => {
      usageRefresher.noteAttempt(id);
      codeagentProbing.add(id);
      try {
        const { getHubDataDir } = require('../../core/data-dir');
        const pool = require('../../core/codeagent-pool');
        const probe = require('../../core/codeagent-model-probe');
        const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
        const dataDir = getHubDataDir();
        let configDir, file, label = '个人账号';
        if (id === 'personal') { configDir = config.configDir; file = pool.personalModelsFile(dataDir); }
        else {
          const account = codeagentPoolAccounts().find(a => a.id === id);
          if (!account) throw new Error('号池里没有这个账号');
          if (account.state !== 'ready') throw new Error('这个号需要先重新登录');
          configDir = account.dir; file = require('path').join(account.dir, probe.MODELS_FILE);
          label = pool.label(account);
        }
        const probeOptions = { command: config.command, configDirEnv: config.configDirEnv, configDir, dataDir, accountKey: id, cwd: pool.probeCwd(dataDir) };
        const cleanVersion = require('../../core/codeagent-usage-menu').readUsage(dataDir)[id]?.dirtyVersion || 0;
        // 2026-10-30 用户：先用 CodeAgent 自带的 serve 接口读（约 3 秒，还带额度和每个模型的配额），读不到再开 CodeAgent 读 /model 屏幕。
        // 默认先读本机临时 serve，失败再用同账号读屏；始终用完即关。
        // AI_HUB_CODEAGENT_SERVE=1 强制打开、=0 强制关掉。
        let result = null;
        let serveError = '';
        if (codeagentServeEnabled(dataDir)) {
          const served = await readCodeAgentServeAccount(id, probeOptions, label);
          if (served && served.ok) {
            const current = pool.readSettingsModel(configDir);
            // 用量换成 /model 菜单用量快照的格式（core/codeagent-usage-menu.js），额度条和模型下拉照原样显示
            result = { ok: true, models: served.models, source: 'serve',
              defaultModel: served.models.find(m => m.toLowerCase() === String(current || '').toLowerCase()) || '',
              usage: require('../../core/codeagent-serve').toUsageSnapshot(served) };
          } else {
            serveError = served?.error || 'serve 读取失败';
          }
        }
        if (!result) result = await queueCodeAgentProbe(() => (codeagentProbeModels || probe.probeModels)(probeOptions));
        if (!result.ok) throw new Error(probe.describeModelReadFailure(serveError, result.error));
        if (result.source !== 'serve') probe.writeProbed(file, result);
        if (result.menuComplete) require('../../core/codeagent-models').recordMenu(dataDir, result.models, { key: id, complete: true });
        codeagentLastSource.set(id, result.source === 'serve' ? 'serve' : 'menu');
        if (result.usage && result.source !== 'serve') recordCodeAgentUsage(id, result.usage, { label, source: 'probe', cleanVersion });
        codeagentProbeFailures.delete(id);
        return result.models;
      } catch (error) {
        // 根本没装 CodeAgent 时，读清单会报「serve 启动后退出了（退出码 1）」这类让人以为装坏了的话；先说清是没装、去哪装。
        let failure = error;
        // 只在像是「程序没起来」的失败时才查（启动后退出 / 启动失败 / 找不到命令），菜单读不全之类照原样报。
        if (/启动后退出了|启动 CodeAgent serve 失败|ENOENT|不是内部或外部命令|not recognized/i.test(error.message)) try {
          const cfg = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
          if (!require('../../core/community-setup').findCommand('codeagent', { ...process.env, AI_HUB_CODEAGENT_COMMAND: cfg.command || process.env.AI_HUB_CODEAGENT_COMMAND })) {
            failure = new Error('这台电脑上没找到 CodeAgent，先到 Token 页「部门 API」安装');
          }
        } catch { /* 查不了就沿用原来的原因 */ }
        codeagentProbeFailures.set(id, require('../../core/codeagent-quota').redactSnippet(failure.message).slice(0, 200));
        throw failure;
      } finally { codeagentProbing.delete(id); }
    };
    const tracked = Promise.resolve().then(run).finally(() => { codeagentProbePending.delete(id); });
    codeagentProbePending.set(id, tracked);
    return tracked;
  }
  // 清单 3 天一过就后台补读。经 serve 读到的（约 3 秒、读完即关）在打开模型下拉时 10 分钟就再读一次，让用量接近实时；
  // 不常驻、不定时轮询（2026-10-30 用户：常驻 serve 不划算）。
  const CODEAGENT_PROBE_MAX_AGE_MS = 3 * 24 * 3600 * 1000;
  function codeagentProbeStale(at, source, { opening = false, parserVersion } = {}) {
    if (opening && source !== 'serve' && codeagentServeEnabled(require('../../core/data-dir').getHubDataDir())) return true;
    if (source === 'menu' && parserVersion !== require('../../core/codeagent-models').MODEL_MENU_PARSER_VERSION) return true;
    const time = at ? Date.parse(at) : NaN;
    return !Number.isFinite(time) || Date.now() - time > (opening && source === 'serve' ? CODEAGENT_SERVE_MAX_AGE_MS : CODEAGENT_PROBE_MAX_AGE_MS);
  }
  // 自动获取：上次经 serve 读成功的号隔 10 分钟才再读；失败过（或走了读屏）的号本次运行 Hub 不再自动试，免得反复开 CodeAgent 读屏。
  function autoProbeCodeAgentAccount(id) {
    const last = codeagentAutoTried.get(id);
    if (usageRefresher.nextRefreshAt(id) > Date.now()) return;
    if ((last && !(last.serveOk && Date.now() - last.at >= CODEAGENT_SERVE_MAX_AGE_MS)) || codeagentProbing.has(id)) return;
    const tried = { at: Date.now(), serveOk: false };
    codeagentAutoTried.set(id, tried);
    codeagentProbing.add(id);
    sendToRenderer('codeagent-pool:changed', { id, probing: true });
    probeCodeAgentAccount(id)
      .then(models => { tried.serveOk = codeagentLastSource.get(id) === 'serve'; sendToRenderer('codeagent-pool:changed', { id, ok: true, models, auto: true }); })
      .catch(error => sendToRenderer('codeagent-pool:changed', { id, ok: false, error: error.message, auto: true }));
  }
  // 号主在登录窗口里登录完成前凭证文件还不存在：每 3 秒看一次，最多 10 分钟，出现了就自动获取模型权限。
  // id = 'personal' 时看个人账号的配置目录（个人账号重新登录，2026-10-19）。
  function autoProbeAfterLogin(id) {
    codeagentAutoTried.delete(id);
    const deadline = Date.now() + 10 * 60 * 1000;
    const stateOf = () => {
      if (id !== 'personal') { const account = codeagentPoolAccounts().find(a => a.id === id); return account ? account.state : null; }
      const pool = require('../../core/codeagent-pool');
      return pool.accountState(pool.readCredentials(require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir));
    };
    const tick = () => {
      let state = null;
      try { state = stateOf(); } catch { return; }
      if (!state) return;
      if (state === 'ready') { sendToRenderer('codeagent-pool:changed', { id, loggedIn: true }); autoProbeCodeAgentAccount(id); return; }
      if (Date.now() < deadline) setTimeout(tick, codeagentLoginPollMs).unref?.();
    };
    setTimeout(tick, codeagentLoginPollMs).unref?.();
  }
  // 列表里从没获取过、或获取已超过 3 天的号（含个人账号）自动补一次（每次运行 Hub 每个号最多一次）。
  // 2026-10-29 公司真机（Q-1029-12）：个人账号 10-16 获取的清单只有 GLM，后来账号加了 DeepSeek，模型下拉一直只列 GLM。
  // startup（开 Hub 后 20 秒那次）：开通过扩展功能的电脑上，清单不是经 serve 读的号也读一次（2026-10-30 用户定 5.3.9：
  // 装上就能看到 serve 真跑了；读到的是 CodeAgent 自己的模型名，启动时只传 --model 就够，见 session-manager 的 cli-flag）。
  function autoProbeMissing(status, { startup = false } = {}) {
    if (!status || status.ok === false) return;
    const serveOn = startup && codeagentServeEnabled(require('../../core/data-dir').getHubDataDir());
    const due = (at, source, parserVersion) => codeagentProbeStale(at, source, { parserVersion }) || (serveOn && source !== 'serve');
    if (status.personal && status.personal.present && due(status.personal.modelsProbedAt, status.personal.modelsSource, status.personal.modelsParserVersion)) autoProbeCodeAgentAccount('personal');
    for (const a of status.accounts || []) {
      if (a.state === 'ready' && !a.sameAsPersonal && !a.duplicateOf && due(a.modelsProbedAt, a.modelsSource, a.modelsParserVersion)) autoProbeCodeAgentAccount(a.id);
    }
  }
  ipcMain.handle('codeagent-pool:probe', (_event, payload) => {
    const id = payload?.id;
    return probeCodeAgentAccount(id)
      .then(models => ({ ...codeagentPoolStatus(), probed: { id, models } }))
      .catch(error => ({ ok: false, error: error.message }));
  });
  // 开 Hub 后 20 秒在后台补一次（2026-10-29 用户：装好点启动，启动中心就能直接选到账号的全部模型，不用先去点「获取」）。
  // 只对从没获取过或超过 3 天的号，规则同上；本机没登录 CodeAgent 时什么也不做。
  // 隔离实例（设了 CLAUDE_HUB_DATA_DIR）和单测里不做，免得测试里多起一个 CLI；要测它时设 CLAUDE_HUB_CODEAGENT_STARTUP_PROBE=1。
  if (process.env.CLAUDE_HUB_CODEAGENT_STARTUP_PROBE === '1'
    || (!process.env.CLAUDE_HUB_DATA_DIR && process.env.CLAUDE_HUB_E2E !== '1' && !process.env.NODE_TEST_CONTEXT)) {
    setTimeout(() => { try { autoProbeMissing(codeagentPoolStatus(), { startup: true }); } catch { /* 下次打开启动中心或号池页再补 */ } }, codeagentStartupProbeMs).unref?.();
  }
  ipcMain.handle('codeagent-pool:list', () => {
    try { const status = codeagentPoolStatus(); autoProbeMissing(status); return { ...status, probing: [...codeagentProbing] }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  // 会话栏的账号字母与代称（core/codeagent-account-badge.js）：只读凭证元数据，不触发获取模型权限。
  ipcMain.handle('codeagent-pool:badges', () => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
      return { ok: true, ...require('../../core/codeagent-account-badge').accountBadges({ dataDir: getHubDataDir(), personalDir }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:add', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const pool = require('../../core/codeagent-pool');
      const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
      const id = pool.addAccount(getHubDataDir(), { note: payload && payload.note, personalDir: config.configDir });
      pool.openLoginWindow(getHubDataDir(), id, config);
      autoProbeAfterLogin(id);
      sendToRenderer('codeagent-pool:changed', {});
      return { ...codeagentPoolStatus(), added: id };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:local', () => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
      return { ok: true, candidates: require('../../core/codeagent-pool').localCandidates(getHubDataDir(), { personalDir }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:import', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const personalDir = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
      const id = require('../../core/codeagent-pool').importLocal(getHubDataDir(), payload?.dir, { note: payload?.note, personalDir });
      autoProbeCodeAgentAccount(id);
      sendToRenderer('codeagent-pool:changed', {});
      return { ...codeagentPoolStatus(), added: id, probing: [...codeagentProbing] };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:login', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const pool = require('../../core/codeagent-pool');
      if (!pool.readRegistry(getHubDataDir()).accounts.some(a => a.id === payload?.id)) throw new Error('号池里没有这个账号');
      pool.openLoginWindow(getHubDataDir(), payload.id, require('../../core/codeagent-config').resolveCodeAgentConfig(process.env));
      autoProbeAfterLogin(payload.id);
      sendToRenderer('codeagent-pool:changed', {});
      return codeagentPoolStatus();
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 个人账号重新登录（2026-10-19）：登录过期、凭证读不懂时，开同样的登录窗口，目录是个人账号的配置目录。
  ipcMain.handle('codeagent-pool:personal-login', () => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      require('../../core/codeagent-pool').openLoginWindow(getHubDataDir(), 'personal', require('../../core/codeagent-config').resolveCodeAgentConfig(process.env), { personal: true });
      // 凭证出现后推送 codeagent-pool:changed（账号与号池、启动中心据此刷新），并重新获取模型权限
      autoProbeAfterLogin('personal');
      sendToRenderer('codeagent-pool:changed', {});
      return codeagentPoolStatus();
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:note', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      require('../../core/codeagent-pool').setNote(getHubDataDir(), payload?.id, payload?.note);
      sendToRenderer('codeagent-pool:changed', {});
      return codeagentPoolStatus();
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 手动暂停 / 恢复使用给一个号（额度感知，2026-10-18）：暂停 = 标「避让中」（hours 小时后自动恢复，不填 = 直到手动恢复）；
  ipcMain.handle('codeagent-pool:pause', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const id = String(payload?.id || '');
      if (id !== 'personal' && !require('../../core/codeagent-pool').readRegistry(getHubDataDir()).accounts.some(a => a.id === id)) throw new Error('没有这个账号');
      const hours = payload?.hours == null || payload.hours === '' ? null : Number(payload.hours);
      if (hours != null && !(hours >= 0.25 && hours <= 72)) throw new Error('暂停时长只能是 0.25–72 小时');
      require('../../core/codeagent-quota').markAvoid(getHubDataDir(), id, { source: 'manual', reason: '在这台电脑上手动暂停', until: hours ? Date.now() + hours * 3600000 : null });
      sendToRenderer('bridge:changed', {});
      sendToRenderer('codeagent-pool:changed', {});
      return codeagentPoolStatus();
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:resume', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      require('../../core/codeagent-quota').clearAvoid(getHubDataDir(), String(payload?.id || ''), { by: 'local' });
      sendToRenderer('bridge:changed', {});
      sendToRenderer('codeagent-pool:changed', {});
      return codeagentPoolStatus();
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('codeagent-pool:remove', (_event, payload) => {
    try {
      const { getHubDataDir } = require('../../core/data-dir');
      const active = sessionManager.codeagentPoolActiveCounts()[payload?.id] || 0;
      if (active) throw new Error(`还有 ${active} 个会话在用这个号，先关掉或让它们休眠再移出`);
      require('../../core/codeagent-pool').removeAccount(getHubDataDir(), payload?.id);
      require('../../core/session-archive').invalidateCache();
      sendToRenderer('codeagent-pool:changed', {});
      return codeagentPoolStatus();
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // CodeAgent 换模型：在它自己的 /model 菜单里选（core/codeagent-model-picker.js）。交互模式不认 --model，
  // 以前「带 --model 重开」在公司真机上不生效（2026-10-14 同事反馈选了 MiniMax 仍是 GLM）。
  const codeagentPicker = require('../../core/codeagent-model-picker');
  const codeagentModels = require('../../core/codeagent-models');
  // 同一份名单。以前这里漏了 company-ai（AI 自己建的文字任务会话）：中途可以被切模型，启动选模型没成时也不走
  // 「能发就发」的兜底，第一条消息可能被挡住（2026-10-28 对照补上）。
  const AUTOMATIC_CODEAGENT_PURPOSES = require('../../core/auto-dispatch-rules').AUTO_PURPOSES;
  const isAutomaticCodeAgent = session => !!session && AUTOMATIC_CODEAGENT_PURPOSES.includes(session.purpose);
  const pickFallbackNotices = require('../../core/codeagent-pick-unrecognized').createFallbackNoticeWatch({
    getSession: sid => sessionManager.getSession(sid),
    dismiss: (sessionId, dismissKey) => sendToRenderer('session-notice', { sessionId, dismissKey }) });
  if (typeof sessionManager.on === 'function') sessionManager.on('session-updated', info => pickFallbackNotices.sessionUpdated(info?.id));
  async function runCodeAgentPick(sessionId, modelId, reason, selection = {}) {
    const session = sessionManager.getSession(sessionId);
    if (!session) return { ok: false, message: '会话已经关闭' };
    const selectedProvider = Object.hasOwn(selection, 'provider') ? selection.provider : session.codeagentModelProvider || '';
    const { getHubDataDir } = require('../../core/data-dir');
    const dataDir = getHubDataDir();
    const guard = require('../../core/codeagent-default-model-guard');
    // 当场在同一个会话里用 /model 切到清单里的模型再把这一轮重发一次。
    if (isAutomaticCodeAgent(session)
      && !(reason === 'switch' && (session.codeagentModelPick === true || selection.recovery === true || !!session.codeagentPickMiss))
      && reason !== 'launch' && reason !== 'relaunch' && reason !== 'model-config-fix') {
      codeagentModels.appendModelLog(dataDir, { event: 'pick', session: String(sessionId).slice(0, 8), reason, model: modelId, ok: false, error: 'automatic-session' });
      return { ok: false, inputReady: true, message: '自动会话用账号自己的默认模型，不切换模型' };
    }
    // 菜单回车会写这个会话的 CodeAgent 实际用的配置目录：启动时记下的那个，规范化后快照、改回、核对都用它。
    const configDir = codeagentPicker.normalizeConfigDir(guard.sessionConfigDir(session, { dataDir }));
    const account = guard.accountOf(session, dataDir).alias;
    let before = '';
    try { before = String(JSON.parse(require('fs').readFileSync(require('path').join(configDir, 'settings.json'), 'utf8')).model || ''); } catch { before = ''; }
    // 打开真实菜单选中 want，不按旧清单拒绝或改选。
    // 手动会话（启动、原地重拉、界面上切换）选中的模型留作这个号的默认模型，下次新建直接用（2026-10-28 用户）；
    // 自动会话的模型修正照旧只改本会话、事后改回（2026-10-19 账号即模型）；例外：原默认模型本身已经不在权威权限清单里
    // （例如已下线模型被外部回写进配置），修正时不把配置再改回失效模型（2026-12-02）。
    const beforeUnpermitted = reason === 'model-config-fix' && !!before && (() => {
      try {
        const permitted = guard.permittedModels(session, configDir, { dataDir });
        return permitted.authoritative && permitted.models.length > 0
          && !require('../../core/codeagent-workspace-settings').isPermittedModel(before, { models: permitted.models, authoritative: true, configDir });
      } catch { return false; }
    })();
    const keepDefault = (!isAutomaticCodeAgent(session) && ['launch', 'relaunch', 'switch'].includes(reason)) || beforeUnpermitted;
    // 菜单回车（CodeAgent 写）和改回原值（Hub 写）都是这次选择引起的：仅在确实会改回原值时登记恢复写入，
    // 避免 keepDefault=true 时误把随后外部写回的旧模型错认成 Hub 自己写的。
    if (!keepDefault) guard.noteHubWrite(configDir, before, `picker-restore:${reason}`, { logged: true, session: String(sessionId).slice(0, 8) });
    const driveMenu = async want => {
      guard.noteHubWrite(configDir, want, `codeagent-menu-enter:${reason}`, { logged: true, session: String(sessionId).slice(0, 8) });
      try {
        return await codeagentPicker.pickModel({ manager: sessionManager, sid: sessionId, kind: session.kind, modelId: want,
          provider: Object.hasOwn(selection, 'provider') ? selection.provider : session.codeagentModelProvider || '', providerLabel: Object.hasOwn(selection, 'providerLabel') ? selection.providerLabel : session.codeagentModelProviderLabel || '', menuLabel: Object.hasOwn(selection, 'menuLabel') ? selection.menuLabel : session.codeagentModelMenuLabel || '',
          configDir, dataDir,
          // 启动和原地重拉：等 CLI 画出普通输入框再敲 /model（太早敲回车会丢，见 pickModel 的 readyFirstMs）
          readyFirstMs: reason === 'launch' || reason === 'relaunch' ? 45000 : 0,
          keepDefault,
          onDefaultChange: change => guard.recordChange(dataDir, { account, session: String(sessionId).slice(0, 8), before: change.restoredTo || '', after: change.written || '',
            source: `codeagent-menu-enter:${reason}`, extra: { file: change.file, restoredTo: change.restoredTo || '(空)', restoreOk: change.ok, ...(change.error ? { restoreError: change.error } : {}) } }, { persist: false }),
          sendToPty: require('../../core/group-chat-watcher').sendToPty });
      } catch (error) { return { ok: false, technicalReason: error && error.message ? error.message : String(error), pickFailure: 'mismatch', message: `Hub 没能在 CodeAgent 模型菜单里自动选中 ${want}（菜单操作出错）；请点「打开后台」在菜单里手动选一次` }; }
    };
    let result = await driveMenu(modelId);
    if (result.loginRequired) return result;
    // 选菜单第一个（手动新建、没明确选模型，2026-10-25）：实际选中的是菜单第 1 行那个模型。
    const pickFirst = codeagentPicker.isFirstMenuModel(modelId);
    let picked = pickFirst ? (result.ok && result.picked) || '' : modelId;
    // 菜单里没有这个模型、按相近度改选了同家族的一个（core/model-name-match.js）：记成实际选中的那个，并在会话里说一行。
    if (result.ok && result.substituted && !pickFirst) {
      picked = result.substituted.id || result.substituted.to || modelId;
      sendToRenderer('session-notice', { sessionId, level: 'warning',
        message: require('../../core/model-name-match').substitutionNote(modelId, result.substituted.to) });
    }
    // 用户在后台终端里自己选了别的模型（Hub 的菜单被他接手）：这个会话就用他选的，不再改回，也不当成失败。
    if (result.ok && result.userPicked) {
      picked = result.userPicked;
      sendToRenderer('session-notice', { sessionId, level: 'info', message: `你在终端里选了 ${result.userPicked}，这个会话就用它。` });
    }
    const automatic = isAutomaticCodeAgent(session);
    // 自动选模型的熔断计数（core/codeagent-auto-pick.js）：自动会话启动时菜单没选成记一次失败；这个号上任何一次选成就清零。
    const breakerAccount = session.codeagentPoolAccount || 'personal';
    let breaker = null;
    // 菜单打开了、也读到了，只是 Hub 自己没在里面对上这一行（名字或分组对不上）：这是匹配问题，不是菜单操作失败，
    // 不计入熔断——否则一次误判连续三问就把这个号的自动会话卡 4 小时（2026-11-25 同事反馈：助理更新后用不了）。
    // A menu that opened and was read but where Hub could not match the row is a matching issue, not a menu failure: it does not count.
    // menuMiss 只在菜单里有同名（或截断名像它）、却因分组消歧没选时才有；菜单里确实没有这个模型名照常计入熔断（3 次后跳过开菜单，省时间）。
    const matchFailure = !result.ok && !!(result.menuMiss || result.requiresGroupSelection);
    if ((result.ok || automatic || pickFirst) && !matchFailure) {
      try { breaker = require('../../core/codeagent-auto-pick').record(dataDir, breakerAccount, !!result.ok, { error: result.message || '' }); } catch { /* 计数失败不影响这一轮 */ }
    }
    if (breaker && breaker.opened) {
      codeagentModels.appendModelLog(dataDir, { event: 'pick-breaker-open', session: String(sessionId).slice(0, 8), account: account.replace(/\s+/g, ''),
        failures: breaker.failures, until: new Date(breaker.until).toISOString(), note: '连续自动选模型没成功，4 小时内这个号的自动会话不开模型菜单、直接发问题，手动新建也不再选菜单第一个' });
    }
    // 自动会话没人守着：菜单没选上，但菜单已关、输入行可以用（认得出普通输入框，或旧版画面认不出、但已没有菜单和「/model」残留），
    // 就按 CLI 当前模型照常把问题发出去，失败只记在 pick 日志里，不卡住这一轮；回执里的模型按实际作答的模型（company.js 读原生记录）。
    // 选菜单第一个也是 Hub 自己替用户做的：没选上但输入框能用时同样照常发，第一条消息不被退回（会话里提示一句，见下面的 codeagent-model-pick 监听）。
    // 启动和原地重拉时选具体模型也一样（2026-11-08 公司实测：菜单把 deepseek-v4.1-flash-1017 显示成截断名、没选上，
    // 「问问 Agent」新建的会话首句被退回、会话页空着）：输入框能用就先用 CLI 当前模型把首句发出去，提示一句没切到哪个模型。
    const startupPick = reason === 'launch' || reason === 'relaunch';
    // 指定了供应商的自动会话（助理、分身）启动时选不上也照常用 CLI 当前模型发出去：没人守着，宁可按当前线路作答，也不让每一问都失败（鲁棒优先）。
    // 只限启动这一步（含选菜单第一个）：从错误卡片恢复、切换模型或线路（reason=switch）、按清单修复（model-config-fix）选不上时
    // 不能当成功，否则会话还是原模型却报切换成功、没确认的模型被记成用户的选择。
    // Fallback is limited to launch/relaunch and first-row picks; a failed switch, recovery or config fix is never reported as success.
    let fallback = (automatic && startupPick || !selectedProvider && !result.requiresGroupSelection) && !result.ok && (startupPick || pickFirst) && (result.inputReady || result.inputUsable);
    let fallbackNoticed = false;
    // 没认出的菜单可能还开着（画在输入框上方也看得到输入框）：手动会话不放行，免得正文和回车打进菜单。
    // 输入框也不能报「已恢复」，否则后面会当成菜单已关、劝用户再发一次。
    // 自动会话没人守着，画面认不出时照旧发；只有确实看到菜单选项还开着才拦。
    if (result.menuMayBeOpen && (!automatic || result.menuSeen)) { fallback = false; result = { ...result, inputReady: false, inputUsable: false }; }
    // Hub 没认出 CodeAgent 的画面（新版改了界面，#2913）：手动会话也不拦首条消息，用当前模型发出并说清选的和当前选中的。
    const unrecognized = require('../../core/codeagent-pick-unrecognized');
    if (!automatic && !pickFirst && unrecognized.mayUseCurrentModel({ result, startup: startupPick, fixedModel: session.fixedModel,
      confirmationRequired: session.modelConfirmationRequired, currentModel: before,
      policy: require('../../core/session-model-pin').unavailablePolicy(require('../../core/hub-config').getConfig().sessionModelUnavailablePolicy),
      known: guard.permittedModels(session, configDir, { dataDir }) })) {
      fallback = true;
      fallbackNoticed = true;
      // 固定模型仍是用户选的那个；记下这次已回退，发送前不再核对、不再开菜单（core/session-manager.js ensureSessionModelReady）。
      sessionManager.updateSessionMeta(sessionId, { codeagentModelPick: false, codeagentPickFallback: true });
      codeagentModels.appendModelLog(dataDir, { event: 'pick-unrecognized-sent', session: String(sessionId).slice(0, 8), want: modelId,
        actual: result.cliModel || '', accountDefault: before, cliVersion: require('../../core/codeagent-version-probe').installedCodeAgentVersion() });
      pickFallbackNotices.shown(sessionId);
      sendToRenderer('session-notice', { sessionId, level: 'warning', persistent: true, action: 'open-backstage', noticeKey: unrecognized.noticeKeyOf(sessionId),
        message: unrecognized.currentModelNotice({ want: selectedProvider ? `${modelId}（${selection.providerLabel || session.codeagentModelProviderLabel || selectedProvider}）` : modelId, skipped: !!result.skipped, screenModel: result.cliModel, defaultModel: before }) });
    } else if (fallback && session.fixedModel) {
      const pin = require('../../core/session-model-pin');
      const known = guard.permittedModels(session, configDir, { dataDir });
      const actual = session.codeagentActualModel || before;
      if (session.modelConfirmationRequired || codeagentModels.modelFamily(actual) !== codeagentModels.modelFamily(session.fixedModel)
          || (!codeagentModels.modelFamily(session.fixedModel) && String(actual).toLowerCase() !== String(session.fixedModel).toLowerCase())
          || pin.unavailablePolicy(require('../../core/hub-config').getConfig().sessionModelUnavailablePolicy) === 'stop-and-ask'
          || !codeagentModels.isSafeModelId(actual) || known.authoritative && !known.models.some(id => id.toLowerCase() === actual.toLowerCase())) {
        if (automatic) {
          // 无人值守的自动会话（助理、分身等）：不停下来等人确认，照常按 CLI 当前模型发；记下已回退，
          // 之后发消息前不再核固定模型、不再触发选模型（core/session-manager.js ensureSessionModelReady）。2026-11-25 审查 P0。
          // Automatic sessions keep the fallback instead of waiting for a human, and later sends skip the model re-check.
          sessionManager.updateSessionMeta(sessionId, { codeagentModelPick: false, codeagentPickFallback: true });
          codeagentModels.appendModelLog(dataDir, { event: 'pick-fallback-kept', session: String(sessionId).slice(0, 8), want: session.fixedModel, actual: actual || '(空)' });
        } else {
          fallback = false;
          sessionManager.updateSessionMeta(sessionId, { codeagentModelPick: true, codeagentPickFallback: false, modelConfirmationRequired: true, modelUnavailableReason: '启动模型菜单未能选择原模型' });
          result = { ...result, message: `原模型 ${session.fixedModel} 不可用，请手动选择可用模型后继续。` };
          sendToRenderer('session-notice', { sessionId, level: 'error', persistent: true, modelUnavailable: true,
            originalModel: session.fixedModel, suggestedModel: known.models.find(id => id.toLowerCase() === String(actual).toLowerCase()) || known.models[0] || '',
            availableModels: known.models, message: result.message });
        }
      } else {
        const change = { from: session.fixedModel, to: actual, reason: '启动时的模型菜单未能选中原模型，改用账号当前模型', at: Date.now() };
        const file = require('path').join(dataDir, 'codeagent-launch', `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
        if (require('fs').existsSync(file)) require('../../core/session-manager')._private.writeCodeAgentLaunchSettings(dataDir, sessionId, actual);
        sessionManager.updateSessionMeta(sessionId, { fixedModel: actual, modelPinSource: 'auto-switch', modelChange: change,
          currentModel: { id: actual, displayName: codeagentModels.modelLabel(actual) }, codeagentModelPick: false });
        codeagentModels.appendModelLog(dataDir, { event: 'model-auto-switch', session: sessionId, ...change });
        sendToRenderer('session-notice', { sessionId, level: 'warning', persistent: true, noticeType: 'model-downgrade', message: pin.modelChangeMessage(change) });
        fallbackNoticed = true;
      }
    }
    // 回退的一行提示统一由启动选模型的调用方发（见下面 codeagent-model-pick 的处理）；这里已就固定模型改动发过提示时带回 fallbackNoticed，调用方不再重复。
    if (!result.ok && automatic && !fallback) {
      // 输入框其实已恢复（例如切换或修正模型没切成）就别说「菜单没能关掉」，免得用户去后台找一个并不存在的菜单。
      result = { ...result, message: result.inputReady || result.inputUsable
        ? `自动选模型没成功${result.cliModel ? `（现在用的是 ${result.cliModel}）` : ''}，这一轮没有发出去（原因：${result.message || '未知'}）`
        : `自动选模型没成功，模型菜单也没能关掉，为了不把问题打进菜单，这一轮没有发出去（原因：${result.message || '未知'}）` };
    }
    if (result.defaults) {
      guard.recordChange(dataDir, { account, session: String(sessionId).slice(0, 8), before: result.defaults.before || '', after: result.defaults.after || '',
        source: `picker:${reason}`, extra: { verified: result.defaults.verified, changes: result.defaults.changes.length } }, { persist: account === '个人' && result.defaults.changes.length > 0 });
      // 看守结束仍没改回：单独记一行，直查和排查一眼能看到这个号的默认模型停在了菜单改后的值
      if (!result.defaults.verified) codeagentModels.appendModelLog(dataDir, { event: 'default-model-restore-failed', session: String(sessionId).slice(0, 8), account: account.replace(/\s+/g, ''),
        want: result.defaults.before || '(空)', now: result.defaults.after || '(空)', reason });
    }
    codeagentModels.appendModelLog(dataDir, { event: 'pick', session: String(sessionId).slice(0, 8), account: account.replace(/\s+/g, ''), reason, model: picked || modelId,
      ok: result.ok, mode: result.mode, confirmed: result.confirmed, restored: (result.restored || []).join('+'), menu: (result.menu || []).join('+'), error: result.ok ? '' : result.technicalReason || result.message, ...(selectedProvider ? { provider: selectedProvider } : {}), ...(matchFailure ? { breaker: 'not-counted' } : {}),
      fallback: fallback ? 'send-with-cli-model' : '', failures: breaker && !result.ok ? breaker.failures : '' });
    // 菜单上方的用量表（Credit 三档 + 每个模型的 Token 用量）：按会话用的号记快照，额度条和模型下拉显示（core/codeagent-usage-menu.js）。
    if (result.usage) recordCodeAgentUsage(session.codeagentPoolAccount || 'personal', result.usage, { label: session.codeagentPoolAccount ? (session.codeagentPoolLabel || '') : '个人账号', source: `picker:${reason}` });
    if (!result.ok && Array.isArray(result.screen)) {
      try {
        const file = require('path').join(getHubDataDir(), 'logs', 'codeagent-model-picker-last.txt');
        require('fs').mkdirSync(require('path').dirname(file), { recursive: true });
        require('fs').writeFileSync(file, `${new Date().toISOString()} ${reason} ${modelId}：${result.technicalReason || result.message}\n\n${result.screen.join('\n')}\n`, 'utf8');
      } catch { /* 只是排查用的附件 */ }
    }
    // 自动会话没人守着：菜单没选上但普通输入框已恢复时，照旧按 CLI 当前模型把活发出去（和改动前一样），失败只记在上面的 pick 日志里，不卡住这一轮。
    if (fallback) {
      return { ...result, ok: true, fallback: 'cli-default-model', ...(fallbackNoticed ? { fallbackNoticed: true } : {}) };
    }
    // 留作默认的这次选择同时记成这个号的「上次」（带时间），下次新建和 CodeAgent 配置文件比先后（core/codeagent-launch-model.js）。
    if (result.ok && result.keptDefault && picked && !pickFirst) {
      try { require('../../core/codeagent-launch-model').rememberModel(dataDir, session.codeagentPoolAccount || 'personal', picked); }
      catch (error) { console.warn('[codeagent] 记住这次选的模型失败：' + error.message); }
    }
    // 手动会话里用户选定、留作账号默认的模型（启动、原地重拉、界面切换、终端里自己选）：后台终端开着时把写回原值改成它，
    // 关后台时不被当成终端写的改回旧值（core/codeagent-terminal-model-restore.js adopt，12-23 总负责人抽查）。自动会话的修正不算用户设默认。
    if (result.ok && result.keptDefault && picked && !pickFirst && !isAutomaticCodeAgent(session)) {
      try { require('../../core/codeagent-terminal-model-restore').adopt({ dataDir, configDir, model: picked }); } catch { /* 只影响关后台时的写回 */ }
    }
    if (result.ok) {
      // 真选上了模型：熔断期留下的暂缓线路、启动回退标记都作废（core/codeagent-assistant-route.js matchesSession）。
      const updated = sessionManager.updateSessionMeta(sessionId, { ...(result.provider ? { codeagentModelProvider: result.provider } : {}), currentModel: { id: picked, displayName: codeagentModels.modelLabel(picked) }, codeagentRequestedModel: undefined, codeagentRouteDeferred: undefined, codeagentPickFallback: false, codeagentModelPick: false, codeagentPickMiss: null,
        // 用户明确选中过的模型：CLI 自己退出、Hub 原地重拉时据此再选一次（core/session-manager.js 的 relaunch）。
        codeagentUserModel: picked, fixedModel: picked, ...(reason === 'switch' ? { modelConfirmationRequired: false, modelUnavailableReason: '' } : {}), modelPinSource: reason === 'switch' || result.userPicked ? 'user' : session.modelPinSource || 'created',
        ...(reason === 'switch' ? { modelChange: null } : {}) });
      if (updated) sendToRenderer('session-updated', { session: updated });
      if (session.codeagentPickMiss) sendToRenderer('avatar:changed', {});
    }
    return { ...result, model: result.ok ? picked : result.model };
  }
  // 目标是清单里第一个不是刚报错那个的模型；清单以 Hub 探测到的为准（guard.permittedModels），不按配置里写的猜。
  async function fixCodeAgentModel(sessionId, { avoidModel = '' } = {}) {
    const session = sessionManager.getSession(sessionId);
    if (!session) return { ok: false, error: 'session-closed', message: '会话已经关闭' };
    const previousModel = session.fixedModel;
    if (codeagentPicker.isPicking(sessionId)) return { ok: false, error: 'busy', message: '正在切换模型，请稍候' };
    const { getHubDataDir } = require('../../core/data-dir');
    const dataDir = getHubDataDir();
    const guard = require('../../core/codeagent-default-model-guard');
    const configDir = codeagentPicker.normalizeConfigDir(guard.sessionConfigDir(session, { dataDir }));
    const permitted = guard.permittedModels(session, configDir, { dataDir });
    const list = permitted.authoritative ? permitted.models : [];
    const pin = require('../../core/session-model-pin');
    const family = codeagentModels.modelFamily(session.fixedModel || avoidModel);
    const target = list.find(m => String(m).toLowerCase() !== String(avoidModel).toLowerCase() && family && codeagentModels.modelFamily(m) === family) || '';
    if (session.fixedModel && (session.modelConfirmationRequired || !target || pin.unavailablePolicy(require('../../core/hub-config').getConfig().sessionModelUnavailablePolicy) === 'stop-and-ask')) {
      const error = pin.unavailableError(session.fixedModel, '模型请求已被拒绝', list.filter(m => String(m).toLowerCase() !== String(avoidModel).toLowerCase()), target);
      const paused = sessionManager.updateSessionMeta(sessionId, { codeagentModelPick: true, modelConfirmationRequired: true, modelUnavailableReason: error.reason || error.message });
      require('../../core/session-store').saveSessionFile(sessionId, paused || session);
      if (typeof requestModelConfirmation === 'function') {
        try {
          const selected = await confirmSessionModel(sessionId, error);
          return { ok: true, model: selected.model?.id || selected.model, mode: 'user-confirmed', confirmed: true };
        } catch (failure) { return { ok: false, stopped: true, notSent: true, error: failure.code, message: failure.message }; }
      }
      sendToRenderer('session-notice', { sessionId, level: 'error', persistent: true, modelUnavailable: true, originalModel: error.model, suggestedModel: error.suggestedModel, availableModels: error.availableModels, message: error.message });
      return { ok: false, error: error.code, message: error.message };
    }
    if (!target) {
      const message = list.length ? `这个号的权限清单里只有刚报错的 ${avoidModel || '（未知）'}，没有可换的模型` : '读不到这个号的权限清单';
      return { ok: false, error: 'no-model', message };
    }
    // 卡片（serve）会话不读启动设置文件：一律按 serve 自己切模型（审查 B4）。
    const activeSettings = session.codeagentRunMode !== 'serve' && sessionManager.sessions?.get(sessionId)?.codeagentSettingsActive;
    const modelNameMatch = require('../../core/model-name-match');
    const sameModelId = (a, b) => !!a && !!b && (String(a).trim().toLowerCase() === String(b).trim().toLowerCase() || modelNameMatch.sameModel(a, b));
    const readCurrentLaunchModel = () => {
      try {
        const file = require('path').join(dataDir, 'codeagent-launch', `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
        const raw = JSON.parse(require('fs').readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        return typeof raw?.model === 'string' ? raw.model.trim() : '';
      } catch { return ''; }
    };
    // 2026-12-02 修复 settings-only 空转：会话启动设置文件里写着的目标本来就和要切的模型相同，或与实际被拒模型不一致
    // （说明 CLI 实际绕过了 --settings 文件去调了别的失效模型），此时原样重写设置文件无效，必须清工作区残留并走 /model 菜单。
    const currentLaunchModel = activeSettings ? readCurrentLaunchModel() : '';
    const settingsBypassed = !!activeSettings && (!currentLaunchModel
      || sameModelId(currentLaunchModel, target)
      || (!!avoidModel && !sameModelId(currentLaunchModel, avoidModel)));
    if (settingsBypassed) {
      codeagentModels.appendModelLog(dataDir, { event: 'model-fix-settings-bypassed', session: String(sessionId).slice(0, 8),
        launchModel: currentLaunchModel || '(空)', avoid: avoidModel || '(空)', target });
      if (session.cwd) {
        try {
          require('../../core/codeagent-workspace-settings').sanitizeWorkspaceCac(session.cwd, {
            dataDir, configDir, allowed: list, authoritative: permitted.authoritative,
            targetModel: target, removeConflict: true, sessionId,
          });
        } catch { /* 清理失败照旧走菜单修复 */ }
      }
    }
    const settingsChange = activeSettings && !settingsBypassed ? updateCodeAgentModelSettings(sessionId, session, target) : null;
    if (activeSettings && !settingsBypassed && !settingsChange) return { ok: false, error: 'settings-update-failed', message: '无法更新这个会话正在使用的模型设置，本轮未重发' };
    // Lite（serve）会话没有终端菜单：按 serve 模型清单直接切，不走 /model 读屏。
    const serveFix = !settingsChange && session.codeagentRunMode === 'serve' && sessionManager.getNativeSession?.(sessionId)
      ? await switchCodeAgentServeModel(sessionId, session, target, '', { auto: true }) : null;
    const result = settingsChange ? { ok: true, model: target, mode: 'settings-only', confirmed: false }
      : serveFix ? { ...serveFix, model: serveFix.model?.id || target }
      : await codeagentPicker.schedulePick(sessionId, () => runCodeAgentPick(sessionId, target, 'model-config-fix'));
    // result.fallback：菜单没选上、只是没把问题挡住（自动会话「能发就发」的老兜底）。这一条路不能算切成了——
    // 会话还是原来的模型，重发只会再撞同一条报错。
    if (!result || !result.ok || result.fallback) {
      const why = (result && result.message) || '没能在 CodeAgent 里切到清单里的模型';
      return { ok: false, error: 'pick-failed', model: target,
        message: result && result.fallback ? `${why}；模型菜单没能用上，会话还是当前模型` : why };
    }
    if (settingsBypassed && !serveFix) {
      const synced = updateCodeAgentModelSettings(sessionId, session, result.model || target);
      if (!synced) releaseCodeAgentLaunchModel(sessionId, 'model-config-fix-bypassed');
    }
    if (session.fixedModel) {
      const reasonText = settingsBypassed ? '会话实际请求了不可用模型，已通过模型菜单切回可用模型' : '原模型请求被拒绝，已按可用模型清单修复';
      const change = { from: previousModel, to: result.model || target, reason: reasonText, at: Date.now() };
      sessionManager.updateSessionMeta(sessionId, { fixedModel: change.to, modelPinSource: 'auto-switch', modelChange: change, codeagentRouteDeferred: undefined,
        currentModel: { id: change.to, displayName: codeagentModels.modelLabel(change.to) }, codeagentModelPick: false, codeagentPickFallback: false, codeagentPickMiss: null });
      codeagentModels.appendModelLog(dataDir, { event: 'model-auto-switch', session: sessionId, ...change, ...(settingsBypassed && avoidModel ? { actualRejected: avoidModel } : {}) });
      sendToRenderer('session-notice', { sessionId, level: 'warning', persistent: true, noticeType: 'model-downgrade', message: pin.modelChangeMessage(change) });
    }
    return { ok: true, model: result.model || target, mode: result.mode, confirmed: !!result.confirmed };
  }
  // 首次会话（2026-11-07 用户：第一次会话要丝滑）：启动时清单未知，先经 serve 读一次清单（约 3 秒，和 CodeAgent 启动并行），
  // 读到后按启动时同一口径再判断；能定下来就不往终端里敲 /model。读不到或超时照旧开菜单。
  const CODEAGENT_FIRST_LAUNCH_READ_MS = 15000;
  // 首次准备进度（2026-11-07 用户：后台在点信任、选模型时前台像卡住）：每个会话记两步的状态，拼成一句话推给卡片底部的「启动中」指示条。
  const codeagentLaunchPhases = new Map();
  function sendLaunchPhase(sessionId, patch) {
    if (!sessionId) return;
    const state = { ...(codeagentLaunchPhases.get(sessionId) || {}), ...patch };
    codeagentLaunchPhases.set(sessionId, state);
    const parts = [];
    if (state.trust) parts.push(state.trust === 'done' ? '确认目录信任 ✓' : state.trust === 'stuck' ? '确认目录信任（需要你在「后台」点一下 Yes）' : '确认目录信任…');
    if (state.model) parts.push(state.model === 'done' ? '选好模型 ✓' : state.model === 'reading' ? '读取可用模型…' : `等 CodeAgent 就绪并切换模型${state.want ? `到 ${state.want}` : ''}…`);
    // 终端停在模型菜单、Hub 正替用户退出（Issue #176 补救，最长约 20 秒）。
    if (state.menu) parts.push(state.menu === 'done' ? '退出模型菜单 ✓' : '退出模型菜单…');
    const finished = (!state.trust || state.trust === 'done') && (!state.model || state.model === 'done') && (!state.menu || state.menu === 'done');
    if (finished) codeagentLaunchPhases.delete(sessionId);
    const hint = state.trust === 'stuck' ? '' : state.menu === 'closing' ? '最多约 20 秒' : state.model === 'reading' ? '首次约 5 秒' : state.model === 'picking' ? '通常 10–30 秒' : '';
    sendToRenderer('codeagent-launch-phase', { sessionId, clear: finished, label: parts.length ? `准备 CodeAgent：${parts.join(' → ')} → 发送你的消息` : '', hint, picking: state.model === 'picking' && !finished && !['detected', 'stuck'].includes(state.trust),
      canSendNow: !!state.canSendNow && codeagentPicker.hasPickWaiters(sessionId) });
  }
  codeagentPicker.setPickWaitingListener?.(sessionId => { if (codeagentLaunchPhases.has(sessionId)) sendLaunchPhase(sessionId, {}); });
  ipcMain.handle('codeagent-launch:send-now', (_event, payload) => ({ ok: codeagentPicker.requestSendNow(String(payload?.sessionId || '')) }));
  if (typeof sessionManager.on === 'function') sessionManager.on('codeagent-launch-phase', ({ sessionId, phase } = {}) => {
    if (phase === 'trust-detected') sendLaunchPhase(sessionId, { trust: 'detected' });
    else if (phase === 'trust-done') sendLaunchPhase(sessionId, { trust: 'done' });
    else if (phase === 'menu-recovering') sendLaunchPhase(sessionId, { menu: 'closing' });
    else if (phase === 'menu-recovered') sendLaunchPhase(sessionId, { menu: 'done' });
    else if (phase === 'trust-stuck') {
      sendLaunchPhase(sessionId, { trust: 'stuck' });
      sendToRenderer('session-notice', { sessionId, level: 'warning', persistent: true, action: 'open-backstage',
        message: 'CodeAgent 第一次进入这个工作目录，弹出了「是否信任此目录」的确认，Hub 没能自动点掉。请打开这个会话的「后台」终端，选 Yes, I trust this folder 后回车；你的消息会在确认后自动发出。' });
    }
  });
  async function recheckFirstLaunchModel(sessionId, { accountKey, configDir, first }) {
    const dataDir = require('../../core/data-dir').getHubDataDir();
    if (!accountKey || !configDir || !codeagentServeEnabled(dataDir)) return null;
    const pool = require('../../core/codeagent-pool');
    const config = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
    const account = accountKey === 'personal' ? null : codeagentPoolAccounts().find(row => row.id === accountKey);
    const started = Date.now();
    const read = readCodeAgentServeAccount(accountKey, { command: config.command, configDirEnv: config.configDirEnv, configDir, dataDir,
      cwd: pool.probeCwd(dataDir) }, account ? pool.label(account) : '个人账号', 'first-launch').catch(error => ({ ok: false, error: error.message }));
    let timer = null;
    const served = await Promise.race([read, new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, error: 'timeout' }), CODEAGENT_FIRST_LAUNCH_READ_MS); timer.unref?.(); })]);
    clearTimeout(timer);
    let choice = null;
    try { choice = require('../../core/codeagent-launch-model').recheckLaunchChoice({ dataDir, configDir, accountKey, first }); } catch { choice = null; }
    codeagentModels.appendModelLog(dataDir, { event: 'first-launch-recheck', session: String(sessionId).slice(0, 8), account: accountKey === 'personal' ? '个人' : '号池',
      ok: !!served?.ok, ms: Date.now() - started, ...(served?.ok ? {} : { error: served?.error || '未知' }), open: choice ? choice.open : true, reason: choice?.reason || '', model: choice?.model || '' });
    return choice;
  }
  if (typeof sessionManager.on === 'function') sessionManager.on('codeagent-model-pick', ({ sessionId, modelId, reason, listUnknown, accountKey, configDir } = {}) => {
    if (!sessionId || !modelId) return;
    // 同步登记：随后到达的第一条消息会等这一步做完（group-chat-watcher 的 sendToPty）。
    codeagentPicker.schedulePick(sessionId, async () => {
      const showPhase = reason === 'launch' || reason === 'relaunch';
      if (reason === 'launch' && listUnknown) {
        if (codeagentServeEnabled(require('../../core/data-dir').getHubDataDir())) sendLaunchPhase(sessionId, { model: 'reading' });
        let choice = null;
        try { choice = await recheckFirstLaunchModel(sessionId, { accountKey, configDir, first: modelId }); }
        catch (error) { console.warn('[codeagent] 首次会话读模型清单出错，照旧开菜单：' + error.message); }
        if (choice && !choice.open) {
          codeagentModels.appendModelLog(require('../../core/data-dir').getHubDataDir(), { event: 'pick-skipped', session: String(sessionId).slice(0, 8),
            model: choice.model, reason: choice.reason, note: '首次会话：后台读到模型清单后判断不用开模型菜单' });
          sendLaunchPhase(sessionId, { model: 'done' });
          return { ok: true, skipped: true, model: choice.model, inputReady: true };
        }
        if (choice && choice.open && choice.model) modelId = choice.model;
      }
      if (showPhase) {
        const picking = sessionManager.getSession(sessionId);
        sendLaunchPhase(sessionId, { model: 'picking', want: codeagentPicker.isFirstMenuModel(modelId) ? '' : modelId,
          canSendNow: !picking?.modelConfirmationRequired && require('../../core/session-model-pin').unavailablePolicy(require('../../core/hub-config').getConfig().sessionModelUnavailablePolicy) !== 'stop-and-ask' });
      }
      let result;
      try { result = await runCodeAgentPick(sessionId, modelId, reason); }
      finally { if (showPhase) sendLaunchPhase(sessionId, { model: 'done' }); }
      const session = sessionManager.getSession(sessionId);
      if (result.loginRequired) return result;
      // 分身是自动会话，没人盯着：启动时没选上所选模型，记在会话上，分身页「当前会话」卡就地说「选的 X 没选上，现在用的是 Y」
      // 并给「打开后台手动选」；选上了就清掉（R53 第 4 件）。
      // Avatar sessions are unattended: remember a launch pick miss so the avatar page can say so and offer the backstage.
      if (session && session.purpose === 'avatar-agent' && !codeagentPicker.isFirstMenuModel(modelId)) {
        let missed = !result.ok || !!result.fallback;
        let using = '';
        if (missed) {
          try {
            const dataDir = require('../../core/data-dir').getHubDataDir();
            using = require('../../core/codeagent-pool').readSettingsModel(require('../../core/codeagent-default-model-guard').sessionConfigDir(session, { dataDir })) || '';
          } catch { using = ''; }
          // 回退后 CodeAgent 当前模型本来就是它：实际按所选模型作答，不算没选上。点名了供应商时同名不算数（另一组的同名模型），照报没选上。
          if (result.ok && using && !session.codeagentModelProvider && using.toLowerCase() === String(modelId).toLowerCase()) missed = false;
        }
        const providerLabel = session.codeagentModelProvider ? session.codeagentModelProviderLabel || session.codeagentModelProvider : '';
        try {
          sessionManager.updateSessionMeta(sessionId, { codeagentPickMiss: missed ? { want: providerLabel ? `${modelId} · ${providerLabel}` : modelId, model: modelId,
            ...(session.codeagentModelProvider ? { provider: session.codeagentModelProvider } : {}), using,
            pickFailure: result.pickFailure || 'mismatch', message: String(result.message || '').slice(0, 300), at: Date.now() } : null });
        } catch (error) { console.warn('[codeagent] 记录分身选型结果失败：' + error.message); }
        // 选型在后台异步跑完（10–45 秒），打开着的分身页要跟着刷新。
        if (missed || session.codeagentPickMiss) sendToRenderer('avatar:changed', {});
      }
      if (result.fallback && codeagentPicker.isFirstMenuModel(modelId)) {
        sendToRenderer('session-notice', { sessionId, level: 'warning',
          message: `没能自动选中 CodeAgent 模型菜单里的第一个模型（${result.message || '原因未知'}），这个会话沿用 CodeAgent 当前的模型；需要换的话在终端里 /model 选一次。` });
      } else if (result.fallback) {
        // 自动会话没人看，回退只记日志（runCodeAgentPick 的 pick 日志 fallback=send-with-cli-model）；用户会话提示一句。
        // 同一次回退只发一条：菜单里没有可替代的同版本模型时用统一对照的说明（core/model-name-match.js fallbackNote）。
        // 指定了供应商的自动会话（助理、分身）没切到也说一行：用户在助理里选过线路，需要知道这次不是按它作答。
        if ((!session || !isAutomaticCodeAgent(session) || session.codeagentModelProvider) && !result.fallbackNoticed) {
          sendToRenderer('session-notice', { sessionId, level: 'warning',
            message: result.nameFallback ? `${result.nameFallback}，第一条消息已照常发出。`
              : `没切到 ${modelId}，先用 CodeAgent 当前模型继续，第一条消息已照常发出（原因：${result.technicalReason || result.message || '未知'}）；需要换的话在终端里 /model 选一次。` });
        }
      } else if (!result.ok) {
        // 真失败（菜单没关掉、输入框不能用）：第一条消息被退回，常驻提示讲清原因和下一步，不用一闪而过的提示。
        const why = result.technicalReason && result.technicalReason !== result.message ? `（${result.technicalReason}）` : '';
        // 菜单没对上或选了没确认：提示条带「打开后台」按钮，一步到终端里手动选（R53）。
        // 文案跟按钮一致（审查 P2）：输入框已恢复就说「再发一次即可」；菜单还在就给「打开后台」按钮并说明再发时 Hub 会先试着退菜单。
        const recovered = result.inputReady || result.inputUsable;
        sendToRenderer('session-notice', { sessionId, level: 'warning', persistent: true, requiresAction: true, ...(result.pickFailure && result.pickFailure !== 'absent' || !recovered ? { action: 'open-backstage' } : {}),
          message: recovered
            ? `${result.message || `没能选中 ${modelId}`}${why}。第一条消息还没发出；输入框已恢复，再发一次即可（沿用 CodeAgent 当前模型）。`
            : `${result.message || `没能选中 ${modelId}`}${why}。第一条消息还没发出；再发一次时 Hub 会先试着退出模型菜单；仍不行请点「打开后台」，在终端按 Esc 退出菜单或用 /model 手动选一次。` });
      }
      return result;
    });
  });
  function updateCodeAgentModelSettings(sessionId, session, modelId) {
    const models = require('../../core/codeagent-models');
    let launchChange = null;
    try {
      const dataDir = require('../../core/data-dir').getHubDataDir();
      const file = require('path').join(dataDir, 'codeagent-launch', `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      if (require('fs').existsSync(file)) {
        const poolId = (session.info && session.info.codeagentPoolAccount) || session.codeagentPoolAccount || '';
        const account = poolId ? require('../../core/codeagent-pool').listAccounts(dataDir).find(a => a.id === poolId) : null;
        const configDir = require('../../core/codeagent-default-model-guard').sessionConfigDir(session, { dataDir });
        const catalog = models.readModelCatalog(dataDir, { configDir, accountKey: poolId || 'personal' });
        const spelled = (catalog?.source === 'serve' && catalog.models.find(id => id.toLowerCase() === modelId.toLowerCase()))
          || require('../../core/session-manager')._private.codeagentLaunchModel(modelId, { dataDir, pool: account ? { account } : null });
        if (spelled) {
          require('../../core/session-manager')._private.writeCodeAgentLaunchSettings(dataDir, sessionId, spelled);
          launchChange = { file };
        }
      }
    } catch (error) { console.warn('[codeagent] 切换模型时改会话设置文件失败，只用菜单：' + error.message); }
    return launchChange;
  }
  // 菜单已经选中了新模型、但换不成 CodeAgent 自己的写法（自配供应商的模型、清单不是 serve 读的）时，
  // 把会话设置文件里的旧模型去掉（2026-11-20 反馈「切了 GLM5.3 还是 DS4.1」）：它优先级最高、每次请求都重读，
  // 留着旧模型会把菜单刚选的压回去。去掉后这个会话按菜单的选择走，和不用 --settings 启动的会话一样。
  function releaseCodeAgentLaunchModel(sessionId, why) {
    try {
      const fs = require('fs');
      const dataDir = require('../../core/data-dir').getHubDataDir();
      const file = require('path').join(dataDir, 'codeagent-launch', `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      if (!fs.existsSync(file)) return false;
      let current = null;
      try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { current = null; }
      if (current && typeof current === 'object' && !current.model) return false;
      fs.writeFileSync(file + '.tmp', '{}', 'utf8');
      fs.renameSync(file + '.tmp', file);
      codeagentModels.appendModelLog(dataDir, { event: 'launch-settings-released', session: String(sessionId).slice(0, 8), from: current?.model || '', reason: why });
      return true;
    } catch (error) { console.warn('[codeagent] 去掉会话设置文件里的旧模型失败：' + error.message); return false; }
  }

  // auto：模型被拒后的自动修复（不是用户选的）——不记成用户选择、不改账号「上次」、不记替代，只把实际模型和线路成对写回（#2998 审查 P1-1）。
  async function switchCodeAgentServeModel(sessionId, session, modelId, provider, { auto = false } = {}) {
    const models = require('../../core/codeagent-models');
    const dataDir = require('../../core/data-dir').getHubDataDir();
    const native = sessionManager.getNativeSession(sessionId);
    let result;
    try { result = await native.configure({ model: modelId, provider, auto }); }
    catch (error) {
      models.appendModelLog(dataDir, { event: 'serve-switch', session: String(sessionId).slice(0, 8), model: modelId, ok: false, code: error.code || '', error: error.message });
      return { ok: false, error: error.code || 'serve-switch-failed', message: error.message };
    }
    const chosen = result.modelId || modelId;
    // 会话因「原模型不可用」暂停时，这次切换就是给原模型选的替代：与 PTY 路径一样记下（core/codeagent-model-replacements.js）。
    const pausedFrom = session.modelConfirmationRequired && session.fixedModel ? session.fixedModel : '';
    models.appendModelLog(dataDir, { event: 'serve-switch', session: String(sessionId).slice(0, 8), model: modelId, ok: true, to: chosen, kind: result.matchKind || '' });
    if (result.matchKind === 'similar') {
      sendToRenderer('session-notice', { sessionId, level: 'warning', message: require('../../core/model-name-match').substitutionNote(modelId, result.displayName || chosen) });
    }
    const updated = sessionManager.updateSessionMeta(sessionId, auto
      ? { currentModel: { id: chosen, displayName: result.displayName || models.modelLabel(chosen) }, fixedModel: chosen,
        codeagentModelProvider: result.provider || '', codeagentModelProviderLabel: result.providerLabel || '', codeagentModelMenuLabel: '' }
      : { currentModel: { id: chosen, displayName: result.displayName || models.modelLabel(chosen) },
        fixedModel: chosen, codeagentUserModel: chosen, modelPinSource: 'user', modelChange: null, modelConfirmationRequired: false, modelUnavailableReason: '',
        codeagentModelProvider: result.provider || '', codeagentModelProviderLabel: result.providerLabel || '', codeagentModelMenuLabel: '', codeagentPickMiss: null });
    if (updated) sendToRenderer('session-updated', { session: updated });
    if (auto) {
      const saved = sessionManager.getSession(sessionId);
      if (saved) require('../../core/session-store').saveSessionFile(sessionId, saved);
      return { ok: true, model: { id: chosen, displayName: result.displayName || models.modelLabel(chosen) }, mode: 'session', confirmed: true };
    }
    if (session.codeagentPickMiss) sendToRenderer('avatar:changed', {});
    // 自动会话（分身启动没选上后到后台下拉补选等）的选择只管这个会话，不记成号的「上次」，免得下次手动新建按它改账号默认（R53b 窄复审 P2-3）。
    try { if (!isAutomaticCodeAgent(session)) require('../../core/codeagent-launch-model').rememberModel(dataDir, (session.info && session.info.codeagentPoolAccount) || session.codeagentPoolAccount || 'personal', chosen); }
    catch (error) { console.warn('[codeagent] 记住上次选的模型失败：' + error.message); }
    if (pausedFrom && pausedFrom !== chosen) {
      try { require('../../core/codeagent-model-replacements').recordReplacement(dataDir, pausedFrom, chosen); }
      catch (error) { console.warn('[codeagent] 记住替代模型失败：' + error.message); }
    }
    const saved = sessionManager.getSession(sessionId);
    if (saved) require('../../core/session-store').saveSessionFile(sessionId, saved);
    return { ok: true, model: { id: chosen, displayName: result.displayName || models.modelLabel(chosen) }, mode: 'session', confirmed: true };
  }

  const pendingModelSelections = new Map();
  async function switchCodeAgentModel(payload = {}, options = {}) {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const session = sessionId ? sessionManager.getSession(sessionId) : null;
    if (!session) {
      const saved = sessionId && require('../../core/session-store').loadSessionFile(sessionId, { strict: true });
      const model = typeof payload.modelId === 'string' ? payload.modelId.trim() : '';
      if (!saved || !/^codeagent(?:-resume)?$/.test(saved.kind) || typeof resumeSession !== 'function') {
        return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠，先打开它再切换' };
      }
      if (!require('../../core/codeagent-models').isSafeModelId(model)) return { ok: false, error: 'invalid-model', message: '请选择有效模型' };
      try {
        const route = require('../../core/codeagent-model-choice').routeFields(payload);
        const fresh = await resumeSession({ ...saved, hubId: sessionId, launchOverrides: { model, ...route } });
        if (!fresh || fresh.ok === false) return { ok: false, message: fresh?.message || '会话恢复失败' };
        const selected = fresh.fixedModel || model;
        return { ok: true, model: { id: selected, displayName: require('../../core/codeagent-models').modelLabel(selected) }, mode: 'resumed', confirmed: false };
      } catch (error) { return { ok: false, error: error.code, message: error.message }; }
    }
    if (!/^codeagent(?:-resume)?$/.test(String(session.kind || ''))) return { ok: false, error: 'not-codeagent', message: '只有 CodeAgent 会话走这条切换' };
    const models = require('../../core/codeagent-models');
    const requested = typeof payload.modelId === 'string' ? payload.modelId.trim() : '';
    // Lite（serve）会话的候选来自 serve 自己的清单，qwen、kimi 等也是 CodeAgent 线路上的真模型：不套「别的 CLI 模型」归一，
    // 只拦空值、控制字符和超长，名字交给 serve 清单去认（switchCodeAgentServeModel）。
    const serveRuntime = session.codeagentRunMode === 'serve' && !!sessionManager.getNativeSession?.(sessionId);
    // 终端会话：这个会话自己的模型下拉（codeagent:session-models 同一份清单）里列着的名字原样认。
    // 以前一律套「别的 CLI 模型」归一，下拉里列出的 qwen / kimi（serve 清单内置 w3 组就带）一点就报「模型名不能用」（2026-12-17）。
    const listedInMenu = !serveRuntime && !!requested && (() => {
      try {
        const list = codeagentModelList(session.codeagentPoolAccount ? { account: 'pool', poolAccount: session.codeagentPoolAccount } : { account: 'personal' }, { refresh: false });
        return (list.options || []).some(option => option && option.id === requested && !option.unavailable);
      } catch { return false; }
    })();
    const modelId = serveRuntime || listedInMenu ? requested : models.normalizeModel(requested);
    if (serveRuntime ? !requested || requested.length > 164 || /[\x00-\x1f\x7f]/.test(requested)
      : !requested || modelId.toLowerCase() !== requested.toLowerCase()) return { ok: false, error: 'invalid-model', message: `模型名不能用：${requested}` };
    const recovery = payload.recovery === true && sessionManager.isAgentTurnActive?.(sessionId) === false;
    if (payload.recovery === true && !recovery) return { ok: false, error: 'busy', message: '当前回答仍在运行，请结束后再切换' };
    if (session.status === 'running' && !recovery && !(session.modelConfirmationRequired && sessionManager.isAgentTurnActive?.(sessionId) === false) && !(options.pendingConfirmation && pendingModelSelections.has(sessionId)
        && !sessionManager.isAgentTurnActive?.(sessionId))) return { ok: false, error: 'busy', message: '当前回答仍在运行，请结束后再切换' };
    if (codeagentPicker.isPicking(sessionId)) return { ok: false, error: 'busy', message: '正在切换模型，请稍候' };
    // CodeAgent-Lite（共享 serve）会话没有可读的 TUI 菜单：以前也走 /model 读屏，「/model」被卡片当本地命令吃掉，
    // 菜单永远不出现，日志报 pick-menu-failed「布局无法自动识别」（2026-11-24 WeLink 2 人反馈）。改为直接按 serve 的模型清单切。
    if (serveRuntime) {
      return switchCodeAgentServeModel(sessionId, session, modelId, typeof payload.provider === 'string' ? payload.provider.trim() : '');
    }
    // 用 --settings 文件启动的会话（2026-10-30 5.3.12）：先把它自己的设置文件改成新模型，再照常在菜单里选。
    // 会话每次请求都重读配置；--settings 优先级最高，不改它的话菜单选的可能被它压回去。只在能换成 CodeAgent 自己的写法时改。
    // 会话因「原模型不可用」暂停时，这次切换就是用户给原模型选的替代：切成后记下，之后由默认模型推出的新会话直接用它。
    const pausedFrom = session.modelConfirmationRequired && session.fixedModel ? session.fixedModel : '';
    const provider = typeof payload.provider === 'string' ? payload.provider.trim() : '';
    const providerLabel = typeof payload.providerLabel === 'string' ? payload.providerLabel.trim() : '';
    const menuLabel = typeof payload.menuLabel === 'string' ? payload.menuLabel.trim() : '';
    if (provider && (provider.length > 150 || /[\x00-\x1f\x7f]/.test(provider))) return { ok: false, error: 'invalid-provider', message: '请选择有效模型分组' };
    const selection = { provider, providerLabel, menuLabel, recovery };
    // A model-only settings file cannot select a provider. Grouped choices must
    // be confirmed in the native menu, without a settings-only success fallback.
    const launchChange = provider ? null : updateCodeAgentModelSettings(sessionId, session, modelId);
    const settingsOnly = failure => {
      const message = failure?.message || 'CodeAgent 没能切换模型';
      models.appendModelLog(require('../../core/data-dir').getHubDataDir(), { event: 'switch-settings-only',
        session: sessionId.slice(0, 8), model: modelId, reason: message });
      const updated = sessionManager.updateSessionMeta(sessionId, { currentModel: { id: modelId, displayName: models.modelLabel(modelId) },
        codeagentRequestedModel: undefined, codeagentModelPick: false, codeagentUserModel: modelId, fixedModel: modelId, modelConfirmationRequired: false, modelUnavailableReason: '', modelPinSource: 'user', modelChange: null, codeagentPickMiss: null,
        // 只改了设置文件、菜单没确认：模型标签标「待核对」，状态行写「已改设置，下一条回答时核对实际模型」，原因放悬停说明；下一条回答核对后自动复原。
        modelSwitchUnverified: { model: modelId, reason: message, at: Date.now() }, codeagentPickFallback: false, modelSwitchMismatch: null });
      if (session.codeagentPickMiss) sendToRenderer('avatar:changed', {});
      if (updated) sendToRenderer('session-updated', { session: updated });
      return { ...failure, ok: true, mode: 'settings-only', confirmed: false, message };
    };
    let result;
    try {
      result = await codeagentPicker.schedulePick(sessionId, async () => {
        const picked = await runCodeAgentPick(sessionId, modelId, 'switch', selection);
        // 菜单里没有可替代的同版本模型时不把这个名字写进设置文件冒充成功：照实回报，会话沿用当前模型。
        return launchChange && !picked?.ok && !picked?.nameFallback && !picked?.menuMayBeOpen ? settingsOnly(picked) : picked;
      });
    } catch (error) {
      if (!launchChange) throw error;
      result = settingsOnly({ message: error.message });
      codeagentPicker.resetFailure(sessionId);
    }
    // result.fallback：菜单没选上、只是按当前模型照常可用——不算切成了（同 fixCodeAgentModel）。
    if (!result || !result.ok || result.fallback) {
      return { ok: false, error: 'pick-failed', message: (result && result.message) || 'CodeAgent 没能切换模型', ...(result?.pickFailure ? { pickFailure: result.pickFailure } : {}) };
    }
    // 菜单里没有所选模型、按统一对照改选了同版本的一个（core/model-name-match.js）：之后都按实际选中的记。
    const chosen = result.substituted && typeof result.model === 'string' && result.model ? result.model : modelId;
    // After the native menu confirmed the provider, update only this session's
    // model overlay so its former model cannot override the next request.
    const overlayUpdated = provider || chosen !== modelId ? updateCodeAgentModelSettings(sessionId, session, chosen) : launchChange;
    // 菜单选中了、设置文件却没能改成新模型：去掉文件里的旧模型，免得下一问又按它发。
    if (!overlayUpdated && result.mode !== 'settings-only') releaseCodeAgentLaunchModel(sessionId, `菜单已选 ${chosen}，换不成 CodeAgent 自己的写法`);
    // 记住这个号上次手动切到的模型，下次新建会话默认用它（core/codeagent-launch-model.js）。
    try { if (result.mode !== 'settings-only' && !isAutomaticCodeAgent(session)) require('../../core/codeagent-launch-model').rememberModel(require('../../core/data-dir').getHubDataDir(), (session.info && session.info.codeagentPoolAccount) || session.codeagentPoolAccount || 'personal', chosen); }
    catch (error) { console.warn('[codeagent] 记住上次选的模型失败：' + error.message); }
    models.expectModelSwitch(sessionId, chosen, { settingsOnly: result.mode === 'settings-only', verbatim: listedInMenu });
    if (pausedFrom) {
      try { require('../../core/codeagent-model-replacements').recordReplacement(require('../../core/data-dir').getHubDataDir(), pausedFrom, chosen); }
      catch (error) { console.warn('[codeagent] 记住替代模型失败：' + error.message); }
    }
    sessionManager.updateSessionMeta(sessionId, { codeagentModelProvider: provider, codeagentModelProviderLabel: providerLabel, codeagentModelMenuLabel: menuLabel,
      ...(result.mode === 'settings-only' ? {} : { modelSwitchUnverified: null, modelSwitchMismatch: null }) });
    const selectedSession = sessionManager.getSession(sessionId);
    if (!selectedSession) return { ok: false, error: 'session-closed', message: '会话已关闭，本次选择未保存' };
    require('../../core/session-store').saveSessionFile(sessionId, selectedSession);
    // 回执：菜单关掉了；看到「Set model to …」时 confirmed=true。下一条回答再核对实际模型。
    return { ok: true, model: { id: chosen, displayName: provider ? `${models.modelLabel(chosen)} · ${providerLabel || provider}` : models.modelLabel(chosen), ...(provider ? { provider, providerLabel } : {}) }, mode: result.mode, confirmed: !!result.confirmed,
      ...(result.mode === 'settings-only' ? { message: result.message } : {}) };
  }
  ipcMain.handle('codeagent:switch-model', (_event, payload) => switchCodeAgentModel(payload));

  function confirmSessionModel(sessionId, error, options = {}) {
    const stopped = message => Object.assign(new Error(message || '已取消模型确认，本条消息未发送，保持暂停。'), {
      code: 'SESSION_MODEL_CONFIRMATION_CANCELLED', stopped: true, notSent: true,
    });
    const pins = require('../../core/session-model-pin');
    const execution = pins.captureSessionExecution(sessionManager, sessionId);
    const valid = () => !options.signal?.aborted && (!options.shouldSubmit || options.shouldSubmit())
      && pins.sameSessionExecution(execution, sessionManager, sessionId);
    const session = sessionManager.getSession(sessionId);
    if (!session || !valid()) return Promise.reject(stopped('会话或任务已变化，本条消息未发送。'));
    let group = pendingModelSelections.get(sessionId);
    if (group && !pins.sameSessionExecution(group.execution, sessionManager, sessionId)) {
      pendingModelSelections.delete(sessionId); group.controller.abort(); group = null;
    }
    const key = options.clientSubmissionId || Symbol('model-submission');
    if (group?.subscribers.has(key)) return group.subscribers.get(key).promise;
    const choices = [...new Set([...(error.availableModels || []), error.suggestedModel])].filter(codeagentModels.isSafeModelId);
    if (!group && !choices.length && !options.modelListRetried && error.canChooseAlternative !== false) {
      // 每次被拦的提交只重拉一次；并发提交复用账号探测，不更改模型固定规则。
      return probeCodeAgentAccount(session.codeagentPoolAccount || 'personal').catch(() => []).then(models => {
        if (!valid()) throw stopped('会话或任务已变化，本条消息未发送。');
        const available = (error.modelRevoked || error.reason === '模型请求已被拒绝') ? models.filter(id => id.toLowerCase() !== String(error.model).toLowerCase()) : models;
        return confirmSessionModel(sessionId, { ...error, message: error.message, availableModels: available, suggestedModel: available[0] || '' },
          { ...options, modelListRetried: true });
      });
    }
    if (!group && (error.canChooseAlternative === false || !choices.length || typeof requestModelConfirmation !== 'function')) {
      sendToRenderer('session-notice', { sessionId, persistent: true, level: 'error', message: `${error.message} 本条消息未发送。${!choices.length
        ? `${options.modelListRetried ? '已重新读取模型清单，仍无可用模型。' : '暂无可用模型。'}请到「Token」页确认登录，再在会话下方点击模型重新获取清单；恢复后重新发送。`
        : '请先修复模型或 CLI 配置后重新发送。'}` });
      return Promise.reject(stopped(error.message));
    }
    if (!group) {
      group = { subscribers: new Map(), submissionIds: [], workflowMessageIds: [], execution, controller: new AbortController() };
      pendingModelSelections.set(sessionId, group);
      const meeting = session.meetingId && meetingManager?.getMeeting?.(session.meetingId);
      const contextLabel = meeting ? `群聊 ${meeting.title || session.meetingId} / ${session.title || '成员'}` : `会话 ${session.title || 'CodeAgent'}`;
      group.task = Promise.resolve().then(async () => {
        const selected = await requestModelConfirmation({ sessionId, creation: false,
          originalModel: error.model || session.fixedModel, reason: error.reason || '', suggestedModel: error.suggestedModel, availableModels: choices, clientSubmissionIds: group.submissionIds, workflowMessageIds: group.workflowMessageIds,
          contextLabel, message: `${contextLabel}：${error.message} 确认后继续仍有效的原消息，取消则保持停止。` }, { signal: group.controller.signal, onWaitRegistered: refresh => { group.refreshWait = refresh; } });
        if (!selected) throw stopped();
        const anyValid = () => [...group.subscribers.values()].some(item => item.valid());
        if (!anyValid()) throw stopped('会话或任务已变化，本条消息未发送。');
        if (!choices.includes(selected)) throw stopped('所选型号不在本次可用清单中，本条消息未发送。');
        if (sessionManager.isAgentTurnActive?.(sessionId)) throw stopped('当前回答仍在运行，本条消息未发送。');
        const result = await switchCodeAgentModel({ sessionId, modelId: selected }, { pendingConfirmation: true });
        if (!result?.ok) throw stopped(result?.message || '模型未确认切换，本条消息未发送。');
        return result;
      });
      const settle = (failure, result) => {
        if (pendingModelSelections.get(sessionId) === group) pendingModelSelections.delete(sessionId);
        for (const item of [...group.subscribers.values()]) {
          item.finish(failure || !item.valid() ? failure || stopped('会话或任务已变化，本条消息未发送。') : null, result);
        }
        // 模型确认后切换失败：本条消息没发出，是这一轮的最终结果，显式 blocking。
        if (failure) sendToRenderer('session-notice', { sessionId, persistent: true, level: 'warning', noticeKind: 'blocking', message: failure.message, requiresAction: true });
      };
      group.task.then(result => settle(null, result), failure => settle(Object.assign(failure, { stopped: true, notSent: true })));
    }
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const item = { promise, valid, finish(failure, result) {
      if (!group.subscribers.delete(key)) return;
      if (typeof key === 'string') { const index = group.submissionIds.indexOf(key); if (index >= 0) group.submissionIds.splice(index, 1); }
      if (options.workflowMessageId) { const index = group.workflowMessageIds.indexOf(options.workflowMessageId); if (index >= 0) group.workflowMessageIds.splice(index, 1); }
      group.refreshWait?.();
      options.signal?.removeEventListener('abort', abort);
      if (failure) reject(failure); else resolve(result);
    } };
    const abort = () => {
      item.finish(stopped());
      if (!group.subscribers.size) {
        if (pendingModelSelections.get(sessionId) === group) pendingModelSelections.delete(sessionId);
        group.controller.abort();
      }
    };
    group.subscribers.set(key, item);
    if (typeof key === 'string') group.submissionIds.push(key);
    if (options.workflowMessageId) group.workflowMessageIds.push(options.workflowMessageId);
    group.refreshWait?.();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    return promise;
  }
  ipcMain.handle('codeagent:available', () => {
    try { return { installed: require('../../core/codeagent-config').isCodeAgentInstalled() }; }
    catch (error) { return { installed: false, error: error.message }; }
  });
  // CodeAgent 版本过旧提醒（core/codeagent-version-check.js）：查版本。
  ipcMain.handle('codeagent:version-check', () => {
    const config = require('../../core/codeagent-config');
    let command = null;
    try { ({ command } = config.resolveCodeAgentConfig()); } catch { /* 命令不合法时按没装处理 */ }
    const installed = !!command && config.isCodeAgentInstalled();
    // 版本先用定位中心已经试跑出来的结论（启动时它已经跑过 --version），没有才自己读；--help 能力探测改为建会话前按需做
    // （prepareForKind），不在启动 12 秒时额外拉起 CodeAgent（全新用户验收第 7 项：启动时短暂多出 2 个 codeagentcli，460–930 MB）。
    const known = () => {
      try {
        const r = require('../../core/harness-locator').peek('codeagent');
        return r && r.verdict === 'ok' && r.chosen && r.chosen.version ? String(r.chosen.version) : '';
      } catch { return ''; }
    };
    return Promise.resolve(require('../../core/codeagent-version-check').check({
      installed,
      probe: async () => known() || require('../../core/codeagent-version-probe').codeagentVersion(command),
    }));
  });
  // 「一键升级」2026-11-16 起改由 main/ipc/codeagent-install-handlers.js 后台隐藏运行（codeagent-install:start），不再开可见 PowerShell 窗口。

  ipcMain.handle('debug:get-session-buffer', (_e, sessionId) => {
    return sessionManager.getSessionBuffer(sessionId);
  });

  // 测试用（2026-12-13 工具按需网关安装包实测，tests/20261213-hubh-package-lazymcp-claude.js）：这个会话实际挂在哪个 CodeAgent 后台上。
  // 只回：是不是共享后台、后台是否启用了工具按需网关且准备成功、后台进程号。
  ipcMain.handle('debug:get-session-backend', (_e, sessionId) => require('../../core/codeagent-lazy-mcp').sessionBackendInfo(sessionManager.sessions?.get?.(sessionId)));

  ipcMain.handle('get-session-buffer-snapshot', (_e, sessionId) => {
    if (typeof sessionManager.getSessionBufferSnapshot === 'function') {
      return sessionManager.getSessionBufferSnapshot(sessionId);
    }
    return { text: sessionManager.getSessionBuffer(sessionId) || '', seq: 0 };
  });

  ipcMain.handle('debug:get-last-session-write', () => {
    return typeof sessionManager.getLastWrite === 'function' ? sessionManager.getLastWrite() : null;
  });

  ipcMain.handle('debug:get-terminal-output-batch-stats', () => getTerminalOutputBatchStats());

  ipcMain.handle('restart-session', (_e, sessionId) => restartSession(sessionId));

  // 输入框「权限」选择框：会话进行中换权限档（core/session-permission-switch.js 定路径与守卫）。
  // 受守卫约束的会话（组队成员、群聊、来访、PPT、专用会话）在这里再拦一次，界面绕不过去。
  // 结果只在后端确认后才报成功：Claude 结构化以引擎回执为准；CodeAgent 卡片改连接上的档；终端会话按新档冷重启并核对恢复结果。
  const permissionSwitching = new Set();
  ipcMain.handle('session:set-permission-mode', async (_event, rawRequest) => {
    const request = rawRequest && typeof rawRequest === 'object' ? rawRequest : {};
    const sessionId = String(request.sessionId || '');
    const session = sessionManager.getSession(sessionId);
    if (!session) return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠，唤醒后再切' };
    if (permissionSwitching.has(sessionId)) return { ok: false, error: 'busy', message: '上一次切换还没结束，请稍候' };
    let plan = require('../../core/session-permission-switch').checkRequest(session, request.mode, {
      isMember: s => require('../../core/workspace-guard').isMember(s, sessionId),
      nativeClaude: session.runtimeBackend === 'claude-stream-json' ? !!sessionManager.getNativeClaude?.(sessionId) : undefined,
      serve: session.codeagentRunMode === 'serve' || session.acpProfileId === 'codeagent-serve' ? !!sessionManager.getNativeSession?.(sessionId)?.setPermissionMode : undefined,
      acpCard: session.runtimeBackend === 'acp' && !session.cliRuntime && require('../../core/acp-cli-families').isAcpCliKind(session.kind)
        ? typeof sessionManager.getNativeSession?.(sessionId)?.options?.permissionModes === 'object' : undefined,
    });
    if (!plan.ok || plan.unchanged) return plan;
    // 终端会话的「正在回答」：主进程里会话信息的 status 不跟回合走（绿区 r3 与隔离实测：回答中仍是空闲，会被按新档重启打断这一轮），
    // 以 hook 记下的当前回合（agentTurnActive）和当前生效的运行态为准（core/session-permission-switch.js turnBusy）。
    const turnActive = require('../../core/session-permission-switch').turnBusy(session, { turnActive: sessionManager.isAgentTurnActive?.(sessionId) === true });
    if (plan.route !== 'live-serve' && (turnActive || require('../../core/session-runtime-truth').sessionRuntimeIsActive(session) || session.status === 'running')) {
      return { ok: false, error: 'busy', message: 'AI 正在回答，等这一轮结束再切权限' };
    }
    permissionSwitching.add(sessionId);
    const saved = mode => {
      const updated = sessionManager.updateSessionMeta(sessionId, { permissionMode: mode });
      if (updated) sendToRenderer('session-updated', { session: updated });
      return updated;
    };
    try {
      if (plan.route === 'live-claude') {
        let result = null;
        try { result = await sessionManager.getNativeClaude(sessionId).setPermissionMode(plan.mode); }
        catch (error) {
          // 引擎说这个进程启动时没带放开参数、不能当场切到完全放行（运行态记错时）：改走下面按新档冷重启。
          if (plan.mode !== 'bypassPermissions' || !require('../../core/session-permission-switch').engineRefusedBypass(error)) throw error;
          plan = { ...plan, route: 'restart' };
        }
        if (plan.route === 'live-claude') {
          const applied = result?.permissionMode || plan.mode;
          // 记进会话信息：休眠恢复、重启后按切换后的档启动，不退回启动时的档。
          saved(applied);
          if (applied !== plan.mode) return { ok: false, error: 'engine-mismatch', message: `引擎回报的权限档是「${applied}」，没切到所选的档`, mode: applied };
          return { ok: true, mode: applied, route: plan.route, appliesOn: 'now' };
        }
      }
      // ACP 卡片一族：CLI 确认会话模式后才算切成，当场生效。
      if (plan.route === 'live-acp') {
        const result = await sessionManager.getNativeSession(sessionId).setPermissionMode(plan.mode);
        saved(result.permissionMode);
        return { ok: true, mode: result.permissionMode, route: plan.route, appliesOn: 'now' };
      }
      if (plan.route === 'live-serve') {
        // closeTerminal：用户点了「关掉后台终端并切换」（Issue #1005），只关这个会话自己的后台终端。
        const result = await sessionManager.getNativeSession(sessionId).setPermissionMode(plan.mode, { closeTerminal: request.closeTerminal === true });
        saved(result.permissionMode);
        return { ok: true, mode: result.permissionMode, route: plan.route, appliesOn: 'next-turn', ...(result.terminalClosed ? { terminalClosed: true } : {}),
          ...(result.autoAllowed ? { autoAllowed: result.autoAllowed } : {}), ...(result.autoAllowFailed ? { autoAllowFailed: result.autoAllowFailed } : {}) };
      }
      // 终端会话：按新档冷重启，恢复后核对新进程真的带着新档。
      const previousMode = require('../../core/session-permission-switch').currentMode(session);
      const fresh = await restartSession(sessionId, { permissionMode: plan.mode }, { reason: 'permission-switch' });
      if (!fresh || fresh.ok === false) return { ok: false, error: fresh?.error || 'restart-failed', message: fresh?.message || '会话重启失败，权限档没有改' };
      const current = sessionManager.getSession(sessionId);
      // 旧版 CLI 不认 --permission-mode：参数被去掉，新进程按 CLI 自己的配置跑。报失败，记录退回原档，选择框不显示新档。
      if (current?.permissionModeDropped) {
        const previous = require('../../core/session-permission-switch').currentMode(session);
        saved(previous);
        return { ok: false, error: 'flag-dropped', mode: previous,
          message: '会话已重启，但本机这个 AI 工具的版本不认权限参数，所选的档没生效（按工具自己的配置在跑）；请先升级这个工具再切' };
      }
      if (current?.permissionMode !== plan.mode) {
        return { ok: false, error: 'restart-mismatch', message: '会话已重启，但新进程没带上所选的权限档，请再试一次或新建会话', mode: current?.permissionMode };
      }
      // 新进程画出界面不等于能接收输入（续接加载、启动提示框都可能挡着）：等到与首句发送同一套就绪判定成立才报成功，
      // 期间输入框的权限芯片一直显示「切换中…」，用户不会在 CLI 没准备好时把第一句话发进去被吞掉（绿区 r3 实测）。
      // 就绪等待有三个出口：就绪；新进程退出了（例如在终端提示上选了退出）——当场报，不空等；总时长兜底（部分后端的启动等待自身不限时）。
      // Claude 卡片（结构化）：没有可交互的终端，「后台」只是只读日志。没切成时说清真实原因、记录和下次启动都退回原档，
      // 选择框给「重试」「保持原档」（审查 C3 P1-1）；连上后以引擎回报的档为准，不符就报没切成（审查 C3 P1-2）。
      const card = current?.runtimeBackend === 'claude-stream-json';
      const labelOf = mode => require('../../core/permission-modes').MODES[mode]?.label || mode;
      // 回滚必须让活引擎的实际档 = 告诉用户的档：下次启动参数一律改成 actual；
      // abort 时把在途握手或档位不符的进程当场结束，下一句话按 actual 重连（审查 C3 r2 P1-1）。
      const cardFail = (error, why, actual = previousMode, { abort = true } = {}) => {
        saved(actual);
        sessionManager.getNativeClaude?.(sessionId)?.keepLaunchPermissionMode?.(actual, { abort });
        return { ok: false, error, mode: actual, route: plan.route, retry: { mode: plan.mode, previous: actual },
          message: `没切到「${labelOf(plan.mode)}」：会话已重启，但${why}。会话保持「${labelOf(actual)}」，聊天记录还在；可以点「重试」再切一次` };
      };
      let stopWatch = false;
      const exited = new Promise(resolve => {
        const tick = () => {
          if (stopWatch) return;
          const live = sessionManager.getSession(sessionId);
          if (!live || live.status === 'dormant') { resolve('exited'); return; }
          const timer = setTimeout(tick, 500); timer.unref?.();
        };
        const first = setTimeout(tick, 500); first.unref?.();
      });
      let capTimer = null;
      const cap = new Promise(resolve => { capTimer = setTimeout(() => resolve('timeout'), permissionRestartReadyMs + 1000); capTimer.unref?.(); });
      let outcome = 'timeout';
      try {
        const value = await Promise.race([Promise.resolve(permissionRestartReady(sessionId, current.kind, permissionRestartReadyMs))
          .catch(error => ({ failed: error?.message || String(error) })), exited, cap]);
        outcome = value === true ? 'ready' : value === 'exited' ? 'exited' : value?.failed ? value : 'timeout';
      } finally { stopWatch = true; clearTimeout(capTimer); }
      if (card && outcome !== 'ready') {
        const reason = outcome?.failed || sessionManager.getSession(sessionId)?.nativeRuntime?.reason || '';
        if (outcome?.failed) return cardFail('engine-start-failed', `Claude 引擎没起来（${reason}）`);
        if (outcome === 'exited') return cardFail('exited', 'Claude 引擎又退出了');
        return cardFail('not-ready', `Claude 引擎 ${Math.round(permissionRestartReadyMs / 1000)} 秒内没连上${reason ? `（${reason}）` : ''}`);
      }
      if (card) {
        const engine = sessionManager.getSession(sessionId)?.nativeRuntime || {};
        const actual = engine.permissionMode || '';
        if ((actual && actual !== plan.mode) || (plan.mode === 'bypassPermissions' && engine.bypassAvailable !== true)) {
          // 引擎确实跑在一个非放开的档上：如实保持那个档，进程不用动；
          // 报的是完全放行却没有放开标志、或没报档：按原档结束这个进程，不留半放开。
          const keepLive = !!actual && actual !== plan.mode && actual !== 'bypassPermissions';
          const kept = keepLive ? actual : previousMode;
          return cardFail('engine-mismatch', `Claude 引擎回报的权限是「${labelOf(actual || '未知')}」，没按所选的档启动`, kept, { abort: !keepLive });
        }
      }
      // DSH 卡片（Issue #1094 复审 r2 P1-2）：新档宿主起不来、超时，或 Hub 的权限同步插件拒绝按旧档恢复（fail-closed）时，
      // 把会话按原档重启接回（宿主按档分池，只改记录不够：活着的会话对象还绑着新档宿主），记录退回原档，
      // 给 C3 的「重试 / 保持原档」，文案按卡片说（不让人去「后台」看终端）。
      const dshCardSession = current?.runtimeBackend === 'acp' && /^deepseek-acp(?:-resume)?$/.test(String(current.kind || ''));
      if (dshCardSession && outcome !== 'ready') {
        const live = sessionManager.getSession(sessionId);
        const reason = outcome?.failed || live?.nativeRuntime?.reason || live?.nativeActionError || '';
        const why = outcome?.failed || outcome === 'timeout'
          ? `DSH 没能按「${labelOf(plan.mode)}」接回这个会话${reason ? `（${String(reason).slice(0, 160)}）` : ''}`
          : 'DSH 进程又退出了';
        let back = null;
        try { back = await restartSession(sessionId, { permissionMode: previousMode }, { reason: 'permission-switch' }); }
        catch (error) { back = { ok: false, message: error?.message || String(error) }; }
        const backOk = !!back && back.ok !== false && sessionManager.getSession(sessionId)?.permissionMode === previousMode;
        if (sessionManager.getSession(sessionId)) saved(previousMode);
        return { ok: false, error: outcome?.failed ? 'engine-start-failed' : outcome === 'exited' ? 'exited' : 'not-ready', mode: previousMode, route: plan.route,
          retry: { mode: plan.mode, previous: previousMode },
          message: `没切到「${labelOf(plan.mode)}」：${why}。` + (backOk
            ? `会话已按「${labelOf(previousMode)}」重新接回，聊天记录还在；可以点「重试」再切一次`
            : `按「${labelOf(previousMode)}」接回也没成功${back?.message ? `（${String(back.message).slice(0, 120)}）` : ''}：点会话里的「唤醒」重新打开，仍是「${labelOf(previousMode)}」`) };
      }
      if (outcome?.failed) outcome = 'timeout';
      if (outcome === 'exited') {
        return { ok: false, error: 'exited', mode: plan.mode, route: plan.route,
          message: '会话按新档重启后，AI 进程又退出了（可能在终端里的提示上选了退出）：点会话里的「唤醒」重新打开；要换档请唤醒后再切' };
      }
      const ready = outcome === 'ready';
      if (!ready) {
        return { ok: false, error: 'not-ready', mode: plan.mode, route: plan.route,
          message: `会话已按「${require('../../core/permission-modes').MODES[plan.mode]?.label || plan.mode}」重启，但 AI ${Math.round(permissionRestartReadyMs / 1000)} 秒内还没准备好接收输入（可能卡在终端里的提示上）：请点「后台」看一眼终端，处理好再发消息` };
      }
      sessionManager.setGroupChatReady?.(sessionId, true);
      return { ok: true, mode: plan.mode, route: plan.route, appliesOn: 'now' };
    } catch (error) {
      return { ok: false, error: error?.code === 'terminal-open' ? 'terminal-open' : 'switch-failed', message: error?.message || String(error) };
    } finally { permissionSwitching.delete(sessionId); }
  });

  // overrides 只用于 PTY 原生会话的「按新模型/深度重启并接着原会话历史」（助理切换模型）。
  // options.relaunch：ACP 会话不原地重连，而是休眠后按原会话重新启动，让启动参数重新计算
  //   （Token Plan 额度用完时改走 DeepSeek API 靠这个，见 main/token-plan-fallback-controller.js）。
  function restartSession(sessionId, overrides = null, options = {}) {
    // 控制器据此不把这次退出当成意外。不受管的会话（开关全关时全部会话）原样走下面。
    if (!sessionManager.isChannelManaged?.(sessionId)) return restartSessionInner(sessionId, overrides, options);
    const gate = sessionManager.beginChannelRestart(sessionId, options.reason || 'restart') || { ok: true };
    if (!gate.ok) return { ok: false, error: gate.error || 'channel-busy', message: gate.message };
    const release = () => sessionManager.endChannelRestart(sessionId, gate.token);
    const finish = value => { if (value && typeof value.then === 'function') return value.finally(release); release(); return value; };
    try { return finish(restartSessionInner(sessionId, overrides, options)); } catch (error) { release(); throw error; }
  }
  function restartSessionInner(sessionId, overrides = null, options = {}) {
    if (ensureLaunchAuth && options.reason !== 'account-switch') {
      const old=sessionManager.getSession(sessionId);
      if (old) return ensureLaunchAuth(old.kind,{...old,...overrides,model:sessionModelId(old)})
        .then(()=>restartAuthorizedSession(sessionId,overrides,options))
        .catch(error=>({ok:false,error:error.code || 'restart-failed',message:error.message}));
    }
    return restartAuthorizedSession(sessionId,overrides,options);
  }
  function restartAuthorizedSession(sessionId, overrides = null, options = {}) {
    // 群聊 / 会议成员：重建类操作（手动重启、点「后台」、自动回落、休眠后恢复、原地重建）进每会话一个的先进先出队列，一次只跑一个；
    // 轮到时才往下走，并现读会话的实时信息（不用入队时或过渡态里的快照）。普通会话不进队列，按原路径。
    if (!options.inQueue && typeof sessionManager.enqueueRebuild === 'function') {
      const head = sessionManager.getSession(sessionId);
      if (queuesRebuilds(head)) {
        // 点「后台」/ 切回卡片：要的形态在入队这一刻定（接力已先改了标记）；轮到时别的操作已经把会话建成了别的形态，按这里重新标。
        const intent = options.cardSwitch === true && options.serveFallback !== true && head.cardRunMode === 'card' ? { cardTarget: head.cardTerminal === true } : {};
        return sessionManager.enqueueRebuild(sessionId, () => restartAuthorizedSession(sessionId, overrides, { ...options, ...intent, inQueue: true }));
      }
    }
    // 队列里的操作只认活会话；回落自己带着入队时的信息（fallbackInfo），旧对象已经不在时照常按它建。
    const liveNow = !options.inQueue || !sessionManager.hasLiveSession || sessionManager.hasLiveSession(sessionId);
    let old = liveNow ? sessionManager.getSession(sessionId) : (options.fallbackInfo || null);
    if (!old) {
      return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠' };
    }
    if (options.cardTarget !== undefined) {
      // 已经是要的形态（按实际驱动认，不按可能先被改过的标记）：不再重建，如实返回当前会话。
      const entry = sessionManager.sessions?.get?.(sessionId);
      if (entry && entry.cardDriver === !options.cardTarget) {
        if ((entry.info.cardTerminal === true) !== options.cardTarget) sessionManager.updateSessionMeta(sessionId, { cardTerminal: options.cardTarget });
        return sessionManager.getSession(sessionId);
      }
      if ((old.cardTerminal === true) !== options.cardTarget) {
        sessionManager.updateSessionMeta(sessionId, { cardTerminal: options.cardTarget });
        old = sessionManager.getSession(sessionId) || old;
      }
    }
    // 成员详细配置的「立即重启」（reason member-detail）带着新配置（overrides）来、成员是还没绑定原生会话的 CodeAgent / DSH：
    // 按当前配置 + 这份新配置同一 ID 原地重建（不报「不支持按新配置重启」、不要求移出群再加）。Claude、Codex 原生会话照旧。
    if (overrides && options.reason === 'member-detail' && keepsSessionIdentity(old) && !nativeSessionIdentity(old)
        && /^(?:codeagent|deepseek-acp)(?:-resume)?$/.test(String(old.kind || ''))) {
      return relaunchInPlace(old, { ...options, overrides }).catch(error => ({ ok: false, error: 'relaunch-in-place-failed', message: `会话重启失败：${error?.message || error}` }));
    }
    const nativeCodex = sessionManager.getNativeSession?.(sessionId) || sessionManager.getNativeCodex?.(sessionId);
    // 带「启动配置待生效」的重启（成员详细配置保存过改动）同样冷重启，按当前配置恢复，之后清掉标记。
    // 按新档重启前再核一次守卫（入口已拦，这里是排队 / 授权之后按最新会话信息兜底，审查 C3 P2-1）。
    if (options.reason === 'permission-switch') {
      const guard = require('../../core/session-permission-switch').guardReason(old, { isMember: s => require('../../core/workspace-guard').isMember(s, sessionId) });
      if (guard) return { ok: false, error: 'guarded', message: guard };
    }
    // Claude 卡片切到完全放行（引擎只认启动参数，core/session-permission-switch.js launchAllowsBypass）同样按新档冷重启。
    // DSH 卡片换权限档（Issue #1094）：档位是 DSH 宿主进程的启动参数，原地 reconnect 沿用旧宿主、换不了档；
    // 详细配置里换过、还没生效的模型：用户从哪里点重启都按它起（弹窗「立即重启」、侧栏「重启」一样）；自动改回终端不是重启，留给下一次。
    const pendingModel = options.serveFallback === true ? null : require('../../core/pending-member-model').clean(old.pendingModel);
    const dshPermissionCold = options.reason === 'permission-switch' && !!overrides && old.runtimeBackend === 'acp'
      && /^deepseek-acp(?:-resume)?$/.test(String(old.kind || ''));
    // 会话记着的型号在它那条公司线路上已下架：旧进程的启动参数里还是旧型号，原地重连后每次发送都会被拒。
    // 已绑定原生对话的改走「休眠 → 按原会话恢复」，恢复时换成可用的型号并提示一行。
    const modelCold = !overrides && options.serveFallback !== true && !!nativeSessionIdentity(old)
      && !!require('../../core/retired-launch-model').changeForSession(old, require('../../core/hub-config').getConfig());
    const channelCold = (!!sessionManager.isChannelManaged?.(sessionId) && (options.reason === 'account-switch' || !!overrides || old.launchConfigPending === true || !!pendingModel))
      || (options.reason === 'permission-switch' && !!overrides && old.runtimeBackend === 'claude-stream-json') || dshPermissionCold || modelCold;
    // PTY 跑的 Codex 与 Claude 一样按原生会话 id 恢复；只有 App Server 会话在这里重连。
    if (!channelCold && overrides && (old.runtimeBackend === 'codex-app-server' || old.runtimeBackend === 'claude-stream-json' || (nativeCodex && !nativeCodex.isCliProvider) || sessionManager.getNativeClaude?.(sessionId))) {
      return { ok: false, error: 'restart-overrides-unsupported', message: '原生后端会话不支持按新模型重启' };
    }
    // 远程会话（SSH 试点）的「核对连接」/重启：不复用旧连接对象（旧远程主机已判定断开、会拒绝再拨），
    // 一律按原远程目标重建（有原生会话就休眠后恢复，没有就关旧建新），新会话起一台新远程主机。
    // 带「启动配置待生效」的 ACP 会话（DSH 卡片、CodeAgent serve）：侧栏「重启」也按当前配置冷重启，不沿用旧参数重连。
    const relaunchAcp = (options.relaunch === true || !!old.codeagentRemote || old.launchConfigPending === true || !!pendingModel) && old.runtimeBackend === 'acp';
    // 还没绑定原生会话的群聊 / 会议成员，在成员详细配置里保存过改动（显式标记 launchConfigPending）再点「立即重启」：
    // 重连会沿用旧启动参数，改按当前配置同一 ID 原地重建（新会话不带这个标记，等于清掉）；没有标记的仍走原来的重连。
    // 回落请求（serveFallback）一律走回落，不在这里被改道回原运行方式。
    // 只换了模型的（pendingModel）也走这里，按新模型重建（relaunchInPlace 里换）。
    if (!overrides && options.serveFallback !== true && keepsSessionIdentity(old) && !nativeSessionIdentity(old) && (old.launchConfigPending === true || pendingModel)) {
      return relaunchInPlace(old, options).catch(error => ({ ok: false, error: 'relaunch-in-place-failed', message: `会话重启失败：${error?.message || error}` }));
    }
    if (old.purpose !== 'xresearch-research' && !relaunchAcp && !dshPermissionCold && !modelCold && (old.runtimeBackend === 'codex-app-server' || (nativeCodex && !nativeCodex.isCliProvider))) {
      const native = nativeCodex;
      if (!native) return {ok:false,error:'unmanaged-codex',message:'旧 Codex 进程尚未接管；请先在原会话结束工作并关闭，再恢复'};
      return native.reconnect({useLaunchAccount:true}).then(()=>sessionManager.getSession(sessionId))
        .catch(error=>({ok:false,message:error.message}));
    }
    if (old.purpose === 'xresearch-research') {
      return { ok: false, error: 'protected-session', message: '扩展投研任务不能从这里重启' };
    }
    const native = options.cardSwitch || channelCold || relaunchAcp ? null : sessionManager.getNativeClaude?.(sessionId);
    if (native) {
      return native.reconnect({ stopActive: true }).then(() => sessionManager.getSession(sessionId))
        .catch(error => ({ ok: false, error: 'native-reconnect-failed', message: error.message }));
    }

    // CodeAgent-Lite 首轮就没连上：还没有原生会话可恢复（也还没拿到恢复能力），按原参数改建终端会话（同一会话 ID），
    // 不再报「未绑定原生会话 ID」。已绑定的照旧走下面按原历史恢复。
    // 远程会话（SSH 试点）不改建本机终端：本机没有那个目录。
    if (options.serveFallback === true && /^codeagent(?:-resume)?$/.test(String(old.kind || '')) && !old.codeagentRemote
        && !nativeSessionIdentity(old) && !old.ccSessionId && !old.acpSid) {
      return relaunchServeAsPty(old, options).catch(error => ({ ok: false, error: 'serve-fallback-failed', message: error?.message || String(error) }));
    }
    // 群聊成员与 ACP 卡片会话（CodeAgent serve、DSH 卡片）：重启、回落一律不走下面的「关掉再新建」——那会发 session-closed
    // 把成员踢出群聊，还丢运行方式、号池账号和启动配置。已绑定原生会话的按原历史恢复（DSH / CodeAgent 用自己的恢复，
    // 不看 ACP 进程还没报上来的能力表）；还没绑定的用同一会话 ID 原地重建，参数用建会话时记下的原始启动参数。
    // DSH 卡片自动回落（含普通非群聊会话）：保住身份按原历史恢复（core/dsh-card-fallback.js 的已绑定路径）。
    const keepsIdentity = keepsSessionIdentity(old)
      || (options.serveFallback === true && options.cardSwitch === true && /^deepseek-acp(?:-resume)?$/.test(String(old.kind || '')) && old.cardRunMode === 'card');
    // DSH 卡片换权限：上一次按新档恢复失败后连接能力表被清空（acpCapabilities 为空），仍按 DSH 自己的恢复接回原会话（复审 r2 实测：退回原档时报「没有可恢复的原生历史」）。
    // 卡片改回终端：唤醒时后台没认出会话（404）就触发回落，那时能力表还没报上来；有原生会话号就按它恢复。
    // 以前落到下面「关掉再新建」：旧对象还没退完就报「已在本 Hub 打开」，会话从左侧消失。
    const ownResume = (keepsIdentity || dshPermissionCold || (options.serveFallback === true && !old.codeagentRemote)) && /^(?:deepseek-acp|codeagent)(?:-resume)?$/.test(String(old.kind || '')) && !!nativeSessionIdentity(old);
    if (keepsIdentity && !supportsRecoverableSession(old) && !ownResume && !overrides) {
      return relaunchInPlace(old, options).catch(error => ({ ok: false, error: 'relaunch-in-place-failed', message: `会话重启失败：${error?.message || error}` }));
    }
    if (supportsRecoverableSession(old) || ownResume) {
      const identity = nativeSessionIdentity(old);
      if (!identity) {
        return {
          ok: false,
          error: 'native-session-id-missing',
          message: '当前会话尚未绑定原生会话 ID，不能安全重启；请等待本轮回答完成后重试',
        };
      }
      if (typeof resumeSession !== 'function') {
        return { ok: false, error: 'resume-handler-unavailable', message: '会话恢复服务尚未就绪' };
      }

      const resumeMeta = buildSessionResumeMeta(old, overrides ? { launchOverrides: overrides } : {});
      // 重启按原历史恢复时用的就是会话当前配置：「启动配置待生效」到此生效。重启被受理（旧会话开始休眠）之后、恢复之前
      // 从会话记录里清掉并落盘，恢复时从磁盘合并就不会再带回来；重启被拒绝时保留。传参里也不带。
      delete resumeMeta.launchConfigPending;
      const clearPending = () => { if (old.launchConfigPending === true) clearLaunchConfigPending(sessionId); };
      lastResizeBySid.delete(sessionId);
      // 2026-09-26：kill 只是发信号，旧 PTY 的收尾（保存记录、停 writer、释放归属）在
      // 退出回调里。以前 close 后立刻 resume，撞上「该会话已在本 Hub 打开」而失败；
      // 随后旧进程退出又按「用户关闭」发出 session-closed，会话连卡片带记录一起被抹掉。
      // 改走休眠：群聊成员身份与卡片都保留，等收尾完成再按原会话恢复。
      if (options.guard && !options.guard()) return {ok:false,notSwitched:true,message:'会话状态已改变，未切换账号'};
      // CodeAgent-Lite 改回终端也标 serve-fallback：界面对正看着的会话原地保持、显示「正在切换到终端方式」，和首轮改建一致。
      // DSH 卡片改回终端同样标 serve-fallback：正看着它的用户原地等，不被踢回主页。
      const suspendReason = options.reason === 'account-switch' ? 'account-switch' : options.serveFallback === true && /^(?:codeagent|deepseek-acp)(?:-resume)?$/.test(String(old.kind || '')) ? 'serve-fallback' : 'restart';
      const resumeAfterExit = () => {
        return waitForSessionGone(sessionManager, sessionId).then((gone) => {
          if (!gone) return { ok: false, error: 'restart-exit-timeout', message: '会话重启失败：旧进程迟迟未退出，稍后可从休眠恢复' };
          if (options.guard && !options.guard({allowSuspended:true})) return {ok:false,message:'账号切换已取消，会话已保留为休眠状态'};
          return Promise.resolve(resumeSession(resumeMeta, {skipLaunchAuth:options.reason === 'account-switch'})).then((fresh) => (
            fresh || { ok: false, error: 'resume-failed', message: '原生会话恢复失败' }
          ));
        }).catch((error) => ({
          ok: false,
          error: 'resume-failed',
          message: `会话重启失败：${error && error.message ? error.message : String(error)}`,
        }));
      };
      // 队列里的回落、旧对象已经不在（排在前面的操作失败或刚退出）：不用再停，直接按原历史恢复。
      if (!liveNow) {
        clearPending();
        return Promise.resolve(resumeSession(resumeMeta, { skipLaunchAuth: options.reason === 'account-switch' }))
          .then(fresh => fresh || { ok: false, error: 'resume-failed', message: '原生会话恢复失败' })
          .catch(error => ({ ok: false, error: 'resume-failed', message: `会话重启失败：${error?.message || error}` }));
      }
      const suspended = sessionManager.suspendSession(sessionId, { reason: suspendReason, serveFallback: options.serveFallback === true,
        ...(dshPermissionCold ? { permissionSwitch: true } : {}) });
      if (!suspended || !suspended.ok) {
        // 连接已断、状态待核对时不让休眠：仍按原来的办法重连，不因为型号下架反而重启不了。
        const live = modelCold && old.launchConfigPending !== true && !pendingModel && options.relaunch !== true ? nativeCodex || sessionManager.getNativeClaude?.(sessionId) : null;
        if (live?.reconnect && !live.isCliProvider) {
          return live.reconnect(live === nativeCodex ? { useLaunchAccount: true } : { stopActive: true }).then(() => sessionManager.getSession(sessionId))
            .catch(error => ({ ok: false, error: 'native-reconnect-failed', message: error.message }));
        }
        return { ok: false, error: suspended?.error || 'restart-suspend-failed',
          message: `会话重启失败：${suspended?.message || '无法停止旧进程'}` };
      }
      clearPending();
      return resumeAfterExit();
    }

    if (overrides) return { ok: false, error: 'restart-overrides-unsupported', message: '该会话没有可恢复的原生历史，不能按新模型重启' };
    let reopen = {};
    if (old.nativeCodeAgent === true) {
      try { reopen = require('../../core/codeagent-native-terminal').reopenTerminal(old); }
      catch (error) { return { ok: false, error: 'native-codeagent-unavailable', message: error.message }; }
    }
    // PowerShell has no provider-native thread.  Restarting it intentionally
    // creates a fresh shell while retaining the Hub card's UX metadata.
    // 先按要沿用的线路核一次能否启动（如点名的 API 源已被删除）：不行就保留旧卡片、说清原因，不先关掉再建失败让卡片消失。
    try { require('../../core/company-api-config').assertLaunchConfigured(old.kind, require('../../core/hub-config').getConfig(), { ...old, ...require('../../core/api-source-route').carryFields(old) }); }
    catch (error) { return { ok: false, error: error.code || 'launch-not-configured', message: `会话没有重启，原会话保留：${error.message}` }; }
    // 重启自己关的旧会话不算用户关闭（不撤重建队列）；新的没起来时旧会话卡片仍以休眠留在左侧。
    const failedFresh = (error, prefix = '会话没有重启') => ({ ok: false, error: error?.code || 'restart-failed',
      message: `${prefix}，原会话卡片还在，可以再唤醒一次：${error?.message || error}` });
    try { sessionManager.closeSession(sessionId, { rebuild: true, keepRecord: true, keepCard: true }); }
    catch (error) { return failedFresh(error); }
    // 登记打开时遇到「进程身份核对中」会等后台查完再试（retryWhenOwnershipBusy，审查 P1-4）。
    const createFresh = () => require('../../core/session-open-ownership').retryWhenOwnershipBusy(() => sessionManager.createSession(old.kind, {
      ...reopen,
      id: old.id,
      keepRecordOnLaunchError: true,
      ...(old.title ? { title: old.title } : {}),
      cwd: old.cwd,
      // 远程会话（SSH 试点）：首连就失败、还没有原生会话可恢复时，「核对连接」按原远程目标重建，仍是远程，不落本机。
      ...require('../../core/codeagent-run-mode').remoteRelaunchOpts(old),
      meetingId: old.meetingId || undefined,
      ...(old.workspaceLabel ? { workspaceLabel: old.workspaceLabel } : {}),
      ...(old.hubTeamMember ? { hubTeamMember: true } : {}),
      ...(old.pinned ? { pinned: true } : {}),
      ...(old.bottomed ? { bottomed: true } : {}),
      ...(typeof old.lastMessageTime === 'number' ? { lastMessageTime: old.lastMessageTime } : {}),
      ...(typeof old.lastOutputPreview === 'string' ? { lastOutputPreview: old.lastOutputPreview } : {}),
      ...(sessionModelId(old) ? { model: sessionModelId(old) } : {}),
      ...(old.effort ? { effort: old.effort } : {}),
      ...(old.codexProfile ? { codexProfile: old.codexProfile } : {}),
      ...(old.claudeProfile ? {claudeProfile:old.claudeProfile,claudeConfigDir:old.claudeConfigDir} : {}),
      ...(require('../../core/claude-mcp-profile').carriedMcpProfile(old.kind, old) ? { mcpProfile: require('../../core/claude-mcp-profile').carriedMcpProfile(old.kind, old) } : {}), // C16 r2
      ...(Array.isArray(old.hubTools) ? { hubTools: old.hubTools.slice() } : {}),
      ...(old.permissionMode ? { permissionMode: old.permissionMode } : {}),
      ...(old.workspaceGuard === true ? { workspaceGuard: true } : {}),
      ...(old.fastMode === false ? { fastMode: false } : {}),
      ...(old.taskMode ? { taskMode: old.taskMode } : {}),
      ...(/^codeagent(?:-resume)?$/.test(String(old.kind || '')) ? { codeagentTools: old.codeagentTools === 'none' ? 'none' : 'all' } : {}),
      ...(old.codexSpeedTier ? { codexSpeedTier: old.codexSpeedTier } : {}),
      ...(typeof old.contextMax === 'number' ? { contextMax: old.contextMax } : {}),
      ...(old.contextWindowOverride ? { contextWindowOverride: old.contextWindowOverride } : {}),
      // 后台自动会话没人守在终端前：重启后仍按自动档（权限旁路等）启动，和休眠恢复一致。
      ...(old.autonomous === true ? { autonomous: true } : {}),
      // 点名的 API 源、本机配置线路、命名 API 账号等：重启后仍走原来的源（和休眠恢复同口径，core/api-source-route.js carryFields）。
      ...require('../../core/api-source-route').carryFields(old),
      completionNotificationEnabled: old.completionNotificationEnabled === true,
    }));
    const announce = fresh => {
      registerSessionForTap(fresh);
      sendToRenderer('session-created', { session: fresh });
      return fresh;
    };
    // 终端进程、远程连接都是异步退出的：旧对象还没释放就按同一 ID 新建，会撞上「会话已打开」，旧卡片随后又退出，会话就此消失
    // （普通 PowerShell 终端重启以前就是这样没的）。先等旧对象真正退出再建；已经当场退出的直接建。
    if (old.codeagentRemote) {
      return waitForSessionGone(sessionManager, sessionId).then(gone => {
        if (!gone) return { ok: false, error: 'restart-exit-timeout', message: '重新连接失败：旧连接迟迟没有关闭，请稍后再点「核对连接」' };
        return Promise.resolve(createFresh()).then(announce);
      }).catch(error => ({ ...failedFresh(error, '重新连接失败'), error: 'remote-relaunch-failed' }));
    }
    if (old.nativeCodeAgent === true || sessionManager.hasLiveSession?.(sessionId) || sessionManager.sessions?.has?.(sessionId)) {
      return waitForSessionGone(sessionManager, sessionId).then(gone => {
        if (!gone) return { ok: false, error: 'restart-exit-timeout', message: '原终端还在退出，请稍后重新打开；原会话卡片还在。' };
        return Promise.resolve(createFresh()).then(announce);
      }).catch(error => failedFresh(error));
    }
    try {
      const freshResult = createFresh();
      return freshResult?.then ? freshResult.then(announce).catch(error => failedFresh(error)) : announce(freshResult);
    } catch (error) { return failedFresh(error); }
  }

  return { lastResizeBySid, createSession: createAutoSession, restartSession, fixCodeAgentModel, confirmSessionModel };
}

module.exports = {
  isSafeNativeSessionId,
  waitForSessionGone,
  registerSessionIpc,
};
