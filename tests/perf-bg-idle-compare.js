'use strict';
// 空闲开销小测（2026-12-04 第二批）：隔离 Hub（标准档 + 低开销模式开、APPDATA 指到空目录 = 没装 Clash），
// 启动预热后空闲 DURATION 秒，每 10 秒看一次 Hub 进程树，记：CPU 秒、平均工作集、新出现的子进程数、数据目录写盘事件。
// 在改前、改后的代码目录各跑一次对比；完整的 10 分钟对比交给实测台。
// 用法：node tests/perf-bg-idle-compare.js [秒数，默认 150] [标签]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { execFile } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');

const DURATION_S = Math.max(30, Number(process.argv[2]) || 150);
const LABEL = process.argv[3] || 'run';
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

function processTable() {
  const ps = "$ErrorActionPreference='Stop';Get-CimInstance Win32_Process | ForEach-Object { '{0},{1},{2},{3}' -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,($_.KernelModeTime+$_.UserModeTime) }";
  return new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps],
    { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      const rows = new Map();
      if (!err) for (const line of String(out).split(/\r?\n/)) {
        const [pid, ppid, ws, cpu] = line.split(',').map(Number);
        if (pid > 0) rows.set(pid, { pid, ppid, ws: ws || 0, cpu: cpu || 0 });
      }
      resolve(rows);
    }));
}
function tree(rows, root) {
  const kids = new Map();
  for (const r of rows.values()) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r.pid); }
  const out = new Set(), stack = [root];
  while (stack.length) { const p = stack.pop(); if (out.has(p) || !rows.has(p)) continue; out.add(p); for (const k of kids.get(p) || []) stack.push(k); }
  return out;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-idle-'));
  const data = path.join(root, 'data'), home = path.join(root, 'home'), appdata = path.join(root, 'appdata');
  for (const d of [data, home, appdata]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ version: 1, sessions: [] }));
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ lowOverhead: true, lowOverheadVersion: 1, lowOverheadUserSet: true }));
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'bg-idle-' + LABEL, extraEnv: {
    CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: home, HOME: home, USERPROFILE: home, APPDATA: appdata, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_HW_TIER: 'standard' } });
  const writes = new Map();
  let watcher = null;
  try {
    await wait(20000);                                   // 预热：启动期的一次性工作不算
    watcher = fs.watch(data, { recursive: true }, (_e, name) => { const k = String(name || '?').replace(/\\/g, '/'); writes.set(k, (writes.get(k) || 0) + 1); });
    const first = await processTable();
    const startTree = tree(first, hub.pid);
    const cpu0 = [...startTree].reduce((s, p) => s + first.get(p).cpu, 0);
    const seen = new Set(startTree), wsSamples = [];
    let spawned = 0, last = first, lastTree = startTree;
    const t0 = Date.now();
    while (Date.now() - t0 < DURATION_S * 1000) {
      await wait(10000);
      last = await processTable();
      lastTree = tree(last, hub.pid);
      for (const p of lastTree) if (!seen.has(p)) { seen.add(p); spawned++; }
      wsSamples.push([...lastTree].reduce((s, p) => s + last.get(p).ws, 0));
    }
    // CPU：仍在的进程按差值算；中途退出的进程拿不到，结果偏小（两次都一样）。
    const cpu1 = [...lastTree].reduce((s, p) => s + (last.get(p).cpu - (first.get(p)?.cpu || 0)), 0);
    const totalWrites = [...writes.values()].reduce((a, b) => a + b, 0);
    const top = [...writes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    const summary = { label: LABEL, seconds: DURATION_S, cpuSeconds: +(cpu1 / 1e7).toFixed(2),
      avgWorkingSetMB: Math.round(wsSamples.reduce((a, b) => a + b, 0) / Math.max(1, wsSamples.length) / 1048576),
      processesAtEnd: lastTree.size, newProcesses: spawned, perMinuteNewProcesses: +(spawned / (DURATION_S / 60)).toFixed(1),
      fileEvents: totalWrites, fileEventsPerMinute: +(totalWrites / (DURATION_S / 60)).toFixed(1), topFiles: top,
      trafficLock: fs.existsSync(path.join(data, 'traffic', 'recorder.lock')) };
    void cpu0;
    console.log('RESULT ' + JSON.stringify(summary));
  } finally {
    try { watcher?.close(); } catch {}
    await gracefulQuit(hub).catch(() => {});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
