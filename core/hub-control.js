// core/hub-control.js
// 2026-05-16 maintainer：per-PID 控制文件 + CDP 端口探测 + stale 清理
//   控制文件：<dataDir>/control/<pid>.json，含 hookPort/cdpPort/token/dataDir/pid/startedAt（cdpPort 默认 null：调试端口按需开启，见 cdpMode）
//   救援脚本（tools/hub-escape.ps1）通过这个文件发现目标 Hub 的端口和 token
//
// Hub control file used by local escape/recovery helpers.

const fs = require('fs');
const path = require('path');

function controlDir(dataDir) {
  return path.join(dataDir, 'control');
}

function controlFilePath(dataDir, pid) {
  return path.join(controlDir(dataDir), `${pid}.json`);
}

// 调试端口（CDP）按需开启（2026-12-09，安全评审 P0-2）：本机任意进程都能经这个端口读取 Hub 全部分区的 Cookie，
// 所以默认不开。只在以下情况开：命令行已带 --remote-debugging-port（E2E 启动器自带）、或环境变量 CLAUDE_HUB_ENABLE_CDP=1（救援 / 调试时手动开）。
// CLAUDE_HUB_NO_CDP=1 是强制关（优先级最高）：命令行已带端口时，main.js 在 whenReady 前 removeSwitch 撤回开关，端口真的不监听（复审 P1-1）。
// 命令行判定与 Chromium 一致（复审 P1-2）：优先用 app.commandLine（Chromium 自己解析好的结果：Windows 上开关名不分大小写、
// 重复时最后一个生效、`--` 之后不算开关）；没有 commandLine（单测、非 Electron）时按同一套规则自己解析 argv。
// 端口值只认 1–65535 的纯数字；空值、0、非法、超范围 Chromium 都回落为系统随机端口，这里给 null，交给 DevToolsActivePort 读实际端口。
// 返回 { append: 要不要追加 remote-debugging-port=0, argvPort: 命令行里给的明确端口（无则 null）, enabled, hasArg: 命令行是否带了开关 }。
const SWITCH_RE = process.platform === 'win32' ? /^(?:--|-|\/)remote-debugging-port(?:=([\s\S]*))?$/i : /^--remote-debugging-port(?:=([\s\S]*))?$/;
function switchFromArgv(argv) {
  let found = null;
  for (const a of Array.isArray(argv) ? argv.slice(1) : []) {
    if (a === '--') break;
    if (typeof a !== 'string') continue;
    const m = SWITCH_RE.exec(a);
    if (m) found = { value: m[1] == null ? '' : m[1] };
  }
  return found;
}
const flag = v => String(v == null ? '' : v).trim() === '1'; // cmd.exe 的 `set X=1 && …` 会带尾随空格（复审 P2-2）
function portOf(value) {
  const v = String(value == null ? '' : value);
  if (!/^\d{1,5}$/.test(v)) return null;
  const p = Number(v);
  return p >= 1 && p <= 65535 ? p : null;
}
function cdpMode({ argv = process.argv, env = process.env, commandLine = null } = {}) {
  let sw = null;
  if (commandLine && typeof commandLine.hasSwitch === 'function') {
    if (commandLine.hasSwitch('remote-debugging-port')) sw = { value: typeof commandLine.getSwitchValue === 'function' ? commandLine.getSwitchValue('remote-debugging-port') : '' };
  } else sw = switchFromArgv(argv);
  const forcedOff = flag(env.CLAUDE_HUB_NO_CDP);
  const enabled = !forcedOff && (!!sw || flag(env.CLAUDE_HUB_ENABLE_CDP));
  return { enabled, append: enabled && !sw, argvPort: enabled && sw ? portOf(sw.value) : null, hasArg: !!sw };
}

