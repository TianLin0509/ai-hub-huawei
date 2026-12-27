'use strict';
// 圆桌界面重做真界面端到端（2026-12-21）：隔离 Hub、真界面真 IPC；三位成员的网站地址都指向本机假网页，全程不访问任何 AI 网站、不需要登录。
// 默认把「窗口切到系统全屏」这一步换成替身，免得在开发机上弹窗；--native-fullscreen 时走真窗口（绿区用）。
// --native-fullscreen 时另开主进程调试口，用 webContents.sendInputEvent 发真 Esc（走主进程 before-input-event，和真键盘同一条路）。
// 用法：node tests/e2e-20261221-roundtable-redesign-cdp.js [--out 目录] [--native-fullscreen]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..'), argv = process.argv.slice(2), j = JSON.stringify;
const NATIVE = argv.includes('--native-fullscreen');
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(REPO, 'artifacts', '20261221-roundtable-redesign'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const T = 'wrt-e2e1221redo', T2 = 'wrt-e2e1221two', DS = 'web-e2e1221ds', GPT = 'web-e2e1221gpt', GEM = 'web-e2e1221gem';
const QUESTION = '如何评估 MU-MIMO 调度的增益？请给出评估口径与仿真配置建议。';
const LONG = Array.from({ length: 30 }, (_, i) => `${i + 1}. 逐 TTI 对齐随机种子，分别看小区平均吞吐和 5% 边缘吞吐。`).join('\n');

function seed(data, site) {
  const t = Date.now() - 20 * 60000;
  const item = (id, site, url) => ({ id, site, identity: 'main', roundtableId: T, title: '', customTitle: '', url, createdAt: t, lastActiveAt: t, lastCompletedAt: t, unread: false, engine: 'embed' });
  fs.writeFileSync(path.join(data, 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: false }, items: [item(DS, 'deepseek', site + '?site=deepseek'), item(GPT, 'chatgpt', site + '?site=chatgpt'), item(GEM, 'gemini', site + '?site=gemini')] }));
  const job = (r, member, text) => ({ id: r + member, requestId: 'q' + r + member, member, prompt: QUESTION, status: 'done', phase: 'attempted', text, error: '', baseline: null, anchor: null, url: '', mode: '', updatedAt: t });
  const round = (id, kind, prompt, at) => ({ id, kind, style: kind === 'discuss' ? 'debate' : undefined, prompt, fresh: false, createdAt: at, jobs: [job(id, DS, '**结论：先对齐基线。**\n\n' + LONG), job(id, GPT, '先看口径，再看配置。'), job(id, GEM, '先固定调度准则。')] });
  fs.writeFileSync(path.join(data, 'web-roundtables.json'), j({ version: 1, tables: [{ id: T, title: QUESTION, members: [DS, GPT, GEM], ownedMembers: [DS, GPT, GEM], captain: DS, createdAt: t, updatedAt: t,
    rounds: [round('r1', 'ask', QUESTION, t), round('r2', 'discuss', '', t + 300000)] },
    { id: T2, title: '第二场', members: [DS, GPT, GEM], ownedMembers: [], captain: DS, createdAt: t, updatedAt: t, rounds: [] }] }));
}

