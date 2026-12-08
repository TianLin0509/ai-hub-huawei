'use strict';
// 会话栏三项改版（2026-12-08）实测与截图：隔离 Hub、隐藏窗口、无头 CDP，不碰生产数据。
//   ① 群聊和负责人一样：行首折叠键，默认折叠，展开后成员行只写 m1 / m2（改过名的照旧写名字）；
//   ② 右侧时间槽状态感知：在跑「● 3:20」每秒走字、等你「等你」、出错红「!」、其余照旧「3m」；
//   ③ 目录 / 时间 二选一：时间模式按「1 小时内 / 今天 / 3 天内 / 更早」分段，选择记在本机。
// 用法：node tests/capture-sidebar-groupchat-time-cdp.js [--out <目录>] [--baseline]（--baseline 只截图不判定，用来拍改版前）
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const BASELINE = process.argv.includes('--baseline');
const outDir = path.resolve(arg('--out') || path.join(REPO, 'artifacts', '20261208-sidebar-groupchat-time'));

const FIXTURE = `(async () => {
  const NOW = Date.now(), MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const folders = window.__hubSidebarFolders, made = {};
  for (const name of ['chan-sim']) { const st = await folders.create(name); made[name] = st.folders.find(f => f.name === name).id; }
  const running = (startedAt, at) => ({ state: 'running', confidence: 'authoritative', source: 'hook', startedAt, observedAt: at });
  const waiting = at => ({ state: 'waiting', confidence: 'authoritative', source: 'hook', observedAt: at });
  const list = [
    { id: 'fx-r1', title: '回归测试与对齐报告', dir: 'chan-sim', runtimeTruth: running(NOW - 3 * MIN - 20000, NOW - 5000), lastMessageTime: NOW - 5000 },
    { id: 'fx-w1', title: 'SR 信道对齐方案评审', runtimeTruth: waiting(NOW - 3 * MIN), lastMessageTime: NOW - 3 * MIN },
    { id: 'fx-e1', title: '整理外场日志', dir: 'chan-sim', runtimeTruth: { state: 'failed', confidence: 'authoritative', source: 'hook', evidence: '额度用尽', observedAt: NOW - 9 * MIN }, lastMessageTime: NOW - 9 * MIN },
    { id: 'fx-u1', title: '速率回退定界', status: 'idle', unreadCount: 1, lastMessageTime: NOW - 20 * MIN },
    { id: 'fx-i1', title: '会议纪要 12-08', status: 'idle', lastMessageTime: NOW - 2 * HOUR },
    { id: 'fx-i2', title: 'SRS 周期配置复核', dir: 'chan-sim', status: 'idle', lastMessageTime: NOW - 30 * HOUR },
    { id: 'fx-lead', title: 'HUB-H 侧栏改版负责人', status: 'idle', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-tm1', title: '侧栏折叠实现', runtimeTruth: running(NOW - 15 * MIN, NOW - 4000), lastMessageTime: NOW - 4000 },
    { id: 'fx-tm2', title: '时间槽样式', status: 'idle', lastMessageTime: NOW - 12 * MIN },
    { id: 'gm-1', title: '成员 1 · 群聊', meetingId: 'fx-gc', autoTitleGenerated: true, runtimeTruth: running(NOW - 45000, NOW - 2000), lastMessageTime: NOW - 2000 },
    { id: 'gm-2', title: '成员 2 · 群聊', meetingId: 'fx-gc', autoTitleGenerated: true, status: 'idle', lastMessageTime: NOW - 6 * MIN, kind: 'codex' },
    { id: 'gm-3', title: '数据口径核对', meetingId: 'fx-gc', userRenamed: true, status: 'idle', lastMessageTime: NOW - 8 * MIN, kind: 'gemini' },
  ];
  for (const s of list) {
    const { dir, ...rest } = s;
    sessions.set(s.id, { kind: 'claude', status: 'running', createdAt: NOW - 7 * DAY, ...rest });
    if (dir) folders.getState().assignments['session:' + s.id] = made[dir];
  }
  meetings['fx-gc'] = { id: 'fx-gc', title: '群聊', groupChat: true, status: 'running', subSessions: ['gm-1', 'gm-2', 'gm-3'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }, { memberId: 'm3' }], participants: ['gm-1', 'gm-2', 'gm-3'],
    createdAt: NOW - DAY, lastMessageTime: NOW - 2000 };
  require('electron').ipcRenderer.emit('team:changed', {}, { leadSid: 'fx-lead', team: { leadSid: 'fx-lead', plans: [],
    members: [{ sid: 'fx-tm1', memberId: 'm1', status: 'working', role: '实现' }, { sid: 'fx-tm2', memberId: 'm2', status: 'idle', role: '样式' }] } });
  renderSessionSurfacesNow();
  return JSON.stringify(made);
})()`;

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sidebar-gct-'));
  const report = { root, checks: [], shots: [], rendererErrors: [], startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { if (BASELINE) return; report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'sidebar-gct',
      extraEnv: { CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    const until = async (expr, label, timeout = 30000) => { let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); } throw Error('Timeout ' + label + (last ? ': ' + last : '')); };
    await until('!!(window.__hubSidebarV3 && window.__hubSidebarFolders && document.getElementById("hub-system-footer"))', 'sidebar v3 ready', 60000);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(3000);
    const shot = async name => {
      await sleep(700);
      const s = await c.send('Page.captureScreenshot', { format: 'png' });
      const f = path.join(outDir, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.shots.push(f);
    };
    await c.eval(FIXTURE); await sleep(1000);
    const q = s => JSON.stringify(s);
    const count = sel => c.eval(`document.querySelectorAll(${q(sel)}).length`);
    const text = sel => c.eval(`(document.querySelector(${q(sel)})?.textContent || '').trim()`);
    await shot(`20261208-侧栏-${BASELINE ? '改版前' : '改版后'}-目录.png`);
    if (BASELINE) {
      await c.eval(`document.querySelector('#session-list [data-meeting-id="fx-gc"]')?.click()`); await sleep(800);
      await shot('20261208-侧栏-改版前-打开群聊.png');
      return;
    }

    // ① 群聊默认折叠，与负责人同一个折叠键
    check('群聊行有折叠键', await count('#session-list [data-meeting-id="fx-gc"] [data-action="toggle-expand"]') === 1);
    check('群聊默认折叠：成员行不显示', await count('#session-list [data-session-id="gm-1"]') === 0);
    await c.eval(`document.querySelector('#session-list [data-meeting-id="fx-gc"] [data-action="toggle-expand"]')?.click()`);
    await sleep(600);
    check('点折叠键展开 3 个成员', await count('#session-list .sidebar-group-children [data-meeting-member]') === 3, String(await count('#session-list .sidebar-group-children .session-item')));
    check('没有切到群聊页（折叠键不打开群聊）', await c.eval(`typeof activeMeetingId === 'undefined' || activeMeetingId !== 'fx-gc'`));
    const t1 = await text('#session-list [data-session-id="gm-1"] .sl-title');
    check('自动名成员只写 m1', t1 === 'm1', JSON.stringify(t1));
    const t3 = await text('#session-list [data-session-id="gm-3"] .sl-title');
    check('改过名的成员写 m3 + 名字', t3 === 'm3数据口径核对', JSON.stringify(t3));
    check('群聊成员行不再出现「成员 1」「· 群聊」', !(await c.eval(`[...document.querySelectorAll('#session-list .sidebar-group-children .sl-title')].some(e => /成员\\s*\\d|·\\s*群聊/.test(e.textContent))`)));
    await shot('20261208-侧栏-改版后-群聊展开.png');

    // ② 时间槽
    const runSlot = '#session-list [data-session-id="fx-r1"] .sl-time';
    check('在跑：蓝点 + 计时', await c.eval(`!!document.querySelector(${q(runSlot + ' .sl-state-dot')})`) && /^\d+:\d\d$/.test(await text(runSlot)), await text(runSlot));
    const before = await text(runSlot); await sleep(2100); const after = await text(runSlot);
    check('计时每秒走字', before !== after, `${before} → ${after}`);
    const runRows = JSON.parse(await c.eval(`JSON.stringify([...document.querySelectorAll('#session-list .session-item.running[data-session-id]')].map(r => [r.dataset.sessionId, !!r.querySelector('.sl-time .sl-state-dot')]))`));
    check('每个在跑的会话行（含组队、群聊成员）都换成蓝点计时', runRows.length >= 2 && runRows.every(r => r[1]), JSON.stringify(runRows));
    check('等你：琥珀「等你」', (await text('#session-list [data-session-id="fx-w1"] .sl-time')) === '等你');
    check('出错：红「!」，悬停写原因', (await text('#session-list [data-session-id="fx-e1"] .sl-time')) === '!'
      && /额度用尽/.test(await c.eval(`document.querySelector('#session-list [data-session-id="fx-e1"] .sl-time')?.title || ''`)));
    check('空闲照旧写相对时间', /^\d+[mhd]$/.test(await text('#session-list [data-session-id="fx-i1"] .sl-time')), await text('#session-list [data-session-id="fx-i1"] .sl-time'));
    check('群聊行在跑：蓝点', await c.eval(`!!document.querySelector('#session-list [data-meeting-id="fx-gc"] .sl-time .sl-state-dot')`));

    // ③ 目录 / 时间
    check('目录 / 时间 二选一按钮', await count('#session-list [data-sidebar-group-mode]') === 2
      && await c.eval(`document.querySelector('#session-list [data-sidebar-group-mode="folder"]').getAttribute('aria-pressed') === 'true'`));
    await c.eval(`document.querySelector('#session-list [data-sidebar-group-mode="time"]').click()`); await sleep(600);
    const heads = JSON.parse(await c.eval(`JSON.stringify([...document.querySelectorAll('#session-list .session-time-group-header')].map(e => e.textContent.trim()))`));
    check('时间模式分段', heads.includes('1 小时内') && heads.includes('今天') && heads.includes('3 天内'), heads.join(' / '));
    check('时间模式不画目录块', await count('#session-list .sidebar-folder') === 0);
    check('时间模式按钮高亮', await c.eval(`document.querySelector('#session-list [data-sidebar-group-mode="time"]').getAttribute('aria-pressed') === 'true'`));
    check('选择记在本机', await c.eval(`localStorage.getItem('hubSidebarGroupMode') === 'time'`));
    await shot('20261208-侧栏-改版后-时间.png');
    await c.eval(`document.documentElement.setAttribute('data-theme', 'dark')`); await sleep(800);
    await shot('20261208-侧栏-改版后-时间-深色.png');
    await c.eval(`document.documentElement.setAttribute('data-theme', 'codex')`);
    await c.eval(`document.querySelector('#session-list [data-sidebar-group-mode="folder"]').click()`); await sleep(600);
    check('切回目录', await count('#session-list .sidebar-folder') >= 1 && await c.eval(`localStorage.getItem('hubSidebarGroupMode') === 'folder'`));
    // 收起群聊
    await c.eval(`document.querySelector('#session-list [data-meeting-id="fx-gc"] [data-action="toggle-expand"]')?.click()`); await sleep(500);
    check('再点折叠键收起', await count('#session-list [data-session-id="gm-1"]') === 0);
    await c.eval(`selectSession('gm-2', {})`); await sleep(900);
    check('折叠时仍露出当前打开的成员（只这一位）', await count('#session-list [data-session-id="gm-2"]') === 1 && await count('#session-list [data-session-id="gm-1"]') === 0);
    check('页面无脚本报错', report.rendererErrors.length === 0, report.rendererErrors.slice(0, 3).join(' | '));
  } catch (error) {
    report.checks.push({ name: '脚本跑完', ok: false, detail: error.stack || String(error) });
    console.log('FAIL 脚本跑完 — ' + (error.stack || error));
  } finally {
    try { c && c.ws.close(); } catch { /* closed */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(outDir, `20261208-侧栏改版-${BASELINE ? '改版前' : '实测'}.json`), JSON.stringify(report, null, 1));
  }
  const failed = report.checks.filter(x => !x.ok);
  console.log(`[sidebar-gct] ${report.checks.length - failed.length}/${report.checks.length} 通过；截图 ${report.shots.length} 张 → ${outDir}`);
  if (failed.length) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
