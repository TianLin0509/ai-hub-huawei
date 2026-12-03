'use strict';
// 慢机器上「首页按钮先显示、点了没反应」复现与验收（2026-12-04「绝不没有响应」）：
// 隔离 Hub，CDP 接上后立刻把 CPU 限速 RATE 倍（默认 6），首页「新建会话」按钮一出现就点（真实鼠标事件），
// 记：点击时主界面脚本是否已挂上首页处理、点击后多久出现可见反馈（按钮变「准备中」或启动中心打开）、启动中心最终是否打开。
// 用法：node tests/capture-early-click-cdp.js [限速倍数，默认 6] [标签]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const RATE = Math.max(1, Number(process.argv[2]) || 6);
const LABEL = process.argv[3] || 'run';
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'early-click-'));
  const data = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ version: 1, sessions: [] }));
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'early-click-' + LABEL, extraEnv: {
    CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: home, HOME: home, USERPROFILE: home, CLAUDE_HUB_E2E_FAKE_HOME: '1' } });
  const result = { label: LABEL, rate: RATE };
  try {
    const c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
    await c.send('Emulation.setCPUThrottlingRate', { rate: RATE });
    if (process.env.EARLY_CLICK_DIAG) {
      const logs = []; result.logs = logs;
      c.ws.on('message', d => { try { const m = JSON.parse(d.toString());
        if (m.method === 'Runtime.exceptionThrown') logs.push('EXC ' + String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300));
        if (m.method === 'Runtime.consoleAPICalled' && /error|warn/.test(m.params.type)) logs.push(m.params.type + ' ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300));
      } catch { /* 非 JSON */ } });
      await c.send('Runtime.enable');
    }
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    // 按钮一出现（有尺寸）就点。
    const t0 = Date.now();
    let point = null, prev = null;
    while (Date.now() - t0 < 90000) {
      point = await c.eval(`(()=>{const b=document.querySelector('#home-create-session');if(!b)return null;const r=b.getBoundingClientRect();return r.width>0?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`).catch(() => null);
      // 位置连续两次一致才点（首页还在排版时按钮会挪，量完再点会点到容器空隙上——测试自己的时间差，不是用户行为）。
      if (point && prev && point.x === prev.x && point.y === prev.y) break;
      prev = point;
      await wait(20);
    }
    if (!point) throw new Error('首页按钮没出现');
    result.topAtClick = await c.eval(`(()=>{const e=document.elementFromPoint(${point.x},${point.y});return e?(e.id||'')+'.'+String(e.className||'').slice(0,40):null})()`).catch(() => 'err');
    if (process.env.EARLY_CLICK_DIAG) {
      await c.eval(`(()=>{window.__diag=[];const t0=performance.now();const log=s=>window.__diag.push(Math.round(performance.now()-t0)+' '+s);
        const m=document.getElementById('new-session-menu');log('init menu='+(m&&m.style.display)+' exp='+document.getElementById('btn-new').getAttribute('aria-expanded'));
        if(m)new MutationObserver(()=>log('menu.display='+m.style.display)).observe(m,{attributes:true,attributeFilter:['style']});
        if(m){const d=Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype,'display')||Object.getOwnPropertyDescriptor(Object.getPrototypeOf(m.style),'display');Object.defineProperty(m.style,'display',{configurable:true,get(){return m.style.getPropertyValue('display')},set(v){if(v==='none')log('SET none '+String(new Error().stack).split('\\n').slice(2,6).join(' | ').replace(/\\s+/g,' ').replace(/file:[^)]*renderer./g,'').slice(0,400));m.style.setProperty('display',v)}});}
        const iv=setInterval(()=>{const w=window.WorkspaceController;if(!w||w.__d)return;w.__d=1;
          for(const k of ['openNewSessionModal','closeNewSessionModal']){const f=w[k];w[k]=function(...a){log(k+' '+String(new Error().stack).split('\\n').slice(2,5).join(' | ').replace(/\\s+/g,' ').slice(0,300));try{return f.apply(this,a)}catch(e){log(k+' THROW '+e.message);throw e}}}
          clearInterval(iv);log('wrapped');},5);
        document.addEventListener('click',e=>log('click '+(e.target.closest&&e.target.closest('button')||{}).id+' trusted='+e.isTrusted),true);})()`).catch(e => console.log('diag inject', e.message));
    }
    result.earlyBoot = await c.eval(`!!window.__hubEarlyClicks`).catch(() => 'err');
    result.handlerMountedAtClick = await c.eval(`typeof homeWorkbench !== 'undefined' && !!homeWorkbench`).catch(() => 'unknown');
    const clickAt = Date.now();
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    // 可见反馈：按钮进入「准备中」（aria-busy / disabled），或启动中心打开。
    const feedbackExpr = `(()=>{const b=document.querySelector('#home-create-session');const m=document.querySelector('#new-session-menu');
      const open=!!m&&m.style.display!=='none'&&m.getBoundingClientRect().width>0;
      const busy=!!b&&(b.getAttribute('aria-busy')==='true'||b.disabled);
      return {open,busy,text:b?b.innerText.replace(/\\s+/g,' ').slice(0,40):'',menu:m?m.style.display:'?',exp:(document.getElementById('btn-new')||{}).getAttribute?.('aria-expanded'),drained:!!window.__hubEarlyClicks&&window.__hubEarlyClicks.ready()}})()`;
    const timeline = []; let lastKey = ''; result.timeline = timeline;
    let firstFeedbackMs = null, openedMs = null, busyText = '';
    while (Date.now() - clickAt < 30000) {
      const s = await c.eval(feedbackExpr).catch(() => null);
      if (s) { const k = [s.open, s.busy, s.menu, s.exp, s.drained].join('|'); if (k !== lastKey) { lastKey = k; timeline.push((Date.now() - clickAt) + ':' + k); } }
      if (s && (s.open || s.busy) && firstFeedbackMs == null) { firstFeedbackMs = Date.now() - clickAt; busyText = s.busy ? s.text : ''; }
      if (s && s.open) { openedMs = Date.now() - clickAt; break; }
      await wait(50);
    }
    result.endState = await c.eval(`({drained: !!window.__hubEarlyClicks && window.__hubEarlyClicks.ready(), outcome: window.__hubEarlyClicks && window.__hubEarlyClicks.outcome && window.__hubEarlyClicks.outcome(), homeMounted: typeof homeWorkbench !== 'undefined' && !!homeWorkbench, launchCenter: typeof launchCenter !== 'undefined'})`).catch(e => 'err ' + e.message);
    if (process.env.EARLY_CLICK_DIAG) result.diag = await c.eval(`window.__diag`).catch(e => 'err ' + e.message);
    if (openedMs == null && process.env.EARLY_CLICK_DIAG) {
      await c.eval(`document.querySelector('#home-create-session').click()`).catch(() => {});
      await wait(3000);
      result.manualClickOpens = await c.eval(`(()=>{const s=document.querySelector('#new-session-submit');return !!s&&s.getBoundingClientRect().width>0})()`).catch(() => 'err');
      result.homeError = await c.eval(`(()=>{const e=document.getElementById('home-welcome-error');return e&&!e.hidden?e.textContent:''})()`).catch(() => 'err');
    }
    Object.assign(result, { firstFeedbackMs, openedMs, opened: openedMs != null, busyText, buttonVisibleAfterMs: clickAt - t0 });
    await c.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    const shot = path.join(process.env.HUB_CAPTURE_DIR || os.tmpdir(), `20261204-早点击-${LABEL}.png`);
    fs.writeFileSync(shot, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    result.shot = shot;
    console.log('RESULT ' + JSON.stringify(result));
  } finally { await gracefulQuit(hub).catch(e => console.log('teardown', e.message)); }
})().catch(e => { console.error(e); process.exitCode = 1; });
