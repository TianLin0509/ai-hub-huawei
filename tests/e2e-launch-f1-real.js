'use strict';
require('./helpers/no-real-credentials').refuseRealCredentialRun(module, '复制的是 CodeAgent 账号目录与 W3 登录态（~/.cac、~/.ai-hub-community/w3-login、company-w3）；绿区改用已登录原目录前停用。');
// 启动中心 F1 · 绿区真机实测（2026-12-09 测试线 m2）：三类模型来源各新建至少 2 种 harness 并收到真实回复。
//   codeagent —— CodeAgent 账号（公司模型）：隔离数据目录 + 复制的 ~/.cac 账号文件 + 复制的 Hub 配置（providers 走反代）；
//   free      —— 免费模型（W3 一键领取）：隔离数据目录 + 复制的 W3 登录态，在「连接管理」点一键领取；
//   dept      —— 部门 Key：另起全新隔离数据目录，在「连接管理 → 添加来源」整段粘贴「地址 + Key + 模型名」（部门通知格式）走保存、测通、选模型。
//                绿区没有部门专属 Key：按负责人 12-09 #12，用 free 这一轮领到的网关 Key 代测（Key 只在内存里，不写日志、报告、截图）。
// 每类按候选顺序逐个试 harness（未装的在左栏点「一键安装（公司内源）」），直到 2 种收到回复；全部尝试都记进报告。
// 只读真实目录（--real-home、--hub-data）；所有副本放在本次临时根目录，结束时整棵删除（含 W3 登录态与 Key）。
// 用法（绿区，经 green_run --node）：node tests/e2e-launch-f1-real.js --real-home C:\Users\<工号> --hub-data C:\Users\<工号>\.ai-hub-community
//        [--sources codeagent,free,dept] [--out <目录>]   输出 <out>/20261209-launch-f1-real.json（回复只留前 50 字）。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = msg => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
const logStep = (r, s) => { r.steps.push(s); log(`${r.kind} · ${s}`); };
const argOf = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const realHome = argOf('--real-home');
const hubData = argOf('--hub-data') || (realHome && path.join(realHome, '.ai-hub-community'));
const out = path.resolve(argOf('--out') || 'artifacts/launch-f1-real');
const sources = (argOf('--sources') || 'codeagent,free,dept').split(',').filter(Boolean);
const q = JSON.stringify;
const CANDIDATES = {
  codeagent: ['codeagent', 'kimi', 'qwen', 'opencode', 'pi', 'hermes'],
  free: ['kimi', 'qwen', 'opencode', 'pi', 'hermes', 'codeagent'],
  dept: ['kimi', 'qwen', 'opencode', 'pi', 'hermes'],
};
// 12-10 总负责人限时（≤30 分钟）：--need 1 每类只要 1 种；--kinds 源:harness[/harness]，逐类改候选。
const NEED = Number(argOf('--need') || 2);
for (const pair of (argOf('--kinds') || '').split(',').filter(Boolean)) { const [src, list] = pair.split(':'); if (src && list) CANDIDATES[src] = list.split('/'); }
// 12-10 C4 r4（稳定性线要求）：上一轮能力探测用了真实 .cac，疑似从继承的环境变量来；起隔离 Hub 前删掉。
const strippedEnv = ['CODEAGENT3_CONFIG_DIR', 'AI_HUB_CODEAGENT_CONFIG_DIR'].filter(k => k in process.env);
for (const k of strippedEnv) delete process.env[k];
const report = { started: new Date().toISOString(), machine: os.hostname(), sources: {}, notes: [], cleanup: {} };
let secret = null; // 领取来的网关 Key：只在内存
const redact = text => (secret ? String(text).split(secret).join('<key>') : String(text));

