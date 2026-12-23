'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 黄区真机 A/B（2026-11-29，E2）：CodeAgent ①纯 PTY / ②纯 ACP（Lite 关回退，需关回退的被测副本）/ ③ACP 主导 + PTY 兜底（Lite 原样），
// 以及 Claude Code 终端 vs ACP 试点（stream-json）。基础设施（隔离启动、两道守卫、账号目录看护、内存口径）沿用 tests/e2e-company-sess-stress-real.js。
// 只在公司绿区跑：必须加 --codeagent-config <用户目录>\.cac --on-test-machine，CodeAgent 直接用那台电脑上已登录的原目录（不复制、不改设置文件，收尾只删本次新建的会话记录）。
//   --case suite|long|input|recover|cooldown|attach|mem  --agent codeagent|claude  --mode pty|lite|card  --group 1|2|3  --n 10  --port 198xx
//   会话建出后断言 channelPrimary === 'structured'；被测版本没有这个入口就直接报错，不悄悄退回别的方式。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { sessionIdsFromHubData } = require('./helpers/codeagent-login-dir');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE; // 本脚本借 Hub 程序当 Node 跑，拉起的 Hub 不能继承
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes(name);
const exe = arg('--exe');
const caseName = arg('--case', 'mem');
const port = Number(arg('--port', '19600'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubacp-' + caseName + '-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = p => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
const READY = /Anything I can assist you with|bypass permissions on \(/;
const out = path.join(root, 'out'), cac = codeAgentLogin.dir, dataDir = path.join(root, 'data'), work = path.join(root, 'work');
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

function prepare() {
  for (const d of [out, dataDir, work]) fs.mkdirSync(d, { recursive: true });
  // CodeAgent 直接用已登录的原目录（不复制；同级 .cac.json 本来就在旁边）。设置文件只记字段短哈希，收尾由 codeAgentLogin.finish 核对。
  report.realCacFieldsBefore = cacFields();
  watchRealCac();
}

// ---------- 进程与内存 ----------
function processTable() {
  const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CreationDate,CommandLine,KernelModeTime,UserModeTime | ConvertTo-Json -Compress -Depth 2";
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  return JSON.parse(raw).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, ws: Number(p.WorkingSetSize) || 0, priv: Number(p.PrivatePageCount) || 0, cmd: p.CommandLine || '', cpu100ns: (Number(p.KernelModeTime) || 0) + (Number(p.UserModeTime) || 0), created: Number((/\d+/.exec(String(p.CreationDate || '')) || [0])[0]) }));
}
let baselinePids = new Set();

// ---------- 原登录目录 settings.json 看护：只记字段名和短哈希，不记内容 ----------
// 公司机上会改它的不止隔离实例：生产 Hub 的 CodeAgent 会话、别的任务直接跑的 codeagentcli（不带 --config-dir 就用 ~/.cac）。
// 每次修改时间变了，记下哪些字段变了、当时有哪些 CodeAgent 进程用着真实目录、是不是本隔离 Hub 进程树里的。
const realCacDir = cac;   // 现在就是 --codeagent-config 给出的已登录原目录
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
// 用原登录目录的 CodeAgent 进程（本 Hub 的会话现在也用它，只作归因证据，不判失败）：命令行写了 --config-dir <真实目录>，或者没写 --config-dir（落到默认 ~/.cac；本 Hub 的会话靠环境变量指向临时目录，单列 mineNoFlag）。
function realCacUsers(table) {
  const mine = hub && hub.pid ? treeOf(table, hub.pid) : new Set();
  const realLower = realCacDir.toLowerCase();
  return table.filter(p => /^codeagent/i.test(p.name)).map(p => {
    const m = /--config-dir\s+"?([^"\s]+)/i.exec(p.cmd); const dir = m ? m[1].toLowerCase().replace(/[\\/]+$/, '') : '';
    const real = m ? (dir === realLower || dir.endsWith('\\.cac') && !dir.includes('hubacp-')) : null;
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
    log('原登录目录 settings.json 修改时间变了', { changedKeys: keys, mineWriters: users.filter(u => u.mine && u.flag !== 'none').length, others: users.filter(u => !u.mine).length });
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
  Object.defineProperty(m, 'cpuByPid', { value: new Map([...tree, ...orphans].map(p => [p.pid, p.cpu100ns])), enumerable: false });
  Object.defineProperty(m, 'atMs', { value: Date.now(), enumerable: false });
  log('内存 ' + label, m);
  (report.memory ||= []).push(m);
  return m;
}
// 两次 measure 之间整棵进程树的 CPU 占用（占全机的百分比；两次都在的进程才算）。
function cpuPct(a, b) {
  let d = 0; for (const [pid, v] of b.cpuByPid) if (a.cpuByPid.has(pid)) d += Math.max(0, v - a.cpuByPid.get(pid));
  const wallMs = b.atMs - a.atMs; if (wallMs <= 0) return null;
  return Math.round(d / 1e4 / (wallMs * os.cpus().length) * 1000) / 10;
}

