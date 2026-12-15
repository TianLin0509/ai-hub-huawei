'use strict';
// 帖子页「今日看点」头版（第 1 期）真界面截图（隔离数据目录、隐藏窗口、不访问任何站点）：
//   直接往隔离数据目录写 3 天虚构快照（今天、昨天、前天），截三屏：今天、翻到昨天、只有 1 天存档；
//   另起一个什么都没配的全新数据目录（功能没开、没域名、没存档），走一遍首次打开，截「全新用户没配域名」；
//   每屏量一遍 1440×900 下有没有纵向溢出，并记下翻页、复制文字、关注词增删的结果。
// 用法：node tests/capture-frontpage-cdp.js --out <新目录> [--exe <打包出来的 exe，真包实测用>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { EXTRACTION_VERSION } = require('../core/company-forum/extract');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const pad = n => String(n).padStart(2, '0');
const dayKey = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const at = (day, hh = 9) => new Date(`${day}T${pad(hh)}:00:00`).getTime();

// ---- 虚构样例（无真实人名、无真实部门） ----
const JX = ['年度技术大会议程定了：三条主线、十二个分会场', '新员工导师制试点半年复盘', '代码评审到底该看什么：一次争论的记录', '园区班车新线路征集意见', '一线交付的十个小工具开源了', '测试左移做了一年，我们得到了什么', '远程协作的会议礼仪', '食堂新窗口试营业体验'];
const XS = ['周末加班调休规则怎么算', '把确定性的事情做扎实，这次讲话大家怎么看', '园区班车新线路征集意见', '年度技术大会议程定了：三条主线、十二个分会场', '工位改造后的第一周', '新员工导师制试点半年复盘', '关于餐补标准的讨论', '跑步社团招新', '年终总结怎么写才不空'];
function forumPosts(list, shift, withCounts) {
  const order = list.slice(shift).concat(list.slice(0, shift));
  return order.map((title, i) => ({ rank: i + 1, title, url: `https://forum.corp.example/p/${encodeURIComponent(title)}`, id: '', views: withCounts ? 9000 - i * 700 - shift * 50 : null, replies: withCounts ? 160 - i * 17 + shift * 3 : null, likes: null, favs: null, time: null, author: '', board: '' }));
}
// 同一篇发文跨天出现时链接和发布时间不变（同真实接口）：发布日取它第一次出现的那天。
const firstDay = {};
function docs(day, k) {
  const d = (n, title, list, o = {}) => { const t = (firstDay[title] ||= at(day, 10 + n)); return { rank: n, title, url: `https://docs.corp.example/d/${encodeURIComponent(title)}`, id: title, views: null, replies: null, likes: null, favs: null, time: t, author: '', board: o.board || '示例部门', code: o.code || '', abstract: o.abstract || '', excerpt: o.excerpt || '', firstSeen: t }; };
  const policy = [
    d(1, `把确定性的事情做扎实——在示例工作会议上的讲话（第 ${k} 次）`, 'policy', { code: `讲话【2026】0${60 + k}号`, abstract: '一、质量是主线；二、示例产品线明年按项目逐个闭环；三、让离客户最近的人来决策。', excerpt: `示例产品线要把交付质量放在第一位。示例产品线的${k}个重点项目，年底前逐个复盘。` }),
  ];
  const corporate = [
    d(1, '关于示例同志职务调整的通知', 'corporate', { board: '示例人力部' }),
    d(2, k === 3 ? '年度优秀团队评选报名：12 月 18 日截止' : '关于差旅报销流程优化的通知', 'corporate', { abstract: k === 3 ? '各部门 12 月 18 日前提交推荐材料。' : '新版报销流程 12 月 15 日起施行，适用于示例产品线全体员工。' }),
    d(3, '关于年度信息安全自查的通知', 'corporate', { abstract: '自查结果请于 2026 年 12 月 23 日前在线提交，12 月 28 日起抽查。' }),
  ];
  const bulletins = [d(1, '办公系统升级公告：本周六 22:00 起暂停服务', 'bulletins', { abstract: '12 月 13 日起分批升级，预计两个周末完成。' }), d(2, '园区停车场改造公告', 'bulletins')];
  return { policy, corporate, bulletins };
}
function snapshot(day, k) {
  const ds = docs(day, k);
  return { day, at: at(day, 8), reason: 'seed', extractionVersion: EXTRACTION_VERSION, attempts: 1, domain: null, overview: [], picked: [], sites: [
    { id: 'jx', name: '稼先社区', short: '稼先', ok: true, lists: [{ key: 'hot', label: '热点', posts: forumPosts(JX, 3 - k, true) }] },
    { id: 'xinsheng', name: '心声社区', short: '心声', ok: true, lists: [{ key: 'click', label: '24小时点击', posts: forumPosts(XS, 3 - k, false) }, { key: 'reply', label: '24小时回复', posts: forumPosts(XS.slice().reverse(), k - 1, false) }] },
    { id: 'w3', name: '公司发文', short: '发文', ok: true, lists: [{ key: 'policy', label: '政策讲话', posts: ds.policy }, { key: 'corporate', label: '公司文件', posts: ds.corporate }, { key: 'bulletins', label: '公告', posts: ds.bulletins }] },
  ] };
}

