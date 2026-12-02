'use strict';
// Issue #15：「内存与进程」「硬盘」释放面板里一项都不能勾时，底部要写明原因，不能显示「已勾选 0 项」和灰按钮。
// 隔离 Hub（临时数据目录、独立 CDP、窗口隐藏），真实鼠标点底部状态条打开面板；扫描结果用替身数据（不扫全机、不删任何东西）：
// 1) 内存面板：全是正在用的会话 → 底部一句说明、没有按钮；有可休眠会话 → 勾选框可见、按钮随勾选变化；
// 2) 硬盘面板：只有保留项 → 底部一句说明；有可清理项 → 原来的「已勾选 N 项」+ 按钮。
// 截图写到 HUB_E2E_ARTIFACT_DIR（默认临时目录），1440×900；SHOT_PREFIX 给截图名加前缀。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const sleep = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-release-empty-'));
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const PREFIX = process.env.SHOT_PREFIX || '';
const GB = 1024 ** 3, MB = 1024 ** 2;
const memory = { usedPct: 72, usedBytes: 23 * GB, totalBytes: 32 * GB };
const busy = (key, title, ws) => ({ key, tier: 'info', kind: 'session', title, subtitle: 'Claude · 正在回答', status: '运行中', wsBytes: ws });
const MEM_NONE = { ok: true, memory, totals: {}, items: [busy('s1', '调度算法评审', 820 * MB), busy('s2', '周报整理', 610 * MB),
  { key: 'hub', tier: 'info', kind: 'hub', title: 'AI Hub 窗口', subtitle: '本程序', wsBytes: 1.4 * GB }, { key: 'app:Edge', tier: 'info', kind: 'app', title: 'Edge', wsBytes: 2.1 * GB }] };
