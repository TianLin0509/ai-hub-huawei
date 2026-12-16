'use strict';
// 会话侧栏标题对齐与不吞字（2026-12-14）：隔离 Hub（隐藏窗口、独立数据目录、独立 CDP 端口），只在渲染层造样例会话，不起 CLI、不调模型。
// 核对（经典、清爽两种卡片风格 × S2 单行侧栏）：
//   ① 所有一级行（普通会话、负责人、群聊；带不带折叠键）标题左边缘差 ≤2 px；
//   ② 折叠键与标题间距 ≤8 px（不再隔着一段空白）；
//   ③ 子会话比一级行多缩进 12–20 px；
//   ④ 标题首字可见（首字中心点命中标题本身，没被别的元素盖住、没被裁到左边外面）；长标题只在末尾省略。
// 用法：node tests/e2e-20261214-sidebar-title-align-cdp.js [--out <目录>] [--baseline] [--exe <安装包 exe>] [--styles classic,clean] [--tag 名]
//   --baseline 只量和截图，不判定；--repo <另一份代码目录> 用同一份探针量旧代码。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(process.argv.includes('--repo') ? process.argv[process.argv.indexOf('--repo') + 1] : path.join(__dirname, '..'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const BASELINE = process.argv.includes('--baseline');
// --exe <安装目录里的 AI HUB-Huawei.exe>：对安装包跑（绿区验收用），不给就跑源码。
// --pkg-dir <解压后的安装目录>：自动找里面的主程序 exe（同 smoke-meeting-card-pkg.js 的约定）。
const pkgExe = dir => { const n = fs.readdirSync(dir).filter(x => /\.exe$/i.test(x) && !/uninstall|elevate|crashpad/i.test(x)).find(x => /hub/i.test(x)); return n ? path.join(dir, n) : ''; };
const EXE = arg('--exe') ? path.resolve(arg('--exe')) : arg('--pkg-dir') ? pkgExe(path.resolve(arg('--pkg-dir'))) : '';
if (arg('--pkg-dir') && !EXE) { console.error('安装目录里没找到主程序 exe：' + arg('--pkg-dir')); process.exit(2); }
const TAG = arg('--tag') || (BASELINE ? 'before' : 'after');
const outDir = path.resolve(arg('--out') || path.join(REPO, 'artifacts', '20261214-sidebar-title-align'));

