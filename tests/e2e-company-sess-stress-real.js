'use strict';
// 真机压测：会话与低开销模式（2026-11-28）。在装有公司 CodeAgent 的电脑上，用真实 CLI 和个人账号副本跑隔离 Hub：
//   --case mem   原生（PTY）与 CodeAgent-Lite（共享 serve）各开 N 个会话，量进程树工作集与私有内存；
//   --case flow  前台卡片回答 → 切后台看真终端 → 后台再问 → 切回前台；长回答中途停止；Hub 重启后历史还在。
// 隔离数据目录、隐藏窗口；个人账号配置复制进临时目录使用，真实 ~/.cac 只读（结束时核对哈希）。
//   <Hub 程序> 以 ELECTRON_RUN_AS_NODE=1 运行：
//   node tests/e2e-company-sess-stress-real.js --exe <AI Hub Community.exe> --case mem --mode pty|lite --ns 1,3,5 [--warm] [--port 19600]
//   node tests/e2e-company-sess-stress-real.js --exe <AI Hub Community.exe> --case flow --kind codeagent|codeagent-lite [--port 19601]
//   --kind claude --run-mode pty|serve [--claude-tools <dir>]（2026-12-01）：Claude Code 走公司反代线路；serve 即旧卡片试点（stream-json）。
//     隔离数据目录写 providers.claude.backend=proxy（隔离 Hub 自起反代，账号用上面复制的 CodeAgent 账号）；Claude 配置目录放临时目录；
//     --claude-tools 指向一份 Hub 组件目录（含 installed.json）的副本，隔离 Hub 默认只认自己数据目录下的组件。
//   --case paths --kind claude [--structured] [--paths p1,...]：设计 v2 §7 的 7 条真实路径（见 casePaths）。
//   --case backstop [--rounds 2] [--tool-secs 100] [--baseline]：卡片模式长任务里在后台终端按停止，卡片不断流、不误报（见 caseBackstop）。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE; // 本脚本借 Hub 程序当 Node 跑，拉起的 Hub 不能继承
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes(name);
const exe = arg('--exe');
const caseName = arg('--case', 'mem');
const port = Number(arg('--port', '19600'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-' + caseName + '-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = p => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
const READY = /Anything I can assist you with|bypass permissions on \(/;
// Claude Code TUI 底栏（core/terminal-runtime-state.js 同口径）
const CLAUDE_READY = /bypass permissions on|\? for shortcuts|shift\+tab to cycle|(manual|plan|auto) mode on|accept edits on/;
const KIND = arg('--kind', 'codeagent'), RUN_MODE = arg('--run-mode', null);
const IS_CLAUDE = KIND === 'claude', CLAUDE_CARD = IS_CLAUDE && RUN_MODE === 'serve';
const out = path.join(root, 'out'), cac = path.join(root, 'cac-home', '.cac'), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
const claudeDir = path.join(root, 'claude');
const report = { case: caseName, argv, startedAt: new Date().toISOString(), root, exe, checks: [], screenshots: [], timeline: [], passed: false };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
let hub, c;
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
  const file = path.join(out, name + '.jpg'); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); log('截图 ' + name);
};
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};
const ipc = (channel, args) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)}, ${j(args)})`);
const screenText = async sid => String(await ipc('debug:get-session-buffer', sid).catch(() => '') || '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
const overlayText = () => c.eval(`(document.querySelector('#msg-overlay')?.innerText || '')`).catch(() => '');

// ---------- --clip-image：剪贴板里放一张大图再发（2026-11-29 群聊消息被 CodeAgent 连同剪贴板截图提交、模型拒收） ----------
// 公司这台是用户正在使用的桌面：每轮发送前用 tests/helpers/clipboard-guard.ps1 把用户剪贴板逐格式备份到磁盘，放一张大图；
// 发完几秒（CodeAgent 读剪贴板只发生在粘贴那一刻）立刻还原并逐格式核对。只在剪贴板仍是测试的图（或被清空）时才还原，
// 期间用户自己复制了别的就不覆盖。图仿照从浏览器复制的截图：2800×2800、PNG + 位图两种格式、块状随机像素（PNG 约几 MB）。
const CLIP_MARK = 'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ';
const CLIP_GUARD = path.join(__dirname, 'helpers', 'clipboard-guard.ps1');
const clipPs = (script, args = []) => execFileSync('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  ...(args.length ? ['-File', script, ...args] : ['-Command', script])], { windowsHide: true, encoding: 'utf8', timeout: 90000 }).trim();
let clipDir = '', clipRound = 0;
report.clipRounds = [];
function clipSetImage() {
  clipRestore(); // 上一轮若还没还原，先还原
  clipRound += 1;
  clipDir = path.join(root, 'clip-backup-' + clipRound);
  const r = clipPs(CLIP_GUARD, ['backup', clipDir]);
  if (!/^BACKED-UP/.test(r)) throw Error('剪贴板无法原样备份，不用 --clip-image：' + r);
  clipPs(CLIP_MARK + '$w = 2800; $s = 350; $small = New-Object System.Drawing.Bitmap $s, $s, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb); '
    + '$d = $small.LockBits((New-Object System.Drawing.Rectangle 0, 0, $s, $s), [System.Drawing.Imaging.ImageLockMode]::WriteOnly, $small.PixelFormat); '
    + '$n = $d.Stride * $s; $buf = New-Object byte[] $n; (New-Object System.Random 7).NextBytes($buf); [System.Runtime.InteropServices.Marshal]::Copy($buf, 0, $d.Scan0, $n); $small.UnlockBits($d); '
    + '$b = New-Object System.Drawing.Bitmap $w, $w, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $g = [System.Drawing.Graphics]::FromImage($b); '
    + '$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor; $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half; $g.DrawImage($small, 0, 0, $w, $w); $g.Dispose(); '
    + 'for ($x = 0; $x -lt 8; $x++) { $b.SetPixel($x, 0, [System.Drawing.Color]::FromArgb(255, 17, 34, 51)) }; '
    + '$ms = New-Object System.IO.MemoryStream; $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $o = New-Object System.Windows.Forms.DataObject; '
    + '$o.SetData("PNG", $false, $ms); $o.SetData([System.Windows.Forms.DataFormats]::Bitmap, $true, $b); [System.Windows.Forms.Clipboard]::SetDataObject($o, $true, 10, 100); "SET png=" + $ms.Length');
  report.clipRounds.push({ round: clipRound, backup: r, setAt: new Date().toISOString() });
}
const clipIsOurs = () => { try { return clipPs(CLIP_MARK + '$i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i -and $i.Width -eq 2800 -and $i.Height -eq 2800 -and $i.GetPixel(3, 0).B -eq 51 -and $i.GetPixel(3, 0).R -eq 17) { "OURS" } else { "OTHER" }') === 'OURS'; } catch { return null; } };
function clipRestore() {
  if (!clipDir) return;
  const row = report.clipRounds[report.clipRounds.length - 1] || {};
  try {
    const empty = clipPs(CLIP_MARK + '$d = [System.Windows.Forms.Clipboard]::GetDataObject(); if (-not $d -or -not @($d.GetFormats($false)).Count) { "EMPTY" } else { "HAS" }') === 'EMPTY';
    if (empty || clipIsOurs()) { row.restore = clipPs(CLIP_GUARD, ['restore', clipDir]); row.verify = clipPs(CLIP_GUARD, ['verify', clipDir]); }
    else row.restore = 'SKIPPED 剪贴板已不是测试放的图（用户期间复制了别的），不覆盖';
  } catch (e) { row.restore = 'ERROR ' + String(e.message || e).slice(0, 200); }
  row.restoredAt = new Date().toISOString();
  // 备份里是用户剪贴板的原样内容：还原核对完就删，不留在磁盘上。
  if (/^VERIFIED/.test(row.verify || '')) { try { fs.rmSync(clipDir, { recursive: true, force: true }); } catch {} }
  report.clipRestore = row.restore; report.clipVerify = row.verify;
  clipDir = '';
}
// 发送后看终端里有没有图片占位符（CodeAgent 读了剪贴板图片就会在输入里插「[Image #N]」）。
const imagePlaceholders = async sid => (String(await screenText(sid).catch(() => '')).match(/\[Image\s*#?\d+\]/gi) || []).length;

function prepare() {
  for (const d of [out, cac, dataDir, work]) fs.mkdirSync(d, { recursive: true });
  const real = path.join(os.homedir(), '.cac');
  report.realCacSettingsHash = hash(path.join(real, 'settings.json'));
  report.realCacCredHash = hash(path.join(real, '.credentials.json'));
  report.realCacFieldsBefore = cacFields();
  watchRealCac();
  for (const name of fs.readdirSync(real)) {
    const src = path.join(real, name);
    if (!fs.statSync(src).isFile()) continue;
    if (/^history\.jsonl$|\.log$|\.bak|hub-backup|\.(cjs|html)$|^build-asar/i.test(name)) continue;
    if (fs.statSync(src).size > 2 * 1024 * 1024) continue;
    fs.copyFileSync(src, path.join(cac, name));
  }
  // 根下的 ~/.cac.json 一并复制到副本目录旁：CodeAgent 新版模型清单（enterpriseModelOptionsCacheV3_5）只存在那里，
  // Hub 对 *.cac 目录会读它的同级 .cac.json。只复制目录时只剩 ~/.cac/.cac.json 里的旧清单，压测里默认模型被误判「不在清单」（A-08 附带）。
  try { fs.copyFileSync(path.join(os.homedir(), '.cac.json'), path.join(path.dirname(cac), '.cac.json')); } catch { /* 没有就算了 */ }
  if (IS_CLAUDE) {
    // 只在临时目录里：Claude 配置目录（跳过首启引导）+ 隔离数据目录的 Claude 线路设为公司反代
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, '.claude.json'), j({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
    // --claude-model：反代里指定模型（对照组用同一个；慢模型会把 180 秒等待变成超时噪声）
    fs.writeFileSync(path.join(dataDir, 'config.json'), j({ providers: { claude: { backend: 'proxy', ...(arg('--claude-model') ? { model: arg('--claude-model') } : {}) } } }));
    report.claudeTools = arg('--claude-tools') || null;
  }
}

// ---------- 进程与内存 ----------
function processTable() {
  const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CreationDate,CommandLine | ConvertTo-Json -Compress -Depth 2";
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  return JSON.parse(raw).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, ws: Number(p.WorkingSetSize) || 0, priv: Number(p.PrivatePageCount) || 0, cmd: p.CommandLine || '', created: Number((/\d+/.exec(String(p.CreationDate || '')) || [0])[0]) }));
}
let baselinePids = new Set();

// ---------- 真实 ~/.cac/settings.json 看护：只记字段名和短哈希，不记内容 ----------
// 公司机上会改它的不止隔离实例：生产 Hub 的 CodeAgent 会话、别的任务直接跑的 codeagentcli（不带 --config-dir 就用 ~/.cac）。
// 每次修改时间变了，记下哪些字段变了、当时有哪些 CodeAgent 进程用着真实目录、是不是本隔离 Hub 进程树里的。
const realCacDir = path.join(os.homedir(), '.cac');
function cacFields() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(realCacDir, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Object.fromEntries(Object.keys(v).map(k => [k, crypto.createHash('sha256').update(j(v[k])).digest('hex').slice(0, 10)]));
  } catch { return null; }
}
const changedKeys = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter(k => (a || {})[k] !== (b || {})[k]);
function treeOf(table, rootPid) {
  const byParent = new Map(); for (const p of table) { if (!byParent.has(p.ppid)) byParent.set(p.ppid, []); byParent.get(p.ppid).push(p); }
  const created = new Map(table.map(p => [p.pid, p.created])); const seen = new Set([rootPid]); const stack = [rootPid];
  while (stack.length) { const pid = stack.pop(); for (const k of byParent.get(pid) || []) { if (seen.has(k.pid) || (k.created && created.get(pid) && k.created < created.get(pid))) continue; seen.add(k.pid); stack.push(k.pid); } }
  return seen;
}
// 用真实 ~/.cac 的 CodeAgent 进程：命令行写了 --config-dir <真实目录>，或者没写 --config-dir（落到默认 ~/.cac；本 Hub 的会话靠环境变量指向临时目录，单列 mineNoFlag）。
function realCacUsers(table) {
  const mine = hub && hub.pid ? treeOf(table, hub.pid) : new Set();
  const realLower = realCacDir.toLowerCase();
  return table.filter(p => /^codeagent/i.test(p.name)).map(p => {
    const m = /--config-dir\s+"?([^"\s]+)/i.exec(p.cmd); const dir = m ? m[1].toLowerCase().replace(/[\\/]+$/, '') : '';
    const real = m ? (dir === realLower || dir.endsWith('\\.cac') && !dir.includes('hubsess-')) : null;
    const isMine = mine.has(p.pid);
    const parent = table.find(x => x.pid === p.ppid);
    // 本 Hub 自己的进程多记父进程和命令行开头（用户目录换成 ~，不含凭据），用来定位是谁起了用真实目录的 CodeAgent。
    const brief = s => String(s || '').split(os.homedir()).join('~').replace(/--token\s+\S+/g, '--token ***').slice(0, 200);
    return { pid: p.pid, created: p.created ? new Date(p.created).toISOString().slice(11, 19) : '', mine: isMine, flag: m ? (real ? 'real' : 'other') : 'none', serve: / serve /.test(p.cmd),
      ...(isMine ? { ppid: p.ppid, parent: parent ? parent.name : '', parentCmd: parent ? brief(parent.cmd) : '', cmd: brief(p.cmd) } : {}) };
  }).filter(p => p.flag !== 'other' || p.mine);
}
// 起隔离 Hub 后 5 秒核一次（2026-11-28 公司真机：某隔离副本误用生产数据目录和生产 Hub 同跑约 28 分钟）：
// 它和子进程的命令行里出现生产数据目录、或主进程没带隔离的 --user-data-dir，就只结束这一个核实过的主进程 PID，报错退出。
const PROD_DATA = /AppData\\Roaming\\ai-hub-community|\\\.ai-hub-community(\\|"|\s|$)/i;
async function guardIsolatedHub(pid) {
  await sleep(5000);
  const table = processTable();
  const self = table.find(p => p.pid === pid);
  const tree = treeOf(table, pid);
  const bad = table.filter(p => tree.has(p.pid) && PROD_DATA.test(p.cmd)).map(p => ({ pid: p.pid, name: p.name }));
  const isolatedUserData = !!self && self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  if (self && !bad.length && isolatedUserData) { log('隔离守卫通过', { pid }); return; }
  if (self && /AI Hub Community\.exe$/i.test(self.name)) { try { process.kill(pid); } catch {} }
  hub = null;
  throw Error('隔离守卫：' + (!self ? '隔离 Hub 5 秒内已退出' : bad.length ? '命令行出现生产数据目录 ' + j(bad) : '主进程没带隔离的 --user-data-dir') + '，已结束 PID ' + pid);
}
function watchRealCac() {
  report.realCacEvents = [];
  let last = (() => { try { return fs.statSync(path.join(realCacDir, 'settings.json')).mtimeMs; } catch { return 0; } })();
  let fields = report.realCacFieldsBefore;
  // 只在修改时间变化时取进程会漏掉「用了真实目录但没写文件」的进程（locate1 实测）：每 6 秒另抽一次本 Hub 的 CodeAgent 进程。
  report.mineCodeagent = {};
  let tick = 0;
  const sampleMine = () => {
    if (!hub || !hub.pid) return;
    let table; try { table = processTable(); } catch { return; }
    const byPid = new Map(table.map(p => [p.pid, p]));
    for (const u of realCacUsers(table).filter(x => x.mine)) {
      if (report.mineCodeagent[u.pid]) continue;
      const chain = []; for (let cur = byPid.get(u.ppid), n = 0; cur && cur.pid !== hub.pid && n < 6; cur = byPid.get(cur.ppid), n++) chain.push(cur.name + ':' + String(cur.cmd || '').split(os.homedir()).join('~').replace(/--token\s+\S+/g, '--token ***').slice(0, 160));
      report.mineCodeagent[u.pid] = { ...u, chain };
      if (u.flag === 'real') log('本 Hub 进程树里出现用真实 ~/.cac 的 CodeAgent', report.mineCodeagent[u.pid]);
    }
  };
  const timer = setInterval(() => {
    if (++tick % 2 === 0) sampleMine();
    let m = 0; try { m = fs.statSync(path.join(realCacDir, 'settings.json')).mtimeMs; } catch {}
    if (m === last) return;
    last = m;
    const now = cacFields(); const keys = changedKeys(fields, now); fields = now;
    let users = []; try { users = realCacUsers(processTable()); } catch (error) { users = [{ error: String(error.message || error) }]; }
    if (report.realCacEvents.length < 30) report.realCacEvents.push({ mtime: new Date(m).toISOString(), changedKeys: keys, users });
    log('真实 ~/.cac/settings.json 修改时间变了', { changedKeys: keys, mineWriters: users.filter(u => u.mine && u.flag !== 'none').length, others: users.filter(u => !u.mine).length });
  }, 3000);
  timer.unref();
}
// 口径：Hub 主进程起算的整棵进程树（含 Electron 自身、PTY 外壳、CodeAgent CLI/serve 及其子进程），
// 另加「脱离父进程、但命令行里带本次测试根目录或测试账号目录」的新进程（serve 收不到的 bun / MCP 子进程）。
function measure(label) {
  const table = processTable();
  const byParent = new Map();
  for (const p of table) { if (!byParent.has(p.ppid)) byParent.set(p.ppid, []); byParent.get(p.ppid).push(p); }
  const tree = []; const seen = new Set(); const stack = [hub.pid];
  // 防 PID 复用：子进程必须比父进程晚创建，否则是别人家的进程碰巧挂在一个被复用的号码下（memLite2 曾把另一套 Hub 算进来）。
  const createdOf = new Map(table.map(p => [p.pid, p.created]));
  while (stack.length) { const pid = stack.pop(); for (const k of byParent.get(pid) || []) { if (seen.has(k.pid)) continue; if (k.created && createdOf.get(pid) && k.created < createdOf.get(pid)) continue; seen.add(k.pid); tree.push(k); stack.push(k.pid); } }
  const self = table.find(p => p.pid === hub.pid); if (self) tree.unshift(self);
  const rootLower = root.toLowerCase();
  const orphans = table.filter(p => !seen.has(p.pid) && p.pid !== hub.pid && !baselinePids.has(p.pid) && p.cmd.toLowerCase().includes(rootLower));
  const isHub = p => /^AI Hub Community\.exe$/i.test(p.name);
  const sum = (list, key) => Math.round(list.reduce((a, p) => a + p[key], 0) / 1048576);
  const agents = [...tree.filter(p => !isHub(p)), ...orphans];
  const m = {
    label, at: Math.round((Date.now() - t0) / 1000),
    totalWsMB: sum([...tree, ...orphans], 'ws'), totalPrivMB: sum([...tree, ...orphans], 'priv'),
    hubWsMB: sum(tree.filter(isHub), 'ws'), hubPrivMB: sum(tree.filter(isHub), 'priv'),
    agentWsMB: sum(agents, 'ws'), agentPrivMB: sum(agents, 'priv'),
    count: tree.length + orphans.length, orphanCount: orphans.length,
    byName: Object.entries([...tree, ...orphans].reduce((a, p) => { const k = p.name; a[k] = a[k] || { n: 0, wsMB: 0 }; a[k].n++; a[k].wsMB += p.ws / 1048576; return a; }, {})).map(([k, v]) => ({ name: k, n: v.n, wsMB: Math.round(v.wsMB) })),
  };
  log('内存 ' + label, m);
  (report.memory ||= []).push(m);
  return m;
}

// ---------- 建会话（真实点击启动中心） ----------
async function createSession(kind, runMode = null) {
  const before = new Set(await c.eval('[...sessions.keys()]'));
  await c.eval('window.WorkspaceController?.openNewSessionModal?.({})');
  await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width > 0`, '新建会话表单', 30000);
  await sleep(600);
  await until(`!!document.querySelector('.new-session-option[data-kind="${kind}"]')`, '框架按钮 ' + kind, 20000);
  await click(`.new-session-option[data-kind="${kind}"]`);
  await sleep(500);
  if (runMode) {
    // 启动中心「运行方式」下拉（Claude：pty 终端 / serve 卡片试点）；选不了就报错，不悄悄退回别的方式
    let rm = null;
    for (const end = Date.now() + 15000; Date.now() < end; await sleep(500)) {
      rm = await c.eval(`(() => { const f = document.getElementById('new-session-run-mode-field'), s = document.getElementById('new-session-run-mode');
        if (!s || !f || f.hidden) return { visible: false };
        if (s.value !== ${j(runMode)}) { s.value = ${j(runMode)}; s.dispatchEvent(new Event('change', { bubbles: true })); }
        return { visible: true, options: [...s.options].map(o => o.value), value: s.value }; })()`).catch(() => ({ visible: false }));
      if (rm.visible && rm.value === runMode) break;
    }
    await sleep(1500);
    report.runModeField = rm; log('运行方式下拉', rm);
    if (!rm || !rm.visible || rm.value !== runMode) throw Object.assign(Error('启动中心选不了运行方式 ' + runMode), { ui: rm });
  }
  const pressed = await c.eval(`document.querySelector('.new-session-option[data-kind="${kind}"]')?.getAttribute('aria-pressed')`);
  await click('#new-session-submit');
  const t = Date.now(); let sid = null; let switched = null;
  while (!sid && Date.now() - t < 240000) {
    sid = (await c.eval('[...sessions.keys()]')).find(id => !before.has(id));
    if (!sid) {
      const confirm = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0);
        if (!b) return null; b.setAttribute('data-e2e-switch', '1'); const box = b.closest('[role=dialog], .modal, .dialog, section, div');
        return (box?.parentElement?.innerText || box?.innerText || '').replace(/\\s+/g, ' ').slice(0, 500); })()`).catch(() => null);
      if (confirm) { switched = confirm; log('模型确认弹窗', confirm); if (!report.modelSwitchShot) { report.modelSwitchShot = true; await shot('model-confirm'); } await click('[data-e2e-switch="1"]'); }
      await sleep(1000);
    }
  }
  const ms = Date.now() - t;
  if (!sid) {
    const ui = await c.eval(`(() => { const vis = e => e && e.getBoundingClientRect().width > 0; return { modal: [...document.querySelectorAll('.modal, [role=dialog], #new-session-modal')].filter(vis).map(e => e.innerText.replace(/\\s+/g, ' ').slice(0, 800)),
      alerts: [...document.querySelectorAll('[role=alert], .toast, .error, .new-session-error')].filter(vis).map(e => e.innerText.trim()).slice(0, 8) }; })()`).catch(e => String(e));
    throw Object.assign(Error('会话没建出：' + kind), { ui });
  }
  const info = await c.eval(`(() => { const s = sessions.get(${j(sid)}); return s && { kind: s.kind, runMode: s.codeagentRunMode || null, runtimeBackend: s.runtimeBackend || null, model: s.model || s.launchModel || null,
    cardRunMode: s.cardRunMode || null, agentRuntime: s.agentRuntime || null, channelPrimary: s.channelPrimary || null }; })()`);
  log('会话建出 ' + kind, { sid, ms, pressed, info, switched: !!switched });
  return { sid, ms, info, switched };
}
// --send-delay-s：就绪后再等几秒才发第一句（区分「用户就绪后立刻打字」与「等启动选模型做完」两种情形）。
const sendDelayMs = Number(arg('--send-delay-s', '0')) * 1000;
async function waitPtyReady(sid, ms = 240000) {
  const end = Date.now() + ms;
  const re = IS_CLAUDE ? CLAUDE_READY : READY;
  while (Date.now() < end) { if (re.test(await screenText(sid))) { if (sendDelayMs) await sleep(sendDelayMs); return true; } await sleep(1500); }
  return false;
}
async function waitCardIdle(sid, ms = 120000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await c.eval(`(() => { const s = sessions.get(${j(sid)}); const r = s && (s.nativeRuntime || s.cliRuntime); return !!s && s.status !== 'dormant' && !!r && r.connection === 'connected' && ['idle', 'completed'].includes(r.state); })()`).catch(() => false)) return true;
    await sleep(1000);
  }
  return false;
}
const waitSessionReady = (sid, info, ms) => CLAUDE_CARD ? waitCardIdle(sid, ms) : info.runMode === 'serve' ? Promise.resolve(true) : waitPtyReady(sid, ms);
// --no-view-switch：像用户一样直接在当前界面的输入框里打字，不额外切会话/切卡片视图（切视图会让终端改尺寸、CLI 整屏重画）。
const noViewSwitch = flag('--no-view-switch');
// keepView：保持当前视图（例如停在「后台」真终端时直接在输入条里发），不切会话、不切卡片。
async function sendText(sid, text, { keepView = false } = {}) {
  const stay = keepView || noViewSwitch;
  if (!stay || !(await c.eval(`activeSessionId === ${j(sid)}`).catch(() => false))) { await c.eval(`selectSession(${j(sid)})`); await sleep(600); }
  if (!stay) await c.eval(`typeof applyViewMode === 'function' && applyViewMode('card')`).catch(() => {});
  const box = `.floating-input-bar[data-session-id="${sid}"] .floating-input-box`;
  await until(`!!document.querySelector(${j(box)})`, '输入框', 30000);
  await click(box);
  await c.send('Input.insertText', { text });
  await sleep(300);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
async function waitOverlay(sid, re, ms = 180000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { await c.eval(`activeSessionId === ${j(sid)} || selectSession(${j(sid)})`).catch(() => {}); if (re.test(await overlayText())) return true; await sleep(1500); }
  // 没等到：记下界面提示与终端尾部，便于定位（不含截图）。
  const alerts = await c.eval(`[...document.querySelectorAll('[role=alert], .toast, .error')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.trim()).slice(0, 5)`).catch(() => []);
  log('没等到回答', { alerts, screenTail: (await screenText(sid)).replace(/[ \t]+\n/g, '\n').slice(-600) });
  return false;
}

async function bootHub(tag) {
  // WeLink 用假桩（未登录），不碰本机真实的 WeLink 登录。
  const welinkStub = path.join(root, 'welink-cli-stub.js');
  if (!fs.existsSync(welinkStub)) fs.writeFileSync(welinkStub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'sess ' + tag, executablePath: exe,
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      AI_HUB_CODEAGENT_CONFIG_DIR: cac, CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      // --real-update：走真实用户的更新源（内源），只给 update 用例用；其他用例一律给不可达的源，防隔离副本自升级。
      ...(flag('--real-update') ? {} : { AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]) }),
      ...(IS_CLAUDE ? { CLAUDE_CONFIG_DIR: claudeDir, ANTHROPIC_API_KEY: '', ...(arg('--claude-tools') ? { AI_HUB_CLI_TOOLS_DIR: arg('--claude-tools') } : {}) } : {}),
      DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: welinkStub } });
  report.pids = [...(report.pids || []), hub.pid];
  await guardIsolatedHub(hub.pid);
  c = null;
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); }
    catch (error) { if (i >= 8) throw error; await sleep(3000); }
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('typeof sessions !== "undefined" && typeof selectSession === "function" && !!window.WorkspaceController?.openNewSessionModal', '界面加载', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  log('Hub 起来了 ' + tag, { pid: hub.pid, version: report.hubVersion });
  await sleep(3000);
}

// ---------- 用例 ----------
async function caseMem() {
  const mode = arg('--mode', 'pty');
  const kind = mode === 'lite' ? 'codeagent-lite' : 'codeagent';
  const ns = String(arg('--ns', '1,3,5')).split(',').map(Number);
  const warm = flag('--warm');
  const settle = Number(arg('--settle-s', '60')) * 1000;
  report.mode = mode; report.ns = ns; report.warm = warm;
  baselinePids = new Set(processTable().map(p => p.pid));
  await bootHub(mode);
  await sleep(20000);
  measure('N=0');
  const sids = [];
  for (const n of ns) {
    while (sids.length < n) {
      const { sid, info } = await createSession(kind);
      sids.push(sid);
      if (sids.length === 1) check('会话运行方式符合 ' + mode, mode === 'lite' ? info.runMode === 'serve' : info.runMode !== 'serve', info);
      if (mode === 'pty') check('PTY 会话就绪 #' + sids.length, await waitPtyReady(sid));
      if (warm) {
        await sendText(sid, '请只回复 7 乘以 6 的结果数字，不要任何其它内容');
        check('回答出来 #' + sids.length, await waitOverlay(sid, /(^|\D)42(\D|$)/, 180000));
      }
    }
    if (n === ns[0]) await shot('mem-' + mode + '-n' + n);
    await sleep(settle);
    const a = measure('N=' + n + ' a');
    await sleep(15000);
    const b = measure('N=' + n + ' b');
    (report.memSummary ||= []).push({ n, totalWsMB: Math.round((a.totalWsMB + b.totalWsMB) / 2), agentWsMB: Math.round((a.agentWsMB + b.agentWsMB) / 2),
      totalPrivMB: Math.round((a.totalPrivMB + b.totalPrivMB) / 2), agentPrivMB: Math.round((a.agentPrivMB + b.agentPrivMB) / 2) });
  }
  await shot('mem-' + mode + '-final');
  report.passed = report.checks.every(x => x.ok);
}

async function caseFlow() {
  const kind = arg('--kind', 'codeagent');
  await bootHub(kind);
  const { sid, info } = await createSession(kind, RUN_MODE);
  report.sid = sid; report.info = info;
  //     「后台」只是看后台工作记录的视图开关，真实终端从「⋯」进、从「⋯」收（renderer/channel-status.js backstageClickAction / realTerminalMenuItems）。
  //   旧卡片试点（结构化开关关着时）：cardRunMode=card + claude-stream-json，「后台」= 接力到真实终端。
  let structured = false;
  // 交接后新增的输出：真实终端条目会继承结构化阶段的会话缓冲（core/session-manager.js replacedForChannel.ringBuffer），
  // xterm 也不清空；只看某个时刻之后新增的部分，免得卡片阶段打印过的字预先满足判据（r1 审查 P1-1）。
  // r3（复审 P0-1 / P1-1）：不再拿「末尾 160 字」当标记（TUI 空闲底栏答完会原样重绘，lastIndexOf 会把答案吞掉；xterm 网格尾部空行会让标记失配回退整屏）。
  //   会话缓冲（主进程 TerminalRingBuffer，只往尾部追加，满 1 MiB 才从头部截断）：按交接前的长度取偏移；
  //     截断过（now 不再以 before 开头）：now = before 的某段后缀 + 新增。用 before 的尾段逐个找候选位置（indexOf 从前往后），
  //     只认「now 开头到这里恰好是 before 的结尾」的那一处（重复出现的底栏等不会对错位置）；都对不上才整串返回。
  //   xterm：只读当前可视屏，并剔除交接前可视屏里已有的行（卡片阶段的 42 不会从 scrollback 或残留行带回来）。
  const afterStream = (before, now) => {
    if (!before) return now;
    if (now.startsWith(before)) return now.slice(before.length);
    const m = before.slice(-160);
    for (let i = now.indexOf(m); m && i >= 0; i = now.indexOf(m, i + 1)) {
      if (before.endsWith(now.slice(0, i + m.length))) return now.slice(i + m.length);
    }
    return now;
  };
  const visibleLines = id => c.eval(`(() => { const t = typeof terminalCache !== 'undefined' && terminalCache.get(${j(id)})?.terminal; if (!t) return [];
    const b = t.buffer.active; const out = []; for (let i = b.viewportY; i < b.viewportY + t.rows; i++) { const l = (b.getLine(i)?.translateToString(true) || '').trimEnd(); if (l.trim()) out.push(l); } return out; })()`).catch(() => []);
  const snap = async id => ({ s: await screenText(id), v: await visibleLines(id) });
  const newText = async (id, b) => {
    const s = afterStream(b.s, await screenText(id));
    const seen = new Set(b.v); const v = (await visibleLines(id)).filter(l => !seen.has(l));
    return s + '\n' + v.join('\n');
  };
  if (IS_CLAUDE) {
    // 运行方式真的生效：卡片 = 上面两种之一；终端 = 都没有
    await sleep(3000);
    let st = await sstate(sid);
    structured = !!st && st.channelPrimary === 'structured';
    for (const endS = Date.now() + 30000; structured && st && st.channel !== 'structured' && Date.now() < endS; await sleep(1000)) st = await sstate(sid);
    report.claudeCardShape = !st ? null : structured ? 'structured' : st.card === 'card' ? 'card-pilot' : 'pty';
    const cardOk = !!st && st.backend === 'claude-stream-json'
      && (structured ? st.channel === 'structured' && st.card === 'pty' : st.card === 'card');
    check('Claude 运行方式是 ' + (CLAUDE_CARD ? '卡片（stream-json，' + (structured ? '结构化主通道' : '卡片试点') + '）' : '终端（PTY）'),
      CLAUDE_CARD ? cardOk : st && !st.channelPrimary && st.card !== 'card' && !st.backend, st);
  }
  if (info.runMode !== 'serve') check(CLAUDE_CARD ? '卡片通道就绪' : 'PTY 就绪', await waitSessionReady(sid, info, 240000));
  // ① 前台卡片回答
  let t = Date.now();
  await sendText(sid, '请只回复 7 乘以 6 的结果数字，不要任何其它内容');
  check('① 前台卡片出回答', await waitOverlay(sid, /(^|\D)42(\D|$)/), { ms: Date.now() - t });
  // Claude 会话对象上没有 model 字段：看回答卡片上标的模型名（用户看到的就是它）
  if (IS_CLAUDE && arg('--claude-model')) { const ov = await overlayText(); const want = String(arg('--claude-model'));
    check('Claude 用的模型是 ' + want, ov.toLowerCase().includes(want.toLowerCase()), { model: info.model }); }
  await shot('flow-1-card');
  // ② 切后台看真终端
  await until('!!document.querySelector("#btn-backstage") && !document.querySelector("#btn-backstage").hidden', '后台按钮', 20000).catch(() => {});
  const hasBtn = await c.eval('(() => { const b = document.querySelector("#btn-backstage"); return !!b && !b.hidden && b.getBoundingClientRect().width > 0; })()');
  check('② 有「后台」按钮', hasBtn);
  if (hasBtn) {
    t = Date.now();
    // --inject-backstage-broken：故意让入口失效，用来证明下面的判定会失败（审查 P2-3）。
    //   旧卡片试点：「后台」自 12-06 起是 document 捕获阶段委托（renderer/renderer.js 的 click 捕获监听），克隆元素去不掉点击行为，
    //     只是断开渲染端缓存的 backstageButton 引用，aria-pressed 不再更新 → backstageShown() 判红；
    //   结构化：「⋯」的监听直接绑在元素上（renderer/backstage-menu.js），克隆后菜单打不开 → 打开 / 收起真实终端都点不到。
    if (flag('--inject-backstage-broken')) await c.eval('(() => { for (const id of ["#btn-backstage", "#btn-backstage-menu"]) { const b = document.querySelector(id); if (b) b.replaceWith(b.cloneNode(true)); } return true; })()');
    const st1 = structured ? await sstate(sid) : null;
    const ccBefore = st1 && st1.ccId;
    const b2 = await snap(sid);
    // 结构化：只点「⋯ → 打开真实终端」，产品应自己切到后台视图（renderer/renderer.js channelTakeover），这里不替它补点「后台」（审查 P2-2）。
    const how = structured ? await openRealTerminal(true, { assist: false }) : (await click('#btn-backstage'), { via: 'backstage(card relay)' });
    // 界面真的切到后台：按钮按下、有可见的 xterm；缓冲区里有同一会话内容。都满足才算过。
    const backstageShown = () => c.eval(`(() => { const b = document.querySelector('#btn-backstage'); const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
      return b?.getAttribute('aria-pressed') === 'true' && [...document.querySelectorAll('.xterm')].some(vis); })()`).catch(() => false);
    let termOk = false, shown = false, term = '';
    const end = Date.now() + 90000;
    // 原生会话编号不变（--resume 同一会话），才算过。
    let st2 = null, attached = !structured, sameId = !structured;
    while (how && Date.now() < end) {
      shown = await backstageShown();
      if (structured) {
        term = await newText(sid, b2); st2 = await sstate(sid);
        attached = !!st2 && /^pty/.test(st2.channel || '') && CLAUDE_READY.test(term);
        sameId = !!ccBefore && !!st2 && st2.ccId === ccBefore;
      } else term = await screenText(sid);
      if (shown && attached && sameId && /42/.test(term) && term.length > 50) { termOk = true; break; }
      await sleep(1500);
    }
    check('② 界面切到后台真终端，且是同一会话内容', termOk, { ms: Date.now() - t, how, shown, attached,
      ...(structured ? { channel: st2 && st2.channel, sameId, ccBefore, ccAfter: st2 && st2.ccId } : {}), tail: term.slice(-300) });
    await sleep(2000);
    await shot('flow-2-backstage');
    // ③ 后台状态下再问一句（输入条仍在）→ 切回前台
    let sentInBackstage = true;
    const b3 = await snap(sid);
    await sendText(sid, '请只回复 8 乘以 9 的结果数字，不要任何其它内容', { keepView: true }).catch(e => { sentInBackstage = false; log('后台发送失败', String(e)); });
    // 发送后仍停在后台，并在真终端里等到回答（结构化只看发送后新增的输出）
    let termAnswer = false; const endT = Date.now() + 180000;
    while (Date.now() < endT) { if (/(^|\D)72(\D|$)/.test(structured ? await newText(sid, b3) : await screenText(sid))) { termAnswer = true; break; } await sleep(1500); }
    const stillBackstage = await backstageShown();
    const st3 = structured ? await sstate(sid) : null;
    const stillPty = !structured || (!!st3 && /^pty/.test(st3.channel || ''));
    check('③ 保持后台状态发送，真终端里出回答', sentInBackstage && termAnswer && stillBackstage && stillPty,
      { sentInBackstage, termAnswer, stillBackstage, ...(structured ? { stillPty, channel: st3 && st3.channel } : {}) });
    if (structured) {
      // 等终端这一轮真的结束（屏幕 5 秒不变且会话不在 running，最多 90 秒），免得「收起」被登记成本轮结束后再收（审查 P0-1 竞态、复审 P2-2）。
      let last = await screenText(sid), stableSince = Date.now();
      for (const endI = Date.now() + 90000; Date.now() < endI; await sleep(1000)) {
        const now = await screenText(sid);
        if (now !== last) { last = now; stableSince = Date.now(); continue; }
        if (Date.now() - stableSince >= 5000 && (await sstate(sid))?.status !== 'running') break;
      }
      // 不替它点「后台」（审查 P0-1）。
      t = Date.now();
      const pick = await backstageMenuPick(/^收起真实终端/);
      let st4 = null, back = false, cardView = false, sameId4 = false;
      for (const endB = Date.now() + 95000; pick.picked && Date.now() < endB; await sleep(1500)) {
        st4 = await sstate(sid);
        back = !!st4 && st4.channelPrimary === 'structured' && st4.channel === 'structured' && st4.backend === 'claude-stream-json';
        // 还要当前视图是 card、「后台」没按下。
        cardView = !!st4 && st4.view === 'card' && !(await backstagePressed()) && !(await backstageShown());
        sameId4 = !!ccBefore && !!st4 && st4.ccId === ccBefore;
        if (back && cardView && sameId4) break;
      }
      // 返程 pty → structured 也必须是同一个原生会话（复审 P2-1）
      check('③ ⋯ 收起真实终端后回到卡片', !!pick.picked && back && cardView && sameId4,
        { ms: Date.now() - t, picked: !!pick.picked, items: pick.items, back, cardView, view: st4 && st4.view, channel: st4 && st4.channel, sameId: sameId4 });
    } else {
      if (await c.eval('document.querySelector("#btn-backstage")?.getAttribute("aria-pressed")') === 'true') await click('#btn-backstage');
      await sleep(1500);
      check('③ 点「后台」后回到卡片', !(await backstageShown()));
    }
    const both = await waitOverlay(sid, /(^|\D)72(\D|$)/, 180000);
    const ov = await overlayText();
    check('③ 切回前台两轮都在', both && /(^|\D)42(\D|$)/.test(ov), { tail: ov.slice(-400) });
    await shot('flow-3-back-card');
  }
  // ④ 长回答中途停止
  await sendText(sid, '请写一篇约 3000 字的文章，介绍无线通信中 HARQ 的原理、演进和工程取舍，分十个小节，每节都要详细。');
  const stopSel = `.floating-input-bar[data-session-id="${sid}"] .floating-input-stop`;
  await sleep(15000);
  const lenBefore = (await overlayText()).length;
  const stopVisible = await c.eval(`(() => { const b = document.querySelector(${j(stopSel)}); return !!b && b.getBoundingClientRect().width > 0; })()`);
  check('④ 长回答进行中有停止按钮', stopVisible, { overlayLen: lenBefore });
  if (stopVisible) {
    t = Date.now();
    await click(stopSel);
    let stopped = false;
    const end = Date.now() + 30000;
    while (Date.now() < end) { const v = await c.eval(`(() => { const b = document.querySelector(${j(stopSel)}); return !b || b.getBoundingClientRect().width === 0; })()`); if (v) { stopped = true; break; } await sleep(500); }
    const stopMs = Date.now() - t;
    await sleep(8000);
    const l1 = (await overlayText()).length; await sleep(8000); const l2 = (await overlayText()).length;
    check('④ 点停止后 5 秒内停下且不再增长', stopped && stopMs <= 5000 && l2 === l1, { stopMs, l1, l2 });
    await shot('flow-4-stopped');
    t = Date.now();
    await sendText(sid, '请只回复 6 乘以 6 的结果数字，不要任何其它内容');
    check('④ 停止后下一句正常回答', await waitOverlay(sid, /(^|\D)36(\D|$)/), { ms: Date.now() - t });
  }
  // ⑤ 重启 Hub 后历史还在、能继续
  const before = await overlayText();
  await gracefulQuit(hub); hub = null; log('Hub 已优雅退出');
  await sleep(5000);
  await bootHub(kind + ' restart');
  const still = await c.eval(`sessions.has(${j(sid)})`);
  check('⑤ 重启后会话仍在侧栏', still);
  if (still) {
    await c.eval(`selectSession(${j(sid)})`); await sleep(8000);
    if (info.runMode !== 'serve') await waitSessionReady(sid, info, 120000);
    const ov = await overlayText();
    check('⑤ 重启后历史卡片在', /(^|\D)42(\D|$)/.test(ov) && /(^|\D)36(\D|$)/.test(ov), { beforeLen: before.length, afterLen: ov.length, tail: ov.slice(-300) });
    await shot('flow-5-restarted');
    t = Date.now();
    await sendText(sid, '请只回复 5 乘以 5 的结果数字，不要任何其它内容').catch(e => log('重启后发送失败', String(e)));
    check('⑤ 重启后能继续问答', await waitOverlay(sid, /(^|\D)25(\D|$)/), { ms: Date.now() - t });
    await shot('flow-6-after-restart-answer');
  }
  report.passed = report.checks.every(x => x.ok);
}


// ================= 设计 v2 §7：Claude 结构化 7 条真实路径（2026-12-01） =================
//   --case paths --kind claude [--structured] [--paths p1,p2,...]
//   --structured：第二次启动后在设置页勾选 Claude 开关并保存（--switch-via-config 则改为启动前写隔离 config），会话必须是 channelPrimary=structured，
//     ⋯ 菜单要有「打开真实终端」、点「后台」只是纯视图（不接管、不换进程）。
//   不带 --structured：用旧卡片试点（运行方式 serve）当替身跑通框架；纯视图、⋯ 菜单两项只记录现象，不判失败。
// 每条路径记一个样本（report.samples）并同时记一条检查；包装脚本按 summary 统计「N 次里几次过」。
// P1 开关全关对照单独起一次 Hub（开关关），之后改配置再起一次跑 P2–P7。
const STRUCT = flag('--structured');
const PATHS = String(arg('--paths', 'p1,p2,p3,p4,p5,p6,p7')).split(',').filter(Boolean);
const pathSamples = report.samples = [];
function pathSample(id, title, ok, detail = {}) {
  pathSamples.push({ scen: id, ok: !!ok, title, ...detail });
  report.summary = pathSamples.reduce((m, x) => { (m[x.scen] = m[x.scen] || { n: 0, ok: 0 }).n++; if (x.ok) m[x.scen].ok++; return m; }, {});
  return check(`${id} ${title}`, ok, detail);
}
const pmark = p => p + Date.now().toString(36).slice(-4).toUpperCase();
const prnd = () => 1000 + Math.floor(Math.random() * 8999);
const twice = n => new RegExp(`(^|\\D)${n}(\\D[\\s\\S]*\\D|\\D)${n}(\\D|$)`);
const sstate = sid => c.eval(`(() => { const s = sessions.get(${j(sid)}); const r = s && (s.nativeRuntime || s.cliRuntime);
  return s && { channelPrimary: s.channelPrimary || null, card: s.cardRunMode || null, cardTerminal: !!s.cardTerminal, backend: s.runtimeBackend || null, agent: s.agentRuntime || null,
    status: s.status || null, channel: s.channel || null, ccId: s.ccSessionId || null, conn: r ? r.connection : null, rstate: r ? r.state : null, view: typeof currentView === 'string' ? currentView : null }; })()`).catch(() => null);
const stopShown = sid => c.eval(`(() => { const b = document.querySelector(${j(`.floating-input-bar[data-session-id="${sid}"] .floating-input-stop`)}); return !!b && b.getBoundingClientRect().width > 0; })()`).catch(() => false);
const backstagePressed = () => c.eval(`document.querySelector('#btn-backstage')?.getAttribute('aria-pressed') === 'true'`).catch(() => false);
// 终端里看得到的字：xterm 缓冲区（打开的终端）+ 主进程会话缓冲（PTY）
const termText = sid => c.eval(`(() => { const t = typeof terminalCache !== 'undefined' && terminalCache.get(${j(sid)})?.terminal; if (!t) return '';
  const b = t.buffer.active; let x = ''; for (let i = 0; i < b.length; i++) x += (b.getLine(i)?.translateToString(true) || '') + '\\n'; return x; })()`).catch(() => '');
const anyText = async sid => (await overlayText()) + '\n' + (await termText(sid)) + '\n' + (await screenText(sid));
async function waitText(sid, re, ms, where = anyText) { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(await where(sid))) return true; await sleep(1500); } return false; }
async function waitTurnEnd(sid, ms = 240000) { const end = Date.now() + ms; await sleep(2000); while (Date.now() < end && await stopShown(sid)) await sleep(1000); return !(await stopShown(sid)); }
// 本隔离 Hub 进程树里的 Claude Code 进程（stream-json = 结构化/卡片那一支）
function claudeProcs() {
  if (!hub || !hub.pid) return [];
  const table = processTable(); const tree = treeOf(table, hub.pid);
  return table.filter(p => tree.has(p.pid) && /^claude(\.exe)?$/i.test(p.name)).map(p => ({ pid: p.pid, created: p.created, stream: /stream-json/.test(p.cmd), resume: /--resume/.test(p.cmd) }));
}
// Claude 会话记录（临时 Claude 配置目录下）：带标记的提问出现几次（重复发送/丢失都看得出）
function promptCount(marker) {
  let n = 0; const files = [];
  (function walk(d, depth) { let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const p = path.join(d, e.name); if (e.isDirectory() && depth < 4) walk(p, depth + 1); else if (/\.jsonl$/i.test(e.name)) files.push(p); } })(path.join(claudeDir, 'projects'), 0);
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      if (!line.includes(marker)) continue;
      try { const e = JSON.parse(line); const m = e.message && e.message.content;
        const text = typeof m === 'string' ? m : Array.isArray(m) ? m.filter(b => b && b.type === 'text').map(b => b.text).join('') : '';
        if (e.type === 'user' && text.includes(marker)) n++; } catch { /* partial line */ }
    }
  }
  return n;
}
// 像用户一样找控件：先按 id，再按可见文字（⋯ 菜单里的项在接线前没有固定 id）
async function clickByText(re, scope = 'button, [role=menuitem], .menu-item, li, a') {
  const ok = await c.eval(`(() => { const el = [...document.querySelectorAll(${j(scope)})].filter(e => e.getBoundingClientRect().width > 0).find(e => new RegExp(${j(re.source)}).test(e.innerText || e.title || e.getAttribute('aria-label') || ''));
    if (!el) return false; el.setAttribute('data-e2e-pick', '1'); return true; })()`).catch(() => false);
  if (!ok) return false;
  await click('[data-e2e-pick="1"]'); await c.eval(`document.querySelector('[data-e2e-pick="1"]')?.removeAttribute('data-e2e-pick')`).catch(() => {});
  return true;
}
// 结构化会话的真实终端只从「⋯」（#btn-backstage-menu）进；条目文字随状态变（打开真实终端 / 在真实终端打开 / 收起真实终端）。
async function backstageMenuPick(re) {
  const opener = '#btn-backstage-menu';
  if (!await c.eval(`(() => { const b = document.querySelector(${j(opener)}); return !!b && b.getBoundingClientRect().width > 0; })()`).catch(() => false)) return { menu: false };
  await click(opener); await sleep(600);
  const items = await c.eval(`[...document.querySelectorAll('#backstage-menu [data-backstage-action]')].filter(e => !e.hidden).map(e => e.innerText.replace(/\\s+/g, ' ').trim().slice(0, 60))`).catch(() => []);
  if (await clickByText(re, '#backstage-menu [data-backstage-action]')) return { menu: true, items, picked: true };
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
  return { menu: true, items, picked: false };
}
// assist=false：只点菜单，不替产品补点「后台」（产品打开真实终端时应自己切到后台视图）；返回里记 autoSwitched。
async function openRealTerminal(structured = STRUCT, { assist = true } = {}) {
  if (!structured) { await click('#btn-backstage'); return { via: 'backstage(card relay)' }; }
  const r = await backstageMenuPick(/打开真实终端|在真实终端打开/);
  if (!r.picked) { log('⋯ 里没有打开真实终端', r); return null; }
  // 打开后到后台视图里看终端（结构化会话的「后台」只是视图开关）
  await sleep(1000); const autoSwitched = await backstagePressed();
  if (!autoSwitched && assist) await click('#btn-backstage');
  return { via: '⋯', items: r.items, autoSwitched };
}
async function backToCard() {
  if (STRUCT) {
    const r = await backstageMenuPick(/收起真实终端/);
    if (await backstagePressed()) await click('#btn-backstage');
    return r.picked ? '⋯ 收起真实终端' : { notPicked: r };
  }
  if (await backstagePressed()) { await click('#btn-backstage'); return 'backstage'; }
  return c.eval(`typeof applyViewMode === 'function' && (applyViewMode('card'), 'applyViewMode')`).catch(() => null);
}
const LONG = '请写一篇约 1500 字的文章，介绍无线通信里 HARQ 的原理和工程取舍，分六个小节。';
function readJsonSafe(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } }

async function switchViaSettings() {
  const t = Date.now();
  await c.eval('window.__hubOpenConfigModal && window.__hubOpenConfigModal()').catch(() => {});
  await until("!!document.getElementById('cfg-structured-primary-claude')", '设置里的结构化开关', 20000);
  const box = "document.getElementById('cfg-structured-primary-claude')";
  if (!await c.eval(`(() => { const b = ${box}; return !!b && b.getBoundingClientRect().width > 0; })()`).catch(() => false)) { await clickByText(/高级/, 'button, [role=tab], a, li'); await sleep(800); }
  await sleep(1500); // 设置表单异步填值（get-hub-config-raw）
  const before = await c.eval(`(() => { const b = ${box}; return b && { disabled: b.disabled, checked: b.checked, visible: b.getBoundingClientRect().width > 0 }; })()`).catch(() => null);
  if (!before || before.disabled) { check('设置页能勾 Claude 结构化开关', false, before); throw Object.assign(Error('设置页的 Claude 结构化开关不可勾'), { ui: before }); }
  if (!before.checked) await click('#cfg-structured-primary-claude');
  await sleep(400);
  const ticked = await c.eval(`${box}.checked`).catch(() => null);
  await click('#config-save'); await sleep(2500);
  const cfg = await ipc('get-hub-config-raw').catch(e => ({ error: String(e) }));
  const on = !!cfg && !!cfg.structuredPrimaryByKind && cfg.structuredPrimaryByKind.claude === true;
  report.switchViaSettings = { before, ticked, on, available: cfg && cfg.structuredPrimaryAvailable, ms: Date.now() - t };
  check('设置页勾选 Claude 结构化开关并保存后生效', on, report.switchViaSettings);
  await shot('paths-settings-switch');
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
  await sleep(1000);
  if (!on) throw Error('设置页保存后开关没有生效');
}

async function pathsControl() {
  // P1 开关全关：会话不是结构化、走原来的方式，前台能答
  await bootHub('paths-p1-off');
  const { sid, info } = await createSession('claude', STRUCT ? null : 'pty');
  await waitSessionReady(sid, info, 240000);
  const st = await sstate(sid); const n = prnd();
  await sendText(sid, `${pmark('P1')} 请只回复数字 ${n}`);
  const answered = await waitOverlay(sid, twice(n), 180000);
  // 全关时「⋯」里不该有真实终端入口（backstage-control 的 data-real-terminal 为空）
  const realTerminal = await c.eval(`document.getElementById('backstage-control')?.dataset.realTerminal || ''`).catch(() => '');
  pathSample('P1', '开关全关对照：会话不走结构化，前台能答', st && !st.channelPrimary && answered && !realTerminal, { state: st, answered, realTerminal });
  await shot('paths-p1');
  await gracefulQuit(hub); hub = null; await sleep(4000);
}

async function casePaths() {
  if (!IS_CLAUDE) throw Error('--case paths 目前只做 Claude（--kind claude）');
  report.pathsProfile = STRUCT ? 'structured' : 'card-pilot-stand-in';
  if (PATHS.includes('p1')) await pathsControl();
  const VIA_CONFIG = flag('--switch-via-config');
  if (STRUCT && VIA_CONFIG) {
    const f = path.join(dataDir, 'config.json'); const cfg = readJsonSafe(f);
    cfg.runtime = { ...(cfg.runtime || {}), structuredPrimaryByKind: { claude: true, codeagent: false, dsh: false } };
    fs.writeFileSync(f, j(cfg, null, 2)); log('开关打开（只本隔离数据目录）', cfg.runtime.structuredPrimaryByKind);
  }
  await bootHub('paths-' + report.pathsProfile);
  if (STRUCT && !VIA_CONFIG) await switchViaSettings();
  const { sid, info } = await createSession('claude', STRUCT ? null : 'serve');
  const s0 = await sstate(sid);
  report.pathsSession = s0;
  if (STRUCT && (!s0 || s0.channelPrimary !== 'structured')) throw Object.assign(Error('开关打开后新建的 Claude 会话没有走结构化主通道'), { ui: s0 });
  await waitSessionReady(sid, info, 240000);
  let ccId = null;
  const idSame = async () => { const now = (await sstate(sid))?.ccId; if (!ccId) ccId = now; return !!now && now === ccId; };

  if (PATHS.includes('p2')) {
    // P2 卡片多轮：三轮各答对，第四轮问回第一轮（上下文连续），会话 id 不变
    const ns = [prnd(), prnd(), prnd()]; const oks = [];
    for (const [k, n] of ns.entries()) { await sendText(sid, `${pmark('P2' + k)} 请只回复数字 ${n}`); oks.push(await waitOverlay(sid, twice(n), 180000)); await waitTurnEnd(sid, 60000); }
    await idSame();
    await sendText(sid, `${pmark('P2q')} 这次对话里我让你回复的第一个数字是多少？只回复那个数字`);
    const ctx = await waitOverlay(sid, new RegExp(`(^|\\D)${ns[0]}(\\D|$)[\\s\\S]*(^|\\D)${ns[0]}(\\D|$)[\\s\\S]*(^|\\D)${ns[0]}(\\D|$)`), 180000);
    await waitTurnEnd(sid, 60000);
    pathSample('P2', '卡片多轮：每轮都答，上下文连续', oks.every(Boolean) && ctx && await idSame(), { oks, ctx, ccId });
    await shot('paths-p2');
  }
  if (PATHS.includes('p3')) {
    // P3 回合中点后台：结构化要求纯视图（不接管终端、Claude 进程不换、这一轮照常跑完）
    await sendText(sid, `${pmark('P3')} ${LONG}`);
    let running = false; for (const end = Date.now() + 60000; Date.now() < end && !running; await sleep(1000)) running = await stopShown(sid);
    const before = claudeProcs().filter(p => p.stream).map(p => p.pid);
    await click('#btn-backstage'); await sleep(4000);
    const during = await sstate(sid); const pressed = await backstagePressed();
    const takeover = !!during && (STRUCT ? !!during.channel && during.channel !== 'structured' : (during.cardTerminal || during.agent === 'pty'));
    const after = claudeProcs().filter(p => p.stream).map(p => p.pid);
    const samePid = before.length > 0 && before.every(p => after.includes(p));
    await shot('paths-p3-backstage');
    await backToCard(); await sleep(1500);
    const finished = await waitTurnEnd(sid, 300000);
    const n = prnd(); await sendText(sid, `${pmark('P3n')} 请只回复数字 ${n}`);
    const next = await waitOverlay(sid, twice(n), 180000); await waitTurnEnd(sid, 60000);
    const ok = STRUCT ? running && pressed && !takeover && samePid && finished && next && await idSame() : running && pressed && next;
    pathSample('P3', '回合中点后台：纯视图，回合不断', ok, { running, pressed, takeover, samePid, before, after, finished, next, during, judged: STRUCT ? 'structured' : 'stand-in(only pressed+next)' });
  }
  let termN = null;
  if (PATHS.includes('p4')) {
    // P4 ⋯ 打开真实终端，在终端里发话：95 秒内接上（同一原生会话 id），终端里能答
    await idSame();
    const t = Date.now(); const how = await openRealTerminal();
    let attached = false, st = null;
    for (const end = Date.now() + 95000; how && Date.now() < end && !attached; await sleep(1500)) {
      st = await sstate(sid);
      attached = !!st && (STRUCT ? /^pty/.test(st.channel || '') : (st.cardTerminal || st.agent === 'pty')) && CLAUDE_READY.test(await termText(sid) + await screenText(sid));
    }
    const attachMs = Date.now() - t;
    await shot('paths-p4-terminal');
    termN = prnd();
    if (attached) {
      await c.eval(`terminalCache.get(${j(sid)})?.terminal?.focus()`).catch(() => {}); await sleep(400);
      await c.send('Input.insertText', { text: `${pmark('P4')} 请只回复数字 ${termN}` }); await sleep(700);
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    const answered = attached && await waitText(sid, twice(termN), 180000, async x => (await termText(x)) + '\n' + (await screenText(x)));
    const same = await idSame();
    pathSample('P4', '⋯ 打开真实终端并在终端发话', !!how && attached && answered && same, { how, attached, attachMs, answered, idSame: same, state: st });
    await sleep(3000);
  }
  if (PATHS.includes('p5')) {
    const t = Date.now(); const how = await backToCard();
    let back = false, st = null;
    for (const end = Date.now() + 95000; Date.now() < end && !back; await sleep(1500)) {
      st = await sstate(sid); back = !!st && (STRUCT ? st.channelPrimary === 'structured' && st.channel === 'structured' : !st.cardTerminal && st.agent !== 'pty' && st.view !== 'pty' && !!st.backend);
    }
    const backMs = Date.now() - t;
    const shows = termN ? await waitOverlay(sid, twice(termN), 60000) : null;
    const n = prnd();
    await sendText(sid, `${pmark('P5')} 请只回复数字 ${n}${termN ? '，然后在下一行回复刚才在终端里让你回复的数字' : ''}`);
    const next = await waitOverlay(sid, termN ? new RegExp(`${n}[\\s\\S]*${n}[\\s\\S]*${termN}`) : twice(n), 180000);
    await waitTurnEnd(sid, 60000);
    // 替身（旧卡片试点）回卡片后终端有保温期，期间仍走终端：只判卡片能看到终端那一轮、再问能接上
    const p5ok = (STRUCT ? back : true) && next && shows !== false && await idSame();
    pathSample('P5', '终端回卡片：换回结构化，历史与上下文都在', p5ok, { how, back, backMs, shows, next, state: st, judged: STRUCT ? 'structured' : 'stand-in(back not required)' });
    await shot('paths-p5');
  }
  if (PATHS.includes('p6')) {
    // P6 回合中在卡片发话：排队，等上一轮完了再执行；不丢、不重复
    const mkLong = pmark('P6L'); await sendText(sid, `${mkLong} ${LONG}`);
    let running = false; for (const end = Date.now() + 60000; Date.now() < end && !running; await sleep(1000)) running = await stopShown(sid);
    const n = prnd(), mk = pmark('P6');
    await sendText(sid, `${mk} 请只回复数字 ${n}`, { keepView: true });
    const queuedUi = await c.eval(`[...document.querySelectorAll('[class*="queue"], [class*="pending"], .toast')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.replace(/\\s+/g, ' ').slice(0, 120)).slice(0, 4)`).catch(() => []);
    const answered = await waitOverlay(sid, twice(n), 420000);
    await waitTurnEnd(sid, 120000); await sleep(3000);
    const count = promptCount(mk), longCount = promptCount(mkLong);
    pathSample('P6', '回合中卡片发话：排队后执行，不丢不重', running && answered && count === 1 && longCount === 1 && await idSame(), { running, queuedUi, answered, promptCount: count, longPromptCount: longCount });
  }
  if (PATHS.includes('p7')) {
    // P7 结构化进程被杀：只结束本会话那一个 stream-json Claude 进程（按 PID），之后发话仍有回答（重连或转终端），原生 id 不变
    await idSame();
    const procs = claudeProcs().filter(p => p.stream);
    const victim = procs[0] || null;
    if (victim) { try { process.kill(victim.pid); } catch (e) { log('结束进程失败', String(e)); } }
    await sleep(5000);
    const n = prnd();
    await sendText(sid, `${pmark('P7')} 请只回复数字 ${n}`).catch(e => log('P7 发送失败', String(e)));
    const answered = await waitText(sid, twice(n), 240000);
    const st = await sstate(sid);
    const toasts = await c.eval(`[...document.querySelectorAll('[role=alert], .toast')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.trim().slice(0, 160)).slice(-4)`).catch(() => []);
    pathSample('P7', '结构化进程被杀后兜底：仍能答、原生 id 不变', !!victim && answered && await idSame(), { victim, procs, answered, state: st, toasts });
    await shot('paths-p7');
  }
  report.passed = report.checks.every(x => x.ok);
}

// 探针：CodeAgent 模型菜单开着时，终端焦点报告（ESC[O / ESC[I）等输入会不会把菜单关掉。
const ESC = String.fromCharCode(27), CR = String.fromCharCode(13);
async function caseFocusProbe() {
  await bootHub('focusprobe');
  const { sid } = await createSession('codeagent');
  check('PTY 就绪', await waitPtyReady(sid));
  await sleep(45000); // 等启动选模型做完
  const menuOpen = async () => /Credit用量|模型名称|Select model/.test(await screenText(sid));
  const type = data => c.eval(`require('electron').ipcRenderer.send('terminal-input', { sessionId: ${j(sid)}, data: ${j(data)} })`);
  const probes = [['焦点移出 ESC[O', ESC + '[O'], ['焦点移入 ESC[I', ESC + '[I'], ['光标位置回复 ESC[12;40R', ESC + '[12;40R'], ['空操作（对照）', '']];
  report.focusProbe = [];
  for (const [name, seq] of probes) {
    await type('/model'); await sleep(800); await type(CR);
    let opened = false; for (let i = 0; i < 20 && !opened; i++) { await sleep(500); opened = await menuOpen(); }
    await sleep(1500);
    const stillBefore = await menuOpen();
    if (seq) await type(seq);
    await sleep(2500);
    const openAfter = await menuOpen();
    report.focusProbe.push({ name, opened, stillBefore, openAfter });
    log('探针 ' + name, { opened, stillBefore, openAfter });
    await type(ESC); await sleep(1500); // 关菜单
  }
  report.passed = true;
}

// 2026-11-29 审查 P1 复测：真终端输入框首行空、第二行留着旧草稿（先按 Ctrl+J 换行再打字），再从卡片发新消息。
// 新消息不能和旧草稿拼在一起发出去：要么 Hub 拦下并提示「终端输入框有未发送内容」，要么先把旧草稿取回/清掉再单独发。
async function caseDraft() {
  await bootHub('draft');
  const { sid } = await createSession('codeagent');
  check('PTY 就绪', await waitPtyReady(sid));
  await sleep(30000); // 等启动选模型做完
  const type = data => c.eval(`require('electron').ipcRenderer.send('terminal-input', { sessionId: ${j(sid)}, data: ${j(data)} })`);
  const old = 'OLDDRAFT' + Date.now().toString(36).slice(-4), fresh = 'NEWMSG' + Date.now().toString(36).slice(-4);
  await type('\n'); await sleep(600);
  for (const ch of `${old} 旧草稿还没发`) { await type(ch); await sleep(40); }
  await sleep(1500);
  const tail = (await screenText(sid)).split('\n').filter(line => /[│┃]/.test(line)).slice(-8).join('\n');
  const rowTwo = new RegExp(`[│┃]\\s*>\\s*[│┃]?\\s*\\n[^\\n]*${old}`).test(tail);
  log('终端输入框', { rowTwo, tail: tail.slice(-600) });
  check('真终端输入框首行空、第二行是旧草稿（场景已摆好）', tail.includes(old), { rowTwo });
  await sendText(sid, `${fresh} 请只回复 好的`);
  const answered = await waitOverlay(sid, /好的[\s\S]*好的/, 120000);
  const overlay = await overlayText();
  const screen = await screenText(sid);
  const alerts = await c.eval(`[...document.querySelectorAll('[role=alert], .toast, .error, .hub-sticky-notice, .codeagent-input-residual, [data-input-residual]')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.trim()).slice(0, 6)`).catch(() => []);
  // 拼在一起发出去的特征：用户发出的那条消息本身（卡片里「发送内容」气泡的正文、终端里带新标记的那一行）里两段标记都在。
  // 不扫整个卡片区：那里可能显示被收起的旧草稿（取回 / 历史提示），不算拼接（s2draft1 误报）。
  const bubbles = [...overlay.matchAll(/\n用户\n[\s\S]*?\n更多\n([\s\S]*?)(?=\n(?:CodeAgent|用户|[A-Za-z][\w.-]*-\d|GLM|deepseek)\b|$)/g)].map(m => m[1]);
  // screenText 是带控制符的原始缓冲（整屏可能就是一行），不能按行判；只取卡片文字里新标记前后的一小段（同一条气泡）。
  const sentLines = [...overlay.matchAll(new RegExp(fresh, 'g'))].map(m => overlay.slice(Math.max(0, m.index - 120), m.index + fresh.length + 20));
  const merged = bubbles.some(text => text.includes(old) && text.includes(fresh)) || sentLines.some(text => text.includes(old));
  report.draft = { old, fresh, alerts, bubbles: bubbles.map(text => text.slice(0, 200)), sentLines: sentLines.map(line => line.replace(/\s{3,}/g, '  ').slice(0, 200)),
    oldStillOnScreen: screen.includes(old), overlayHasOld: overlay.includes(old), overlayTail: overlay.slice(-800), screenTail: screen.slice(-800) };
  check('新消息没有和旧草稿拼在一起发出去', !merged && sentLines.length > 0, { sentLines: report.draft.sentLines, oldStillOnScreen: report.draft.oldStillOnScreen, alerts });
  check('结果明确：新消息单独答上，或界面提示终端里有未发送内容', answered || alerts.some(text => /未发送|草稿|未能清空|输入框/.test(text)), { answered, alerts });
  await shot('draft-after');
}

// 2026-11-29 E2 观察复现：原生 PTY 会话里用接口换模型（与界面下拉同一个 IPC），再问一句，按 CodeAgent 会话记录核对实际模型。
// 重点抓「菜单选错行」（要 GLM-5.2-WX-Auto 却换成 Qwen3.6-27B-CodeAgent-VL）；菜单日志 codeagent-model.log 整段留进产物。
// 2026-11-29 156 实测修正：以前取「最新改动的 jsonl 里最后一条 assistant」，会读到别的记录文件或上一轮的回答（10 次里 7 次错判，
// Hub 自己的 stop-hook 核对 10 次都对）。现在只认含本轮标记的那条用户消息之后的第一条 assistant。
function lastTranscriptModel(since, mark) {
  const files = [];
  const walk = dir => { for (const e of (() => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } })()) {
    const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) files.push(p); } };
  walk(path.join(cac, 'projects'));
  const fresh = files.map(f => ({ f, m: fs.statSync(f).mtimeMs })).filter(x => x.m >= since).sort((a, b) => b.m - a.m);
  for (const { f } of fresh) {
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    const at = lines.findIndex(line => line.includes(mark) && /"type"\s*:\s*"user"/.test(line));
    if (at < 0) continue;
    for (const line of lines.slice(at + 1)) { try { const row = JSON.parse(line); const m = row?.message?.model; if (row.type === 'assistant' && m) return m; } catch {} }
  }
  return '';
}
// 分档名（GLM-5.2-WX）算菜单里的 -Auto（与 core/codeagent-personal-model.js 同一规则）。
function sameSwitchModel(actual, to) {
  const a = String(actual || '').toLowerCase(), t = String(to || '').toLowerCase();
  return !!a && (a === t || a + '-auto' === t);
}
// 2026-11-29 m2 在 156 上碰到一次：全新数据目录里 PPT 素材助理第一次发问，开 /model 菜单失败两次，首问没发出。
// 修复后（明确指定且清单未知、等于 CLI 默认就不开菜单）按用户路径复测：PPT 页提问（company-assistant:ppt-ask），
// 记 codeagent-model.log 里有没有 pick-skipped reason=same-as-cli、首问是否答上、回答后的实际模型。
// --override 1：PPT 工作区 .cac/settings.local.json 先写另一个模型，应照开菜单（不出现 same-as-cli）。
async function caseAssistFirst() {
  const override = flag('--override') || arg('--override') === '1';
  const pptWork = path.join(root, 'pptwork');
  fs.mkdirSync(pptWork, { recursive: true });
  let cliDefault = '';
  try { cliDefault = JSON.parse(fs.readFileSync(path.join(cac, 'settings.json'), 'utf8').trim()).model || ''; } catch {}
  const other = /glm/i.test(cliDefault) ? 'deepseek-v4.1-flash-1017' : 'GLM-5.2-WX-Auto';
  if (override) {
    fs.mkdirSync(path.join(pptWork, 'ppt-workspace', '.cac'), { recursive: true });
    fs.writeFileSync(path.join(pptWork, 'ppt-workspace', '.cac', 'settings.local.json'), j({ model: other }));
  }
  report.assist = { cliDefault, override, overrideModel: override ? other : '' };
  await bootHub('assist');
  const ipcA = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data)})`);
  const setDir = await ipcA('ppt-set-work-dir', { path: pptWork }).catch(error => ({ ok: false, error: String(error.message || error) }));
  check('PPT 工作目录指到本次测试目录', setDir && setDir.ok !== false, { pptWork, error: setDir?.error });
  const mark = 'AF' + Date.now().toString(36).slice(-4);
  const t = Date.now();
  const asked = await ipcA('ppt-ask', { question: `${mark} 这是连通测试，请只回复：好的` }).catch(error => ({ ok: false, error: String(error.message || error) }));
  const chatId = asked?.item?.id;
  check('PPT 页提问已排队', !!chatId, asked);
  let chat = null;
  for (let end = Date.now() + 240000; chatId && Date.now() < end; ) {
    const st = await ipcA('ppt-page-state', { chatId }).catch(() => null);
    chat = st?.chat || chat;
    if (chat && ['done', 'error'].includes(chat.state)) break;
    await sleep(3000);
  }
  const ms = Date.now() - t;
  await sleep(6000); // 等 stop-hook 核对实际模型写进日志
  let modelLog = '';
  try { modelLog = fs.readFileSync(path.join(dataDir, 'logs', 'codeagent-model.log'), 'utf8'); fs.writeFileSync(path.join(out, 'codeagent-model.log'), modelLog); } catch {}
  const rows = modelLog.split('\n').filter(line => / purpose=company-assistant| session=/.test(line));
  const launch = modelLog.split('\n').find(line => /event=launch .*purpose=company-assistant/.test(line)) || '';
  const sameAsCli = /event=pick-skipped .*reason=same-as-cli/.test(modelLog);
  const pickFailed = (modelLog.match(/event=pick-menu-failed/g) || []).length;
  const observed = (modelLog.split('\n').filter(line => /event=observe /.test(line)).pop() || '').replace(/^.*?event=observe /, '');
  report.assist = { ...report.assist, chatState: chat?.state || '', answer: String(chat?.a || chat?.error || '').slice(0, 120), ms, launch: launch.replace(/^\S+ /, ''), sameAsCli, pickFailed, observed, logLines: rows.length };
  log('助理首问', report.assist);
  check('首问发出并答上（state=done）', chat?.state === 'done', { state: chat?.state, ms, answer: report.assist.answer });
  if (override) check('目录局部写了别的模型：照开菜单（不出现 same-as-cli）', !sameAsCli, { overrideModel: other, launch: report.assist.launch });
  else check('出现 pick-skipped reason=same-as-cli，没开模型菜单', sameAsCli && pickFailed === 0, { launch: report.assist.launch, pickFailed });
  await shot('assist-after');
}
// 2026-11-29 E2 S6：输入框发多行，用户的 1 个空行到 CodeAgent 变成 2 个（PTY 与 Lite 都是 10/10）。
// 同样用 CDP insertText 输入（等同粘贴），按 CodeAgent 会话记录里收到的提示词逐字比对空行数。
// 带 mark 的那条用户消息（及紧挨在它前面的 3 行）里有几个图片内容块：剪贴板图片被带进消息时就在这里。
function transcriptImageParts(mark) {
  let total = 0;
  const walk = dir => { for (const e of (() => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } })()) {
    const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) {
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      lines.forEach((line, i) => { if (!line.includes(mark)) return;
        for (const l of lines.slice(Math.max(0, i - 3), i + 1)) { try { const r = JSON.parse(l); if (r.type !== 'user' || !Array.isArray(r.message?.content)) continue;
          total += r.message.content.filter(x => x && x.type === 'image').length; } catch {} } });
    } } };
  walk(path.join(cac, 'projects'));
  return total;
}
function transcriptUserText(mark) {
  const files = [];
  const walk = dir => { for (const e of (() => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } })()) {
    const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) files.push(p); } };
  walk(path.join(cac, 'projects'));
  for (const f of files) for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.includes(mark)) continue;
    try {
      const row = JSON.parse(line); if (row.type !== 'user') continue;
      const content = row.message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(x => x?.text || '').join('') : '';
      if (text.includes(mark)) return text;
    } catch {}
  }
  return '';
}
async function caseMultiline() {
  await bootHub('multiline');
  const n = Number(arg('--n', '3'));
  report.multiline = [];
  for (const kind of String(arg('--kinds', 'codeagent,codeagent-lite')).split(',').filter(Boolean)) {
    const { sid } = await createSession(kind);
    check(`${kind} 就绪`, await waitPtyReady(sid).catch(() => false) || kind !== 'codeagent');
    for (let i = 0; i < n; i++) {
      const mark = 'ML' + i + Date.now().toString(36).slice(-3);
      const sent = `${mark} 第一段\n\n第二段（上面 1 个空行）\n\n\n第三段（上面 2 个空行） 请只回复 好的`;
      await sendText(sid, sent, { keepView: true });
      const answered = await waitOverlay(sid, new RegExp(`${mark}[\\s\\S]*好的`), 120000);
      let got = '';
      for (let w = 0; w < 15 && !got; w++) { await sleep(2000); got = transcriptUserText(mark); }
      const body = got.slice(got.indexOf(mark));
      const exact = body.startsWith(sent);
      const row = { kind, i: i + 1, answered, exact, got: JSON.stringify(body.slice(0, 120)) };
      report.multiline.push(row); log('多行 ' + kind + ' ' + (i + 1), row);
    }
  }
  const rows = report.multiline;
  for (const kind of [...new Set(rows.map(r => r.kind))]) {
    const mine = rows.filter(r => r.kind === kind);
    check(`${kind} 多行空行数与输入一致（${mine.length} 次里 ${mine.filter(r => r.exact).length} 次）`, mine.every(r => r.exact), mine.filter(r => !r.exact));
  }
}
// 2026-11-29 复审 P1（d548f9d7c）：会话输入框「读 → 写回 → 续写」往返。粘贴以换行结尾的多行 → 切到另一个会话再切回来
// （输入栏重建，草稿经 renderComposerValue 写回）→ Ctrl+End 到末尾接着打字 → 发送，按会话记录逐字比对整句。
async function caseRoundTrip() {
  await bootHub('roundtrip');
  const n = Number(arg('--n', '2'));
  const kind = arg('--kind', 'codeagent');
  const { sid: a } = await createSession(kind);
  check('A 就绪', await waitPtyReady(a).catch(() => false) || kind !== 'codeagent');
  const { sid: b } = await createSession(kind);
  report.roundTrip = [];
  const box = sid => `.floating-input-bar[data-session-id="${sid}"] .floating-input-box`;
  for (let i = 0; i < n; i++) {
    const mark = 'RT' + i + Date.now().toString(36).slice(-3);
    const pasted = `${mark} 第一段\n\n第二段（上面 1 个空行）\n`;
    await c.eval(`selectSession(${j(a)})`); await sleep(800);
    await until(`!!document.querySelector(${j(box(a))})`, '输入框', 30000);
    await click(box(a));
    await c.eval(`(() => { const e = document.querySelector(${j(box(a))}); e.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return 1; })()`);
    await c.send('Input.insertText', { text: pasted });
    await sleep(800);
    const before = await c.eval(`readContenteditablePlainText(document.querySelector(${j(box(a))}))`).catch(e => 'ERR ' + e.message);
    await c.eval(`selectSession(${j(b)})`); await sleep(1500);
    await c.eval(`selectSession(${j(a)})`); await sleep(1500);
    await until(`!!document.querySelector(${j(box(a))})`, '输入框', 30000);
    const restored = await c.eval(`readContenteditablePlainText(document.querySelector(${j(box(a))}))`).catch(e => 'ERR ' + e.message);
    const html = await c.eval(`document.querySelector(${j(box(a))}).innerHTML.slice(0, 200)`).catch(() => '');
    // 用户在输入框最后一行之后点一下，光标落到末尾（后台窗口里 Ctrl+End 的按键事件不移光标，带 commands 也不行）。
    const endPoint = await c.eval(`(() => { const e = document.querySelector(${j(box(a))}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.right - 6, y: r.bottom - 4 }; })()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...endPoint });
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...endPoint });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...endPoint });
    await sleep(200);
    // 光标之后还有没有非空白文字（有就说明没落到末尾，续写会插到中间）。
    const caretAtEnd = await c.eval(`(() => { const e = document.querySelector(${j(box(a))}); const s = getSelection(); if (!s.rangeCount) return null; const r = document.createRange(); r.selectNodeContents(e); r.setStart(s.getRangeAt(0).endContainer, s.getRangeAt(0).endOffset); return r.toString().trim() === ''; })()`).catch(() => null);
    await c.send('Input.insertText', { text: '续写 请只回复 好的' });
    await sleep(300);
    const composed = await c.eval(`readContenteditablePlainText(document.querySelector(${j(box(a))}))`).catch(e => 'ERR ' + e.message);
    const clip = flag('--clip-image');
    if (clip) { clipSetImage(); report.clipElectronFormats = await c.eval(`require('electron').clipboard.availableFormats()`).catch(e => 'ERR ' + e.message); }
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    let clipStill = null;
    if (clip) { await sleep(6000); clipStill = clipIsOurs(); clipRestore(); } // 发完立刻还原（CodeAgent 只在粘贴那一刻读剪贴板）
    const want = pasted + '续写 请只回复 好的';
    let got = '';
    for (let w = 0; w < 40 && !got; w++) { await sleep(3000); got = transcriptUserText(mark); }
    const body = got.slice(got.indexOf(mark));
    const clipInfo = clip ? { images: await imagePlaceholders(a), transcriptImages: transcriptImageParts(mark), clipboardStillImage: clipStill } : undefined;
    const row = { i: i + 1, caretAtEnd, ...(clipInfo ? { clip: clipInfo } : {}), readOk: before === pasted, restoredOk: restored === pasted, composedOk: composed === want, sentOk: body.startsWith(want),
      before: JSON.stringify(before), restored: JSON.stringify(restored), composed: JSON.stringify(composed), got: JSON.stringify(body.slice(0, 120)), html };
    if (!row.sentOk) {
      // 没收到时留下用户看到的东西：卡片视图末尾、输入框状态行、终端末尾。
      row.failUi = { overlay: String(await overlayText()).replace(/\s+/g, ' ').slice(-300),
        status: String(await c.eval(`(document.querySelector(${j(`.floating-input-bar[data-session-id="${a}"]`)})?.innerText || '').replace(/\\s+/g, ' ').slice(-300)`).catch(() => '?')),
        screen: String(await screenText(a)).replace(/\s+/g, ' ').slice(-400) };
      await shot('roundtrip-notsent-' + (i + 1));
    }
    report.roundTrip.push(row); log('往返 ' + (i + 1), row);
    await waitOverlay(a, new RegExp(`${mark}[\\s\\S]*好的`), 120000).catch(() => false);
  }
  const rows = report.roundTrip;
  check(`会话输入框读→写回→续写：CodeAgent 收到的整句与输入逐字一致（${rows.length} 次里 ${rows.filter(r => r.sentOk).length} 次）`, rows.every(r => r.sentOk), rows.filter(r => !r.sentOk));
  check(`切回会话后写回的草稿与原文一致（${rows.length} 次里 ${rows.filter(r => r.restoredOk).length} 次）`, rows.every(r => r.restoredOk), rows.filter(r => !r.restoredOk).map(r => ({ i: r.i, restored: r.restored, html: r.html })));
}
async function caseSwitch() {
  await bootHub('switch');
  const { sid } = await createSession('codeagent');
  check('PTY 就绪', await waitPtyReady(sid));
  await sleep(30000); // 等启动选模型做完
  const targets = String(arg('--targets', 'GLM-5.2-WX-Auto,deepseek-v4.1-flash-1017')).split(',').filter(Boolean);
  const n = Number(arg('--n', '10'));
  report.switches = [];
  let ok = 0;
  for (let i = 0; i < n; i++) {
    const to = targets[i % targets.length];
    const t = Date.now();
    const result = await c.eval(`require('electron').ipcRenderer.invoke('codeagent:switch-model', { sessionId: ${j(sid)}, modelId: ${j(to)} })`).catch(error => ({ ok: false, message: String(error.message || error) }));
    const switchMs = Date.now() - t;
    const mark = 'SW' + i + Date.now().toString(36).slice(-3);
    const asked = Date.now();
    await sendText(sid, `${mark} 请只回复 好的`, { keepView: true });
    const answered = await waitOverlay(sid, new RegExp(`${mark}[\\s\\S]*好的`), 120000);
    // 157 实测：画面已出回答时会话记录里那条 assistant 可能还没写完（10 次里 4 次读到空），最多等 30 秒。
    let actual = '';
    for (let w = 0; w < 15 && !actual; w++) { await sleep(2000); actual = lastTranscriptModel(asked - 2000, mark); }
    const info = await c.eval(`(() => { const s = sessions.get(${j(sid)}); return s && { current: s.currentModel?.id || '', actual: s.codeagentActualModel || '' }; })()`).catch(() => null);
    const modelOk = sameSwitchModel(actual, to);
    const row = { i: i + 1, to, ok: !!result?.ok, mode: result?.mode || '', confirmed: !!result?.confirmed, message: String(result?.message || '').slice(0, 160), switchMs, answered, actual, info, modelOk };
    report.switches.push(row);
    log('换模型 ' + (i + 1), row);
    if (result?.ok && modelOk) ok += 1;
    else if (result?.ok && !modelOk) await shot('switch-wrong-' + (i + 1));
  }
  check(`接口报成功的换模型，实际模型都对（${n} 次里 ${ok} 次接口成功且实际对）`, report.switches.every(r => !r.ok || r.modelOk), { wrong: report.switches.filter(r => r.ok && !r.modelOk) });
  try { fs.copyFileSync(path.join(dataDir, 'logs', 'codeagent-model.log'), path.join(out, 'codeagent-model.log')); } catch {}
  try { fs.copyFileSync(path.join(dataDir, 'logs', 'codeagent-usage-menu.log'), path.join(out, 'codeagent-usage-menu.log')); } catch {}
}

// P1 稳定性（2026-12-09）：CodeAgent 用户的完整路径按 N 次统计——新建会话 → 首问 → 回答（首答秒数）→ 会话内换模型 → 再问 →
// 实际作答模型（会话记录）与卡片显示（会话信息 currentModel）一致。每次新建一个会话、用完关掉；卡在哪步写进 stuck。
//   node tests/e2e-company-sess-stress-real.js --exe <AI Hub Community.exe> --case p1 [--n 5] [--targets GLM-5.2-WX-Auto,deepseek-v4.1-flash-1017]
async function caseP1() {
  await bootHub('p1');
  const n = Number(arg('--n', '5'));
  const targets = String(arg('--targets', 'GLM-5.2-WX-Auto,deepseek-v4.1-flash-1017')).split(',').filter(Boolean);
  report.p1 = [];
  let ok = 0;
  for (let i = 0; i < n; i++) {
    const row = { i: i + 1, stuck: '' };
    let sid = null;
    try {
      const t0 = Date.now();
      row.stuck = 'create';
      const created = await createSession('codeagent');
      sid = created.sid; row.createMs = created.ms; row.runMode = created.info?.runMode || created.info?.agentRuntime || '';
      row.stuck = 'ready';
      row.ready = await waitSessionReady(sid, created.info || {}, 240000);
      if (!row.ready) throw Error('会话没就绪');
      const card = async () => c.eval(`(() => { const s = sessions.get(${j(sid)}); return s ? (s.currentModel?.id || '') : ''; })()`).catch(() => '');
      const ask = async tag => {
        const mark = tag + i + Date.now().toString(36).slice(-3);
        const asked = Date.now();
        await sendText(sid, `${mark} 请只回复 好的`, { keepView: true });
        const answered = await waitOverlay(sid, new RegExp(`${mark}[\s\S]*好的`), 180000);
        const secs = Math.round((Date.now() - asked) / 100) / 10;
        let actual = '';
        for (let w = 0; w < 15 && !actual; w++) { await sleep(2000); actual = lastTranscriptModel(asked - 2000, mark); }
        await sleep(3000); // 主进程按会话记录核对实际模型（turn-complete / stop-hook）后再读卡片
        return { answered, secs, actual, card: await card() };
      };
      row.stuck = 'first-answer';
      row.a1 = await ask('P1A');
      row.firstAnswerS = row.a1.secs; row.firstAnswerFromCreateS = Math.round((Date.now() - t0) / 1000);
      if (!row.a1.answered) throw Error('首问没等到回答');
      row.stuck = 'switch';
      const to = targets.find(m => !sameSwitchModel(row.a1.actual || row.a1.card, m)) || targets[0];
      const sw = await c.eval(`require('electron').ipcRenderer.invoke('codeagent:switch-model', { sessionId: ${j(sid)}, modelId: ${j(to)} })`).catch(error => ({ ok: false, message: String(error.message || error) }));
      row.switch = { to, ok: !!sw?.ok, mode: sw?.mode || '', message: String(sw?.message || '').slice(0, 160) };
      if (!sw?.ok) throw Error('换模型接口没报成功：' + row.switch.message);
      row.stuck = 'second-answer';
      row.a2 = await ask('P1B');
      if (!row.a2.answered) throw Error('换模型后没等到回答');
      row.stuck = 'card-mismatch';
      row.actualIsTarget = sameSwitchModel(row.a2.actual, to);
      row.cardMatchesActual = sameSwitchModel(row.a2.actual, row.a2.card) || sameSwitchModel(row.a2.card, row.a2.actual);
      if (!row.actualIsTarget || !row.cardMatchesActual) { await shot('p1-mismatch-' + (i + 1)); throw Error('实际模型或卡片不对'); }
      row.stuck = ''; row.ok = true; ok += 1;
    } catch (error) {
      row.error = String(error.message || error).slice(0, 300);
      if (error.ui) row.ui = error.ui;
      await shot('p1-fail-' + (i + 1)).catch(() => {});
    }
    report.p1.push(row);
    log('P1 第 ' + (i + 1) + ' 次', row);
    if (sid) { await c.eval(`require('electron').ipcRenderer.invoke('close-session', ${j(sid)})`).catch(() => {}); await sleep(3000); }
  }
  const firsts = report.p1.filter(r => r.firstAnswerS).map(r => r.firstAnswerS).sort((a, b) => a - b);
  report.p1Summary = { n, ok, firstAnswerMedianS: firsts.length ? firsts[Math.floor(firsts.length / 2)] : null,
    stuck: report.p1.filter(r => !r.ok).map(r => ({ i: r.i, stuck: r.stuck, error: r.error })) };
  check(`P1：新建→首问→回答→换模型→再问，实际模型对、卡片与实际一致（${n} 次里 ${ok} 次）`, ok === n, report.p1Summary);
}

// F06 主动组队：启动中心「群聊」拉 3 个默认成员（公司默认 CodeAgent）→ 一句话 → 3 个成员各自回答。
async function caseGroup() {
  await bootHub('group');
  const sids = await createGroup3();
  let t = Date.now();
  await click('#mr-input-box');
  await c.send('Input.insertText', { text: '请每位成员只回复 9 乘以 9 的结果数字，不要任何其它内容' });
  await sleep(300);
  await click('#mr-send-btn');
  const answered = new Set(); const endA = Date.now() + 300000;
  while (Date.now() < endA && answered.size < sids.length) {
    for (const sid of sids) if (!answered.has(sid) && /(^|\D)81(\D|$)/.test(await screenText(sid))) { answered.add(sid); log('成员回答', { sid: sid.slice(0, 8), ms: Date.now() - t }); }
    await sleep(3000);
  }
  report.groupRoomText = (await c.eval(`(document.querySelector('#meeting-room, .meeting-room, #mr-messages')?.innerText || '').replace(/\s+/g, ' ').slice(-1200)`).catch(() => ''));
  check('一问多答：3 名成员都回答', answered.size === sids.length && sids.length >= 3, { answered: answered.size, kinds: report.groupKinds, ms: Date.now() - t });
  await shot('group-2-answers');
}

// 2026-11-29 S6 群聊：Hub 内部群聊（隔离实例里的 AI 会话房间，不碰 WeLink）粘贴多行（1+2 空行）后输入 @ 选成员，
// 按成员的 CodeAgent 会话记录核对收到的原文（空行数）和 @ 是否生效（菜单弹出、选中的成员名写进了消息）。
async function caseGroupMultiline() {
  await bootHub('groupml');
  const sids = await createGroup3();
  const n = Number(arg('--n', '2'));
  report.groupMl = [];
  for (let i = 0; i < n; i++) {
    const mark = 'GM' + i + Date.now().toString(36).slice(-3);
    const body = `${mark} 第一段\n\n第二段（上面 1 个空行）\n\n\n第三段（上面 2 个空行）\n`;
    await click('#mr-input-box');
    await c.eval(`(() => { const b = document.getElementById('mr-input-box'); b.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return 1; })()`);
    await c.send('Input.insertText', { text: body });
    await sleep(300);
    await c.send('Input.insertText', { text: '@' });
    let menu = null;
    for (let w = 0; w < 10 && !menu; w++) {
      await sleep(400);
      menu = await c.eval(`(() => { const m = document.getElementById('mr-gc-mention-menu'); const items = m ? [...m.querySelectorAll('.mr-gc-mention-item')] : [];
        return m && m.getBoundingClientRect().width > 0 && items.length ? items.map(x => x.querySelector('.mr-gc-mention-value')?.textContent || '') : null; })()`).catch(() => null);
    }
    let picked = '';
    if (menu) {
      // 选一位具体成员（菜单第一项通常是 @all）；--mention-all 时选第一项。
      const index = flag('--mention-all') ? 0 : Math.max(0, menu.findIndex(v => !/^@all$/i.test(v)));
      picked = menu[index];
      await click(`#mr-gc-mention-menu .mr-gc-mention-item[data-mention-index="${index}"]`);
      await sleep(400);
    }
    await c.send('Input.insertText', { text: '请只回复 好的' });
    await sleep(300);
    const composed = await c.eval(`document.getElementById('mr-input-box').textContent`).catch(() => '');
    if (flag('--clip-image')) { clipSetImage(); report.clipElectronFormats = await c.eval(`require('electron').clipboard.availableFormats()`).catch(e => 'ERR ' + e.message); }
    await click('#mr-send-btn');
    let clipStill = null;
    if (flag('--clip-image')) { await sleep(6000); clipStill = clipIsOurs(); clipRestore(); } // 发完立刻还原
    const got = new Map();
    for (let end = Date.now() + 180000; Date.now() < end && got.size < sids.length; ) {
      await sleep(4000);
      for (const f of (() => { const out = []; const walk = d => { for (const e of (() => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } })()) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) out.push(p); } }; walk(path.join(cac, 'projects')); return out; })()) {
        if (got.has(f)) continue;
        const text = (() => { for (const line of fs.readFileSync(f, 'utf8').split('\n')) { if (!line.includes(mark)) continue; try { const row = JSON.parse(line); if (row.type !== 'user') continue; const ct = row.message?.content; const s = typeof ct === 'string' ? ct : Array.isArray(ct) ? ct.map(x => x?.text || '').join('') : ''; if (s.includes(mark)) return s; } catch {} } return ''; })();
        if (text) got.set(f, text);
      }
      if (got.size && Date.now() > end - 120000) break; // 至少一人收到后再等 60 秒收齐
    }
    const texts = [...got.values()];
    const segment = body.trimEnd();
    const row = { i: i + 1, ...(flag('--clip-image') ? { clip: { images: (await Promise.all(sids.map(imagePlaceholders))), transcriptImages: transcriptImageParts(mark), clipboardStillImage: clipStill } } : {}), menuShown: !!menu, menuItems: (menu || []).slice(0, 5), picked, composedHasMention: !!picked && composed.includes(picked),
      receivers: texts.length, exact: texts.length > 0 && texts.every(s => s.includes(segment)), mentionInText: !!picked && texts.length > 0 && texts.every(s => s.includes(picked)),
      // 选 @ 时整框按原文写回（_renderComposerRaw），之后接着打字：读 → 写回 → 续写的完整往返，整句逐字比对。
      roundTrip: !!picked && texts.length > 0 && texts.every(s => s.includes(body + picked + ' 请只回复 好的')),
      sample: JSON.stringify((texts[0] || '').slice((texts[0] || '').indexOf(mark), (texts[0] || '').indexOf(mark) + 140)) };
    if (!texts.length) {
      // 没人收到时留下现场：发送后输入框还剩什么、群聊房间末尾、各成员终端末尾。
      row.diag = {
        composed: JSON.stringify(composed.slice(0, 120)),
        inputAfter: JSON.stringify(String(await c.eval(`document.getElementById('mr-input-box').textContent`).catch(() => '?')).slice(0, 120)),
        room: String(await c.eval(`(document.getElementById('mr-header')?.parentElement?.innerText || '').replace(/\\s+/g, ' ').slice(-600)`).catch(() => '?')),
        softAlert: String(await c.eval(`[document.getElementById('mr-gc-soft-alert-banner'), document.getElementById('mr-input-soft-alert'), document.getElementById('mr-delivery-details')].map(e => e ? e.innerText.replace(/\\s+/g, ' ').slice(0, 200) : '').join(' | ')`).catch(() => '?')),
        members: await Promise.all(sids.map(async sid => String(await screenText(sid).catch(() => '?')).replace(/\s+/g, ' ').slice(-600))),
        // 成员会话记录里实际收到的用户消息：每条记下内容块类型和文字开头（看是不是被当成图片发了）。
        userRows: (() => { const rows = []; const walk = d => { for (const e of (() => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } })()) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) {
          for (const line of fs.readFileSync(p, 'utf8').split('\n')) { try { const r = JSON.parse(line); if (r.type !== 'user') continue; const ct = r.message?.content;
            const parts = typeof ct === 'string' ? [{ type: 'text', text: ct }] : Array.isArray(ct) ? ct : [];
            rows.push({ f: e.name.slice(0, 8), types: parts.map(x => x?.type + (x?.source?.media_type ? ':' + x.source.media_type : '')).join(','), head: JSON.stringify(parts.map(x => x?.text || x?.content || '').join('|').slice(0, 160)) }); } catch {} } } } }; walk(path.join(cac, 'projects')); return rows.slice(-8); })(),
      };
      console.log('GMDIAG ' + JSON.stringify(row.diag));
      await shot('groupml-nobody-' + (i + 1));
    }
    report.groupMl.push(row); log('群聊多行 ' + (i + 1), row);
  }
  const rows = report.groupMl;
  check(`群聊粘贴多行：成员收到的空行数与输入一致（${rows.length} 轮里 ${rows.filter(r => r.exact).length} 轮）`, rows.every(r => r.exact), rows.filter(r => !r.exact));
  check(`群聊读→写回（选 @ 重绘）→续写：成员收到的整句与输入逐字一致（${rows.length} 轮里 ${rows.filter(r => r.roundTrip).length} 轮）`, rows.every(r => r.roundTrip), rows.filter(r => !r.roundTrip).map(r => ({ i: r.i, sample: r.sample })));
  check(`粘贴多行后输入 @ 弹出成员菜单并写进消息（${rows.length} 轮里 ${rows.filter(r => r.menuShown && r.mentionInText).length} 轮）`, rows.every(r => r.menuShown && r.mentionInText), rows.map(r => ({ i: r.i, menuShown: r.menuShown, picked: r.picked, composedHasMention: r.composedHasMention, mentionInText: r.mentionInText })));
  await shot('groupml-after');
}

