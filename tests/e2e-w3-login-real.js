'use strict';
// w3 登录中心真机压测驱动（2026-12-06，对照 D:/AIWork/20261206-hubh-w3login/20261206-真机压测清单-w3登录.md 的 A–D 项）。
// 每个用例起一个隔离 Hub（全新数据目录、隐藏窗口；登录小窗默认无头，--visible-login 才弹可见小窗），跑完结束自己的 PID。
//            旧路兜底所需的「本机 Edge 登录态」指向测试根下的空目录（LOCALAPPDATA 改写），绝不读用户自己的 Edge 资料；
//   --portal real（黄区/绿区）：真门户、真 xGate；「无免密」一律用测试钩子 AI_HUB_W3_TEST_BLOCK_XGATE=1 模拟。
// 每个用例输出一行 JSON {case, pass, ms, evidence}；全部结果写 <root>/out/report.json（e2e-isolated-hub.js 读它）与一份紧凑 md。
// 日志与报告只记状态、计数、耗时，绝不出现 Cookie/令牌值。
// 用法：
//   node tests/e2e-w3-login-real.js --case A1,A2,A4,C1,C3,C4,D1,D2,D3,D4,D5,D6,D7,D9,D10,B3 [--portal fake|real] [--rounds 20] [--out <目录>]
//   node tests/e2e-w3-login-real.js --case startup-now,startup-before-check,startup-handoff --portal fake
//   node tests/e2e-w3-login-real.js --case soak --hours 8
//   经 e2e-isolated-hub.js 派远端时自动带 --exe --entry --port --root-file。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
delete process.env.ELECTRON_RUN_AS_NODE;
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const RT = require('./helpers/w3-realtest');

const argv = process.argv.slice(2);
const arg = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = k => argv.includes(k);
const REPO = path.resolve(__dirname, '..');
const PORTAL = arg('--portal', 'fake');
const EXE = arg('--exe') || arg('--electron') || null;
const ENTRY = arg('--entry') || REPO;
const ROUNDS = Number(arg('--rounds', '20'));
const HOURS = Number(arg('--hours', '8'));
const VISIBLE_LOGIN = flag('--visible-login');
const ALL = ['A1', 'A2', 'A4', 'C1', 'C3', 'C4', 'B3', 'B4', 'B5', 'B1', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D9', 'D10'];
const CASES = (arg('--case', 'all') === 'all' ? ALL : arg('--case').split(',').map(s => s.trim()).filter(Boolean));
// 根目录名带 hubsess-：e2e-isolated-hub.js 只清理匹配这个前缀的目录
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-w3rt-'));
const OUT = path.resolve(arg('--out', path.join(ROOT, 'out')));
fs.mkdirSync(OUT, { recursive: true });
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), ROOT);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const T0 = Date.now();
const report = { tool: 'e2e-w3-login-real', portal: PORTAL, startedAt: new Date().toISOString(), cases: [], checks: [], screenshots: [], pids: [], hubVersion: null, notes: [] };
const save = () => { try { fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true }); fs.writeFileSync(path.join(ROOT, 'out', 'report.json'), j(report, null, 1)); if (OUT !== path.join(ROOT, 'out')) fs.writeFileSync(path.join(OUT, 'report.json'), j(report, null, 1)); } catch { /* best effort */ } };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const SHOT_MAX = Number(arg('--shots-max', '6'));

let fake = null;

// ---------------------------------------------------------------- 一个隔离 Hub
async function hubUp(c, { block = false, dataDir = null, extraEnv = {} } = {}) {
  const data = dataDir || path.join(c.dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  const ofp = path.join(data, 'optional-features.json');
  if (!fs.existsSync(ofp)) fs.writeFileSync(ofp, j({ assistant: false, forum: false, attendance: false, w3: false, ...(c.features || {}) }));
  const env = {
    AI_HUB_W3_TEST_HOOKS: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', ...(VISIBLE_LOGIN ? {} : { AI_HUB_W3_TEST_LOGIN_HEADLESS: '1' }), ...(block ? { AI_HUB_W3_TEST_BLOCK_XGATE: '1' } : {}),
    ...(fake ? { CLAUDE_HUB_W3_URL: fake.url, LOCALAPPDATA: path.join(c.dir, 'fake-localappdata') } : {}), ...extraEnv,
  };
  if (fake) fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
  const hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: EXE ? path.dirname(EXE) : REPO, dataDir: data, port: await freePort(), windowMode: 'hidden',
    label: 'w3rt-' + c.name, ...(EXE ? { executablePath: EXE } : {}), extraEnv: env });
  report.pids.push(hub.pid); save();
  const cdp = await connectFirstPage(hub);
  const errors = [];
  cdp.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 200)); } catch { /* */ } });
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  if (!report.hubVersion) report.hubVersion = await cdp.eval(`require('../package.json').version`).catch(() => null);
  const h = { hub, cdp, data, errors, block,
    eval: e => cdp.eval(e),
    ipc: (ch, p) => cdp.eval(`require('electron').ipcRenderer.invoke(${j(ch)}, ${j(p ?? {})})`),
    // 只触发不等结果（确认最长 45 秒，会超过 CDP 单次求值的等待上限）
    fire: (ch, p) => cdp.eval(`(require('electron').ipcRenderer.invoke(${j(ch)}, ${j(p ?? {})}).catch(()=>{}), true)`),
    status: () => cdp.eval(`require('electron').ipcRenderer.invoke('w3-login:status').then(s=>({state:s.state,reason:s.reason,xgate:s.xgate,paused:s.paused,enabled:s.enabled,silentCheck:s.silentCheck,bgChecking:s.bgChecking,tone:s.tone,lastConfirmedAt:s.lastConfirmedAt}))`),
    async waitStatus(pred, ms, label) {
      let last = null;
      for (const end = Date.now() + ms; Date.now() < end;) { try { last = await h.status(); if (pred(last)) return last; } catch { /* 页面重载中 */ } await sleep(400); }
      throw Object.assign(new Error('超时：' + label), { last });
    },
    async waitExpr(expr, ms, label) { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await cdp.eval(expr); if (v) return v; } catch { /* */ } await sleep(250); } throw new Error('超时：' + label); },
    pillText: () => cdp.eval(`document.getElementById('w3-login-pill')?.innerText || ''`),
    panelText: () => cdp.eval(`document.querySelector('.w3-panel')?.innerText || ''`),
    async click(sel) {
      const r = await cdp.eval(`(()=>{const e=document.querySelector(${j(sel)});if(!e)return null;const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (!r) throw new Error('找不到 ' + sel);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
    },
    async openPanel() { if (!await cdp.eval(`!!document.querySelector('.w3-panel')`)) await h.click('#w3-login-pill'); await h.waitExpr(`!!document.querySelector('.w3-panel')`, 5000, '面板'); },
    async closePanel() { await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`); },
    noScroll: () => cdp.eval(`(()=>{const p=document.querySelector('.w3-panel');return (!p||p.scrollHeight<=p.clientHeight+1)&&document.documentElement.scrollHeight<=innerHeight+1&&document.documentElement.scrollWidth<=innerWidth+1})()`),
    async shot(name) {
      if (report.screenshots.length >= SHOT_MAX) return null;
      await sleep(300);
      let q = 55, data;
      for (;;) { data = (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: q, clip: { x: 0, y: 0, width: 1440, height: 900, scale: 0.6 } })).data; if (data.length * 0.75 < 48 * 1024 || q <= 25) break; q -= 10; }
      const f = path.join(OUT, `${c.name}-${name}.jpg`); fs.writeFileSync(f, Buffer.from(data, 'base64')); report.screenshots.push(f); return f;
    },
    census: () => RT.census({ marker: c.dir, hubPid: hub.pid }),
    profileDir: () => path.join(data, 'w3-login', 'edge-profile'),
    logText: () => { try { return fs.readFileSync(path.join(data, 'logs', 'w3-login.log'), 'utf8'); } catch { return ''; } },
    routeStats: () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'w3-login', 'route-stats.json'), 'utf8')); } catch { return {}; } },
    async down() { try { await gracefulQuit(hub, { timeoutMs: 30000 }); } catch (e) { c.ev.quitError = String(e.message).slice(0, 120); } },
  };
  await h.waitExpr(`!!document.getElementById('w3-login-pill')`, 90000, '右上角 w3 胶囊');
  return h;
}

