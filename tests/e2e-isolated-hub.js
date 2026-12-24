'use strict';
// Isolated real-machine run of an installed Hub copy with the code tree under test (company test PC).
//
// Runs from the root of a checked-out source tree (the tree under test), with a plain Node:
//   node tests/e2e-isolated-hub.js --install "<installed Hub dir>" --driver tests/e2e-company-sess-stress-real.js \
//        --driver-args "--case flow --kind codeagent" --repeat 5 --out <dir>/e2e-isolated-report.json [--variant public|member]
//   node tests/e2e-isolated-hub.js --probe-route --out <file>    (only checks the company proxy line of this PC; no Hub copy)
//
// Steps: copy the installed program to a private TEMP stage -> unpack resources/app.asar with the copied exe in node
// mode (guarded) -> build the tree under test (public: make-public --no-seal; member: this tree) -> replace
// main/ core/ renderer/ scripts/ tests/ and the root entry files in the copy -> run the driver N times against the copy (each run uses its own
// TEMP data dir, account copy and its own isolation guard) -> compact report -> clean up by PID and delete the stage.
// The installed program, the running production Hub and its data directory are never written.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), http = require('http');
const { spawn, spawnSync, execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes(name);
const TREE = path.resolve(__dirname, '..');
const INSTALL = arg('--install', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'AI Hub Community'));
const EXE_NAME = arg('--exe-name', 'AI Hub Community.exe');
const VARIANT = arg('--variant', 'public');
const DRIVER = arg('--driver', 'tests/e2e-company-sess-stress-real.js');
// --driver-args-b64 carries the driver arguments through several layers of remote quoting unchanged
const DRIVER_ARGS_RAW = arg('--driver-args-b64') ? Buffer.from(arg('--driver-args-b64'), 'base64').toString('utf8') : arg('--driver-args', '--case flow --kind codeagent');
const DRIVER_ARGS = (DRIVER_ARGS_RAW.match(/"[^"]*"|\S+/g) || []).map(s => s.replace(/^"|"$/g, ''));
const REPEAT = Math.max(1, Number(arg('--repeat', '1')));
const PORT0 = Number(arg('--port', '19700'));
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), 'e2e-isolated-report.json')));
const KEEP_SHOTS = Number(arg('--keep-shots', '2'));
const RUN_TIMEOUT_MS = Number(arg('--run-timeout-min', '20')) * 60000;
const OVERLAY = ['main', 'core', 'renderer', 'scripts', 'tests'];
const ROOT_FILES = ['main.js', 'main-bootstrap.js', 'package.json'];
const PROD_DATA = new RegExp(path.join(os.homedir(), '.ai-hub-community').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i');
const NOWIN = { windowsHide: true };
const T0 = Date.now(); const secs = () => Math.round((Date.now() - T0) / 1000);
const report = { tool: 'e2e-isolated-hub', startedAt: new Date().toISOString(), tree: TREE, variant: VARIANT, install: INSTALL,
  driver: DRIVER, driverArgs: DRIVER_ARGS, repeat: REPEAT, steps: [], runs: [], guards: [], cleanup: {} };
const step = (name, extra) => { report.steps.push({ s: secs(), name, ...(extra || {}) }); console.error(`[${secs()}s] ${name}${extra ? ' ' + JSON.stringify(extra).slice(0, 300) : ''}`); };
const save = () => { try { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report)); } catch { /* best effort */ } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- process helpers (own PIDs only)
function processTable() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { ...NOWIN, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  const rows = JSON.parse(raw || '[]');
  return (Array.isArray(rows) ? rows : [rows]).map(r => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name || '', cmd: r.CommandLine || '' }));
}
function treeOf(table, root) {
  const set = new Set([root]); let grew = true;
  while (grew) { grew = false; for (const p of table) if (!set.has(p.pid) && set.has(p.ppid)) { set.add(p.pid); grew = true; } }
  return set;
}
// Only the exact PID this tool recorded is ended (no /T tree kill, no matching by command line).
function killPid(pid) { if (pid) try { execFileSync('taskkill', ['/F', '/PID', String(pid)], { ...NOWIN, stdio: 'ignore', timeout: 20000 }); } catch { /* already gone */ } }
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// ---------------------------------------------------------------- filesystem helpers
function robocopy(src, dst, extra = []) {
  const r = spawnSync('robocopy', [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1', ...extra], { ...NOWIN });
  if (r.status === null || r.status >= 8) throw new Error(`robocopy ${src} -> ${dst} failed (${r.status})`);
}
function reparsePoints(dir, out = [], depth = 0) {
  let names = []; try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const f = path.join(dir, n); let st; try { st = fs.lstatSync(f); } catch { continue; }
    if (st.isSymbolicLink()) out.push(f); else if (st.isDirectory() && depth < 40) reparsePoints(f, out, depth + 1);
  }
  return out;
}
// Delete a directory this tool created. Links are removed first without following; long paths (CLI plugin caches in
// copied account dirs) are emptied by mirroring an empty directory, which robocopy handles beyond MAX_PATH.
function removeOwnDir(dir, mustContain) {
  if (!dir || !fs.existsSync(dir)) return 'absent';
  if (!(mustContain instanceof RegExp ? mustContain.test(dir) : dir.includes(mustContain))) return 'refused';
  for (const link of reparsePoints(dir)) { try { fs.rmdirSync(link); } catch { try { fs.unlinkSync(link); } catch { /* keep */ } } }
  if (reparsePoints(dir).length) return 'refused-links';
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* fall through */ }
  if (fs.existsSync(dir)) {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-empty-'));
    spawnSync('robocopy', [empty, dir, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'], { ...NOWIN });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* reported below */ }
    try { fs.rmdirSync(empty); } catch { /* ignore */ }
  }
  return fs.existsSync(dir) ? 'left' : 'removed';
}

// ---------------------------------------------------------------- stage: copy + unpack (guarded node mode)
const UNPACK_JS = `'use strict';
// runs inside the copied Hub exe with ELECTRON_RUN_AS_NODE=1: asar-aware fs reads, original-fs writes
const fs = require('fs'), ofs = require('original-fs'), path = require('path');
process.stdout.write('NODE_MODE_OK ' + process.versions.electron + ' ' + typeof process.type + '\\n');
const [src, dst] = process.argv.slice(2); let files = 0;
(function walk(s, d) { ofs.mkdirSync(d, { recursive: true });
  for (const e of fs.readdirSync(s, { withFileTypes: true })) { const a = path.join(s, e.name), b = path.join(d, e.name);
    if (e.isDirectory()) walk(a, b); else { ofs.writeFileSync(b, fs.readFileSync(a)); files++; } } })(src, dst);
process.stdout.write('UNPACKED ' + files + '\\n');`;
async function runExeAsNode(exe, script, scriptArgs, label) {
  // The variable goes straight into the child environment (not via a shell); the child must print the node-mode marker,
  // and within 5 s it must not have spawned a renderer. Otherwise it is a full Hub: end exactly this PID and stop.
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const child = spawn(exe, [script, ...scriptArgs], { ...NOWIN, env, cwd: path.dirname(exe), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
  const exited = new Promise(r => child.on('exit', code => r(code)));
  await Promise.race([exited, new Promise(r => setTimeout(r, 5000).unref())]);
  if (child.exitCode === null) {
    const table = processTable(); const tree = treeOf(table, child.pid);
    const renderer = table.filter(p => tree.has(p.pid) && /--type=renderer/.test(p.cmd)).length;
    const prod = table.filter(p => tree.has(p.pid) && PROD_DATA.test(p.cmd)).length;
    const ok = /NODE_MODE_OK/.test(out) && !renderer && !prod;
    report.guards.push({ label, check: 'node-mode-5s', ok, renderer, prodDataInCmd: prod, marker: /NODE_MODE_OK/.test(out) });
    if (!ok) { killPid(child.pid); throw new Error(`guard: ${label} did not run in node mode (renderer=${renderer}, prodData=${prod}); ended PID ${child.pid}`); }
  }
  const code = await exited;
  const marker = /NODE_MODE_OK/.test(out);
  report.guards.push({ label, check: 'node-mode-marker', ok: marker && code === 0, code });
  if (!marker || code !== 0) throw new Error(`${label} failed (code ${code}): ${(err || out).slice(-400)}`);
  return out;
}
async function prepareStage(stage) {
  const app = path.join(stage, 'app');
  if (!fs.existsSync(path.join(INSTALL, EXE_NAME))) throw new Error('installed Hub not found: ' + INSTALL);
  robocopy(INSTALL, app);
  const exe = path.join(app, EXE_NAME), res = path.join(app, 'resources');
  step('copied install dir', { mb: Math.round(dirSize(app) / 1048576) });
  if (fs.existsSync(path.join(res, 'app.asar'))) {
    const script = path.join(stage, 'unpack-asar.js'); fs.writeFileSync(script, UNPACK_JS);
    const out = await runExeAsNode(exe, script, [path.join(res, 'app.asar'), path.join(res, 'app')], 'unpack-asar');
    fs.rmSync(path.join(res, 'app.asar'), { force: true });
    // 保留 app.asar.unpacked：更新计划按 resources/app.asar.unpacked/node_modules 认本机原生依赖（core/app-update/manifest.js currentRuntime），
    // 删掉后本机原生依赖读成空、与清单不一致，每次都被判成「要完整安装包」（12-17 计数真机第 10 项即此）。
    step('unpacked app.asar', { files: Number((out.match(/UNPACKED (\d+)/) || [])[1] || 0) });
  }
  const appDir = path.join(res, 'app');
  report.installedVersion = readJson(path.join(appDir, 'package.json')).version || null;
  return { app, exe, appDir };
}
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
function dirSize(d) { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) n += dirSize(f); else try { n += fs.statSync(f).size; } catch { /* skip */ } } return n; }
function sha256(f) { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16); } catch { return null; } }

