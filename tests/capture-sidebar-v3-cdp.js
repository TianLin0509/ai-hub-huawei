'use strict';
// 会话侧栏 A 版（renderer/sidebar-v3.js，2026-11-28）实测与截图：隔离 Hub、隐藏窗口、无头 CDP，不连真模型、不碰生产数据。
//   1. 新用户空态（空数据目录）：侧栏只有新建、搜索、两段切换、空列表提示与归档；
//   2. 有会话态（夹具：2 等你 + 3 运行 + 2 未读 + 1 置顶 + 1 闲置 + 1 较早，跨 3 个目录）：等你块、置顶排最前、目录分组；
//   3. 逐项点：新建会话打开启动中心、搜索打开历史搜索、等你块点行进会话、「运行中 ›」打开在跑一览、会话/助理切换、
//      目录折叠、新建目录、归档入口；
//   4. codex / dark 两套主题 × 1440×900 截图（有会话、空态、助理页）。
// 用法：node tests/capture-sidebar-v3-cdp.js [--out <新目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const THEMES = ['codex', 'dark'];

function outDir() {
  const i = process.argv.indexOf('--out');
  return path.resolve(i > 0 && process.argv[i + 1] ? process.argv[i + 1] : path.join(REPO, 'artifacts', '20261128-sidebar-v3-m4'));
}

// 夹具：先建两个目录，再把会话分进去（第三组是「未分类」）。
const FIXTURE = `(async () => {
  const NOW = Date.now(), MIN = 60000, HOUR = 60 * MIN;
  const folders = window.__hubSidebarFolders;
  const made = {};
  for (const name of ['chan-sim', 'l2-sched']) {
    const st = await folders.create(name);
    made[name] = st.folders.find(f => f.name === name).id;
  }
  const waiting = at => ({ state: 'waiting', confidence: 'authoritative', source: 'hook', observedAt: at });
  const running = (startedAt, at) => ({ state: 'running', confidence: 'authoritative', source: 'hook', startedAt, observedAt: at });
  const list = [
    { id: 'fx-w1', title: 'SR 信道对齐方案评审', dir: 'chan-sim', runtimeTruth: waiting(NOW - 3 * MIN), lastMessageTime: NOW - 3 * MIN },
    { id: 'fx-w2', title: 'PDCCH 盲检优化', dir: 'l2-sched', runtimeTruth: waiting(NOW - 12 * MIN), lastMessageTime: NOW - 12 * MIN },
    { id: 'fx-r1', title: '回归测试与对齐报告', dir: 'chan-sim', runtimeTruth: running(NOW - 42 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-r2', title: '写周报', runtimeTruth: running(NOW - 5 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-r3', title: '整理外场日志', dir: 'l2-sched', runtimeTruth: running(NOW - 90 * MIN, NOW - 2 * MIN), lastMessageTime: NOW - 2 * MIN },
    { id: 'fx-d1', title: '速率回退定界', dir: 'l2-sched', status: 'idle', unreadCount: 1, lastMessageTime: NOW - 20 * MIN },
    { id: 'fx-d2', title: '生成 SINR 对比图', status: 'idle', unreadCount: 2, lastMessageTime: NOW - 30 * MIN },
    { id: 'fx-p1', title: '信道仿真 每日对齐', dir: 'chan-sim', status: 'idle', pinned: true, lastMessageTime: NOW - 20 * HOUR },
    { id: 'fx-i1', title: '会议纪要 11-27', status: 'idle', lastMessageTime: NOW - HOUR },
    { id: 'fx-o1', title: '上周的仿真复盘', status: 'idle', lastMessageTime: NOW - 6 * 24 * HOUR },
  ];
  for (const s of list) {
    const { dir, ...rest } = s;
    sessions.set(s.id, { kind: 'claude', status: 'running', createdAt: NOW - 7 * 24 * HOUR, ...rest });
    // 夹具会话只在界面里，主进程不认识，不能走 assign：直接写进目录控制器读到的分配表（只用于截图）。
    if (dir) folders.getState().assignments['session:' + s.id] = made[dir];
  }
  renderSessionSurfacesNow();
  return sessions.size;
})()`;

