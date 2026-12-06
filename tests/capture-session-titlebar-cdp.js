'use strict';
// Session title bar capture (1440x900): isolated data dir, hidden window, fake CodeAgent.
//   node tests/capture-session-titlebar-cdp.js --out <dir> --tag <name> [--themes light,dark]
// Prints a JSON evidence blob (toolbar children, composer toolbar children, scroll check, renderer errors).
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

const DESCRIBE = `(() => {
  const vis = e => { if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const box = e => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(','); };
  const label = e => (e.id ? '#' + e.id : '.' + String(e.className || e.tagName).split(' ')[0]) + ' "' + (e.innerText || e.getAttribute('aria-label') || e.title || '').trim().replace(/\\s+/g, ' ').slice(0, 30) + '"';
  const list = root => root ? [...root.querySelectorAll('button, .sidebar-radar-chip')].filter(vis).map(e => label(e) + ' @' + box(e)) : null;
  return {
    toolbar: list(document.getElementById('app-toolbar')),
    composerTools: list(document.getElementById('floating-input-bar') || document.querySelector('.floating-input-bar')),
    radar: list(document.getElementById('sidebar-radar')),
    docScroll: document.documentElement.scrollHeight > innerHeight || document.body.scrollHeight > innerHeight,
    theme: document.documentElement.dataset.theme || '',
  };
})()`;

