'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 工具按需网关（CodeAgent 精简/标准两档）安装包真机实测：在绿区或黄区用这次要发的安装包开 3 个真实 CodeAgent 会话各收发一轮，
// 收告警行，并证明会话确实经过了网关（不是退回普通共享后台的假通过）。
// 改自 qa327 的 tests/20261212-hubh-package-codeagent-codex.js（m1 现行三会话驱动），收发与判定逻辑不变，另加：
// - 数据目录放在 e2e 专用根（~/.hub-e2e-tmp 或 HUB_E2E_ROOT）下：放系统临时目录（%USERPROFILE%\AppData\Local\Temp）时
//   镜像用户目录建不了（core/member-card-serve.js），网关退回普通共享后台、只留一行 serve-prepare-failed，原驱动照样全过；
// - 网关证据：本机真实 .cac.json 里可接管的 stdio 工具数、镜像目录、网关缓存条数、留痕里的网关事件与 serve-prepare-failed 条数；
// - 3 个会话都回复、静置后，Hub 进程树的进程数和私有内存（按映像名分桶）；
// - 收尾只用产品自己的 clearMirror 摘联接，确认测试目录里一个联接都没有了才删（联接指向真实用户目录，递归删会删到真实文件）。
// 只回判定、计数和进程映像名，不回传账号、工具名、提示原文、日志或路径。
// 用法：node tests/20261213-hubh-package-lazymcp-claude.js --codeagent-config <用户目录>\.cac --on-test-machine --pkg-dir <解压后的安装包目录>（或 --zip / --exe）[--settle-ms 25000]
// 只在绿区跑：原登录目录不复制、隔离 Hub 不传目录变量（启动不往里写），收尾只删本次会话记录并核对设置文件没被改动。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const net = require('node:net'), crypto = require('node:crypto'), childProcess = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { scanText, scanPaths } = require('../scripts/release-warn-scan');
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : '';
const j = JSON.stringify;
const pause = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});
async function digest(file) {
  const h = crypto.createHash('sha256');
  for await (const b of fs.createReadStream(file)) h.update(b);
  return h.digest('hex');
}
function resolvePackage({ zip, pkg, exe }, root) {
  if ([zip, pkg, exe].filter(Boolean).length !== 1) throw Error('ONE_PACKAGE_ARG');
  if (zip) {
    if (!fs.statSync(zip).isFile() || !/\.zip$/i.test(zip)) throw Error('NO_ZIP');
    pkg = path.join(root, 'pkg');
    fs.mkdirSync(pkg);
    const unpack = childProcess.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      'Expand-Archive -LiteralPath $env:LAZYMCP_ZIP -DestinationPath $env:LAZYMCP_PKG -ErrorAction Stop'], {
      env: { ...process.env, LAZYMCP_ZIP: path.resolve(zip), LAZYMCP_PKG: pkg }, timeout: 240000, windowsHide: true, stdio: 'ignore' });
    if (unpack.status !== 0) throw Error('UNZIP_FAILED');
  }
  const file = exe ? path.resolve(exe) : path.resolve(pkg, 'AI Hub Community.exe');
  if (!fs.existsSync(file) || !fs.existsSync(path.join(path.dirname(file), 'resources', 'app.asar'))) throw Error('NO_PACKAGE');
  return file;
}

