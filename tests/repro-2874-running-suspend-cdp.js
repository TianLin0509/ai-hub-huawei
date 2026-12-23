'use strict';
// #2874 复现（2026-12-17）：CodeAgent 卡片会话在跑时打开「后台」，再切去别的会话，过几分钟回来——
// 用户报「左侧仍显示运行中，点进去提示重新开启后台终端，有时已中断」。本脚本照 repro-lite-busy-cdp.js 的隔离 Hub + 替身 serve：
// A 发「沉默」（长工具调用）→ 点「后台」看实时终端 → 新建 B 并切过去 → 每 10 秒记 A 的状态、后台终端进程、serve 中断与休眠留痕 → 切回 A。
// 用法：node tests/repro-2874-running-suspend-cdp.js [分钟，默认 5] [标签]
//   默认替身模式：替身 serve + 测试根里自造的假 CodeAgent 目录（无真实凭据），任何机器可跑。
//   真机模式（只在绿区）：REPRO_REAL=1 node tests/repro-2874-running-suspend-cdp.js [分钟] [标签] --codeagent-config <用户目录>\.cac --on-test-machine
//   用那台电脑上已登录的原目录（不复制、隔离 Hub 不传目录变量、不改设置文件），收尾只删本次会话记录并核对（tests/helpers/codeagent-login-dir.js）。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

// 真机模式过共用入口的三道检查（不过就退出 2，不建临时目录、不起 Hub）；替身模式不用。
const codeAgentLogin = process.env.REPRO_REAL === '1' ? require('./helpers/codeagent-login-dir').codeAgentLoginDir(module) : null;
// 位置参数（分钟、标签）跳过 --codeagent-config <目录>、--on-test-machine 这类选项。
const POSITIONAL = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--codeagent-config');
const MINUTES = Math.max(1, Number(POSITIONAL[0]) || 5);
const LABEL = POSITIONAL[1] || 'run';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

function writeStandIn(root, logs) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-lite.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  process.env.SERVE_FAKE_LOG = ${JSON.stringify(logs.serve)};
  process.env.SERVE_FAKE_PROMPT_LOG = ${JSON.stringify(logs.prompt)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  return cmd;
}

const { execFileSync } = require('child_process');
// 后台终端进程（替身 TUI 带 --server-url）还在不在：数命令行里带本次临时目录名与 --server-url 的 node 进程。
function tuiCount(root) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command',
      REAL ? `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--server-url*' -and $_.CommandLine -like '*--resume*' }).Count`
        : `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${path.basename(root)}*' -and $_.CommandLine -like '*--server-url*' }).Count`],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    return Number(String(out).trim()) || 0;
  } catch { return -1; }
}

