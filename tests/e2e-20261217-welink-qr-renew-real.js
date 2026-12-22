'use strict';
// WeLink 扫码登录：倒计时 + 保存图片 + 到期自动换新码 —— 真机 E2E（2026-12-17，绿区，真 welink-cli、真 WeLink 服务端，不扫码）。
// 隔离：Hub 数据目录和 USERPROFILE/HOME 都指到本次临时目录（welink-cli 看不到本机已有登录，必定出码），隐藏窗口，1440×900。
// 步骤：
//   1. 分身页「去登录」→ 右上角面板出真二维码，显示「m:ss 后自动换新码」，有「保存图片」和一句提示；
//   2. 点「保存图片」→ 「下载」里多一张 PNG（文件头、尺寸与码一致），面板显示已存到哪；
//   3. 不扫、不点，等 CLI 自己到期（约 300 秒）→ 面板自动换成第 2 张码，全程不出现「登录没成功」，倒计时重置，旧图标为作废。
// 用法（2026-12-22 负责人定：默认只用替身；真实 welink-cli 须显式加开关，且只许在黄区跑，绿区派单目录 green-work 下见到就拒）：
//   替身（默认）：--standin 用 tests/fixtures/welink-cli-standin.js，或把 CLAUDE_HUB_WELINK_CLI 指到替身；15 秒到期、码图案不变，只看界面流程，不算真机证据。
//                 两样都没有就停下报错，不回落到本机真实 welink-cli。
//   真机（只黄区）：node tests/e2e-20261217-welink-qr-renew-real.js --real-welink-yellow --cli <welink-cli.exe 绝对路径> --out <输出目录>
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});

