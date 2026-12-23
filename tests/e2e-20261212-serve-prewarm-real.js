'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 卡片共享 serve 预热（任务 F）真机探针（2026-12-12 m17）：用「这次要发的安装包」解出的程序，隔离数据目录，真 CodeAgent。
//   A. 打开启动中心、选中 CodeAgent（不点开始）：量预热起没起来、耗时、serve 进程树内存；关掉启动中心等 75 秒，看空闲回收。
//   B. 再打开启动中心、选中 CodeAgent，预热好后点「创建会话」：核对卡片用的是不是预热那台 serve（同一组 pid、没多起一台）、建会话耗时。
//   C. 再建 2 个卡片会话，3 个会话各收发一轮；收告警行（Invalid permission rule、乱码、MCP 报错、warn/error）。
//   D. 优雅退出 Hub，按 PID 与隔离目录核残留。
//   node tests/e2e-20261212-serve-prewarm-real.js (--exe "<解包目录>\AI Hub Community.exe" | --zip <便携包.zip>) --out <目录> [--port 19793]
// stdout 末尾一行 PREWARM_DIGEST <json>（≤3 KB）供代跑摘要取回；完整 report.json 留在 --out。
// 只结束自己拉起的 PID；真实 ~/.cac 只读（复制到临时目录用）；生产 Hub 与数据目录不碰。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const port = Number(arg('--port', '19793'));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
const e2eRoot = path.join(realHome, '.hub-e2e-tmp');
process.env.HUB_E2E_ROOT = e2eRoot;
fs.mkdirSync(e2eRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(e2eRoot, 'm17-prewarm-'));
const out = path.resolve(arg('--out', path.join(root, 'out')));
const dataDir = path.join(root, 'data'), cac = codeAgentLogin.dir, work = path.join(root, 'work');
for (const d of [out, dataDir, work]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const R = { tool: 'm17-serve-prewarm', startedAt: new Date().toISOString(), root, A: {}, B: {}, sessions: [], warnings: {}, errors: [], timeline: [] };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(R, null, 1)); } catch {} };
const log = (msg, extra) => { const l = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; R.timeline.push(l); console.log(j(l)); save(); };
const hide = s => String(s || '').split(realHome).join('~').replace(/--token\s+\S+/gi, '--token ***').replace(/(token|key|secret|password)=\S+/gi, '$1=***');
let hub = null, c = null;

function digest(extra = {}) {
  const d = { ok: R.ok === true, v: R.hubVersion, zipSha16: R.zipSha16, A: R.A, B: R.B,
    sessions: R.sessions.map(s => ({ i: s.i, answered: s.answered, secs: s.secs, runMode: s.state?.runMode, backend: s.state?.backend })),
    serveCountEnd: R.serveCountEnd, warn: Object.fromEntries(Object.entries(R.warnings).filter(([k]) => k !== 'scanned').map(([k, v]) => [k, v.count])),
    warnTop: Object.fromEntries(['invalidPermission', 'garbled', 'mcp'].map(k => [k, (R.warnings[k]?.lines || []).slice(0, 2).map(s => s.slice(0, 140))])),
    leftovers: R.leftovers, errors: R.errors.map(e => e.slice(0, 160)), out, ...extra };
  console.log('PREWARM_DIGEST ' + j(d).slice(0, 3000));
}

// 程序：--exe 直接用；--zip 先解到 out/pkg
function resolveExe() {
  if (arg('--exe')) return path.resolve(arg('--exe'));
  const zip = arg('--zip'); if (!zip || !fs.existsSync(zip)) throw Error('要给 --exe 或存在的 --zip');
  R.zipSha16 = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex').slice(0, 16);
  const pkg = path.join(out, 'pkg'); fs.mkdirSync(pkg, { recursive: true });
  const x = spawnSync('tar.exe', ['-xf', zip, '-C', pkg], { encoding: 'utf8', windowsHide: true, timeout: 10 * 60000 });
  if (x.status !== 0) throw Error('解包失败：' + String(x.stderr || '').slice(-200));
  let exe = null;
  (function find(dir, depth) { if (exe || depth > 3) return; for (const n of fs.readdirSync(dir)) { const f = path.join(dir, n); if (/^AI Hub Community\.exe$/i.test(n)) { exe = f; return; } try { if (fs.statSync(f).isDirectory()) find(f, depth + 1); } catch {} } })(pkg, 0);
  if (!exe) throw Error('包里没找到 AI Hub Community.exe');
  return exe;
}

