'use strict';
// Claude Code / DSH 在 HUB-H 里 vs 裸 CLI 的测速台：公共件（2026-12-16）。
// 只在绿区真机跑；整个驱动在 Hub 安装包自带的 Electron 里以 Node 方式运行（ELECTRON_RUN_AS_NODE=1），
// 这样能直接用安装包里同 ABI 的 node-pty 起裸 CLI 的真终端（与 Hub 终端模式同一套 ConPTY）。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { spawn, execFileSync } = require('child_process');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const stripAnsi = s => String(s || '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b[=>()][0-9A-Za-z]?/g, '');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const now = () => Date.now();
const r1 = ms => Math.round(ms / 100) / 10; // 毫秒 → 一位小数的秒

// 部门 API key：只从受限头文件读进内存，任何输出前替换掉（与 11-28 测评台同一口径）
function loadGatewayKey(file = path.join(os.userInfo().homedir, '.ai-hub-secrets', 'ascend-auth-header.txt')) {
  const raw = fs.readFileSync(file, 'utf8').trim();
  const v = raw.includes(':') ? raw.split(':').slice(1).join(':').trim() : raw;
  return v.split(/\s+/).pop();
}
function redactor(secrets) {
  const list = secrets.filter(s => s && s.length >= 8);
  return s => { let t = String(s == null ? '' : s); for (const k of list) t = t.split(k).join('<KEY>'); return t.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***'); };
}

function stats(xs) {
  const a = xs.filter(x => typeof x === 'number' && isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return { n: 0 };
  const q = p => a[Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1))];
  return { n: a.length, p50: Math.round(q(0.5) * 10) / 10, p90: Math.round(q(0.9) * 10) / 10, min: a[0], max: a[a.length - 1] };
}

// 进程树资源采样（任务管理器口径近似：工作集；CPU 用累计内核+用户时间差）。每次一条 PowerShell，约 0.1–0.3 秒。
const PS_PROCS = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime | ForEach-Object { '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,([int64]$_.KernelModeTime+[int64]$_.UserModeTime),$_.Name }";
function listProcs() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', PS_PROCS],
      { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 32 * 1024 * 1024 });
    return out.split(/\r?\n/).map(l => l.trim().split('|')).filter(p => p.length >= 5 && +p[0] > 0)
      .map(([pid, ppid, ws, cpu, ...name]) => ({ pid: +pid, ppid: +ppid, ws: +ws, cpu100ns: +cpu, name: name.join('|') }));
  } catch { return []; }
}
function treeOf(list, roots) {
  const kids = new Map();
  for (const p of list) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const byPid = new Map(list.map(p => [p.pid, p]));
  const out = [], seen = new Set();
  const queue = roots.map(r => byPid.get(r)).filter(Boolean);
  while (queue.length) { const p = queue.shift(); if (seen.has(p.pid)) continue; seen.add(p.pid); out.push(p); for (const k of kids.get(p.pid) || []) queue.push(k); }
  return out;
}
// 后台定时采样一组根进程的整棵树：峰值工作集、进程数、按进程名的计数、CPU 秒
function startSampler(getRoots, everyMs = 2000) {
  const samples = []; let stop = false; let base = null;
  (async () => {
    while (!stop) {
      const roots = getRoots().filter(Boolean);
      if (roots.length) {
        const t = treeOf(listProcs(), roots);
        const cpu = t.reduce((s, p) => s + p.cpu100ns, 0) / 1e7;
        if (base == null) base = { cpu, at: now() };
        const names = {}; for (const p of t) names[p.name] = (names[p.name] || 0) + 1;
        samples.push({ at: now(), n: t.length, wsMB: Math.round(t.reduce((s, p) => s + p.ws, 0) / 1048576), cpuS: Math.round((cpu - base.cpu) * 10) / 10, names });
      }
      await sleep(everyMs);
    }
  })();
  return {
    stop() { stop = true; },
    summary() {
      if (!samples.length) return { samples: 0 };
      const peak = samples.reduce((a, b) => (b.wsMB > a.wsMB ? b : a));
      const last = samples[samples.length - 1];
      const span = (last.at - samples[0].at) / 1000;
      return { samples: samples.length, peakWsMB: peak.wsMB, peakProcs: Math.max(...samples.map(s => s.n)), lastWsMB: last.wsMB,
        cpuS: last.cpuS, spanS: Math.round(span), avgCpuPct: span > 0 ? Math.round(last.cpuS / span * 1000) / 10 : null, namesAtPeak: peak.names };
    },
  };
}

// 小任务工作区：读文件、改一行、跑命令（3–5 次工具调用）。全是虚构的通用数据。
function makeWorkspace(dir, tag) {
  // 不删目录：Hub 会话的工作目录就是它，删了会话会出错；只覆盖这几个文件
  fs.mkdirSync(dir, { recursive: true });
  const token = 'TK' + tag.replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase();
  fs.writeFileSync(path.join(dir, 'app.ini'), 'name=demo\nport=8080\nretries=3\n');
  fs.writeFileSync(path.join(dir, 'check.js'),
    "const t=require('fs').readFileSync(__dirname+'/app.ini','utf8');const m=/port=(\\d+)/.exec(t);console.log(m&&m[1]==='9090'?'CHECK-PASS-" + token + "':'CHECK-FAIL port='+(m&&m[1]));\n");
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\nRun `node check.js` after editing app.ini.\n');
  return { token,
    prompt: `请完成三步：1) 读取当前目录的 app.ini；2) 把其中 port=8080 改成 port=9090（只改这一行）；3) 运行命令 node check.js，把它输出的那一行原样告诉我。`,
    verify: () => /port=9090/.test(fs.readFileSync(path.join(dir, 'app.ini'), 'utf8')),
    answerRe: new RegExp('CHECK-PASS-' + token) };
}

// 用普通 node 启动时，换成安装包自带的 Electron（以 Node 方式）重跑自己：node-pty 要与它同 ABI。
function reexecUnderElectron(pkgDir) {
  if (process.versions.electron) return false;
  const exe = path.join(pkgDir, 'AI Hub Community.exe');
  const r = require('child_process').spawnSync(exe, process.argv.slice(1), { stdio: 'inherit', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  process.exit(r.status == null ? 1 : r.status);
}

module.exports = { reexecUnderElectron, sleep, j, stripAnsi, freePort, now, r1, loadGatewayKey, redactor, stats, listProcs, treeOf, startSampler, makeWorkspace };
