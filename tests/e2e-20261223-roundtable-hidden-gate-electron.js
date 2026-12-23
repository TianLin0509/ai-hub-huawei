'use strict';
// 真实 Electron 最小用例：隐藏窗口加圆桌网页模块，本机假提示页；不启动 Hub、不访问外网、不用账号，约 20 秒。
// 守住的问题：从没显示过的后台网页可视区域是 0×0，自动放行认不出按钮，一次都点不出去。
// 用法：node tests/e2e-20261223-roundtable-hidden-gate-electron.js
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const ROOT = path.join(__dirname, '..'), PORTAL = '114.114.114.114:9421', SITES = ['deepseek', 'gemini'], wait = ms => new Promise(r => setTimeout(r, ms));
if (!process.versions.electron) {
  const { spawn } = require('node:child_process');
  const accepted = new Set(), clicks = [];
  const server = http.createServer((q, s) => {
    const u = new URL(q.url, 'http://x'), site = u.searchParams.get('site') || '', go = to => { s.writeHead(302, { location: to }); s.end(); };
    s.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (q.headers.host === PORTAL) {
      if (u.pathname === '/accept') { clicks.push(`${site}:${u.searchParams.get('trusted')}`); accepted.add(site); return go(Buffer.from(u.searchParams.get('ori_url'), 'base64').toString('utf8')); }
      return s.end(`<!doctype html><title>HIS Proxy Notification</title><button id="go">接受风险并访问</button><script>document.getElementById('go').onclick=e=>{location.href='/accept?site=${site}&trusted='+e.isTrusted+'&ori_url='+encodeURIComponent(new URLSearchParams(location.search).get('ori_url'))}</script>`);
    }
    if (!accepted.has(site)) return go(`http://${PORTAL}/proxycontrolwarn/warning.html?site=${site}&ori_url=${encodeURIComponent(Buffer.from(`http://${q.headers.host}${q.url}`).toString('base64'))}`);
    return s.end(require('./fixtures/roundtable-fake-site').page(site, ['<p>ok</p>']));
  });
  server.listen(0, '127.0.0.1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-hidden-gate-')), env = { ...process.env, RT_DIR: dir, RT_PORT: String(server.address().port) };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require('electron'), [__filename], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; });
    const timer = setTimeout(() => child.kill(), 60000);
    child.on('close', () => {
      clearTimeout(timer); server.closeAllConnections(); server.close();
      const ok = /RESULT ready,ready/.test(out) && /AFTER 640\/false,640\/false 调试器 true,false/.test(out) && clicks.sort().join() === SITES.map(s => s + ':true').join();
      console.log(ok ? 'PASS' : 'FAIL', '后台网页各点一次就放行，网页收到真实点击', clicks.join(), /RESULT.*/.exec(out)?.[0] || out.slice(-1500), /AFTER.*/.exec(out)?.[0] || '没有恢复结果');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
      process.exitCode = ok ? 0 : 1;
    });
  });
} else {
  const { app, BrowserWindow, WebContentsView, session, shell, Menu, clipboard } = require('electron');
  const { RT_DIR: dir, RT_PORT: port } = process.env;
  app.setPath('userData', path.join(dir, 'ud'));
  app.commandLine.appendSwitch('no-proxy-server'); app.commandLine.appendSwitch('host-resolver-rules', `MAP ${PORTAL} 127.0.0.1:${port}`);
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1282, height: 802, skipTaskbar: true, focusable: false });
    const env = { ...process.env, CLAUDE_HUB_DATA_DIR: dir, HUB_WEB_SESSIONS_FIXTURE_URL: `http://127.0.0.1:${port}/` };
    const views = []; const View = class extends WebContentsView { constructor(o) { super(o); views.push(this); } };
    const web = require(path.join(ROOT, 'main/web-sessions')).createWebSessions({ dataDir: dir, getWindow: () => win, WebContentsView: View, BrowserWindow, session, shell, Menu, clipboard, app, env, gateBudget: require(path.join(ROOT, 'core/click-budget')).sharedBudget });
    const rt = require(path.join(ROOT, 'main/web-page-agent')).createWebRoundtable({ dataDir: dir, web, logger: console });
    rt.create({ sites: SITES });
    // 第一家模拟平时就挂着调试器的网页（设置浏览器描述时会一直挂着），第二家没有：两条恢复路径都走到。
    for (let i = 0; i < 100 && views.length < 2; i++) await wait(50);
    if (!views[0].webContents.debugger.isAttached()) views[0].webContents.debugger.attach('1.3');
    if (views[1].webContents.debugger.isAttached()) views[1].webContents.debugger.detach();
    const until = async w => { for (let i = 0; i < 200 && !rt.list().tables[0].memberInfo.every(m => m.warm === w); i++) await wait(100); };
    await until('blocked'); const from = Date.now(); rt.setGatePreference({ autoPassGate: true }); await until('ready');
    console.log('RESULT', rt.list().tables[0].memberInfo.map(m => m.warm).join(), `同意到就绪 ${Date.now() - from} ms`);
    await wait(500); const after = [];
    for (const v of views) { v.setBounds({ x: 0, y: 0, width: 640, height: 480 }); v.setVisible(true); v.setVisible(false); await wait(400);
      after.push(await v.webContents.executeJavaScript(`innerWidth+'/'+document.hasFocus()`)); }
    console.log('AFTER', after.join(), '调试器', views.map(v => v.webContents.debugger.isAttached()).join());
    app.exit(0);
  }).catch(e => { console.error(e.stack); app.exit(1); });
}
