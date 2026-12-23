'use strict';
// 只让工作区服务走普通用户的选址逻辑。主进程仍运行于隔离数据目录、隐藏窗口和假 home。
const path = require('node:path');
const home = process.env.CLAUDE_HUB_HOME_DIR;
if (process.env.CLAUDE_HUB_E2E_FAKE_HOME !== '1' || !home || home !== process.env.USERPROFILE ||
    home !== require('node:os').homedir() || path.join(home, '.hub-test-data') !== process.env.CLAUDE_HUB_DATA_DIR ||
    !path.basename(home).startsWith('hub-home-check-')) throw Error('Expected disposable home');
// 模拟企业部署未被安装扫描识别。会话仍走原始 PATH 定位、PowerShell 和真实回调。
require('../../core/component-uninstall-marks')._resetForTests(() => false);
const workspace = require('../../core/workspace-service');
workspace.WorkspaceService = class extends workspace.WorkspaceService {
  constructor(opts) { super({ ...opts, isIsolatedHub: () => false }); }
};
try { require('../../main-bootstrap'); }
catch (err) { console.error(err); require('electron').app.exit(1); }
