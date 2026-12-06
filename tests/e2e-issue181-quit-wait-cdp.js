'use strict';
// Issue #181 实测（2026-12-06）：退出前还有任务在跑 →「等它们答完再退出」/ 取消 / 没有在跑直接退出。
// 隔离 Hub（隐藏窗口、全新数据目录）+ 本机更新源 + CodeAgent 替身（tests/fixtures/codeagent-busy-fake，一直在跑工具调用，建停止文件才答完）。
//   restart：小版本在后台下好 → 会话正在回答时点会话栏底部「立即重启」→ 弹「N 个会话正在回答」→ 选「等答完再重启」→
//            等待期间不替换、Hub 不退出 → 替身答完 → 自动替换并退出。
//   close  ：会话正在回答时关窗口 → 选「取消」窗口不关 → 再关选「最小化到托盘」Hub 继续跑 → 答完后再关 → 直接退出、不再问。
// 用法：node tests/e2e-issue24-busy-restart-close-cdp.js [--only restart,close] [--shots <截图目录>]
// 不调用任何模型、不碰生产数据；只结束自己启动的进程。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { packPayload } = require('../core/app-update/payload');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : null; };
const ONLY = (opt('only') || 'wait,cancel,idle').split(',');
const SHOTS = opt('shots') ? path.resolve(opt('shots')) : null;
const ENTRY = path.join(__dirname, '..');
const ELECTRON = process.env.HUB_E2E_ELECTRON || path.join(ENTRY, 'node_modules', 'electron', 'dist', 'electron.exe');
const FAKE = path.join(__dirname, 'fixtures', 'codeagent-busy-fake', 'codeagent.cmd');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const j = JSON.stringify;
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_/.test(key) || ['CODEAGENT3_LAUNCHER_PID', 'CODEAGENT3_X_AUTH_TOKEN', 'CODEAGENT3_CONFIG_DIR'].includes(key)) delete process.env[key];

async function shot(c, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await sleep(600);
  const s = await c.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(SHOTS, `20261206-m4-issue181-${name}-1440x900.png`);
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
  console.log('SHOT ' + file);
}

async function scenario(name, { extraEnv = {}, update = false, noSession = false, body }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hub-i181-${name}-`));
  const data = path.join(root, 'data'), resources = path.join(root, 'install', 'resources'), fresh = path.join(root, 'fresh');
  const cac = path.join(root, '.cac'), home = path.join(root, 'home'), work = path.join(root, 'work');
  for (const d of [data, resources, fresh, cac, home, work]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(cac, '.claude.json'), j({ hasCompletedOnboarding: true, projects: {} }));
  fs.writeFileSync(path.join(cac, 'settings.json'), j({ permissions: { defaultMode: 'bypassPermissions' }, skipDangerousModePermissionPrompt: true }));
  fs.writeFileSync(path.join(resources, 'app.asar'), 'old-asar');
  fs.mkdirSync(path.join(resources, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(fresh, 'app.asar'), crypto.randomBytes(4096));
  fs.mkdirSync(path.join(fresh, 'app.asar.unpacked'), { recursive: true });
  const stopFile = path.join(root, 'answer-done');
  let server = null, updEnv = {};
  if (update) {
    const current = JSON.parse(fs.readFileSync(path.join(ENTRY, 'community-edition.json'), 'utf8')).version;
    const [x, y, z] = current.split('.').map(Number), next = `${x}.${y}.${z + 1}`;
    const gzFile = path.join(root, 'update.gz'); packPayload(fresh, gzFile); const gz = fs.readFileSync(gzFile);
    const electronVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(ELECTRON)), 'package.json'), 'utf8')).version;
    const manifest = { schema: 1, product: 'test', version: next, publishedAt: new Date().toISOString(), notes: ['测试版本 issue24'],
      runtime: { electron: electronVersion, native: {} }, incremental: { file: `AIHubHuawei-${next}-update.gz`, bytes: gz.length, sha256: sha(gz) },
      installer: { file: `AIHubHuawei-Setup-${next}.exe`, bytes: 2048, sha256: sha(crypto.randomBytes(2048)) } };
    server = http.createServer((req, res) => {
      if (req.url === '/latest.json') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(manifest)); return; }
      if (req.url.endsWith('-update.gz')) { res.setHeader('content-length', gz.length); res.end(gz); return; }
      res.statusCode = 404; res.end('nope');
    });
    const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    updEnv = { AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'local', name: '本机', manifest: `http://127.0.0.1:${port}/latest.json`, files: `http://127.0.0.1:${port}/v{version}/` }]),
      AI_HUB_UPDATE_RESOURCES: resources, AI_HUB_UPDATE_FORCE_APPLY: '1', AI_HUB_UPDATE_STARTUP_DELAY_MS: '1000' };
  }
  let hub = null, c = null;
  const ctx = { root, data, stopFile, replaced: () => sha(fs.readFileSync(path.join(resources, 'app.asar'))) === sha(fs.readFileSync(path.join(fresh, 'app.asar'))) };
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, executablePath: ELECTRON, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'i181-' + name, extraEnv: {
      CLAUDE_HUB_BRIDGE_ROLE: 'off', AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0', AI_HUB_OPENX: '0',
      AI_HUB_CODEAGENT_COMMAND: FAKE, AI_HUB_CODEAGENT_CONFIG_DIR: cac, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_HUB_HOME_DIR: home,
      BUSY_FAKE_TOOL_MS: '2500', BUSY_FAKE_STOP_FILE: stopFile, ...updEnv, ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}), ...extraEnv } });
    ctx.hub = hub;
    c = await connectFirstPage(hub, null, { waitMainMs: 20000, commandTimeoutMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    ctx.c = c;
    ctx.until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await c.eval(expr).catch(() => null); if (v) return v; await sleep(400); }
      const ss = await c.eval(`JSON.stringify([...sessions.values()].map(x => ({ kind: x.kind, status: x.status, w: x._agentWorking })))`).catch(() => '?');
      throw Error('等待超时：' + what + ' · ' + j(v) + ' · sessions=' + ss); };
    await ctx.until(`typeof ipcRenderer !== 'undefined' && typeof selectSession === 'function' && document.readyState === 'complete'`, '渲染层就绪');
    if (noSession) { await body(ctx); return; }
    const created = await c.eval(`ipcRenderer.invoke('create-session', ${j({ kind: 'codeagent', opts: { cwd: work, effort: 'low', mcpProfile: 'none' } })})`);
    if (!created || !created.id) throw Error('建会话失败：' + j(created));
    ctx.sid = created.id;
    await c.eval(`selectSession(${j(created.id)})`);
    await body(ctx);
  } catch (error) {
    check(`${name}：运行没有异常`, false, (error.stack || error.message) + (error.logTail ? '\nLOG:\n' + error.logTail : ''));
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (server) server.close();
  }
}

