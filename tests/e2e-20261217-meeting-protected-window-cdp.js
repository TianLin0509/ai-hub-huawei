'use strict';
// 会议页遇到「防录屏」窗口的真机端到端（2026-12-17，用户现场 CloudMeeting affinity=0x11 的复现）。
// 真实：隔离的隐藏 Hub、真实取窗口列表（desktopCapturer 小进程）、真实 getUserMedia 录屏、真实会议记录（隔离数据目录）。
// 测试窗口：tests/helpers/protected-window.ps1 开一个标题为 CloudMeeting、设了 WDA_EXCLUDEFROMCAPTURE 的真窗口（被测 GUI，需要登录的桌面）。
// 用法：node tests/e2e-20261217-meeting-protected-window-cdp.js [输出目录] [--expect fixed|observe]
//   observe：只记录现象（用于在旧代码上跑基线，复现用户看到的「推荐 CloudMeeting → 画面暂时读不到」）；fixed：按修复后的行为逐条断言。
// 12-17 定（B）：会议窗口开了防录屏（加密会议）就一律不录，只提示一句。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const args = process.argv.slice(2);
const expect = (args[args.indexOf('--expect') + 1] && args.includes('--expect')) ? args[args.indexOf('--expect') + 1] : 'fixed';
const out = path.resolve(args.find(a => !a.startsWith('--') && a !== expect) || 'artifacts/meeting-protected-window');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

function openProtectedWindow() {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(__dirname, 'helpers', 'protected-window.ps1'), '-Title', 'CloudMeeting', '-X', String(process.env.E2E_PROTECTED_X || 200), '-Y', String(process.env.E2E_PROTECTED_Y || 200), '-Seconds', '600'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let text = ''; const t = setTimeout(() => reject(new Error('防录屏测试窗口 30 秒没起来：' + text)), 30000);
    child.stdout.on('data', d => { text += d; const m = /HWND (\d+) AFFINITY (\d+)/.exec(text); if (m) { clearTimeout(t); resolve({ child, hwnd: m[1], affinity: Number(m[2]) }); } });
    child.stderr.on('data', d => { text += d; });
    child.on('close', code => { clearTimeout(t); reject(new Error('防录屏测试窗口退出 ' + code + '：' + text)); });
  });
}

