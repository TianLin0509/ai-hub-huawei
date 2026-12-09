'use strict';
// #668（v5.6.267）「WeLink 公共黑板 → 总览与自救 → 用手机 WeLink 扫一扫」一直显示「生成中…」的真实界面回归（2026-12-09）：
// 隔离 Hub（全新 data 目录、无头）+ welink-cli 替身（合成输出），真实鼠标点击：
//   1) 替身一个字都不输出：面板写「正在准备二维码 · 已等 N 秒」，60 秒后自动结束并给原因、重试和命令行兜底按钮；
//   2) 正常出码 → 扫码 → 登录成功，面板收起；
//   3) 「Failed to parse credentials JSON」：给「清除并重新扫码」。
// 不点「在命令行窗口里登录」（它会按本人点击开一个可见窗口；由单测覆盖）。不连公司网络、不调模型。
// 用法：node tests/e2e-20261209-welink-blackboard-login-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..'), OUT = path.resolve(process.argv[2] || 'artifacts/20261209-welink-blackboard-login');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbb-login-')), dataDir = path.join(root, 'data'), stdin = path.join(root, 'standin');
  for (const d of [path.join(dataDir, 'company-assistant'), stdin, OUT]) fs.mkdirSync(d, { recursive: true });
  const stateFile = path.join(stdin, 'state'), modeFile = path.join(stdin, 'welink-login-mode');
  fs.writeFileSync(stateFile, 'expired');
  const cli = path.join(stdin, 'welink-cli-standin.js');
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/welink-cli-standin.js'), cli);
  const size = 25, rows = Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => ((x * 7 + y * 13 + x * y) % 3 === 0 || (x < 7 && y < 7)) ? '1' : '0').join(''));
  fs.writeFileSync(path.join(stdin, 'welink-login-qr.json'), JSON.stringify({ size, rows, url: 'https://welink.standin.invalid/qrcode/login?uuid=standin-20261209' }));
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const result = { provenance: '真实隔离 Hub（无头）+ CDP 鼠标 + welink-cli 替身（合成输出）；非公司环境', checks: [], shots: [], notes: [], failures: [] };
  const check = (ok, msg) => { result.checks.push({ ok: !!ok, msg }); if (!ok) result.failures.push(msg); };
  let hub, c;
  const panel = () => c.eval(`(()=>{const e=document.querySelector('#welink-blackboard-page .wbb-login');return e?{stage:e.dataset.loginStage||'',text:e.innerText}:null})()`);
  const wait = async (expr, label, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(250); } throw new Error('timeout: ' + label + ' | ' + JSON.stringify(await panel()) + ' | page: ' + String(await c.eval(`document.getElementById('welink-blackboard-page')?.innerText||''`)).slice(0, 600) + ' | snap: ' + JSON.stringify(await c.eval(`require('electron').ipcRenderer.invoke('welink-blackboard:snapshot',{}).then(r=>({flow:r.snapshot&&r.snapshot.loginFlow,auth:r.snapshot&&r.snapshot.auth&&r.snapshot.auth.state}))`))); };
  const click = async selector => {
    await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&!e.disabled&&e.getBoundingClientRect().width>0})()`, 'clickable ' + selector);
    const xy = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  };
  const shot = async name => { await sleep(300); const img = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, `20261209-wbb-login-${name}.png`); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); result.shots.push(f); };
  const stageIs = s => `document.querySelector('#welink-blackboard-page .wbb-login')?.dataset.loginStage===${JSON.stringify(s)}`;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir, port: await freePort(), windowMode: 'hidden', label: 'wbb-login-20261209',
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_WELINK_CLI: cli, WELINK_STANDIN_STATE: stateFile, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    const errors = [];
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* 不是异常 */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(`!!document.getElementById('btn-welink-blackboard')`, 'blackboard nav', 60000);
    await click('#btn-welink-blackboard');
    await wait(`!!document.querySelector('#welink-blackboard-page .wbb-root[data-tab]')`, 'blackboard page', 30000);
    // 让黑板先认出「要扫码」
    await click('#welink-blackboard-page [data-wbb="act:refresh"]');
    await wait(`!!document.querySelector('#welink-blackboard-page [data-wbb="act:start-login"]')`, 'start-login button', 30000);
    await shot('00-needs-scan');

    // 1) 一直不出码
    fs.writeFileSync(modeFile, 'silent');
    const t0 = Date.now();
    await click('#welink-blackboard-page [data-wbb="act:start-login"]');
    await wait(`/^(requesting|queued)$/.test(document.querySelector('#welink-blackboard-page .wbb-login')?.dataset.loginStage||'')`, 'requesting stage', 15000);
    const p1 = await panel();
    await sleep(3000);
    const p2 = await panel();
    const n1 = Number((/已等 (\d+) 秒/.exec(p1.text) || [])[1]), n2 = Number((/已等 (\d+) 秒/.exec(p2.text) || [])[1]);
    check(Number.isFinite(n1) && n2 > n1, `要码时等待秒数在走（${n1} → ${n2}）`);
    check(!/生成中…/.test(p2.text), '不再只写「生成中…」');
    check(/重新生成二维码/.test(p2.text) && /在命令行窗口里登录/.test(p2.text), '要码中就有「重新生成二维码」「在命令行窗口里登录」');
    result.notes.push({ step: 'requesting', text: p2.text });
    await shot('01-requesting');
    await wait(stageIs('failed'), 'auto give up', 90000);
    const p3 = await panel();
    result.notes.push({ step: 'gave-up', afterSec: Math.round((Date.now() - t0) / 1000), text: p3.text });
    check(/60 秒还没拿到二维码/.test(p3.text), '60 秒后自动结束并写原因');
    check(/重新生成二维码/.test(p3.text) && /在命令行窗口里登录/.test(p3.text), '失败时有重试和命令行兜底');
    await shot('02-gave-up');

    // 2) 正常出码 → 扫码成功 → 收起
    fs.writeFileSync(modeFile, 'scan=5000');
    await click('#welink-blackboard-page [data-wbb="act:restart-login"]');
    await wait(stageIs('qr') + `&&!!document.querySelector('#welink-blackboard-page .wbb-qr img')`, 'qr shown', 20000);
    check(true, '重新生成后出码');
    await shot('03-qr');
    await wait(`!document.querySelector('#welink-blackboard-page .wbb-login')||document.querySelector('#welink-blackboard-page .wbb-login').dataset.loginStage==='scanned'`, 'scanned or closed', 20000);
    await wait(`!document.querySelector('#welink-blackboard-page .wbb-login')`, 'panel closes after login', 40000);
    check(true, '登录成功后面板收起');
    await shot('04-online');

    // 3) 凭据 JSON 坏了
    fs.writeFileSync(stateFile, 'expired');
    fs.writeFileSync(modeFile, 'cred-json');
    await click('#welink-blackboard-page [data-wbb="act:refresh"]');
    await wait(`!!document.querySelector('#welink-blackboard-page [data-wbb="act:start-login"]')`, 'start-login again', 30000);
    await click('#welink-blackboard-page [data-wbb="act:start-login"]');
    await wait(stageIs('failed'), 'cred-json failed', 30000);
    const p4 = await panel();
    result.notes.push({ step: 'cred-json', text: p4.text });
    check(/登录信息损坏/.test(p4.text) && !!(await c.eval(`!!document.querySelector('#welink-blackboard-page [data-wbb="act:clean-login"]')`)), '凭据 JSON 坏了给「清除并重新扫码」');
    await shot('05-cred-json');
    const scroll = await c.eval(`(()=>{const p=document.querySelector('#welink-blackboard-page .wbb-root');return p?p.scrollHeight>p.clientHeight+2:null})()`);
    check(scroll === false, '1440×900 下黑板页不出现纵向滚动');
    result.rendererErrors = errors;
    check(!errors.length, '页面无未捕获异常');
  } catch (error) {
    result.failures.push(String(error && error.stack || error));
    try { if (c) await shot('zz-error'); } catch { /* 截不到就算了 */ }
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    fs.writeFileSync(path.join(OUT, '20261209-wbb-login-result.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程还占着就留给系统清 */ }
    console.log(JSON.stringify({ ok: !result.failures.length, failures: result.failures, checks: result.checks.length, out: OUT }));
    process.exitCode = result.failures.length ? 1 : 0;
  }
})();
