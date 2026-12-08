'use strict';
// #206 P3 提示音补响真实界面验收（2026-12-08）：隔离 Hub（隐藏窗口、隔离数据）里打开「等你确认时响提示音」，
// 用主进程同款 session-updated 广播让会话 A、B 先后（间隔 2 秒）进入等你确认，B 落在 8 秒节流窗口里：
// 改前 B 被吞（只响 1 声），改后窗口结束补响（共 2 声）。WebAudio 换成计数替身，不真出声。
// 周边路径：点侧栏切会话、打开设置「通知」页看开关，截图写到 HUB_E2E_ARTIFACT_DIR。
// 用法：node tests/e2e-20261208-approval-chime-catchup-cdp.js
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const RUN = `${Date.now()}-${process.pid}`;
const TEMP = path.join(os.tmpdir(), `hub-chime-catchup-${RUN}`);
const DATA = path.join(TEMP, 'hub-data'), WORK = path.join(TEMP, 'workspace'), BIN = path.join(TEMP, 'fake-bin');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/approval-chime-catchup');
const IDS = ['chime-a', 'chime-b', 'chime-c'];

function port() { return new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => (e ? rej(e) : res(p))); }); }); }
async function waitFor(what, fn, ms = 20000) {
  const end = Date.now() + ms; let last = null;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(150); }
  throw new Error(`Timed out waiting for ${what}${last ? ': ' + last.message : ''}`);
}

function fixtures() {
  fs.mkdirSync(BIN, { recursive: true });
  const cli = path.join(BIN, 'fake-cli.js');
  fs.writeFileSync(cli, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetInterval(() => {}, 60000);\n", 'utf8');
  for (const p of ['claude', 'codex']) fs.writeFileSync(path.join(BIN, `${p}.cmd`), `@echo off\r\n"${process.execPath}" "${cli}" ${p} %*\r\n`, 'utf8');
  for (const d of [WORK, DATA]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'subscription' } } }), 'utf8');
  const now = Date.now();
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, meetings: [],
    sessions: IDS.map((id, i) => ({ schemaVersion: 1, hubId: id, kind: 'claude', title: `提示音${i + 1}`, cwd: WORK, ccSessionId: `7777777${i}-7777-4777-8777-777777777777`, lastMessageTime: now - i, updatedAt: now })) }), 'utf8');
}

// 走 Claude Code 钩子同款事件：先「提问已提交」开一轮，再「要你批准工具」，会话进入等你确认。
const emitWaiting = id => `(() => {
  const { ipcRenderer } = require('electron');
  const at = Date.now();
  ipcRenderer.emit('hook-event', {}, { event: 'prompt', eventAt: at, sessionId: ${JSON.stringify(id)}, latestUserMessage: '跑一下测试', turnId: 't-' + at });
  ipcRenderer.emit('hook-event', {}, { event: 'permission-request', eventAt: at + 5, sessionId: ${JSON.stringify(id)}, toolName: 'Bash', toolInput: { command: 'npm test' } });
  return true;
})()`;

