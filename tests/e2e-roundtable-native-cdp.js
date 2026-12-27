'use strict';
// 真实 Electron + 三个独立本机站点。不开外站，不借账号，不发给模型。
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const fake = require('./fixtures/roundtable-fake-site');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listen = s => new Promise((resolve, reject) => { s.on('error', reject); s.listen(0, '127.0.0.1', () => resolve(s.address().port)); });
const j = JSON.stringify;
const sites = ['deepseek', 'chatgpt', 'gemini'];
const only = 'EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE *.localhost';
const localOnly = [`--host-rules=MAP * 127.0.0.1:9 , ${only}`, `--host-resolver-rules=MAP * ~NOTFOUND , ${only}`];

async function run() {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'roundtable-native-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  const out = process.argv.includes('--out') ? path.resolve(process.argv[process.argv.indexOf('--out') + 1]) : '';
  for (const dir of [data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), out].filter(Boolean)) fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(work,'.aiwork-root'),'');
  fs.writeFileSync(path.join(data,'optional-features.json'), j({ assistant: false, forum: false }));
  fs.writeFileSync(path.join(data,'web-sessions.json'), j({ version:1, settings:{dockEnabled:false}, items:[] }));
  const loads = {};
  const server = http.createServer((q, r) => {
    const site = new URL(q.url, 'http://localhost').searchParams.get('site');
    if (!sites.includes(site)) { r.writeHead(404); r.end(); return; }
    loads[site] = (loads[site] || 0) + 1;
    r.setHeader('Content-Type','text/html;charset=utf-8');
    r.end(fake.page(site, [`<p>${site}：对比同一环境的启动时间。</p>`,'<p>分别重复测量，另记失败次数。</p>'])
      .replace('<main id="log">', `<button id="verify" onclick="this.textContent='已操作'+(++window.hits)">${site}</button><script>window.hits=0</script><main id="log">`));
  });
  const port = await listen(server), tmpServer = net.createServer(), debug = await listen(tmpServer);
  await new Promise(r => tmpServer.close(r));
  const extraEnv = {
    HUB_WEB_SESSIONS_FIXTURE_URL: `http://{site}.localhost:${port}/`, HUB_WEB_DOCK_SITES: 'none',
    USERPROFILE: home, HOME:home, CLAUDE_HUB_HOME_DIR:home, CLAUDE_HUB_E2E_FAKE_HOME:'1',
    APPDATA:path.join(home,'AppData','Roaming'), LOCALAPPDATA:path.join(home,'AppData','Local'),
    AI_HUB_WORKSPACE_ROOT:work, AI_HUB_CODEAGENT_CONFIG_DIR:path.join(root,'empty'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT:path.join(root,'scan'),
    AI_HUB_CODEAGENT_COMMAND:path.join(__dirname,'fixtures/help-ask-fake/codeagent.cmd'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE:'1', CLAUDE_HUB_ASSISTANT_TIMER:'0', CLAUDE_HUB_FORUM_TIMER:'0', CLAUDE_HUB_ATTENDANCE_TIMER:'0',
    CODEX_HOME:path.join(root,'codex'), CLAUDE_CONFIG_DIR:path.join(root,'claude'),
    CLAUDE_HUB_WELINK_CLI:path.join(__dirname,'fixtures','welink-cli-standin.js'),
  };
  let hub, c;
  const pages = new Map(), errors = [];
  const until = async (fn, name, ms = 18000) => {
    let last;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(120)) {
      try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    }
    throw Error(name + ' 超时 ' + (last?.message || ''));
  };
  const wait = (expression, name, ms) => until(() => c.eval(expression), name, ms);
  const click = async (sel, target = c) => {
    const pos = await until(() => target.eval(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.offsetWidth&&!x.disabled);
      if(!e)return; e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;
      if(e.contains(document.elementFromPoint(x,y)))return {x,y};})()`), '点击 '+sel);
    for (const type of ['mousePressed','mouseReleased']) await target.send('Input.dispatchMouseEvent',{type, ...pos, button:'left',clickCount:1});
  };
  const ipc = (channel, arg = {}) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)},${j(arg)})`);
  const table = async () => (await ipc('web-roundtable:list')).tables[0];
  const visible = async () => (await ipc('web-sessions:list')).cells?.filter(x => x.shown) || [];
  const shown = n => until(async () => {const v=await visible(); return v.length===n && v;},'原生网页 '+n+' 个',7000);
  const dismissTip = async () => {
    // 升级后的首次侧栏提示也会盖住右下角。像用户一样关掉它，再单独验证弹窗和缩放。
    const close = '.hub-notice-close';
    if (await c.eval(`[...document.querySelectorAll('${close}')].some(e=>e.offsetWidth && e.parentElement.innerText.includes('侧栏'))`))
      await click(close);
  };
  const shot = async name => {
    if (!out || !c) return;
    const s = await c.send('Page.captureScreenshot', {format:'png'});
    fs.writeFileSync(path.join(out,'20261226-roundtable-'+name+'.png'), Buffer.from(s.data,'base64'));
    // 宿主截图不会合成独立网页图层。保留每个当前可见站点的真实内容。
    for (const cell of await visible()) {
      const site = (await table()).memberInfo.find(m=>m.id===cell.id)?.site;
      if (!pages.has(site)) continue;
      const frame = await pages.get(site).send('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(out,'20261226-roundtable-'+name+'-'+site+'.png'),Buffer.from(frame.data,'base64'));
    }
  };
  const pick = async (v,n) => {
    await click('[data-wrt="toggle-view"]'); await shown(0);
    await click(`[data-wrt-view="${v}"]`);
    await wait(`document.querySelector('.wrt-surface').dataset.view==='${v}'`,v);
    await shown(n);
  };
  try {
    hub = await launchIsolatedHub({ label:'native-roundtable', dataDir:data, port:debug, windowMode:'background', extraEnv, extraArgs:localOnly });
    c = await connectFirstPage(hub, t => t.type==='page' && /index\.html/.test(t.url), {waitMainMs:60000});
    c.ws.on('message', raw => {const m=JSON.parse(raw); if(m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);});
    await c.send('Runtime.enable');
    await c.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await wait('document.readyState==="complete"&&typeof window.__webRoundtableHide==="function"','界面就绪',70000);
    await sleep(650);
    const zoom = () => c.eval(`require('electron').webFrame.getZoomFactor()`);
    console.log('START zoom',await zoom());
    const coding = await c.eval('!!document.querySelector("#btn-coding-web")?.offsetWidth');
    if (coding) {
      await click('#btn-coding-web'); await click('#coding-web-page [data-cw=round]');
      const picks=await c.eval('[...document.querySelectorAll("#web-roundtable-panel [data-wrt-site]")].map(x=>[x.dataset.wrtSite,x.checked])');
      for (const [id,on] of picks) if (sites.includes(id)!==on) await click(`.wrt-cand:has([data-wrt-site="${id}"])`);
      await click('[data-wrt="start"]');
    } else {
      const created=await ipc('web-roundtable:create',{sites,captainSite:'deepseek'});
      assert.ok(created.ok,created.error);
      if (!await c.eval('!!document.querySelector("[data-wrt-open]")?.offsetWidth')) await click('.sidebar-web-head');
      await click('[data-wrt-open]');
    }
    await wait(`document.querySelector('.wrt-surface')?.dataset.view==='side'`,'默认并排');
    const t = await until(async () => {const x=await table();return x?.memberInfo.length===3 && x.memberInfo.every(m=>m.warm==='ready') && x;},'预热',75000);
    console.log('READY',coding?'C':'H',j(loads));
    assert.equal(await c.eval('document.querySelectorAll("[data-wrt-native]").length'),3,'默认并排必须挂载三个原网页');
    await dismissTip();
    const side = await shown(3);
    assert.deepEqual(side.map(x=>x.id),t.members);
    assert.ok(side.every(x=>x.zoom===0.8));
    for (const site of sites) {
      const page=await connectFirstPage(hub,t=>t.url.startsWith(`http://${site}.localhost:${port}/`));
      pages.set(site,page);
      await click('#verify',page); assert.equal(await page.eval('window.hits'),1);
    }
    const issued = async () => Promise.all([...pages.values()].map(p=>p.eval('window.asked||0')));
    await c.eval(`(()=>{window.calls=[];const ipc=require('electron').ipcRenderer,real=ipc.invoke.bind(ipc);ipc.invoke=(ch,...args)=>{if(/^web-roundtable:(ask|resend|reread)$/.test(ch))window.calls.push(ch);return real(ch,...args)};return true})()`);
    await shot('side');
    // 非模态小框不会命中五点取样。缩放后仍须保持让位，收起后才恢复。
    await c.eval(`(()=>{const d=document.createElement('dialog');d.className='hub-dialog';d.style='position:fixed;margin:0;top:0;left:0';document.body.append(d);d.show();return true})()`);
    await shown(0);
    await c.eval(`require('electron').webFrame.setZoomFactor(1.3); true`); await sleep(500); assert.equal((await visible()).length,0);
    await c.eval(`document.querySelector('dialog.hub-dialog[open]').remove(); true`);
    await dismissTip();
    await shown(3);
    await until(async()=> {
      const cells=await visible();
      const bounds=await c.eval(`[...document.querySelectorAll('[data-wrt-native]')].map(e=>{const b=e.getBoundingClientRect();return [b.left,b.top,b.width,b.height]})`);
      return cells.length===3 && cells.every((cell,i)=>['x','y','width','height'].every((k,j)=>Math.abs(cell.bounds[k]-bounds[i][j]*1.3)<2));
    },'130% 缩放对齐');
    // 后续所有真实点击和网页操作都维持 130%，不能在主体流程前调回 100%。
    await shot('wide-zoom');
    await sleep(220);
    await click('[data-wrt="toggle-history"]');
    await wait('document.querySelector(".wrt-timeline").offsetWidth>0','轮次面板打开');
    await shown(0);
    await click('.wrt-timeline [data-wrt="toggle-history"]'); await shown(3);
    await click('[data-wrt="zoom-in"]'); await until(async()=> (await visible())[0]?.zoom===0.9,'放大');
    await pages.get('deepseek').send('Input.dispatchMouseEvent',{type:'mouseWheel',x:55,y:45,deltaX:0,deltaY:120,modifiers:2});
    await until(async()=> (await visible())[0]?.zoom===0.8,'Ctrl 滚轮');
    await sleep(220);
    const head = await c.eval(`(()=>{const b=document.querySelector('.wrt-col header').getBoundingClientRect();return {x:b.x+15,y:b.y+8}})()`);
    await c.send('Input.dispatchMouseEvent',{type:'mouseWheel',...head,deltaX:0,deltaY:-120,modifiers:2});
    await until(async()=> (await visible())[0]?.zoom===0.9,'列头 Ctrl 滚轮');
    await click('[data-wrt="zoom-out"]');
    await until(async()=> (await visible())[0]?.zoom===0.8,'缩小');
    console.log('PASS dialog menus zoom');
    for (const [i,mode,kind,n] of [[0,'ask','ask',3],[1,'debate','discuss',3],[2,'summary','summary',1]]) {
      if (!i) {
        await click('.wrt-draft-input'); await c.send('Input.insertText',{text:'怎样评估启动中心是否更快、更稳定？'});
      } else {
        await click('[data-wrt="toggle-mode"]'); await shown(0);
        await click(`[data-wrt-mode="${mode}"]`);
      }
      await click('[data-wrt="submit-round"]');
      const r=await until(async()=>{const x=await table(); return x.rounds.length===i+1 && x.rounds.at(-1).jobs.every(job=>job.status==='done') && x.rounds.at(-1);},kind,80000);
      assert.equal(r.kind,kind); assert.equal(r.jobs.length,n);
      assert.ok(r.jobs.every(job=>job.text.includes('另记失败次数')));
      await wait(`!document.querySelector('[data-wrt="stop-all"]')`,'答完');
      await shown(n); console.log('PASS',kind,n);
      if (i) continue;
      await click('.wrt-col header [data-wrt-job-menu]'); await shown(0);
      await wait(`(()=>{const x=document.querySelector('.wrt-more .wrt-menu:not([hidden]) [data-wrt-job="reread"]');
        if(!x)return false; const b=x.getBoundingClientRect();
        return x.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))})()`,'列菜单可点');
      await click('.wrt-col header [data-wrt-job-menu]'); await shown(3);
      await c.eval(`document.querySelector('.wrt-draft-input').value='保留我的草稿';true`);
      await pick('chat',0);
      assert.equal(await c.eval('document.querySelectorAll(".wrt-msg .wrt-md").length'),3);
      await pick('list',1);
      const second=t.members[1];
      await click(`[data-wrt-pick-a="${second}"]`);
      await until(async()=> (await visible())[0]?.id===second,'名册切换');
      await pick('read',1); assert.equal((await visible())[0].id,second);
      await click('.wrt-tabs [data-wrt-job-menu]'); await shown(0);
      await click('.wrt-tabs [data-wrt-job-menu]'); await shown(1);
      await pick('side',3);
      assert.equal(await c.eval('document.querySelector(".wrt-draft-input").value'),'保留我的草稿');
      await c.eval(`document.querySelector('.wrt-draft-input').value='';true`);
      assert.deepEqual(await issued(),[1,1,1]); assert.deepEqual(await c.eval('window.calls'),['web-roundtable:ask']);
    }
    const captain=t.memberInfo.find(m=>m.id===t.captain), page=pages.get(captain.site);
    assert.equal((await visible())[0].id,captain.id);
    // 网站改变回答结构，正文仍可操作但提取器已无法认领本轮。真实重读失败后再次切换视图。
    await page.eval(`document.getElementById('log').innerHTML='<article id="changed">网页仍能读到队长的三条建议</article>';true`);
    const summary=(await table()).rounds.at(-1).jobs[0];
    const rr=await ipc('web-roundtable:reread',{tableId:t.id,jobId:summary.id});
    const failed=await until(async()=>{const x=(await table()).rounds.at(-1).jobs[0];return x.status==='attention' && x;},'提取失败',30000);
    assert.ok(failed.error || rr.error);
    await wait(`document.querySelector('#web-roundtable-panel .wrt-strip')?.innerText.includes('可直接看网页')`,'留在原网页核对提取错误');
    await shown(1);
    const before=await issued(), calls=await c.eval('window.calls');
    for (const view of ['read','list','side']) {
      await pick(view,1);
      assert.equal((await visible())[0].id,captain.id);
      assert.equal(await page.eval('document.querySelector("#changed").innerText'),'网页仍能读到队长的三条建议');
      const hits=await page.eval('window.hits'); await click('#verify',page); assert.equal(await page.eval('window.hits'),hits+1);
      await shot('failure-'+view);
    }
    await pick('chat',0); await wait('document.querySelectorAll(".wrt-msg .wrt-md").length>=6','群聊历史');
    await shot('chat');
    await pick('side',1);
    await click('#web-roundtable-panel [data-wrt="close"]'); await shown(0);
    if (coding) {
      await click('#btn-rules');
      await wait('document.querySelector("#rules-panel")?.offsetWidth>0','规则页');
      await click('#btn-coding-web');
    }
    await click('[data-wrt-open]'); await shown(1);
    assert.ok(Math.abs(await zoom()-1.3)<0.005);
    assert.deepEqual(await issued(),before);
    assert.equal(before.reduce((a,b)=>a+b,0),7);
    assert.deepEqual(await c.eval('window.calls'),calls);
    assert.ok(Object.values(loads).every(n=>n===1),j(loads));
    assert.deepEqual(errors,[]);
    console.log('PASS failure+reopen',j({before,calls,loads,zoom:await zoom()}));
    const tool = name => '#web-roundtable-panel .wrt-bar [data-wrt="'+name+'"]';
    for (const [name,label] of [['toggle-view','版式'],['fullscreen','全屏']]) {
      const control=await c.eval(`(()=>{const el=document.querySelector(${j(tool(name))}),r=el.getBoundingClientRect();return {text:el.innerText.trim(),x:r.left+12,y:r.top+12};})()`);
      assert.equal(control.text,label);
      await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:control.x,y:control.y});
      await wait('document.querySelector(".wrt-tooltip")?.offsetWidth>0','悬停说明');
    }
    const action = name => '#web-roundtable-panel .wrt-strip [data-wrt-job="'+name+'"]';
    await click(action('reread'));
    await wait('document.querySelector("dialog.wrt-editor[open] textarea")','重读仍无法核对，转为补录',30000);
    await shown(0);
    await click('.wrt-editor [data-cancel]'); await shown(1);
    await click(action('manual'));
    await wait('document.querySelector("dialog.wrt-editor[open] textarea")','补录');
    await shown(0);
    assert.ok(await c.eval('document.querySelector(".wrt-editor .hub-button-primary").disabled'));
    await click('.wrt-editor [data-cancel]'); await shown(1);
    assert.equal((await table()).rounds.at(-1).jobs[0].status,'attention');
    await click(action('skip'));
    await until(async()=> (await table()).rounds.at(-1).jobs[0].status==='skipped','跳过本轮');
    await click(action('manual'));await shown(0);
    await click('dialog.wrt-editor textarea');
    const pasted='第一轮最终立场\n先检查样本，再给出结论。';
    await c.send('Input.insertText',{text:pasted});
    await shot('manual');
    await click('.wrt-editor .hub-button-primary');
    await until(async()=> (await table()).rounds.at(-1).jobs[0].text===pasted,'补录保存');
    await pick('chat',0); await wait('document.querySelector(".wrt-msgs,.wrt-surface")?.innerText.includes("先检查样本")','群聊出现补录');
    assert.deepEqual(await issued(),before);
    assert.deepEqual(errors,[]);
    console.log('PASS labels, hover, cancel, skip, manual adopt and no send');
  } catch (e) {
    if (c) {
      await shot('error').catch(()=>{});
      console.error('STATE',await c.eval(`JSON.stringify([document.hidden,document.querySelector('.wrt-surface')?.dataset.view,[...document.querySelectorAll('dialog[open],[role="menu"],.wrt-pop,.wrt-timeline,[class$="-menu"]')].filter(e=>e.offsetWidth).map(e=>e.className).slice(0,8)])`).catch(()=>''),j((await table().catch(()=>null))?.rounds.at(-1)?.jobs.map(x=>[x.status,x.error?.slice(0,60)])),j(await visible().catch(()=>[])),j(errors.slice(0,2)));
    }
    throw e;
  } finally {
    for (const p of pages.values()) await p.close();
    await c?.close();
    server.close();
    if (hub) await gracefulQuit(hub);
    fs.rmSync(root, {recursive:true,force:true,maxRetries:5,retryDelay:350});
  }
}
run().catch(e=>{console.error(e.stack);process.exitCode=1;});
