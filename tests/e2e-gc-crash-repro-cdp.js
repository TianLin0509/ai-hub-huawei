'use strict';

// 群聊长历史崩溃复现探针（负责人 #1340：Issue #713 加载长历史前台重启、#82 突然黑屏回主页、#759 卡死）。
// 隔离 Hub + 200 轮长 markdown 群（数据、页面桩复用 tests/e2e-gc-longhist-cdp.js）。一次运行依次：
//   打开长群 → 来回切群 3 次 → 往上翻到最早一轮（有「加载更早」就一直点）→ 成员流式 20 秒 → 流式中切群再切回。
// 全程每秒从外面采样：渲染进程内存（process.memoryUsage().rss 与 Electron getProcessMemoryInfo 私有内存）、JS 堆、DOM 节点数、
// 最长 longtask；监听 Inspector.targetCrashed，并用页面标记判断渲染进程是否整页重载（重载后标记消失）。
// 用法：node tests/e2e-gc-crash-repro-cdp.js [--label main305-r1] [--turns 200]
// 结果：output/playwright/gc-crash/20261210-崩溃复现-<label>.json

const fs = require('node:fs');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const { reservePort, waitFor } = require('./e2e-gc-stream-stability-cdp.js');
const L = require('./e2e-gc-longhist-cdp.js');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const LABEL = String(arg('label', 'run')).replace(/[^\w-]/g, '');
const OUT_DIR = path.join(path.resolve(__dirname, '..'), 'output', 'playwright', 'gc-crash');

const SAMPLE = `(async () => {
  let priv = null;
  try { const info = await process.getProcessMemoryInfo(); priv = info.private || null; } catch {}
  const lt = window.__lt || [];
  return { mark: !!window.__crashMark, rssMB: Math.round(process.memoryUsage().rss / 1048576), privMB: priv ? Math.round(priv / 1024) : null,
    heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null, nodes: document.getElementsByTagName('*').length,
    cards: document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg').length, ltMax: Math.round(Math.max(0, ...lt.map(e => e.dur))),
    active: window.MeetingRoom && MeetingRoom.getActiveMeetingId ? MeetingRoom.getActiveMeetingId() : null };
})()`;

// 往上翻：每 120ms 往上滚 1500px；看见「加载更早」就点；到顶且没有更早的就停。
const SCROLL_UP = `(async () => {
  const t0 = performance.now(); let clicks = 0;
  const box = () => document.querySelector('#mr-group-chat-panel .mr-gc-messages');
  while (performance.now() - t0 < 120000) {
    const b = box(); if (!b) break;
    const more = document.querySelector('#mr-group-chat-panel [data-gc-history-more]');
    if (more && !more.disabled && more.getClientRects().length) { more.click(); clicks++; await new Promise(r => setTimeout(r, 400)); continue; }
    if (b.scrollTop <= 0) { if (!more) break; await new Promise(r => setTimeout(r, 300)); continue; }
    b.scrollTop = Math.max(0, b.scrollTop - 1500);
    await new Promise(r => setTimeout(r, 120));
  }
  return { ms: Math.round(performance.now() - t0), clicks, cards: document.querySelectorAll('#mr-group-chat-panel .mr-gc-msg').length };
})()`;

