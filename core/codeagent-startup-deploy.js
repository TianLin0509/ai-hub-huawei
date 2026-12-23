'use strict';
// Hub 启动时往个人 CodeAgent 配置目录部署 hook 脚本、settings.json 和 skills/company-team（2026-12-22 从 main.js 抽出，便于单测）。
// 隔离 Hub（CLAUDE_HUB_DATA_DIR 或 CLAUDE_HUB_HOME_DIR 非空）只在测试用 AI_HUB_CODEAGENT_CONFIG_DIR 显式指定了目录时部署，
// config.json 里的 providers.codeagent.configDir 不算：它指向的是用户真实目录，隔离实例一个文件都不写。
// 正式版照常部署到当次解析出的目录（含 config.json 指定的目录）；目录不存在时不凭空创建。
const fs = require('fs');
const path = require('path');

function isolatedEnv(env = process.env) {
  const set = value => !!(value && String(value).trim());
  return set(env.CLAUDE_HUB_DATA_DIR) || set(env.CLAUDE_HUB_HOME_DIR);
}

const same = (a, b) => {
  const norm = value => path.resolve(String(value)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

// 返回本次启动允许部署的目录；不部署返回 ''。
function startupDeployDir(cfg, env = process.env) {
  const dir = cfg && cfg.configDir;
  if (!dir) return '';
  if (!isolatedEnv(env)) return dir;
  const explicit = env.AI_HUB_CODEAGENT_CONFIG_DIR && String(env.AI_HUB_CODEAGENT_CONFIG_DIR).trim();
  return explicit && same(explicit, dir) ? dir : '';
}

function deployCodeAgentStartup({ cfg, env = process.env, dataDir, sourceScriptsDir, logger = console, fsModule = fs,
  syncSkills = require('./codeagent-bundled-skills').syncCompanyTeamSkills,
  ensureHooks = require('./claude-hook-integration').ensureClaudeHookIntegration,
  choiceGateMatcher = () => require('./auto-dispatch-rules').gateMatcher() } = {}) {
  const dir = startupDeployDir(cfg, env);
  syncSkills({ dataDir, personalDir: dir || null });
  if (!dir || !fsModule.existsSync(dir)) return { dir: '', settingsOptions: null };
  // choiceGateMatcher：自动派活会话拒绝提问工具的 hook（core/auto-dispatch-rules.js，可关）。
  const settingsOptions = { events: require('./codeagent-config').HOOK_EVENTS,
    manageStatusLine: false, managePermissionMode: false, choiceGateMatcher: choiceGateMatcher() };
  const result = ensureHooks({ claudeDir: dir, sourceScriptsDir, logger, settingsOptions });
  if (result && result.errors && result.errors.length) logger.warn(`[codeagent-hooks] ${dir}: ${result.errors.join('；')}`);
  return { dir, settingsOptions };
}

module.exports = { isolatedEnv, startupDeployDir, deployCodeAgentStartup };
