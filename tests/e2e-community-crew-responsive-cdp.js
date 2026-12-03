'use strict';
// 社区 › 我的团队 点开不卡死（2026-12-04）：隔离 Hub（隐藏窗口、独立数据目录）按真实规模铺数据，
// 量「点我的团队 → 出骨架 → 可交互」的时间，以及点开后 10 秒内界面线程（50ms 定时心跳最大延迟、长任务）和
// 主进程（IPC 往返最大耗时）有没有被锁住；同时检查遮罩有没有盖住「广场 / 排行榜」子页签。
// 铺的数据里有 4 个会话的工作目录在不可达的网络共享上（//10.255.255.x/...），改前点开会整窗冻住约 84 秒。
// 用法：node tests/e2e-community-crew-responsive-cdp.js --out <新目录> [--scale big|fresh] [--label before|after] [--stall [--error]]
//   --stall：模拟主进程迟迟不回团队数据（期间持续推送、切走切回），检查加载态秒数、15 秒超时终态、「重试」可恢复；
//   加 --error：改为主进程直接报错，检查立刻落到带原因和「重试」的终态。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const mock = require('./fixtures/community-board-mock');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const T0 = Date.now(); const step = m => console.error(`[${((Date.now() - T0) / 1000).toFixed(1)}s] ${m}`);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };

const boardMock = board => `(()=>{
  const { ipcRenderer } = require('electron');
  if (!ipcRenderer.__cmyOrig) ipcRenderer.__cmyOrig = ipcRenderer.invoke.bind(ipcRenderer);
  window.__cmyBoard = ${JSON.stringify(board)};
  ipcRenderer.invoke = (ch, ...a) => {
    if (!String(ch).startsWith('community:')) return ipcRenderer.__cmyOrig(ch, ...a);
    if (ch === 'community:get-board') return Promise.resolve(JSON.parse(JSON.stringify(window.__cmyBoard)));
    if (ch === 'community:get-settings') return Promise.resolve({ ok: true, enabled: true });
    return Promise.resolve({ ok: true });
  };
  return true;
})()`;

