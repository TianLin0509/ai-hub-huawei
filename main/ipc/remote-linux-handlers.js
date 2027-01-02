'use strict';
// 安全底线：
// - 严禁保存或透传明文密码/私钥，所有 SSH 参数与远端命令经 core/remote-linux-sessions.js 严格白名单校验与 POSIX 单引号转义；
// - 探测命令后台无窗（windowsHide: true），一键恢复在 Hub 主进程内部经不可伪造的 AUTH_TERMINAL Symbol 拉起交互式 SSH 终端会话。

const os = require('node:os');
const core = require('../../core/remote-linux-sessions.js');
const { AUTH_TERMINAL } = require('../../core/account-login-terminal.js');

const FORBIDDEN_ERROR = Object.freeze({
  ok: false,
  code: 'forbidden',
  error: '仅允许主窗口发起远程 Linux 操作',
});

function isMainWindowFrame(event, getMainWindow) {
  try {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    const contents = win && !win.isDestroyed() ? win.webContents : null;
    return !!contents
      && event?.sender === contents
      && !!event.senderFrame
      && event.senderFrame === contents.mainFrame;
  } catch {
    return false;
  }
}

function buildSessionTitle({ displayHost, sessionId, summary }) {
  const shortHost = String(displayHost || 'Linux').slice(0, 32);
  const shortSummary = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 28);
  const shortId = String(sessionId || '').slice(0, 10);
  return `SSH · ${shortHost}${shortSummary ? ` · ${shortSummary}` : shortId ? ` · ${shortId}` : ''}`;
}

