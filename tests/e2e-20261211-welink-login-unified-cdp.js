'use strict';
// WeLink 登录统一入口 + 状态文案统一 + 出错重试 隔离界面 E2E（1440×900，隐藏窗口、假 welink-cli）。
// 覆盖：
//   1. 分身首屏显示「WeLink 要登录」与「去登录」，无重复弹窗、无员工助手免扫码承诺；
//   2. 点「去登录」打开右上角面板并立即出二维码（不等任何代办）；
//   3. 扫码出错（模拟要码失败 504）→ 面板显示人话原因与「重新获取二维码」；
//   4. 点「重新获取二维码」→ 出二维码并扫码成功 → 面板显示「已连接」，分身页自动刷新为「WeLink 已连接」。
// 用法：node tests/e2e-20261211-welink-login-unified-cdp.js --out <截图输出目录>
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
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'welink-unified-e2e-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m1-unified-e2e-'));
  const dataDir = path.join(root, 'data');
  const caDir = path.join(dataDir, 'company-assistant');
  const standinDir = path.join(root, 'standin');
  for (const d of [dataDir, caDir, standinDir]) fs.mkdirSync(d, { recursive: true });

  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false, attendance: false, w3: false }));
  fs.writeFileSync(path.join(caDir, 'auth.json'), JSON.stringify({ state: 'signed-out', lastCheckAt: 0, lastAttemptAt: 0, lastRenewAt: 0, scanAttempts: 0, notified: false, login: null, error: '' }));

  // 合成 25×25 二维码图样供假 welink-cli 输出字符画（只为界面展示，不可扫）。
  const cli = path.join(standinDir, 'welink-cli-standin.js');
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/welink-cli-standin.js'), cli);
  const size = 25, rows = Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => {
    const finder = (fx, fy) => x >= fx && x < fx + 7 && y >= fy && y < fy + 7 && (x === fx || x === fx + 6 || y === fy || y === fy + 6 || (x >= fx + 2 && x <= fx + 4 && y >= fy + 2 && y <= fy + 4));
    if ([[0, 0], [size - 7, 0], [0, size - 7]].some(([fx, fy]) => x >= fx - 1 && x <= fx + 7 && y >= fy - 1 && y <= fy + 7)) return [[0, 0], [size - 7, 0], [0, size - 7]].some(([fx, fy]) => finder(fx, fy)) ? '1' : '0';
    return (x * 7 + y * 13 + x * y) % 3 === 0 ? '1' : '0';
  }).join(''));
  fs.writeFileSync(path.join(standinDir, 'welink-login-qr.json'), JSON.stringify({ size, rows, url: 'https://welink.standin.invalid/qrcode/login?uuid=m1-unified' }));

  const stateFile = path.join(standinDir, 'welink-state');
  const modeFile = path.join(standinDir, 'welink-login-mode');
  const cliLog = path.join(root, 'welink-commands.jsonl');
  fs.writeFileSync(stateFile, 'expired');
  fs.writeFileSync(modeFile, 'scan=60000');

  const ev = { out, steps: [], rendererErrors: [], pass: false };
  let hub, c;

  try {
    hub = await launchIsolatedHub({
      entryPath: REPO,
      cwd: REPO,
      dataDir,
      port: await freePort(),
      windowMode: 'hidden',
      label: 'm1-welink-unified',
      extraEnv: {
        AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
        AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'),
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'),
        CODEX_HOME: path.join(root, 'unused-codex'),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_COMPANY_ASSISTANT: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_ATTENDANCE_TIMER: '0',
        CLAUDE_HUB_W3_TIMER: '0',
        AI_HUB_W3_TEST_LOGIN_HEADLESS: '1',
        AI_HUB_W3_TEST_BLOCK_XGATE: '1',
        CLAUDE_HUB_WELINK_CLI: cli,
        WELINK_STANDIN_STATE: stateFile,
        WELINK_STANDIN_LOG: cliLog,
        CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
      },
    });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => {
      try {
        const m = JSON.parse(raw);
        if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      } catch { /* ignore */ }
    });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const wait = async (expr, label, timeout = 30000) => {
      for (const end = Date.now() + timeout; Date.now() < end;) {
        try { const v = await c.eval(expr); if (v) return v; } catch { /* retry */ }
        await sleep(150);
      }
      throw new Error('Timeout waiting for: ' + label);
    };
    const nativeClick = async sel => {
      await wait(`!!document.querySelector(${JSON.stringify(sel)})`, 'visible ' + sel);
      const r = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
      if (!r || (!r.x && !r.y)) throw new Error('no box for ' + sel);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y, button: 'none' });
      for (const type of ['mousePressed', 'mouseReleased']) {
        await c.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
      }
    };
    const shot = async name => {
      await sleep(350);
      const s = await c.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(out, name + '.png');
      fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
      ev.steps.push('shot:' + name);
      return file;
    };
    const panelMetrics = () => c.eval(`(()=>{const p=document.querySelector('.w3-panel');return p?{text:p.innerText,scrollH:p.scrollHeight,clientH:p.clientHeight,noScroll:p.scrollHeight<=p.clientHeight+1,hasQr:!!p.querySelector('.w3-wl-qr'),stage:p.querySelector('[data-wl-stage]')?.dataset?.wlStage||'',retryBtn:p.querySelector('[data-w3="welink-retry"]')?.textContent||''}:null})()`);

    // 1. 打开分身页：未登录首屏只显示统一状态和「去登录」，无重复弹窗、无员工助手免扫码承诺
    await wait(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 'avatar nav', 60000);
    await wait(`!!document.getElementById('w3-login-pill')`, 'w3 pill', 30000);
    await nativeClick('#btn-avatar');
    await wait(`!document.getElementById('avatar-page')?.hidden`, 'avatar open');
    await wait(`!!document.querySelector('#avatar-page [data-av="scan"]')`, 'avatar login button', 30000);
    ev.step1 = await c.eval(`(()=>{const root=document.querySelector('#avatar-page .avx-root');return {text:root?.innerText?.slice(0,300)||'',btn:root?.querySelector('[data-av="scan"]')?.textContent||'',hasOldScanModal:!!root?.querySelector('.avx-scan'),mentionsWeclaw:/员工助手|免扫码/.test(root?.innerText||'')}})()`);
    await shot('01-avatar-need-login');

    // 2. 点分身首屏「去登录」→ 打开右上角面板 → 立即出二维码，无滚动、无员工助手字样
    const t0 = Date.now();
    await nativeClick('#avatar-page [data-av="scan"]');
    await wait(`!!document.querySelector('.w3-panel')`, 'panel open', 10000);
    await wait(`!!document.querySelector('.w3-panel .w3-wl-qr')`, 'qr rendered', 10000);
    ev.step2 = {
      qrMs: Date.now() - t0,
      panel: await panelMetrics(),
    };
    await shot('02-unified-panel-qr');

    // 3. 模拟要码失败（504）→ 面板给人话原因 + 「重新获取二维码」
    fs.writeFileSync(modeFile, 'qr-fail=50');
    await nativeClick('.w3-panel [data-w3="welink-retry"]');
    await wait(`document.querySelector('.w3-panel [data-wl-stage="failed"]')`, 'failed state', 15000);
    ev.step3 = { panel: await panelMetrics() };
    await shot('03-qr-error-retry');

    // 4. 恢复正常并点「重新获取二维码」→ 扫码成功 → 面板显示「已连接」，分身页自动切到模板页并显示「WeLink 已连接」
    fs.writeFileSync(modeFile, 'scan=800');
    await nativeClick('.w3-panel [data-w3="welink-retry"]');
    await wait(`document.querySelector('.w3-panel [data-wl-stage="ok"]')`, 'login ok', 20000);
    await wait(`/WeLink 已连接/.test(document.querySelector('#avatar-page .avx-hstat')?.innerText || '')`, 'avatar online', 15000);
    ev.step4 = {
      panel: await panelMetrics(),
      avatarChip: await c.eval(`document.querySelector('#avatar-page .avx-hstat')?.innerText || ''`),
      hasTemplates: await c.eval(`document.querySelectorAll('#avatar-page .avx-tpl').length === 4 || !!document.querySelector('#avatar-page [data-s3="oneclick-go"]')`),
    };
    await shot('04-login-success');

    ev.pass = ev.step1.btn === '去登录' && !ev.step1.hasOldScanModal && !ev.step1.mentionsWeclaw && /WeLink 要登录/.test(ev.step1.text)
      && ev.step2.panel?.hasQr && ev.step2.panel?.noScroll && !/员工助手|免扫码/.test(ev.step2.panel?.text || '')
      && ev.step3.panel?.stage === 'failed' && /没能从 WeLink .*拿到二维码/.test(ev.step3.panel?.text || '') && ev.step3.panel?.retryBtn === '重新获取二维码' && ev.step3.panel?.noScroll
      && ev.step4.panel?.stage === 'ok' && /已连接/.test(ev.step4.panel?.text || '') && ev.step4.panel?.noScroll
      && /WeLink 已连接/.test(ev.step4.avatarChip) && !/员工助手/.test(ev.step4.avatarChip) && ev.step4.hasTemplates
      && ev.rendererErrors.length === 0;
  } catch (error) {
    ev.error = error.message;
    ev.stack = error.stack;
    ev.pass = false;
    try {
      if (c) ev.diagPanel = await c.eval(`document.querySelector('.w3-panel')?.innerText || ''`);
    } catch { /* ignore */ }
  } finally {
    try { if (c) await c.close(); } catch { /* ignore */ }
    try { if (hub) await gracefulQuit(hub); } catch { /* ignore */ }
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 2));
    if (!process.argv.includes('--keep')) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  console.log(JSON.stringify({
    pass: ev.pass,
    out,
    error: ev.error || '',
    step1: ev.step1,
    step2: ev.step2 && { qrMs: ev.step2.qrMs, hasQr: ev.step2.panel?.hasQr, noScroll: ev.step2.panel?.noScroll },
    step3: ev.step3 && { stage: ev.step3.panel?.stage, retryBtn: ev.step3.panel?.retryBtn, noScroll: ev.step3.panel?.noScroll },
    step4: ev.step4 && { stage: ev.step4.panel?.stage, avatarChip: ev.step4.avatarChip, hasTemplates: ev.step4.hasTemplates, noScroll: ev.step4.panel?.noScroll },
    rendererErrors: ev.rendererErrors,
  }, null, 2));
  process.exit(ev.pass ? 0 : 1);
}

run();
