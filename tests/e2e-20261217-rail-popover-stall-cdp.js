'use strict';
// 左下角「主题」「设置」点了没反应（2026-12-17 同事反馈：悬停有反应、点击没反应，切走窗口再回来就好）。
// 机制：两个弹层（以及左栏分组展开条）的入场动画从 opacity:0 开始；窗口画面停刷时动画停在第一帧，弹层已打开却看不见。
// 本用例在隔离 Hub 里用真实鼠标事件（CDP Input）点按钮：
//   A（后台渲染窗口）：把页面动画时钟停住（Animation.setPlaybackRate 0，等价于「动画不走」），点主题 / 左栏分组，
//      弹层打开后必须看得见（不透明度 ≥ 0.9）。旧代码这里是 0。
//   B（隐藏窗口，不出帧）：点主题，1 秒后 window-events.log 要有一行 page-popover-unseen（现场记录），弹层动画已被跳到终态。
// 用法：node tests/e2e-20261217-rail-popover-stall-cdp.js
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

async function withHub(windowMode, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-popover-stall-'));
  const dataDir = path.join(root, 'data');
  let hub, cdp;
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'popover-stall-' + windowMode, windowMode });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, t = 60000) => { const d = Date.now() + t; while (Date.now() < d) { try { const v = await cdp.eval(expr); if (v) return v; } catch {} await sleep(250); } throw new Error('Timed out: ' + label); };
    await until(`!!document.querySelector('#scene-rail .rail-navigation')?.dataset.orderInstalled`, 'nav installed');
    await sleep(2500);
    return await fn({ cdp, dataDir });
  } finally {
    try { cdp && await cdp.close(); } catch {}
    try { hub && await gracefulQuit(hub); } catch {}
  }
}

async function click(cdp, sel) {
  const p = await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null;})()`);
  if (!p) throw new Error('not clickable: ' + sel);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  await sleep(80);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(60);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: 1 });
}
const esc = async cdp => { for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); };
const opacityOf = (cdp, sel) => cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e||getComputedStyle(e).display==='none'||e.hidden)return null;return Number(getComputedStyle(e).opacity);})()`);

