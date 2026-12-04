'use strict';
// #153 反代供应商的模型被判 missing_auth 整个置灰。隔离 Hub + 假 CodeAgent（tests/fixtures/codeagent-pool-fake），不连模型：
//   serve 报 w3 可用、反代供应商 proxy 状态 missing_auth（5 个模型，settings.json 里配了 apiBaseUrl）、另一家 disabled；
//   启动中心模型下拉里 proxy 的 5 个模型可选、标「未验证，可试用」，点了能切过去；disabled 那家照旧在「暂不可用」。截图 1440 宽。
// 用法：node tests/e2e-codeagent-proxy-trial-cdp.js（HUB_E2E_ARTIFACT_DIR / HUB_E2E_SHOT_PREFIX 指定截图位置和前缀）
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'codeagent-proxy-trial'));
const PREFIX = process.env.HUB_E2E_SHOT_PREFIX || '';
const PROXY_MODELS = ['Glm-5.3', 'kimi-k3', 'ds-v4-pro', 'qwen3-max', 'minimax-m3'];
const BLOCKED = 'team-only-x';
const CRLF = String.fromCharCode(13, 10);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-proxy-trial-'));
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'a00000001', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.3-Auto', enterprise: { providers: {
    proxy: { apiBaseUrl: 'http://127.0.0.1:9/v1', mainModel: 'Glm-5.3', smallModel: 'kimi-k3' } } } }));
  const providerFile = path.join(ROOT, 'providers.json');
  const asMap = ids => Object.fromEntries(ids.map(id => [id, { id, display_name: id }]));
  fs.writeFileSync(providerFile, JSON.stringify([
    { id: 'w3', status: 'available', models: asMap(['GLM-5.3-Auto', 'GLM-5.2-WX-Auto']) },
    { id: 'proxy', status: 'missing_auth', models: asMap(PROXY_MODELS) },
    { id: 'team', display_name: '团队自配', status: 'disabled', models: asMap([BLOCKED]) },
  ]));
  const command = path.join(ROOT, 'codeagent.cmd'), router = path.join(ROOT, 'codeagent-router.cjs');
  fs.writeFileSync(router, `require(${JSON.stringify(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js'))});`);
  fs.writeFileSync(command, `@echo off${CRLF}"${process.execPath}" "${router}" %*${CRLF}`);
  const report = { checks: [], shots: [] };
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
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'hub-proxy-trial', windowMode: 'hidden', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: command, AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, AI_HUB_CODEAGENT_SERVE: '1',
      CODEAGENT_POOL_FAKE_MODELS: 'GLM-5.3-Auto,GLM-5.2-WX-Auto', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_PROVIDER_FILE: providerFile,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof selectSession === 'function'`, 'renderer ready', 60000);
    // 假 serve 状态直接落盘（本机满载时现场 serve 读取会超时回落读屏、拿不到供应商状态，前两轮都栽在这）：
    // 用 Hub 自己的 parseProviders + writeProbed 写，和真读 serve 走同一份解析。
    const personalFile = path.join(DATA, 'codeagent-pool', 'personal-models.json');
    const parsed = require('../core/codeagent-serve').parseProviders({ providers: JSON.parse(fs.readFileSync(providerFile, 'utf8')) });
    require('../core/codeagent-model-probe').writeProbed(personalFile, { models: parsed.models.map(m => m.id), source: 'serve', details: parsed.models, skipped: parsed.skipped });
    const catalog = JSON.parse(fs.readFileSync(personalFile, 'utf8'));
    report.catalogUnavailable = catalog.unavailable; report.catalogSource = catalog.source; report.catalogModels = catalog.models;
    check('serve catalog records proxy as missing_auth with its provider id', (catalog.unavailable || []).some(row => row.id === 'Glm-5.3' && row.status === 'missing_auth' && row.providerId === 'proxy'));

    await click('#btn-new');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center');
    await until(`!!document.querySelector('.new-session-option[data-kind="codeagent"]')`, 'codeagent option', 30000);
    await click('.new-session-option[data-kind="codeagent"]');
    await until(`[...document.querySelectorAll('#new-session-model option')].some(o => o.textContent.includes('未验证'))`, 'trial options listed', 30000);
    await click('#new-session-model');
    await until(`!!document.querySelector('.launch-select-popover')`, 'model popover');
    const pop = await c.eval(`({all:[...document.querySelectorAll('.launch-select-popover .launch-select-option')].map(e=>({t:e.textContent,grey:e.classList.contains('unavailable'),v:e.dataset.value||''}))})`);
    report.popover = pop.all;
    for (const id of PROXY_MODELS) {
      const row = pop.all.find(o => o.t.includes(id));
      check(`${id} is selectable and marked 未验证，可试用`, row && !row.grey && /未验证，可试用/.test(row.t));
    }
    const blocked = pop.all.find(o => o.t.includes(BLOCKED));
    check('a disabled provider stays greyed under 暂不可用', blocked && blocked.grey);
    await shot('01-launcher-proxy-trial');
    const target = pop.all.find(o => o.t.includes('Glm-5.3') && !o.grey);
    await click(`.launch-select-popover .launch-select-option[data-value='${target.v}']`);
    await until(`document.getElementById('new-session-model').value === ${JSON.stringify(target.v)}`, 'trial model selected');
    report.selectedValue = target.v;
    report.summary = await c.eval(`document.getElementById('new-session-summary').textContent`);
    check('clicking the proxy model switches the selection', true);
    await shot('02-launcher-proxy-selected');
    report.ok = true;
  } catch (error) {
    report.ok = false; report.error = error.stack || String(error);
    if (c) { try { await shot('failure'); } catch {} }
  } finally {
    if (c) { try { c.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    const file = path.join(OUT, `${PREFIX}proxy-trial-result.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify({ ok: report.ok, file, error: report.error && report.error.split(String.fromCharCode(10))[0] }));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
    if (!report.ok) process.exitCode = 1;
  }
}
main();