async function main() {
  L.writeFixtures();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const R = { label: LABEL, turns: L.TURNS, steps: [], crashes: [], reloads: 0, samples: [], peak: { rssMB: 0, privMB: 0, heapMB: 0, nodes: 0, ltMax: 0 } };
  let hub = null, client = null, sampler = null, stepName = 'boot';
  const T = { timeoutMs: 150000 };
  const attach = async () => {
    client = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''), { waitMainMs: 30000 });
    client.ws.on('message', data => {
      try { const m = JSON.parse(data.toString()); if (m.method === 'Inspector.targetCrashed') R.crashes.push({ step: stepName, at: new Date().toISOString() }); } catch {}
    });
    await client.send('Inspector.enable').catch(() => {});
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('meetings in sidebar', () => client.eval(`!!document.querySelector('[data-meeting-id="${L.A}"]')`), 60000);
    await client.eval(L.INSTALL);
    await client.eval('window.__crashMark = true');
  };
  const sample = async () => {
    try {
      const s = await client.eval(SAMPLE, { timeoutMs: 8000 });
      if (!s.mark) { R.reloads++; R.steps.push({ name: 'reload-detected', during: stepName }); await client.eval(L.INSTALL).catch(() => {}); await client.eval('window.__crashMark = true').catch(() => {}); }
      s.step = stepName; R.samples.push(s);
      for (const k of Object.keys(R.peak)) if (s[k] != null && s[k] > R.peak[k]) R.peak[k] = s[k];
    } catch (error) { R.samples.push({ step: stepName, error: String(error.message || error).slice(0, 120) }); }
  };
  const run = async (name, fn) => {
    stepName = name; const t0 = Date.now();
    try { R.steps.push({ name, ok: true, ms: 0, out: await fn() }); }
    catch (error) {
      R.steps.push({ name, ok: false, error: String(error.message || error).slice(0, 200) });
      // 渲染进程崩了：CDP 会断开，重连到重载后的页面继续
      try { client.close(); } catch {}
      await _waitMs(3000);
      try { await attach(); } catch (e) { R.steps.push({ name: 'reattach-failed', error: String(e.message || e).slice(0, 200) }); throw e; }
    }
    R.steps[R.steps.length - 1].ms = Date.now() - t0;
  };
  try {
    hub = await launchIsolatedHub({ dataDir: L.DATA_DIR, port: await reservePort(), label: 'gc-crash', windowMode: 'background',
      extraEnv: { [pathKey]: `${L.FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' } });
    await _waitMs(1000);
    await attach();
    R.hubVersion = await client.eval(`require('../package.json').version`).catch(() => null);
    sampler = setInterval(() => { sample(); }, 1000);
    await run('open-long', () => client.eval(L.OPEN(L.A), T));
    for (let i = 1; i <= 3; i++) {
      await run(`switch-${i}-to-small`, () => client.eval(L.OPEN(L.B), T));
      await run(`switch-${i}-back-long`, () => client.eval(L.OPEN(L.A), T));
    }
    await run('scroll-up-all', () => client.eval(SCROLL_UP, T));
    let turn = L.TURNS + 1;
    await run('stream-20s', async () => { await L.startTurn(client, L.A, turn); return client.eval(L.STREAM(L.A, turn, 20, '#mr-group-chat-panel'), T); });
    await run('switch-during-stream', async () => {
      turn++; await L.startTurn(client, L.A, turn);
      const p = client.eval(`window.__stream(${JSON.stringify(L.A)}, ${turn}, ${JSON.stringify(L.SIDS_A)}, 8)`, T);
      await _waitMs(2000); await client.eval(L.OPEN(L.B), T); await _waitMs(1500); await client.eval(L.OPEN(L.A), T);
      await p; return { ok: true };
    });
    await _waitMs(2000);
    await sample();
    R.ok = true;
  } catch (error) {
    R.ok = false; R.error = String(error && error.stack || error).slice(0, 600);
  } finally {
    if (sampler) clearInterval(sampler);
    // 主进程窗口事件日志：render-process-gone / 卡死救援 / 卡死调用栈（core/renderer-crash-recovery.js）
    try {
      const log = fs.readFileSync(path.join(L.DATA_DIR, 'logs', 'window-events.log'), 'utf8').split(String.fromCharCode(10));
      R.windowEvents = log.filter(l => /render-process-gone|renderer-stall|renderer-memory-at-gone|renderer-hang|unresponsive|recover/i.test(l)).slice(-30).map(l => l.slice(0, 400));
    } catch (e) { R.windowEvents = ['(no log) ' + e.message]; }
    R.summary = { windowEventLines: (R.windowEvents || []).length, crashes: R.crashes.length, reloads: R.reloads, peak: R.peak, failedSteps: R.steps.filter(s => s.ok === false).map(s => s.name) };
    fs.writeFileSync(path.join(OUT_DIR, `20261210-崩溃复现-${LABEL}.json`), JSON.stringify(R, null, 1), 'utf8');
    console.log(JSON.stringify({ ok: R.ok, error: R.error, hubVersion: R.hubVersion, ...R.summary, steps: R.steps.map(s => `${s.name}:${s.ok === false ? 'FAIL ' + s.error : (s.ms || 0) + 'ms'}`) }, null, 1));
    if (client) { try { client.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(L.TEMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

main();