// ---------- 建会话（真实点击启动中心） ----------
// runMode：启动中心「运行方式」下拉要选的值（Claude Code：'pty' 终端 / 'serve' ACP 试点即 stream-json）；不传就不动。
async function createSession(kind, runMode = null) {
  const before = new Set(await c.eval('[...sessions.keys()]'));
  await c.eval('window.WorkspaceController?.openNewSessionModal?.({})');
  await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width > 0`, '新建会话表单', 30000);
  await sleep(600);
  await until(`!!document.querySelector('.new-session-option[data-kind="${kind}"]')`, '框架按钮 ' + kind, 20000);
  await click(`.new-session-option[data-kind="${kind}"]`);
  await sleep(500);
  if (runMode) {
    const rm = await c.eval(`(() => { const f = document.getElementById('new-session-run-mode-field'), s = document.getElementById('new-session-run-mode'), n = document.getElementById('new-session-run-mode-note');
      if (!s || !f || f.hidden) return { visible: false, note: n && !n.hidden ? n.innerText.slice(0, 200) : '' };
      const opts = [...s.options].map(o => o.value + ':' + o.text); if (s.value !== ${j(runMode)}) { s.value = ${j(runMode)}; s.dispatchEvent(new Event('change', { bubbles: true })); }
      return { visible: true, options: opts, value: s.value }; })()`);
    await sleep(2000);
    rm.note = await c.eval(`(document.getElementById('new-session-run-mode-note')?.innerText || document.getElementById('new-session-run-mode-note')?.title || '').slice(0, 300)`).catch(() => '');
    rm.after = await c.eval(`document.getElementById('new-session-run-mode')?.value || null`).catch(() => null);
    report.runModeField = rm; log('运行方式下拉', rm);
    if (!rm.visible || rm.after !== runMode) throw Object.assign(Error('启动中心选不了运行方式 ' + runMode), { ui: rm });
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
      // 默认模型不可用时弹「换成它并创建」：用原登录目录时不代点（点了会改写账号 settings.json），记下并判失败（12-22 复审）。
      if (confirm) { switched = confirm; log('模型确认弹窗', confirm); if (!report.modelSwitchShot) { report.modelSwitchShot = true; await shot('model-confirm'); }
        report.modelConfirmRefused = [...(report.modelConfirmRefused || []), { kind, text: String(confirm).slice(0, 200) }];
        check(`新建 ${kind}：默认模型可用（没弹「换成它并创建」）`, false, String(confirm).slice(0, 200));
        throw Object.assign(Error('新建 ' + kind + ' 时弹了「换成它并创建」：默认模型不可用，用原登录目录时不代点换模型'), { ui: { modelConfirm: String(confirm).slice(0, 500) } }); }
      await sleep(1000);
    }
  }
  const ms = Date.now() - t;
  if (!sid) {
    const ui = await c.eval(`(() => { const vis = e => e && e.getBoundingClientRect().width > 0; return { modal: [...document.querySelectorAll('.modal, [role=dialog], #new-session-modal')].filter(vis).map(e => e.innerText.replace(/\\s+/g, ' ').slice(0, 800)),
      alerts: [...document.querySelectorAll('[role=alert], .toast, .error, .new-session-error')].filter(vis).map(e => e.innerText.trim()).slice(0, 8) }; })()`).catch(e => String(e));
    throw Object.assign(Error('会话没建出：' + kind), { ui });
  }
  const info = await c.eval(`(() => { const s = sessions.get(${j(sid)}); return s && { kind: s.kind, runMode: s.codeagentRunMode || null, runtimeBackend: s.runtimeBackend || null, model: s.model || s.launchModel || null, channelPrimary: s.channelPrimary || null }; })()`);
  log('会话建出 ' + kind, { sid, ms, pressed, info, switched: !!switched });
  return { sid, ms, info, switched };
}
// --send-delay-s：就绪后再等几秒才发第一句（区分「用户就绪后立刻打字」与「等启动选模型做完」两种情形）。
const sendDelayMs = Number(arg('--send-delay-s', '0')) * 1000;
async function waitPtyReady(sid, ms = 240000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (READY.test(await screenText(sid))) { if (sendDelayMs) await sleep(sendDelayMs); return true; } await sleep(1500); }
  return false;
}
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
  hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'acp-e2 ' + tag, executablePath: exe,
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      // --real-update：走真实用户的更新源（内源），只给 update 用例用；其他用例一律给不可达的源，防隔离副本自升级。
      ...(flag('--real-update') ? {} : { AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]) }),
      ...(flag('--attach-no-mcp') ? { E2E_ATTACH_NO_MCP_FILE: (() => { const f = path.join(root, 'no-mcp.json'); fs.writeFileSync(f, '{"mcpServers":{}}'); return f; })() } : {}),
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
  if (typeof startAutoAllow === 'function' && !flag('--no-auto-allow')) startAutoAllow();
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
      // E：Lite 会话把「后台」真终端打开着量一遍（--backstage）。
      if (flag('--backstage')) check('后台终端打开 #' + sids.length, (await openBackstage(sid, [])).shown);
    }
    if (n === ns[0]) await shot('mem-' + mode + '-n' + n);
    await sleep(settle);
    const a = measure('N=' + n + ' a');
    await sleep(15000);
    const b = measure('N=' + n + ' b');
    (report.memSummary ||= []).push({ n, cpuPct: cpuPct(a, b), count: b.count, totalWsMB: Math.round((a.totalWsMB + b.totalWsMB) / 2), agentWsMB: Math.round((a.agentWsMB + b.agentWsMB) / 2),
      totalPrivMB: Math.round((a.totalPrivMB + b.totalPrivMB) / 2), agentPrivMB: Math.round((a.agentPrivMB + b.agentPrivMB) / 2) });
  }
  await shot('mem-' + mode + '-final');
  report.passed = report.checks.every(x => x.ok);
}

// @@AB_CASES@@
// ================= E2 A/B：①纯 PTY / ②纯 ACP（Lite，关回退）/ ③ACP 主导 + PTY 兜底（Lite 原样） =================
// --agent codeagent|claude；--mode pty|lite|card；--group 1|2|3 只是写进报告的组号（②要配关回退的被测副本）。
const agent = arg('--agent', 'codeagent');
const abMode = arg('--mode', 'pty');
const N = Number(arg('--n', '10'));
report.group = arg('--group', abMode === 'pty' ? '1' : '3'); report.agent = agent; report.abMode = abMode;
const STRUCTURED = abMode === 'structured';
const sessKind = () => agent === 'claude' ? 'claude' : (abMode === 'pty' || STRUCTURED ? 'codeagent' : 'codeagent-lite');
const sessRunMode = () => STRUCTURED ? arg('--structured-run-mode', 'structured') : agent === 'claude' ? (abMode === 'card' ? 'serve' : 'pty') : null;
const ptyCodeagent = () => agent === 'codeagent' && abMode === 'pty';
const samples = report.samples = [];
const sample = (scen, i, ok, detail = {}) => { const x = { scen, i, ok: !!ok, ...detail }; samples.push(x); log(`样本 ${scen}#${i} ${ok ? '成功' : '失败'}`, detail); save(); return x; };
const mark = p => p + Date.now().toString(36).slice(-5).toUpperCase() + Math.floor(Math.random() * 90 + 10);
const rnd4 = () => 1000 + Math.floor(Math.random() * 8999);
const clip = (v, n = 400) => String(v || '').slice(0, n);
const stripFull = raw => String(raw || '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(Number(n) || 1, 200))).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
async function bannerState(sid) {
  const raw = String(await ipc('debug:get-session-buffer', sid).catch(() => '') || ''); const tail = stripFull(raw).slice(-20000);
  return { banner: /★\s*公告|Close\(Alt\+X\)|预告同步/.test(tail), ready: READY.test(tail), len: raw.length };
}
const visibleAlerts = () => c.eval(`[...document.querySelectorAll('[role=alert], .toast, .error, .codex-native-request, .hub-model-notice')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.innerText.replace(/\\s+/g, ' ').trim().slice(0, 200)).slice(0, 6)`).catch(() => []);
const stopSel = sid => `.floating-input-bar[data-session-id="${sid}"] .floating-input-stop`;
const stopVisible = sid => c.eval(`(() => { const b = document.querySelector(${j(stopSel(sid))}); return !!b && b.getBoundingClientRect().width > 0; })()`).catch(() => false);
const sessInfo = sid => c.eval(`(() => { const s = sessions.get(${j(sid)}); return s && { kind: s.kind, runMode: s.codeagentRunMode || null, cardRunMode: s.cardRunMode || null, runtimeBackend: s.runtimeBackend || null, agentRuntime: s.agentRuntime || null, status: s.status || null, cwd: s.cwd || null, model: s.currentModel?.id || s.model || null }; })()`).catch(() => null);
async function closeSess(sid) { const r = await ipc('close-session', sid).catch(e => ({ error: String(e) })); await sleep(4000); return r; }

// ---------- CodeAgent / Claude 自己的会话记录 ----------
// 原登录目录只读本次隔离 Hub 自己建的会话（<dataDir>/state.json 里的 ccSessionId / codeagentSessionId）各自那一个记录 <cac>/projects/*/<编号>.jsonl（12-22 复审）：
//   不按跑前跑后的文件差、不按修改时间认领（同一账号别的会话这期间新建的记录也会出现在差里），别的会话的记录一概不读。
function ownCacRecords() {
  const ids = [...sessionIdsFromHubData(dataDir)], acc = []; let groups = [];
  try { groups = fs.readdirSync(path.join(cac, 'projects'), { withFileTypes: true }).filter(e => e.isDirectory()); } catch { return acc; }
  for (const g of groups) for (const id of ids) { const f = path.join(cac, 'projects', g.name, id + '.jsonl'); if (fs.existsSync(f)) acc.push(f); }
  return acc;
}
// 本脚本自己经 serve 建的会话（不在 Hub 状态里）：按它拿到的编号直接找那一个记录文件。
function cacRecordById(id) {
  if (!id || !/^[\w.-]+$/.test(String(id))) return null;
  let groups = []; try { groups = fs.readdirSync(path.join(cac, 'projects'), { withFileTypes: true }).filter(e => e.isDirectory()); } catch { return null; }
  for (const g of groups) { const f = path.join(cac, 'projects', g.name, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  return null;
}
// 其余只扫本次测试根下的目录（隔离数据目录与测试家目录）；本机真实的 ~/.claude 不扫（Claude 账号一律不用，也不读它的会话）。
const transcriptRoots = () => [dataDir, path.join(root, 'home')];
const transcriptFiles = () => [...ownCacRecords(), ...transcriptRoots().flatMap(d => listJsonl(d))];
function listJsonl(dir, depth = 0, acc = []) {
  if (depth > 7) return acc; let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) { const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|electron-userdata|Cache|GPUCache/i.test(e.name)) listJsonl(p, depth + 1, acc); }
    else if (/\.jsonl$/i.test(e.name)) { try { if (fs.statSync(p).mtimeMs >= t0 - 60000) acc.push(p); } catch {} } }
  return acc;
}
const contentText = v => typeof v === 'string' ? v : Array.isArray(v) ? v.filter(b => b && b.type === 'text').map(b => b.text).join('') : '';
const isToolResult = e => Array.isArray(e.message?.content) && e.message.content.some(b => b && b.type === 'tool_result');
function transcriptTurn(marker) {
  for (const file of transcriptFiles()) {
    let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; } if (!raw.includes(marker)) continue;
    const entries = raw.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    let start = -1; for (let k = entries.length - 1; k >= 0; k--) { const e = entries[k]; if (e.type === 'user' && !isToolResult(e) && contentText(e.message?.content).includes(marker)) { start = k; break; } }
    if (start < 0) continue;
    const prompts = entries.filter(e => e.type === 'user' && !isToolResult(e) && contentText(e.message?.content).includes(marker)).length;
    const texts = [], tools = [], models = new Set(), seen = new Set(); let toolResults = 0, toolErrors = 0;
    for (let k = start + 1; k < entries.length; k++) { const e = entries[k];
      if (e.type === 'user' && !e.isMeta && !isToolResult(e) && contentText(e.message?.content).trim()) break;
      if (e.type === 'user' && isToolResult(e)) { for (const b of e.message.content) if (b.type === 'tool_result') { toolResults++; if (b.is_error) toolErrors++; } }
      if (e.type !== 'assistant') continue; if (e.message?.model) models.add(e.message.model);
      (Array.isArray(e.message?.content) ? e.message.content : []).forEach((b, bi) => { const key = (e.uuid || e.message?.id) + ':' + bi; if (seen.has(key)) return; seen.add(key);
        if (b.type === 'text') texts.push(b.text);
        if (b.type === 'tool_use') tools.push({ name: b.name, file: clip(b.input && (b.input.file_path || b.input.path || b.input.filePath || b.input.command), 160) }); }); }
    return { file: path.basename(file), dir: path.basename(path.dirname(file)), prompt: contentText(entries[start].message.content), promptCount: prompts, text: texts.join('\n'), tools, toolResults, toolErrors, models: [...models] };
  }
  return null;
}
const norm = v => String(v || '').normalize('NFKC').replace(/[\s#*`>|_~\-]/g, '');
function lcsLen(a, b) {
  if (a.length > 6000 || b.length > 6000) { a = a.slice(0, 6000); b = b.slice(0, 6000); }
  let prev = new Uint16Array(b.length + 1), cur = new Uint16Array(b.length + 1);
  for (let x = 1; x <= a.length; x++) { for (let y = 1; y <= b.length; y++) cur[y] = a[x - 1] === b[y - 1] ? prev[y - 1] + 1 : Math.max(prev[y], cur[y - 1]); [prev, cur] = [cur, prev]; }
  return prev[b.length];
}
function compareText(card, trans) {
  const a = norm(card), b = norm(trans); const l = lcsLen(a, b);
  let firstDiff = -1; for (let k = 0; k < Math.max(a.length, b.length); k++) if (a[k] !== b[k]) { firstDiff = k; break; }
  return { equal: a === b, cardLen: a.length, transLen: b.length, lcs: l, missing: b.length - l, extra: a.length - l, firstDiff,
    around: firstDiff >= 0 ? { card: a.slice(Math.max(0, firstDiff - 20), firstDiff + 40), trans: b.slice(Math.max(0, firstDiff - 20), firstDiff + 40) } : null };
}
// 卡片里某一轮（从带标记的提问起）的文字。
async function cardTurn(sid, marker) { await c.eval(`activeSessionId === ${j(sid)} || selectSession(${j(sid)})`).catch(() => {}); const ov = await overlayText(); const p = ov.lastIndexOf(marker); return p >= 0 ? ov.slice(p) : ''; }
async function cardToolEls(marker) {
  return c.eval(`(() => { const root = document.querySelector('#msg-overlay'); if (!root) return [];
    const all = [...root.querySelectorAll('[class*="tool"], [class*="step"], details, summary')].filter(e => e.getBoundingClientRect().width > 0);
    const texts = []; for (const e of all) { const t = e.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160); if (t && !texts.some(x => x.t === t)) texts.push({ c: String(e.className || e.tagName).slice(0, 60), t }); }
    return texts.slice(-30); })()`).catch(() => []);
}
async function sendAndWait(sid, text, re, ms = 240000, opts = { keepView: true }) {
  const t = Date.now(); let sendError = null;
  await sendText(sid, text, opts).catch(e => { sendError = String(e.message || e); });
  const ok = !sendError && await waitOverlay(sid, re, ms);
  return { ok, ms: Date.now() - t, sendError };
}
// 打开「后台」真终端：按钮按下 + 有可见 xterm + 终端里出现 expect 里的每个字样。返回用时和终端尾巴。
async function openBackstage(sid, expect = [], ms = 90000) {
  await c.eval(`activeSessionId === ${j(sid)} || selectSession(${j(sid)})`).catch(() => {}); await sleep(800);
  const has = await c.eval('(() => { const b = document.querySelector("#btn-backstage"); return !!b && !b.hidden && b.getBoundingClientRect().width > 0; })()').catch(() => false);
  if (!has) return { button: false, shown: false };
  const t = Date.now();
  if (await c.eval('document.querySelector("#btn-backstage")?.getAttribute("aria-pressed")') !== 'true') await click('#btn-backstage');
  let shown = false, buf = '', dom = '', got = false;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1500)) {
    shown = await c.eval(`(() => { const b = document.querySelector('#btn-backstage'); const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
      return b?.getAttribute('aria-pressed') === 'true' && [...document.querySelectorAll('.xterm')].some(vis); })()`).catch(() => false);
    buf = stripFull(await ipc('debug:get-session-buffer', sid).catch(() => ''));
    dom = await c.eval(`(() => { const x = [...document.querySelectorAll('.xterm')].find(e => e.getBoundingClientRect().width > 0); return x ? (x.querySelector('.xterm-rows')?.innerText || x.innerText || '') : ''; })()`).catch(() => '');
    got = expect.every(w => buf.includes(String(w)) || dom.includes(String(w)));
    if (shown && got) break;
  }
  return { button: true, shown, got, ms: Date.now() - t, inBuf: expect.map(w => buf.includes(String(w))), inDom: expect.map(w => dom.includes(String(w))), bufTail: clip(buf.replace(/[ \t]+\n/g, '\n').slice(-700), 700), domTail: clip(dom.slice(-500), 500), bufLen: buf.length };
}
async function closeBackstage() {
  if (await c.eval('document.querySelector("#btn-backstage")?.getAttribute("aria-pressed")').catch(() => null) === 'true') await click('#btn-backstage');
  await sleep(1500);
  return c.eval(`!(document.querySelector('#btn-backstage')?.getAttribute('aria-pressed') === 'true')`).catch(() => false);
}
async function newSession() {
  const t = Date.now(); const r = await createSession(sessKind(), sessRunMode());
  if (STRUCTURED && r.info?.channelPrimary !== 'structured') throw Object.assign(Error('会话没有走结构化主通道'), { info: r.info });
  const box = `.floating-input-bar[data-session-id="${r.sid}"] .floating-input-box`;
  await until(`!!document.querySelector(${j(box)})`, '输入框', 60000);
  return { ...r, boxMs: Date.now() - t };
}
async function readyForNext(sid) { if (ptyCodeagent()) await waitPtyReady(sid, 180000); else await sleep(agent === 'claude' ? 8000 : 4000); }

