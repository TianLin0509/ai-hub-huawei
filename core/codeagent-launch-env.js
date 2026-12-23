'use strict';

// An account selected by config directory must not authenticate as the parent
// CodeAgent process. Only remove the auth override from the child's copy when
// that selected profile has usable credentials; keep environment-only login.
const AUTH_TOKEN = 'CODEAGENT3_X_AUTH_TOKEN';

function authTokenKeys(env) {
  return Object.keys(env || {}).filter(key => key.toUpperCase() === AUTH_TOKEN);
}

function authStatus(env) {
  const present = authTokenKeys(env).some(key => !!String(env[key] || '').trim());
  return { present };
}

function applyAccountEnv(env, config) {
  const pool = require('./codeagent-pool');
  const credentials = config.configDir ? pool.readCredentials(config.configDir) : null;
  const ready = !!credentials?.authMaterialPresent && pool.accountState(credentials) === 'ready';
  const status = authStatus(env);
  if (config.configDir) {
    env[config.configDirEnv || 'CODEAGENT3_CONFIG_DIR'] = config.configDir;
    // 用了自定义变量名时，继承来的标准变量（可能指向号池账号）也改成选定的目录，免得子进程带着它开进别的号（R13 复审）
    if (config.configDirEnv && config.configDirEnv !== 'CODEAGENT3_CONFIG_DIR' && env.CODEAGENT3_CONFIG_DIR) env.CODEAGENT3_CONFIG_DIR = config.configDir;
  }
  if (ready) for (const key of authTokenKeys(env)) delete env[key];
  applyDirectCliEnv(env, config.command);
  return { ...status, ignoredForNewSessions: status.present && ready,
    source: ready ? 'selected-account' : status.present ? 'environment-token' : 'cli-default' };
}

// 绕开官方入口壳、直接运行 codeagentcli.exe 时（找不到壳、或 2616 起 versions 下的命令行），按壳的约定补上证书与代理：
// 安装目录 custom\cert.pem 作 NODE_EXTRA_CA_CERTS（用户已设的保留）、代理按壳清空（C1/C2，2026-12-10）。
// 走壳（.bat/.cmd）或命令名时不动：壳自己会设。
function applyDirectCliEnv(env, command) {
  const file = String(command || '').trim().replace(/^"|"$/g, '');
  if (!file || !require('node:path').isAbsolute(file) || require('node:path').basename(file).toLowerCase() !== 'codeagentcli.exe') return {};
  try {
    const cliPath = require('./company-proxy/codeagent-cli-path.cjs');
    return cliPath.applyWrapperEnv(env, cliPath.installRootOf(file));
  } catch { return {}; }
}

module.exports = { applyAccountEnv, applyDirectCliEnv, authStatus };
