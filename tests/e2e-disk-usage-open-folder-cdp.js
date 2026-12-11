'use strict';
// #995「查看大目录占用」每行「在资源管理器中打开」：隔离 Hub（临时数据目录、独立 CDP、窗口隐藏），真实鼠标点底部硬盘条 → 「查看大目录占用」。
// 分析结果和「打开」都用替身（不扫全机、不真开资源管理器窗口）：第 1 行打开成功 → 行内「已在资源管理器中打开」；
// 第 2 行目录已不存在 → 原因留在行内、按钮变「重试」。主进程白名单与错误文案由 tests/unit-disk-usage-open-folder.test.js 覆盖。
// MODE=before 只截图不断言（给修改前的版本留对照图）。截图 1440×900 写到 HUB_E2E_ARTIFACT_DIR，SHOT_NAME 指定文件名。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const sleep = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-usage-open-'));
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const BEFORE = process.env.MODE === 'before';
const GB = 1024 ** 3;
const USAGE = { ok: true, scannedAt: Date.now(), items: [
  { title: '微信文件', path: 'C:\\Users\\example-user\\Documents\\WeChat Files', bytes: 38.4 * GB, note: '聊天图片、视频和文件', children: [{ title: 'FileStorage', bytes: 30 * GB }] },
  { title: '模型与缓存', path: 'D:\\Data\\Models-old', bytes: 21.7 * GB, note: '本地模型文件' },
  { title: '桌面', path: 'C:\\Users\\example-user\\Desktop', bytes: 6.2 * GB, note: '桌面上的文件' },
] };
const PLAN = { ok: true, scanId: 's', disk: { root: 'C:\\', usedPct: 88, freeBytes: 57 * GB, totalBytes: 476 * GB }, totals: { protectedItems: 0 }, items: [] };

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  let hub, c;
  const checks = [];
  const ok = (label, value) => { checks.push((value ? 'PASS ' : 'FAIL ') + label); assert.ok(value, label); };
  const until = async (expr, label = expr) => { for (let n = 0; n < 200; n++) { if (await c.eval(expr)) return; await sleep(100); } throw Error('timeout ' + label); };
  const shot = async name => fs.writeFileSync(path.join(OUT, name), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const click = async sel => {
    const pos = await c.eval(`(()=>{const r=document.querySelector(${j(sel)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pos, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pos, button: 'left', clickCount: 1 });
  };
  const row = i => c.eval(`(()=>{const s=document.querySelectorAll('#disk-release-panel .dr-usage-item')[${i}];if(!s)return null;const b=s.querySelector('[data-dr-open]');
    return{button:b?b.textContent.trim():null,disabled:b?b.disabled:null,text:s.textContent}})()`);
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(ROOT, 'data'), port, windowMode: 'hidden', label: 'usage-open',
      extraEnv: { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: path.join(ROOT, 'home'), CODEX_HOME: path.join(ROOT, 'codex'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude') } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`!!document.querySelector('#sidebar-strip .strip-disk') && typeof ipcRenderer==='object'`, 'status strip');
    await sleep(500);
    // 替身：硬盘清单给空、占用分析给 USAGE；「打开」第 1 行 0.6 秒后成功，第 2 行回目录不存在；删除类请求一律拒绝。
    await c.eval(`(()=>{const orig=ipcRenderer.invoke.bind(ipcRenderer);window.__opened=[];const plan=${j(PLAN)},usage=${j(USAGE)};
      ipcRenderer.invoke=(ch,...a)=>ch==='get-disk-release-plan'?Promise.resolve(plan)
        :ch==='get-disk-usage-analysis'?Promise.resolve(usage)
        :ch==='open-disk-usage-folder'?(window.__opened.push(a[0].path),new Promise(r=>setTimeout(()=>r(/Models-old/.test(a[0].path)?{ok:false,error:'目录已不存在，可能已被移动或删除，点「重新分析」刷新'}:{ok:true}),600)))
        :ch==='execute-disk-release'?Promise.resolve({ok:false,error:'测试不执行'}):orig(ch,...a);})()`);
    await click('#sidebar-strip .strip-disk'); await sleep(300);
    await until(`!!document.querySelector('#disk-release-panel:not([hidden]) [data-dr-tab="usage"]:not([disabled])')`, 'disk panel');
    await click('#disk-release-panel [data-dr-tab="usage"]');
    await until(`document.querySelectorAll('#disk-release-panel .dr-usage-item').length===3`, 'usage rows');
    await sleep(200);
    if (BEFORE) { await shot(process.env.SHOT_NAME || 'before.png'); console.log(j({ ok: true, mode: 'before', row0: (await row(0)).button })); return; }
    let r0 = await row(0);
    ok('每行有「在资源管理器中打开」：' + r0.button, r0.button === '在资源管理器中打开');
    ok('占用页没有删除按钮', !(await c.eval(`/删除|清理/.test([...document.querySelectorAll('#disk-release-panel .dr-usage-item button')].map(b=>b.textContent).join(''))`)));
    await click('#disk-release-panel .dr-usage-item:nth-of-type(1) [data-dr-open]');
    await sleep(80);
    r0 = await row(0);
    ok('点下立刻有反馈：' + r0.button, r0.button === '正在打开…' && r0.disabled === true);
    await until(`/已在资源管理器中打开/.test(document.querySelectorAll('#disk-release-panel .dr-usage-item')[0].textContent)`, 'open done');
    ok('成功终态：行内「已在资源管理器中打开」', true);
    await click('#disk-release-panel .dr-usage-item:nth-of-type(2) [data-dr-open]');
    await until(`/目录已不存在/.test(document.querySelectorAll('#disk-release-panel .dr-usage-item')[1].textContent)`, 'open error');
    const r1 = await row(1);
    ok('打不开时原因留在行内、按钮变「重试」：' + r1.button, r1.button === '重试' && r1.disabled === false);
    ok('打开的是对应行的目录', j(await c.eval('window.__opened')) === j([USAGE.items[0].path, USAGE.items[1].path]));
    const box = await c.eval(`(()=>{const r=document.querySelector('#disk-release-panel').getBoundingClientRect();return{top:Math.round(r.top),bottom:Math.round(r.bottom),vh:innerHeight}})()`);
    ok('面板在一屏内：' + j(box), box.top >= 0 && box.bottom <= box.vh);
    await shot(process.env.SHOT_NAME || 'after.png');
    console.log(j({ ok: true, out: OUT, checks }, null, 2));
  } catch (error) {
    if (c) try { await shot('fail.png'); } catch {}
    console.log(j({ ok: false, checks }, null, 2));
    throw error;
  } finally {
    if (c) try { c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
main().catch(error => { console.error(error && error.stack || error); if (error && error.logTail) console.error(error.logTail); process.exitCode = 1; });