async function createGroup3() {
  await click('#btn-new');
  await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', '启动中心', 30000);
  await click('[data-launch-intent="group"]');
  await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length >= 2`, '建群面板', 30000);
  while (await c.eval(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length`) < 3) { await click('#mcm-add-member'); await sleep(500); }
  // 等成员模型下拉读到账号可用模型（面板打开后会主动读，最多约 30 秒）；空着就是体验缺陷，如实记下。
  const endModels = Date.now() + 40000;
  while (Date.now() < endModels && !(await c.eval(`[...document.querySelectorAll('#meeting-create-modal .mcm-model-select')].every(s => (s.selectedOptions[0]?.textContent || '').trim())`).catch(() => false))) await sleep(1000);
  report.groupModelValues = await c.eval(`[...document.querySelectorAll('#meeting-create-modal .mcm-model-select')].map(s => (s.selectedOptions[0]?.textContent || '').trim())`);
  report.groupModelDiag = await c.eval(`(async () => { const wc = window.WorkspaceController; const sel = document.querySelector('#meeting-create-modal .mcm-model-select');
    const before = (wc.resolveSessionTuning('codeagent')?.modelOptions || []).map(o => [o.id, o.label, o.route]);
    let loaded = null; try { loaded = await wc.loadModelCatalog('codeagent'); } catch (e) { loaded = String(e.message || e); }
    return { options: sel ? [...sel.options].map(o => [o.value, o.textContent]) : null, before,
      after: (wc.resolveSessionTuning('codeagent')?.modelOptions || []).map(o => [o.id, o.label, o.route]), loaded: JSON.stringify(loaded || null).slice(0, 300) }; })()`).catch(e => String(e));
  log('成员模型下拉诊断', report.groupModelDiag);
  check('成员模型下拉都有选中项（不空白）', report.groupModelValues.length >= 3 && report.groupModelValues.every(Boolean), report.groupModelValues);
  report.groupSlots = await c.eval(`[...document.querySelectorAll('#meeting-create-modal .mcm-slot')].map(e => e.innerText.replace(/\s+/g, ' ').slice(0, 80))`);
  await shot('group-1-create');
  let t = Date.now();
  await click('#meeting-create-modal .mcm-create');
  // 不替用户点任何确认框：出现「换个模型」确认就记为失败（真实用户会卡在这里）。
  const confirmShown = () => c.eval(`[...document.querySelectorAll('button')].some(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0)`).catch(() => false);
  let sawConfirm = false;
  const members = async () => (await ipc('get-meetings')).at(-1)?.subSessions || [];
  const endM = Date.now() + 240000; let subs = [];
  while (Date.now() < endM) {
    subs = await members(); if (subs.length >= 3) break;
    if (!sawConfirm && await confirmShown()) { sawConfirm = true; await shot('group-1b-model-confirm'); }
    await sleep(1500);
  }
  check('建群全程没有弹「换个模型」确认框', !sawConfirm);
  check('群里 3 名成员建出', subs.length >= 3, { ms: Date.now() - t, n: subs.length });
  const sids = subs.map(s => (typeof s === 'string' ? s : s.sessionId || s.id || s.sid)).filter(Boolean);
  report.groupSids = sids;
  const kinds = await c.eval(`${j(sids)}.map(id => sessions.get(id)?.kind || '?')`);
  report.groupKinds = kinds;
  for (const sid of sids) await waitPtyReady(sid, 180000);
  await sleep(5000);
  return sids;
}