// 第 2 期样例跟帖（虚构原话，无人名）：头条帖 12 条、对照帖 3 条；模型结果（归派、情绪、标题、原句）按它们的顺序写好，验收不起模型。
const LEAD_SAID = ['三条主线终于定了，比去年清楚', '十二个分会场太多，根本听不过来', '建议分会场都录像，回头补看', '议程里一线的声音太少', '能不能把问答环节拉长', '去年的承诺先复盘一下再开', '期待下午的工程实践专场', '报名链接在哪', '分会场时间撞了怎么办', '我们组已经分成两派了', '只想知道午饭管不管', '楼上的说得对'];
function seedReplies(dir, day, snap) {
  const FP = require('../core/company-forum/frontpage'), R = require('../core/company-forum/replies');
  const lead = FP.pickLead(snap, { days: [], snaps: {} });
  const okPost = snap.sites.find(x => x.id === 'xinsheng').lists[0].posts.find(p => p.title.startsWith('把确定性的事情做扎实'));
  const doc = snap.sites.find(x => x.id === 'w3').lists[0].posts[0];
  const at0 = new Date(`${day}T09:00:00`).getTime();
  const replies = { day, at: at0, log: [{ site: 'xinsheng', posts: 2, requests: 2, ms: 2100, bytes: 52000 }, { site: 'jx', posts: 1, requests: 1, ms: 900, bytes: 40000 }, { site: 'w3', posts: 1, requests: 1, ms: 700, bytes: 14000 }], posts: {
    [lead.key]: { site: lead.site, title: lead.title, url: lead.url, total: 160, skipped: 7, list: LEAD_SAID.map((x, i) => ({ f: i * 7 + 3, l: 2311 - i * 180, t: at0 + i * 60000, x })) },
    [R.postKey(okPost)]: { site: 'xinsheng', title: okPost.title, url: okPost.url, total: 128, list: [{ f: 5, l: 1024, t: at0, x: '能上能下不难，难的是下来的人还愿意干' }, { f: 9, l: 300, t: at0, x: '先看明年怎么落地' }, { f: 12, l: 40, t: at0, x: '收藏了' }] } },
    docs: { [R.postKey(doc)]: { title: doc.title, url: doc.url, list: 'policy', text: '一、质量是主线，不为速度牺牲质量。二、示例产品线明年按项目逐个闭环，每个项目都要有明确的负责人和验收标准。三、让离客户最近的人做决策。' } } };
  fs.writeFileSync(path.join(dir, `replies-${day}.json`), JSON.stringify(replies));
  // 归派按 leadListOf 的顺序（赞从高到低，就是上面的顺序）。
  const pick = [1, 1, 2, 2, 0, 2, 0, 0, 1, 0, 0, 0];
  snap.frontAi = { leadKey: lead.key, title: '技术大会议程定了，160 条回复、在榜第 3 天', factions: { names: ['自由派', '受害派'], pick },
    mood: R.moodOf([1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 4]), quotes: { [R.postKey(doc)]: '示例产品线明年按项目逐个闭环，每个项目都要有明确的负责人和验收标准。' } };
  snap.frontModel = { chars: 21800, calls: 1, ok: true, at: at0 };
}

