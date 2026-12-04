'use strict';
// 「疑似停住」误报实测（内源 #163、#52，2026-12-05）：隔离 Hub（隐藏窗口、全新数据目录）+ CodeAgent 替身（tests/fixtures/codeagent-stall-fake）。
//   答完的会话：新版记录形态（正文 end_turn + Stop 回执 stop_hook_summary、没有 turn_duration）并报 Stop hook → 过几轮巡检侧栏也不亮「疑似停住」；
//   卡住的会话：正文写到一半、没有回合结束、进程活着 → 两轮巡检后侧栏亮「疑似停住 · 回复半截」。
// 全按真实节奏：建会话时的输入算「最近操作」，10 分钟内不判；之后巡检每分钟一轮、隔一轮确认。卡住的约 11–12 分钟亮，整个实测约 14 分钟。
// 用法：node tests/e2e-stall-false-alarm-cdp.js [--shots <截图目录>]。不调用任何模型、不碰生产数据；只结束自己启动的进程。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : null; };
const SHOTS = opt('shots') ? path.resolve(opt('shots')) : null;
const TAG = opt('tag') || 'after';
const ENTRY = path.join(__dirname, '..');
const ELECTRON = process.env.HUB_E2E_ELECTRON || path.join(ENTRY, 'node_modules', 'electron', 'dist', 'electron.exe');
const FAKE = path.join(__dirname, 'fixtures', 'codeagent-stall-fake', 'codeagent.cmd');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_/.test(key) || ['CODEAGENT3_LAUNCHER_PID', 'CODEAGENT3_X_AUTH_TOKEN', 'CODEAGENT3_CONFIG_DIR'].includes(key)) delete process.env[key];

