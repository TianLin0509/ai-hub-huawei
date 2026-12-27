'use strict';

// Keep test/branch Hubs on an isolated Chromium profile before main.js starts.
// Production Hubs intentionally share the normal profile and Hub data directory:
// desktop multi-instance startup is a product contract. Shared state is protected
// by state-store's file lock + read/merge/write path, while hook/control resources
// are allocated per process. Do not add requestSingleInstanceLock here again.
const { app, BrowserWindow } = require('electron');
const path = require('path');

// 「只取可共享窗口列表」的小进程（core/company-assistant/desktop-sources.js）：Hub 用自己的程序加这个参数起它，
// 它不建窗口、不加载 Hub，取完列表就退出，所以必须在这里、在任何 Hub 初始化之前分流。
if (process.argv.some(arg => typeof arg === 'string' && arg.startsWith('--hub-desktop-sources='))) {
  require('./core/company-assistant/desktop-sources.js').runHelper();
  return;
}

const configuredDataDir = String(process.env.CLAUDE_HUB_DATA_DIR || '').trim();
if (configuredDataDir) {
  app.setPath('userData', path.join(configuredDataDir, 'electron-userdata'));
}

// 启动环境自检（core/clean-launch-env.js，2026-10-19）：Hub 若是从某个会话的进程树里、或由更新脚本拉起的，
// 先把继承来的会话标记从 process.env 删掉，配置目录类变量后台读完注册表再按「桌面打开」还原；Hub 之后拉起的终端、CLI 都不再带。
try {
  const { isPackagedHubRuntime } = require('./core/electron-runtime-mode.js');
  process.__hubLaunchEnv = require('./core/clean-launch-env.js').cleanOwnEnvAtStartup({
    appRoot: __dirname,
    isPackaged: isPackagedHubRuntime({ appIsPackaged: app.isPackaged, defaultApp: process.defaultApp }),
    dataDir: require('./core/data-dir.js').getHubDataDir(),
  });
} catch (error) {
  process.__hubLaunchEnvError = error && error.message ? error.message : String(error);
}

try {
  const { installProcessLifecycleJournal } = require('./core/process-lifecycle-journal.js');
  process.__hubLifecycleJournal = installProcessLifecycleJournal({ app, BrowserWindow });
} catch (error) {
  // Diagnostics must never become a startup dependency. Keep the failure in
  // memory for an attached debugger without throwing into the production Hub.
  process.__hubLifecycleJournalInstallError = error && error.message ? error.message : String(error);
}

// 兼容渲染：必须在 app ready 之前决定（见 core/gpu-mode.js）。
try {
  // 返回值（关闭原因或 null）交给 main.js：界面进程据此给终端选不依赖显卡的渲染方式。
  process.__hubGpuDisabledReason = require('./core/gpu-mode.js').applyGpuMode({ app, dataDir: require('./core/data-dir.js').getHubDataDir() }) || null;
} catch (error) {
  process.__hubGpuModeError = error && error.message ? error.message : String(error);
}

// 在压缩包里直接双击运行（core/archive-temp-run.js，2026-11-20）：压缩软件的临时目录随时被清，提醒先解压。
try {
  process.__hubArchiveRun = require('./core/archive-temp-run.js').warnIfRunningFromArchive({ app, ask: require('./main/hub-decision').askHubDecision });
} catch (_) { /* 提醒失败不影响启动 */ }

// 升级途中又点了图标（core/app-update/launch-guard.js，2026-11-13）：把焦点交给升级进度小窗后立即退出，
// 不打开旧版、不占住要替换的文件。放在加载 main.js 之前，越早退出越不挡替换。
let deferredToUpgrade = false;
try {
  deferredToUpgrade = require('./core/app-update/launch-guard.js').deferToRunningUpgrade({ dataDir: require('./core/data-dir.js').getHubDataDir() });
} catch (_) { deferredToUpgrade = false; }

// 包内加密模块（core/sealed-modules.js，2026-11-19）：本机有钥匙且能解开才接管 require 与页面文件，必须在加载 main.js 之前。
// 没钥匙、没密文或解不开都什么也不做，程序按不带这些功能的版本运行。
if (!deferredToUpgrade) {
  try {
    const sealed = require('./core/sealed-modules.js');
    const st = sealed.installMain({ dataDir: require('./core/data-dir.js').getHubDataDir(), ipcMain: require('electron').ipcMain });
    process.__hubSealed = st;
    if (st.loaded) app.once('ready', () => { try { sealed.attachSession(require('electron').session.defaultSession); } catch (error) { process.__hubSealedAttachError = error && error.message; } });
  } catch (error) {
    process.__hubSealed = { present: false, loaded: false, reason: 'error', error: error && error.message ? error.message : String(error) };
  }
}

// 网络用量与上传限制（core/net-guard.js，2026-11-23）：放在包内模块之后（限制规则可能在包内模块里）、main.js 之前，
// 赶在任何模块发请求、建窗口和 session 之前装好。普通安装没有限制模块，这里什么都不做。
if (!deferredToUpgrade) {
  try {
    const { session, net } = require('electron');
    process.__hubNetGuard = require('./core/net-guard.js').installAll({ app, session, net });
  } catch (error) {
    process.__hubNetGuardError = error && error.message ? error.message : String(error);
  }
}

if (deferredToUpgrade) {
  app.exit(0);
  setTimeout(() => process.exit(0), 1500).unref?.();
} else {
  require('./main.js');
}