// 等本次测试的 Edge 全部退出
async function waitNoOurEdge(h, ms = 30000) {
  let cs = null;
  for (const end = Date.now() + ms; Date.now() < end;) { cs = await RT.census({ marker: h ? path.dirname(h.data) : ROOT }); if (!cs.ourEdge) return cs; await sleep(1000); }
  return cs;
}
const loginViaPanel = async h => { await h.openPanel(); await h.click('.w3-panel [data-w3="login"]'); };
const isOk = s => s.state === 'ok';
const logClean = h => !/cookie|token=|ticket=|password=|eyJ[A-Za-z0-9_-]{10,}\./i.test(h.logText());

async function startupLogin(h, ev) {
  try {
    const first = await h.ipc('w3-login:login');
    const last = first.state === 'logging-in' ? await h.waitStatus(s => s.state !== 'logging-in', 60000, '登录') : first;
    if (!isOk(last)) throw Object.assign(new Error(`首登未成功（${last.state}/${last.reason || '-'}）`), { last });
    return last;
  } catch (e) {
    ev.loginLog = h.logText().trim().split(/\r?\n/).slice(-10);
    throw e;
  }
}

// ---------------------------------------------------------------- 用例
const CASE_FN = {
  // A1 有免密：不点任何东西，2 分钟内胶囊自己变绿，免密判「已开启」，全程无可见窗口
  async A1(c) {
    const h = c.h = await hubUp(c);
    const t = Date.now(); let maxWin = 0;
    const watch = setInterval(async () => { try { maxWin = Math.max(maxWin, (await h.census()).ourEdgeVisibleWindows); } catch { /* */ } }, 3000);
    try { c.ev.final = await h.waitStatus(isOk, 120000, '2 分钟内自动变绿'); } finally { clearInterval(watch); }
    c.ev.greenMs = Date.now() - t;
    await h.openPanel(); c.ev.panel = (await h.panelText()).replace(/\s+/g, ' ').slice(0, 300);
    c.ev.maxOurVisibleWindows = maxWin; c.ev.pill = await h.pillText();
    await h.shot('自动变绿');
    return c.ev.greenMs <= 120000 && c.ev.final.xgate === 'on' && /免密/.test(c.ev.panel) && /已开启/.test(c.ev.panel) && maxWin === 0;
  },
  // A2 无免密（钩子拦 18080）：胶囊灰「未登录」、不弹窗；面板显示免密未开 + 4 步指引
  async A2(c) {
    const h = c.h = await hubUp(c, { block: true });
    let maxWin = 0;
    const watch = setInterval(async () => { try { maxWin = Math.max(maxWin, (await h.census()).ourEdgeVisibleWindows); } catch { /* */ } }, 3000);
    try { c.ev.final = await h.waitStatus(s => s.state === 'need-login', 150000, '判未登录'); } finally { clearInterval(watch); }
    c.ev.pill = await h.pillText();
    await h.openPanel();
    if (!await h.eval(`!!document.querySelector('.w3-panel .w3-steps')`)) { try { await h.click('.w3-panel [data-w3="steps"]'); } catch { /* 默认展开 */ } }
    c.ev.steps = await h.eval(`document.querySelectorAll('.w3-panel .w3-steps li').length`);
    c.ev.panel = (await h.panelText()).replace(/\s+/g, ' ').slice(0, 300);
    c.ev.maxOurVisibleWindows = maxWin;
    await h.shot('无免密-指引');
    return /未登录/.test(c.ev.pill) && c.ev.final.tone === 'off' && ['off', 'no-xgate'].includes(c.ev.final.xgate) && c.ev.steps >= 4 && maxWin === 0;
  },
  // A4 有免密，点「登录 w3」：15 秒内小窗自己关、变绿
  async A4(c) {
    const h = c.h = await hubUp(c);
    const t = Date.now();
    await loginViaPanel(h);
    await sleep(300); c.ev.busyAt300ms = /正在登录/.test(await h.pillText());
    try {
      c.ev.final = await h.waitStatus(s => isOk(s) || s.state === 'error' || s.state === 'need-login', 60000, '登录终态');
    } finally {
      if (!c.ev.final || !isOk(c.ev.final)) c.ev.loginLog = h.logText().trim().split(/\r?\n/).slice(-12);
    }
    c.ev.loginMs = Date.now() - t;
    const cs = await waitNoOurEdge(h, 20000);
    c.ev.ourEdgeAfter = cs.ourEdge;
    return c.ev.busyAt300ms && c.ev.loginMs <= 15000 && isOk(c.ev.final) && c.ev.final.xgate === 'on';
  },
  // C1 关掉 Hub 再开：仍是已登录、不弹窗（假门户在重启前关掉免密，确保靠的是资料里的会话而不是又免密登了一次）
  async C1(c) {
    let h = c.h = await hubUp(c);
    await loginViaPanel(h); await h.waitStatus(isOk, 60000, '首次登录');
    await h.down(); c.h = null;
    c.ev.edgeAfterQuit = (await waitNoOurEdge(null, 20000))?.ourEdge;
    if (fake) fake.setMode('password');
    const hits0 = fake ? fake.hits() : null;
    h = c.h = await hubUp(c, { dataDir: h.data, block: !fake });
    const t = Date.now();
    await h.ipc('w3-login:check', { reason: 'user' });
    c.ev.final = await h.waitStatus(s => ['ok', 'need-login', 'error'].includes(s.state), 90000, '重启后确认');
    c.ev.checkMs = Date.now() - t;
    if (fake) { const h1 = fake.hits(); c.ev.loginPageHits = h1.login - hits0.login; fake.setMode('xgate'); }
    const cs = await h.census(); c.ev.ourVisible = cs.ourEdgeVisibleWindows; c.ev.ourWindows = cs.ourEdgeWindows; // 窗口类名与尺寸，分清真弹窗与输入法/幽灵小窗
    return isOk(c.ev.final) && c.ev.ourVisible === 0 && (!fake || c.ev.loginPageHits === 0);
  },
  // C3 后台静默确认关掉后不再自动检查；打开面板时检查一次
  async C3(c) {
    const h = c.h = await hubUp(c);
    await h.ipc('w3-login:set-silent', { on: false });
    const hits0 = fake ? fake.hits() : null;
    const log0 = h.logText().split('\n').filter(l => /check start/.test(l)).length;
    await sleep(45000); // 首查在启动后 25 秒
    const log1 = h.logText().split('\n').filter(l => /check start/.test(l)).length;
    c.ev.autoChecksWhileOff = log1 - log0;
    if (fake) c.ev.portalHitsWhileOff = fake.hits().portal - hits0.portal;
    await h.openPanel();
    await sleep(1500);
    await h.waitStatus(s => s.state !== 'checking' && !s.bgChecking, 90000, '面板自检结束');
    const log2 = h.logText().split('\n').filter(l => /check start \(panel\)/.test(l)).length;
    c.ev.panelChecks = log2;
    c.ev.silentFlag = (await h.status()).silentCheck;
    return c.ev.autoChecksWhileOff === 0 && c.ev.panelChecks === 1 && c.ev.silentFlag === false;
  },
  // C4 退出 w3 登录：资料目录被删、胶囊变灰、功能再用时提示登录
  async C4(c) {
    c.features = { w3: true };
    const h = c.h = await hubUp(c, { extraEnv: { CLAUDE_HUB_COMPANY_W3: '1' } });
    await loginViaPanel(h); await h.waitStatus(isOk, 60000, '登录');
    await h.openPanel();
    await h.click('.w3-panel [data-w3="logout"]'); await sleep(200);
    c.ev.confirm = /再点一次/.test(await h.panelText());
    await h.click('.w3-panel [data-w3="logout"]');
    c.ev.final = await h.waitStatus(s => s.paused && s.state === 'need-login', 60000, '退出');
    await sleep(1500);
    c.ev.profileRemoved = !fs.existsSync(h.profileDir());
    c.ev.pill = await h.pillText();
    const r = await h.ipc('company-w3:sync');
    c.ev.portalAfterLogout = { ok: !!r?.lastResult?.ok, kind: r?.lastResult?.kind || '', err: String(r?.lastResult?.error || r?.error || '').slice(0, 60) };
    c.ev.routeStats = h.routeStats().portal || null;
    c.ev.ourEdge = (await waitNoOurEdge(h, 15000)).ourEdge;
    return c.ev.confirm && c.ev.profileRemoved && /未登录|已退出/.test(c.ev.pill) && !c.ev.portalAfterLogout.ok && (c.ev.routeStats?.paused || 0) >= 1 && c.ev.ourEdge === 0;
  },
  // B3 门户待办：未登录时失效提示 + 「登录 w3」；登录后自动重读、走登录中心（考勤的数据接口在真门户模式才有，假门户只验门户）
  async B3(c) {
    // 2026-12-10 门户页已删：失效提示和「登录 w3」在助理页「待办」Tab 的门户组里。
    c.features = { w3: true, assistant: true, attendance: PORTAL === 'real' };
    const h = c.h = await hubUp(c, { block: !fake, extraEnv: { CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_W3_LOGIN_GRACE_MS: '8000' } });
    if (fake) fake.setMode('password');
    await h.waitExpr(`!!document.getElementById('btn-company-assistant')`, 90000, '助理页入口');
    await h.eval(`document.getElementById('btn-company-assistant').click()`);
    await h.waitExpr(`!!document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]')`, 90000, '助理页「待办」Tab');
    await h.eval(`document.querySelector('.ca-d5-tabs [data-ca="d5tab:todo"]').click()`);
    const P = `document.querySelector('#company-assistant-page [data-section="portal"]')`;
    // 门户组默认不自动读，先点「刷新」触发第一次读取，才会落到「登录 w3」
    await h.waitExpr(`!!${P}?.querySelector('[data-ca="w3p:sync"]')`, 90000, '门户组「刷新」');
    await h.eval(`${P}.querySelector('[data-ca="w3p:sync"]').click()`);
    await h.waitExpr(`!!${P}?.querySelector('[data-ca="w3p:w3login"]')`, 180000, '门户组出现「登录 w3」');
    c.ev.banner = /登录 w3/.test(await h.eval(`${P}.innerText`));
    await h.shot('门户-需要登录');
    if (!fake) { report.notes.push('B3 real：无免密钩子下登录要人工输密码，自动部分只验到失效提示'); return c.ev.banner; }
    fake.setMode('xgate');
    await h.eval(`${P}.querySelector('[data-ca="w3p:w3login"]').click()`);
    await h.waitStatus(isOk, 90000, '登录');
    const st = await h.waitExpr(`require('electron').ipcRenderer.invoke('company-w3:status').then(s=>s.lastResult&&s.lastResult.reason==='w3-login-ok'&&s.lastResult.ok?s.lastResult:null)`, 120000, '门户自动重读');
    c.ev.after = { ok: st.ok, reason: st.reason };
    await sleep(1500); // 等助理页收到 company-w3:changed 重画
    c.ev.bannerGone = !/门户需要先登录 w3/.test(await h.eval(`${P}?.innerText || ''`));
    c.ev.route = h.routeStats().portal || null;
    return c.ev.banner && c.ev.after.ok && c.ev.bannerGone && (c.ev.route?.center || 0) >= 1;
  },
  // D1 连续 N 轮：登录 → 退出（有免密），每轮耗时；无残留 Edge、内存不涨、无卡死
  async D1(c) {
    const h = c.h = await hubUp(c);
    const rounds = [];
    let mem0 = null;
    for (let i = 1; i <= ROUNDS; i += 1) {
      const t = Date.now();
      await h.ipc('w3-login:login');
      await h.waitStatus(isOk, 60000, `第 ${i} 轮登录`);
      const loginMs = Date.now() - t;
      const t2 = Date.now();
      const r = await h.ipc('w3-login:logout');
      const logoutMs = Date.now() - t2;
      const cs = await waitNoOurEdge(h, 20000);
      rounds.push({ i, loginMs, logoutMs, removed: !!r?.removed, ourEdge: cs.ourEdge });
      if (!r?.removed) {
        c.ev.failedLogoutRounds = [...(c.ev.failedLogoutRounds || []), { i, logoutMs, ourEdge: cs.ourEdge, log: h.logText().trim().split(/\r?\n/).slice(-8) }];
      }
      if (i === 1) mem0 = (await h.census()).hubMemMB;
      if (i % 5 === 0) console.error(`[D1] ${i}/${ROUNDS} login ${loginMs}ms`);
    }
    const mem1 = (await h.census()).hubMemMB;
    const ms = rounds.map(r => r.loginMs).sort((a, b) => a - b);
    c.ev.rounds = rounds.length; c.ev.loginMs = { p50: ms[Math.floor(ms.length / 2)], max: ms[ms.length - 1] };
    c.ev.allRemoved = rounds.every(r => r.removed); c.ev.leftoverEdgeRounds = rounds.filter(r => r.ourEdge).length;
    c.ev.hubMemMB = { round1: mem0, end: mem1, growth: mem1 - mem0 };
    c.ev.perRound = rounds.map(r => r.loginMs);
    return rounds.length === ROUNDS && c.ev.allRemoved && !c.ev.leftoverEdgeRounds && c.ev.hubMemMB.growth < Math.max(150, mem0 * 0.3) && logClean(h);
  },
  // D2 并发：门户刷新、考勤刷新、手动检查、手动登录、内源检查同时触发，全部有终态，无锁冲突
  async D2(c) {
    c.features = { w3: true, attendance: true };
    const h = c.h = await hubUp(c, { extraEnv: { CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_COMPANY_ATTENDANCE: '1' } });
    const t = Date.now();
    const tag = (name, p) => p.then(v => ({ name, ok: true, ms: Date.now() - t, err: String(v?.error || v?.lastResult?.error || '').slice(0, 60) }), e => ({ name, ok: false, ms: Date.now() - t, err: String(e.message).slice(0, 80) }));
    const jobs = [
      tag('login', h.ipc('w3-login:login')),
      tag('check', h.ipc('w3-login:check', { reason: 'user' })),
      tag('portal', h.ipc('company-w3:sync')),
      tag('attendance', h.ipc('company-attendance:sync')),
      ...(c.extraJobs ? c.extraJobs(h, tag) : []),
    ];
    c.ev.jobs = await Promise.race([Promise.all(jobs), sleep(240000).then(() => 'timeout')]);
    c.ev.final = await h.waitStatus(s => !['checking', 'logging-in'].includes(s.state) && !s.bgChecking, 120000, '全部结束');
    c.ev.lockIssues = h.logText().split('\n').filter(l => /busy|W3_PROFILE_BUSY|lock/i.test(l)).length;
    c.ev.ourEdgeAfterIdle = (await waitNoOurEdge(h, 40000)).ourEdge;
    c.ev.route = h.routeStats();
    return c.ev.jobs !== 'timeout' && isOk(c.ev.final) && c.ev.lockIssues === 0 && c.ev.ourEdgeAfterIdle === 0 && !h.errors.length;
  },
  // D3 登录中途被用户关掉 → 「已取消」+ 重试；登录中强杀 Edge → 终态 + 重试，资料不损坏
  async D3(c) {
    let h = c.h = await hubUp(c, { block: !fake });
    if (fake) fake.setMode('password');
    // ① 用户关窗：可见小窗时发关窗消息（等同点 ×）；无头时用「取消」按钮代替
    await h.ipc('w3-login:login');
    await h.waitStatus(s => s.state === 'logging-in', 10000, '登录中');
    await sleep(4000);
    let roots = (await h.census()).ourEdgeRootPids;
    if (VISIBLE_LOGIN && roots.length) { c.ev.closeBy = 'wm_close'; await RT.killPid(roots[0], { force: false }); } else { c.ev.closeBy = 'cancel'; await h.ipc('w3-login:cancel'); }
    const t1 = Date.now();
    c.ev.cancelled = await h.waitStatus(s => s.state === 'need-login', 20000, '取消终态');
    c.ev.cancelMs = Date.now() - t1;
    c.ev.card = await h.waitExpr(`document.querySelector('.w3-card')?.innerText || ''`, 10000, '失败卡').catch(() => '');
    c.ev.cardRetry = await h.eval(`!!document.querySelector('.w3-card [data-w3c="retry"]')`);
    c.ev.edgeAfterCancel = (await waitNoOurEdge(h, 20000)).ourEdge;
    // ② 强杀：登录中只结束本次测试 Edge 的主进程（确切 PID）
    await h.ipc('w3-login:login');
    await h.waitStatus(s => s.state === 'logging-in', 10000, '再次登录中');
    await sleep(4000);
    roots = (await h.census()).ourEdgeRootPids;
    c.ev.killedRoots = roots.length;
    if (roots[0]) await RT.killPid(roots[0]);
    const t2 = Date.now();
    c.ev.afterKill = await h.waitStatus(s => s.state !== 'logging-in', 30000, '强杀后终态');
    c.ev.killTerminalMs = Date.now() - t2;
    c.ev.edgeAfterKill = (await waitNoOurEdge(h, 20000)).ourEdge;
    // ③ 重试成功、资料可用
    if (fake) fake.setMode('xgate');
    else { await h.down(); h = c.h = await hubUp(c, { dataDir: h.data }); }
    await h.ipc('w3-login:login');
    c.ev.retry = await h.waitStatus(s => ['ok', 'error'].includes(s.state) || (s.state === 'need-login' && s.reason !== ''), 90000, '重试');
    return c.ev.cancelled.reason === 'cancelled' && c.ev.cardRetry && !c.ev.edgeAfterCancel && c.ev.killedRoots >= 1 && c.ev.afterKill.state !== 'logging-in'
      && c.ev.killTerminalMs <= 15000 && !c.ev.edgeAfterKill && isOk(c.ev.retry);
  },
  // D4 登录中重启 Hub → 不残留 Edge，重开后状态正确、能再登录
  async D4(c) {
    let h = c.h = await hubUp(c, { block: !fake });
    if (fake) fake.setMode('password');
    await h.ipc('w3-login:login');
    await h.waitStatus(s => s.state === 'logging-in', 10000, '登录中');
    await sleep(4000);
    c.ev.edgeBefore = (await h.census()).ourEdge;
    const data = h.data;
    await h.down(); c.h = null;
    c.ev.edgeAfterQuit = (await waitNoOurEdge({ data }, 20000)).ourEdge;
    if (fake) fake.setMode('xgate');
    h = c.h = await hubUp(c, { dataDir: data });
    c.ev.restart = await h.status();
    await h.ipc('w3-login:login');
    c.ev.relogin = await h.waitStatus(s => ['ok', 'error'].includes(s.state), 90000, '重开后登录');
    return c.ev.edgeBefore > 0 && c.ev.edgeAfterQuit === 0 && !['logging-in', 'checking'].includes(c.ev.restart.state) && isOk(c.ev.relogin);
  },
  // D5 资料损坏：留下过期的锁文件 + Edge 锁文件、把 Local State 写坏 → 自动恢复，最多要求重新登录一次
  async D5(c) {
    let h = c.h = await hubUp(c);
    await h.ipc('w3-login:login'); await h.waitStatus(isOk, 60000, '登录');
    const data = h.data;
    await h.down(); c.h = null;
    await waitNoOurEdge({ data }, 20000);
    const root = path.join(data, 'w3-login'), prof = path.join(root, 'edge-profile');
    const old = (Date.now() - 3600000) / 1000;
    fs.writeFileSync(path.join(root, 'profile.lock'), j({ owner: 'hub', token: 'dead', pid: 999999, since: Date.now() - 3600000 })); fs.utimesSync(path.join(root, 'profile.lock'), old, old);
    fs.writeFileSync(path.join(prof, 'lockfile'), '');
    fs.writeFileSync(path.join(prof, 'Local State'), '{broken');
    try { fs.rmSync(path.join(prof, 'Default', 'Preferences'), { force: true }); } catch { /* */ }
    c.ev.corrupted = ['profile.lock(stale)', 'edge lockfile', 'Local State(broken)', 'Default/Preferences(removed)'];
    if (fake) fake.setMode('password');
    h = c.h = await hubUp(c, { dataDir: data, block: !fake });
    await h.ipc('w3-login:check', { reason: 'user' });
    c.ev.first = await h.waitStatus(s => ['ok', 'need-login', 'error'].includes(s.state), 120000, '损坏后首查');
    if (fake) fake.setMode('xgate');
    else { await h.down(); h = c.h = await hubUp(c, { dataDir: data }); }
    await h.ipc('w3-login:login');
    c.ev.relogin = await h.waitStatus(s => ['ok', 'error'].includes(s.state), 120000, '重新登录');
    c.ev.staleLockLeft = fs.existsSync(path.join(root, 'profile.lock')) && /dead/.test(fs.readFileSync(path.join(root, 'profile.lock'), 'utf8'));
    return c.ev.first.state !== 'checking' && isOk(c.ev.relogin) && !c.ev.staleLockLeft;
  },
  // D6 网络异常（假门户）：拦截页、门户停服 → 人话原因，不误报「未登录」，不无限重试
  async D6(c) {
    if (!fake) { c.ev.skip = '真门户模式不自动断网，按清单人工做'; return null; }
    const h = c.h = await hubUp(c);
    await h.ipc('w3-login:set-silent', { on: false });
    fake.setMode('intercept');
    await h.fire('w3-login:check', { reason: 'user' });
    c.ev.intercept = await h.waitStatus(s => ['ok', 'need-login', 'error'].includes(s.state), 90000, '拦截页终态');
    fake.setMode('xgate');
    await fake.down();
    try {
      await h.fire('w3-login:check', { reason: 'user' });
      c.ev.down = await h.waitStatus(s => ['ok', 'need-login', 'error'].includes(s.state), 90000, '停服终态');
      c.ev.pill = await h.pillText();
      const n0 = h.logText().split('\n').filter(l => /check start/.test(l)).length;
      await sleep(30000);
      c.ev.autoRetries30s = h.logText().split('\n').filter(l => /check start/.test(l)).length - n0;
    } finally { await fake.up(); }
    return c.ev.intercept.state === 'error' && c.ev.down.state === 'error' && c.ev.down.reason === 'network' && c.ev.autoRetries30s === 0;
  },
  // D7 用户自己的 Edge：跑一轮登录/确认/退出前后，用户 Edge 的进程一个不少、可见窗口不多（只数，不读不碰它的资料）
  async D7(c) {
    const before = await RT.census({});
    const h = c.h = await hubUp(c);
    await h.ipc('w3-login:login'); await h.waitStatus(isOk, 60000, '登录');
    await h.ipc('w3-login:check', { reason: 'user' }); await h.waitStatus(s => s.state !== 'checking', 60000, '确认');
    await h.ipc('w3-login:logout');
    await waitNoOurEdge(h, 20000);
    const after = await RT.census({});
    const gone = before.userEdgePids.filter(p => !after.userEdgePids.includes(p));
    c.ev.userEdge = { before: before.userEdge, after: after.userEdge, gone: gone.length, visibleBefore: before.userEdgeVisibleWindows, visibleAfter: after.userEdgeVisibleWindows };
    if (!before.userEdge) report.notes.push('D7：本机测试时用户 Edge 没开，本项只证明了「不新开用户 Edge」；建议开着几个 Edge 窗口再跑');
    return gone.length === 0 && after.userEdgeVisibleWindows <= before.userEdgeVisibleWindows && (before.userEdge > 0 || after.userEdge === 0);
  },
  // D9 UI：1440×900 主界面与面板无滚动；按钮点下立刻有反馈；弹层可关；中英文切换后面板无中文残留
  async D9(c) {
    const h = c.h = await hubUp(c);
    await h.openPanel();
    c.ev.noScrollPanel = await h.noScroll();
    const t = Date.now();
    await h.click('.w3-panel [data-w3="check"]');
    c.ev.checkFeedbackMs = await h.waitExpr(`/检查中/.test(document.querySelector('.w3-panel .w3-row .w3-st')?.textContent || '') || null`, 2000, '检查反馈').then(() => Date.now() - t).catch(() => -1);
    await h.waitStatus(isOk, 90000, '确认结果');
    await h.shot('面板-已登录');
    c.ev.noScrollAfter = await h.noScroll();
    await h.closePanel(); c.ev.escCloses = await h.eval(`!document.querySelector('.w3-panel')`);
    await h.openPanel();
    if (await h.eval(`!!document.querySelector('.w3-panel [data-w3="close"]')`)) { await h.click('.w3-panel [data-w3="close"]'); c.ev.closeBtn = await h.eval(`!document.querySelector('.w3-panel')`); } else c.ev.closeBtn = null;
    // 中英文：切到英文后面板文字里不应再有中文（切换走渲染端的语言接口，找不到接口就记为人工项）
    c.ev.i18n = await h.ipc('i18n:set-language', 'en').then(() => 'ok', () => 'err');
    if (c.ev.i18n === 'ok') {
      await sleep(1500); await h.openPanel();
      const txt = await h.panelText(); c.ev.cjkLeft = (txt.match(/[一-鿿]+/g) || []).slice(0, 8);
      c.ev.pillEn = await h.pillText();
      await h.shot('面板-英文');
      await h.ipc('i18n:set-language', 'zh').catch(() => null);
    }
    return c.ev.noScrollPanel && c.ev.noScrollAfter && c.ev.checkFeedbackMs >= 0 && c.ev.checkFeedbackMs <= 1000 && c.ev.escCloses && c.ev.closeBtn !== false
      && (c.ev.i18n !== 'ok' || !c.ev.cjkLeft.length) && !h.errors.length;
  },
  // D10 总开关关掉：胶囊不再走登录中心，门户刷新不经登录中心（旧路照旧；假门户模式下旧路读的是测试根下的空 Edge 目录）
  async D10(c) {
    c.features = { w3: true };
    const h = c.h = await hubUp(c, { extraEnv: { CLAUDE_HUB_COMPANY_W3: '1', CLAUDE_HUB_W3_LOGIN_GRACE_MS: '8000' } });
    await h.ipc('w3-login:set-enabled', { on: false });
    c.ev.status = await h.status();
    c.ev.pill = await h.pillText();
    const before = JSON.stringify(h.routeStats());
    await h.ipc('w3-login:login');
    await sleep(3000);
    c.ev.loginIgnored = (await h.status()).state !== 'logging-in' && (await h.census()).ourEdge === 0;
    const r = await h.ipc('company-w3:sync');
    c.ev.portal = { ok: !!r?.lastResult?.ok, kind: r?.lastResult?.kind || '', shared: !!r?.lastResult?.loginCopy?.shared };
    c.ev.routeUnchanged = JSON.stringify(h.routeStats()) === before;
    c.ev.centerEdgeDuringPortal = 0; // 关着时中心不起 Edge：上面 loginIgnored 已核
    await h.ipc('w3-login:set-enabled', { on: true });
    c.ev.reEnabled = (await h.status()).enabled;
    return c.ev.status.enabled === false && c.ev.loginIgnored && c.ev.routeUnchanged && !c.ev.portal.shared && c.ev.reEnabled;
  },
  // D8 长跑：静默确认按小时，盯内存、进程数、可见窗口（每 5 分钟采样一次，每小时做 1 分钟「后台无感」窗口检查）
  async soak(c) {
    const h = c.h = await hubUp(c);
    await startupLogin(h, c.ev);
    const end = Date.now() + HOURS * 3600000;
    const samples = [];
    let popups = 0;
    while (Date.now() < end) {
      const cs = await h.census();
      const s = await h.status();
      samples.push({ m: Math.round((Date.now() - T0) / 60000), mem: cs.hubMemMB, procs: cs.hubProcs, edge: cs.ourEdge, vis: cs.ourEdgeVisibleWindows, state: s.state });
      if (cs.ourEdgeVisibleWindows) popups += 1;
      if (samples.length % 12 === 1) { for (let k = 0; k < 12; k += 1) { const w = await h.census(); if (w.ourEdgeVisibleWindows) popups += 1; await sleep(5000); } }
      save(); c.ev.samples = samples.length;
      await sleep(Math.min(300000, Math.max(0, end - Date.now())));
    }
    const mem = samples.map(x => x.mem);
    c.ev.mem = { first: mem[0], max: Math.max(...mem), last: mem[mem.length - 1] };
    c.ev.procs = { min: Math.min(...samples.map(x => x.procs)), max: Math.max(...samples.map(x => x.procs)) };
    c.ev.silentChecks = h.logText().split('\n').filter(l => /check start \(silent\)/.test(l)).length;
    c.ev.states = [...new Set(samples.map(x => x.state))];
    c.ev.popups = popups;
    c.ev.series = samples.filter((_, i) => i % 6 === 0).map(x => `${x.m}m:${x.mem}MB/${x.procs}p/${x.state}`);
    return popups === 0 && c.ev.mem.last - c.ev.mem.first < Math.max(200, c.ev.mem.first * 0.5) && c.ev.procs.max - c.ev.procs.min <= 4 && c.ev.silentChecks >= Math.floor(HOURS) - 1;
  },
};
for (const [name, delayMs] of [['startup-now', 0], ['startup-before-check', 15000], ['startup-handoff', null]]) {
  CASE_FN[name] = async c => {
    if (!fake) { c.ev.skip = '需要假门户在后台检查期间切换登录状态'; return null; }
    if (delayMs === null) fake.setMode('password');
    const h = c.h = await hubUp(c);
    if (delayMs === null) {
      await h.waitStatus(s => s.bgChecking, 35000, '启动静默检查');
      await h.waitStatus(s => s.bgChecking && /check start \(silent\).*\n.*edge open headless/.test(h.logText()),
        15000, '静默检查已开始打开 Edge');
      fake.setMode('xgate');
    } else if (delayMs) await sleep(delayMs);
    c.ev.before = await h.status();
    c.ev.final = await startupLogin(h, c.ev);
    c.ev.edgeAfter = (await waitNoOurEdge(h, 20000)).ourEdge;
    return c.ev.before.bgChecking === (delayMs === null) && !c.ev.edgeAfter;
  };
}
// B5 一键反馈只走到提交前（预览 + 能否直提）；帖子刷新在真门户模式做；云文档没有手动入口，随心跳走，记为人工
CASE_FN.B5 = async c => {
  c.features = { forum: PORTAL === 'real' };
  const h = c.h = await hubUp(c, { extraEnv: PORTAL === 'real' ? { CLAUDE_HUB_COMPANY_FORUM: '1' } : {} });
  if (fake) { await h.ipc('w3-login:login'); await h.waitStatus(isOk, 60000, '登录'); }
  else { await h.ipc('w3-login:check', { reason: 'user' }); await h.waitStatus(s => s.state !== 'checking', 90000, '确认'); }
  const st = await h.ipc('hub-feedback:issue-state', { force: true });
  c.ev.issueState = st && { enabled: st.enabled, reachable: st.reachable, hasEdge: st.hasEdge, canDirectSubmit: st.canDirectSubmit };
  const pv = await h.ipc('hub-feedback:issue-preview', { title: 'w3 压测预览（不提交）', description: '真机压测只看预览', category: 'bug', includeErrors: false, kind: 'bug', view: 'w3' });
  c.ev.previewOk = !!(pv && (pv.ok !== false) && JSON.stringify(pv).length > 50);
  if (PORTAL === 'real') {
    const f = await h.ipc('company-forum:sync');
    c.ev.forum = { ok: f?.ok !== false && !f?.lastResult?.needsLogin, via: f?.lastResult?.via || '', needsLogin: !!f?.lastResult?.needsLogin };
  }
  return c.ev.previewOk && (!c.ev.forum || c.ev.forum.ok);
};
// B4 内源（真门户模式）：登录后检查更新、看待补记数
CASE_FN.B4 = async c => {
  if (fake) { c.ev.skip = MANUAL.B4; return null; }
  const h = c.h = await hubUp(c);
  await h.ipc('w3-login:check', { reason: 'user' }); c.ev.w3 = await h.waitStatus(s => s.state !== 'checking', 90000, '确认');
  const t = Date.now();
  const r = await h.ipc('app-update:check');
  c.ev.checkMs = Date.now() - t; c.ev.check = { ok: r?.ok !== false, err: String(r?.error || '').slice(0, 80) };
  const d = await h.ipc('app-update:openx-record-diagnostics');
  c.ev.pending = d?.pendingCount ?? null; c.ev.route = h.routeStats();
  return isOk(c.ev.w3) && c.ev.check.ok;
};
// B1 会议室预演（真门户模式且装了会议室组件）：只做「测试填表（不提交）」，绝不预订
CASE_FN.B1 = async c => {
  if (fake) { c.ev.skip = MANUAL.B1; return null; }
  c.features = { rooms: true };
  const h = c.h = await hubUp(c);
  const s = await h.ipc('company-assistant:room-status');
  if (!s || s.installed === false || s.ok === false) { c.ev.skip = '会议室组件未装：' + MANUAL.B1; return null; }
  const r = await h.ipc('company-assistant:room-command', { op: 'test', rules: {} });
  c.ev.test = { ok: r?.ok !== false, status: String(r?.status || r?.result?.status || '').slice(0, 20), err: String(r?.error || '').slice(0, 80) };
  return c.ev.test.ok;
};
const MANUAL = {
  A3: '无免密点「登录 w3」→ 可见 Edge 小窗出现官方登录页 → 用户手动登录 → 小窗自动关、胶囊变绿',
  B1: '会议室未登录点预订 → 就地提示并闪胶囊 → 「登录 w3 并重试」→ 自动重试（需装好会议室组件 2.2.1，驱动不触发预订）',
  B2: '已登录时会议室不再弹组件自己的登录窗（需会议室组件真机）',
  B4: '内源：检查更新、组件下载、下载记账在 w3 登录后正常；面板待补记数归零（需真内源）',
  B5: '云文档没有手动入口（随心跳上报），帖子需真站点；一键反馈驱动只验预览与能否直提',
  C2: '跨 4–5 小时：有免密后台静默续上；无免密到期变灰，只在功能需要时提示（用 --case soak --hours 5 观察，判定需人工看）',
  D6r: '真网络：断开公司网络 / 撞 HIS 拦截页 → 人话原因、不误报未登录、不无限重试（假门户模式已自动验，真机需人工拔网）',
};