// F03/F04：启动中心里公司电脑上能选的框架（含 DSH 是否可用）；F20-1：问问 Hub 真问一句。
async function caseKinds() {
  await bootHub('kinds');
  await c.eval('window.WorkspaceController?.openNewSessionModal?.({})');
  await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width > 0`, '新建会话表单', 30000);
  await sleep(2500);
  report.kinds = await c.eval(`[...document.querySelectorAll('.new-session-option')].map(b => ({ kind: b.dataset.kind, text: b.innerText.replace(/\s+/g, ' ').slice(0, 60), disabled: !!b.disabled || b.getAttribute('aria-disabled') === 'true', title: (b.title || '').slice(0, 120) }))`);
  log('启动中心框架', report.kinds);
  check('启动中心列出多个框架', report.kinds.length >= 2, report.kinds.map(k => k.kind));
  await shot('kinds-launcher');
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(1000);
  // 问问 Hub
  await click('#btn-help-ask');
  await until(`!!document.querySelector('.help-ask-panel:not([hidden])')`, '问问 Hub 面板', 20000);
  await sleep(3000);
  report.askState = await c.eval(`document.querySelector('.help-ask-panel .ask-ttl p')?.textContent || ''`).catch(() => '');
  const t = Date.now();
  await c.eval(`(() => { const ta = document.querySelector('.help-ask-panel textarea'); ta.focus(); ta.value = ''; })()`);
  await c.send('Input.insertText', { text: '怎么把会话切成省内存的 CodeAgent-Lite？' });
  await click('.help-ask-panel [data-ha="send"]');
  let answer = '';
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    answer = await c.eval(`(() => { const last = [...document.querySelectorAll('.help-ask-panel .ask-qa')].pop(); const a = last && last.querySelector('.ask-a'); return a ? a.innerText : ''; })()`).catch(() => '');
    const busy = await c.eval(`!!document.querySelector('.help-ask-panel [data-ha="cancel"]:not([hidden])')`).catch(() => false);
    if (answer && answer.length > 20 && !busy) break;
    await sleep(2000);
  }
  report.askAnswer = answer.slice(0, 800);
  check('问问 Hub 回答提到 Lite 的入口', /Lite/.test(answer) && /(启动中心|新建|设置|一键)/.test(answer), { ms: Date.now() - t, state: report.askState, answer: answer.slice(0, 300) });
  await shot('askhub-answer');
}

// F02-7/8 边界输入 + F05-3 共享 serve 被杀后恢复（Lite 会话，--kind 可改）。
async function caseEdge() {
  await bootHub('edge');
  const kind = arg('--kind', 'codeagent-lite');
  const { sid } = await createSession(kind);
  if (kind === 'codeagent') await waitPtyReady(sid, 180000); else await sleep(15000);
  const box = `.floating-input-bar[data-session-id="${sid}"] .floating-input-box`;
  const count = async marker => (await overlayText()).split(marker).length - 1;
  await c.eval(`selectSession(${j(sid)})`); await sleep(600);
  await c.eval(`typeof applyViewMode === 'function' && applyViewMode('card')`).catch(() => {});
  // F02-7a 空回车不发
  const before = (await overlayText()).length;
  await click(box);
  for (let i = 0; i < 3; i++) { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); }
  await sleep(3000);
  check('F02-7 空回车不发消息', (await overlayText()).length - before < 20, { grew: (await overlayText()).length - before });
  // F02-8 发送按钮 5 连点只发一条
  const m8 = 'QZ8' + Date.now().toString(36).slice(-4);
  await click(box); await c.send('Input.insertText', { text: `${m8} 请只回复 好的` }); await sleep(300);
  const sendSel = `.floating-input-bar[data-session-id="${sid}"] .floating-input-send`;
  const pt = await c.eval(`(() => { const e = document.querySelector(${j(sendSel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (pt) for (let i = 0; i < 5; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pt }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pt }); }
  // 用户气泡里本身就有「好的」：要等到回答里再出现一次（共 ≥2 次）才算答完，否则 edge1 那样一发出就判过。
  await waitOverlay(sid, /好的[\s\S]*好的/, 180000);
  await sleep(3000);
  check('F02-8 发送按钮 5 连点只发一条', pt && await count(m8) === 1, { button: !!pt, occurrences: await count(m8) });
  await shot('edge-8');
  // F02-7b 特殊字符原样
  const special = `"%PATH%" ^& | < > 'q' C:\\测试 目录\\文件.txt`;
  await sendText(sid, `把引号里的内容原样复述一遍，不要解释：「${special}」`, { keepView: true });
  // 提问里本身带着这串：气泡 1 次 + 复述 1 次，要见到两次。
  const sp = /%PATH%[\s\S]*?\^&[\s\S]*?测试 目录/.source;
  check('F02-7 特殊字符原样送达并被复述', await waitOverlay(sid, new RegExp(`${sp}[\\s\\S]*${sp}`), 180000), { special });
  // F02-7c 2 万字
  const long = ('压测长文本第' + '一二三四五六七八九十'.repeat(4) + '段。').repeat(400).slice(0, 20000);
  const m7 = 'LZ7' + Date.now().toString(36).slice(-4);
  await sendText(sid, `${m7} 下面是一段很长的文字，你只需回复它大约有多少字（一个数字即可）。\n${long}`, { keepView: true });
  // 只看长文本之后的部分（回答），不让气泡里的数字或前面的回答充数。
  const tailAfter = text => text.slice(text.lastIndexOf('段。') + 2);
  let okLong = false;
  for (const end = Date.now() + 240000; Date.now() < end && !okLong; await sleep(2000)) okLong = /\d{3,5}|万/.test(tailAfter(await overlayText()));
  const alerts = await c.eval(`[...document.querySelectorAll('[role=alert], .toast, .error')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.trim()).slice(0, 5)`).catch(() => []);
  check('F02-7 2 万字输入能发出并得到回答（或有明确提示）', okLong || alerts.length > 0, { okLong, alerts });
  await shot('edge-7-long');
  // F05-3 共享 serve 被结束后恢复：只结束本 Hub 进程树里、命令行带本次临时 cac 目录的 serve（核实过的单个 PID，不带 /T）
  if (/lite/.test(kind)) {
    const table = processTable(); const mine = treeOf(table, hub.pid);
    const serves = table.filter(p => mine.has(p.pid) && /^codeagentcli\.exe$/i.test(p.name) && / serve /.test(p.cmd) && p.cmd.toLowerCase().includes(cac.toLowerCase()) && /--token /.test(p.cmd));
    log('F05-3 共享 serve', serves.map(p => p.pid));
    for (const p of serves) { try { process.kill(p.pid); } catch {} }
    const t = Date.now();
    // 被结束时如果正有一轮在答：会话应自动接上新 serve，并把那一轮标「结果不明」，给出「已核对，继续」。像用户一样点它（最多等 60 秒出现）。
    let reviewed = false;
    for (const end = Date.now() + 60000; Date.now() < end && !reviewed; await sleep(2000)) {
      reviewed = await c.eval(`(() => { const b = document.querySelector('[data-e2e-review-unknown="1"]'); if (!b || !b.getBoundingClientRect().width) return false; b.click(); return true; })()`).catch(() => false);
      if (!reviewed && Date.now() - t > 10000 && !(await c.eval(`!!document.querySelector('.codex-native-request')`).catch(() => false))) break;
    }
    report.f053Reviewed = reviewed;
    log('F05-3 结果不明提示', { reviewed, ms: Date.now() - t });
    await sleep(3000);
    // 提问气泡里本身有「恢复了」：回答里要再出现一次。
    await sendText(sid, '请只回复 恢复了 两个字', { keepView: true });
    const auto = serves.length > 0 && await waitOverlay(sid, /恢复了[\s\S]*恢复了/, 180000);
    check('F05-3 共享 serve 被结束后，下一句能自动恢复并回答', auto, { killed: serves.map(p => p.pid), reviewed, ms: Date.now() - t });
    await shot('edge-f053');
    if (!auto) {
      // 用户的下一步：点提示旁的「重发」。看手动重发能不能接上。
      const clicked = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '重发' && x.getBoundingClientRect().width > 0); if (!b) return false; b.click(); return true; })()`).catch(() => false);
      const t2 = Date.now();
      check('F05-3 点「重发」后能接上并回答', clicked && await waitOverlay(sid, /恢复了[\s\S]*恢复了/, 180000), { clicked, ms: Date.now() - t2 });
      await shot('edge-f053-resend');
    }
    report.serveRecoverLog = (hub.log ? hub.log() : []).filter(line => /codeagent-serve|ACP|serve-fallback/.test(line)).slice(-40);
  }
}

// #247 ①：全新 Hub 数据目录（从没开过会话、没有模型清单缓存）一启动就建会话、立刻发第一句，
// 看会不会在 serve 首次读回模型清单之前误弹「需要换个模型」（.hub-model-notice）。原生和 Lite 各一个。
async function caseFirstOpen() {
  await bootHub('firstopen');
  const kinds = String(arg('--kinds', 'codeagent,codeagent-lite')).split(',').filter(Boolean);
  const notices = [];
  const poll = setInterval(() => {
    c.eval(`[...document.querySelectorAll('.hub-model-notice')].map(e => (e.dataset.text || e.innerText || '').slice(0, 300))`).then(list => {
      for (const t of list || []) if (!notices.some(n => n.text === t)) { notices.push({ text: t, at: Date.now() }); log('弹出换模型卡片', t); }
    }).catch(() => {});
  }, 1000);
  try {
    for (const kind of kinds) {
      const t = Date.now();
      const { sid, switched } = await createSession(kind);
      // 新建时弹的「换成它并创建」也算误弹（createSession 会像用户一样点掉它）。
      if (switched) notices.push({ text: '新建时：' + switched, at: Date.now() });
      const ans = String(1000 + Math.floor(Math.random() * 8999));
      await sendText(sid, `请只回复数字 ${ans}`, { keepView: true });
      const ok = await waitOverlay(sid, new RegExp(`${ans}[\\s\\S]*${ans}`), 240000);
      check(`#247① 全新用户首开 ${kind}：建好就发，第一句答上`, ok, { ms: Date.now() - t });
      await shot('firstopen-' + kind);
    }
    await sleep(3000);
  } finally { clearInterval(poll); }
  check('#247① 全新用户首开没误弹「需要换个模型」', notices.length === 0, { notices });
  report.modelLog = (hub.log ? hub.log() : []).filter(line => /SESSION_MODEL_UNAVAILABLE|model-auto-switch|pick-|unavailable/i.test(line)).slice(-30);
}