async function shot(c, name) {
  if (!SHOTS) return null;
  fs.mkdirSync(SHOTS, { recursive: true });
  await c.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))', { awaitPromise: true }).catch(() => {});
  await sleep(600);
  const s = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(SHOTS, `20261205-m10-stall-${TAG}-${name}-1440x900.png`);
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
  console.log('SHOT ' + file);
  return file;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stall-'));
  const data = path.join(root, 'data'), cac = path.join(root, '.cac'), home = path.join(root, 'home'), work = path.join(root, 'work');
  const doneDir = path.join(work, 'done-a'), stuckDir = path.join(work, 'stuck-b');
  for (const d of [data, cac, home, work, doneDir, stuckDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(cac, '.claude.json'), j({ hasCompletedOnboarding: true, projects: {} }));
  fs.writeFileSync(path.join(cac, 'settings.json'), j({ permissions: { defaultMode: 'bypassPermissions' }, skipDangerousModePermissionPrompt: true }));
  let hub = null, c = null;
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, executablePath: ELECTRON, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'stall', extraEnv: {
      CLAUDE_HUB_BRIDGE_ROLE: 'off', AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0', AI_HUB_OPENX: '0',
      AI_HUB_CODEAGENT_COMMAND: FAKE, AI_HUB_CODEAGENT_CONFIG_DIR: cac, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_HUB_HOME_DIR: home,
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}) } });
    c = await connectFirstPage(hub, null, { waitMainMs: 20000, commandTimeoutMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await c.eval(expr).catch(() => null); if (v) return v; await sleep(500); } throw Error('等待超时：' + what + ' · ' + j(v)); };
    await until(`typeof ipcRenderer !== 'undefined' && typeof selectSession === 'function' && document.readyState === 'complete'`, '渲染层就绪');
    const make = async cwd => { const r = await c.eval(`ipcRenderer.invoke('create-session', ${j({ kind: 'codeagent', opts: { cwd, effort: 'low', mcpProfile: 'none' } })})`); if (!r || !r.id) throw Error('建会话失败：' + j(r)); return r.id; };
    const doneId = await make(doneDir);
    const stuckId = await make(stuckDir);
    await c.eval(`selectSession(${j(doneId)})`);
    // 两个替身各自写完记录（答完的还报了 Stop）
    await until(`(() => { const s = sessions.get(${j(doneId)}); return !!s && s.status !== 'running'; })()`, '答完的会话回到空闲', 120000).catch(e => check('答完的会话回到空闲', false, e.message));
    // 诊断：会话绑定到的记录、替身写出的记录文件（判停读不到记录时一眼看出）
    await sleep(50000);
    const diag = await c.eval(`JSON.stringify([...sessions.values()].map(s => ({ id: s.id, cwd: s.cwd, status: s.status, transcriptPath: s.transcriptPath || '', ccSessionId: s.ccSessionId || '', configDir: s.codeagentConfigDir || '' })))`).catch(() => '?');
    const files = []; const walk = d => { try { for (const n of fs.readdirSync(d, { withFileTypes: true })) n.isDirectory() ? walk(path.join(d, n.name)) : n.name.endsWith('.jsonl') && files.push(path.join(d, n.name)); } catch {} };
    walk(root);
    console.log('DIAG sessions=' + diag); console.log('DIAG transcripts=' + j(files));
    if (args.includes('--diag-only')) return;
    const seen = { done: [], stuck: [] };
    const started = Date.now();
    let stuckAt = null;
    // 巡检：启动 20 秒后第一轮，之后每分钟；判停隔一轮确认。卡住的预计约 11–12 分钟亮；亮了之后再多看两轮，答完的始终不该亮。
    while (Date.now() - started < 16 * 60000) {
      const list = await c.eval(`ipcRenderer.invoke('resume:list')`, { awaitPromise: true }).catch(() => null);
      const cards = (list && list.cards) || [];
      for (const card of cards) {
        if (card.sessionId === doneId) seen.done.push(card);
        if (card.sessionId === stuckId) { seen.stuck.push(card); if (!stuckAt) stuckAt = Date.now(); }
      }
      if (stuckAt && Date.now() - stuckAt > 130000) break;
      await sleep(5000);
    }
    const badges = await c.eval(`(() => { const out = {}; for (const row of document.querySelectorAll('.session-item[data-session-id]')) out[row.dataset.sessionId] = !!row.querySelector('.rs-stall-badge'); return JSON.stringify(out); })()`);
    const b = JSON.parse(badges || '{}');
    const stuckCard = seen.stuck[seen.stuck.length - 1];
    check('卡住的会话（回复写到一半、进程活着）亮「疑似停住」', !!stuckCard && stuckCard.source === 'stall' && b[stuckId] === true,
      stuckCard ? `${stuckCard.label} · ${stuckCard.reason} · ${Math.round((stuckAt - started) / 1000)} 秒出现` : '没出现');
    check('答完的会话（Stop 回执 + 回合完成事件）过 10 分钟安静期和 3 轮以上巡检仍不亮', seen.done.length === 0 && b[doneId] === false,
      seen.done.length ? j(seen.done[0]) : `观察 ${Math.round((Date.now() - started) / 1000)} 秒`);
    await shot(c, '侧栏-答完不亮-卡住亮');
    // 周边路径：切会话（切到卡住的、再切回），小标不受影响
    await c.eval(`selectSession(${j(stuckId)})`); await sleep(1500);
    await shot(c, '切到卡住的会话');
    await c.eval(`selectSession(${j(doneId)})`); await sleep(1500);
    const again = JSON.parse(await c.eval(`(() => { const out = {}; for (const row of document.querySelectorAll('.session-item[data-session-id]')) out[row.dataset.sessionId] = !!row.querySelector('.rs-stall-badge'); return JSON.stringify(out); })()`) || '{}');
    check('来回切会话后小标不变', again[stuckId] === true && again[doneId] === false, j(again));
  } catch (error) {
    check('运行没有异常', false, (error.stack || error.message) + (error.logTail ? '\nLOG:\n' + error.logTail : ''));
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) { const quit = await gracefulQuit(hub).then(() => true).catch(() => false); check('正常退出隔离 Hub', quit); }
  }
  const failed = results.filter(r => !r.ok);
  console.log(j({ ok: failed.length === 0, results }, null, 2));
  process.exitCode = failed.length ? 1 : 0;
})();