// 采样：命令行含隔离根完整路径的进程（PID、进程名、命令行，令牌抹掉），隔离根是否还在、敏感副本是否还在。
// 根路径经环境变量传给 PowerShell，查询进程自己的命令行里不含根路径，不会把自己算进去。
// 列出 codeagentcli serve 进程：PID、端口、令牌（令牌只在内存里比对，写报告前抹掉）、配置目录、创建时间。
function listServes() {
  if (process.platform !== 'win32') return [];
  const ps = "@(Get-CimInstance Win32_Process -Filter \"Name='codeagentcli.exe'\" | Where-Object { $_.CommandLine -match ' serve ' } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; cmd=$_.CommandLine; created=$_.CreationDate.ToString('o') } }) | ConvertTo-Json -Compress";
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  let v = []; try { v = JSON.parse((res.stdout || '').trim() || '[]'); if (!Array.isArray(v)) v = [v]; } catch { return []; }
  return v.map(x => ({ pid: x.pid, created: x.created, port: (/--port (\d+)/.exec(x.cmd) || [])[1] || '', token: (/--token (\S+)/.exec(x.cmd) || [])[1] || '',
    configDir: ((/--config-dir "?([^"]+)"?/.exec(x.cmd) || [])[1] || '').trim() }));
}
const shownServe = x => ({ pid: x.pid, port: x.port, token: x.token ? '<r>' : '', configDir: x.configDir, created: x.created });

function sampleLeftovers(root, mine = []) {
  const now = listServes();
  const serves = mine.map(m => { const hit = now.find(x => x.pid === m.pid || (m.token && x.token === m.token) || (m.port && x.port === m.port && x.token === m.token)); return { ...shownServe(m), alive: !!hit }; });
  let procs = [];
  if (process.platform === 'win32') {
    const ps = "$r=$env:F1_SAMPLE_ROOT; @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($r) } | ForEach-Object { $c=($_.CommandLine -replace '--token \\S+','--token <r>'); [pscustomobject]@{ pid=$_.ProcessId; name=$_.Name; cmd=$c.Substring(0,[Math]::Min(300,$c.Length)) } }) | ConvertTo-Json -Compress";
    const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, encoding: 'utf8', timeout: 30000, env: { ...process.env, F1_SAMPLE_ROOT: root } });
    try { const v = JSON.parse((res.stdout || '').trim() || '[]'); procs = Array.isArray(v) ? v : [v]; } catch { procs = [{ error: (res.stderr || res.stdout || '').slice(0, 200) }]; }
  }
  const exists = fs.existsSync(root);
  const sensitive = exists ? ['cac', path.join('data', 'w3-login'), path.join('data', 'company-w3'), path.join('data', 'api-gateway')].filter(d => fs.existsSync(path.join(root, d))) : [];
  let left = [];
  if (exists) { try { left = fs.readdirSync(root, { recursive: true }).slice(0, 8); } catch {} }
  return { at: new Date().toISOString(), serves, procs, rootGone: !exists, sensitive, left };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function copyDir(src, dst, { maxFileBytes = 8 * 1024 * 1024, skip = /^(history\.jsonl|.*\.log|logs|cache|Cache|projects)$/i } = {}) {
  if (!fs.existsSync(src)) return 0;
  let n = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.test(entry.name)) continue;
    const a = path.join(src, entry.name), b = path.join(dst, entry.name);
    if (entry.isDirectory()) n += copyDir(a, b, { maxFileBytes, skip });
    else if (entry.isFile() && fs.statSync(a).size <= maxFileBytes) { fs.copyFileSync(a, b); n += 1; }
  }
  return n;
}

