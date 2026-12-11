'use strict';
// 一级页面外壳与主页对齐（2026-12-11，B14）：隔离 Hub、隐藏窗口、CDP、假 CodeAgent，不碰生产数据。
//   逐个点开左栏各一级页（含启动中心、设置、群聊、会话），截图并量外层面板：
//   1. 整页视图的外框 = 主页「会话栏左缘 → 主区右缘」、上下边与主页主区相同，圆角与主页相同；
//   2. 群聊、会话主区与主页主区同位同圆角；Token、团队按分栏卡片摆放，每块卡片与主页同圆角；
//   3. 外壳里嵌套的大卡片圆角比外壳小（Token / 团队的分栏卡片本身就是一级面板，除外）；
//   4. 不新增纵向滚动（已知本来就滚动的明细列表列在白名单里）。
// 用法：node tests/e2e-page-shell-radius-cdp.js [--out <目录>] [--theme light|dark] [--viewport 1440x900]
// 一级页截图与外壳测量：隔离 Hub、隐藏窗口、CDP。用法：node capture-tabs.js <repo> <outDir> [light|dark]
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const REPO = require('node:path').resolve(__dirname, '..');
const OUT = require('node:path').resolve(arg('--out', require('node:path').join(REPO, 'artifacts', 'page-shell-' + Date.now())));
const THEME = arg('--theme', 'light');
const [VW, VH] = arg('--viewport', '1440x900').split('x').map(Number);
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const TABS = [
  ['home', '主页', 'btn-home'],
  ['assistant', '助理', 'btn-company-assistant'],
  ['meeting', '会议', 'btn-company-meeting'],
  ['ppt', 'PPT', 'btn-company-ppt'],
  ['rooms', '会议室', 'btn-company-rooms'],
  ['attendance', '考勤', 'btn-company-attendance'],
  ['forum', '帖子', 'btn-company-forum'],
  ['rules', '规则', 'btn-rules'],
  ['capabilities', '资源', 'btn-rail-capabilities'],
  ['memo', '回顾', 'btn-rail-memo'],
  ['weclaw', '员工助手', 'btn-weclaw'],
  ['teammates', '团队', 'btn-teammates'],
  ['avatar', '分身', 'btn-avatar'],
  ['community', '社区', 'btn-community'],
  ['welink', 'WeLink 黑板', 'btn-welink-blackboard'],
  ['profile', '个人', 'btn-profile'],
  ['token', 'Token', 'btn-rail-accounts'],
  ['progress', '进展', 'btn-progress'],
  ['settings', '设置', 'options-settings'],
  ['launch', '启动中心', '__launch'],
  ['group', '群聊', '__group'],
  ['session', '会话', '__session'],
];
function seed(dir, accountId) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

