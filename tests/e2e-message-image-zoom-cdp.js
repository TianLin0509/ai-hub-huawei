'use strict';

// 「复制为图片」在界面缩放不是 100% 时（Issue #2388）：隔离实例把界面缩放调到 110%/125%，窄而高的长消息真实点击「复制为图片」。
// 用法：node tests/e2e-message-image-zoom-cdp.js <输出目录> [文件名前缀] [程序目录（默认本仓库）]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-image-zoom-'));
const out = path.resolve(process.argv[2] || path.join('output', 'image-zoom'));
const prefix = process.argv[3] || 'image-zoom';
const entryPath = process.argv[4] ? path.resolve(process.argv[4]) : undefined;
fs.mkdirSync(out, { recursive: true });

const para = '这一段用来把消息撑成窄而高的长消息，验证界面缩放下复制为图片的拼图校验。';
const longText = ['**窄长消息**', '', ...Array.from({ length: 30 }, (_, i) => `${i + 1}. ${para}`)].join('\n');

let hub, c;
async function until(expr, ms = 15000) {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await c.eval(expr)) return; await sleep(100); }
  throw new Error('timeout: ' + expr);
}
async function click(selector) {
  // 缩放下 CDP 鼠标坐标与 CSS 坐标的换算随版本不同，这里直接派发 DOM 点击（走同一个点击处理）。
  await c.eval(`(()=>{const e=document.querySelector(${j(selector)});e.scrollIntoView({block:'nearest'});e.click();return true})()`);
}

async function main() {
  const evidence = { out, entryPath: entryPath || 'worktree', runs: [] };
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port, label: 'image-zoom', windowMode: 'background', ...(entryPath ? { entryPath, cwd: entryPath } : {}),
    extraEnv: { CLAUDE_HUB_E2E: '1', CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude') } });
  evidence.pid = hub.pid || (hub.child && hub.child.pid);
  console.log('hub pid', evidence.pid);
  c = await connectFirstPage(hub);
  await until('!!window.__hubE2E', 30000);
  await c.eval(`(()=>{
    window.__hubE2E.cardQuestionNavigator.mountFixture({sessionId:'image-zoom-fixture',count:1,clear:true});
    window._mountSessionTurnCard('image-zoom-fixture',{id:'long-answer',role:'assistant',kind:'codex',text:${j(longText)},ts:Date.now()+50},{kind:'codex'});
  })()`);
  const frame = '.turn-card[data-turn-id="long-answer"] .conversation-long-frame';
  await until(`!!document.querySelector(${j(frame)})`);
  // 窄栏：开侧边面板、分屏时的常见宽度
  await c.eval(`document.querySelector(${j(frame)}).style.cssText+=';max-width:201px;width:201px'`);
  const zooms = (process.env.ZOOMS || "1.1,1.25").split(",").map(Number);
  for (const zoom of zooms) {
    await c.eval(`require('electron').webFrame.setZoomFactor(${zoom})`);
    await sleep(600);
    await c.eval(`document.querySelector(${j(frame)}).scrollIntoView({block:'start'})`);
    await sleep(300);
    await c.eval("require('electron').clipboard.writeText('SENTINEL')");
    await click(frame + ' .reply-copy-caret'); await sleep(200);
    // 记录每片请求与实际回执几何，便于判断取整误差
    await c.eval(`(()=>{const {ipcRenderer}=require('electron');if(!window.__zoomLog){window.__zoomLog=[];const orig=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=async (ch,...a)=>{const r=await orig(ch,...a);if(ch==='message-image:capture'){let bw=0,bh=0;try{const im=require('electron').nativeImage.createFromBuffer(Buffer.from(r.png));const sz=im.getSize();bw=sz.width;bh=sz.height}catch{}window.__zoomLog.push({req:a[0],box:r.box,bw,bh})}return r}}window.__zoomLog.length=0;return true})()`);
    await click(frame + ' [data-reply-copy="image"]');
    const shown = frame + ' > .reply-copy .reply-copy-btn';
    await until(`!document.body.classList.contains('hub-image-capturing') && /已复制|失败/.test(document.querySelector(${j(shown)}).textContent)`, 30000);
    const label = await c.eval(`document.querySelector(${j(shown)}).textContent`);
    const notice = await c.eval(`(()=>{const n=[...document.querySelectorAll('.toast, .hub-toast, [role=status]')].map(e=>e.textContent.trim()).filter(Boolean);return n.slice(-2)})()`);
    const img = await c.eval(`(()=>{const img=require('electron').clipboard.readImage();return img.isEmpty()?null:{size:img.getSize(),data:img.toDataURL()}})()`);
    const pct = Math.round(zoom * 100);
    const res = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, `${prefix}-zoom${pct}-ui.png`), Buffer.from(res.data, 'base64'));
    if (img) fs.writeFileSync(path.join(out, `${prefix}-zoom${pct}-copied.png`), Buffer.from(img.data.split(',')[1], 'base64'));
    const run = { zoom, label, notice, image: img && img.size, dpr: await c.eval('devicePixelRatio'), slices: await c.eval('window.__zoomLog') };
    evidence.runs.push(run);
    console.log(JSON.stringify(run));
    await sleep(2000);
  }
  fs.writeFileSync(path.join(out, `${prefix}-evidence.json`), JSON.stringify(evidence, null, 2));
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; })
  .finally(async () => { try { if (c) c.close?.(); if (hub) await gracefulQuit(hub); } catch {} });
