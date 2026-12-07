'use strict';
// #71 左侧导航长按调整顺序：隔离 Hub（隐藏窗口）里用真实鼠标事件长按一个入口、拖到另一个入口下方，
// 看顺序是否变化、松手后是否保存。用法：node tests/e2e-20261208-nav-drag-cdp.js
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/nav-drag');
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-nav-drag-'));
  const report = { steps: [] };
  let hub, cdp;
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), label: 'nav-drag', windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, t = 40000) => { const d = Date.now() + t; while (Date.now() < d) { try { const v = await cdp.eval(expr); if (v) return v; } catch {} await sleep(250); } throw new Error('Timed out: ' + label); };
    await until(`!!document.querySelector('#scene-rail .rail-navigation')?.dataset.orderInstalled`, 'nav installed');
    await sleep(1500);
    // 按屏幕上实际看到的上下位置排（公司版外壳用 CSS order 定位，DOM 顺序不等于看到的顺序）
    const order = () => cdp.eval(`[...document.querySelector('#scene-rail .rail-navigation').children].filter(e=>!e.hidden&&(e.classList.contains('btn-shell-nav')||e.classList.contains('rail-group'))&&e.getBoundingClientRect().height>0).sort((a,b)=>a.getBoundingClientRect().top-b.getBoundingClientRect().top).map(e=>e.classList.contains('rail-group')?e.querySelector('.rail-group-trigger')?.id:e.id)`);
    const rect = id => cdp.eval(`(()=>{const e=document.getElementById(${JSON.stringify(id)});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,h:r.height,top:r.top,bottom:r.bottom};})()`);
    const before = await order();
    report.before = before;
    const plain = before.filter(Boolean);
    const src = 'btn-home', dst = 'btn-company-meeting';
    if (!plain.includes(dst)) throw new Error('company entry missing: ' + plain.join(','));
    const a = await rect(src), b = await rect(dst);
    const mouse = (type, p, extra = {}) => cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
    await mouse('mousePressed', a);
    await sleep(800);
    report.editing = await cdp.eval(`document.getElementById('scene-rail').classList.contains('rail-editing')`);
    const target = { x: b.x, y: b.bottom - 3 };
    for (let i = 1; i <= 12; i++) {
      const p = { x: a.x + (target.x - a.x) * i / 12, y: a.y + (target.y - a.y) * i / 12 };
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 });
      await sleep(40);
    }
    report.midOrder = await order();
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, '20261208-m83-nav-drag-dragging.png'), Buffer.from(shot.data, 'base64'));
    await mouse('mouseReleased', target);
    await sleep(300);
    report.after = await order();
    report.saved = await cdp.eval(`localStorage.getItem('hub.navigationOrder.hw.v1')`);
    report.moved = report.after.indexOf(src) === report.after.indexOf(dst) + 1;
    report.savedHasCompany = JSON.parse(report.saved || '[]').includes(dst);
    // 重开窗口（刷新渲染进程）后顺序还在：入口是后插的，也要归位
    await cdp.send('Page.reload', {});
    await sleep(1000);
    await until(`!!document.querySelector('#scene-rail .rail-navigation')?.dataset.orderInstalled`, 'nav reinstalled');
    await sleep(2500);
    report.afterReload = await order();
    report.keptAfterReload = report.afterReload.indexOf(src) === report.afterReload.indexOf(dst) + 1;
    const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, '20261208-m83-nav-drag-after-reload.png'), Buffer.from(shot2.data, 'base64'));
    report.src = src; report.dst = dst;

    // r7 返工：Beta 入口（WeLink）由 Beta 归拢管位置。用户路径「把 WeLink 拖到最上 → 完成 → 刷新」
    // 不能卡死渲染进程，WeLink 留在 Beta 组里（末尾）。
    const BETA = 'btn-welink-blackboard';
    const alive = async label => { const t0 = Date.now(); const v = await Promise.race([cdp.eval('1+1'), sleep(8000).then(() => 'timeout')]); return { label, ok: v === 2, ms: Date.now() - t0 }; };
    report.betaIsMember = await cdp.eval(`document.getElementById(${JSON.stringify(BETA)})?.classList.contains('rail-beta-member')`);
    const w = await rect(BETA), top = await rect((await order())[0]);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: w.x, y: w.y });
    await mouse('mousePressed', w);
    await sleep(800);
    report.betaLongPressEditing = await cdp.eval(`document.getElementById('scene-rail').classList.contains('rail-editing')`);
    for (let i = 1; i <= 12; i++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: w.x, y: w.y + (top.top + 3 - w.y) * i / 12, button: 'left', buttons: 1 }); await sleep(40); }
    await mouse('mouseReleased', { x: w.x, y: top.top + 3 });
    await sleep(300);
    // 「完成」：有编辑态就点，没有就用 Escape 兜底（Beta 长按不进入拖动）
    const doneShown = await cdp.eval(`(()=>{const d=document.getElementById('nav-edit-done');return !!d&&!d.hidden;})()`);
    if (doneShown) { const d = await rect('nav-edit-done'); await mouse('mousePressed', d); await mouse('mouseReleased', d); }
    await sleep(500);
    report.betaAfterDrag = await order();
    await cdp.send('Page.reload', {});
    await sleep(1000);
    await until(`!!document.querySelector('#scene-rail .rail-navigation')?.dataset.orderInstalled`, 'nav reinstalled 2');
    await sleep(2500);
    report.aliveAfterBetaDrag = await alive('after beta drag + reload');
    report.betaAfterReload = await order();
    // 最坏情况：磁盘上已存了一份 Beta 排在最前的顺序（审查 P0 的触发条件），刷新后渲染进程不能卡死
    await cdp.eval(`localStorage.setItem('hub.navigationOrder.hw.v1', JSON.stringify(['${BETA}','btn-home','btn-community','btn-company-assistant']))`);
    await cdp.send('Page.reload', {});
    await sleep(1000);
    await until(`!!document.querySelector('#scene-rail .rail-navigation')?.dataset.orderInstalled`, 'nav reinstalled 3');
    await sleep(2500);
    report.aliveWithBetaFirstSaved = await alive('beta-first saved + reload');
    report.betaFirstSavedOrder = await order();
    const shot3 = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, '20261208-m83-nav-drag-beta-first-saved.png'), Buffer.from(shot3.data, 'base64'));
    const betaLast = list => list.indexOf(BETA) > list.indexOf('btn-company-assistant');
    report.betaOk = report.aliveAfterBetaDrag.ok && report.aliveWithBetaFirstSaved.ok && betaLast(report.betaAfterReload) && betaLast(report.betaFirstSavedOrder);
    console.log(JSON.stringify(report, null, 1));
    if (!report.moved || !report.savedHasCompany || !report.keptAfterReload || !report.betaOk) process.exitCode = 1;
  } finally {
    try { cdp?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