// 真实用户的升级路径：设置菜单「检查更新」→ 弹窗里点下载 / 重启更新 → Hub 重启后读实际版本。需 --real-update。
// 重启后的新 Hub 不是本脚本拉起的：按「命令行带本次测试数据目录、创建时间晚于旧进程」核实后接管，收尾只结束这个核实过的 PID。
async function caseUpdate() {
  if (!flag('--real-update')) throw Error('update 用例要带 --real-update');
  await bootHub('update');
  const before = report.hubVersion, oldPid = hub.pid;
  const oldCreated = (processTable().find(p => p.pid === oldPid) || {}).created || 0;
  // 先关掉后台静默下载：完整安装包被静默下好后，Hub 退出时会自动跑安装程序（见上面的「只许增量」）。手动检查和下载不受影响。
  await c.eval(`require('electron').ipcRenderer.invoke('app-update:set-quiet', false)`).catch(() => {});
  await c.eval(`document.querySelector('#options-check-update')?.click()`).catch(() => {});
  const seen = [];
  let applied = false;
  for (const end = Date.now() + 15 * 60000; Date.now() < end && !applied; await sleep(3000)) {
    const st = await c.eval(`require('electron').ipcRenderer.invoke('app-update:get-state')`).catch(() => null);
    const phase = st && st.phase;
    if (phase && seen.at(-1) !== phase) { seen.push(phase); log('更新状态', { phase, latest: st.latest && st.latest.version, plan: st.plan && st.plan.kind, error: st.error || st.message || '' }); }
    // 只许增量更新（改隔离副本自己的 app.asar）。完整安装包会跑 NSIS 静默安装（/S --updated），装到哪里由注册表决定，
    // 可能不是这份隔离副本，还会 --force-run 起一个不受本脚本管的 Hub：立即取消、关掉后台静默下载，不点任何按钮。
    if (st && st.plan && st.plan.kind && st.plan.kind !== 'incremental' && st.plan.kind !== 'none') {
      await c.eval(`(async () => { const r = require('electron').ipcRenderer; await r.invoke('app-update:set-quiet', false).catch(() => {}); await r.invoke('app-update:cancel').catch(() => {}); })()`).catch(() => {});
      check('更新计划是增量（完整安装包不在隔离副本上执行）', false, { plan: st.plan.kind, latest: st.latest && st.latest.version });
      report.updatePhases = seen;
      return;
    }
    // 指定了目标版本、内源上最新的还不是它（还没发上去）：不升到别的版本，记下来就停。
    const want = arg('--expect-version', '');
    if (want && st && st.latest && st.latest.version && st.latest.version !== want) {
      check('内源上已有目标版本 ' + want, false, { latest: st.latest.version, phase });
      report.updatePhases = seen;
      return;
    }
    // 像用户一样点弹窗里出现的按钮：下载 → 立即重启更新。
    const clicked = await c.eval(`(() => { const order = ['apply-now', 'apply', 'download']; for (const k of order) { const b = [...document.querySelectorAll('[data-au="' + k + '"]')].find(x => x.getBoundingClientRect().width > 0 && !x.disabled); if (b) { const text = b.innerText.trim(); b.click(); return k + ':' + text; } } return ''; })()`).catch(() => '');
    if (clicked) { log('点了更新按钮', clicked); if (/^apply/.test(clicked)) applied = true; }
    if (!clicked && phase === 'ready') await c.eval(`document.querySelector('#options-check-update')?.click()`).catch(() => {});
    if (phase === 'none' || phase === 'latest' || phase === 'error') { if (seen.filter(p => p === phase).length === 1) await sleep(5000); else break; }
  }
  await shot('update-before-restart').catch(() => {});
  report.updatePhases = seen;
  check('检查更新找到新版本并点了重启更新', applied, { before, phases: seen });
  if (!applied) return;
  // 等旧进程退出、新进程起来。
  let next = null;
  for (const end = Date.now() + 5 * 60000; Date.now() < end && !next; await sleep(3000)) {
    const table = processTable();
    const oldAlive = table.some(p => p.pid === oldPid);
    next = !oldAlive ? table.find(p => /^AI Hub Community\.exe$/i.test(p.name) && p.created > oldCreated && p.cmd.toLowerCase().includes(dataDir.toLowerCase()) && !/--type=/.test(p.cmd)) : null;
  }
  check('更新后 Hub 自动重启（新进程仍用本次测试数据目录）', !!next, next ? { pid: next.pid } : undefined);
  if (!next) { hub = null; return; }
  await guardIsolatedHub(next.pid).catch(error => { throw error; });
  hub = { ...hub, pid: next.pid, log: hub.log };
  report.pids.push(next.pid);
  c = null;
  for (let i = 0; !c && i < 20; i++) { try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); } catch { await sleep(3000); } }
  const after = c ? await c.eval(`require('../package.json').version`).catch(() => null) : null;
  report.hubVersionAfterUpdate = after;
  const expect = arg('--expect-version', '');
  check('重启后实际版本' + (expect ? ' = ' + expect : '变新了'), !!after && (expect ? after === expect : after !== before), { before, after });
  await shot('update-after-restart').catch(() => {});
  // 收尾：不经 hub-launcher（新进程不是它拉起的），只结束这个核实过的 PID。
  report.updateQuit = await (async () => { try { process.kill(next.pid); await sleep(5000); return { killed: next.pid, alive: processTable().some(p => p.pid === next.pid) }; } catch (error) { return { error: String(error.message || error) }; } })();
  hub = { selftest: true, log: hub.log };
}

