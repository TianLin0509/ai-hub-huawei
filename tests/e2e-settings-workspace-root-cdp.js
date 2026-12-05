'use strict';
// 设置 →「新建会话默认工作目录」按同事真实路径实测（RSI r1-a，2026-12-06）：
// 隔离 Hub、1440 宽、后台无窗口；在输入框里填别的盘的目录 → 点「保存」→ 看输入框、config.json、
// 重开设置后的值，再打开新建会话面板看底栏落点。分别走「新目录」和「已有内容的目录」两种。
// 用法：node tests/e2e-settings-workspace-root-cdp.js（HUB_E2E_ARTIFACT_DIR 指定截图目录）
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const REPO = path.resolve(__dirname, '..');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'settings-workspace-root')); fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
(async () => {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-settings-root-')), DATA = path.join(ROOT, 'data');
  const FRESH = path.join(ROOT, 'D-work-new'), USED = path.join(ROOT, 'D-work-used');
  fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(USED, { recursive: true }); fs.writeFileSync(path.join(USED, 'readme.txt'), 'x');
  let hub, c; const log = [];
  const until = async (expr, label, t = 45000) => { const end = Date.now() + t; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(150); } throw new Error('Timeout ' + label + ' ' + JSON.stringify(last)); };
  async function click(sel) {
    const xy = await until(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;if(e.getBoundingClientRect().width)e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, 'clickable ' + sel);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  }
  const shot = async n => { await sleep(400); const img = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, n + '.png'); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); log.push('SHOT ' + f); };
  const openSettings = async () => {
    await c.eval('configModal.open()');
    await until(`!document.getElementById('config-modal').classList.contains('hidden')`, 'settings open');
    await c.eval(`window.__hubSettingsTabs.reveal(document.getElementById('cfg-workspace-root'))`);
    await until(`document.getElementById('cfg-workspace-root').getBoundingClientRect().width>0`, 'root field');
    await sleep(300);
  };
  const fieldState = () => c.eval(`({value:document.getElementById('cfg-workspace-root').value,placeholder:document.getElementById('cfg-workspace-root').placeholder,note:document.getElementById('cfg-workspace-root-note').textContent,msg:document.getElementById('config-save-msg').textContent})`);
  const typeRoot = async value => {
    await click('#cfg-workspace-root');
    await c.eval(`(()=>{const i=document.getElementById('cfg-workspace-root');i.select();return 1})()`);
    await c.send('Input.insertText', { text: value });
  };
  async function saveAndCheck(label, target) {
    await openSettings();
    log.push(label + ' OPEN ' + JSON.stringify(await fieldState()));
    await typeRoot(target);
    await click('#config-save');
    await until(`document.getElementById('config-save-msg').textContent.trim()`, 'save msg');
    await sleep(500);
    const afterSave = await fieldState();
    log.push(label + ' AFTER-SAVE ' + JSON.stringify(afterSave));
    await shot(`m1-${label}-1-after-save`);
    const raw = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
    log.push(label + ' CONFIG.JSON workspace=' + JSON.stringify(raw.workspace));
    await c.eval('configModal.close()'); await sleep(400);
    await openSettings();
    const reopened = await fieldState();
    log.push(label + ' REOPEN ' + JSON.stringify(reopened));
    await shot(`m1-${label}-2-reopen`);
    await c.eval('configModal.close()'); await sleep(300);
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launcher');
    await click('[data-workspace-mode="default"]');
    const footer = await until(`(()=>{const b=document.getElementById('new-session-root-edit');return b&&!b.hidden&&b.textContent?{btn:b.textContent,title:b.title}:null})()`, 'footer');
    log.push(label + ' LAUNCHER ' + JSON.stringify(footer));
    await shot(`m1-${label}-3-launcher`);
    await c.eval(`document.getElementById('new-session-cancel').click()`); await sleep(300);
    return { afterSave, raw, reopened, footer };
  }
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'settings-root', windowMode: 'hidden', extraEnv: { AI_HUB_WORKSPACE_ROOT: '', CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof configModal !== 'undefined'`, 'renderer ready', 60000);
    const fresh = await saveAndCheck('fresh', FRESH);
    assert.equal(fresh.afterSave.value, FRESH); assert.equal(fresh.raw.workspace?.default_root, FRESH); assert.equal(fresh.reopened.value, FRESH);
    assert.ok(fresh.footer.title.includes(FRESH), 'launcher footer uses new root');
    const used = await saveAndCheck('used', USED);
    assert.equal(used.afterSave.value, USED); assert.equal(used.raw.workspace?.default_root, USED); assert.equal(used.reopened.value, USED);
    assert.ok(used.footer.title.includes(USED), 'launcher footer uses existing root');
    // 启动中心开着时去设置改目录：保存后回到启动中心，底栏立即是新目录（不用关了重开）
    const LIVE = path.join(ROOT, 'D-work-live');
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launcher live');
    await click('[data-workspace-mode="default"]');
    await shot('m1-live-1-launcher-before');
    // (a) 启动中心开着、设置在别处保存了新目录（主进程广播 workspace-root-changed）：底栏不重开也跟着换
    const LIVE0 = path.join(ROOT, 'D-work-live0');
    const saved0 = await c.eval(`require('electron').ipcRenderer.invoke('save-hub-config',{defaultWorkspaceRoot:${JSON.stringify(LIVE0)}}).then(r=>!!(r&&r.success))`);
    assert.ok(saved0);
    const live0 = await until(`(()=>{const b=document.getElementById('new-session-root-edit');return getComputedStyle(document.getElementById('new-session-menu')).display!=='none'&&b.title.includes(${JSON.stringify(LIVE0)})?b.title:null})()`, 'footer refreshed while open', 15000);
    log.push('LIVE-OPEN ' + live0);
    await shot('m1-live-2-launcher-refreshed-in-place');
    // (b) 同事的真实路径：开着启动中心去点设置（启动中心随之收起）→ 改目录保存 → 回启动中心
    await openSettings();
    const launcherOpenDuringSettings = await c.eval(`getComputedStyle(document.getElementById('new-session-menu')).display!=='none'`);
    log.push('LAUNCHER-OPEN-DURING-SETTINGS ' + launcherOpenDuringSettings);
    await typeRoot(LIVE);
    await click('#config-save');
    await until(`document.getElementById('config-save-msg').textContent.trim()`, 'save msg live');
    await c.eval('configModal.close()');
    if (!(await c.eval(`getComputedStyle(document.getElementById('new-session-menu')).display!=='none'`))) {
      await click('#btn-new');
      await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launcher back');
    }
    const live = await until(`(()=>{const b=document.getElementById('new-session-root-edit');return getComputedStyle(document.getElementById('new-session-menu')).display!=='none'&&b.title.includes(${JSON.stringify(LIVE)})?b.title:null})()`, 'footer refreshed live', 15000);
    log.push('LIVE ' + live);
    await shot('m1-live-3-launcher-after-settings-save');
    await c.eval(`document.getElementById('new-session-cancel').click()`); await sleep(300);
    // 目录被删后只改别的设置（默认目录没动）：不重建、不挡保存
    fs.rmSync(LIVE, { recursive: true, force: true });
    await openSettings();
    await click('#config-save');
    const other = await until(`(()=>{const m=document.getElementById('config-save-msg');return m.textContent.trim()?{msg:m.textContent,cls:m.className}:null})()`, 'save msg other');
    log.push('UNCHANGED-SAVE ' + JSON.stringify(other) + ' recreated=' + fs.existsSync(LIVE));
    assert.match(other.cls, /success/); assert.equal(fs.existsSync(LIVE), false, '没改默认目录的保存不该重建它');
    await c.eval('configModal.close()'); await sleep(300);
    // 「Hub 工作文件根目录」重启后才生效：保存成功处就地写明，免得以为没存上
    const WORKFILES = path.join(ROOT, 'D-workfiles');
    await c.eval('configModal.open()');
    await c.eval(`window.__hubSettingsTabs.reveal(document.getElementById('cfg-work-file-root'))`);
    await until(`document.getElementById('cfg-work-file-root').getBoundingClientRect().width>0`, 'work file field');
    await c.eval(`(()=>{const i=document.getElementById('cfg-work-file-root');i.value=${JSON.stringify(WORKFILES)};return 1})()`);
    await click('#config-save');
    const wf = await until(`(()=>{const m=document.getElementById('config-save-msg').textContent;return m.includes('重启')?{msg:m,status:document.getElementById('cfg-work-file-root-status').textContent,value:document.getElementById('cfg-work-file-root').value}:null})()`, 'restart note');
    log.push('WORKFILE ' + JSON.stringify(wf));
    assert.equal(wf.value, WORKFILES); assert.match(wf.status, /重启 Hub/);
    await shot('m1-workfile-saved');
    await c.eval('configModal.close()');
    await gracefulQuit(hub); hub = null;
    // 第二段：设置里存的目录在重启时已不在（拔掉的盘）——底栏就地说明并给「新建此目录」，点了即恢复，不悄悄落回 C 盘原位置。
    const MISSING = path.join(ROOT, 'unplugged', 'Work');
    const DATA2 = path.join(ROOT, 'data2'); fs.mkdirSync(DATA2, { recursive: true });
    fs.writeFileSync(path.join(DATA2, 'config.json'), JSON.stringify({ workspace: { default_root: MISSING } }, null, 2));
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA2, port: await freePort(), label: 'settings-root-2', windowMode: 'hidden', extraEnv: { AI_HUB_WORKSPACE_ROOT: '', CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof configModal !== 'undefined'`, 'renderer ready 2', 60000);
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launcher 2');
    await click('[data-workspace-mode="default"]');
    const invalid = await until(`(()=>{const p=document.getElementById('new-session-root-invalid');const b=document.getElementById('new-session-root-create');return p&&!p.hidden&&b&&!b.hidden?{text:p.textContent,footer:document.getElementById('new-session-root-edit').title}:null})()`, 'invalid hint');
    log.push('MISSING HINT ' + JSON.stringify(invalid));
    assert.match(invalid.text, /已不存在/); assert.ok(invalid.text.includes(MISSING));
    await shot('m1-missing-1-hint');
    // 启动前目录已删：只改别的设置（输入框原值不动）保存 → 成功、不重建目录
    await c.eval(`document.getElementById('new-session-cancel').click()`); await sleep(300);
    await openSettings();
    await click('#config-save');
    const other2 = await until(`(()=>{const m=document.getElementById('config-save-msg');return m.textContent.trim()?{msg:m.textContent,cls:m.className}:null})()`, 'save msg missing');
    log.push('MISSING-UNCHANGED-SAVE ' + JSON.stringify(other2) + ' recreated=' + fs.existsSync(MISSING));
    assert.match(other2.cls, /success/); assert.equal(fs.existsSync(MISSING), false, '启动前已删的目录不该被别的保存重建');
    await c.eval('configModal.close()'); await sleep(300);
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launcher 3');
    await click('[data-workspace-mode="default"]');
    await until(`(()=>{const b=document.getElementById('new-session-root-create');return b&&!b.hidden})()`, 'create button again');
    await click('#new-session-root-create');
    const fixed = await until(`(()=>{const p=document.getElementById('new-session-root-invalid');const b=document.getElementById('new-session-root-edit');return p.hidden&&b.title.includes(${JSON.stringify(MISSING)})?b.title:null})()`, 'recreated');
    log.push('RECREATED ' + fixed);
    assert.ok(fs.statSync(MISSING).isDirectory(), '目录已建');
    const listing = await c.eval(`require('electron').ipcRenderer.invoke('workspace:list').then(r=>({root:r.root,flat:r.flatRoot,err:r.configuredRootError||''}))`);
    log.push('LISTING ' + JSON.stringify(listing));
    assert.equal(listing.root, MISSING); assert.equal(listing.flat, true); assert.equal(listing.err, '');
    await shot('m1-missing-2-recreated');
    log.push('PASS');
  } catch (e) { log.push('FAIL ' + (e.stack || e.message)); process.exitCode = 1; try { await shot('m1-zz-fail'); } catch {} }
  finally { if (hub) await gracefulQuit(hub).catch(e => log.push('quit ' + e.message)); console.log(log.join('\n')); }
})();
