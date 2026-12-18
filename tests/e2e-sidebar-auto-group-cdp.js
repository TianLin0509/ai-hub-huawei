'use strict';
// 侧栏「目录」视图按工作目录自动归组（2026-12-18 方案 A）端到端：真实隔离 Hub（无头）+ CDP 鼠标；会话用 __hubE2E 假会话（只在界面层，不连模型）。
// 场景：无会话、单会话、全休眠、一份 19 个会话的列表（开 / 关自动归拢对比行数）、右键菜单与「只看这组」、「⋯」菜单两项设置。
// 截图 1440×900 写到 SIDEBAR_UI_OUT（默认 artifacts/sidebar-auto-group-<时间>）。
// 可选：SIDEBAR_REAL_SESSIONS=<json> 用一份真实会话列表（[{id,title,cwd,status,lastMessageTime}]），SIDEBAR_REAL_ROOT=<工作根>；只在本机看，不进仓库。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), j = JSON.stringify;
const out = process.env.SIDEBAR_UI_OUT || path.resolve(__dirname, '../artifacts', `sidebar-auto-group-${Date.now()}`);
const port = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

function fixtureTree(root) {
  const ws = path.join(root, 'workspaces');
  const repo = path.join(ws, '20261103-hub-split', 'repo');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt1'), { recursive: true });
  const wt = path.join(ws, '20261218-hub-sidebar'); fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ' + path.join(repo, '.git', 'worktrees', 'wt1') + '\n');
  const dirs = { ws, repo, wt, task: path.join(ws, '20261115-项目协作站'), weekly: path.join(ws, '20261201-周报'),
    sched: path.join(root, 'proj', 'sim-proj', 'sched'), mcs: path.join(root, 'proj', 'sim-proj', 'mcs'), invest: path.join(root, 'docs', '投研'), quiz: path.join(root, 'docs', '面试题') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(root, 'proj', 'sim-proj', '.git'), { recursive: true });
  return dirs;
}
// 一份 19 个会话的列表：形状照定稿 mock（3 个在工作根、手建目录外的 4 组、2 组全休眠）
function nineteen(d, now) {
  const at = min => now - min * 60000;
  const rows = [
    ['你好', d.ws, 'idle', 20], ['随便问问', d.ws, 'dormant', 60 * 24 * 12], ['日报', d.ws, 'dormant', 60 * 24 * 6],
    ['发版负责人', d.repo, 'idle', 0.2], ['修群聊卡顿', d.wt, 'idle', 12], ['启动加速', d.repo, 'dormant', 60 * 20], ['PPT预览崩溃', d.repo, 'dormant', 60 * 30], ['内源回帖', d.repo, 'dormant', 60 * 40],
    ['L4 秩切换外环', d.sched, 'idle', 5], ['MCS 选阶对齐', d.mcs, 'idle', 60], ['调度对比报告', d.sched, 'dormant', 60 * 22], ['PDP 核对', d.mcs, 'dormant', 60 * 23],
    ['首页改版', d.task, 'idle', 35], ['部署', d.task, 'dormant', 60 * 24 * 2],
    ['周报初稿', d.weekly, 'idle', 120], ['汇报PPT', d.weekly, 'dormant', 60 * 24 * 3],
    ['Excel 公式', d.invest, 'dormant', 60 * 24 * 8], ['估值表', d.invest, 'dormant', 60 * 24 * 9], ['面试题整理', d.quiz, 'dormant', 60 * 24 * 7],
  ];
  return rows.map(([title, cwd, status, min], i) => ({ id: 'e2e-' + i, kind: 'codeagent', title, cwd, status, lastMessageTime: at(min), createdAt: at(min) - 3600000 }));
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-auto-group-')), data = path.join(root, 'data'), home = path.join(root, 'home');
  for (const dir of [data, home, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  const d = fixtureTree(root);
  const realList = process.env.SIDEBAR_REAL_SESSIONS ? JSON.parse(fs.readFileSync(process.env.SIDEBAR_REAL_SESSIONS, 'utf8')) : null;
  const wsRoot = realList ? process.env.SIDEBAR_REAL_ROOT || d.ws : d.ws;
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: wsRoot, AI_HUB_LEGACY_WORKSPACE_ROOTS: '',
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0' };
  const report = { provenance: '真实隔离 Hub（无头）+ CDP；会话为 __hubE2E 假会话（界面层）' + (realList ? '，列表取自本机真实会话的标题/目录/时间' : ''), checks: [], shots: [], metrics: {} };
  let hub, c;
  const until = async (expr, label, timeout = 30000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return; await sleep(100); } throw new Error('timeout: ' + label); };
  const shot = async name => { const im = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261218-sidebar-autogroup-${name}.png`); fs.writeFileSync(f, Buffer.from(im.data, 'base64')); report.shots.push(f); };
  const center = sel => c.eval(`(()=>{const e=document.querySelector(${j(sel)});if(!e)throw new Error('missing '+${j(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const click = async (sel, button = 'left') => { const p = await center(sel); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button, clickCount: 1, ...p }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount: 1, ...p }); };
  const check = (name, ok) => { assert.ok(ok, name); report.checks.push(name); };
  // 侧栏里看得见的行：会话行、组头、「休眠 N」、底部一行、子文件夹小标题
  const metrics = () => c.eval(`(()=>{const list=document.getElementById('session-list');const vis=e=>e.offsetParent!==null&&e.getClientRects().length>0;
    const q=s=>[...list.querySelectorAll(s)].filter(vis);
    return{sessions:q('.session-item[data-session-id]').length,headers:q('.sidebar-folder-header').length,folds:q('.sidebar-dormant-fold').length,dormLine:q('.sidebar-dormant-groups').length,subs:q('.sidebar-auto-sub').length,
      groups:q('.sidebar-auto-group').map(g=>g.querySelector('.sidebar-folder-name')?.textContent),scroll:list.scrollHeight-list.clientHeight}})()`);
  const openMore = async () => { await click('[data-s2-tool="more"]'); await until('!!document.getElementById("sidebar-s2-menu")', 'more menu'); };
  // 排列方式：页签行上有「目录｜时间」就点它，没有就走「⋯」菜单
  const setMode = async mode => {
    const seg = `.sidebar-seg [data-sidebar-control="group-mode:${mode}"]`;
    if (await c.eval(`!!document.querySelector(${j(seg)})`)) return click(seg);
    await openMore(); await menuClick('group-mode:' + mode);
  };
  const menuClick = async control => { await click(`#sidebar-s2-menu [data-sidebar-control="${control}"]`); await until('!document.getElementById("sidebar-s2-menu")', 'menu closed'); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await port(), windowMode: 'hidden', label: 'sidebar-auto-group', extraEnv: env });
    c = await connectFirstPage(hub, null, { useDefaultDormantMode: true });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.__hubE2E && !!document.getElementById("session-list")', 'hub ready', 60000);
    check('隔离实例没有预设休眠偏好', await c.eval("localStorage.getItem('hubSidebarDormantMode') === null"));
    await c.eval('window.__hubE2E.clearSessions()'); await sleep(400);
    // 1) 无会话：不出自动组、不出「休眠」行
    let m = await metrics();
    check('无会话：没有自动组、没有休眠行', m.groups.length === 0 && m.folds === 0 && m.dormLine === 0);
    await shot('01-empty');
    // 2) 单会话：在任务文件夹里开的会话自动成一组，组名去掉日期前缀（2、3 用临时工作根，真实列表模式跳过）
    if (!realList) {
    await c.eval(`window.__hubE2E.addFakeSessions(${j([{ id: 'one', kind: 'codeagent', title: '首页改版', cwd: d.task, status: 'idle' }])})`); await sleep(400);
    m = await metrics();
    check('单会话：成一组「项目协作站」', m.groups.length === 1 && m.groups[0] === '项目协作站' && m.sessions === 1);
    await shot('02-single');
    // 3) 全休眠：各组合并到底部一行
    await c.eval('window.__hubE2E.clearSessions()');
    await c.eval(`window.__hubE2E.addFakeSessions(${j([['z1', d.invest], ['z2', d.quiz], ['z3', d.weekly]].map(([id, cwd]) => ({ id, kind: 'codeagent', title: '休眠 ' + id, cwd, status: 'dormant', lastMessageTime: Date.now() - 86400000 })))})`); await sleep(400);
    m = await metrics();
    check('全休眠：没有展开的组，底部一行「已休眠的 3 组」', m.groups.length === 0 && m.dormLine === 1
      && /已休眠的 3 组/.test(await c.eval('document.querySelector(".sidebar-dormant-groups")?.textContent||""')));
    await shot('03-all-dormant');
    await click('.sidebar-dormant-groups'); await sleep(300);
    check('点底部一行：列出休眠的组', (await metrics()).sessions === 3);
    await click('.sidebar-dormant-groups'); await sleep(300); // 收回去，后面的场景从默认状态开始
    }
    // 4) 19 个会话：开 / 关自动归拢对比
    await c.eval('window.__hubE2E.clearSessions()');
    const list = realList || nineteen(d, Date.now());
    await c.eval(`window.__hubE2E.addFakeSessions(${j(list)})`); await sleep(600);
    const on = await metrics(); report.metrics.autoOn = on;
    check(`19 个会话（开）：组 ${on.groups.join('、')}`, on.groups.length >= 1);
    await shot('04-auto-on');
    await openMore();
    check('「⋯」菜单有「按工作目录自动归拢」和休眠三选一', await c.eval(`['auto-group','dormant-mode:collapse','dormant-mode:show','dormant-mode:hide'].every(k=>!!document.querySelector('#sidebar-s2-menu [data-sidebar-control="'+k+'"]'))`));
    await shot('05-more-menu');
    const t0 = Date.now(); await menuClick('auto-group'); await until('!document.querySelector(".sidebar-auto-group")', 'auto off'); report.metrics.toggleMs = Date.now() - t0;
    const offCollapsed = await metrics(); report.metrics.autoOffDormantCollapsed = offCollapsed;
    await shot('06-auto-off');
    await openMore(); await menuClick('dormant-mode:show'); await sleep(300);
    const baseline = await metrics(); report.metrics.autoOffDormantShown_like355 = baseline;
    await shot('07-like-355');
    await openMore(); await menuClick('auto-group'); await sleep(300); await openMore(); await menuClick('dormant-mode:collapse'); await sleep(300);
    const awake = list.filter(x => x.status !== 'dormant').length;
    report.metrics.listed = list.length; report.metrics.awake = awake;
    check(`没休眠的 ${awake} 个会话不用点就都看得到（现状只露 ${baseline.sessions} 行，其余收在「展开更多」）；休眠的收成 ${on.folds} 行「休眠 N」${on.dormLine ? ' + 底部 1 行' : ''}`, on.sessions >= awake);
    // 5) 右键自动组：菜单、只看这组、看全部
    const firstGroup = await c.eval('document.querySelector(".sidebar-auto-group .sidebar-folder-name")?.textContent');
    const hp = await center('.sidebar-auto-group .sidebar-folder-header');
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'right', clickCount: 1, ...hp }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'right', clickCount: 1, ...hp });
    await until('!!document.getElementById("sidebar-s2-menu")', 'context menu');
    check('右键自动组：只看这组 / 转成目录 / 休眠这组', await c.eval(`['auto-group-focus','auto-group-convert','auto-group-sleep'].every(k=>!!document.querySelector('#sidebar-s2-menu [data-sidebar-control="'+k+'"]'))`));
    await shot('08-context-menu');
    await menuClick('auto-group-focus'); await sleep(300);
    const focused = await metrics();
    check(`只看这组：只剩「${firstGroup}」`, focused.groups.length === 1 && focused.groups[0] === firstGroup && !!(await c.eval('!!document.querySelector(".sidebar-auto-focus")')));
    await shot('09-focus');
    await click('.sidebar-auto-focus button'); await sleep(300);
    check('看全部：其他组回来', (await metrics()).groups.length === on.groups.length);
    // 6) 时间视图不变（没有自动组）
    await setMode('time'); await sleep(400);
    const timeView = await metrics();
    check(`时间视图不变：没有自动组、没有休眠行，会话 ${timeView.sessions} 行`, timeView.groups.length === 0 && timeView.folds === 0 && timeView.dormLine === 0);
    await shot('10-time-view');
    await setMode('folder'); await sleep(300);
    report.ok = true;
  } catch (error) {
    report.ok = false; report.error = String(error?.stack || error);
    try { await shot('failed'); } catch { /* 截不到图也照样收尾 */ }
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261218-sidebar-autogroup-evidence.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录删不掉不影响结论 */ }
    process.exitCode = report.ok ? 0 : 1;
  }
}
main();
