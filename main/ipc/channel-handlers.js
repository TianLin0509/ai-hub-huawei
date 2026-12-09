'use strict';
//   renderer → main（invoke）：
//     channel:takeover        {sessionId, to:'pty'|'structured', immediate?, cold?, cols?, rows?} → {ok, error?, channel?, deferred?}
//     channel:resolve-unknown {sessionId, unknownId, epoch, action:'continue'|'discard'} → {ok, error?, stale?}（CAS，旧卡失效）
//     channel:resolve-outbox  {sessionId, id, action:'resend'|'drop'} → {ok, error?}（同义：channel:resolve-undelivered）
//     channel:resolve-needs-terminal {sessionId, action} → {ok, cleared}（「这条需要在终端里做」卡处理完，清掉主进程侧标记）
//     channel:cancel-deferred {sessionId} → {ok}（取消「本轮结束后接管 / 交回」）
//     channel:force-pty       {sessionId, cols?, rows?} → {ok, error?, channel?}（不排队、作废当前交接、同 id 起终端）
//     channel:view            {sessionId, viewing} → {ok}（界面上报是否正看着真实终端）
//     channel:cancel-queued   {sessionId, outboxId} → {ok}（撤回排队气泡）
//     channel:send-queued-now {sessionId} → 控制器结果（打断并立即发送）
//     channel:open-terminal-and-type {sessionId, text, cols?, rows?} → 控制器结果
//     channel:get-state       {sessionId} → channel-state 负载（附只读 pids）| null
//   main → renderer（推送）：
//     channel-state                {sessionId, channel, phase, ...}
//     channel-submission-settled   排队条目最终结算（delivered / not-sent / dropped）
//     channel-outbox-delivered     待发箱条目最终送达
//     channel-needs-terminal-resolved {sessionId, action}
//   channel-input-dropped 由 main.js 直接从 sessionManager 事件转发。
//
// 不会为了回答一个 IPC 去创建控制器（开关全关零影响）。onController(cb) 在控制器创建时回调一次，用于订阅推送。

const NOT_MANAGED = '这个会话没有用结构化主通道';

function validSessionId(id) { return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id); }
const dim = v => (Number.isInteger(v) && v > 0 && v < 1000 ? v : null);

