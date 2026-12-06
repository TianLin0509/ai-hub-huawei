'use strict';
//   假门户先停在密码页 → 右上角胶囊 → 打开面板 → 「检查」→ 立刻显示确认中和已用秒数 → 终态「未登录」+ 免密指引；
//   假门户改为已登录 → 「登录 w3」（测试钩子让登录窗无头）→ 胶囊变「w3 已登录」；
//   「退出 w3 登录」点两次 → 资料目录删除、胶囊变灰；全程 1440×900 面板与页面无纵向滚动、无渲染报错。
// 用法：node tests/e2e-w3-login-pill-cdp.js --out <新目录> [--electron <electron.exe>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

async function run() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-login-pill-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3login-e2e-')), data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: false, w3: false }));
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
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'w3-login-pill',
      ...(arg('--electron') ? { executablePath: arg('--electron') } : {}),
      extraEnv: {
        CLAUDE_HUB_W3_URL: `http://127.0.0.1:${srv.address().port}/`, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1',
        CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      } });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(200); } throw Error('Timeout ' + label); };
    const shot = async name => { await sleep(400); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); ev.steps.push('shot ' + name); };
    const pillText = () => c.eval(`document.getElementById('w3-login-pill')?.innerText || ''`);
    const panelText = () => c.eval(`document.querySelector('.w3-panel')?.innerText || ''`);
    const noScroll = () => c.eval(`(()=>{const p=document.querySelector('.w3-panel');return (!p||p.scrollHeight<=p.clientHeight+1)&&document.documentElement.scrollHeight<=innerHeight+1})()`);

    // 原生鼠标点击（不用 DOM .click() 绕过顶栏拖动区，设计审 Antigravity P1-7）
    const nativeClick = async sel => {
      const r = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (!r) throw Error('no element ' + sel);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
    };
    await wait(`!!document.getElementById('w3-login-pill')`, 'pill', 60000);
    ev.initial = { pill: await pillText() };
    // 注入主进程的低内存状态事件，覆盖真界面的重试和极快再次失败。
    const simulateLowMemory = `async () => {
      const ipc = require('electron').ipcRenderer;
      const original = ipc.invoke;
      const status = await original.call(ipc, 'w3-login:status');
      const emit = patch => ipc.emit('w3-login:state', {}, { ...status, ...patch });
      const fail = action => emit({ state: 'error', reason: 'low-memory', freeMB: 3584, retryAction: action, busySince: 0 });
      const calls = [];
      ipc.invoke = (channel, ...args) => {
        if (channel !== 'w3-login:login' && channel !== 'w3-login:check') return original.call(ipc, channel, ...args);
        calls.push(channel);
        const action = channel.endsWith(':check') ? 'check' : 'login';
        emit({ state: action === 'check' ? 'checking' : 'logging-in', busySince: Date.now() });
        fail(action);
        return Promise.resolve();
      };
      try {
        await ipc.invoke('w3-login:login');
        document.querySelector('.w3-card [data-w3c="retry"]').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        const repeatFailure = document.querySelector('.w3-card.fail')?.innerText.includes('3.5 GB');
        const pill = document.getElementById('w3-login-pill');
        pill.click();
        fail('check');
        const retry = document.querySelector('.w3-panel [data-w3="check"]');
        const hasMessage = document.querySelector('.w3-panel')?.innerText.includes('关掉占内存的程序后点重试');
        const spinners = document.querySelectorAll('.w3-panel .w3-spin').length;
        const retryLabel = retry?.innerText;
        retry?.click();
        return { repeatFailure, hasMessage, retryLabel, calls, spinners, pillTone: pill.dataset.tone };
      } finally {
        ipc.invoke = original;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        emit({});
      }
    }`;
    ev.lowMemory = await c.eval(`(${simulateLowMemory})()`);
    // 先进会议室整页面板，再打开登录面板：面板不能被整页面板盖住
    await wait(`!!document.getElementById('btn-company-rooms')`, 'rooms nav', 30000).catch(() => null);
    ev.roomsOpened = await c.eval(`(()=>{const b=document.getElementById('btn-company-rooms');if(!b)return false;b.click();return true})()`);
    await sleep(800);
    await nativeClick('#w3-login-pill');
    await wait(`!!document.querySelector('.w3-panel')`, 'panel');
    ev.panelOpen = { text: (await panelText()).slice(0, 400), noScroll: await noScroll(),
      nearRight: await c.eval(`document.getElementById('w3-login-pill').getBoundingClientRect().left > innerWidth * 0.65`),
      onTop: await c.eval(`(()=>{const p=document.querySelector('.w3-panel');const b=p.getBoundingClientRect();const e=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);return p.contains(e)})()`) };
    await shot('01-面板-未确认');
    // 检查：点下立刻进入确认中
    const checkLabel = await c.eval(`(() => { document.querySelector('.w3-panel [data-w3="check"]').click();
      return document.querySelector('.w3-panel .w3-row .w3-st').textContent; })()`);
    ev.check = { busyImmediately: /检查中/.test(checkLabel) };
    await sleep(2200);
    ev.check.elapsed = /[1-9]\d* 秒/.test(await pillText()) || /已用 [1-9]/.test(await panelText());
    await wait(`/w3 未登录/.test(document.getElementById('w3-login-pill').innerText)`, 'check -> signed out', 120000);
    ev.check.after = { pill: await pillText(), panel: (await panelText()).slice(0, 500), noScroll: await noScroll() };
    ev.check.status = await c.eval(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>({state:s.state,reason:s.reason,xgate:s.xgate}))`);
    await shot('02-检查后-未登录-免密指引');
    // 登录后取消：面板关着时出现可关闭的失败小卡（原因 + 重试）
    await c.eval(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
    await c.eval(`require('electron').ipcRenderer.invoke('w3-login:login')`);
    await wait(`/正在登录/.test(document.getElementById('w3-login-pill').innerText)`, 'logging-in');
    await sleep(1500);
    await c.eval(`require('electron').ipcRenderer.invoke('w3-login:cancel')`);
    await wait(`!!document.querySelector('.w3-card.fail')`, 'fail card', 30000);
    ev.cancelCard = { text: await c.eval(`document.querySelector('.w3-card').innerText`) };
    await shot('02b-取消后-失败小卡');
    await nativeClick('.w3-card [data-w3c="close"]');
    ev.cancelCard.closed = await c.eval(`!document.querySelector('.w3-card')`);
    await nativeClick('#w3-login-pill');
    await wait(`!!document.querySelector('.w3-panel')`, 'panel again');
    // 登录：假门户改为已登录
    mode = 'ok';
    await c.eval(`document.querySelector('.w3-panel [data-w3="login"]').click()`);
    await sleep(300);
    ev.login = { busyImmediately: /正在登录/.test(await pillText()) };
    await wait(`/w3 已登录/.test(document.getElementById('w3-login-pill').innerText)`, 'login ok', 120000);
    ev.login.status = await c.eval(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>({state:s.state,xgate:s.xgate,lastConfirmedAt:!!s.lastConfirmedAt}))`);
    ev.login.profileExists = fs.existsSync(path.join(data, 'w3-login', 'edge-profile', 'Default', 'Preferences'));
    await shot('03-登录后-已登录');
    // 退出：点两次
    await wait(`!!document.querySelector('.w3-panel [data-w3="logout"]')`, 'logout button');
    await c.eval(`document.querySelector('.w3-panel [data-w3="logout"]').click()`);
    await sleep(200);
    ev.logout = { confirmText: /再点一次/.test(await panelText()) };
    await c.eval(`document.querySelector('.w3-panel [data-w3="logout"]').click()`);
    await wait(`require('electron').ipcRenderer.invoke('w3-login:status').then(s => s.paused && !s.logoutIncomplete)`, 'logout', 60000);
    ev.logout.profileRemoved = !fs.existsSync(path.join(data, 'w3-login', 'edge-profile'));
    ev.logout.status = await c.eval(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>({state:s.state,paused:s.paused,reason:s.reason}))`);
    await shot('04-退出后');
    // 关闭面板：Esc
    await c.eval(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
    ev.closedByEsc = await c.eval(`!document.querySelector('.w3-panel')`);
    const logFile = path.join(data, 'logs', 'w3-login.log');
    ev.logClean = fs.existsSync(logFile) && !/cookie|token|ticket|password/i.test(fs.readFileSync(logFile, 'utf8'));
    ev.pass = ev.lowMemory.repeatFailure && ev.lowMemory.hasMessage && ev.lowMemory.retryLabel === '重试'
      && ev.lowMemory.calls.join(',') === 'w3-login:login,w3-login:login,w3-login:check'
      && ev.lowMemory.spinners === 0 && ev.lowMemory.pillTone !== 'busy'
      && ev.panelOpen.noScroll && ev.panelOpen.onTop && ev.panelOpen.nearRight && ev.cancelCard && /取消/.test(ev.cancelCard.text) && ev.cancelCard.closed && ev.check.busyImmediately && ev.check.status.state === 'need-login' && ev.check.after.noScroll
      && ev.login.busyImmediately && ev.login.status.state === 'ok' && ev.login.profileExists
      && ev.logout.confirmText && ev.logout.profileRemoved && ev.logout.status.paused && ev.closedByEsc && ev.logClean && !ev.rendererErrors.length;
  } catch (e) { ev.error = e.message; ev.logTail = e.logTail || ''; ev.pass = false; }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* */ }
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    if (!process.argv.includes('--keep')) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ } } else ev.dataDir = data;
  }
  console.log(JSON.stringify({ pass: ev.pass, out, error: ev.error, check: ev.check && { busy: ev.check.busyImmediately, elapsed: ev.check.elapsed, status: ev.check.status }, login: ev.login, logout: ev.logout, rendererErrors: ev.rendererErrors.slice(0, 3) }));
  process.exit(ev.pass ? 0 : 1);
}
run();