async function main() {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rt-redesign-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'workspaces');
  for (const d of [OUT, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  const server = http.createServer((_q, r) => { r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end('<!doctype html><title>本机假网页</title><p>本机假网页'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${server.address().port}/`;
  seed(data, site);
  const extraEnv = { HUB_WEB_SESSIONS_FIXTURE_URL: site, AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' };
  const result = { ok: false, nativeFullscreen: NATIVE, checks: [], rendererErrors: [] };
  const check = (name, ok, detail) => { result.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail).slice(0, 260)}`); if (!ok) throw new Error('检查不通过：' + name); };
  let hub, c, mainProc;
  try {
    // 后台窗口模式会把 setFullScreen 换成空操作（core/e2e-desktop-sandbox.js），测系统全屏必须开真窗口。
    if (NATIVE) process.env.HUB_E2E_SHOW_WINDOWS = '1';
    const inspect = NATIVE ? await freePort() : 0;
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: NATIVE ? 'visible' : 'background', label: 'rt-redesign', extraEnv, extraArgs: NATIVE ? [`--inspect=127.0.0.1:${inspect}`] : [] });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') result.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* 非 JSON */ } });
    await c.send('Runtime.enable'); await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* 还没就绪 */ } await sleep(120); } throw new Error('等待超时：' + what); };
    const click = async sel => {
      const at = await until(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.getBoundingClientRect().width>0);if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:null})()`, '可点 ' + sel);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...at });
    };
    const shot = async name => { await sleep(200); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, `20261221-${name}.png`), Buffer.from(s.data, 'base64')); };
    // 重新提取平时收在「更多」里：看不见就先点开更多，和用户的路径一样。
    const setView = async v => { await click('[data-wrt="toggle-view"]'); await click(`[data-wrt-view="${v}"]`); };
    const setMode = async m => { await click('[data-wrt="toggle-mode"]'); await click(`[data-wrt-mode="${m}"]`); };
    const clickReread = async () => { if (!(await count('[data-wrt-job="reread"]'))) await click('[data-wrt-job-menu]'); await click('[data-wrt-job="reread"]'); };
    const count = sel => c.eval(`[...document.querySelectorAll(${j(sel)})].filter(e=>e.getBoundingClientRect().width>0).length`);

    await until(`document.readyState==='complete'&&!!window.WorkspaceController?.openNewSessionModal`, '界面就绪', 90000);
    const coding = !!(await count('#btn-coding-web'));
    if (coding) await click('#btn-coding-web');
    else if (!(await count(`[data-wrt-open="${T}"]`))) await click('.sidebar-web-head');
    await click(`[data-wrt-open="${T}"]`);
    await until(`!!document.querySelector('.wrt-question')?.textContent`, '圆桌打开');
    const box = await c.eval(`(()=>{const h=s=>document.querySelector(s).getBoundingClientRect().height;return {panel:h('#web-roundtable-panel .wrt-surface'),reading:h('.wrt-reading-scroll'),composer:h('.wrt-composer'),bar:getComputedStyle(document.querySelector('[data-wrt="submit-round"]')).borderRadius,over:document.documentElement.scrollWidth}})()`);
    check('操作区不超过面板高度 15%，阅读区超过 75%', box.composer / box.panel <= 0.15 && box.reading / box.panel >= 0.75 && box.over <= 1440, box);
    check('没选过界面时默认并排对照，三家同屏', await c.eval(`document.querySelector('.wrt-surface').dataset.view`) === 'side' && await count('.wrt-col') === 3);
    await shot('01a-side');
    await click('[data-wrt="toggle-history"]');
    check('轮次记录点开有两轮', await count('.wrt-time-item') === 2);
    await click('.wrt-draft-input');
    check('点别处轮次记录收起', await count('.wrt-time-item') === 0);
    await setView('read');
    await c.eval(`document.querySelector('.wrt-tabs .wrt-acts').scrollIntoView({block:'end'})`);
    check('阅读页签显示四个图标，没有文字按钮，各有名称', j(await c.eval(`[...document.querySelectorAll('.wrt-tabs .wrt-acts button')].filter(b=>b.getBoundingClientRect().width>0).map(b=>[b.textContent.trim(),b.getAttribute('aria-label').replace(/（\\d+ 字）$/,'')])`)) === j([['', '复制全文'], ['', '引用到下一轮'], ['', '打开原网页'], ['', '更多']]));
    await click('[data-wrt-job-menu]');
    check('更多里有重新提取', await count('.wrt-more [data-wrt-job="reread"]') === 1);
    await shot('01-done');
    await click('.wrt-draft-input');
    check('点别处收起回答的更多菜单', await count('.wrt-more .wrt-menu') === 0);

    await c.eval(`(async()=>{const ipc=require('electron').ipcRenderer;const base=await ipc.invoke('web-roundtable:list');
      window.__push=(st)=>{const d=JSON.parse(JSON.stringify(base)),t=d.tables[0],r=t.rounds.at(-1);t.busy=st.some(x=>['streaming','sending','unconfirmed'].includes(x[0]));
        st.forEach((x,i)=>Object.assign(r.jobs[i],{status:x[0],statusText:x[1],text:x[2],error:x[3]||''}));ipc.emit('web-roundtable:changed',{},d);};
      window.__real=ipc.invoke.bind(ipc);${NATIVE ? '' : `ipc.invoke=(ch,...a)=>ch==='preview:set-immersive'?Promise.resolve({ok:true}):window.__real(ch,...a);`}return true})()`);
    await c.eval(`__push([['done','已完成','答完'],['streaming','正在回答','写到一半'],['sending','正在发送','']])`);
    await click('.wrt-draft-input');
    await c.send('Input.insertText', { text: '边答边打字' });
    await c.eval(`(()=>{window.__box=document.querySelector('.wrt-draft-input');for(let i=0;i<20;i++)__push([['done','已完成','答完'],['streaming','正在回答','写到一半'+'。'.repeat(i)],['sending','正在发送','']]);return true})()`);
    check('回答刷新 20 次，输入框还是同一个、焦点和文字都在', await c.eval(`document.querySelector('.wrt-draft-input')===__box&&document.activeElement===__box&&__box.value==='边答边打字'`));
    check('回答中：显示全部停止，不显示发送', await count('[data-wrt="stop-all"]') === 1 && await count('[data-wrt="submit-round"]') === 0);
    await shot('02-running');

    await click('[data-wrt="toggle-menu"]');
    await c.eval(`__push([['done','已完成','答完'],['streaming','正在回答','又来一段'],['sending','正在发送','']])`);
    check('菜单不会被回答刷新关掉', await count('.wrt-bar .wrt-menu button') >= 3);
    await click('.wrt-caption');
    check('点别处菜单关闭', await count('.wrt-menu') === 0);

    await c.eval(`__push([['done','已完成','答完'],['attention','需要确认','写完了','没有结束信号，请核对'],['error','没有发出','','该网页尚未登录。请在原网页登录后再发送']])`);
    await click(`[data-wrt-pick-a="${GEM}"]`);
    check('失败：第一个按钮是去登录', await c.eval(`document.querySelector('.wrt-lead button').textContent`) === '去登录');
    await shot('03-failed');
    await c.eval(`__real('web-roundtable:list').then(d=>{Object.assign(d.tables[0].rounds.at(-1).jobs[2],{status:'error',statusText:'没有发出',text:'',error:'公司网络拦截',gateBlocked:true});require('electron').ipcRenderer.emit('web-roundtable:changed',{},d);return true})`);
    check('放行没成功：说清差哪一步，主按钮是打开网页放行', (await c.eval(`document.querySelector('.wrt-gate').textContent`)).includes('接受风险并访问') && await c.eval(`document.querySelector('.wrt-lead button').textContent`) === '打开网页放行');
    check('放行提示不是红字，页签写需要放行', await c.eval(`getComputedStyle(document.querySelector('.wrt-gate strong')).color===getComputedStyle(document.querySelector('.wrt-caption')).color&&document.querySelector('.wrt-member-pill.on .wrt-mark').title==='需要放行'`));
    await shot('03b-gate');
    await c.eval(`__push([['done','已完成','答完'],['attention','需要确认','写完了','没有结束信号，请核对'],['error','没有发出','','该网页尚未登录。请在原网页登录后再发送']])`);
    await click(`[data-wrt-pick-a="${GPT}"]`);
    check('等待确认：第一个按钮是确认完成', await c.eval(`document.querySelector('.wrt-lead button').textContent`) === '确认完成');
    await shot('04-attention');

    // 提取线接口：reextracting / recoveryRequired / copyAnswer（后端用替身，只核对界面怎么接）
    await c.eval(`(()=>{window.__extra=(p,id)=>{const ipc=require('electron').ipcRenderer;return __real('web-roundtable:list').then(d=>{const t=d.tables[0];Object.assign(t.rounds.at(-1).jobs.find(x=>x.member===id),p);t.busy=!!p.reextracting;return d;});};
      const prev=require('electron').ipcRenderer.invoke;window.__rr=[];
      // 与后端同样的先后：先推「重读中」，失败时带状态返回 ok:false，状态推送稍后才到。
      const emit=d=>require('electron').ipcRenderer.emit('web-roundtable:changed',{},d);
      require('electron').ipcRenderer.invoke=async(ch,p,...a)=>{if(ch!=='web-roundtable:reread')return prev(ch,p,...a);__rr.push(p);
        if(p.preview)return {ok:true,reason:'missing'};
        if(p.copyAnswer)return __extra({status:'done',statusText:'已完成',text:'选中的回答'},'${GPT}');
        emit(await __extra({status:'sent',statusText:'等待回答',text:'',reextracting:true},'${GPT}'));
        const d=await __extra({status:'attention',statusText:'需要确认',text:'',recoveryRequired:true,error:'提取失败，没有读到回答'},'${GPT}');
        setTimeout(()=>emit(d),80);return {...d,ok:false,error:'提取失败，没有读到回答'};};
      window.__unhook=()=>{require('electron').ipcRenderer.invoke=prev;};return true})()`);
    await c.eval(`__extra({status:'sent',statusText:'等待回答',text:'',reextracting:true},'${GPT}').then(d=>{require('electron').ipcRenderer.emit('web-roundtable:changed',{},d);return true})`);
    check('重读时页签显示「重读中」，停止可点', await c.eval(`document.querySelector('.wrt-member-pill.on .wrt-mark').title==='重读中'&&!document.querySelector('[data-wrt-job="stop"]').disabled`));
    await click('.wrt-draft-input'); // 正在打字时不会自动跳走，先看圆桌里的按钮
    await c.eval(`__extra({status:'attention',statusText:'需要确认',text:'',recoveryRequired:true,allowSelection:true,error:'提取失败，没有读到回答'},'${GPT}').then(d=>{require('electron').ipcRenderer.emit('web-roundtable:changed',{},d);return true})`);
    check('提取失败：可直接重读、补录、采用选区或跳过', j(await c.eval(`[...document.querySelectorAll('.wrt-lead button')].slice(0,4).map(b=>b.textContent)`)) === j(['重新提取', '补录回答', '复制回答进圆桌', '跳过本轮']));
    await shot('04b-recover');
    await click('[data-wrt-job="copy-answer"]');
    await setView('chat');
    await until(`[...document.querySelectorAll('.wrt-md')].some(e=>e.textContent.includes('选中的回答'))`, '复制的回答进圆桌');
    await setView('read'); await click(`[data-wrt-pick-a="${GPT}"]`);
    check('复制回答进圆桌：带 copyAnswer 调用重读接口，不强制读最新', await c.eval(`__rr.length===1&&__rr[0].copyAnswer===true&&__rr[0].force===false`));
    // 用户亲手点的重读立即失败：调用结果先到、状态推送后到，也要带到原网页
    await clickReread();
    check('重读失败：圆桌立刻收下失败状态，不能手选时提供补录', await until(`document.querySelector('.wrt-lead [data-wrt-job="manual"]')?.textContent==='补录回答'`, '失败状态'));
    await until(`!!document.querySelector('dialog.wrt-editor[open]')`, '补录窗口');
    await click('.wrt-editor [data-cancel]');
    check('重读失败不会带离圆桌', await count('.wrt-native[data-wrt-native="${GPT}"]')===1);
    await click('[data-wrt-job="view"]');
    await until(`document.querySelector('#web-roundtable-panel').hidden`, '手动去原网页');
    await until(`(async()=>{const s=await __real('web-sessions:list');return s.items.every(i=>i.url.startsWith(${j(site)}))})()`, '成员网址都在本机');
    await c.eval(`__unhook()||true`);
    // 按下和松开之间网页状态变了、侧栏要重画：这次点击不能丢（12-22 绿区真机在这里失败过）。
    if (coding && (await count('#btn-expand-sidebar'))) await click('#btn-expand-sidebar');
    const row = await c.eval(`(()=>{const r=document.querySelector('[data-wrt-open="${T}"]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...row });
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...row });
    await c.eval(`__real('web-sessions:list').then(d=>{d.items[0].displayTitle='标题刚变了';require('electron').ipcRenderer.emit('web-sessions:changed',{},d);return true})`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...row });
    await until(`!document.querySelector('#web-roundtable-panel').hidden`, '回到圆桌');
    check('侧栏在点到一半时刷新，点击照样生效', true);
    await c.eval(`__push([['done','已完成','答完'],['attention','需要确认','写完了','没有结束信号，请核对'],['error','没有发出','','该网页尚未登录。请在原网页登录后再发送']])`);


    await setMode('debate'); await click('[data-wrt="toggle-mode"]'); await click('[data-wrt="toggle-preset"]');
    check('提示词弹层可编辑', await count('.wrt-preset-editor') === 1);
    await click('[data-wrt="cancel-preset"]');
    await setMode('ask'); await setView('side');
    check('并排：三位成员同屏', await count('.wrt-col') === 3);
    check('三位成员在同一行', await c.eval(`new Set([...document.querySelectorAll('.wrt-col')].map(e=>Math.round(e.getBoundingClientRect().top))).size`) === 1);
    await shot('05-side-by-side');
    await c.eval(`(()=>{window.__theme=document.documentElement.dataset.theme;document.documentElement.dataset.theme='dark';return true})()`);
    await shot('05b-dark');
    await c.eval(`(()=>{document.documentElement.dataset.theme=__theme;return true})()`);
    await setView('chat'); check('群聊：两轮连着', await count('.wrt-round') >= 1 && await c.eval(`document.querySelectorAll('.wrt-round').length`) === 2); await shot('05c-chat');
    await setView('list'); check('名册：左边三家，右边一篇', await count('.wrt-row-item') === 3 && await count('[data-wrt-job-id]') === 1); await shot('05d-list');
    await setView('read');

    await click('[data-wrt="fullscreen"]');
    await until(`document.querySelector('#web-roundtable-panel').classList.contains('wrt-fullscreen')`, '进入全屏');
    let winExpr, fsIs;
    if (NATIVE) {
      mainProc = await connectCDP((await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json())[0].webSocketDebuggerUrl);
      winExpr = `process.mainModule.require('electron').BrowserWindow.getAllWindows().find(w=>!w.isDestroyed()&&/index\\.html/.test(w.webContents.getURL()))`;
      fsIs = async (want, what) => { for (const end = Date.now() + 10000; Date.now() < end; await sleep(150)) if (await mainProc.eval(`${winExpr}.isFullScreen()`) === want) return true; throw new Error('等待超时：' + what); };
      check('第一次进入时窗口就是系统全屏', await fsIs(true, '首次系统全屏进入'));
    }
    const full = await c.eval(`(()=>{const r=document.querySelector('#web-roundtable-panel').getBoundingClientRect(),h=document.elementFromPoint(20,20);return {x:r.x,y:r.y,w:r.width,h:r.height,iw:innerWidth,ih:innerHeight,top:!!h?.closest('#web-roundtable-panel')}})()`);
    check('全屏铺满窗口，左上角没有被别的栏盖住', full.x === 0 && full.y === 0 && Math.abs(full.w-full.iw)<1 && Math.abs(full.h-full.ih)<1 && full.top, full);
    await shot('06-fullscreen');
    // 12-22：系统全屏的 Esc 由主进程 before-input-event 拦真实按键，CDP 注入的按键不经过它，所以两种模式都点按钮退出；
    // Esc 真按键退出未自动化验证，由黄区真键盘补验。
    await click('[data-wrt="fullscreen"]');
    await until(`!document.querySelector('.wrt-fullscreen')&&!document.body.classList.contains('wrt-fullscreen-active')`, '退出全屏');
    check('退出全屏后回到原位', await count('#app-toolbar') === 1);
    if (NATIVE) { // 真 Esc：主进程给主窗口发按键，经 before-input-event 退出系统全屏
      check('按钮退出后系统全屏也已退出', await fsIs(false, '系统全屏退出'));
      await click('[data-wrt="fullscreen"]');
      await until(`document.querySelector('#web-roundtable-panel').classList.contains('wrt-fullscreen')`, '再次进入全屏');
      check('再次进入时窗口是系统全屏', await fsIs(true, '系统全屏进入'));
      await mainProc.eval(`(()=>{const w=${winExpr};w.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});w.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});return true})()`);
      await until(`!document.querySelector('.wrt-fullscreen')&&!document.body.classList.contains('wrt-fullscreen-active')`, '按 Esc 退出全屏');
      check('按 Esc 退出：界面回到原位、系统全屏已退出', await count('#app-toolbar') === 1 && await fsIs(false, 'Esc 后系统全屏退出'));
      await shot('06b-esc-exit');
      // 退出后不等窗口还原马上再进：迟到的「已退出」事件不能把新的全屏冲掉。
      await click('[data-wrt="fullscreen"]'); await fsIs(true, '连点前进入全屏');
      await c.eval(`(async()=>{const ipc=require('electron').ipcRenderer;document.querySelector('[data-wrt="fullscreen"]').click();while(document.querySelector('.wrt-fullscreen'))await new Promise(r=>setTimeout(r,5));document.querySelector('[data-wrt="fullscreen"]').click();return !!ipc})()`);
      await sleep(2000);
      const settled = { ui: await c.eval(`document.querySelector('#web-roundtable-panel').classList.contains('wrt-fullscreen')`), native: await mainProc.eval(`${winExpr}.isFullScreen()`) };
      check('退出后马上再进：界面和窗口都停在全屏', settled.ui && settled.native, settled);
      await click('[data-wrt="fullscreen"]'); await fsIs(false, '收尾退出全屏');
    }

    // 休眠的成员没有发出记录，重新提取会在主进程就地报错，不会打开网站
    await c.eval(`(async()=>{const d=await __real('web-roundtable:list');require('electron').ipcRenderer.emit('web-roundtable:changed',{},d);return true})()`);
    await clickReread();
    check('重新提取失败后按钮恢复可点', !!await until(`(()=>{const b=document.querySelector('[data-wrt-job="reread"]');return b&&!b.disabled&&b.textContent==='重新提取'})()`, '按钮恢复'));
    // ── 审查第 1 轮 7 项的回归 ──
    const choose = (sel, value) => c.eval(`(()=>{const s=document.querySelector(${j(sel)});s.value=${j(value)};s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
    const type = async text => { await click('.wrt-draft-input'); await c.eval(`(()=>{const b=document.querySelector('.wrt-draft-input');b.value='';return true})()`); await c.send('Input.insertText', { text }); };
    await type('甲桌草稿');
    await click('[data-wrt="toggle-menu"]'); await choose('.wrt-pick', T2);
    check('换桌不带走草稿；还没提问的圆桌列出成员', await c.eval(`document.querySelector('.wrt-draft-input').value`) === '' && await count('.wrt-mrow') === 3);
    await c.eval(`__real('web-roundtable:list').then(d=>{['ready','loading','login'].forEach((w,i)=>{d.tables[1].memberInfo[i].warm=w});require('electron').ipcRenderer.emit('web-roundtable:changed',{},d);return true})`);
    check('预热状态：可以提问、正在打开、去登录', j(await c.eval(`[...document.querySelectorAll('.wrt-mrow')].map(r=>r.querySelector('.wrt-warm,button').textContent.trim())`)) === j(['可以提问', '正在打开', '去登录']));
    await shot('08-warm');
    await click('[data-wrt="toggle-mode"]');
    check('首轮可以选要不要开新对话，默认勾上', await c.eval(`document.querySelector('[data-wrt-fresh]')?.checked`) === true);
    await type('乙桌草稿'); await click('[data-wrt="toggle-menu"]'); await choose('.wrt-pick', T);
    check('换回来草稿还在', await c.eval(`document.querySelector('.wrt-draft-input').value`) === '甲桌草稿');
    await setView('side'); await click(`[data-wrt-focus="${GPT}"]`);
    check('并排里点名字只看这一家，另两家收成侧条', await count('.wrt-col') === 1 && await count('.wrt-rail') === 2);
    // 页面里还选着字也要照常换（12-22：旧代码选着字点侧条，正文不换）。
    await c.eval(`(()=>{getSelection().selectAllChildren(document.querySelector('.wrt-col header strong') || document.querySelector('.wrt-col header'));return true})()`);
    await click(`[data-wrt-rail="${DS}"]`);
    const railed = await c.eval(`({member:document.querySelector('.wrt-col [data-wrt-native]')?.dataset.wrtNative,focus:[...document.querySelectorAll('[data-wrt-focus]')].map(e=>e.dataset.wrtFocus),cols:document.querySelectorAll('.wrt-col').length,selected:String(getSelection()).slice(0,20)})`);
    check('点侧条换成那一家，名字和原网页对得上', railed.member === DS && railed.focus.join() === DS, railed);
    await click('[data-wrt="unfold-all"]'); await setView('read');
    await setMode('summary'); await click('[data-wrt="toggle-mode"]');
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer,prev=ipc.invoke;ipc.invoke=(ch,...a)=>{if(ch==='web-roundtable:update'){ipc.invoke=prev;return Promise.resolve({ok:false,error:'测试：更新失败'});}return prev(ch,...a);};return true})()`);
    await choose('[data-wrt-lead]', GPT);
    await until(`document.querySelector('[data-wrt-lead]').value===${j(DS)}`, '切队长失败后退回原队长');
    check('切队长失败：显示退回后端认的队长', true);
    await click('[data-wrt-mode="ask"]');
    // 重读卡在网页加载时点全部停止，按钮马上能再点
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer,prev=ipc.invoke;window.__un2=()=>{ipc.invoke=prev;};window.__n=0;ipc.invoke=(ch,p,...a)=>{
      if(ch==='web-roundtable:reread'){__n++;__real('web-roundtable:list').then(d=>{Object.assign(d.tables.find(t=>t.id===${j(T)}).rounds.at(-1).jobs[0],{status:'sent',statusText:'等待回答',reextracting:true});d.tables.find(t=>t.id===${j(T)}).busy=true;ipc.emit('web-roundtable:changed',{},d);});return new Promise(()=>{});}
      if(ch==='web-roundtable:stop')return __real('web-roundtable:list').then(d=>{Object.assign(d.tables.find(t=>t.id===${j(T)}).rounds.at(-1).jobs[0],{status:'stopped',statusText:'已停止'});return d;});return prev(ch,p,...a);};return true})()`);
    await click(`[data-wrt-pick-a="${DS}"]`); await clickReread(); await click('[data-wrt="stop-all"]');
    await clickReread();
    check('停止后马上能再重新提取', await until('window.__n===2', '第二次重读发出'));
    await c.eval(`(async()=>{__un2();require('electron').ipcRenderer.emit('web-roundtable:changed',{},await __real('web-roundtable:list'));return true})()`);
    if (!NATIVE) { // 退出全屏失败时保持可重试
      await click('[data-wrt="fullscreen"]');
      await c.eval(`(()=>{const ipc=require('electron').ipcRenderer,prev=ipc.invoke;ipc.invoke=(ch,...a)=>{if(ch==='preview:set-immersive'){ipc.invoke=prev;return Promise.resolve({ok:false,error:'测试'});}return prev(ch,...a);};return true})()`);
      await click('[data-wrt="fullscreen"]'); await sleep(200);
      check('退出全屏失败：按钮仍是退出全屏，可再点', await c.eval(`document.querySelector('[data-wrt="fullscreen"]').getAttribute('aria-label')`) === '退出全屏');
      await click('[data-wrt="fullscreen"]'); await until(`!document.querySelector('.wrt-fullscreen')`, '再点一次退出');
    }
    await click('[data-wrt="new"]'); await choose('[data-wrt-captain-site]', 'chatgpt'); await click('[data-wrt="cancel-setup"]'); await click('[data-wrt="new"]');
    check('新建时改过队长再重进：显示的就是默认队长', await c.eval(`document.querySelector('[data-wrt-captain-site]').value`) === 'deepseek');
    check('选成员页：六家可选', await count('.wrt-cand') === 6);
    await shot('07-setup');
    await click('[data-wrt="cancel-setup"]'); await click('[data-wrt="close"]');
    check('关闭后回到主页', await count('#web-roundtable-panel') === 0);
    check('界面没有报错', result.rendererErrors.length === 0, result.rendererErrors);
    result.ok = true;
  } catch (e) {
    result.error = e.stack; console.error(e.message);
    try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, '20261221-failure.png'), Buffer.from(s.data, 'base64')); } catch { /* 截不到 */ }
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    try { await mainProc?.close(); } catch { /* 已关 */ }
    server.close();
    if (hub) { try { await gracefulQuit(hub); } catch (e) { result.ok = false; result.teardownError = e.message; } }
    fs.writeFileSync(path.join(OUT, '20261221-result.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    console.log(j({ ok: result.ok, checks: result.checks.length, nativeFullscreen: NATIVE, teardownError: result.teardownError }));
    if (!result.ok) process.exitCode = 1;
  }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