async function scene({ out, days, shots, flip, fresh = false, replies = false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-frontpage-ui-')), data = path.join(root, 'data');
  const dir = path.join(data, 'company-forum');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(data, 'community'), { recursive: true });
  // 全新用户：可选功能全关（同真实新装），帖子设置、部门、存档一样都没有。
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: !fresh, attendance: false }));
  if (!fresh) {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ summarize: 0, enabled: false }));
    fs.writeFileSync(path.join(data, 'community', 'department.json'), JSON.stringify({ d: dayKey(Date.now()), dpt: '示例产品线, 示例BG' }));
    days.forEach((day, i) => { const sn = snapshot(day, i + 4 - days.length); if (replies && i === days.length - 1) seedReplies(dir, day, sn); fs.writeFileSync(path.join(dir, `forum-${day}.json`), JSON.stringify(sn)); });
    // 前一天也「看过」：连续看了 N 天。
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ readDays: days.slice(0, -1) }));
  }
  const ev = { days, screens: {}, rendererErrors: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, ...(arg('--exe', '') ? { executablePath: path.resolve(arg('--exe', '')) } : {}), dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'frontpage-capture', extraEnv: {
      CLAUDE_HUB_COMPANY_FORUM: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/i.test(t.url || ''));
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => { for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* */ } await sleep(250); } throw Error('Timeout ' + label); };
    const P = '#company-forum-page';
    const click = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
    const shot = async name => {
      await sleep(800);
      fs.writeFileSync(path.join(out, name + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      ev.screens[name] = await c.eval(`(()=>{const p=document.querySelector('${P}');const paper=p.querySelector('.cf-paper');const pane=p.querySelector('.cf-pane');
        const cut=[...p.querySelectorAll('.cf-paper > *, .cf-fcol > *')].filter(e=>{const r=e.getBoundingClientRect(),b=pane.getBoundingClientRect();return r.height&&r.bottom>b.bottom+1}).map(e=>e.className||e.tagName);
        const inner=[...p.querySelectorAll('.cf-fcol')].map(e=>({h3:e.querySelector('h3')?.firstChild?.textContent,over:e.scrollHeight-e.clientHeight}));
        return {issue:paper?.querySelector('.cf-mast .l b')?.textContent,lead:paper?.querySelector('.hl')?.textContent||null,cols:inner,cut,paneOverflow:pane.scrollHeight-pane.clientHeight,docOverflow:document.documentElement.scrollHeight-innerHeight,nav:[...p.querySelectorAll('[data-cf="fp-go"]')].map(b=>b.textContent),strip:p.querySelector('.cf-strip')?.textContent,foot:p.querySelector('.cf-fp-foot')?.textContent,tab:p.querySelector('.cf-source.on')?.textContent}})()`);
    };
    await wait(`!!document.getElementById('btn-company-forum')`, 'nav button');
    await click('#btn-company-forum');
    if (fresh) {
      // 首次打开：先是「开启」提示；点开启后默认页签就是今日看点，应就地给「填写域名」，点它直接打开设置。
      await wait(`!!document.querySelector('${P} [data-of-gate="on"]')`, 'feature gate');
      ev.gate = await c.eval(`document.querySelector('${P} [data-of-gate="on"]').textContent.trim()`);
      await click(`${P} [data-of-gate="on"]`);
      // 域名有默认兜底：开启后先去取（在家打不开公司站点时要几分钟），首屏是带进度的「正在取…」，先截一张。
      await wait(`(document.querySelector('${P} .cf-pane')?.innerText||'').includes('正在取')`, 'syncing text', 60000);
      ev.syncingText = await c.eval(`document.querySelector('${P} .cf-pane').innerText.trim()`);
      ev.syncingStatus = await c.eval(`document.querySelector('${P} [data-slot="status"]').innerText.trim()`);
      await shot(shots[0] + '-同步中');
      const tSync = Date.now();
      await wait(`(()=>{const b=document.querySelector('${P} .cf-pane [data-cf="settings"], ${P} .cf-pane [data-cf="login"]');return b&&b.offsetParent})()`, 'fill-domain/login button', 600000).catch(async e => { ev.freshDebug = await c.eval(`ipcRenderer.invoke('company-forum:status').then(s=>({domain:s.domain,from:s.domainFrom,syncing:s.syncing,progress:s.progress,err:s.syncError,sites:(s.snapshot?.sites||[]).map(x=>x.error)}))`).catch(() => null); ev.freshPane = await c.eval(`document.querySelector('${P} .cf-pane')?.innerText`).catch(() => null); await shot('20261211-debug-fresh'); throw e; });
      ev.syncSeconds = Math.round((Date.now() - tSync) / 1000);
      ev.freshTab = await c.eval(`document.querySelector('${P} .cf-source.on')?.textContent`);
      ev.freshText = await c.eval(`document.querySelector('${P} .cf-pane').innerText.trim()`);
      ev.freshButtons = await c.eval(`[...document.querySelectorAll('${P} .cf-pane button')].map(b=>b.textContent.trim())`);
      await shot(shots[0]);
      await click(`${P} .cf-pane [data-cf="settings"]`); await sleep(300); // 有「登录」时也有「检查域名设置」或「填写域名」
      ev.freshPanel = await c.eval(`!!document.querySelector('${P} [data-slot="panel"]:not([hidden]) [data-f="domain"]')`);
      return ev;
    }
    await wait(`!!document.querySelector('${P} .cf-paper, ${P} .cf-overview.empty')`, 'front page', 30000);
    await shot(shots[0]);
    // 界面里实测取头版的耗时（主进程异步读存档 + 内存缓存）：最新一期、前一期各取一次。
    ev.ipcMs = await c.eval(`(async()=>{const r={};let t=performance.now();const a=await ipcRenderer.invoke('company-forum:frontpage',{});r.latest=+(performance.now()-t).toFixed(1);t=performance.now();if(a.page&&a.page.prevIssue){await ipcRenderer.invoke('company-forum:frontpage',{day:a.page.prevIssue});r.prev=+(performance.now()-t).toFixed(1)}return r})()`);
    ev.copy = await c.eval(`ipcRenderer.invoke('company-forum:frontpage',{}).then(r=>r.copy)`);
    ev.copyClean = !/示例产品线|与你有关|原文开头|示例同志/.test(ev.copy || '');
    ev.excerptShown = await c.eval(`!!document.querySelector('${P} .cf-lead .ex')`);
    // 第 2 期：点头条下的「看吵架现场」，展开各派原话，截一张，再收起。
    if (replies) {
      ev.v2 = await c.eval(`(()=>{const p=document.querySelector('${P}');return {mood:p.querySelector('.cf-mast .mood b')?.textContent||null,shen:p.querySelector('.cf-shen blockquote')?.textContent||null,official:p.querySelectorAll('.ofr').length,bar:p.querySelector('.cf-fbar .lg')?.textContent||null,aiTitle:p.querySelector('.cf-lead .hl')?.textContent||null,orig:!!p.querySelector('.cf-lead .orig')}})()`);
      await click(`${P} .cf-fbar [data-cf="fp-fight"]`);
      await wait(`!!document.querySelector('${P} .cf-fight')`, 'fight open');
      ev.fightHead = await c.eval(`document.querySelector('${P} .cf-fight .hd')?.textContent||''`);
      ev.fight = await c.eval(`[...document.querySelectorAll('${P} .cf-fg')].map(g=>g.querySelector('.pct').textContent+' / '+g.querySelectorAll('blockquote').length+' 条原话')`);
      await shot(shots[0] + '-吵架现场');
      await click(`${P} .cf-fight [data-cf="fp-fight"]`); await sleep(300);
      ev.fightClosed = await c.eval(`!document.querySelector('${P} .cf-fight')&&!!document.querySelector('${P} .cf-lower')`);
      ev.copyNoReplies = !/终于不用跑两公里|能上能下不难|示例产品线明年按项目/.test(ev.copy || '');
    }
    if (flip) {
      // 翻到昨天：点下去立刻有反馈（按钮变「正在翻…」），再看整版换成那天的。
      const t0 = Date.now();
      await c.eval(`document.querySelector('${P} [data-cf="fp-go"]').click()`);
      ev.flipFeedback = await c.eval(`(()=>{const b=document.querySelector('${P} [data-cf="fp-go"]');return {text:b?.textContent,disabled:b?.disabled,anim:!!document.querySelector('${P} .cf-paper.flip-out')}})()`);
      await wait(`document.querySelector('${P} .cf-fp-past')`, 'flipped');
      ev.flipMs = Date.now() - t0;
      await shot(shots[1]);
      // 再往前翻一期、再回到今天。
      await c.eval(`document.querySelector('${P} [data-cf="fp-go"]').click()`); await sleep(900);
      ev.twoBack = await c.eval(`document.querySelector('${P} .cf-mast .l b')?.textContent`);
      await c.eval(`[...document.querySelectorAll('${P} [data-cf="fp-go"]')].find(b=>b.textContent.includes('回到'))?.click()`); await sleep(900);
      ev.backToday = await c.eval(`document.querySelector('${P} .cf-mast .l b')?.textContent+' / 往期提示:'+!!document.querySelector('${P} .cf-fp-past')`);
      // 关注词增删：加一个词、保存，头版按新词重排。
      await click(`${P} [data-cf="fp-words"]`); await sleep(200);
      await c.eval(`(()=>{const i=document.querySelector('${P} [data-f="fp-words"]');i.value=i.value+'、信息安全';document.querySelector('${P} [data-cf="fp-words-save"]').click()})()`);
      await wait(`(document.querySelector('${P} .cf-strip .kw')?.textContent||'').includes('信息安全')`, 'words saved');
      ev.words = await c.eval(`document.querySelector('${P} .cf-strip .kw').textContent`);
      ev.wordsMe = await c.eval(`[...document.querySelectorAll('${P} .dl li')].filter(li=>li.querySelector('.me')).map(li=>li.querySelector('.tt').textContent)`);
    }
    // 设置里的存档保留天数。
    await click(`${P} [data-cf="settings"]`); await sleep(300);
    ev.keepSelect = await c.eval(`(()=>{const s=document.querySelector('${P} [data-f="keepDays"]');return s?[...s.options].map(o=>(o.selected?'*':'')+o.textContent).join(' '):null})()`);
    await click(`${P} [data-cf="close-panel"]`);
  } catch (error) { ev.error = error.message; }
  finally {
    try { c?.close?.(); } catch { /* */ }
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
  }
  return ev;
}

