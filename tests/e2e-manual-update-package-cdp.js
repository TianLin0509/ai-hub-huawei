'use strict';
// 隐藏的 Electron 验收：真实控制器、扫描、验签、IPC、更新弹窗和 stageIncremental。
// 只有重启的业务确认关口由夹具接管，避免测试实际退出替换。密钥是本次生成的测试密钥。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { pack } = require('../core/app-update/manual-package');
const { packPayload } = require('../core/app-update/payload');
const { signManifest } = require('../core/app-update/manifest-signing');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const ROOT = path.resolve(__dirname, '..');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubup-e2e-'));
  const shots = path.join(ROOT, 'artifacts', '20261129-manual-update-m6');
  fs.mkdirSync(shots, { recursive: true });
  const downloads = path.join(dir, 'downloads'), resources = path.join(dir, 'resources');
  fs.mkdirSync(downloads); fs.mkdirSync(resources);
  fs.writeFileSync(path.join(resources, 'app.asar'), crypto.randomBytes(8192));
  const payload = path.join(dir, 'update.gz'); packPayload(resources, payload);
  const bytes = fs.readFileSync(payload);
  const version = '5.6.999';
  const manifestBuf = Buffer.from(JSON.stringify({ schema: 1, product: 'AI HUB-Huawei', version, runtime: { electron: process.versions.electron || '41.2.0', native: {} },
    incremental: { file: 'AIHubHuawei-5.6.999-update.gz', bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
    installer: { file: 'AIHubHuawei-Setup-5.6.999.exe', bytes: 2048, sha256: 'a'.repeat(64) } }));
  const keys = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(dir, 'public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }));
  const outPath = path.join(downloads, 'renamed-download (1)');
  const harness = path.join(dir, 'harness.js');
  const html = path.join(dir, 'renderer', 'index.html');
  fs.mkdirSync(path.dirname(html), { recursive: true });
  fs.writeFileSync(html, '<!doctype html><html><head><meta charset="utf-8"><base href="' + require('node:url').pathToFileURL(path.join(ROOT, 'renderer') + path.sep).href + '"></head><body><div id="options-menu"></div><script>require(' + JSON.stringify(path.join(ROOT, 'renderer', 'app-update.js')) + ')</script></body></html>');
  fs.writeFileSync(harness, `
    const { app, BrowserWindow, ipcMain } = require('electron');
    const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
    const dir = __dirname;
    app.setPath('userData', path.join(dir, 'data', 'electron-userdata'));
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: false, width: 1440, height: 900, webPreferences: { offscreen: true, backgroundThrottling: false, nodeIntegration: true, contextIsolation: false, sandbox: false } });
      const { createAppUpdateController, registerAppUpdateIpc } = require(${JSON.stringify(path.join(ROOT, 'main', 'app-update-controller.js'))});
      const c = createAppUpdateController({ app, config: { productName: 'AI HUB-Huawei' }, dataDir: path.join(dir, 'data'), currentVersion: '5.6.152',
        manifestPublicKey: crypto.createPublicKey(fs.readFileSync(path.join(dir, 'public.pem'))), manualPackageDirectories: [path.join(dir, 'downloads')],
        manualPackageRuntime: { electron: '41.2.0', native: {} }, resourcesPath: path.join(dir, 'resources'), isPackaged: true, openxLoginLister: null,
        env: { ...process.env, AI_HUB_UPDATE_SOURCES: '[{"id":"test","manifest":"http://localhost/latest.json","files":"http://localhost/"}]', AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_RESOURCES: path.join(dir, 'resources') },
        fetchImpl: async () => { throw Object.assign(new Error('offline fixture'), { code: 'ECONNREFUSED' }); },
        sendToRenderer: (channel, value) => win.webContents.send(channel, value) });
      let gateCalls = 0;
      registerAppUpdateIpc(ipcMain, c, { gate: { apply: () => { gateCalls++; return { needsConfirm: true, confirm: { count: 1, text: '1 个问题', items: [] } }; } } });
      ipcMain.handle('manual-test:status', () => ({ gateCalls, state: c.getState(), staged: require('original-fs').existsSync(path.join(dir, 'data', 'app-update', 'new', 'app.asar')) }));
      ipcMain.handle('manual-test:render', (_e, state) => win.webContents.send('app-update:state', state));
      app.on('will-quit', () => c.dispose());
      await win.loadFile(${JSON.stringify(html)}); c.startBackgroundChecks();
    });
  `);
  let hub, client;
  const results = [];
  const check = (name, ok) => { results.push({ name, ok: !!ok }); if (!ok) throw new Error(name); console.log('PASS ' + name); };
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(dir, 'data'), port: await freePort(), entryPath: harness, windowMode: 'hidden', label: 'manual-update-e2e' });
    client = await connectFirstPage(hub, null, { waitMainMs: 20000 });
    const c = client;
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.eval(`document.getElementById('options-check-update').click()`);
    await c.eval(`require('electron').ipcRenderer.invoke('app-update:check')`);
    await wait(200);
    check('自动更新失败时出现浏览器手动下载卡片', await c.eval(`!!document.querySelector('[data-au-manual-help]') && !!document.querySelector('[data-au="manual-page"]')`));
    check('下载指引对应内源的附件说明', await c.eval(`document.querySelector('[data-au-manual-help]').innerText.includes('手动更新包') && document.querySelector('[data-au-manual-help]').innerText.includes('不用登录')`));
    const beforeAuth = await c.eval(`require('electron').ipcRenderer.invoke('manual-test:status')`);
    const authState = { ...beforeAuth.state, phase: 'error', errorKind: 'auth',
      error: '内源要求登录。可以先在浏览器里打开内源项目页手动下载安装；请在 Edge 里登录一次内源，再点「检查更新」' };
    await c.eval(`require('electron').ipcRenderer.invoke('manual-test:render', ${JSON.stringify(authState)})`);
    const auth = await c.eval(`({ reason: document.querySelector('[data-au-auth]')?.innerText, downloads: document.querySelectorAll('[data-au="manual-page"]').length, primary: document.querySelector('.au-foot .au-btn.primary')?.innerText, cardButtons: document.querySelectorAll('[data-au-manual-help] button').length, old: document.querySelectorAll('[data-au="project-page"]').length })`);
    check('登录失败黄字只留原因，不再列项目页或 Edge 操作', /要求登录/.test(auth.reason) && !/打开|Edge|请|检查更新/.test(auth.reason));
    check('手动下载只保留底栏一个「去内源下载」主入口', auth.downloads === 1 && auth.primary === '去内源下载');
    check('说明卡片和旧项目页按钮不再重复提供入口', auth.cardButtons === 0 && auth.old === 0);
    await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(shots, '20261129-manual-auth-single-entry.png'), Buffer.from(r.data, 'base64')));
    for (const [kind, primaryRetry] of [['offline', false], ['slow', false], ['error', true]]) {
      await c.eval(`require('electron').ipcRenderer.invoke('manual-test:render', ${JSON.stringify({ ...beforeAuth.state, phase: 'error', errorKind: kind, error: '测试失败原因' })})`);
      const buttons = await c.eval(`({ retries: document.querySelectorAll('[data-au="retry"]').length, primary: !!document.querySelector('.au-foot [data-au="retry"].primary'), manualPrimary: !!document.querySelector('.au-foot [data-au="manual-page"].primary') })`);
      check(kind + ' 保留原有重试按钮且不被手动下载覆盖', buttons.retries === 1 && buttons.primary === primaryRetry && !buttons.manualPrimary);
    }
    await c.eval(`require('electron').ipcRenderer.invoke('manual-test:render', ${JSON.stringify(beforeAuth.state)})`);
    await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(shots, '20261129-manual-update-failed.png'), Buffer.from(r.data, 'base64')));
    await c.eval(`require('electron').ipcRenderer.invoke('app-update:watch-manual')`);
    await pack({ manifestBuf, sigBuf: Buffer.from(signManifest(manifestBuf, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }))), payloadPath: payload, outPath, publicKey: keys.publicKey });
    for (let i = 0; i < 80; i++) {
      if (await c.eval(`!!document.querySelector('[data-au-manual-package]')`)) break;
      await wait(250);
    }
    const detected = await c.eval(`(() => { const d = document.querySelector('.app-update-dialog[open]'), b = d?.querySelector('[data-au="manual-install"]'); if (!b) return null; const r = b.getBoundingClientRect(); return { text: d.innerText, visible: r.top >= 0 && r.bottom <= innerHeight, scrolling: d.scrollHeight > d.clientHeight + 1 }; })()`);
    check('改名包下载完成后自动出现验签成功和安装按钮', detected && /签名已核对/.test(detected.text));
    check('1440 宽窗口按钮在屏内、弹窗整体不滚动', detected.visible && !detected.scrolling);
    await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(shots, '20261129-manual-update-detected.png'), Buffer.from(r.data, 'base64')));
    for (const [name, online, manual, kind, useManual] of [
      ['在线版本更高时保留下载更新', '5.6.1001', version, 'incremental', false],
      // 12-17（84fcb3065）：同版时直接用本机已验签的包「安装并重启」，不再从网上重下一遍。
      ['在线与手动同版本时用本机包安装', version, version, 'incremental', true],
      ['手动版本更高且可增量安装时才显示手动卡片', '5.6.998', version, 'incremental', true],
      ['手动版本更高但需完整安装包时仍保留在线更新', '5.6.998', '5.6.1000', 'full', false],
    ]) {
      const state = { current: '5.6.152', phase: 'available', latest: { version: online, notes: [], notify: false },
        plan: { kind: 'incremental', bytes: bytes.length }, manualPackage: { version: manual, kind, signatureValid: true } };
      await c.eval(`require('electron').ipcRenderer.invoke('manual-test:render', ${JSON.stringify(state)})`);
      const probe = await c.eval(`({ manual: !!document.querySelector('[data-au="manual-install"]'), download: !!document.querySelector('[data-au="download"]'), version: document.querySelectorAll('.au-ver b')[1]?.textContent })`);
      check(name, probe.manual === useManual && probe.download !== useManual && probe.version === 'v' + (useManual ? manual : online));
    }
    const incompatible = path.join(downloads, 'runtime-changed');
    const mismatchManifest = JSON.parse(manifestBuf.toString('utf8'));
    mismatchManifest.version = '5.6.1000'; mismatchManifest.runtime.electron = '99.0.0';
    const mismatchBuf = Buffer.from(JSON.stringify(mismatchManifest));
    await pack({ manifestBuf: mismatchBuf, sigBuf: Buffer.from(signManifest(mismatchBuf, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }))), payloadPath: payload, outPath: incompatible, publicKey: keys.publicKey });
    for (let i = 0; i < 80; i++) { if (await c.eval(`document.querySelector('.au-body')?.innerText.includes('这一版要装完整安装包')`)) break; await wait(250); }
    check('运行时不同只提示完整安装包并给内源按钮', await c.eval(`document.querySelector('.au-body')?.innerText.includes('这一版要装完整安装包') && !!document.querySelector('[data-au="manual-page"]') && !document.querySelector('[data-au="manual-install"]')`));
    fs.rmSync(incompatible);
    for (let i = 0; i < 80; i++) { if (await c.eval(`!!document.querySelector('[data-au="manual-install"]')`)) break; await wait(250); }
    await c.eval(`document.querySelector('[data-au="manual-install"]').click()`);
    let status;
    for (let i = 0; i < 30; i++) { status = await c.eval(`require('electron').ipcRenderer.invoke('manual-test:status')`); if (status.gateCalls) break; await wait(100); }
    if (!status.gateCalls || !status.staged || status.state.phase !== 'ready') console.error(JSON.stringify(status));
    check('一键安装已交真实暂存流程并沿用原重启确认关口', status.gateCalls === 1 && status.staged && status.state.phase === 'ready');
    check('下载原件保留', fs.existsSync(outPath));
  } catch (error) {
    const diagnostic = { error: error.stack, target: client?.targetSnapshot, log: hub?.log?.().slice(-40) };
    fs.writeFileSync(path.join(shots, '20261129-manual-update-failure.json'), JSON.stringify(diagnostic, null, 2));
    console.error(error.stack);
    throw error;
  } finally {
    await client?.close(); if (hub) await gracefulQuit(hub);
    fs.writeFileSync(path.join(shots, '20261129-manual-update-evidence.json'), JSON.stringify(results, null, 2));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
