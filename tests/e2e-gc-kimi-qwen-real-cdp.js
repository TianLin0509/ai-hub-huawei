'use strict';

// Kimi、千问进群聊 + 依赖缺失一键补装 的真机冒烟（2026-12-11）。
// 隔离 Hub（源码树、后台无头窗口、隔离数据目录）里按用户真实路径走：
//   阶段 1「断网」：Hub 用不通的代理启动，千问 / Kimi 没装时点报错旁的「一键补装」→ 应失败、说人话、按钮变「重试」；
//   阶段 2「联网」：重开 Hub 点「重试」→ 装好，状态检测变成已装；
//   阶段 3「群聊」：建 Kimi + 千问 讨论群，连问 3 轮（每轮答案不同），每位成员每轮都要落到 completed、回答含本轮答案、不含上一轮答案。
// 一键补装走的是报错卡片同一个处理函数（renderer/hub-error-card.js runKnownAction），装的是公司内源的组件包。
// 用法：node tests/e2e-gc-kimi-qwen-real-cdp.js [--kinds kimi,qwen] [--skip-install] [--timeout-s 300]
// 输出：output/playwright/gc-kimi-qwen/20261211-群聊KQ-<label>.json（+ 截图）

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
// 默认只跑千问（Kimi 这一版不进群）；Kimi 线验证时传 --kinds kimi,qwen。
const KINDS = String(arg('kinds', 'qwen')).split(',').map(s => s.trim()).filter(Boolean);
const LABEL = String(arg('label', KINDS.join('-'))).replace(/[^\w-]/g, '');
const TIMEOUT_MS = Number(arg('timeout-s', 300)) * 1000;
const SKIP_INSTALL = process.argv.includes('--skip-install');
// --exe：用已安装的安装包里的 exe 起隔离 Hub（发版准入：用这次要发的包实测，12-12）。不给就用源码树。
const EXE = arg('exe', '');
// --singles codeagent,deepseek-acp：群聊之前先开这几个普通单会话，各收发一轮。
const SINGLES = String(arg('singles', '')).split(',').map(s => s.trim()).filter(Boolean);
// --rounds N：群聊问几轮（默认 3）。
const ROUND_COUNT = Math.max(1, Math.min(3, Number(arg('rounds', 3)) || 3));
const ROOT = path.resolve(__dirname, '..');
const TEMP_ROOT = path.join(os.tmpdir(), `hub-gc-kq-${Date.now()}-${process.pid}`);
const DATA_DIR = path.join(TEMP_ROOT, 'hub-data');
const WORK_DIR = path.join(TEMP_ROOT, 'workspace');
// 发版冒烟（scripts/release-smoke.js）给了产物目录就写那里，不往仓库里写（审查 P2-2）。
const OUT_DIR = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'output', 'playwright', 'gc-kimi-qwen');
// 群的工作目录放在工作区根下的具体任务目录：根本身是组织根，产品不让直接当工作目录。
const GROUP_DIR = path.join(WORK_DIR, '20261211-gc-kq-smoke');
// 公司模型线路：和 e2e-groupchat-native-real.js 同口径——本机 CodeAgent 账号目录 ~/.cac 拷一份到测试目录（只在本机，跑完随测试目录删掉），
// 隔离 Hub 的 DSH / Kimi / 千问走公司反代（acp.companyApi.backend=proxy）。组件装进测试目录自己的工具目录，造出「没装」。
const CAC = path.join(TEMP_ROOT, 'cac-home', '.cac');
// 工具目录：测补装时用测试目录里的空目录（造出「没装」）；--skip-install 时用本机真实装好的那份（审查 P1-3）——
//   外层指定了 AI_HUB_CLI_TOOLS_DIR 就用它，否则在 Hub 找已装组件的几处目录里挑有 installed.json 的（先挑装了千问的）。
//   隔离 Hub 的数据目录在测试目录里，不显式传就会落到空目录，Hub 一键装的千问 / Node 永远被判没装、冒烟被跳过。
function toolsDirFor(skipInstall, env, tempDir) {
  if (!skipInstall) return tempDir;
  if (env.AI_HUB_CLI_TOOLS_DIR) return env.AI_HUB_CLI_TOOLS_DIR;
  let roots = [];
  try { roots = require('../core/cli-tools/registry').toolsRoots(env); } catch { roots = []; }
  const read = dir => { try { return fs.readFileSync(path.join(dir, 'installed.json'), 'utf8'); } catch { return null; } };
  const installed = roots.filter(dir => read(dir) !== null);
  return installed.find(dir => /"qwen"/.test(read(dir))) || installed[0] || tempDir;
}
const TOOLS_DIR = toolsDirFor(SKIP_INSTALL, process.env, path.join(TEMP_ROOT, 'tools'));
function prepare() {
  const real = path.join(os.homedir(), '.cac');
  fs.mkdirSync(CAC, { recursive: true }); fs.mkdirSync(TOOLS_DIR, { recursive: true });
  for (const name of (() => { try { return fs.readdirSync(real); } catch { return []; } })()) {
    const src = path.join(real, name);
    try { if (!fs.statSync(src).isFile() || fs.statSync(src).size > 2 * 1024 * 1024) continue; } catch { continue; }
    if (/^history\.jsonl$|\.log$|\.bak|hub-backup|\.(cjs|html)$|^build-asar/i.test(name)) continue;
    fs.copyFileSync(src, path.join(CAC, name));
  }
  try { fs.copyFileSync(path.join(os.homedir(), '.cac.json'), path.join(path.dirname(CAC), '.cac.json')); } catch { /* 没有就算了 */ }
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({ acp: { companyApi: { backend: 'proxy' } } }, null, 2));
  const stub = path.join(TEMP_ROOT, 'welink-cli-stub.js');
  fs.writeFileSync(stub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  return stub;
}
let WELINK_STUB = null;
const ROUNDS = [
  { q: '请计算 17 乘以 23 等于多少。第一行只写数字，第二行用一句话说明算法。不要调用任何工具，不要读写文件。', a: /391/ },
  { q: '请计算 19 乘以 29 等于多少。第一行只写数字，第二行用一句话说明算法。不要调用任何工具，不要读写文件。', a: /551/ },
  { q: '请计算 31 乘以 37 等于多少。第一行只写数字，第二行用一句话说明算法。不要调用任何工具，不要读写文件。', a: /1147/ },
];

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.unref(); server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}
async function waitFor(label, fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs; let last = null;
  while (Date.now() < deadline) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await _waitMs(500); }
  throw new Error(`Timed out waiting for ${label}${last ? ': ' + last.message : ''}`);
}
// realSources：联网阶段用产品自带的内源（组件目录和更新同源），断网阶段才指向不通的测试地址。
async function openHub(extraArgs = [], { realSources = false } = {}) {
  const hub = await launchIsolatedHub({ dataDir: DATA_DIR, port: await reservePort(), label: 'gc-kq', windowMode: 'background', extraArgs, ...(EXE ? { executablePath: EXE } : {}),
    extraEnv: { HUB_SESSION_SEARCH_PREWARM: '0', AI_HUB_CODEAGENT_CONFIG_DIR: CAC, CLAUDE_HUB_HOME_DIR: path.join(TEMP_ROOT, 'home'),
      AI_HUB_WORKSPACE_ROOT: WORK_DIR, AI_HUB_CLI_TOOLS_DIR: TOOLS_DIR, DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: WELINK_STUB,
      ...(realSources ? {} : { AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]) }) } });
  // connectFirstPage 带筛选函数时只看一眼目标列表、不等待：慢机器（绿区）上主窗口还没出来就报「No matching CDP target」。
  //   这里自己等主窗口出现（最多 120 秒）；起不来时把已启动的 Hub 收掉再报错，免得 Electron 留着让脚本挂到总时限。
  try {
    const isMain = t => t.type === 'page' && /index\.html/i.test(t.url || '');
    let c = null, lastError = null;
    const until = Date.now() + 120000;
    while (!c && Date.now() < until) {
      try { c = await connectFirstPage(hub, isMain, { waitMainMs: 5000 }); }
      catch (error) { lastError = error; await _waitMs(1000); }
    }
    if (!c) throw lastError || new Error('Hub 主窗口 120 秒内没出来');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    // 群聊模块改为按需加载（316 起）：和 e2e-groupchat-native-real 同口径，等它加载好。
    await waitFor('界面加载', () => c.eval(`typeof sessions !== 'undefined' && (window.__hubMeetingRoomReady?.() || (window.__hubEnsureMeetingRoom?.().catch(() => {}), false) || !!window.MeetingRoom)`), 120000);
    return { hub, c };
  } catch (error) {
    try { await gracefulQuit(hub); } catch {}
    throw error;
  }
}
const statusOf = (c, kind) => c.eval(`require('electron').ipcRenderer.invoke('${kind}:status').then(s => ({ state: s && s.diagnosis ? s.diagnosis.state : (s && s.state) || null, version: s && s.diagnosis && s.diagnosis.version || null })).catch(e => ({ error: e.message }))`, { timeoutMs: 60000 });
// 报错卡片上的「一键补装」按钮：同一个处理函数（runKnownAction），按钮文字就是用户看到的进度与结论。
async function clickInstall(c, kind, timeoutMs) {
  await c.eval(`(() => { const b = document.createElement('button'); b.id = 'kq-install-${kind}'; b.textContent = '一键补装'; document.body.appendChild(b);
    const card = require('../renderer/hub-error-card.js');
    window.__kqInstall_${kind} = card.runKnownAction('${kind === 'dsh' ? 'known:dsh-repair' : 'known:cli-install:' + kind}', b, { doc: document, win: window, ipcRenderer: require('electron').ipcRenderer, closeOverlays: () => {} });
    return 1; })()`);
  const t0 = Date.now(); const seen = [];
  const text = await waitFor(`${kind} 安装结论`, async () => {
    const t = await c.eval(`(document.getElementById('kq-install-${kind}') || {}).textContent || ''`);
    if (t && seen[seen.length - 1] !== t) seen.push(t);
    return t === '重试' || /已装好|^没做成/.test(t) ? t : null;
  }, timeoutMs).catch(error => 'TIMEOUT ' + error.message);
  // 失败原因常驻在按钮旁（同一父容器里的 .hub-known-status，renderer/hub-error-card.js installNote），不在按钮文字里。
  const note = await c.eval(`[...document.body.querySelectorAll('.hub-known-status')].map(n => n.textContent).join(' | ')`).catch(() => '');
  if (note) seen.push(note);
  await c.eval(`document.body.querySelectorAll('.hub-known-status, .hub-error-dlp').forEach(n => n.remove())`).catch(() => {});
  await c.eval(`document.getElementById('kq-install-${kind}')?.remove()`);
  return { final: text, seen, seconds: Math.round((Date.now() - t0) / 1000) };
}