// ---------------------------------------------------------------- tree under test -> overlay
function ensureGit() {
  // make-public reads the tree through git; a shipped snapshot has no .git, so commit it once into a throwaway repo
  if (fs.existsSync(path.join(TREE, '.git'))) return;
  const g = (...a) => spawnSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', '-c', 'core.autocrlf=false', ...a], { ...NOWIN, cwd: TREE, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const r = [g('init', '-q'), g('add', '-A'), g('commit', '-q', '--no-verify', '-m', 'snapshot')].find(x => x.status !== 0);
  if (r) throw new Error('git snapshot failed: ' + String(r.stderr || r.error || '').slice(-300));
  step('git snapshot of the shipped tree');
}
function buildTree(stage) {
  if (VARIANT === 'member') return TREE;
  ensureGit();
  const pub = path.join(stage, 'public');
  const r = spawnSync(process.execPath, [path.join(TREE, 'tools', 'public-edition', 'make-public.js'), '--ref', arg('--ref', 'HEAD'), '--out', pub, '--no-seal'],
    { ...NOWIN, cwd: TREE, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const tail = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-3).join(' | ').slice(-400);
  if (r.status !== 0) {
    // name the gate that failed (syntax, references, leaks, public audit) instead of the last lines of its JSON
    let why = tail; try { const j = JSON.parse(String(r.stdout).slice(String(r.stdout).indexOf('{')));
      why = JSON.stringify({ syntaxErrors: (j.syntaxErrors || []).slice(0, 3), unresolved: (j.unresolvedReferences || []).slice(0, 3), leaks: (j.leaks || []).slice(0, 3),
        leftoverMarkers: (j.leftoverMarkers || []).slice(0, 3), audit: j.publicAudit && !j.publicAudit.ok ? (j.publicAudit.failures || []).slice(0, 3) : undefined }).slice(0, 600); } catch { /* keep tail */ }
    throw new Error('make-public failed: ' + why);
  }
  step('make-public --no-seal', { tail: tail.slice(-160) });
  if (fs.existsSync(path.join(pub, 'core', 'sealed', 'bundle.bin'))) throw new Error('public tree unexpectedly contains core/sealed/bundle.bin');
  return pub;
}
function overlay(src, appDir) {
  for (const d of OVERLAY) {
    if (!fs.existsSync(path.join(src, d))) continue;
    fs.rmSync(path.join(appDir, d), { recursive: true, force: true });
    robocopy(path.join(src, d), path.join(appDir, d), ['/XD', 'node_modules']);
  }
  // Root entry files are part of the code under test: an old main.js with new main/ and core/ hangs at startup.
  // node_modules stays from the installed package; missing dependencies are reported below.
  report.rootDiffs = ROOT_FILES.filter(f => sha256(path.join(src, f)) !== sha256(path.join(appDir, f)));
  for (const f of ROOT_FILES) if (fs.existsSync(path.join(src, f))) fs.copyFileSync(path.join(src, f), path.join(appDir, f));
  report.testedVersion = readJson(path.join(src, 'package.json')).version || null;
  const need = Object.keys(readJson(path.join(src, 'package.json')).dependencies || {});
  report.missingDeps = need.filter(n => !fs.existsSync(path.join(appDir, 'node_modules', n)));
  step('overlaid tree', { dirs: OVERLAY, rootDiffs: report.rootDiffs, missingDeps: report.missingDeps });
}

// ---------------------------------------------------------------- CLI components from the installed Hub (Claude Code, DSH)
// An isolated Hub only trusts components under its own tools root, so the components the production Hub installed are
// copied once per round into one stage tools dir (read-only on the source) with an installed.json listing just them.
// DSH runs as `node <dir>/node_modules/@deepseek-ai/dsh/lib/bin.js`: the Hub-managed node component is copied along when
// the production Hub has one (core/cli-tools/registry.js accepts a dsh entry only with both DSH packages present).
let CLAUDE_TOOLS = null;
function copyTools(stage, ids) {
  const src = path.join(os.homedir(), '.ai-hub-community', 'tools');
  const all = readJson(path.join(src, 'installed.json')).tools || {};
  const dst = path.join(stage, 'tools'); const picked = {};
  const want = [...ids, ...(ids.includes('dsh') && all.node ? ['node'] : [])];
  for (const id of want) {
    const entry = all[id];
    if (!entry || !entry.dir) { if (id === 'node') continue; throw new Error(`no ${id} in the installed Hub components (install it in the Hub first)`); }
    robocopy(path.join(src, entry.dir), path.join(dst, entry.dir));
    const probe = id === 'dsh' ? path.join(dst, entry.dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js') : entry.bin ? path.join(dst, entry.dir, entry.bin) : path.join(dst, entry.dir);
    if (!fs.existsSync(probe)) throw new Error(`${id} component copy incomplete`);
    picked[id] = entry;
    report[id === 'claude' ? 'claude' : id === 'dsh' ? 'dsh' : 'node'] = { version: entry.version || null, bin: entry.bin || null };
  }
  fs.writeFileSync(path.join(dst, 'installed.json'), JSON.stringify({ schema: 1, tools: picked }));
  step('copied Hub components', Object.fromEntries(Object.entries(picked).map(([k, v]) => [k, v.version || null])));
  return dst;
}

// The Hub main-process log of a run that broke (e.g. the page connection closed) is the only trace of why; keep its
// last lines that mention an error or exit before the run root is deleted.
function hubLogTail(root) {
  try {
    const lines = fs.readFileSync(path.join(root, 'out', 'hub-main.log'), 'utf8').split(/\r?\n/);
    const hits = lines.filter(l => /error|exit|crash|gone|killed|quit|uncaught/i.test(l)).slice(-25);
    return (hits.length ? hits : lines.slice(-25)).join('\n').slice(-2500);
  } catch { return undefined; }
}

// ---------------------------------------------------------------- driver runs
async function runDriver(i, exe, appDir, stage) {
  // a copied package that updated itself would put app.asar back and silently test the old code
  if (fs.existsSync(path.join(path.dirname(appDir), 'app.asar'))) throw new Error('app.asar reappeared in the stage copy before run ' + (i + 1));
  const rootFile = path.join(stage, `driver-root-${i}.txt`);
  // 固定调试端口被占（孤儿 serve 继承了监听句柄，#563）就换空端口，并把占用者写进报告。
  const portPick = await require('./helpers/port-guard').pickPort(PORT0 + i);
  if (portPick.switched) console.warn(`[e2e-isolated] 端口 ${portPick.from} 被占，改用 ${portPick.port}：${JSON.stringify(portPick.occupant)}`);
  const args = [path.join(TREE, DRIVER), '--exe', exe, '--entry', appDir, '--port', String(portPick.port), '--root-file', rootFile, ...DRIVER_ARGS,
    ...(CLAUDE_TOOLS ? ['--claude-tools', CLAUDE_TOOLS] : [])];
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  // the shipped tree carries no node_modules: the driver's few modules (ws) resolve from the copied program
  if (!fs.existsSync(path.join(TREE, 'node_modules', 'ws'))) env.NODE_PATH = [path.join(appDir, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
  const t = Date.now();
  const child = spawn(process.execPath, args, { ...NOWIN, cwd: TREE, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = ''; const keep = d => { tail = (tail + d).slice(-4000); };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  // the run timeout must be cleared: a pending 20-min timer kept this process alive after the last run, and the remote
  // runner only reports back when the process exits (12-01: 37 min per round, ~20 of them waiting on that timer)
  let timer = null;
  const code = await Promise.race([new Promise(r => child.on('exit', r)), new Promise(r => { timer = setTimeout(() => r('timeout'), RUN_TIMEOUT_MS); })]);
  clearTimeout(timer);
  if (code === 'timeout') killPid(child.pid);
  const root = fs.existsSync(rootFile) ? fs.readFileSync(rootFile, 'utf8').trim() : '';
  const rep = root ? readJson(path.join(root, 'out', 'report.json')) : {};
  // 用真实登录目录时的收尾证据（删除清单、目录差异、跳过的模型）：测试根马上要删，先收进报告。
  // 走共用入口 finish 的在 login-evidence.json；自己收尾的旧驱动写在 report.json 的这几个字段里。
  const own = root ? readJson(path.join(root, 'login-evidence.json')) : {};
  const loginDir = Object.keys(own).length ? own : rep.dirDiff || rep.removedOwnRecords
    ? { removed: rep.removedOwnRecords, dirDiff: rep.dirDiff, settingsFail: rep.settingsFail } : undefined;
  if (loginDir && !loginDir.skippedModels && root) loginDir.skippedModels = require('./helpers/codeagent-login-dir').skippedModelPicks(path.join(root, 'data'));
  // leftovers: Hub PIDs the driver recorded (and their trees) must be gone; end them by PID if not
  const leftovers = (rep.pids || []).filter(alive);
  leftovers.forEach(killPid);
  // 驱动超时被强杀、或自己没收尾时：按这一轮隔离数据目录里登记的 serve token 再收一遍（#567 P2-2，按 token 零误杀）
  const pidTree = require('./helpers/pid-tree');
  const tokenReap = root && process.platform === 'win32' ? pidTree.findTokenRegistries(root).map(dir => pidTree.reapServeTokens(dir, { treeRoot: TREE })).filter(r => r.tokens) : [];
  const shots = (rep.screenshots || []).filter(f => fs.existsSync(f));
  const keepShots = [];
  if (shots.length && (i < KEEP_SHOTS || rep.passed === false)) {
    const dir = path.join(path.dirname(OUT), 'shots'); fs.mkdirSync(dir, { recursive: true });
    for (const f of shots.slice(-3)) { const to = path.join(dir, `run${i + 1}-${path.basename(f)}`); fs.copyFileSync(f, to); keepShots.push(to); }
  }
  const run = { i: i + 1, code, ms: Date.now() - t, passed: code === 0 && rep.passed === true, hubVersion: rep.hubVersion || null,
    checks: (rep.checks || []).map(c => ({ name: c.name, ok: c.ok, ...(c.ok ? {} : { detail: JSON.stringify(c.detail || '').slice(0, 300) }) })),
    error: rep.error || null, errorLogTail: rep.errorLogTail ? rep.errorLogTail.slice(-1500) : (rep.error ? hubLogTail(root) : undefined), realCacUnchanged: rep.realCacUnchanged ?? null, realCacEvents: (rep.realCacEvents || []).length,
    ...(loginDir ? { loginDir } : {}), leftoverPids: leftovers.length, shots: keepShots, tail: rep.checks ? undefined : tail.slice(-800),
    // drivers that record samples (A/B and path drivers) report per-scenario counts; a failed sample fails the run
    samples: rep.summary && typeof rep.summary === 'object' && Array.isArray(rep.samples) ? rep.summary : undefined,
    ...(portPick.switched ? { portSwitch: { from: portPick.from, to: portPick.port, occupant: portPick.occupant } } : {}),
    ...(tokenReap.length ? { serveTokenReap: tokenReap } : {}) };
  if (run.samples && Object.values(run.samples).some(v => v && v.ok < v.n)) run.passed = false;
  run.rootCleanup = removeOwnDir(root, /[\\/]hub(sess|acp)-/);
  report.runs.push(run); save();
  step(`run ${i + 1}/${REPEAT}`, { passed: run.passed, ok: run.checks.filter(c => c.ok).length, total: run.checks.length, ms: run.ms });
}

// ---------------------------------------------------------------- company proxy line probe (no Hub copy)
async function probeRoute() {
  const home = os.homedir();
  const ep = readJson(path.join(home, '.ai-hub-community', 'company-model-proxy', 'endpoint.json'));
  const r = { endpointFile: !!ep.port, port: ep.port || null };
  if (ep.port) {
    const get = (p, headers = {}) => new Promise(res => { const q = http.get({ host: '127.0.0.1', port: ep.port, path: p, timeout: 5000, headers }, s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => res({ status: s.statusCode, len: b.length, body: b.slice(0, 200) })); }); q.on('timeout', () => q.destroy(new Error('timeout'))); q.on('error', e => res({ status: 0, err: e.message })); });
    const noKey = await get('/v1/models');
    const withKey = await get('/v1/models', { Authorization: `Bearer ${ep.key}.e2eprobe`, 'x-api-key': `${ep.key}.e2eprobe` });
    r.listening = noKey.status > 0;
    r.noKeyStatus = noKey.status;
    r.withKeyStatus = withKey.status;
    try { r.models = (JSON.parse(withKey.body.length >= 200 ? '{}' : withKey.body).data || []).map(m => m.id).slice(0, 8); } catch { r.models = null; }
    r.modelsBodyHead = withKey.status === 200 ? withKey.body.replace(/"[A-Za-z0-9]{32,}"/g, '"***"').slice(0, 160) : undefined;
  }
  const which = cmd => { const x = spawnSync('where.exe', [cmd], { ...NOWIN, encoding: 'utf8' }); return x.status === 0 ? x.stdout.trim().split(/\r?\n/)[0] : null; };
  r.cli = { claude: which('claude'), codeagent: which('codeagent'), dsh: which('dsh') };
  r.hubTools = (() => { try { return Object.keys(readJson(path.join(home, '.ai-hub-community', 'tools', 'installed.json')).tools || {}); } catch { return []; } })();
  r.dshToolDir = fs.existsSync(path.join(home, '.ai-hub-community', 'tools', 'dsh'));
  return r;
}

// ---------------------------------------------------------------- one run per PC
// Two runs at once share ports and the account's per-minute model quota, so both produce failures that look like
// regressions (12-01: a resent shipment started a second run). The lock records its holder PID; a dead holder is cleared.
const LOCK = path.join(os.tmpdir(), 'e2e-isolated-hub.lock');
function takeLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), tree: TREE }), { flag: 'wx' }); return; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const held = readJson(LOCK);
      if (held.pid && alive(held.pid)) throw new Error(`another isolated run is in progress (pid ${held.pid}, since ${held.at}); not starting a second one`);
      fs.rmSync(LOCK, { force: true });
    }
  }
  throw new Error('could not take the run lock ' + LOCK);
}
const dropLock = () => { try { if (readJson(LOCK).pid === process.pid) fs.rmSync(LOCK, { force: true }); } catch { /* ignore */ } };

