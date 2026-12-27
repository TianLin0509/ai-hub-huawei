'use strict';
// AI 圆桌四种界面真界面用例（2026-12-22）：真 Hub + 本机假网页，四套各走一遍发问 → 答完 → 切换 → 全屏。
// 不访问真实网站、不用任何账号。用法：node tests/e2e-20261222-roundtable-four-views-cdp.js [--out 目录] [--native-fullscreen]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..'), argv = process.argv.slice(2), j = JSON.stringify;
const NATIVE = argv.includes('--native-fullscreen');
const OUT = path.resolve(argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : path.join(REPO, 'artifacts', '20261222-roundtable-four-views'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const fake = require('./fixtures/roundtable-fake-site');

async function main() {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rt-views-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'workspaces');
  for (const d of [OUT, data, work, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  const loads = {};
  const server = http.createServer((q, r) => { const name = new URL(q.url, 'http://x').searchParams.get('site') || ''; if (q.url.startsWith('/?')) loads[name] = (loads[name] || 0) + 1;
    r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end(fake.page(name, ['<p><strong>结论：先对齐基线。</strong></p>', '<ol>' + '<li>逐个对齐随机种子，看平均吞吐和边缘吞吐。</li>'.repeat(16) + '</ol>', '<table><tr><th>负载</th><th>用户数</th></tr><tr><td>高</td><td>20</td></tr></table>'])); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${server.address().port}/`;
  fs.writeFileSync(path.join(data, 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: false }, items: [] }));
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
    const only = 'EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE *.localhost';
    const extraArgs = [`--host-rules=MAP * 127.0.0.1:9 , ${only}`, `--host-resolver-rules=MAP * ~NOTFOUND , ${only}`];
    if (NATIVE) extraArgs.push(`--inspect=127.0.0.1:${inspect}`);
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: NATIVE ? 'visible' : 'background', label: 'rt-views', extraEnv, extraArgs });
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
    const shot = async name => { await sleep(200); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, `20261222-${name}.png`), Buffer.from(s.data, 'base64')); };
    // 重新提取平时收在「更多」里：看不见就先点开更多，和用户的路径一样。
    const setView = async v => { await click('[data-wrt="toggle-view"]'); await click(`[data-wrt-view="${v}"]`); };
    const setMode = async m => { await click('[data-wrt="toggle-mode"]'); await click(`[data-wrt-mode="${m}"]`); };
    const clickReread = async () => { if (!(await count('[data-wrt-job="reread"]'))) await click('[data-wrt-job-menu]'); await click('[data-wrt-job="reread"]'); };
    const count = sel => c.eval(`[...document.querySelectorAll(${j(sel)})].filter(e=>e.getBoundingClientRect().width>0).length`);

    await until(`document.readyState==='complete'&&!!window.WorkspaceController?.openNewSessionModal`, '界面就绪', 90000);
    // 开发机后台模式里「切系统全屏」用替身，真窗口只在 --native-fullscreen（绿区）
    if (!NATIVE) await c.eval(`(()=>{const ipc=require('electron').ipcRenderer,real=ipc.invoke.bind(ipc);ipc.invoke=(ch,...a)=>ch==='preview:set-immersive'?Promise.resolve({ok:true}):real(ch,...a);return true})()`);
    let fsIs = async () => true;
    if (NATIVE) {
      mainProc = await connectCDP((await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json())[0].webSocketDebuggerUrl);
      fsIs = async want => { for (const end = Date.now() + 10000; Date.now() < end; await sleep(150)) if (await mainProc.eval(`process.mainModule.require('electron').BrowserWindow.getAllWindows().find(w=>!w.isDestroyed()&&/index\\.html/.test(w.webContents.getURL())).isFullScreen()`) === want) return true; return false; };
    }
    await c.eval(`localStorage.setItem('hubWebRoundtablePrefs', JSON.stringify({ sites: ['deepseek', 'chatgpt', 'gemini'] })) || true`);
    await c.send('Page.reload'); await sleep(1500);
    await until(`document.readyState==='complete'&&!!window.WorkspaceController?.openNewSessionModal`, '重载后界面就绪', 90000);
    if (!NATIVE) await c.eval(`(()=>{const ipc=require('electron').ipcRenderer,real=ipc.invoke.bind(ipc);ipc.invoke=(ch,...a)=>ch==='preview:set-immersive'?Promise.resolve({ok:true}):real(ch,...a);return true})()`);
    await c.eval(`require('electron').ipcRenderer.invoke('web-roundtable:create',{sites:['deepseek','chatgpt','gemini'],captainSite:'deepseek'}).then(r=>{window.__t=r.tableId;return true})`);
    const openHistory = async () => {
      if (await c.eval('!!document.querySelector("#btn-coding-web")?.offsetWidth')) await click('#btn-coding-web');
      else if (!(await count('[data-wrt-open]'))) await click('.sidebar-web-head');
      await click('[data-wrt-open]');
    };
    await openHistory();
    await until(`document.querySelector('.wrt-surface')?.dataset.view==='side'`, '圆桌打开，默认并排');
    const state = `require('electron').ipcRenderer.invoke('web-roundtable:list').then(d=>d.tables.find(t=>t.id===window.__t))`;
    const warm = await until(`${state}.then(t=>t.memberInfo.every(m=>m.warm==='ready')&&t.memberInfo.map(m=>m.warm))`, '三家预热完成', 40000);
    check('创建后没提问，三家网页已在后台可以提问', warm.length === 3 && Object.values(loads).every(n => n === 1), { warm, loads });
    await shot('00-warm');
    const NAMES = { side: '并排对照', read: '清透阅读', chat: '群聊', list: '左名册右正文' }, order = ['side', 'read', 'chat', 'list'];
    for (const [n, v] of order.entries()) {
      if (n) { await click('[data-wrt="toggle-view"]'); await click(`[data-wrt-view="${v}"]`); }
      check(`${NAMES[v]}：切过来了`, await c.eval(`document.querySelector('.wrt-surface').dataset.view`) === v);
      await click('.wrt-draft-input'); await c.send('Input.insertText', { text: `第 ${n + 1} 个问题：调度增益怎么评估？` });
      const asked = Date.now(); await click('[data-wrt="submit-round"]');
      await until(`!!document.querySelector('[data-wrt="stop-all"]')`, `${NAMES[v]}：进入回答中`);
      const round = await until(`${state}.then(t=>t.rounds.length===${n + 1}&&t.rounds.at(-1).jobs.every(x=>x.status==='done')&&t.rounds.at(-1).jobs.map(x=>x.text))`, `${NAMES[v]}：三家答完`, 90000);
      check(`${NAMES[v]}：三家都完整收到（首段、16 条、表格）`, round.length === 3 && round.every(x => x.includes('结论：先对齐基线') && x.split('逐个对齐随机种子').length === 17 && x.includes('| 高 | 20 |')), { 毫秒: Date.now() - asked, 字数: round.map(x => x.length) });
      const countPages = v === 'side' ? 3 : v === 'chat' ? 0 : 1;
      const body = v === 'chat' ? `document.querySelector('.wrt-work .wrt-md table')` : `document.querySelectorAll('.wrt-work [data-wrt-native]').length===${countPages}`;
      await until(`!document.querySelector('[data-wrt="stop-all"]')&&${body}&&require('electron').ipcRenderer.invoke('web-sessions:list').then(s=>s.cells.filter(x=>x.shown).length===${countPages})`, `${NAMES[v]}：界面显示答完`);
      const box = await c.eval(`(()=>{const r=document.querySelector('.wrt-surface').getBoundingClientRect(),q=document.querySelector('.wrt-composer').getBoundingClientRect(),s=document.querySelector('.wrt-reading-scroll').getBoundingClientRect();return {share:q.height/r.height,inside:q.bottom<=r.bottom+1,clear:s.bottom<=q.top+1,over:document.querySelector('.wrt-surface').scrollWidth<=r.width+1}})()`);
      check(`${NAMES[v]}：输入区不超过 15%，不压正文，没有横向溢出`, box.share <= 0.15 && box.inside && box.clear && box.over, box);
      await shot(`${n + 1}-${v}-done`);
      await c.eval(`(()=>{const e=document.querySelector('.wrt-draft-input');e.value='没写完的草稿';return true})()`);
      const next = order[(n + 1) % 4];
      await click('[data-wrt="toggle-view"]'); await click(`[data-wrt-view="${next}"]`); await click('[data-wrt="toggle-view"]'); await click(`[data-wrt-view="${v}"]`);
      check(`${NAMES[v]}：来回切一次，草稿还在`, await c.eval(`document.querySelector('.wrt-draft-input').value`) === '没写完的草稿');
      await c.eval(`(()=>{document.querySelector('.wrt-draft-input').value='';return true})()`);
      await click('[data-wrt="fullscreen"]'); await until(`!!document.querySelector('.wrt-fullscreen')`, '进入全屏');
      // DOMRect is fractional at 130% zoom; innerWidth / innerHeight are integers.
      const full = await c.eval(`(()=>{const el=document.querySelector('.wrt-fullscreen'),r=el.getBoundingClientRect();
        const corners=[2,innerWidth-3].every(x=>[2,innerHeight-3].every(y=>el.contains(document.elementFromPoint(x,y))));
        return {x:r.x,y:r.y,w:r.width,h:r.height,iw:innerWidth,ih:innerHeight,corners}})()`);
      check(`${NAMES[v]}：全屏铺满${NATIVE ? '，窗口是系统全屏' : ''}`, full.x===0 && full.y===0 &&
        Math.abs(full.w-full.iw)<1 && Math.abs(full.h-full.ih)<1 && full.corners && await fsIs(true),full);
      await shot(`${n + 1}-${v}-full`);
      await click('[data-wrt="fullscreen"]'); await until(`!document.querySelector('.wrt-fullscreen')`, '退出全屏');
      check(`${NAMES[v]}：退出全屏`, await fsIs(false));
    }
    check('四轮下来每家网页只加载过一次，没有重复提问', Object.values(loads).every(n => n === 1), loads);
    await c.send('Page.reload'); await sleep(1500);
    await until(`document.readyState==='complete'&&!!window.WorkspaceController?.openNewSessionModal`, '再次重载', 90000);
    await openHistory();
    check('重新打开仍是上次选的界面', !!await until(`document.querySelector('.wrt-surface')?.dataset.view==='list'`, '记住界面'));
    check('界面没有报错', result.rendererErrors.length === 0, result.rendererErrors);
    result.ok = true;
  } catch (e) {
    result.error = e.stack; console.error(e.message);
    try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, '20261222-failure.png'), Buffer.from(s.data, 'base64')); } catch { /* 截不到 */ }
  } finally {
    try { await c?.close(); } catch { /* 已关 */ }
    try { await mainProc?.close(); } catch { /* 已关 */ }
    server.close();
    if (hub) { try { await gracefulQuit(hub); } catch (e) { result.ok = false; result.teardownError = e.message; } }
    fs.writeFileSync(path.join(OUT, '20261222-result.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    console.log(j({ ok: result.ok, checks: result.checks.length, nativeFullscreen: NATIVE, teardownError: result.teardownError }));
    if (!result.ok) process.exitCode = 1;
  }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1; });
