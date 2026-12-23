'use strict';
// 限流倒计时里分钟任务到点（2026-12-23）：隔离 Hub + 假 CodeAgent，不调用任何模型。约 7 分钟。
//   每 5 分钟一次的任务第 1 次送达就被限流（服务端要求等 10 分钟）→ 会话进入「自动继续」倒计时；
//   第 2 次到点：不发、列表显示「跳过 1 次」、倒计时还在且时间没变；点「取消」不再等之后，下一次照常送达（加 --full 才跑，再多 5 分钟）。
// 用法：node tests/e2e-20261223-scheduled-rate-wait-cdp.js [--out <产物目录>] [--full]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const pool = require('../core/codeagent-pool');
const { writeProbed } = require('../core/codeagent-model-probe');

const REPO = path.resolve(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-rate-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const MODEL = path.join(ROOT, 'answer-model.txt'), LOG = path.join(ROOT, 'fixture.jsonl'), ERR = path.join(ROOT, 'error.txt');
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'output', 'scheduled-rate-wait-e2e'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 90000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(300); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
const launches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
function seed(dir, accountId, models) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: models[0] }));
  writeProbed(path.join(dir, 'hub-models.json'), { models, defaultModel: models[0], source: 'test-fixture' });
}

async function run() {
  for (const dir of [DATA, WORK, ART]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  const glm = 'GLM-5.2-WX-Auto', STUB = path.join(ROOT, 'welink-stub.js');
  fs.writeFileSync(MODEL, glm); fs.writeFileSync(STUB, "process.stdout.write('Status: not authenticated');\n"); // WeLink 一律用替身
  seed(PERSONAL, 'p-fixture', [glm]);
  const a = pool.addAccount(DATA, { note: '限流夹具' }); seed(pool.accountDir(DATA, a), 'a-fixture', [glm]);
  const checks = [];
  const ok = (label, condition = true) => { assert(condition, label); checks.push(label); console.log('PASS ' + label); };
  let hub, cdp;
  const invoke = (channel, args) => cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args)})`);
  const shot = async name => { const s = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(ART, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); return f; };
  const center = sel => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el || !el.offsetParent) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const click = async (sel, button = 'left') => {
    const p = await wait(() => center(sel), 'visible ' + sel, 20000);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button, clickCount: type === 'mouseMoved' ? 0 : 1 });
  };
  const setField = (sel, v) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const textOf = sel => cdp.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);
  const receivedCount = (sid, needle) => launches().filter(v => v.hubSession === sid).reduce((n, v) => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    if (!fs.existsSync(file)) return n;
    return n + fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .filter(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle)).length;
  }, 0);
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', extraEnv: {
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: WORK, CLAUDE_HUB_WELINK_CLI: STUB, CLAUDE_HUB_ASSISTANT_TIMER: '0',
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: MODEL, CODEAGENT_POOL_FAKE_ANSWER_DELAY_MS: '3000', CODEAGENT_POOL_FAKE_ERROR_FILE: ERR,
      AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'),
    } });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('typeof selectSession === "function"'), 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const A = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '巡检会话', codeagentAccount: 'pool', codeagentPoolPick: a } });
    ok('CodeAgent 会话已建', !!A?.id); await wait(() => launches().some(v => v.hubSession === A.id), 'fake CLI started');

    fs.writeFileSync(ERR, 'API Error: 429 Too Many Requests, Retry-After: 600');
    ok('自动续跑默认开着', (await invoke('resume:auto-settings', { sessionId: A.id })).enabled === true);
    const marker = `限流-e2e-${Date.now().toString(36)}`, t0 = Date.now() + 45000;
    const T = await invoke('scheduled-prompts:create', { target: { type: 'session', id: A.id }, text: `${marker} 查一次`, spec: { kind: 'minutes', everyMinutes: 5, startAt: t0 } }); ok('建每 5 分钟一次的任务', T?.ok);
    const row = async () => (await invoke('scheduled-prompts:list')).tasks.find(x => x.id === T.task.id);
    const card = async () => (await invoke('resume:list')).cards.find(c => c.sessionId === A.id && c.cause === 'rate' && c.autoAt);
    await wait(() => receivedCount(A.id, marker) === 1, 'first', 120000); ok('第 1 次送达');
    const before = await wait(card, 'rate countdown', 90000); ok('被限流后进入倒计时', before.autoAt - Date.now() > 5 * 60000);
    // 记下界面往终端写了什么（失败时用来分清是谁动了会话），再照用户那样点开会话、点进终端。
    await cdp.eval(`(() => { const i = require('electron').ipcRenderer, raw = i.send.bind(i); window.__ptyWrites = []; i.send = (c, a) => { if (c === 'terminal-input') window.__ptyWrites.push([Date.now(), JSON.stringify(a.data).slice(0, 60)]); return raw(c, a); }; })()`);
    await cdp.eval(`selectSession(${JSON.stringify(A.id)})`);
    const bar = () => textOf('.arc-summary');
    await wait(async () => /限流，约 .+后自动继续/.test(await bar()), 'countdown bar', 20000); ok('输入框上方显示限流倒计时'); await shot('20261223-rate-countdown-1440.png');

    await invoke('resume:list'); const failedAt = Date.now();
    await cdp.eval(`require('electron').ipcRenderer.send('terminal-input', { sessionId: ${JSON.stringify(A.id)}, data: '\\x1b[I' })`); // 终端得到焦点时自动写的信号
    await sleep(75000); // 过一次每分钟巡检
    const writes = await cdp.eval('window.__ptyWrites');
    ok(`点开会话、过了一轮巡检，倒计时还在（界面写过 ${JSON.stringify(writes.map(([at, d]) => [Math.round((at - failedAt) / 1000), d]))}）`, (await card())?.autoAt === before.autoAt);
    const skipped = await wait(async () => { const t = await row(); return t.skippedTotal === 1 && t; }, 'skipped', 360000);
    ok(`第 2 次到点：跳过，原因写的是限流（${skipped.lastResult.message}）`, /限流/.test(skipped.lastResult.message) && !skipped.pending);
    ok('没有再发进会话', receivedCount(A.id, marker) === 1);
    ok('自动继续还在，时间没变', (await card())?.autoAt === before.autoAt); ok('界面上倒计时还在', /限流，约 .+后自动继续/.test(await bar()));
    await require('./helpers/settings-navigator').openSettingsAt(cdp, click, 'display'); await click('[data-setting-action="options-scheduled-prompts"]');
    await wait(async () => /跳过 1 次/.test(await textOf('.sched-table tbody tr')), 'list row', 20000); ok('定时发送列表显示「跳过 1 次」'); await shot('20261223-rate-skipped-1440.png');
    if (process.argv.includes('--full')) {
      fs.rmSync(ERR); await invoke('resume:cancel-auto', { key: before.key });
      await wait(() => receivedCount(A.id, marker) === 2, 'after cancel', 360000); ok('不再等自动继续之后，下一次照常送达');
    }
    fs.writeFileSync(path.join(ART, '20261223-sched-rate-wait-e2e.json'), JSON.stringify({ ok: true, checks }, null, 2)); console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    try { await shot('20261223-sched-rate-failure.png'); } catch {}
    try { fs.writeFileSync(path.join(ART, '20261223-sched-rate-hub-log.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    throw error;
  } finally { try { cdp?.close?.(); } catch {} if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} }
}
run().catch(error => { console.error(error); process.exit(1); });
