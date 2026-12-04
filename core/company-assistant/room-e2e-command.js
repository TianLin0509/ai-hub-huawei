'use strict';
// 只给隔离端到端测试：把会议室组件换成测试夹具进程（tests/e2e-company-rooms-login-ui.js）。
// 换上去的进程不经过组件验签，所以三条全满足才生效：不是打包版、隐藏窗口的隔离测试模式、数据目录是隔离的非生产目录。
// 值必须是非空字符串数组（JSON）；格式不对就忽略并记一行日志，不影响助理启动。
function e2eRoomOverrides(env = {}, { packaged = true, hiddenE2E = false, isolatedDataDir = false, log = () => {} } = {}) {
  const raw = env.CLAUDE_HUB_E2E_ROOM_COMMAND;
  if (!raw || packaged || !hiddenE2E || !isolatedDataDir) return {};
  let command;
  try { command = JSON.parse(raw); } catch (error) { log('[company-assistant] 忽略 CLAUDE_HUB_E2E_ROOM_COMMAND：不是合法 JSON（' + error.message + '）'); return {}; }
  if (!Array.isArray(command) || !command.length || !command.every(x => typeof x === 'string' && x.length)) {
    log('[company-assistant] 忽略 CLAUDE_HUB_E2E_ROOM_COMMAND：应为非空字符串数组'); return {};
  }
  const home = typeof env.CLAUDE_HUB_E2E_ROOM_HOME === 'string' && env.CLAUDE_HUB_E2E_ROOM_HOME ? env.CLAUDE_HUB_E2E_ROOM_HOME : undefined;
  return { roomCommand: command, ...(home ? { roomHome: home } : {}) };
}
module.exports = { e2eRoomOverrides };