const hubPid = hub => hub && (hub.pid || hub.child?.pid || hub.process?.pid);
const waitGone = async (hub, ms) => { const pid = hubPid(hub); for (const end = Date.now() + ms; Date.now() < end;) { if (pid && !alive(pid)) return true; await sleep(500); } return pid ? !alive(pid) : false; };
const answering = c => c.eval(`(() => { const s = [...sessions.values()].find(x => x.kind === 'codeagent'); return !!s && (s.status === 'running' || s._agentWorking === true); })()`);

const banner = c => c.eval(`(() => { const b = document.getElementById('quit-guard-banner'); return b && !b.hidden ? b.innerText : ''; })()`);
const running = `(() => { const s = [...sessions.values()].find(x => x.kind === 'codeagent'); return !!s && s.status === 'running'; })()`;

(async () => {
  if (ONLY.includes('wait')) await scenario('wait', { extraEnv: { CLAUDE_HUB_BUSY_CLOSE_ANSWER: 'wait' }, body: async ({ c, hub, until, stopFile }) => {
    await until(running, '替身开始回答', 60000);
    await c.eval(`setTimeout(() => window.close(), 0), true`);
    const text = await until(`(() => { const b = document.getElementById('quit-guard-banner'); return b && !b.hidden ? b.innerText : ''; })()`, '等待条出现', 15000);
    check('wait：会话在回答时关窗选「等它们答完再退出」→ 不退、窗口上方显示还剩几个与已等多久', /等 1 个任务答完再退出/.test(text) && /已等/.test(text) && alive(hubPid(hub)), text);
    await shot(c, '等答完再退出-等待中');
    await sleep(6000);
    const later = await banner(c);
    check('wait：等待期间 Hub 不退出，已等时间在走', alive(hubPid(hub)) && later !== text, later);
    fs.writeFileSync(stopFile, 'done');
    check('wait：替身答完后 Hub 自动退出', await waitGone(hub, 60000));
  } });

  if (ONLY.includes('cancel')) await scenario('cancel', { extraEnv: { CLAUDE_HUB_BUSY_CLOSE_ANSWER: 'cancel,wait,cancel,wait' }, body: async ({ c, hub, until, stopFile }) => {
    await until(running, '替身开始回答', 60000);
    await c.eval(`setTimeout(() => window.close(), 0), true`);
    await sleep(2500);
    check('cancel：关窗选「取消」→ 窗口不关、没有等待条', alive(hubPid(hub)) && !(await banner(c)));
    const shown = `(() => { const b = document.getElementById('quit-guard-banner'); return !!b && !b.hidden; })()`;
    const hiddenNow = `(() => { const b = document.getElementById('quit-guard-banner'); return !!b && b.hidden; })()`;
    await c.eval(`setTimeout(() => window.close(), 0), true`);
    await until(shown, '等待条出现', 15000);
    await c.eval(`setTimeout(() => window.close(), 0), true`);
    await until(hiddenNow, '再关窗选取消后等待条收起', 15000);
    check('cancel：已在等待时再关窗选「取消」→ 等待一并取消、等待条收起', alive(hubPid(hub)));
    await c.eval(`setTimeout(() => window.close(), 0), true`);
    await until(shown, '等待条再次出现', 15000);
    await c.eval(`document.querySelector('#quit-guard-banner [data-qg="cancel"]').click()`);
    await until(`(() => { const b = document.getElementById('quit-guard-banner'); return !!b && b.hidden; })()`, '等待条收起', 15000);
    await shot(c, '取消等待-窗口留着');
    fs.writeFileSync(stopFile, 'done');
    await until(`(() => { const s = [...sessions.values()].find(x => x.kind === 'codeagent'); return !!s && s.status !== 'running' && s._agentWorking !== true; })()`, '替身答完', 60000);
    await sleep(5000);
    check('cancel：取消等待后，任务答完 Hub 也不自己退出', alive(hubPid(hub)));
  } });

  if (ONLY.includes('idle')) await scenario('idle', { noSession: true, extraEnv: { CLAUDE_HUB_BUSY_CLOSE_ANSWER: 'cancel' }, body: async ({ c, hub }) => {
    await shot(c, '没有在跑-关窗前');
    await c.eval(`setTimeout(() => window.close(), 0), true`).catch(() => {});
    check('idle：没有任务在跑时关窗 → 直接退出，不弹确认（预置的「取消」答案没被用上）', await waitGone(hub, 60000));
  } });

  const failed = results.filter(r => !r.ok);
  console.log(JSON.stringify({ ok: !failed.length && results.length > 0, passed: results.length - failed.length, failed: failed.length }));
  process.exit(failed.length ? 1 : 0);
})();
