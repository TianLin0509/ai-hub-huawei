// tests/helpers/hub-launcher.js
//
// 安全启动隔离 Hub 实例 + CDP 控制 + 优雅关闭。
//
// 铁律（feedback_e2e_pid_whitelist.md / feedback_hub_isolation_env_pitfall.md）：
//   - PID 白名单：spawn 时拿 child.pid，关闭只针对这个 PID + 通过 CDP Browser.close
//   - 严禁 Get-Process electron / 时间窗口 PID 推断
//   - 严禁 Start-Process（不继承 env）；用 child_process.spawn 直接传 env
//   - 隔离数据目录：CLAUDE_HUB_DATA_DIR 必须设
//   - 隔离规范库：CLAUDE_HUB_HOME_DIR 默认落到 dataDir 下，且默认清空
//     DEEPSEEK_API_KEY，防止梦境任务扫描/改写真实 home；需要真实 Key 的专项
//     用例必须通过 extraEnv 显式覆盖。
//
// 用法：
//   const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
//   const hub = await launchIsolatedHub({ dataDir, port });
//   // ...do CDP work via hub.cdpUrl...
//   await gracefulQuit(hub);

const { execFile: execFileCallback, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { promisify } = require('util');

const execFileAsync = promisify(execFileCallback);

const userHome = require('./isolated-user-home');
const HUB_ROOT = path.resolve(__dirname, '..', '..');
const ELECTRON_REL = path.join('node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');

// git worktree 里 node_modules 可能没链或链坏：hub-launcher 只用 Node 内置模块，测试照常加载，
// 但 spawn 一个不存在的 exe 在 Windows 上只表现为「没有 PID」。按 显式环境变量 → 本工作树 → 主仓库 逐级找。
function resolveElectronExe(root = HUB_ROOT, env = process.env) {
  const candidates = [];
  if (env.HUB_TEST_ELECTRON_EXE) candidates.push(env.HUB_TEST_ELECTRON_EXE);
  candidates.push(path.join(root, ELECTRON_REL));
  try {
    // .git 是文件（worktree）时指向 <主仓库>/.git/worktrees/<名>；commondir 指回 <主仓库>/.git
    const dotGit = path.join(root, '.git');
    if (fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (m) {
        const gitDir = path.resolve(root, m[1].trim());
        let common = gitDir;
        try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch {}
        candidates.push(path.join(path.dirname(common), ELECTRON_REL));
      }
    }
  } catch {}
  return candidates.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || path.join(root, ELECTRON_REL);
}

const ELECTRON_EXE = resolveElectronExe();
const PARENT_CONTROL_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_HUB_PORT',
  'CLAUDE_HUB_TOKEN',
  'CLAUDE_HUB_TEAM_TOKEN',
  'CLAUDE_HUB_SESSION_ID',
  'CLAUDE_HUB_NATIVE_PROTOCOL',
  'AI_TEAM_HUB_CALLBACK_URL',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  // 在 Hub 的 Claude 会话里跑测试时，它指向本会话的账号运行目录，带进隔离 Hub 会被判越界、启动失败
  // （2026-10-30）。测试要用就经 extraEnv 显式传，仍须在测试根目录内。
  'CLAUDE_CONFIG_DIR',
  // 开发机会话常带真实工作根 AI_HUB_WORKSPACE_ROOT：传进隔离 Hub 后，PPT 工作目录等落到真实工作根，
  // 读到别的测试留下的素材包、把缓存写进真实目录（2026-12-17）。要测工作根的用例经 extraEnv 显式传。
  'AI_HUB_WORKSPACE_ROOT',
  'AI_HUB_LEGACY_WORKSPACE_ROOTS',
  'AI_HUB_ARTIFACTS_ROOT',
  'HUBH_ANNOUNCE_PASS',
]);

function scrubParentControlEnv(baseEnv = {}) {
  const clean = { ...baseEnv };
  for (const key of Object.keys(clean)) {
    if (PARENT_CONTROL_ENV_KEYS.has(key)
        || key.startsWith('CLAUDE_CODE_')
        || key.startsWith('ARENA_HUB_')) {
      delete clean[key];
    }
  }
  return clean;
}

function _isPathInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// 2026-09-26：测试 Hub 默认「后台窗口」—— 照常渲染，但在屏幕外、不激活、不进任务栏，
// 不会从正在 Hub 里打字的用户手里抢走键盘（见 core/e2e-desktop-sandbox.js）。
// 写 'visible' 的老测试同样按后台跑；真要看着它跑，设 HUB_E2E_SHOW_WINDOWS=1。
const WINDOW_MODES = new Set(['background', 'visible', 'hidden']);
function effectiveWindowMode(windowMode, env = process.env) {
  if (!WINDOW_MODES.has(windowMode)) {
    throw new Error('isolated Hub windowMode must be background, visible or hidden');
  }
  return windowMode === 'visible' && env.HUB_E2E_SHOW_WINDOWS !== '1' ? 'background' : windowMode;
}

function _e2eRoots(baseEnv = process.env) {
  const home = path.resolve(os.homedir());
  const roots = [baseEnv.HUB_E2E_ROOT, baseEnv.MCARD_E2E_ROOT, path.join(home, '.hub-e2e-tmp')]
    .filter(v => typeof v === 'string' && v.trim()).map(v => path.resolve(v));
  return [...new Set(roots)].filter(root => root !== path.parse(root).root && root !== home && !_isPathInside(root, home));
}

