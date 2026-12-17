'use strict';
// 「手动登录」按钮 真机端到端（2026-12-17）：在公司测试电脑上起隔离数据目录的 HUB-H（隐藏窗口、真实主进程、真实门户），
// 经 CDP 在渲染进程里打开登录面板、点 w3 一行的「手动登录」，主进程用系统默认浏览器打开本机回调地址，浏览器走公司登录
// （xGate 免密）后跳回，Hub 写资料、核验门户。不拦截任何 IPC。三个场景：
//   1 fresh   全新用户（空数据目录）点「手动登录」→ 期望 ok、lastMethod=browser；再读一次考勤、确认一次门户
//   2 again   接着在已登录状态再点一次 → 期望回到 ok，中途没有 need-login / cancelled 终态
//   3 noedge  Edge 不可用：新的隔离实例，用 NODE_OPTIONS 预加载一个只在本进程生效的垫片，让「找 Edge」查不到
//             （不改注册表、不动任何程序）。按 12-17 定稿：照样开默认浏览器，先 logging-in + browser-waiting + edgeBlock，
//             浏览器登好后凭据只暂存内存，终态 error / no-edge / parked=true
// 每个场景记：按钮在不在、禁没禁用、点击后状态变化时间线、终态、耗时、默认浏览器有没有被打开（点击前后浏览器进程差异）。
// 结束只关本次新起的默认浏览器顶层进程（点击前没有该浏览器在跑、命令行不带 --user-data-dir、不在测试目录、点击后才出现）。
// 输出不含任何 Cookie、网址、账号、姓名：状态只取 state/reason/步骤，日志行把公司域名换成 <域>。
//   node tests/real-w3-manual-login-hub-e2e.js --out <结果.json> [--scenarios 1,2,3] [--wait-min 4] [--dry]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const DOMAIN = require('../core/company-domain').DEFAULT_DOMAIN;

const REPO = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), `w3-manual-e2e-${Date.now()}.json`)));
const SCEN = String(arg('--scenarios', '1,2,3')).split(',').filter(Boolean);
const DRY = argv.includes('--dry'); // 只起实例、看按钮和状态，不点击（本机自检脚本用）
const WAIT_MS = Math.max(1, Math.min(10, Number(arg('--wait-min', 4)) || 4)) * 60000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const redact = s => String(s || '').split(DOMAIN).join('<域>').replace(/https?:\/\/\S+/g, '<url>').slice(0, 200);
const BROWSERS = ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', '360se.exe', '360chrome.exe'];
const PROG = [[/^ChromeHTML/i, 'chrome.exe'], [/^MSEdge/i, 'msedge.exe'], [/^Firefox/i, 'firefox.exe'], [/^Brave/i, 'brave.exe'], [/^Opera/i, 'opera.exe'], [/^360/i, '360se.exe']];

