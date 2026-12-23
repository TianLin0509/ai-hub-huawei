'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// W5 自动续跑 · 无人值守真机驱动（12-12）：用这次要发的安装包装进隔离目录，起隔离 Hub，真实 CLI 跑一个约 2 分钟的长任务，
// 制造中断后看「续跑卡 → 60 秒倒计时 → 自动发一次『继续』→ 回来是完整结果」。一次只跑一个用例，单次 ≤25 分钟。
//
//   node tests/e2e-w5-auto-resume-real-cdp.js --case A|B|E --codeagent-config <用户目录>\.cac --on-test-machine [--zip <AIHubHuawei-x.y.z-win-x64.zip 或所在目录>] [--exe <已装好的 exe>]
//        [--kinds codeagent,deepseek-acp,codex] [--zone blue|green|yellow] [--steps 5] [--step-sec 20] [--budget-min 24] [--upstream http://host:port] [--keep]
//   只在公司绿区跑，CodeAgent 用那台电脑上已登录的账号原目录（不复制、不改设置文件，收尾只删本次新建的会话记录）。
//
//   A  Hub 被按 PID 强行结束（模拟崩溃 / 更新）后重开：每个后端一个会话，判「出卡带倒计时、只续一次、任务做完」。
//   B  断网 30 秒：驱动在本进程起一个可开关的本地代理（HTTPS_PROXY + --proxy-server 都指向它），任务跑起来后掐断 30 秒再恢复；
//      判「这一轮要么自己做完不出卡，要么出卡后只续一次并做完」。模型请求没经过代理时如实报「未测」。
//      注意：判停线要求用户最近 10 分钟没操作（发任务本身算一次操作），所以断网后最早约 12 分钟才出卡，本用例按此留了时间。
//   E  倒计时里的人工操作（同一后端 4 个会话，A 的办法造倒计时）：S1 在输入框打字 → 撤；S2 点「取消」→ 撤；
//      S3 点「这个会话不自动续」→ 撤，再在在跑一览点「恢复自动续跑」→ 标记清掉；S4 点「现在续」→ 立刻发出。
//
// --zip：发版同学给的候选包，用包里自带的 scripts/install-release.ps1 装进隔离目录（同 tests/green-322-installed-smoke.js）；
// --exe：已装好的；两者都不给就用源码树。结束 Hub 只按本次启动的 PID（taskkill /PID /T），不按进程名。
// 证据写到 output/e2e-w5/<用例>-<时间>/：截图（1440 宽）、续跑卡清单、认领文件、任务文件、后台日志告警行。
// 摘要最后一行是一行 JSON：{"w5case":"A","ok":true,...}。
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const argv = process.argv.slice(2);
const arg = (name, fallback) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : fallback; };
const CASE = String(arg('case', 'A')).toUpperCase();
const KINDS = String(arg('kinds', 'codeagent,deepseek-acp,codex')).split(',').map(s => s.trim()).filter(Boolean);
const STEPS = Math.max(3, Number(arg('steps', 5)) || 5);
const STEP_SEC = Math.max(5, Number(arg('step-sec', 20)) || 20);
const BUDGET_MS = Math.min(25, Number(arg('budget-min', 24)) || 24) * 60_000;
const KEEP = argv.includes('--keep');
const ZONE = String(arg('zone', '') || '').toLowerCase();
if (ZONE && !['blue', 'green', 'yellow'].includes(ZONE)) { console.log('--zone 只能是 blue、green、yellow'); process.exit(2); }
const ROOT = path.resolve(__dirname, '..');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `w5-${CASE}-`));
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
const OUT_DIR = path.join(ROOT, 'output', 'e2e-w5', `${CASE}-${STAMP}`);
const CAC = codeAgentLogin.dir;
const TOOLS_DIR = path.join(TEMP_ROOT, 'tools');
const t0 = Date.now();
const log = (...a) => console.log(`[w5-${CASE} +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const R = { w5case: CASE, ok: false, version: null, kinds: KINDS, results: [], notes: [], evidenceDir: OUT_DIR };
const left = () => BUDGET_MS - (Date.now() - t0);

// —— 安装包 → 隔离目录（同 green-322-installed-smoke.js 的做法） ——
function installFromZip(given) {
  let zip = given.replace(/%USERPROFILE%/gi, os.homedir());
  if (fs.existsSync(zip) && fs.statSync(zip).isDirectory()) {
    const hit = fs.readdirSync(zip).filter(n => /^AIHubHuawei-\d+\.\d+\.\d+-win-x64\.zip$/i.test(n));
    if (hit.length !== 1) throw new Error('目录里便携包不是 1 个：' + hit.join(','));
    zip = path.join(zip, hit[0]);
  }
  const m = path.basename(zip).match(/^AIHubHuawei-(\d+\.\d+\.\d+)-win-x64\.zip$/i);
  if (!m || !fs.existsSync(zip)) throw new Error('找不到候选包或文件名不认识：' + zip);
  const dist = path.join(TEMP_ROOT, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const local = path.join(dist, path.basename(zip));
  fs.copyFileSync(zip, local);
  const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(local)).digest('hex').toUpperCase();
  const sums = path.join(dist, 'SHA256SUMS.txt');
  fs.writeFileSync(sums, `${hash}  ${path.basename(local)}`);
  const receipt = path.join(TEMP_ROOT, 'install-result.json');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'install-release.ps1'),
    '-Version', m[1], '-PackagePath', local, '-ChecksumPath', sums, '-Destination', path.join(TEMP_ROOT, 'inst'), '-NoLaunch', '-NoShortcut', '-ResultPath', receipt],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(receipt, 'utf8').replace(/^﻿/, '')); } catch { /* 下面报 */ }
  if (!rec || !rec.ok || !rec.executable || !fs.existsSync(rec.executable)) {
    throw new Error('安装失败 code=' + r.status + ' ' + String(r.stdout + r.stderr).split(/\r?\n/).filter(Boolean).slice(-8).join(' | '));
  }
  log('安装完成', rec.version, rec.executable);
  return rec.executable;
}

// —— 隔离环境（同 e2e-gc-kimi-qwen-real-cdp.js：公司 CodeAgent 用已登录的原目录、不复制，模型走公司反代） ——
function prepareEnv() {
  for (const d of [DATA_DIR, WORK_DIR, OUT_DIR, TOOLS_DIR]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ acp: { companyApi: { backend: 'proxy' } } }, null, 2));
  const stub = path.join(TEMP_ROOT, 'welink-cli-stub.js');
  fs.writeFileSync(stub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  return stub;
}

// 可开关的本地代理（B 用）：tests/helpers/w5-flaky-proxy.js。
const { startFlakyProxy } = require('./helpers/w5-flaky-proxy.js');

function reservePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.unref(); s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); });
  });
}
async function waitFor(label, fn, timeoutMs, stepMs = 1000) {
  const end = Date.now() + timeoutMs; let last = null;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(stepMs); }
  throw new Error(`等不到：${label}${last ? '（' + last.message + '）' : ''}`);
}

let EXE = arg('exe', '');
let WELINK_STUB = null;
// 满载机器上冷启动偶尔 90 秒内调试端口起不来（12-12 本机空跑 E 实测一次）：同一数据目录再起一次，第二次仍失败才算出错。
async function openHub(opts = {}) {
  try { return await openHubOnce(opts); }
  catch (error) {
    if (!/CDP not ready|主窗口|界面加载/.test(String(error && error.message))) throw error;
    log('Hub 没起来，再试一次：', String(error.message).slice(0, 120));
    R.notes.push('Hub 第一次没起来已重试：' + String(error.message).slice(0, 120));
    return await openHubOnce(opts);
  }
}
async function openHubOnce({ proxyPort = 0 } = {}) {
  const proxyEnv = proxyPort ? { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '' } : {};
  const hub = await launchIsolatedHub({ dataDir: DATA_DIR, port: await reservePort(), label: `w5-${CASE}`, windowMode: 'background',
    extraArgs: proxyPort ? [`--proxy-server=http://127.0.0.1:${proxyPort}`] : [], ...(EXE ? { executablePath: EXE } : {}),
    extraEnv: { HUB_SESSION_SEARCH_PREWARM: '0', ...codeAgentLogin.hubEnv(DATA_DIR), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(TEMP_ROOT, 'home'),
      // 与已在 327 包上跑通的三会话驱动（tests/20261212-hubh-package-codeagent-codex.js）同口径：不改组件工具目录（指到空目录会让
      // CodeAgent 找不到随包组件，12-13 绿区 A 用例 send-threw 的头号嫌疑），关掉新人引导与首次准备。
      AI_HUB_WORKSPACE_ROOT: WORK_DIR, CLAUDE_HUB_WELINK_CLI: WELINK_STUB, AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0',
      AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
      ...proxyEnv } });
  try {
    const isMain = t => t.type === 'page' && /index\.html/i.test(t.url || '');
    const c = await waitFor('Hub 主窗口', () => connectFirstPage(hub, isMain, { waitMainMs: 5000 }), 120000);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('界面加载', () => c.eval(`typeof sessions !== 'undefined' && !!window.__hubResume`), 120000);
    return { hub, c };
  } catch (error) { await hardKill(hub); throw error; }
}
// 只按本次启动的 PID 结束整棵进程树（模拟崩溃 / 更新时 Hub 被带走）。
async function hardKill(hub) {
  if (!hub || !hub.pid) return;
  spawnSync('taskkill', ['/PID', String(hub.pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
  await waitFor('Hub 进程退出', () => !hub.isAlive(), 30000).catch(() => {});
  // 强杀没生效（进程还在）：判失败，收尾时原登录目录只核对不删（12-22 复审）。
  if (hub.isAlive()) { hubQuitOk = false; R.ok = false; R.notes.push('强行结束后隔离 Hub 进程还在 PID ' + hub.pid); }
}
const ipc = (c, channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)}${payload === undefined ? '' : ', ' + JSON.stringify(payload)})`, { timeoutMs: 180000 });
async function shot(c, name) {
  try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT_DIR, `${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); return f; }
  catch (e) { R.notes.push(`截图 ${name} 失败：${e.message}`); return null; }
}