// ---------------------------------------------------------------- main
(async () => {
  let stage = null;
  try {
    if (!flag('--probe-route')) takeLock();
    if (flag('--probe-route')) { report.route = await probeRoute(); report.wrapperOk = true; return; }
    stage = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-iso-')));
    report.stage = stage;
    const { exe, appDir } = await prepareStage(stage);
    overlay(buildTree(stage), appDir);
    const toolIds = [...(flag('--with-claude') ? ['claude'] : []), ...(flag('--with-dsh') ? ['dsh'] : [])];
    if (toolIds.length) CLAUDE_TOOLS = copyTools(stage, toolIds);
    for (let i = 0; i < REPEAT; i++) await runDriver(i, exe, appDir, stage);
    const n = report.runs.length;
    report.summary = { runs: n, passed: report.runs.filter(r => r.passed).length,
      perCheck: Object.entries(report.runs.flatMap(r => r.checks).reduce((m, c) => { (m[c.name] = m[c.name] || [0, 0])[c.ok ? 0 : 1]++; return m; }, {})).map(([name, [ok, bad]]) => ({ name, ok, bad })) };
    report.wrapperOk = true;
  } catch (e) {
    report.wrapperOk = false; report.error = String(e && e.stack || e).split('\n').slice(0, 3).join(' | ');
  } finally {
    if (stage) report.cleanup.stage = removeOwnDir(stage, 'hubh-iso-');
    dropLock();
    // Remote callers may see only the compact JSON. Keep both verdicts in sync with the exit code.
    report.ok = report.wrapperOk && (flag('--probe-route') ||
      (report.summary.runs > 0 && report.summary.passed === report.summary.runs));
    report.elapsedS = secs(); save();
    const compact = { tool: report.tool, ok: report.ok, wrapperOk: report.wrapperOk, error: report.error, variant: VARIANT, installedVersion: report.installedVersion, testedVersion: report.testedVersion,
      rootDiffs: report.rootDiffs, missingDeps: report.missingDeps, claude: report.claude, dsh: report.dsh, guards: report.guards.map(g => `${g.label}:${g.check}:${g.ok}`), passed: report.summary ? `${report.summary.passed}/${report.summary.runs}` : null,
      route: report.route, runs: report.runs.map(r => ({ i: r.i, passed: r.passed, ok: r.checks.filter(c => c.ok).length, n: r.checks.length, s: Math.round(r.ms / 1000), left: r.leftoverPids, ...(r.loginDir ? { loginDir: { removed: (r.loginDir.removed || []).length, fatal: (r.loginDir.fatal || r.loginDir.dirDiff?.fail || []).length, skippedModels: (r.loginDir.skippedModels || []).length } } : {}), ...(r.samples ? { samples: r.samples } : {}) })),
      cleanup: report.cleanup, out: OUT, elapsedS: report.elapsedS };
    // exit as soon as the line is written: any handle left behind (a child's pipe, a timer) must not hold the remote slot
    process.stdout.write(JSON.stringify(compact) + '\n', () => process.exit(report.ok ? 0 : 1));
  }
})();