function buildIsolatedHubEnv(dataDir, extraEnv = {}, baseEnv = process.env, {
  allowExternalState = false,
  windowMode = 'background',
} = {}) {
  windowMode = effectiveWindowMode(windowMode, baseEnv);
  // 真实订阅专项只复用Claude配置目录，其余状态继续隔离；true保留旧专项的显式全放开语义。
  if (Array.isArray(allowExternalState) && allowExternalState.some(key => key !== 'CLAUDE_CONFIG_DIR')) {
    throw new Error('isolated Hub external-state allowlist only supports CLAUDE_CONFIG_DIR');
  }
  if (allowExternalState != null && typeof allowExternalState !== 'boolean' && !Array.isArray(allowExternalState)) {
    throw new Error('isolated Hub external-state option must be boolean or an allowlist');
  }
  const allExternal = allowExternalState === true;
  const externalClaude = allExternal || Array.isArray(allowExternalState) && allowExternalState.includes('CLAUDE_CONFIG_DIR');
  const resolvedDataDir = path.resolve(dataDir);
  const testRoot = path.dirname(resolvedDataDir);
  const requestedDataDir = extraEnv.CLAUDE_HUB_DATA_DIR;
  const requestedHomeDir = extraEnv.CLAUDE_HUB_HOME_DIR;
  const requestedAgentLeagueDir = extraEnv.XRESEARCH_AGENT_LEAGUE_DIR;
  const requestedStudyDir = extraEnv.AGENT_STUDY_DIR;
  const requestedWritingRoot = extraEnv.CLAUDE_HUB_WRITING_ROOT;
  const requestedWritingSkills = extraEnv.CLAUDE_HUB_WRITING_SKILLS_DIR || extraEnv.CLAUDE_HUB_VOICE_DIR;
  const requestedCodexHome = extraEnv.CODEX_HOME;
  const requestedClaudeConfigDir = extraEnv.CLAUDE_CONFIG_DIR;
  const requestedKey = extraEnv.DEEPSEEK_API_KEY;
  if (!allExternal) {
    const tempRoot = path.resolve(os.tmpdir());
    // 卡片成员的镜像用户目录要求 Hub 数据目录与用户目录同盘、且不在 AppData 里（core/member-card-serve.js），
    // 系统临时目录（%USERPROFILE%\AppData\Local\Temp 或别的盘）两条都可能不满足，真机测卡片时数据目录要放在 e2e 专用根下。
    // 专用根：HUB_E2E_ROOT / MCARD_E2E_ROOT 指定的目录，或默认的 ~/.hub-e2e-tmp；根本身不能是用户目录、盘根或其上级（防误把整个用户目录当测试区）。
    const e2eRoots = _e2eRoots(baseEnv);
    const inTemp = resolvedDataDir !== tempRoot && _isPathInside(tempRoot, resolvedDataDir);
    const inE2e = e2eRoots.some(root => resolvedDataDir !== root && _isPathInside(root, resolvedDataDir));
    if (!inTemp && !inE2e) {
      throw new Error('isolated Hub requires dataDir inside a dedicated OS temp subdirectory (or the e2e root ~/.hub-e2e-tmp / HUB_E2E_ROOT)');
    }
    if (requestedDataDir && path.resolve(requestedDataDir) !== resolvedDataDir) {
      throw new Error('isolated Hub forbids overriding CLAUDE_HUB_DATA_DIR');
    }
    if (requestedHomeDir && !_isPathInside(testRoot, requestedHomeDir)) {
      throw new Error('isolated Hub requires CLAUDE_HUB_HOME_DIR inside the test root');
    }
    if (requestedAgentLeagueDir && !_isPathInside(testRoot, requestedAgentLeagueDir)) {
      throw new Error('isolated Hub requires XRESEARCH_AGENT_LEAGUE_DIR inside the test root');
    }
    if (requestedStudyDir && !_isPathInside(testRoot, requestedStudyDir)) {
      throw new Error('isolated Hub requires AGENT_STUDY_DIR inside the test root');
    }
    if (requestedWritingRoot && !_isPathInside(testRoot, requestedWritingRoot)) {
      throw new Error('isolated Hub requires CLAUDE_HUB_WRITING_ROOT inside the test root');
    }
    if (requestedWritingSkills && !_isPathInside(testRoot, requestedWritingSkills)) {
      throw new Error('isolated Hub requires writing skill dirs inside the test root');
    }
    if (requestedCodexHome && !_isPathInside(testRoot, requestedCodexHome)) {
      throw new Error('isolated Hub requires CODEX_HOME inside the test root');
    }
    if (!externalClaude && requestedClaudeConfigDir && !_isPathInside(testRoot, requestedClaudeConfigDir)) {
      throw new Error('isolated Hub requires CLAUDE_CONFIG_DIR inside the test root');
    }
    if (requestedKey) throw new Error('isolated Hub forbids a non-empty DEEPSEEK_API_KEY');
  }
  userHome.assertNoLoginInside(resolvedDataDir);
  if (allExternal && requestedDataDir && path.resolve(requestedDataDir) !== resolvedDataDir) userHome.assertNoLoginInside(requestedDataDir); // 实际生效的是它
  const cleanBaseEnv = userHome.dropAccountEnv(scrubParentControlEnv(baseEnv));
  const safeExtraEnv = { ...extraEnv };
  delete safeExtraEnv.CLAUDE_HUB_DATA_DIR;
  delete safeExtraEnv.CLAUDE_HUB_HOME_DIR;
  delete safeExtraEnv.DEEPSEEK_API_KEY;
  delete safeExtraEnv.XRESEARCH_AGENT_LEAGUE_DIR;
  delete safeExtraEnv.AGENT_STUDY_DIR;
  delete safeExtraEnv.CLAUDE_HUB_E2E_WINDOW_MODE;
  const env = {
    ...cleanBaseEnv,
    ...safeExtraEnv,
    CLAUDE_HUB_DATA_DIR: allExternal && requestedDataDir ? requestedDataDir : resolvedDataDir,
    CLAUDE_HUB_HOME_DIR: requestedHomeDir || path.join(resolvedDataDir, 'isolated-home'),
    XRESEARCH_AGENT_LEAGUE_DIR: requestedAgentLeagueDir || path.join(resolvedDataDir, 'agent-league'),
    // 2026-09-08：学习任务的产物目录也必须隔离。合并位撞到过 —— 测试 Hub 起来后
    // 自动开了学习任务，真的往 C:\Workspace\AIgent-study 写了新文件。
    AGENT_STUDY_DIR: requestedStudyDir || path.join(resolvedDataDir, 'agent-study'),
    // 2026-09-30：写作 Tab 会在写作根目录新建篇目、在文风 skill 里写回确认。
    // 默认写作根指向用户真实的写作工坊，测试实例必须圈进临时目录；
    // 文风 skill 默认跟 CLAUDE_HUB_HOME_DIR 走，上面已经隔离。
    CLAUDE_HUB_WRITING_ROOT: requestedWritingRoot || path.join(resolvedDataDir, 'writing'),
    // 2026-10-15：无线页常驻助理会读本机 wireless-sim 接入包、派会话，并能跑真实合并脚本推送阿里云。
    // 测试实例默认不定时检查、接入包目录圈进临时目录；要测它的用例显式传 CLAUDE_HUB_WIRELESS_HOME。
    CLAUDE_HUB_WIRELESS_TIMER: safeExtraEnv.CLAUDE_HUB_WIRELESS_TIMER || '0',
    CLAUDE_HUB_WIRELESS_HOME: safeExtraEnv.CLAUDE_HUB_WIRELESS_HOME || path.join(resolvedDataDir, 'wireless-home'),
    DEEPSEEK_API_KEY: allExternal && requestedKey ? requestedKey : '',
    CLAUDE_HUB_E2E_WINDOW_MODE: windowMode,
  };
  if (windowMode === 'hidden') env.CLAUDE_HUB_E2E = '1';
  // 2026-12-15（总负责人 #1737）：测试实例默认关掉内源下载记账与两项历史补记，防止升级验收、冒烟里的老版本 Hub
  // 用测试机上的内源登录去记下载量 / 浏览量。要测记账本身的用例在 extraEnv 里显式传（传空串即按产品默认）。
  for (const k of ['AI_HUB_OPENX_RECORD', 'AI_HUB_OPENX_HISTORY_BACKFILL', 'AI_HUB_OPENX_COMPONENT_BACKFILL']) {
    if (!Object.prototype.hasOwnProperty.call(extraEnv, k)) env[k] = '0';
  }
  // 2026-12-23：全新数据目录打开启动窗口会自动领免费模型 key，用这台电脑的 w3 免密登录真领到过两把（隔离测试不放 key）。
  // 默认把领取指到没人听的本机地址；main.js 的钩子只在「隔离临时目录 + 测试实例」里认它，后台、可见窗口没有 CLAUDE_HUB_E2E，所以一并声明。
  if (!Object.prototype.hasOwnProperty.call(extraEnv, 'AI_HUB_TEST_FREE_CLAIM_GATEWAY')) env.AI_HUB_TEST_FREE_CLAIM_GATEWAY = 'http://127.0.0.1:9/';
  if (!Object.prototype.hasOwnProperty.call(extraEnv, 'AI_HUB_W3_TEST_HOOKS')) env.AI_HUB_W3_TEST_HOOKS = '1';
  // 2026-11-16：后台/隐藏实例触发更新替换时，替换脚本另开的升级进度小窗（core/app-update/progress-ui.js，置顶）会弹到桌面。
  // 非可见模式默认关掉它；调用方在 extraEnv 里显式传了 AI_HUB_UPDATE_PROGRESS_UI 就照传的来。
  if (windowMode !== 'visible' && !Object.prototype.hasOwnProperty.call(extraEnv, 'AI_HUB_UPDATE_PROGRESS_UI')) env.AI_HUB_UPDATE_PROGRESS_UI = '0';
  // 2026-09-25 起 Claude / Codex 默认跑 PTY。带原生协议夹具的用例测的就是原生后端，
  // 这里替它们打开回退开关；显式传了 CLAUDE_HUB_AGENT_RUNTIME 的以调用方为准。
  if (!safeExtraEnv.CLAUDE_HUB_AGENT_RUNTIME
      && (safeExtraEnv.CLAUDE_HUB_CODEX_APP_SERVER_FIXTURE || safeExtraEnv.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE)) {
    env.CLAUDE_HUB_AGENT_RUNTIME = 'native';
  }
  // 用户目录默认圈进测试根；allowExternalState 也不例外，唯一例外见 isolated-user-home.js 的 grantCodeAgentLogin。
  return userHome.applyUserHome(env, { dataDir: resolvedDataDir, extraEnv });
}