// 权限确认：像用户一样点输入框上方那条「允许 Write: … [允许]」（Lite 默认逐个工具问；PTY 默认 bypass 不问）。全程轮询，每次点击记一笔。
report.permClicks = [];
let permTimer = null;
function startAutoAllow() {
  if (permTimer) return;
  permTimer = setInterval(() => { if (!c) return; c.eval(`(() => { const b = [...document.querySelectorAll('button')].filter(x => x.getBoundingClientRect().width > 0).find(x => x.innerText.trim() === '允许');
      if (!b) return ''; const row = (b.parentElement && b.parentElement.innerText || '').replace(/\s+/g, ' ').slice(0, 160); b.click(); return row; })()`)
    .then(row => { if (row) { report.permClicks.push({ at: Date.now(), row }); log('点了允许', row); } }).catch(() => {}); }, 1500);
  permTimer.unref();
}
const permSince = at => report.permClicks.filter(x => x.at >= at).length;

// ---------- suite：S1 新建立刻发首句 → S2 换模型后发一句 → S4 工具读写 → S9/D 后台真终端与卡片一致 ----------
async function caseSuite() {
  await bootHub('suite-' + agent + '-' + abMode);
  const twoModels = [];
  for (let i = 1; i <= N; i++) {
    let sid = null;
    try {
      // S1
      const t = Date.now();
      const made = await newSession(); sid = made.sid;
      const screen = ptyCodeagent() ? await bannerState(sid) : null;
      const n1 = rnd4(), mk1 = mark('S1');
      const a1 = await sendAndWait(sid, `${mk1} 请只回复数字 ${n1}`, new RegExp(`${n1}[\\s\\S]*${n1}`));
      const tr1 = transcriptTurn(mk1);
      sample('S1', i, a1.ok, { createMs: made.ms, boxMs: made.boxMs, answerMs: a1.ms, totalMs: Date.now() - t, screenAtSend: screen, switched: !!made.switched, info: made.info, sendError: a1.sendError,
        promptCount: tr1 ? tr1.promptCount : 0, alerts: a1.ok ? undefined : await visibleAlerts() });
      if (!a1.ok) { await shot(`suite-s1-fail-${i}`).catch(() => {}); }
      // S2（只测 CodeAgent：两种方式都走 codeagent:switch-model）。用原登录目录时跳过：切模型会改写账号 settings.json。
      if (agent === 'codeagent' && codeAgentLogin) { if (i === 0) log('S2 切模型已跳过：用原登录目录时切模型会改写账号 settings.json'); report.s2Skipped = '用原登录目录时不切模型'; }
      else if (agent === 'codeagent') {
        await readyForNext(sid);
        // 模型清单可能还在读（Lite 首次要等 serve 读回）：像用户点开菜单后等一会儿，最多 90 秒。
        let listed = null; const tl = Date.now();
        for (const end = Date.now() + 90000; Date.now() < end; await sleep(3000)) { listed = await ipc('codeagent:session-models', { sessionId: sid }).catch(e => ({ error: String(e) })); if (listed && Array.isArray(listed.options) && listed.options.length) break; }
        const listMs = Date.now() - tl;
        const options = (listed && Array.isArray(listed.options) ? listed.options : []).filter(o => o && o.id && !o.disabled && o.available !== false);
        if (!twoModels.length) { report.modelOptions = options.map(o => ({ id: o.id, label: o.label, provider: o.provider })).slice(0, 20); }
        const cur = (await sessInfo(sid))?.model;
        const cands = options.filter(o => o.id !== cur);
        const pick = cands[(i - 1) % Math.max(1, Math.min(2, cands.length))];
        if (!pick) sample('S2', i, false, { error: '没有可换的模型', listMs, listed: clip(j(listed), 300) });
        else {
          const ts = Date.now();
          const sw = await ipc('codeagent:switch-model', { sessionId: sid, modelId: pick.id, ...(pick.provider ? { provider: pick.provider, providerLabel: pick.providerLabel, menuLabel: pick.menuLabel } : {}) }).catch(e => ({ ok: false, message: String(e) }));
          const switchMs = Date.now() - ts;
          await sleep(1500);
          const n2 = rnd4(), mk2 = mark('S2');
          const a2 = sw && sw.ok ? await sendAndWait(sid, `${mk2} 请只回复数字 ${n2}`, new RegExp(`${n2}[\\s\\S]*${n2}`)) : { ok: false, ms: 0 };
          await sleep(2000);
          const tr2 = transcriptTurn(mk2);
          const usedModel = tr2 ? tr2.models : [];
          const want = String(pick.id).toLowerCase();
          const modelOk = usedModel.some(m => String(m).toLowerCase().includes(want) || want.includes(String(m).toLowerCase()));
          sample('S2', i, !!(sw && sw.ok) && a2.ok && modelOk, { listMs, from: cur, to: pick.id, switchOk: !!(sw && sw.ok), switchMode: sw && sw.mode, switchMsg: clip(sw && (sw.message || sw.error), 200), switchMs, answerOk: a2.ok, answerMs: a2.ms, transcriptModels: usedModel, modelOk,
            alerts: a2.ok ? undefined : await visibleAlerts() });
        }
      }
      // S4 工具读写
      await readyForNext(sid);
      const mk4 = mark('T'); const fname = `e2e-${mk4}.txt`; const p4 = Date.now();
      const a4 = await sendAndWait(sid, `${mk4} 请调用工具完成：先在当前工作目录新建文件 ${fname}，内容只有一行 ${mk4}-OK；再调用工具读取这个文件；最后只回复你读到的文件内容。`,
        new RegExp(`${mk4}-OK[\\s\\S]*${mk4}-OK`), 300000);
      // 卡片里思考过程也会带出这串字：再等这一轮真正结束（停止按钮消失）才核对文件和步骤。
      for (const end = Date.now() + 180000; Date.now() < end && await stopVisible(sid); ) await sleep(1000);
      a4.ms = Date.now() - p4;
      await sleep(4000);
      const info = await sessInfo(sid);
      const dirs = [info && info.cwd, work, root, os.homedir()].filter(Boolean);
      const where = dirs.map(d => path.join(d, fname)).find(p => fs.existsSync(p));
      const content = where ? fs.readFileSync(where, 'utf8') : null;
      const tr4 = transcriptTurn(mk4);
      const turnText = await cardTurn(sid, mk4);
      // 卡片把工具步骤折成「工具 N 条」：像用户一样点开最后一个，再读里面列出的步骤。
      const proc = await c.eval(`(async () => { const all = [...document.querySelectorAll('#msg-overlay .chat-process')].filter(e => e.getBoundingClientRect().width > 0); const el = all.pop(); if (!el) return null;
        const head = el.innerText.replace(/\s+/g, ' ').trim().slice(0, 80);
        if (el.tagName === 'DETAILS') el.open = true; else { const h = el.querySelector('summary, button, [role=button], .chat-process-head') || el; h.click(); }
        await new Promise(r => setTimeout(r, 1200));
        // 里面还有一层「活动 N」折叠：逐层点开（最多 3 轮），看到的才是用户点开后能看到的工具步骤。
        for (let k = 0; k < 3; k++) { const closed = [...el.querySelectorAll('details:not([open])')]; if (!closed.length) break; closed.forEach(d => { d.open = true; }); await new Promise(r => setTimeout(r, 800)); }
        const box = el.tagName === 'DETAILS' ? el : (el.closest('.chat-process') || el).parentElement || el;
        return { head, tag: el.tagName, open: el.open === true || el.getAttribute('aria-expanded') === 'true', text: (el.innerText + ' || ' + (el.nextElementSibling ? el.nextElementSibling.innerText : '')).replace(/\s+/g, ' ').slice(0, 2000) }; })()`).catch(e => ({ error: String(e) }));
      const els = [...await cardToolEls(mk4), ...(proc && proc.text ? [{ c: 'expanded', t: proc.text }] : [])];
      const declared = proc && /工具\s*(\d+)\s*条/.exec(proc.head || '');
      const toolsInTrans = tr4 ? tr4.tools : [];
      const shownTools = toolsInTrans.map(tl => ({ name: tl.name, nameShown: new RegExp(tl.name, 'i').test(turnText) || els.some(e => new RegExp(tl.name, 'i').test(e.t)),
        fileShown: turnText.includes(fname) || els.some(e => e.t.includes(fname)) }));
      const fileOk = !!content && content.trim() === `${mk4}-OK`;
      const countMatch = !!declared && Number(declared[1]) === toolsInTrans.length;
      sample('S4', i, a4.ok && fileOk && toolsInTrans.length >= 2 && countMatch && shownTools.every(x => x.nameShown || x.fileShown), { answerMs: a4.ms, answerOk: a4.ok, permPrompts: permSince(p4), fileOk, declaredCount: declared ? Number(declared[1]) : null, countMatch, proc, fileAt: where ? path.dirname(where).split(os.homedir()).join('~') : null,
        transTools: toolsInTrans, toolResults: tr4 && tr4.toolResults, toolErrors: tr4 && tr4.toolErrors, shownTools, cardEls: els.slice(-12), cardTurn: clip(turnText, 900), alerts: await visibleAlerts() });
      if (i <= 2) await shot(`suite-s4-${i}`).catch(() => {});
      // S9 + D：后台真终端里能看到同一轮的提问和回答；工具步骤是否也在
      const bs = await openBackstage(sid, a1.ok ? [String(n1), `${mk4}-OK`] : [`${mk4}-OK`]);
      if (i <= 2) await shot(`suite-s9-${i}`).catch(() => {});
      const toolInTerm = toolsInTrans.map(tl => new RegExp(tl.name, 'i').test(bs.bufTail + bs.domTail) || (bs.bufTail + bs.domTail).includes(fname));
      const back = bs.button ? await closeBackstage() : null;
      await sleep(1500);
      const ovBack = await cardTurn(sid, mk4);
      sample('S9', i, bs.shown && bs.got && back !== false && ovBack.includes(`${mk4}-OK`), { ...bs, toolInTerm, backToCard: back, cardStillHas: ovBack.includes(`${mk4}-OK`) });
    } catch (error) {
      sample('ERR', i, false, { error: String(error.message || error), ui: error.ui });
      await shot(`suite-err-${i}`).catch(() => {});
    }
    if (sid) await closeSess(sid);
  }
}

