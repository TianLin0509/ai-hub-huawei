'use strict';
// 2026-12-12 真包实测「已下载待重启时又发新版 → 重启一次直达最新」。由 tests/e2e-isolated-hub.js 在测试机上调用：
//   node tests/e2e-isolated-hub.js --driver tests/e2e-20261212-staged-upgrade-real.js [--driver-args "--v2 5.6.321"] ...
// 真实的部分：Hub 程序（隔离副本，跑本分支代码）、公司内源上连续两版的签名清单（本脚本验签）和完整更新包、替换脚本真实退出后换文件。
// 模拟的部分：运行版本标成 N-2（只改隔离副本的 community-edition.json），让 N、N+1 都比它新；替换目标是临时目录里一份
// 本机安装版 resources 的副本（AI_HUB_UPDATE_RESOURCES），不动安装目录；本机一个小服务按顺序放出 N、再放出 N+1。
// 结果写 <root>/out/report.json（e2e-isolated-hub 读取）；root 目录名以 hubsess- 开头，由调用方清理。
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe');
const entry = path.resolve(arg('--entry') || path.join(__dirname, '..'));
const port = Number(arg('--port', '19700'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-staged-real-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), resources = path.join(root, 'install', 'resources');
for (const d of [out, dataDir, resources, path.join(root, 'work')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(root, 'work', '.aiwork-root'), '');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const report = { case: 'staged-upgrade-real', argv, startedAt: new Date().toISOString(), root, exe, checks: [], screenshots: [], timeline: [], pids: [], passed: false };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
const bump = (v, d) => { const p = v.split('.').map(Number); p[2] += d; return p.join('.'); };
let hub = null, c = null, server = null;

const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
  const file = path.join(out, `20261212-staged-real-${name}.jpg`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); log('截图 ' + name);
};
const state = () => c.eval('window.__appUpdate && window.__appUpdate.state()').catch(() => null);
const waitState = async (pred, ms) => { let s = null; for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { s = await state(); if (s && pred(s)) return s; } return s; };
const brief = s => s ? { phase: s.phase, latest: s.latest && s.latest.version, quiet: s.quiet, staged: s.stagedUpgrade, replaced: s.stagedReplaced, error: s.error || null } : null;
// 本次测试数据目录下的 Hub 主进程（替换脚本重新拉起的那个不是本脚本 spawn 的）。
function hubProcs() {
  const needle = dataDir.replace(/'/g, "''");
  const ps = `$ErrorActionPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$r=@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${needle}') -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId;name=$_.Name} });ConvertTo-Json -InputObject $r -Compress`;
  try { return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).replace(/^﻿/, '') || '[]'); } catch { return []; }
}