const MEM_SOME = { ...MEM_NONE, items: [{ key: 's3', tier: 'suspend', kind: 'session', title: '昨天的仿真复盘', subtitle: 'Claude · 空闲 3 小时', wsBytes: 540 * MB }, ...MEM_NONE.items] };
const disk = { root: 'C:\\', usedPct: 72, freeBytes: 130 * GB, totalBytes: 476 * GB };
const kept = (key, title) => ({ key, tier: 'info', title, path: `C:\\Users\\example-user\\AppData\\Local\\${key}`, bytes: 3 * GB, reason: '正在使用，保留', updatedAt: Date.now(), fileCount: 120 });
const DISK_NONE = { ok: true, scanId: 'scan-none', disk, totals: { protectedItems: 2 }, items: [kept('npm-cache', 'npm 缓存'), kept('edge-cache', 'Edge 缓存')] };
const DISK_SOME = { ...DISK_NONE, scanId: 'scan-some', items: [{ key: 'pip', tier: 'safe', selected: true, title: 'pip 下载缓存', path: 'C:\\Users\\example-user\\AppData\\Local\\pip\\cache', bytes: 1.2 * GB, reason: '可重建', updatedAt: Date.now(), fileCount: 300 }, ...DISK_NONE.items] };

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  let hub, c;
  const evidence = { out: OUT, checks: [] };
  const ok = (label, value) => { evidence.checks.push((value ? 'PASS ' : 'FAIL ') + label); assert.ok(value, label); };
  const until = async (expr, label = expr) => { for (let n = 0; n < 200; n++) { if (await c.eval(expr)) return; await sleep(100); } throw Error('timeout ' + label); };
  const shot = async name => fs.writeFileSync(path.join(OUT, PREFIX + name), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const click = async sel => {
    const pos = await c.eval(`(()=>{const r=document.querySelector(${j(sel)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pos, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pos, button: 'left', clickCount: 1 }); await sleep(300);
  };
  const footer = (panel, prefix) => c.eval(`(()=>{const f=document.querySelector('#${panel} .${prefix}-footer');if(!f)return null;const b=f.querySelector('.${prefix}-primary');
    return{text:f.textContent.trim(),button:!!b,disabled:b?b.disabled:null,checks:document.querySelectorAll('#${panel} input[type=checkbox][data-${prefix}-key]').length,
      checkVisible:[...document.querySelectorAll('#${panel} input[type=checkbox][data-${prefix}-key]')].every(x=>{const r=x.getBoundingClientRect();return r.width>=14&&r.height>=14&&getComputedStyle(x).visibility!=='hidden'})}})()`);
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(ROOT, 'data'), port, windowMode: 'hidden', label: 'release-empty',
      extraEnv: { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: path.join(ROOT, 'home'), CODEX_HOME: path.join(ROOT, 'codex'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude') } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await c.send('Page.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`!!document.querySelector('#sidebar-strip .strip-resources') && !!document.querySelector('#sidebar-strip .strip-disk') && typeof ipcRenderer==='object'`, 'status strip');
    await sleep(500);
    // 替身扫描结果：只替换这两个查询，执行类请求一律拒绝（本测试不释放任何东西）。
    await c.eval(`(()=>{const orig=ipcRenderer.invoke.bind(ipcRenderer);window.__plans={mem:${j(MEM_NONE)},disk:${j(DISK_NONE)}};
      ipcRenderer.invoke=(ch,...a)=>ch==='get-memory-release-plan'?Promise.resolve(window.__plans.mem):ch==='get-disk-release-plan'?Promise.resolve(window.__plans.disk)
        :/^execute-(memory|disk)-release$/.test(ch)?Promise.resolve({ok:false,error:'测试不执行'}):orig(ch,...a);})()`);

    // 1) 内存：全是正在用的。
    await click('#sidebar-strip .strip-resources');
    await until(`!!document.querySelector('#memory-release-panel:not([hidden]) .mr-footer')`, 'memory panel');
    let f = await footer('memory-release-panel', 'mr');
    evidence.memNone = f;
    ok('内存面板没有可勾选项时，底部写明原因：' + f.text, /没有可以释放/.test(f.text) && !/已勾选 0 项/.test(f.text));
    ok('内存面板没有可勾选项时，不显示灰按钮', !f.button && f.checks === 0);
    await shot('01-内存-全是正在用.png');
    // 有可休眠会话：勾选框可见，取消勾选后按钮变灰、勾上恢复。
    await c.eval(`window.__plans.mem=${j(MEM_SOME)}`);
    await click('#memory-release-panel [data-mr-rescan]');
    await until(`!!document.querySelector('#memory-release-panel [data-mr-key]')`, 'memory rescan');
    f = await footer('memory-release-panel', 'mr');
    evidence.memSome = f;
    ok('有可休眠会话时显示勾选框（16px 可见）与「已勾选」计数：' + f.text, f.checks === 1 && f.checkVisible && /已勾选 0 项/.test(f.text) && f.button && f.disabled);
    await click('#memory-release-panel [data-mr-key="s3"]');
    f = await footer('memory-release-panel', 'mr');
    ok('点勾选框后按钮可用：' + f.text, /已勾选 1 项/.test(f.text) && f.disabled === false);
    await shot('02-内存-有可休眠会话.png');
    await click('#memory-release-panel [data-mr-close]');

    // 2) 硬盘：只有保留项。
    await click('#sidebar-strip .strip-disk');
    await until(`!!document.querySelector('#disk-release-panel:not([hidden]) .dr-footer')`, 'disk panel');
    f = await footer('disk-release-panel', 'dr');
    evidence.diskNone = f;
    ok('硬盘面板没有可清理项时，底部写明原因：' + f.text, /没有可以清理/.test(f.text) && !/已勾选 0 项/.test(f.text) && !f.button);
    await shot('03-硬盘-只有保留项.png');
    await c.eval(`window.__plans.disk=${j(DISK_SOME)}`);
    await click('#disk-release-panel [data-dr-rescan]');
    await until(`!!document.querySelector('#disk-release-panel [data-dr-key]')`, 'disk rescan');
    f = await footer('disk-release-panel', 'dr');
    ok('有可清理项时照旧：默认勾选、显示「已勾选 1 项」和可用按钮：' + f.text, /已勾选 1 项/.test(f.text) && f.button && f.disabled === false && f.checkVisible);
    fs.writeFileSync(path.join(OUT, PREFIX + 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ ok: true, out: OUT, checks: evidence.checks }, null, 2));
  } catch (error) {
    fs.writeFileSync(path.join(OUT, PREFIX + 'evidence.json'), JSON.stringify({ ...evidence, error: String(error && error.message || error) }, null, 2));
    if (c) try { await shot('fail.png'); } catch {}
    throw error;
  } finally {
    if (c) try { c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
main().catch(error => { console.error(error && error.stack || error); process.exitCode = 1; });
