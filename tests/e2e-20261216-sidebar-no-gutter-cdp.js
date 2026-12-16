'use strict';
// 侧栏左侧空列（2026-12-16）：隔离 Hub（隐藏窗口、独立数据目录、独立 CDP 端口），只在渲染层造样例会话，不起 CLI、不调模型。
// 经典卡片风格（HUB-H 默认）× 1440 / 1280 宽 × 浅色 / 深色，核对：
//   ① 没有子项的行：图标离行左缘 ≤ 8 px（旧版 26 px，空出一条列）；一级行标题左缘差 ≤ 2 px；
//   ② 带子项的行：折叠键排在标题后（不占行首、不盖图标）；点折叠键能收起 / 展开；群聊成员头像照常可点、直达成员会话；
//   ③ 键盘：焦点落到折叠键上时它可见，回车能切换；aria-expanded / aria-label 都还在；
//   ④ 收起的负责人、群聊在标题后写「+N」，展开后不写；
//   ⑤ 群聊叠放图标不超出 26 px 图标位。
// 用法：node tests/e2e-20261216-sidebar-no-gutter-cdp.js [--out <目录>] [--repo <代码目录>] [--baseline] [--tag 名] [--widths 1440,1280]
//   --baseline 只量和截图、不判定（量旧代码用）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const REPO = path.resolve(arg('--repo') || path.join(__dirname, '..'));
const { launchIsolatedHub, gracefulQuit } = require(path.join(__dirname, 'helpers', 'hub-launcher'));
const { connectFirstPage } = require(path.join(__dirname, 'helpers', 'cdp-client'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const BASELINE = process.argv.includes('--baseline');
const TAG = arg('--tag') || (BASELINE ? 'before' : 'after');
const outDir = path.resolve(arg('--out') || path.join(REPO, 'artifacts', '20261216-sidebar-no-gutter'));
const WIDTHS = (arg('--widths') || '1440,1280').split(',').map(Number);
const H = 900;

const FIXTURE = `(async () => {
  const NOW = Date.now(), MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const list = [
    { id: 'fx-a', title: '你好', lastMessageTime: NOW - 1 * MIN },
    { id: 'fx-b', title: '新会话 2', lastMessageTime: NOW - 3 * DAY },
    { id: 'fx-long', title: '是运行在什么 harness 里面的，请把完整的运行环境和权限模式都列出来', lastMessageTime: NOW - 5 * MIN },
    { id: 'fx-lead', title: '组成一个大概5个人的小队检查磁盘', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-tm1', title: '01-系统盘', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-tm2', title: '02-AppDataLocal', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-lead2', title: '测试一下', lastMessageTime: NOW - 3 * MIN },
    { id: 'fx-tn1', title: '成员甲', lastMessageTime: NOW - 3 * MIN },
    { id: 'gm-1', title: '成员 1 · 群聊', meetingId: 'fx-gc1', autoTitleGenerated: true, lastMessageTime: NOW - 2 * MIN },
    { id: 'gm-2', title: '成员 2 · 群聊', meetingId: 'fx-gc1', autoTitleGenerated: true, kind: 'codex', lastMessageTime: NOW - 2 * MIN },
    { id: 'fx-c', title: '我现在是什么权限模式', lastMessageTime: NOW - 9 * MIN },
    { id: 'fx-pin', title: '置顶的周报', pinned: true, lastMessageTime: NOW - 30 * MIN },
    { id: 'fx-unread', title: '有新回复的会话', unreadCount: 1, replyReadyText: '新回复', lastMessageTime: NOW - 11 * MIN },
  ];
  for (const s of list) sessions.set(s.id, { kind: 'claude', status: 'idle', createdAt: NOW - 7 * DAY, ...s });
  meetings['fx-gc1'] = { id: 'fx-gc1', title: '再次测试', userRenamed: true, groupChat: true, status: 'idle', subSessions: ['gm-1', 'gm-2'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }], participants: ['gm-1', 'gm-2'], createdAt: NOW - DAY, lastMessageTime: NOW - 2 * MIN };
  const ipc = require('electron').ipcRenderer;
  ipc.emit('team:changed', {}, { leadSid: 'fx-lead', team: { leadSid: 'fx-lead', plans: [],
    members: [{ sid: 'fx-tm1', memberId: 'm1', status: 'idle', role: '系统盘' }, { sid: 'fx-tm2', memberId: 'm2', status: 'idle', role: 'AppData' }] } });
  ipc.emit('team:changed', {}, { leadSid: 'fx-lead2', team: { leadSid: 'fx-lead2', plans: [],
    members: [{ sid: 'fx-tn1', memberId: 'm1', status: 'idle', role: '甲' }] } });
  window.__teamUi?.setCollapsed?.('fx-lead', false);
  window.__teamUi?.setCollapsed?.('fx-lead2', true);
  renderSessionSurfacesNow();
  return 1;
})()`;

const ROW = id => `document.querySelector('#session-list .session-item[data-session-id="${id}"], #session-list .session-item[data-meeting-id="${id}"]')`;
const MEASURE = `(() => {
  const vis = e => e && e.getClientRects().length && e.getBoundingClientRect().width > 0;
  return [...document.querySelectorAll('#session-list .session-item.slim')].filter(vis).map(row => {
    const id = row.dataset.sessionId || row.dataset.meetingId || '';
    const icon = row.querySelector(':scope > :is(.sl-kind, .sl-group-logos), :scope > .sl-line1 > :is(.sl-kind, .sl-group-logos)');
    const glyphs = icon ? (icon.matches('.sl-group-logos') ? [...icon.querySelectorAll('.sl-kind')] : [icon]).filter(vis).map(e => e.getBoundingClientRect()) : [];
    const t = row.querySelector('.sl-title'), car = row.querySelector('.s2-car'), more = row.querySelector('.s2-more');
    const rr = row.getBoundingClientRect(), tr = t ? t.getBoundingClientRect() : null;
    return { id, child: row.classList.contains('child') || !!row.closest('.sidebar-group-children'), rowLeft: rr.left,
      iconLeft: glyphs.length ? Math.min(...glyphs.map(g => g.left)) : null, iconRight: glyphs.length ? Math.max(...glyphs.map(g => g.right)) : null,
      slotLeft: icon ? icon.getBoundingClientRect().left : null, slotRight: icon ? icon.getBoundingClientRect().right : null,
      titleLeft: tr ? tr.left : null, titleWidth: tr ? Math.round(tr.width) : null, titleOverflow: t ? t.scrollWidth > t.clientWidth + 1 : null,
      hasCar: !!car, carLeft: car ? car.getBoundingClientRect().left : null, carOpacity: car ? getComputedStyle(car).opacity : null, more: more ? more.textContent : '' };
  });
})()`;

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const report = { tag: TAG, repo: REPO, checks: [], shots: [], measures: {}, startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${BASELINE ? 'INFO' : ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-no-gutter-'));
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'no-gutter-' + TAG,
      extraEnv: { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_CARD_STYLE: 'classic' } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    const until = async (expr, label, ms = 30000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await c.eval(expr).catch(() => null); if (v) return v; await sleep(200); } throw Error('timeout: ' + label); };
    await until('!!window.__hubE2E && typeof renderSessionList==="function"', 'renderer ready', 60000);
    await c.eval(FIXTURE);
    await until(`!!${ROW('fx-gc1')}`, 'fixture rows');
    const setSize = async W => { await c.eval(`(()=>{try{window.resizeTo(${W + 16},${H + 39})}catch(e){}return 1})()`); for (let i = 0; i < 6 && !(await c.eval(`innerWidth===${W}&&innerHeight===${H}`)); i++) { await c.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false }); await sleep(400); } };
    const capture = async (params, file) => { for (let i = 0; i < 3; i++) { try { const r = await c.send('Page.captureScreenshot', params, { timeoutMs: 45000 }); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); report.shots.push(file); return true; } catch (e) { console.log('截图重试', i + 1, e.message); } } return false; };
    const center = async sel => c.eval(`(()=>{const e=${sel};if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    const mouse = async (x, y, type = 'mouseMoved') => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    const away = async W => { await mouse(W - 60, H - 30); await sleep(250); };
    for (let i = 0; i < 2; i++) { await c.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 45000 }).catch(() => null); await sleep(500); }

    for (const W of WIDTHS) for (const theme of ['light', 'dark']) {
      const key = `${W}-${theme}`;
      await setSize(W);
      await c.eval(`document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});window.__teamUi?.setCollapsed?.('fx-lead2', true);renderSessionSurfacesNow();1`);
      await sleep(700); await away(W);
      check(`${key}：视口 ${W}×${H}`, await c.eval(`innerWidth===${W}&&innerHeight===${H}`), await c.eval('innerWidth+"×"+innerHeight'));
      const rows = await c.eval(MEASURE); report.measures[key] = rows;
      const top = rows.filter(r => !r.child && r.titleLeft != null);
      const plain = top.filter(r => !r.hasCar && r.iconLeft != null);
      const gaps = plain.map(r => +(r.iconLeft - r.rowLeft).toFixed(1));
      check(`${key}：没有子项的行图标离行左缘 ≤ 8 px（不留空列）`, gaps.length > 0 && gaps.every(g => g <= 8), `${gaps.join(' / ')} px`);
      const lefts = top.map(r => r.titleLeft), spread = Math.max(...lefts) - Math.min(...lefts);
      check(`${key}：一级行标题左缘差 ≤ 2 px`, spread <= 2, `差 ${spread.toFixed(1)} px`);
      const withCar = top.filter(r => r.hasCar);
      check(`${key}：带子项的行折叠键在标题后、看得见`, withCar.length >= 3 && withCar.every(r => r.carOpacity === '1' && r.carLeft > r.titleLeft), withCar.map(r => r.id + ':' + Math.round(r.carLeft) + '>' + Math.round(r.titleLeft)).join(' '));
      const g = rows.find(r => r.id === 'fx-gc1');
      check(`${key}：群聊叠放图标不超出图标位`, !!g && g.iconLeft >= g.slotLeft - 0.5 && g.iconRight <= g.slotRight + 0.5, g ? `${g.iconLeft.toFixed(1)}–${g.iconRight.toFixed(1)} / 位 ${g.slotLeft.toFixed(1)}–${g.slotRight.toFixed(1)}` : '');
      const lead2 = rows.find(r => r.id === 'fx-lead2'), lead = rows.find(r => r.id === 'fx-lead');
      check(`${key}：收起的负责人标题后写「+1」，展开的不写`, lead2?.more === '+1' && lead?.more === '', `收起=${lead2?.more} 展开=${lead?.more}`);
      // 整侧栏截图（悬停在「测试一下」上，展示折叠键出现的样子）
      const p = await center(ROW('fx-lead2') + `?.querySelector('.sl-title')`);
      if (p) { await mouse(p.x, p.y); await sleep(350); }
      const sb = await c.eval(`(()=>{const r=document.querySelector('#session-sidebar').getBoundingClientRect();return {x:Math.round(r.left),w:Math.round(r.width)}})()`);
      await capture({ format: 'png', clip: { x: sb.x, y: 0, width: Math.min(sb.w + 8, 600), height: H, scale: 2 } }, path.join(outDir, `20261216-sidebar-no-gutter-${TAG}-${key}.png`));
      await away(W);
    }

    if (!BASELINE) {
      const W = WIDTHS[0];
      await setSize(W);
      await c.eval(`document.documentElement.setAttribute('data-theme','light');window.__teamUi?.setCollapsed?.('fx-lead2', true);renderSessionSurfacesNow();1`); await sleep(600);
      // ② 群聊成员头像：点了直达该成员会话（审查 P1-1 回归：折叠键不能盖住它）
      const av = await center(ROW('fx-gc1') + `?.querySelector('.sl-group-logos [data-sub-id]')`);
      const avId = await c.eval(`${ROW('fx-gc1')}?.querySelector('.sl-group-logos [data-sub-id]')?.getAttribute('data-sub-id')||''`);
      if (av) { await mouse(av.x, av.y, 'mousePressed'); await mouse(av.x, av.y, 'mouseReleased'); await sleep(900); }
      const act = await c.eval('(typeof activeSessionId!=="undefined"&&activeSessionId)||""');
      check('群聊成员头像照常可点、直达成员会话', !!av && !!avId && act === avId, `头像=${avId} 当前=${act}`);
      await away(W);
      // 点折叠键展开
      const b = await center(ROW('fx-lead2') + `?.querySelector('.s2-car button')`);
      await mouse(b.x, b.y, 'mousePressed'); await mouse(b.x, b.y, 'mouseReleased'); await sleep(700);
      const afterOpen = await c.eval(`(()=>{const r=${ROW('fx-lead2')};return {exp:r.querySelector('.s2-car button')?.getAttribute('aria-expanded'),kid:[...document.querySelectorAll('#session-list .session-item[data-session-id="fx-tn1"]')].some(e=>e.getClientRects().length>0),more:r.querySelector('.s2-more')?.textContent||''}})()`);
      check('点折叠键展开：成员行出现、「+N」消失', afterOpen.exp === 'true' && afterOpen.kid && afterOpen.more === '', JSON.stringify(afterOpen));
      await away(W);
      // ③ 键盘：先按一下键盘让焦点走键盘模式，再把焦点给折叠键，回车收起
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
      await c.eval(`${ROW('fx-lead2')}.querySelector('.s2-car button').focus();1`); await sleep(250);
      const kb = await c.eval(`(()=>{const r=${ROW('fx-lead2')};const b=r.querySelector('.s2-car button');return {focused:document.activeElement===b,fv:b.matches(':focus-visible'),op:getComputedStyle(r.querySelector('.s2-car')).opacity,label:b.getAttribute('aria-label')}})()`);
      check('键盘聚焦：折叠键可见、无障碍标签还在', kb.focused && kb.op === '1' && /成员/.test(kb.label || ''), JSON.stringify(kb));
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); await sleep(700);
      const kb2 = await c.eval(`(()=>{const r=${ROW('fx-lead2')};return {exp:r.querySelector('.s2-car button')?.getAttribute('aria-expanded'),kid:[...document.querySelectorAll('#session-list .session-item[data-session-id="fx-tn1"]')].some(e=>e.getClientRects().length>0),more:r.querySelector('.s2-more')?.textContent||''}})()`);
      check('回车收起：成员行藏起、「+1」回来', kb2.exp === 'false' && !kb2.kid && kb2.more === '+1', JSON.stringify(kb2));
      // 群聊：点折叠键收起后写「+2」
      await c.eval('document.activeElement?.blur?.();1');
      const gp = await center(ROW('fx-gc1') + `?.querySelector('.sl-title')`); await mouse(gp.x, gp.y); await sleep(300);
      const gb = await center(ROW('fx-gc1') + `?.querySelector('.s2-car button')`);
      const gBefore = await c.eval(`${ROW('fx-gc1')}.querySelector('.s2-car button').getAttribute('aria-expanded')`);
      await mouse(gb.x, gb.y, 'mousePressed'); await mouse(gb.x, gb.y, 'mouseReleased'); await sleep(700);
      const g2 = await c.eval(`(()=>{const r=${ROW('fx-gc1')};return {exp:r.querySelector('.s2-car button')?.getAttribute('aria-expanded'),more:r.querySelector('.s2-more')?.textContent||''}})()`);
      // 当前选中的是群聊成员时，收起后它仍显示在群聊下面，「+N」只数真正藏起来的（审查 P1-3）
      const wantMore = '+' + (2 - (await c.eval(`['gm-1','gm-2'].includes(activeSessionId)`) ? 1 : 0));
      check(`群聊折叠键能切换，收起时写「${wantMore}」`, g2.exp !== gBefore && (g2.exp === 'false' ? g2.more === wantMore : g2.more === ''), `点前=${gBefore} ${JSON.stringify(g2)}`);
      if (g2.exp === 'true') { const gb2 = await center(ROW('fx-gc1') + `?.querySelector('.s2-car button')`); await mouse(gb2.x, gb2.y, 'mousePressed'); await mouse(gb2.x, gb2.y, 'mouseReleased'); await sleep(700);
        const g3 = await c.eval(`${ROW('fx-gc1')}.querySelector('.s2-more')?.textContent||''`); check(`群聊收起后写「${wantMore}」（当前成员仍显示，不计入）`, g3 === wantMore, g3); }
    }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 隔离实例退出失败不影响结论 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录清不掉留给系统 */ }
  }
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, `20261216-sidebar-no-gutter-${TAG}.json`), JSON.stringify(report, null, 2));
  const fails = report.checks.filter(x => !x.ok);
  console.log(`${TAG}: ${report.checks.length - fails.length}/${report.checks.length} 项过`);
  if (!BASELINE && fails.length) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