const rid = n => crypto.randomBytes(n).toString('hex');
// 真实规模：3 个团队 × 12 名成员（IP 全部不可达）、每队 1500 条来信（含待回提问）、80 张委托卡、
// 授权 3 个资料目录（其中一个是含上万文件的大目录）。
function seedBig(dataDir, bigDir) {
  const root = path.join(dataDir, 'community', 'crew');
  fs.mkdirSync(root, { recursive: true });
  const meId = rid(4);
  const crews = [];
  const t0 = Date.now() - 6 * 86400000;
  for (let k = 0; k < 3; k++) {
    const id = rid(4);
    const members = Array.from({ length: 12 }, (_, i) => ({ id: rid(4), nick: `同事${k}-${i}`, pet: '01-cat', ip: `10.255.${k}.${i + 10}`, port: 47000 + i, status: 'on', ver: '5.6.190', caps: ['thread1', 'task1'], cardSeenAt: Date.now() - 3600000 }));
    crews.push({ id, name: `测试团队${k}`, key: crypto.randomBytes(32).toString('base64'), members, invites: [], at: t0 });
    const items = [];
    for (let j = 0; j < 1500; j++) {
      const from = j % 3 === 0 ? meId : members[j % members.length].id;
      const type = ['say', 'ask', 'answer', 'share'][j % 4];
      const it = { id: rid(5), type, from, to: type === 'say' ? '*' : (from === meId ? members[j % 12].id : meId), at: t0 + j * 300000, text: `第 ${j} 条：这个参数现网用多少？SRS 周期配 20ms 还是 40ms，对齐 AirView 的口径是什么。`.repeat(3) };
      if (type === 'ask') { it.status = j % 7 === 0 ? 'wait' : 'sent'; it.thread = rid(4); }
      if (type === 'answer') { it.ref = items.length ? items[items.length - 1].id : ''; it.status = 'auto'; }
      if (type === 'share') { it.share = { id: rid(4), name: '脚本' + j, size: 1024 * j, count: 3, use: 'python run.py', exp: Date.now() + 86400000, files: [] }; }
      items.push(it);
    }
    fs.writeFileSync(path.join(root, `log-${id}.json`), JSON.stringify({ items, seen: {}, guards: [] }));
    const tasks = Array.from({ length: 80 }, (_, j) => ({ id: rid(5), from: j % 2 ? meId : members[j % 12].id, to: j % 2 ? members[j % 12].id : meId, title: '跑一组仿真 ' + j, text: '帮我跑一组 SRS 对齐仿真', status: ['pending', 'done', 'running', 'review', 'failed'][j % 5], at: t0 + j * 600000, mode: 'readonly' }));
    fs.writeFileSync(path.join(root, `tasks-${id}.json`), JSON.stringify({ items: tasks, doneIds: {} }));
  }
  const dirs = [bigDir, path.join(REPO, 'docs'), path.join(REPO, 'core')];
  // Hub 会话列表：大多数在本机，另有几条工作目录在已断开的网络共享上（公司常见：远端开发机的共享目录、断开的映射盘）。
  // 不可达的 UNC 路径在 Windows 上同步 existsSync 一次要卡约 21 秒。
  const sessions = [];
  for (let i = 0; i < 40; i++) {
    const cwd = i % 10 === 3 ? `//10.255.255.${i}/dev/proj${i}` : path.join(os.tmpdir(), 'hub-crew-resp-gone', 'wt' + i);
    sessions.push({ hubId: 'crewresp' + i, kind: 'claude', title: '会话' + i, cwd, createdAt: Date.now() - i * 60000, lastActiveAt: Date.now() - i * 60000, updatedAt: Date.now() - i * 60000 });
  }
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, sessions, meetings: [] }));
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ me: { id: meId, status: 'on', doing: '', sig: '', ipOverride: '' }, crews, answerDirs: dirs, answerIncludeCode: true, answerIncludeHistory: true, rulesVersion: 9 }));
}
function makeBigDir(dir) {
  if (fs.existsSync(path.join(dir, '.done'))) return;
  fs.mkdirSync(dir, { recursive: true });
  for (let a = 0; a < 40; a++) {
    const d = path.join(dir, 'proj' + a, 'src', 'mod');
    fs.mkdirSync(d, { recursive: true });
    for (let b = 0; b < 250; b++) fs.writeFileSync(path.join(d, `f${b}.md`), ('# 说明 ' + b + '\n' + 'SRS 周期与 PMI 口径。'.repeat(400)));
  }
  fs.writeFileSync(path.join(dir, '.done'), '1');
}

