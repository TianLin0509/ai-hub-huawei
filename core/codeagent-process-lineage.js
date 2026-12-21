'use strict';

// 核验 CodeAgent PTY 会话 hook 回调对应的真实 CLI 进程归属（#2847）。
//
// 绿区真机实测（CodeAgent 1.2615.02.05，2026-12-20）：
//   - payload.process_id 是对话 UUID（与 session_id 相同），并非系统 PID；
//   - 但 hook 脚本本身（session-hub-hook.js / .ps1 / .py）在发 HTTP 请求期间保持存活，
//     其进程号通过 X-Hub-Hook-Pid 传给 Hub；
//   - 从 hookPid 沿父进程链向上剥掉 hook 外壳（powershell / bash / sh / cmd / conhost）即命中触发本次 hook 的
//     真实 CodeAgent CLI 进程（owner），再核验 owner 是否为本 PTY 直接拉起的顶层 CLI（中间仅允许 .bat/.cmd 的
//     cmd.exe 与 *-launcher.exe，拒绝 -p/--print 与嵌套子进程）。
//
// 仅在「CodeAgent PTY 收到不同 session_id 的 session-start / prompt」时按需调用；
// 正常同会话 hook 100% 同步返回，不触发任何进程查询。

const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 4500;
const DEFAULT_MAX_HOPS = 14;
const PRINT_FLAG_RE = /(?:^|\s)(?:-p|--print)(?:\s|$|=)/i;
const LAUNCHER_EXE_RE = /^(?:codeagent|cac)[a-z0-9._-]*-launcher\.exe$/i;
const CODEAGENT_SELF_WRAPPER_RE = /^(?:codeagent|codeagentcli|cac)(?:\.exe)?$/i;
const POSIX_WRAPPER_SHELLS = new Set(['sh', 'dash']);
const WIN_HOOK_SHELLS = new Set(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'bash.exe', 'sh.exe', 'git-bash.exe', 'conhost.exe']);
const POSIX_HOOK_SHELLS = new Set(['sh', 'bash', 'dash', 'zsh']);

const inFlight = new Map();
let inFlightWinSnapshot = null;

function positivePid(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) return n;
    }
  }
  return null;
}

function hasPrintFlag(cmd) {
  return typeof cmd === 'string' && PRINT_FLAG_RE.test(cmd);
}

function isAllowedTopLevelWrapper(row, platform = process.platform) {
  if (!row) return false;
  if (hasPrintFlag(row.cmd)) return false;
  const name = path.basename(String(row.name || '')).toLowerCase();
  if (platform === 'win32') {
    if (name === 'cmd.exe') return true;
    if (LAUNCHER_EXE_RE.test(name)) return true;
    return false;
  }
  return POSIX_WRAPPER_SHELLS.has(name);
}

function isHookRunnerShell(row, platform = process.platform, { isDirectParentOfPython = false } = {}) {
  if (!row) return false;
  const name = path.basename(String(row.name || '')).toLowerCase();
  if (platform === 'win32') {
    if (WIN_HOOK_SHELLS.has(name)) return true;
    if (isDirectParentOfPython && name === 'py.exe') return true;
    return false;
  }
  return POSIX_HOOK_SHELLS.has(name);
}

function toRowsMap(rowsInput) {
  if (rowsInput instanceof Map) return rowsInput;
  const map = new Map();
  for (const r of rowsInput || []) {
    const pid = positivePid(r && r.pid);
    if (pid) map.set(pid, r);
  }
  return map;
}

function birthOrderInverted(child, parent) {
  const cb = Number(child && child.birth);
  const pb = Number(parent && parent.birth);
  return Number.isFinite(cb) && cb > 0 && Number.isFinite(pb) && pb > 0 && cb < pb;
}

/**
 * 纯函数：根据进程表快照判断 targetPid（CodeAgent CLI 进程）是否为 ptyPid 直接启动的顶层进程。
 */