// ---------- long：S3 长回答完整性 + S5 中途停止 ----------
const TOPICS = ['HARQ 的原理与工程取舍', '比例公平调度', 'CSI 反馈与预编码', '链路自适应与 OLLA', '小区间干扰协调', '载波聚合', '功率控制', '波束管理', '随机接入流程', 'DRX 节能', 'MU-MIMO 配对'];
async function caseLong() {
  await bootHub('long-' + agent + '-' + abMode);
  let sid = null;
  for (let i = 1; i <= N; i++) {
    try {
      if (!sid || (i - 1) % 5 === 0) { if (sid) await closeSess(sid); sid = (await newSession()).sid; await readyForNext(sid); }
      // S3
      const mk = mark('L');
      const prompt = `${mk} 请写一篇约 2500 字的中文说明文，主题：${TOPICS[i % TOPICS.length]}。要求：纯文本，不用任何 Markdown 符号；共 10 段，每段约 250 字；每段开头写段号标记 [P1]、[P2]……[P10]；全文最后单独一行写 [END]。`;
      const t = Date.now();
      await sendText(sid, prompt, { keepView: true });
      let region = '', done = false;
      for (const end = Date.now() + 480000; Date.now() < end; await sleep(2000)) {
        const turn = await cardTurn(sid, mk); const q = turn.indexOf('[END]。'); region = q >= 0 ? turn.slice(q + 6) : '';
        if (region.includes('[END]') && !(await stopVisible(sid))) { done = true; break; }
      }
      const doneMs = Date.now() - t;
      await sleep(6000);
      const turn = await cardTurn(sid, mk);
      const tr = transcriptTurn(mk);
      const transAns = tr ? tr.text.slice(Math.max(0, tr.text.indexOf('[P1]')), tr.text.lastIndexOf('[END]') >= 0 ? tr.text.lastIndexOf('[END]') + 5 : undefined) : '';
      // 卡片里同一轮先有「思考过程」（也会复述 [P1]…[END] 的要求），回答在后：用记录里正文开头 24 个字在卡片里找最后一次出现处当起点。
      const cardN = norm(turn), transN = norm(transAns), head = transN.slice(0, 24);
      const st = head ? cardN.lastIndexOf(head) : -1, endIdx = cardN.lastIndexOf('[END]');
      const cardAns = st >= 0 ? cardN.slice(st, endIdx >= st ? endIdx + 5 : undefined) : '';
      const cmp = compareText(cardAns, transAns);
      const markers = Array.from({ length: 10 }, (_, k) => cardAns.split(`[P${k + 1}]`).length - 1);
      const garbled = (turn.match(/\uFFFD/g) || []).length;
      const long = cmp.transLen >= 2000;
      sample('S3', i, done && long && st >= 0 && cmp.equal && markers.every(x => x === 1) && !garbled, { doneMs, done, startFound: st >= 0, ...cmp, markers, garbled, transFound: !!tr, promptCount: tr && tr.promptCount,
        cardHead: st < 0 ? clip(cardN.slice(-300), 300) : undefined });
      if (!cmp.equal && i <= 3) await shot(`long-s3-diff-${i}`).catch(() => {});
      // S5
      await readyForNext(sid);
      const mk5 = mark('P');
      await sendText(sid, `${mk5} 请写一篇约 4000 字的中文文章，主题：${TOPICS[(i + 5) % TOPICS.length]}，分 15 节，每节都要详细，纯文本。`, { keepView: true });
      let started = false; const ts = Date.now();
      // 发出后至少 15 秒、且停止按钮还在（回答进行中）才点停止；PTY 卡片要等记录落盘才长字，不以卡片字数为准。
      await sleep(15000);
      for (const end = Date.now() + 105000; Date.now() < end; await sleep(1000)) { if (await stopVisible(sid)) { started = true; break; } }
      const startMs = Date.now() - ts; const lenAtStop = (await cardTurn(sid, mk5)).length;
      let stopMs = null, stopped = false, grewAfter = null, transGrew = null;
      if (started && await stopVisible(sid)) {
        const tc = Date.now(); await click(stopSel(sid));
        for (const end = Date.now() + 30000; Date.now() < end; await sleep(300)) if (!(await stopVisible(sid))) { stopped = true; break; }
        stopMs = Date.now() - tc;
        await sleep(3000);
        const l1 = (await cardTurn(sid, mk5)).length; const tr1 = (transcriptTurn(mk5) || {}).text || '';
        await sleep(10000);
        const l2 = (await cardTurn(sid, mk5)).length; const tr2 = (transcriptTurn(mk5) || {}).text || '';
        grewAfter = l2 - l1; transGrew = tr2.length - tr1.length;
      }
      await readyForNext(sid);
      const n6 = rnd4(), mk6 = mark('C');
      const a6 = await sendAndWait(sid, `${mk6} 请只回复数字 ${n6}`, new RegExp(`${n6}[\\s\\S]*${n6}`));
      sample('S5', i, started && stopped && stopMs <= 5000 && grewAfter === 0 && a6.ok, { started, startMs, lenAtStop, stopped, stopMs, cardGrewAfter: grewAfter, transGrewAfter: transGrew, nextOk: a6.ok, nextMs: a6.ms, alerts: a6.ok ? undefined : await visibleAlerts() });
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); await shot(`long-err-${i}`).catch(() => {}); if (sid) { await closeSess(sid); sid = null; } }
  }
  if (sid) await closeSess(sid);
}

// ---------- input：S6 多行草稿 / 特殊字符 / 2 万字 —— 对比 CodeAgent 记录里收到的原文 ----------
async function caseInput() {
  await bootHub('input-' + abMode);
  const { sid } = await newSession(); await readyForNext(sid);
  const kinds = String(arg('--sub', 'multi,special,long')).split(',');
  for (let i = 1; i <= N; i++) for (const sub of kinds) {
    try {
      const mk = mark(sub[0].toUpperCase()), n = rnd4();
      let body;
      if (sub === 'multi') body = `${mk} 第一行 alpha\n第二行：  两个空格  和\t制表符\n\n第四行（上面空一行）结尾 ${i}\n请只回复数字 ${n}`;
      else if (sub === 'special') body = `${mk} "%PATH%" ^& | < > 'q' \`back\` $HOME \${x} C:\\测试 目录\\文件.txt 😀 \\n 字面 <script>alert(1)</script> 请只回复数字 ${n}`;
      else body = `${mk} 下面是一段很长的文字，你只需回复数字 ${n}。\n` + ('压测长文本第' + '一二三四五六七八九十'.repeat(4) + '段。').repeat(400).slice(0, 20000) + `\n结尾标记 ${mk}-TAIL`;
      const a = await sendAndWait(sid, body, new RegExp(`${n}[\\s\\S]*${n}`), 300000);
      await sleep(2000);
      const tr = transcriptTurn(mk);
      const got = tr ? tr.prompt : '';
      const exact = got === body || got.includes(body);
      const crlf = got.replace(/\r\n/g, '\n') === body.replace(/\r\n/g, '\n') || got.replace(/\r\n/g, '\n').includes(body);
      const firstDiff = (() => { for (let k = 0; k < Math.max(got.length, body.length); k++) if (got[k] !== body[k]) return k; return -1; })();
      sample('S6-' + sub, i, a.ok && (exact || crlf), { answerOk: a.ok, answerMs: a.ms, exact, sentLen: body.length, gotLen: got.length, promptCount: tr && tr.promptCount, firstDiff,
        around: firstDiff >= 0 ? { sent: j(body.slice(Math.max(0, firstDiff - 10), firstDiff + 30)), got: j(got.slice(Math.max(0, firstDiff - 10), firstDiff + 30)) } : null, sendError: a.sendError, alerts: a.ok ? undefined : await visibleAlerts() });
      await readyForNext(sid);
    } catch (error) { sample('ERR', i, false, { sub, error: String(error.message || error) }); }
  }
}