async function main() {
  if (!exe || !fs.existsSync(exe)) throw Error('缺 --exe');
  const markerFile = path.join(entry, 'community-edition.json');
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  const v2 = arg('--v2', marker.version), v1 = arg('--v1', bump(v2, -1)), from = arg('--from', bump(v1, -2));
  report.versions = { from, v1, v2 };
  log('版本', report.versions);

  // 1. 从公司内源取两版真实的签名清单与完整更新包，逐个验签、核 sha256。
  const ox = require(path.join(entry, 'core', 'app-update', 'openx-source.js'));
  const signing = require(path.join(entry, 'core', 'app-update', 'manifest-signing.js'));
  const { unpackPayload } = require(path.join(entry, 'core', 'app-update', 'payload.js'));
  const oxEnv = { ...process.env, AI_HUB_OPENX: '1' };
  const grab = async (version, file) => {
    const hit = await ox.find({ file, version, fetchImpl: fetch, env: oxEnv, login: false, timeoutMs: 30000 });
    if (!hit) throw Error(`内源找不到 v${version} 的 ${file}：${ox.lastReason && ox.lastReason()}`);
    const res = await fetch(hit.url, { redirect: 'error' });
    if (!res.ok) throw Error(`下载 v${version} 的 ${file} 失败：HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const pkgs = {};
  for (const v of [v1, v2]) {
    const t = Date.now();
    const raw = await grab(v, 'latest.json'), sig = await grab(v, 'latest.json' + signing.SIG_FILE_SUFFIX);
    const manifest = JSON.parse(raw.toString('utf8').replace(/^﻿/, ''));
    check(`内源 v${v} 清单验签通过、版本一致`, signing.verifyManifest(raw, sig.toString('utf8')) && manifest.version === v, { version: manifest.version });
    if (!manifest.incremental) throw Error(`v${v} 清单没有完整更新包`);
    const gz = await grab(v, manifest.incremental.file);
    check(`内源 v${v} 完整更新包 sha256 与签名清单一致`, sha(gz) === manifest.incremental.sha256, { file: manifest.incremental.file, bytes: gz.length, ms: Date.now() - t });
    const gzFile = path.join(root, manifest.incremental.file); fs.writeFileSync(gzFile, gz);
    pkgs[v] = { raw, manifest, gzFile, file: manifest.incremental.file };
  }
  const expectDir = path.join(root, 'expect-' + v2);
  unpackPayload(pkgs[v2].gzFile, expectDir);
  const expectAsar = sha(fs.readFileSync(path.join(expectDir, 'app.asar')));
  fs.rmSync(expectDir, { recursive: true, force: true });

  // 2. 替换目标：本机安装版 resources 的副本（真实 app.asar 与原生模块，运行时与清单一致才会走增量）。
  const installRes = path.resolve(arg('--install-res', path.join(process.env.LOCALAPPDATA || '', 'Programs', 'AI Hub Community', 'resources')));
  fs.copyFileSync(path.join(installRes, 'app.asar'), path.join(resources, 'app.asar'));
  fs.cpSync(path.join(installRes, 'app.asar.unpacked'), path.join(resources, 'app.asar.unpacked'), { recursive: true });
  const asarBefore = sha(fs.readFileSync(path.join(resources, 'app.asar')));

  // 3. 本机更新源：先放 v1；用户已下好 v1 后再放 v2。
  let live = pkgs[v1];
  const requests = [];
  server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/latest.json') { res.setHeader('content-type', 'application/json'); res.end(live.raw); return; }
    const hit = Object.values(pkgs).find(p => req.url === `/v${p.manifest.version}/${p.file}`);
    if (hit) { const st = fs.statSync(hit.gzFile); res.setHeader('content-length', st.size); fs.createReadStream(hit.gzFile).pipe(res); return; }
    res.statusCode = 404; res.end('nope');
  });
  const srvPort = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

  // 4. 隔离副本标成 from 版本后启动。
  const origMarker = fs.readFileSync(markerFile);
  fs.writeFileSync(markerFile, j({ ...marker, version: from }, null, 2));
  try {
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'staged-real', executablePath: exe, entryPath: entry, cwd: path.dirname(exe), extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      AI_HUB_UPDATE_SOURCES: j([{ id: 'local', name: '本机', manifest: `http://127.0.0.1:${srvPort}/latest.json`, files: `http://127.0.0.1:${srvPort}/v{version}/` }]),
      AI_HUB_UPDATE_RESOURCES: resources, AI_HUB_UPDATE_FORCE_APPLY: '1', AI_HUB_UPDATE_STARTUP_DELAY_MS: '1000' } });
  } finally { fs.writeFileSync(markerFile, origMarker); }
  report.pids.push(hub.pid);
  c = await connectFirstPage(hub);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  report.hubVersion = await c.eval(`require('electron').ipcRenderer.invoke('app-update:get-state').then(s => s && s.current)`).catch(() => null);
  check(`隔离 Hub 当前版本按 ${from} 运行`, report.hubVersion === from, { current: report.hubVersion });

  let s = await waitState(st => st.phase === 'ready' || st.phase === 'error', 10 * 60000);
  check(`后台静默下好 v${v1}（已下载待重启）`, s && s.phase === 'ready' && s.latest && s.latest.version === v1, brief(s));
  const planFile = path.join(dataDir, 'app-update', 'plan.json');
  const readPlan = () => { try { return JSON.parse(fs.readFileSync(planFile, 'utf8').replace(/^﻿/, '')); } catch { return null; } };
  check(`暂存计划是 v${v1}`, (readPlan() || {}).version === v1, readPlan());
  await c.eval('window.__appUpdate.open()'); await sleep(800); await shot('1-staged-v1');

  // 5. 内源又发了 v2：用户点「检查更新」。
  live = pkgs[v2];
  await c.eval(`(async () => { window.__appUpdate.open(); await require('electron').ipcRenderer.invoke('app-update:check'); return true; })()`);
  s = await waitState(st => !!st.stagedUpgrade || (st.latest && st.latest.version === v2), 60000);
  log('检查后状态', brief(s));
  const dlText = await c.eval(`document.querySelector('[data-au-staged-upgrade]')?.textContent || ''`).catch(() => '');
  if (dlText) { log('更新窗下载说明', dlText); await shot('2-downloading-v2'); }
  s = await waitState(st => (st.phase === 'ready' && st.latest && st.latest.version === v2 && !st.stagedUpgrade) || st.phase === 'error', 10 * 60000);
  check(`暂存已换成 v${v2}`, s && s.phase === 'ready' && s.latest && s.latest.version === v2 && !s.stagedUpgrade, brief(s));
  const plan = readPlan() || {};
  check(`计划文件指向 v${v2}、基线是当前运行版 ${from}`, plan.version === v2 && plan.from === from, { version: plan.version, from: plan.from });
  await sleep(500);
  const readyText = await c.eval(`document.querySelector('[data-au-replaced]')?.textContent || ''`).catch(() => '');
  check('更新窗显示「已准备好最新版（替换了此前下载的）」', readyText.includes(v2) && readyText.includes(v1), readyText);
  await shot('3-ready-v2');
  check(`v${v2} 只下载了一次`, requests.filter(u => u.endsWith('/' + pkgs[v2].file)).length === 1, requests.filter(u => !u.endsWith('latest.json')));
  check('替换目标在重启前没动', sha(fs.readFileSync(path.join(resources, 'app.asar'))) === asarBefore);

  // 6. 真实退出（用户关 Hub）→ 替换脚本换文件；下次打开就是新版。
  await c.close().catch(() => {}); c = null;
  await gracefulQuit(hub); hub = null;
  const resultFile = path.join(dataDir, 'app-update', 'last-result.json');
  for (const end = Date.now() + 3 * 60000; Date.now() < end && !fs.existsSync(resultFile);) await sleep(1000);
  const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8').replace(/^﻿/, '')) : null;
  check('退出后替换脚本写了结果', !!result, result);
  check(`一次重启直接到 v${v2}`, !!result && result.ok === true && result.version === v2, result);
  check(`替换后 app.asar 与内源 v${v2} 更新包里的一致`, sha(fs.readFileSync(path.join(resources, 'app.asar'))) === expectAsar);
  // 关 Hub 时换上（applyOnQuit）按设计不重开程序：确认没有留下本次数据目录的 Hub 进程（有就记下并结束）。
  await sleep(5000);
  const left = hubProcs();
  report.pids.push(...left.map(p => p.pid));
  check('退出替换后没有残留或被重开的 Hub 进程', left.length === 0, left);
  for (const p of left) { try { process.kill(p.pid); } catch {} }
  report.updateLog = (() => { try { return fs.readFileSync(path.join(dataDir, 'app-update', 'apply.log'), 'utf8').split(/\r?\n/).slice(-30); } catch { return null; } })();
}

main().catch(error => { report.error = String(error.stack || error); console.error(error); })
  .finally(async () => {
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (server) server.close();
    report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
    report.finishedAt = new Date().toISOString();
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exit(report.passed ? 0 : 1);
  });
