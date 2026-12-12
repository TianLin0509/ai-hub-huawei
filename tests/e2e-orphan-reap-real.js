'use strict';
// C19 真实实测（2026-12-12，发版准入第 3 项）：在绿区用真实测试驱动跑一轮，证明孤儿 serve 被收掉、电脑上原有的 Hub 与其 serve 不受影响。
//   node tests/e2e-orphan-reap-real.js --out <dir> [--install <Hub 程序目录>]
// A 轮：e2e-isolated + e2e-company-sess-stress-real --case flow --kind codeagent（卡片 serve），正常跑完。
// B 轮：同一驱动，--run-timeout-min 1.5 让外层在中途强杀驱动（Hub 与 serve 都没机会收尾），看外层按 token 收掉（run.serveTokenReap）。
// 每轮结束后第 5、60 秒：19700–19702 有没有监听；有没有本轮新起、还活着的 codeagentcli。
// 跑前跑后进程表对照：跑前就在的 AI Hub Community.exe 与 codeagentcli.exe，跑后进程号与启动时间都不变。
// 只读查进程；不结束任何进程（结束由被测代码做）。输出 <out>/orphan-reap-summary.json（命令行不落盘，只记进程号、映像名、启动时间）。
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', 'orphan-reap-out'));
const INSTALL = arg('--install');
const TREE = path.join(__dirname, '..');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function procs() {
  const ps = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | Where-Object { $_.Name -in @('AI Hub Community.exe','codeagentcli.exe','electron.exe') -and $_.CreationDate } | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId,$_.ParentProcessId,$_.Name,$_.CreationDate.ToUniversalTime().ToString('o') }";
  return String(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 }))
    .split(/\r?\n/).map(l => l.trim().split('|')).filter(p => p.length === 4).map(([pid, ppid, name, created]) => ({ pid: +pid, ppid: +ppid, name, created }));
}
function listeners(ports) {
  const ps = `@(Get-NetTCPConnection -State Listen -EA SilentlyContinue | Where-Object { $_.LocalPort -in @(${ports.join(',')}) } | ForEach-Object { '' + $_.LocalPort + ':' + $_.OwningProcess })`;
  return String(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 }))
    .split(/\r?\n/).map(l => l.trim()).filter(Boolean);
}
const key = p => `${p.pid}@${p.created}`;

async function round(name, extra) {
  const start = new Date().toISOString();
  const before = new Set(procs().map(key));
  const report = path.join(OUT, `${name}-e2e-isolated-report.json`);
  const args = ['tests/e2e-isolated-hub.js', '--out', report, '--variant', 'member', '--driver', 'tests/e2e-company-sess-stress-real.js',
    '--driver-args-b64', Buffer.from('--case flow --kind codeagent').toString('base64'), '--repeat', '1', ...(INSTALL ? ['--install', INSTALL] : []), ...extra];
  const t = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: TREE, windowsHide: true, encoding: 'utf8', timeout: 25 * 60000, maxBuffer: 32 * 1024 * 1024 });
  const ms = Date.now() - t;
  let rep = {}; try { rep = JSON.parse(fs.readFileSync(report, 'utf8')); } catch { /* 没写出来 */ }
  const run = (rep.runs || [])[0] || {};
  const checks = [];
  for (const wait of [5000, 55000]) {
    await sleep(wait);
    const now = procs();
    const newServes = now.filter(p => /codeagentcli/i.test(p.name) && !before.has(key(p)) && p.created >= start);
    checks.push({ afterS: checks.length ? 60 : 5, listen1970x: listeners([19700, 19701, 19702]), newCodeagentcliAlive: newServes.map(p => ({ pid: p.pid, created: p.created })) });
  }
  return { name, exit: r.status, ms, passed: run.passed ?? null, code: run.code ?? null, error: run.error ? String(run.error).slice(0, 200) : null,
    checks: (run.checks || []).filter(c => !c.ok).map(c => c.name).slice(0, 5), leftoverPids: run.leftoverPids ?? null,
    serveTokenReap: run.serveTokenReap || null, portSwitch: run.portSwitch || null, after: checks,
    stderrTail: String(r.stderr || '').split(/\r?\n/).filter(l => /收尾|serveTokenReap|端口/.test(l)).slice(-5) };
}

(async () => {
  const pre = procs();
  const rounds = [];
  rounds.push(await round('A-normal', []));
  rounds.push(await round('B-timeout-kill', ['--run-timeout-min', '1.5']));
  const post = procs();
  const preHub = pre.filter(p => /AI Hub Community|codeagentcli/i.test(p.name));
  const postKeys = new Set(post.map(key));
  const untouched = preHub.map(p => ({ pid: p.pid, name: p.name, created: p.created, stillThere: postKeys.has(key(p)) }));
  const summary = { at: new Date().toISOString(), rounds, preexisting: untouched,
    verdict: {
      preexistingUntouched: untouched.every(p => p.stillThere),
      noNewServeAt60s: rounds.every(r => r.after[1] && r.after[1].newCodeagentcliAlive.length === 0),
      port19700FreeAt60s: rounds.every(r => r.after[1] && !r.after[1].listen1970x.some(l => l.startsWith('19700:'))),
    } };
  fs.writeFileSync(path.join(OUT, 'orphan-reap-summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary));
})().catch(e => { console.error(e.stack || e); process.exit(1); });
