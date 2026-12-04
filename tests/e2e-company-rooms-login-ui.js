'use strict';
// 会议室「登录」不闪退（2026-12-04）：隔离 Hub 界面 -> 签名组件（真实 Python 进程）-> 真实无头 Edge -> 本机假站点，按同事的点法走一遍。
// 不连公司网络、不弹窗：Hub 隐藏窗口，组件经 CLAUDE_HUB_E2E_ROOM_COMMAND 换成强制无头的夹具（tests/fixtures/company-room-login-control.py）。
// 需要装了 PyQt5 和 playwright 的 Python：ROOM_LOGIN_PYTHON=<python.exe>；截图写到 ROOM_LOGIN_SHOTS（默认系统临时目录）。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs: sleep } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { killTree } = require('../core/company-assistant/room-component');
const REPO = path.resolve(__dirname, '..');
const PY = process.env.ROOM_LOGIN_PYTHON;
const SHOTS = path.resolve(process.env.ROOM_LOGIN_SHOTS || path.join(os.tmpdir(), 'room-login-ui-shots'));
const SIGNED = JSON.parse(fs.readFileSync(path.join(REPO, 'core/company-assistant/room-component/control.json'), 'utf8')).version;
const FORM = '<html><body><h1>会议室预定</h1><input class="ev_textField_input" style="width:200px"></body></html>';
const LOGIN = '<html><body><h1>统一登录</h1><input name="u"><input type="password"><script>setInterval(()=>fetch("/__state").then(r=>r.json()).then(s=>{if(s.loggedIn)location.href="/meetingroom/#/"}),500)</script></body></html>';
const until = async (fn, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(300); } throw Error('timeout: ' + label); };
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

