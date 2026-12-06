'use strict';
//   1）组件接通后，HUB-H 写好 shared-profile.json（开着、带租约与本进程号、资料在隔离数据目录里）；
//   2）w3 没登录时立即抢一次：组件用 HUB-H 的 w3 资料打开会议室站 → 停在登录页 → 报「共享资料 + 密码页」；
//      会议室页横幅变「w3 未登录，预订没成功」+「登录 w3 并重试」，右上角胶囊收到提醒；
//   3）假门户改为可登录，点「登录 w3 并重试」→ 胶囊变「w3 已登录」→ Hub 自动重放一次预订，这次组件同一份资料带着单点 Cookie 直接进了会议室站（不再停在登录页），只重放一次；
//   4）右上角「退出 w3 登录」：开关文件变暂停、代际加 1，资料目录删掉。
// 需要装了 PyQt5 和 playwright 的 Python：ROOM_LOGIN_PYTHON=<python.exe>。
// 用法：node tests/e2e-w3-login-rooms-cdp.js --out <新目录>
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs: sleep } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { killTree } = require('../core/company-assistant/room-component');
const REPO = path.resolve(__dirname, '..');
const PY = process.env.ROOM_LOGIN_PYTHON;
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-login-rooms-' + Date.now())));
const SIGNED = JSON.parse(fs.readFileSync(path.join(REPO, 'core/company-assistant/room-component/control.json'), 'utf8')).version;
const PWD = '<!doctype html><meta charset="utf-8"><title>登录</title><body><h1>统一登录</h1>账号登录 <input name="u"> <input type="password"> 忘记密码</body>';
const FORM = '<!doctype html><meta charset="utf-8"><body><h1>会议室预定</h1><input class="ev_textField_input" style="width:200px"></body>';
const until = async (fn, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch { /* 再试 */ } await sleep(300); } throw Error('timeout: ' + label); };
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

