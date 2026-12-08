'use strict';
// Issue #117（2026-12-08 用户回帖）：CodeAgent settings.json 里自配了与账号模型同名的模型（GLM-5.3-flash），
// 新建会话的模型下拉选不到、进会话后切换菜单能选到。隔离 Hub + 假 CodeAgent（tests/fixtures/codeagent-pool-fake），
// 不连模型，1440 宽截图：启动中心模型下拉里同名两条线路（账号自带的、自配供应商 myglm 的）都在，选自配那条值里带供应商。
// 用法：node tests/e2e-20261208-codeagent-same-name-custom-cdp.js（HUB_E2E_ARTIFACT_DIR / HUB_E2E_SHOT_PREFIX 指定截图位置和前缀）
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'codeagent-same-name-custom'));
const PREFIX = process.env.HUB_E2E_SHOT_PREFIX || '';
const SAME = 'GLM-5.3-flash', PROVIDER = 'myglm';
const MODELS = ['GLM-5.3-Auto', SAME];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-117-'));
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PROJECT = path.join(ROOT, 'work', 'same-name'), PERSONAL = path.join(ROOT, 'personal');
  for (const dir of [DATA, WORK, PROJECT, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'a00000001', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.3-Auto', enterprise: { providers: { [PROVIDER]: { provider: 'openai', apiBaseUrl: 'https://glm.example/v1', apiKey: 'fixture', mainModel: SAME } } } }));
  const command = path.join(ROOT, 'codeagent.cmd'), router = path.join(ROOT, 'codeagent-router.cjs');
  fs.writeFileSync(router, `require(${JSON.stringify(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js'))});`);
  fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${router}" %*\r\n`);
  const report = { checks: [], shots: [], root: ROOT };
  const check = (label, condition = true) => { assert(condition, label); report.checks.push(label); console.log('PASS ' + label); };
  let hub, c;
  const until = async (expression, label, timeout = 45000) => {
    const end = Date.now() + timeout; let last;
    while (Date.now() < end) { try { last = await c.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(150); }
    throw new Error(`Timeout ${label}: ${JSON.stringify(last)}`);
  };
  const invoke = (name, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(name)},${JSON.stringify(payload)})`);
  async function click(selector) {
    const xy = await until(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, 'clickable ' + selector);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  }
  async function shot(name) {
    await sleep(300);
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `${PREFIX}${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    report.shots.push(file);
  }
  const modelLog = () => { try { return fs.readFileSync(path.join(DATA, 'logs', 'codeagent-model.log'), 'utf8'); } catch { return ''; } };
  async function openLauncher() {
    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center');
    await until(`!!document.querySelector('.new-session-option[data-kind="codeagent"]')`, 'codeagent option', 30000);
    await click('.new-session-option[data-kind="codeagent"]');
    await until(`document.querySelectorAll('#new-session-model option').length >= ${MODELS.length}`, 'codeagent model list', 30000);
  }
  const optionValue = id => c.eval(`[...document.querySelectorAll('#new-session-model option')].find(o=>o.value===${JSON.stringify(id)}||o.value.startsWith('[')&&JSON.parse(o.value)[0]===${JSON.stringify(id)})?.value||null`);
  async function closeLauncher() {
    await c.eval(`document.getElementById('new-session-menu').style.display==='none'||document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await until('getComputedStyle(document.getElementById("new-session-menu")).display === "none"', 'launch center closed', 8000).catch(async () => {
      await c.eval(`(()=>{const b=document.querySelector('#new-session-menu .new-session-close, #new-session-cancel');if(b)b.click();})()`);
      await until('getComputedStyle(document.getElementById("new-session-menu")).display === "none"', 'launch center closed (button)', 8000);
    });
  }
  async function sessionModel(id) {
    return until(`(()=>{const s=sessions.get(${JSON.stringify(id)});return s&&s.fixedModel?s.fixedModel:null})()`, 'session pinned model ' + id, 45000);
  }
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'hub-117-same-name', windowMode: 'hidden', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: command, AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, AI_HUB_CODEAGENT_SERVE: '1',
      CODEAGENT_POOL_FAKE_MODELS: MODELS.join(','), CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function'`, 'renderer ready', 60000);
    await invoke('codeagent-pool:probe', { id: 'personal' });
    const personalFile = path.join(DATA, 'codeagent-pool', 'personal-models.json');
    for (let i = 0; i < 200; i++) { try { if ((JSON.parse(fs.readFileSync(personalFile, 'utf8')).models || []).length === MODELS.length) break; } catch {} await sleep(150); }
    const main = await invoke('codeagent:models', { account: 'personal' });
    const mainSame = (main.options || []).filter(o => o.id.toLowerCase() === SAME.toLowerCase() && !o.unavailable);
    report.mainSame = mainSame.map(o => ({ id: o.id, provider: o.provider || '', label: o.label }));
    check(`main process (same source as the in-session menu) lists ${SAME} twice, one via ${PROVIDER}`, mainSame.length === 2 && mainSame.some(o => o.provider === PROVIDER));

    await openLauncher();
    await click('#new-session-model');
    await until(`!!document.querySelector('.launch-select-popover')`, 'model popover');
    const opts = await c.eval(`[...document.querySelectorAll('#new-session-model option')].map(o=>({value:o.value,text:o.textContent}))`);
    report.launcherOptions = opts;
    const same = opts.filter(o => o.text.includes(SAME) || o.value.includes(SAME));
    await shot('01-launcher-dropdown');
    const mine = same.find(o => o.text.includes(PROVIDER));
    check(`launcher dropdown shows the self-configured ${SAME} · ${PROVIDER}`, !!mine);
    await click(`.launch-select-popover .launch-select-option[data-value='${mine.value}']`);
    await until(`document.getElementById('new-session-model').value === ${JSON.stringify(mine.value)}`, 'custom route selected');
    const summary = await c.eval(`document.getElementById('new-session-summary')?.textContent || ''`);
    report.summary = summary;
    check('picking it keeps the provider in the selected value', mine.value.includes(PROVIDER));
    await shot('02-custom-route-selected');
    report.passed = true;
  } catch (error) {
    report.error = error.stack;
    if (c) await shot('failure').catch(() => {});
    throw error;
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) {
      try { report.teardown = await gracefulQuit(hub); } catch (error) { report.teardownError = error.stack; }
      fs.writeFileSync(path.join(OUT, PREFIX + 'hub.log'), hub.log().join('\n'));
    }
    fs.writeFileSync(path.join(OUT, PREFIX + 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: !!report.passed, checks: report.checks.length, error: report.error && report.error.split('\n')[0] }, null, 2));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