async function main() {
  fixtures();
  fs.mkdirSync(OUT, { recursive: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const report = { steps: [] };
  const step = (name, ok, detail) => { report.steps.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + JSON.stringify(detail) : ''}`); };
  let hub = null, c = null;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await port(), label: 'chime-catchup', windowMode: 'hidden',
      extraEnv: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' } });
    for (const end = Date.now() + 90000; !c;) {
      try { c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || '')); }
      catch (e) { if (Date.now() > end) throw e; await _waitMs(1000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('sessions in sidebar', () => c.eval(`document.querySelectorAll('[data-session-id]').length >= 1 && !!window.__hubE2E?.approvalChime`), 60000);
    const shot = async name => { const img = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261208-m89-chime-${name}.png`); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); return f; };
    // 打开开关 + WebAudio 计数替身（不出声）。
    await c.eval(`(() => {
      localStorage.setItem('hub.approvalChime', '1');
      window.__chimePlays = [];
      class FakeCtx { constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        createOscillator() { return { frequency: {}, connect() {}, start() { window.__chimePlays.push(Date.now()); }, stop() {} }; }
        createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; } }
      window.AudioContext = FakeCtx; window.webkitAudioContext = FakeCtx;
      return true;
    })()`);
    // 两声合成算一次提示：start 调两次。
    const chimes = async () => Math.floor((await c.eval('window.__chimePlays.length')) / 2);
    const known = await c.eval(`(window.__hubE2E.approvalChime.state().armed)`);
    step('启动后提示音已就绪（prime 过）', known);
    // 当前看着的会话不响：先切到会话 C，A、B 才算「没在看」。
    const sidebarIds = await c.eval(`[...document.querySelectorAll('[data-session-id]')].map(e => e.getAttribute('data-session-id'))`);
    step('侧栏列出隔离会话', IDS.every(id => sidebarIds.includes(id)), { sidebarIds: sidebarIds.slice(0, 6) });
    // 先依次点开 A、B（唤醒成活会话），最后停在 C 上。
    for (const id of IDS) { await c.eval(`document.querySelector('[data-session-id="${id}"]')?.click(), true`); await _waitMs(2500); }
    const status = await c.eval(`(${JSON.stringify(IDS)}).map(id => window.__hubSessionRuntime(id)?.state)`);
    step('三个会话已唤醒，当前停在 C', status.every(Boolean), { status, active: await c.eval('window.__hubActiveSessionId()') });
    const t0 = Date.now();
    await c.eval(emitWaiting('chime-a'));
    await waitFor('A chime', async () => (await chimes()) >= 1, 5000).catch(() => null);
    const afterA = await chimes();
    step('A 进入等你确认：立刻响 1 声', afterA === 1, { afterA, waiting: (await c.eval('window.__hubE2E.approvalChime.state()')).waitingIds });
    await _waitMs(2000);
    await c.eval(emitWaiting('chime-b'));
    await _waitMs(800);
    const afterB = await chimes();
    const pending = (await c.eval('window.__hubE2E.approvalChime.state()')).pendingIds;
    step('B 在 8 秒窗口内进入：当下不响、记入待补', afterB === 1 && (pending || []).includes('chime-b'), { afterB, pending });
    await waitFor('catch-up chime', async () => (await chimes()) >= 2, 12000).catch(() => null);
    const afterWindow = await chimes();
    const plays = await c.eval('window.__chimePlays');
    const gap = plays.length >= 3 ? plays[2] - plays[0] : null;
    step('窗口结束补响 1 声（共 2 声，间隔约 8 秒）', afterWindow === 2 && gap >= 7500 && gap <= 9500, { afterWindow, gapMs: gap, sinceStartMs: Date.now() - t0 });
    await _waitMs(9000);
    step('补响后不再多响', (await chimes()) === 2, { total: await chimes() });
    report.shots = [await shot('after-catchup')];
    // 周边路径：切到会话 A（正在等你确认的会话）、打开设置「通知」页看开关。
    await c.eval(`document.querySelector('[data-session-id="chime-a"]')?.click(), true`);
    await _waitMs(1200);
    step('切到会话 A 正常', await c.eval(`!!document.querySelector('[data-session-id="chime-a"]')`));
    report.shots.push(await shot('switch-a'));
    await c.eval('window.__hubOpenConfigModal(), true');
    await waitFor('config modal', () => c.eval(`!!document.querySelector('[data-cfg-tab-btn="notify"]')`), 15000);
    await c.eval(`document.querySelector('[data-cfg-tab-btn="notify"]').click(), true`);
    await _waitMs(800);
    const box = await c.eval(`(() => { const e = document.getElementById('cfg-approval-chime'); return e ? { checked: e.checked, visible: !!e.offsetParent } : null; })()`);
    step('设置「通知」页提示音开关可见且为已开', box && box.checked && box.visible, box);
    report.shots.push(await shot('settings-notify'));
  } catch (error) {
    step('脚本异常', false, error.message);
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch {}
    fs.writeFileSync(path.join(OUT, '20261208-m89-chime-report.json'), JSON.stringify(report, null, 2));
    try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
  }
  const failed = report.steps.filter(s => !s.ok).length;
  console.log(failed ? `FAILED ${failed}` : 'ALL PASS', path.join(OUT, '20261208-m89-chime-report.json'));
  process.exit(failed ? 1 : 0);
}
main();