// F20：问问 Hub 新手 5 问。每问记耗时与回答开头；判据只看回答是否指到 Hub 里对应的入口（宽松关键词）。
async function caseAskHub() {
  await bootHub('askhub');
  await click('#btn-help-ask');
  await until(`!!document.querySelector('.help-ask-panel:not([hidden])')`, '问问 Hub 面板', 20000);
  await sleep(3000);
  report.askState = await c.eval(`document.querySelector('.help-ask-panel .ask-ttl p')?.textContent || ''`).catch(() => '');
  const questions = [
    ['怎么新建一个 AI 会话？', /(启动中心|新建|Ctrl\s*\+\s*N)/],
    ['我想让几个 AI 一起讨论一个问题，怎么弄？', /群聊/],
    ['昨天聊过的会话关掉了，怎么找回来接着聊？', /(恢复|历史)/],
    ['怎么一句话让 AI 组个队分工干活？', /(组队|团队|成员)/],
    ['用着有问题，怎么给 Hub 提反馈？', /反馈/],
    // 宣传片 V16 17:30 镜头里问的就是这句（片中答：还不能按常去楼层排，引导一键反馈）。
    ['会议室能按我常去的楼层排前面吗？', /(反馈|不能|暂不|还没有|楼层)/],
  ];
  report.asks = [];
  for (const [i, [q, expect]] of questions.entries()) {
    const before = await c.eval(`document.querySelectorAll('.help-ask-panel .ask-qa').length`).catch(() => 0);
    const t = Date.now();
    await c.eval(`(() => { const ta = document.querySelector('.help-ask-panel textarea'); ta.focus(); ta.value = ''; })()`);
    await c.send('Input.insertText', { text: q });
    await click('.help-ask-panel [data-ha="send"]');
    let answer = '';
    const end = Date.now() + 180000;
    while (Date.now() < end) {
      answer = await c.eval(`(() => { const all = [...document.querySelectorAll('.help-ask-panel .ask-qa')]; if (all.length <= ${before}) return ''; const a = all.pop().querySelector('.ask-a'); return a ? a.innerText : ''; })()`).catch(() => '');
      const busy = await c.eval(`!!document.querySelector('.help-ask-panel [data-ha="cancel"]:not([hidden])')`).catch(() => false);
      if (answer && answer.length > 20 && !busy) break;
      await sleep(2000);
    }
    report.asks.push({ q, ms: Date.now() - t, answer: answer.slice(0, 600) });
    check(`问问 Hub 第 ${i + 1} 问：${q}`, expect.test(answer), { ms: Date.now() - t, answer: answer.replace(/\s+/g, ' ').slice(0, 240) });
    await shot('askhub-' + (i + 1));
  }
  // 宣传片 V16 的「问问 Hub」面板里同一问答出现了 3 遍：核对真机上每问只出一条问答、问题不重复。
  const qs = await c.eval(`[...document.querySelectorAll('.help-ask-panel .ask-qa')].map(e => (e.querySelector('.ask-q')?.innerText || e.innerText.split('\\n')[0] || '').trim().slice(0, 60))`).catch(() => []);
  check('问问 Hub 每问只出一条问答（不重复）', qs.length === questions.length && new Set(qs).size === qs.length, { count: qs.length, expected: questions.length, qs });
}