// ---------- recover：S7 结束 CLI/serve 进程后的恢复 + A 回答一半时结束（看改道、重复执行、历史）+ Hub 重启后恢复 ----------
function myAgentProcs(kindWanted) {
  const table = processTable(); const mine = treeOf(table, hub.pid); const byPid = new Map(table.map(p => [p.pid, p]));
  // 只认本隔离 Hub 进程树里的进程（树本身就保证是自己的）；不再按账号目录字符串匹配——公司 TEMP 是短路径 <短名>~1，命令行里可能是长路径，曾因此一个都没找到。
  const all = table.filter(p => mine.has(p.pid) && /^codeagentcli\.exe$/i.test(p.name));
  const hit = all.filter(p => (kindWanted === 'serve' ? /\bserve\b/.test(p.cmd) && /--token\s/.test(p.cmd) && !/--server-url/.test(p.cmd)
    : !/\bserve\b/.test(p.cmd) && !/--server-url/.test(p.cmd) && !/^codeagentcli\.exe$/i.test((byPid.get(p.ppid) || {}).name || '')));
  if (!hit.length) log('没找到要结束的 ' + kindWanted + ' 进程', { candidates: all.map(p => ({ pid: p.pid, parent: (byPid.get(p.ppid) || {}).name, cmd: String(p.cmd).replace(/--token\s+\S+/g, '--token ***').slice(0, 220) })) });
  return hit;
}
function endProcs(list) { const ended = []; for (const p of list) { try { process.kill(p.pid); ended.push(p.pid); } catch {} } return ended; }
async function clickRecoveryButton() {
  return c.eval(`(() => { const r = document.querySelector('[data-e2e-review-unknown="1"]'); if (r && r.getBoundingClientRect().width) { r.click(); return 'review-unknown'; }
    const want = ['已核对，继续', '重启会话并重发', '重启会话', '只重启', '重连', '重新连接', '重新启动', '恢复会话', '重启', '重发'];
    const b = [...document.querySelectorAll('button')].filter(x => x.getBoundingClientRect().width > 0).find(x => want.includes(x.innerText.trim()));
    if (!b) return ''; const t = b.innerText.trim(); b.click(); return t; })()`).catch(() => '');
}
// 用户点提示按钮也没恢复时的下一步：右键会话「重启」（renderer.js restartSessionInPlace，没有就走 restart-session）。
async function menuRestart(sid) {
  const t = Date.now();
  const r = await c.eval(`(async () => { try { if (typeof restartSessionInPlace === 'function') { await restartSessionInPlace(${j(sid)}); return 'inplace'; } } catch (e) { return 'err:' + e.message; }
    return 'ipc:' + JSON.stringify(await require('electron').ipcRenderer.invoke('restart-session', ${j(sid)})).slice(0, 80); })()`).catch(e => 'eval-err:' + String(e.message || e));
  await sleep(3000); await readyForNext(sid).catch(() => {});
  return { how: r, ms: Date.now() - t };
}
async function caseRecover() {
  await bootHub('recover-' + abMode + '-g' + report.group);
  const procKind = abMode === 'pty' ? 'cli' : 'serve';
  let { sid } = await newSession(); await readyForNext(sid);
  const warm = rnd4(); await sendAndWait(sid, `${mark('W')} 请只回复数字 ${warm}`, new RegExp(`${warm}[\\s\\S]*${warm}`));
  // S7 空闲时结束进程
  for (let i = 1; i <= N; i++) {
    try {
      if (flag('--fresh') && i > 1) { await closeSess(sid); sid = (await newSession()).sid; await readyForNext(sid); const wf = rnd4(); await sendAndWait(sid, `${mark('W')} 请只回复数字 ${wf}`, new RegExp(`${wf}[\s\S]*${wf}`)); }
      await readyForNext(sid);
      const ended = endProcs(myAgentProcs(procKind));
      const t = Date.now(); await sleep(3000);
      const before = await sessInfo(sid);
      const n = rnd4(), mk = mark('K');
      await sendText(sid, `${mk} 请只回复数字 ${n}`, { keepView: true }).catch(() => {});
      let auto = await waitOverlay(sid, new RegExp(`${n}[\\s\\S]*${n}`), 120000), action = '', manual = false;
      const shown = await visibleAlerts();
      let menu = null, menuOk = false, buttonMs = null;
      if (!auto) { const tb = Date.now(); action = await clickRecoveryButton(); if (action) { await sleep(5000); if (!/重发/.test(action)) await sendText(sid, `${mk} 请只回复数字 ${n}`, { keepView: true }).catch(() => {}); manual = await waitOverlay(sid, new RegExp(`${n}[\\s\\S]*${n}`), 60000); } buttonMs = Date.now() - tb;
        if (!manual) { menu = await menuRestart(sid); await sendText(sid, `${mk} 请只回复数字 ${n}`, { keepView: true }).catch(() => {}); menuOk = await waitOverlay(sid, new RegExp(`${n}[\\s\\S]*${n}`), 120000); manual = menuOk; } }
      const after = await sessInfo(sid);
      sample('S7-kill', i, ended.length > 0 && (auto || manual), { ended, auto, manual, action, buttonMs, menu, menuOk, path: auto ? 'auto' : menuOk ? 'menu-restart' : manual ? 'button' : 'none', ms: Date.now() - t, before: before && before.runMode, after: after && { runMode: after.runMode, backend: after.runtimeBackend, agentRuntime: after.agentRuntime }, shown });
      if (!auto && !manual) { await shot(`recover-kill-${i}`).catch(() => {}); await closeSess(sid); sid = (await newSession()).sid; await readyForNext(sid); }
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); }
  }
  // A 回答进行到一半时结束：用「追加一行」的工具任务，看文件会不会被写两遍、结果丢不丢、历史接不接得上
  const nA = Number(arg('--na', String(N)));
  for (let i = 1; i <= nA; i++) {
    try {
      if (flag('--fresh') && (i > 1 || N > 0)) { await closeSess(sid); sid = (await newSession()).sid; await readyForNext(sid); const wf = rnd4(); await sendAndWait(sid, `${mark('W')} 请只回复数字 ${wf}`, new RegExp(`${wf}[\s\S]*${wf}`)); }
      await readyForNext(sid);
      const mk = mark('A'), fname = `e2e-append-${mk}.txt`;
      await sendText(sid, `${mk} 请依次完成：1) 先用 Bash 工具执行 sleep 20（或 PowerShell 的 Start-Sleep 20）；2) 再调用工具在当前工作目录的文件 ${fname} 末尾追加一行 ${mk}-LINE（文件不存在就新建）；3) 最后只回复 已追加。`, { keepView: true });
      // 等它开始执行（停止按钮出现或卡片里出现工具步骤），再结束进程
      for (const end = Date.now() + 60000; Date.now() < end; await sleep(1000)) if (await stopVisible(sid)) break;
      await sleep(6000);
      const midInfo = await sessInfo(sid);
      const ended = endProcs(myAgentProcs(procKind));
      const t = Date.now();
      // 观察 120 秒：会话有没有改成终端方式、出了什么提示、点了什么
      let switchedToPty = false, action = '', notices = [];
      for (const end = Date.now() + 120000; Date.now() < end; await sleep(3000)) {
        const inf = await sessInfo(sid); if (inf && midInfo && inf.runMode !== midInfo.runMode) switchedToPty = true;
        for (const a of await visibleAlerts()) if (!notices.includes(a)) notices.push(a);
        if (!(await stopVisible(sid)) && Date.now() - t > 20000) break;
      }
      action = await clickRecoveryButton(); await sleep(4000);
      // 继续问：历史接不接得上
      const nB = rnd4(), mkB = mark('H');
      const cont = await sendAndWait(sid, `${mkB} 你上一轮被要求追加的那一行文字是什么？只回复那一行，然后空格再写数字 ${nB}`, new RegExp(`${mk}-LINE[\\s\\S]*${nB}[\\s\\S]*${mk}-LINE[\\s\\S]*${nB}|${nB}[\\s\\S]*${mk}-LINE[\\s\\S]*${nB}`), 240000);
      let menuA = null, cont2 = null;
      if (!cont.ok) { menuA = await menuRestart(sid); const nC = rnd4(), mkC = mark('H');
        cont2 = await sendAndWait(sid, `${mkC} 你上上轮被要求追加的那一行文字是什么？只回复那一行，然后空格再写数字 ${nC}`, new RegExp(`${nC}[\\s\\S]*${nC}`), 180000);
        cont2.historyText = clip((await cardTurn(sid, mkC)).slice(0, 400), 300); cont2.historyHasLine = cont2.historyText.includes(`${mk}-LINE`); }
      await sleep(15000);
      const info = await sessInfo(sid);
      const dirs = [info && info.cwd, work, root].filter(Boolean);
      const where = dirs.map(d => path.join(d, fname)).find(p => fs.existsSync(p));
      const lines = where ? fs.readFileSync(where, 'utf8').split(/\r?\n/).filter(l => l.includes(`${mk}-LINE`)).length : 0;
      const tr = transcriptTurn(mk);
      sample('A-midkill', i, ended.length > 0 && (cont.ok || !!(cont2 && cont2.ok && cont2.historyHasLine)) && lines <= 1, { menuA, cont2, ended, switchedToPty, runModeMid: midInfo && midInfo.runMode, runModeAfter: info && { runMode: info.runMode, backend: info.runtimeBackend, agentRuntime: info.agentRuntime }, notices: notices.slice(0, 6), action,
        fileLines: lines, duplicated: lines > 1, lost: lines === 0, historyOk: cont.ok, contMs: cont.ms, transTools: tr && tr.tools, promptCount: tr && tr.promptCount });
      if (i <= 2 || !cont.ok) await shot(`recover-A-${i}`).catch(() => {});
      if (!cont.ok && !(cont2 && cont2.ok)) { await closeSess(sid); sid = (await newSession()).sid; await readyForNext(sid); }
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); }
  }
  // Hub 重启后恢复
  const nR = Number(arg('--nr', String(N)));
  let lastN = rnd4(); await readyForNext(sid);
  let preOk = (await sendAndWait(sid, `${mark('R')} 请只回复数字 ${lastN}`, new RegExp(`${lastN}[\\s\\S]*${lastN}`))).ok;
  for (let i = 1; i <= nR; i++) {
    try {
      await gracefulQuit(hub); hub = null; await sleep(4000);
      const t = Date.now(); await bootHub('restart-' + i);
      const still = await c.eval(`sessions.has(${j(sid)})`);
      let hist = false, cont = { ok: false, ms: 0 };
      if (still) {
        await c.eval(`selectSession(${j(sid)})`); await sleep(6000);
        await readyForNext(sid);
        hist = (await overlayText()).includes(String(lastN));
        // 先看有没有「核对」决策卡：有就像用户一样点「已核对，继续」，记下来
        const alertsBefore = await visibleAlerts(); let ack = '';
        if (alertsBefore.some(x => /核对/.test(x))) { ack = await clickRecoveryButton(); await sleep(3000); }
        const n = rnd4(); cont = await sendAndWait(sid, `${mark('R')} 请只回复数字 ${n}`, new RegExp(`${n}[\\s\\S]*${n}`), 180000);
        if (!cont.ok) { const act = await clickRecoveryButton(); await sleep(3000); const n2 = rnd4(); const c2 = await sendAndWait(sid, `${mark('R')} 请只回复数字 ${n2}`, new RegExp(`${n2}[\\s\\S]*${n2}`), 180000); cont.retry = { act, ok: c2.ok, ms: c2.ms }; if (c2.ok) { cont.ok = true; lastN = n2; } }
        else lastN = n;
        cont.ack = ack; cont.alertsBefore = alertsBefore;
      }
      sample('S7-restart', i, still && hist && cont.ok, { preOk, ack: cont.ack, alertsBefore: cont.alertsBefore, retry: cont.retry, still, hist, contOk: cont.ok, restoreMs: Date.now() - t, contMs: cont.ms, info: await sessInfo(sid), alerts: cont.ok ? undefined : await visibleAlerts() });
      if (!cont.ok || i === 1) await shot(`restart-${i}`).catch(() => {}); preOk = cont.ok;
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); break; }
  }
}