const MEASURE = `(() => {
  const pick = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return { id: e.id, cls: String(e.className).split(' ').slice(0, 3).join(' '), r: [r.x, r.y, r.width, r.height].map(Math.round), rad: s.borderRadius, bg: s.backgroundColor, bd: s.borderTopWidth + ' ' + s.borderTopColor, sh: s.boxShadow === 'none' ? '' : 'shadow' }; };
  const chains = {};
  for (const [x, y] of [[120, 450], [250, 450], [700, 450], [1300, 450], [700, 120]]) {
    let e = document.elementFromPoint(x, y); const chain = [];
    while (e && e !== document.body && e.id !== 'app-container') { const p = pick(e); if (p.r[2] >= 150 && p.r[3] >= 200) chain.push(p); e = e.parentElement; }
    chains[x + ',' + y] = chain.slice(-4);
  }
  const scrollers = [];
  for (const e of document.querySelectorAll('body *')) { if (!e.getClientRects().length) continue; const st = getComputedStyle(e); if (/(auto|scroll)/.test(st.overflowY) && e.scrollHeight > e.clientHeight && e.clientHeight > 150) scrollers.push((e.id || String(e.className).split(' ')[0]) + ':' + e.scrollHeight + '/' + e.clientHeight); }
  const shellIds = ['company-assistant-page','company-meeting-page','company-ppt-page','company-rooms-page','company-attendance-page','company-forum-page','weclaw-page','teammates-page','avatar-page','team-page','community-page','welink-blackboard-page','profile-page','codeagent-accounts-page','account-page','skill-plaza-page','hub-workspace','rules-panel','progress-panel','meeting-room-panel','terminal-panel'];
  const shell = shellIds.map(id => document.getElementById(id)).find(e => e && !e.hidden && e.getClientRects().length && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 600);
  const big = [];
  if (shell) for (const e of shell.querySelectorAll('*')) { if (!e.getClientRects().length) continue; const r = e.getBoundingClientRect(); if (r.width < 160 || r.height < 80) continue; const cs = getComputedStyle(e); if (cs.visibility === 'hidden' || cs.opacity === '0' || /^(absolute|fixed)$/.test(cs.position)) continue; /* 浮层、弹窗不算嵌套卡片 */ const rad = parseFloat(cs.borderTopLeftRadius) || 0; if (rad >= 12) big.push((e.id || String(e.className).split(' ')[0]) + ':' + rad + ':' + Math.round(r.width) + 'x' + Math.round(r.height)); }
  const sr = shell && shell.getBoundingClientRect();
  const sb = document.getElementById('session-sidebar'); const sidebarLeft = sb && sb.getClientRects().length && getComputedStyle(sb).visibility !== 'hidden' ? Math.round(sb.getBoundingClientRect().x) : null;
  return JSON.stringify({ sidebarLeft, chains, scrollers, docScroll: document.documentElement.scrollHeight > innerHeight + 1, shell: shell ? { id: shell.id, r: [sr.x, sr.y, sr.right, sr.bottom].map(Math.round), rad: getComputedStyle(shell).borderTopLeftRadius } : null, bigInner: big.slice(0, 12) });
})()`;