async function main() {
  const result = { checks: [] };
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`); };

  const readLog = dataDir => { try { return fs.readFileSync(path.join(dataDir, 'logs', 'window-events.log'), 'utf8'); } catch { return ''; } };
  await withHub('background', async ({ cdp, dataDir }) => {
    await cdp.send('Animation.enable');
    await cdp.send('Animation.setPlaybackRate', { playbackRate: 0 });
    await click(cdp, '#btn-theme');
    await sleep(400);
    const theme = await opacityOf(cdp, '#theme-menu');
    check('A1 动画不走时，主题弹层打开后看得见', theme !== null && theme >= 0.9, { opacity: theme });
    await esc(cdp); await sleep(300);
    const trigger = await cdp.eval(`(()=>{const t=[...document.querySelectorAll('#scene-rail .rail-group-trigger')].find(b=>b.getBoundingClientRect().width>0);return t?('#'+t.id):null;})()`);
    if (trigger) {
      const dockExpr = `(()=>{const m=[...document.querySelectorAll('#scene-rail .rail-group-menu')].find(e=>!e.hidden&&getComputedStyle(e).display!=='none');return m?Number(getComputedStyle(m).opacity):null;})()`;
      await click(cdp, trigger);
      // 展开条有悬停/点击两种打开方式，偶发第一下被当成收起：最多等 2 秒，没开再点一次
      for (let i = 0; i < 8 && (await cdp.eval(dockExpr)) === null; i++) { await sleep(250); if (i === 3) await click(cdp, trigger); }
      const dock = await cdp.eval(`(()=>{const m=[...document.querySelectorAll('#scene-rail .rail-group-menu')].find(e=>!e.hidden&&getComputedStyle(e).display!=='none');return m?Number(getComputedStyle(m).opacity):null;})()`);
      check('A2 动画不走时，左栏分组展开条看得见', dock !== null && dock >= 0.9, { trigger, opacity: dock });
      await esc(cdp); await sleep(300);
    } else check('A2 左栏分组入口存在', false, { trigger });
    await cdp.send('Animation.setPlaybackRate', { playbackRate: 1 });
    const before = (readLog(dataDir).match(/page-(popover-unseen|rail-click-lost)/g) || []).length;
    await click(cdp, '#btn-theme');
    await sleep(1600);
    const normal = await opacityOf(cdp, '#theme-menu');
    check('A3 正常动画下主题弹层照常打开', normal !== null && normal >= 0.9, { opacity: normal });
    const after = (readLog(dataDir).match(/page-(popover-unseen|rail-click-lost)/g) || []).length;
    check('A3b 正常出帧时打开超过 1 秒不误记', after === before, { before, after });
    await esc(cdp); await sleep(300);
    await click(cdp, '#btn-options');
    await sleep(1200);
    const cfg = await cdp.eval(`(()=>{const m=document.getElementById('config-modal');return !!m&&!m.classList.contains('hidden')&&m.getClientRects().length>0;})()`);
    check('A4 设置照常打开', cfg, { cfg });
    await sleep(1500);
    const after2 = (readLog(dataDir).match(/page-(popover-unseen|rail-click-lost)/g) || []).length;
    check('A4b 设置正常打开不误记', after2 === before, { before, after2 });
    await esc(cdp); await sleep(500);
    // C：按下主题后拖到别处松开（click 不会落到按钮上）→ 记一行 rail-click-lost
    const p = await cdp.eval(`(()=>{const r=document.getElementById('btn-theme').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 450, button: 'left', buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 700, y: 450, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(3500);
    const lost = readLog(dataDir).split(/\r?\n/).filter(l => l.includes('page-rail-click-lost'));
    check('C1 按下主题却没生成点击时记一行 rail-click-lost', lost.length === 1 && /"kind":"theme"/.test(lost[0]), { n: lost.length, line: (lost[0] || '').slice(0, 200) });
    // D：按下拖走（没生成点击）后 0.5 秒马上重点一次（用户的自然反应）→ 菜单照常打开，第一次的丢失照样记下、只记一行
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 450, button: 'left', buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 700, y: 450, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(500);
    await click(cdp, '#btn-theme');
    await sleep(3500);
    const reopened = await opacityOf(cdp, '#theme-menu');
    const lost2 = readLog(dataDir).split(/\r?\n/).filter(l => l.includes('page-rail-click-lost'));
    check('D1 丢一次后马上重点：菜单照常打开', reopened !== null && reopened >= 0.9, { opacity: reopened });
    check('D2 丢一次后马上重点：第一次照样记下且只多一行', lost2.length === 2 && /"retried":true/.test(lost2[1]), { n: lost2.length, line: (lost2[1] || '').slice(0, 160) });
    await esc(cdp); await sleep(300);
  });

  await withHub('hidden', async ({ cdp, dataDir }) => {
    await click(cdp, '#btn-theme');
    // 隐藏窗口的定时器会被节流（测试机上 1 秒定时器实测约 1.9 秒才触发），轮询到 6 秒，记下后再等半秒看是否重复记。
    const readB = () => { try { return fs.readFileSync(path.join(dataDir, 'logs', 'window-events.log'), 'utf8'); } catch { return ''; } };
    const tB = Date.now();
    while (Date.now() - tB < 6000 && !readB().includes('page-popover-unseen')) await sleep(250);
    await sleep(500);
    const log = readB();
    const line = log.split(/\r?\n/).find(l => l.includes('page-popover-unseen')) || '';
    check('B1 不出帧时记下 page-popover-unseen', /"kind":"theme"/.test(line), { line: line.slice(0, 240) });
    const n = log.split(/\r?\n/).filter(l => l.includes('page-popover-unseen')).length;
    check('B1b 一次打开只记一行', n === 1, { n });
    const anims = await cdp.eval(`document.getElementById('theme-menu').getAnimations().filter(a=>a.animationName==='rail-popover-in').map(a=>a.playState)`);
    check('B2 停住的入场动画已跳到终态', anims.length === 0 || anims.every(s => s === 'finished'), { anims });
  });

  // E（取证 #2508，新实例免受前面限频影响）：正常点主题 → 区域 pointerdown/click + 处理入口各一行；
  //   左栏底部盖一层透明遮罩再点 → 记下 covered:true 且处理入口没有新行；一分钟内最多 5 行。
  await withHub('background', async ({ cdp, dataDir }) => {
    const lines = re => readLog(dataDir).split(/\r?\n/).filter(l => re.test(l));
    await click(cdp, '#btn-theme');
    await sleep(1200);
    const down = lines(/page-rail-zone-pointerdown/), clk = lines(/page-rail-zone-click/), handled = lines(/page-rail-click-handled/);
    check('E1 正常点击：区域按下一行、未被盖住、命中主题按钮', down.length === 1 && /"covered":false/.test(down[0]) && /"button":"btn-theme"/.test(down[0]), { line: (down[0] || '').slice(0, 220) });
    check('E2 正常点击：区域 click 一行 + 处理入口一行', clk.length === 1 && handled.length === 1, { clk: clk.length, handled: handled.length });
    await esc(cdp); await sleep(300);
    await cdp.eval(`(()=>{const r=document.getElementById('btn-theme').getBoundingClientRect();const d=document.createElement('div');d.id='probe-cover';d.style.cssText='position:fixed;left:0;top:'+(r.top-20)+'px;width:200px;height:200px;z-index:99999;background:transparent';document.body.appendChild(d);})()`);
    await click(cdp, '#btn-theme');
    await sleep(800);
    const down2 = lines(/page-rail-zone-pointerdown/), handled2 = lines(/page-rail-click-handled/);
    check('E3 被透明层盖住：记 covered:true，处理入口没有新行', down2.length === 2 && /"covered":true/.test(down2[1]) && /probe-cover/.test(down2[1]) && handled2.length === 1, { line: (down2[1] || '').slice(0, 220), handled: handled2.length });
    const total = () => lines(/page-rail-(zone|click-handled)/).length;
    await cdp.eval("document.getElementById('probe-cover')?.remove()");
    await click(cdp, '#btn-theme');
    await sleep(800);
    check('E5 一分钟内第二次正常点击：处理入口行仍记下', lines(/page-rail-click-handled/).length === 2, { handled: lines(/page-rail-click-handled/).length });
    await click(cdp, '#btn-theme'); await click(cdp, '#btn-theme'); await click(cdp, '#btn-theme');
    await sleep(800);
    const zoneN = lines(/page-rail-zone-/).length, handledN = lines(/page-rail-click-handled/).length;
    check('E4 限频：区域行每分钟最多 4 行、处理入口最多 2 行', zoneN === 4 && handledN <= 2 && total() <= 6, { zoneN, handledN });
    await cdp.eval("document.getElementById('probe-cover')?.remove()");
  });

  const failed = result.checks.filter(c => !c.ok).length;
  console.log(failed ? `FAILED ${failed}/${result.checks.length}` : `ALL PASS ${result.checks.length}`);
  process.exitCode = failed ? 1 : 0;
}
main().catch(e => { console.error(e); process.exitCode = 2; });
