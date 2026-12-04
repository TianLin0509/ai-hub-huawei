'use strict';
// 会议录制中退出 Hub（Issue #148）端到端：真实隐藏 Hub + 会议 IPC 夹具 + canvas 假共享画面；退出走托盘「退出」同一条路（app.quit）。
// 场景 A：录制中退出 → 问一句 → 取消：Hub 不退出，录制照常；再退出 → 「停止并保存后退出」→ Hub 进程真的退出。
// 退出走真关窗口：隔离入口 tests/fixtures/meeting-quit-entry.js 调 app.quit()（同托盘「退出」），会议页 beforeunload 真拦下 → 主进程发 hub:quit-blocked。
// 场景 B：保存卡住（会议写盘 IPC 不返回）、上限调到 3 秒 → 出现「保存比平时慢很多」+「仍然退出」→ 点了 Hub 退出。
// 用法：node tests/e2e-meeting-quit-guard-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const out = path.resolve(process.argv[2] || 'artifacts/meeting-quit-guard-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const src = fs.readFileSync(path.join(__dirname, 'e2e-company-meeting-flow-cdp.js'), 'utf8');
const a = src.indexOf('function installFixture() {'), b = src.indexOf('\n(async () => {', a);
assert.ok(a >= 0 && b > a, 'meeting-flow fixture extraction boundary');
const fixtureFunction = src.slice(a, b).trim();
function installHang() {
  window.m3Fixture.asr = { ready: true };
  const inner = ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke = (channel, args) => (window.m8HangSave && channel === 'company-assistant:meeting-capture') ? new Promise(() => {}) : inner(channel, args);
}