// F02/F03/F04：一个窗口里起多种框架的会话（--kinds codeagent,codeagent-lite,claude,opencode,deepseek），各问一句，再来回切换核对内容不串。
// 起不来的框架如实记下界面给的原因（截图 + 提示原文），作为「公司不可用」的证据。
async function caseMulti() {
  const kinds = String(arg('--kinds', 'codeagent,codeagent-lite,claude,opencode')).split(',').filter(Boolean);
  await bootHub('multi');
  const made = [];
  for (const [i, kind] of kinds.entries()) {
    const t = Date.now();
    try {
      const { sid, info } = await createSession(kind);
      // 答案用四位数：两位数会撞上卡片里的时间（19:36 里的 36 被当成别的会话的答案，locate3 误报串台）。
      made.push({ kind, sid, info, n: 3417 + i * 1111 });
      check(`${kind} 会话建出`, true, { ms: Date.now() - t, info });
    } catch (error) {
      const ui = error.ui || await c.eval(`[...document.querySelectorAll('[role=alert], .toast, .error, .modal, [role=dialog]')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.replace(/\\s+/g, ' ').slice(0, 400))`).catch(() => []);
      check(`${kind} 会话建出`, false, { ms: Date.now() - t, error: String(error.message || error), ui });
      await shot('multi-fail-' + kind);
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    }
  }
  for (const m of made) {
    if (/^codeagent$/.test(m.kind)) await waitPtyReady(m.sid, 180000); else await sleep(15000);
    const t = Date.now();
    await sendText(m.sid, `请只回复 ${m.n} 加 ${m.n} 的结果数字，不要任何其它内容`);
    m.answer = 2 * m.n;
    m.ok = await waitOverlay(m.sid, new RegExp(`(^|\\D)${m.answer}(\\D|$)`), 240000);
    check(`${m.kind} 前台卡片回答`, m.ok, { ms: Date.now() - t });
    await shot('multi-answer-' + m.kind);
  }
  // 来回切换：每个会话的卡片里只能有自己的答案
  for (let round = 0; round < 2; round++) for (const m of made.filter(x => x.ok)) {
    await c.eval(`selectSession(${j(m.sid)})`); await sleep(1500);
    const ov = await overlayText();
    const others = made.filter(x => x.ok && x !== m && new RegExp(`(^|\\D)${x.answer}(\\D|$)`).test(ov)).map(x => x.kind);
    check(`切换第 ${round + 1} 轮：${m.kind} 内容不丢不串`, new RegExp(`(^|\\D)${m.answer}(\\D|$)`).test(ov) && !others.length, { others });
  }
}