async function runCase(name) {
  const c = { name, dir: fs.mkdtempSync(path.join(ROOT, name + '-')), ev: {}, h: null };
  const t = Date.now();
  let pass = false;
  try {
    if (!CASE_FN[name]) throw new Error('未知用例 ' + name);
    pass = await CASE_FN[name](c);
  } catch (e) { c.ev.error = String(e.message).slice(0, 200); if (e.last) c.ev.lastStatus = e.last; pass = false; }
  finally {
    if (c.h) { c.ev.rendererErrors = c.h.errors.slice(0, 3); c.ev.logClean = logClean(c.h); await c.h.down(); }
    const left = await waitNoOurEdge({ data: path.join(c.dir, 'x') }, 20000).catch(() => null);
    c.ev.leftoverEdge = left?.ourEdge || 0;
    if (left?.ourEdge) for (const p of left.ourEdgeRootPids) await RT.killPid(p);
    if (fake) fake.setMode('xgate');
    if (!flag('--keep')) { try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch { /* 占用的下次清 */ } }
  }
  const skipped = pass === null;
  if (c.ev.leftoverEdge && pass) pass = false;
  const row = { case: name, pass: skipped ? 'skip' : !!pass, ms: Date.now() - t, evidence: c.ev };
  report.cases.push(row);
  report.checks.push({ name, ok: skipped ? true : !!pass, ...(pass && !skipped ? {} : { detail: skipped ? 'manual: ' + (c.ev.skip || '') : c.ev }) });
  console.log(j(row));
  save();
  return row;
}