// ---- 收发（与 qa327 驱动一致）----
function challenge(i) {
  // 预期的 6 位数不在问题里，避免把输入框回显或用户消息算作回复。
  const left = (i + 1) * 100 + crypto.randomInt(1, 99), right = crypto.randomInt(100, 999);
  return { prompt: '请把 ' + left + ' 和 ' + right + ' 按顺序拼接，直接回复这六位数字，不带空格，不使用工具。', answer: String(left) + String(right) };
}
function inspectScreen(sid) {
  const shown = el => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const sess = sessions.get(sid);
  const node = document.querySelector('#msg-overlay');
  const current = activeSessionId === sid && !!sess;
  const cards = who => current && node ? [...node.querySelectorAll('.turn-card.' + who)].filter(shown).map(c => c.innerText || '') : [];
  const notices = [...document.querySelectorAll('[role=alert], .toast, .new-session-error')].filter(shown);
  return { current, kind: sess?.kind, mode: sess?.codeagentRunMode || '', state: current ? getSessionRuntimeTruth(sess).state : '',
    users: cards('user'), replies: cards('assistant'), screen: node?.innerText || '', notices: notices.map(n => n.innerText).join('\n') };
}
function confirmed(info, task) {
  return !!(info.current && info.kind === 'codeagent' && info.state === 'completed'
    && info.users.filter(s => s.includes(task.prompt)).length === 1
    && info.replies.some(s => new RegExp('(^|\\D)' + task.answer + '(\\D|$)').test(s)));
}
function cleanFindings(hits) {
  return [...new Set(hits.map(line => (line.match(/\[(invalid-permission-rule|mismatched|settings-parse|garbled)\]/) || [, 'other'])[1]))];
}
async function drive(c, report, hits, count = 3) {
  const seen = new Set();
  const wait = async (fn, ms = 60000) => {
    const end = Date.now() + ms;
    do { const r = await fn(); if (r) return r; await pause(500); } while (Date.now() < end);
    throw Error('TIMEOUT');
  };
  const clicks = async selector => {
    const point = await wait(() => c.eval('(() => {const e=document.querySelector(' + j(selector) + '); if (!e || e.disabled) return null; e.scrollIntoView({block:"center"}); const r=e.getBoundingClientRect(); const x=r.left+r.width/2,y=r.top+r.height/2; return r.width && r.height && e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()'));
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  };
  report.stage = 'ui';
  await wait(() => c.eval('typeof sessions!=="undefined" && typeof getSessionRuntimeTruth==="function" && !!window.WorkspaceController?.openNewSessionModal'), 90000);
  for (let i = 0; i < count; i++) {
    const started = Date.now();
    const one = { index: i + 1, created: false, submitted: false, replied: false };
    report.turns.push(one);
    const prior = new Set(await c.eval('[...sessions.keys()]'));
    const task = challenge(i);
    report.stage = 'launcher';
    await c.eval('void window.WorkspaceController.openNewSessionModal({})');
    const selector = '.new-session-option[data-kind="codeagent"]';
    await wait(() => c.eval('!!document.querySelector(' + j(selector) + ')?.offsetWidth'));
    if (!await c.eval('document.querySelector(' + j(selector) + ').getAttribute("aria-pressed")==="true"')) await clicks(selector);
    await wait(() => c.eval('document.querySelector(' + j(selector) + ')?.getAttribute("aria-pressed")==="true"'));
    report.stage = 'create';
    await clicks('#new-session-submit');
    const sid = await wait(async () => {
      const ids = (await c.eval('[...sessions.keys()]')).filter(id => !prior.has(id));
      if (ids.length > 1) throw Error('DUPLICATE_SESSION');
      return ids[0];
    }, 90000);
    if (seen.has(sid)) throw Error('DUPLICATE_SESSION');
    seen.add(sid);
    const state = () => c.eval('(' + inspectScreen.toString() + ')(' + j(sid) + ')');
    const info = await wait(async () => { const st = await state(); return st.current && st; });
    if (info.kind !== 'codeagent') throw Error('WRONG_KIND');
    one.created = true; one.mode = ['serve', 'pty', 'structured'].includes(info.mode) ? info.mode : 'default';
    report.stage = 'composer';
    const box = '.floating-input-bar[data-session-id="' + sid + '"] .floating-input-box';
    await clicks(box);
    await c.send('Input.insertText', { text: task.prompt });
    await wait(() => c.eval('document.querySelector(' + j(box) + ')?.textContent.includes(' + j(task.prompt) + ')'), 10000);
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    report.stage = 'answer';
    await wait(async () => {
      const snap = await state();
      scanText(snap.screen + '\n' + snap.notices, 'screen', hits);
      if (snap.users.some(s => s.includes(task.prompt))) one.submitted = true;
      if (['failed', 'interrupted'].includes(snap.state)) throw Error('TURN_FAILED');
      return confirmed(snap, task);
    }, 180000);
    one.replied = true;
    one.ms = Date.now() - started;
    // 逐会话核对实际挂的后台（复核十三）：这个会话必须在启用了网关、且准备成功的共享后台上；多个会话可以共用同一个后台。
    report.stage = 'backend';
    const backend = await c.eval("require('electron').ipcRenderer.invoke('debug:get-session-backend', " + j(sid) + ')');
    one.gateway = !!(backend && backend.serve && backend.lazyMcp && backend.gatewayApplied);
    one.hostPid = Number(backend && backend.hostPid) || 0;
    report.stage = 'scan';
    const buffer = await c.eval("require('electron').ipcRenderer.invoke('debug:get-session-buffer', " + j(sid) + ')');
    one.bufferChars = typeof buffer === 'string' ? buffer.length : 0;
    if (one.bufferChars) scanText(buffer, 'buffer', hits);
    if (hits.length) throw Error('WARNINGS');
  }
  report.distinct = seen.size;
}

