'use strict';
// 新建会话后马上打字：输入栏在开头两秒里会不会被整条换掉，换掉时字、光标、中文组字状态还在不在，回车发出的是不是全文。
// 走真实入口：启动中心点「创建」→ 输入框一出现就点进去打字。四种：中文组字、英文连打、粘贴（合成粘贴事件，不碰系统剪贴板）、写完一句正赶上切换时按回车。
// 每轮全新数据目录：卡片后台起不来时会话原地改成终端方式，之后 30 分钟冷却，同一实例只碰得上一次。
// 隔离数据目录、替身 CodeAgent、WeLink 替身、不联网。用法：node 本文件 [--entry 代码树] [--exe 安装包] [--runs 5] [--out 报告.json] [--route launch|ipc]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..'), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const ENTRY = path.resolve(arg('entry', REPO)), EXE = arg('exe', process.env.HUB_SMOKE_EXE || ''), RUNS = Number(arg('runs', 5)), ROUTE = arg('route', 'launch'), KINDS = arg('kinds', 'ime,keys,paste,enter').split(','), DWELL = Number(arg('dwell', 6000));
const OUT = path.resolve(arg('out', path.join(REPO, 'artifacts', 'composer-new-session-typing.json')));
// 真登录（只在绿区测试机）：--real card 卡片后台照常可用，不该切换；--real noserve 只让 serve 起不来（同老版本 CodeAgent），其余全走真 CodeAgent。
// 用那台电脑原本的登录，加 --codeagent-config <用户目录>\\.cac --on-test-machine；不复制凭据、不选模型，收尾只删本次会话的记录并核对默认模型。
const REAL = arg('real', ''), login = REAL ? require('./helpers/codeagent-login-dir').codeAgentLoginDir(module) : null, realLogin = require('./helpers/codeagent-real-login');
const before = login ? realLogin.manifest(login.dir) : null, ownIds = new Set(), defaultModel = () => { try { return JSON.parse(fs.readFileSync(path.join(login.dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')).model || ''; } catch { return '(读不到)'; } };
const modelBefore = login ? defaultModel() : ''; let quitOk = true;
function noServeCommand(root) {
  const real = require('node:child_process').execFileSync('where.exe', ['codeagent'], { windowsHide: true, encoding: 'utf8' }).split(/\r?\n/).map(f => f.trim()).find(f => /\.(cmd|bat|exe)$/i.test(f));
  if (!real) throw Error('PATH 里没找到 codeagent（.cmd / .bat / .exe）');
  const file = path.join(root, 'codeagent.cmd'), once = path.join(root, 'serve-tried');
  // 头一次拖 6 秒再退（切换正好落在打字途中），Hub 的重试立刻退
  fs.writeFileSync(file, ['@echo off', 'if /i "%~1"=="serve" goto noserve', `call "${real}" %*`, 'exit /b %errorlevel%', ':noserve', `if exist "${once}" exit /b 2`, `echo 1>"${once}"`, 'ping -n 7 127.0.0.1 >nul', 'exit /b 2', ''].join('\r\n'));
  return file;
}
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const report = { entry: EXE || ENTRY, route: ROUTE, runs: [], checks: [] };
const save = () => { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, j(report, null, 1)); };

// 页面里的记录器：输入栏每次进出（带调用栈）、焦点、每 20 毫秒一次文字快照；发出的正文。
const PROBE = `(()=>{ if(window.__fp)return 1;
  const F=window.__fp={t0:performance.now(),ev:[],snap:[],sent:[]}; const now=()=>Math.round(performance.now()-F.t0);
  const bar=()=>document.querySelector('#terminal-panel .floating-input-bar'), box=()=>document.querySelector('#terminal-panel .floating-input-box');
  const has=n=>n&&n.nodeType===1&&(n.matches('.floating-input-bar')||n.querySelector?.('.floating-input-bar'));
  const st=()=>String(new Error().stack).split('\\n').slice(3,12).map(s=>s.trim().replace(/^at /,'').replace(/file:.*?\\/(renderer|core|node_modules)\\//,'$1/').replace(/\\(?[A-Z]:.*?[\\\\/](renderer|core)[\\\\/]/,'($1/')).join(' < ');
  const wrap=(o,k,hit)=>{const f=o[k];o[k]=function(...a){if(hit(this,a))F.ev.push([now(),'out:'+k,st()]);return f.apply(this,a)}};
  wrap(Element.prototype,'remove',t=>t.isConnected&&has(t)); wrap(Node.prototype,'removeChild',(t,a)=>a[0]&&a[0].isConnected&&has(a[0])); wrap(Element.prototype,'replaceChildren',t=>t.isConnected&&t.querySelector('.floating-input-bar'));
  const d=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');Object.defineProperty(Element.prototype,'innerHTML',{...d,set(v){if(this.isConnected&&this.querySelector('.floating-input-bar'))F.ev.push([now(),'out:innerHTML',st()]);d.set.call(this,v)}});
  let last=null;new MutationObserver(()=>{const b=bar();if(b!==last){F.ev.push([now(),b?'bar-new':'bar-gone',b?b.dataset.sessionId.slice(0,8):'']);last=b}}).observe(document.body,{subtree:true,childList:true});
  document.addEventListener('focusin',e=>F.ev.push([now(),'focus',e.target.className?.slice?.(0,40)||e.target.tagName]),true);
  document.addEventListener('focusout',e=>F.ev.push([now(),'blur',e.target.className?.slice?.(0,40)||e.target.tagName]),true);
  document.addEventListener('compositionstart',()=>F.ev.push([now(),'comp-start']),true);document.addEventListener('compositionend',e=>F.ev.push([now(),'comp-end',e.data]),true);
  let sig='';setInterval(()=>{const b=box(),s=j([b?b.textContent:null,!!b&&document.activeElement===b]);if(s!==sig&&F.snap.length<400){sig=s;F.snap.push([now(),...JSON.parse(s)])}},20); const j=JSON.stringify;
  const {ipcRenderer}=require('electron');const send=ipcRenderer.send.bind(ipcRenderer),inv=ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.send=(c,p,...r)=>{if(c==='terminal-input')F.sent.push([now(),c,String(p?.data||'').slice(0,400)]);return send(c,p,...r)};
  ipcRenderer.invoke=(c,p,...r)=>{const q=inv(c,p,...r);if(c==='session:send-prompt'){const s=[now(),c,String(p?.text||'').slice(0,400)];F.sent.push(s);q.then(v=>{s[3]=v?.ok===false?'没收下 '+(v.error||''):'收下'},()=>{s[3]='报错'})}return q};return 1})()`;

async function round(kind, n) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-composer-type-')), mk = (...n) => { const p = path.join(root, ...n); fs.mkdirSync(p, { recursive: true }); return p; };
  const home = mk('home'), data = mk('data'), work = mk('work'), personal = mk('personal'); mk('home', 'AppData', 'Roaming'); mk('home', 'AppData', 'Local'); fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(personal, '.credentials.json'), j({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'composer-personal', expiresAt: Date.now() + 864e5 } }));
  fs.writeFileSync(path.join(personal, 'settings.json'), j({ model: 'GLM-5.2-WX-Auto' }));
  require('../core/codeagent-model-probe').writeProbed(path.join(personal, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  let hub, c; const run = { kind, n };
  try {
    hub = await launchIsolatedHub({ ...(EXE ? { executablePath: EXE, cwd: path.dirname(EXE) } : { entryPath: ENTRY, cwd: ENTRY }), dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'composer-typing', extraEnv: {
      ...(login ? {} : { USERPROFILE: home, HOME: home }), APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), AI_HUB_WORKSPACE_ROOT: work,
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: mk('scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'), CODEAGENT_POOL_FAKE_SERVE_DELAY_MS: '3000',
      CODEX_HOME: mk('codex'), CLAUDE_CONFIG_DIR: mk('claude'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', AI_HUB_COMPANY_PROXY_MOCK: '1', AI_HUB_FIRST_STEPS: '0', AI_HUB_ONBOARDING: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
      ...(login ? { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA, CODEAGENT_POOL_FAKE_LOG: '', CODEAGENT_POOL_FAKE_SERVE_DELAY_MS: '',
        AI_HUB_CODEAGENT_COMMAND: REAL === 'noserve' ? noServeCommand(root) : '', ...login.hubEnv(data) } : {}) } });
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const until = async (x, what, ms = 30000, gap = 15) => { let l; for (const e = Date.now() + ms; Date.now() < e;) { try { const v = await c.eval(x); if (v) return v; } catch (q) { l = q.message; } await sleep(gap); } throw Error('等待超时：' + what + (l || '')); };
    const click = async s => { const at = await until(`(()=>{const e=document.querySelector(${j(s)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect(),x=r.x+Math.min(r.width/2,200),y=r.y+r.height/2,h=document.elementFromPoint(x,y);return r.width&&h&&(h===e||e.contains(h))?{x,y}:null})()`, '点 ' + s); for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...at }); };
    const key = async (k, code, vk, text) => { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); };
    await until(`typeof selectSession==='function'&&!!window.LaunchCenter&&document.readyState==='complete'`, '界面就绪', 90000); await sleep(3000); await c.eval(PROBE);
    {
      await c.eval(`(()=>{const F=__fp;F.t0=performance.now();F.ev.length=F.snap.length=F.sent.length=0;return 1})()`);
      const BOX = '#terminal-panel .floating-input-box';
      const old = await c.eval(`document.querySelector('#terminal-panel .floating-input-bar')?.dataset.sessionId||''`);
      if (ROUTE === 'launch') {
        const opener = await until(`['#btn-new-more','#home-create-session','#btn-new'].find(s=>{const e=document.querySelector(s);return e&&!e.disabled&&e.getBoundingClientRect().width>0})||''`, '新建入口');
        await click(opener); await click('.new-session-option[data-kind="codeagent"]'); await until(`(()=>{const s=document.querySelector('#new-session-submit');return !!s&&!s.disabled})()`, '创建可点'); await sleep(DWELL); // 用户在启动窗口里选目录、模型的几秒：后台没人占用，新会话一建就启动后台
        await c.eval('__fp.t0=performance.now(),__fp.ev.length=0,1'); await click('#new-session-submit');
      } else await c.eval(`(ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: '打字', codeagentAccount: 'personal' } })}).then(s=>selectSession(s.id)),1)`);
      await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-bar');return b&&b.dataset.sessionId!==${j(old)}&&b.querySelector('.floating-input-box').offsetParent!==null})()`, '新会话输入框', 60000, 5);
      run.boxAt = await c.eval('Math.round(performance.now()-__fp.t0)');
      await click(BOX); run.typeAt = await c.eval('Math.round(performance.now()-__fp.t0)');
      if (kind === 'keys') { run.want = 'the quick brown fox jumps over the lazy dog again and again until every single letter is safely in the box'; for (const ch of run.want) { await key(ch, ch === ' ' ? 'Space' : 'Key' + ch.toUpperCase(), ch.toUpperCase().charCodeAt(0), ch); await sleep(75); } }
      if (kind === 'ime') { run.want = ''; for (const [py, han] of [['zhou qi', '周期'], ['fang an', '方案'], ['xu yao', '需要'], ['chong xin', '重新'], ['ce shi', '测试'], ['ran hou', '然后'], ['hui bao', '汇报'], ['jie guo', '结果'], ['gei wo', '给我'], ['kan kan', '看看']]) { for (let i = 1; i <= py.length; i++) { await c.send('Input.imeSetComposition', { text: py.slice(0, i), selectionStart: i, selectionEnd: i }); await sleep(90); } await c.send('Input.insertText', { text: han }); run.want += han; await sleep(60); } }
      if (kind === 'paste') { run.want = ''; for (let i = 1; i <= 30; i++) { const t = `第${i}段粘贴;`; run.want += t; await c.eval(`(()=>{const e=document.activeElement;__fp.pasteAt=(__fp.pasteAt||[]);__fp.pasteAt.push([Math.round(performance.now()-__fp.t0),e.className.slice?.(0,30)||e.tagName]);const d=new DataTransfer();d.setData('text/plain',${j(t)});return e.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))})()`); await sleep(280); } }
      // 写好一句等着，切换一开始（会话暂时休眠）就按回车：这句要排队，新终端起来后只发一次
      if (kind === 'enter') { run.want = 'send this while switching'; await c.send('Input.insertText', { text: run.want }); const id = await c.eval(`document.querySelector('#terminal-panel .floating-input-bar').dataset.sessionId`);
        // 切换空档只有零点几秒，从外面按来不及：在页面里等到休眠通知，界面处理完立刻按
        await c.eval(`(__fp.hit=0,require('electron').ipcRenderer.once('session-suspended',()=>setTimeout(()=>{__fp.hit=sessions.get(${j(id)})?.status||'none';document.querySelector('${BOX}')?.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}))},0)),1)`);
        await until('__fp.hit', '开始切换', 15000); run.hit = await c.eval('__fp.hit'); }
      await sleep(kind === 'enter' ? 1500 : 150); run.got = await c.eval(`(document.querySelector('${BOX}')||{}).textContent`); run.focused = await c.eval(`document.activeElement===document.querySelector('${BOX}')`);
      run.typeMs = await c.eval('Math.round(performance.now()-__fp.t0)') - run.typeAt; if (kind !== 'enter') await key('Enter', 'Enter', 13, '\r'); await sleep(900); if (kind === 'enter') await until(`__fp.sent.some(s=>s[2].includes(${j(run.want)}))`, '排队的话发出', 20000).catch(() => {});
      if (REAL) await until(`__fp.sent.some(s=>s[1]==='session:send-prompt'&&s[3])`, 'CodeAgent 收下', 150000, 300).catch(() => {});
      const F = await c.eval(`({ev:__fp.ev,snap:__fp.snap,sent:__fp.sent,mode:(()=>{const s=sessions.get(document.querySelector('#terminal-panel .floating-input-bar')?.dataset.sessionId);return s&&[s.codeagentRunMode,s.runtimeBackend,s.codeagentServeFallbackReason||null]})()})`);
      Object.assign(run, { mode: F.mode, sent: F.sent, ev: F.ev, snap: F.snap, rebuilt: F.ev.filter(e => e[1] === 'bar-new').length - 1, switched: F.ev.some(e => /^(?:bar-|out:)/.test(e[1]) && e[0] > run.typeAt), gone: F.ev.filter(e => e[1] === 'bar-gone' || e[1] === 'bar-new').map(e => e.slice(0, 2)), textOk: kind === 'enter' || run.got === run.want, sentOk: F.sent.filter(s => s[1] === 'session:send-prompt' && s[2].includes(run.want) && (!REAL || s[3] === '收下')).length === 1 });
      report.runs.push(run); save(); console.log(j({ kind, n, typeMs: run.typeMs, boxAt: run.boxAt, typeAt: run.typeAt, rebuilt: run.rebuilt, gone: run.gone, textOk: run.textOk, hit: run.hit, focused: run.focused, sentOk: run.sentOk, got: run.got, mode: run.mode }));
    }
  } catch (e) { run.error = String(e.stack).slice(0, 600); report.runs.push(run); save(); console.error(run.error); }
  finally { if (hub) { try { await gracefulQuit(hub); } catch { quitOk = false; } }
    if (login) { const { sessionIdsFromHubData } = require('./helpers/codeagent-login-dir'); for (const id of sessionIdsFromHubData(data)) ownIds.add(id);
      if (fs.existsSync(path.join(data, 'company-assistant', 'welink-home', '.welink-cli', 'credentials.json'))) report.welinkCopy = true; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ } }
}
(async () => {
  for (let n = 1; n <= RUNS; n++) for (const kind of KINDS) {
    // 切换没发生，或赶在动手打字之前就发生了：没测到要测的，重来（最多 4 次）
    for (let t = 0; t < 4; t++) { await round(kind, n); const last = report.runs.at(-1); if (REAL === 'card' || last.switched || (last.error && !/开始切换/.test(last.error)) || t === 3) break; report.missed = (report.missed || 0) + 1; report.runs.pop(); }
  }
  for (const kind of KINDS) { const g = report.runs.filter(r => r.kind === kind), bad = g.filter(r => r.error || !r.textOk || !r.sentOk || !r.focused).length; report.checks.push({ name: `${kind}：字不丢、光标在、回车发出全文`, ok: g.length === RUNS && !bad, bad, n: g.length }); }
  // 后台起不来这一组必须真的碰上切换，否则等于没测到
  { const hit = report.runs.filter(r => r.switched).length; if (REAL === 'card') report.checks.push({ name: '卡片后台正常：输入栏没有重建', ok: hit === 0 && report.runs.every(r => r.mode?.[0] === 'serve'), hit, n: report.runs.length }); else report.checks.push({ name: '打字途中真的发生了改用终端方式', ok: hit === report.runs.length, hit, n: report.runs.length }); }
  if (login) {
    const cleaned = quitOk ? realLogin.cleanupRun(login.dir, { ids: [...ownIds], token: 'hub-composer-type-', before }) : { removed: [] };
    const done = login.finish({ sessionIds: [...ownIds], quitOk }), modelAfter = defaultModel();
    report.login = { removed: cleaned.removed.length + done.removed.length, fatal: done.fatal, modelBefore, modelAfter, welinkCopy: !!report.welinkCopy };
    report.checks.push({ name: '原登录目录没被改坏、账号默认模型没变', ok: done.settingsUnchanged && modelBefore === modelAfter && !report.welinkCopy }); console.log(j(report.login));
  }
  report.passed = report.checks.every(x => x.ok); save();
  console.log(j({ passed: !!report.passed, checks: report.checks, runs: report.runs.length })); if (!report.passed) process.exitCode = 1;
})();
