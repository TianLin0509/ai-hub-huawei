'use strict';
// 2026-12-05 新版本只在主.次变化时提醒：隔离 Hub（隐藏窗口）里模拟主进程推送更新状态，截图对照两种情况。
// 状态的 latest.notify 用 shouldNotifyUpdate 现算（与主进程同一函数）；下载、校验不在本测试范围。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs: sleep } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { shouldNotifyUpdate } = require('../core/app-update/manifest');
const REPO = path.resolve(__dirname, '..');
const SHOTS = path.resolve(process.env.UPDATE_NOTIFY_SHOTS || path.join(os.tmpdir(), 'update-notify-shots'));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-notify-'));
  const result = { simulatedMainState: true, cases: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, dataDir: path.join(root, 'data'), port: await freePort(), label: 'update-notify', windowMode: 'hidden',
      extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.eval("new Promise(r => { const t = setInterval(() => { if (window.__appUpdate && document.getElementById('btn-options')) { clearInterval(t); r(true); } }, 200); })");
    await sleep(1500);
    const current = await c.eval('window.__appUpdate.state()?.current || ""') || '5.6.216';
    const look = () => c.eval(`(() => ({
      dialogOpen: !!document.querySelector('dialog[open]'),
      dot: document.getElementById('btn-options')?.classList.contains('update-has-unread') || false,
      badge: document.getElementById('hub-edition-badge')?.classList.contains('has-update') || false,
      readyLine: !!document.getElementById('hub-update-ready'),
      footer: !!document.querySelector('.strip-update'),
      menu: document.querySelector('#options-check-update .au-menu-status')?.textContent || '' }))()`);
    const push = st => c.eval(`(() => { require('electron').ipcRenderer.emit('app-update:state', {}, ${JSON.stringify(st)}); document.dispatchEvent(new CustomEvent('hub:app-update-state')); return true; })()`);
    const shot = async name => { const f = path.join(SHOTS, `20261205-m29-${name}.png`); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(f); };
    const state = (from, to, phase) => ({ current: from, phase, sources: [], quietEnabled: true, quietFeature: true, quiet: phase !== 'available',
      latest: { version: to, notes: ['示例更新说明'], notify: shouldNotifyUpdate(from, to), installer: { file: 'x.exe' }, sourceName: '内源' },
      plan: { kind: 'incremental', bytes: 1024 * 1024 } });
    // 1）只改末位：5.6.216 → 5.6.217，查到、下好都不打扰
    for (const phase of ['available', 'ready']) { await push(state('5.6.216', '5.6.217', phase)); await sleep(1200); result.cases.push({ name: 'patch-' + phase, ...(await look()) }); }
    await shot('1-末位更新-不打扰');
    // 设置菜单里能找到安静入口
    await c.eval("document.getElementById('btn-options')?.click(); true"); await sleep(600);
    result.cases.push({ name: 'patch-menu', ...(await look()) });
    await shot('2-末位更新-设置菜单入口');
    await c.eval("document.getElementById('options-menu') && (document.getElementById('options-menu').style.display='none'); true");
    // 2）次版本升了：5.6.216 → 5.7.0，自动弹一次
    await push(state('5.6.216', '5.7.0', 'available')); await sleep(1500);
    result.cases.push({ name: 'minor-available', ...(await look()) });
    await shot('3-次版本更新-提醒一次');
    await c.eval("document.querySelector('dialog[open]')?.close(); true"); await sleep(500);
    await push(state('5.6.216', '5.7.1', 'available')); await sleep(1200);
    result.cases.push({ name: 'minor-again', ...(await look()) });
    await push(state('5.6.216', '5.7.1', 'ready')); await sleep(1200);
    result.cases.push({ name: 'minor-ready', ...(await look()) });
    await shot('4-次版本已就绪-侧栏立即重启');
    const by = n => result.cases.find(x => x.name === n);
    for (const n of ['patch-available', 'patch-ready']) { const x = by(n); assert.equal(x.dialogOpen || x.dot || x.badge || x.readyLine || x.footer, false, n); }
    assert.match(by('patch-menu').menu, /已就绪，重启生效/);
    assert.equal(by('minor-available').dialogOpen, true); assert.equal(by('minor-available').dot, true);
    assert.equal(by('minor-again').dialogOpen, false, '同一主.次关掉后不再自动弹');
    assert.equal(by('minor-ready').readyLine, true);
    result.current = current; result.ok = true;
  } catch (e) { result.ok = false; result.error = e.stack; process.exitCode = 1; }
  finally {
    if (hub) await gracefulQuit(hub).catch(e => { result.quitError = e.message; });
    await c?.close?.();
    fs.writeFileSync(path.join(SHOTS, '20261205-m29-update-notify-result.json'), JSON.stringify(result, null, 2));
    fs.rmSync(root, { recursive: true, force: true });
    console.log(JSON.stringify({ ok: result.ok, error: result.error, cases: result.cases }));
  }
})();
