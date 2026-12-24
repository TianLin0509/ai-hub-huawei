'use strict';
// WeLink 桌面端的数据目录（%APPDATA%\WeLink_Desktop），只读账号名用。
// 隔离测试把它换到测试根里（AI_HUB_TEST_WELINK_DESKTOP_DIR），整个 APPDATA 不动，npm 装的程序照样找得到。
// 只在测试启动器起的实例里认：CLAUDE_HUB_HOME_DIR 只有测试启动器会设，生产里没有地方设（同 welink-home.js offLimits）。
// core/company-proxy/upstream-profile.mjs 单独解包运行，加载不到这里时也得照常找文件，所以写了同样的判断；改一处要改两处。
const path = require('node:path');
function welinkDesktopDir(env = process.env) {
  if (env.AI_HUB_TEST_WELINK_DESKTOP_DIR && env.CLAUDE_HUB_HOME_DIR && env.CLAUDE_HUB_DATA_DIR) return env.AI_HUB_TEST_WELINK_DESKTOP_DIR;
  const root = env.APPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming') : '');
  return root ? path.join(root, 'WeLink_Desktop') : '';
}
module.exports = { welinkDesktopDir };
