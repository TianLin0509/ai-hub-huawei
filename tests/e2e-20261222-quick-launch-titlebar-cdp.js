'use strict';
// 会话栏快捷启动、顶栏精简、「样式」面板真实界面验收（2026-12-22）：隔离 Hub、替身 Claude / Codex CLI，不连任何 AI、不带任何账号。
// 每一步单独判定，一步失败不挡后面的；结果看最后一行 JSON，截图在 artifacts/20261222-quick-launch。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve((process.argv.includes('--out') && process.argv[process.argv.indexOf('--out') + 1]) || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261222-quick-launch');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

const leftWelink = dir => { try { return fs.readdirSync(dir, { recursive: true }).map(String).filter(p => /\.welink-cli[\\/]credentials\.json$/i.test(p)); } catch (e) { return ['扫描失败 ' + e.message]; } }; // 只看文件在不在，不打开
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub quick launch '));
  const home = path.join(root, 'home dir');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, out, fakeBin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  for (const kind of ['claude', 'codex']) {
    fs.copyFileSync(path.resolve(`tests/fixtures/fake-${kind}.ps1`), path.join(fakeBin, `fake-${kind}.ps1`));
    fs.writeFileSync(path.join(fakeBin, `${kind}.cmd`), `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-${kind}.ps1" %*\r\n`);
  }
  // 隔离测试里 Hub 不借本机安装目录的 Node，而安装器会认为本机已有、不再另装：自带一份放在 PATH 上，两边看到的才一致（12-23 真机：DSH 装好了却判缺 Node）。
  // --install-undetected：故意不带，专验「装完没认出来」这条路（只跑这一步）。
  const undetected = process.argv.includes('--install-undetected');
  if (!undetected) fs.copyFileSync(process.execPath, path.join(fakeBin, 'node.exe'));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CLAUDE_HUB_WELINK_CLI: path.resolve('tests/fixtures/welink-cli-standin.js'), // 测试机上可能登着真人的 WeLink：只用替身
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0',
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = path.join(home, 'fake-claude-trace.log');
  const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };
  const report = { checks: [], root, providerNetworkTested: false };
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok: !!ok, detail }); assert.ok(ok, `${name} ${detail}`); };
  let hub, cdp;
  const ev = expression => cdp.eval(expression);
  const until = async (expression, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { try { if (await ev(expression)) return; } catch {} await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  const waitFor = async (predicate, label, timeout = 40000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (predicate()) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  };
  async function point(selector) {
    return ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  }
  async function click(selector) {
    const p = await point(selector);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
  }
  async function key(keyName, code, vk, modifiers = 0) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
  }
  async function shot(name) {
    const image = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 });
    fs.writeFileSync(path.join(out, name + '.jpg'), Buffer.from(image.data, 'base64'));
  }
  async function launch(label) {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.LaunchCenter && !!window.LaunchF1', 'F1 mounted', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}});1`);
  }
  async function quit() {
    if (cdp) await cdp.close().catch(() => {});
    cdp = null;
    if (hub) { report.teardown = await gracefulQuit(hub); fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n')); }
    hub = null;
  }
  const sessionCount = () => ev(`(async()=>{const s=await require('electron').ipcRenderer.invoke('get-sessions');return Array.isArray(s)?s.length:-1})()`);
  const snap = field => ev(`window.WorkspaceController.launchSnapshot().${field}`);
  async function openCenter() {
    await ev(`window.LaunchCenter.open('session');1`);
    await until(`document.getElementById('new-session-menu').style.display==='flex' && !!document.querySelector('.new-session-option.selected')`, 'launch center open');
    await sleep(600);
  }
  const noScroll = `(()=>{const m=document.getElementById('new-session-menu'),a=document.getElementById('lc-f1-main');return m.scrollHeight<=m.clientHeight+1&&a.scrollHeight<=a.clientHeight+1&&m.getBoundingClientRect().bottom<=900})()`;

  const MENU_WATCH = `(()=>{window.__seenMenu=0;const m=document.getElementById('new-session-menu');const tick=()=>{if(window.__stopWatch)return;if(m.style.display!=='none'&&Number(getComputedStyle(m).opacity)>0)window.__seenMenu++;requestAnimationFrame(tick)};window.__stopWatch=false;tick();return 1})()`;
  const icons = () => ev(`[...document.querySelectorAll('#sidebar-quick-launch button:not([hidden])')].map(b=>b.dataset.quickKind)`);
  const icon = kind => `#sidebar-quick-launch button[data-quick-kind="${kind}"]`;
  const seen = sel => ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e||!e.checkVisibility())return '';const r=e.getBoundingClientRect();return r.width>1&&r.height>1?(e.textContent.trim()||'可见'):''})()`);
  const activeBar = `(()=>[...document.querySelectorAll('.floating-input-bar')].filter(b=>b.checkVisibility()))()`;
  const labels = () => ev(`${activeBar}.map(b=>{const t=c=>{const e=b.querySelector(c);return e&&e.checkVisibility()?e.textContent.trim():''};return {agent:t('.composer-agent-tag'),model:t('.composer-model .composer-chip-label'),who:t('.composer-route'),status:t('.composer-status-text')}})`);
  const title = () => ev(`(()=>{const t=document.querySelector('#toolbar-crumb .terminal-title'),p=document.querySelector('#toolbar-crumb .crumb-workspace'),b=document.getElementById('app-toolbar'),x=e=>e?.checkVisibility()?e.getBoundingClientRect():null;const s=x(document.getElementById('unisearch-bar')),w=x(document.getElementById('w3-login-pill')),y=x(document.getElementById('btn-toolbar-style'));return {path:p?.textContent,full:p?.dataset.fullPath,title:t?.textContent,cut:t?(()=>{const g=document.createRange();g.selectNodeContents(t);return g.getBoundingClientRect().width>t.getBoundingClientRect().width-parseFloat(getComputedStyle(t).paddingLeft)-parseFloat(getComputedStyle(t).paddingRight)+.02})():null,over:b.scrollWidth-b.clientWidth,search:s?Math.round(s.width):0,right:t&&s?Math.round(s.left-t.getBoundingClientRect().right):null,w3Gap:w&&y?Math.round(w.left-y.right):null}})()`);
  const size = async w => { await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(700); };
  const step = async (name, fn) => { if (undetected !== (name === '装完没认出来')) return; try { await fn(); } catch (error) { report.failures = [...(report.failures || []), `${name}：${String(error.message).slice(0, 260)}`]; console.log('FAIL', name, String(error.message).slice(0, 260)); await shot('失败-' + name).catch(() => {}); } };
  const quickAndWait = async kind => {
    const before = await sessionCount(); await sleep(2100); // 快速启动 2 秒内的连按只算一次
    await ev(MENU_WATCH); await click(icon(kind));
    const busy = await ev(`document.querySelector(${JSON.stringify(icon(kind))}).classList.contains('is-loading')`);
    await until(`(async()=>(await require('electron').ipcRenderer.invoke('get-sessions')).length>${before})()`, kind + ' created', 90000);
    await until(`!window.SidebarQuickLaunch.busy()`, 'idle'); await sleep(1500);
    const flashed = await ev(`window.__stopWatch=true,window.__seenMenu`);
    return { before, after: await sessionCount(), busy, flashed };
  };
  try {
    await launch('quick-launch');
    await step('新用户三个图标', async () => {
      await until(`!!document.querySelector('#sidebar-quick-launch button')`, 'icons');
      check('新用户：默认 CodeAgent、DSH、Claude Code', JSON.stringify(await icons()) === JSON.stringify(['codeagent', 'deepseek', 'claude']), JSON.stringify(await icons()));
      check('图标看得见', !!(await seen(icon('claude'))));
      check('小箭头不再显示', !(await seen('#btn-new-more')));
      await openCenter(); check('启动窗口里没有快速条', !(await ev(`!!document.getElementById('lc-f1-quick')`))); await ev('window.LaunchCenter.close();1');
      await shot('01-新用户');
    });
    await step('没用过也能一点就开', async () => {
      const r = await quickAndWait('claude'); report.firstClick = r;
      check('点一下就开出一个会话', r.after === r.before + 1, JSON.stringify(r));
      check('点下立刻有反馈', r.busy);
      check('启动窗口全程没有露出来', r.flashed === 0, String(r.flashed));
      check('开好后停在会话里、能直接输入', !!(await seen('.floating-input-bar .floating-input-box')) || (await ev(`${activeBar}.length`)) > 0);
      report.longPath = await title(); check('路径特别长：先省路径，标题完整', report.longPath.cut === false && report.longPath.over < 2, JSON.stringify(report.longPath));
      await shot('02-点一下开好');
    });
    await step('各用各的上次配置', async () => {
      await openCenter(); await click('.new-session-option[data-kind="claude"]');
      await click('.lcc-seg[data-for="new-session-permission"] [data-lcc-value="acceptEdits"]'); await sleep(500);
      let n = await ev('window.LaunchF1.state().createdCount'); await click('#new-session-submit'); await until(`window.LaunchF1.state().createdCount===${n + 1}`, 'claude via center', 90000); await sleep(2500);
      await openCenter(); await click('.new-session-option[data-kind="codex"]'); await sleep(1200);
      n = await ev('window.LaunchF1.state().createdCount'); await click('#new-session-submit'); await until(`window.LaunchF1.state().createdCount===${n + 1}`, 'codex via center', 90000); await sleep(2500);
      check('最近一次是 Codex', (await ev('window.LaunchF1.state().last.kind')) === 'codex');
      const r = await quickAndWait('claude'); const last = await ev('window.LaunchF1.state().last');
      check('点 Claude 图标用的是 Claude 自己的上次配置', last.kind === 'claude' && last.permission === 'acceptEdits', JSON.stringify(last)); report.second = r;
    });
    await step('连点只建一个', async () => {
      const before = await sessionCount(); await sleep(2100);
      for (let i = 0; i < 4; i += 1) await click(icon('claude'));
      await until(`(async()=>(await require('electron').ipcRenderer.invoke('get-sessions')).length>${before})()`, 'created', 90000); await sleep(5000);
      check('连点四下只多一个会话', (await sessionCount()) === before + 1, `${before} -> ${await sessionCount()}`);
    });
    // 用户常常先停在一个图标上看提示，再挪到旁边那个去点：提示框不能盖住旁边的图标（12-23 真机：点击落在提示框上，像没反应）。
    await step('提示框不挡旁边的图标', async () => {
      const kinds = await icons(); report.tipCover = [];
      for (const kind of kinds) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 500 }); await sleep(400);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point(icon(kind))) }); await until(`(()=>{const c=document.getElementById('hub-tip');return !!c&&!c.hidden})()`, '提示框出现 ' + kind, 5000).catch(() => {}); await sleep(300);
        report.tipCover.push(await ev(`(()=>{const c=document.getElementById('hub-tip');return {on:${JSON.stringify(kind)},shown:!!c&&!c.hidden,side:c?.dataset.side,blocked:[...document.querySelectorAll('#sidebar-quick-launch button:not([hidden]),#btn-new')].filter(b=>{const r=b.getBoundingClientRect(),h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !b.contains(h)}).map(b=>b.dataset.quickKind||b.id)}})()`));
        if (kind === kinds[1]) await shot('02b-悬停提示');
      }
      console.log('TIP_COVER', JSON.stringify(report.tipCover));
      // 真实鼠标：停在一个图标上等提示出来，分几步移到旁边那个，按下松开；看点击落在谁身上。点击在最外层截住，不真开会话。
      await ev(`window.__hop=[];window.__hopStop=e=>{e.preventDefault();e.stopImmediatePropagation();const b=e.target.closest('button');window.__hop.push(b?(b.dataset.quickKind||b.id):(e.target.id||e.target.className||e.target.tagName))};window.addEventListener('click',window.__hopStop,true);1`);
      const stops = [['btn-new', '#btn-new'], ...kinds.map(k => [k, icon(k)])], hops = report.hops = [];
      for (let i = 0; i + 1 < stops.length; i += 1) for (const [from, to] of [[stops[i], stops[i + 1]], [stops[i + 1], stops[i]]]) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 500 }); await sleep(400);
        const p = await point(from[1]), q = await point(to[1]); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p }); await until(`(()=>{const c=document.getElementById('hub-tip');return !!c&&!c.hidden})()`, '提示框出现 ' + from[0], 5000).catch(() => {}); await sleep(300);
        const tip = await ev(`(()=>{const c=document.getElementById('hub-tip');return !!c&&!c.hidden})()`);
        for (let k = 1; k <= 5; k += 1) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + (q.x - p.x) * k / 5, y: p.y + (q.y - p.y) * k / 5 }); await sleep(20); }
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...q }); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...q }); await sleep(100);
        hops.push({ from: from[0], to: to[0], tip, hit: await ev('window.__hop.splice(0)') });
      }
      await ev(`window.removeEventListener('click',window.__hopStop,true);1`); console.log('HOPS', JSON.stringify(hops));
      check('从一个图标移到旁边再点，点击都落在要点的那个上', hops.length === kinds.length * 2 && hops.every(h => h.hit.length === 1 && h.hit[0] === h.to) && hops.filter(h => h.from !== 'btn-new').every(h => h.tip), JSON.stringify(hops));
      check('停在每个图标上都有提示，旁边的都点得到', report.tipCover.every(x => x.shown && !x.blocked.length), JSON.stringify(report.tipCover));
    });
    await step('没装的走安装', async () => {
      const before = await sessionCount(); report.dsh = await ev(`window.LaunchF1.kindState('deepseek')`);
      await click(icon('deepseek')); await sleep(2500);
      const shown = await ev(`(()=>{const m=document.getElementById('new-session-menu');return {menu:m.style.display!=='none'&&Number(getComputedStyle(m).opacity)>0,dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>d.textContent.trim().slice(0,60))}})()`);
      report.install = shown; check('点没装的 DSH：看得到安装入口', shown.menu || shown.dialogs.length > 0, JSON.stringify(shown)); check('没有悄悄建会话', (await sessionCount()) === before);
      await shot('03-没装DSH'); await ev(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());window.LaunchCenter.close();1`); await sleep(500);
    });
    // 装的过程用标记代替（不真下载）：先标成没装，走安装入口；关掉安装窗、留着启动中心，再标成装好。
    await step('装好后自动开会话', async () => {
      const mark = v => ev(`document.querySelector('#new-session-menu .new-session-option[data-kind="claude"]').dataset.installed='${v}';1`), before = await sessionCount(); await sleep(2100);
      await mark(0); await sleep(300); check('标成没装后图标变灰', await ev(`document.querySelector(${JSON.stringify(icon('claude'))}).classList.contains('is-missing')`));
      // 现场记录：点击落在谁身上、启动窗口和安装窗是谁打开又是谁关掉的、有没有没接住的错误（12-22 真机这一步没弹安装窗，读代码定不了因）。
      await ev(`(()=>{const t0=performance.now(),L=window.__inst=[],who=()=>(new Error().stack||'').split('\\n').slice(3,8).map(x=>x.trim().replace(/^at /,'').replace(/\\(?.*[\\\\/](?=[^\\\\/]+:\\d+:\\d+)/,' @')).join(' < ').slice(0,420),log=(...a)=>{if(L.length<80)L.push([Math.round(performance.now()-t0),...a])};
        for(const n of ['mousedown','click'])window.addEventListener(n,e=>log(n,(e.target.closest?.('button')||e.target).outerHTML.slice(0,90),e.isTrusted),true);
        const m=document.getElementById('new-session-menu'),d=Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype,'display');
        Object.defineProperty(m.style,'display',{configurable:true,get(){return d?d.get.call(this):this.getPropertyValue('display')},set(v){log('启动窗口='+v,who());d?d.set.call(this,v):this.setProperty('display',v)}});
        for(const n of ['showModal','show','close']){const f=HTMLDialogElement.prototype[n];HTMLDialogElement.prototype[n]=function(...a){log('dialog.'+n,this.id||this.className,who());return f.apply(this,a)}}
        window.addEventListener('unhandledrejection',e=>log('未接住',String(e.reason?.stack||e.reason).slice(0,300)));window.addEventListener('error',e=>log('报错',String(e.error?.stack||e.message).slice(0,300)));
        new MutationObserver(ms=>ms.forEach(x=>log('installed',x.oldValue+'→'+x.target.dataset.installed))).observe(m.querySelector('.new-session-option[data-kind="claude"]'),{attributes:true,attributeFilter:['data-installed'],attributeOldValue:true});return 1})()`);
      await click(icon('claude')); await sleep(1500); report.installWait = await ev(`({busy:window.SidebarQuickLaunch.busy(),menu:document.getElementById('new-session-menu').style.display,dialogs:document.querySelectorAll('dialog[open]').length,state:window.LaunchF1.kindState('claude')})`); await shot('03b-等安装');
      await ev(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`); await mark(1);
      try { await until(`(async()=>(await require('electron').ipcRenderer.invoke('get-sessions')).length>${before})()`, '装好后自动开', 60000); }
      finally { report.installLog = await ev('window.__inst').catch(() => null); for (const row of report.installLog || []) console.log('INSTALL', JSON.stringify(row)); }
      await sleep(1500);
      check('装好后自动开出一个会话', (await sessionCount()) === before + 1, JSON.stringify(report.installWait));
    });
    await step('右键固定与更换', async () => {
      const p = await point(icon('codeagent')); await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'right', clickCount: 1, ...p }); await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'right', clickCount: 1, ...p });
      await until(`!!document.querySelector('.quick-launch-menu')`, 'menu', 5000); await shot('04-右键菜单');
      await ev(`[...document.querySelectorAll('.quick-launch-menu button')].find(b=>/Codex/.test(b.textContent)).click();1`); await sleep(300);
      check('换成 Codex', (await icons())[0] === 'codex', JSON.stringify(await icons())); check('菜单收起', !(await seen('.quick-launch-menu')));
      await quit(); await launch('quick-launch-restart'); await until(`!!document.querySelector('#sidebar-quick-launch button')`, 'icons again');
      check('重启后还在', (await icons())[0] === 'codex', JSON.stringify(await icons()));
    });
    await step('开好一个马上点另一个', async () => {
      const before = await sessionCount(), count = `(async()=>(await require('electron').ipcRenderer.invoke('get-sessions')).length)()`; await sleep(2100);
      await click(icon('claude')); await click(icon('codex')); await sleep(300); check('正在开时点另一个：有提示', await ev(`/上一个会话还在创建/.test(document.body.innerText)`)); await until(`(async()=>await ${count}>${before})()`, 'first', 90000); await until(`!window.SidebarQuickLaunch.busy()`, 'idle');
      await click(icon('codex')); // 不等 2 秒
      await until(`(async()=>await ${count}>${before + 1})()`, 'second', 90000); await until(`!window.SidebarQuickLaunch.busy()`, 'idle again');
      check('两个都开出来，后一个是 Codex', (await sessionCount()) === before + 2 && (await ev('window.LaunchF1.state().last.kind')) === 'codex');
    });
    await step('后台启动时按 Ctrl+N', async () => {
      await sleep(2100); const n = await sessionCount(); await click(icon('claude')); await key('n', 'KeyN', 78, 2); await sleep(300);
      check('启动窗口立刻看得见、点得动', await ev(`(()=>{const m=document.getElementById('new-session-menu'),s=getComputedStyle(m);return m.style.display==='flex'&&s.opacity==='1'&&s.pointerEvents!=='none'})()`)); await shot('04b-后台启动时按CtrlN');
      await until(`!window.SidebarQuickLaunch.busy()`, 'idle', 90000); await ev('window.LaunchCenter.close();1'); report.ctrlN = { before: n, after: await sessionCount() };
    });
    // 逐种会话核对：真会话（替身 CLI）+ 只在界面层的示例会话（不连模型）
    await step('逐种会话核对', async () => {
      const now = Date.now(), long = 'D:\\work\\radio-l2\\2026Q4\\mimo-scheduler-eval\\sim-results\\pairing-v3';
      const rows = [['q-ca', 'codeagent', 'CodeAgent 会话', { currentModel: { id: 'GLM-5.2-WX' } }], ['q-cl', 'claude', '多用户配对调度的频谱效率对比（第三轮复核）', { currentModel: { id: 'GLM-5.2-WX' }, companyRoute: 'proxy', companyProxyAccount: 'personal', companyProxyLabel: '个人' }],
        ['q-ds', 'deepseek-acp', 'DSH 会话', { currentModel: { id: 'deepseek-v4.1-flash' }, companyRoute: 'proxy', companyUpstream: 'gateway' }], ['q-cx', 'codex', 'Codex 会话', { currentModel: { id: 'deepseek-v4.1-flash' }, companyRoute: 'local' }], ['q-ps', 'powershell', '终端', {}]]
        .map(([id, kind, t, x], i) => ({ id, kind, title: t, cwd: i === 1 ? 'D:\\work\\mimo-scheduler-eval' : long, status: 'idle', createdAt: now - 9e5, lastMessageTime: now - i * 6e4, ...x }));
      await ev(`window.__hubE2E.addFakeSessions(${JSON.stringify(rows)});1`); await sleep(1200); report.kinds = {};
      for (const style of ['classic', 'clean']) {
        await ev(`document.querySelector('#cp-view-toggle [data-card-style-pick="${style}"]').click();1`); await sleep(900);
        for (const r of rows) { await ev(`window.__hubE2E.selectSession('${r.id}');1`); await sleep(1300); report.kinds[style + '/' + r.kind] = (await labels()).slice(-1)[0] || null; await shot(`05-${style}-${r.kind}`); }
      }
      await ev(`document.querySelector('#cp-view-toggle [data-card-style-pick="classic"]').click();1`); await sleep(700); console.log('KINDS', JSON.stringify(report.kinds));
      for (const style of ['classic', 'clean']) for (const [k, who] of [['codeagent', ''], ['claude', '个人号'], ['deepseek-acp', 'API 网关'], ['codex', 'CLI 默认']]) {
        const v = report.kinds[style + '/' + k]; check(`${style} ${k}：输入框旁看得到 Agent、模型${who ? '和 ' + who : ''}`, !!v && !!v.agent && !!v.model && (!who || v.who === who), JSON.stringify(v));
      }
      // 同步查看的会话没有输入栏：Agent、模型在标题后面看得到
      await ev(`window.__hubE2E.addFakeSessions(${JSON.stringify([{ ...rows[1], id: 'q-ro', title: '同步查看', readOnly: true }])});window.__hubE2E.selectSession('q-ro');1`); await sleep(1300);
      report.readOnly = await seen('#toolbar-crumb .crumb-session-info'); await shot('05-只读'); check('没有输入栏的会话：标题后面看得到 Agent 和模型', /Claude/.test(report.readOnly) && /GLM-5\.2-WX/.test(report.readOnly), report.readOnly);
      check('顶栏不再有两个标签', !(await ev(`!!document.querySelector('#toolbar-crumb :is(.crumb-agent,#toolbar-model-route)')`)));
    });
    // 终端视图：输入栏还在，但可能收成窄条；记下平时和鼠标移上去后各看得到什么，再对照侧栏那一行。
    await step('终端视图核对', async () => {
      report.terminal = {};
      for (const id of ['q-ca', 'q-cl', 'q-ds', 'q-cx']) {
        await ev(`window.__hubE2E.selectSession('${id}');1`); await sleep(900); await ev(`applyViewMode('pty',{remember:false});1`); await sleep(1500);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 300 }); await sleep(600);
        const view = await ev(`currentView`), rest = (await labels()).slice(-1)[0] || null, collapsed = await ev(`${activeBar}.some(b=>b.classList.contains('composer-is-collapsed'))`);
        const row = await ev(`(()=>{const r=document.querySelector('[data-session-id="${id}"]');return r?{text:r.innerText.replace(/\\s+/g,' ').trim().slice(0,80),icon:!!r.querySelector('svg,img'),tip:(r.title||'').slice(0,120)}:null})()`);
        report.terminal[id] = { view, collapsed, rest, row }; await shot('05b-终端-' + id); await ev(`applyViewMode('card',{remember:false});1`); await sleep(400);
      }
      console.log('TERMINAL', JSON.stringify(report.terminal));
      for (const [id, v] of Object.entries(report.terminal)) check(`终端视图 ${id}：看得到 Agent 和模型`, v.view === 'pty' && !!v.rest?.agent && !!v.rest?.model, JSON.stringify(v));
    });
    await step('路径和标题让位', async () => {
      await ev(`window.__hubE2E.selectSession('q-cl');1`); await sleep(1200); report.title = {};
      for (const w of [1440, 1280, 1100, 1000]) { await size(w); report.title[w] = await title(); await shot('06-顶栏-' + w); }
      await size(1440); console.log('TITLE', JSON.stringify(report.title));
      // 路径多长开始省：标题不动（21 个字），路径一级一级加长，直到显示的不是全路径。只记数，不改真实工作目录。
      report.pathLimit = {};
      for (const w of [1440, 1920]) {
        await size(w); report.pathLimit[w] = await ev(`(async()=>{const p=document.querySelector('#toolbar-crumb .crumb-workspace'),old=p.dataset.fullPath||p.textContent,wait=()=>new Promise(r=>setTimeout(r,160));let full='D:\\\\work',last=0,first=0,seen='';for(let i=0;i<30;i++){full+=i%3?'\\\\data':'\\\\reports';p.dataset.fullPath=full;await wait();if(p.textContent!==full){first=full.length;seen=p.textContent;break}last=full.length}const t=document.querySelector('#toolbar-crumb .terminal-title');const r={title:t.textContent.length,fullUpTo:last,shortFrom:first,seen,titleCut:t.scrollWidth>t.clientWidth};p.dataset.fullPath=old;await wait();return r})()`);
      }
      await size(1440); console.log('PATH_LIMIT', JSON.stringify(report.pathLimit));
      for (const w of [1440, 1280, 1100]) { const t = report.title[w]; check(`${w} 宽：标题完整、不压右边`, t.cut === false && t.over <= 1 && t.right >= 0, JSON.stringify(t)); }
      check('1440 宽：路径完整', report.title[1440].path === report.title[1440].full, JSON.stringify(report.title[1440]));
      await ev(`document.querySelector('#cp-view-toggle [data-card-style-pick="clean"]').click();1`); await sleep(900); report.titleClean = {};
      check('清爽：「新建会话」四个字完整', await ev(`(()=>{const e=document.querySelector('#btn-new .btn-label'),g=document.createRange();g.selectNodeContents(e);return e.textContent.trim()==='新建会话'&&g.getBoundingClientRect().width<=e.getBoundingClientRect().width+.02})()`));
      for (const w of [1440, 1280, 1100]) { await size(w); const t = report.titleClean[w] = await title(); await shot('06-清爽顶栏-' + w); check(`清爽 ${w} 宽：路径看得见、标题完整、不压右边`, !!(await seen('#toolbar-crumb .crumb-workspace')) && t.cut === false && t.over <= 1 && t.right >= 0, JSON.stringify(t)); }
      await size(1440); await ev(`document.querySelector('#cp-view-toggle [data-card-style-pick="classic"]').click();1`); await sleep(700);
    });
    await step('整页盖住会话、收起输入框', async () => {
      await ev(`document.body.classList.add('company-ppt-page-open');1`); await sleep(200); check('整页打开时没有「样式」', !(await seen('#btn-toolbar-style'))); await ev(`document.body.classList.remove('company-ppt-page-open');1`);
      await click('.floating-input-bar[data-session-id="q-cl"] .composer-collapse'); await sleep(600); report.collapsed = await seen('.floating-input-bar[data-session-id="q-cl"] .composer-collapsed-info'); await shot('06b-收起输入框');
      await click('.floating-input-bar[data-session-id="q-cl"] .composer-expand'); await sleep(400); check('收起后仍看得到 Agent、模型、号', /Claude/.test(report.collapsed) && /GLM-5\.2-WX/.test(report.collapsed) && /个人号/.test(report.collapsed), report.collapsed);
      await ev(`window.__rail=document.documentElement.dataset.hwRail||'';document.documentElement.dataset.hwRail='wide';1`); await size(1360); report.wideRail = await title(); await shot('06c-左栏带文字-1360');
      await ev(`if(window.__rail)document.documentElement.dataset.hwRail=window.__rail;else delete document.documentElement.dataset.hwRail;1`); await size(1440); check('左栏带文字、1360 宽：短路径不被截', report.wideRail.path === report.wideRail.full && report.wideRail.cut === false, JSON.stringify(report.wideRail));
    });
    await step('样式面板', async () => {
      check('四组旧按钮不再占顶栏', !(await seen('#cp-view-toggle')) && !(await seen('#session-layout-buttons')) && !(await seen('#btn-session-immersive')) && !(await seen('#btn-card-width')));
      await click('#btn-toolbar-style'); await until(`!!document.getElementById('toolbar-style-panel')`, 'panel', 5000); await shot('07-样式面板');
      const pick = t => ev(`[...document.querySelectorAll('#toolbar-style-panel button')].find(b=>b.textContent.trim()===${JSON.stringify(t)}).click();1`);
      const on = t => ev(`[...document.querySelectorAll('#toolbar-style-panel [role=radio]')].find(b=>b.textContent.trim()===${JSON.stringify(t)})?.getAttribute('aria-checked')==='true'`);
      await pick('清爽'); await sleep(700); check('切到清爽', await ev(`document.documentElement.dataset.cardStyle==='clean'`) && await on('清爽')); await pick('经典'); await sleep(700); check('切回经典', await on('经典'));
      await pick('铺满'); await sleep(400); check('宽度铺满', await ev(`document.documentElement.dataset.cardWidth==='fill'`) && await on('铺满')); await pick('标准'); await sleep(300);
      await pick('双屏'); await sleep(1500); check('双屏打开，顶栏直接有「退出双屏」', await on('双屏') && !!(await seen('#btn-exit-split'))); await key('Escape', 'Escape', 27); check('Esc 收起面板', !(await seen('#toolbar-style-panel')));
      report.splitLabels = await labels(); await shot('08-双屏'); await click('#btn-exit-split'); await sleep(1200); check('一点就回单屏', !(await seen('#btn-exit-split')));
      await key('L', 'KeyL', 76, 10); await sleep(700); check('Ctrl+Shift+L 照旧', await ev(`document.documentElement.dataset.cardStyle==='clean'`)); await key('L', 'KeyL', 76, 10); await sleep(500);
      await click('#btn-toolbar-style'); await sleep(300); await pick('全屏Esc 退出'); await sleep(900); report.fullscreen = await ev(`document.getElementById('btn-session-immersive').getAttribute('aria-pressed')`); check('全屏打开', report.fullscreen === 'true'); await key('Escape', 'Escape', 27); await sleep(700); check('Esc 退出全屏', (await ev(`document.getElementById('btn-session-immersive').getAttribute('aria-pressed')`)) === 'false');
    });
    await step('装完没认出来', async () => {
      await until(`!!document.querySelector('#sidebar-quick-launch button')`, 'icons'); await sleep(2500);
      const r = report.undetected = { before: await sessionCount() }, go = 'dialog[open] [data-cli-tool="dsh"] [data-cli-action="install"]', again = 'dialog[open] footer [data-api-action="refresh"]';
      const look = () => ev(`(()=>{const d=document.querySelector('dialog[open]'),b=d?.querySelector('footer [data-api-action="refresh"]');return {text:d?.querySelector('.company-api-message')?.textContent||'',button:b?b.textContent:'',width:b?b.getBoundingClientRect().width:0,disabled:!!b?.disabled}})()`);
      await click(icon('deepseek')); await until(`!!document.querySelector(${JSON.stringify(go)})`, '一键安装按钮', 20000); await click(go);
      await until(`!!document.querySelector(${JSON.stringify(again)})`, '重新检测按钮', 480000); r.first = await look(); await shot('21-没认出来');
      await click(again); await sleep(100); r.busy = await look(); await until(`document.querySelector(${JSON.stringify(again)})?.disabled===false`, '检测结束', 70000); r.done = await look(); r.after = await sessionCount();
      await click('dialog[open] .company-api-close'); await sleep(500); check('窗口关掉了', !(await ev(`!!document.querySelector('dialog[open]')`)));
      // 装了但跑不起来：再点图标打开的是组件中心里 DSH 那一项（写明原因、能一键补齐），不是安装窗。
      await ev('window.LaunchCenter.close();1'); await sleep(400); await click(icon('deepseek'));
      const card = `(()=>{const d=[...document.querySelectorAll('dialog[open],[role=dialog]')].find(x=>x.checkVisibility()&&/组件中心/.test(x.innerText));return d?d.innerText.replace(/\\s+/g,' '):''})()`;
      await until(`/DSH.{0,60}跑不起来/.test(${card})&&/一键补齐/.test(${card})`, '组件中心里 DSH 的说明', 20000); r.reopened = ((await ev(card)).match(/DSH（.{0,160}/) || [''])[0]; await shot('22-再打开');
      console.log('UNDETECTED', JSON.stringify(r));
      check('没认出来：有按钮、写明缺 Node', r.first.width > 0 && /Node/.test(r.first.text), JSON.stringify(r.first)); check('关窗再点图标：写明缺 Node、给得出一键补齐', /没找到 Node/.test(r.reopened), JSON.stringify(r.reopened));
      check('点下有反馈、结束后能再点', r.busy.disabled && r.done.button === '重新检测' && !r.done.disabled && r.after === r.before, JSON.stringify(r));
    });
    // 真实安装：点没装的 DSH 图标 → 安装窗点「一键安装」→ 从公司内源下载、装进本次测试目录 → 点「完成」→ 自动开会话（没有账号，不发消息、不连模型）。
    await step('真实安装 DSH', async () => {
      const r = report.realInstall = {}; await sleep(2100); r.before = await sessionCount(); r.state = await ev(`window.LaunchF1.kindState('deepseek')`);
      check('开始前 DSH 没装', r.state === 'missing', r.state);
      await click(icon('deepseek')); const go = 'dialog[open] [data-cli-tool="dsh"] [data-cli-action="install"]';
      await until(`!!document.querySelector(${JSON.stringify(go)})`, '一键安装按钮', 20000); await shot('11-真实安装-开始');
      const t0 = Date.now(); await click(go);
      // 装到一半关掉窗口，再从启动窗口点 DSH 打开：最后仍要显示装好、自动开会话。
      await sleep(3000); await click('dialog[open] .company-api-close'); await sleep(600); r.closed = !(await ev(`!!document.querySelector('dialog[open]')`));
      await click('.new-session-option[data-kind="deepseek"]'); await until(`!!document.querySelector('dialog[open] [data-cli-install]')`, '再打开安装窗', 10000);
      r.reopened = await ev(`document.querySelector('dialog[open] [data-cli-phase]')?.dataset.cliPhase||''`); check('装到一半关窗再开：还在装', r.closed && r.reopened !== 'done' && r.reopened !== 'idle', JSON.stringify(r));
      const text = () => ev(`document.querySelector('dialog[open]')?.innerText.replace(/\\s+/g,' ').slice(0,500)`);
      try { await until(`!!document.querySelector('dialog[open] [data-api-action="finish"]')||!!document.querySelector('dialog[open] [data-cli-phase="error"]')||/但 ?Hub ?还没检测到|但还不能用/.test(document.querySelector('dialog[open] .company-api-message')?.textContent||'')`, '安装结束', 480000); }
      finally { r.seconds = Math.round((Date.now() - t0) / 1000); r.dialog = await text(); await shot('12-真实安装-结束'); console.log('REAL_INSTALL', JSON.stringify(r)); }
      check('真的装好了', await ev(`!!document.querySelector('dialog[open] [data-api-action="finish"]')`), r.dialog);
      await click('dialog[open] [data-api-action="finish"]');
      for (const end = Date.now() + 60000; Date.now() < end;) { r.after = await sessionCount(); if (r.after > r.before) break; await sleep(500); }
      await sleep(1500); r.last = await ev('window.LaunchF1.state().last?.kind'); r.center = await ev(`(()=>{const m=document.getElementById('new-session-menu');return m.style.display==='none'?'':(document.getElementById('lc-f1-status')?.innerText||'').slice(0,200)})()`);
      await shot('13-真实安装-之后'); console.log('REAL_INSTALL 之后', JSON.stringify(r)); check('装好后自动开出 DSH 会话', r.after === r.before + 1, JSON.stringify(r));
    });
  } catch (error) { report.failures = [...(report.failures || []), 'fatal：' + error.message]; await shot('失败-fatal').catch(() => {}); }
  finally {
    await quit().catch(error => { report.quitError = error.message; });
    report.welinkCopies = leftWelink(root); console.log('WELINK_COPIES', root, JSON.stringify(report.welinkCopies)); if (report.welinkCopies.length) report.failures = [...(report.failures || []), '测试目录里有 WeLink 登录文件'];
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
    console.log(JSON.stringify({ passed: !(report.failures || []).length, checks: report.checks.filter(c => c.ok).length, failed: report.checks.filter(c => !c.ok), failures: report.failures || [], kinds: report.kinds, terminal: report.terminal, title: report.title, titleClean: report.titleClean, readOnly: report.readOnly, splitLabels: report.splitLabels, firstClick: report.firstClick, install: report.install, installWait: report.installWait, ctrlN: report.ctrlN, collapsed: report.collapsed, wideRail: report.wideRail }));
    process.exitCode = (report.failures || []).length ? 1 : 0;
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
