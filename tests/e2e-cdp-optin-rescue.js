'use strict';
// 调试端口按需开启（2026-12-09，安全评审 P0-2）隔离 Hub 实测：
//   1) E2E 启动器自带端口：CDP 照常可用，控制文件 cdpPort = 该端口，救援接口（hookPort + token）可用；
//   2) 普通启动（不带端口、不设开关）：控制文件 cdpPort = null、没有 DevToolsActivePort、救援接口照常可用；
//   3) CLAUDE_HUB_ENABLE_CDP=1：自动分配端口写进控制文件且可连。
//   4) CLAUDE_HUB_NO_CDP=1 + 命令行自带端口：端口真的不监听（复审 P1-1）；
//   5) 大写 --REMOTE-DEBUGGING-PORT=<端口>（Windows）：识别为已开，控制文件写真实端口且可连（复审 P1-2）；
//   6) 重复开关：最后一个生效，控制文件写最后那个端口（复审 P1-2）。
// 子进程提前退出（缺依赖、启动崩溃）立即报错，不空等（复审 P2-3）。
// 全程隔离数据目录、后台窗口模式；只结束自己拉起的进程。输出一行 JSON 摘要。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const L = require('./helpers/hub-launcher');

const ROOT = path.resolve(__dirname, '..');
const wait = ms => new Promise(r => setTimeout(r, ms));

function getJson(url, ms = 2000) {
  return new Promise(resolve => {
    const req = http.get(url, { timeout: ms }, res => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(b) }); } catch { resolve({ status: res.statusCode }); } }); });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve({ status: 0 }));
  });
}
function postEscape(port, token) {
  return new Promise(resolve => {
    const body = JSON.stringify({ token });
    const req = http.request({ host: '127.0.0.1', port, path: '/api/escape-home', method: 'POST', timeout: 5000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve(0));
    req.end(body);
  });
}
// 主窗口刚建好前救援接口会回 503（renderer 不可达），最多等 20 秒。
async function escapeOk(port, token) {
  let code = 0;
  for (let i = 0; i < 40; i += 1) { code = await postEscape(port, token); if (code !== 503 && code !== 0) return code; await wait(500); }
  return code;
}
async function waitControl(dataDir, pid, ms = 60000, child = null) {
  const file = path.join(dataDir, 'control', `${pid}.json`);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 还没写 */ }
    if (child && child.exitCode !== null) throw new Error(`Hub 进程提前退出（exit ${child.exitCode}）`);
    await wait(300);
  }
  return null;
}
// 直接拉起隔离 Hub（不带 --remote-debugging-port），用来测默认与开关两种情况。
async function launchRaw(dataDir, extraEnv, extraArgs = []) {
  const env = L.buildIsolatedHubEnv(dataDir, extraEnv, process.env, { windowMode: 'background' });
  fs.mkdirSync(path.join(env.CLAUDE_HUB_DATA_DIR, 'electron-userdata'), { recursive: true });
  const ud = path.join(env.CLAUDE_HUB_DATA_DIR, 'electron-userdata');
  // 预先放一个陈旧的 DevToolsActivePort：不开端口时 Hub 启动后应把它删掉（复审细则 ③）；开着时会被 Chromium 覆盖。
  fs.writeFileSync(path.join(ud, 'DevToolsActivePort'), ['9222', '/devtools/browser/stale'].join(String.fromCharCode(10)));
  const child = spawn(L.resolveElectronExe(), [ROOT, `--user-data-dir=${ud}`, ...extraArgs], { env, cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  return { child, dataDir: env.CLAUDE_HUB_DATA_DIR, ud };
}

async function caseDefault(extraEnv, name, extraArgs = [], probePorts = []) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `cdp-${name}-`));
  const h = await launchRaw(dataDir, extraEnv, extraArgs);
  try {
    const c = await waitControl(h.dataDir, h.child.pid, 60000, h.child);
    if (!c) return { name, error: 'no control file' };
    await wait(1500);
    const dtap = fs.existsSync(path.join(h.ud, 'DevToolsActivePort'));
    const cdp = c.cdpPort ? (await getJson(`http://127.0.0.1:${c.cdpPort}/json/version`)).status : null;
    const probes = {};
    for (const p of probePorts) probes[p] = (await getJson(`http://127.0.0.1:${p}/json/version`)).status;
    const escape = await escapeOk(c.hookPort, c.token);
    const badToken = await postEscape(c.hookPort, 'wrong');
    return { name, cdpPort: c.cdpPort, devToolsActivePort: dtap, cdpReachable: cdp, probes, sessionExclusiveVersion: c.sessionExclusiveVersion, escape, badToken };
  } finally {
    await L._terminateSpawnedChild(h.child).catch(() => {});
    await wait(800);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 留给系统清 */ }
  }
}

async function caseE2E() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-e2e-'));
  const port = 9500 + Math.floor(Math.random() * 400);
  const hub = await L.launchIsolatedHub({ dataDir, port, label: 'cdp-optin', windowMode: 'background' });
  try {
    const c = await waitControl(hub.dataDir, hub.pid);
    const ver = await getJson(`http://127.0.0.1:${port}/json/version`);
    const escape = c ? await escapeOk(c.hookPort, c.token) : 0;
    return { name: 'e2e-launcher', port, cdpPort: c && c.cdpPort, cdpReachable: ver.status, sessionExclusiveVersion: c && c.sessionExclusiveVersion, escape };
  } finally {
    await L.gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 留给系统清 */ }
  }
}

(async () => {
  const out = [];
  const base = 19600 + Math.floor(Math.random() * 300);
  const [pOff, pUp, pA, pB] = [base, base + 1, base + 2, base + 3];
  for (const run of [() => caseDefault({}, 'default'), () => caseDefault({ CLAUDE_HUB_ENABLE_CDP: '1' }, 'enable'), caseE2E,
    () => caseDefault({ CLAUDE_HUB_NO_CDP: '1' }, 'nocdp-argv', [`--remote-debugging-port=${pOff}`], [pOff]),
    () => caseDefault({}, 'upper', [`--REMOTE-DEBUGGING-PORT=${pUp}`], [pUp]),
    () => caseDefault({}, 'dup', [`--remote-debugging-port=${pA}`, `--remote-debugging-port=${pB}`], [pA, pB])]) {
    try { out.push(await run()); } catch (e) { out.push({ error: String(e && e.message || e).slice(0, 200) }); }
  }
  const [d, en, e2e, nc, up, dup] = out;
  const ok = d.cdpPort === null && d.devToolsActivePort === false && d.escape === 200 && d.badToken === 403 && d.sessionExclusiveVersion === 1
    && Number.isInteger(en.cdpPort) && en.cdpReachable === 200 && en.escape === 200
    && e2e.cdpPort === e2e.port && e2e.cdpReachable === 200 && e2e.escape === 200
    && nc.cdpPort === null && nc.probes && nc.probes[pOff] === 0 && nc.devToolsActivePort === false && nc.escape === 200
    && (process.platform !== 'win32' || (up.cdpPort === pUp && up.probes[pUp] === 200))
    && dup.cdpPort === pB && dup.probes && dup.probes[pB] === 200 && dup.probes[pA] === 0;
  console.log(JSON.stringify({ ok, cases: out }));
  process.exitCode = ok ? 0 : 1;
})();