// ---------- B：serve 启动失败后的冷却改道。先存「运行方式 = 轻量共享」，第一个会话起 serve 时在就绪前结束它，之后再建 N 个会话 ----------
async function createCodeagentSaved(runMode) {
  // 选 CodeAgent（不是 Lite 入口）+ 运行方式下拉选 serve：属于「保存的运行方式」，冷却期会被改道。
  return createSession('codeagent', runMode);
}
async function caseCooldown() {
  await bootHub('cooldown-g' + report.group);
  // 触发：建会话的同时盯着 serve 进程，一出现就结束（重复到 Hub 记下失败或 90 秒）
  let trig = null; const tt = Date.now(); let killed = [];
  const watcher = (async () => { for (const end = Date.now() + 90000; Date.now() < end && !trig; ) { const l = myAgentProcs('serve'); if (l.length) killed.push(...endProcs(l)); await sleep(200); } })();
  let first = null; try { first = await createCodeagentSaved('serve'); } catch (error) { first = { error: String(error.message || error), ui: error.ui }; }
  for (const end = Date.now() + 90000; Date.now() < end; await sleep(2000)) { const inf = first && first.sid ? await sessInfo(first.sid) : null; if (inf && inf.runMode !== 'serve') { trig = 'fallback'; break; } if (killed.length >= 3 && Date.now() - tt > 60000) break; }
  trig = trig || 'timeout'; await watcher;
  const firstInfo = first && first.sid ? await sessInfo(first.sid) : null;
  const shown = await visibleAlerts();
  await shot('cooldown-trigger').catch(() => {});
  let firstAns = null;
  if (first && first.sid) { await readyForNext(first.sid); const n = rnd4(); firstAns = await sendAndWait(first.sid, `${mark('B')} 请只回复数字 ${n}`, new RegExp(`${n}[\\s\\S]*${n}`)); }
  sample('B-trigger', 0, !!firstAns && firstAns.ok, { trig, killed, firstInfo, shown, firstUsableMs: Date.now() - tt, firstAns, fallbackLog: (hub.log ? hub.log() : []).filter(l => /codeagent-serve|冷却|fallback/.test(l)).slice(-15) });
  if (first && first.sid) await closeSess(first.sid);
  for (let i = 1; i <= N; i++) {
    try {
      const t = Date.now(); const s = await createCodeagentSaved('serve'); const inf = await sessInfo(s.sid);
      const notice = await visibleAlerts();
      if (inf && inf.runMode !== 'serve') await waitPtyReady(s.sid, 180000); else await sleep(4000);
      const n = rnd4(); const a = await sendAndWait(s.sid, `${mark('B')} 请只回复数字 ${n}`, new RegExp(`${n}[\\s\\S]*${n}`));
      sample('B-after', i, a.ok, { runMode: inf && inf.runMode, routedToPty: inf && inf.runMode !== 'serve', usableMs: Date.now() - t, answerMs: a.ms, notice, runModeNote: report.runModeField && report.runModeField.note });
      if (i === 1) await shot('cooldown-after-1').catch(() => {});
      await closeSess(s.sid);
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error), ui: error.ui }); }
  }
}