function ps(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
}
function defaultBrowser() {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', '/v', 'ProgId'], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
    const progId = (/ProgId\s+REG_SZ\s+(\S+)/i.exec(out) || [])[1] || '';
    const hit = PROG.find(([re]) => re.test(progId));
    return { progId, exe: hit ? hit[1] : '' };
  } catch { return { progId: '', exe: '' }; }
}
// 浏览器进程快照：{pid,ppid,name,ud(命令行带 --user-data-dir),headless,ours(在测试目录里),created}
function procs(testRoot) {
  const filter = BROWSERS.map(n => `Name='${n}'`).join(' or ');
  let list = [];
  try {
    const raw = ps(`Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`).trim();
    list = raw ? [].concat(JSON.parse(raw)) : [];
  } catch { list = []; }
  const root = String(testRoot || '').toLowerCase().replace(/\//g, '\\');
  return list.map(p => {
    const cl = String(p.CommandLine || '').toLowerCase().replace(/\//g, '\\');
    return { pid: p.ProcessId, ppid: p.ParentProcessId, name: String(p.Name || '').toLowerCase(), ud: cl.includes('--user-data-dir'), headless: cl.includes('--headless'), ours: !!root && cl.includes(root), child: cl.includes('--type=') };
  });
}
function browserDiff(before, after, exe) {
  const had = new Set(before.map(p => p.pid));
  const fresh = after.filter(p => !had.has(p.pid) && !p.ours && !p.headless);
  const ofDefault = fresh.filter(p => !exe || p.name === exe);
  const runningBefore = before.some(p => p.name === exe && !p.child && !p.ud && !p.ours && !p.headless);
  const top = ofDefault.filter(p => !p.child && !p.ud);
  return { newCount: fresh.length, newOfDefault: ofDefault.length, newTop: top.map(p => p.pid), runningBefore, opened: ofDefault.length > 0 };
}

async function launch(root, name, extraEnv = {}) {
  const data = path.join(root, name);
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true, w3: false }));
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: `w3-manual-${name}`,
    ...(arg('--electron') ? { executablePath: arg('--electron') } : {}),
    extraEnv: { CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', ...extraEnv } });
  const c = await connectFirstPage(hub);
  const errors = [];
  c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(redact(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)); } catch { /* */ } });
  await c.send('Runtime.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const ev = async (expr, timeoutMs = 30000) => {
    const r = await c.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: timeoutMs });
    if (r.exceptionDetails) throw new Error(redact(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  for (let i = 0; i < 120 && !(await ev('!!window.__w3LoginPill').catch(() => false)); i++) await sleep(500);
  return { hub, c, ev, errors, data };
}
// 只取不含个人信息的字段。
const STATUS = `require('electron').ipcRenderer.invoke('w3-login:status').then(s => ({ state: s.state, reason: s.reason || '', step: (s.chain && s.chain.step) || '', edgeBlock: s.edgeBlock || '', parked: !!s.parked, lastMethod: s.lastMethod || '', enabled: !!s.enabled, xgate: s.xgate || '', defaultBrowser: s.defaultBrowser || '', browserLoginAvailable: !!s.browserLoginAvailable, hasSession: !!s.hasSession }))`;
const BUTTON = `(() => { const p = document.querySelector('.w3-panel'); if (!p) return { panel: false }; const b = p.querySelector('[data-w3="manual"]');
  const r = b && b.getBoundingClientRect(); const row = b && b.closest('.w3-row');
  return { panel: true, present: !!b, disabled: b ? !!b.disabled : null, visible: !!(r && r.width > 0 && r.height > 0), label: b ? b.textContent.trim() : '',
    rowTitle: row ? ((row.querySelector('.w3-row-state') || row.querySelector('.w3-row-title') || {}).textContent || '').trim().slice(0, 30) : '' }; })()`;
const ROWTEXT = `(() => { const b = document.querySelector('.w3-panel [data-w3="manual"]'); const row = b ? b.closest('.w3-row') : document.querySelector('.w3-panel .w3-row'); return row ? row.innerText.replace(/\\d+/g, '#').replace(/\\s+/g, ' ').trim().slice(0, 120) : ''; })()`;

async function clickManual(ctx, { testRoot, exe, terminalOk }) {
  const { ev } = ctx;
  await ev(`(() => { window.__w3LoginPill.closePanel(); window.__w3LoginPill.openPanel({ skipW3Check: true }); return true; })()`);
  await sleep(600);
  const button = await ev(BUTTON);
  const before = await ev(STATUS);
  const procBefore = procs(testRoot);
  const res = { button, before, timeline: [], rowAfter1s: '', firstChange: null };
  if (!button.present || button.disabled) { res.skipped = 'button missing or disabled'; return res; }
  if (DRY) { res.skipped = 'dry'; res.procCount = procBefore.length; res.rowBefore = await ev(ROWTEXT).catch(() => ''); return res; }
  const t0 = Date.now();
  await ev(`(() => { document.querySelector('.w3-panel [data-w3="manual"]').click(); return true; })()`);
  let last = '', seenBusy = false, rowCaptured = false, final = null;
  while (Date.now() - t0 < WAIT_MS) {
    const s = await ev(STATUS).catch(e => ({ state: 'eval-error', reason: redact(e.message) }));
    const t = Date.now() - t0;
    const key = `${s.state}|${s.reason}|${s.step}|${s.edgeBlock}`;
    if (key !== last) { res.timeline.push({ t, state: s.state, reason: s.reason, step: s.step, edgeBlock: s.edgeBlock }); last = key; if (!res.firstChange && res.timeline.length > 0 && key !== `${before.state}|${before.reason}|${before.step}|${before.edgeBlock}`) res.firstChange = { t, state: s.state, reason: s.reason }; }
    if (!rowCaptured && t >= 1000) { rowCaptured = true; res.rowAfter1s = await ev(ROWTEXT).catch(() => ''); res.stateAt1s = { state: s.state, reason: s.reason }; }
    if (s.state === 'logging-in' || s.state === 'checking') seenBusy = true;
    if ((seenBusy || t > 15000) && s.state !== 'logging-in' && s.state !== 'checking' && rowCaptured) { final = s; break; }
    await sleep(t < 3000 ? 100 : 500);
  }
  res.ms = Date.now() - t0;
  if (!final) { res.timedOut = true; await ev(`require('electron').ipcRenderer.invoke('w3-login:cancel').then(() => true)`).catch(() => {}); await sleep(2000); final = await ev(STATUS).catch(() => ({})); }
  res.final = final;
  await sleep(1500);
  const procAfter = procs(testRoot);
  res.browser = browserDiff(procBefore, procAfter, exe);
  res.buttonAfter = await ev(BUTTON).catch(() => null);
  res.terminalOk = terminalOk(res);
  return res;
}
function hubLog(hub) {
  const lines = (hub && typeof hub.log === 'function' ? hub.log() : []) || [];
  return lines.filter(l => /w3-login|manual login|login start|edge precheck|login (ok|failed)|browser/i.test(l)).slice(-25).map(redact);
}

async function main() {
  const out = { startedAt: new Date().toISOString(), domainSet: !!DOMAIN, scenarios: {} };
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3manual-real-'));
  const db = defaultBrowser();
  out.defaultBrowser = db;
  try { out.xgate = await require('../core/company-xgate').probeXgate(); } catch { out.xgate = 'unknown'; }
  out.browserProcsAtStart = procs(testRoot).filter(p => !p.child).map(p => `${p.name}${p.ud ? '+ud' : ''}${p.headless ? '+headless' : ''}`);
  const toClose = new Set();
  let ctx = null;
  try {
    if (SCEN.includes('1') || SCEN.includes('2')) {
      ctx = await launch(testRoot, 'data-main');
      if (SCEN.includes('1')) {
        const r = await clickManual(ctx, { testRoot, exe: db.exe, terminalOk: x => x.final && x.final.state === 'ok' && x.final.lastMethod === 'browser' });
        if (r.browser && !r.browser.runningBefore) r.browser.newTop.forEach(p => toClose.add(p));
        // 门户：再确认一次（真实门户）；考勤：真实读一次，只记成功与否、条数、方式。
        if (!DRY) try {
          const chk = await ctx.ev(`require('electron').ipcRenderer.invoke('w3-login:check', { reason: 'user' }).then(s => ({ state: s.state, reason: s.reason || '' }))`, 120000);
          r.portalCheck = chk;
        } catch (e) { r.portalCheck = { error: redact(e.message) }; }
        if (!DRY) try {
          const t = Date.now();
          const a = await ctx.ev(`Promise.race([require('electron').ipcRenderer.invoke('company-attendance:sync'), new Promise(r => setTimeout(() => r({ timeout: true }), 240000))]).then(s => s && s.timeout ? { timeout: true } : ({ ok: !!(s && s.lastResult && s.lastResult.ok), got: s && s.lastResult ? Number(s.lastResult.got) || 0 : null, via: (s && s.lastResult && s.lastResult.via) || '', reason: (s && s.lastResult && s.lastResult.reason) || '', needsLogin: !!(s && s.lastResult && s.lastResult.needsLogin), error: s && s.error ? String(s.error).slice(0, 80) : '' }))`, 250000);
          r.attendance = { ...a, error: redact(a.error), ms: Date.now() - t };
        } catch (e) { r.attendance = { error: redact(e.message) }; }
        r.pass = !!(r.terminalOk && r.button.present && r.button.disabled === false && r.portalCheck && r.portalCheck.state === 'ok');
        out.scenarios.fresh = r;
      }
      if (SCEN.includes('2') && !DRY) {
        const r = await clickManual(ctx, { testRoot, exe: db.exe, terminalOk: x => x.final && x.final.state === 'ok' && !x.timeline.some(e => e.state === 'need-login' || e.reason === 'cancelled') });
        if (r.browser && !r.browser.runningBefore) r.browser.newTop.forEach(p => toClose.add(p));
        r.pass = !!(r.terminalOk && r.button.present && r.button.disabled === false);
        out.scenarios.again = r;
      }
      out.rendererErrorsMain = ctx.errors.slice(0, 5);
      out.hubLogMain = hubLog(ctx.hub);
      await gracefulQuit(ctx.hub).catch(() => {});
      ctx = null;
    }
    if (SCEN.includes('3')) {
      // 只在本进程生效的垫片：msedge.exe 一律「不存在」、注册表 App Paths 查 msedge.exe 一律「没有这一项」。加载后写一个标记文件。
      const shim = path.join(testRoot, 'no-edge-shim.js'), mark = path.join(testRoot, 'no-edge-shim.loaded');
      fs.writeFileSync(shim, `'use strict';
const fs = require('fs'), cp = require('child_process');
const isEdge = p => /msedge\\.exe$/i.test(String(p || ''));
const ex = fs.existsSync; fs.existsSync = p => (isEdge(p) ? false : ex(p));
const efs = cp.execFileSync; cp.execFileSync = function (f, a, ...rest) { if (/^reg(\\.exe)?$/i.test(String(f)) && Array.isArray(a) && a.some(x => /msedge\\.exe/i.test(String(x)))) throw new Error('shim: no edge'); return efs.call(this, f, a, ...rest); };
if (process.versions.electron && process.type === 'browser') { try { fs.writeFileSync(${JSON.stringify(mark)}, String(process.pid)); } catch {} }
`);
      ctx = await launch(testRoot, 'data-noedge', { NODE_OPTIONS: `--require "${shim.split(path.sep).join('/')}"` });
      const r = await clickManual(ctx, { testRoot, exe: db.exe, terminalOk: x => x.final && x.final.state === 'error' && x.final.reason === 'no-edge' && x.final.parked === true });
      if (r.browser && !r.browser.runningBefore) r.browser.newTop.forEach(p => toClose.add(p));
      r.shimLoaded = fs.existsSync(mark);
      r.edgeBlockShown = r.timeline.some(e => e.edgeBlock === 'no-edge') || (r.final && r.final.reason === 'no-edge');
      r.parkedLog = (ctx.hub && typeof ctx.hub.log === 'function' ? ctx.hub.log() : []).some(l => /browser cookies parked/.test(l));
      r.pass = !!(r.shimLoaded && r.terminalOk && r.edgeBlockShown && r.button.present && r.button.disabled === false);
      out.scenarios.noedge = r;
      out.rendererErrorsNoEdge = ctx.errors.slice(0, 5);
      out.hubLogNoEdge = hubLog(ctx.hub);
      await gracefulQuit(ctx.hub).catch(() => {});
      ctx = null;
    }
  } catch (e) {
    out.error = redact(e.stack || e.message);
    if (ctx) { out.hubLogTail = hubLog(ctx.hub); await gracefulQuit(ctx.hub).catch(() => {}); }
  } finally {
    // 只关本次新起的默认浏览器顶层进程（点击前该浏览器没在跑才会记进来）：先正常关，5 秒后还在再强制结束其进程树。
    out.closedBrowsers = [];
    for (const pid of toClose) {
      try { execFileSync('taskkill', ['/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 10000 }); } catch { /* 可能已退出 */ }
    }
    if (toClose.size) await sleep(5000);
    const alive = new Set(procs(testRoot).map(p => p.pid));
    for (const pid of toClose) {
      if (alive.has(pid)) { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 }); } catch { /* */ } }
      out.closedBrowsers.push(pid);
    }
    await sleep(2000);
    try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch { /* Edge 仍占用就留给系统清 */ }
  }
  out.pass = Object.values(out.scenarios).every(s => s.pass) && Object.keys(out.scenarios).length === SCEN.length;
  out.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  const brief = Object.fromEntries(Object.entries(out.scenarios).map(([k, s]) => [k, { pass: s.pass, button: s.button && { present: s.button.present, disabled: s.button.disabled }, first: s.firstChange, at1s: s.stateAt1s, final: s.final && { state: s.final.state, reason: s.final.reason, lastMethod: s.final.lastMethod, parked: s.final.parked }, ms: s.ms, opened: s.browser && s.browser.opened, edgeBlock: s.edgeBlockShown, parkedLog: s.parkedLog, att: s.attendance, portal: s.portalCheck }]));
  console.log(JSON.stringify({ pass: out.pass, defaultBrowser: out.defaultBrowser, xgate: out.xgate, scenarios: brief, error: out.error ? out.error.slice(0, 200) : undefined }));
  process.exitCode = out.pass ? 0 : 1;
}
main().catch(e => { console.log(JSON.stringify({ fatal: redact(e && e.message) })); process.exitCode = 1; });
