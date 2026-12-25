'use strict';
// 任意两个功能页互相切换（每个「从甲到乙」都走一遍）：乙要真的露在最上面，左栏停在乙。甲没收起会盖住乙、还会把选中态弹回去。
// 另查：开着会话时进功能页，会话名和路径不能把页签和搜索框挤走；全新用户第二次启动不出现「侧栏改了」的提示。
// 真 Hub 真页面，隔离数据，不登录。用法：node tests/e2e-20261225-rail-pairs-cdp.js [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const argv = process.argv.slice(2), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(__dirname, '..', 'artifacts', '20261225-rail-pairs'));
(async () => {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-pair-')), at = (...p) => path.join(root, ...p), home = at('home');
  for (const d of [OUT, at('data'), at('work'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(at('work', '.aiwork-root'), '');
  const checks = [], check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); };
  let hub, c;
  const start = async () => {
    const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    hub = await launchIsolatedHub({ dataDir: at('data'), port, windowMode: 'hidden', label: 'rail-pair', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: at('work'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Runtime.enable'); await c.send('Page.enable'); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const end = Date.now() + 60000; ; await sleep(150)) { if (await c.eval(`document.querySelectorAll('#rail-cats .rail-cat').length===6&&!document.querySelector('.boot-splash-layer')&&typeof themeController==='object'`).catch(() => false)) break; if (Date.now() > end) throw new Error('界面没就绪'); }
    await c.eval(`document.head.append(Object.assign(document.createElement('style'),{textContent:'.meeting-source-grid{visibility:hidden!important}'}))`);
  };
  const stop = async () => { try { await c?.close(); } catch { /* 已关 */ } if (hub) { const h = hub; hub = null; await gracefulQuit(h); } };
  const tip = () => c.eval(`[...document.querySelectorAll('body *')].some(e=>e.children.length===0&&/左侧功能归成了 6 类/.test(e.textContent)&&e.getClientRects().length>0)`);
  try {
    await start(); await sleep(6000); check('全新用户第一次启动：不提示', !await tip()); await stop();
    fs.writeFileSync(at('data', 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));   // 这个文件也算历史，第一次启动时不能有
    await start(); let seen = false; for (let i = 0; i < 65 && !seen; i++) { seen = await tip(); await sleep(100); } check('全新用户第二次启动：还是不提示', !seen);

    // 像用户点页签那样，用外壳自己的按钮切；先各开一次，记下每页最上面那层是谁。
    await c.eval(`void(window.__pairs=null,window.__pairsAt={阶段:'先各开一次',起:Date.now()},(async()=>{
      // 隐藏窗口里网页自己的计时器会被压到约 1 秒一次，用 Node 的计时器。
      const nodeTimer=require('node:timers').setTimeout,wait=ms=>new Promise(r=>nodeTimer(r,ms)),cur=()=>document.querySelector('#scene-rail .cw-current')?.id||'';
      // 隐藏窗口里重画也会被压慢，左栏选中态要等下一次重画才更新。先量原来的频率记进结果，再按正常屏幕的节奏（约 16 毫秒）驱动。
      const raf=window.requestAnimationFrame.bind(window);let frames=0,on=true;const tick=()=>{frames++;if(on)raf(tick)};raf(tick);await wait(2000);on=false;
      window.requestAnimationFrame=cb=>nodeTimer(()=>cb(performance.now()),16);window.cancelAnimationFrame=t=>require('node:timers').clearTimeout(t);
      const CATS=require('./'+'rail-categories').CATS;
      const go=async id=>{const g=CATS.find(x=>x.items.includes(id));document.querySelector('#rail-cats [data-key="'+g.id+'"]').click();for(let i=0;i<12;i++){const t=document.querySelector('#cat-tabs [data-key="'+id+'"]');if(t){t.click();break}if(cur()===id)break;await wait(20)}};
      const layer=()=>{const pts=[[760,130],[300,300],[1000,600]];return pts.map(([x,y])=>{let e=document.elementFromPoint(x,y);while(e&&e.parentElement&&!e.id)e=e.parentElement;for(let n=e;n;n=n.parentElement){if(n.parentElement===document.body||n.parentElement?.id==='app-body'||n.parentElement?.id==='app-container')return n.id||n.className}return e?.id||''}).join('|')};
      const ids=[];for(const g of CATS)for(const id of g.items){const b=document.getElementById(id);if(b&&!b.hidden&&b.style.display!=='none'&&id!=='btn-home')ids.push(id)}
      const home=async()=>{document.querySelector('#rail-cats [data-key="chat"]').click();await wait(250)};
      const own={},first={};for(const id of ids){await home();await go(id);
        // 等画面稳定 0.6 秒不变再记；稳定前出现过的样子也留下，方便查是谁短暂盖在上面。
        const seen=[],t0=performance.now();let same=0,last='';while(same<12&&performance.now()-t0<6000){await wait(50);const now=layer();if(now===last)same++;else{same=0;last=now;seen.push(Math.round(performance.now()-t0)+'ms '+now)}}own[id]=last;first[id]=seen;window.__pairsAt.开过=Object.keys(own).length}
      const bad=[],took=[];let n=0;
      // 完全有向图的一笔画：每个「从甲到乙」正好走一次。
      const next=new Map(ids.map(a=>[a,ids.filter(b=>b!==a)])),st=[ids[0]],path=[];while(st.length){const v=st.at(-1),r=next.get(v);if(r.length)st.push(r.pop());else path.push(st.pop())}path.reverse();
      await home();await go(path[0]);await wait(300);
      for(let i=1;i<path.length;i++){const a=path[i-1],b=path[i];await go(b);let ok=false;const t0=performance.now();while(!ok&&performance.now()-t0<3000){await wait(20);ok=cur()===b&&layer()===own[b]}took.push(Math.round(performance.now()-t0));
        n++;Object.assign(window.__pairsAt,{阶段:'两两切换',次:n,共:path.length-1,错:bad.length,例:bad.slice(0,5),毫秒:Date.now()-window.__pairsAt.起});if(ok){await wait(30);ok=cur()===b}if(!ok){bad.push(a+' → '+b+'（停在 '+cur()+'，最上面 '+layer()+'）');await home();await go(b);await wait(300)}}
      took.sort((x,y)=>x-y);return{ids:ids.length,n,bad,own,first,原重画每秒:frames/2,中位毫秒:took[took.length>>1],最慢毫秒:took.at(-1)}})().then(r=>window.__pairs=r,e=>window.__pairs={error:String(e&&e.stack||e)}))`);
    let run = null; for (const end = Date.now() + 480000; !run && Date.now() < end; await sleep(500)) run = await c.eval('window.__pairs');
    if (!run || run.error) throw new Error('两两切换没跑完：' + (run ? run.error : '超时 ' + j(await c.eval('window.__pairsAt'))));
    check(`${run.ids} 个功能页两两切换 ${run.n} 次，都露在最上面、停对页签`, run.n === run.ids * (run.ids - 1) && !run.bad.length, { 错: run.bad.length, 原重画每秒: run.原重画每秒, 中位毫秒: run.中位毫秒, 最慢毫秒: run.最慢毫秒, 例: run.bad.slice(0, 40) });
    console.log('每页最上面：' + j(run.own)); console.log('规则页出现过程：' + j(run.first['btn-rules']));
    check('每页记下的都是这一页自己，不是主页或别的页', new Set(Object.values(run.own)).size >= run.ids - 1 && !Object.values(run.own).some(x => /terminal-panel|^$/.test(x)), Object.entries(run.own).filter(([, x]) => /terminal-panel|^$/.test(x)));
    fs.writeFileSync(path.join(OUT, 'pairs.json'), JSON.stringify(run, null, 1));

    // 从会藏起会话区的页（规则、进展）进资源、回顾，再点「返回」：主区不能空白（收起它们时会话区不会自己回来）。
    const back = await c.eval(`(async()=>{
      const nodeTimer=require('node:timers').setTimeout,wait=ms=>new Promise(r=>nodeTimer(r,ms)),out=[],shown=e=>!!e&&e.getClientRects().length>0;
      const from=['btn-rules','btn-progress'].filter(id=>{const b=document.getElementById(id);return b&&!b.hidden&&b.style.display!=='none'});
      for(const a of from)for(const b of ['btn-rail-capabilities','btn-rail-memo']){
        document.querySelector('#rail-cats [data-key="chat"]').click();await wait(250);
        document.getElementById(a).click();await wait(300);document.getElementById(b).click();await wait(400);
        const x=[...document.querySelectorAll('#hub-workspace [data-hw-close]')].find(shown);if(!x){out.push({a,b,ok:false,why:'没有返回按钮'});continue}
        x.click();await wait(400);
        const under=document.elementFromPoint(800,450),host=under?.closest('#rules-panel,#progress-panel,#terminal-panel,#meeting-room-panel,[id$="-panel"]');
        out.push({a,b,ok:!!host&&shown(host),露出:host?.id||under?.id||under?.className||''})}
      return out})()`);
    check('从规则、进展进资源或回顾再返回：主区不空白', back.length >= 2 && back.every(x => x.ok), back);

    // 开着会话时进会议页：会话名和路径仍写在顶栏里（会议页不改写它们），页签和搜索框都不能被挤。
    const bar = async () => { await sleep(500); return c.eval(`(()=>{const t=document.getElementById('cat-tabs').getBoundingClientRect(),s=document.querySelector('.us-box').getBoundingClientRect();return{页签起点:Math.round(t.left),搜索框起点:Math.round(s.left),搜索框宽:Math.round(s.width)}})()`); };
    await c.eval(`void(()=>{document.querySelector('#rail-cats [data-key="chat"]').click()})()`); await sleep(300);
    await c.eval(`void(()=>{document.querySelector('#rail-cats [data-key="office"]').click()})()`); await sleep(600); await c.eval(`void document.querySelector('#cat-tabs [data-key="btn-company-meeting"]').click()`);
    const before = await bar();
    await c.eval(`void(()=>{const b=document.getElementById('toolbar-crumb');b.dataset.mode='session';b.innerHTML='<span class="terminal-title">周期方案讨论与排期对齐会议纪要整理</span><span class="crumb-workspace" data-full-path="D:/AIWork/20261225-long-project-name/sub/folder">D:/AIWork/20261225-long-project-name/sub/folder</span>';const a=document.getElementById('toolbar-actions');a.innerHTML='<button style="width:120px">文件</button><button style="width:120px">记忆</button>'})()`);
    const after = await bar(); check('开着会话时进会议页：页签和搜索框不动', j(before) === j(after), { before, after });
  } catch (e) { check('走完', false, e.message); }
  finally {
    try { await stop(); } catch (e) { console.log('收尾：' + e.message); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    const bad = checks.filter(x => !x.ok).map(x => x.name); console.log(j({ ok: !bad.length, checks: checks.length, bad })); if (bad.length) process.exitCode = 1;
  }
})();
