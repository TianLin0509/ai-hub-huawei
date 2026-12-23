'use strict';
// #3056：Token 页「未检测到 CodeAgent」条里的「一键安装」——按下和松开之间后台刷新一次（号池变化通知），点击还要算数。
// 394 的 Token 页任何刷新都整块换掉按钮，正好落在按下和松开之间时点击丢失 → 用户看到「点了没反应」；395 起 9f8a4f152 按住时暂缓重画。
// 用法：node tests/e2e-20261223-codeagent-oneclick-press-cdp.js [--rounds 5] [--variant old|new]；old = 临时换成 v5.6.394 的 Token 页（跑完换回）。
// 隔离 Hub、隐藏窗口、无账号；官方下载页换成假函数，不开真窗口、不安装。
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const REPO = path.resolve(__dirname, '..'), FILE = path.join(REPO, 'renderer', 'codeagent-accounts-page.js');
const NEW_SRC = fs.readFileSync(FILE, 'utf8');
const VARIANT = arg('--variant', 'new');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
(async () => {
  if (VARIANT === 'old') fs.writeFileSync(FILE, execFileSync('git', ['show', 'v5.6.394:renderer/codeagent-accounts-page.js'], { cwd: REPO, encoding: 'utf8', windowsHide: true }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-press-')), data = path.join(root, 'data'); fs.mkdirSync(data, { recursive: true });
  const report = { variant: VARIANT, rows: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'ca-press', extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0' } });
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 60000 });
    const ev = e => c.eval(e);
    const until = async (e, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await ev(e); if (v) return v; } catch {} await sleep(100); } return null; };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof window.__hubTokenOpen === 'function'`, 60000);
    await ev(`(() => { const cl = require(['.', 'codeagent-install-client'].join('/')).sharedClient(ipcRenderer); window.__officialCalls = 0; cl.openOfficial = async () => { window.__officialCalls++; return { ok: true, stub: true }; }; return true; })()`);
    await ev(`window.__hubTokenOpen('codeagent').then(()=>true)`);
    const sel = `#codeagent-accounts-page [data-ca="install-oneclick"]`;
    report.buttonShown = !!await until(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});return e&&e.getClientRects().length&&!e.disabled})()`, 30000);
    await sleep(2000);
    const mouse = (type, p) => c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    for (let n = 1; n <= Number(arg('--rounds', 5)); n++) for (const push of [false, true]) {
      const row = { n, push };
      await until(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});return e&&!e.disabled})()`, 10000);
      const before = await ev('window.__officialCalls');
      const p = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();window.__pressed=e;return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (!p) { row.error = '按钮不在'; report.rows.push(row); continue; }
      await mouse('mousePressed', p);
      if (push) await ev(`(require('electron').ipcRenderer.emit('codeagent-pool:changed',{}),true)`);
      await sleep(90);
      row.replaced = await ev('!window.__pressed.isConnected');
      await mouse('mouseReleased', p);
      await sleep(1500);
      row.responded = (await ev('window.__officialCalls')) > before;
      report.rows.push(row); console.log(JSON.stringify(row));
      await sleep(500);
    }
  } catch (e) { report.fatal = String(e.message || e).slice(0, 300); }
  finally {
    try { if (hub) await gracefulQuit(hub); } catch {}
    fs.writeFileSync(FILE, NEW_SRC);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  const rs = report.rows;
  report.summary = { control: `${rs.filter(r => !r.push && r.responded).length}/${rs.filter(r => !r.push).length}`, refreshDuringPress: `${rs.filter(r => r.push && r.responded).length}/${rs.filter(r => r.push).length}` };
  console.log('PRESS_DIGEST ' + JSON.stringify({ variant: VARIANT, buttonShown: report.buttonShown, summary: report.summary, fatal: report.fatal }));
})();
