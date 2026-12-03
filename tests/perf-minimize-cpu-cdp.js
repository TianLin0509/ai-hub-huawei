'use strict';
// 最小化省电实测（2026-12-03 卡顿治理）：隔离 Hub（后台窗口、独立数据目录、替身 CodeAgent）开几个会话停在卡片页，
// 先在「可见」状态量一段 Hub 全部进程的 CPU，再最小化同样时长量一段，最后不抢焦点地还原，核对界面状态即时正确。
// CPU 口径：主进程里 app.getAppMetrics() 的各进程 cumulativeCPUUsage（秒）差值之和 ÷ 墙钟秒数（与任务管理器同口径：占一个核的百分比）。
// --mode real：最小化时界面按真实可见性暂停（AI_HUB_REAL_VISIBILITY_E2E=1）；--mode legacy：测试窗口豁免 → 等同改前「永远可见」。
// 用法：node tests/perf-minimize-cpu-cdp.js --mode real|legacy [--seconds 120] [--out <json>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const MODE = arg('mode', 'real');
const SECONDS = Number(arg('seconds', 120));
const REPO = path.join(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'minimize-cpu-'));
const OUT = arg('out', path.join(os.tmpdir(), `minimize-cpu-${MODE}-${Date.now()}.json`));
const log = m => console.error('[minimize] ' + m);
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// 主进程调试口（--inspect）上的最小 CDP 客户端：只用 Runtime.evaluate。
async function connectMain(port) {
  let list = null;
  for (let i = 0; i < 100 && !list; i++) { try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { await sleep(200); } }
  if (!list?.[0]?.webSocketDebuggerUrl) throw Error('main inspector not ready');
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } };
  const evaluate = expression => new Promise((res, rej) => {
    const myId = ++id; waiting.set(myId, m => m.error || m.result?.exceptionDetails ? rej(Error(j(m.error || m.result.exceptionDetails))) : res(m.result.result.value));
    ws.send(j({ id: myId, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  return { evaluate, close: () => ws.close() };
}
const METRICS = `(()=>{const {app}=process.mainModule.require('electron');return app.getAppMetrics().map(m=>({pid:m.pid,type:m.type,cpu:m.cpu.cumulativeCPUUsage||0,idle:m.cpu.idleWakeupsPerSecond}));})()`;
const WIN = `process.mainModule.require('electron').BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('renderer/index.html')||w.webContents.getURL().includes('renderer%5Cindex.html'))`;

async function measure(main, seconds) {
  const a = await main.evaluate(METRICS), t0 = Date.now();
  await sleep(seconds * 1000);
  const b = await main.evaluate(METRICS), wall = (Date.now() - t0) / 1000;
  const before = new Map(a.map(m => [m.pid, m]));
  const byType = {};
  let total = 0;
  for (const m of b) { const d = Math.max(0, m.cpu - (before.get(m.pid)?.cpu || 0)); total += d; byType[m.type] = (byType[m.type] || 0) + d; }
  const pct = v => Math.round(v / wall * 1000) / 10;
  return { wallS: Math.round(wall), cpuPct: pct(total), byTypePct: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, pct(v)])) };
}

async function main() {
  const data = path.join(ROOT, 'data'), work = path.join(ROOT, 'ws', '20261203-minimize'), personal = path.join(ROOT, 'codeagent-personal');
  for (const d of [data, work, personal]) fs.mkdirSync(d, { recursive: true });
  const R = { mode: MODE, seconds: SECONDS, startedAt: new Date().toISOString() };
  const inspectPort = await freePort();
  let hub = null, c = null, mainCdp = null;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'minimize-cpu',
      extraArgs: [`--inspect=${inspectPort}`], extraEnv: {
        AI_HUB_WORKSPACE_ROOT: path.dirname(work), AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
        CLAUDE_CONFIG_DIR: path.join(ROOT, 'unused-claude'), CODEX_HOME: path.join(ROOT, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
        ...(MODE === 'real' ? { AI_HUB_REAL_VISIBILITY_E2E: '1' } : {}),
      } });
    c = await connectFirstPage(hub);
    const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await c.eval(expr)) return; } catch {} await sleep(200); } throw Error('timeout ' + what); };
    await until('typeof sessions!=="undefined" && typeof selectSession==="function"', 'renderer', 90000);
    mainCdp = await connectMain(inspectPort);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const s = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: 'min-' + i, codeagentAccount: 'personal' } })})`);
      if (s?.id) ids.push(s.id);
    }
    await c.eval(`(selectSession(${j(ids[0])}),applyViewMode('card'),true)`);
    await sleep(30000); // 启动收尾
    R.visible = await measure(mainCdp, SECONDS);
    log('visible ' + j(R.visible));
    await c.eval(`(()=>{if(window.__ipcCount)return true;window.__ipcCount={};const inv=ipcRenderer.invoke.bind(ipcRenderer),snd=ipcRenderer.send.bind(ipcRenderer);
      ipcRenderer.invoke=(ch,...a)=>{if(window.__ipcOn)window.__ipcCount[ch]=(window.__ipcCount[ch]||0)+1;return inv(ch,...a);};
      ipcRenderer.send=(ch,...a)=>{if(window.__ipcOn)window.__ipcCount[ch]=(window.__ipcCount[ch]||0)+1;return snd(ch,...a);};return true;})()`);
    await mainCdp.evaluate(`(()=>{const w=${WIN};w.minimize();return w.isMinimized();})()`);
    await c.eval('(window.__ipcOn=true,true)');
    await sleep(3000);
    R.whileMinimized = await c.eval(`({hidden:document.hidden,bodyClass:document.body.classList.contains('hub-window-hidden')})`);
    R.minimized = await measure(mainCdp, SECONDS);
    R.ipcWhileMinimized = await c.eval('(window.__ipcOn=false,window.__ipcCount)');
    log('minimized ' + j(R.minimized) + ' ' + j(R.whileMinimized) + ' ipc ' + j(R.ipcWhileMinimized));
    const before = await c.eval('Date.now()');
    await mainCdp.evaluate(`(()=>{const w=${WIN};w.showInactive();return !w.isMinimized();})()`);
    await until(`!document.hidden`, 'visible again', 10000);
    R.restoreMs = (await c.eval('Date.now()')) - before;
    await sleep(1500);
    R.afterRestore = await c.eval(`({hidden:document.hidden,bodyClass:document.body.classList.contains('hub-window-hidden'),active:activeSessionId===${j(ids[0])},input:!!document.querySelector('#terminal-panel .floating-input-box')?.offsetParent})`);
    log('restore ' + R.restoreMs + 'ms ' + j(R.afterRestore));
  } catch (e) { R.error = e.message; log('fatal ' + e.stack); }
  finally {
    fs.writeFileSync(OUT, j(R, null, 2));
    console.log('RESULT ' + j(R));
    try { mainCdp?.close(); } catch {}
    try { c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
