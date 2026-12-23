'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 真机回归（2026-12-16 同事反馈，v5.6.343）：CodeAgent 装在 D 盘自定义目录，Hub 起的是 codeagent-node.exe（Node 交互界面），
// 卡片报「CodeAgent serve 未能就绪」。在绿区专用已登录测试账号下跑，不改动原安装：
//   1. 把本机 CodeAgentCLI 整份复制到 D 盘自定义目录 <D:\hubtest-20261216-ca-node-*\Code_Agent\CodeAgentCLI>（codeagent-node.exe 复制成实体文件，
//      和同事一样与官方入口壳同在顶层）；Hub 的 PATH 里去掉原安装目录（同事的自定义目录不在 PATH 上）。
//   2. 老用户升级（卡片方式）：隔离数据目录里预置旧版本存下的错误选择（定位中心 state.json 与 tool-discovery.json 都指向 codeagent-node.exe），
//      启动 Hub → 建 CodeAgent 会话 → 发一道算术题 → 卡片收到正确回答；两份记录被自动改写为入口壳。
//   3. 新手手选（终端方式）：全新数据目录，经定位中心手选 codeagent-node.exe（与「手动选择…」同一 IPC）→ 提示已改用入口壳 →
//      建 CodeAgent 会话（终端方式）→ 收到正确回答；终端里没有出现 Node 的欢迎语。
//   每步都查：副本目录下没有「codeagent-node.exe 不带参数」的进程，有副本里 bin\codeagentcli.exe 在跑。
// 结束：退出 Hub，只结束副本目录里本测试起的进程（按 PID），删掉副本。结果只回布尔值与分类，不回账号、提示原文与日志。
// 用法：node tests/e2e-20261216-codeagent-node-runtime-real.js --codeagent-config <用户目录>\.cac --on-test-machine [--codeagent-dir "C:\Program Files\CodeAgentCLI"] [--drive D:]
// 复制的只是 CodeAgent 程序目录（不含账号）；账号目录用原目录、不改设置文件，每个 Hub 退出后只删本次会话记录并核对。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const argv = process.argv.slice(2);
const arg = (name, dflt = '') => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const SRC = arg('--codeagent-dir', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'CodeAgentCLI'));
const PATH_KEY = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
const DRIVE = arg('--drive', fs.existsSync('D:/') ? 'D:' : 'C:'); // 绿区只有 C 盘：退到 C 盘根下的自定义目录（同样不在 Program Files、不在 PATH 上）
const j = JSON.stringify;
const pause = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { ok: false, stage: 'init', checks: [], phases: {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); console.error((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? ' ' + j(detail) : '')); return !!ok; };

