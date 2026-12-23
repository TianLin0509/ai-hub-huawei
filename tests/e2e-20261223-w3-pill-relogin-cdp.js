'use strict';
// w3 失效时顶栏胶囊点一下就登录（2026-12-23）：失效可登录、已暂停、待确认、登录中连点四种，外加变窄先保住「重新登录」。
// 用法：node tests/e2e-20261223-w3-pill-relogin-cdp.js --out <目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..'), sleep = ms => new Promise(r => setTimeout(r, ms));
const at = process.argv.indexOf('--out'), out = path.resolve(at > 0 ? process.argv[at + 1] : path.join(os.tmpdir(), 'w3-relogin-' + Date.now()));
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3relogin-')), data = path.join(root, 'data'); fs.mkdirSync(data);
  let hub, c, bad = 0; const check = (name, ok, detail = '') => { if (!ok) bad += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' ｜ ' + JSON.stringify(detail)}`); };
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'w3-relogin',
      extraEnv: { CLAUDE_HUB_W3_URL: 'http://127.0.0.1:9/', AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub); await c.send('Runtime.enable');
    const width = w => c.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
    await width(1440);
    for (let i = 0; i < 300 && !await c.eval(`!!document.getElementById('w3-login-pill')`).catch(() => false); i += 1) await sleep(200);
    // 替身：截住 w3-login:* 调用；status 回当前假状态，login 只计数并把假状态推成「正在登录」
    await c.eval(`(async()=>{const ipc=require('electron').ipcRenderer,o=ipc.invoke.bind(ipc),base=await o('w3-login:status');window.__w={calls:[],st:null,auto:true,
      push(s){this.st={...base,enabled:true,paused:false,parked:false,pipeHandoff:false,pipeUnsupported:false,reason:'',busySince:0,...s};ipc.emit('w3-login:state',{},this.st)}};
      ipc.invoke=(ch,...a)=>{if(!String(ch).startsWith('w3-login:'))return o(ch,...a);window.__w.calls.push(ch);
        if(ch==='w3-login:login'&&window.__w.auto)setTimeout(()=>window.__w.push({state:'logging-in',busySince:Date.now()}),400);
        return new Promise(r=>setTimeout(()=>r(window.__w.st),ch==='w3-login:login'?400:0))};return 1})()`);
    const push = s => c.eval(`(window.__w.calls=[],window.__w.push(${JSON.stringify(s)}),1)`);
    const text = () => c.eval(`document.getElementById('w3-login-pill').innerText.trim()`);
    const logins = () => c.eval(`window.__w.calls.filter(x=>x==='w3-login:login').length`);
    const panel = () => c.eval(`!!document.querySelector('.w3-panel')`);
    const click = async (times = 1) => { const r = await c.eval(`(()=>{const b=document.getElementById('w3-login-pill').getBoundingClientRect();return{x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      for (let i = 1; i <= times; i += 1) for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: i }); };
    const close = async () => { if (await panel()) { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await sleep(150); } };
    const shot = async n => fs.writeFileSync(path.join(out, n + '.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    const DEAD = { state: 'need-login', reason: 'expired', lastConfirmedAt: Date.now() - 3600e3 };
    await push(DEAD); await sleep(200); const label = await text(); await click(); await sleep(150);
    check('失效可登录：写「重新登录」，点一下发起一次登录并开面板', /w3 已失效 · 重新登录/.test(label) && await logins() === 1 && await panel(), { label, logins: await logins(), panel: await panel() }); await shot('1-失效点一下');
    await sleep(700); check('登录发起后胶囊换成「正在登录」', /正在登录 w3/.test(await text()), await text()); await close();
    for (const [name, s] of [['已暂停', { ...DEAD, paused: true }], ['浏览器已登好、待确认', { ...DEAD, parked: true }], ['确认不了（出错）', { state: 'error', reason: 'check-timeout', lastConfirmedAt: DEAD.lastConfirmedAt }]]) {
      await push(s); await sleep(200); const l = await text(); await click(); await sleep(700);
      check(`${name}：不写「重新登录」，点了只开面板、不登录`, !/重新登录/.test(l) && await logins() === 0 && await panel(), { label: l, logins: await logins(), panel: await panel() }); await close();
    }
    await push(DEAD); await sleep(200); await click(2); await sleep(1000); check('失效时双击：只发起一次', await logins() === 1, await logins()); await close();
    await push(DEAD); await sleep(200); for (let i = 0; i < 6; i += 1) await click(); await sleep(1000); check('失效时快速点 6 下：只发起一次', await logins() === 1, await logins()); await close();
    await push({ state: 'logging-in', busySince: Date.now() }); await sleep(200); await click(); await sleep(100); await click(); await sleep(500); check('登录进行中连点两下：不再发起', await logins() === 0, await logins()); await close();
    // 变窄：用真实会话视图的顶栏撑长标题与路径
    await push(DEAD);
    for (const w of [1440, 1200, 1000, 860, 760]) {
      await width(w); await c.eval(`(()=>{const b=document.getElementById('toolbar-crumb');b.dataset.mode='session';let p=b.querySelector('.crumb-workspace'),t=b.querySelector('.terminal-title');if(!p){p=document.createElement('span');p.className='crumb-workspace';b.append(p)}if(!t){t=document.createElement('span');t.className='terminal-title';b.append(t)}b.hidden=false;p.dataset.fullPath=p.textContent='C:\\\\\\\\Users\\\\\\\\alice\\\\\\\\work\\\\\\\\projects\\\\\\\\release-notes';t.textContent='整理本周版本说明并核对每一条改动的出处与责任人'})()`); await sleep(400);
      const r = await c.eval(`(()=>{const p=document.getElementById('w3-login-pill'),b=p.getBoundingClientRect(),bar=document.getElementById('app-toolbar'),win=document.getElementById('toolbar-window-controls')?.getBoundingClientRect();return{text:p.innerText.trim(),inside:b.left>=0&&b.right<=innerWidth&&(!win||!win.width||b.right<=win.left+1),clip:p.scrollWidth>p.clientWidth+1,over:bar.scrollWidth-bar.clientWidth,cls:bar.className}})()`);
      check(`宽 ${w}：「重新登录」完整可见`, /重新登录/.test(r.text) && r.inside && !r.clip, r); await shot('窄-' + w);
    }
  } catch (e) { check('脚本出错', false, String(e.stack || e).slice(0, 400)); }
  finally { try { c?.close?.(); } catch { /* 已断 */ } if (hub) await gracefulQuit(hub).catch(() => {}); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  console.log(`ALL ${bad ? 'FAIL' : 'PASS'}`); process.exit(bad ? 1 : 0);
})();