const FIXTURE = `(async () => {
  const NOW = Date.now(), MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const list = [
    { id: 'fx-a', title: '你好', lastMessageTime: NOW - 1 * MIN },
    { id: 'fx-b', title: '新会话 2', lastMessageTime: NOW - 3 * DAY },
    { id: 'fx-long', title: '是运行在什么 harness 里面的，请把完整的运行环境和权限模式都列出来', lastMessageTime: NOW - 5 * MIN },
    { id: 'fx-lead', title: '组成一个大概5个人的小队检查磁盘', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-tm1', title: '01-系统盘', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-tm2', title: '02-AppDataLocal', lastMessageTime: NOW - 4 * MIN },
    { id: 'fx-lead2', title: '测试一下', lastMessageTime: NOW - 6 * MIN },
    { id: 'fx-tn1', title: '成员甲', lastMessageTime: NOW - 6 * MIN },
    { id: 'gm-1', title: '成员 1 · 群聊', meetingId: 'fx-gc1', autoTitleGenerated: true, lastMessageTime: NOW - 2 * MIN },
    { id: 'gm-2', title: '成员 2 · 群聊', meetingId: 'fx-gc1', autoTitleGenerated: true, kind: 'codex', lastMessageTime: NOW - 2 * MIN },
    { id: 'gm-3', title: '成员 1 · 群聊', meetingId: 'fx-gc2', autoTitleGenerated: true, lastMessageTime: NOW - 7 * MIN },
    { id: 'gm-4', title: '成员 2 · 群聊', meetingId: 'fx-gc2', autoTitleGenerated: true, kind: 'gemini', lastMessageTime: NOW - 7 * MIN },
    { id: 'fx-c', title: '我现在是什么权限模式', lastMessageTime: NOW - 9 * MIN },
    // 审查补样：置顶行（S2 会把置顶行的 logo 强行显示）、未读行（行尾蓝点要常显）
    { id: 'fx-pin', title: '置顶的周报', pinned: true, lastMessageTime: NOW - 30 * MIN },
    { id: 'fx-unread', title: '有新回复的会话', unreadCount: 1, replyReadyText: '新回复', lastMessageTime: NOW - 11 * MIN },
  ];
  for (const s of list) sessions.set(s.id, { kind: 'claude', status: 'idle', createdAt: NOW - 7 * DAY, ...s });
  // 换号的会话：本机有第 2 个 Claude 订阅账号时，让「我现在是什么权限模式」用它（行尾该写「2」）。
  try { const rows = accountSnapshotForRender().accounts?.claude || []; if (rows[1]) { sessions.get('fx-c').claudeProfile = rows[1].profileId; window.__e2eSecondAcct = true; } } catch { /* 拿不到号表就只测默认号 */ }
  meetings['fx-gc1'] = { id: 'fx-gc1', title: '再次测试', userRenamed: true, groupChat: true, status: 'idle', subSessions: ['gm-1', 'gm-2'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }], participants: ['gm-1', 'gm-2'], createdAt: NOW - DAY, lastMessageTime: NOW - 2 * MIN };
  meetings['fx-gc2'] = { id: 'fx-gc2', title: '你们好', userRenamed: true, groupChat: true, status: 'idle', subSessions: ['gm-3', 'gm-4'],
    slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }], participants: ['gm-3', 'gm-4'], createdAt: NOW - DAY, lastMessageTime: NOW - 7 * MIN };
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

// 量每一行：标题左缘、折叠键右缘、首字是否可见、末尾是否省略。
const MEASURE = `(() => {
  const vis = e => e && e.getClientRects().length;
  const rows = [...document.querySelectorAll('#session-list .session-item.slim')].filter(vis);
  return rows.map(row => {
    const id = row.dataset.sessionId || row.dataset.meetingId || '';
    const t = row.querySelector('.sl-title'); if (!t || !vis(t)) return { id, noTitle: true };
    const tr = t.getBoundingClientRect();
    const car = row.querySelector('.s2-car, .team-collapse-toggle');
    // 行首第一个看得见的内容（logo 或标题），不算折叠键
    const line = row.querySelector(':scope > .sl-line1') || row;
    const lead = [...line.children].find(e => !e.matches('.s2-car, .team-collapse-toggle') && e.getClientRects().length && e.getBoundingClientRect().width > 0 && [...e.querySelectorAll('*')].concat(e).some(x => x.getClientRects().length && x.getBoundingClientRect().width > 0 && getComputedStyle(x).visibility !== 'hidden' && (x.children.length === 0 || x === t)));
    const leadLeft = lead ? Math.round(Math.min(...[lead, ...lead.querySelectorAll('*')].filter(x => x.getClientRects().length && x.getBoundingClientRect().width > 0 && (x.children.length === 0 || x === t)).map(x => x.getBoundingClientRect().left)) * 10) / 10 : null;
    const cr = car && vis(car) ? car.getBoundingClientRect() : null;
    // 首字：标题里第一个非空文字节点的第一个字符
    const walker = document.createTreeWalker(t, NodeFilter.SHOW_TEXT, { acceptNode: n => n.nodeValue.trim() ? 1 : 3 });
    const tn = walker.nextNode(); let first = null;
    if (tn) { const i = tn.nodeValue.search(/\\S/); const r = document.createRange(); r.setStart(tn, i); r.setEnd(tn, i + 1); const b = r.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      first = { ch: tn.nodeValue[i], left: Math.round(b.left * 10) / 10, inside: b.left >= tr.left - 0.5, hitTitle: !!hit && (hit === t || t.contains(hit)), hit: hit ? (hit.className || hit.tagName) : null }; }
    return { id, child: row.classList.contains('child') || !!row.closest('.sidebar-group-children'), meeting: row.classList.contains('meeting'),
      parts: [...line.children].map(e => { const r = e.getBoundingClientRect(); return (e.className || e.tagName).toString().split(' ')[0] + ':' + Math.round(r.left) + '+' + Math.round(r.width); }).join(' '), text: t.textContent.trim(), leadLeft, titleLeft: Math.round(tr.left * 10) / 10, titleRight: Math.round(tr.right), rowRight: Math.round(row.getBoundingClientRect().right), plainTime: !!row.querySelector('.sl-time.s2-slot:not([data-slot])'), hasTail: !!row.querySelector('.s2-tags, .sl-pin, .tree-rollup, .s2-more, .s2-acct:not([data-default])'), acctW: (() => { const e = row.querySelector('.s2-acct'); return e && e.getClientRects().length ? Math.round(e.getBoundingClientRect().width) + 6 : 0; })(), caretRight: cr ? Math.round(cr.right * 10) / 10 : null,
      caretLeft: cr ? Math.round(cr.left * 10) / 10 : null, rowLeft: Math.round(row.getBoundingClientRect().left), h: Math.round(row.getBoundingClientRect().height),
      ellipsis: getComputedStyle(t).textOverflow, overflow: t.scrollWidth > t.clientWidth + 1, first };
  });
})()`;

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const report = { tag: TAG, checks: [], shots: [], measures: {}, startedAt: new Date().toISOString() };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${BASELINE ? 'INFO' : ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
  for (const style of (arg('--styles') || 'classic,clean').split(',')) {
  let hub, c;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sidebar-align-'));
  try {
    hub = await launchIsolatedHub({ ...(EXE ? { executablePath: EXE, entryPath: path.dirname(EXE), cwd: path.dirname(EXE) } : { entryPath: REPO, cwd: REPO }), dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden', label: 'sidebar-align-' + style,
      extraEnv: { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_CARD_STYLE: style } });
    c = await connectFirstPage(hub, null, { waitMainMs: 60000 });
    const until = async (expr, label, ms = 30000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await c.eval(expr).catch(() => null); if (v) return v; await sleep(200); } throw Error('timeout: ' + label); };
    await until('!!window.__hubE2E && typeof renderSessionList==="function" && !!window.__hubCardViewStyle', 'renderer ready', 60000);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.eval(FIXTURE);
    await until(`!!document.querySelector('#session-list [data-meeting-id="fx-gc1"]')`, 'fixture rows');
    const capture = async (params, file) => { for (let i = 0; i < 3; i++) { try { await c.eval('document.body.style.outline=document.body.style.outline?"":"0px solid transparent";1'); const r = await c.send('Page.captureScreenshot', params, { timeoutMs: 45000 }); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); report.shots.push(file); return true; } catch (e) { console.log('截图重试', i + 1, e.message); } } report.shotFailures = (report.shotFailures || 0) + 1; return false; };
    // 真窗口也调成 1440×900 内容区（只用视口覆盖时，隐藏窗口偶尔仍按原 1280×800 出帧，截图内容被缩放）。
    console.log('窗口外框', await c.eval(`(()=>{const a=[outerWidth,outerHeight,innerWidth,innerHeight];try{window.resizeTo(1456,939)}catch(e){}return JSON.stringify(a)})()`)); await sleep(800); console.log('调后', await c.eval('JSON.stringify([outerWidth,outerHeight])'));
    // 隐藏窗口刚起来的头一两帧偶尔还按 1280×800 画（截图里内容被缩放）：先空截两张、等一秒再开始量和截。
    for (let i = 0; i < 2; i++) { await c.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 45000 }).catch(() => null); await sleep(600); }
    check(`${style}：卡片风格生效`, await c.eval('window.__hubCardViewStyle.get()') === style);
      for (const sel of [null, 'fx-a']) {
        if (sel) { await c.eval(`(()=>{const e=document.querySelector('#session-list .session-item[data-session-id="${sel}"]');e&&e.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));e&&e.dispatchEvent(new MouseEvent('pointerup',{bubbles:true}));e&&e.click();return 1})()`); }
        // 满载时视口覆盖偶尔没落实（页面停在 1280×800）：每轮先核对视口，不对就重设。
        for (let i = 0; i < 5 && !(await c.eval('innerWidth===1440&&innerHeight===900')); i++) { await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(500); }
        check(`${style}${sel ? '-selected' : ''}：视口 1440×900`, await c.eval('innerWidth===1440&&innerHeight===900'), await c.eval('innerWidth+"×"+innerHeight'));
        await c.eval('renderSessionSurfacesNow();1'); await sleep(500);
        await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1300, y: 860 }); await sleep(300);
        const rows = await c.eval(MEASURE);
        const key = `${style}${sel ? '-selected' : ''}`;
        report.measures[key] = rows;
        const sb = await c.eval(`(()=>{const r=document.querySelector('#session-sidebar').getBoundingClientRect();return {x:Math.round(r.left),w:Math.round(r.width),h:Math.round(r.height)}})()`);
        // 隐藏窗口在本机满载时偶尔截不到图：换一帧重试，仍不行就记下来（量数照判），不让截图拖垮判定。
        const guideX = Math.min(...rows.filter(r => !r.noTitle && !r.child).map(r => r.titleLeft));
        const kidX = Math.min(...rows.filter(r => !r.noTitle && r.child).map(r => r.leadLeft));
        await c.eval(`(()=>{for(const [x,color,label,b] of [[${guideX},'#16a34a','一级标题',60],[${kidX},'#2563eb','子会话',76]]){const d=document.createElement('div');d.className='e2e-guide';d.style.cssText='position:fixed;top:0;bottom:0;width:0;border-left:1px dashed '+color+';left:'+x+'px;z-index:99999;pointer-events:none';const t=document.createElement('span');t.textContent=label+' '+Math.round(x);t.style.cssText='position:absolute;bottom:'+b+'px;left:2px;font:10px sans-serif;color:'+color+';white-space:nowrap';d.appendChild(t);document.body.appendChild(d)}return 1})()`);
        await capture({ format: 'png', clip: { x: sb.x, y: 0, width: Math.min(sb.w + 40, 600), height: 900, scale: 2 } }, path.join(outDir, `20261214-sidebar-align-${TAG}-${key}-1440x900.png`));
        await c.eval(`document.querySelectorAll('.e2e-guide').forEach(e=>e.remove());1`);
        await capture({ format: 'png' }, path.join(outDir, `20261214-sidebar-align-${TAG}-${key}-full-1440x900.png`));
        const top = rows.filter(r => !r.noTitle && !r.child);
        const lefts = top.map(r => r.titleLeft);
        const spread = Math.max(...lefts) - Math.min(...lefts);
        check(`${key}：一级行标题左缘差 ≤2 px`, spread <= 2, `差 ${spread.toFixed(1)} px（${top.map(r => r.text.slice(0, 6) + '@' + r.titleLeft).join('，')}）`);
        // 清爽不画 logo：折叠键直接挨着标题（4–8 px）；经典行首是 logo，折叠键到 logo（含 logo 自带 4px 留白）≤10 px。
        const carGaps = top.filter(r => r.caretRight != null).map(r => +(r.leadLeft - r.caretRight).toFixed(1));
        if (style === 'clean') check(`${key}：折叠键到紧随内容 4–6 px`, carGaps.length > 0 && carGaps.every(g => g >= 4 && g <= 6), `间距 ${carGaps.join(' / ')} px`);
        // 经典：2026-12-16 起折叠键不占行首一列，排到标题后面，所以改核「折叠键在标题左缘之后」。
        else { const pos = top.filter(r => r.caretLeft != null).map(r => [r.id, r.caretLeft, r.titleLeft]);
          check(`${key}：折叠键在标题后面（行首不另占一列）`, pos.length > 0 && pos.every(([, l, t]) => l > t), JSON.stringify(pos)); }
        const kids = rows.filter(r => !r.noTitle && r.child);
        const base = Math.min(...top.map(r => r.leadLeft));
        const kidIndent = kids.map(r => +(r.leadLeft - base).toFixed(1));
        check(`${key}：子会话行首（编号或 logo）比一级行首多缩进 12–20 px`, kids.length > 0 && kidIndent.every(d => d >= 12 && d <= 20), `缩进 ${kidIndent.join(' / ')} px`);
        // 子会话标题文字本身的位置（编号后面）另记一笔，便于对照；不判定。
        report.measures[key + '-childTitleIndent'] = kids.map(r => +(r.titleLeft - Math.min(...lefts)).toFixed(1));
        const bad = rows.filter(r => !r.noTitle && (!r.first || !r.first.inside || !r.first.hitTitle));
        check(`${key}：标题首字都看得见`, bad.length === 0, bad.map(r => `${r.text}(${JSON.stringify(r.first)})`).join('；'));
        check(`${key}：置顶行、未读行也在对齐样本里`, ['fx-pin', 'fx-unread'].every(id => top.some(r => r.id === id)), top.map(r => r.id).join(','));
        if (style === 'clean') {
          const un = await c.eval(`(()=>{const r=document.querySelector('#session-list .session-item[data-session-id="fx-unread"] .sl-time');return r?{slot:r.dataset.slot||'',op:getComputedStyle(r).opacity}:null})()`);
          check(`${key}：未读行行尾常显`, !!un && un.slot === 'unread' && un.op === '1', JSON.stringify(un));
          const pinKind = await c.eval(`(()=>{const k=document.querySelector('#session-list .session-item[data-session-id="fx-pin"] .sl-kind');return k?getComputedStyle(k).display:'none'})()`);
          check(`${key}：置顶行不露 logo`, pinKind === 'none', pinKind);
          // logo 右下角的账号角标（订阅账号 1/2 等）清爽下不画 logo，改在行尾小号常显，不能跟着消失（总负责人 #1574）。群聊行是多个成员各自的号，悬停卡片里看，不计入。
          const acct = await c.eval(`(()=>{const rows=[...document.querySelectorAll('#session-list .session-item.s2-row')].filter(e=>e.getClientRects().length);
            const withAcct=rows.filter(r=>!r.classList.contains('meeting')&&r.querySelector('.sl-kind[data-account]'));
            const shown=a=>a&&a.getClientRects().length&&getComputedStyle(a).visibility!=='hidden';const peek=r=>{const a=r.querySelector('.s2-acct');return !!a&&!!a.title};
            return {n:withAcct.length,ok:withAcct.filter(r=>{const a=r.querySelector('.s2-acct');const same=a&&a.textContent===r.querySelector('.sl-kind[data-account]').dataset.account;return same&&(a.dataset.default?!shown(a):shown(a))&&peek(r)}).length,shownN:withAcct.filter(r=>shown(r.querySelector('.s2-acct'))).length,sample:withAcct[0]?withAcct[0].querySelector('.s2-acct')?.title||'':''}})()`);
          const c2 = await c.eval(`(()=>{if(!window.__e2eSecondAcct)return 'skip';const a=document.querySelector('#session-list .session-item[data-session-id="fx-c"] .s2-acct');return a&&a.getClientRects().length&&getComputedStyle(a).visibility!=='hidden'?a.textContent:'hidden'})()`);
          check(`${key}：换了号的会话行尾写号`, c2 === 'skip' || c2 === '2', c2 === 'skip' ? '本机只有一个订阅账号，跳过' : '行尾 ' + c2);
          check(`${key}：账号角标保留（默认第 1 个订阅号不写，其余在行尾，全文都在悬停说明里）`, acct.n === acct.ok, `有角标 ${acct.n} 行，核对通过 ${acct.ok} 行，行尾常显 ${acct.shownN} 行（${acct.sample}）`);
        }
        const long = rows.find(r => r.id === 'fx-long');
        check(`${key}：长标题末尾省略`, !!long && long.ellipsis === 'ellipsis' && long.overflow && long.first?.ch === '是', long ? `${long.ellipsis} 溢出=${long.overflow} 首字=${long.first?.ch}` : '没找到');
        if (style === 'clean') {
          // 清爽：平时不显示的相对时间不占位，标题能写到行尾（右侧只留行内边距）；一级行高 28。
          // 行尾有置顶钉 / 标签的行按设计不浮动时间（免得盖住），不计入。
          const plain = top.filter(r => r.plainTime && !r.hasTail);
          // 行尾的账号小号（及它前面的 6px 间距）照常占位，不算空白。
          const gaps = plain.map(r => r.rowRight - r.titleRight - r.acctW);
          check(`${key}：行尾隐藏时间不再占位（标题右缘距行右缘 ≤10 px）`, plain.length > 0 && gaps.every(g => g <= 10), `距离 ${[...new Set(gaps)].join(' / ')} px`);
          const hs = [...new Set(top.map(r => r.h))];
          check(`${key}：一级行高 28 px`, hs.every(h => h === 28), `行高 ${hs.join(' / ')}`);
        }
      }
      // 两行的行（选中且有进展、打开会话详情）：标题仍与一级行同位、第二行不被裁（审查 P1）。进展用页面内桩给，只在本测试页面里。
      if (style === 'clean') {
        await c.eval(`(()=>{const orig=window.__progressBadgeFor;window.__progressBadgeFor=id=>(id==='fx-a'||id==='fx-lead')?{html:'',tip:'进展',cls:'run',label:'进行中',line:'正在整理第二部分的对比数据，预计十分钟',ghost:false,ask:''}:(orig?orig(id):null);return 1})()`);
        for (const [sel, mode] of [['fx-a', 'progress'], ['fx-lead', 'progress'], ['fx-c', 'details']]) {
          if (mode === 'details') await c.eval(`(()=>{const b=document.getElementById('btn-session-details');if(b&&b.getAttribute('aria-pressed')!=='true')b.click();return 1})()`);
          await c.eval(`(()=>{const e=document.querySelector('#session-list .session-item[data-session-id="${sel}"]');e.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));e.dispatchEvent(new MouseEvent('pointerup',{bubbles:true}));e.click();renderSessionSurfacesNow();return 1})()`);
          await sleep(600);
          const rows = (await c.eval(MEASURE)).filter(r => !r.noTitle);
          const ml = await c.eval(`(()=>{const r=document.querySelector('#session-list .session-item[data-session-id="${sel}"]');const rb=r.getBoundingClientRect();const kids=[...r.children].filter(e=>!e.classList.contains('sl-line1'));
            return {multi:r.classList.contains('s2-has-pg')||r.classList.contains('has-details'),h:Math.round(rb.height),clipped:kids.filter(e=>e.getClientRects().length&&e.getBoundingClientRect().bottom>rb.bottom+0.5).length,second:kids.filter(e=>e.getClientRects().length&&e.getBoundingClientRect().height>0).length}})()`);
          const top = rows.filter(r => !r.child); const lefts = top.map(r => r.titleLeft);
          const mine = rows.find(r => r.id === sel);
          check(`clean 两行（${mode}，选中 ${sel}）：标题仍与一级行对齐、第二行不被裁`, ml.multi && ml.second > 0 && ml.clipped === 0 && Math.max(...lefts) - Math.min(...lefts) <= 2,
            `两行=${ml.multi} 行高 ${ml.h} 第二行块 ${ml.second} 被裁 ${ml.clipped}；本行标题 ${mine && mine.titleLeft}，一级行差 ${(Math.max(...lefts) - Math.min(...lefts)).toFixed(1)} px`);
          await capture({ format: 'png', clip: { x: 0, y: 0, width: 280, height: 900, scale: 2 } }, path.join(outDir, `20261214-sidebar-align-${TAG}-clean-${mode}-${sel}-1440x900.png`));
          if (mode === 'details') await c.eval(`(()=>{const b=document.getElementById('btn-session-details');if(b&&b.getAttribute('aria-pressed')==='true')b.click();return 1})()`);
        }
        await c.eval(`(()=>{const e=document.querySelector('#session-list .session-item[data-session-id="fx-a"]');e.click();renderSessionSurfacesNow();return 1})()`); await sleep(300);
      }
      // 折叠键的点击区（清爽下 12×28，拉满行高）：上沿、正中、下沿各点一次，每次都要切换展开 / 收起，且不切走当前会话（复审 P2）。
      if (style === 'clean') {
        const expanded = () => c.eval(`(()=>{const b=document.querySelector('#session-list .session-item[data-session-id="fx-lead2"] .s2-car button');return b?b.getAttribute('aria-expanded'):null})()`);
        const results = [];
        for (const dy of [-12, 0, 12]) {
          const p = await c.eval(`(()=>{const b=document.querySelector('#session-list .session-item[data-session-id="fx-lead2"] .s2-car button');const r=b.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)+(${dy})}})()`);
          const before = await expanded(); const active = await c.eval('activeSessionId');
          // 满载时偶有一次鼠标事件没送到隐藏窗口：状态没变就原样再点一次（只重试投递，不放宽判定）。
          for (let k = 0; k < 2; k++) {
            for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 });
            await sleep(500); await c.eval('renderSessionSurfacesNow();1'); await sleep(200);
            if ((await expanded()) !== before) break;
          }
          results.push({ dy, before, after: await expanded(), sameActive: (await c.eval('activeSessionId')) === active });
        }
        check('clean：折叠键上沿 / 正中 / 下沿都能切换展开，且不切走当前会话', results.every(r => r.before && r.after && r.before !== r.after && r.sameActive), JSON.stringify(results));
      }
      // 悬停：浮在行尾的时间出现，标题末尾淡出（不重排：标题宽度不变）
      if (style === 'clean') {
        const probeRow = `document.querySelector('#session-list .session-item[data-session-id="fx-long"]')`;
        const readRow = `(()=>{const r=${probeRow};const t=r.querySelector('.sl-title');const tm=r.querySelector('.sl-time');const cs=getComputedStyle(t);return {w:t.getBoundingClientRect().width,mask:String(cs.webkitMaskImage||cs.maskImage||''),op:getComputedStyle(tm).opacity,timeText:tm.textContent.trim(),timeInRow:tm.getBoundingClientRect().right<=r.getBoundingClientRect().right+0.5}})()`;
        const before = await c.eval(readRow);
        const p = await c.eval(`(()=>{const r=${probeRow}.getBoundingClientRect();return {x:Math.round(r.left+40),y:Math.round(r.top+r.height/2)}})()`);
        let after;
        for (let k = 0; k < 2; k++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + k, y: p.y }); await sleep(400); after = await c.eval(readRow); if (after.op === '1') break; }
        check('clean：悬停时行尾时间出现、标题末尾淡出且不重排', before.op === '0' && after.op === '1' && /gradient/.test(after.mask) && !/gradient/.test(before.mask) && Math.abs(after.w - before.w) < 0.5 && after.timeInRow,
          `悬停前 透明度 ${before.op} 宽 ${before.w.toFixed(1)}；悬停后 透明度 ${after.op} 宽 ${after.w.toFixed(1)} 时间「${after.timeText}」 淡出=${/gradient/.test(after.mask)}`);
        await capture({ format: 'png', clip: { x: 0, y: 0, width: 280, height: 900, scale: 2 } }, path.join(outDir, `20261214-sidebar-align-${TAG}-clean-hover-1440x900.png`));
        // 写了账号号的行悬停时号不消失、行尾时间照常占位不叠在号上（复审 P1）。
        if (await c.eval('!!window.__e2eSecondAcct')) {
          const q = await c.eval(`(()=>{const r=document.querySelector('#session-list .session-item[data-session-id="fx-c"]').getBoundingClientRect();return {x:Math.round(r.left+40),y:Math.round(r.top+r.height/2)}})()`);
          let st;
          for (let k = 0; k < 2; k++) { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: q.x + k, y: q.y }); await sleep(400);
            st = await c.eval(`(()=>{const r=document.querySelector('#session-list .session-item[data-session-id="fx-c"]');const a=r.querySelector('.s2-acct'),t=r.querySelector('.sl-time');const ar=a.getBoundingClientRect(),tr=t.getBoundingClientRect();return {hover:r.matches(':hover'),acct:getComputedStyle(a).visibility!=='hidden'&&ar.width>0,timeOp:getComputedStyle(t).opacity,overlap:!(tr.left>=ar.right-0.5||tr.right<=ar.left+0.5),pos:getComputedStyle(t).position,tip:a.title}})()`); if (st.hover) break; }
          check('clean：换号行悬停时账号号仍在、时间不叠在号上', st.hover && st.acct && !st.overlap && st.pos !== 'absolute' && !!st.tip, JSON.stringify(st));
        }
        await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1300, y: 860 }); await sleep(300);
      }
      // 经典可拖窄到 152 px：最窄宽度下照样对齐、不吞字（清爽侧栏固定 232 px）。
      if (style === 'classic') {
        await c.eval(`displayPresets.record('sessionWidth',152);document.querySelector('#session-list').scrollTop=0;renderSessionSurfacesNow();1`);
        const w = await until(`(()=>{const w=Math.round(document.querySelector('#session-sidebar').getBoundingClientRect().width);if(w<=160)return w;displayPresets.record('sessionWidth',152);return 0})()`, 'sidebar narrow', 10000).catch(() => c.eval(`Math.round(document.querySelector('#session-sidebar').getBoundingClientRect().width)`));
        await sleep(400);
        const rows = (await c.eval(MEASURE)).filter(r => !r.noTitle && !r.id.startsWith('fx-many'));
        report.measures['classic-narrow'] = rows;
        const top = rows.filter(r => !r.child); const lefts = top.map(r => r.titleLeft);
        check(`classic 最窄（侧栏 ${w} px）：一级行标题左缘差 ≤2 px`, w <= 160 && Math.max(...lefts) - Math.min(...lefts) <= 2, `差 ${(Math.max(...lefts) - Math.min(...lefts)).toFixed(1)} px`);
        const bad = rows.filter(r => !r.first || !r.first.inside || !r.first.hitTitle);
        check(`classic 最窄（侧栏 ${w} px）：标题首字都看得见`, bad.length === 0, bad.map(r => r.text).join('；'));
        await capture({ format: 'png', clip: { x: 0, y: 0, width: Math.max(w + 60, 260), height: 900, scale: 2 } }, path.join(outDir, `20261214-sidebar-align-${TAG}-classic-narrow${w}-1440x900.png`));
      }
      // 列表变长出滚动条：滚动条不压住行内容
      await c.eval(`(()=>{const NOW=Date.now();window.__hubE2E.addFakeSessions(Array.from({length:40},(_, i)=>({id:'fx-many-'+i,title:'补充会话 '+(i+1)+' 用来撑出滚动条',lastMessageTime:NOW-(10+i)*60000})));renderSessionSurfacesNow();return 1})()`);
      await sleep(600);
      const sc = await c.eval(`(()=>{const l=document.querySelector('#session-list');const lr=l.getBoundingClientRect();const inner=lr.left+l.clientLeft+l.clientWidth;const rows=[...l.querySelectorAll('.session-item.slim')].filter(e=>e.getClientRects().length);
        return {scroll:l.scrollHeight>l.clientHeight+1,bar:Math.round(l.offsetWidth-l.clientWidth-l.clientLeft*2),over:rows.filter(r=>r.getBoundingClientRect().right>inner+0.5).length,docScroll:document.scrollingElement.scrollHeight>innerHeight+1}})()`);
      // 经典侧栏按「展开更多」收起，不一定出滚动条；出了就核对不压内容。
      check(`${style}：列表出滚动条时不压住行内容`, (style === 'classic' || sc.scroll) && sc.over === 0, `滚动条 ${sc.bar} px，越界行 ${sc.over}，出滚动条=${sc.scroll}，整页纵向滚动=${sc.docScroll}`);
      await capture({ format: 'png', clip: { x: 0, y: 0, width: 600, height: 900, scale: 2 } }, path.join(outDir, `20261214-sidebar-align-${TAG}-${style}-scroll-1440x900.png`));

  } catch (e) {
    report.error = (report.error ? report.error + ' | ' : '') + style + ': ' + String(e && e.stack || e); console.error(e);
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 隔离实例退出失败不影响结论 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录清不掉留给系统 */ }
  }
  }
  report.endedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, `20261214-sidebar-align-${TAG}.json`), JSON.stringify(report, null, 2));
  const failed = report.checks.filter(x => !x.ok);
  console.log(`${TAG}: ${report.checks.length - failed.length}/${report.checks.length} 项过${report.error ? '，出错：' + report.error.split('\n')[0] : ''}`);
  process.exit(report.error || (!BASELINE && failed.length) ? 1 : 0);
}
main();
