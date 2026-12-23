'use strict';
// 定时发送「每隔 N 分钟」的隔离实例端到端（#2850，2026-12-22）：隔离 Hub + 假 CodeAgent，不调用任何模型。约 12 分钟。
//   ① 界面里新建「每隔 N 分钟」：默认 30、填 4 报错、填 5 可存，列表与编辑框正确，1440×900 不出滚动条；
//   ② 每 5 分钟一次、假 CLI 每次回答 6 分钟：第 1 次送达，第 2 次到点时还在回答 → 跳过不排队，第 3 次照常送达。
// 用法：node tests/e2e-20261222-scheduled-minutes-cdp.js [--out <产物目录>]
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-min-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const MODEL = path.join(ROOT, 'answer-model.txt'), LOG = path.join(ROOT, 'fixture.jsonl');
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'output', 'scheduled-minutes-e2e'));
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
  const a = pool.addAccount(DATA, { note: '定时分钟夹具' }); seed(pool.accountDir(DATA, a), 'a-fixture', [glm]);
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
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: MODEL, CODEAGENT_POOL_FAKE_ANSWER_DELAY_MS: '360000',
      AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'),
    } });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('typeof selectSession === "function"'), 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const A = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '巡检会话', codeagentAccount: 'pool', codeagentPoolPick: a } });
    ok('CodeAgent 会话已建', !!A?.id); await wait(() => launches().some(v => v.hubSession === A.id), 'fake CLI started');

    // ① 界面
    await require('./helpers/settings-navigator').openSettingsAt(cdp, click, 'display'); await click('[data-setting-action="options-scheduled-prompts"]');
    await click('[data-go-new]'); await click('.sched-kinds [data-kind="minutes"]');
    await wait(() => cdp.eval(`document.querySelector('.sched-form input[name="everyMinutes"]')?.value === '30'`), 'minutes form');
    ok('选「每隔 N 分钟」默认 30，说明里写清跳过、睡眠补一次、多耗额度', /跳过.*只补一次.*额度/.test(await textOf('.sched-note')));
    await setField('.sched-form select[name="target"]', `session:${A.id}`); await setField('.sched-form textarea', '看一眼构建有没有失败');
    await setField('.sched-form input[name="everyMinutes"]', '4'); ok('填 4：当场提示 5 到 1440', /5 到 1440/.test(await textOf('.sched-preview')) && await cdp.eval(`document.querySelector('.sched-preview').classList.contains('bad')`));
    await setField('.sched-form input[name="everyMinutes"]', '30');
    const box = await cdp.eval(`(() => { const b = document.querySelector('.sched-body'), k = [...document.querySelectorAll('.sched-kinds button')].map(x => x.getBoundingClientRect()); return { fit: b.scrollHeight <= b.clientHeight + 1 && b.scrollWidth <= b.clientWidth + 1, oneLine: k.length === 5 && k.every(r => r.top === k[0].top && r.height === k[0].height) }; })()`);
    ok('1440×900：五个频率按钮排在一行，表单不出滚动条', box.fit && box.oneLine); await shot('20261222-sched-minutes-form-1440.png');
    await click('.sched-form button[type="submit"]'); await wait(() => cdp.eval(`document.querySelectorAll('.sched-table tbody tr').length === 1`), 'saved');
    ok('列表显示「每隔 30 分钟」', (await textOf('.sched-table tbody tr')).includes('每隔 30 分钟'));
    await click('.sched-table [data-op="edit"]'); await wait(() => cdp.eval(`document.querySelector('.sched-form input[name="everyMinutes"]')?.value === '30'`), 'edit prefilled');
    ok('编辑：预填 30 分钟，没改就说「时间没改」', (await textOf('.sched-preview')).includes('时间没改'));
    await setField('.sched-form input[name="everyMinutes"]', '45'); await click('.sched-form button[type="submit"]'); await wait(async () => (await textOf('.sched-table tbody tr')).includes('每隔 45 分钟'), 'edited');
    ok('改成 45 分钟并保存'); await click('.sched-table [data-op="remove"]'); await wait(() => cdp.eval(`!document.querySelector('.sched-table')`), 'removed');

    // ② 真实状态下的跳过
    const marker = `分钟-e2e-${Date.now().toString(36)}`, t0 = Date.now() + 45000;
    const T = await invoke('scheduled-prompts:create', { target: { type: 'session', id: A.id }, text: `${marker} 查一次`, spec: { kind: 'minutes', everyMinutes: 5, startAt: t0 } }); ok('建每 5 分钟一次的任务', T?.ok);
    const row = async () => (await invoke('scheduled-prompts:list')).tasks.find(x => x.id === T.task.id);
    await wait(() => receivedCount(A.id, marker) === 1, 'first', 120000); ok(`第 1 次送达（晚 ${Math.round((Date.now() - t0) / 1000)} 秒）`);
    const skipped = await wait(async () => { const t = await row(); return t.skippedTotal === 1 && t; }, 'second skipped', 360000);
    ok(`第 2 次到点时还在回答：跳过、没有排队（${skipped.lastResult.message}）`, skipped.lastResult.status === 'skipped' && !skipped.pending && receivedCount(A.id, marker) === 1); await shot('20261222-sched-minutes-skipped-1440.png');
    await wait(() => receivedCount(A.id, marker) === 2, 'third', 360000);
    const late = Math.round((Date.now() - t0 - 600000) / 1000); ok(`第 3 次照原来的节奏送达（晚 ${late} 秒），共 2 次`, late >= 0 && late < 60 && receivedCount(A.id, marker) === 2);
    fs.writeFileSync(path.join(ART, '20261222-sched-minutes-e2e.json'), JSON.stringify({ ok: true, checks }, null, 2)); console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    try { await shot('20261222-sched-minutes-failure.png'); } catch {}
    try { fs.writeFileSync(path.join(ART, '20261222-sched-minutes-hub-log.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    throw error;
  } finally { try { cdp?.close?.(); } catch {} if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} }
}
run().catch(error => { console.error(error); process.exit(1); });
