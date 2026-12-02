'use strict';
//   阶段 1：假站点永远停在登录页（等同 xGate 没打开 w3 免密登录）→ 点「现在读取」→ 页面出现 xGate 提醒和「重试免密登录」，不弹任何登录窗口；
//   阶段 2：假站点改成「登录页闪 3 秒后自动跳回」（等同免密生效）→ 点「重试免密登录」→ 立刻显示「免密登录中…」和「已用 X 秒」→ 读到 8 天。
// 默认走真实无头 Edge（借本机 Edge 登录状态的副本，读完即删）；--no-edge 时只走 Hub 隐藏窗口。
// 用法：node tests/e2e-attendance-edge-login-cdp.js --out <新目录> [--electron <electron.exe>] [--no-edge]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const card = d => ({ attendanceDate: d, clockInDate: d, earlyClockInTime: '08:50', lateClockInTime: '19:30', earlyClockTag: '智,S', lateClockTag: '智,S', dataSource: 'realtime' });

function fakeSite(state) {
  const page = () => (state.mode === 'stuck'
    ? '<!doctype html><meta charset="utf-8"><title>登录</title><body>账号登录 <input type="password"> 忘记密码 正在尝试xGate免密登录...</body>'
    : `<!doctype html><meta charset="utf-8"><title>考勤</title><body><div id="sso">账号登录 <input type="password"> 正在尝试xGate免密登录...</div>
    <div id="app" style="display:none"><h1>我的考勤</h1><span id="t">打卡记录</span><div id="out"></div></div><script>
    setTimeout(()=>{document.getElementById('sso').remove();document.getElementById('app').style.display='';},3000);
    document.getElementById('t').onclick=()=>fetch('/attendanceCompanion/services/attendance/card/queryCardRecord',{method:'POST',body:'{"jsonParam":"x"}'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent='共 '+j.length+' 天'});
    </script>`);
  const srv = http.createServer((req, res) => {
    if (req.url.includes('queryCardRecord')) {
      const days = Array.from({ length: 8 }, (_, i) => { const d = new Date(Date.now() - (i + 1) * 86400000); return d.toISOString().slice(0, 10); });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(days.map(card))); return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page());
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function run() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'att-edge-login-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const noEdge = process.argv.includes('--no-edge');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-login-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true }));
  const state = { mode: 'stuck' };
  const srv = await fakeSite(state);
  const ev = { edge: !noEdge, steps: [], rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'attendance-edge-login',
      ...(arg('--electron') ? { executablePath: arg('--electron') } : {}),
      extraEnv: {
        CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_ATTENDANCE_EDGE: noEdge ? '0' : '1',
        CLAUDE_HUB_ATTENDANCE_URL: `http://127.0.0.1:${srv.address().port}/apps/attendanceflow/#/myAttendance`,
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(500); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); ev.steps.push('shot ' + name); };
    const P = `document.getElementById('company-attendance-page')`;
    const text = () => c.eval(`${P}?.innerText || ''`);
    const windows = () => c.eval(`ipcRenderer.invoke('company-attendance:status').then(()=>true)`);

    await wait(`!!document.getElementById('btn-company-attendance')`, 'nav button');
    await c.eval(`document.getElementById('btn-company-attendance').click()`);
    await wait(`(()=>{const p=${P};return p&&!p.hidden})()`, 'page open');
    // 阶段 1：停在登录页。打开页面会自动读一次；等它结束（Edge 登录页宽限 25 秒）。
    const t0 = Date.now();
    await wait(`(()=>{const b=${P}.querySelector('[data-att="login"]');return b&&!b.disabled})()`, 'retry button', 150000);
    ev.stage1 = { tookSec: Math.round((Date.now() - t0) / 1000), text: (await text()).slice(0, 600) };
    ev.stage1.hasHint = /w3 免密登录/.test(ev.stage1.text);
    ev.stage1.buttonLabel = await c.eval(`${P}.querySelector('[data-att="login"]').textContent`);
    ev.stage1.lastResult = await c.eval(`ipcRenderer.invoke('company-attendance:status').then(s=>({ok:s.lastResult.ok,needsLogin:s.lastResult.needsLogin,error:s.lastResult.error,hint:s.lastResult.loginHint}))`);
    await shot('01-停在登录页-xGate提醒');
    await windows();
    // 阶段 2：免密生效，点「重试免密登录」。
    state.mode = 'ok';
    await c.eval(`${P}.querySelector('[data-att="login"]').click()`);
    await sleep(400);
    ev.stage2 = { during: (await text()).slice(0, 300) };
    ev.stage2.busyShown = /免密登录中|免密读取考勤/.test(ev.stage2.during);
    await sleep(2200);
    ev.stage2.elapsedShown = /已用 [1-9]\d* 秒/.test(await text());
    await shot('02-免密登录中');
    const t1 = Date.now();
    await wait(`${P}.querySelector('.att-hero')`, 'hero after login', 150000);
    ev.stage2.tookSec = Math.round((Date.now() - t1) / 1000) + 3;
    ev.stage2.lastResult = await c.eval(`ipcRenderer.invoke('company-attendance:status').then(s=>({ok:s.lastResult.ok,via:s.lastResult.via,got:s.lastResult.got,reason:s.lastResult.reason}))`);
    await shot('03-登录成功');
    ev.pass = ev.stage1.hasHint && ev.stage1.lastResult.needsLogin && ev.stage2.busyShown && ev.stage2.elapsedShown && ev.stage2.lastResult.ok && ev.stage2.lastResult.got === 8
      && (noEdge || ev.stage2.lastResult.via === 'edge') && !ev.rendererErrors.length;
  } catch (e) { ev.error = e.message; ev.logTail = e.logTail || (hub && hub.log ? hub.log().slice(-30).join('\n') : ''); ev.pass = false; }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* */ }
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(JSON.stringify({ pass: ev.pass, out, error: ev.error, stage1: ev.stage1 && { tookSec: ev.stage1.tookSec, hasHint: ev.stage1.hasHint, button: ev.stage1.buttonLabel, hint: ev.stage1.lastResult?.hint?.title }, stage2: ev.stage2 && { busy: ev.stage2.busyShown, elapsed: ev.stage2.elapsedShown, tookSec: ev.stage2.tookSec, result: ev.stage2.lastResult }, rendererErrors: ev.rendererErrors.length }));
  process.exit(ev.pass ? 0 : 1);
}
run();