(async () => {
  assert.ok(PY, 'ROOM_LOGIN_PYTHON required');
  fs.mkdirSync(SHOTS, { recursive: true });
  const state = { loggedIn: false };
  const web = http.createServer((req, res) => {
    const send = body => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); };
    if (req.url.startsWith('/meetingroom')) return send(state.loggedIn ? FORM : '<html><head><script>location.replace("/login")</script></head></html>');
    if (req.url.startsWith('/login')) return send(LOGIN);
    if (req.url === '/__state') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(state)); }
    res.writeHead(404); res.end();
  });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${web.address().port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-login-ui-')), dataDir = path.join(root, 'data'), home = path.join(root, 'meeting-room'), modeFile = path.join(root, 'mode.txt');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ 高级: { 网址: site + '/meetingroom/#/', 浏览器: 'Edge' } }), 'utf8');
  const result = { localMockOnly: true, headless: true, signed: SIGNED, steps: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, dataDir, port: await freePort(), label: 'room-login-ui', windowMode: 'hidden', extraEnv: {
      ...(fs.existsSync(path.join(REPO, 'community-edition.json')) ? {} : { CLAUDE_HUB_COMPANY_ASSISTANT: '1' }), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_E2E_ROOM_COMMAND: JSON.stringify([PY, path.join(__dirname, 'fixtures/company-room-login-control.py'), path.join(REPO, `core/company-assistant/room-component/msz-code-${SIGNED}.zip`), modeFile]),
      CLAUDE_HUB_E2E_ROOM_HOME: home, MSZ_HUB_TEST_INSTANCE: 'room-login-ui-' + process.pid, PYTHONIOENCODING: 'utf-8',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const q = s => `document.querySelector(${JSON.stringify(s)})`;
    const wait = (expr, label, ms) => until(() => c.eval(expr).catch(() => false), label, ms);
    const text = s => c.eval(`(${q(s)}?.innerText || '').trim()`);
    const click = async selector => {
      await wait(`${q(selector)} && !${q(selector)}.disabled`, 'enabled ' + selector);
      const box = await c.eval(`(() => { const e=${q(selector)}; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
    };
    const shot = async name => { const f = path.join(SHOTS, `20261204-m29-${name}.png`); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(f); };
    const banner = () => c.eval(`(() => { const e=${q('[data-cr-slot="connection"]')}; return e && !e.hidden ? e.innerText.trim() : ''; })()`);
    const step = async (name, extra = {}) => result.steps.push({ name, banner: await banner(), login: await text('[data-cr-slot="login"]'), ...extra });
    const helper = () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'hub-control/status.json'), 'utf8')); } catch { return {}; } };

    // 进会议室页，等组件接通
    await wait("!!document.getElementById('btn-company-rooms')", 'room navigation', 60000);
    await click('#btn-rules'); await click('#btn-company-rooms');
    await wait(`${q('[data-cr-slot="version"]')}?.textContent === ${JSON.stringify(SIGNED)}`, 'signed adapter ' + SIGNED, 150000);
    await step('rooms page connected');

    // 1）免密不可用 + 同事放弃、关掉窗口：窗口先保持打开，关掉后 Hub 说清原因、给「重试登录」
    fs.writeFileSync(modeFile, 'nav-error-close');
    const loginBtn = '.cr-acts [data-cr-op="login"]';
    await click(loginBtn);
    await wait(`/登录浏览器已打开/.test(${q('[data-cr-slot="connection"]')}?.innerText || '')`, 'login window banner', 30000);
    await sleep(4000);
    await step('login window open', { windowShownToUser: /已打开浏览器/.test(helper().logs || '') });
    assert.match(result.steps.at(-1).banner, /已等 [3-9] 秒，最长 10 分钟/, '已等时间每秒在走');
    await shot('1-登录窗口已打开-已等时间');
    await wait(`${q('[data-cr-slot="connection"] [data-cr-op="login"]')}?.textContent === '重试登录'`, 'retry button after close', 60000);
    await step('user closed window');
    assert.match(result.steps.at(-1).banner, /会议室网页没能打开（.*ERR_ABORTED.*），窗口里也没完成登录/);
    await shot('2-关窗后原因与重试登录');

    // 2）点「重试登录」，这次在窗口里手动登录：自动识别、收窗、回到会议室页
    fs.writeFileSync(modeFile, 'nav-error');
    await click('[data-cr-slot="connection"] [data-cr-op="login"]');
    await wait(`/登录浏览器已打开/.test(${q('[data-cr-slot="connection"]')}?.innerText || '')`, 'login window banner (retry)', 30000);
    await sleep(3000);
    await step('retry window open');
    const manual = Date.now();
    state.loggedIn = true;               // 模拟同事在窗口里输完工号密码
    await until(() => /登录成功，/.test(helper().logs || ''), 'login detected', 30000);
    const detectMs = Date.now() - manual;
    await until(async () => !(await banner()).includes('登录浏览器已打开') && (await text('[data-cr-slot="login"]')) === '有效', 'banner back to normal', 60000);
    await step('logged in', { detectMs, backToHubMs: Date.now() - manual, message: await text('[data-cr-slot="message"]') });
    assert.equal(result.steps.at(-1).banner, '');
    await until(async () => (await text('[data-cr-slot="message"]')) === '会议室网页已登录。', 'stale login hint replaced', 10000);
    await shot('3-手动登录后自动回到会议室页');

    // 3）周边常用路径：切到规则再切回会议室；登录状态保持
    await click('#btn-rules'); await sleep(800); await click('#btn-company-rooms');
    await sleep(1500);
    await step('switch away and back');
    await shot('4-切走再切回');

    // 4）免密可用（已登录）：和以前一样几秒内自动收窗
    fs.writeFileSync(modeFile, 'plain');
    const t0 = Date.now();
    await click(loginBtn);
    await until(() => (helper().logs || '').split('打开浏览器供你登录').length > 3 && /登录成功，[^]*$/.test((helper().logs || '').split('打开浏览器供你登录').at(-1)), 'free login detected', 30000);
    await until(async () => !(await banner()).includes('登录浏览器已打开'), 'free login settled', 60000);
    await step('password-free login', { totalMs: Date.now() - t0 });
    result.ok = true;
  } catch (e) {
    result.ok = false; result.error = e.stack; process.exitCode = 1;
    try { const f = path.join(SHOTS, '20261204-m29-fail.png'); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(f); } catch {}
  } finally {
    try { const st = JSON.parse(fs.readFileSync(path.join(home, 'hub-control/status.json'), 'utf8')); result.componentLog = String(st.logs || '').split(/\r?\n/).filter(l => /登录|浏览器|会议室页面/.test(l)).slice(-14); } catch {}
    if (hub) await gracefulQuit(hub).catch(e => { result.quitError = e.message; });
    await c?.close?.();
    try { const st = JSON.parse(fs.readFileSync(path.join(home, 'hub-control/status.json'), 'utf8')); if (st.pid) await killTree({ pid: st.pid }).catch(() => {}); } catch {}
    web.close();
    fs.writeFileSync(path.join(SHOTS, '20261204-m29-ui-result.json'), JSON.stringify(result, null, 2));
    fs.rmSync(root, { recursive: true, force: true });
    console.log(JSON.stringify({ ok: result.ok, error: result.error, steps: result.steps.length, shots: SHOTS }));
  }
})();
