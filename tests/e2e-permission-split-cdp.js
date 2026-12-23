'use strict';
// 分屏右屏会话的「权限」选择框（2026-12-07）：隔离 Hub、后台窗口、替身 Claude CLI（终端会话，换档走「按新档重启」）。
//   1. 两个终端会话 A、B 都用「编辑前确认」建好；A 在左屏、B 在右屏；
//   2. 在右屏的权限选择框把 B 切到「自动接受编辑」：右屏仍是 B、选择框显示新档；A 的档不变；
//   3. 切会话、关掉分屏再打开，右屏选择框显示 B 的真实档（主进程记录）；
//   4. B 移到主栏再切档：按新档重启后选择框退出「切换中…」。替身 CLI 不写对话记录，卡片区「transcript not found」与本项无关。
// 不连任何 AI 服务。用法：node tests/e2e-permission-split-cdp.js [输出目录]
const fs = require('node:fs'), os = require('node:os'), net = require('node:net'), path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function main() {
  const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'perm-split-shots'));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-split-e2e-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), fakeBin = path.join(home, 'fake-bin'), work = path.join(root, 'work');
  for (const dir of [home, data, fakeBin, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'fake-claude.ps1'), path.join(fakeBin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const report = { ok: false, checks: [], observed: {}, shots: [] };
  let hub, c;
  const until = async (expr, label, ms = 40000) => {
    for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 页面重画中 */ } await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  const click = async (sel, label = sel) => {
    const xy = await until(`(()=>{const e=document.querySelector(${j(sel)});if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return r.width&&r.height&&(h===e||e.contains(h))?{x,y}:null})()`, 'clickable ' + label, 15000);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
  };
  const shot = async name => { await sleep(300); const file = path.join(out, `20261207-m66-perm-split-${name}-1440x900.png`); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); report.shots.push(file); };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); };
  const chip = side => c.eval(`(()=>{const e=document.querySelector(${j(side === 'right' ? '.split-secondary .composer-permission' : '.session-pane-left .composer-permission')});return e&&!e.hidden?{text:e.textContent,mode:e.dataset.mode,busy:e.dataset.busy}:null})()`);
  const backend = id => c.eval(`(async()=>{const s=(await require('electron').ipcRenderer.invoke('get-sessions')).find(x=>x.id===${j(id)});return s?{permissionMode:s.permissionMode||null,status:s.status||null}:null})()`);
  const rightId = () => c.eval(`document.querySelector('.session-pane-right select')?.value||''`);
  const pickRight = async id => {
    await c.eval(`(()=>{const s=document.querySelector('.session-pane-right select');s.value=${j(id)};s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await until(`!!document.querySelector('.split-secondary .composer-permission:not([hidden])')`, 'right composer chip', 30000);
  };
  // 单屏 / 双屏 12-22 起在顶栏「样式」面板里
  const layout = v => require('./helpers/toolbar-style').pickToolbarStyle({ evaluate: e => c.eval(e), clickSel: click, press: (key, vk) => c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: vk }) }, v);
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'perm-split', extraEnv: env });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`document.readyState==='complete' && !!document.getElementById('session-layout-buttons')`, 'hub ready');
    const ids = [];
    for (const title of ['A-左屏', 'B-右屏']) {
      const created = await c.eval(`require('electron').ipcRenderer.invoke('create-session',{kind:'claude',opts:{cwd:${j(work)},title:${j(title)},permissionMode:'default'}}).then(r=>r&&r.id)`);
      if (!created) throw new Error('create-session failed');
      ids.push(created);
      await until(`!!document.querySelector('[data-session-id=${j(created)}]')`, 'sidebar ' + title);
    }
    const [A, B] = ids;
    await click(`[data-session-id=${j(A)}]`, 'session A');
    await until(`!!document.querySelector('.terminal-panel .composer-permission:not([hidden])')`, 'A chip', 30000);
    await layout('two');
    await pickRight(B);
    await sleep(1500);
    report.observed.beforeSwitch = { left: await chip('left'), right: await chip('right'), A: await backend(A), B: await backend(B) };
    check('分屏后左右各有一个权限选择框，均为编辑前确认', report.observed.beforeSwitch.left?.mode === 'default' && report.observed.beforeSwitch.right?.mode === 'default', j(report.observed.beforeSwitch));
    await shot('1-split');

    await click('.split-secondary .composer-permission', 'right chip');
    await until(`!!document.querySelector('.split-secondary .composer-permission-popover:not([hidden]) [data-mode="acceptEdits"]')`, 'right menu');
    await shot('2-right-menu');
    await click('.split-secondary .composer-permission-popover [data-mode="acceptEdits"]', 'acceptEdits');
    const t0 = Date.now();
    report.observed.holding = await until(`(()=>{const h=document.querySelector('.split-secondary .split-holding');return h?h.innerText:''})()`, 'holding placeholder', 8000).catch(() => '');
    if (report.observed.holding) await shot('2b-right-restarting');
    // 等后端回话（成功、失败都会写 __hubLastPermissionSwitch），最多 95 秒。
    await until(`window.__hubLastPermissionSwitch && window.__hubLastPermissionSwitch.sessionId===${j(B)}`, 'switch result', 95000).catch(() => {});
    report.observed.switchResult = await c.eval('window.__hubLastPermissionSwitch||null');
    report.observed.switchMs = Date.now() - t0;
    await sleep(3000);
    report.observed.afterSwitch = { left: await chip('left'), right: await chip('right'), rightSelect: await rightId(), layout: await c.eval(`document.querySelector('.session-workspace')?.classList.contains('is-split')`), A: await backend(A), B: await backend(B),
      rightPanelText: await c.eval(`(document.querySelector('.split-secondary')?.innerText||'').slice(0,200)`) };
    await shot('3-after-switch');
    const after = report.observed.afterSwitch;
    check('切换成功', report.observed.switchResult?.ok === true, j(report.observed.switchResult));
    check('重启期间右屏写明正在按新权限重启（不清空成「在右屏打开另一个会话」）', /正在按新权限重启/.test(report.observed.holding || ''), report.observed.holding || '(没看到)');
    check('切换后仍是分屏，右屏仍是 B', after.layout && after.rightSelect === B, j({ layout: after.layout, right: after.rightSelect }));
    check('右屏选择框显示新档「自动接受编辑」', after.right?.mode === 'acceptEdits' && !after.right?.busy, j(after.right));
    check('B 后端记录为新档', after.B?.permissionMode === 'acceptEdits', j(after.B));
    check('左屏 A 不受影响', after.left?.mode === 'default' && after.A?.permissionMode === 'default', j({ left: after.left, A: after.A }));

    // 切会话：右屏换到 A 以外的空、再换回 B；关掉分屏再打开。
    await layout('single');
    await sleep(800);
    await click(`[data-session-id=${j(A)}]`, 'session A again');
    await layout('two');
    await pickRight(B);
    await sleep(1500);
    report.observed.reopen = { left: await chip('left'), right: await chip('right'), B: await backend(B) };
    await shot('4-reopen');
    check('关闭再打开分屏，右屏显示 B 的真实档', report.observed.reopen.right?.mode === (report.observed.reopen.B?.permissionMode || 'x'), j(report.observed.reopen));
    // 左右对调：B 到左屏，看主栏显示是否一致。
    await layout('single');
    await click(`[data-session-id=${j(B)}]`, 'session B primary');
    await until(`!!document.querySelector('.terminal-panel .composer-permission:not([hidden])')`, 'B chip primary', 30000);
    await sleep(800);
    report.observed.bPrimary = { chip: await c.eval(`(()=>{const e=document.querySelector('.session-pane-left .composer-permission');return e?{text:e.textContent,mode:e.dataset.mode}:null})()`), B: await backend(B) };
    check('B 移到主栏后显示同一档', report.observed.bPrimary.chip?.mode === report.observed.bPrimary.B?.permissionMode, j(report.observed.bPrimary));
    // 对照：主栏会话同样按新档重启后，卡片区显示什么（区分「右屏特有」与「替身 CLI 没写对话记录」）。
    await click('.session-pane-left .composer-permission', 'left chip');
    await click('.session-pane-left .composer-permission-popover [data-mode="plan"]', 'plan');
    await until(`window.__hubLastPermissionSwitch && window.__hubLastPermissionSwitch.sessionId===${j(B)} && window.__hubLastPermissionSwitch.mode==='plan'`, 'primary switch', 95000).catch(() => {});
    await sleep(3000);
    report.observed.primaryAfterRestart = { chip: await chip('left'), text: await c.eval(`(document.querySelector('.session-pane-left .terminal-panel')?.innerText||'').slice(0,160)`) };
    await shot('5-primary-restart');
    check('主栏按新档重启后选择框退出「切换中…」并显示新档', report.observed.primaryAfterRestart.chip?.mode === 'plan' && !report.observed.primaryAfterRestart.chip?.busy, j(report.observed.primaryAfterRestart.chip));
    report.ok = report.checks.every(x => x.ok);
  } catch (error) {
    report.error = error.stack || String(error);
    try { await shot('fail'); } catch { /* */ }
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub); try { fs.writeFileSync(path.join(out, '20261207-m66-perm-split-hub.log'), hub.log().join('\n')); } catch { /* */ } }
    fs.writeFileSync(path.join(out, '20261207-m66-perm-split-result.json'), JSON.stringify(report, null, 1));
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.map(x => (x.ok ? 'ok   ' : 'FAIL ') + x.name + (x.ok ? '' : ' ' + x.detail)), error: report.error?.split('\n')[0], out }, null, 1));
    process.exitCode = report.ok ? 0 : 1;
  }
}
main();