// --gw-key-home（同 e2e-groupchat-native-real，12-08 绿区）：用本机用户目录下 .ai-hub-secrets/ascend-auth-header.txt 的部门 API 网关钥匙，
//   只读进内存，经 api-gateway:save 存进隔离 Hub（密文绑这个实例），让 DSH 上游走网关；Kimi、千问的公司线路跟着 DSH 走网关，
//   没装 CodeAgent 账号也有路（core/pi-cli-profile.js availableRoutes）。钥匙不进日志、报告和截图，用完置空。
const GW_KEY_FILE = process.env.E2E_GATEWAY_KEY_FILE || (process.argv.includes('--gw-key-home') ? path.join(os.homedir(), '.ai-hub-secrets', 'ascend-auth-header.txt') : '');
async function setupGateway(c, R, ok) {
  if (!GW_KEY_FILE) return;
  let key;
  try { key = fs.readFileSync(GW_KEY_FILE, 'utf8').replace(/^\s*Authorization:\s*Bearer\s*/i, '').trim(); }
  catch (e) { ok(false, '读不到网关钥匙文件', String(e.code || e.message).slice(0, 60)); return; }
  const scrub = v => String(v == null ? '' : v).split(key).join('<KEY>');
  const useFor = ['deepseek-acp', 'kimi', 'qwen'];
  let r = null, model = null;
  for (const m of [arg('gw-model', 'deepseek-v4.1-flash'), arg('gw-model-alt', 'glm-5.3-flash')]) {
    r = await c.eval(`require('electron').ipcRenderer.invoke('api-gateway:save', ${JSON.stringify({ apiKey: key, model: m, useFor })})
      .then(x => ({ ok: !!x.ok, error: x.error || null, switched: x.switched || [] }))`).catch(e => ({ ok: false, error: String(e.message || e) }));
    if (r && r.ok) { model = m; break; }
  }
  const raw = (() => { try { return fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8') + fs.readFileSync(path.join(DATA_DIR, 'api-gateway', 'gateway.json'), 'utf8'); } catch { return ''; } })();
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')); } catch { return {}; } })();
  const dsh = cfg.acp?.companyApi?.upstream || cfg.acp?.companyApi?.backend || '无';
  R.gateway = { ok: !!(r && r.ok), model, dshUpstream: dsh, plaintextKeyOnDisk: raw.includes(key), error: r && r.error ? scrub(r.error).slice(0, 160) : null };
  key = null;
  ok(R.gateway.ok && dsh === 'gateway' && !R.gateway.plaintextKeyOnDisk, `API 网关已接上（模型 ${model}，DSH 上游 ${dsh}，磁盘无明文钥匙）`, R.gateway);
}

// 普通单会话收发一轮：和 tests/acceptance-codeagent-real.js 同口径（session:send-prompt → 运行态 completed → 卡片里出现答案）。
const SINGLE_Q = { q: '请计算 13 乘以 17 等于多少。第一行只写数字，第二行用一句话说明算法。不要调用任何工具，不要读写文件。', a: /221/ };
async function runSingle(c, kind, R, ok) {
  const out = { kind };
  try {
    const created = await c.eval(`require('electron').ipcRenderer.invoke('create-session', ${JSON.stringify({ kind, opts: { cwd: GROUP_DIR } })})`, { timeoutMs: 120000 });
    out.sid = created && created.id; out.title = created && created.title; out.model = created && created.currentModel && created.currentModel.id || null;
    if (!out.sid) throw new Error('建会话失败：' + JSON.stringify(created).slice(0, 300));
    await c.eval(`selectSession(${JSON.stringify(out.sid)})`).catch(() => {});
    // 等 CLI 起来（输入框出现前发会被产品自己排队，但这里给它最多 90 秒安静下来）。
    await _waitMs(15000);
    const t0 = Date.now();
    const sent = await c.eval(`require('electron').ipcRenderer.invoke('session:send-prompt', ${JSON.stringify({ sessionId: out.sid, text: SINGLE_Q.q })})`, { timeoutMs: 180000 });
    out.send = sent && { ok: sent.ok !== false, status: sent.sendStatus || null, ack: sent.acknowledgementSource || null, error: sent.error || null };
    let firstAt = null, doneAt = null, text = '';
    const end = Date.now() + TIMEOUT_MS;
    while (Date.now() < end) {
      const st = await c.eval(`(() => { const s = sessions.get(${JSON.stringify(out.sid)}); let st = null; try { st = getSessionRuntimeTruth(s).state; } catch {} return { st, overlay: (document.querySelector('#msg-overlay')?.innerText || '') }; })()`).catch(() => ({}));
      const raw = String(await c.eval(`require('electron').ipcRenderer.invoke('debug:get-session-buffer', ${JSON.stringify(out.sid)})`).catch(() => '') || '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
      const after = raw.slice(Math.max(0, raw.lastIndexOf('13 乘以 17')));
      if (!firstAt && (SINGLE_Q.a.test(st.overlay || '') || SINGLE_Q.a.test(after))) firstAt = Date.now();
      text = SINGLE_Q.a.test(st.overlay || '') ? st.overlay : after;
      if (st.st === 'completed' && firstAt) { doneAt = Date.now(); break; }
      if (firstAt && Date.now() - firstAt > 20000) { doneAt = Date.now(); out.note = '答案已出、运行态 20 秒内未落 completed（' + st.st + '）'; break; }
      await _waitMs(1000);
    }
    out.firstS = firstAt ? +((firstAt - t0) / 1000).toFixed(1) : null;
    out.doneS = doneAt ? +((doneAt - t0) / 1000).toFixed(1) : null;
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    out.head = lines.slice(0, 3).join(' / ').slice(0, 200);
    out.tail = lines.slice(-3).join(' / ').slice(0, 200);
    out.garbled = /\uFFFD|锟斤拷|鐨|鍙|涓€/.test(text);
  } catch (error) { out.error = String(error && error.message || error).slice(0, 300); }
  ok(!out.error && out.firstS != null && !out.garbled, `单会话 ${kind}：收发一轮、答案 221 出现、无乱码`, out);
  R.singles = R.singles || []; R.singles.push(out);
}
// 后台日志告警行：Hub 主进程标准输出 + 隔离数据目录下所有 .log（含 diagnostics），只收 warn / error / Invalid / Uncaught / 异常等行。
function collectLogAlerts(hub) {
  const pat = /\b(warn|warning|error|invalid|uncaught|unhandled|exception|fatal|ENOENT|EPERM|EACCES)\b|告警|异常|失败/i;
  const out = { stdout: [], files: {} };
  try { out.stdout = (hub && hub.log ? hub.log() : []).filter(l => pat.test(l)).map(l => l.slice(0, 300)); } catch {}
  const walk = dir => { let n = []; try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) n = n.concat(walk(p)); else if (/\.log$/i.test(e.name)) n.push(p); } } catch {} return n; };
  for (const f of walk(DATA_DIR)) {
    try { const hits = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(l => pat.test(l)).map(l => l.slice(0, 300)); if (hits.length) out.files[path.relative(DATA_DIR, f)] = hits.slice(-80); } catch {}
  }
  // 公司模型代理与千问相关日志：不按告警词过滤，直接取尾 40 行（定位群聊里千问 provider_error，12-12 黄区）
  out.tails = {};
  for (const f of walk(DATA_DIR)) { if (/company-model|qwen|provider/i.test(path.basename(f))) { try { out.tails[path.relative(DATA_DIR, f)] = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).slice(-40).map(l => l.slice(0, 400)); } catch {} } }
  out.garbledLines = [].concat(out.stdout, ...Object.values(out.files)).filter(l => /\uFFFD|锟斤拷/.test(l)).slice(0, 20);
  return out;
}

