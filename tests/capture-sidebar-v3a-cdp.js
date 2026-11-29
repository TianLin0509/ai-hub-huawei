'use strict';
// 侧栏目录分区 A「浅底分组块」（renderer/styles/sidebar-v3.css，2026-11-28）实测与截图：隔离 Hub、隐藏窗口、无头 CDP，不碰生产数据。
//   夹具：4 个目录块（chan-sim、l2-sched、外场测试 + 未分类），「外场测试」折叠，选中一个目录里的会话；
//   检查：块底与圆角、目录名字重、块内会话缩进、选中竖条、悬停底色、折叠/展开、拖会话进目录、新建目录、其余主题不崩；
//   codex / dark × 1440×900 截图。
// 用法：node tests/capture-sidebar-v3a-cdp.js [--out <新目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const THEMES = ['codex', 'dark'];
const outDir = () => { const i = process.argv.indexOf('--out'); return path.resolve(i > 0 && process.argv[i + 1] ? process.argv[i + 1] : path.join(REPO, 'artifacts', '20261128-sidebar-v3a-m4')); };
const CLEAR = /rgba\(0, 0, 0, 0\)|transparent|\/ 0\)$/;

const FIXTURE = `(async () => {
  const NOW = Date.now(), MIN = 60000, HOUR = 60 * MIN;
  const folders = window.__hubSidebarFolders, made = {};
  for (const name of ['chan-sim', 'l2-sched', '外场测试']) { const st = await folders.create(name); made[name] = st.folders.find(f => f.name === name).id; }
  const waiting = at => ({ state: 'waiting', confidence: 'authoritative', source: 'hook', observedAt: at });
  const running = (startedAt, at) => ({ state: 'running', confidence: 'authoritative', source: 'hook', startedAt, observedAt: at });
  const list = [
    { id: 'fx-w1', title: 'SR 信道对齐方案评审', dir: 'chan-sim', runtimeTruth: waiting(NOW - 3 * MIN), lastMessageTime: NOW - 3 * MIN },
    { id: 'fx-r1', title: '回归测试与对齐报告', dir: 'chan-sim', runtimeTruth: running(NOW - 42 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-s1', title: 'SRS 周期配置复核', dir: 'chan-sim', status: 'idle', lastMessageTime: NOW - 2 * HOUR },
    { id: 'fx-r2', title: '写周报', runtimeTruth: running(NOW - 5 * MIN, NOW - MIN), lastMessageTime: NOW - MIN },
    { id: 'fx-r3', title: '整理外场日志', dir: 'l2-sched', runtimeTruth: running(NOW - 90 * MIN, NOW - 2 * MIN), lastMessageTime: NOW - 2 * MIN },
    { id: 'fx-d1', title: '速率回退定界', dir: 'l2-sched', status: 'idle', unreadCount: 1, lastMessageTime: NOW - 20 * MIN },
    { id: 'fx-d2', title: '生成 SINR 对比图', status: 'idle', unreadCount: 2, lastMessageTime: NOW - 30 * MIN },
    { id: 'fx-f1', title: '外场 A 站点吞吐', dir: '外场测试', status: 'idle', lastMessageTime: NOW - 3 * HOUR },
    { id: 'fx-f2', title: '外场 B 站点掉话', dir: '外场测试', status: 'idle', lastMessageTime: NOW - 4 * HOUR },
    { id: 'fx-p1', title: '信道仿真 每日对齐', dir: 'chan-sim', status: 'idle', pinned: true, lastMessageTime: NOW - 20 * HOUR },
    { id: 'fx-i1', title: '会议纪要 11-27', status: 'idle', lastMessageTime: NOW - HOUR },
  ];
  for (const s of list) {
    const { dir, ...rest } = s;
    sessions.set(s.id, { kind: 'claude', status: 'running', createdAt: NOW - 7 * 24 * HOUR, ...rest });
    // 夹具会话只在界面里、主进程不认识，不能走 assign：直接写进目录控制器读到的分配表（只用于截图）。
    if (dir) folders.getState().assignments['session:' + s.id] = made[dir];
  }
  if (!folders.isCollapsed(made['外场测试'])) folders.toggle(made['外场测试']);
  renderSessionSurfacesNow();
  return JSON.stringify(made);
})()`;

