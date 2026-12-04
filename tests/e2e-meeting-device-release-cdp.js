'use strict';
// 「共享设备被占用」端到端（2026-12-05）：真实隐藏 Hub 渲染端 + 会议 IPC 夹具；共享画面用 canvas 合成的假设备，
// 假设备同一时刻只给一路（上一路没停就报 NotReadableError，和 Windows 上上次录制没退干净时一样）。不调真实模型、不碰真实屏幕。
// 用法：node tests/e2e-meeting-device-release-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const out = path.resolve(process.argv[2] || 'artifacts/meeting-device-release-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const src = fs.readFileSync(path.join(__dirname, 'e2e-company-meeting-flow-cdp.js'), 'utf8');
const a = src.indexOf('function installFixture() {'), b = src.indexOf('\n(async () => {', a);
assert.ok(a >= 0 && b > a, 'meeting-flow fixture extraction boundary');
const fixtureFunction = src.slice(a, b).trim();

function installBusyDevice(capturePath) {
  const f = window.m3Fixture; f.asr = { ready: true };
  const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
  const g = canvas.getContext('2d'); setInterval(() => { g.fillStyle = '#fff'; g.fillRect(0, 0, 640, 360); g.fillStyle = '#3478f6'; g.fillRect(40, 40, 200 + (Date.now() / 50 % 200), 60); }, 200);
  const dev = window.m7Dev = { live: [], calls: 0, outsideBusy: false, errors: [] };
  navigator.mediaDevices.getUserMedia = async () => {
    dev.calls++;
    dev.live = dev.live.filter(t => t.readyState === 'live');
    if (dev.outsideBusy || dev.live.length) { dev.errors.push(dev.outsideBusy ? 'outside' : 'hub-leftover'); throw Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }); }
    const stream = canvas.captureStream(5); dev.live.push(...stream.getTracks()); return stream;
  };
  // 模拟「上一次录制没退干净」：用同一个模块开一路采集，故意不结束、不保存引用（页面看不到它）。
  window.m7Leak = async () => {
    const { MeetingCapture } = require(capturePath);
    const leaked = new MeetingCapture({ document, window, save: async () => {}, status: () => {} });
    await leaked.open('fixture-screen', { system: false, mic: false });
    return dev.live.length;
  };
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const result = { evidence: 'real isolated hidden Hub renderer; meeting IPC fixture; canvas fake capture device (one holder at a time); no model calls', steps: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-device-release-')), dataDir = path.join(root, 'data'), cli = path.join(root, 'welink-disabled.js');
  fs.mkdirSync(dataDir); fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  fs.writeFileSync(cli, 'process.stdout.write("{}");');
  let hub, c;
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261205-m20-r2b-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); return file; };
  const until = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr)) return true; await _waitMs(150); } throw new Error('timeout waiting: ' + expr); };
  const state = () => c.eval(`(() => ({ phase: document.querySelector('.company-meeting')?.dataset.phase, message: document.querySelector('[data-m="message"]')?.textContent || '', releaseBtn: !document.querySelector('[data-act="release-retry"]').hidden, live: window.m7Dev.live.filter(t => t.readyState === 'live').length, calls: window.m7Dev.calls, errors: window.m7Dev.errors.slice() }))()`);
  const step = async (name, fn) => { const t0 = Date.now(); const r = await fn(); const s = await state(); result.steps.push({ name, ms: Date.now() - t0, ...s, ...(r || {}), shot: await shot(name) }); fs.writeFileSync(path.join(out, '20261205-m20-r2b-device-release.json'), JSON.stringify(result, null, 2)); return s; };
  const startRec = async () => { await c.eval(`document.querySelector('[data-act="start"]').click()`); };
  const stopRec = async () => { await c.eval(`document.querySelector('[data-act="stop"]').click()`); await until(`document.querySelector('.company-meeting').dataset.phase !== 'live'`); };
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting device release', extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: cli } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`!!document.querySelector('#btn-company-meeting')`, 30000);
    const capturePath = path.join(__dirname, '..', 'renderer', 'meeting-capture.js');
    await c.eval(`(${fixtureFunction})(); (${installBusyDevice})(${JSON.stringify(capturePath)}); document.querySelector('#btn-company-meeting').click();`);
    await until(`!!document.querySelector('[data-act="sources"]')`);
    await c.eval(`document.querySelector('[data-act="sources"]').click()`); await until(`!!document.querySelector('[data-m="source"]').value`);
    await c.eval(`document.querySelector('[data-m="system"]').checked = false; document.querySelector('[data-m="mic"]').checked = false;`);

    // 1. 正常开始、结束一遍
    let s = await step('01-normal-start', async () => { await startRec(); await until(`document.querySelector('.company-meeting').dataset.phase === 'live'`); });
    assert.equal(s.live, 1, 'normal start holds exactly one device');
    s = await step('02-normal-stop', stopRec); assert.equal(s.live, 0, 'stop releases the device');

    // 2. 上次录制残留：设备被 Hub 自己占着 → 新录制自动释放并重试，用户无感
    const leakedLive = await c.eval(`window.m7Leak()`); assert.equal(leakedLive, 1);
    s = await step('03-leftover-auto-recover', async () => { const t0 = Date.now(); await startRec(); await until(`document.querySelector('.company-meeting').dataset.phase === 'live'`); return { recoverMs: Date.now() - t0, leakedLive }; });
    assert.equal(s.live, 1, 'leftover stopped, new recording holds the device'); assert.ok(s.errors.includes('hub-leftover')); assert.equal(s.releaseBtn, false);
    await step('04-stop-after-recover', stopRec);

    // 3. 被别的程序占着：人话提示 + 「释放并重试」；对方放手后一键恢复
    // 复审：先点「新会议」再测（按钮常驻、旧开始方式误用都在这条路径上）；查占用程序这一步替身成 1.5 秒后报「ToDesk」，
    // 查的期间「释放并重试」不能先亮出来，提示条要说在做什么。
    await c.eval(`document.querySelector('[data-act="new"]').click()`); await _waitMs(800);
    await c.eval(`(() => { const inner = ipcRenderer.invoke.bind(ipcRenderer); window.m20Holders = 0;
      ipcRenderer.invoke = (ch, a) => ch === 'company-assistant:meeting-device-holders' ? (window.m20Holders++, new Promise(r => setTimeout(() => r({ ok: true, holders: ['ToDesk（远程控制）'] }), 1500))) : inner(ch, a); })()`);
    await c.eval(`window.m7Dev.outsideBusy = true`);
    let duringHolders = null;
    s = await step('05-outside-busy-message', async () => {
      await startRec(); await until(`window.m20Holders > 0`);
      duringHolders = await state(); await shot('05a-checking-holders');
      await until(`!document.querySelector('[data-act="release-retry"]').hidden`);
      return { duringHolders };
    });
    assert.equal(duringHolders.releaseBtn, false, 'button stays hidden while holders are being checked'); assert.match(duringHolders.message, /正在查看是哪类程序占着/);
    assert.match(s.message, /读不到/); assert.match(s.message, /ToDesk/); assert.equal(s.releaseBtn, true); assert.notEqual(s.phase, 'live');
    await c.eval(`window.m7Dev.outsideBusy = false`);
    s = await step('06-release-retry-click', async () => { await c.eval(`document.querySelector('[data-act="release-retry"]').click()`); await until(`document.querySelector('.company-meeting').dataset.phase === 'live'`); });
    assert.equal(s.live, 1); assert.equal(s.releaseBtn, false);
    await step('07-stop', stopRec);
    // 复审：切到别的会议 / 新会议时，上一场的「释放并重试」藏起来
    await c.eval(`window.m7Dev.outsideBusy = true`); await startRec(); await until(`!document.querySelector('[data-act="release-retry"]').hidden`);
    s = await step('07b-new-meeting-hides-release', async () => { await c.eval(`document.querySelector('[data-act="new"]').click()`); await _waitMs(800); });
    assert.equal(s.releaseBtn, false, 'new meeting hides the stale release button'); await c.eval(`window.m7Dev.outsideBusy = false`);

    // 4. 关掉会议页（切到别的页）再回来，照常再录一遍
    s = await step('08-close-reopen-record', async () => {
      await c.eval(`document.querySelector('#btn-company-meeting').click()`); // 已在会议页：切走再回
      await c.eval(`window.__companyMeetingHide?.(); document.querySelector('#btn-company-meeting').click();`);
      await _waitMs(500); await startRec(); await until(`document.querySelector('.company-meeting').dataset.phase === 'live'`);
    });
    assert.equal(s.live, 1);
    s = await step('09-final-stop', stopRec); assert.equal(s.live, 0);
    result.passed = true;
  } catch (e) { result.passed = false; result.error = e.stack || String(e); try { result.failState = await state(); await shot('fail'); } catch (_) {} }
  finally {
    fs.writeFileSync(path.join(out, '20261205-m20-r2b-device-release.json'), JSON.stringify(result, null, 2));
    await c?.close().catch(() => {}); if (hub) await gracefulQuit(hub).catch(() => {}); fs.rmSync(root, { recursive: true, force: true });
    console.log(JSON.stringify({ passed: result.passed, steps: result.steps.map(s => ({ name: s.name, ms: s.ms, live: s.live, phase: s.phase, calls: s.calls, msg: s.message.slice(0, 80), recoverMs: s.recoverMs })), error: result.error?.split('\n').slice(0, 4).join(' | ') }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
