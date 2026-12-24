'use strict';
// 内源 #3089 真界面：主页右上角登录面板里扫码成功、真实查询没过时分两种说；没查通的到点自动再查，不点任何按钮就变成已连接。
// welink-cli 是替身，家目录和数据目录都是临时空目录；不连公司网络、不登录、不调模型。
// 用法：node tests/e2e-20261224-welink-login-verify-cdp.js --out <截图目录>（约 2 分钟，其中 1 分钟在等自动再查）
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..'), sleep = ms => new Promise(r => setTimeout(r, ms));
const at = process.argv.indexOf('--out'), out = path.resolve(at > 0 ? process.argv[at + 1] : path.join(os.tmpdir(), 'welink-verify-' + Date.now()));
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wlverify-')), data = path.join(root, 'data'), home = path.join(root, 'home'), dir = path.join(root, 'cli');
  for (const d of [out, data, dir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const im = path.join(dir, 'im-mode'), log = path.join(dir, 'calls.log'), cli = path.join(dir, 'welink-cli.js');
  // 扫码 1.5 秒后成功、令牌一直有效；真实查询按 im-mode 回：sign 缺签名 / offline 断网 / ok
  fs.writeFileSync(cli, `const fs=require('fs'),a=process.argv.slice(2),m=fs.readFileSync(${JSON.stringify(im)},'utf8').trim();fs.appendFileSync(${JSON.stringify(log)},Date.now()+' '+a.slice(0,2).join(' ')+'\\n');
const die=s=>{process.stderr.write(s+'\\n');process.exitCode=1};
if(a[0]==='--version')console.log('1.0.20');else if(a[0]==='auth'&&a[1]==='login'){console.log('Obtaining QR code...\\nWaiting for scan... (elapsed 1 seconds)');setTimeout(()=>console.log('Scan successful\\nraw-last-line'),1500)}
else if(a[0]==='auth')console.log('UID: x00100001\\nUser Token: VALID (expires in 20h)');
else if(a[0]==='im'&&m==='sign')die('Error: Response missing required fields (sign/nonce/timestamp).');else if(a[0]==='im'&&m==='offline')die('HTTP request failed: Connection timeout');
else console.log(JSON.stringify({code:'0',conversation_info:[],chatInfo:[],data:[],mails:[]}))`);
  const mode = m => fs.writeFileSync(im, m); mode('sign');
  let hub, c, bad = 0; const check = (name, ok, detail = '') => { if (!ok) bad += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' ｜ ' + JSON.stringify(detail).slice(0, 400)}`); };
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'background', label: 'welink-verify',
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_W3_URL: 'http://127.0.0.1:9/', AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_WELINK_CLI: cli, USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
        CODEAGENT3_CONFIG_DIR: '', AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' } });
    c = await connectFirstPage(hub); await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(250); } return false; };
    const shot = async n => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261224-welink-verify-${n}.png`), Buffer.from(r.data, 'base64')); };
    const text = () => c.eval(`document.querySelector('.w3-wl-box')?.innerText||''`), stage = s => `document.querySelector('.w3-wl-box')?.dataset.wlStage===${JSON.stringify(s)}`;
    const status = () => c.eval(`require('electron').ipcRenderer.invoke('company-assistant:status',{}).then(d=>({state:d.auth?.state,blocked:!!d.auth?.queryBlocked,flow:d.loginFlow?.state,err:d.loginFlow?.error}))`);
    // 刷新要先等后台那一轮收尾、再取一轮，请求又隔 3 秒，接口约 33 秒才返回（397 同样）：不干等它，边等失效标记边量界面响应。
    let slowest = 0; const ping = async () => { const s = Date.now(); await c.eval('1', { timeoutMs: 5000 }); slowest = Math.max(slowest, Date.now() - s); };
    const lose = async () => { mode('sign'); await c.eval(`(window.__loseDone=false,require('electron').ipcRenderer.invoke('company-assistant:refresh',{}).catch(()=>0).then(()=>{window.__loseDone=true}),1)`);
      for (const end = Date.now() + 90000; Date.now() < end; await sleep(250)) { await ping(); if (await c.eval('window.__loseDone')) { if ((await status()).blocked) return true; await c.eval(`(window.__loseDone=false,require('electron').ipcRenderer.invoke('company-assistant:refresh',{}).catch(()=>0).then(()=>{window.__loseDone=true}),1)`); } }
      return false; };
    const scan = () => c.eval(`(window.__w3LoginPill.openWelinkLogin({restart:true}),1)`), logins = () => fs.readFileSync(log, 'utf8').split('\n').filter(l => l.endsWith('auth login')).length;
    await wait(`!!window.__w3LoginPill?.openWelinkLogin&&document.readyState==='complete'`, 60000);
    check('前提：先前已标「登录失效」', await lose(), await status());

    mode('offline'); await scan();
    check('扫码成功但断网：面板写「已扫码，暂时没核对上」', await wait(stage('verifying'), 40000) && /已扫码，暂时没核对上/.test(await text()), await text());
    check('写明几点自动再查、最多几次；不说失败、不贴命令原文', /自动再查（第 1 次，最多 3 次）/.test(await text()) && !/没成功|raw-last-line|Connection/.test(await text()));
    check('没查通时不显示已连接', (await status()).state !== 'online', await status()); await shot('01-verifying');
    const n = logins(); mode('ok');
    check('网络恢复后不点任何按钮，约 1 分钟自动变成已连接', await wait(stage('ok'), 90000) && (await status()).state === 'online', [await text(), await status()]);
    check('期间没有重新起登录命令', logins() === n); await shot('02-connected');

    check('再次标「登录失效」', await lose(), await status()); await scan();
    check('扫码成功但缺签名：说明原因和下一步', await wait(stage('failed'), 40000) && /没拿到登录签名/.test(await text()) && /另一台电脑/.test(await text()), await text());
    check('不贴命令原文', !/raw-last-line|sign\/nonce|没查到已登录/.test(await text())); await shot('03-sign');
    check('刷新取数期间界面一直能响应（单次不超过 1 秒）', slowest < 1000, { 最慢毫秒: slowest });
  } catch (e) { bad += 1; console.log('FAIL 用例中断 ' + (e.stack || e) + (e.logTail ? '\n' + e.logTail : '')); }
  finally {
    try { await c?.close?.(); } catch { /* 已关 */ }
    if (bad && hub) try { console.log('主进程日志末尾：\n' + hub.log().filter(l => /welink|company-assistant|error|exit/i.test(l)).slice(-25).join('\n').slice(-3000)); } catch (e) { console.log('读不到主进程日志 ' + e.message); }
    if (hub) await gracefulQuit(hub).catch(e => console.log('收尾', e.message));
    const creds = fs.readdirSync(root, { recursive: true }).filter(p => /\.welink-cli[\\/]credentials\.json$/.test(String(p)));
    console.log('WeLink 登录副本 ' + creds.length + ' 份'); if (creds.length) bad += 1;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    console.log(JSON.stringify({ ok: !bad })); process.exitCode = bad ? 1 : 0;
  }
})();
