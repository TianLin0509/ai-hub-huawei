'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 这两条脚本直接起 CLI 或卡片进程，不开 Hub 窗口。只给卡片宿主单独传已核准的配置目录。
function teamStuckEnv(dir, login = null) {
  const data = path.join(dir, 'hub');
  const env = login ? login.hubEnv(data) : {};
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ProgramFiles', 'ProgramData', 'SystemDrive']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of ['USERPROFILE', 'TEMP', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
    'GEMINI_CLI_HOME', 'KIMI_CODE_HOME', 'CLAUDE_HUB_HOME_DIR', 'AI_HUB_SERVE_REGISTRY_DIR']) {
    env[key] ||= path.join(dir, key);
    fs.mkdirSync(env[key], { recursive: true });
  }
  const empty = path.join(env.USERPROFILE, '.cac');
  fs.mkdirSync(empty);
  return Object.assign(env, {
    HOME: env.USERPROFILE, TMP: env.TEMP, CLAUDE_HUB_DATA_DIR: data,
    AI_HUB_CODEAGENT_CONFIG_DIR: '', CODEAGENT3_CONFIG_DIR: login ? '' : empty,
    CLAUDE_HUB_WELINK_CLI: require.resolve('../fixtures/welink-cli-standin.js'),
    CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0',
  });
}

function checkAssistantHome(dir) {
  // 只检查本次临时目录是否意外生成了副本，不读内容。异常时保留现场。
  const file = path.join(dir, 'hub', 'company-assistant', 'welink-home', '.welink-cli', 'credentials.json');
  if (fs.existsSync(file)) {
    console.error('unexpected-assistant-copy', file, new Date().toISOString());
    throw Error('unexpected-assistant-copy');
  }
}
module.exports = { teamStuckEnv, checkAssistantHome };
