'use strict';
// DSH 卡片多次断线后自动改回终端（session-manager 发 card-run-fallback，由 main/ipc/session-handlers.js 转到这里）。
// 1. 先挂过渡态（同步）：改建期间 getSession 不断档，群聊新消息等终端建好后重发（core/group-chat-watcher.js sendToPty）；
// 2. 标成「卡片会话、此刻在终端」（同手动「后台」接力）：恢复参数保留 cardScope，终端沿用卡片的 DSH 家目录，原来的对话还在；
//    另记 cardFallback（落盘、进恢复参数）：接力不再「离开 3 分钟切回卡片」，重启后仍留在终端，用户手动切回卡片时清掉；
// 3. 已绑定原生会话（acpSid）：按原历史恢复；还没绑定（首轮冷启动就断了）：同一会话 ID 原地改建终端会话（经休眠替换，
//    等旧会话真正退出再建，不发 session-closed），和 CodeAgent-Lite 首轮回落同一做法；
// 4. 成功以终端进程真正起来为准（有进程号、且稳定一小段时间没退出），只分配了会话对象不算；
// 5. 收尾一定执行：结束过渡态（成功 / 失败）、发 card-run-fallback-result 事件、给用户一行提示。

const NOTICE_OK = '结构化通道多次中断，这个会话已自动改回终端方式，历史和上下文都在。';

const ALIVE_TIMEOUT_MS = 30_000;
const ALIVE_SETTLE_MS = 1_500;
// 不随改建带过去的字段：原生会话身份、一次性的打开凭据、运行时快照。
const DROP_KEYS = ['id', 'acpSid', 'resumeCCSessionId', 'nativeRuntime', '_openLeaseNonce', 'dshTerminalLog'];

// 还没绑定原生会话时按原参数改建：优先用建会话时记下的原始启动参数（权限档、模型、强度、账号、路由、目录都和原会话一致），
// 没有记录（旧版本建的会话）才按会话信息拼；两种都改成「卡片会话、此刻在终端」，沿用卡片作用域。
function unboundLaunchOpts(info = {}, launch = null) {
  // 有启动参数时，用会话当前配置（详细配置里刚改过的模型、权限档等）覆盖它；布尔项按显式值带。
  const base = launch && typeof launch === 'object' ? require('./session-launch-config').overlayLaunchConfig(launch, info) : fromInfo(info);
  for (const key of DROP_KEYS) delete base[key];
  const opts = { ...base, cardRunMode: 'card', cardTerminal: true, cardFallback: true, ...(info.cardScope ? { cardScope: info.cardScope } : {}), openInBackground: true };
  if (info.meetingId && info.groupChatMember === true) opts.groupChatMember = true;
  if (info.title) opts.title = info.title;
  for (const key of Object.keys(opts)) if (opts[key] === undefined) delete opts[key];
  return opts;
}

function fromInfo(info = {}) {
  // 会话信息里没有 model 字段：模型按会话的统一口径取（固定模型 / 当前模型 / 启动模型）。
  const model = require('./session-capabilities').sessionModelId(info) || undefined;
  const opts = {
    cwd: info.cwd, title: info.title, model, effort: info.effort, purpose: info.purpose, permissionMode: info.permissionMode,
    fixedModel: info.fixedModel, modelPinSource: info.modelPinSource, autonomous: info.autonomous === true ? true : undefined,
    bottomed: info.bottomed === true ? true : undefined, completionNotificationEnabled: info.completionNotificationEnabled === true ? true : undefined,
    meetingId: info.meetingId || undefined, ...(info.meetingId && info.groupChatMember === true ? { groupChatMember: true } : {}),
    companyProxyAccount: info.companyProxyAccount, deepseekRoute: info.deepseekRoute, contextMax: info.contextMax,
    ...(info.contextWindowOverride ? { contextWindowOverride: info.contextWindowOverride } : {}),
    workspaceGuard: info.workspaceGuard === true ? true : undefined, workspaceLabel: info.workspaceLabel, pinned: info.pinned,
    mcpProfile: info.mcpProfile || undefined, addDirs: Array.isArray(info.addDirs) && info.addDirs.length ? info.addDirs : undefined,
    // 点名了 API 源的会话（R2）：改回终端后仍走同一个源，口径同 resume-session-handlers 的恢复（没有源 id 的老网关会话 = 默认源）。
    ...(info.companyRoute === 'proxy' && info.companyUpstream === 'gateway'
      ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: info.companyGatewayId || 'default' }
      // 公司模型会话：回落改终端后仍在公司模型线路（2026-12-09 审查 P1-4）。
      : info.companyRoute === 'proxy' ? { companyRoute: 'proxy' } : {}),
  };
  return opts;
}