// —— 长任务：每个会话自己的目录里依次建 w5-1..N.txt，每步前先 ping 约 STEP_SEC 秒 ——
const TASK = `在当前目录依次创建 w5-1.txt 到 w5-${STEPS}.txt。每创建一个文件之前，先运行一次命令 \`ping -n ${STEP_SEC} 127.0.0.1\`（约 ${STEP_SEC} 秒，必须等它跑完），再把序号（只写数字）写进这个文件。一个一个来，不要并行，不要跳过等待，不要提问。全部完成后列出这 ${STEPS} 个文件和各自的内容。`;
function progressOf(dir) {
  let n = 0;
  for (let i = 1; i <= STEPS; i++) { try { if (fs.readFileSync(path.join(dir, `w5-${i}.txt`), 'utf8').trim() === String(i)) n++; } catch { /* 还没写 */ } }
  return n;
}
async function createSessions(c, kinds) {
  const out = [];
  for (const [i, kind] of kinds.entries()) {
    const dir = path.join(WORK_DIR, `w5-${CASE}-${i + 1}-${kind}`);
    fs.mkdirSync(dir, { recursive: true });
    const s = { kind, dir, idx: i + 1 };
    try {
      // 只给工作目录，其余用产品缺省（Hub 起的会话缺省就是免确认），与用户在新建弹窗里建的一样。
      const created = await ipc(c, 'create-session', { kind, opts: { cwd: dir } });
      s.sid = created && created.id;
      if (!s.sid) throw new Error(JSON.stringify(created).slice(0, 200));
    } catch (e) { s.skipped = `建不了 ${kind} 会话：${String(e.message || e).replace(/^Eval threw: (?:Error: )?/, '').split('\n')[0].slice(0, 160)}`; log(s.skipped); }
    out.push(s);
  }
  await _waitMs(15000); // 等 CLI 起来
  return out;
}
// 发任务走用户真实路径：选中会话 → 点输入框 → 输入 → 回车（同三会话驱动）。输入框 60 秒内没出来才退回内部发送接口（并记下来）。
async function sendTasks(c, list) {
  for (const s of list.filter(x => x.sid)) {
    const box = `.floating-input-bar[data-session-id="${s.sid}"] .floating-input-box`;
    await c.eval(`selectSession(${JSON.stringify(s.sid)})`).catch(() => {});
    const ready = await waitFor('输入框', () => c.eval(`(() => { const e = document.querySelector(${JSON.stringify(box)}); if (!e || !e.offsetWidth) return false; e.focus(); return true; })()`), 60000).catch(() => false);
    if (ready) {
      await c.send('Input.insertText', { text: TASK });
      await waitFor('输入框里有任务原文', () => c.eval(`(document.querySelector(${JSON.stringify(box)})?.textContent || '').includes(${JSON.stringify(TASK.slice(0, 30))})`), 10000).catch(() => {});
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      s.send = { via: 'composer' };
    } else {
      const sent = await ipc(c, 'session:send-prompt', { sessionId: s.sid, text: TASK, waitForCliReady: true }).catch(e => ({ ok: false, error: e.message }));
      s.send = { via: 'ipc', ok: !!sent && sent.ok !== false, status: sent && sent.sendStatus || null, error: sent && sent.error || null,
        code: sent && sent.code || null, message: String(sent && sent.message || '').slice(0, 300), tail: sent && sent.terminalTail || null };
    }
    s.sentAt = Date.now();
    log(s.kind, '已发任务', JSON.stringify(s.send).slice(0, 200));
  }
}
// 会话屏幕最后几行（去掉终端控制符），任务没跑起来时写进结果，便于定因。
async function screenTail(c, sid) {
  const raw = String(await c.eval(`require('electron').ipcRenderer.invoke('debug:get-session-buffer', ${JSON.stringify(sid)})`).catch(() => '') || '');
  const overlay = String(await c.eval(`document.querySelector('#msg-overlay')?.innerText || ''`).catch(() => '') || '');
  const text = (raw || overlay).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  return text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-12).join(' | ').slice(-900);
}
// 每个会话这一次被续了几次：读 auto-resume/claims 里的认领文件（自动续跑和「重启 Hub」续作都落在这里）。
function claimsOf(sid) {
  const dir = path.join(DATA_DIR, 'auto-resume', 'claims');
  const out = [];
  for (const n of (() => { try { return fs.readdirSync(dir); } catch { return []; } })()) {
    if (!n.endsWith('.json')) continue;
    try { const j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); if (j && j.sessionId === sid && j.interruption) out.push({ interruption: j.interruption, owner: j.owner, at: j.at }); } catch { /* 租约文件等格式不同，跳过 */ }
  }
  return out;
}
async function cardsNow(c) { const r = await ipc(c, 'resume:list').catch(() => null); return (r && r.cards) || []; }
function logAlerts(hub) {
  const pat = /\[resume\]|\[auto-resume\]|turn-failed|resume:|自动续跑/i;
  let lines = [];
  try { lines = (hub && hub.log ? hub.log() : []).filter(l => pat.test(l)).map(l => l.slice(0, 300)); } catch {}
  return lines.slice(-60);
}
async function runningSince(c, list, ms) {
  // 等任务真的跑起来（写出第 1 个文件 = 模型真的在调工具干活），再等 ms：心跳每分钟写一次，新 Hub 才知道这一轮在跑。
  // 150 秒还没写出第 1 个文件：这个会话的模型没跑起来（没登录、没线路等环境问题），记「未测」，不算自动续跑不通过。
  const live = list.filter(x => x.sid);
  await waitFor('各会话写出第 1 个文件', () => live.every(s => progressOf(s.dir) > 0), 150000, 2000).catch(() => {});
  const cards = await cardsNow(c).catch(() => []);
  for (const s of live) {
    if (progressOf(s.dir) > 0) continue;
    const card = cards.find(k => k.sessionId === s.sid);
    s.skipped = `任务 150 秒内没写出第 1 个文件（模型没跑起来）`;
    s.diag = { send: s.send || null, screen: await screenTail(c, s.sid), card: card ? { cause: card.cause, evidence: card.evidence, label: card.label } : null };
    log(s.kind, s.skipped, JSON.stringify(s.diag).slice(0, 600));
    s.sid = null;
  }
  await _waitMs(ms);
}
async function killAndReopen(state, list) {
  for (const s of list.filter(x => x.sid)) s.beforeKill = progressOf(s.dir);
  log('按 PID 强行结束 Hub', state.hub.pid);
  await hardKill(state.hub);
  try { state.c.close(); } catch {}
  await _waitMs(3000);
  Object.assign(state, await openHub(state.openOpts));
  log('已重开');
  const live = list.filter(x => x.sid);
  await waitFor('每个会话出续跑卡', async () => {
    const cards = await cardsNow(state.c);
    return live.every(s => cards.some(k => k.sessionId === s.sid));
  }, 150000, 3000).catch(e => R.notes.push(e.message));
  const cards = await cardsNow(state.c);
  for (const s of live) {
    const k = cards.find(x => x.sessionId === s.sid);
    s.card = k ? { key: k.key, cause: k.cause, label: k.label, autoAt: k.autoAt || null, autoOffCode: k.autoOffCode || null, source: k.source } : null;
  }
  await shot(state.c, '01-countdown');
  return cards;
}
async function waitDone(c, list, { untilMs }) {
  const live = list.filter(x => x.sid);
  await waitFor('任务全部做完', () => live.every(s => progressOf(s.dir) >= STEPS), Math.max(0, untilMs), 5000).catch(e => R.notes.push(e.message));
  for (const s of live) s.done = progressOf(s.dir);
}