(async () => {
  assert.ok(PY, 'ROOM_LOGIN_PYTHON required');
  fs.mkdirSync(OUT, { recursive: true });
  let portalOpen = false;
  const hits = { roomWithCookie: 0, roomWithoutCookie: 0 };
  const web = http.createServer((req, res) => {
    const cookie = /(?:^|;\s*)w3sso=1/.test(req.headers.cookie || '');
    const html = (body, extra = {}) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...extra }); res.end(body); };
    if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(cookie ? 200 : 401, { 'Content-Type': 'application/json' }); return res.end(cookie ? '{"uid":"e2e"}' : '{}'); }
    if (req.url.startsWith('/meetingroom')) {
      if (cookie) { hits.roomWithCookie += 1; return html(FORM); }
      hits.roomWithoutCookie += 1;
      return html('<html><head><script>location.replace("/login")</script></head></html>');
    }
    if (req.url.startsWith('/login')) return html(PWD);
    // 门户首页：可登录后下发单点 Cookie（会话型，关浏览器即失效——靠「继续上次浏览」跨重启保留）。
    if (portalOpen || cookie) return html(`<!doctype html><meta charset="utf-8"><title>门户</title><body>${'门户首页内容 '.repeat(30)}</body>`, { 'Set-Cookie': 'w3sso=1; Path=/; HttpOnly' });
    return html(PWD);
  });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${web.address().port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-rooms-e2e-')), dataDir = path.join(root, 'data'), home = path.join(dataDir, 'meeting-room'), modeFile = path.join(root, 'mode.txt');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(modeFile, 'plain');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ 优先会议室: ['E2E 测试室'], 高级: { 网址: site + '/meetingroom/#/', 浏览器: 'Edge' },
    抢订设置: { 开放时间: '00:00:01', 校准服务器时间: false, 登录预检提前分钟: 0 } }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ forum: false, attendance: false, w3: false }));
  // 此用例显式检查登录后立刻预订，避免启动后的例行检查在两步之间重新占用资料。
  fs.mkdirSync(path.join(dataDir, 'w3-login'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'w3-login', 'settings.json'), JSON.stringify({ silentCheck: false }));
  const result = { localMockOnly: true, headless: true, signed: SIGNED, steps: [], shots: [] };
  let hub, c;
  const helper = () => readJson(path.join(home, 'hub-control/status.json')) || {};
  const flag = () => readJson(path.join(home, 'hub-control/shared-profile.json'));
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir, port: await freePort(), label: 'w3-login-rooms', windowMode: 'hidden', extraEnv: {
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_W3_URL: site + '/', AI_HUB_W3_TEST_LOGIN_HEADLESS: '1',
      CLAUDE_HUB_E2E_ROOM_COMMAND: JSON.stringify([PY, path.join(__dirname, 'fixtures/company-room-login-control.py'), path.join(REPO, `core/company-assistant/room-component/msz-code-${SIGNED}.zip`), modeFile]),
      CLAUDE_HUB_E2E_ROOM_HOME: home, MSZ_HUB_TEST_INSTANCE: 'w3-login-rooms-' + process.pid, PYTHONIOENCODING: 'utf-8',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const q = s => `document.querySelector(${JSON.stringify(s)})`;
    const wait = (expr, label, ms) => until(() => c.eval(expr), label, ms);
    const click = async selector => {
      await wait(`${q(selector)} && !${q(selector)}.disabled`, 'enabled ' + selector);
      const box = await c.eval(`(() => { const e=${q(selector)}; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
    };
    const shot = async name => { await sleep(400); const f = path.join(OUT, `20261206-m6-${name}.png`); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(f); };
    const banner = () => c.eval(`(() => { const e=${q('[data-cr-slot="connection"]')}; return e && !e.hidden ? e.innerText.trim() : ''; })()`);
    const pill = () => c.eval(`(document.getElementById('w3-login-pill')?.innerText || '').trim()`);
    const step = async (name, extra = {}) => { const s = { name, banner: await banner(), pill: await pill(), ...extra }; result.steps.push(s); console.log(JSON.stringify(s)); };
    const invoke = (ch, req) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(ch)}, ${JSON.stringify(req || {})})`);

    // 1）进会议室页，等签名组件 2.2.0 接通；开关文件已写好
    await wait("!!document.getElementById('btn-company-rooms')", 'room navigation', 90000);
    await click('#btn-company-rooms');
    await wait(`${q('[data-cr-slot="version"]')}?.textContent === ${JSON.stringify(SIGNED)}`, 'signed adapter ' + SIGNED, 180000);
    await until(() => (helper().capabilities || []).includes('shared-w3-profile'), 'capability shared-w3-profile', 30000);
    const f1 = flag();
    assert.ok(f1 && f1.enabled && !f1.paused && f1.hubPid > 0 && f1.leaseUntil > Date.now(), 'shared-profile.json written: ' + JSON.stringify(f1));
    assert.ok(path.resolve(f1.profileDir).startsWith(path.resolve(dataDir)), 'profile inside isolated data dir');
    await step('connected', { flag: { generation: f1.generation, hubPidOk: f1.hubPid > 0 } });

    // 先确认一次（门户停在密码页）：建好 w3 资料，状态是未登录
    const s0 = await invoke('w3-login:check', { reason: 'user' });
    assert.equal(s0.state, 'need-login');
    assert.ok(fs.existsSync(f1.profileDir), 'w3 profile created by the center');

    // 2）w3 没登录时立即抢一次：组件用共享资料，停在登录页 → 报 shared + password-page
    const t2 = Date.now();
    await invoke('company-assistant:room-command', { op: 'once', rules: {} });
    await until(() => helper().loginProfileKind === 'shared' && helper().loginReason === 'password-page' && helper().loginState === false, 'component reports shared password-page', 120000);
    await until(async () => /w3 未登录，预订没成功/.test(await banner()), 'rooms banner w3 未登录', 30000);
    await step('booking failed on w3 sign-in page', { ms: Date.now() - t2, roomWithoutCookie: hits.roomWithoutCookie,
      usedShared: /已用 HUB-H 的 w3 登录（Edge）打开/.test(helper().logs || '') });
    assert.ok(result.steps.at(-1).usedShared, 'component log says it opened the shared w3 profile');
    assert.ok(await c.eval(`!!${q('[data-cr-slot="connection"] [data-cr-op="login-w3"]')}`), 'button 登录 w3 并重试');
    await shot('1-w3未登录-预订没成功');

    // 3）门户可登录 → 点「登录 w3 并重试」→ 胶囊变已登录 → 自动重放一次，这次带着单点 Cookie 进了会议室站
    portalOpen = true;
    const before = hits.roomWithCookie, t3 = Date.now();
    await click('[data-cr-slot="connection"] [data-cr-op="login-w3"]');
    await sleep(300);
    await step('clicked', { message: await c.eval(`${q('[data-cr-slot="message"]')}?.innerText || ''`) });
    await until(async () => /w3 已登录/.test(await pill()), 'pill w3 已登录', 120000);
    await step('w3 signed in', { ms: Date.now() - t3 });
    await until(() => hits.roomWithCookie > before, 'retry reached the room site with the SSO cookie', 120000);
    await until(async () => { const s = await invoke('company-assistant:room-status'); return s?.rooms?.w3?.retry?.phase === 'done'; }, 'retry finished', 180000);
    const rs = (await invoke('company-assistant:room-status')).rooms;
    await step('retried once', { ms: Date.now() - t3, result: rs.w3.retry.result, roomWithCookie: hits.roomWithCookie });
    assert.doesNotMatch(rs.w3.retry.result, /登录失效/, 'retry no longer stops at the sign-in page');
    const onceCount = (String(helper().logs || '').match(/已用 HUB-H 的 w3 登录（Edge）打开/g) || []).length;
    await sleep(20000);
    assert.equal((String(helper().logs || '').match(/已用 HUB-H 的 w3 登录（Edge）打开/g) || []).length, onceCount, 'replayed only once');
    await shot('2-登录w3后自动重试一次');

    // 4）退出 w3 登录：暂停、代际加 1、资料删掉
    const g = flag().generation;
    const out = await invoke('w3-login:logout');
    await until(() => flag()?.paused === true, 'flag paused', 30000);
    await step('logged out', { removed: out.removed, generation: flag().generation });
    assert.equal(out.removed, true);
    assert.ok(flag().generation > g);
    assert.ok(!fs.existsSync(f1.profileDir));
    await shot('3-退出w3登录');
    result.ok = true;
  } catch (e) {
    result.ok = false; result.error = e.stack; process.exitCode = 1;
    try { const f = path.join(OUT, '20261206-m6-fail.png'); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(f); } catch { /* 无窗口 */ }
  } finally {
    result.hits = hits;
    try { result.componentLog = String(helper().logs || '').split(/\r?\n/).filter(l => /登录|w3|浏览器|会议室页面|结果/.test(l)).slice(-20); } catch { /* 无 */ }
    try { result.w3Log = fs.readFileSync(path.join(dataDir, 'logs', 'w3-login.log'), 'utf8').split(/\r?\n/).slice(-30); } catch { /* 无 */ }
    if (hub) await gracefulQuit(hub).catch(e => { result.quitError = e.message; });
    await c?.close?.();
    try { const st = helper(); if (st.pid) await killTree({ pid: st.pid }).catch(() => {}); } catch { /* 已退 */ }
    web.close();
    fs.writeFileSync(path.join(OUT, '20261206-m6-w3-rooms-result.json'), JSON.stringify(result, null, 2));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    console.log(JSON.stringify({ ok: result.ok, error: result.error && result.error.split('\n')[0], out: OUT }));
  }
})();