function ps(script, timeout = 120000) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024 });
}
function processTable() {
  const raw = ps('Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine,WorkingSetSize | ConvertTo-Json -Compress -Depth 2');
  return JSON.parse(raw).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '', ws: Number(p.WorkingSetSize || 0), created: Number((/\d+/.exec(String(p.CreationDate || '')) || [0])[0]) }));
}
function treeOf(table, rootPid) {
  const created = new Map(table.map(p => [p.pid, p.created])); const seen = new Set([rootPid]); let grew = true;
  while (grew) { grew = false; for (const p of table) if (!seen.has(p.pid) && seen.has(p.ppid) && !(p.created && created.get(p.ppid) && p.created < created.get(p.ppid))) { seen.add(p.pid); grew = true; } }
  return seen;
}
// 本实例的 serve：返回 { pids（排序）, mb（serve 及其子进程工作集合计） }。
// 外层 cmd.exe 退出后 codeagentcli serve 会脱离 Hub 进程树，所以也按隔离配置目录（cac）在命令行里认；
// 外层壳（cmd/conhost/powershell）命令行同样带 serve，排除掉，免得一台算两台。
const SHELL_NAME = /^(?:cmd|conhost|powershell|pwsh)\.exe$/i;
function serves() {
  const table = processTable(); const tree = treeOf(table, hub.pid); const cacLower = cac.toLowerCase();
  const list = table.filter(p => !SHELL_NAME.test(p.name) && /\sserve\s+--host\s+127\.0\.0\.1/i.test(p.cmd)
    && (tree.has(p.pid) || p.cmd.toLowerCase().includes(cacLower)));
  const all = new Set(); for (const s of list) for (const pid of treeOf(table, s.pid)) all.add(pid);
  const mb = Math.round(table.filter(p => all.has(p.pid)).reduce((n, p) => n + p.ws, 0) / 1048576);
  return { pids: list.map(p => p.pid).sort((a, b) => a - b), mb, procs: all.size };
}
const hubLog = () => (hub ? hub.log() : []).join('\n');
const prewarmLines = () => hubLog().split(/\r?\n/).filter(l => /预热(共享后台|没成|跳过)/.test(l)).map(l => hide(l).slice(0, 200));

function prepare() { /* 不再复制账号目录：直接用调用方给出的已登录目录 */ }

const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await c.eval(expr).catch(() => false); if (v) return v; await sleep(400); } throw Error('超时：' + label); };
const ipc = (channel, a) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)}, ${j(a)})`);
async function click(selector) {
  const pt = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pt });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pt });
}

async function bootHub(exe) {
  const welinkStub = path.join(root, 'welink-cli-stub.js');
  fs.writeFileSync(welinkStub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'm17-prewarm', executablePath: exe,
    entryPath: '--m17-prewarm', cwd: path.dirname(exe), extraEnv: {
      HUB_E2E_ROOT: e2eRoot,
      ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
      DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: welinkStub } });
  R.hubPid = hub.pid;
  await sleep(5000);
  const table = processTable(); const self = table.find(p => p.pid === hub.pid);
  const bad = table.filter(p => treeOf(table, hub.pid).has(p.pid) && /AppData\\Roaming\\ai-hub-community|\\\.ai-hub-community(\\|"|\s|$)/i.test(p.cmd));
  if (!self || bad.length || !self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase())) {
    try { process.kill(hub.pid); } catch {}
    throw Error('隔离守卫没过，已结束 ' + hub.pid);
  }
  for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); } }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('!!window.WorkspaceController?.openNewSessionModal && typeof sessions !== "undefined"', '界面加载', 120000);
  R.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  log('Hub 起来了', { pid: hub.pid, version: R.hubVersion, freeGB: +(os.freemem() / 1073741824).toFixed(1) });
  await sleep(4000);
}

// 打开启动中心并选中 CodeAgent（默认没选中就点一下，和用户一样）；返回打开时刻
async function openLauncherCodeAgent() {
  await c.eval('window.WorkspaceController.openNewSessionModal({})');
  await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', '启动中心', 20000);
  const opened = Date.now();
  await sleep(600);
  if (!(await c.eval(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'`))) await click('.new-session-option[data-kind="codeagent"]');
  const runMode = await c.eval(`document.getElementById('new-session-run-mode')?.value || null`).catch(() => null);
  return { opened, runMode };
}
// 等预热出结果：日志里出现「已就绪 / 没成 / 跳过」，同时看 serve 进程出现的时刻
async function waitPrewarm(since, linesBefore, ms = 45000) {
  let firstServeMs = null, line = null; const end = Date.now() + ms;
  while (Date.now() < end) {
    if (firstServeMs === null && serves().pids.length) firstServeMs = Date.now() - since;
    line = prewarmLines().slice(linesBefore)[0] || null;
    if (line) break;
    await sleep(500);
  }
  const ready = line && /已就绪|已在跑/.test(line);
  const ms2 = line && /（(\d+) ms）/.exec(line);
  return { line, ready: !!ready, readyMs: ms2 ? Number(ms2[1]) : null, firstServeMs, serve: serves() };
}

