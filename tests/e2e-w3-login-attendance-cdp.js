'use strict';
//   阶段 0：假站已登录 → 打开考勤页自动读到 8 天；
//   阶段 1：假站改成停在密码页 → 点「刷新」→ 出现细横幅「w3 登录已失效，数据停在 HH:MM」+「登录 w3」+ 关闭；点关闭横幅消失；
//   阶段 2：再点「刷新」（新的一次失败）横幅重新出现；假站恢复 → 点「登录 w3」→ 右上角变「w3 已登录」→ 主进程自动重读考勤（reason = w3-login-ok）且成功。
// 用法：node tests/e2e-w3-login-attendance-cdp.js --out <新目录> [--electron <electron.exe>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const card = d => ({ attendanceDate: d, clockInDate: d, earlyClockInTime: '08:50', lateClockInTime: '19:30', earlyClockTag: '智,S', lateClockTag: '智,S', dataSource: 'realtime' });
const LOGIN_PAGE = '<!doctype html><meta charset="utf-8"><title>登录</title><body>账号登录 <input type="password"> 忘记密码</body>';
const ATT_PAGE = `<!doctype html><meta charset="utf-8"><title>考勤</title><body><div id="app"><h1>我的考勤</h1><span id="t">打卡记录</span><div id="out"></div></div><script>
  document.getElementById('t').onclick=()=>fetch('/attendanceCompanion/services/attendance/card/queryCardRecord',{method:'POST',body:'{"jsonParam":"x"}'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent='共 '+j.length+' 天'});
  </script>`;