const closeWindow = w => new Promise(resolve => { if (!w || w.child.exitCode !== null) return resolve(); const t = setTimeout(resolve, 5000); w.child.once('exit', () => { clearTimeout(t); setTimeout(resolve, 500); }); try { w.child.kill(); } catch { clearTimeout(t); resolve(); } });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const result = { expect, evidence: 'real isolated hidden Hub; real desktopCapturer helper; real getUserMedia; real protected window (WDA_EXCLUDEFROMCAPTURE)', steps: [], checks: [] };
  const save = () => fs.writeFileSync(path.join(out, '20261217-meeting-protected-window.json'), JSON.stringify(result, null, 2));
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, detail }); save(); if (expect === 'fixed') assert.ok(ok, name + '：' + JSON.stringify(detail)); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-protected-')), dataDir = path.join(root, 'data'), cli = path.join(root, 'welink-disabled.js');
  fs.mkdirSync(dataDir); fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  fs.writeFileSync(cli, 'process.stdout.write("{}");');
  let hub, c, win;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261217-protected-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); return file; };
  const until = async (expr, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr)) return true; await _waitMs(200); } return false; };
  const state = () => c.eval(`(() => { const q = s => document.querySelector(s); const sel = q('[data-m="source"]');
    const tiles = [...document.querySelectorAll('[data-source-id]')].map(b => ({ id: b.dataset.sourceId, name: b.querySelector('span')?.textContent || '', on: b.classList.contains('is-on'), thumb: !!b.querySelector('img'), tag: b.querySelector('.meeting-source-tag')?.textContent || '' }));
    return { phase: q('.company-meeting')?.dataset.phase || '', selected: sel?.value || '', message: q('[data-m="message"]')?.textContent || '',
      releaseBtn: !!q('[data-act="release-retry"]') && !q('[data-act="release-retry"]').hidden, useScreenBtn: !!q('[data-act="use-screen"]') && !q('[data-act="use-screen"]').hidden,
      tiles: tiles.slice(0, 60) }; })()`);
  const step = async (name, fn) => { const t0 = Date.now(); const extra = fn ? await fn() : {}; const s = await state(); const rec = { name, ms: Date.now() - t0, ...s, ...(extra || {}), shot: await shot(name) }; result.steps.push(rec); save(); return rec; };
  const clickStart = async () => {
    await c.eval(`document.querySelector('[data-act="start"]').click()`);
    // 本地转写没装时先弹「只录不转写」确认，点「仍然开始」
    if (await until(`!document.querySelector('[data-m="record-only-confirm"]')?.hidden || document.querySelector('.company-meeting')?.dataset.phase === 'live' || /加密|防录屏|读不到|没有出画面/.test(document.querySelector('[data-m="message"]')?.textContent || '')`, 8000)) {
      await c.eval(`(() => { const b = document.querySelector('[data-act="start-without-asr"]'); const box = document.querySelector('[data-m="record-only-confirm"]'); if (box && !box.hidden && b) b.click(); })()`);
    }
  };
  try {
    win = await openProtectedWindow(); result.window = { hwnd: win.hwnd, affinity: win.affinity }; save();
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting protected window', extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: cli } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    if (!await until(`!!document.querySelector('#btn-company-meeting')`, 40000)) throw new Error('会议入口 40 秒没出现');
    await c.eval(`document.querySelector('#btn-company-meeting').click()`);
    await until(`document.querySelectorAll('[data-source-id]').length > 0`, 30000);
    await c.eval(`document.querySelector('[data-m="system"]').checked = false; document.querySelector('[data-m="mic"]').checked = false;`);
    const winId = `window:${win.hwnd}:0`;

    const ENC = '这场会议开了加密，HUB-H 不录制；请会后使用会议自带纪要';
    const waitAnswer = `(t => t === ${JSON.stringify(ENC)} || /读不到|没有出画面|打不开|没能开始/.test(t))(document.querySelector('[data-m="message"]')?.textContent || '') || document.querySelector('.company-meeting')?.dataset.phase === 'live'`;
    // 1. 刷新后的列表：防录屏的 CloudMeeting 标「防录屏」不标「推荐」；默认选择不变；先说一句，不自动换来源
    const s1 = await step('01-list');
    const tile = s1.tiles.find(t => t.id === winId);
    check('测试窗口出现在列表里', !!tile, s1.tiles);
    check('CloudMeeting 标「防录屏」而不是「推荐」', tile?.tag === '防录屏', tile);
    check('默认选择不变', s1.selected === winId, s1.selected);
    check('刷新后就给一句话、没有「释放并重试」和「改用整个屏幕」', s1.message === ENC && !s1.releaseBtn && !s1.useScreenBtn, s1);

    // 2. 选着 CloudMeeting 点开始：不去试打开，直接给那句话
    await c.eval(`document.querySelector('[data-m="message"]').textContent = ''`);
    const s2 = await step('02-start-protected', async () => { const t0 = Date.now(); await clickStart(); await until(waitAnswer, 40000); return { answerMs: Date.now() - t0 }; });
    check('开始时给那句话且没开录', s2.message === ENC && s2.phase !== 'live', { message: s2.message, phase: s2.phase });
    check('不亮「释放并重试」', !s2.releaseBtn, s2);
    check('3 秒内给结论（不走重试等待）', s2.answerMs < 3000, s2.answerMs);

    // 3. 改选整个屏幕再点开始：加密会议一律不录（12-17 定 B），同样给那句话
    const screenId = s1.tiles.find(t => /^screen:/.test(t.id))?.id;
    if (screenId) {
      await c.eval(`document.querySelector('[data-source-id="${screenId}"]').click(); document.querySelector('[data-m="message"]').textContent = '';`);
      const s3 = await step('03-start-screen-while-encrypted', async () => { const t0 = Date.now(); await clickStart(); await until(waitAnswer, 40000); return { answerMs: Date.now() - t0 }; });
      check('选屏幕也不录（画面和声音都不录）', s3.message === ENC && s3.phase !== 'live', { message: s3.message, phase: s3.phase, selected: s3.selected });
    }

    // 4. 关掉防录屏窗口并刷新（列表里不再有它），再新开一个加密会议窗口（不刷新，列表里没有它），选屏幕点开始：也要挡住
    await closeWindow(win);
    await c.eval(`document.querySelector('[data-act="sources"]').click()`); await until(`![...document.querySelectorAll('[data-source-id]')].some(b => b.dataset.sourceId === ${JSON.stringify(winId)})`, 20000); await _waitMs(1500);
    if (screenId) {
      win = await openProtectedWindow(); result.window2 = { hwnd: win.hwnd, affinity: win.affinity }; save();
      await c.eval(`document.querySelector('[data-source-id="${screenId}"]')?.click(); document.querySelector('[data-m="message"]').textContent = '';`);
      const listed = await c.eval(`[...document.querySelectorAll('[data-source-id]')].some(b => b.dataset.sourceId === ${JSON.stringify('window:' + win.hwnd + ':0')})`);
      const s4 = await step('04-new-encrypted-not-in-list', async () => { const t0 = Date.now(); await clickStart(); await until(waitAnswer, 40000); return { answerMs: Date.now() - t0, listed }; });
      check('列表里没有的新加密会议也挡住（选屏幕）', !s4.listed && s4.message === ENC && s4.phase !== 'live', { message: s4.message, phase: s4.phase, listed: s4.listed });

      // 5. 关掉加密窗口（等它的进程真退出）后选屏幕开始：恢复正常开录（证明只在加密会议时挡）
      await closeWindow(win);
      await c.eval(`document.querySelector('[data-source-id="${screenId}"]')?.click(); document.querySelector('[data-m="message"]').textContent = '';`);
      await c.eval(`(() => { if (window.__ipcLog) return; window.__ipcLog = []; const inner = ipcRenderer.invoke.bind(ipcRenderer); ipcRenderer.invoke = (ch, a) => { const rec = { ch, a: JSON.stringify(a).slice(0, 200) }; window.__ipcLog.push(rec); const p = inner(ch, a); p.then(v => { rec.v = JSON.stringify(v).slice(0, 300); }, e => { rec.err = String(e && e.message || e).slice(0, 200); }); return p; }; })()`);
      const s5 = await step('05-start-screen-after-close', async () => { await clickStart(); return { live: await until(`document.querySelector('.company-meeting')?.dataset.phase === 'live'`, 40000), ipc: await c.eval(`(window.__ipcLog || []).filter(r => /protection|meeting-start/.test(r.ch))`) }; });
      check('没有加密会议时照常开录', s5.live, s5);
      if (s5.live) { await _waitMs(2000); await c.eval(`document.querySelector('[data-act="stop"]').click()`); await until(`document.querySelector('.company-meeting').dataset.phase !== 'live'`, 30000); await step('06-stopped'); }
    }
  } catch (e) {
    result.error = String(e && e.stack || e); save();
    process.exitCode = 1;
  } finally {
    try { if (c) await c.close?.(); } catch { /* 已断开 */ }
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { win?.child.kill(); } catch { /* 已退出 */ }
    save();
    const failed = result.checks.filter(x => !x.ok);
    console.log(JSON.stringify({ expect, out, window: result.window, checks: result.checks.length, failed: failed.map(x => x.name), error: result.error ? String(result.error).split('\n')[0] : '' }));
    if (expect === 'fixed' && (failed.length || result.error)) process.exitCode = 1;
  }
})();