function registerRemoteLinuxIpc(ipcMain, deps = {}) {
  const {
    getMainWindow = () => null,
    getHubDataDir = () => require('../../core/data-dir.js').getHubDataDir(),
    home,
    sshConfigPath,
    storePath,
    fsModule,
    env = process.env,
    sshPath,
    execSsh,
    sessionManager = null,
    registerSessionForTap = () => {},
    sendToRenderer = () => {},
    launchSession = null,
  } = deps || {};

  const storeOpts = () => ({
    dataDir: typeof getHubDataDir === 'function' ? getHubDataDir() : undefined,
    ...(home ? { home } : {}),
    ...(sshConfigPath ? { sshConfigPath } : {}),
    ...(storePath ? { storePath } : {}),
    ...(fsModule ? { fsModule } : {}),
    env,
  });

  const guarded = handler => async (event, payload = {}) => {
    if (!isMainWindowFrame(event, getMainWindow)) return { ...FORBIDDEN_ERROR };
    try {
      return await handler(payload && typeof payload === 'object' ? payload : {});
    } catch (error) {
      return {
        ok: false,
        code: 'error',
        error: String(error?.message || error || '远程 Linux 操作失败').slice(0, 240),
      };
    }
  };

  ipcMain.handle('remote-linux:list-hosts', guarded(async () => {
    const listed = core.listRemoteHosts(storeOpts());
    return {
      ok: true,
      hosts: listed.hosts,
      hasConfiguredHosts: listed.hasConfiguredHosts,
    };
  }));

  ipcMain.handle('remote-linux:save-host', guarded(async payload => {
    const result = core.saveRemoteHost(payload, storeOpts());
    if (!result.ok) return { ok: false, code: 'invalid-input', error: result.error };
    return {
      ok: true,
      host: result.host,
      hosts: result.hosts,
      hasConfiguredHosts: result.hosts.length > 0,
    };
  }));

  ipcMain.handle('remote-linux:remove-host', guarded(async payload => {
    const result = core.removeRemoteHost(payload.alias || payload.host || '', storeOpts());
    if (!result.ok) return { ok: false, code: 'invalid-input', error: result.error };
    return {
      ok: true,
      removed: result.removed,
      hosts: result.hosts,
      hasConfiguredHosts: result.hosts.length > 0,
    };
  }));

  ipcMain.handle('remote-linux:discover-sessions', guarded(async payload => {
    try { core.assertNoSecretFields(payload); }
    catch (error) { return { ok: false, code: 'forbidden-secret', error: error.message, sessions: [] }; }
    const resolved = core.resolveHostConnection(payload, storeOpts());
    if (!resolved.host) {
      return { ok: false, code: 'invalid-input', error: '请先选择或填写远程 Linux 主机', hint: '', sessions: [] };
    }
    return core.discoverRemoteSessions(
      {
        host: resolved.host,
        user: resolved.user,
        port: resolved.port,
        workDir: resolved.workDir,
        limit: payload.limit,
        timeoutMs: payload.timeoutMs,
      },
      {
        ...(execSsh ? { execSsh } : {}),
        ...(sshPath ? { sshPath } : {}),
        ...(fsModule ? { fsModule } : {}),
        env,
      },
    );
  }));

  ipcMain.handle('remote-linux:resume-session', guarded(async payload => {
    try { core.assertNoSecretFields(payload); }
    catch (error) { return { ok: false, code: 'forbidden-secret', error: error.message }; }
    const resolved = core.resolveHostConnection(payload, storeOpts());
    const cwd = payload.cwd !== undefined ? payload.cwd : resolved.workDir;
    const plan = core.buildResumeCommand(
      {
        host: resolved.host,
        user: resolved.user,
        port: resolved.port,
        cwd,
        sessionId: payload.sessionId,
        provider: payload.provider,
        cli: payload.cli || resolved.cli,
        launchTemplate: payload.launchTemplate !== undefined ? payload.launchTemplate : resolved.launchTemplate,
      },
      { env, ...(fsModule ? { fsModule } : {}), ...(sshPath ? { sshPath } : {}) },
    );
    if (!plan.ok) {
      return { ok: false, code: plan.code || 'invalid-input', error: plan.error };
    }

    const title = String(payload.title || '').trim().slice(0, 80)
      || buildSessionTitle({
        displayHost: resolved.displayHost || plan.target.label,
        sessionId: plan.sessionId,
        summary: payload.summary,
      });

    if (typeof launchSession === 'function') {
      const session = await launchSession({
        title,
        plan,
        provider: payload.provider || 'codeagent',
        host: resolved.displayHost || plan.target.label,
      });
      return {
        ok: true,
        session,
        command: plan.displayCommand,
        sshArgs: plan.sshArgs,
      };
    }

    if (!sessionManager || typeof sessionManager.createSession !== 'function') {
      return { ok: false, code: 'unavailable', error: '当前会话管理器未就绪，请稍后重试' };
    }

    const cleanEnv = core.cleanSshEnv(env);
    const psArgs = core.buildPowerShellLaunchArgs(plan.sshPath, plan.sshArgs, {
      banner: `正在恢复远程 Linux 会话（${resolved.displayHost || plan.target.label} · ${plan.sessionId}）…`,
    });
    const session = await sessionManager.createSession('powershell', {
      title,
      cwd: cleanEnv.USERPROFILE || cleanEnv.HOME || os.homedir(),
      [AUTH_TERMINAL]: { env: cleanEnv, args: psArgs },
    });
    try { registerSessionForTap(session); } catch { /* 远程 SSH 终端不依赖本机 transcript tap */ }
    try { sendToRenderer('session-created', { session }); } catch { /* 忽略通知异常 */ }
    return {
      ok: true,
      session,
      command: plan.displayCommand,
      sshArgs: plan.sshArgs,
    };
  }));

  return {
    channels: [
      'remote-linux:list-hosts',
      'remote-linux:save-host',
      'remote-linux:remove-host',
      'remote-linux:discover-sessions',
      'remote-linux:resume-session',
    ],
  };
}

module.exports = {
  isMainWindowFrame,
  buildSessionTitle,
  registerRemoteLinuxIpc,
};