function _waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function _httpGetJson(url, timeoutMs = 1500) {
  return require('./cdp-http').requestCdpHttp(http, url, timeoutMs)
    .then(response => JSON.parse(response.body)).catch(() => null);
}

// shouldStop：进程已退出或 spawn 出错时立刻放弃，不白等到超时（启动即崩时每次省 90 秒）
async function _waitForCDP(port, timeoutMs = 30000, shouldStop = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !shouldStop()) {
    const ver = await _httpGetJson(`http://127.0.0.1:${port}/json/version`);
    if (ver && ver.webSocketDebuggerUrl) return ver;
    await _waitMs(300);
  }
  return null;
}

function _httpCloseTarget(url, timeoutMs = 1500) {
  return require('./cdp-http').requestCdpHttp(http, url, timeoutMs)
    .then(response => response.statusCode >= 200 && response.statusCode < 300);
}

// 发版冒烟在忙机器上跑（预检、其他会话同时占满 CPU）时，收尾和端口归属查询会慢几倍：
// HUB_TEST_TIMEOUT_SCALE 只放宽收尾等待和端口归属查询的上限，判定条件不变。
const TIMEOUT_SCALE = Math.min(5, Math.max(1, Number(process.env.HUB_TEST_TIMEOUT_SCALE) || 1));