async function withHub(label, prepare, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hub-f1-real-${label}-`));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  for (const d of [home, data, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  // 公司内源组件清单（一键安装要用）随家目录一起复制；不复制其他密钥。
  const sourcesFile = path.join(realHome, '.ai-hub-secrets', 'hubh-components-sources.json');
  if (fs.existsSync(sourcesFile)) { fs.mkdirSync(path.join(home, '.ai-hub-secrets'), { recursive: true }); fs.copyFileSync(sourcesFile, path.join(home, '.ai-hub-secrets', 'hubh-components-sources.json')); }
  const extraEnv = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces') };
  await prepare({ root, home, data, extraEnv });
  const segStart = Date.now() - 2000;
  let hub, cdp;
  try {
    log(`${label}：启动隔离 Hub`);
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'f1-real-' + label, extraEnv });
    // connectFirstPage 带过滤函数时只查一次；绿区冷启动窗口晚出（12-09 实测），自己轮询到 120 秒。
    for (const end = Date.now() + 120000; ;) {
      try { cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url)); break; }
      catch (error) { if (Date.now() > end || !/No matching CDP target/.test(error.message)) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    log(`${label}：CDP 已连上`);
    const ui = makeUi(cdp, label);
    await ui.until('!!window.WorkspaceController && !!window.LaunchF1 !== undefined && !!document.querySelector("#home-create-session")', '主界面就绪', 120000);
    if (await cdp.eval('!!document.querySelector("#first-run-prep .fr-go")').catch(() => false)) await cdp.eval('document.querySelector("#first-run-prep .fr-go").click()');
    log(`${label}：主界面就绪`);
    await sleep(4000);
    return await body({ root, home, data, ui, cdp });
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    // 12-10 稳定性线（C4 复测）要求：优雅退出等 40 秒（Hub 正常退出最长约 27 秒，20 秒就强杀会造成假残留）；
    // 不管成败先删 W3 登录态；强杀后也删隔离根；退出后 5 秒、60 秒各采一次残留进程与隔离根状态。
    const quit = { ms: null, forced: false, error: null };
    const mine = listServes().filter(x => Date.parse(x.created) >= segStart);
    let quitLines = [];
    if (hub) {
      const tq = Date.now();
      try { await gracefulQuit(hub, { timeoutMs: 40000 }); } catch (error) { quit.forced = true; quit.error = redact(String(error.message)).slice(0, 160); }
      quit.ms = Date.now() - tq;
      fs.writeFileSync(path.join(out, `20261209-f1-real-${label}-hub.log`), redact(hub.log().join('\n')));
      quitLines = hub.log().filter(l => /\[codeagent-serve\] 退出收尾/.test(l)).map(l => redact(l).replace(/--token \S+/g, '--token <r>').slice(0, 300));
    }
    const tExit = Date.now();
    for (const d of ['w3-login', 'company-w3']) { try { fs.rmSync(path.join(data, d), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch {} }
    // 隔离根里有超过 260 字符的路径，普通删除删不净，Windows 上加长路径前缀
    const LP = '\\\\?\\';
    const longRoot = (process.platform === 'win32' && !root.startsWith(LP)) ? LP + path.resolve(root) : root;
    const tryRm = () => { try { fs.rmSync(longRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch {} return !fs.existsSync(root); };
    const rootGoneImmediately = tryRm();
    await sleep(Math.max(0, tExit + 5000 - Date.now()));
    const s5 = sampleLeftovers(root, mine);
    tryRm();
    await sleep(Math.max(0, tExit + 60000 - Date.now()));
    const s60 = sampleLeftovers(root, mine);
    if (!s60.rootGone) { tryRm(); s60.rootGoneAfterRetry = !fs.existsSync(root); }
    report.cleanup[label] = { quit, servesBeforeQuit: mine.map(shownServe), quitLines, rootGoneImmediately, s5, s60 };
    report.notes.push(`${label}：退出 ${quit.ms} ms${quit.forced ? '（强杀）' : ''}；5 秒残留进程 ${s5.procs.length} 个、根${s5.rootGone ? '已删' : '在'}；60 秒残留进程 ${s60.procs.length} 个、根${s60.rootGone ? '已删' : '在'}`);
  }
}

function makeUi(cdp, label) {
  const until = async (expression, what, timeout = 40000) => {
    const deadline = Date.now() + timeout; let last;
    while (Date.now() < deadline) { try { last = await cdp.eval(expression); if (last) return last; } catch (e) { last = e.message; } await sleep(300); }
    throw new Error(`等待超时：${what}${last ? `（最后：${redact(String(last)).slice(0, 160)}）` : ''}`);
  };
  const visible = sel => cdp.eval(`(()=>{const e=document.querySelector(${q(sel)});if(!e)return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0})()`);
  const click = async sel => {
    const p = await cdp.eval(`(()=>{const e=document.querySelector(${q(sel)});if(!e)throw Error('找不到 '+${q(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('不可见 '+${q(sel)});return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
    await sleep(200);
  };
  const shot = async name => {
    const img = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, `20261209-f1-real-${label}-${name}.png`), Buffer.from(img.data, 'base64'));
  };
  const openLauncher = async () => {
    if (await visible('#new-session-submit')) return;
    if (!(await visible('#home-create-session'))) await click('#btn-home');
    await until('document.getElementById("home-create-session")?.getBoundingClientRect().width > 0', '主页');
    await click('#home-create-session');
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', '启动中心');
  };
  return { until, visible, click, shot, openLauncher };
}

// 选一个 harness：未装就点安装并等装好；填初始指令；点启动；等真实回复。返回 { ok, reply50, ms, … }。
async function tryHarness(ui, cdp, kind) {
  const r = { kind, steps: [] };
  const t0 = Date.now();
  const token = 'F1REAL' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const row = `#lc-f1-left .new-session-option[data-kind="${kind}"]`;
  try {
    logStep(r, '打开启动中心'); await ui.openLauncher();
    if (!(await cdp.eval(`!!document.querySelector(${q(row)})`))) throw new Error('左栏没有这一行');
    if (await cdp.eval(`!!document.querySelector(${q(row)}).closest('.lc-f1-missing')`)) {
      logStep(r, '一键安装（公司内源）');
      const ti = Date.now();
      await ui.click(`${row} [data-f1-install]`);
      // 鼠标停在左栏上时 F1 故意不给行换组（防误点），装好了也一直留在「未安装」组里；像真人一样把鼠标移到右侧再等（12-10 绿区实测）。
      const away = await cdp.eval(`(()=>{const e=document.getElementById('lc-f1-prompt');const r=e&&e.getBoundingClientRect();return r&&r.width?{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}:{x:1300,y:450}})()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...away });
      await ui.until(`!document.querySelector(${q(row)}).closest('.lc-f1-missing')`, `${kind} 一键安装完成`, 10 * 60000);
      r.installMs = Date.now() - ti;
    }
    logStep(r, '点左栏行'); await ui.click(row);
    const want = kind === 'deepseek' ? 'deepseek-acp' : kind;
    await ui.until(`WorkspaceController.launchSnapshot().kind === ${q(want)}`, `选中 ${kind}`, 15000).catch(async () => { await ui.click(row); await ui.until(`WorkspaceController.launchSnapshot().kind === ${q(want)}`, `选中 ${kind}`, 15000); });
    await sleep(2500);
    const snap = JSON.parse(await cdp.eval('JSON.stringify(WorkspaceController.launchSnapshot())'));
    r.model = snap.modelLabel || snap.model || ''; r.source = snap.modelSource || snap.companyPick?.source || ''; r.runMode = snap.runMode; r.permission = snap.permission;
    logStep(r, '填初始指令');
    await ui.click('#lc-f1-prompt');
    await cdp.eval('document.getElementById("lc-f1-prompt").select(); 1');
    await cdp.send('Input.insertText', { text: `请只回复这串字符，不要做别的事：${token}` });
    const before = await cdp.eval('LaunchF1.state().createdCount');
    const idsBefore = JSON.parse(await cdp.eval('JSON.stringify([...sessions.keys()])'));
    logStep(r, '点启动'); await ui.click('#new-session-submit');
    await ui.until(`LaunchF1.state().createdCount > ${before} || (document.getElementById('new-session-error')?.innerText||'').trim()`, '会话建成或报错', 180000);
    const err = await cdp.eval('(document.getElementById("new-session-error")?.innerText||"").trim()');
    if (await cdp.eval(`LaunchF1.state().createdCount <= ${before}`)) throw new Error('创建失败：' + err.slice(0, 200));
    // 新会话 = 点启动前没有、之后多出来的那个（12-10：会话对象没有 createdAt，按它排序总拿到最早那个，回复判定看错会话）。
    const sid = await ui.until(`[...sessions.keys()].find(id=>!${q(idsBefore)}.includes(id))||''`, '找到新建的会话', 15000);
    r.sessionId = sid; r.createMs = Date.now() - t0;
    logStep(r, '等真实回复');
    // 回复判定（12-10 绿区实测修正：仓库里没有 .card-view-pane，卡片会话的回复原先永远判不到）：
    // ① 会话的最新输出摘要（lastOutputPreview / replyReadyText，只来自 AI 输出）含 token；
    // ② 当前打开的是这个会话时，卡片区 #msg-overlay 里 token 至少两次（一次是指令本身）；③ 终端会话的缓冲区同上。
    const text = await ui.until(`(async()=>{const s=sessions.get(${q(sid)})||{};const pv=String(s.lastOutputPreview||'')+' '+String(s.replyReadyText||'');
      if(pv.includes(${q(token)}))return 'AI 输出摘要：'+pv.trim();
      let t=(typeof activeSessionId!=='undefined'&&activeSessionId===${q(sid)}&&document.getElementById('msg-overlay')?.innerText)||'';
      if((t.match(/${token}/g)||[]).length<2){try{t=String(await ipcRenderer.invoke('debug:get-session-buffer',${q(sid)})||'').replace(/\\x1b\\[[0-9;?]*[ -\\/]*[@-~]/g,'')}catch{}}
      const n=(t.match(/${token}/g)||[]).length;return n>=2&&t})()`, `${kind} 收到含 ${token} 的回复`, 240000);
    r.firstReplyAt = Date.now();
    const at = text.lastIndexOf(token);
    r.reply50 = redact(text.slice(Math.max(0, at - 10), at + 40).replace(/\s+/g, ' ')).slice(0, 50);
    r.replyMs = Date.now() - t0;
    r.ok = true;
    // 打开这个会话再截图，截图里能看到回复（截图留在绿区运行目录，不回传）。
    await cdp.eval(`window.LaunchCenter?.close?.(); (async()=>{try{await selectSession(${q(sid)})}catch{}})(); 1`).catch(() => {});
    await sleep(2500);
    await ui.shot(`${kind}-ok`);
    r.shot = `${kind}-ok.png`;
  } catch (error) {
    r.ok = false; r.error = redact(`[${kind} · ${r.steps[r.steps.length - 1]}] ${error.message}`).slice(0, 400);
    await ui.shot(`${kind}-FAIL`).catch(() => {});
  }
  await cdp.eval('window.LaunchCenter?.close?.(); 1').catch(() => {});
  await sleep(800);
  return r;
}

async function runCandidates(label, ui, cdp) {
  const rows = [];
  for (const kind of CANDIDATES[label]) {
    if (rows.filter(r => r.ok).length >= NEED) break;
    rows.push(await tryHarness(ui, cdp, kind));
    console.log(`${label} · ${kind}: ${rows[rows.length - 1].ok ? '✓ ' + rows[rows.length - 1].reply50 : '✗ ' + rows[rows.length - 1].error}`);
  }
  return rows;
}

// 解出领取来的网关 Key：Hub 用 Electron safeStorage（DPAPI）把它加密在 <数据目录>/api-gateway/gateway.json，
// 起一个只做解密的 Electron 进程，userData 指同一目录，结果只经管道回到本进程内存。
function decryptGatewayKey(data) {
  const gw = JSON.parse(fs.readFileSync(path.join(data, 'api-gateway', 'gateway.json'), 'utf8'));
  const helper = path.join(path.dirname(data), 'decrypt-helper.js');
  fs.writeFileSync(helper, `const {app,safeStorage}=require('electron');app.setPath('userData',${q(path.join(data, 'electron-userdata'))});
app.whenReady().then(()=>{try{process.stdout.write(safeStorage.decryptString(Buffer.from(${q(gw.encryptedKey || '')},'base64')))}catch(e){process.stderr.write(e.message)}app.quit()});`);
  const electron = require('electron');
  const res = spawnSync(electron, [helper], { windowsHide: true, encoding: 'utf8', timeout: 60000, env: (() => { const e = { ...process.env }; delete e.ELECTRON_RUN_AS_NODE; return e; })() });  // 12-10 绿区：设成空串 Electron 仍按 Node 模式跑，require('electron') 找不到
  fs.rmSync(helper, { force: true });
  return { key: (res.stdout || '').trim(), baseURL: gw.baseURL || '', model: gw.defaultModel || gw.model || '', err: (res.stderr || '').slice(0, 200) };
}

async function main() {
  if (!realHome || !fs.existsSync(realHome)) throw new Error('--real-home 不存在');
  fs.mkdirSync(out, { recursive: true });
  let claimed = null;
  if (sources.includes('codeagent')) {
    report.sources.codeagent = await withHub('codeagent', async ({ data, extraEnv }) => {
      const cac = path.join(path.dirname(data), 'cac');
      // 绿区 ~/.cac 有 2 万多个文件（插件、日志、会话记录），只复制账号与设置需要的部分。
      const cacSkip = /^(history\.jsonl|.*\.log|logs|debug|plugins|projects|server|file-history|tool-guard|backups|sessions|otel-send-records|.*hub-guard-backup.*)$/i;
      report.notes.push(`codeagent：复制账号文件 ${copyDir(path.join(realHome, '.cac'), cac, { skip: cacSkip })} 个`);
      extraEnv.AI_HUB_CODEAGENT_CONFIG_DIR = cac;
      const cfg = JSON.parse(fs.readFileSync(path.join(hubData, 'config.json'), 'utf8'));
      fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: cfg.providers || {} }, null, 2));
    }, async ({ ui, cdp }) => runCandidates('codeagent', ui, cdp));
  }
  if (sources.includes('free') || sources.includes('dept')) {
    report.sources.free = await withHub('free', async ({ data }) => {
      for (const d of ['w3-login', 'company-w3']) report.notes.push(`free：复制 ${d} ${copyDir(path.join(hubData, d), path.join(data, d), { skip: /^(Cache|Code Cache|GPUCache|.*\.log)$/i })} 个文件`);
    }, async ({ ui, cdp, data }) => {
      await ui.openLauncher();
      await cdp.eval('LaunchF1.openConn(); 1');
      await ui.until('!document.getElementById("lc-f1-conn").hidden', '连接管理打开', 10000);
      await ui.shot('conn-before');
      const t = Date.now();
      await ui.click('#lc-f1-conn [data-cn="claim"]');
      const phase = await ui.until('(()=>{const c=LaunchF1.state().conn?.claim;return c&&(c.phase==="ok"||c.phase==="bad")&&JSON.stringify(c)})()', '免费模型领取终态', 180000);
      const claim = JSON.parse(phase);
      const res = { claim: { phase: claim.phase, text: redact(claim.text || claim.error || '').slice(0, 160), ms: Date.now() - t } };
      await ui.shot('conn-after-claim');
      if (claim.phase !== 'ok') { res.rows = []; res.error = '免费模型领取失败：' + res.claim.text; return res; }
      if (sources.includes('dept')) { try { claimed = decryptGatewayKey(data); secret = claimed.key || null; } catch (e) { report.notes.push('dept：读领取的 Key 失败 ' + e.message); } }
      await cdp.eval('LaunchF1.closeConn(); window.LaunchCenter?.close?.(); 1');
      res.rows = sources.includes('free') ? await runCandidates('free', ui, cdp) : [];
      return res;
    });
  }
  if (sources.includes('dept')) {
    if (!claimed || !claimed.key) report.sources.dept = { error: '没拿到领取来的网关 Key，部门 Key 路径无法代测' + (claimed?.err ? '：' + claimed.err : '') };
    else {
      report.sources.dept = await withHub('dept', async () => {}, async ({ ui, cdp }) => {
        await ui.openLauncher();
        await cdp.eval('LaunchF1.openConn(); 1');
        await ui.until(`!document.getElementById('lc-f1-conn').hidden && !!document.querySelector('#lc-f1-conn [data-cn-ready="true"]')`, '连接管理打开', 10000);
        if (await cdp.eval(`!!document.querySelector('#lc-f1-conn [data-cn="manual-entry"]')`)) await ui.click('#lc-f1-conn [data-cn="manual-entry"]');
        // 部门通知格式：地址、Key、模型名三行，整段粘贴。
        const notice = `API 地址：${claimed.baseURL}\nAPI Key：${claimed.key}\n模型：${claimed.model}`;
        await ui.click('#lc-f1-conn [data-cn="paste"]');
        await ui.click('#lc-f1-conn [data-cn-paste]');
        await cdp.send('Input.insertText', { text: notice });
        await ui.click('#lc-f1-conn [data-cn="preview"]');
        await ui.click('#lc-f1-conn [data-cn="connect"]');
        const st = await ui.until('(()=>{const s=LaunchF1.state().conn;const err=(document.querySelector("#lc-f1-conn .lc-f1-conn-err, #lc-f1-conn [data-cn-error]")||{}).innerText||"";const m=document.querySelector("#lc-f1-conn [data-cn-msg]");if(m&&m.querySelector(".is-ok"))return JSON.stringify({p:"ok",text:m.innerText});if(m&&m.querySelector(".is-bad"))return JSON.stringify({p:"bad",text:m.innerText});if(s&&s.dept)return JSON.stringify({p:/异常/.test(s.text)?"bad":"ok",text:s.text});return err&&JSON.stringify({p:"bad",text:err})})()', '部门 Key 保存并测通', 120000).catch(e => JSON.stringify({ p: 'timeout', text: e.message }));
        const saved = JSON.parse(st);
        await ui.shot('dept-saved');
        const res = { save: { phase: saved.p, text: redact(saved.text).slice(0, 160) }, keySource: '用 free 领取的网关 Key 代测（非部门专属 Key）' };
        await cdp.eval('LaunchF1.closeConn(); window.LaunchCenter?.close?.(); 1');
        res.rows = await runCandidates('dept', ui, cdp);
        return res;
      });
    }
  }
  secret = null; claimed = null;
}

main().catch(error => { report.fatal = redact(String(error && error.stack || error)).slice(0, 2000); process.exitCode = 1; })
  .finally(() => {
    const brief = {};
    for (const [k, v] of Object.entries(report.sources)) {
      const rows = Array.isArray(v) ? v : (v?.rows || []);
      brief[k] = { ok: rows.filter(r => r.ok).length >= NEED, harness: rows.map(r => ({ k: r.kind, ok: !!r.ok, model: r.model, src: r.source, reply: r.reply50, createS: r.createMs && Math.round((r.createMs - (r.installMs || 0)) / 100) / 10, installS: r.installMs && Math.round(r.installMs / 1000), replyS: r.replyMs && Math.round((r.replyMs - (r.installMs || 0)) / 100) / 10, shot: r.shot, err: r.error })), extra: Array.isArray(v) ? undefined : { claim: v?.claim, save: v?.save, error: v?.error } };
    }
    report.brief = brief;
    if (!report.fatal && !Object.values(brief).every(b => b.ok)) process.exitCode = 1;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '20261209-launch-f1-real.json'), redact(JSON.stringify(report, null, 1)));
    console.log(redact(JSON.stringify({ fatal: report.fatal, strippedEnv, brief, cleanup: report.cleanup, notes: report.notes })));
    // 12-09 绿区：报告写完后仍有句柄没关，进程挂了 80 分钟堵住后面的 npm test；写完主动退出。
    setTimeout(() => process.exit(process.exitCode || 0), 3000);
  });
