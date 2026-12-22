'use strict';

// 原生只借用 Hub 的独立终端、目录及侧栏，命令和环境均在主进程生成。
// 这个 Symbol 不经过 IPC，不接受 renderer 自带的命令、参数或环境。
const NATIVE_TERMINAL = Symbol('native-codeagent-terminal');

function nativeTerminal(opts, env = process.env, config = require('./codeagent-config')) {
  if (opts.codeagentRemote || opts.meetingId || opts.purpose || opts.hubTeamMember ||
      opts.codeagentMemberCard || opts.workspaceGuard || opts.resumeCCSessionId || opts.id ||
      opts.readOnly || opts.memberReadOnly || opts.forkCCSessionId) {
    throw new Error('原生 CodeAgent 仅支持本机独立新终端，请选择本机目录后重新打开。');
  }
  if (!opts.cwd || !require('path').isAbsolute(opts.cwd) || !require('fs').statSync(opts.cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('工作目录不存在，请重新选择本机目录。');
  }
  const { command } = config.resolveCodeAgentConfig(env);
  const file = config.commandFile(command, env);
  if (!file) throw new Error('未找到 CodeAgent，请先在启动中心完成安装。');
  const clean = { ...env };
  // 保留用户的系统环境。避免把父 Hub 的会话标记和进程内号池目录带给个人 CLI。
  const variable = config.DEFAULT_CONFIG_ENV;
  const dirSource = config.configDirSource(env, {});
  for (const key of Object.keys(clean)) {
    if (/^(AI_HUB_|CLAUDE_HUB_|HUB_|ELECTRON_RUN_AS_NODE$)/i.test(key) ||
        (key.toUpperCase() === variable.toUpperCase() && dirSource === 'ignored-inherited-env')) delete clean[key];
  }
  // 原生终端用这份独立环境，不经 createSession 的汇合点：公司版、npm 配了代理时同样补 npm_config_noproxy（2026-12-22）
  try { require('./company-network-env').applySessionNpmNoProxy(clean); } catch { /* 补不上照常开终端 */ }
  return {
    kind: 'powershell',
    opts: {
      cwd: opts.cwd, workspaceLabel: opts.workspaceLabel, workspaceDraft: opts.workspaceDraft,
      createRequestId: opts.createRequestId, title: 'CodeAgent 原生',
      [NATIVE_TERMINAL]: { env: clean, args: ['-NoLogo', '-NoProfile', '-Command', config.commandHead(file)] }
    }
  };
}
// 只持久化“打开原生终端”这个意图。重开时重新找 CLI，不从磁盘或渲染层接受脚本和环境。
function reopenTerminal(meta, env, config) {
  if (meta?.kind !== 'powershell' || meta.nativeCodeAgent !== true) return {};
  require('./company-ai-policy').assertKind('codeagent');
  const { opts } = nativeTerminal({ ...meta, id: undefined }, env, config);
  return { [NATIVE_TERMINAL]: opts[NATIVE_TERMINAL] };
}
module.exports = { NATIVE_TERMINAL, nativeTerminal, reopenTerminal };