// ================= 后台终端里停止长任务（2026-12-07） =================
//   --case backstop [--rounds 2] [--tool-secs 100] [--baseline]
//   现场（v5.6.251）：卡片模式长任务里点「后台」，在后台终端里按停止，卡片 30 秒后报「连接中断，服务端结果未知」。
//   根因：终端停止时顺带请求 serve 拆掉共享实例（POST /api/v2/instance/dispose），卡片的事件流被切断，断线计时又没撤。
//   每轮：前台发一个要跑约 tool-secs 秒命令的任务 → 命令在跑时点顶栏「后台」→ 在终端里按 Esc 停止 →
//   切回卡片看 45 秒（越过旧版断线后 30 秒判「结果未知」的计时）→ 再问一句。
//   判定（修复后）：终端的停止请求经过 Hub 转发口、拆实例请求一律拦下没到 serve；卡片事件流没断；卡片不出现「结果未知 / 结果待核对 / 连接中断」；
//   这一轮已结束；下一句照常答。
//   --baseline：在修复前的代码上跑同一流程，判定改为「问题复现了」（拆实例请求到了 serve、卡片断流），证明用例分得清修复前后。
const BACKSTOP_BAD = /结果未知|结果不明|结果待核对|连接中断/; // 「结果不明」是主线 12-07 一行细条的标签
function filesUnder(dir, re, depth = 0, acc = []) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory() && depth < 6) filesUnder(p, re, depth + 1, acc); else if (re.test(e.name)) acc.push(p); }
  return acc;
}
// serve 自己的访问记录（<账号配置目录>/server/access/access-*.jsonl）：只取时刻、方法、路径（会话号打码）、状态、发起方。
function serveRequests(sinceMs) {
  const rows = [];
  for (const f of filesUnder(path.join(cac, 'server'), /^access-.*\.jsonl$/i)) {
    let text = ''; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('/api/')) continue;
      try {
        const r = JSON.parse(line); const at = Date.parse(r.started_at || r.ended_at || r.ts || '');
        if (at >= sinceMs) rows.push({ at, method: r.method, path: String(r.path || '').replace(/\/session\/[^/?]+/, '/session/S'), status: r.status, ua: String(r.user_agent || '').slice(0, 24) });
      } catch { /* 半行 */ }
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}
// Hub 侧卡片与 serve 的连接事件（修复后才有：<数据目录>/logs/codeagent-serve-events.log）。
function serveEvents(sinceMs) {
  let text = ''; try { text = fs.readFileSync(path.join(dataDir, 'logs', 'codeagent-serve-events.log'), 'utf8'); } catch { return []; }
  return text.split(/\r?\n/).map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(r => r && Date.parse(r.ts) >= sinceMs).map(({ ts, session: _s, serve: _v, ...rest }) => ({ t: String(ts).slice(11, 23), at: Date.parse(ts), ...rest }));
}
const hubLogCount = (from, re) => { try { return hub.log().slice(from).filter(l => re.test(l)).length; } catch { return -1; } };
async function caseBackstop() {
  const baseline = flag('--baseline');
  const rounds = Math.max(1, Number(arg('--rounds', baseline ? '1' : '2')));
  const toolSecs = Math.max(60, Number(arg('--tool-secs', '150')));
  report.baseline = baseline;
  await bootHub('backstop');
  const { sid, info } = await createSession('codeagent', null);
  report.sid = sid; report.info = info;
  if (!check('会话走卡片模式（共享 serve）', info && info.runMode === 'serve', info)) return;
  await sendText(sid, '请只回复 7 乘以 6 的结果数字，不要任何其它内容');
  check('热身：前台卡片出回答', await waitOverlay(sid, /(^|\D)42(\D|$)/));
  const bar = `.floating-input-bar[data-session-id="${sid}"]`;
  const barText = () => c.eval(`(document.querySelector(${j(bar)})?.innerText || '')`).catch(() => '');
  const runtimeOf = () => c.eval(`(() => { const r = sessions.get(${j(sid)})?.nativeRuntime; return r ? { state: r.state || null, sub: r.submission?.status || null,
    link: r.liteLink?.state || null, watch: r.liteWatch?.phase || null, tool: r.liteWatch?.tool || null } : null; })()`).catch(() => null);
  const backstageShown = () => c.eval(`(() => { const b = document.querySelector('#btn-backstage'); const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    return b?.getAttribute('aria-pressed') === 'true' && [...document.querySelectorAll('.xterm')].some(vis); })()`).catch(() => false);
  // 卡片上弹出工具授权就批准（权限档不是完全放行时命令要先批准才会跑）：优先「本会话都允许」，之后几轮不再问。
  const approveIfAsked = () => c.eval(`(() => { const all = [...document.querySelectorAll(${j(bar + ' .native-quiet-option, #msg-overlay .codex-native-request button')})].filter(e => e.getBoundingClientRect().width > 0);
    const b = all.find(e => e.dataset.kind === 'allow_always' || /本会话都允许|始终允许/.test(e.innerText)) || all.find(e => e.dataset.kind === 'allow_once' || /^允许/.test(e.innerText.trim()));
    if (!b) return false; b.click(); return true; })()`).catch(() => false);
  const permissionPending = () => c.eval(`!!document.querySelector(${j(bar + ' .native-quiet-option')})`).catch(() => false);
  // 命令真的在跑：输入框状态行写着「执行 · Bash」或「正在等命令」，且没有待批准的授权（提问里也有命令原文，不能按原文判断）。
  const toolRunning = async () => !(await permissionPending()) && /执行 · Bash|正在等命令/.test(await barText());
  // 先在空闲时把后台终端打开一次再切回（终端切回后保温 3 分钟）：会话里第一次打开的终端常对注入的停止键没反应
  // （12-07 绿区第五、六次第 1 轮与修复前对照第 1 轮都是这样，打开过的终端第 2 轮都有反应），这样第 1 轮也测得到终端的停止。
  await click('#btn-backstage');
  for (const end = Date.now() + 90000; Date.now() < end; await sleep(1500)) { if (await backstageShown() && (await screenText(sid)).length > 80) break; }
  report.backstageWarm = await backstageShown();
  await sleep(15000);
  if (await backstagePressed()) await click('#btn-backstage');
  await sleep(1500);
  report.backstop = [];
  for (let round = 1; round <= rounds; round++) {
    const row = { round }; report.backstop.push(row);
    const mark = 'BS' + round + '-' + (1000 + Math.floor(Math.random() * 8999));
    const t0r = Date.now(); let log0 = 0; try { log0 = hub.log().length; } catch { /* 读不到日志就从头数 */ }
    await sendText(sid, `请用 Bash 工具在前台执行命令 ping -n ${toolSecs} 127.0.0.1 （大约 ${toolSecs} 秒，不要放到后台运行，超时设成 ${toolSecs + 60} 秒），等它结束后只回复：完成 ${mark}`);
    // 等命令真的在跑（要授权就先批准）
    row.approved = false; row.toolSeen = false;
    for (const end = Date.now() + 150000; Date.now() < end; await sleep(1500)) {
      if (await approveIfAsked()) { row.approved = true; await sleep(1500); }
      if (await toolRunning()) { row.toolSeen = true; break; }
    }
    await sleep(5000);
    row.beforeOpen = await runtimeOf();
    // 点顶栏「后台」：整屏切到后台终端
    const tOpen = Date.now();
    await click('#btn-backstage');
    let term = '';
    for (const end = Date.now() + 90000; Date.now() < end; await sleep(1500)) { term = await screenText(sid); if (await backstageShown() && term.length > 80) break; }
    row.backstageShown = await backstageShown();
    await sleep(5000); // 等终端连上 serve、把这一轮的进展画出来
    // 刚起的终端要先连上 serve、拉到这一轮才画出正在跑的命令；没画出来就按键，可能落在启动界面上把终端关掉（12-07 第四次绿区第 1 轮疑似如此）。
    for (const end = Date.now() + 30000; Date.now() < end && !/ping/i.test(await screenText(sid)); await sleep(1500)) { /* 等终端画出本轮命令 */ }
    row.termReady = /ping/i.test(await screenText(sid));
    // 本轮才起的终端（serve 记录里有终端的登录校验）再多等 10 秒：12-07 第五次第 1 轮终端起来 6 秒就按键，三种键都没反应。
    row.termFresh = serveRequests(tOpen - 1000).some(r => /\/auth\/validate$/.test(r.path) && /TUI/.test(r.ua));
    if (row.termFresh) await sleep(10000);
    row.termTail = (await screenText(sid)).replace(/[ \t]+\n/g, '\n').slice(-300);
    await shot(`backstop-${round}-terminal`);
    // 在终端里按 Esc（用户的真实操作）。终端的停止请求经 serve 访问记录核对；没停下再连按两下（有的版本要连按）。
    const tEsc = Date.now(); row.esc = 0;
    // 停止键直接送进后台终端进程（终端里按键也走 terminal-input 这条路）：无头窗口里模拟键盘不一定落到终端上（12-07 15:3x 绿区实测按 5 次都没到）。
    // 报告里每条细节只留 300 字：时刻写成「分:秒.十分之一秒」，按键记成 E（Esc）/ C（Ctrl+C）。
    const mmss = ms => new Date(ms).toISOString().slice(14, 21);
    row.keys = [];
    const sendTerm = data => { row.keys.push(mmss(Date.now()) + (data === '\x03' ? 'C' : 'E')); return c.eval(`require('electron').ipcRenderer.send('terminal-input', { sessionId: ${j(sid)}, data: ${j(data)} })`).catch(() => {}); };
    const pressEsc = async () => { await sendTerm('\x1b'); row.esc++; };
    const aborted = () => serveRequests(tEsc - 2000).some(r => r.method === 'POST' && /\/abort$/.test(r.path)) || serveEvents(tEsc - 2000).some(e => e.event === 'tui-abort');
    await pressEsc(); await sleep(2000);
    if (aborted()) row.stopKey = 'Esc';
    else { await pressEsc(); await sleep(300); await pressEsc(); await sleep(3000); if (aborted()) row.stopKey = 'Esc×2'; }
    if (!row.stopKey) { await sendTerm('\x03'); await sleep(3000); if (aborted()) row.stopKey = 'Ctrl+C'; }
    await sleep(3000);
    row.abortSent = aborted();
    row.aborts = serveRequests(tEsc - 2000).filter(r => r.method === 'POST' && /\/abort$/.test(r.path)).slice(0, 3).map(r => `${mmss(r.at)} ${/TUI/.test(r.ua) ? 'TUI' : 'card'}`);
    // 终端对停止键的反应（12-07 绿区实测三种都有）：发停止（经转发口）；发拆实例后自己退出、不发停止（之后的 Ctrl+C 落到卡片自己的停止）；没反应。
    // 前两种都会触发原事故的拆实例，才算这一轮测到了：修复后看转发口记下的停止/拦截，修复前看 serve 收到的拆实例或终端发的停止。
    row.termActed = baseline
      ? serveRequests(tEsc - 2000).some(r => r.method === 'POST' && (/\/instance\/dispose$/.test(r.path) || (/\/abort$/.test(r.path) && /TUI/.test(r.ua))))
      : serveEvents(tEsc - 2000).some(e => e.event === 'tui-abort' || e.event === 'tui-dispose-blocked');
    await shot(`backstop-${round}-after-esc`);
    // 切回卡片，看 45 秒（越过旧版断线后 30 秒判「结果未知」的计时）
    if (await backstagePressed()) await click('#btn-backstage');
    await sleep(1000);
    row.backToCard = !(await backstageShown());
    // 终端没反应、这一轮还在跑：像用户一样点卡片的停止，后面的「这一轮结束」「下一句」照常可测（12-07 第五次第 1 轮没停下，模型重试命令卡在授权上）。
    if (!row.abortSent && await stopShown(sid)) {
      row.cardStop = await c.eval(`(() => { const b = document.querySelector(${j(`.floating-input-bar[data-session-id="${sid}"] .floating-input-stop`)}); if (!b) return false; b.click(); return true; })()`).catch(() => false);
    }
    const bad = [], samples = [];
    for (const end = Date.now() + 45000; Date.now() < end; await sleep(3000)) {
      const txt = (await barText()) + '\n' + (await overlayText()).slice(-800);
      const rt = await runtimeOf();
      const s = Math.round((Date.now() - tEsc) / 1000);
      if (BACKSTOP_BAD.test(txt) || rt?.sub === 'unknown') bad.push({ s, text: (txt.match(BACKSTOP_BAD) || [''])[0], sub: rt?.sub || null });
      samples.push({ s, ...(rt || {}) });
    }
    await shot(`backstop-${round}-card-45s`);
    row.samples = samples.filter((x, i) => i % 3 === 0 || i === samples.length - 1);
    row.badSeen = bad.slice(0, 5);
    row.stopGone = !(await stopShown(sid));
    row.cardTail = (await overlayText()).slice(-240);
    row.statusLine = (await barText()).replace(/\s+/g, ' ').slice(0, 200);
    const reqs = serveRequests(t0r);
    row.disposeAtServe = reqs.filter(r => r.method === 'POST' && /\/instance\/dispose$/.test(r.path)).length;
    const allEvents = serveEvents(t0r);
    row.serveReqs = reqs.filter(r => r.method !== 'GET' || /\/event$/.test(r.path)).slice(0, 30)
      .map(r => `${new Date(r.at).toISOString().slice(11, 23)} ${r.method} ${r.path} ${r.status} ${r.ua}`);
    row.events = allEvents.slice(0, 30).map(({ at: _a, ...rest }) => rest);
    row.recoverStarts = hubLogCount(log0, /recover start/);
    row.viaGuard = row.events.some(e => e.event === 'tui-abort');
    row.disposeBlocked = row.events.filter(e => e.event === 'tui-dispose-blocked').length;
    row.disconnects = row.events.filter(e => e.event === 'transport-disconnect').length;
    log(`第 ${round} 轮`, { abortSent: row.abortSent, esc: row.esc, disposeAtServe: row.disposeAtServe, disposeBlocked: row.disposeBlocked, recoverStarts: row.recoverStarts, bad: bad.length, stopGone: row.stopGone });
    check(`第 ${round} 轮前提：命令在跑时打开了后台终端，按停止键后终端发出了停止或拆实例请求`, row.toolSeen && row.backstageShown && row.termActed,
      { termActed: !!row.termActed, stopKey: row.stopKey || null, termFresh: !!row.termFresh, termReady: row.termReady, aborts: row.aborts, cardStop: !!row.cardStop, toolSeen: !!row.toolSeen, approved: row.approved, backstageShown: row.backstageShown, abortSent: row.abortSent, esc: row.esc, termTail: row.termTail.slice(-160) });
    if (baseline) {
      check(`修复前第 ${round} 轮：拆实例请求到了 serve（复现根因）`, row.disposeAtServe > 0, { disposeAtServe: row.disposeAtServe, serveReqs: row.serveReqs });
      check(`修复前第 ${round} 轮：卡片事件流被切断`, row.recoverStarts > 0, { recoverStarts: row.recoverStarts });
      log(`修复前第 ${round} 轮：卡片上是否出现结果未知`, { seen: bad.length > 0, first: bad.slice(0, 3), status: row.statusLine });
    } else {
      check(`第 ${round} 轮：终端的请求经过 Hub 转发口（停止或拆实例），拆实例请求没有到 serve`, (row.viaGuard || row.disposeBlocked > 0) && row.disposeAtServe === 0,
        { viaGuard: row.viaGuard, disposeAtServe: row.disposeAtServe, disposeBlocked: row.disposeBlocked, stopKey: row.stopKey || null, termReady: row.termReady, aborts: row.aborts, keys: row.keys,
          evs: row.events.slice(0, 6).map(e => `${String(e.t).slice(3, 10)} ${String(e.event).replace('tui-dispose-blocked', 'disp').replace(/^tui-/, '')}${e.afterStop ? '*' : ''}`), serveReqs: row.serveReqs });
      check(`第 ${round} 轮：卡片事件流没断`, row.disconnects === 0 && row.recoverStarts === 0, { disconnects: row.disconnects, recoverStarts: row.recoverStarts, events: row.events });
      check(`第 ${round} 轮：45 秒内卡片没出现「结果未知 / 结果待核对 / 连接中断」`, !bad.length, bad.slice(0, 3));
      check(`第 ${round} 轮：这一轮已结束（停止键消失）`, row.stopGone, { status: row.statusLine, tail: row.cardTail.slice(-120) });
    }
    const a = 11 + round, b = 13;
    const t = Date.now();
    await sendText(sid, `请只回复 ${a} 乘以 ${b} 的结果数字，不要任何其它内容`);
    const answered = await waitOverlay(sid, new RegExp(`(^|\\D)${a * b}(\\D|$)`), 180000);
    row.nextAnswered = answered; row.nextMs = Date.now() - t;
    if (baseline) log(`修复前第 ${round} 轮：停止后下一句`, { answered, ms: row.nextMs });
    else check(`第 ${round} 轮：停止后下一句照常回答`, answered, { ms: row.nextMs, sentAt: new Date(t).toISOString().slice(11, 19) });
  }
  if (!baseline) {
    // 只记数（这台 CodeAgent 的终端停止时发不发拆实例请求，各版本可能不同）：拦下几次、其中几次紧跟在停止之后。
    const blocked = serveEvents(t0).filter(e => e.event === 'tui-dispose-blocked');
    report.disposeSummary = { blocked: blocked.length, afterStop: blocked.filter(e => e.afterStop).length };
    log('拆实例请求拦截统计', report.disposeSummary);
  }
  report.passed = report.checks.every(x => x.ok);
}

