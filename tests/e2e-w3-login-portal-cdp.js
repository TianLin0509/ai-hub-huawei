'use strict';
//   假门户先停在密码页 → 打开门户页 → 失败卡是「门户需要先登录 w3」+「登录 w3」（不再是「重试免密登录」）；
//   假门户改为已登录 → 点「登录 w3」→ 右上角变「w3 已登录」→ 主进程自动重读门户（lastResult.reason = w3-login-ok），且这次读走的是登录中心资料。
// 用法：node tests/e2e-w3-login-portal-cdp.js --out <新目录> [--electron <electron.exe>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

async function run() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-login-portal-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3portal-e2e-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: false, w3: true }));
  let mode = 'login';
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(mode === 'login' ? 401 : 200, { 'content-type': 'application/json' }); res.end(mode === 'login' ? '{}' : '{"uid":"e2e"}'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (mode === 'login') res.end('<!doctype html><meta charset="utf-8"><title>登录</title><body>账号登录 <input type="password"> 忘记密码</body>');
    else res.end(`<!doctype html><meta charset="utf-8"><title>门户</title><body>${'门户首页内容 '.repeat(30)}</body>`);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const ev = { steps: [], rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'w3-login-portal',
      ...(arg('--electron') ? { executablePath: arg('--electron') } : {}),
      extraEnv: {
        CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_W3_URL: `http://127.0.0.1:${srv.address().port}/`, CLAUDE_HUB_W3_LOGIN_GRACE_MS: '8000',
        AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(400); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); ev.steps.push('shot ' + name); };
    const P = `document.getElementById('company-w3-page')`;
    await wait(`!!document.getElementById('btn-company-w3')`, 'nav button', 60000);
    await c.eval(`document.getElementById('btn-company-w3').click()`);
    await wait(`(()=>{const p=${P};return p&&!p.hidden})()`, 'page open');
    await wait(`!!${P}.querySelector('[data-w3="w3login"]')`, 'w3login button', 180000);
    const t1 = await c.eval(`${P}.innerText`);
    ev.first = { title: /门户需要先登录 w3/.test(t1), noRelogin: !(await c.eval(`!!${P}.querySelector('[data-w3="relogin"]')`)),
      via: await c.eval(`require('electron').ipcRenderer.invoke('company-w3:status').then(s=>s.lastResult&&s.lastResult.loginCopy)`) };
    await shot('01-门户-需要先登录w3');
    mode = 'ok';
    await c.eval(`${P}.querySelector('[data-w3="w3login"]').click()`);
    await sleep(300);
    ev.click = { busy: /正在登录 w3/.test(await c.eval(`${P}.innerText`)) };
    await wait(`/w3 已登录/.test(document.getElementById('w3-login-pill')?.innerText||'')`, 'w3 ok', 120000);
    await wait(`require('electron').ipcRenderer.invoke('company-w3:status').then(s=>s.lastResult&&s.lastResult.reason==='w3-login-ok')`, 'portal resync', 120000);
    const st = await c.eval(`require('electron').ipcRenderer.invoke('company-w3:status').then(s=>({reason:s.lastResult.reason,kind:s.lastResult.kind||'',ok:s.lastResult.ok,shared:!!(s.lastResult.loginCopy&&s.lastResult.loginCopy.shared)}))`);
    ev.after = st;
    await shot('02-登录后-门户自动重读');
    const stats = JSON.parse(fs.readFileSync(path.join(data, 'w3-login', 'route-stats.json'), 'utf8'));
    ev.routeStats = stats.portal || null;
    ev.pass = ev.first.title && ev.first.noRelogin && ev.click.busy && st.reason === 'w3-login-ok' && st.ok && (ev.routeStats?.center || 0) >= 1 && !ev.rendererErrors.length;
  } catch (e) { ev.error = e.message; ev.logTail = e.logTail || ''; ev.pass = false; }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* */ }
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(JSON.stringify({ pass: ev.pass, out, error: ev.error, first: ev.first, click: ev.click, after: ev.after, routeStats: ev.routeStats, rendererErrors: ev.rendererErrors.slice(0, 3) }));
  process.exit(ev.pass ? 0 : 1);
}
run();