async function main() {
  const out = outDir();
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sidebar-v3-'));
  const data = path.join(root, 'data');
  const report = { root, checks: [], shots: [], rendererErrors: [], startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'sidebar-v3-m4',
      extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    const until = async (expr, label, timeout = 30000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
      throw Error('Timeout ' + label + (last ? ': ' + last : ''));
    };
    await until('!!(window.__hubSidebarV3 && document.getElementById("hub-system-footer"))', 'sidebar v3 ready', 60000);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(3000);
    const theme = t => c.eval(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(t)})`);
    const shot = async name => { await sleep(700); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.shots.push(f); };
    const click = sel => c.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`);
    const shown = sel => c.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && getComputedStyle(e).display !== 'none' && e.getClientRects().length > 0; })()`);
    const escape = () => c.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

    // 1. 新用户空态
    check('时间页签与详细信息条不再显示', !(await shown('.session-range-tabs')) && !(await shown('.session-detail-bar')));
    const newLabel = await c.eval(`document.querySelector('#btn-new .btn-label')?.textContent`);
    check('顶部是「新建会话」与搜索图标', newLabel === '新建会话' && await shown('#btn-global-search.sidebar-search-icon'), `label=${newLabel}`);
    check('空态：等你块缩成一行、列表给提示', await shown('.sidebar-need.is-empty') && await shown('.sidebar-v3-empty'));
    check('会话列表里不再有「公司助理」一行', !(await c.eval(`!!document.querySelector('#session-list .resident-placeholder')`)));
    for (const t of THEMES) { await theme(t); await shot(`20261128-侧栏A-${t}-新用户.png`); }

    // 2. 有会话态
    await theme('codex');
    const n = await c.eval(FIXTURE);
    await sleep(1500);
    check('夹具已载入', n >= 10, `sessions=${n}`);
    const layout = await c.eval(`[...document.querySelectorAll('#session-list > *')].map(e => e.dataset.sidebarRenderKey || e.className)`);
    report.layout = layout;
    check('等你块在最上，列出 2 个等你的会话', layout[0] === 'need' && (await c.eval(`[...document.querySelectorAll('#session-list .sidebar-need .session-item')].map(e => e.dataset.sessionId).join(',')`)) === 'fx-w1,fx-w2');
    check('等你块右上角「运行中 3 ›」', /运行中 3/.test(await c.eval(`document.querySelector('.sidebar-need-run')?.textContent || ''`)));
    check('置顶会话排在目录上方并带图钉', layout[1] === 'session:fx-p1' && await c.eval(`!!document.querySelector('[data-session-id="fx-p1"] .sl-pin')`), layout.slice(0, 3).join(' | '));
    const folderNames = await c.eval(`[...document.querySelectorAll('#session-list .sidebar-folder-name')].map(e => e.textContent)`);
    // 2026-11-29：未分类不写名字，会话直接列在目录最上面
    const unnamed = await c.eval(`!!document.querySelector('#session-list .sidebar-folder.is-unclassified') && !document.querySelector('#session-list .sidebar-folder.is-unclassified .sidebar-folder-header')`);
    check('按目录分组（2 个具名目录 + 不写名字的未分类）', folderNames.length === 2 && unnamed, folderNames.join(','));
    check('等你的会话不在目录里重复出现', await c.eval(`document.querySelectorAll('#session-list [data-session-id="fx-w1"]').length === 1`));
    // 主干手动归档（2026-11-28）：默认不自动归档，较早的会话仍留在列表；底部是「查看归档」+「一键归档」
    check('底部归档入口：查看归档 + 一键归档', await c.eval(`(() => { const h = document.getElementById('sidebar-archive-host'); return !!h && /查看归档/.test(h.querySelector('.session-archive-entry')?.textContent || '') && !!h.querySelector('.session-archive-quick'); })()`));
    check('会话段显示会话数', /\d/.test(await c.eval(`document.querySelector('[data-slot="session-count"]')?.textContent || ''`)));
    for (const t of THEMES) { await theme(t); await shot(`20261128-侧栏A-${t}-有会话.png`); }
    await theme('codex');

    // 3. 逐项点
    await click('#btn-new'); await sleep(600);
    check('新建会话按钮打开启动中心', await shown('#new-session-menu'));
    await click('#new-session-close'); await sleep(400);
    await click('#btn-global-search'); await sleep(1200);
    check('搜索按钮打开历史搜索', await c.eval(`(() => { const w = document.getElementById('hub-workspace'); const m = document.getElementById('search-modal'); return !!((w && !w.hidden && getComputedStyle(w).display !== 'none') || (m && getComputedStyle(m).display !== 'none')); })()`));
    await c.eval(`window.hubWorkspaces?.close?.()`); await escape(); await sleep(400);
    await click('#session-list .sidebar-need [data-session-id="fx-w2"]'); await sleep(1200);
    check('等你块点行进入该会话', (await c.eval(`window.__hubActiveSessionId?.()`)) === 'fx-w2');
    await click('#btn-home'); await sleep(600);
    await click('.sidebar-need-run'); await sleep(1200);
    check('「运行中 ›」打开在跑一览', await shown('.ro-overlay'));
    await c.eval(`document.querySelector('.ro-overlay [data-ro="close"], .ro-overlay .ro-close')?.click()`); await escape(); await sleep(400);
    if (await shown('.ro-overlay')) await c.eval(`document.querySelector('.ro-overlay')?.remove()`);
    const folderKey = await c.eval(`document.querySelector('#session-list .sidebar-folder[data-sidebar-folder]:not([data-sidebar-folder="unclassified"])')?.dataset.sidebarFolder`);
    await click(`#session-list .sidebar-folder[data-sidebar-folder="${folderKey}"] [data-folder-action="toggle"]`); await sleep(500);
    const folded = await c.eval(`document.querySelector('#session-list .sidebar-folder[data-sidebar-folder="${folderKey}"] .sidebar-folder-body') === null`);
    await click(`#session-list .sidebar-folder[data-sidebar-folder="${folderKey}"] [data-folder-action="toggle"]`); await sleep(500);
    check('目录可折叠、再点展开', folded && await c.eval(`!!document.querySelector('#session-list .sidebar-folder[data-sidebar-folder="${folderKey}"] .sidebar-folder-body')`));
    await click('#session-list [data-folder-create]'); await sleep(600);
    check('新建目录按钮弹出命名框', await c.eval(`document.activeElement?.tagName === 'INPUT'`));
    await c.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '取消' && b.getClientRects().length)?.click()`); await sleep(400);
    await click('#session-list [data-sidebar-control="details"]'); await sleep(600);
    check('详细信息开关仍可用（行下出详情）', await c.eval(`document.querySelectorAll('#session-list .session-item.has-details').length > 0`));
    await click('#session-list [data-sidebar-control="details"]'); await sleep(400);
    await click('#sidebar-archive-host .session-archive-entry'); await sleep(1200);
    check('全部目录归档入口打开归档', await c.eval(`(() => { const w = document.getElementById('hub-workspace'); return !!(w && !w.hidden && getComputedStyle(w).display !== 'none'); })()`));
    await c.eval(`window.hubWorkspaces?.close?.()`); await escape(); await sleep(400);
    await click('.sidebar-seg [data-side-tab="assistant"]'); await sleep(1500);
    check('切到助理页：只露公司助理与功能会话一段，普通会话收起', await shown('#session-list .sidebar-bg-section') && !(await shown('#session-list .sidebar-need')));
    for (const t of THEMES) { await theme(t); await shot(`20261128-侧栏A-${t}-助理页.png`); }
    await theme('codex');
    await click('.sidebar-seg [data-side-tab="session"]'); await sleep(600);
    check('切回会话页', await shown('#session-list') && !(await shown('#sidebar-assistant')));
    check('页面无脚本报错', report.rendererErrors.length === 0, report.rendererErrors.slice(0, 3).join(' | '));
  } finally {
    try { c && c.ws.close(); } catch { /* closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261128-侧栏A-实测.json'), JSON.stringify(report, null, 1));
  }
  const failed = report.checks.filter(x => !x.ok);
  console.log(`[sidebar-v3] ${report.checks.length - failed.length}/${report.checks.length} 通过；截图 ${report.shots.length} 张 → ${out}`);
  if (failed.length) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