async function run() {
  const out = path.resolve(arg('--out', path.join(REPO, 'artifacts', 'crew-responsive-' + Date.now())));
  const scale = arg('--scale', 'big'), label = arg('--label', 'run');
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-crew-resp-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const bigDir = path.join(os.tmpdir(), 'hub-crew-resp-bigdir');
  if (scale === 'big') { makeBigDir(bigDir); seedBig(dataDir, bigDir); }
  const ev = { label, scale, rendererErrors: [], metrics: {}, failures: [] };
  let hub;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir, port: await freePort(), windowMode: 'hidden', label: 'crew-resp-' + label, extraEnv: {
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'), AI_HUB_CREW_NO_MODEL: '1',
    } });
    step('hub launched');
    const c = await connectFirstPage(hub);
    step('cdp connected');
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* 非 JSON */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const end = Date.now() + 60000; Date.now() < end;) { try { if (await c.eval(`!!document.getElementById('btn-community')`)) break; } catch { /* 页面还没好 */ } await sleep(300); }
    step('page ready');
    await c.eval(boardMock(mock.board()));
    await sleep(4000); // 等启动期的轮询、名片发布先跑一轮
    if (process.argv.includes('--stall')) {
      // 终态检查：让「读团队数据」一直不返回，页面应先显示加载态和已用秒数，15 秒后给出原因和「重试」，点重试能恢复。
      await c.eval(`(()=>{ const { ipcRenderer } = require('electron'); const orig = ipcRenderer.invoke.bind(ipcRenderer); window.__crewStall = true;
        const mode = ${JSON.stringify(process.argv.includes('--error') ? 'error' : 'hang')};
        ipcRenderer.invoke = (ch, ...a) => ch === 'community-crew:snapshot' && window.__crewStall ? (mode === 'error' ? Promise.resolve({ ok: false, error: '模拟主进程报错' }) : new Promise(() => {})) : orig(ch, ...a); return true; })()`);
      await c.eval(`localStorage.setItem('community.sub','crew')`);
      await c.eval(`document.getElementById('btn-community').click(), true`, { awaitPromise: false });
      await sleep(300);
      await c.eval(`document.querySelector('#community-page [data-cmy-sub="crew"]').click(), true`);
      await sleep(3000);
      if (process.argv.includes('--error')) {
        // 主进程报错：不能停在「已用 0 秒」，要立刻落到带原因和「重试」的终态。
        ev.metrics.errorText = await c.eval(`(()=>{ const b = document.querySelector('#community-page [data-slot="setup"] .box'); return b && b.offsetParent ? b.innerText : ''; })()`);
        ev.metrics.errorRetry = await c.eval(`!!document.querySelector('#community-page [data-cc="retryload"]')?.offsetParent`);
        await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(out, `m1-crew-${label}-error.png`), Buffer.from(r.data, 'base64')));
        if (!/模拟主进程报错/.test(ev.metrics.errorText) || !ev.metrics.errorRetry) ev.failures.push('主进程报错时没有落到带原因和「重试」的终态');
        return;
      }
      // 期间不断有推送（community-crew:update）、用户还切走又切回：超时仍按第一次点开的时间算，15 秒左右必须落终态。
      const pushTimer = setInterval(() => { c.eval(`require('electron').ipcRenderer.emit('community-crew:update', {}), true`).catch(() => {}); }, 2000);
      await c.eval(`document.querySelector('#community-page [data-cmy-sub="square"]').click(), true`);
      await sleep(1500);
      await c.eval(`document.querySelector('#community-page [data-cmy-sub="crew"]').click(), true`);
      await sleep(500);
      // 只认看得见的：加载框必须真的显示在屏幕上（offsetParent 非空）。
      ev.metrics.stallLoadingText = await c.eval(`(()=>{ const b = document.querySelector('#community-page [data-slot="setup"] .box'); return b && b.offsetParent ? b.innerText : ''; })()`);
      await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(out, `m1-crew-${label}-stall-loading.png`), Buffer.from(r.data, 'base64')));
      await sleep(11500);
      clearInterval(pushTimer);
      ev.metrics.stallErrorText = await c.eval(`(()=>{ const b = document.querySelector('#community-page [data-slot="setup"] .box'); return b && b.offsetParent ? b.innerText : ''; })()`);
      ev.metrics.stallRetryBtn = await c.eval(`!!document.querySelector('#community-page [data-cc="retryload"]')?.offsetParent`);
      ev.metrics.stallTabsClickable = await c.eval(`(()=>{ const b = document.querySelector('#community-page [data-cmy-sub="board"]'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && (hit === b || b.contains(hit)); })()`);
      await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(out, `m1-crew-${label}-stall-retry.png`), Buffer.from(r.data, 'base64')));
      await c.eval(`window.__crewStall = false, document.querySelector('#community-page [data-cc="retryload"]')?.click(), true`);
      await sleep(1500);
      ev.metrics.stallRecovered = await c.eval(`!document.querySelector('#community-page [data-cc="retryload"]') && !/正在读取/.test(document.querySelector('#community-page [data-slot="setup"]')?.innerText || '')`);
      if (!/已用 \d+ 秒/.test(ev.metrics.stallLoadingText)) ev.failures.push('加载态没有显示已用秒数');
      if (!ev.metrics.stallRetryBtn) ev.failures.push('超时后没有「重试」');
      if (!ev.metrics.stallTabsClickable) ev.failures.push('加载/出错时子页签被盖住');
      if (!ev.metrics.stallRecovered) ev.failures.push('点「重试」后没有恢复');
      return;
    }
    // 先装探针，再按同事的操作点：社区 → 我的团队（有团队时进社区会直接落到「我的团队」）。
    await c.eval(`localStorage.setItem('community.sub','crew')`);
    await c.eval(`(()=>{
      const P = window.__crewProbe = { gaps: [], long: [], rtt: [], pingAt: 0, t0: 0, skeletonAt: 0, stop: false };
      try { new PerformanceObserver(l => { for (const e of l.getEntries()) P.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ entryTypes: ['longtask'] }); } catch {}
      let last = performance.now();
      const beat = () => { const n = performance.now(); P.gaps.push([Math.round(n), Math.max(0, Math.round(n - last - 50))]); last = n; if (!P.stop) setTimeout(beat, 50); };
      setTimeout(beat, 50);
      const { ipcRenderer } = require('electron');
      const ping = async () => { while (!P.stop) { const s = performance.now(); P.pingAt = s; try { await ipcRenderer.invoke('hub-pet:get-settings'); } catch {} P.rtt.push([Math.round(s), Math.round(performance.now() - s)]); P.pingAt = 0; await new Promise(r => setTimeout(r, 50)); } };
      void ping();
      return true;
    })()`);
    await sleep(800);
    await c.eval(`(()=>{
      const P = window.__crewProbe; P.t0 = performance.now();
      const crewSub = () => document.querySelector('#community-page .cmy-sub[data-sub="crew"]');
      const check = () => {
        const el = crewSub();
        if (el && !el.classList.contains('on')) document.querySelector('#community-page [data-cmy-sub="crew"]')?.click();
        const painted = el && el.classList.contains('on') && (el.querySelector('[data-slot="crews"]')?.children.length || !el.querySelector('[data-slot="setup"]')?.hidden);
        if (painted && !P.skeletonAt) P.skeletonAt = performance.now();
        if (!P.skeletonAt) setTimeout(check, 10);
      };
      document.getElementById('btn-community').click();
      check();
      return true;
    })()`, { awaitPromise: false });
    step('clicked community → crew');
    // 观察窗：至少 12 秒，且最后 3 次 CDP 求值都在 1 秒内回来才收尾（最多 150 秒）。CDP 求值卡住 = 渲染线程被锁。
    const cdpLat = [];
    const tStart = Date.now();
    while (Date.now() - tStart < 150000) {
      const s = Date.now(); try { await c.eval('1', { timeoutMs: 5000 }); } catch { /* 超时 */ } cdpLat.push(Date.now() - s);
      if (Date.now() - tStart > 12000 && cdpLat.slice(-3).every(v => v < 1000)) break;
      await sleep(300);
    }
    ev.metrics.cdpFrozenMs = cdpLat.filter(v => v >= 1000).reduce((a, b) => a + b, 0);
    step('window done');
    await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(out, `m1-crew-${label}-${scale}.png`), Buffer.from(r.data, 'base64')));
    const P = await c.eval(`(()=>{ const P = window.__crewProbe; P.stop = true; if (P.pingAt) P.rtt.push([Math.round(P.pingAt), Math.round(performance.now() - P.pingAt)]); return JSON.parse(JSON.stringify(P)); })()`, { timeoutMs: 30000 });
    const after = a => a.filter(([t]) => t >= P.t0);
    const maxOf = a => a.reduce((m, [, v]) => Math.max(m, v), 0);
    // 「可交互」：点开后第一次出现 心跳延迟 <300ms 且 IPC 往返 <200ms 的时刻之后，再没有 >300ms 的卡顿。
    const gaps = after(P.gaps), rtt = after(P.rtt);
    const lastBadGap = gaps.filter(([, v]) => v > 300).map(([t]) => t).pop() || P.t0;
    const lastBadRtt = rtt.filter(([, v]) => v > 300).map(([t, v]) => t + v).pop() || P.t0;
    // 遮罩是否盖住了子页签：「排行榜」按钮中心点上最上层的元素应该就是它自己。
    const tabFree = await c.eval(`(()=>{ const b = document.querySelector('#community-page [data-cmy-sub="board"]'); const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && (hit === b || b.contains(hit)); })()`);
    // 回归（2026-12-04）：点开我的团队后，团队区里的控件和页外的导航都要真的点得到，
    // 不能被隐藏的引导层（.cc-setup）或别的全屏层挡住——这是「整个界面点不动」的另一条成因。
    const clickable = await c.eval(`(()=>{
      const sels = ['#community-page [data-crew]', '#community-page [data-tab="mail"]', '#community-page [data-tab="set"]', '#community-page [data-slot="cmd"]',
        '#community-page [data-cc="run"]', '#community-page [data-cmy-sub="square"]', '#community-page .cmy-subbar [data-cmy="refresh"]', '#btn-community'];
      const out = {};
      for (const sel of sels) {
        const b = document.querySelector(sel);
        if (!b || !b.offsetParent) { out[sel] = 'absent'; continue; }
        const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        out[sel] = hit && (hit === b || b.contains(hit)) ? 'ok' : 'blocked by ' + (hit ? (hit.className || hit.tagName) : 'null');
      }
      return out;
    })()`);
    ev.metrics.clickable = clickable;
    for (const [sel, v] of Object.entries(clickable)) if (v !== 'ok' && !(scale === 'fresh' && v === 'absent')) ev.failures.push(`点开我的团队后「${sel}」点不到：${v}`);
    const crewDom = await c.eval(`document.querySelectorAll('#community-page .cmy-sub[data-sub="crew"] *').length`);
    ev.metrics = {
      ...ev.metrics,
      clickToSkeletonMs: P.skeletonAt ? Math.round(P.skeletonAt - P.t0) : null,
      clickToInteractiveMs: Math.round(Math.max(lastBadGap, lastBadRtt) - P.t0),
      maxRafGapMs: maxOf(gaps), maxIpcRttMs: maxOf(rtt), maxCdpEvalMs: Math.max(...cdpLat),
      longTasksMs: after(P.long).reduce((s, [, d]) => s + d, 0), longTaskMax: maxOf(after(P.long)),
      subtabsClickable: tabFree, crewDomNodes: crewDom,
      slowIpc: rtt.filter(([, v]) => v > 200).map(([t, v]) => [Math.round(t - P.t0), v]).slice(0, 20),
      slowBeat: gaps.filter(([, v]) => v > 100).map(([t, v]) => [Math.round(t - P.t0), v]).slice(0, 20),
    };
    if (ev.metrics.maxRafGapMs > 1000) ev.failures.push('界面线程卡顿超过 1 秒：' + ev.metrics.maxRafGapMs + 'ms');
    if (ev.metrics.maxIpcRttMs > 1000) ev.failures.push('主进程卡顿超过 1 秒：' + ev.metrics.maxIpcRttMs + 'ms');
    if (ev.metrics.cdpFrozenMs > 1000) ev.failures.push('渲染线程被锁（CDP 求值卡住）合计 ' + ev.metrics.cdpFrozenMs + 'ms');
    if (!tabFree) ev.failures.push('「排行榜」子页签被遮罩盖住，点不了');
  } catch (e) {
    ev.failures.push('脚本异常：' + (e && e.stack || e));
  } finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, `m1-crew-${label}-${scale}${process.argv.includes('--stall') ? '-stall' : ''}${process.argv.includes('--error') ? '-error' : ''}.json`), JSON.stringify(ev, null, 1));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清 */ }
    console.log(JSON.stringify(ev, null, 1));
    process.exitCode = ev.failures.length ? 1 : 0;
  }
}
if (require.main === module) run();
module.exports = { seedBig, makeBigDir };