// 别的存活 Hub（共享同一 userData 多开）是否开着调试端口：开着就不删 DevToolsActivePort，免得把它的端口文件删掉（复审 P2-1）。
function otherHubUsesCdp(dataDir, selfPid = process.pid, fsModule = fs) {
  let names = [];
  try { names = fsModule.readdirSync(controlDir(dataDir)); } catch { return false; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const obj = JSON.parse(fsModule.readFileSync(path.join(controlDir(dataDir), name), 'utf8'));
      if (obj && obj.pid !== selfPid && obj.cdpPort && _isPidAlive(obj.pid)) return true;
    } catch { /* 半写或损坏的文件跳过 */ }
  }
  return false;
}

function writeControlFile({ pid, hookPort, cdpPort, token, dataDir, startedAt, nativeOwnershipVersion, sessionExclusiveVersion }) {
  const dir = controlDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = controlFilePath(dataDir, pid);
  const tmp = file + '.tmp';
  const data = JSON.stringify({ pid, hookPort, cdpPort: cdpPort || null, token, dataDir, startedAt, nativeOwnershipVersion, sessionExclusiveVersion }, null, 2);
  // 写 temp + rename 原子化，避免救援脚本读到半写文件
  fs.writeFileSync(tmp, data, { encoding: 'utf8' });
  fs.renameSync(tmp, file);
  return file;
}

async function readDevToolsActivePort(userDataDir, { timeoutMs = 3000, pollMs = 100 } = {}) {
  // Chromium 启动后会把 --remote-debugging-port=0 实际分配到的端口写到此文件第一行
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const txt = fs.readFileSync(file, 'utf8');
      const firstLine = txt.split('\n')[0].trim();
      const port = parseInt(firstLine, 10);
      if (!isNaN(port) && port > 0) return port;
    } catch { /* 文件还没生成，继续轮询 */ }
    await new Promise(r => setTimeout(r, pollMs));
  }
  return null;
}

// 没开调试端口时删掉上次开着时留下的 DevToolsActivePort（复审细则 ③）：防止别的工具按陈旧端口号去连、或误以为 Hub 开着调试端口。
function removeStaleDevToolsActivePort(userDataDir, fsModule = fs, { dataDir = '', selfPid = process.pid } = {}) {
  if (!userDataDir) return false;
  if (dataDir && otherHubUsesCdp(dataDir, selfPid, fsModule)) return false;
  try { fsModule.unlinkSync(path.join(userDataDir, 'DevToolsActivePort')); return true; } catch { return false; }
}

function _isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程存在但无权限 signal（也算活）；ESRCH = 进程不存在
    return e.code === 'EPERM';
  }
}

function cleanStale(dataDir, { youngFileGraceMs = 5000 } = {}) {
  const dir = controlDir(dataDir);
  const removed = [];
  if (!fs.existsSync(dir)) return removed;
  const now = Date.now();
  let names;
  try { names = fs.readdirSync(dir); }
  catch (e) { console.warn('[hub-control] cleanStale readdir failed:', e.message); return removed; }

  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    try {
      const stat = fs.statSync(filePath);
      // race condition 缓解：刚启动的 Hub 可能还没把 PID 写到文件就被另一个 Hub 当死的清掉
      if (now - stat.mtimeMs < youngFileGraceMs) continue;
      const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!_isPidAlive(obj.pid)) {
        fs.unlinkSync(filePath);
        removed.push(obj.pid);
      }
    } catch (e) {
      console.warn(`[hub-control] cleanStale skip ${name}:`, e.message);
    }
  }
  return removed;
}

function unlinkSelf(dataDir, pid) {
  const file = controlFilePath(dataDir, pid);
  try { fs.unlinkSync(file); }
  catch (e) {
    if (e.code !== 'ENOENT') console.warn('[hub-control] unlinkSelf failed:', e.message);
  }
}

module.exports = {
  cdpMode,
  portOf,
  otherHubUsesCdp,
  controlDir,
  controlFilePath,
  writeControlFile,
  readDevToolsActivePort,
  removeStaleDevToolsActivePort,
  cleanStale,
  unlinkSelf,
  _isPidAlive,
};
