'use strict';
//   假门户永远停在登录页（等同 xGate 没打开 w3 免密登录）→ 打开门户页 → 出现 xGate 提醒和「重试免密登录」，没有「在 Hub 里登录」；
//   点「重试免密登录」→ 立刻显示「免密登录中…」和「已用 X 秒」→ 走无头 Edge 再读一次 → 回到带提醒的失败终态，按钮恢复可点。
// 用法：node tests/e2e-w3-edge-login-cdp.js --out <新目录> [--electron <electron.exe>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

async function run() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-edge-login-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3-e2e-login-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: false, w3: true }));
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta charset="utf-8"><title>登录</title><body>账号登录 <input type="password"> 忘记密码 正在尝试xGate免密登录...</body>'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const ev = { steps: [], rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'w3-edge-login',
      ...(arg('--electron') ? { executablePath: arg('--electron') } : {}),
      extraEnv: {
        CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_W3_TIMER: '0', AI_HUB_W3_CENTER: '0', CLAUDE_HUB_W3_URL: `http://127.0.0.1:${srv.address().port}/`, CLAUDE_HUB_W3_LOGIN_GRACE_MS: '8000',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(500); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); ev.steps.push('shot ' + name); };
    const P = `document.getElementById('company-w3-page')`;
    const text = () => c.eval(`${P}?.innerText || ''`);
    await wait(`!!document.getElementById('btn-company-w3')`, 'nav button', 60000);
    await c.eval(`document.getElementById('btn-company-w3').click()`);
    await wait(`(()=>{const p=${P};return p&&!p.hidden})()`, 'page open');
    const t0 = Date.now();
    await wait(`(()=>{const b=${P}.querySelector('[data-w3="relogin"]');return b&&!b.disabled})()`, 'relogin button', 150000);
    const t1 = await text();
    ev.first = { tookSec: Math.round((Date.now() - t0) / 1000), hasHint: /w3 免密登录/.test(t1), noHubLogin: !/在 Hub 里登录/.test(t1),
      hint: await c.eval(`ipcRenderer.invoke('company-w3:status').then(s=>s.lastResult&&s.lastResult.loginHint)`) };
    await shot('01-门户停在登录页-xGate提醒');
    await c.eval(`${P}.querySelector('[data-w3="relogin"]').click()`);
    await sleep(400);
    const during = await text();
    ev.click = { busy: /免密登录中|免密登录门户/.test(during) };
    await sleep(2200);
    ev.click.elapsed = /已用 [1-9]\d* 秒/.test(await text());
    await shot('02-门户免密登录中');
    await wait(`(()=>{const b=${P}.querySelector('[data-w3="relogin"]');return b&&!b.disabled&&!/免密登录中/.test(${P}.innerText)})()`, 'terminal state', 150000);
    ev.after = { hasHint: /w3 免密登录/.test(await text()), reason: await c.eval(`ipcRenderer.invoke('company-w3:status').then(s=>s.lastResult&&s.lastResult.reason)`) };
    await shot('03-门户重试后终态');
    ev.pass = ev.first.hasHint && ev.first.noHubLogin && ev.click.busy && ev.click.elapsed && ev.after.hasHint && ev.after.reason === 'login' && !ev.rendererErrors.length;
  } catch (e) { ev.error = e.message; ev.logTail = e.logTail || ''; ev.pass = false; }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* */ }
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(JSON.stringify({ pass: ev.pass, out, error: ev.error, first: ev.first, click: ev.click, after: ev.after, rendererErrors: ev.rendererErrors.length }));
  process.exit(ev.pass ? 0 : 1);
}
run();