function evaluateTopLevelProcess(rowsInput, { ptyPid, targetPid, maxHops = DEFAULT_MAX_HOPS, platform = process.platform } = {}) {
  const root = positivePid(ptyPid);
  const target = positivePid(targetPid);
  if (!root || !target) return { status: 'not-child', reason: 'invalid-pid' };
  if (root === target) return { status: 'not-child', reason: 'same-as-pty' };

  const rowsByPid = toRowsMap(rowsInput);
  const ptyRow = rowsByPid.get(root);
  if (!ptyRow) return { status: 'unavailable', reason: 'pty-not-found' };

  const targetRow = rowsByPid.get(target);
  if (!targetRow) return { status: 'gone', reason: 'target-not-found' };

  if (hasPrintFlag(targetRow.cmd)) {
    return { status: 'nested', reason: 'print-flag' };
  }

  const targetName = path.basename(String(targetRow.name || '')).toLowerCase();
  const visited = new Set([target]);
  const wrappers = [];
  let cur = targetRow;
  for (let hop = 1; hop <= maxHops; hop += 1) {
    const parentPid = positivePid(cur.ppid);
    if (!parentPid || visited.has(parentPid)) {
      return { status: 'outside-pty', reason: 'broken-chain' };
    }
    const parent = rowsByPid.get(parentPid);
    if (!parent) {
      return { status: 'outside-pty', reason: 'missing-parent' };
    }
    if (birthOrderInverted(cur, parent)) {
      return { status: 'outside-pty', reason: 'birth-order-mismatch' };
    }
    if (parent.pid === root) {
      return { status: 'top-level', hops: hop, wrappers };
    }
    const parentName = path.basename(String(parent.name || '')).toLowerCase();
    // 绿区实测 CodeAgent 1.2615.02.05 启动后由父 codeagentcli.exe 派生同名工作子进程（单层自包装，无 -p）。
    const isSelfWrapper = hop === 1
      && !hasPrintFlag(parent.cmd)
      && CODEAGENT_SELF_WRAPPER_RE.test(targetName)
      && parentName === targetName;
    if (!isAllowedTopLevelWrapper(parent, platform) && !isSelfWrapper) {
      const name = parentName || 'unknown';
      return { status: 'nested', reason: `intermediate:${name}` };
    }
    wrappers.push(parentName);
    visited.add(parent.pid);
    cur = parent;
  }

  return { status: 'outside-pty', reason: 'max-hops' };
}

/**
 * 纯函数：从正在发 HTTP 回调的 hook 进程（hookPid）向上剥离 hook 执行壳，
 * 找到真正触发本次 hook 的 CLI 进程（cliPid），再按 evaluateTopLevelProcess 核验其是否本 PTY 顶层 CLI。
 */
function evaluateHookLineage(rowsInput, { ptyPid, hookPid, maxHops = DEFAULT_MAX_HOPS, platform = process.platform } = {}) {
  const root = positivePid(ptyPid);
  const hook = positivePid(hookPid);
  if (!root || !hook) return { status: 'not-child', reason: 'invalid-pid', cliPid: null };
  if (root === hook) return { status: 'not-child', reason: 'same-as-pty', cliPid: null };

  const rowsByPid = toRowsMap(rowsInput);
  const ptyRow = rowsByPid.get(root);
  if (!ptyRow) return { status: 'unavailable', reason: 'pty-not-found', cliPid: null };

  const hookRow = rowsByPid.get(hook);
  if (!hookRow) return { status: 'gone', reason: 'hook-not-found', cliPid: null };

  const hookIsPython = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(path.basename(String(hookRow.name || '')));
  const visited = new Set([hook]);
  const hookShells = [];
  let cur = hookRow;

  for (let hop = 1; hop <= maxHops; hop += 1) {
    const parentPid = positivePid(cur.ppid);
    if (!parentPid || visited.has(parentPid)) {
      return { status: 'outside-pty', reason: 'broken-chain', cliPid: null };
    }
    const parent = rowsByPid.get(parentPid);
    if (!parent) {
      return { status: 'outside-pty', reason: 'missing-parent', cliPid: null };
    }
    if (birthOrderInverted(cur, parent)) {
      return { status: 'outside-pty', reason: 'birth-order-mismatch', cliPid: null };
    }
    if (parent.pid === root) {
      // hook 进程直连 PTY 壳、中间没有任何 CLI 进程 → 不可能是顶层 CodeAgent 触发的 hook。
      return { status: 'no-cli-owner', reason: 'direct-pty-child', cliPid: null };
    }
    if (isHookRunnerShell(parent, platform, { isDirectParentOfPython: hop === 1 && hookIsPython })) {
      hookShells.push(path.basename(String(parent.name || '')).toLowerCase());
      visited.add(parent.pid);
      cur = parent;
      continue;
    }
    // 命中首个非壳祖先进程 = 触发本次 hook 的 CLI 进程；核验它是否为本 PTY 顶层 CLI。
    const verdict = evaluateTopLevelProcess(rowsByPid, { ptyPid: root, targetPid: parent.pid, maxHops, platform });
    return { ...verdict, cliPid: parent.pid, cliName: path.basename(String(parent.name || '')).toLowerCase(), hookShells };
  }

  return { status: 'outside-pty', reason: 'max-hops', cliPid: null };
}