async function _verifyCdpPortOwner(port, expectedPid, execFile = execFileAsync, onDiagnostic = null) {
  const numericPort = Number(port);
  const numericPid = Number(expectedPid);
  const diagnostic = typeof onDiagnostic === 'function' ? { port: numericPort, expectedPid: numericPid, queries: [] } : null;
  const finish = (verified, outcome) => {
    if (!diagnostic) return verified;
    diagnostic.verified = verified; diagnostic.outcome = outcome;
    // Diagnostics must never relax verification or prevent the existing cleanup.
    try { if (typeof onDiagnostic === 'function') onDiagnostic(diagnostic); } catch {}
    return verified;
  };
  const queryFailed = (query, error) => {
    if (!query) return;
    try {
    query.elapsedMs = Math.max(0, Date.now() - query.startedAt);
    query.outcome = 'query-failed';
    // execFile.message may embed the command, stdout and unrelated ports. Only
    // retain structured execution status; never attach raw command output.
    query.error = { name: error?.name || 'Error', code: error?.code ?? null,
      exitCode: Number.isInteger(error?.code) ? error.code : null,
      signal: error?.signal || null, killed: error?.killed === true,
      timedOut: error?.code === 'ETIMEDOUT' || error?.timedOut === true
        || (error?.killed === true && query.elapsedMs >= query.timeoutMs && error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') };
    } catch { query.diagnosticError = 'Query error metadata unavailable'; }
  };
  const queried = (query, owners) => {
    if (!query) return;
    query.elapsedMs = Math.max(0, Date.now() - query.startedAt);
    query.owners = [...new Set(owners.filter(pid => pid > 0))];
    query.outcome = owners.includes(numericPid) ? 'matched' : query.owners.length ? 'pid-mismatch' : 'no-listener';
  };
  if (!Number.isInteger(numericPort) || numericPort <= 0
      || !Number.isInteger(numericPid) || numericPid <= 0) return finish(false, 'invalid-arguments');
  if (process.platform !== 'win32') return finish(false, 'unsupported-platform');
  // netstat is substantially faster and less prone to transient CIM provider
  // stalls than Get-NetTCPConnection on a machine with many short-lived E2E
  // Electron processes. Parse only LISTENING rows for this exact local port.
  const netstatQuery = diagnostic ? { method: 'netstat', startedAt: Date.now(), timeoutMs: 3000 * TIMEOUT_SCALE, owners: [] } : null;
  if (diagnostic) diagnostic.queries.push(netstatQuery);
  try {
    const result = await execFile('netstat.exe', ['-ano', '-p', 'TCP'], {
      windowsHide: true,
      timeout: 3000 * TIMEOUT_SCALE,
      maxBuffer: 2 * 1024 * 1024,
    });
    const owners = String(result && result.stdout || '')
      .split(/\r?\n/)
      .map(line => line.trim().split(/\s+/))
      .filter(parts => parts.length >= 5
        && String(parts[0]).toUpperCase() === 'TCP'
        && String(parts[1]).endsWith(`:${numericPort}`)
        && String(parts[3]).toUpperCase() === 'LISTENING')
      .map(parts => Number(parts[parts.length - 1]))
      .filter(Number.isInteger);
    queried(netstatQuery, owners);
    if (owners.length > 0) return finish(owners.includes(numericPid), owners.includes(numericPid) ? 'matched' : 'pid-mismatch');
  } catch (error) { queryFailed(netstatQuery, error); }

  const script = [
    "$ErrorActionPreference='Stop'",
    `$owners = @(Get-NetTCPConnection -State Listen -LocalPort ${numericPort} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)`,
    "[Console]::Out.Write(($owners -join ','))",
  ].join('; ');
  const powershellQuery = diagnostic ? { method: 'powershell', startedAt: Date.now(), timeoutMs: 5000 * TIMEOUT_SCALE, owners: [] } : null;
  if (diagnostic) diagnostic.queries.push(powershellQuery);
  try {
    const result = await execFile('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ], { windowsHide: true, timeout: 5000 * TIMEOUT_SCALE, maxBuffer: 64 * 1024 });
    const owners = String(result && result.stdout || '')
      .split(',')
      .map(value => Number(value.trim()))
      .filter(Number.isInteger);
    queried(powershellQuery, owners);
    return finish(owners.includes(numericPid), owners.includes(numericPid) ? 'matched' : owners.some(pid => pid > 0) ? 'pid-mismatch' : 'no-listener');
  } catch (error) {
    queryFailed(powershellQuery, error);
    return finish(false, 'query-failed');
  }
}

async function _waitForCdpPortOwner(port, expectedPid, timeoutMs = 1500, verify = _verifyCdpPortOwner, onDiagnostic = null) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  do {
    if (await (onDiagnostic ? verify(port, expectedPid, undefined, onDiagnostic) : verify(port, expectedPid))) return true;
    if (Date.now() >= deadline) break;
    await _waitMs(100);
  } while (true);
  return false;
}

async function _terminateSpawnedChild(child, { termWaitMs = 2000, killWaitMs = 1200 } = {}) {
  if (!child || child.exitCode != null || child.signalCode != null) {
    return { exited: true, forced: false };
  }
  let termSent = false;
  try { termSent = child.kill('SIGTERM') === true; } catch {}
  const termDeadline = Date.now() + termWaitMs;
  while (Date.now() < termDeadline && child.exitCode == null && child.signalCode == null) {
    await _waitMs(100);
  }
  if (child.exitCode != null || child.signalCode != null) {
    return { exited: true, forced: true, termSent };
  }
  let killSent = false;
  try { killSent = child.kill('SIGKILL') === true; } catch {}
  const killDeadline = Date.now() + killWaitMs;
  while (Date.now() < killDeadline && child.exitCode == null && child.signalCode == null) {
    await _waitMs(100);
  }
  return {
    exited: child.exitCode != null || child.signalCode != null,
    forced: true,
    termSent,
    killSent,
  };
}

// 钩子不生效的实例（数据目录不在系统临时目录等）：领取会走真的。先写成「已退出 w3」，产品见到就不起 Edge、直接回「没登录」。
// 用例自己带了 w3 状态文件的不动。返回 'hook'（假领取生效）/ 'paused'（已写成退出）/ 'own'（用例自己的）。
function guardFreeClaim(env) {
  const dataDir = env.CLAUDE_HUB_DATA_DIR;
  const hooks = require('../../core/w3-login/test-isolation').w3TestHooksEnabled({ dataDir, env, tempDir: env.TEMP || env.TMP || os.tmpdir(), home: env.USERPROFILE || env.HOME || os.homedir() });
  if (hooks && /^http:\/\/127\.0\.0\.1:\d+\//.test(env.AI_HUB_TEST_FREE_CLAIM_GATEWAY || '')) return 'hook';
  const file = path.join(dataDir, 'w3-login', 'state.json');
  if (fs.existsSync(file)) return 'own';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ paused: true }));
  return 'paused';
}