async function main() {
  for (const d of [DATA_DIR, WORK_DIR, GROUP_DIR, OUT_DIR]) fs.mkdirSync(d, { recursive: true });
  WELINK_STUB = prepare();
  const R = { label: LABEL, kinds: KINDS, startedAt: new Date().toISOString(), checks: [] };
  const ok = (cond, name, detail) => { R.checks.push({ ok: !!cond, name, detail }); console.log(`${cond ? '  ✓' : '  ✗'} ${name}${cond ? '' : ' ' + JSON.stringify(detail || '').slice(0, 300)}`); };
  let hub = null, c = null;
  try {
    if (!SKIP_INSTALL) {
      // 阶段 1：断网（Hub 进程的网络请求都走一个不通的代理）
      ({ hub, c } = await openHub(['--proxy-server=http://127.0.0.1:9']));
      R.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
      R.before = {};
      for (const kind of ['qwen', 'kimi']) R.before[kind] = await statusOf(c, kind);
      R.before.dsh = { state: 'unknown' };   // DSH 不论装没装都走一遍一键修复（装 Hub 自管的一份）
      R.offline = {};
      for (const kind of ['qwen', 'kimi', 'dsh']) {
        if (R.before[kind].state === 'ready') { R.offline[kind] = { skipped: '本机已装，造不出缺失' }; continue; }
        R.offline[kind] = await clickInstall(c, kind, 240000);
        ok(/重试/.test(R.offline[kind].final) && R.offline[kind].seen.some(t => /没装成：/.test(t)), `${kind} 断网补装：失败说人话并给「重试」`, R.offline[kind]);
      }
      await gracefulQuit(hub).catch(() => {}); c.close(); hub = null; c = null;
      // 阶段 2：联网重试
      ({ hub, c } = await openHub([], { realSources: true }));
      R.online = {};
      for (const kind of ['qwen', 'kimi', 'dsh']) {
        if (R.before[kind].state === 'ready') { R.online[kind] = { skipped: '本机已装' }; continue; }
        R.online[kind] = await clickInstall(c, kind, 600000);
        R.online[kind].after = kind === 'dsh' ? { state: 'ready' } : await statusOf(c, kind);
        ok(/已装好/.test(R.online[kind].final) && R.online[kind].after.state === 'ready', `${kind} 联网点「重试」：装好、检测为已装`, R.online[kind]);
      }
    } else ({ hub, c } = await openHub([], { realSources: true }));
    await setupGateway(c, R, ok);
    R.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
    R.exe = EXE || null;
    for (const kind of SINGLES) await runSingle(c, kind, R, ok);
    // 建群前诊断（负责人 #1669）：Kimi、千问各有哪些模型线路、默认模型落在哪条线路、公司版标记 companyCli 在不在、
    //   CodeAgent CLI 找不找得到。只记有没有、是哪种线路，不记钥匙和地址。
    R.diag = await c.eval(`(async () => {
      const ipc = require('electron').ipcRenderer;
      const pick = s => s ? { state: s.diagnosis && s.diagnosis.state || null, routes: (s.routes || []).map(r => r.id + ':' + r.label),
        models: (s.models || []).length, defaultRoute: String(s.defaultModel || '').split('/')[0] || null } : null;
      const out = {};
      try { out.kimi = pick(await ipc.invoke('kimi:status')); } catch (e) { out.kimi = { error: String(e.message || e).slice(0, 160) }; }
      try { out.qwen = pick(await ipc.invoke('qwen:status')); } catch (e) { out.qwen = { error: String(e.message || e).slice(0, 160) }; }
      try {
        const config = require('../core/hub-config').getConfig();
        out.companyCli = config.companyCli === true;
        out.dsh = { backend: config.dshBackend || null, upstream: config.dshUpstream || null };
        const dataDir = require('../core/data-dir').getHubDataDir();
        out.piRoutes = require('../core/pi-cli-profile').availableRoutes(config, process.env, { dataDir }).map(r => r.id + (r.gateway ? ':gateway' : ''));
        out.kimiDefaultNoDataDir = String(require('../core/kimi-acp-profile').defaultKimiModel(config) || '').split('/')[0] || null;
      } catch (e) { out.configError = String(e.message || e).slice(0, 200); }
      try { const m = await ipc.invoke('codeagent:models', {}); out.codeagent = { ok: !(m && m.error), models: Array.isArray(m) ? m.length : (m && Array.isArray(m.models) ? m.models.length : null), error: m && m.error ? String(m.error).slice(0, 120) : null }; }
      catch (e) { out.codeagent = { ok: false, error: String(e.message || e).slice(0, 120) }; }
      return out;
    })()`, { timeoutMs: 60000 }).catch(error => ({ error: String(error.message || error).slice(0, 200) }));
    console.log('KQ_DIAG ' + JSON.stringify(R.diag).slice(0, 1500));
    // 阶段 3：群聊 3 轮
    const t0 = Date.now();
    const group = await c.eval(`require('electron').ipcRenderer.invoke('create-meeting', ${JSON.stringify({ title: 'Kimi 千问群聊冒烟', scene: 'general', workspace: GROUP_DIR, slots: KINDS.map(kind => ({ kind })) })})`, { timeoutMs: 180000 })
      .catch(error => ({ error: error.message }));
    R.createMs = Date.now() - t0;
    ok(group && group.id && group.subSessions && group.subSessions.length === KINDS.length, `建群成功（${KINDS.join(' + ')}）`, group);
    if (!group || !group.id) throw new Error('建群失败');
    R.members = await c.eval(`${JSON.stringify(group.subSessions)}.map(id => { const s = sessions.get(id) || {}; return { sid: id, kind: s.kind, status: s.status, backend: s.runtimeBackend || null, model: (s.currentModel && s.currentModel.id) || null }; })`);
    await waitFor('侧栏出现群', () => c.eval(`!!document.querySelector('[data-meeting-id="${group.id}"]')`), 20000);
    await c.eval(`document.querySelector('[data-meeting-id="${group.id}"]').click()`);
    await waitFor('群聊输入框', () => c.eval(`(() => { const b = document.getElementById('mr-input-box'); return !!b && b.getBoundingClientRect().width > 0; })()`), 60000);
    await _waitMs(5000);
    R.rounds = [];
    let seenIds = new Set();
    for (let n = 0; n < Math.min(ROUND_COUNT, ROUNDS.length); n++) {
      const round = ROUNDS[n];
      await c.eval(`(() => { const b = document.getElementById('mr-input-box'); b.focus(); const r = document.createRange(); r.selectNodeContents(b); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 1; })()`);
      await c.send('Input.insertText', { text: round.q });
      await _waitMs(300);
      await c.eval(`document.getElementById('mr-send-btn').click()`);
      const tSend = Date.now(); let st = null, rows = [];
      // 每位成员的首字时刻（卡片上第一次出现文字）与结算时刻，0.5 秒一查。
      const firstAt = {}, doneAt = {};
      const finished = m => /completed|errored|failed|error|timeout|interrupted|manual_extracted/.test(String(m.status || ''));
      while (Date.now() < tSend + TIMEOUT_MS) {
        st = await c.eval(`require('electron').ipcRenderer.invoke('groupchat:get-state', { meetingId: ${JSON.stringify(group.id)} })`).catch(() => null);
        rows = (st && st.messages || []).filter(m => m.role === 'assistant' && !seenIds.has(m.id));
        for (const sid of group.subSessions) {
          const m = rows.filter(x => x.sid === sid).pop();
          if (!firstAt[sid] && m && String(m.content || '').trim()) firstAt[sid] = Date.now();
          if (!doneAt[sid] && m && finished(m)) doneAt[sid] = Date.now();
        }
        if (group.subSessions.every(sid => rows.some(m => m.sid === sid && finished(m)))) break;
        await _waitMs(500);
      }
      const answers = group.subSessions.map((sid, i) => {
        const m = rows.filter(x => x.sid === sid).pop() || {};
        return { kind: KINDS[i], firstS: firstAt[sid] ? +((firstAt[sid] - tSend) / 1000).toFixed(1) : null, doneS: doneAt[sid] ? +((doneAt[sid] - tSend) / 1000).toFixed(1) : null,
          correct: round.a.test(String(m.content || '')), // 串答只看第一行（题目要求第一行只写数字）：第一行是上一轮的数、不是本轮的数才算。
          //   回答正文里顺带提到上一轮（如千问在 a8b 第 2 轮自我更正「上轮把 391 的拆分讲混了」）不算串答。
          crossed: (() => { const first = String(m.content || '').trim().split(/\r?\n/)[0] || ''; return !!(n > 0 && ROUNDS[n - 1].a.test(first) && !round.a.test(first)); })(),
          crossCtx: (() => { const c = String(m.content || ''); const x = n > 0 ? c.search(ROUNDS[n - 1].a) : -1; return x < 0 ? '' : c.slice(Math.max(0, x - 40), x + 20).replace(/\s+/g, ' '); })(),
          status: m.status || null, reason: m.statusReason || (m.failure && (m.failure.code + ' ' + (m.failure.message || ''))) || null, head: String(m.content || '').slice(0, 160), failure: m.failure ? JSON.stringify(m.failure).slice(0, 600) : null, error: m.error ? String(m.error).slice(0, 300) : null };
      });
      // 没答上的成员：记下它终端当前画面的末尾（去掉控制符，约 400 字），看是卡在信任框、登录还是别的提示。
      for (let i = 0; i < answers.length; i++) {
        if (answers[i].status === 'completed') continue;
        const snap = await c.eval(`require('electron').ipcRenderer.invoke('get-session-buffer-snapshot', ${JSON.stringify(group.subSessions[i])})`).catch(() => null);
        const text = String(snap && (snap.text || snap) || '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b./g, '').replace(/[\x00-\x08\x0b-\x1f]/g, ' ');
        answers[i].screen = text.replace(/\s+/g, ' ').trim().slice(-400);
        // 就绪判定为什么不放行：当前画面里还有没有信任框、整段缓冲里命中了哪条阻断词（只记规则和命中处前后 40 字）。
        answers[i].why = await c.eval(`(async () => {
          const d = require('../core/group-chat-cli-ready-detector');
          const snap = await require('electron').ipcRenderer.invoke('get-session-buffer-snapshot', ${JSON.stringify(group.subSessions[i])});
          const raw = String(snap && (snap.text || snap) || '');
          const kind = ${JSON.stringify(answers[i].kind)};
          const all = d.terminalText(raw), cur = d.terminalText(d.afterLastScreenClear(raw));
          const stale = (d.STALEABLE_BLOCKERS[kind] || []).map(r => r.source);
          const hits = (d.BLOCKERS[kind] || []).map(r => {
            const g = new RegExp(r.source, r.flags.replace('g', '') + 'g'); let m, at = -1; while ((m = g.exec(all))) { at = m.index; if (!m[0]) g.lastIndex++; }
            return at < 0 ? null : { re: r.source.slice(0, 50), stale: stale.includes(r.source), at, around: all.slice(Math.max(0, at - 40), at + 40).replace(/\\s+/g, ' ') };
          }).filter(Boolean);
          return { len: raw.length, curLen: cur.length, trustInCur: /Trust this project\\?/i.test(cur), markerAt: Math.max(-1, ...(d.MARKERS[kind] || []).map(m => typeof m === 'string' ? all.lastIndexOf(m) : (() => { let x, at = -1; const g = new RegExp(m.source, m.flags.replace('g', '') + 'g'); while ((x = g.exec(all))) { at = x.index; if (!x[0]) g.lastIndex++; } return at; })())), allLen: all.length, hits };
        })()`).catch(e => ({ error: String(e.message || e).slice(0, 160) }));
      }
      for (const m of rows) seenIds.add(m.id);
      R.rounds.push({ n: n + 1, seconds: Math.round((Date.now() - tSend) / 1000), answers });
      for (const a of answers) {
        // 与 crossed 同口径：只看第一行——第一行要有本轮的数；不是本轮的数而是上一轮的数才算串答（正文里自我更正提到上一轮的数不算）。
        const first = String(a.head || '').trim().split(/\r?\n/)[0] || '';
        ok(a.status === 'completed' && round.a.test(first) && !a.crossed, `第 ${n + 1} 轮 ${a.kind}：本轮结算、回答第一行是本轮的`, a);
      }
    }
    const shot = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, `20261211-群聊KQ-${LABEL}.png`), Buffer.from(shot.data, 'base64'));
  } catch (error) {
    ok(false, '运行出错', String(error && error.stack || error).slice(0, 500));
  } finally {
    try { R.logAlerts = collectLogAlerts(hub); } catch (e) { R.logAlerts = { error: String(e.message || e) }; }
    fs.writeFileSync(path.join(OUT_DIR, `20261211-群聊KQ-${LABEL}.json`), JSON.stringify(R, null, 1), 'utf8');
    if (c) { try { c.close(); } catch {} }
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (!process.argv.includes('--keep')) { try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch {} } else console.log('kept', TEMP_ROOT);
    const failed = R.checks.filter(x => !x.ok).length;
    console.log(failed ? `FAIL ${failed}/${R.checks.length}` : `PASS ${R.checks.length} checks`);
    console.log('KQ_SINGLES ' + JSON.stringify({ version: R.hubVersion, exe: R.exe, singles: R.singles || [] }).slice(0, 3000));
    console.log('KQ_LOGALERTS ' + JSON.stringify(R.logAlerts || {}).slice(0, 20000));
    for (const r of (R.rounds || [])) for (const a of r.answers) if (a.status !== 'completed') console.log('KQ_FAIL ' + JSON.stringify({ n: r.n, kind: a.kind, status: a.status, reason: a.reason, failure: a.failure, error: a.error, screen: String(a.screen || '').slice(-1500) }));
    const summaryLine = 'KQ_SUMMARY ' + JSON.stringify({ checks: R.checks.map(x => (x.ok ? '✓ ' : '✗ ') + x.name), diag: R.diag, before: R.before, rounds: (R.rounds || []).map(r => ({ n: r.n, s: r.seconds, a: r.answers.map(a => `${a.kind}:${a.status}:首字${a.firstS}s:完${a.doneS}s:${a.correct ? '对' : '错'}:${a.crossed ? '串答[' + a.crossCtx + ']' : '不串'}:${a.head.slice(0, 30)}${a.screen && r.n === 1 ? ':画面=' + a.screen.slice(-200) + ':判定=' + JSON.stringify(a.why || null).slice(0, 900) : ''}`) })) }).slice(0, 4000);
    // 隔离 Hub 拉起的后台进程（反代、CLI）可能还挂着句柄：结论已打印，直接退出，不让脚本挂到总时限（绿区 49351f384 实测挂满 40 分钟）。
    //   末行等写完再退（Windows 管道下立即退出可能截断这一行，复审 P2-3）；2 秒兜底，不因写不出而挂住。
    setTimeout(() => process.exit(failed ? 1 : 0), 2000).unref();
    process.stdout.write(summaryLine + '\n', () => process.exit(failed ? 1 : 0));
  }
}

if (require.main === module) main();
module.exports = { toolsDirFor };