function queryWin32Snapshot({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ProgressPreference='SilentlyContinue'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    '$rows=New-Object System.Collections.ArrayList',
    'foreach($c in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate){',
    '  $b=0;try{if($c.CreationDate){$b=[int64]([System.DateTimeOffset]$c.CreationDate).ToUnixTimeMilliseconds()}}catch{}',
    '  [void]$rows.Add([PSCustomObject]@{pid=[int]$c.ProcessId;ppid=[int]$c.ParentProcessId;name=[string]$c.Name;cmd=[string]$c.CommandLine;birth=$b})',
    '}',
    'ConvertTo-Json -InputObject @($rows.ToArray()) -Compress -Depth 3',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (err) return reject(err);
        const text = String(stdout || '').trim();
        if (!text) return resolve([]);
        try {
          const parsed = JSON.parse(text);
          resolve(Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

async function queryWin32LineageRows(ptyPid, startPid, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  // 并发到达的 SessionStart / UserPromptSubmit 共享同一次 CIM 快照，避免同时拉起多个 PowerShell。
  // 若后到的 hook 进程在快照开始后才出生（不在该快照里），再补拍一次。
  const shared = !!inFlightWinSnapshot;
  const run = inFlightWinSnapshot || (inFlightWinSnapshot = queryWin32Snapshot({ timeoutMs }).finally(() => {
    if (inFlightWinSnapshot === run) inFlightWinSnapshot = null;
  }));
  const rows = await run;
  if (shared && Array.isArray(rows) && rows.length > 0 && !rows.some(r => positivePid(r && r.pid) === startPid)) {
    return queryWin32Snapshot({ timeoutMs });
  }
  return rows;
}

function queryPosixLineageRows({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid=,comm=,args='], { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) return reject(err);
      const rows = [];
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
        if (!m) continue;
        rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3], cmd: m[4] || '', birth: 0 });
      }
      resolve(rows);
    });
  });
}

async function fetchLineageRows(root, start, options = {}) {
  const platform = options.platform || process.platform;
  const maxHops = options.maxHops || DEFAULT_MAX_HOPS;
  if (typeof options.listRows === 'function') return options.listRows(root, start);
  return platform === 'win32'
    ? queryWin32LineageRows(root, start, { timeoutMs: options.timeoutMs, maxHops })
    : queryPosixLineageRows({ timeoutMs: options.timeoutMs });
}

async function verifyTopLevelCodeAgentPid(ptyPid, targetPid, options = {}) {
  const root = positivePid(ptyPid);
  const target = positivePid(targetPid);
  if (!root || !target) return { status: 'not-child', reason: 'invalid-pid' };
  if (root === target) return { status: 'not-child', reason: 'same-as-pty' };

  const platform = options.platform || process.platform;
  const maxHops = options.maxHops || DEFAULT_MAX_HOPS;
  const useCache = typeof options.listRows !== 'function';
  const key = `cli:${root}:${target}`;
  if (useCache && inFlight.has(key)) return inFlight.get(key);

  const run = (async () => {
    try {
      const rows = await fetchLineageRows(root, target, options);
      if (!Array.isArray(rows) || rows.length === 0) {
        return { status: 'unavailable', reason: 'empty-rows' };
      }
      return evaluateTopLevelProcess(rows, { ptyPid: root, targetPid: target, maxHops, platform });
    } catch (error) {
      return { status: 'unavailable', reason: error && error.code ? String(error.code) : 'query-error' };
    }
  })();

  if (!useCache) return run;
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

async function verifyHookCodeAgentLineage(ptyPid, hookPid, options = {}) {
  const root = positivePid(ptyPid);
  const hook = positivePid(hookPid);
  if (!root || !hook) return { status: 'not-child', reason: 'invalid-pid', cliPid: null };
  if (root === hook) return { status: 'not-child', reason: 'same-as-pty', cliPid: null };

  const platform = options.platform || process.platform;
  const maxHops = options.maxHops || DEFAULT_MAX_HOPS;
  const useCache = typeof options.listRows !== 'function';
  const key = `hook:${root}:${hook}`;
  if (useCache && inFlight.has(key)) return inFlight.get(key);

  const run = (async () => {
    try {
      const rows = await fetchLineageRows(root, hook, options);
      if (!Array.isArray(rows) || rows.length === 0) {
        return { status: 'unavailable', reason: 'empty-rows', cliPid: null };
      }
      return evaluateHookLineage(rows, { ptyPid: root, hookPid: hook, maxHops, platform });
    } catch (error) {
      return { status: 'unavailable', reason: error && error.code ? String(error.code) : 'query-error', cliPid: null };
    }
  })();

  if (!useCache) return run;
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

module.exports = {
  positivePid,
  evaluateTopLevelProcess,
  evaluateHookLineage,
  verifyTopLevelCodeAgentPid,
  verifyHookCodeAgentLineage,
  isAllowedTopLevelWrapper,
  isHookRunnerShell,
  hasPrintFlag,
};