async function chat(i, sid) {
  const dir = path.join(work, 'probe-' + i); fs.mkdirSync(dir, { recursive: true });
  const token = 'M17-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  fs.writeFileSync(path.join(dir, 'note.txt'), `预热探针第${i}号，口令 ${token}\n`);
  const row = { i, sid, token }; R.sessions.push(row);
  const t = Date.now();
  const sent = await ipc('session:send-prompt', { sessionId: sid, text: `读一下 ${dir.replace(/\\/g, '/')}/note.txt，只回复它的原文，不要别的话。`, clientSubmissionId: crypto.randomUUID(), waitForCliReady: true })
    .catch(e => ({ ok: false, message: String(e.message || e) }));
  row.send = sent && sent.ok === false ? { ok: false, message: hide(sent.message || sent.error).slice(0, 200) } : { ok: true };
  const end = Date.now() + 240000; let text = '';
  while (Date.now() < end) {
    await c.eval(`activeSessionId === ${j(sid)} || selectSession(${j(sid)})`).catch(() => {});
    text = String(await c.eval(`(document.querySelector('#msg-overlay')?.innerText || '')`).catch(() => '') || '');
    if (text.includes(token)) break;
    await sleep(2000);
  }
  row.answered = text.includes(token); row.secs = Math.round((Date.now() - t) / 1000);
  row.state = await c.eval(`(() => { const s = sessions.get(${j(sid)}); const r = s && (s.nativeRuntime || s.cliRuntime); return s && { status: s.status, runMode: s.codeagentRunMode || null, conn: r?.connection || null, backend: s.runtimeBackend || null }; })()`).catch(() => null);
  log('收发 ' + i, { answered: row.answered, secs: row.secs, state: row.state, send: row.send });
}

const PATTERNS = {
  invalidPermission: /invalid permission rule/i,
  garbled: /\uFFFD|锟斤拷|烫烫|ï¿½|Ã[\x80-\xBF]/,
  mcp: /\bmcp\b.*(error|fail|denied|refused|timeout)|(error|fail).*\bmcp\b|MCP 报错|MCP.*失败/i,
  warnError: /\b(warn|warning|error|exception|unhandled|fatal)\b|报错|失败/i,
};
function scanFile(file, label) {
  let txt = ''; try { if (fs.statSync(file).size > 30 * 1024 * 1024) return; txt = fs.readFileSync(file, 'utf8'); } catch { return; }
  (R.warnings.scanned = R.warnings.scanned || []).push(label);
  for (const line of txt.split(/\r?\n/)) for (const [k, re] of Object.entries(PATTERNS)) {
    if (!re.test(line)) continue;
    const b = (R.warnings[k] = R.warnings[k] || { count: 0, lines: [] }); b.count++;
    if (b.lines.length < 40) b.lines.push(label + ' | ' + hide(line).slice(0, 300));
  }
}
function walk(dir, fn, depth = 0) {
  let names = []; try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) { const f = path.join(dir, n); let st; try { st = fs.lstatSync(f); } catch { continue; } if (st.isSymbolicLink()) continue; if (st.isDirectory()) { if (depth < 8 && !/^(electron-userdata|node_modules|Cache|Code Cache|GPUCache)$/i.test(n)) walk(f, fn, depth + 1); } else fn(f); }
}
function collectWarnings() {
  const file = path.join(out, 'hub-stdout.log'); fs.writeFileSync(file, hubLog());
  scanFile(file, 'Hub 主进程输出');
  walk(path.join(dataDir, 'logs'), f => scanFile(f, 'Hub 日志 ' + path.basename(f)));
  walk(cac, f => { if (/\.(log|txt|jsonl)$/i.test(f)) scanFile(f, 'CodeAgent 配置副本 ' + path.basename(f)); });
  for (const k of Object.keys(PATTERNS)) if (!R.warnings[k]) R.warnings[k] = { count: 0, lines: [] };
  log('告警汇总', Object.fromEntries(Object.keys(PATTERNS).map(k => [k, R.warnings[k].count])));
}