async function run() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-login-attendance-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3att-e2e-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: true, w3: false }));
  const state = { mode: 'ok' };
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(state.mode === 'login' ? 401 : 200, { 'content-type': 'application/json' }); res.end(state.mode === 'login' ? '{}' : '{"uid":"e2e"}'); return; }
    if (req.url.includes('queryCardRecord')) {
      const days = Array.from({ length: 8 }, (_, i) => new Date(Date.now() - (i + 1) * 86400000).toISOString().slice(0, 10));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(days.map(card))); return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (state.mode === 'login') res.end(LOGIN_PAGE);
    else if (req.url.startsWith('/apps/attendanceflow')) res.end(ATT_PAGE);
    else res.end(`<!doctype html><meta charset="utf-8"><title>门户</title><body>${'门户首页内容 '.repeat(30)}</body>`);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ev = { steps: [], rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'w3-login-attendance',
      ...(arg('--electron') ? { executablePath: arg('--electron') } : {}),
      extraEnv: {
        CLAUDE_HUB_COMPANY_ATTENDANCE: '1', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_ATTENDANCE_EDGE: '1',
        CLAUDE_HUB_ATTENDANCE_URL: `${base}/apps/attendanceflow/#/myAttendance`,
        CLAUDE_HUB_W3_URL: `${base}/`, CLAUDE_HUB_W3_TIMER: '0', AI_HUB_W3_TEST_LOGIN_HEADLESS: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(400); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); ev.steps.push('shot ' + name); };
    const P = `document.getElementById('company-attendance-page')`;
    const st = () => c.eval(`require('electron').ipcRenderer.invoke('company-attendance:status').then(s=>({ok:s.lastResult&&s.lastResult.ok,needsLogin:!!(s.lastResult&&s.lastResult.needsLogin),via:s.lastResult&&s.lastResult.via,reason:s.lastResult&&s.lastResult.reason,got:s.lastResult&&s.lastResult.got,at:s.lastResult&&s.lastResult.at,syncing:!!s.syncing}))`);
    const idle = label => wait(`require('electron').ipcRenderer.invoke('company-attendance:status').then(s=>!s.syncing&&!!s.lastResult)`, label, 200000);
    const banner = () => c.eval(`!!${P}.querySelector('[data-att-w3-stale]')`);

    await wait(`!!document.getElementById('btn-company-attendance')`, 'nav button', 60000);
    await c.eval(`document.getElementById('btn-company-attendance').click()`);
    await wait(`(()=>{const p=${P};return p&&!p.hidden})()`, 'page open');
    // 阶段 0：打开页面自动读一次，读到 8 天。
    await wait(`${P}.querySelector('.att-hero')`, 'hero', 200000);
    await idle('first read');
    ev.stage0 = await st();
    const routes = () => JSON.parse(fs.readFileSync(path.join(data, 'w3-login', 'route-stats.json'), 'utf8')).attendance;
    ev.stage0.centerReads = routes().center || 0;
    if (!ev.stage0.ok || ev.stage0.via !== 'edge' || ev.stage0.centerReads < 1) throw Error('Initial attendance read did not use the sign-in center');
    // 阶段 1：w3 失效 → 刷新失败 → 细横幅。
    state.mode = 'login';
    await c.eval(`${P}.querySelector('[data-att="sync"]').click()`);
    await sleep(1000);
    await idle('fail read');
    ev.stage1 = { result: await st() };
    await wait(`!!${P}.querySelector('[data-att-w3-stale]')`, 'stale banner', 20000);
    const bt = await c.eval(`${P}.querySelector('[data-att-w3-stale]').innerText`);
    ev.stage1.text = bt;
    ev.stage1.okText = /w3 登录已失效，数据停在/.test(bt) && /登录 w3/.test(bt);
    ev.stage1.hasClose = await c.eval(`!!${P}.querySelector('[data-att="dismiss-w3"]')`);
    await shot('01-考勤-w3失效横幅');
    await c.eval(`${P}.querySelector('[data-att="dismiss-w3"]').click()`);
    await sleep(300);
    ev.stage1.dismissed = !(await banner());
    // 阶段 2：新的一次失败 → 横幅重新出现；再登录 w3 → 自动重读。
    await c.eval(`${P}.querySelector('[data-att="sync"]').click()`);
    await sleep(1000);
    await idle('fail read 2');
    await wait(`!!${P}.querySelector('[data-att-w3-stale]')`, 'stale banner again', 20000);
    ev.stage2 = { reappeared: true };
    const before = (await st()).at;
    state.mode = 'ok';
    await c.eval(`${P}.querySelector('[data-att="w3login"]').click()`);
    await sleep(300);
    ev.stage2.busy = /正在登录 w3/.test(await c.eval(`${P}.innerText`)) || /正在登录 w3/.test(await c.eval(`document.getElementById('w3-login-pill')?.innerText||''`));
    await wait(`/w3 已登录/.test(document.getElementById('w3-login-pill')?.innerText||'')`, 'w3 ok', 120000);
    await wait(`require('electron').ipcRenderer.invoke('company-attendance:status').then(s=>s.lastResult&&s.lastResult.reason==='w3-login-ok'&&!s.syncing&&s.lastResult.at!==${JSON.stringify(before)})`, 'attendance resync', 200000);
    ev.stage2.after = await st();
    ev.stage2.after.centerReads = routes().center || 0;
    ev.stage2.bannerGone = !(await banner());
    await shot('02-登录w3后-考勤自动重读');
    ev.pass = ev.stage0.ok && ev.stage0.got === 8 && ev.stage1.result.needsLogin && ev.stage1.okText && ev.stage1.hasClose && ev.stage1.dismissed
      && ev.stage2.busy && ev.stage2.after.ok && ev.stage2.after.via === 'edge' && ev.stage2.after.centerReads > ev.stage0.centerReads
      && ev.stage2.after.reason === 'w3-login-ok' && ev.stage2.bannerGone && !ev.rendererErrors.length;
  } catch (e) { ev.error = e.message; ev.logTail = e.logTail || (hub && hub.log ? hub.log().slice(-30).join('\n') : ''); ev.pass = false; }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* */ }
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(JSON.stringify({ pass: ev.pass, out, error: ev.error, stage0: ev.stage0, stage1: ev.stage1 && { ...ev.stage1, text: undefined }, stage2: ev.stage2, rendererErrors: ev.rendererErrors.slice(0, 3) }));
  process.exit(ev.pass ? 0 : 1);
}
run();
