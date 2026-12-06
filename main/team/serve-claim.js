'use strict';
// 结构化 CodeAgent 会话（共享 serve）的组队 / hub 命令身份认领（2026-12-06）。
//   2. 沿父进程链往上找，必须经过某个本机结构化会话所在 serve 的进程（外层 cmd，或实际监听 serve 端口的进程——
//      中间启动器退出、bun 脱离父进程时外层 cmd 那条链会断，所以两个都认）；核对出生时间，防进程号复用；
//   3. 带了会话号就必须是这台 serve 上的会话；没带时这台 serve 上只有一个结构化会话才认领。
// 局限：同一账号（同一个 serve）上的两个结构化会话彼此能认领对方——它们本来就跑在同一个进程里。

const PS_TABLE = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }) }";

function defaultExec() { return require('../../core/off-main-exec').sharedOffMainExecFile(); }
const stdoutOf = r => String(typeof r === 'string' ? r : (r && r.stdout) || '');

// 一次 netstat：本机 127.0.0.1:<clientPort> → 127.0.0.1:<hubPort> 这条已建立连接的进程，以及各 serve 端口的监听进程。
async function netInfo(clientPort, hubPort, servePorts = [], { exec = defaultExec() } = {}) {
  const out = stdoutOf(await exec('netstat', ['-ano', '-p', 'TCP'], { timeout: 8000 }));
  const conn = new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${Number(clientPort)}\\s+127\\.0\\.0\\.1:${Number(hubPort)}\\s+ESTABLISHED\\s+(\\d+)\\s*$`, 'i');
  const listen = /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i;
  const wanted = new Set(servePorts.map(Number).filter(p => p > 0));
  let owner = null;
  const listeners = new Map();
  for (const line of out.split(/\r?\n/)) {
    let m = conn.exec(line);
    if (m) { owner = Number(m[1]); continue; }
    m = listen.exec(line);
    if (m && wanted.has(Number(m[1]))) listeners.set(Number(m[1]), Number(m[2]));
  }
  return { owner, listeners };
}

async function processTable({ exec = defaultExec() } = {}) {
  const wp = require('../../core/windows-powershell');
  const out = stdoutOf(await exec(wp.windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', PS_TABLE],
    { timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: wp.windowsPowerShellEnv() }));
  const map = new Map();
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, born] = line.trim().split(/\s+/).map(Number);
    if (pid > 0) map.set(pid, { ppid: ppid || 0, born: born || 0 });
  }
  return map;
}

// pid 自己和它的祖先（父进程比子进程晚出生说明父进程号已被复用，到此为止）。
function ancestry(pid, table, limit = 64) {
  const chain = [];
  let cur = pid, child = null;
  while (cur > 0 && chain.length < limit) {
    const row = table.get(cur);
    if (!row) break;
    if (child && row.born && child.born && row.born > child.born) break;
    chain.push(cur);
    child = row; cur = row.ppid;
    if (chain.includes(cur)) break;
  }
  return chain;
}

// 同一时刻只核对一个认领：外部命令有限流，不堵共享的后台执行线程；后来的排队等前一个做完。
let tail = Promise.resolve();
function serialized(fn) { const run = tail.then(fn, fn); tail = run.catch(() => {}); return run; }

// candidates：[{ id, hostPid, port }]，本机结构化会话、其 serve 外层进程号和监听端口（session-manager serveClaimCandidates）。
async function resolveServeClaim({ claimedSid = '', clientPort, hubPort, remoteAddress = '127.0.0.1', candidates = [],
  net = netInfo, table = processTable, platform = process.platform }) {
  if (platform !== 'win32') return { error: '结构化会话认领目前只支持 Windows' };
  if (!/^(127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(String(remoteAddress || '')) || !(Number(clientPort) > 0) || !(Number(hubPort) > 0)) return { error: '团队会话身份校验失败' };
  const live = candidates.filter(c => c && c.id && Number(c.hostPid) > 0);
  if (!live.length) return { error: '团队会话身份校验失败：本机没有开着的结构化 CodeAgent 会话；终端会话请在侧栏重新打开后再试' };
  return serialized(async () => {
    const [{ owner, listeners }, procs] = await Promise.all([net(clientPort, hubPort, live.map(c => c.port)), table()]);
    if (!owner) return { error: '团队会话身份校验失败：认不出发起命令的进程' };
    if (!procs.size) return { error: '团队会话身份校验失败：读不到本机进程列表（Windows 进程查询返回空），稍后重试' };
    const chain = new Set(ancestry(owner, procs));
    const mine = live.filter(c => chain.has(Number(c.hostPid)) || (listeners.get(Number(c.port)) > 0 && chain.has(listeners.get(Number(c.port)))));
    if (!mine.length) return { error: '团队会话身份校验失败：命令不是从结构化会话里发出的；--hub-session 只给结构化会话用' };
    if (claimedSid) {
      return mine.some(c => c.id === claimedSid) ? { sid: claimedSid }
        : { error: `团队会话身份校验失败：会话号 ${claimedSid} 不是发出这条命令的结构化会话，请核对系统提示「AI HUB 会话身份」里的会话号` };
    }
    if (mine.length === 1) return { sid: mine[0].id };
    return { error: '同一账号开着多个结构化会话，认不出是哪一个：命令末尾加 --hub-session <本会话会话号>（见系统提示「AI HUB 会话身份」）' };
  });
}

module.exports = { resolveServeClaim, netInfo, processTable, ancestry };
