'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
require('./helpers/no-real-credentials').skipNeedsCompanyAssistant(module, "年度徽章从助理页入口打开，接口 company-assistant:annual-badges 只在助理服务里注册");
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 级别只在本机页面显示（12-21）：截图前把 .lv 遮住，遮不上就不存这张图。
async function maskedShot(c, file, report) {
  const set = on => c.eval(`(()=>{const r=document.getElementById('annual-badges-host')?.shadowRoot;if(!r)return true;let s=r.getElementById('e2e-lv-mask');if(${on}){if(!s){s=document.createElement('style');s.id='e2e-lv-mask';s.textContent='.lv{visibility:hidden!important}';r.appendChild(s)}return [...r.querySelectorAll('.lv')].every(e=>getComputedStyle(e).visibility==='hidden')}s?.remove();return true})()`);
  if (!(await set(true).catch(() => false))) { report.screenshotsSkipped = (report.screenshotsSkipped || 0) + 1; return; }
  try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); }
  finally { await set(false).catch(() => {}); }
}
// 年度徽章 v2 真机验收（2026-12-20，绿区，经 tests/e2e-isolated-hub.js 当驱动用）：
//   已安装的 Hub 程序 + 本分支代码 + 本机真实长期档案的只读副本 + 真实个人 CodeAgent（直接用绿区电脑上已登录的原目录，不复制）。
//   从助理页入口打开 → 用 CodeAgent 生成 → 逐位看伙伴卡 → 详情 → 我的画像 → 统计依据 → 统计范围（含部门开关）。
// WeLink 只换成返回本机档案账号的假桩：绿区桌面端平时不登录（用户的 WeLink 一般登在黄区），不在测试里登录或刷新真账号。
// 报告只记数字和真假，不记同事姓名与聊天原文；截图留在本机（含姓名，不外传）。
//   node tests/e2e-annual-badges-green-real.js --exe <AI Hub Community.exe> --entry <app dir> --codeagent-config <用户目录>\.cac --on-test-machine --port 19700 --root-file <f>
//   只在公司绿区跑，用那台电脑上已登录的 CodeAgent 账号（不改设置文件，收尾只删本次新建的会话记录）。
//        [--expect-sha <某位伙伴姓名的 sha256>]   核对该伙伴在前十里（报告只写名次）
//        [--real-welink-yellow]   查真实通讯录（部门、级别）；不加时只用替身，见下
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19700')), expectSha = arg('--expect-sha');
// WeLink（2026-12-22 负责人定）：默认只用替身（环境变量 CLAUDE_HUB_WELINK_CLI 指的程序），没设就停下报错，不回落到本机真实 welink-cli。
// 查真实通讯录须显式加 --real-welink-yellow，且只许在黄区跑：绿区派单的运行树在 green-work 下，见到就拒。
const realWelink = argv.includes('--real-welink-yellow');
const standinCli = process.env.CLAUDE_HUB_WELINK_CLI || '';
const stopWelink = msg => { console.error('[annual-badges] ' + msg); console.log(JSON.stringify({ case: 'annual-badges-green', passed: false, error: msg })); process.exit(2); };
if (realWelink && /[\\/]green-work[\\/]/i.test([__dirname, process.cwd()].join('|') + path.sep)) stopWelink('--real-welink-yellow 只许在黄区用；当前在绿区派单目录（green-work）下，已停止');
if (!realWelink && !(standinCli && fs.existsSync(standinCli))) stopWelink('没设 WeLink 替身：请把 CLAUDE_HUB_WELINK_CLI 指到替身（如 tests/fixtures/welink-cli-standin.js）；查真实通讯录须显式加 --real-welink-yellow，且只在黄区');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-badges-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), cac = codeAgentLogin.dir, work = path.join(root, 'work');
for (const d of [out, dataDir, work]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hash = p => { try { return sha(fs.readFileSync(p)); } catch { return null; } };
const report = { case: 'annual-badges-green', startedAt: new Date().toISOString(), checks: [], screenshots: [], timeline: [], pids: [], passed: false };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { report.timeline.push({ s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };
let hub = null, c = null;

function prepare() {
  const home = os.homedir();
  // 1) CodeAgent 账号：直接用 --codeagent-config 给出的已登录原目录（12-22 定），不复制；收尾由 codeAgentLogin.finish 核对设置文件。
  // 2) 真实长期档案：取私聊最多的那份，整目录复制（只读源）
  const srcDir = path.join(home, '.ai-hub-community', 'company-assistant');
  const archives = fs.readdirSync(path.join(srcDir, 'archive')).map(name => {
    try { const idx = JSON.parse(fs.readFileSync(path.join(srcDir, 'archive', name, 'index.json'), 'utf8')); return { name, owner: idx.owner, convs: Object.values(idx.convs || {}).filter(m => m && m.group === false).length }; } catch { return null; }
  }).filter(x => x && typeof x.owner === 'string' && x.owner).sort((a, b) => b.convs - a.convs);
  if (!archives.length) throw Error('本机没有长期档案');
  const pick = archives[0];
  const dst = path.join(dataDir, 'company-assistant');
  fs.cpSync(path.join(srcDir, 'archive', pick.name), path.join(dst, 'archive', pick.name), { recursive: true });
  // 忽略设置照搬（统计口径与用户本人一致）；没有就用默认
  try { fs.copyFileSync(path.join(srcDir, 'settings.json'), path.join(dst, 'settings.json')); } catch {}
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  report.archive = { privateConvs: pick.convs, archives: archives.length };
  // 3) WeLink 假桩：报本机档案的账号在线；通讯录 contact detail（只读）默认转给替身（CLAUDE_HUB_WELINK_CLI），
  //    加了 --real-welink-yellow 才转给本机真实 welink-cli 查部门；其余查询一律空结果（不登录、不刷新、不收发消息）。
  //    查不到时部门走「查不到就不显示」。
  const realCli = realWelink ? path.join(home, '.ai-hub-community', 'company-assistant', 'tools', 'welink-cli', '1.0.20', 'welink-cli.exe') : '';
  report.welinkMode = realWelink ? 'real-yellow' : 'standin';
  report.realContact = !!realCli && fs.existsSync(realCli);
  const contactCli = realWelink ? realCli : path.resolve(standinCli);
  const stub = path.join(root, 'welink-cli-stub.js');
  fs.writeFileSync(stub, `const a=process.argv.slice(2);
if(a[0]==='--version')process.stdout.write('1.0.14\\n');
else if(a[0]==='auth'&&a[1]==='status')process.stdout.write('UID: '+${j(pick.owner)}+'\\nUser Token: VALID\\n');
else if(a[0]==='contact'&&a[1]==='detail'&&a.slice(2).every(x=>/^[A-Za-z0-9_.@-]{1,64}$/.test(x))&&require('fs').existsSync(${j(contactCli)})){
  const t=${j(contactCli)},js=/\\.[cm]?js$/i.test(t);
  const r=require('child_process').spawnSync(js?process.execPath:t,js?[t,...a]:a,{windowsHide:true,encoding:'utf8',timeout:15000,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
  process.stdout.write(r.stdout||'');process.exitCode=r.status==null?1:r.status;
  require('fs').appendFileSync(${j(path.join(root, 'contact-calls.txt'))},String(r.status)+'\\n');
}
else if(a[0]==='contact')process.stdout.write('{"code":"47111"}');
else process.stdout.write('{}');
`);
  return stub;
}

function processTable() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8') || '[]');
  return (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' }));
}
// 隔离守卫：主进程必须带隔离的 --user-data-dir，进程树里不出现生产数据目录
async function guard(pid) {
  await sleep(5000);
  const table = processTable(), self = table.find(p => p.pid === pid);
  const tree = new Set([pid]); for (let grew = true; grew;) { grew = false; for (const p of table) if (!tree.has(p.pid) && tree.has(p.ppid)) { tree.add(p.pid); grew = true; } }
  const prod = path.join(os.homedir(), '.ai-hub-community').toLowerCase();
  const bad = table.filter(p => tree.has(p.pid) && p.cmd.toLowerCase().includes(prod + path.sep) && !p.cmd.toLowerCase().includes(root.toLowerCase()));
  const ok = !!self && !bad.length && self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  if (!ok) { if (self) try { process.kill(pid); } catch {} hub = null; throw Error('隔离守卫未通过'); }
  log('隔离守卫通过');
}

(async () => {
  try {
    const stub = prepare();
    log('准备完成', report.archive);
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'badges-green', executablePath: exe,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
        ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: stub, CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    report.pids.push(hub.pid);
    await guard(hub.pid);
    for (let i = 0; !c; i++) {
      try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr).catch(() => false)) return true; await sleep(300); } throw Error('等待超时：' + expr.slice(0, 120)); };
    const shot = async name => { await maskedShot(c, path.join(out, '20261220-badges-green-' + name + '.png'), report); };
    const tap = async point => { for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point }); };
    const click = async sel => { await until(`!!document.querySelector(${j(sel)})`); await tap(await c.eval(`(()=>{const e=document.querySelector(${j(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`)); };
    const ui = s => `document.getElementById('annual-badges-host')?.shadowRoot?.querySelector(${j(s)})`;
    const uiAll = s => `[...(document.getElementById('annual-badges-host')?.shadowRoot?.querySelectorAll(${j(s)})||[])]`;
    const press = async s => { await until('!!' + ui(s)); await tap(await c.eval(`(()=>{const r=${ui(s)}.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`)); };
    const text = s => c.eval(`${ui(s)}?.innerText||''`);

    // 1) 助理页入口
    await click('#btn-company-assistant');
    await until("!!document.querySelector('[data-ca=annual-badges]')", 60000);
    check('助理页有年度徽章入口', true);
    const archiveOk = await until("require('electron').ipcRenderer.invoke('company-assistant:status').then(x=>x.archive?.available===true)", 90000).catch(() => false);
    check('长期档案可用（真实档案副本）', archiveOk);
    await shot('1-entry');
    await c.eval('delete window.__annualBadgesShow'); // 只验旧弹窗；新页签见 e2e-annual-badges-tab-cdp.js
    await click('[data-ca=annual-badges]');
    await until('!!' + ui('#start'));
    const intro = await text('#stage');
    check('说明页写明预计时长与 token', /3–5 分钟/.test(intro) && /15–22 万/.test(intro));
    await shot('2-intro');

    // 2) 用 CodeAgent 生成。先挂一个只读钩子记下回执里的原因码和每位是否退回（不记姓名、不记文案）
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;if(ipc.__badgesHook)return;const inv=ipc.invoke.bind(ipc);ipc.__badgesHook=true;ipc.invoke=async(ch,req)=>{const r=await inv(ch,req);try{if(ch==='company-assistant:annual-badges'&&req?.action==='generate'&&r?.result){window.__badgesDiag={issueCodes:r.result.issueCodes||[],local:(r.result.people||[]).map(p=>!!p.local),fallback:r.result.fallback||'',mixed:!!r.result.mixed,self:!!r.result.self}}}catch{}return r};return true})()`);
    const g0 = Date.now(); const seen = new Set();
    await press('#start');
    let done = false;
    for (const end = Date.now() + 9 * 60000; Date.now() < end;) {
      const st = await c.eval(`(()=>{const h=document.getElementById('annual-badges-host')?.shadowRoot;if(!h)return{gone:true};return{rank:!!h.querySelector('.ranking'),p:h.querySelector('#progress')?.innerText||'',err:h.querySelector('#retry')&&!h.querySelector('.ranking')?h.querySelector('[role=status]')?.innerText||'':''}})()`).catch(() => ({}));
      if (st.p) seen.add(st.p.replace(/\d+/g, 'N').slice(0, 40));
      if (st.rank || st.err || st.gone) { done = !!st.rank; if (st.err) report.generateError = st.err.slice(0, 120); break; }
      await sleep(1000);
    }
    report.generateSec = Math.round((Date.now() - g0) / 1000);
    report.progressSteps = [...seen];
    check('生成完成并出排行（9 分钟内）', done, { sec: report.generateSec });
    if (!done) throw Error('生成未完成');
    check('进度有分步显示', seen.size >= 2, { steps: seen.size });
    const foot = await text('.foot');
    report.tokens = Number((/([\d,]+) 个 token/.exec(foot) || [, '0'])[1].replace(/,/g, ''));
    // 页脚只有来源与 token 的固定文案（不含姓名）：失败时原样记下，便于判断是整体退回还是首位伙伴退回
    report.foot = foot.replace(/\s+/g, ' ').slice(0, 120);
    report.diag = await c.eval('window.__badgesDiag||null').catch(() => null);
    check('页脚标明个人 CodeAgent 分析与 token 数', /个人 CodeAgent 分析/.test(foot) && report.tokens > 0, { tokens: report.tokens, foot: report.foot, diag: report.diag });
    const scopeLine = await text('.toolbar small');
    check('标题栏常驻统计范围一行', /个私聊/.test(scopeLine) && /条/.test(scopeLine));
    await shot('3-peers');

    // 3) 逐位看伙伴卡：模型分析 / 退回本机统计、关系定性、事实条、代表片段
    const rows = await c.eval(`${uiAll('.rrow[data-i]')}.length`);
    check('排行有十位伙伴', rows === 10, { rows });
    const names = await c.eval(`${uiAll('.rrow[data-i] .flexr')}.map(e=>e.innerText.trim())`);
    if (expectSha) { const rank = names.findIndex(n => sha(n) === expectSha); report.expectedRank = rank >= 0 ? rank + 1 : null; check('指定伙伴在前十', rank >= 0, { rank: rank + 1 }); }
    const cards = [];
    for (let i = 0; i < rows; i++) {
      await press(`.rrow[data-i="${i}"]`);
      await sleep(250);
      const card = await c.eval(`(()=>{const h=document.getElementById('annual-badges-host').shadowRoot;return{dept:((h.querySelector('.prize h3')?.innerText||'').match(/　·　/g)||[]).length>=2,level:/\\d级/.test(h.querySelector('.prize h3')?.innerText||''),local:/已改用本机统计/.test(h.querySelector('.foot')?.innerText||''),tag:(h.querySelector('.prize h2')?.innerText||'').length,rel:(h.querySelector('.prize .rel')?.innerText||'').length,facts:h.querySelectorAll('.prize .facts span').length}})()`);
      await press('[data-detail]');
      await until(ui('#popup') + "?.open===true");
      const d = await c.eval(`(()=>{const p=document.getElementById('annual-badges-host').shadowRoot.querySelector('#popup');const t=p.innerText;return{rows:p.querySelectorAll('.drow').length,open:/谁先开口/.test(t),split:/工作 \\/ 生活 \\/ 混合/.test(t),topics:/主要话题/.test(t),moment:!!p.querySelector('.quote')}})()`);
      if (i === 0) await shot('4-detail');
      await press('#cancel');
      await until('!' + ui('#popup') + '?.open');
      cards.push({ ...card, ...d });
    }
    report.cards = cards;
    const model = cards.filter(x => !x.local);
    check('伙伴卡全部由模型给出（无整卡退回本机统计）', model.length === rows, { model: model.length, local: rows - model.length, localRanks: cards.map((x, i) => x.local ? i + 1 : 0).filter(Boolean), issueCodes: report.diag?.issueCodes });
    check('每张卡有关系定性', cards.every(x => x.tag > 0 && x.rel > 0));
    check('详情含谁先开口与工作/生活条数', cards.every(x => x.open) && cards.filter(x => x.split).length >= rows - 1, { split: cards.filter(x => x.split).length });
    let calls = []; try { calls = fs.readFileSync(path.join(root, 'contact-calls.txt'), 'utf8').trim().split(/\s+/).filter(Boolean); } catch {}
    report.contact = { calls: calls.length, exits: calls, deptShown: cards.filter(x => x.dept).length, levelShown: cards.filter(x => x.level).length };
    check('部门：真实通讯录查到并显示', !report.realContact || (calls.length >= 1 && cards.filter(x => x.dept).length >= Math.ceil(rows * 0.6)), report.contact);
    check('级别：真实通讯录查到并与部门并列显示', !report.realContact || cards.filter(x => x.level).length >= 1, report.contact);
    check('代表片段覆盖多数伙伴', cards.filter(x => x.moment).length >= Math.ceil(rows * 0.6), { moment: cards.filter(x => x.moment).length });

    // 4) 我的画像与工作建议
    await press('#myself');
    await until('!!' + ui('.mirror'));
    const self = await c.eval(`(()=>{const h=document.getElementById('annual-badges-host').shadowRoot;const a=[...h.querySelectorAll('.work article')];return{v2:!!h.querySelector('.work.v2'),strengths:a[0]?.querySelectorAll('li').length||0,blind:a[1]?.querySelectorAll('li').length||0,modes:h.querySelectorAll('.modes span').length,heading:(h.querySelector('.mirror h2')?.innerText||'').length,fits:h.querySelector('.frame').scrollHeight<=h.querySelector('.frame').clientHeight+2,sh:[h.querySelector('.frame').scrollHeight,h.querySelector('.frame').clientHeight,h.querySelector('.frame').className]}})()`);
    report.self = self;
    check('自画像：优势 3 条、盲区 2 条', self.v2 && self.strengths === 3 && self.blind === 2, self);
    check('自画像一屏放下（1440×900）', self.fits, self.sh);
    await shot('5-self');
    await press('#evidence');
    await until(ui('#popup') + '?.open===true');
    check('统计依据弹窗能打开', true);
    await shot('6-evidence');
    await press('#cancel');
    await until('!' + ui('#popup') + '?.open');

    // 5) 统计范围（含部门开关）
    await press('#scope');
    await until(ui('#popup') + '?.open===true');
    const sc = await text('#popup');
    check('统计范围写明日期口径、私聊、消息、排除', /北京时间/.test(sc) && /私聊会话/.test(sc) && /排除的会话/.test(sc));
    check('统计范围有部门与级别开关、写明不交给模型', /伙伴部门与级别/.test(sc) && /不交给模型/.test(sc) && !!(await c.eval('!!' + ui('#dept'))));
    await shot('7-scope');
    await press('#dept');
    await until(ui('#popup') + '?.open===true');
    check('部门开关可切换', /改为显示/.test(await text('#popup')));
    // 关掉后卡片上部门和级别都不显示
    await press('#cancel');
    await until('!' + ui('#popup') + '?.open');
    await press('#peers');
    await until('!!' + ui('.prize h3'));
    const offH3 = await c.eval(`(()=>{const t=document.getElementById('annual-badges-host').shadowRoot.querySelector('.prize h3')?.innerText||'';return{sep:(t.match(/　·　/g)||[]).length,level:/\\d级/.test(t)}})()`);
    check('开关关闭后部门和级别都不显示', offH3.sep === 1 && !offH3.level, offH3);
    await press('#scope');
    await until(ui('#popup') + '?.open===true');
    await press('#dept');
    await until(ui('#popup') + '?.open===true');
    await press('#cancel');

    // 6) 关闭
    await press('#exit');
    await until("!document.getElementById('annual-badges-host')");
    check('关闭后清除画像', true);
    report.passed = report.checks.every(x => x.ok);
  } catch (e) {
    report.error = String(e && e.message || e).slice(0, 400);
    try { if (c) await maskedShot(c, path.join(out, '20261220-badges-green-failure.png'), report); } catch {}
  } finally {
    try { if (c) await c.close(); } catch {}
    // 隔离 Hub 没确认退出（抛错或进程还在）：判失败，原登录目录只核对不删（quitOk:false）。
    let quitOk = true;
    try { if (hub) { report.teardown = await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } } catch (e) { quitOk = false; report.passed = false; report.teardownError = String(e.message || e).slice(0, 200); check('隔离 Hub 正常退出', false, report.teardownError); }
    // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改
    try {
      const done = codeAgentLogin.finish({ dataDir, quitOk });
      report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
      if (!done.settingsUnchanged) { report.passed = false; check('原登录目录的设置文件未被改动', false, done.changed); }
    } catch (e) { report.passed = false; report.codeAgentFinishError = String(e.message || e).slice(0, 200); }
    report.finishedAt = new Date().toISOString();
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
