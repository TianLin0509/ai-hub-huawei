'use strict';
// #210「在已有会话增加群聊时，不同职责无法下滑选择」：隔离 Hub + 假 CLI + 3 人群聊；展开「临时职责帽」，
// 在成员栏上滚动鼠标滚轮，看最后一顶职责帽能否滚进视野并被选中。截图写到 HUB_E2E_ARTIFACT_DIR。
// 用法：node tests/e2e-20261208-duty-hats-scroll-cdp.js [--label=before|after] [--height=900]
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) || `--${k}=${d}`).split('=')[1];
const label = arg('label', 'run'), HEIGHT = Number(arg('height', 900));
const RUN = `${Date.now()}-${process.pid}`;
const TEMP = path.join(os.tmpdir(), `hub-duty-hats-${RUN}`);
const DATA = path.join(TEMP, 'hub-data'), WORK = path.join(TEMP, 'workspace'), BIN = path.join(TEMP, 'fake-bin');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/duty-hats-scroll');
const MEETING = 'meeting-duty-hats-e2e';
const MEMBERS = ['member-duty-1', 'member-duty-2', 'member-duty-3'];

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
  const now = Date.now();
  const meeting = { schemaVersion: 2, id: MEETING, title: '职责帽群聊', scene: 'general', mode: 'free', groupChat: true, groupMode: 'deliberation',
    workspace: WORK, workspaceLabel: '职责', createdAt: now, updatedAt: now, lastMessageTime: now, subSessions: MEMBERS, slotSpecs: MEMBERS.map(() => ({ kind: 'claude' })),
    participants: [0, 1, 2], _cursors: Object.fromEntries(MEMBERS.map(m => [m, 0])), _nextIdx: 0, _timeline: [] };
  fs.writeFileSync(path.join(DATA, 'meetings', `${MEETING}.json`), JSON.stringify(meeting), 'utf8');
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings: [meeting],
    sessions: MEMBERS.map((m, i) => ({ schemaVersion: 1, hubId: m, kind: 'claude', title: `成员${i + 1}`, cwd: WORK, meetingId: MEETING, ccSessionId: `8888888${i}-8888-4888-8888-888888888888`, lastMessageTime: now, updatedAt: now })) }), 'utf8');
}

const PROBE = `(() => {
  const sec = document.querySelector('.mr-duty-hats'); if (!sec) return { missing: true };
  const rows = [...sec.querySelectorAll('.mr-duty-hat-row')]; const last = rows[rows.length - 1];
  const vis = el => { if (!el) return null; const b = el.getBoundingClientRect(); let clipBottom = innerHeight, clipTop = 0, clipper = null;
    for (let p = el.parentElement; p; p = p.parentElement) { const s = getComputedStyle(p); if (/(hidden|auto|scroll|clip)/.test(s.overflowY)) { const pb = p.getBoundingClientRect(); if (pb.bottom < clipBottom) { clipBottom = pb.bottom; clipper = p; } clipTop = Math.max(clipTop, pb.top); } }
    const x = b.left + b.width / 2, y = b.top + b.height / 2; const hit = document.elementFromPoint(x, y);
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), clipBottom: Math.round(clipBottom), fullyVisible: b.top >= clipTop - 1 && b.bottom <= clipBottom + 1, hittable: !!hit && el.contains(hit), clipper: clipper ? (clipper.id || String(clipper.className)).slice(0, 60) : null }; };
  const chain = []; for (let p = sec.parentElement; p && chain.length < 8; p = p.parentElement) { const s = getComputedStyle(p); chain.push({ id: (p.id || String(p.className)).slice(0, 50), oy: s.overflowY, sh: p.scrollHeight, ch: p.clientHeight, st: Math.round(p.scrollTop) }); }
  return { rows: rows.length, last: vis(last), lastSelect: vis(last && last.querySelector('select')), chain };
})()`;

async function main() {
  fixtures();
  fs.mkdirSync(OUT, { recursive: true });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const result = { label, height: HEIGHT };
  let hub = null, c = null;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await port(), label: 'duty-hats', windowMode: 'hidden',
      extraEnv: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription', HUB_SESSION_SEARCH_PREWARM: '0' } });
    for (const end = Date.now() + 90000; !c;) {
      try { c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || '')); }
      catch (e) { if (Date.now() > end) throw e; await _waitMs(1000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await waitFor('meeting in sidebar', () => c.eval(`!!document.querySelector('[data-meeting-id="${MEETING}"]')`), 60000);
    const clickPoint = async p => {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    };
    const pointOf = sel => waitFor(sel, () => c.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(); if (!b.width) return null; const x = b.left + b.width / 2, y = b.top + Math.min(b.height / 2, 14); const h = document.elementFromPoint(x, y); return h === e || e.contains(h) ? { x, y } : null; })()`), 20000);
    const shot = async name => { const img = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261208-m83-duty-hats-${label}-h${HEIGHT}-${name}.png`); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); return f; };
    await clickPoint(await pointOf(`[data-meeting-id="${MEETING}"]`));
    await waitFor('duty hats head', () => c.eval(`!!document.querySelector('.mr-duty-hats-head')`), 30000);
    await _waitMs(1500);
    // 用户路径：点顶栏「群成员 3」打开成员栏
    await clickPoint(await pointOf('#mr-btn-group-members'));
    await waitFor('member side open', () => c.eval(`!document.querySelector('.mr-gc-shell')?.classList.contains('side-collapsed')`), 10000);
    await _waitMs(500);
    // 用户路径：点「临时职责帽」展开
    await clickPoint(await pointOf('.mr-duty-hats-head'));
    await waitFor('duty hats expanded', () => c.eval(`document.querySelectorAll('.mr-duty-hat-row').length > 0`), 10000);
    await _waitMs(500);
    result.expanded = await c.eval(PROBE);
    await shot('1-expanded');
    // 在职责帽区域上滚动滚轮往下翻
    const at = await c.eval(`(() => { const b = document.querySelector('.mr-duty-hat-list').getBoundingClientRect(); return { x: b.left + b.width / 2, y: Math.min(b.top + 40, innerHeight - 40) }; })()`);
    for (let i = 0; i < 8; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: 240 }); await _waitMs(80); }
    await _waitMs(500);
    result.afterWheel = await c.eval(PROBE);
    await shot('2-after-wheel');
    // 选中最后一顶职责帽（原生下拉弹层截图拍不到，用 select 的值变化判断）
    if (result.afterWheel.lastSelect?.hittable) {
      const p = await c.eval(`(() => { const s = [...document.querySelectorAll('.mr-duty-hat-select')].pop(); const b = s.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      await clickPoint(p);
      await _waitMs(300);
      for (const [key, code, vk] of [['ArrowDown', 'ArrowDown', 40], ['Enter', 'Enter', 13]]) {
        await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
      }
      await _waitMs(600);
      result.lastAssigned = await c.eval(`(() => { const s = [...document.querySelectorAll('.mr-duty-hat-select')].pop(); return s ? s.value : null; })()`);
      result.afterAssign = await c.eval(PROBE);
      await shot('3-last-assigned');
    }
    // 选完重绘后仍停在原位置（不弹回成员栏顶部）
    result.ok = !!(result.afterWheel.last?.fullyVisible && result.afterWheel.lastSelect?.hittable && result.lastAssigned && result.afterAssign?.last?.fullyVisible);
    console.log(JSON.stringify(result, null, 1));
    if (!result.ok) process.exitCode = 1;
  } finally {
    try { c?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
