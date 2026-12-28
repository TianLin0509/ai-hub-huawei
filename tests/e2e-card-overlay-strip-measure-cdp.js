'use strict';
// 卡片视图输入框上方黑条（2026-12-04）的真实 DOM 用例：隔离 Hub（隐藏窗口 1440x900）+ CodeAgent 替身，卡片视图下
// 1 挂上唤醒状态行时量出的输入栏高度与不挂时相同；2 挂上再移除后 --fi-bar-h 回到原值；3 重发条照旧计入，显示时变高、收起后恢复。
// 用法：node tests/e2e-card-overlay-strip-measure-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/card-overlay-strip');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require(path.join(repo, 'tests/helpers/hub-launcher'));
const { connectFirstPage } = require(path.join(repo, 'tests/helpers/cdp-client'));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const j = JSON.stringify;
const FI = `document.getElementById('terminal-panel').style.getPropertyValue('--fi-bar-h')`;
const BAR = `document.querySelector('#terminal-panel > .floating-input-bar')`;
// --fi-bar-h can be a calc() expression. Check what the user actually sees:
// the card layer moves up and stays clear of the visible resend controls.
function measureEdges() {
  const panel = document.getElementById('terminal-panel');
  const card = panel.querySelector('.msg-overlay');
  const strip = panel.querySelector('.floating-input-bar .composer-resend-strip');
  if (!card?.getClientRects().length) throw Error('card overlay must be visible');
  const bottom = card.getBoundingClientRect().bottom;
  const stripTop = strip?.getClientRects().length ? strip.getBoundingClientRect().top : null;
  return { bottom, stripTop, reserved: panel.getBoundingClientRect().bottom - bottom };
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-overlay-strip-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), ws = path.join(root, 'ws'), cac = path.join(root, 'cac');
  for (const d of [home, data, ws, cac, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'stop'), '1');
  const env = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home,
    CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-busy-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: cac,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), BUSY_FAKE_TOOL_MS: '500', BUSY_FAKE_STOP_FILE: path.join(root, 'stop') };
  const results = []; const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, j(detail)); };
  let hub, c, error = null;
  const shot = async name => { const img = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261204-card-overlay-strip-${name}.png`), Buffer.from(img.data, 'base64')); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'card-overlay-strip', windowMode: 'hidden', extraEnv: env });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const end = Date.now() + 40000; Date.now() < end;) { if (await c.eval(`typeof ipcRenderer!=='undefined'&&typeof selectSession==='function'`).catch(() => false)) break; await _waitMs(300); }
    const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: ws, effort: 'low', mcpProfile: 'none' } })})`);
    if (!created?.id) throw Error('create failed');
    await c.eval(`selectSession(${j(created.id)})`); await _waitMs(2500);
    await c.eval(`applyViewMode('card')`); await _waitMs(1500);
    const base = await c.eval(FI), m0 = await c.eval(`measureFloatingBarVisualHeight(${BAR})`);
    const edges = () => c.eval('(' + measureEdges + ')()');
    const initial = await edges();
    // 1 唤醒进度写在输入框状态行（2026-12-07 起不再另浮唤醒条）：唤醒中卡片层底边不动
    await c.eval(`(()=>{wakeSurface.begin(${j(created.id)},'starting');return 1;})()`);
    await _waitMs(600);
    const m1 = await c.eval(`measureFloatingBarVisualHeight(${BAR})`), fiWake = await c.eval(FI);
    check('wake-line-not-counted', m1 === m0 && fiWake === base && !(await c.eval(`!!document.querySelector('.wake-status-strip')`)), { m0, m1, base, fiWake });
    await shot('waking');
    // 2 唤醒完成：状态行恢复原内容，--fi-bar-h 仍是原值
    await c.eval(`(()=>{wakeSurface.clear(${j(created.id)});return 1;})()`); await _waitMs(600);
    const fiDone = await c.eval(FI);
    check('wake-line-cleared-restores', fiDone === base, { base, fiDone });
    await shot('woken');
    // 3 重发条照旧计入：显示时变高，收起后恢复
    await c.eval(`${BAR}._resendStrip.show({text:'测试原文',reason:'测试原因'})`); await _waitMs(600);
    const fiResend = await c.eval(FI);
    const shown = await edges();
    await c.eval(`${BAR}._resendStrip.clear()`); await _waitMs(600);
    const fiResendDone = await c.eval(FI);
    const restored = await edges();
    check('resend-strip-counted-and-restores',
      fiResend !== base && fiResendDone === base && initial.stripTop === null &&
      shown.stripTop !== null && shown.bottom <= shown.stripTop + 1 && shown.reserved > initial.reserved &&
      restored.stripTop === null && Math.abs(restored.reserved - initial.reserved) <= 1,
      { base, fiResend, fiResendDone, initial, shown, restored });
  } catch (e) { error = e.message; console.log('ERROR', e.message); }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  fs.writeFileSync(path.join(out, '20261204-card-overlay-strip.json'), j({ results, error }, null, 2));
  process.exitCode = error || results.some(r => !r.ok) || results.length !== 3 ? 1 : 0;
})();