async function launchIsolatedHub({
  dataDir,
  port,
  label = 'hub',
  extraEnv = {},
  executablePath = ELECTRON_EXE,
  allowExternalState = false,
  windowMode = 'background',
  entryPath = HUB_ROOT,
  extraArgs = [],
  // 启动时的工作目录（默认程序目录）；测试「从异常工作目录拉起」时改（tests/e2e-relaunch-clean-env-cdp.js）。
  cwd = HUB_ROOT,
} = {}) {
  if (!dataDir) throw new Error('dataDir required');
  if (!port) throw new Error('port required');
  windowMode = effectiveWindowMode(windowMode);

  const env = buildIsolatedHubEnv(dataDir, extraEnv, process.env, {
    allowExternalState,
    windowMode,
  });
  fs.mkdirSync(env.CLAUDE_HUB_DATA_DIR, { recursive: true });
  for (const dir of new Set([env.USERPROFILE, env.HOME])) fs.mkdirSync(dir, { recursive: true });
  guardFreeClaim(env);
  if (env.CODEX_HOME && !allowExternalState) fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  const accountScope = { testRoot: userHome.accountRoot(env.CLAUDE_HUB_DATA_DIR), hubRoot: HUB_ROOT, app: { entryPath: path.resolve(entryPath), executablePath: path.resolve(executablePath) },
    legacy: path.resolve(entryPath) !== HUB_ROOT || path.resolve(executablePath) !== path.resolve(ELECTRON_EXE) };
  userHome.guardAntigravity(env, accountScope);
  if (accountScope.legacy && !env.AI_HUB_ANTIGRAVITY_COMMAND) env.AI_HUB_ANTIGRAVITY_COMMAND = path.join(accountScope.testRoot, 'no-real-antigravity', 'agy.exe');
  userHome.assertAccountHomesInside(env, accountScope);
  const isolatedHomeDir = env.CLAUDE_HUB_HOME_DIR;
  fs.mkdirSync(isolatedHomeDir, { recursive: true });
  // main-bootstrap.js 会把 Electron userData 切到这个子目录；Chromium 在目录不存在时
  // 偶发无法写 DevToolsActivePort，表现为 CDP 已监听但 renderer 永远不响应。
  fs.mkdirSync(path.join(env.CLAUDE_HUB_DATA_DIR, 'electron-userdata'), { recursive: true });

  // extraArgs：诊断用的额外 Electron/Chromium 开关（如 --js-flags=...），不得含 --user-data-dir。
  if (!Array.isArray(extraArgs) || extraArgs.some(a => typeof a !== 'string' || /^--user-data-dir(?:=|$)/i.test(a))) {
    throw new Error('extraArgs must be strings and must not override --user-data-dir');
  }
  // 显式指定隔离的 --user-data-dir（与 main-bootstrap 切换的目录一致；2026-11-28 事故后加，防止任何情况下落到默认的生产 userData）。
  const args = [entryPath, `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(env.CLAUDE_HUB_DATA_DIR, 'electron-userdata')}`, ...extraArgs];
  // 关键：spawn 立即拿 PID，detached:false 让 child 跟随 parent 退出
  const child = spawn(executablePath, args, {
    env,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let spawnError = null;
  child.on('error', (error) => { spawnError = error; });

  const pid = child.pid;
  if (!pid) {
    // error 事件异步到达；等一拍拿到真实错误码（多为 ENOENT：exe 或 cwd 不存在）
    await new Promise(r => setImmediate(r));
    const exists = p => { try { fs.statSync(p); return 'yes'; } catch { return 'NO'; } };
    throw new Error(`[${label}] spawn failed, no PID: ${spawnError ? (spawnError.code || spawnError.message) : 'unknown'}`
      + ` | exe=${executablePath} (exists=${exists(executablePath)}) | cwd=${cwd} (exists=${exists(cwd)})`
      + ' | 工作树缺 node_modules 时可链到主仓库，或设 HUB_TEST_ELECTRON_EXE');
  }
  // Test Hubs yield the CPU to the person using the production Hub. Children
  // (renderers, CLI fixtures) inherit a below-normal priority class on Windows.
  if (process.env.HUB_TEST_PRIORITY !== 'normal' && os.constants.priority) {
    try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  }

  // 收尾防孤儿（#563/#567）：Hub 退出后先按隔离数据目录里登记的 serve token 收（零误杀），再按关闭前的进程树快照兜底。
  const hubDataDir = env.CLAUDE_HUB_DATA_DIR;
  const reapEnabled = process.platform === 'win32' && process.env.HUB_TEST_REAP !== '0';
  let treeSnap = null;
  const snapshot = () => { if (reapEnabled && !exited) treeSnap = require('./pid-tree').snapshotTree(pid); return treeSnap; };
  const reap = () => {
    if (!reapEnabled) return { tokens: null, tree: null };
    const t = require('./pid-tree');
    return { tokens: t.reapServeTokens(hubDataDir), tree: t.reapSnapshot(treeSnap && treeSnap.kids) };
  };
  const failReap = async () => { snapshot(); return null; };

  const logLines = [];
  child.stdout?.on('data', d => {
    const s = d.toString();
    logLines.push(...s.split(/\r?\n/).filter(Boolean));
    if (logLines.length > 500) logLines.splice(0, logLines.length - 500);
  });
  child.stderr?.on('data', d => {
    const s = d.toString();
    logLines.push(...s.split(/\r?\n/).filter(Boolean));
    if (logLines.length > 500) logLines.splice(0, logLines.length - 500);
  });

  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  child.on('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal || null;
  });

  // 等 CDP ready（最长 90s：发版机同时跑多个任务时，冷启动超过 30s 是常态）
  const ver = await _waitForCDP(port, 90000, () => !!spawnError || exited);
  if (spawnError || exited) {
    if (!exited) await failReap();
    const termination = exited ? null : await _terminateSpawnedChild(child);
    const err = new Error(`[${label}] hub exited before CDP ready (code=${exitCode}, signal=${exitSignal || 'none'}): ${spawnError ? spawnError.message : 'early exit'}`);
    err.logTail = logLines.slice(-30).join('\n');
    if (termination) err.termination = termination;
    err.reap = reap();
    throw err;
  }
  if (!ver) {
    await failReap();
    const termination = await _terminateSpawnedChild(child);
    // 端口被别的进程（如继承了监听句柄的孤儿 serve）占着时，Hub 绑不上 CDP 也不会退出：把占用者写进报错（#563）。
    const occupant = (require('./port-guard').describeOccupant(port) || []).filter(o => o.pid !== pid);
    const err = new Error(`[${label}] CDP not ready within 90s` + (occupant.length
      ? `；端口 ${port} 被占：${occupant.map(o => `${o.pid} ${o.name}${o.cmd ? ' ' + o.cmd.slice(0, 80) : ''}`).join('；')}` : ''));
    err.logTail = logLines.slice(-30).join('\n');
    err.termination = termination;
    err.portOccupant = occupant;
    err.reap = reap();
    throw err;
  }
  const identityVerified = await _waitForCdpPortOwner(port, pid, 15000 * TIMEOUT_SCALE); // 机器满载时 netstat 单次就要几秒
  if (!identityVerified) {
    // 再查一次并把实际看到的占用者写进报错：区分「端口被别的进程占了」和「查询本身超时」
    let seen = null;
    await _verifyCdpPortOwner(port, pid, undefined, d => { seen = d; }).catch(() => {});
    await failReap();
    const termination = await _terminateSpawnedChild(child);
    const detail = seen ? ' (' + (seen.queries || []).map(q => `${q.method}:${q.outcome}${q.owners && q.owners.length ? '=' + q.owners.join('/') : ''}${q.elapsedMs != null ? '@' + q.elapsedMs + 'ms' : ''}`).join(', ') + ')' : '';
    const err = new Error(`[${label}] CDP port ${port} is not owned by spawned PID ${pid}; refusing to attach${detail}`);
    err.logTail = logLines.slice(-30).join('\n');
    err.termination = termination;
    err.reap = reap();
    throw err;
  }

  return {
    pid,
    port,
    label,
    dataDir,
    isolatedDataDir: allowExternalState === true ? null : env.CLAUDE_HUB_DATA_DIR,
    executablePath,
    windowMode,
    cdpUrl: ver.webSocketDebuggerUrl,
    cdpHttpBase: `http://127.0.0.1:${port}`,
    child,
    log: () => logLines.slice(),
    isAlive: () => !exited,
    exitCode: () => exitCode,
    exitSignal: () => exitSignal,
    spawnError: () => spawnError,
    identityVerified,
    snapshot, // 关闭前拍进程树快照（gracefulQuit 自动调）
    reap, // Hub 退出后按 token、再按快照收掉遗留（gracefulQuit 自动调）
  };
}

function hubHasExited(hub) {
  return !!hub && (
    (typeof hub.isAlive === 'function' && !hub.isAlive())
    || (hub.child && hub.child.exitCode != null)
    || (hub.child && hub.child.signalCode != null)
  );
}

function requireCleanHubExit(hub, { forced = false } = {}) {
  const code = typeof hub.exitCode === 'function' ? hub.exitCode() : hub.child && hub.child.exitCode;
  const signal = typeof hub.exitSignal === 'function' ? hub.exitSignal() : hub.child && hub.child.signalCode;
  if (!forced && code === 0 && !signal) return { code, signal: null, forced: false };

  const details = `code=${code == null ? 'null' : code}, signal=${signal || 'none'}, forced=${forced}`;
  const error = new Error(`[${hub.label || 'hub'}] Hub did not exit cleanly (${details})`);
  error.exitCode = code;
  error.signal = signal || null;
  error.forced = forced;
  error.logTail = typeof hub.log === 'function' ? hub.log().slice(-40).join('\n') : '';
  throw error;
}

function _assertCleanHubExit(hub, context) {
  const spawnError = hub.spawnError && hub.spawnError();
  const exitCode = hub.exitCode ? hub.exitCode() : hub.child && hub.child.exitCode;
  const exitSignal = hub.exitSignal ? hub.exitSignal() : hub.child && hub.child.signalCode;
  if (spawnError || exitCode !== 0 || exitSignal) {
    const detail = spawnError ? spawnError.message : `code=${exitCode}, signal=${exitSignal || 'none'}`;
    const error = new Error(`[${hub.label || 'hub'}] ${context}: ${detail}`);
    error.logTail = hub.log ? hub.log().slice(-30).join('\n') : '';
    throw error;
  }
  return { exitCode, exitSignal: exitSignal || null, forced: false };
}

// 通过已验证属于本次 spawn PID 的 CDP 页面优雅关闭。任何强制终止、非零
// 退出或身份丢失都作为测试失败上抛，不能把 crash/残留伪装成 PASS。
// Production shutdown deliberately allows SessionManager up to 15s to drain
// node-pty callbacks safely. The verifier must wait longer than that contract;
// an 8s test timeout otherwise force-kills a healthy stress run mid-drain and
// reports the harness timeout as a product crash.
// 不管退出成功与否，Hub 退出后都收掉它留下的 serve（孤儿 codeagentcli serve 会继承调试端口的监听句柄，#563）。
async function gracefulQuit(hub, options = {}) {
  try { if (hub && typeof hub.snapshot === 'function' && hub.isAlive && hub.isAlive()) hub.snapshot(); } catch { /* 兜底而已 */ }
  try { return await _gracefulQuit(hub, options); }
  finally { reapAfterExit(hub); }
}
function reapAfterExit(hub) {
  if (!hub || typeof hub.reap !== 'function' || (hub.isAlive && hub.isAlive())) return null;
  const result = hub.reap();
  hub.reapResult = result;
  const tokenLeft = result.tokens && result.tokens.tokens ? result.tokens.tokens : 0;
  const treeKilled = result.tree ? result.tree.killed : 0;
  if (tokenLeft || treeKilled || (result.tokens && result.tokens.error) || (result.tree && result.tree.errors.length)) {
    console.warn(`[${hub.label || 'hub'}] 收尾：登记 token ${tokenLeft} 个（仍在 ${(result.tokens.left || []).length} 个${result.tokens.error ? '，' + result.tokens.error : ''}）；`
      + `进程树兜底结束 ${treeKilled} 个${result.tree && result.tree.left.length ? '：' + result.tree.left.map(p => p.pid + ' ' + p.name).join('、') : ''}`);
  }
  return result;
}

async function _gracefulQuit(hub, { timeoutMs = 20_000 * TIMEOUT_SCALE, allowAlreadyExited = false, captureDiagnostics = false } = {}) {
  if (!hub) return { exitCode: null, exitSignal: null, forced: false };
  if (!hub.isAlive || !hub.isAlive()) {
    const cleanExit = _assertCleanHubExit(hub, 'exited before teardown');
    if (allowAlreadyExited) return cleanExit;
    const error = new Error(`[${hub.label || 'hub'}] exited before teardown was requested`);
    error.exit = cleanExit;
    throw error;
  }
  const ownerChecks = captureDiagnostics ? [] : null;
  if (!hub.identityVerified || !await (captureDiagnostics
    ? _waitForCdpPortOwner(hub.port, hub.pid, 8000 * TIMEOUT_SCALE, _verifyCdpPortOwner, evidence => ownerChecks.push(evidence))
    : _waitForCdpPortOwner(hub.port, hub.pid, 8000 * TIMEOUT_SCALE))) {
    // The CDP listener can disappear a fraction before Electron emits `exit`.
    // Never attach to or close an unverified port, but allow the exact spawned
    // child a short window to finish a clean shutdown on its own.
    const exitDeadline = Date.now() + 1000;
    while (Date.now() < exitDeadline && hub.isAlive()) await _waitMs(100);
    if (!hub.isAlive()) return _assertCleanHubExit(hub, 'clean exit while CDP listener closed');
    const snapshotChild = () => {
      if (!captureDiagnostics) return null;
      try { return { spawnedPid: hub.child?.pid ?? null, reportedAlive: hub.isAlive(),
      childExitCode: hub.child?.exitCode ?? null, childSignal: hub.child?.signalCode ?? null,
      observedExitCode: typeof hub.exitCode === 'function' ? hub.exitCode() : null,
      observedExitSignal: typeof hub.exitSignal === 'function' ? hub.exitSignal() : null,
      killed: hub.child?.killed === true }; }
      catch { return { diagnosticError: 'Child snapshot unavailable' }; }
    };
    const beforeTermination = snapshotChild();
    const termination = await _terminateSpawnedChild(hub.child);
    if (!captureDiagnostics) {
      const error = new Error(`[${hub.label || 'hub'}] CDP identity changed; refused to close an unverified target`);
      error.termination = termination;
      throw error;
    }
    const diagnostic = { port: hub.port, expectedPid: hub.pid, initialIdentityVerified: hub.identityVerified === true,
      outcome: ownerChecks.at(-1)?.outcome || 'initial-identity-unverified', checks: ownerChecks };
    const childState = { beforeTermination, afterTermination: snapshotChild() };
    let serialized;
    try { serialized = JSON.stringify({ ...diagnostic, childState }); }
    catch { serialized = '{"diagnosticError":"Diagnostic serialization unavailable"}'; }
    const error = new Error(`[${hub.label || 'hub'}] CDP listener owner verification failed (${diagnostic.outcome}); refused CDP close on an unverified port; diagnostics=${serialized}`);
    error.cdpOwnershipDiagnostics = diagnostic;
    error.childState = childState;
    error.termination = termination;
    throw error;
  }

  let closeError = null;
  try {
    const targets = await _httpGetJson(`${hub.cdpHttpBase}/json/list`);
    if (!Array.isArray(targets)) throw new Error('CDP target list unavailable');
    const page = targets.find(target => target.type === 'page' && /renderer[\\/]index\.html/i.test(target.url || ''))
      || targets.find(target => target.type === 'page');
    if (!page) throw new Error('Hub page target unavailable');
    const closed = await _httpCloseTarget(`${hub.cdpHttpBase}/json/close/${encodeURIComponent(page.id)}`);
    if (!closed) throw new Error('CDP close endpoint rejected the Hub page');
  } catch (error) {
    closeError = error;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!hub.isAlive()) {
      const cleanExit = _assertCleanHubExit(hub, 'unclean exit during teardown');
      if (closeError) {
        const error = new Error('CDP close failed before clean Hub exit: ' + closeError.message);
        error.exit = cleanExit;
        throw error;
      }
      _recordRealHubRun(hub);
      return cleanExit;
    }
    await _waitMs(200);
  }

  const termination = await _terminateSpawnedChild(hub.child);
  const error = new Error(`[${hub.label || 'hub'}] graceful teardown timed out${closeError ? `: ${closeError.message}` : ''}`);
  error.termination = termination;
  error.logTail = hub.log ? hub.log().slice(-30).join('\n') : '';
  throw error;
}

