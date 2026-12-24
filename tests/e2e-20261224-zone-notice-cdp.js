'use strict';
// #4781：没识别出区域时，装完自动打开 / 点快捷图标 / 点「创建」三条路都要在启动窗口看得见原因和「去选所在区域」，等 10 秒还在；点按钮直接停在区域下拉框，选好后不再报缺区域。创建失败时状态行不写「可用」。
// 不装 DSH、不联网领 key：隔离目录，卡片标成已装，领取拦掉。用法：node tests/e2e-20261224-zone-notice-cdp.js [--out 目录]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher'), { connectFirstPage } = require('./helpers/cdp-client'), { startFakeAscend } = require('./helpers/fake-ascend-gateway');
const out = path.resolve(process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'artifacts/zone-notice'), sleep = ms => new Promise(r => setTimeout(r, ms)), J = JSON.stringify; fs.mkdirSync(out, { recursive: true });
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const ICON = '#sidebar-quick-launch button[data-quick-kind="deepseek"]', OPT = '#new-session-menu .new-session-option[data-kind="deepseek"]';
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-zone-')), home = path.join(root, 'home'), data = path.join(root, 'data'), bin = path.join(home, 'bin'), sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pk = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  for (const d of [data, bin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  let hub, c, bad = 0; const gw = await startFakeAscend(), ev = x => c.eval(x), say = (ok, n, d) => { if (!ok) bad += 1; console.log((ok ? 'PASS ' : 'FAIL ') + n + ' ' + J(d ?? null).slice(0, 700)); };
  const shot = async n => fs.writeFileSync(path.join(out, n + '.jpg'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 })).data, 'base64'));
  const until = async (x, ms = 20000) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(150)) { const v = await ev(x).catch(() => 0); if (v) return v; } return null; };
  const click = async s => { const p = await ev(`(()=>{const e=document.querySelector(${J(s)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`); if (!p) return false; for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) }); return true; };
  const look = () => ev(`(()=>{const seen=e=>{if(!e)return false;const r=e.getBoundingClientRect();if(!r.width||r.top<0||r.top>innerHeight)return false;const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!h&&(e===h||e.contains(h))},t=e=>e?e.innerText.replace(/\\s+/g,' ').trim():'',s=document.querySelector('#lc-f1-status .lc-f1-status-text')||document.getElementById('lc-f1-status'),b=document.querySelector('[data-f1-act="zone"]'),e=document.getElementById('new-session-error');
    return {状态行:seen(s)?t(s).slice(0,200):'',按钮:seen(b),红字:e&&!e.hidden&&seen(e)?t(e).slice(0,200):'',模型:window.WorkspaceController.launchSnapshot().modelState}})()`);
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'zone', windowMode: 'background', extraEnv: { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'ws'),
      [pk]: [bin, sys].join(';'), AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/', AI_HUB_ONBOARDING: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '' } });
    c = await connectFirstPage(hub); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`!!window.LaunchF1&&!!window.WorkspaceController&&!!document.querySelector(${J(ICON)})`, 60000); await sleep(3000);
    await ev(`(()=>{const i=require('electron').ipcRenderer,v=i.invoke.bind(i);i.invoke=(ch,...r)=>/^api-gateway:(claim-free|login-and-claim)$|^w3-login:(login|manual)$/.test(ch)?Promise.resolve({ok:false,code:'needs_login',error:'测试里不领 key'}):v(ch,...r);return 1})()`);
    // 本机没装 DSH：后台每次重查都会把卡片写回「没装」。装 = 1 时一直按已装显示，装 = 0 时放回真实的「没装」。
    await ev(`(()=>{const b=document.querySelector(${J(OPT)}),fix=()=>{if(window.__inst!=='1')return;if(b.dataset.installed!=='1')b.dataset.installed='1';b.querySelectorAll('.company-cli-status').forEach(x=>{if(!x.hidden)x.hidden=true})};window.__fix=fix;new MutationObserver(fix).observe(b,{attributes:true,childList:true,subtree:true,characterData:true});return 1})()`);
    const forge = () => ev(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());window.__inst='1';window.__fix();1`), close = async () => { await ev('window.LaunchCenter.close();1'); await sleep(2300); };
    // 先让反代得出「缺区域」（第一次点会去启动它）
    await close(); await forge(); await click(ICON); await until(`window.WorkspaceController.launchSnapshot().modelState==='needs'`, 40000); await sleep(800);
    for (const way of ['装完自动开', '点图标', '点创建']) {
      await close(); await forge();
      if (way === '装完自动开') {
        // 真的从「没装」点图标走安装那条路：等安装窗弹出来，再当作装好、关掉安装窗，后面由 Hub 自己接着开会话。
        await ev(`window.__inst='0';document.querySelector(${J(OPT)}).dataset.installed='0';1`); await click(ICON);
        const asked = await until(`document.querySelectorAll('dialog[open]').length`, 10000); await shot('安装窗'); say(!!asked, '装完自动开：没装时点图标弹出安装窗', asked); await forge(); await sleep(1500);
      } else if (way === '点图标') await click(ICON); else { await ev(`window.LaunchCenter.open('session');1`); await sleep(700); await forge(); await click(OPT); await sleep(1200); await click('#new-session-submit'); }
      await sleep(2500); const a = await look(); await shot(way + '-马上'); await sleep(8500); const b = await look(); await shot(way + '-11秒后');
      say(/区域/.test(a.状态行) && /自动重新连接/.test(a.状态行) && /部门 Key/.test(a.状态行) && a.按钮, way + '：看得见缺区域、下一步和「去选所在区域」', a); say(/区域/.test(b.状态行) && b.按钮, way + '：11 秒后还在', b);
    }
    await click('[data-f1-act="zone"]'); const on = await until(`(()=>{const s=document.querySelector('[data-proxy-zone-select]');if(!s)return 0;const r=s.getBoundingClientRect(),h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return h===s||s.contains(h)?{focus:document.activeElement===s,top:Math.round(r.top),值:[...s.options].map(o=>o.value).join()}:0})()`, 8000); await shot('区域设置'); say(!!on && on.focus, '点按钮直接停在区域下拉框', on);
    if (on) { await ev(`(()=>{const s=document.querySelector('[data-proxy-zone-select]');s.value='green';s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
      const code = await until(`require('electron').ipcRenderer.invoke('company-api:get').then(x=>x.proxy&&x.proxy.code!=='ZONE_UNKNOWN'&&x.proxy.chosenZone&&x.proxy.chosenZone.zone==='green'?{code:x.proxy.code||'',state:x.proxy.state}:0)`, 30000); say(!!code, '选好区域后不再报缺区域', code); await ev(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`); }
    // 有可用网关、DSH 其实没装：创建失败只留红字
    await ev(`require('electron').ipcRenderer.invoke('api-gateway:save',{baseURL:${J(gw.baseURL)},apiKey:${J(gw.key)},useFor:['claude','codex','deepseek-acp']}).then(()=>1)`); await sleep(1500); await close(); await ev(`window.LaunchCenter.open('session');1`); await sleep(700); await forge(); await click(OPT); await sleep(1500); await click('#new-session-submit'); await until(`!document.getElementById('new-session-error').hidden`, 15000); await sleep(600);
    const f = await look(); await shot('创建失败'); say(/没找到 DSH/.test(f.红字) || /安装 DSH/.test(f.红字), '创建失败：红字看得见', f); say(!/可用/.test(f.状态行), '创建失败时状态行不写「可用」', f.状态行);
  } catch (e) { say(false, '中断', String(e.stack || e).slice(0, 500)); try { await shot('中断'); } catch { /* 没连上 */ } }
  try { await c?.close?.(); } catch { /* 已断 */ } if (hub) await gracefulQuit(hub).catch(() => {}); await gw.close(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留着 */ }
  console.log(bad ? 'ALL FAIL ' + bad : 'ALL PASS'); process.exit(bad ? 1 : 0);
})();