async function run() {
  const out = arg('out', path.join(REPO, 'artifacts')), tag = arg('tag', 'shot');
  const themes = String(arg('themes', '')).split(',').filter(Boolean);
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-titlebar-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const evidence = { root, shots: [], rendererErrors: [] };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'titlebar-capture', extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    const wait = async (expr, what, timeout = 30000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
      throw Error('Timeout ' + what + (last ? ': ' + last : ''));
    };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function"', 'renderer ready');
    await sleep(1500);
    const ids = [];
    for (const title of ['示例：周报整理', '示例：数据核对']) {
      const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title } })})`);
      if (created?.id) ids.push(created.id);
    }
    evidence.created = ids.length;
    await sleep(3000);
    if (ids[0]) await c.eval(`selectSession(${JSON.stringify(ids[0])})`);
    await sleep(2500);
    const shot = async name => {
      await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 890 });
      await sleep(500);
      const image = Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
      const file = path.join(out, `m2-${tag}-${name}-1440.png`);
      fs.writeFileSync(file, image); evidence.shots.push(file);
      evidence['dom-' + name] = await c.eval(DESCRIBE);
    };
    await shot('session');
    if (process.env.TITLEBAR_EXTRA) evidence.extra = await c.eval(process.env.TITLEBAR_EXTRA);
    const click = async selector => {
      const xy = await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`, 'clickable ' + selector, 8000);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    const step = async (name, fn) => { try { await fn(); } catch (e) { evidence['fail-' + name] = e.message; } };
    if (process.argv.includes('--interact')) {
      // Unread count on the second session, then filter by it.
      await step('filter', async () => {
        evidence.unreadSeed = await c.eval(`(()=>{const s=sessions.get(${JSON.stringify(ids[1] || '')});if(!s)return false;s.unreadCount=3;s.lastCompletedAt=Date.now();(typeof scheduleSessionListRender==='function'?scheduleSessionListRender:renderSessionList)();return true})()`);
        await sleep(1200);
        evidence.radarAfterSeed = await c.eval(`[...document.querySelectorAll('#sidebar-radar .sidebar-radar-chip')].map(b=>b.dataset.radarFilter+'='+b.dataset.count)`);
        await click('#sidebar-radar [data-radar-filter="unread"]');
        await sleep(800);
        evidence.filtered = await c.eval(`({head:document.querySelector('.sidebar-radar-filter-head')?.innerText||null,rows:[...document.querySelectorAll('#session-list .session-item')].map(r=>(r.innerText||'').split(String.fromCharCode(10))[0]),pressed:document.querySelector('#sidebar-radar [aria-pressed="true"]')?.dataset.radarFilter||null})`);
        await shot('filter-unread');
        await click('#sidebar-radar [data-radar-filter="unread"]');
        await sleep(600);
        evidence.unfiltered = await c.eval(`!document.querySelector('.sidebar-radar-filter-head')`);
      });
      await step('backstage', async () => {
        await click('#btn-backstage-menu');
        await sleep(500);
        evidence.backstageMenu = await c.eval(`(()=>{const m=document.getElementById('backstage-menu');if(!m||m.hidden)return null;const r=m.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),inView:r.top>=0&&r.bottom<=innerHeight}})()`);
        await shot('backstage-menu');
        await click('#btn-backstage-menu');
        await sleep(300);
      });
      await step('files', async () => {
        await click('.composer-session-actions .composer-files-btn');
        await sleep(1500);
        evidence.filesOpen = await c.eval(`document.querySelector('.composer-session-actions .composer-files-btn')?.getAttribute('aria-pressed')`);
        await shot('files-open');
        await click('.composer-session-actions .composer-files-btn');
        await sleep(800);
      });
      await step('context', async () => {
        const row = await c.eval(`(()=>{const r=document.querySelector('#session-list .session-item')?.getBoundingClientRect();return r?{x:r.x+40,y:r.y+r.height/2}:null})()`);
        if (!row) return;
        await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'right', clickCount: 1, ...row });
        await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'right', clickCount: 1, ...row });
        await sleep(500);
        evidence.contextMenu = await c.eval(`[...document.querySelectorAll('.context-menu-item')].filter(b=>b.offsetParent).map(b=>b.textContent.trim())`);
        await shot('context-menu');
        await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: 800, y: 400 });
        await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: 800, y: 400 });
        await sleep(300);
      });
      await step('ask', async () => {
        await click('.composer-session-actions .ask-entry');
        await sleep(800);
        evidence.askDrawer = await c.eval(`(()=>{const d=window.__askAsideUi?.drawer;if(!d)return null;const r=d.getBoundingClientRect();return {hidden:d.hidden,inView:r.top>=0&&r.bottom<=innerHeight&&r.width>0}})()`);
        await shot('ask-open');
        await c.eval(`window.__askAsideUi?.hide?.()`);
        await sleep(300);
      });
      await step('switch-kinds', async () => {
        // CodeAgent <-> PowerShell back and forth: ask button visibility follows the focused session, an open drawer closes.
        const ps = await c.eval(`ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'示例：终端'}}).then(r=>r&&r.id)`);
        const askState = () => c.eval(`(()=>{const b=window.__askAsideUi?.button;const d=window.__askAsideUi?.drawer;return {visible:!!(b&&!b.hidden&&b.getClientRects().length),docked:!!b?.closest('.composer-session-actions'),drawerOpen:!!(d&&!d.hidden),active:activeSessionId}})()`);
        const seq = [];
        await c.eval(`selectSession(${JSON.stringify(ids[0])})`); await sleep(1500);
        await click('.composer-session-actions .ask-entry'); await sleep(600);
        seq.push(['codeagent+drawer', await askState()]);
        for (const [label, id] of [['powershell', ps], ['codeagent', ids[0]], ['powershell', ps], ['codeagent', ids[0]]]) {
          await c.eval(`selectSession(${JSON.stringify(id)})`); await sleep(1500);
          seq.push([label, await askState()]);
        }
        evidence.switchKinds = seq;
        evidence.switchKindsOk = seq.slice(1).every(([label, st]) => label === 'powershell' ? !st.visible && !st.drawerOpen : st.visible && st.docked && !st.drawerOpen);
      });
      await step('click-all', async () => {
        // Every control in the composer tool row and every counter chip, clicked for real, effect asserted.
        await c.eval(`selectSession(${JSON.stringify(ids[0])})`); await sleep(1500);
        const r = {};
        const view = () => c.eval(`currentView`);
        r.askOpen = (await click('.composer-session-actions .ask-entry'), await sleep(600), await c.eval(`!window.__askAsideUi.drawer.hidden`));
        r.askClose = (await click('.composer-session-actions .ask-entry'), await sleep(400), await c.eval(`window.__askAsideUi.drawer.hidden`));
        r.viewBefore = await view();
        await click('#btn-backstage'); await sleep(1500);
        r.viewAfterBackstage = await view();
        r.backstageShot = (await shot('backstage-open'), true);
        await click('#btn-backstage'); await sleep(1500);
        r.viewAfterSecond = await view();
        await click('#btn-backstage-menu'); await sleep(400);
        r.menuOpen = await c.eval(`!document.getElementById('backstage-menu').hidden`);
        await click('#btn-backstage-menu'); await sleep(300);
        r.menuClosed = await c.eval(`document.getElementById('backstage-menu').hidden`);
        await click('.composer-session-actions .composer-files-btn'); await sleep(1500);
        r.filesPressed = await c.eval(`document.querySelector('.composer-session-actions .composer-files-btn').getAttribute('aria-pressed')`);
        await click('.composer-session-actions .composer-files-btn'); await sleep(1000);
        r.filesReleased = await c.eval(`document.querySelector('.composer-session-actions .composer-files-btn').getAttribute('aria-pressed')`);
        r.chips = {};
        for (const key of ['run', 'wait', 'unread', 'error']) {
          await click(`#sidebar-radar [data-radar-filter="${key}"]`); await sleep(500);
          const on = await c.eval(`({pressed:document.querySelector('#sidebar-radar [data-radar-filter="${key}"]').getAttribute('aria-pressed'),head:(document.querySelector('.sidebar-radar-filter-head')?.innerText||'').split(String.fromCharCode(10))[0]})`);
          await click(`#sidebar-radar [data-radar-filter="${key}"]`); await sleep(500);
          const off = await c.eval(`!document.querySelector('.sidebar-radar-filter-head') && document.querySelector('#sidebar-radar [data-radar-filter="${key}"]').getAttribute('aria-pressed')==='false'`);
          r.chips[key] = { ...on, cleared: off };
        }
        r.ok = r.askOpen && r.askClose && r.viewBefore === 'card' && r.viewAfterBackstage === 'pty' && r.viewAfterSecond === 'card'
          && r.menuOpen && r.menuClosed && r.filesPressed === 'true' && r.filesReleased === 'false'
          && Object.values(r.chips).every(x => x.pressed === 'true' && x.head.startsWith('只看') && x.cleared);
        evidence.clickAll = r;
      });
      await step('display-settings', async () => {
        // The gear in the theme popover opens the parameter panel, beside the popover and not covered, also on an app page.
        const probe = async label => {
          await click('#btn-theme'); await sleep(500);
          await click('#btn-display-settings'); await sleep(500);
          const res = await c.eval(`(()=>{const p=document.getElementById('display-preset-settings');const m=document.getElementById('theme-menu');if(!p||p.hidden)return {open:false};const r=p.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+Math.min(20,r.height/2));const mr=m.getBoundingClientRect();return {open:true,inView:r.top>=0&&r.bottom<=innerHeight&&r.right<=innerWidth,onTop:!!hit&&p.contains(hit),overlapsMenu:m.style.display==='block'&&r.left<mr.right&&r.right>mr.left&&r.top<mr.bottom&&r.bottom>mr.top,parentIsToolbar:!!p.closest('#app-toolbar')}})()`);
          await shot('display-settings-' + label);
          await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: 900, y: 300 });
          await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: 900, y: 300 });
          await sleep(400);
          return res;
        };
        evidence.displaySettings = { session: await probe('session') };
        await c.eval(`[...document.querySelectorAll('#scene-rail button')].find(b=>(b.innerText||'').trim()==='账号')?.click()`);
        await sleep(1500);
        evidence.displaySettings.appPage = { bodyClass: await c.eval(`document.body.className`), ...(await probe('app-page')) };
        await c.eval(`selectSession(${JSON.stringify(ids[0])})`); await sleep(1500);
      });
      await step('theme-menu', async () => {
        await click('#btn-theme');
        await sleep(600);
        evidence.themeMenu = await c.eval(`(()=>{const m=document.getElementById('theme-menu');const r=m.getBoundingClientRect();return {open:m.style.display==='block',inView:r.top>=0&&r.bottom<=innerHeight,presets:!!m.querySelector('#display-preset-switch'),cardWidth:!!m.querySelector('#card-width-switch')}})()`);
        await shot('theme-menu');
        await click('#btn-theme');
        await sleep(300);
      });
      await step('home', async () => {
        await c.eval(`(document.querySelector('[data-rail-target="home"]')||document.querySelector('#btn-home')||[...document.querySelectorAll('#scene-rail button')].find(b=>(b.innerText||'').trim()==='主页'))?.click()`);
        await sleep(1200);
        evidence.homeMore = await c.eval(`(()=>{const b=document.getElementById('btn-toolbar-more');return {crumbMode:document.getElementById('toolbar-crumb')?.dataset.mode,moreVisible:!!(b&&b.offsetParent)}})()`);
        await shot('home');
        if (ids[0]) await c.eval(`selectSession(${JSON.stringify(ids[0])})`);
        await sleep(1500);
      });
    }

    for (const theme of themes) {
      await c.eval(`(async()=>{try{await ipcRenderer.invoke('set-theme',${JSON.stringify(theme)})}catch{} document.documentElement.dataset.theme=${JSON.stringify(theme)}; return true})()`);
      await sleep(1200);
      await shot('theme-' + theme);
    }
  } finally {
    try { c?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
  console.log(JSON.stringify(evidence, null, 1));
}

run().catch(error => { console.error(error); process.exitCode = 1; });