function writeMd() {
  const lines = [`# w3 登录中心真机压测（${PORTAL === 'fake' ? '本机假门户' : '真门户'}） ${report.startedAt}`, '', `Hub ${report.hubVersion || '?'}，用时 ${Math.round((Date.now() - T0) / 60000)} 分钟`, '',
    '| 用例 | 结果 | 耗时 s | 关键证据 |', '|---|---|---|---|'];
  for (const r of report.cases) {
    const ev = { ...r.evidence }; delete ev.perRound; delete ev.series;
    lines.push(`| ${r.case} | ${r.pass === 'skip' ? '人工' : r.pass ? '通过' : '**失败**'} | ${Math.round(r.ms / 1000)} | ${j(ev).replace(/\|/g, '/').slice(0, 260)} |`);
  }
  lines.push('', '## 只能人工的项', ...Object.entries(MANUAL).map(([k, v]) => `- ${k}：${v}`));
  if (report.notes.length) lines.push('', '## 备注', ...report.notes.map(n => '- ' + n));
  const d = new Date(), day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const f = path.join(OUT, `${day}-w3login-realtest-${PORTAL}.md`);
  fs.writeFileSync(f, lines.join('\n'), 'utf8');
  return f;
}

(async () => {
  try {
    if (PORTAL === 'fake') {
      fake = await RT.startFakeW3({ log: m => report.notes.push(m) });
      if (!fake.state.xgateBound) report.notes.push('18080 被占用：假 xGate 没起来，A1/A4/C1/D1 等「有免密」用例会失败（本机有真 xGate 时请用 --portal real）');
    }
    for (const name of CASES) await runCase(name);
  } catch (e) { report.error = String(e.message).slice(0, 300); }
  finally { if (fake) await fake.close(); }
  const real = report.cases.filter(r => r.pass !== 'skip');
  report.passed = !report.error && real.length > 0 && real.every(r => r.pass === true);
  report.summary = { pass: real.filter(r => r.pass === true).length, fail: real.filter(r => r.pass !== true).length, manual: report.cases.length - real.length, minutes: Math.round((Date.now() - T0) / 6000) / 10 };
  report.md = writeMd();
  save();
  console.log(j({ tool: 'e2e-w3-login-real', passed: report.passed, summary: report.summary, failed: real.filter(r => r.pass !== true).map(r => r.case), report: path.join(ROOT, 'out', 'report.json'), md: report.md }));
  // 本机直跑（不是经 e2e-isolated-hub 派发）且结果已写到 --out 时，删掉自己的临时根目录
  if (!arg('--root-file') && OUT !== path.join(ROOT, 'out') && !flag('--keep')) { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 占用的下次清 */ } }
  process.exit(report.passed ? 0 : 1);
})();