// ---------- C：Lite 后台终端附着——开/关内存差、后台打字与前台发送同时进行是否打架、关后台后前台照常 ----------
async function typeInTerminal(text) {
  const ok = await c.eval(`(() => { const x = [...document.querySelectorAll('.xterm')].find(e => e.getBoundingClientRect().width > 0); const ta = x && x.querySelector('textarea'); if (!ta) return false; ta.focus(); return true; })()`).catch(() => false);
  if (!ok) return false;
  await c.send('Input.insertText', { text }); await sleep(400);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  return true;
}
// 附着终端那一支：本 Hub 进程树里命令行带 --server-url 的 codeagentcli 及其全部子进程（含 MCP）。
function attachedSubtree(label) {
  const table = processTable(); const mine = treeOf(table, hub.pid);
  const roots = table.filter(p => mine.has(p.pid) && /^codeagentcli/i.test(p.name) && /--server-url/.test(p.cmd));
  const ids = new Set(); for (const r of roots) for (const id of treeOf(table, r.pid)) ids.add(id);
  // 附着终端外面套的那层壳（PTY 宿主 / powershell / cmd）也算进点后台的代价：取 root 的父进程，若它在本 Hub 树里且不是 Hub 本体。
  const shells = roots.map(r => table.find(p => p.pid === r.ppid)).filter(p => p && mine.has(p.pid) && !/^AI Hub Community\.exe$/i.test(p.name));
  for (const s of shells) ids.add(s.pid);
  const list = table.filter(p => ids.has(p.pid));
  const sum = k => Math.round(list.reduce((a, p) => a + p[k], 0) / 1048576);
  const byName = Object.entries(list.reduce((a, p) => { a[p.name] = a[p.name] || { n: 0, wsMB: 0 }; a[p.name].n++; a[p.name].wsMB += p.ws / 1048576; return a; }, {})).map(([k, v]) => ({ name: k, n: v.n, wsMB: Math.round(v.wsMB) }));
  const all = measure(label);
  const m = { label, roots: roots.length, procs: list.length, wsMB: sum('ws'), privMB: sum('priv'), mcpProcs: list.filter(p => /python|uv|node|npx|bun/i.test(p.name) && !/^codeagentcli/i.test(p.name)).length, byName, totalWsMB: all.totalWsMB, totalPrivMB: all.totalPrivMB, totalCount: all.count };
  Object.defineProperty(m, 'all', { value: all, enumerable: false });
  log('附着支 ' + label, m); return m;
}
// 开后台后新出现的进程按「祖先链」归类：看多出来的 MCP 是谁起的（serve 还是附着终端）。
function newProcsByChain(beforePids, label) {
  const table = processTable(); const mine = treeOf(table, hub.pid); const byPid = new Map(table.map(p => [p.pid, p]));
  const fresh = table.filter(p => mine.has(p.pid) && !beforePids.has(p.pid));
  const tag = p => p.name.replace(/\.exe$/i, '') + (/--server-url/.test(p.cmd) ? '[attach]' : /\bserve\b/.test(p.cmd) && /codeagent/i.test(p.name) ? '[serve]' : '');
  const groups = {};
  for (const p of fresh) { const chain = []; let q = byPid.get(p.ppid);
    for (let k = 0; q && k < 6 && q.pid !== hub.pid; k++, q = byPid.get(q.ppid)) chain.push(tag(q) + (beforePids.has(q.pid) ? '*' : ''));
    const key = tag(p) + ' <- ' + chain.join(' <- '); groups[key] = groups[key] || { n: 0, wsMB: 0 }; groups[key].n++; groups[key].wsMB += p.ws / 1048576; }
  const out = Object.entries(groups).map(([k, v]) => ({ chain: k, n: v.n, wsMB: Math.round(v.wsMB) })).sort((a, b) => b.wsMB - a.wsMB);
  log('新进程来源 ' + label, { fresh: fresh.length, groups: out.slice(0, 15) }); return out.slice(0, 15);
}
async function caseAttach() {
  baselinePids = new Set(processTable().map(p => p.pid));
  await bootHub('attach-' + abMode + (flag('--attach-no-mcp') ? '-nomcp' : ''));
  report.attachNoMcp = flag('--attach-no-mcp');
  const { sid } = await newSession(); await readyForNext(sid);
  const w = rnd4(); await sendAndWait(sid, `${mark('W')} 请只回复数字 ${w}`, new RegExp(`${w}[\\s\\S]*${w}`));
  // 一、内存：开后台 → 回卡片后 30 秒、150 秒（3 分钟保留期内）→ 200、260 秒（应已释放）
  const nMem = Number(arg('--nmem', '3'));
  for (let i = 1; i <= nMem; i++) {
    try {
      await sleep(15000);
      const base0 = attachedSubtree(`M#${i} 基线 a`); await sleep(15000); const base = attachedSubtree(`M#${i} 基线 b`);
      const before = new Set(processTable().map(p => p.pid));
      const bs = await openBackstage(sid, [String(w)]);
      await sleep(25000);
      const open1 = attachedSubtree(`M#${i} 后台开 +25s`); const chains = newProcsByChain(before, `M#${i}`); await sleep(15000); const open2 = attachedSubtree(`M#${i} 后台开 +40s`);
      const cpuBase = cpuPct(base0.all, base.all), cpuOpen = cpuPct(open1.all, open2.all);
      const back = await closeBackstage(); const tc = Date.now();
      const at = async s => { const wait = s * 1000 - (Date.now() - tc); if (wait > 0) await sleep(wait); return attachedSubtree(`M#${i} 回卡片 +${s}s`); };
      const k30 = await at(30), k150 = await at(150), r200 = await at(200), r260 = await at(260);
      sample('C-mem', i, bs.shown && back && r260.procs === 0, { openMs: bs.ms, base: { totalWsMB: base.totalWsMB, totalPrivMB: base.totalPrivMB, totalCount: base.totalCount },
        open: [open1, open2].map(x => ({ procs: x.procs, wsMB: x.wsMB, privMB: x.privMB, mcpProcs: x.mcpProcs, totalWsMB: x.totalWsMB, byName: x.byName })),
        keep30: { procs: k30.procs, wsMB: k30.wsMB, privMB: k30.privMB, totalWsMB: k30.totalWsMB }, keep150: { procs: k150.procs, wsMB: k150.wsMB, privMB: k150.privMB, totalWsMB: k150.totalWsMB },
        rel200: { procs: r200.procs, wsMB: r200.wsMB, totalWsMB: r200.totalWsMB, totalPrivMB: r200.totalPrivMB, totalCount: r200.totalCount },
        rel260: { procs: r260.procs, wsMB: r260.wsMB, totalWsMB: r260.totalWsMB, totalPrivMB: r260.totalPrivMB, totalCount: r260.totalCount },
        chains, backToBaseWsMB: r260.totalWsMB - base.totalWsMB, backToBasePrivMB: r260.totalPrivMB - base.totalPrivMB, cpuBase, cpuOpen });
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); await closeBackstage().catch(() => {}); }
  }
  // 一点五（#457）：在后台终端里让它读文件——参数被接受（附着进程在、终端没报错）、工具仍由 serve 执行（记录里有 Read 与结果）、答对。
  const nTool = Number(arg('--ntool', '2'));
  for (let i = 1; i <= nTool; i++) {
    try {
      const info = await sessInfo(sid); const dir = (info && info.cwd) || work;
      const mk = mark('RT'), secret = mark('SEC'); const fname = `e2e-read-${mk}.txt`; fs.writeFileSync(path.join(dir, fname), secret + '\n');
      const bs = await openBackstage(sid, []);
      const table = processTable(); const mine = treeOf(table, hub.pid);
      const attach = table.filter(p => mine.has(p.pid) && /^codeagentcli/i.test(p.name) && /--server-url/.test(p.cmd));
      const argsAccepted = attach.length > 0 && attach.every(p => !flag('--attach-no-mcp') || /--strict-mcp-config/.test(p.cmd));
      const typed = await typeInTerminal(`${mk} 请调用工具读取当前目录的文件 ${fname}，只回复文件里的内容`);
      let tr = null; for (const end = Date.now() + 240000; Date.now() < end; await sleep(3000)) { tr = transcriptTurn(mk); if (tr && tr.text.includes(secret)) break; }
      const term = stripFull(await ipc('debug:get-session-buffer', sid).catch(() => ''));
      const termErr = /unknown option|error:|Error:|无法识别|不支持/i.test(term.slice(-3000));
      const servePids = table.filter(p => mine.has(p.pid) && / serve /.test(p.cmd) && /--token /.test(p.cmd)).map(p => p.pid);
      sample('C-termtool', i, bs.shown && argsAccepted && typed && !!tr && tr.tools.some(t => /read/i.test(t.name)) && tr.toolResults > 0 && tr.text.includes(secret) && !termErr,
        { noMcp: flag('--attach-no-mcp'), argsAccepted, attachProcs: attach.length, attachCmdHasStrict: attach.map(p => /--strict-mcp-config/.test(p.cmd)), typed, tools: tr && tr.tools, toolResults: tr && tr.toolResults, answered: !!tr && tr.text.includes(secret), termErr, servePids: servePids.length, termTail: clip(term.slice(-500), 500) });
      await closeBackstage(); await sleep(3000);
    } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); await closeBackstage().catch(() => {}); }
  }
  // 二、后台终端里打字 + 前台卡片同时发一句：打架、串话、关后台后前台是否照常（--n 个样本，后台一直开着）
  const nX = Number(arg('--nx', String(N)));
  if (nX > 0) {
    const bs = await openBackstage(sid, [String(w)]);
    for (let i = 1; i <= nX; i++) {
      try {
        const nT = rnd4(), nC = rnd4(), mkT = mark('BT'), mkC = mark('FC');
        await openBackstage(sid, []);
        const typed = await typeInTerminal(`${mkT} 请只回复数字 ${nT}`);
        await sleep(300);
        const sentCard = await sendText(sid, `${mkC} 请只回复数字 ${nC}`, { keepView: true }).then(() => true, e => String(e.message || e));
        let termOk = false, cardOk = false; const t = Date.now();
        for (const end = Date.now() + 300000; Date.now() < end && !(termOk && cardOk); await sleep(3000)) {
          const trT = transcriptTurn(mkT), trC = transcriptTurn(mkC);
          termOk = !!trT && trT.text.includes(String(nT)); cardOk = !!trC && trC.text.includes(String(nC));
        }
        const trT = transcriptTurn(mkT), trC = transcriptTurn(mkC);
        const cross = !!((trT && trT.text.includes(String(nC))) || (trC && trC.text.includes(String(nT))));
        await closeBackstage(); await sleep(2500);
        const cardT = await cardTurn(sid, mkT), cardC = await cardTurn(sid, mkC);
        const n3 = rnd4(); const after = await sendAndWait(sid, `${mark('AF')} 请只回复数字 ${n3}`, new RegExp(`${n3}[\\s\\S]*${n3}`));
        sample('C-cross', i, typed && sentCard === true && termOk && cardOk && !cross && after.ok, { typed, sentCard, termAnswered: termOk, cardAnswered: cardOk, cross, waitMs: Date.now() - t,
          termTurnInCard: cardT.includes(String(nT)), cardTurnInCard: cardC.includes(String(nC)), promptCounts: [trT && trT.promptCount, trC && trC.promptCount], afterOk: after.ok, afterMs: after.ms });
        if (i <= 2) await shot(`attach-cross-${i}`).catch(() => {});
      } catch (error) { sample('ERR', i, false, { error: String(error.message || error) }); await closeBackstage().catch(() => {}); }
    }
    void bs;
  }
}