// 本来就会滚动的明细列表（主干上同样滚动），不算本改动新增：资源明细、会话列表、主页欢迎区、会话消息区；矮窗下会议室两栏。
const SCROLL_ALLOW = /^(cp-detail|session-list|home-welcome|msg-overlay)(:|$)/;
const SCROLL_ALLOW_SHORT = /^(cr-content|cr-side-b)(:|$)/;
const MAIN_FAMILY = new Set(['home', 'settings', 'launch', 'group', 'session']);
const SPLIT = new Set(['token', 'teammates']);
function verify(report) {
  report.checks = [];
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  const home = report.tabs.find(t => t.id === 'home');
  const ref = home && home.m && home.m.shell;
  check('主页主区可量', ref && ref.id === 'terminal-panel', JSON.stringify(ref));
  if (!ref) return;
  const sidebarLeft = home.m.sidebarLeft;
  const [, top, right, bottom] = ref.r;
  for (const t of report.tabs) {
    if (t.id === 'home') continue;
    if (t.error || !t.m) { check(`${t.label}：页面打开`, false, t.error || '无测量'); continue; }
    const sh = t.m.shell;
    if (!sh) { check(`${t.label}：找到外层面板`, false); continue; }
    const want = MAIN_FAMILY.has(t.id) ? ref.r : [sidebarLeft, top, right, bottom];
    check(`${t.label}：外框与主页对齐`, JSON.stringify(sh.r) === JSON.stringify(want), `${JSON.stringify(sh.r)} vs ${JSON.stringify(want)}`);
    if (SPLIT.has(t.id)) check(`${t.label}：分栏卡片与主页同圆角`, t.m.bigInner.length > 0 && t.m.bigInner.every(x => +x.split(':')[1] === parseFloat(ref.rad)), t.m.bigInner.join(' '));
    else check(`${t.label}：圆角与主页相同`, sh.rad === ref.rad, `${sh.rad} vs ${ref.rad}`);
    if (!MAIN_FAMILY.has(t.id) && !SPLIT.has(t.id)) check(`${t.label}：嵌套卡片圆角比外壳小`, t.m.bigInner.length === 0, t.m.bigInner.join(' '));
    const extra = t.m.scrollers.filter(x => !SCROLL_ALLOW.test(x) && !(VH <= 800 && SCROLL_ALLOW_SHORT.test(x)));
    check(`${t.label}：不出新的纵向滚动`, extra.length === 0 && !t.m.docScroll, extra.join(' '));
  }
  check('渲染进程无异常', report.errors.length === 0, report.errors.slice(0, 3).join(' | '));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-shell-cap-'));
  const report = { repo: REPO, theme: THEME, tabs: [], errors: [] };
  let hub;
  try {
    const work = path.join(root, 'work'), personal = path.join(root, 'personal');
    for (const dir of [work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(work, '.aiwork-root'), '');
    seed(personal, 'capture-personal');
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'shell-cap',
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'), CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') } });
    const c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.errors.push(m.params.exceptionDetails.exception?.description?.slice(0, 300) || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
    await sleep(5000);
    const wait = async (expr, label, timeout = 30000) => { let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(150); } throw Error('Timeout ' + label + (last ? ': ' + last : '')); };
    const click = async selector => {
      const xy = await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return r.width&&r.height&&(h===e||e.contains(h))?{x,y}:null})()`, selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    if (THEME === 'dark') { await c.eval(`localStorage.setItem('hub.theme','dark'); location.reload(); 1`).catch(() => {}); await sleep(9000); await c.send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: 1, mobile: false }); console.log('theme', await c.eval('document.documentElement.dataset.theme')); }
    const esc = async () => { for (let i = 0; i < 2; i++) { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(150); } };
    const only = arg('--tabs', '') ? arg('--tabs', '').split(',') : null;
    for (const [id, label, btn] of TABS) {
      if (only && !only.includes(id)) continue;
      const entry = { id, label };
      try {
        await esc();
        await c.eval(`document.getElementById('btn-home') && document.getElementById('btn-home').click()`); await sleep(600);
        if (btn === '__launch') await c.eval(`window.LaunchCenter.open('session')`);
        else if (btn === '__group') {
          await click('#home-create-group'); await wait(`document.querySelector('.mcm-dialog .mcm-create')`, 'group modal');
          await c.eval(`(()=>{const i=document.querySelector('#mcm-title-input');i.focus();i.select()})()`); await c.send('Input.insertText', { text: 'SRS 周期方案讨论' });
          await click('.mcm-dialog .mcm-create');
          await wait(`(()=>{const p=document.querySelector('#meeting-room-panel');return p&&p.offsetParent!==null&&document.querySelector('#mr-input-box')})()`, 'group chat open', 45000);
        } else if (btn === '__session') {
          const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { title: 'SRS 分档方案实现', codeagentAccount: 'personal' } })})`);
          if (!created?.id) throw Error('session not created: ' + JSON.stringify(created));
          await c.eval(`selectSession(${JSON.stringify(created.id)})`); await sleep(2500);
        }
        else if (btn === 'options-settings') { await c.eval(`document.getElementById('btn-options').click()`); await sleep(300); await c.eval(`document.getElementById('options-settings').click()`); }
        else {
          const ok = await c.eval(`(() => { const b = document.getElementById(${JSON.stringify(btn)}); if (!b) return 'missing'; b.click(); return 'ok'; })()`);
          entry.click = ok;
        }
        await sleep(2200);
        const s = await c.send('Page.captureScreenshot', { format: 'png' });
        entry.file = `${id}.png`;
        fs.writeFileSync(path.join(OUT, entry.file), Buffer.from(s.data, 'base64'));
        entry.m = JSON.parse(await c.eval(MEASURE));
      } catch (e) { entry.error = e.message; }
      report.tabs.push(entry);
      console.log(id, entry.error || entry.click || '', JSON.stringify(entry.m && entry.m.scrollers));
    }
    verify(report);
  } finally {
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    if (hub) await gracefulQuit(hub).catch(e => console.error('quit', e.message));
  }
  const failed = report.checks.filter(x => !x.ok);
  console.log(failed.length ? `FAIL ${failed.length}/${report.checks.length}` : `PASS ${report.checks.length} checks`);
  if (failed.length) process.exitCode = 1;
})().catch(e => { console.error(e.stack); process.exitCode = 1; });
