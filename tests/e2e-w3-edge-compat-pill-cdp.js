'use strict';
// Edge 兼容性设置「一键取消」真界面验收（2026-12-08 审查 f55488081；隔离数据目录、隐藏窗口、本机假门户，不碰真 Edge 的注册表项）：
//   A 真链路：把 findEdge 指到一个假 msedge.exe（ProgramFiles(x86) 指向临时目录），在 HKCU Layers 给这个假路径写「~ RUNASADMIN」
//     → 登录 → 面板显示 edge-compat + 「一键取消」→ 原生点击 → 立即「处理中」→ 注册表项被删 → 自动重新登录。
//   A2 缓存：用户手动删掉设置后 60 秒内重试，是否仍被旧缓存判成 edge-compat。
//   B 打桩：失败 / 成功 / needsAdmin 三种 IPC 结果的按钮终态，各截 1440×900 图。
// 用法：node tests/e2e-w3-edge-compat-pill-cdp.js --out <新目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const LAYERS = 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers';
const reg = (...a) => { try { return execFileSync('reg.exe', a, { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };

async function run() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-edge-compat-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-edgecompat-e2e-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: false, w3: false }));
  const pf = path.join(root, 'pf'), fakeEdge = path.win32.normalize(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  fs.mkdirSync(path.dirname(fakeEdge), { recursive: true });
  fs.writeFileSync(fakeEdge, '');
  const flag = () => reg('add', LAYERS, '/v', fakeEdge, '/t', 'REG_SZ', '/d', '~ RUNASADMIN', '/f');
  const flagged = () => /RUNASADMIN/.test(reg('query', LAYERS, '/v', fakeEdge));
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta charset="utf-8"><body>账号登录 <input type="password"></body>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const ev = { fakeEdge, steps: [], rendererErrors: [] };
  let hub, c;
  try {
    flag(); ev.flaggedAtStart = flagged();
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'w3-edge-compat',
      extraEnv: {
        'ProgramFiles(x86)': pf, CLAUDE_HUB_W3_URL: `http://127.0.0.1:${srv.address().port}/`, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1',
        CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      } });
    ev.hubPid = hub.pid || hub.child?.pid;
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(150); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(300); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); ev.steps.push('shot ' + name); };
    const status = () => c.eval(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>({state:s.state,reason:s.reason}))`);
    const panelText = () => c.eval(`document.querySelector('.w3-panel')?.innerText || ''`);
    const btnText = sel => c.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText || null`);
    const noScroll = () => c.eval(`(()=>{const p=document.querySelector('.w3-panel');return (!p||p.scrollHeight<=p.clientHeight+1)&&document.documentElement.scrollHeight<=innerHeight+1})()`);
    const nativeClick = async sel => {
      const r = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (!r) throw Error('no element ' + sel);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
    };
    const openPanel = async () => { if (!(await c.eval(`!!document.querySelector('.w3-panel')`))) await nativeClick('#w3-login-pill'); await wait(`!!document.querySelector('.w3-panel')`, 'panel'); };
    await wait(`!!document.getElementById('w3-login-pill')`, 'pill', 60000);

    // ---- A 真链路 ----
    await c.eval(`require('electron').ipcRenderer.invoke('w3-login:login')`);
    await wait(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>s.state==='error'&&s.reason==='edge-compat')`, 'edge-compat', 30000);
    ev.A = { status: await status() };
    await openPanel();
    ev.A.panel = await panelText(); ev.A.noScroll = await noScroll();
    ev.A.button = await btnText('.w3-panel [data-w3="fix-edge-compat"]');
    await shot('A1-edge-compat-面板');

    // ---- A2 缓存：用户手动删掉设置后马上重试 ----
    reg('delete', LAYERS, '/v', fakeEdge, '/f');
    ev.A2 = { flaggedAfterManual: flagged() };
    await c.eval(`require('electron').ipcRenderer.invoke('w3-login:login')`);
    await sleep(2500);
    ev.A2.statusAfterRetry = await status();
    ev.A2.staleCacheMisjudged = ev.A2.statusAfterRetry.reason === 'edge-compat';
    // 恢复到 edge-compat + 有标记，测一键取消
    flag();
    if ((await status()).reason !== 'edge-compat') {
      await c.eval(`require('electron').ipcRenderer.invoke('w3-login:login')`);
      await wait(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>s.reason==='edge-compat')`, 'edge-compat again', 90000).catch(() => null);
    }
    await openPanel();
    ev.A3 = { flaggedBefore: flagged(), button: await btnText('.w3-panel [data-w3="fix-edge-compat"]') };
    await nativeClick('.w3-panel [data-w3="fix-edge-compat"]');
    const t0 = Date.now(); const seen = [];
    for (let i = 0; i < 40; i++) { seen.push({ ms: Date.now() - t0, btn: await btnText('.w3-panel .w3-row button'), pill: await c.eval(`document.getElementById('w3-login-pill').innerText`) }); if (i === 0) await shot('A3-点击后立即'); await sleep(150); }
    ev.A3.timeline = seen.filter((x, i) => i === 0 || JSON.stringify([x.btn, x.pill]) !== JSON.stringify([seen[i - 1].btn, seen[i - 1].pill]));
    ev.A3.flaggedAfter = flagged();
    await sleep(3000);
    ev.A3.statusAfter = await status();
    ev.A3.panel = await panelText();
    await shot('A4-一键取消后');
    const logFile = path.join(data, 'logs', 'w3-login.log');
    ev.logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(l => /compat|fix|login failed|EDGE/i.test(l)).slice(-12) : [];

    // ---- B 打桩三种终态 ----
    const stub = `async (result, delayMs, emitAfter, fakeExtra) => {
      const ipc = require('electron').ipcRenderer;
      if (!window.__orig) window.__orig = ipc.invoke;
      const orig = window.__orig;
      const real = await orig.call(ipc, 'w3-login:status');
      window.__fake = { ...real, state: 'error', reason: 'edge-compat', busySince: 0, ...(fakeExtra || {}) };
      ipc.invoke = (ch, ...a) => {
        if (ch === 'w3-login:status') return Promise.resolve(window.__fake);
        if (ch === 'w3-login:login') { window.__fake = { ...window.__fake, state: 'logging-in', reason: '', busySince: Date.now() }; ipc.emit('w3-login:state', {}, window.__fake); return new Promise(() => {}); }
        if (ch === 'w3-login:fix-edge-compat') return new Promise(r => setTimeout(() => {
          if (emitAfter) { window.__fake = { ...window.__fake, ...emitAfter, busySince: Date.now() }; ipc.emit('w3-login:state', {}, window.__fake); }
          r(result);
        }, delayMs));
        return orig.call(ipc, ch, ...a);
      };
      ipc.emit('w3-login:state', {}, window.__fake);
      return true;
    }`;
    // fakeExtra：主进程每次检测到 Edge 兼容设置时会在状态里带 compatWhere（hkcu / hklm），这里按场景补上，与真实链路一致。
    const scenario = async (name, result, emitAfter, fakeExtra) => {
      await c.eval(`(${stub})(${JSON.stringify(result)}, 1500, ${JSON.stringify(emitAfter || null)}, ${JSON.stringify(fakeExtra || null)})`);
      await openPanel(); await sleep(200);
      const r = { before: { btn: await btnText('.w3-panel .w3-row button'), note: (await panelText()).slice(0, 300) } };
      await nativeClick('.w3-panel .w3-row button');
      await sleep(120);
      r.immediate = { btn: await btnText('.w3-panel .w3-row button'), pill: await c.eval(`document.getElementById('w3-login-pill').innerText`) };
      await shot(`B-${name}-1-处理中`);
      await sleep(2200);
      r.after = { btns: await c.eval(`[...document.querySelectorAll('.w3-panel .w3-row button')].map(b=>b.innerText+(b.disabled?'(disabled)':''))`), panel: (await panelText()).slice(0, 400), pill: await c.eval(`document.getElementById('w3-login-pill').innerText`), noScroll: await noScroll() };
      await shot(`B-${name}-2-终态`);
      return r;
    };
    ev.B = {};
    ev.B.fail = await scenario('失败', { ok: false, changed: false, error: 'ERROR: Access is denied.' });
    ev.B.success = await scenario('成功', { ok: true, changed: true }, { state: 'logging-in', reason: '' });
    ev.B.needsAdmin = await scenario('需管理员', { ok: false, changed: false, needsAdmin: true });
    // needsAdmin 之后再出现 HKCU 的 edge-compat：按钮是否还卡在手动步骤
    ev.B.afterNeedsAdminNewHkcu = await scenario('needsAdmin后再遇HKCU', { ok: true, changed: true }, { state: 'logging-in', reason: '' }, { compatWhere: 'hkcu' }).then(r => ({ beforeBtn: r.before.btn, beforeNote: r.before.note }));
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer; if (window.__orig) ipc.invoke = window.__orig; })()`);
    ev.done = true;
  } catch (e) { ev.error = e.stack || e.message; ev.logTailLaunch = e.logTail || ''; }
  finally {
    reg('delete', LAYERS, '/v', fakeEdge, '/f');
    ev.flaggedAtEnd = flagged();
    try { if (hub) await gracefulQuit(hub); } catch { /* */ }
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(JSON.stringify({ done: !!ev.done, out, error: ev.error && ev.error.slice(0, 400) }));
  process.exit(ev.done ? 0 : 1);
}
run();