async function main() {
  const out = outDir(); fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sidebar-v3a-'));
  const report = { root, checks: [], shots: [], rendererErrors: [], startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'sidebar-v3a-m4',
      extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    const until = async (expr, label, timeout = 30000) => { let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); } throw Error('Timeout ' + label + (last ? ': ' + last : '')); };
    await until('!!(window.__hubSidebarV3 && window.__hubSidebarFolders && document.getElementById("hub-system-footer"))', 'sidebar v3 ready', 60000);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(3000);
    const theme = t => c.eval(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(t)})`);
    const shot = async name => { await sleep(700); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.shots.push(f); };
    const css = (sel, prop, pseudo = null) => c.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? getComputedStyle(e, ${JSON.stringify(pseudo)}).getPropertyValue(${JSON.stringify(prop)}) : null; })()`);
    const made = JSON.parse(await c.eval(FIXTURE)); await sleep(800);
    const fsel = name => `#session-list .sidebar-folder[data-sidebar-folder="${made[name]}"]`;
    const q = s => JSON.stringify(s);

    // 选中一个目录里的会话：点行进入，再回主页（侧栏仍标出当前会话）
    await c.eval(`document.querySelector('#session-list [data-session-id="fx-r1"]')?.click()`); await sleep(800);
    check('选中会话带 selected', await c.eval(`!!document.querySelector('#session-list [data-session-id="fx-r1"].selected')`));
    const blocks = await c.eval(`document.querySelectorAll('#session-list .sidebar-folder').length`);
    check('目录块 ≥ 4（含未分类）', blocks >= 4, `blocks=${blocks}`);
    for (const t of THEMES) {
      await theme(t); await sleep(1200);   // 行底色带过渡动画，等它走完再读
      const bg = await css(fsel('chan-sim'), 'background-color'), radius = await css(fsel('chan-sim'), 'border-top-left-radius'), ring = await css(fsel('chan-sim'), 'box-shadow');
      // 浮岛分区（2026-11-29）：侧栏本身是白面板，目录块改为透明底 + 1px 细描边
      check(`[${t}] 目录块 10px 圆角、1px 细描边（侧栏白面板上）`, radius === '10px' && /1px/.test(ring || ''), `${bg} / ${radius} / ${ring}`);
      const sel = '#session-list [data-session-id="fx-r1"]';
      const bar = await css(sel, 'width', '::after'), barBg = await css(sel, 'background-color', '::after'), selBg = await css(sel, 'background-color');
      check(`[${t}] 选中会话：浅强调底 + 左侧 3px 竖条`, bar === '3px' && barBg && selBg && selBg !== barBg && !CLEAR.test(selBg), `${selBg} / ${bar} ${barBg}`);
      await shot(`20261128-侧栏分区A-${t}-有会话.png`);
    }
    await theme('codex');
    const toggleSel = fsel('chan-sim') + ' .sidebar-folder-toggle';
    check('目录名 600 字重、13px', (await css(toggleSel, 'font-weight')) === '600' && (await css(toggleSel, 'font-size')) === '13px');
    const pad = await css(fsel('chan-sim') + ' .sidebar-folder-body .session-item', 'padding-left');
    check('块内会话靠左（左内边距 4px，把宽度让给会话名）', pad === '4px', pad);
    check('块间距 8px', (await css(fsel('chan-sim'), 'margin-bottom')) === '8px');
    const foldedH = await c.eval(`document.querySelector(${q(fsel('外场测试'))}).getBoundingClientRect().height`);
    check('折叠目录只剩标题行', !(await c.eval(`!!document.querySelector(${q(fsel('外场测试') + ' .sidebar-folder-body')})`)) && foldedH < 40, `h=${foldedH}`);
    check('置顶与等你块不在目录块里', await c.eval(`!document.querySelector('#session-list .sidebar-folder [data-session-id="fx-p1"]') && !document.querySelector('#session-list .sidebar-folder .sidebar-need')`));

    // 折叠 / 展开
    const toggle = q(fsel('外场测试') + ' [data-folder-action="toggle"]');
    await c.eval(`document.querySelector(${toggle}).click()`); await sleep(400);
    const opened = await c.eval(`document.querySelectorAll(${q(fsel('外场测试') + ' .sidebar-folder-body .session-item')}).length`);
    await c.eval(`document.querySelector(${toggle}).click()`); await sleep(400);
    check('折叠目录点开显示 2 个会话、再点收起', opened === 2 && !(await c.eval(`!!document.querySelector(${q(fsel('外场测试') + ' .sidebar-folder-body')})`)), `opened=${opened}`);

    // 拖会话进目录：夹具会话主进程不认识，这里临时接住 assign 调用、就地改分配表（折叠两次只为让目录控制器的版本号前进、触发重画），验证拖放链路与高亮
    const drag = JSON.parse(await c.eval(`(async () => {
      const folders = window.__hubSidebarFolders, calls = [], orig = folders.assign;
      folders.assign = async (key, id) => { calls.push([key, id]); folders.getState().assignments[key] = id; folders.toggle(id); folders.toggle(id); renderSessionSurfacesNow(); };
      const dt = new DataTransfer(), row = document.querySelector('#session-list [data-session-id="fx-i1"]');
      const block = document.querySelector(${q(fsel('l2-sched'))}), target = block.querySelector('.sidebar-folder-header');
      row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const lit = block.classList.contains('drop-target'), litBg = getComputedStyle(block).backgroundColor;
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      await new Promise(r => setTimeout(r, 500));
      folders.assign = orig;
      return JSON.stringify({ lit, litBg, calls, inside: !!document.querySelector(${q(fsel('l2-sched') + ' [data-session-id="fx-i1"]')}) });
    })()`));
    check('拖会话到目录：目标块高亮，放下后进入该目录', drag.lit && drag.calls.length === 1 && drag.calls[0][1] === made['l2-sched'] && drag.inside, JSON.stringify(drag));

    // 新建目录
    await c.eval(`document.querySelector('#session-list [data-folder-create]').click()`); await sleep(500);
    check('新建目录弹出命名框', await c.eval(`document.activeElement?.tagName === 'INPUT'`));
    await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '取消' && b.getClientRects().length); if (b) b.click(); })()`); await sleep(300);

    // 悬停浅灰底：窗口隐藏时合成的鼠标移动不触发 :hover，改用 CDP 强制伪类
    await c.send('DOM.enable'); await c.send('CSS.enable');
    const { root: doc } = await c.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await c.send('DOM.querySelector', { nodeId: doc.nodeId, selector: '#session-list [data-session-id="fx-s1"]' });
    const restBg = await css('#session-list [data-session-id="fx-s1"]', 'background-color');
    await c.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] }); await sleep(1000);
    const hoverBg = await css('#session-list [data-session-id="fx-s1"]', 'background-color');
    await c.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
    check('悬停会话出浅灰底', hoverBg && !CLEAR.test(hoverBg) && hoverBg !== restBg, `${restBg} → ${hoverBg}`);

    for (const t of ['light', 'claude', 'slate', 'frost']) {
      await theme(t); await sleep(250);
      check(`[${t}] 主题下目录块正常渲染`, (await css(fsel('chan-sim'), 'border-top-left-radius')) === '10px');
    }
    await theme('codex');
    check('页面无脚本报错', report.rendererErrors.length === 0, report.rendererErrors.slice(0, 3).join(' | '));
  } catch (error) {
    check('脚本跑完', false, error.stack || String(error));
  } finally {
    try { c && c.ws.close(); } catch { /* closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261128-侧栏分区A-实测.json'), JSON.stringify(report, null, 1));
  }
  const failed = report.checks.filter(x => !x.ok);
  console.log(`[sidebar-v3a] ${report.checks.length - failed.length}/${report.checks.length} 通过；截图 ${report.shots.length} 张 → ${out}`);
  if (failed.length) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