(async () => {
  const basePids = new Set(processTable().map(p => p.pid));
  try {
    const exe = resolveExe(); R.exe = hide(exe);
    prepare();
    await bootHub(exe);
    R.A.serveBefore = serves();

    // A. 选中不开：预热、内存、空闲回收
    let n0 = prewarmLines().length;
    const a = await openLauncherCodeAgent();
    Object.assign(R.A, { runMode: a.runMode }, await waitPrewarm(a.opened, n0));
    log('A 预热', R.A);
    await click('#new-session-close').catch(() => c.eval(`document.getElementById('new-session-close')?.click()`));
    const idleStart = Date.now(); R.A.mbSamples = [];
    while (Date.now() - idleStart < 80000) {
      const s = serves(); R.A.mbSamples.push({ s: Math.round((Date.now() - idleStart) / 1000), mb: s.mb, n: s.pids.length });
      if (!s.pids.length) break;
      await sleep(5000);
    }
    const last = R.A.mbSamples[R.A.mbSamples.length - 1];
    R.A.reclaimedAfterSec = last && last.n === 0 ? last.s : null;
    R.A.peakMb = Math.max(0, ...R.A.mbSamples.map(x => x.mb));
    log('A 空闲回收', { reclaimedAfterSec: R.A.reclaimedAfterSec, peakMb: R.A.peakMb });

    // B. 选中后点开始：复用预热那台
    n0 = prewarmLines().length;
    const b = await openLauncherCodeAgent();
    Object.assign(R.B, await waitPrewarm(b.opened, n0));
    R.B.servePidsWarm = R.B.serve.pids;
    await sleep(1500);
    const before = await c.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>s.id);})()`);
    const clickAt = Date.now();
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${j(before)}.includes(s.id));return s?s.id:null;})()`, '建会话', 60000);
    await until(`(() => { const s = sessions.get(${j(sid)}); const r = s && (s.nativeRuntime || s.cliRuntime); return !!(r && r.connection === 'connected'); })()`, '卡片连上', 60000).catch(() => null);
    R.B.openMs = Date.now() - clickAt;
    R.B.servePidsAfter = serves().pids;
    R.B.reused = R.B.servePidsWarm.length > 0 && j(R.B.servePidsWarm) === j(R.B.servePidsAfter);
    log('B 开始后', { openMs: R.B.openMs, warm: R.B.servePidsWarm, after: R.B.servePidsAfter, reused: R.B.reused });

    // C. 3 个真实会话各收发一轮
    await chat(1, sid);
    for (const i of [2, 3]) {
      const dir = path.join(work, 'probe-' + i); fs.mkdirSync(dir, { recursive: true });
      const created = await ipc('create-session', { kind: 'codeagent', opts: { cwd: dir, title: `预热探针${i}`, openInBackground: true, codeagentRunMode: 'serve' } }).catch(e => ({ ok: false, message: String(e.message || e) }));
      const id = created?.id || created?.session?.id;
      if (!id) { R.errors.push(`建会话 ${i}：` + hide(created?.message || j(created)).slice(0, 200)); continue; }
      await chat(i, id);
    }
    R.serveCountEnd = serves().pids.length;
  } catch (e) { R.errors.push(String(e.stack || e).slice(0, 800)); log('出错', String(e.message || e)); }
  R.prewarmLog = prewarmLines();
  try { collectWarnings(); } catch (e) { R.errors.push('收告警：' + String(e.message || e)); }
  // D. 退出与残留
  // 隔离 Hub 没确认退出（抛错或进程还在）：判失败，原登录目录只核对不删（quitOk:false；之后按 PID 收残留也不改判）。
  let quitOk = true;
  try { if (hub) { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } } catch (e) { quitOk = false; R.errors.push('退出：' + String(e.message || e)); }
  await sleep(8000);
  const after = processTable(); const rootLower = root.toLowerCase();
  const left = after.filter(p => !basePids.has(p.pid) && (p.pid === R.hubPid || p.cmd.toLowerCase().includes(rootLower)));
  R.leftovers = left.map(p => ({ pid: p.pid, name: p.name }));
  for (const p of left) { try { execFileSync('taskkill', ['/F', '/T', '/PID', String(p.pid)], { windowsHide: true, stdio: 'ignore', timeout: 15000 }); } catch {} }
  let done = { removed: [], settingsUnchanged: false };
  try { done = codeAgentLogin.finish({ dataDir, quitOk }); } catch (e) { R.errors.push('原登录目录收尾：' + String(e.message || e).slice(0, 200)); }
  R.codeAgentRecordsRemoved = done.removed.length; R.codeAgentSettingsUnchanged = done.settingsUnchanged;
  R.ok = done.settingsUnchanged && !R.errors.length && R.A.ready === true && R.A.reclaimedAfterSec !== null && R.B.reused === true
    && R.sessions.length === 3 && R.sessions.every(s => s.answered) && !R.leftovers.length;
  save();
  digest();
  process.exit(0);
})();
