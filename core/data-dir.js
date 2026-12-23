const path = require('path');
const os = require('os');

// Resolve the Hub's data directory root.
// Honors CLAUDE_HUB_DATA_DIR env var so parallel test instances can isolate
// state.json / images without touching the production Hub.
// Default: ~/.ai-hub-community (unchanged production path).
function getHubDataDir() {
  const override = process.env.CLAUDE_HUB_DATA_DIR;
  if (override && override.trim()) return override;
  return path.join(os.homedir(), '.ai-hub-community');
}

// 阶段乙（2026-05-03 maintainer）：判定当前 hub 是否运行在隔离模式。
//   隔离 hub 测试时不希望 sub session 的 cwd 落在用户 home（~），
//   否则归档（.arena/sessions/）会污染生产用户的真实档案目录。
//   隔离模式下 sub cwd 走 <HUB_DATA_DIR>/workspaces/<meetingId>/，归档
//   也自然落到隔离路径下，跟生产数据完全隔开。
function isIsolatedHub() {
  return !!(process.env.CLAUDE_HUB_DATA_DIR && process.env.CLAUDE_HUB_DATA_DIR.trim());
}

// 每个会话一份只含对话的聊天记录 md（会话搜索索引派生，见 core/session-transcript-md.js）。
// 「引用会话」把这里的文件路径发给别的会话读，所以 Claude 原生会话要把它加进 --add-dir。
// 设了「Hub 工作文件根目录」时，下面三类新数据改放到根目录下（2026-12-01，降 C 盘占用）。
// 只选 Hub 独有、外部程序不记路径的：搜索索引与聊天记录 md 都能由各 CLI 原始记录重建；
// 粘贴图片只影响新粘贴的，旧图片留在原处，已有消息里的旧路径照样能打开。
// 根目录在 main.js 一开头就按设置定好（work-file-root.configureAtStartup），启动后不再变。
function getHubTranscriptDir() {
  return require('./work-file-root').directory('transcripts', path.join(getHubDataDir(), 'transcripts'));
}

// 「昨日之我」会话搜索索引。首建标记（session-search-first-build）跟索引放在同一个 cache 目录，
// 换到新根目录后第一次重建仍按「等电脑空闲再建」处理。
function getHubSearchCacheDir() {
  return require('./work-file-root').directory('cache', path.join(getHubDataDir(), 'cache'));
}

function getHubImageDir() {
  return require('./work-file-root').directory('images', path.join(getHubDataDir(), 'images'));
}

// 相对数据目录的路径。这里只识别用户自己的文件，不包含同级群聊目录和 Hub 私有数据。
function isUserWorkspaceRelative(relative) {
  const rel = path.win32.normalize(relative);
  return /^workspaces\\user(?:\\|$)/i.test(rel);
}

// 公司启动脚本只改数据目录，沿用原 CLI 身份。测试启动器另给一个明确的 home。
function isolatedCliHome(env = process.env) {
  return env.CLAUDE_HUB_DATA_DIR && env.CLAUDE_HUB_HOME_DIR || null;
}

function getMeetingWorkspaceDir(meetingId) {
  return path.join(require('./work-file-root').directory('group-workspaces', path.join(getHubDataDir(), 'workspaces')), meetingId);
}

module.exports = {
  getHubDataDir,
  isUserWorkspaceRelative,
  isolatedCliHome,
  getHubTranscriptDir,
  getHubSearchCacheDir,
  getHubImageDir,
  isIsolatedHub,
  getMeetingWorkspaceDir,
};