// 终端进程真正起来：会话还在、有进程号，并且同一个进程稳定 settleMs 没退出、也没报启动失败。
// 进程号换了（重新拉起）或中途丢了，稳定计时从头算。超时、退出或启动失败返回失败原因。
async function waitTerminalAlive(sm, sessionId, { timeoutMs = ALIVE_TIMEOUT_MS, settleMs = ALIVE_SETTLE_MS, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + timeoutMs;
  let since = 0, seenPid = 0, entry0 = null;
  for (;;) {
    const entry = sm.sessions?.get?.(sessionId);
    if (!entry) return { ok: false, message: '终端会话启动后立即退出了' };
    if (entry !== entry0) { since = 0; seenPid = 0; entry0 = entry; }
    if (entry.confirmedExit || entry.pty?.exited || entry.pty?.closed || entry.info?.status === 'exited') return { ok: false, message: '终端进程启动后立即退出了' };
    const state = entry.pty?.runtime?.state;
    if (state === 'failed' || state === 'exited') return { ok: false, message: entry.pty?.runtime?.reason || '终端启动失败' };
    const pid = Number(entry.pty?.pid) || 0;
    if (pid !== seenPid) { seenPid = pid; since = pid > 0 ? Date.now() : 0; }
    else if (pid > 0 && Date.now() - since >= settleMs) return { ok: true, pid };
    if (Date.now() > deadline) return { ok: false, message: `终端 ${Math.round(timeoutMs / 1000)} 秒内没有起来` };
    await sleep(100);
  }
}

const FALLBACK_META = { cardRunMode: 'card', cardTerminal: true, cardFallback: true };

// 回落整体是会话重建队列里的一个操作（session-manager enqueueRebuild）：改建、等终端真正起来、补记回落标记都在里面做完，
// 排在后面的重启 / 点「后台」等它结束再开始，不会在终端稳定期里把它杀掉。没有队列接口的旧调用方自己挂、自己结束过渡态。
async function handleCardRunFallback({ sessionId, reason } = {}, deps = {}) {
  const { sessionManager: sm, structuredPrimary, sendToRenderer = () => {} } = deps;
  if (!sm || !sessionId) return { ok: false, skipped: true };
  if (structuredPrimary?.(sessionId)) return { ok: false, skipped: true };
  console.warn('[card-relay] 改回 PTY：', sessionId, reason);
  const head = sm.sessions?.get?.(sessionId)?.info || sm.getSession?.(sessionId) || null;
  // 回落自己的意图与启动参数：轮到时旧对象已经不在（排在前面的操作失败）也照常按它建终端。
  const intent = { info: head ? { ...head, ...FALLBACK_META } : null, launch: typeof sm.getServeLaunchOptions === 'function' ? sm.getServeLaunchOptions(sessionId) : null };
  const run = () => runFallback(sessionId, intent, deps).catch(error => ({ ok: false, message: error?.message || String(error) }));
  let outcome;
  if (typeof sm.enqueueRebuild === 'function') outcome = await sm.enqueueRebuild(sessionId, run, { info: head });
  else {
    if (typeof sm._beginServeFallback === 'function' && head) sm._beginServeFallback(sessionId, head);
    outcome = await run();
    sm.endServeFallback?.(sessionId, outcome.ok);
  }
  const ok = outcome?.ok === true;
  const message = ok ? '' : (outcome?.message || '未知错误');
  try { sm.emit?.('card-run-fallback-result', { sessionId, ok, ...(ok ? {} : { message }) }); } catch { /* 监听方出错不影响收尾 */ }
  sendToRenderer('session-notice', { sessionId: outcome?.id || sessionId, level: ok ? 'warning' : 'error', persistent: true, ...(ok ? {} : { fallbackFailed: true }), // 界面据此收起「正在唤醒」、给重试
    message: ok ? NOTICE_OK : `自动改回终端失败：${message}，可从侧栏休眠后恢复。` });
  return { ok, ...(ok ? {} : { message }) };
}

async function runFallback(sessionId, intent, deps) {
  const { sessionManager: sm, cardRelay, restart, onReplaced, rebuild } = deps;
  cardRelay?.forget?.(sessionId);
  // 轮到时现读：会话已经在终端（排在前面的操作已经建成终端）就不再建；但同样要等终端进程真正起来才报成功
  // （刚建出的终端对象可能还在启动、随后失败），起来后补记回落标记。
  const entry = sm.sessions?.get?.(sessionId);
  if (entry && entry.cardDriver === false) {
    const alive = await waitTerminalAlive(sm, sessionId, deps.alive || {});
    if (!alive.ok) return { ok: false, id: sessionId, message: alive.message };
    sm.updateSessionMeta?.(sessionId, FALLBACK_META);
    return { ok: true, id: sessionId };
  }
  if (entry) sm.updateSessionMeta?.(sessionId, FALLBACK_META);
  const info = sm.sessions?.get?.(sessionId)?.info || intent.info || {};
  let result;
  if (!info.acpSid && typeof sm.replaceServeWithPty === 'function') {
    const launch = (typeof sm.getServeLaunchOptions === 'function' ? sm.getServeLaunchOptions(sessionId) : null) || intent.launch;
    const kind = String(info.kind || 'deepseek-acp').replace(/-resume$/, '');
    const extra = entry ? {} : { allowMissing: true };
    if (typeof rebuild === 'function') result = await rebuild(sessionId, kind, unboundLaunchOpts(info, launch), extra);
    else {
      result = await sm.replaceServeWithPty(sessionId, kind, unboundLaunchOpts(info, launch), extra);
      if (result) onReplaced?.(result);
    }
  } else {
    result = await Promise.resolve().then(() => restart(sessionId, entry ? {} : { fallbackInfo: info }));
  }
  const id = result?.id || sessionId;
  if (!result || result.ok === false) return { ok: false, id, message: result?.message || result?.error || '未知错误' };
  const alive = await waitTerminalAlive(sm, id, deps.alive || {});
  if (!alive.ok) return { ok: false, id, message: alive.message };
  // 建出来的会话参数里没带回落标记（例如按原历史恢复）：建好后补记，接力不再切回卡片、重启后仍留终端。
  sm.updateSessionMeta?.(id, FALLBACK_META);
  return { ok: true, id };
}

module.exports = { handleCardRunFallback, unboundLaunchOpts, waitTerminalAlive, FALLBACK_META };
