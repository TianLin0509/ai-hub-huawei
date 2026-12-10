'use strict';

// 群聊冷启动不拖累别的成员（m22，2026-12-10）：真机前后对照。
// 隔离 Hub，建群两位成员：Claude（真订阅，haiku）+ 一位终端永远起不来的成员（PATH 里的假 codex：不输出、一直挂着，
// 群聊发送前的 waitCliReady 等满 60 秒）。像用户一样在群里发一句，记录从点发送到 Claude 卡片出现第一段回答文字的秒数，
// 以及慢成员卡片有没有显示「正在等 … 的终端就绪」。
// 旧逻辑：所有成员都发完才开始收回答 → Claude 的回答要等慢成员 60 秒超时后才出现；修复后按 Claude 正常延迟出现。
// 用法：node tests/e2e-gc-coldstart-no-block-cdp.js [--label after] [--out D:/Temp/m22-real] [--timeout-s 180]
// 会花真实 Claude token（haiku，一句「回复：好」）。只动自己起的隔离 Hub，不碰生产 Hub 和它的数据目录。

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const LABEL = String(arg('label', 'run')).replace(/[^\w-]/g, '');
const OUT_DIR = arg('out', path.join(os.tmpdir(), 'm22-real'));
const TIMEOUT_MS = (Number(arg('timeout-s', 180)) || 180) * 1000;
const SLOW_KIND = arg('slow-kind', 'codex');
const RUN_ID = `${Date.now()}-${process.pid}`;
const TEMP_ROOT = path.join(os.tmpdir(), `hub-gc-coldstart-${RUN_ID}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const FAKE_BIN_DIR = path.join(TEMP_ROOT, 'fake-bin');
const CODEX_HOME = path.join(TEMP_ROOT, 'codex-home');
const QUESTION = '回复：好';
const j = JSON.stringify;

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.unref(); server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}
async function waitFor(label, fn, timeoutMs = 20000, gap = 200) {
  const deadline = Date.now() + timeoutMs; let last = null;
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(gap); }
  throw new Error(`Timed out waiting for ${label}${last ? ': ' + last.message : ''}`);
}

function writeFixtures() {
  fs.mkdirSync(FAKE_BIN_DIR, { recursive: true });
  // 假 CLI：不输出任何东西、一直挂着 → 永远认不出就绪。
  const hang = path.join(FAKE_BIN_DIR, 'hang-cli.js');
  fs.writeFileSync(hang, "'use strict';\nsetInterval(() => {}, 60000);\n", 'utf8');
  fs.writeFileSync(path.join(FAKE_BIN_DIR, `${SLOW_KIND}.cmd`), `@echo off\r\n"${process.execPath}" "${hang}" %*\r\n`, 'utf8');
  // Codex 按 CODEX_INSTALL_DIR\codex.exe 优先定位（main/codex-windows-command.js），PATH 里的 codex.cmd 轮不到：
  //   另给一个不输出、永远挂着的 codex.exe（--version 照常回版本号，免得被体检判成没装）。
  //   --fake-codex-exe 指向它；源码一行：非 --version 时 Thread.Sleep(Infinite)，用系统自带 csc.exe 编译。
  const fakeExe = arg('fake-codex-exe', process.env.M22_FAKE_CODEX_EXE || '');
  if (SLOW_KIND === 'codex') {
    if (!fakeExe || !fs.existsSync(fakeExe)) throw new Error('--fake-codex-exe <hanging codex.exe> required for slow-kind codex');
    fs.copyFileSync(fakeExe, path.join(FAKE_BIN_DIR, 'codex.exe'));
  }
  for (const dir of [WORK_DIR, CODEX_HOME, DATA_DIR, OUT_DIR]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), j({
    providers: {
      claude: { backend: 'subscription' },
      codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: CODEX_HOME }] },
    },
  }, null, 2), 'utf8');
}

// 渲染进程里记主进程推来的群聊事件（到达时刻用 Date.now()，和点发送的时刻同一时钟）。
const INSTALL = `(() => {
  const { ipcRenderer } = require('electron');
  window.__ev = [];
  for (const ch of ['groupchat-partial-update', 'groupchat-attempt-changed', 'groupchat-turn-targets']) {
    ipcRenderer.on(ch, (_e, p) => { try { window.__ev.push({ ch, at: Date.now(), sid: p && p.sid, status: p && (p.status || p.attempt?.status), reason: p && (p.reason || p.attempt?.reason),
      textLen: p && typeof p.text === 'string' ? p.text.length : null, text: p && typeof p.text === 'string' ? p.text.slice(0, 60) : null, raw: ch === 'groupchat-attempt-changed' ? JSON.stringify(p).slice(0, 3000) : undefined }); } catch {} });
  }
  return true;
})()`;

async function main() {
  writeFixtures();
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'Path';
  const result = { runId: RUN_ID, label: LABEL, slowKind: SLOW_KIND, question: QUESTION };
  const log = (msg, extra) => { const line = `[${new Date().toISOString()}] ${msg}${extra !== undefined ? ' ' + j(extra) : ''}`; console.log(line); };
  let hub = null, c = null;
  try {
    hub = await launchIsolatedHub({
      dataDir: DATA_DIR, port: await reservePort(), label: 'gc-coldstart', windowMode: 'hidden',
      extraEnv: {
        [pathKey]: `${FAKE_BIN_DIR}${path.delimiter}${process.env[pathKey] || ''}`,
        CODEX_HOME, CODEX_INSTALL_DIR: FAKE_BIN_DIR, HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0',
      },
    });
    result.hubPid = hub.child && hub.child.pid || hub.pid || null;
    log('hub launched', { pid: result.hubPid });
    await _waitMs(1000);
    c = await connectFirstPage(hub, target => target.type === 'page' && /index\.html/i.test(target.url || ''));
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Runtime.enable');
    await waitFor('renderer ready', () => c.eval(`typeof ipcRenderer !== 'undefined' && (window.__hubMeetingRoomReady?.() || (window.__hubEnsureMeetingRoom?.().catch(()=>{}), false))`), 30000);
    await c.eval(INSTALL);
    const tCreate = Date.now();
    const group = await c.eval(`ipcRenderer.invoke('create-meeting', ${j({ title: '冷启动对照', scene: 'general', workspace: WORK_DIR,
      slots: [{ kind: 'claude', model: 'haiku' }, { kind: SLOW_KIND }] })})`, { timeoutMs: 60000 });
    if (!group || !group.id) throw new Error('create-meeting failed: ' + j(group).slice(0, 300));
    const [fastSid, slowSid] = group.subSessions;
    result.createMs = Date.now() - tCreate;
    result.members = await c.eval(`${j(group.subSessions)}.map(id => { const s = sessions.get(id) || {}; return { sid: id, kind: s.kind, status: s.status, backend: s.runtimeBackend || null, model: s.fixedModel || s.model || null }; })`);
    log('group created', result.members);
    const meetingInfo = (await c.eval(`ipcRenderer.invoke('get-meetings')`)).find(m => m.id === group.id);
    await c.eval(`window.MeetingRoom.openMeeting(${j(group.id)}, ${j(meetingInfo || { id: group.id })})`);
    await waitFor('composer', () => c.eval(`(() => { const b = document.getElementById('mr-input-box'); return !!b && b.getBoundingClientRect().width > 0; })()`), 30000);
    // 等 Claude 终端自己就绪（本次只测「另一位成员冷启动」对它的拖累，不测 Claude 自己的冷启动）。
    await _waitMs(Number(arg('settle-s', 12)) * 1000);
    // 像用户一样：输入框打字、点发送。
    await c.eval(`(() => { const b = document.getElementById('mr-input-box'); b.focus(); const r = document.createRange(); r.selectNodeContents(b); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 1; })()`);
    await c.send('Input.insertText', { text: QUESTION });
    await _waitMs(300);
    const pt = await c.eval(`(() => { const e = document.getElementById('mr-send-btn'); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await c.eval('window.__ev.length = 0');
    const tSend = await c.eval('Date.now()');
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pt });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pt });
    result.tSend = tSend;
    log('sent', { fastSid: fastSid.slice(0, 8), slowSid: slowSid.slice(0, 8) });
    // 轮询：Claude 卡片第一段回答文字（DOM）、慢成员卡片的等待文案。
    const cardProbe = `(() => {
      const card = sid => [...document.querySelectorAll('.mr-gc-msg.ai[data-source-sid="' + sid + '"]')].pop() || document.querySelector('.mr-gc-msg[data-gc-msg-id="pending-' + sid + '"]');
      const body = el => { if (!el) return ''; const b = el.querySelector('.gc-journal-text') || el; return (b.innerText || '').trim(); };
      const f = card(${j(fastSid)}), s = card(${j(slowSid)});
      return { now: Date.now(), fastText: f ? body(f).slice(0, 120) : null, fastState: f ? f.dataset.answerState || null : null,
        slowText: s ? (s.innerText || '').replace(/\\s+/g, ' ').slice(0, 200) : null };
    })()`;
    const end = Date.now() + TIMEOUT_MS;
    result.samples = [];
    let firstDom = null, waitingSeen = null, lastSlow = null;
    while (Date.now() < end) {
      const p = await c.eval(cardProbe).catch(() => null);
      if (p) {
        if (p.slowText && p.slowText !== lastSlow) { lastSlow = p.slowText; result.samples.push({ s: +((p.now - tSend) / 1000).toFixed(1), slow: p.slowText.slice(0, 120) }); }
        if (!waitingSeen && p.slowText && /终端就绪/.test(p.slowText)) waitingSeen = { s: +((p.now - tSend) / 1000).toFixed(1), text: p.slowText.slice(0, 160) };
        // 卡片里出现了「好」这类正文（排除占位「思考中」等状态词）
        if (!firstDom && p.fastText && /好/.test(p.fastText)) { firstDom = { s: +((p.now - tSend) / 1000).toFixed(1), text: p.fastText.slice(0, 80) }; log('claude text on card', firstDom); }
      }
      const ev = await c.eval('window.__ev.slice()').catch(() => []);
      const firstPartial = ev.find(e => e.ch === 'groupchat-partial-update' && e.sid === fastSid && e.textLen > 0);
      if (firstDom && firstPartial && (waitingSeen || Date.now() - tSend > 75000)) break;
      await _waitMs(250);
    }
    const ev = await c.eval('window.__ev.slice()').catch(() => []);
    const rel = at => +((at - tSend) / 1000).toFixed(1);
    const firstPartial = ev.find(e => e.ch === 'groupchat-partial-update' && e.sid === fastSid && e.textLen > 0);
    result.firstPartialTextS = firstPartial ? rel(firstPartial.at) : null;
    result.firstPartialText = firstPartial ? firstPartial.text : null;
    result.firstCardTextS = firstDom ? firstDom.s : null;
    result.firstCardText = firstDom ? firstDom.text : null;
    result.slowWaitingCard = waitingSeen;
    result.slowCliStartingEventS = (() => { const e = ev.find(x => x.ch === 'groupchat-attempt-changed' && /cli_starting/.test(x.raw || '')); return e ? rel(e.at) : null; })();
    result.turnTargets = ev.filter(e => e.ch === 'groupchat-turn-targets').map(e => rel(e.at));
    result.events = ev.slice(0, 80).map(e => ({ s: rel(e.at), ch: e.ch.replace('groupchat-', ''), sid: e.sid ? String(e.sid).slice(0, 8) : null, status: e.status || null, reason: e.reason || null, textLen: e.textLen }));
    try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); result.shot = path.join(OUT_DIR, `20261210-m22-coldstart-${LABEL}-${RUN_ID}.png`); fs.writeFileSync(result.shot, Buffer.from(s.data, 'base64')); } catch {}
    result.ok = result.firstCardTextS != null || result.firstPartialTextS != null;
    log('result', { firstPartialTextS: result.firstPartialTextS, firstCardTextS: result.firstCardTextS, slowWaitingCard: result.slowWaitingCard, slowCliStartingEventS: result.slowCliStartingEventS });
  } catch (error) {
    result.ok = false; result.error = error && error.stack || String(error);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT_DIR, `20261210-m22-coldstart-${LABEL}-fail-${RUN_ID}.png`), Buffer.from(s.data, 'base64')); } } catch {}
    console.error(result.error);
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(OUT_DIR, `20261210-m22-coldstart-${LABEL}-${RUN_ID}.json`), j(result, null, 2), 'utf8');
    if (c) { try { c.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(e => console.error('quit:', e && e.message));
    if (process.argv.includes('--keep')) console.log('kept ' + TEMP_ROOT); else try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) main();
