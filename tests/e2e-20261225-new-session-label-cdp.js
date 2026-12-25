'use strict';
// 会话栏顶部「新建会话」四个字在各种窗口宽度、缩放和会话栏宽度下都要完整可见（2026-12-25，#3146）。
// 隔离 Hub、隐藏窗口、不登录、不连任何 AI。用法：node tests/e2e-20261225-new-session-label-cdp.js [--out 目录] [--measure 只量不判]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : ''; };
const out = path.resolve(arg('--out') || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261225-new-session-label');
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
// 窗口的实际像素宽 × 系统缩放；页面看到的宽度 = 像素宽 ÷ 缩放。
const SIZES = [[1440, 1], [1280, 1], [1024, 1], [1280, 1.25], [1024, 1.25], [1280, 1.5], [1024, 1.5]];
const SESSION_WIDTHS = [0, 200, 152]; // 0 = 默认宽度；152 = 拖到最窄
const MEASURE = `(()=>{const b=document.getElementById('btn-new'),l=b.querySelector('.btn-label'),side=document.getElementById('session-sidebar').getBoundingClientRect();
  const g=document.createRange();g.selectNodeContents(l);const t=g.getBoundingClientRect();let L=t.left,R=t.right;
  for(let p=l;p&&p!==document.body;p=p.parentElement){const c=getComputedStyle(p);if(p===l&&c.display==='inline')continue;if(c.overflowX!=='visible'){const r=p.getBoundingClientRect();L=Math.max(L,r.left+parseFloat(c.borderLeftWidth));R=Math.min(R,r.right-parseFloat(c.borderRightWidth));}}
  const box=b.getBoundingClientRect(),icons=[...document.querySelectorAll('#sidebar-quick-launch button')].filter(x=>x.checkVisibility()).map(x=>x.getBoundingClientRect());
  const cover=icons.some(r=>r.left<t.right-.5&&r.right>t.left+.5&&r.top<t.bottom-.5&&r.bottom>t.top+.5);
  const spill=icons.some(r=>r.right>side.right+.5);
  return {text:l.textContent.trim(),shown:l.checkVisibility(),side:Math.round(side.width),btn:Math.round(box.width),need:Math.round(t.width),seen:Math.round(Math.max(0,R-L)),icons:icons.length,spill,
    ok:l.checkVisibility()&&t.width>0&&R-L>=t.width-1&&t.left>=box.left-.5&&t.right<=box.right+.5&&!cover&&!spill}})()`;

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-new-label-')), rows = []; let shots = true;
  let hub, cdp, error = '';
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'new-session-label', extraEnv: {
      CLAUDE_HUB_WELINK_CLI: path.resolve('tests/fixtures/welink-cli-standin.js'), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    cdp = await connectFirstPage(hub);
    for (const end = Date.now() + 60000; ;) { try { if (await cdp.eval(`!!document.querySelector('#sidebar-quick-launch button')`)) break; } catch { /* 还没起来 */ } if (Date.now() > end) throw Error('会话栏没出现'); await sleep(300); }
    await cdp.eval(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);
    // 经典外观覆盖精简默认、6 大类与完整侧栏（严格互斥），外加清爽外观。
    for (const mode of [{ style: 'classic', rail: 'compact' }, { style: 'classic', rail: '6cat' }, { style: 'classic', rail: 'old' }, { style: 'clean', rail: 'clean' }]) {
      const { style, rail } = mode;
      await cdp.eval(`(()=>{const r=document.documentElement;${style === 'clean' ? `r.dataset.cardStyle='clean'` : 'delete r.dataset.cardStyle'};r.toggleAttribute('data-hub-compact',${rail === 'compact'});${rail === '6cat' || rail === 'clean' ? `r.dataset.railGroups='1'` : 'delete r.dataset.railGroups'};return 1})()`);
      for (const [px, zoom] of SIZES) for (const width of SESSION_WIDTHS) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.round(px / zoom), height: Math.round(800 / zoom), deviceScaleFactor: zoom, mobile: false });
        await sleep(60);
        await cdp.eval(`(()=>{const s=document.documentElement.style;${width ? `s.setProperty('--display-session-width','${width}px')` : `s.removeProperty('--display-session-width')`};return 1})()`);
        await sleep(300);
        const r = { style, rail, px, zoom, width: width || '默认', ...(await cdp.eval(MEASURE)) };
        rows.push(r);
        console.log(r.ok ? 'PASS' : 'FAIL', JSON.stringify(r));
        if (shots && (!width || width === 152)) try { const image = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: Math.min(560, Math.round(px / zoom)), height: 220, scale: 1 } }); fs.writeFileSync(path.join(out, `${style}-${rail}-${px}-${zoom * 100}-${width || 'default'}.png`), Buffer.from(image.data, 'base64')); } catch { shots = false; console.log('截图没拍到，只看数字'); } // 隐藏窗口偶尔不出画面
      }
    }
  } catch (e) { error = e.message; }
  finally { if (cdp) await cdp.close?.(); if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录 */ } }
  const bad = rows.filter(r => !r.ok);
  console.log(JSON.stringify({ ok: !error && !bad.length, total: rows.length, bad: bad.length, error }));
  if (error || (bad.length && !process.argv.includes('--measure'))) process.exitCode = 1;
}
main();