// ---- 网关证据 ----
function e2eRoot() {
  const root = path.resolve(process.env.HUB_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp'));
  fs.mkdirSync(root, { recursive: true });
  return root;
}
// 本机真实 .cac.json 里网关能接管的 stdio 工具数（与产品同一套判断；只读，不改它）。
function eligibleCount() {
  const lazy = require('../core/codeagent-lazy-mcp');
  const { state } = lazy.readCac(os.homedir());
  return state ? lazy.collect(state, require('../core/codeagent-mcp-gateway').RELAY_NAME).length : 0;
}
function gatewayEvidence(dataDir) {
  const out = { mirrors: 0, cacheEntries: 0, starts: 0, ready: 0, relays: 0, startFailed: 0, prepareFailed: 0 };
  try { out.mirrors = fs.readdirSync(path.join(dataDir, 'member-card-settings')).filter(n => /^home-lazymcp-/.test(n)).length; } catch { /* 没有 */ }
  try { out.cacheEntries = Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime', 'codeagent-mcp-gateway', 'cache.json'), 'utf8')).entries || {}).length; } catch { /* 没有 */ }
  let log = '';
  try { log = fs.readFileSync(path.join(dataDir, 'logs', 'session-suspend.log'), 'utf8'); } catch { /* 没有 */ }
  const count = re => (log.match(re) || []).length;
  out.starts = count(/gateway-mcp-start(?!-failed)/g);
  out.ready = count(/gateway-mcp-ready/g);
  out.relays = count(/gateway-mcp-env-relay/g);
  out.startFailed = count(/gateway-mcp-start-failed/g);
  out.prepareFailed = count(/serve-prepare-failed/g);
  return out;
}
// Hub 进程树：一次 CIM 取整机进程（含私有内存与出生时间），按父进程号往下找、孩子出生不早于父进程（防陈旧父进程号），只回映像名分桶。
function treeMemory(rootPid) {
  const ps = require('../core/windows-powershell').windowsPowerShellPath();
  const script = "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); "
    + "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,PrivatePageCount,CreationDate | ForEach-Object { $b = 0; if ($_.CreationDate) { $b = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId,$_.ParentProcessId,$_.PrivatePageCount,$b,$_.Name }";
  const r = childProcess.spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  const rows = String(r.stdout || '').split(/\r?\n/).map(l => l.trim().match(/^(\d+)\|(\d+)\|(\d+)\|(\d+)\|(.*)$/)).filter(Boolean)
    .map(m => ({ pid: +m[1], ppid: +m[2], priv: +m[3], birth: +m[4], name: m[5].toLowerCase() }));
  const byPid = new Map(rows.map(x => [x.pid, x])), kids = new Map();
  for (const x of rows) { if (!kids.has(x.ppid)) kids.set(x.ppid, []); kids.get(x.ppid).push(x); }
  const root = byPid.get(rootPid);
  if (!root) return null;
  const tree = [root], seen = new Set([root.pid]);
  for (let i = 0; i < tree.length; i++) {
    for (const k of kids.get(tree[i].pid) || []) {
      if (seen.has(k.pid) || (k.birth && tree[i].birth && k.birth + 1000 < tree[i].birth)) continue;
      seen.add(k.pid); tree.push(k);
    }
  }
  const buckets = {};
  for (const x of tree) { const b = buckets[x.name] || (buckets[x.name] = [0, 0]); b[0] += 1; b[1] += x.priv; }
  for (const k of Object.keys(buckets)) buckets[k][1] = Math.round(buckets[k][1] / 1048576);
  return { procs: tree.length, privMiB: Math.round(tree.reduce((s, x) => s + x.priv, 0) / 1048576), buckets };
}
// 网关确实生效（复核十三：逐会话，不拿汇总证据代替）：本机有可接管的工具；3 个会话每一个都挂在启用了网关、准备成功的共享后台上
// （可以共用一个后台）；另有镜像、缓存、环境回报和「没有退回普通后台」作旁证。
function gatewayVerdict(report) {
  const g = report.gateway || {}, turns = report.turns || [];
  return !!(report.eligible >= 1 && turns.length === 3 && turns.every(t => t.mode === 'serve' && t.gateway === true && t.hostPid > 0)
    && g.mirrors >= 1 && g.cacheEntries >= 1 && g.relays >= 1 && g.prepareFailed === 0);
}
// 目录树里有没有联接或符号链接（读不了按有算）：有就不整体删。
function hasLinkInside(dir, depth = 0) {
  if (depth > 16) return true;
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return true; }
  for (const name of entries) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(p); } catch { return true; }
    if (st.isSymbolicLink()) return true;
    if (st.isDirectory() && hasLinkInside(p, depth + 1)) return true;
  }
  return false;
}
function cleanup(root, dataDir) {
  const mcs = require('../core/member-card-serve');
  const settings = path.join(dataDir, 'member-card-settings');
  let dirs = [];
  // 只对镜像目录本身摘链接；同名的 .owner 是所有权登记文件，不是目录（原来也传进去，产品安全拒绝并打一行「拒绝清理」）。
  try { dirs = fs.readdirSync(settings).filter(n => /^home-/.test(n) && !n.endsWith('.owner')).map(n => path.join(settings, n)); } catch { /* 没有 */ }
  for (const d of dirs) { try { mcs.clearMirror(d); } catch { /* 下面整体核对 */ } }
  if (hasLinkInside(root)) return false;
  try { fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 500 }); return true; } catch { return false; }
}