async function scenario(name, result, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-quit-')), dataDir = path.join(root, 'data'), cli = path.join(root, 'welink-disabled.js');
  fs.mkdirSync(dataDir); fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  fs.writeFileSync(cli, 'process.stdout.write("{}");');
  let hub, c;
  const ctx = {
    steps: [],
    shot: async label => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261205-m20-r4-quit-${name}-${label}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); return file; },
    until: async (expr, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr)) return true; await _waitMs(150); } throw new Error('timeout waiting: ' + expr); },
    eval: expr => c.eval(expr),
    dialog: () => c.eval(`(() => { const d = [...document.querySelectorAll('dialog.hub-dialog')].find(x => x.open); return d ? { title: d.querySelector('h2')?.textContent || '', body: d.querySelector('.hub-dialog-body')?.textContent || '', buttons: [...d.querySelectorAll('footer button')].map(b => b.textContent) } : null; })()`),
    click: label => c.eval(`(() => { const d = [...document.querySelectorAll('dialog.hub-dialog')].find(x => x.open); const b = [...d.querySelectorAll('footer button')].find(x => x.textContent === ${JSON.stringify(label)}); b.click(); return true; })()`),
    requestQuit: () => c.eval(`require('electron').ipcRenderer.send('test:meeting-quit:quit'); true`).catch(() => true),
    directQuitAfterMeeting: () => c.eval(`require('electron').ipcRenderer.invoke('hub:quit-after-meeting')`),
    exited: async (ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (hub.child.exitCode != null || hub.child.signalCode != null) return true; await _waitMs(200); } return false; },
    record: async (label, extra = {}) => { ctx.steps.push({ label, at: new Date().toISOString(), dialog: await ctx.dialog().catch(() => null), phase: await c.eval(`document.querySelector('.company-meeting')?.dataset.phase`).catch(() => null), ...extra, shot: await ctx.shot(label).catch(() => null) }); },
  };
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), entryPath: path.join(__dirname, 'fixtures', 'meeting-quit-entry.js'), windowMode: 'hidden', label: 'meeting quit ' + name, extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: cli } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await ctx.until(`!!document.querySelector('#btn-company-meeting')`, 30000);
    await c.eval(`(${fixtureFunction})(); (${installHang})(); document.querySelector('#btn-company-meeting').click();`);
    await ctx.until(`!!document.querySelector('[data-act="sources"]')`);
    await c.eval(`document.querySelector('[data-act="sources"]').click()`); await ctx.until(`!!document.querySelector('[data-m="source"]').value`);
    await c.eval(`document.querySelector('[data-m="system"]').checked = false; document.querySelector('[data-m="mic"]').checked = false; document.querySelector('[data-act="start"]').click();`);
    await ctx.until(`document.querySelector('.company-meeting').dataset.phase === 'live'`);
    await body(ctx);
    result[name] = { passed: true, steps: ctx.steps };
  } catch (e) { result[name] = { passed: false, error: e.stack || String(e), steps: ctx.steps }; try { await ctx.record('fail'); } catch (_) {} }
  finally {
    await c?.close().catch(() => {});
    if (hub && hub.child.exitCode == null && hub.child.signalCode == null) await gracefulQuit(hub).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const result = { evidence: 'real isolated hidden Hub; quit via the same app.quit path as tray Quit; meeting IPC fixture; canvas fake share source; no model calls' };
  await scenario('A', result, async ctx => {
    // 没被会议拦下就直接请求「存完后退出」：主进程拒绝（防绕过「会话正在回答」确认），Hub 不退
    const direct = await ctx.directQuitAfterMeeting(); assert.equal(direct.ok, false, JSON.stringify(direct));
    assert.equal(await ctx.exited(1500), false, 'direct quit-after-meeting is refused'); ctx.steps.push({ label: '00-direct-refused', error: direct.error });
    await ctx.requestQuit();
    await ctx.until(`[...document.querySelectorAll('dialog.hub-dialog')].some(d => d.open)`);
    await ctx.record('01-confirm');
    const d = await ctx.dialog(); assert.match(d.title, /会议正在录制/); assert.deepEqual(d.buttons, ['取消', '停止并保存后退出']);
    await ctx.click('取消'); await _waitMs(1500);
    assert.equal(await ctx.exited(500), false, 'cancel keeps Hub running');
    assert.equal(await ctx.eval(`document.querySelector('.company-meeting').dataset.phase`), 'live', 'recording continues after cancel');
    await ctx.record('02-after-cancel');
    await ctx.requestQuit();
    await ctx.until(`[...document.querySelectorAll('dialog.hub-dialog')].some(d => d.open && /会议正在录制/.test(d.textContent))`);
    const t0 = Date.now(); await ctx.click('停止并保存后退出');
    await _waitMs(300); await ctx.record('03-saving');
    assert.equal(await ctx.exited(30000), true, 'Hub exits after stop+save'); ctx.steps.push({ label: '04-exited', ms: Date.now() - t0 });
  });
  await scenario('B', result, async ctx => {
    await ctx.eval(`window.__hubMeetingQuitLimitMs = 3000; window.m8HangSave = true;`);
    await ctx.requestQuit();
    await ctx.until(`[...document.querySelectorAll('dialog.hub-dialog')].some(d => d.open && /会议正在录制/.test(d.textContent))`);
    await ctx.click('停止并保存后退出');
    await _waitMs(1000); await ctx.record('01-saving-progress');
    await ctx.until(`[...document.querySelectorAll('dialog.meeting-quit-dialog')].some(d => /仍然退出/.test(d.textContent))`, 20000);
    await ctx.record('02-slow-or-failed');
    const d = await ctx.dialog(); assert.ok(d.buttons.includes('仍然退出（未保存部分会丢）'), JSON.stringify(d));
    const t0 = Date.now(); await ctx.click('仍然退出（未保存部分会丢）');
    assert.equal(await ctx.exited(30000), true, 'Hub exits after force quit'); ctx.steps.push({ label: '03-exited', ms: Date.now() - t0 });
  });
  // 场景 C（r3）：会议存完后，别处还有未保存内容又挡住了退出 → 弹窗落到「退出没能完成」+「关闭 / 再试一次退出」，Hub 照常运行；处理好后点「再试一次退出」就退出。
  await scenario('C', result, async ctx => {
    await ctx.eval(`window.addEventListener('beforeunload', e => { if (window.m8BlockUnload) { e.preventDefault(); e.returnValue = false; } }); window.m8BlockUnload = true;`);
    await ctx.requestQuit();
    await ctx.until(`[...document.querySelectorAll('dialog.hub-dialog')].some(d => d.open && /会议正在录制/.test(d.textContent))`);
    await ctx.click('停止并保存后退出');
    await ctx.until(`[...document.querySelectorAll('dialog.meeting-quit-dialog')].some(d => /退出没能完成/.test(d.textContent))`, 40000);
    await ctx.record('01-quit-failed');
    const d = await ctx.dialog(); assert.deepEqual(d.buttons, ['关闭', '再试一次退出']); assert.match(d.body, /会议内容已经存好/);
    assert.equal(await ctx.exited(500), false, 'Hub keeps running');
    // 别处的未保存内容处理好后，点「再试一次退出」：Hub 退出
    await ctx.eval(`window.m8BlockUnload = false;`); await ctx.click('再试一次退出');
    assert.equal(await ctx.exited(30000), true, 'retry quit works once the other page is saved'); ctx.steps.push({ label: '02-exited-on-retry' });
  });
  result.passed = !!(result.A?.passed && result.B?.passed && result.C?.passed);
  fs.writeFileSync(path.join(out, '20261205-m20-r4-quit-guard.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ passed: result.passed, A: result.A?.passed || result.A?.error?.split('\n')[0], B: result.B?.passed || result.B?.error?.split('\n')[0],
    steps: [...(result.A?.steps || []), ...(result.B?.steps || []), ...(result.C?.steps || [])].map(s => ({ label: s.label, title: s.dialog?.title, body: s.dialog?.body?.slice(0, 70), buttons: s.dialog?.buttons, ms: s.ms })) }, null, 1));
  process.exitCode = result.passed ? 0 : 1;
})();