function registerChannelIpc(ipcMain, { getController, onController = null, sendToRenderer = () => {}, logger = console, terminalBlock = null } = {}) {
  const controller = () => (typeof getController === 'function' ? getController() : null);
  // 群聊结构化成员回答进行中不打开真实终端（session-channel-wiring channelTerminalBlock）；没注入时不拦。
  const blockedTerminal = sessionId => {
    let reason = null;
    try { reason = typeof terminalBlock === 'function' ? terminalBlock(sessionId) : null; } catch { reason = null; }
    return reason ? { ok: false, blocked: true, error: reason, message: reason } : null;
  };
  let subscribed = null;
  const forward = (c, event, channel) => c.on(event, payload => {
    try { sendToRenderer(channel, payload); }
    catch (error) { logger.warn?.(`[channel] ${event} broadcast failed:`, error.message); }
  });
  const subscribe = (given = null) => {
    const c = given || controller();
    if (!c || subscribed === c) return c;
    subscribed = c;
    forward(c, 'channel-state', 'channel-state');
    forward(c, 'submission-settled', 'channel-submission-settled');
    forward(c, 'outbox-delivered', 'channel-outbox-delivered');
    return c;
  };
  subscribe();
  if (typeof onController === 'function') onController(c => subscribe(c));

  const managed = sessionId => {
    const c = subscribe();
    return c?.has(sessionId) ? c : null;
  };

  ipcMain.handle('channel:takeover', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (!['pty', 'structured'].includes(request.to)) return { ok: false, error: '目标通道无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED };
    const refused = request.to === 'pty' ? blockedTerminal(request.sessionId) : null;
    if (refused) return refused;
    try {
      return await c.takeover(request.sessionId, request.to, { reason: null,
        immediate: request.immediate === true, cold: request.cold === true, cols: dim(request.cols), rows: dim(request.rows) });
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('channel:resolve-unknown', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED };
    try { return await c.resolveUnknown(request.sessionId, request.action, { unknownId: request.unknownId, epoch: request.epoch }); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  const resolveOutbox = async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (typeof request.id !== 'string' || !request.id) return { ok: false, error: '条目无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED };
    try { return await c.resolveUndelivered(request.sessionId, request.id, request.action); }
    catch (error) { return { ok: false, error: error.message }; }
  };
  ipcMain.handle('channel:resolve-outbox', resolveOutbox);
  ipcMain.handle('channel:resolve-undelivered', resolveOutbox);
  // 「这条需要在终端里做」卡：用户点了接管或关掉卡片后，清掉控制器状态里的 needsTerminal（不再随 channel-state 推回来）。
  // 控制器没有清除接口时只广播已处理，标记由下一次提交或接管自然清掉。
  ipcMain.handle('channel:resolve-needs-terminal', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED };
    let cleared = false;
    try { cleared = typeof c.clearNeedsTerminal === 'function' ? !!c.clearNeedsTerminal(request.sessionId) : false; }
    catch (error) { logger.warn?.('[channel] clear needs-terminal failed:', error.message); }
    const action = typeof request.action === 'string' ? request.action.slice(0, 40) : '';
    try { sendToRenderer('channel-needs-terminal-resolved', { sessionId: request.sessionId, action }); }
    catch (error) { logger.warn?.('[channel] needs-terminal-resolved broadcast failed:', error.message); }
    return { ok: true, cleared };
  });
  ipcMain.handle('channel:cancel-deferred', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    return { ok: !!managed(request.sessionId)?.cancelDeferred?.(request.sessionId) };
  });
  ipcMain.handle('channel:force-pty', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED };
    const refused = blockedTerminal(request.sessionId);
    if (refused) return refused;
    try { return await c.forceTerminal(request.sessionId, { cols: dim(request.cols), rows: dim(request.rows) }); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('channel:view', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    return { ok: !!managed(request.sessionId)?.noteView?.(request.sessionId, request.viewing === true) };
  });
  ipcMain.handle('channel:cancel-queued', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (typeof request.outboxId !== 'string' || !request.outboxId) return { ok: false, error: '条目无效' };
    return { ok: !!managed(request.sessionId)?.cancelQueued?.(request.sessionId, request.outboxId) };
  });
  ipcMain.handle('channel:send-queued-now', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED };
    try { return await c.sendQueuedNow(request.sessionId); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('channel:open-terminal-and-type', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = managed(request.sessionId);
    if (!c) return { ok: false, error: NOT_MANAGED, message: NOT_MANAGED };
    // 「打开终端并代为输入」（/login 等）同样会打开真实终端：群聊回答进行中一并拦下，原文由界面放回输入框。
    const refused = blockedTerminal(request.sessionId);
    if (refused) return { ...refused, typed: false, notSent: true };
    const text = typeof request.text === 'string' ? request.text : '';
    try { return await c.openTerminalAndType(request.sessionId, text, { cols: dim(request.cols), rows: dim(request.rows) }); }
    catch (error) { return { ok: false, error: error.message, message: error.message }; }
  });
  ipcMain.handle('channel:get-state', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return null;
    const c = managed(request.sessionId);
    const st = c?.getState(request.sessionId) || null;
    if (!st) return null;
    // 只读附带当前各写入方的进程号（排查「只切视图时进程号不变」用）。
    let pids = null;
    try { pids = c.host?.channelPids?.(request.sessionId) || null; } catch { pids = null; }
    return pids ? { ...st, pids } : st;
  });
  return { subscribe };
}

module.exports = { registerChannelIpc, NOT_MANAGED };