async function run() {
  const out = path.resolve(arg('--out', path.join(REPO, 'artifacts', 'frontpage-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const today = dayKey(Date.now()), y = dayKey(Date.now() - 86400000), yy = dayKey(Date.now() - 2 * 86400000);
  for (const k of Object.keys(firstDay)) delete firstDay[k];
  if (arg('--only', '') === 'fresh') { const f = await scene({ out, days: [], shots: ['20261211-头版-全新用户没配域名'], flip: false, fresh: true }); console.log(JSON.stringify(f, null, 1)); return; }
  const a = await scene({ out, days: [yy, y, today], shots: ['20261212-第2期-头版主屏', '20261212-第2期-翻到昨天'], flip: true, replies: true });
  for (const k of Object.keys(firstDay)) delete firstDay[k];
  const b = await scene({ out, days: [today], shots: ['20261212-第2期-无跟帖回退'], flip: false });
  const f = arg('--skip-fresh', '') ? { screens: {}, rendererErrors: [], freshPanel: true } : await scene({ out, days: [], shots: ['20261211-头版-全新用户没配域名'], flip: false, fresh: true });
  const evidence = { threeDays: a, oneDay: b, fresh: f };
  fs.writeFileSync(path.join(out, '20261212-第2期-evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ v2: a.v2, fight: a.fight, fightHead: a.fightHead, fightClosed: a.fightClosed, copyNoReplies: a.copyNoReplies }));
  const bad = [a, b, f].flatMap(e => Object.entries(e.screens).filter(([, v]) => v.cut.length || v.paneOverflow > 1 || v.docOverflow > 1 || v.cols.some(x => x.over > 1)).map(([k]) => k));
  console.log(JSON.stringify({ out, errors: [a.error, b.error].filter(Boolean), rendererErrors: a.rendererErrors.length + b.rendererErrors.length, overflow: bad, flipFeedback: a.flipFeedback, flipMs: a.flipMs, twoBack: a.twoBack, backToday: a.backToday, words: a.words, wordsMe: a.wordsMe, keep: a.keepSelect }, null, 1));
  console.log(JSON.stringify({ fresh: { error: f.error || '', gate: f.gate, tab: f.freshTab, buttons: f.freshButtons, panel: f.freshPanel, rendererErrors: f.rendererErrors.length }, ipcMs: a.ipcMs, copyClean: a.copyClean, excerptShown: a.excerptShown }));
  if (a.error || b.error || f.error || bad.length || f.rendererErrors.length || !f.freshPanel || !a.copyClean || a.excerptShown || !a.copyNoReplies || !a.fightClosed || !/不便引用的 7 条已略过/.test(a.fightHead || '')) process.exitCode = 1;
}
run();
