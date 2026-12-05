'use strict';
// #198「AI 群聊刚开始输入问题时会跳动」：隔离 Hub + 假 CLI + 新建的空群聊；真实点击输入框、逐字输入、换行，
// 每一步记下输入框、输入区头部、整个输入区和消息区的位置大小，以及 LayoutShift 累计值。
// 结果 JSON 与 1440 宽截图写到 HUB_E2E_ARTIFACT_DIR。用法：node tests/e2e-group-input-jump-cdp.js [--label before|after]
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const label = (process.argv.find(a => a.startsWith('--label=')) || '--label=run').slice(8);
const RUN = `${Date.now()}-${process.pid}`;
const TEMP = path.join(os.tmpdir(), `hub-gc-jump-${RUN}`);
const DATA = path.join(TEMP, 'hub-data'), WORK = path.join(TEMP, 'workspace'), BIN = path.join(TEMP, 'fake-bin');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/rsi-r2-m2');
const MEETING = 'meeting-input-jump-e2e', MEMBER = 'member-input-jump-e2e';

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
  for (const d of [WORK, DATA, path.join(DATA, 'meetings')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'subscription' } } }), 'utf8');
  const now = Date.now(), sid = '88888888-8888-4888-8888-888888888888';
  const meeting = { schemaVersion: 2, id: MEETING, title: '新建群聊', scene: 'general', mode: 'free', groupChat: true, groupMode: 'deliberation',
    workspace: WORK, workspaceLabel: '跳动', createdAt: now, updatedAt: now, lastMessageTime: now, subSessions: [MEMBER], slotSpecs: [{ kind: 'claude' }],
    participants: [0], _cursors: { [MEMBER]: 0 }, _nextIdx: 0, _timeline: [] };
  fs.writeFileSync(path.join(DATA, 'meetings', `${MEETING}.json`), JSON.stringify(meeting), 'utf8');
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings: [meeting],
    sessions: [{ schemaVersion: 1, hubId: MEMBER, kind: 'claude', title: '群聊成员', cwd: WORK, meetingId: MEETING, ccSessionId: sid, lastMessageTime: now, updatedAt: now }] }), 'utf8');
}

// 记一帧：关键元素的位置大小 + 累计 LayoutShift。
const SNAP = `(() => {
  const r = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top * 10) / 10, height: Math.round(b.height * 10) / 10 }; };
  const panel = document.getElementById('mr-group-chat-panel') || document.getElementById('meeting-room-panel');
  const scrollers = panel ? [...panel.querySelectorAll('*')].filter(e => { const s = getComputedStyle(e); return /(auto|scroll)/.test(s.overflowY) && e.clientHeight > 150 && !e.closest('.mr-group-composer'); }) : [];
  const feed = scrollers.sort((a, b) => b.clientHeight - a.clientHeight)[0] || null;
  return { input: r(document.getElementById('mr-input-box')), head: r(document.querySelector('.mr-composer-head')),
    composer: r(document.querySelector('.mr-group-composer')), feed: r(feed), feedId: feed ? (feed.id || feed.className).slice(0, 60) : null,
    feedScrollTop: feed ? feed.scrollTop : null, shift: Math.round((window.__jumpShift || 0) * 1000) / 1000,
    headText: (document.querySelector('.mr-composer-head')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 160) , headScroll: (() => { const h = document.querySelector('.mr-composer-head'); return h ? { sw: h.scrollWidth, cw: h.clientWidth, oh: h.offsetHeight, ch: h.clientHeight } : null; })() };
})()`;

async function main() {
  fixtures();
  fs.mkdirSync(OUT, { recursive: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const result = { label, steps: [] };
  let hub = null, c = null;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await port(), label: 'gc-jump', windowMode: 'hidden',
      extraEnv: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' } });
    for (const end = Date.now() + 90000; !c;) {
      try { c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || '')); }
      catch (e) { if (Date.now() > end) throw e; await _waitMs(1000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('meeting in sidebar', () => c.eval(`!!document.querySelector('[data-meeting-id="${MEETING}"]')`), 60000);
    const click = async sel => {
      const p = await waitFor(sel, () => c.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(); if (!b.width) return null; const x = b.left + b.width / 2, y = b.top + Math.min(b.height / 2, 14); const h = document.elementFromPoint(x, y); return h === e || e.contains(h) ? { x, y } : null; })()`), 20000);
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    };
    let width = 1440;
    const shot = async name => { const img = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261206-rsi-r2-198-${label}-w${width}-${name}-m2.png`); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); };
    await click(`[data-meeting-id="${MEETING}"]`);
    await waitFor('group composer', () => c.eval(`activeMeetingId === ${JSON.stringify(MEETING)} && !!document.getElementById('mr-input-box')`), 30000);
    await _waitMs(2500);
    await c.eval(`(() => { window.__jumpShift = 0; new PerformanceObserver(l => { for (const e of l.getEntries()) window.__jumpShift += e.value; }).observe({ type: 'layout-shift', buffered: false }); return true; })()`);
    const keys = ['input', 'head', 'composer', 'feed'];
    result.widths = {};
    // 同事的窗口不一定是 1440：窄一些时输入区头部放不下，新出现的标签会把头部撑出横向滚动条。
    for (width of [1440, 1100, 960]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await c.eval(`(() => { const b = document.getElementById('mr-input-box'); b.textContent = ''; b.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await c.eval('document.activeElement && document.activeElement.blur && document.activeElement.blur(), true');
      await _waitMs(1200);
      const steps = [];
      const step = async name => { await _waitMs(450); steps.push({ step: name, ...(await c.eval(SNAP)) }); };
      await c.eval('window.__jumpShift = 0, true');
      await step('打开群聊');
      await click('#mr-input-box');
      await step('点输入框');
      await c.send('Input.insertText', { text: '你' });
      await step('输入第一个字');
      await shot('1-first-char');
      await c.send('Input.insertText', { text: '好，帮我看一下这个问题' });
      await step('继续输入一行');
      for (let i = 0; i < 3; i++) {
        await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 });
        await c.send('Input.insertText', { text: `第 ${i + 2} 行` });
      }
      await step('多行（Shift+Enter 换行 3 次）');
      await shot('2-multiline');
      const base = steps[1];
      result.widths[width] = { steps,
        firstCharDelta: Object.fromEntries(keys.map(k => [k, base[k] && steps[2][k] ? { top: +(steps[2][k].top - base[k].top).toFixed(1), height: +(steps[2][k].height - base[k].height).toFixed(1) } : null])),
        maxDelta: Object.fromEntries(keys.map(k => [k, Math.max(0, ...steps.slice(1).map(s => (s[k] && base[k] ? Math.abs(s[k].top - base[k].top) + Math.abs(s[k].height - base[k].height) : 0)))])),
        shift: steps.at(-1).shift, headScroll: steps.map(s => s.headScroll), headText: steps.map(s => s.headText) };
    }
    result.ok = true;
  } catch (e) {
    result.error = e.message;
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) { try { await gracefulQuit(hub); } catch { /* 收尾失败不影响结果 */ } }
    fs.writeFileSync(path.join(OUT, `20261206-rsi-r2-198-${label}-result-m2.json`), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ label, ok: !!result.ok, error: result.error,
      widths: Object.fromEntries(Object.entries(result.widths || {}).map(([w, r]) => [w, { firstCharDelta: r.firstCharDelta, maxDelta: r.maxDelta, shift: r.shift, headScroll: r.headScroll, headText: r.headText.slice(1, 3) }])) }));
    try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