// Evidence for the commit guard (~/.claude/scripts/unified_bash_guard.py): a
// real isolated Hub was launched, driven over CDP and shut down cleanly.
function _recordRealHubRun(hub) {
  try {
    fs.writeFileSync(path.join(os.tmpdir(), '.e2e-tested'), JSON.stringify({
      ts: Date.now() / 1000, tool: 'hub-launcher', label: hub.label || 'hub', windowMode: hub.windowMode || null,
    }));
  } catch {}
}

// 列出 CDP 上所有 page targets（用于挑选 main window 来 attach）
async function listCdpTargets(hub) {
  if (!hub || !hub.identityVerified || !hub.isAlive()
      || !await _verifyCdpPortOwner(hub.port, hub.pid)) {
    throw new Error('refusing to list CDP targets for an unverified Hub instance');
  }
  return await _httpGetJson(`${hub.cdpHttpBase}/json/list`) || [];
}

module.exports = {
  reapAfterExit,
  buildIsolatedHubEnv,
  guardFreeClaim,
  _e2eRoots,
  scrubParentControlEnv,
  launchIsolatedHub,
  gracefulQuit,
  listCdpTargets,
  _terminateSpawnedChild,
  _verifyCdpPortOwner,
  _waitForCdpPortOwner,
  _waitMs,  // 给 e2e 用
  _waitForCDP,
  resolveElectronExe,
  _private: {
    hubHasExited,
    requireCleanHubExit,
  },
};