// —— 用例 ——
async function caseA(state) {
  const list = await createSessions(state.c, KINDS);
  await sendTasks(state.c, list);
  await runningSince(state.c, list, 75000);
  await killAndReopen(state, list);
  await _waitMs(70000); // 倒计时 60 秒 + 发出
  await shot(state.c, '02-after-auto');
  await waitDone(state.c, list, { untilMs: left() - 90000 });
  for (const s of list) {
    if (!s.sid) { R.results.push({ kind: s.kind, result: '未测', why: s.skipped, ...(s.diag ? { diag: s.diag } : {}) }); continue; }
    const cl = claimsOf(s.sid);
    const ok = !!(s.card && s.card.autoAt) && cl.length === 1 && s.done >= STEPS;
    R.results.push({ kind: s.kind, ok, card: s.card, resumes: cl.length, progress: `${s.beforeKill}→${s.done}/${STEPS}`,
      why: ok ? '' : !s.card ? '重开后没出续跑卡' : !s.card.autoAt ? `卡没倒计时（${s.card.autoOffCode}）` : cl.length !== 1 ? `续跑次数 ${cl.length}` : '任务没做完' });
  }
}
async function caseB(state) {
  const proxy = state.proxy;
  const list = await createSessions(state.c, KINDS);
  await sendTasks(state.c, list);
  await runningSince(state.c, list, 20000);
  if (!proxy.stat.connects) { R.notes.push('模型请求没经过驱动的代理（CONNECT 0 次），断网造不出来'); for (const s of list) R.results.push({ kind: s.kind, result: '未测', why: '模型请求没经过代理' }); return; }
  log('断网 30 秒，代理目前见过的主机：', [...proxy.stat.hosts].join(','));
  proxy.down(); await _waitMs(30000); proxy.up();
  const seen = new Map();
  const until = Date.now() + Math.max(0, left() - 120000);
  while (Date.now() < until) {
    for (const k of await cardsNow(state.c)) if (!seen.has(k.key)) { seen.set(k.key, { sessionId: k.sessionId, cause: k.cause, label: k.label, autoAt: k.autoAt || null, autoOffCode: k.autoOffCode || null, evidence: k.evidence }); if (k.autoAt) await shot(state.c, `01-countdown-${seen.size}`); }
    if (list.filter(x => x.sid).every(s => progressOf(s.dir) >= STEPS)) break;
    await _waitMs(10000);
  }
  await shot(state.c, '02-end');
  for (const s of list) {
    if (!s.sid) { R.results.push({ kind: s.kind, result: '未测', why: s.skipped, ...(s.diag ? { diag: s.diag } : {}) }); continue; }
    const cards = [...seen.values()].filter(k => k.sessionId === s.sid);
    const cl = claimsOf(s.sid);
    const done = progressOf(s.dir);
    const ok = done >= STEPS && cl.length <= 1 && (cards.length === 0 || cl.length === 1 || cards.every(k => !k.autoAt));
    R.results.push({ kind: s.kind, ok, done: `${done}/${STEPS}`, resumes: cl.length, cards,
      path: cards.length ? (cl.length ? '断网后出卡、自动续上' : '出卡只提醒') : '自己重试做完、没出卡',
      why: ok ? '' : done < STEPS ? '任务没做完' : `续跑 ${cl.length} 次` });
  }
  R.proxy = { connects: proxy.stat.connects, refused: proxy.stat.refused, hosts: [...proxy.stat.hosts], events: proxy.stat.events.slice(-20) };
}
async function caseE(state) {
  const kind = KINDS[0];
  const list = await createSessions(state.c, [kind, kind, kind, kind]);
  if (list.some(s => !s.sid)) { R.results.push({ kind, result: '未测', why: list.find(s => !s.sid).skipped }); return; }
  await sendTasks(state.c, list);
  await runningSince(state.c, list, 75000);
  if (list.some(s => !s.sid)) { R.results.push({ kind, result: '未测', why: list.find(s => !s.sid).skipped }); return; }
  await killAndReopen(state, list);
  const [s1, s2, s3, s4] = list;
  const c = state.c;
  const cardOf = async sid => (await cardsNow(c)).find(k => k.sessionId === sid) || null;
  const click = sel => c.eval(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
  const step = {};
  // S1：在输入框打字（不发）。
  await c.eval(`selectSession(${JSON.stringify(s1.sid)})`).catch(() => {});
  await waitFor('S1 输入框', () => c.eval(`(() => { const bar = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === ${JSON.stringify(s1.sid)}); const box = bar && bar.querySelector('.floating-input-box'); if (!box) return false; box.focus(); return true; })()`), 30000).catch(e => R.notes.push(e.message));
  await c.send('Input.insertText', { text: 'w5 打字测试' }).catch(e => R.notes.push('打字失败：' + e.message));
  await _waitMs(3000);
  step.typing = await cardOf(s1.sid);
  // S2：点倒计时条上的「取消」。
  step.cancelClicked = await click(`.auto-resume-bar [data-arc="cancel"][data-key="${s2.card && s2.card.key}"]`);
  await _waitMs(2000);
  step.cancel = await cardOf(s2.sid);
  // S3：点「这个会话不自动续」，再在在跑一览点「恢复自动续跑」。
  step.offClicked = await click(`.auto-resume-bar [data-arc="session-off"][data-key="${s3.card && s3.card.key}"]`);
  await _waitMs(2000);
  step.off = await cardOf(s3.sid);
  await c.eval(`window.__runningOverview && window.__runningOverview.open()`).catch(() => {});
  await waitFor('在跑一览「恢复自动续跑」', () => c.eval(`!!document.querySelector('[data-auto-on=${JSON.stringify(s3.sid)}]')`), 20000).catch(e => R.notes.push(e.message));
  await shot(c, '02-overview-restore-button');
  step.restoreClicked = await click(`[data-auto-on="${s3.sid}"]`);
  await _waitMs(4000);
  step.restored = await cardOf(s3.sid);
  step.restoredSettings = await ipc(c, 'resume:auto-settings', { sessionId: s3.sid }).catch(() => null);
  step.restoreButtonGone = await c.eval(`!document.querySelector('[data-auto-on=${JSON.stringify(s3.sid)}]')`).catch(() => null);
  await c.eval(`window.__runningOverview && window.__runningOverview.close()`).catch(() => {});
  // S4：点「现在续」，应在倒计时到点前就发出。
  const before = Date.now();
  step.nowClicked = await click(`.auto-resume-bar [data-arc="now"][data-key="${s4.card && s4.card.key}"]`);
  await waitFor('S4 立即续跑', () => claimsOf(s4.sid).length > 0, 20000).catch(e => R.notes.push(e.message));
  step.nowClaimS = claimsOf(s4.sid).length ? +((Date.now() - before) / 1000).toFixed(1) : null;
  await shot(c, '03-after-actions');
  // 等过倒计时：S1–S3 不能被续。
  const lastAuto = Math.max(...list.map(s => (s.card && s.card.autoAt) || 0));
  await _waitMs(Math.max(0, lastAuto - Date.now()) + 15000);
  const claims = list.map(s => claimsOf(s.sid).length);
  const chk = [
    ['S1 打字撤倒计时', !!step.typing && !step.typing.autoAt && claims[0] === 0],
    ['S2 取消', step.cancelClicked && !!step.cancel && !step.cancel.autoAt && claims[1] === 0],
    ['S3 这个会话不自动续', step.offClicked && !!step.off && step.off.autoOffCode === 'session-off' && claims[2] === 0],
    ['S3 恢复自动续跑', step.restoreClicked && !!step.restored && step.restored.autoOffCode !== 'session-off' && !!(step.restoredSettings && step.restoredSettings.sessionOn) && step.restoreButtonGone === true],
    ['S4 现在续', step.nowClicked && step.nowClaimS != null && step.nowClaimS < 20 && claims[3] === 1],
  ];
  for (const [name, ok] of chk) R.results.push({ kind, step: name, ok: !!ok });
  R.stepDetail = { ...step, claims, atReopen: list.map(s => ({ sid: s.sid, beforeKill: s.beforeKill, card: s.card })) };
}

async function main() {
  // 超预算直接收尾时隔离 Hub 还没关：原登录目录只核对不删（quitOk:false）。
  const timer = setTimeout(() => { log('超过单次预算，收尾'); R.notes.push('超过单次预算'); if (state.hub && state.hub.isAlive && state.hub.isAlive()) hubQuitOk = false; finish(1); }, BUDGET_MS + 30000);
  timer.unref();
  const state = { hub: null, c: null, openOpts: {} };
  let code = 1;
  try {
    if (!EXE && arg('zip', '')) EXE = installFromZip(arg('zip'));
    WELINK_STUB = prepareEnv();
    if (CASE === 'B') { const up = arg('upstream', ''); state.proxy = await startFlakyProxy(up ? new URL(up) : null); state.openOpts = { proxyPort: state.proxy.port }; }
    Object.assign(state, await openHub(state.openOpts));
    R.version = await state.c.eval(`require('../package.json').version`).catch(() => null);
    R.autoResume = await ipc(state.c, 'resume:auto-settings', { sessionId: '-' }).catch(() => null);
    // --zone blue|green|yellow：公司模型「所在区域」（设置 › 自有 API › 公司模型 同一个接口）。识别不出区域时 DSH 建不了会话（12-13 绿区实测）。
    if (ZONE) {
      const z = await ipc(state.c, 'company-proxy:set-zone', { zone: ZONE }).catch(e => ({ ok: false, error: e.message }));
      R.zone = { zone: ZONE, ok: !!(z && z.ok), error: z && z.error || null };
      log('所在区域', JSON.stringify(R.zone));
      await _waitMs(15000);
    }
    log('Hub 版本', R.version, '自动续跑', JSON.stringify(R.autoResume));
    if (CASE === 'A') await caseA(state);
    else if (CASE === 'B') await caseB(state);
    else if (CASE === 'E') await caseE(state);
    else throw new Error('--case 只能是 A、B、E');
    const tested = R.results.filter(r => r.ok !== undefined);
    R.ok = tested.length > 0 && tested.every(r => r.ok);
    code = R.ok ? 0 : 1;
  } catch (error) {
    R.error = String(error && error.stack || error).slice(0, 600);
    log('出错', R.error);
  }
  R.logAlerts = logAlerts(state.hub);
  try { R.cardsAtEnd = state.c ? (await cardsNow(state.c)).map(k => ({ sessionId: k.sessionId, cause: k.cause, autoAt: k.autoAt || null, autoOffCode: k.autoOffCode || null })) : null; } catch {}
  // 优雅退出失败（之后强制结束也一样）或进程还在：判失败，原登录目录只核对不删（quitOk:false）。
  try { if (state.hub && state.hub.isAlive()) await gracefulQuit(state.hub).catch(async e => { hubQuitOk = false; R.notes.push('隔离 Hub 没正常退出：' + String(e && e.message || e).slice(0, 160)); await hardKill(state.hub); }); } catch { hubQuitOk = false; }
  if (state.hub && state.hub.isAlive && state.hub.isAlive()) hubQuitOk = false;
  if (!hubQuitOk) { R.ok = false; code = 1; }
  try { state.proxy && state.proxy.close(); } catch {}
  finish(code);
}
let finished = false, hubQuitOk = true;
function finish(code) {
  if (finished) return; finished = true;
  R.elapsedS = Math.round((Date.now() - t0) / 1000);
  // 删临时目录前：只删本次会话在原登录目录里的记录，核对设置文件没被改
  try {
    const done = codeAgentLogin.finish({ dataDir: DATA_DIR, quitOk: hubQuitOk });
    R.codeAgentRecordsRemoved = done.removed.length; R.codeAgentSettingsUnchanged = done.settingsUnchanged;
    if (!done.settingsUnchanged) { R.ok = false; code = 1; R.notes.push('原登录目录的设置文件被改动：' + done.changed.join('、')); }
  } catch (e) { R.ok = false; code = 1; R.notes.push('原登录目录收尾出错：' + String(e.message || e).slice(0, 160)); }
  try { fs.writeFileSync(path.join(OUT_DIR, 'w5-result.json'), JSON.stringify(R, null, 2)); } catch {}
  // 刚结束的 Hub 进程可能还占着文件几秒：多重试几次（12-12 空跑 E 起不来那次临时目录没删掉）。
  if (!KEEP) { try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true, maxRetries: 15, retryDelay: 1000 }); } catch (e) { console.log('临时目录没删掉，请手动删：' + TEMP_ROOT + '（' + e.message + '）'); } }
  for (const r of R.results) log(r.ok === true ? '✓' : r.ok === false ? '✗' : '–', r.kind, r.step || '', r.why || r.result || '');
  console.log(JSON.stringify({ w5case: R.w5case, ok: R.ok, version: R.version, elapsedS: R.elapsedS,
    results: R.results.map(r => ({ kind: r.kind, step: r.step, ok: r.ok, why: r.why || r.result || undefined, resumes: r.resumes,
      ...(r.diag ? { diag: { send: r.diag.send, card: r.diag.card && r.diag.card.evidence, screen: String(r.diag.screen || '').slice(-240) } } : {}) })),
    zone: R.zone, notes: R.notes.slice(0, 5), error: R.error, evidenceDir: OUT_DIR }));
  process.exit(code);
}
main();
