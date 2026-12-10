'use strict';
// Token 页「一键配齐」真机实测（2026-12-09）：只在有公司内网与本机 Edge W3 登录态的电脑上跑（绿区）。
// 全新数据目录起隔离 Hub（后台无头）→ 左栏 Token → 开始一键配齐 → 等 8 步全部有终态 → 逐步记录结论与耗时、截图。
// 只输出状态、原因与耗时；key、cookie、令牌不打印不落盘。
//   node tests/live-20261209-token-oneclick-cdp.js [--out 目录] [--timeout-sec 360]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), 'token-oneclick-' + Date.now())));
const LIMIT = Number(arg('--timeout-sec', 360)) * 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'token-oneclick-data-'));
  const result = { started: new Date().toISOString(), host: os.hostname().replace(/./g, (c, i) => (i < 3 ? c : '*')), steps: [], shots: [] };
  let hub, cdp;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', label: 'token-oneclick-live' });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    for (const end = Date.now() + 60000; Date.now() < end; await sleep(300)) if (await cdp.eval('!!window.__hubTokenOpen')) break;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const shot = async name => { const im = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261209-token-oneclick-${name}.png`); fs.writeFileSync(f, Buffer.from(im.data, 'base64')); result.shots.push(f); };
    await cdp.eval(`document.getElementById('btn-rail-accounts').click()`);
    await sleep(2500);
    await shot('01-fresh');
    const t0 = Date.now();
    await cdp.eval(`document.querySelector('[data-tk=start]').click()`);
    result.firstFeedbackMs = await (async () => { for (let i = 0; i < 50; i++) { if (await cdp.eval(`!!document.querySelector('.tkp-hero.run')`)) return Date.now() - t0; await sleep(20); } return null; })();
    await sleep(6000); await shot('02-running');
    let wiz;
    for (const end = Date.now() + LIMIT; Date.now() < end; await sleep(1000)) {
      wiz = await cdp.eval(`(()=>{const w=window.__tkWizardView&&window.__tkWizardView();return w&&{running:w.running,elapsed:w.elapsed,steps:w.steps.map(s=>({id:s.id,name:s.name,st:s.st,ms:s.ms,msg:s.msg}))}})()`);
      if (wiz && !wiz.running) break;
    }
    result.totalSec = Math.round((Date.now() - t0) / 1000);
    result.finished = !!(wiz && !wiz.running);
    result.steps = wiz ? wiz.steps.map(s => ({ ...s, sec: Math.round((s.ms || 0) / 100) / 10 })) : [];
    await sleep(1500); await shot('03-result');
    for (const v of ['free', 'codeagent', 'usage']) { await cdp.eval(`window.__hubTokenOpen('${v}')`); await sleep(2000); await shot('04-' + v); }
    result.models = await cdp.eval(`(document.querySelector('.tkp-nfv b')||{}).textContent||''`);
    result.checkinLine = await cdp.eval(`(document.querySelector('.tkp-ckt')||{}).textContent||''`);
  } catch (e) { result.error = String(e.message || e).slice(0, 300); process.exitCode = 1; }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* 系统临时目录 */ }
    fs.writeFileSync(path.join(OUT, '20261209-token-oneclick-result.json'), JSON.stringify(result, null, 1));
    console.log(JSON.stringify(result));
  }
})();
