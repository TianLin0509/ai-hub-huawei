'use strict';
// DSH 实测：开源网页版 对 Hub 的 DshCardSession 后端（模型配置沿用、首次可用步骤、启动与首字耗时、进程树内存）。
// 用法：node scripts/dsh-perf-parity.cjs <dsh lib/bin.js> <playwright-core 目录> <结果 json>
// 只连回环假模型；每个样本一个新进程、一个新的临时用户目录、白名单环境。
// 两侧范围不同：web 含浏览器渲染；card 只到后端会话数据，不含 Electron 界面。耗时不能直接判性能优劣。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const STREAM_GAP_MS = 800;
const temp = fs.realpathSync(os.tmpdir());
const PREFIX = 'dsh-perf-';

function removeHome(home) {
  if (path.dirname(home) === temp && path.basename(home).startsWith(PREFIX) && fs.realpathSync(home) === home)
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
}

function cleanEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS|NODE_PATH)$/i.test(k)));
  for (const k of ['HOME', 'USERPROFILE', 'TEMP', 'TMP']) env[k] = home;
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'CLAUDE_HUB_DATA_DIR', 'AI_HUB_CLI_TOOLS_DIR']) {
    env[k] = path.join(home, k);
    fs.mkdirSync(env[k], { recursive: true });
  }
  env.DSH_HOME = path.join(home, '.dsh');
  fs.mkdirSync(env.DSH_HOME, { recursive: true });
  env.PARITY_TEST_KEY = 'mock';
  return env;
}

// ---------- 进程树内存 ----------
function processTable() {
  return new Promise((ok, no) => {
    const child = cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.PrivatePageCount),$($_.CreationDate.Ticks),$($_.Name)" }'],
    { windowsHide: true, maxBuffer: 8 << 20, env: process.env }, (error, out) => {
      if (error) return no(error);
      ok(out.trim().split(/\r?\n/).map(line => {
        const [pid, ppid, ws, priv, born, ...name] = line.split(',');
        return { pid: +pid, ppid: +ppid, ws: +ws, priv: +priv, born: /^\d+$/.test(born) ? BigInt(born) : 0n, name:name.join(',') };
      }).filter(p => p.pid !== child.pid));
    });
  });
}
function descendants(table, root) {
  // Windows retains the original parent PID even when it has been reused.
  const first = table.find(p => p.pid === root);
  if (!first?.born) throw Error('无法确认采样进程的启动时间');
  const ids = new Map([[root, first.born]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of table) if (!ids.has(p.pid) && ids.has(p.ppid) && p.born >= ids.get(p.ppid)) {
      ids.set(p.pid, p.born);
      grew = true;
    }
  }
  return table.filter(p => ids.has(p.pid));
}
const mb = n => Math.round(n / 1048576);
function total(rows) {
  const names = {};
  for (const p of rows) names[p.name] = (names[p.name] || 0) + 1;
  return { processes: rows.length, workingSetMB: mb(rows.reduce((s, p) => s + p.ws, 0)), privateMB: mb(rows.reduce((s, p) => s + p.priv, 0)), names };
}
async function memory(dshPid) {
  const table = await processTable();
  const dsh = descendants(table, dshPid);
  const inDsh = new Set(dsh.map(p => p.pid));
  // 本工作进程下的其他子进程：web 是浏览器；card 是 Hub 后端另起的进程。powershell 查询自身（及其 conhost）不计。
  const query = new Set(table.filter(p => p.ppid === process.pid && /^powershell/i.test(p.name)).map(p => p.pid));
  const others = descendants(table, process.pid).filter(p => p.pid !== process.pid && !inDsh.has(p.pid) && !query.has(p.pid) && !query.has(p.ppid));
  return { dshTree: total(dsh), otherChildren: total(others), harnessSelf: total(table.filter(p => p.pid === process.pid)) };
}

