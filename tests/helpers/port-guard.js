'use strict';
// 固定调试端口起动前检查（2026-12-12，#563）：绿区 19700 被孤儿 serve 继承的监听句柄占着时，新 Hub 绑不上 CDP，
// 表现为「CDP not ready within 90s」、0 项检查。起动前先试绑一次；被占就换一个空端口，并说清占用者是谁。
const net = require('net');
const { execFileSync } = require('child_process');

function isPortFree(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

function freePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, host, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// 占用者：监听这个端口的进程号、映像名、命令行摘要；进程号已不存在时注明（继承句柄的孤儿就是这样：
// 系统把监听记在已经退出的创建者名下，真正拿着句柄的是它当时起的子进程）。
function describeOccupant(port, { exec = execFileSync } = {}) {
  if (process.platform !== 'win32') return null;
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$c = @(Get-NetTCPConnection -State Listen -LocalPort ${Number(port)})`,
    "foreach ($x in $c) { $p = Get-CimInstance Win32_Process -Filter (\"ProcessId=\" + $x.OwningProcess);",
    "  if ($p) { $cl = [string]$p.CommandLine; '{0}|{1}|{2}' -f $x.OwningProcess, $p.Name, $cl.Substring(0, [Math]::Min(160, $cl.Length)) }",
    "  else { '{0}|(已退出)|' -f $x.OwningProcess } }",
  ].join('\n');
  try {
    const out = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    return String(out || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
      const [pid, name, ...cmd] = l.split('|');
      return { pid: Number(pid), name, cmd: redact(cmd.join('|')), alive: name !== '(已退出)' };
    });
  } catch { return null; }
}

// 命令行摘要脱敏（复审 P2-1）：serve 带 --token <64 位>，别的进程也可能带 key、密码。
function redact(cmd) {
  return String(cmd || '').replace(/(--?(?:token|key|api-key|password|secret)[=\s]+)\S+/gi, '$1***').replace(/\b[a-f0-9]{32,}\b/gi, '***');
}

/** 想用 port：127.0.0.1 试绑得上、系统里也没有任何地址在监听它（0.0.0.0 / ::1 占用时试绑仍可能成功，复审 P2-1）才算空；
 *  被占就换空端口，返回 { port, from, switched, occupant }。 */
async function pickPort(port, { probe = isPortFree, nextFree = freePort, occupant = describeOccupant } = {}) {
  const bindOk = await probe(port);
  const holders = occupant(port) || [];
  if (bindOk && !holders.length) return { port, from: port, switched: false, occupant: null };
  return { port: await nextFree(), from: port, switched: true, occupant: holders };
}

module.exports = { isPortFree, freePort, describeOccupant, pickPort, redact };