async function run() {
  const realWelink = process.argv.includes('--real-welink-yellow');
  const standin = !realWelink;
  const stop = msg => { console.log(JSON.stringify({ pass: false, error: msg })); process.exit(2); };
  if (!realWelink && arg('--cli', '')) stop('--cli 指的是真实 welink-cli：须同时加 --real-welink-yellow，且只在黄区跑；只看界面流程请用替身（--standin 或 CLAUDE_HUB_WELINK_CLI）');
  if (realWelink && /[\\/]green-work[\\/]/i.test([__dirname, process.cwd()].join('|') + path.sep)) stop('--real-welink-yellow 只许在黄区用；当前在绿区派单目录（green-work）下，已停止');
  const standinSrc = process.argv.includes('--standin') ? path.join(REPO, 'tests/fixtures/welink-cli-standin.js') : (process.env.CLAUDE_HUB_WELINK_CLI || '');
  const cli = realWelink ? path.resolve(arg('--cli', '')) : standinSrc ? path.resolve(standinSrc) : '';
  if (realWelink && (!arg('--cli', '') || !fs.existsSync(cli))) stop('缺 --cli 或文件不存在：' + cli);
  if (!realWelink && (!cli || !fs.existsSync(cli))) stop('没设 WeLink 替身：加 --standin 或把 CLAUDE_HUB_WELINK_CLI 指到替身；不回落到本机真实 welink-cli');
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'welink-qr-renew-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-qr-renew-e2e-'));
  const dataDir = path.join(root, 'data'), caDir = path.join(dataDir, 'company-assistant'), home = path.join(root, 'home');
  for (const d of [dataDir, caDir, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false, attendance: false, w3: false }));
  fs.writeFileSync(path.join(caDir, 'auth.json'), JSON.stringify({ state: 'signed-out', lastCheckAt: 0, lastAttemptAt: 0, lastRenewAt: 0, scanAttempts: 0, notified: false, login: null, error: '' }));

  const standinEnv = {};
  if (standin) {
    const sd = path.join(root, 'standin'); fs.mkdirSync(sd, { recursive: true });
    const q = require('../core/vendor/qrcode-generator')(0, 'M'); q.addData('https://example.invalid/standin'); q.make();
    const n = q.getModuleCount(), rows = Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => q.isDark(y, x) ? '1' : '0').join(''));
    fs.writeFileSync(path.join(sd, 'welink-login-qr.json'), JSON.stringify({ size: n, rows, url: 'https://welink.standin.invalid/qr' }));
    fs.copyFileSync(cli, path.join(sd, 'welink-cli-standin.js'));
    fs.writeFileSync(path.join(sd, 'welink-state'), 'expired');
    fs.writeFileSync(path.join(sd, 'welink-login-mode'), 'timeout scan=15000');
    Object.assign(standinEnv, { CLAUDE_HUB_WELINK_CLI: path.join(sd, 'welink-cli-standin.js'), WELINK_STANDIN_STATE: path.join(sd, 'welink-state'), WELINK_STANDIN_LOG: path.join(root, 'welink-commands.jsonl') });
  }
  const ev = { out, cli, standin, steps: [], rendererErrors: [], timeline: [], pass: false };
  let hub, c, savedFile = '';
  try {
    hub = await launchIsolatedHub({
      entryPath: REPO, cwd: REPO, dataDir, port: await freePort(), windowMode: 'hidden', label: 'qr-renew-real',
      extraEnv: {
        USERPROFILE: home, HOME: home, AI_HUB_TEST_DOWNLOADS_DIR: path.join(root, 'Downloads'),
        AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
        AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'),
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'),
        CODEX_HOME: path.join(root, 'unused-codex'),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_COMPANY_ASSISTANT: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0',
        AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1',
        CLAUDE_HUB_WELINK_CLI: cli,
        ...(process.argv.includes('--save-off') ? { HUB_WELINK_QR_SAVE: '0' } : {}), // 不设即默认开
        ...standinEnv,
      },
    });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => {
      try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* ignore */ }
    });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, label, timeout = 30000) => {
      for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch { /* retry */ } await sleep(200); }
      throw new Error('Timeout waiting for: ' + label);
    };
    const nativeClick = async sel => {
      await wait(`!!document.querySelector(${JSON.stringify(sel)})`, 'visible ' + sel);
      const r = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (!r) throw new Error('no box for ' + sel);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y, button: 'none' });
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
    };
    const shot = async name => { await sleep(300); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(s.data, 'base64')); ev.steps.push('shot:' + name); };
    const panel = () => c.eval(`(()=>{const p=document.querySelector('.w3-panel');if(!p)return null;const box=p.querySelector('.w3-wl-box');return {text:box?.innerText||'',stage:box?.getAttribute('data-wl-stage')||'',qr:p.querySelector('.w3-wl-qr')?.getAttribute('src')||'',save:!!p.querySelector('[data-w3="welink-save-qr"]'),tip:p.querySelector('.w3-wl-tip')?.innerText||'',saved:p.querySelector('.w3-wl-saved')?.innerText||'',savedPath:p.querySelector('.w3-wl-saved')?.getAttribute('title')||'',noScroll:p.scrollHeight<=p.clientHeight+1}})()`);

    // 1. 出真码
    await wait(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 'avatar nav', 60000);
    await wait(`!!document.getElementById('w3-login-pill')`, 'w3 pill', 30000);
    await nativeClick('#btn-avatar');
    await wait(`!!document.querySelector('#avatar-page [data-av="scan"]')`, 'avatar login button', 30000);
    const t0 = Date.now();
    await nativeClick('#avatar-page [data-av="scan"]');
    await wait(`!!document.querySelector('.w3-panel .w3-wl-qr')`, 'real qr', 90000);
    ev.qr1Ms = Date.now() - t0;
    await sleep(2600); // 等一轮状态刷新，倒计时出现
    ev.step1 = await panel();
    await shot('01-qr-countdown-save');

    // 2. 保存图片（--save-off：默认关时不该有按钮和提示，跳过这一步）
    const saveOff = process.argv.includes('--save-off');
    if (saveOff) ev.step2 = { saved: '', noScroll: true };
    else {
    await nativeClick('.w3-panel [data-w3="welink-save-qr"]');
    await wait(`!!document.querySelector('.w3-panel .w3-wl-saved')`, 'saved line', 15000);
    ev.step2 = await panel();
    savedFile = ev.step2.savedPath;
    if (savedFile && fs.existsSync(savedFile)) {
      const png = fs.readFileSync(savedFile);
      ev.png = { bytes: png.length, sig: png.subarray(0, 8).toString('hex'), w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
      fs.copyFileSync(savedFile, path.join(out, '02-saved-qr-expired-copy.png'));
    } else ev.png = null;
    await shot('02-saved');
    }

    // 2b. 收起后能从同一面板「查看二维码」展开回当前这张码（不重新要码）
    const qrBefore = (await panel()).qr;
    await nativeClick('.w3-panel [data-w3="welink-collapse"]');
    await wait(`!document.querySelector('.w3-panel .w3-wl-qr')`, 'collapsed', 5000);
    await nativeClick('.w3-panel [data-w3="welink-expand"]');
    await wait(`!!document.querySelector('.w3-panel .w3-wl-qr')`, 'expanded', 8000);
    ev.reopenSameQr = (await panel()).qr === qrBefore;

    // 3. 不扫不点，等到期自动换码（最长 420 秒）
    const qr1 = ev.step1.qr, tQr1 = Date.now();
    let renewSeen = false;
    for (const end = Date.now() + 420000; Date.now() < end;) {
      const p = await panel().catch(() => null);
      if (p) {
        const last = ev.timeline[ev.timeline.length - 1];
        const key = p.stage + '|' + (/正在换新码/.test(p.text) ? 'renew' : '') + '|' + (/没成功|失败/.test(p.text) ? 'FAIL' : '') + '|' + (p.qr ? p.qr.slice(-24) : '');
        if (!last || last.key !== key) ev.timeline.push({ s: Math.round((Date.now() - tQr1) / 1000), key, head: p.text.split('\n')[0].slice(0, 60) });
        if (/正在换新码/.test(p.text) && !renewSeen) { renewSeen = true; await shot('03a-renewing'); }
        if (p.qr && (p.qr !== qr1 || (standin && renewSeen && p.stage === 'qr'))) break;
      }
      await sleep(1000);
    }
    ev.renewAfterSec = Math.round((Date.now() - tQr1) / 1000);
    await sleep(2600);
    ev.step3 = await panel();
    await shot('03-renewed-qr2');

    const failSeen = ev.timeline.some(x => /FAIL/.test(x.key) || x.key.startsWith('failed'));
    ev.checks = {
      qr1: !!qr1 && ev.step1.stage === 'qr',
      countdown1: /\d:\d\d 后自动换新码/.test(ev.step1.text),
      saveBtnAndTip: saveOff ? !ev.step1.save && !ev.step1.tip : ev.step1.save && /相册/.test(ev.step1.tip),
      noScroll: ev.step1.noScroll && ev.step2.noScroll && ev.step3?.noScroll,
      pngSaved: saveOff ? true : !!ev.png && ev.png.sig === '89504e470d0a1a0a' && ev.png.w === ev.png.h && ev.png.w >= 290,
      savedLine: saveOff ? true : /已存到「下载」/.test(ev.step2.saved),
      renewedNewQr: !!ev.step3?.qr && (standin ? renewSeen : ev.step3.qr !== qr1) && ev.step3.stage === 'qr',
      renewTimingSec: standin ? true : ev.renewAfterSec >= 280 && ev.renewAfterSec <= 400,
      noFailShown: !failSeen,
      countdownReset: /([4]:[3-5]\d) 后自动换新码/.test(ev.step3?.text || ''),
      oldImageMarkedStale: saveOff ? !ev.step3?.saved : /刚才存的图作废/.test(ev.step3?.saved || ''),
      noRendererErrors: ev.rendererErrors.length === 0,
      reopenSameQr: ev.reopenSameQr === true,
    };
    ev.pass = Object.values(ev.checks).every(Boolean);
  } catch (error) {
    ev.error = error.message; ev.stack = error.stack; ev.pass = false;
    try { if (c) ev.diagPanel = await c.eval(`document.querySelector('.w3-panel')?.innerText || ''`); } catch { /* ignore */ }
  } finally {
    try { if (c) await c.close(); } catch { /* ignore */ }
    try { if (hub) await gracefulQuit(hub); } catch { /* ignore */ }
    try { if (savedFile && /WeLink登录二维码-\d{8}-\d{6}\.png$/.test(savedFile)) fs.rmSync(savedFile, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(JSON.stringify({ pass: ev.pass, out, error: ev.error || '', qr1Ms: ev.qr1Ms, renewAfterSec: ev.renewAfterSec, checks: ev.checks, png: ev.png, timeline: ev.timeline, step1: ev.step1 && { text: ev.step1.text, tip: ev.step1.tip }, step3: ev.step3 && { text: ev.step3.text, saved: ev.step3.saved }, rendererErrors: ev.rendererErrors, diagPanel: ev.diagPanel }, null, 2));
  process.exit(ev.pass ? 0 : 1);
}

run();