// ---------- 回环假模型 ----------
const nativeModel = 'mock-1', hubModel = 'mock-2';
async function fakeModel() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const b of req) raw += b;
    if (!req.url.includes('chat/completions')) return res.end('{"data":[]}');
    const at = Date.now();
    let selected;
    try { selected = JSON.parse(raw).model; } catch { res.writeHead(400); return res.end(); }
    const model = [nativeModel,hubModel].includes(selected) ? selected : 'unknown';
    const n = requests.push({ at, route: req.url.split('/')[1], model });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'test', model,
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    write({ role: 'assistant', content: 'FIRST_' + n + ' ' });
    await sleep(STREAM_GAP_MS);
    write({ content: 'LAST_' + n });
    write({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { requests, url: route => `${origin}/${route}/v1`, close: () => { server.close(); server.closeAllConnections(); } };
}

// 用户在原生 DSH 里配好的模型接口。
function writeNativeConfig(env, baseURL) {
  const patch = [...['desktop-product-telemetry', 'product-analytics', 'session-title-llm'].map(id => ({ id, disabled: true }))];
  if (baseURL) patch.push(
    { id: 'llm-pi-ai', config: { providers: { 'parity-test': { api: 'openai-completions', baseURL, apiKeyEnv: 'PARITY_TEST_KEY',
      models: [{ id: nativeModel, contextWindow: 128000, maxTokens: 4096 }] } } } },
    { id: 'agent-default-model', config: { provider: 'parity-test', model: nativeModel } });
  fs.writeFileSync(path.join(env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify(patch));
}

async function until(test, ms, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return true; await sleep(step); }
  return false;
}

// ---------- 网页版 ----------
async function runWeb({ entry, playwright, configured, report, env, home, model }) {
  const { chromium } = require(playwright);
  writeNativeConfig(env, configured ? model.url('native') : null);
  const cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  const port = await new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  let raw = '', proc, browser;
  try {
    const browserAt = Date.now();
    browser = await chromium.launch({ channel: 'msedge', headless: true, env, args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    report.browserLaunchMs = Date.now() - browserAt;
    const started = Date.now();
    proc = cp.spawn(process.execPath, [entry, '--profile', 'web', '--no-open', '--port', String(port)], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', b => raw += b);
    const re = new RegExp('http://(?:127[.]0[.]0[.]1|localhost):' + port + '[^\\s]*');
    if (!await until(() => re.test(raw) || proc.exitCode !== null, 180000) || !re.test(raw)) throw new Error('no web url');
    report.serverUrlMs = Date.now() - started;
    const url = raw.match(re)[0];
    await page.route('**/*', r => new URL(r.request().url()).origin === new URL(url).origin ? r.continue() : r.abort());
    await page.goto(url);
    page.setDefaultTimeout(30000);
    const screen = async () => (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 500);
    await page.getByText('Continue', { exact: true }).last().waitFor({ timeout: 120000 });
    report.firstScreenMs = Date.now() - started;
    report.screens = [await screen()];
    report.clicksBeforeInput = [];
    for (const label of ['Continue', 'Default workspace']) {
      const target = page.getByText(label, { exact: true }).last();
      try { await target.waitFor({ timeout: 20000 }); } catch { continue; }
      try { await target.click(); } catch {
        // 点不动：记下挡在上面的弹窗并截图，作为首次使用的实测现象。
        report.blockedClick = label;
        report.dialogs = (await page.locator('[role=dialog]').allInnerTexts()).map(t => t.replace(/\s+/g, ' ').slice(0, 600));
        await page.screenshot({ path: path.join(__dirname, '../../20261229-perf-web-' + report.mode + '-claude.png') });
        break;
      }
      report.clicksBeforeInput.push(label);
      await sleep(900);
      report.screens.push(await screen());
    }
    await page.keyboard.press('Escape');
    report.escapePresses = 1;
    await sleep(500);
    report.screens.push(await screen());
    report.composerCount = await page.locator('[contenteditable=true]').count();
    report.modelRequestsBeforeSend = model.requests.length;
    if (!configured) {
      const pick = page.getByText('Select model', { exact: true }).last();
      if (await pick.count()) {
        await pick.click();
        await sleep(1500);
        report.afterSelectModel = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(-600);
        await page.screenshot({ path: path.join(__dirname, '../../20261229-perf-web-empty-claude.png') });
      }
      return;
    }
    await sleep(3000);
    report.memoryIdle = await memory(proc.pid);
    report.turns = [];
    for (const text of ['first message', 'second message']) {
      const count = model.requests.length;
      const box = page.locator('[contenteditable=true]').last();
      await box.fill(text);
      const sent = Date.now();
      await page.getByRole('button', { name: 'Send message', exact: true }).click();
      const n = count + 1;
      const visible = async marker => {
        await page.waitForFunction(m => document.body.innerText.includes(m), marker, { timeout: 90000, polling: 20 });
        return Date.now() - sent;
      };
      const firstVisibleMs = await visible('FIRST_' + n);
      const lastVisibleMs = await visible('LAST_' + n);
      report.turns.push({ modelRequestMs: model.requests[count].at - sent, firstVisibleMs, lastVisibleMs, route: model.requests[count].route });
      await sleep(1500);
    }
    await sleep(1500);
    report.memoryAfter = await memory(proc.pid);
  } finally {
    await browser?.close().catch(() => {});
    if (proc && proc.exitCode === null) cp.spawnSync('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true });
    if (!report.turns && report.screens === undefined) report.serverTail = raw.slice(-600);
  }
}

// ---------- Hub 卡片后端 ----------
async function runCard({ entry, configured, report, env, home, model }) {
  // 用户原生 DSH 已配好接口（native 路由）；Hub 里另填一份（hub 路由），看请求走哪份。
  writeNativeConfig(env, model.url('native'));
  const nativeFile = path.join(env.DSH_HOME, 'cordis.patch.yml');
  const nativeBefore = fs.readFileSync(nativeFile, 'utf8');
  const cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  const dataDir = env.CLAUDE_HUB_DATA_DIR;
  const modules = path.resolve(path.dirname(entry), '../../..');
  const config = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: configured ? model.url('hub') : '',
    dshApiKey: configured ? 'mock' : '', dshApiModel: configured ? hubModel : '',
    acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: entry } } } };
  let session;
  try {
    const started = Date.now();
    const { createStructuredDshDriver } = require('../core/channel/adapters/dsh');
    const { buildAcpOptions } = require('../core/acp-profiles');
    session = createStructuredDshDriver({ scope: 'c'.repeat(24), dataDir,
      buildOptions: extra => buildAcpOptions('deepseek-acp', { id: 'perf', cwd, dshCliRuntime: { entryPath: entry, modules }, ...extra }, config, dataDir, env) });
    report.optionsMs = Date.now() - started;
    await session.start();
    report.readyMs = Date.now() - started;
    report.agentVersion = session.initialized?.agentInfo?.version;
    report.unifiedToolEndpoint = !!session.client?.endpoint;
    report.modelRequestsBeforeSend = model.requests.length;
    const dshPid = () => session.host.pid;
    await sleep(3000);
    report.memoryIdle = await memory(dshPid());
    report.turns = [];
    for (const text of ['first message', 'second message']) {
      const count = model.requests.length;
      const n = count + 1;
      let firstAt = 0, lastAt = 0;
      const look = () => {
        const all = [...session.items.values()].map(i => i.text || '').join('\n');
        if (!firstAt && all.includes('FIRST_' + n)) firstAt = Date.now();
        if (!lastAt && all.includes('LAST_' + n)) lastAt = Date.now();
      };
      session.on('items', look);
      const poll = setInterval(look, 10);
      const sent = Date.now();
      try {
        await session.send(text);
        if (!await session.waitTurnSettled(90000)) throw new Error('turn timeout');
        look();
      } finally { clearInterval(poll); session.off('items', look); }
      report.turns.push({ modelRequestMs: model.requests[count]?.at - sent, firstVisibleMs: firstAt ? firstAt - sent : null,
        lastVisibleMs: lastAt ? lastAt - sent : null, route: model.requests[count]?.route });
      await sleep(1500);
    }
    await sleep(1500);
    report.memoryAfter = await memory(dshPid());
  } catch (error) {
    report.error = String(error.message).slice(0, 400);
    if (configured) throw error;
  } finally {
    report.nativeConfigUnchanged = fs.readFileSync(nativeFile, 'utf8') === nativeBefore;
    const host = session?.host;
    if (session) { try { await session.closeStrict(); } catch {} try { await session.kill(); } catch {} }
    host?.stop();
    report.modelRequests = model.requests.map(r => r.route);
  }
}

async function worker() {
  const [side, mode, entry, playwright, home] = process.argv.slice(3);
  const report = { side, mode };
  const cpu = () => os.cpus().reduce((a, c) => [a[0] + c.times.idle, a[1] + Object.values(c.times).reduce((x, y) => x + y, 0)], [0, 0]);
  const before = cpu();
  await sleep(2000);
  const after = cpu();
  report.hostCpuPercentBefore = Math.round(100 * (1 - (after[0] - before[0]) / (after[1] - before[1])));
  const model = await fakeModel();
  try {
    await (side === 'web' ? runWeb : runCard)({ entry, playwright, configured: mode === 'configured', report, env: process.env, home, model });
  } catch (error) {
    report.failure = String(error.message).slice(0, 400);
  } finally {
    report.selectedModels = model.requests.map(r=>r.model);
    model.close();
    process.stdout.write('\nRESULT ' + JSON.stringify(report) + '\n', () => process.exit(report.failure ? 1 : 0));
  }
}

async function main() {
  const [entry, playwright] = process.argv.slice(2, 4).map(p => fs.realpathSync(p));
  const out = path.resolve(process.argv[4]);
  const rounds = Number(process.argv[5] || 3);
  const plan = [];
  for (let i = 0; i < rounds; i++) for (const side of i % 2 ? ['card', 'web'] : ['web', 'card']) plan.push([side, 'configured']);
  for (let i = 0; i < Math.min(2, rounds); i++) plan.push(['web', 'empty'], ['card', 'empty']);
  // rounds 为 0：只补跑网页版无配置样本。
  if (!rounds) plan.push(['web', 'empty'], ['web', 'empty']);
  const dshPackage = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), '../package.json'), 'utf8'));
  const summary = { dshVersion: dshPackage.version, node: process.version, streamGapMs: STREAM_GAP_MS, startedAt: new Date().toISOString(), samples: [] };
  for (const [side, mode] of plan) {
    const home = fs.mkdtempSync(path.join(temp, PREFIX));
    const env = cleanEnv(home);
    const result = await new Promise(resolve => {
      const child = cp.spawn(process.execPath, [__filename, '--run', side, mode, entry, playwright, home], { env, cwd: home, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', b => stdout += b);
      child.stderr.on('data', b => stderr += b);
      const timer = setTimeout(() => cp.spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }), 180000);
      child.on('close', code => {
        clearTimeout(timer);
        const line = stdout.split('\n').find(l => l.startsWith('RESULT '));
        resolve(line ? JSON.parse(line.slice(7)) : { side, mode, failure: 'no result, exit ' + code, stderr: stderr.slice(-600) });
      });
    });
    summary.samples.push(result);
    console.log(side, mode, result.failure ? 'FAIL ' + result.failure : 'ok');
    fs.writeFileSync(out, JSON.stringify(summary, null, 1));
    await sleep(1000);
    try { removeHome(home); } catch (error) { console.log('cleanup left', path.basename(home), error.code); }
  }
  if (summary.samples.some(s => s.failure)) process.exitCode = 1;
}

module.exports = {descendants, fakeModel, nativeModel, hubModel};
if (require.main === module) (process.argv[2] === '--run' ? worker() : main()).catch(error => { console.error(error.message); process.exitCode = 1; });