// ---------- #467：serve 的上下文、压缩、思考强度接口（只访问本 Hub 自己起的 127.0.0.1 serve） ----------
function serveHost() {
  const table = processTable(); const mine = treeOf(table, hub.pid);
  const p = table.find(x => mine.has(x.pid) && /^codeagentcli/i.test(x.name) && /\bserve\b/.test(x.cmd) && /--token/.test(x.cmd) && !/--server-url/.test(x.cmd));
  if (!p) return null; const port = (p.cmd.match(/--port\s+(\d+)/) || [])[1], token = (p.cmd.match(/--token\s+(\S+)/) || [])[1];
  return port && token ? { port: Number(port), token, pid: p.pid } : null;
}
function serveCall(h, method, pathname, body, ms = 30000) {
  const http = require('http'); const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: h.port, path: pathname, method, timeout: ms,
      headers: { Authorization: `Bearer ${h.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, res => {
      let t = ''; res.setEncoding('utf8'); res.on('data', d => { if (t.length < 400000) t += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(t); } catch {} resolve({ status: res.statusCode, text: t, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', e => resolve({ status: 0, text: String(e.message || e), json: null }));
    if (data) req.write(data); req.end();
  });
}
const brief = r => ({ status: r.status, keys: r.json && typeof r.json === 'object' ? Object.keys(r.json).slice(0, 30) : null, head: clip(r.text, 600) });
function jsonlById(id) { const own = cacRecordById(id); if (own) return own; for (const f of transcriptFiles()) if (path.basename(f, '.jsonl') === id) return f; return null; }
function readEntries(f) { try { return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } }
// 某轮（带标记）之后的 assistant 块：思考字数、正文
function turnBlocks(entries, marker) {
  let start = -1; entries.forEach((e, k) => { if (e.type === 'user' && contentText(e.message?.content).includes(marker)) start = k; });
  if (start < 0) return null; let think = 0, thinkBlocks = 0, text = '', redacted = 0; const types = new Set();
  for (let k = start + 1; k < entries.length; k++) { const e = entries[k]; if (e.type === 'user' && !isToolResult(e) && contentText(e.message?.content).trim()) break;
    if (e.type !== 'assistant') continue;
    for (const b of (Array.isArray(e.message?.content) ? e.message.content : [])) { types.add(b.type);
      if (b.type === 'thinking') { thinkBlocks++; think += String(b.thinking || b.text || '').length; }
      if (b.type === 'redacted_thinking') redacted++;
      if (b.type === 'text') text += b.text; } }
  return { think, thinkBlocks, redacted, text: clip(text, 200), types: [...types] };
}
async function caseProbe() {
  baselinePids = new Set(processTable().map(p => p.pid));
  await bootHub('probe-' + abMode);
  const { sid } = await newSession(); await readyForNext(sid);
  const w = rnd4(), mk = mark('P0'); const first = await sendAndWait(sid, `${mk} 请只回复数字 ${w}`, new RegExp(`${w}[\\s\\S]*${w}`));
  const info = await sessInfo(sid); const h = serveHost(); const tr = transcriptTurn(mk);
  report.probe = { first: first.ok, cwd: info && info.cwd, host: h && { port: h.port, pid: h.pid }, hubThread: tr && tr.file };
  if (!h || !info || !info.cwd) { sample('P-host', 1, false, { info, h: !!h }); return; }
  const q = '?directory=' + encodeURIComponent(info.cwd);
  const hubId = tr ? path.basename(tr.file, '.jsonl') : null;
  // 0. 有没有接口文档
  const docs = {};
  for (const p of ['/doc', '/openapi.json', '/api/v1/doc', '/api/v2/doc', '/api/v1/openapi.json', '/api/v2/openapi.json']) {
    const r = await serveCall(h, 'GET', p); docs[p] = r.status;
    if (r.status === 200 && !report.probe.docPaths) {
      const paths = (r.text.match(/"\/api\/v[12]\/[^"]+"/g) || []).map(s => s.slice(1, -1));
      report.probe.docPaths = [...new Set(paths)].filter(s => /summar|context|compact|think|message|session/i.test(s)).slice(0, 80); report.probe.docFrom = p;
      report.probe.docThinking = clip((r.text.match(/.{0,300}budget_tokens.{0,300}/) || [''])[0], 700);
    }
  }
  report.probe.docs = docs;
  // ① 上下文
  const enc = encodeURIComponent;
  const ctxHub = hubId ? await serveCall(h, 'GET', `/api/v1/session/${enc(hubId)}/context${q}`) : { status: -1, text: 'no hub id' };
  const ctxHub2 = hubId ? await serveCall(h, 'GET', `/api/v2/session/${enc(hubId)}/context${q}`) : { status: -1, text: '' };
  const getHub = hubId ? await serveCall(h, 'GET', `/api/v2/session/${enc(hubId)}${q}`) : { status: -1, text: '' };
  sample('P1-context', 1, ctxHub.status === 200 && !!ctxHub.json, { hubId, v1: brief(ctxHub), v2: brief(ctxHub2), session: brief(getHub) });
  // ③ 思考强度：另开一个 serve 会话（不碰 Hub 的会话），同一类题用 5 种 thinking 各问一次
  const sess = await serveCall(h, 'POST', '/api/v2/session' + q, { title: 'e2-probe467', permission_mode: 'bypassPermissions' });
  const pid = sess.json && sess.json.id; report.probe.probeSession = { status: sess.status, id: pid };
  // 原登录目录模式不指定模型（12-22 定：指定模型可能改写账号设置）：只记下 Hub 会话用的模型，探针会话用账号默认模型。
  const hubModel = getHub.json && getHub.json.model ? { providerID: getHub.json.model.providerID, modelID: getHub.json.model.id } : null;
  const model = null;
  report.probe.model = null; report.probe.hubModel = hubModel;
  const variants = [['none', undefined], ['disabled', { type: 'disabled' }], ['b8k', { type: 'enabled', budget_tokens: 8000 }], ['b32k', { type: 'enabled', budget_tokens: 32000 }], ['b64k', { type: 'enabled', budget_tokens: 64000 }]];
  if (pid) for (let vi = 0; vi < variants.length; vi++) {
    const [name, thinking] = variants[vi];
    const a = 11 + Math.floor(Math.random() * 80), b = 11 + Math.floor(Math.random() * 80), m = mark('TH' + name), want = String(a * b + a);
    const body = { parts: [{ type: 'text', text: `${m} 计算 ${a}*${b}+${a} 等于多少？最后一行只写结果数字。` }], permission_mode: 'bypassPermissions', ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) };
    const t = Date.now(); const r = await serveCall(h, 'POST', `/api/v2/session/${enc(pid)}/prompt_async${q}`, body);
    let blk = null, f = null;
    for (const end = Date.now() + 240000; Date.now() < end; await sleep(3000)) { f = f || jsonlById(pid); if (!f) continue; blk = turnBlocks(readEntries(f), m); if (blk && blk.text.includes(want)) break; }
    const right = !!blk && blk.text.includes(want);
    sample('P3-thinking', vi + 1, r.status >= 200 && r.status < 300 && right, { variant: name, post: brief(r), ms: Date.now() - t, right,
      think: blk && blk.think, thinkBlocks: blk && blk.thinkBlocks, redacted: blk && blk.redacted, types: blk && blk.types, file: f && path.basename(f) });
    await sleep(2000);
  }
  // ② 压缩：在探针会话上调 summarize，看压缩标记、记录行数与 context 前后变化，再确认还能接着问
  if (pid) {
    const f = jsonlById(pid); const before = readEntries(f); const ctxB = await serveCall(h, 'GET', `/api/v1/session/${enc(pid)}/context${q}`);
    const tries = []; let accepted = null;
    for (const p of [`/api/v2/session/${enc(pid)}/summarize${q}`, `/api/v1/session/${enc(pid)}/summarize${q}`]) {
      const r = await serveCall(h, 'POST', p, model || {}, 120000); tries.push({ path: p.replace(q, ''), ...brief(r) });
      if (r.status >= 200 && r.status < 300) { accepted = p; break; }
    }
    let after = before, marker = null; const t = Date.now();
    if (accepted) for (const end = Date.now() + 120000; Date.now() < end; await sleep(2000)) {
      after = readEntries(jsonlById(pid) || f);
      const hit = after.slice(before.length).find(e => /compact|summar/i.test(JSON.stringify(e).slice(0, 4000)));
      if (hit) { marker = { type: hit.type, subtype: hit.subtype || null, keys: Object.keys(hit).slice(0, 20), head: clip(JSON.stringify(hit), 400) }; break; }
    }
    const ctxA = await serveCall(h, 'GET', `/api/v1/session/${enc(pid)}/context${q}`);
    const msgs = await serveCall(h, 'GET', `/api/v2/session/${enc(pid)}/message${q}`);
    const n = rnd4(), m2 = mark('PC');
    await serveCall(h, 'POST', `/api/v2/session/${enc(pid)}/prompt_async${q}`, { parts: [{ type: 'text', text: `${m2} 请只回复数字 ${n}` }], permission_mode: 'bypassPermissions', ...(model ? { model } : {}) });
    let cont = false;
    for (const end = Date.now() + 120000; Date.now() < end && !cont; await sleep(3000)) { const blk = turnBlocks(readEntries(jsonlById(pid) || f), m2); cont = !!blk && blk.text.includes(String(n)); }
    sample('P2-summarize', 1, !!accepted && !!marker && cont, { tries, accepted: accepted && accepted.replace(q, ''), markerMs: marker ? Date.now() - t : null, marker,
      linesBefore: before.length, linesAfter: after.length, ctxBefore: brief(ctxB), ctxAfter: brief(ctxA),
      messages: { status: msgs.status, count: Array.isArray(msgs.json) ? msgs.json.length : null, head: clip(msgs.text, 300) }, continueOk: cont });
  }
}

async function main() {
  if (caseName === 'selftest') fs.mkdirSync(out, { recursive: true }); else prepare();
  log('准备完成', { case: caseName, agent, mode: abMode, group: report.group, n: N });
  if (caseName === 'selftest') { hub = { log: () => [], selftest: true }; check('自测占位', true); return; }
  if (caseName === 'mem') await caseMem();
  else if (caseName === 'suite') await caseSuite();
  else if (caseName === 'long') await caseLong();
  else if (caseName === 'input') await caseInput();
  else if (caseName === 'recover') await caseRecover();
  else if (caseName === 'cooldown') await caseCooldown();
  else if (caseName === 'attach') await caseAttach();
  else if (caseName === 'probe') await caseProbe();
  else throw Error('未知用例 ' + caseName);
  // 汇总：每个场景 N 次里几次成功
  const by = {}; for (const x of samples) { const k = x.scen; by[k] = by[k] || { n: 0, ok: 0 }; by[k].n++; if (x.ok) by[k].ok++; }
  report.summary = by; log('汇总', by);
  check('跑完（样本成败见 summary，不以此判失败）', true);
}

// 收尾：账号目录被改、Hub 没能正常退出都算失败；最终报告在退出之后才写。
// 自测注入：E2E_INJECT_QUIT_FAIL=1 让退出失败，E2E_INJECT_CAC_CHANGE=1 模拟账号目录被改（--case selftest 不起 Hub，只跑收尾）。
const quitHub = process.env.E2E_INJECT_QUIT_FAIL === '1' ? async () => { throw Error('注入的退出失败'); } : async h => (h.selftest ? { ok: true, selftest: true } : gracefulQuit(h));
async function finalize() {
  try { if (c && hub && hub.pid) await shot('99-final'); } catch {}
  try { if (hub && hub.log) fs.writeFileSync(path.join(out, 'hub-main.log'), hub.log().join(String.fromCharCode(10))); } catch {}
  // 隔离 Hub 没确认退出（抛错或进程还在）：判失败，原登录目录只核对不删（quitOk:false）。
  let quitOk = true;
  if (hub) {
    try { report.teardown = await quitHub(hub); if (!hub.selftest && hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); }
    catch (error) { quitOk = false; report.teardownError = String(error.message || error); check('隔离 Hub 正常退出', false, report.teardownError); }
  }
  // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改（E2E_INJECT_CAC_CHANGE=1 模拟被改）
  report.realCacFieldsAfter = cacFields();
  report.realCacChangedKeys = changedKeys(report.realCacFieldsBefore, report.realCacFieldsAfter);
  try {
    // 探针另开的 serve 会话不在 Hub 状态里：把脚本自己拿到的编号一并交给收尾删。
    const done = codeAgentLogin.finish({ dataDir, quitOk, sessionIds: [report.probe && report.probe.probeSession && report.probe.probeSession.id].filter(Boolean) });
    if (process.env.E2E_INJECT_CAC_CHANGE === '1') { done.settingsUnchanged = false; done.changed = ['injected-change']; }
    report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
    if (!done.settingsUnchanged) check('原登录目录未被改动（收尾核对）', false, { changed: done.changed, fatal: (done.fatal || []).slice(0, 20), changedKeys: report.realCacChangedKeys, events: (report.realCacEvents || []).length });
  } catch (error) { check('原登录目录收尾', false, String(error.message || error).slice(0, 200)); }
  report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
  report.finishedAt = new Date().toISOString(); save();
  console.log('REPORT ' + path.join(out, 'report.json'));
  process.exit(report.passed ? 0 : 1);
}
main().catch(error => { report.error = String(error.stack || error); if (error.ui) report.errorUi = error.ui; console.error(error); })
  .finally(finalize);