async function main() {
  const report = { ok: false, stage: 'init', turns: [], distinct: 0, warningCodes: [], hits: 0, gateway: null, tree: null };
  const hits = [];
  let hub, c, root, dataDir;
  try {
    root = fs.mkdtempSync(path.join(e2eRoot(), 'hubh-lazymcp-'));
    dataDir = path.join(root, 'data');
    const work = path.join(root, 'work'), home = path.join(root, 'home');
    for (const p of [dataDir, work, home]) fs.mkdirSync(p);
    report.stage = 'package';
    const zip = arg('--zip');
    const executablePath = resolvePackage({ zip, pkg: arg('--pkg-dir'), exe: arg('--exe') }, root);
    if (zip) report.zipSha256 = await digest(zip);
    report.asarSha256 = await digest(path.join(path.dirname(executablePath), 'resources', 'app.asar'));
    report.stage = 'eligible';
    report.eligible = eligibleCount();
    report.lazySwitch = process.env.AI_HUB_CODEAGENT_LAZY_MCP === '0' ? 'off' : 'on';
    if (!report.eligible) throw Error('NO_STDIO_MCP'); // 这台机器没登记本机工具：测不出网关，换一台
    report.stage = 'test-profile';
    if (/(?:fixtures|fake|standin|stub)/i.test(process.env.AI_HUB_CODEAGENT_COMMAND || '')) throw Error('NOT_REAL_CLI');
    report.stage = 'launch';
    hub = await launchIsolatedHub({ executablePath, dataDir, port: await port(), label: 'lazymcp-three-turns', cwd: path.dirname(executablePath), windowMode: 'hidden',
      extraEnv: { ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: work, DEEPSEEK_API_KEY: '',
        AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0',
        ...(process.env.AI_HUB_CODEAGENT_COMMAND ? { AI_HUB_CODEAGENT_COMMAND: process.env.AI_HUB_CODEAGENT_COMMAND } : {}) } });
    const collect = chunk => scanText(chunk.toString(), 'hub', hits);
    hub.child.stdout?.on('data', collect);
    hub.child.stderr?.on('data', collect);
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    report.stage = 'asar';
    const file = await c.eval("require.resolve('../package.json')");
    if (path.normalize(file).toLowerCase() !== path.join(path.dirname(executablePath), 'resources', 'app.asar', 'package.json').toLowerCase()) throw Error('WRONG_PACKAGE');
    report.version = await c.eval("require('../package.json').version");
    await drive(c, report, hits);
    report.stage = 'settle';
    // 静置：只为填工具清单起的进程 20 秒后自动收；之后量 3 个会话都开着时 Hub 整棵进程树。
    await pause(Number(arg('--settle-ms')) || 25000);
    report.tree = treeMemory(hub.child.pid);
    report.stage = 'exit';
  } catch (e) {
    report.error = /^[A-Z_]{2,40}$/.test(e.message) ? e.message : 'STEP_FAILED';
  } finally {
    if (c) {
      try { scanText(await c.eval('document.querySelector("#msg-overlay")?.innerText || ""'), 'final', hits); }
      catch { report.error ||= 'FINAL_SCREEN'; }
      try { c.close(); } catch { report.error ||= 'CLOSE_CDP'; }
    }
    let quitOk = true;
    if (hub) {
      try { await gracefulQuit(hub, { captureDiagnostics: true }); if (hub.isAlive && hub.isAlive()) throw Error('alive'); } catch { report.error ||= 'HUB_EXIT'; quitOk = false; }
      scanText(hub.log().join('\n'), 'hub', hits);
      hits.push(...scanPaths([dataDir]));
      report.scanned = true;
      report.gateway = gatewayEvidence(dataDir);
    }
    report.hits = hits.length;
    report.warningCodes = cleanFindings(hits);
    report.sessions = report.turns.filter(t => t.created).length;
    report.submitted = report.turns.filter(t => t.submitted).length;
    report.replied = report.turns.filter(t => t.replied).length;
    report.modes = [...new Set(report.turns.map(t => t.mode).filter(Boolean))];
    report.onGateway = report.turns.filter(t => t.gateway).length;
    report.hostPids = new Set(report.turns.map(t => t.hostPid).filter(Boolean)).size;
    report.gatewayOk = gatewayVerdict(report);
    // 原登录目录：只删本次会话编号的记录再核对（隔离 Hub 没确认退出时只核对不删）。
    if (dataDir) {
      const done = codeAgentLogin.finish({ dataDir, quitOk });
      report.codeAgentRecordsRemoved = done.removed.length;
      report.codeAgentSettingsUnchanged = done.settingsUnchanged;
    }
    report.ok = report.codeAgentSettingsUnchanged !== false && quitOk && !report.error && report.scanned && !report.hits && report.distinct === 3 && report.sessions === 3 && report.submitted === 3 && report.replied === 3 && report.gatewayOk;
    if (report.ok) report.stage = 'complete';
    if (root && (!hub || !hub.isAlive())) report.cleaned = cleanup(root, dataDir || path.join(root, 'data'));
  }
  return report;
}
module.exports = { gatewayEvidence, gatewayVerdict, treeMemory, hasLinkInside, eligibleCount };
if (require.main === module) main().then(report => {
  console.log(JSON.stringify(report)); process.exit(report.ok ? 0 : 1);
}, () => { console.log('{"ok":false,"stage":"driver","error":"DRIVER_FAILED"}'); process.exit(1); });