let tuiNow = () => -1;
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-2874-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [home, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent')]) fs.mkdirSync(dir, { recursive: true });
  const logs = { serve: path.join(root, 'serve-starts.jsonl'), prompt: path.join(root, 'prompts.jsonl') };
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: writeStandIn(root, logs), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    AI_HUB_HW_TIER: process.env.REPRO_TIER || 'standard',
    [pathKey]: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  // REPRO_REAL=1（绿区已登录测试账号）：用真 CodeAgent、原登录目录（共用入口：目录变量清空、用户目录由启动器按登记放行），
  // 只隔离 Hub 数据与工作区；长任务换成真的 4 分钟命令。
  if (REAL) {
    for (const k of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_HUB_E2E_FAKE_HOME', 'AI_HUB_CODEAGENT_COMMAND', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', pathKey]) delete env[k];
    // 两个目录变量清空、Claude / Codex 家目录与按量 Key 由启动时并进的 hubEnv(data) 给（见下面 launchIsolatedHub）。
    env.AI_HUB_ONBOARDING = '0'; env.AI_HUB_FIRST_RUN_PREP = '0'; env.CLAUDE_HUB_COMPANY_ASSISTANT = '0';
    if (process.env.AI_HUB_CODEAGENT_COMMAND) env.AI_HUB_CODEAGENT_COMMAND = process.env.AI_HUB_CODEAGENT_COMMAND;
  }
  const report = { label: LABEL, minutes: MINUTES, tier: env.AI_HUB_HW_TIER, root, timeline: [] };
  let hub, cdp;
  const allLog = [];
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout; let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(250); }
    throw new Error('Timed out: ' + label + ' ' + JSON.stringify(last));
  };
  async function clickAt(point) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  }
  async function click(selector) {
    const point = await cdp.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.getBoundingClientRect().width>0);if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await clickAt(point);
  }
  const visibleInput = `[...document.querySelectorAll('.floating-input-box')].find(x=>x.getBoundingClientRect().width>0)`;
  async function sendText(text) {
    await click('.floating-input-box');
    await sleep(150);
    await cdp.send('Input.insertText', { text });
    await sleep(200);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  }
  const sessions = () => cdp.eval(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');return (Array.isArray(l)?l:l.sessions||[]).map(s=>({id:s.id,status:s.status,mode:s.codeagentRunMode,state:s.nativeRuntime?.state,conn:s.nativeRuntime?.connection,sub:s.nativeRuntime?.submission?.status}));})()`);
  async function createLite() {
    await cdp.eval('window.WorkspaceController?.openNewSessionModal?.({})');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 20000);
    await sleep(800);
    await until(`document.querySelector('.new-session-option[data-kind="codeagent"]')?.getAttribute('aria-pressed')==='true'
      && document.getElementById('new-session-run-mode')?.value === 'serve'`, 'default Card mode');
    await sleep(600);
    const before = (await sessions()).map(s => s.id);
    await click('#new-session-submit');
    const sid = await until(`(async()=>{const l=await require('electron').ipcRenderer.invoke('get-sessions');const s=(Array.isArray(l)?l:l.sessions||[]).find(s=>!${JSON.stringify(before)}.includes(s.id));return s?s.id:null;})()`, 'session created', 60000);
    await until(`!!(${visibleInput})`, 'input box', 60000);
    await sleep(1500);
    return sid;
  }
  const readLines = file => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } }); } catch { return []; } };
  const suspendLog = () => { try { return fs.readFileSync(path.join(data, 'logs', 'session-suspend.log'), 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; } };
  const shot = async name => { try { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261217-2874-${LABEL}-${name}.png`); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); return f; } catch (e) { return 'shot failed ' + e.message; } };
  const screenText = () => cdp.eval(`(()=>{const pick=s=>[...document.querySelectorAll(s)].filter(e=>e.getBoundingClientRect().width>0).map(e=>e.innerText.trim()).join(' | ').slice(0,400);return {toasts:pick('.toast, .hub-toast, .notice'),body:document.body.innerText.replace(/\\s+/g,' ').slice(0,600)};})()`).catch(e => ({ error: e.message }));
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: '2874-' + LABEL, extraEnv: codeAgentLogin ? { ...env, ...codeAgentLogin.hubEnv(data) } : env, windowMode: 'hidden' });
    hub.child.stdout?.on('data', d => allLog.push(...String(d).split(/\r?\n/).filter(Boolean)));
    hub.child.stderr?.on('data', d => allLog.push(...String(d).split(/\r?\n/).filter(Boolean)));
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController?.openNewSessionModal', 'renderer ready', 60000);
    await sleep(1500);
    report.lowOverhead = await cdp.eval(`require('electron').ipcRenderer.invoke('low-overhead:state').then(s=>({on:s.on,keepAlive:s.keepAlive,tier:s.tier&&s.tier.tier}))`).catch(e => 'err ' + e.message);
    // 真机上可能已有别的 CodeAgent 后台终端：开后台前先记基数，之后都按「比基数多几个」算（替身环境基数为 0）。
    const tuiBase = Math.max(0, tuiCount(root));
    report.tuiBase = tuiBase;
    tuiNow = () => { const n = tuiCount(root); return n < 0 ? n : Math.max(0, n - tuiBase); };
    const a = await createLite();
    if (REAL) {
      // 真机默认「编辑前确认」：长命令会停在等审批（state=waiting），不是在执行。先把 A 切到完全放行再发。
      report.permission = await cdp.eval(`require('electron').ipcRenderer.invoke('session:set-permission-mode', ${JSON.stringify({ sessionId: a, mode: 'bypassPermissions' })}).then(r=>JSON.parse(JSON.stringify(r)),e=>({error:e.message}))`).catch(e => ({ error: e.message }));
      await sleep(8000);
      await until(`!!(${visibleInput})`, 'input box after permission', 60000);
    }
    await sendText(REAL ? LONG_TASK : '请做一个长任务（沉默）');
    // 前提：A 真的在跑。机器满载时替身 serve 偶尔首启失败、消息没发出去（界面给「重发」），点一次重发再等。
    const aRunning = async ms => { const end = Date.now() + ms; while (Date.now() < end) { const x = (await sessions().catch(() => [])).find(s => s.id === a); if (x && x.status === 'running') return true; await sleep(1000); } return false; };
    if (!(await aRunning(45000))) {
      report.resend = await cdp.eval(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='重发'&&x.getBoundingClientRect().width>0);if(!b)return 'no resend';b.click();return 'resend clicked';})()`).catch(e => e.message);
      if (!(await aRunning(60000))) throw new Error('A 没进入运行中，前提不成立：' + report.resend);
    }
    await sleep(3000);
    // 用户路径第 1 步：在跑的 A 上点「后台」看实时输出（打开后台终端）。
    // 等「后台」按钮出现再点；点完等终端进程真起来（最多 30 秒），点了没起来就再点一次。
    await until(`!!document.querySelector('#btn-backstage') && !document.querySelector('#btn-backstage').hidden`, 'backstage button', 20000);
    for (let tries = 0; tries < 2 && !(report.tuiAfterBackstage > 0); tries++) {
      // 省资源模式的提示条会盖住输入框右下角的「后台」按钮：先点「知道了」，再用元素点击。
      await cdp.eval(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='知道了'&&x.getBoundingClientRect().width>0);b&&b.click();})()`).catch(() => {});
      await sleep(500);
      await cdp.eval(`document.querySelector('#btn-backstage').click()`);
      for (let i = 0; i < 15 && !(report.tuiAfterBackstage > 0); i++) { await sleep(2000); report.tuiAfterBackstage = tuiNow(); }
      report.backstageTries = tries + 1;
    }
    report.shotBackstage = await shot('a-backstage');
    // 第 2 步：去看别的会话（新建 B 并切过去，A 在后台继续跑）。
    const b = await createLite();
    await sendText('你好');
    report.ids = { a, b };
    const t0 = Date.now();
    let last = '';
    while (Date.now() - t0 < MINUTES * 60000) {
      const list = await sessions().catch(() => []);
      const A = list.find(s => s.id === a) || { status: 'gone' };
      const aborts = readLines(logs.prompt).filter(x => x.abort).length;
      const serves = readLines(logs.serve).length;
      const tui = tuiNow();
      const key = JSON.stringify([A.status, A.state, A.conn, A.sub, aborts, serves, tui]);
      if (key !== last) { last = key; report.timeline.push({ s: Math.round((Date.now() - t0) / 1000), A: [A.status, A.state, A.conn, A.sub], aborts, serveStarts: serves, tui }); console.log('TL', JSON.stringify(report.timeline.at(-1))); }
      await sleep(10000);
    }
    // 第 3 步：点回 A（侧栏），看界面提示与 A 是否还在跑。
    report.backClick = await cdp.eval(`(()=>{const e=[...document.querySelectorAll('[data-session-id]')].find(x=>x.getAttribute('data-session-id')===${JSON.stringify(a)}&&x.getBoundingClientRect().width>0);if(!e)return 'no sidebar item';e.click();return 'clicked';})()`).catch(e => e.message);
    await sleep(1500);
    report.backScreen = await screenText();
    report.shotBack = await shot('a-back');
    await sleep(8000);
    const list = await sessions().catch(() => []);
    report.final = { A: list.find(s => s.id === a) || { status: 'gone' }, aborts: readLines(logs.prompt).filter(x => x.abort), serveStarts: readLines(logs.serve).length, tui: tuiNow() };
    report.shotFinal = await shot('a-final');
    report.final.screen = await screenText();
    report.final.doneSeen = /DONE-2874/.test(JSON.stringify(report.final.screen));
  } catch (error) {
    report.error = error.stack || error.message;
  } finally {
    report.suspendLog = suspendLog().slice(-60);
    report.logHits = allLog.filter(l => /auto-suspend|low-overhead|suspend|休眠|terminal|终端|abort|中断/i.test(l)).slice(-200).map(l => l.slice(0, 240));
    let quitOk = true;
    if (hub) report.teardown = await gracefulQuit(hub).catch(e => { quitOk = false; return { error: e.message }; });
    if (hub && hub.isAlive && hub.isAlive()) quitOk = false;
    // 真机模式：只删本次会话编号的记录再核对原登录目录；隔离 Hub 没确认退出时只核对不删。
    if (codeAgentLogin) {
      try {
        const done = codeAgentLogin.finish({ dataDir: data, quitOk });
        report.codeAgent = { quitOk, recordsRemoved: done.removed.length, settingsUnchanged: done.settingsUnchanged, fatal: done.fatal.map(f => path.basename(f)) };
      } catch (error) { report.codeAgent = { quitOk, settingsUnchanged: false, finishError: String(error && error.message || error) }; }
      // 收尾失败（没确认退出、原登录目录设置被改、核对本身出错）与是否 REPRO_ASSERT 无关，一律非零退出。
      const ca = report.codeAgent;
      teardownFailures = [...(ca.quitOk ? [] : ['隔离 Hub 没确认退出（原登录目录只核对未删记录）']), ...(ca.settingsUnchanged ? [] : ['原登录目录的设置文件被改动或没核对成']), ...(ca.finishError ? ['收尾核对出错：' + ca.finishError] : [])];
    }
    const f = path.join(OUT, `20261217-2874-repro-${LABEL}.json`);
    fs.writeFileSync(f, JSON.stringify(report, null, 1));
    console.log('RESULT ' + f + ' ' + JSON.stringify({ timeline: report.timeline, final: report.final && { A: report.final.A, aborts: report.final.aborts.length, tui: report.final.tui, doneSeen: report.final.doneSeen, body: String(report.final.screen && report.final.screen.body || '').slice(0, 300) }, tuiAfterBackstage: report.tuiAfterBackstage, tuiBase: report.tuiBase, permission: report.permission, suspendLog: report.suspendLog.slice(-6), backScreen: report.backScreen && report.backScreen.toasts, error: report.error || null }));
  }
}
const REAL = process.env.REPRO_REAL === '1';
let teardownFailures = []; // 真机模式收尾失败项（main 的 finally 里填）
const LONG_TASK = '请用命令行工具执行：ping -n 300 127.0.0.1（大约 5 分钟，中途不要停也不要放到后台），执行完只回复 DONE-2874 这一个词。';
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(__dirname, '..', 'artifacts'));
fs.mkdirSync(OUT, { recursive: true });
// 判定（#2874 回归）：A 还在跑的任何时刻后台终端都不能被收（tui=0）；A 不能被休眠或中断（替身记到 /abort）。
function verdict(report) {
  const bad = [];
  if (report.error) bad.push('脚本出错');
  if (!(report.tuiAfterBackstage >= 1)) bad.push('没打开后台终端 tui=' + report.tuiAfterBackstage);
  for (const p of report.timeline) {
    if (p.A[0] === 'running' && p.tui === 0) bad.push(`第 ${p.s} 秒 A 还在跑，后台终端已被关`);
    if (p.A[0] === 'dormant' || p.A[0] === 'gone') bad.push(`第 ${p.s} 秒 A 被休眠/收走（${p.A[0]}）`);
    if (p.aborts > 0) bad.push(`第 ${p.s} 秒 A 收到中断`);
  }
  const fin = report.final && report.final.A;
  if (fin && ['interrupted', 'failed', 'aborted'].includes(fin.state)) bad.push(`切回后 A 这一轮是 ${fin.state}`);
  if (report.codeAgent && !report.codeAgent.quitOk) bad.push('隔离 Hub 没确认退出（原登录目录只核对未删记录）');
  if (report.codeAgent && !report.codeAgent.settingsUnchanged) bad.push('原登录目录的设置文件被改动');
  return bad;
}
main().then(() => {
  if (teardownFailures.length) { console.error('TEARDOWN FAIL ' + JSON.stringify(teardownFailures)); process.exitCode = 1; }
  if (process.env.REPRO_ASSERT !== '1') return;
  const f = path.join(OUT, `20261217-2874-repro-${LABEL}.json`);
  const bad = verdict(JSON.parse(fs.readFileSync(f, 'utf8')));
  console.log(bad.length ? 'VERDICT FAIL ' + JSON.stringify([...new Set(bad)]) : 'VERDICT PASS');
  if (bad.length) process.exitCode = 1;
}).catch(e => { console.error(e); process.exitCode = 1; if (teardownFailures.length) console.error('TEARDOWN FAIL ' + JSON.stringify(teardownFailures)); });