function challenge() {
  const left = 100 + crypto.randomInt(1, 899), right = crypto.randomInt(100, 999);
  return { prompt: '请把 ' + left + ' 和 ' + right + ' 按顺序拼接，直接回复这六位数字，不带空格，不使用工具。', answer: String(left) + String(right) };
}
function inspectScreen(sid) {
  const shown = el => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const sess = sessions.get(sid);
  const node = document.querySelector('#msg-overlay');
  const current = activeSessionId === sid && !!sess;
  const cards = who => current && node ? [...node.querySelectorAll('.turn-card.' + who)].filter(shown).map(c => c.innerText || '') : [];
  return { current, kind: sess?.kind, mode: sess?.codeagentRunMode || '', state: current ? getSessionRuntimeTruth(sess).state : '',
    users: cards('user'), replies: cards('assistant'), screen: node?.innerText || '' };
}
// 副本目录下的进程（只读）：命令行与可执行文件路径。
function procsUnder(dir) {
  const ps = `$d=${j(dir.toLowerCase())}; Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($d)) -or ($_.CommandLine -and $_.CommandLine.ToLower().Contains($d)) } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; exe=$_.ExecutablePath; cmd=$_.CommandLine } } | ConvertTo-Json -Compress`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
    if (!out) return [];
    const v = JSON.parse(out);
    return Array.isArray(v) ? v : [v];
  } catch { return []; }
}
function bareNode(procs, nodeExe) {
  // 「codeagent-node.exe 不带任何参数」= 进了 Node 交互界面（同事截图里的那条命令）。
  return procs.filter(p => String(p.exe || '').toLowerCase() === nodeExe.toLowerCase()
    && !String(p.cmd || '').replace(/^\s*"[^"]*"|^\s*\S+/, '').trim());
}

async function oneTurn(c, label, wantMode) {
  const wait = async (fn, ms = 60000) => { const end = Date.now() + ms; do { const r = await fn(); if (r) return r; await pause(500); } while (Date.now() < end); throw Error('TIMEOUT_' + label); };
  const clicks = async selector => {
    const point = await wait(() => c.eval('(() => {const e=document.querySelector(' + j(selector) + '); if (!e || e.disabled) return null; e.scrollIntoView({block:"center"}); const r=e.getBoundingClientRect(); const x=r.left+r.width/2,y=r.top+r.height/2; return r.width && r.height && e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()'));
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  };
  await wait(() => c.eval('typeof sessions!=="undefined" && typeof getSessionRuntimeTruth==="function" && !!window.WorkspaceController?.openNewSessionModal'), 90000);
  const prior = new Set(await c.eval('[...sessions.keys()]'));
  const task = challenge();
  await c.eval('void window.WorkspaceController.openNewSessionModal({})');
  const option = '.new-session-option[data-kind="codeagent"]';
  await wait(() => c.eval('!!document.querySelector(' + j(option) + ')?.offsetWidth'));
  if (!await c.eval('document.querySelector(' + j(option) + ').getAttribute("aria-pressed")==="true"')) await clicks(option);
  await wait(() => c.eval('document.querySelector(' + j(option) + ')?.getAttribute("aria-pressed")==="true"'));
  await clicks('#new-session-submit');
  const sid = await wait(async () => (await c.eval('[...sessions.keys()]')).find(id => !prior.has(id)), 90000);
  const state = () => c.eval('(' + inspectScreen.toString() + ')(' + j(sid) + ')');
  const info = await wait(async () => { const st = await state(); return st.current && st; });
  const box = '.floating-input-bar[data-session-id="' + sid + '"] .floating-input-box';
  await clicks(box);
  await c.send('Input.insertText', { text: task.prompt });
  await wait(() => c.eval('document.querySelector(' + j(box) + ')?.textContent.includes(' + j(task.prompt) + ')'), 10000);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const started = Date.now();
  let last = null;
  const replied = await wait(async () => {
    last = await state();
    if (['failed', 'interrupted'].includes(last.state)) throw Error('TURN_FAILED_' + label);
    return last.state === 'completed' && last.replies.some(s => new RegExp('(^|\\D)' + task.answer + '(\\D|$)').test(s));
  }, 240000).catch(e => { report.phases[label + 'Error'] = e.message; return false; });
  const fallback = /卡片方式这次没起来|serve 未能就绪/.test(last?.screen || '');
  const buffer = await c.eval("require('electron').ipcRenderer.invoke('debug:get-session-buffer', " + j(sid) + ")").catch(() => '');
  return { sid, kind: info.kind, mode: last?.mode || info.mode, replied: !!replied, ms: Date.now() - started, fallback,
    nodeRepl: /Welcome to Node\.js/i.test(String(buffer || '') + (last?.screen || '')), wantMode };
}

async function runHub({ label, dataDir, home, work, pathEnv, before, mode, ca }) {
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label, windowMode: 'hidden',
      extraEnv: { ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: work, DEEPSEEK_API_KEY: '',
        AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0', [PATH_KEY]: pathEnv } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const extra = before ? await before(c) : {};
    const turn = await oneTurn(c, label, mode);
    const procs = procsUnder(ca.dir);
    // 副本里的 CodeAgent 在跑：可执行文件在副本 bin 下，或命令行经副本的入口壳 / 命令行启动。
    const binDir = path.dirname(ca.cli).toLowerCase() + path.sep;
    turn.cliRunning = procs.some(p => String(p.exe || '').toLowerCase().startsWith(binDir)
      || [ca.bat, ca.cliBat, ca.cli].some(f => String(p.cmd || '').toLowerCase().includes(f.toLowerCase())));
    // 只回文件名与参数个数，便于看清起的是什么（不回完整命令行）。
    turn.procs = procs.map(p => `${path.basename(String(p.exe || '?'))}:${String(p.cmd || '').split(/\s+/).length}`);
    turn.bareNode = bareNode(procs, ca.node).length;
    report.pids = [...new Set([...(report.pids || []), ...procs.map(p => p.pid)])];
    return { ...extra, ...turn };
  } finally {
    if (c) { try { c.close(); } catch { /* 已断 */ } }
    // 隔离 Hub 没确认退出：原登录目录只核对不删（quitOk:false），判失败。
    let quitOk = true;
    if (hub) { try { await gracefulQuit(hub, { captureDiagnostics: false }); if (hub.isAlive && hub.isAlive()) throw Error('still alive'); } catch { report.hubExitError = true; quitOk = false; } }
    const done = codeAgentLogin.finish({ dataDir, quitOk });
    report.codeAgentRecordsRemoved = (report.codeAgentRecordsRemoved || 0) + done.removed.length;
    check(label + '：隔离 Hub 正常退出', quitOk);
    check(label + '：原登录目录的设置文件没被改动', done.settingsUnchanged, done.fatal.length ? { fatal: done.fatal.map(f => path.basename(f)) } : undefined);
  }
}

async function main() {
  if (process.platform !== 'win32') throw Error('WINDOWS_ONLY');
  if (!fs.existsSync(path.join(SRC, 'bin', 'codeagentcli.exe')) && !fs.existsSync(path.join(SRC, 'current.json'))) throw Error('NO_CODEAGENT_INSTALL');
  const copyRoot = fs.mkdtempSync(path.join(DRIVE + '\\', 'hubtest-20261216-ca-node-'));
  report.copyRoot = copyRoot; report.drive = DRIVE;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-ca-node-'));
  try {
    report.stage = 'copy';
    const dir = path.join(copyRoot, 'Code_Agent', 'CodeAgentCLI');
    // dereference：codeagent-node.exe 原是指向原安装 node\node.exe 的符号链接，复制成实体文件，副本自成一体、不碰原安装。
    fs.cpSync(SRC, dir, { recursive: true, dereference: true, filter: src => !/[\\/]active_pids\.txt$/i.test(src) });
    const ca = { dir, node: path.join(dir, 'codeagent-node.exe'), bat: path.join(dir, 'codeagent.bat'), cliBat: path.join(dir, 'codeagentcli.bat'), cli: path.join(dir, 'bin', 'codeagentcli.exe') };
    if (!fs.existsSync(ca.node)) fs.copyFileSync(path.join(dir, 'node', 'node.exe'), ca.node);
    check('副本里同时有 codeagent-node.exe 和官方入口壳（与同事目录一致）', fs.existsSync(ca.node) && fs.existsSync(ca.bat) && fs.existsSync(ca.cliBat));
    const srcLow = path.resolve(SRC).toLowerCase();
    const pathEnv = String(process.env.PATH || process.env.Path || '').split(';').filter(p => p && path.resolve(p.replace(/"/g, '')).toLowerCase() !== srcLow).join(';');

    // ---- 2. 老用户升级 · 卡片方式 ----
    report.stage = 'upgrade-card';
    const d1 = path.join(tmp, 'data1');
    fs.mkdirSync(path.join(d1, 'harness-locator'), { recursive: true });
    fs.writeFileSync(path.join(d1, 'harness-locator', 'state.json'), j({ manual: { codeagent: ca.node }, nodePins: {}, results: {} }));
    fs.writeFileSync(path.join(d1, 'tool-discovery.json'), j({ choices: { codeagent: ca.node }, last: { codeagent: ca.node } }));
    fs.writeFileSync(path.join(d1, 'config.json'), j({ runtime: { codeagentRunMode: 'serve' } }));
    const p1 = await runHub({ label: 'upgrade-card', dataDir: d1, home: path.join(tmp, 'home1'), work: path.join(tmp, 'work1'), pathEnv, mode: 'card', ca });
    report.phases.upgradeCard = p1;
    const st1 = JSON.parse(fs.readFileSync(path.join(d1, 'harness-locator', 'state.json'), 'utf8'));
    const td1 = JSON.parse(fs.readFileSync(path.join(d1, 'tool-discovery.json'), 'utf8'));
    check('老用户：定位中心记录已自动改成入口壳', String(st1.manual?.codeagent || '').toLowerCase() === ca.bat.toLowerCase(), path.basename(st1.manual?.codeagent || ''));
    check('老用户：版本选择器记录已自动改成入口壳', String(td1.choices?.codeagent || '').toLowerCase() === ca.bat.toLowerCase(), path.basename(td1.choices?.codeagent || ''));
    check('老用户·卡片：建出 CodeAgent 会话并收到正确回答', p1.kind === 'codeagent' && p1.mode === 'serve' && p1.replied, { mode: p1.mode, ms: p1.ms });
    check('老用户·卡片：没有退回终端（serve 正常就绪）', !p1.fallback);
    check('老用户·卡片：没有不带参数的 codeagent-node.exe，副本里的 codeagentcli.exe 在跑', p1.bareNode === 0 && p1.cliRunning, { bareNode: p1.bareNode, cliRunning: p1.cliRunning });

    // ---- 3. 新手手选 · 终端方式 ----
    report.stage = 'pick-terminal';
    const d2 = path.join(tmp, 'data2');
    fs.mkdirSync(d2, { recursive: true });
    fs.writeFileSync(path.join(d2, 'config.json'), j({ runtime: { codeagentRunMode: 'pty' } }));
    const p2 = await runHub({ label: 'pick-terminal', dataDir: d2, home: path.join(tmp, 'home2'), work: path.join(tmp, 'work2'), pathEnv, mode: 'pty', ca,
      before: async c => {
        const r = await c.eval(`require('electron').ipcRenderer.invoke('harness:set-path', ${j({ id: 'codeagent', path: ca.node })})`);
        const msg = r ? require('../renderer/harness-view').pickMessage(r).text : '';
        return { pickVerdict: r && r.verdict, pickChosen: r && r.chosen && r.chosen.path, pickNotice: !!(r && r.manualNotice), pickMessage: /已自动改用/.test(msg) };
      } });
    report.phases.pickTerminal = { ...p2, pickChosen: p2.pickChosen ? path.basename(p2.pickChosen) : '' };
    check('手选 codeagent-node.exe：试跑通过且实际选中入口壳', p2.pickVerdict === 'ok' && String(p2.pickChosen || '').toLowerCase() === ca.bat.toLowerCase(), path.basename(p2.pickChosen || ''));
    check('手选 codeagent-node.exe：界面提示已自动改用入口壳', p2.pickNotice && p2.pickMessage);
    check('手选·终端：建出 CodeAgent 会话并收到正确回答', p2.kind === 'codeagent' && p2.mode === 'pty' && p2.replied, { mode: p2.mode, ms: p2.ms });
    check('手选·终端：终端里没有进 Node 交互界面', !p2.nodeRepl);
    check('手选·终端：没有不带参数的 codeagent-node.exe，副本里的 codeagentcli.exe 在跑', p2.bareNode === 0 && p2.cliRunning, { bareNode: p2.bareNode, cliRunning: p2.cliRunning });
    report.stage = 'done';
  } finally {
    // 只结束副本目录里本测试起的进程（按 PID），再删副本和临时目录。
    const left = procsUnder(path.join(copyRoot, 'Code_Agent'));
    for (const p of left) { try { execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(p.pid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* 已退出 */ } }
    report.killedLeftovers = left.length;
    await pause(1500);
    for (const d of [copyRoot, tmp]) {
      if (!d || !/hubtest-20261216-ca-node-|hubh-ca-node-/.test(path.basename(d))) continue;
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }); } catch { report.cleanupPending = (report.cleanupPending || []).concat(path.basename(d)); }
    }
    report.copyRemoved = !fs.existsSync(copyRoot);
  }
  report.ok = report.checks.length >= 14 && report.checks.every(x => x.ok) && report.copyRemoved;
}

main().catch(e => { report.error = /^[A-Z_0-9-]{2,60}$/.test(e.message) ? e.message : 'STEP_FAILED'; report.errorText = String(e.message || '').slice(0, 200); })
  .finally(() => { console.log(JSON.stringify(report)); process.exit(report.ok ? 0 : 1); });
