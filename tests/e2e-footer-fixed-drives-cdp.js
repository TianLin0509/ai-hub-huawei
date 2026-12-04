'use strict';
// Issue #122 底栏多块本地硬盘：隔离 Hub 里注入 5 块盘的读数（模拟数据），底栏只显示 3 块（C 盘、Hub 所在盘、其余最满的），
// 其余两块写进最后一块的悬停提示；真实采样下只有 C、D 的电脑仍是两块、外观不变；点第三块盘能打开硬盘释放。
// 用法：node tests/e2e-footer-fixed-drives-cdp.js [--out 目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const outIdx = process.argv.indexOf('--out');
const out = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] : path.join(__dirname, '..', 'artifacts', `fixed-drives-${Date.now()}`));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fixed-drives-'));
fs.mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
let hub, c;
const checks = [];
const check = (ok, label) => { assert(ok, label); checks.push(label); console.log('PASS ' + label); };
const waitFor = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await c.eval(expr)) return; } catch {} await sleep(200); } throw Error('timeout ' + label); };
const shot = async name => {
  const clip = await c.eval('(()=>{const r=document.querySelector("#hub-system-footer").getBoundingClientRect();return {x:0,y:r.top,width:innerWidth,height:r.height,scale:2};})()');
  const s = await c.send('Page.captureScreenshot', { format: 'png', clip });
  const file = path.join(out, `20261205-m5-fixed-drives-${name}.png`);
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
  return file;
};
const text = () => c.eval('[...document.querySelectorAll("#sidebar-strip .strip-disk")].map(e=>e.textContent)');
(async () => {
  const shots = [];
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(temp, 'data'), port: await freePort(), label: 'fixed-drives', windowMode: 'hidden' });
    // 本机满载时主窗口要晚几秒才出现：带过滤条件的连接不轮询，这里自己等最多 60 秒。
    for (let end = Date.now() + 60000; ;) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url)); break; } catch (e) { if (Date.now() > end) throw e; await sleep(1000); } }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('document.querySelectorAll("#sidebar-strip .strip-disk").length>=1', 'disks');
    const real = await text();
    console.log('real', JSON.stringify(real));
    check(real.length >= 1 && real.length <= 3, `真实采样（本机固定盘枚举）底栏显示 ${real.length} 块盘，不超过 3 块`);
    shots.push(await shot('real-1440'));
    // 之后注入模拟读数：先让定时刷新拿不到真实读数，免得本机满载时真实采样把模拟数据盖掉。
    await c.eval(`(()=>{const orig=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=(ch,...a)=>ch==='get-system-resource-usage'?Promise.resolve(null):orig(ch,...a);return true;})()`);
    const vol = (l, pct, total) => `{root:"${l}:\\\\",usagePct:${pct},freeBytes:${total}*(100-${pct})/100*1024**3,totalBytes:${total}*1024**3}`;
    const five = `[${vol('C', 66, 931)},${vol('D', 40, 1907)},${vol('E', 95, 4000)},${vol('F', 10, 500)},${vol('G', 60, 2000)}]`;
    await c.eval(`systemResourceUsage={...systemResourceUsage,disk:{root:"C:\\\\",usagePct:66,volumes:${five}}};renderSidebarStrip()`);
    const shown = await text();
    console.log('five', JSON.stringify(shown));
    check(shown.join(',') === 'C盘66%,E盘95%,G盘60%', '5 块盘时底栏只显示 C 盘和最满的两块（E 95%、G 60%）');
    const lastTitle = await c.eval('[...document.querySelectorAll("#sidebar-strip .strip-disk")].pop().title');
    console.log('title', JSON.stringify(lastTitle));
    check(/其他盘：D:\\ 40% · F:\\ 10%/.test(lastTitle), '没显示的 D、F 盘写进最后一块的悬停提示');
    check(await c.eval('document.querySelectorAll("#sidebar-strip .strip-disk")[1].classList.contains("strip-resource-critical")'), 'E 盘 95% 照旧变红');
    shots.push(await shot('five-1440'));
    // Hub 装在 F 盘：F 盘占一个位子
    await c.eval(`systemResourceUsage={...systemResourceUsage,disk:{root:"F:\\\\",usagePct:10,volumes:${five}}};renderSidebarStrip()`);
    check((await text()).join(',') === 'C盘66%,E盘95%,F盘10%', 'Hub 装在 F 盘时显示 C、最满的 E、Hub 所在的 F');
    shots.push(await shot('hub-on-f-1440'));
    // 点第三块盘能打开硬盘释放
    const p = await c.eval('(()=>{const r=document.querySelectorAll("#sidebar-strip .strip-disk")[2].getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    await waitFor('!document.querySelector("#disk-release-panel").hidden', 'disk panel');
    check(true, '点第三块盘能打开硬盘释放');
    await c.eval('document.querySelector("#disk-release-panel").hidden=true');
    // 只有 C、D 的电脑：两块都显示，无「其他盘」
    await c.eval(`systemResourceUsage={...systemResourceUsage,disk:{root:"C:\\\\",usagePct:66,volumes:[${vol('C', 66, 931)},${vol('D', 40, 1907)}]}};renderSidebarStrip()`);
    check((await text()).join(',') === 'C盘66%,D盘40%', '只有 C、D 时外观不变');
    check(!(await c.eval('[...document.querySelectorAll("#sidebar-strip .strip-disk")].some(e=>/其他盘/.test(e.title))')), '只有 C、D 时悬停提示不多出「其他盘」');
    shots.push(await shot('cd-only-1440'));
  } finally {
    try { if (c) await c.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261205-m5-fixed-drives-evidence.json'), JSON.stringify({ checks, shots }, null, 2));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
