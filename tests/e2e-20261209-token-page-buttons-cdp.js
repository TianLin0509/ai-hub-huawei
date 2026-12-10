'use strict';
// Token 页全按钮点测（2026-12-09）：全新 / 配齐中 / 部分失败 / 已配满 四态 + 深色，把每个子页上所有可点控件逐个点一遍。
// 断言：点下 1.5 秒内页面有可见变化（无死按钮）、无 console.error / 页面异常、每个子页 1440×900 无纵向滚动。
// 用法：node tests/e2e-20261209-token-page-buttons-cdp.js [--out 目录] [--states new,running,partial,full,dark]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { pageScript } = require('./helpers/token-page-stub');

const REPO = path.resolve(__dirname, '..');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const OUT = path.resolve(arg('--out') || path.join(REPO, 'artifacts', `20261209-token-buttons-${Date.now()}`));
const STATES = (arg('--states') || 'new,running,partial,full,dark').split(',');
const VIEWS = ['overview', 'codeagent', 'dept', 'free', 'usage'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function wait(fn, label, timeout = 40000) { const end = Date.now() + timeout; let e; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(120); } throw Error('Timeout ' + label + (e ? ': ' + e.message : '')); }

// 页面里要用的工具：可点控件清单、按键找回控件、页面指纹、越界检查、复位。
const PAGE_LIB = `(()=>{
  const P=()=>document.getElementById('codeagent-accounts-page');
  const vis=e=>{const r=e.getBoundingClientRect();if(!r.width||!r.height)return false;const s=getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none'};
  const keyOf=e=>{const d=e.dataset||{};return [e.tagName,d.tk||d.ca||d.lanCard||d.apiAction||d.homeConnect||e.id||e.getAttribute('role')||'',d.v||d.view||d.step||d.id||d.filter||d.page||d.hours||d.kind||d.dir||'',(e.innerText||e.getAttribute('aria-label')||'').trim().replace(/\\s+/g,' ').slice(0,24)].join('|')};
  window.__tkLib={
    controls(){const p=P();if(!p||p.hidden)return [];const seen=new Map();const out=[];
      for(const e of p.querySelectorAll('button,[role=switch],a[href],input[type=checkbox],[data-tk],[data-ca]')){if(e.disabled||!vis(e)||e.closest('[hidden]'))continue;if(e.matches('input:not([type=checkbox])'))continue;
        let k=keyOf(e);const n=(seen.get(k)||0)+1;seen.set(k,n);if(n>1)k+='#'+n;if(e.getAttribute('aria-current')==='page')continue;out.push(k)}return out},
    find(key){const p=P();if(!p)return null;const seen=new Map();for(const e of p.querySelectorAll('button,[role=switch],a[href],input[type=checkbox],[data-tk],[data-ca]')){if(e.disabled||!vis(e)||e.closest('[hidden]'))continue;if(e.matches('input:not([type=checkbox])'))continue;
        let k=keyOf(e);const n=(seen.get(k)||0)+1;seen.set(k,n);if(n>1)k+='#'+n;if(k===key)return e}return null},
    point(key){const e=this.find(key);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const x=r.left+Math.min(r.width/2,r.width-2),y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);return {x,y,covered:!(hit&&(hit===e||e.contains(hit)))}},
    sig(){const p=P();const body=document.body.innerHTML;return [p?(p.hidden?'H':'V')+p.innerHTML.length+':'+p.innerHTML.slice(-400)+':'+(p.querySelector('.tkp-headwrap')||{}).innerHTML:'',document.querySelectorAll('dialog[open]').length,document.body.className,body.length,body.slice(-1500),(document.activeElement&&document.activeElement.outerHTML.slice(0,120))||''].join('¦')},
    overflow(){const p=P();const m=p&&p.querySelector('.caa-main');if(!m)return 'no-main';const out=[];if(m.scrollHeight>m.clientHeight+1)out.push('纵向滚动 '+m.scrollHeight+'>'+m.clientHeight);
      const pr=p.getBoundingClientRect();for(const e of p.querySelectorAll('*')){const r=e.getBoundingClientRect();if(!r.width||!r.height)continue;if(r.bottom>pr.bottom+1||r.right>pr.right+1){out.push('越界 '+(e.className||e.tagName));if(out.length>3)break}}return out.join(' | ')},
    // 点击前装一个观察器：页面、弹窗、提示条里任何 DOM 变化（含一闪而过的禁用态）都计数；底栏 CPU 读数和秒表跳字不算。
    watch(){if(this.mo)this.mo.disconnect();this.muts=0;this.mo=new MutationObserver(list=>{for(const m of list){const t=m.target.nodeType===1?m.target:m.target.parentElement;if(!t||t.closest('#hub-system-footer,#app-toolbar,[data-tk-sec],[data-tk-elapsed],.quota-ticker'))continue;this.muts++}});this.mo.observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});return true},
    muted(){const n=this.muts||0;if(this.mo)this.mo.disconnect();this.mo=null;return n},
    reset(view){for(const d of document.querySelectorAll('dialog[open]'))try{d.close()}catch(e){}
      document.getElementById('new-session-menu')&&(document.getElementById('new-session-menu').style.display='none');
      if(!P()||P().hidden)window.__hubTokenOpen(view);else document.querySelector('[data-tk=nav][data-v='+view+']')?.click();
      // 抽屉、更多菜单在页面内监听 Escape：派发到页面元素上，再兜底点一次关闭按钮。
      P()&&P().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));P()&&P().querySelector('.caa-drawer [data-ca=close-drawer]')?.click();
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return true},
  };
  window.__tkErr=[];const ce=console.error.bind(console);console.error=(...a)=>{window.__tkErr.push('console.error: '+a.map(String).join(' ').slice(0,200));ce(...a)};
  window.addEventListener('error',e=>window.__tkErr.push('error: '+e.message));window.addEventListener('unhandledrejection',e=>window.__tkErr.push('rejection: '+String(e.reason&&e.reason.message||e.reason)));
  window.confirm=()=>true;return 'lib';
})()`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const ROOT = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'tk-buttons-'));
  const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), SCAN = path.join(ROOT, 'scan');
  for (const d of [DATA, WORK, PERSONAL, SCAN]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  const report = { started: new Date().toISOString(), states: {}, clicks: 0, failures: [], overflow: [], errors: [] };
  let hub, cdp;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', label: 'token-buttons', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: SCAN, AI_HUB_CODEAGENT_POOL_LOGIN_FIXTURE: 'accountstest', CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const shot = async name => { const im = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(im.data, 'base64')); };
    const mouse = async xy => { for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: xy.x, y: xy.y, button: 'left', clickCount: 1 }); };
    async function fresh(scenario, dark) {
      await cdp.send('Page.reload', {});
      await sleep(1200);
      await wait(() => cdp.eval('!!window.__hubTokenOpen && !!window.WorkspaceController'), 'renderer ready');
      if (dark) await cdp.eval(`document.documentElement.setAttribute('data-theme','dark')`);
      await cdp.eval(pageScript(scenario)); await cdp.eval(PAGE_LIB);
      await cdp.eval(`document.getElementById('btn-rail-accounts').click()`);
      await wait(() => cdp.eval(`!document.getElementById('codeagent-accounts-page').hidden && !!document.querySelector('.tkp-nav')`), 'token page open');
      await sleep(900);
    }
    for (const st of STATES) {
      const scenario = st === 'dark' ? 'full' : st === 'running' ? 'slow' : st;
      const rec = report.states[st] = { clicks: 0, dead: [], covered: [], slow: [], views: {} };
      await fresh(scenario, st === 'dark');
      if (st === 'partial' || st === 'full' || st === 'dark') { await cdp.eval(`document.querySelector('[data-tk=start]').click()`); await wait(() => cdp.eval(`!document.querySelector('.tkp-hero.run, .tkp-sh.run')`), 'wizard done', 60000); await sleep(400); }
      if (st === 'running') { await cdp.eval(`document.querySelector('[data-tk=start]').click()`); await sleep(1500); }
      for (const view of VIEWS) {
        await cdp.eval(`window.__tkLib.reset(${JSON.stringify(view)})`); await sleep(700);
        const ovf = await cdp.eval('window.__tkLib.overflow()');
        if (ovf) report.overflow.push(`${st}/${view}: ${ovf}`);
        await shot(`${st}-${view}`);
        const keys = await cdp.eval('window.__tkLib.controls()');
        rec.views[view] = keys.length;
        for (const key of keys) {
          await cdp.eval(`window.__tkLib.reset(${JSON.stringify(view)})`); await sleep(250);
          if (st === 'running') { const still = await cdp.eval('!!document.querySelector(".tkp-hero.run, .tkp-sh.run, .tkp-st.run")'); if (!still && view === 'overview') { /* 已跑完，按完成态继续点 */ } }
          const xy = await cdp.eval(`window.__tkLib.point(${JSON.stringify(key)})`);
          if (!xy) continue; // 复位后不再出现（如一次性的确认按钮），跳过
          if (xy.covered) { rec.covered.push(`${view} ${key}`); continue; }
          const before = await cdp.eval('window.__tkLib.sig()');
          await cdp.eval('window.__tkLib.watch()');
          const t0 = Date.now();
          await mouse(xy);
          rec.clicks++; report.clicks++;
          let changed = false, ms = 0;
          for (const delay of [60, 150, 300, 600, 1000, 1500]) {
            await sleep(delay - ms); ms = delay;
            if (await cdp.eval('window.__tkLib.sig()') !== before) { changed = true; break; }
          }
          const muts = await cdp.eval('window.__tkLib.muted()');
          if (!changed && muts > 0) rec.transient = [...(rec.transient || []), `${view} ${key}（${muts} 处瞬时变化）`];
          else if (!changed) rec.dead.push(`${view} ${key}`);
          else if (ms > 300) rec.slow.push(`${view} ${key}（${ms}ms）`);
          void t0;
        }
      }
      const errs = await cdp.eval('window.__tkErr || []');
      rec.errors = errs; report.errors.push(...errs.map(e => `${st}: ${e}`));
      for (const d of rec.dead) report.failures.push(`${st} 无反应：${d}`);
      console.log(`${st}: 点击 ${rec.clicks} 次，无反应 ${rec.dead.length}，仅瞬时变化 ${(rec.transient || []).length}，被遮挡 ${rec.covered.length}，>300ms ${rec.slow.length}，报错 ${errs.length}`);
    }
  } catch (e) { report.fatal = e.stack || e.message; console.error('FATAL', e.message); process.exitCode = 1; }
  finally {
    report.finished = new Date().toISOString();
    fs.writeFileSync(path.join(OUT, '20261209-token-buttons-report.json'), JSON.stringify(report, null, 1));
    console.log(`合计点击 ${report.clicks} 次；无反应 ${report.failures.length}；越界/滚动 ${report.overflow.length}；报错 ${report.errors.length}；报告 ${path.join(OUT, '20261209-token-buttons-report.json')}`);
    if (report.failures.length || report.overflow.length || report.errors.length) process.exitCode = 1;
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  }
})();