async function main() {
  if (caseName === 'selftest') fs.mkdirSync(out, { recursive: true }); else prepare();
  log('准备完成', { case: caseName });
  if (caseName === 'selftest') {
    report.realCacSettingsHash = hash(path.join(os.homedir(), '.cac', 'settings.json'));
    report.realCacCredHash = hash(path.join(os.homedir(), '.cac', '.credentials.json'));
    report.realCacFieldsBefore = cacFields();
    const users = realCacUsers(processTable());
    log('自测：真实 ~/.cac 字段与在用进程', { keys: Object.keys(report.realCacFieldsBefore || {}).length, users: users.length, realFlag: users.filter(u => u.flag === 'real').length });
    hub = { log: () => [], selftest: true }; check('自测占位', true); return;
  }
  if (caseName === 'mem') await caseMem();
  else if (caseName === 'flow') await caseFlow();
  else if (caseName === 'paths') await casePaths();
  else if (caseName === 'focusprobe') await caseFocusProbe();
  else if (caseName === 'group') await caseGroup();
  else if (caseName === 'kinds') await caseKinds();
  else if (caseName === 'multi') await caseMulti();
  else if (caseName === 'askhub') await caseAskHub();
  else if (caseName === 'edge') await caseEdge();
  else if (caseName === 'update') await caseUpdate();
  else if (caseName === 'firstopen') await caseFirstOpen();
  else if (caseName === 'draft') await caseDraft();
  else if (caseName === 'switch') await caseSwitch();
  else if (caseName === 'p1') await caseP1();
  else if (caseName === 'assist') await caseAssistFirst();
  else if (caseName === 'multiline') await caseMultiline();
  else if (caseName === 'groupml') await caseGroupMultiline();
  else if (caseName === 'roundtrip') await caseRoundTrip();
  else if (caseName === 'backstop') await caseBackstop();
  else throw Error('未知用例 ' + caseName);
}

// 收尾：账号目录被改、Hub 没能正常退出都算失败；最终报告在退出之后才写。
// 自测注入：E2E_INJECT_QUIT_FAIL=1 让退出失败，E2E_INJECT_CAC_CHANGE=1 模拟账号目录被改（--case selftest 不起 Hub，只跑收尾）。
const quitHub = process.env.E2E_INJECT_QUIT_FAIL === '1' ? async () => { throw Error('注入的退出失败'); } : async h => (h.selftest ? { ok: true, selftest: true } : gracefulQuit(h));
async function finalize() {
  clipRestore();
  try { if (c && hub && hub.pid) await shot('99-final'); } catch {}
  if (process.env.E2E_INJECT_CAC_CHANGE === '1') report.realCacSettingsHash = 'injected-change';
  report.realCacUnchanged = hash(path.join(os.homedir(), '.cac', 'settings.json')) === report.realCacSettingsHash
    && hash(path.join(os.homedir(), '.cac', '.credentials.json')) === report.realCacCredHash;
  report.realCacFieldsAfter = cacFields();
  report.realCacChangedKeys = changedKeys(report.realCacFieldsBefore, report.realCacFieldsAfter);
  if (!report.realCacUnchanged) check('真实账号目录未被改动', false, { changedKeys: report.realCacChangedKeys, events: (report.realCacEvents || []).length });
  // 归因：本隔离 Hub 进程树里有没有用真实 ~/.cac 的 CodeAgent（命令行写明真实目录才算；靠环境变量的指向临时目录）。
  const mineReal = [...(report.realCacEvents || []).flatMap(e => e.users || []), ...Object.values(report.mineCodeagent || {})].filter(u => u.mine && u.flag === 'real');
  check('本隔离 Hub 没有用真实 ~/.cac 的 CodeAgent 进程', !mineReal.length, mineReal.length ? mineReal : undefined);
  try { if (hub && hub.log) fs.writeFileSync(path.join(out, 'hub-main.log'), hub.log().join(String.fromCharCode(10))); } catch {}
  if (flag('--clip-image')) {
    const rows = [...(report.roundTrip || []), ...(report.groupMl || [])].filter(r => r.clip);
    const guard = (() => { try { return hub.log().filter(l => /clipboard image/i.test(l)).slice(-6); } catch { return []; } })();
    check(`剪贴板里有大图时发送：终端里没有混进图片（${rows.length} 次里 ${rows.filter(r => [].concat(r.clip.images).every(n => !n) && !r.clip.transcriptImages).length} 次）`,
      rows.length > 0 && rows.every(r => [].concat(r.clip.images).every(n => !n) && !r.clip.transcriptImages), { rows: rows.map(r => ({ i: r.i, ...r.clip })), guardLog: guard, electronFormats: report.clipElectronFormats, clipRounds: (report.clipRounds || []).map(r => ({ round: r.round, restore: r.restore, verify: r.verify })) });
  }
  if (hub) {
    try { report.teardown = await quitHub(hub); }
    catch (error) { report.teardownError = String(error.message || error); check('隔离 Hub 正常退出', false, report.teardownError); }
  }
  report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
  report.finishedAt = new Date().toISOString(); save();
  console.log('REPORT ' + path.join(out, 'report.json'));
  process.exit(report.passed ? 0 : 1);
}
main().catch(error => { report.error = String(error.stack || error); if (error.ui) report.errorUi = error.ui; if (error.logTail) report.errorLogTail = String(error.logTail).slice(-3000); console.error(error); })
  .finally(finalize);
