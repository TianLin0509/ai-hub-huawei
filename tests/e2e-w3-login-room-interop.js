'use strict';
// HUB-H（Node 管道 Edge）与会议室组件（Python Playwright Edge）交替用同一份 w3 资料（2026-12-06，设计 v2 风险项）：
//   1. 登录中心登录本机假门户（拿到「关浏览器即失效」型会话 Cookie），正常关闭；
//   2. Python 端按组件 2.2.0 的写法（SharedLock + Preferences 修正 + launch_persistent_context(channel=msedge, --restore-last-session)）打开同一份资料，
//      访问假门户：会话 Cookie 必须还在；关闭后释放锁；
//   3. 登录中心再确认一次：仍是已登录。
// 需要本机 Python 装有 playwright（会议室组件同款）；没有就跳过并说明。用法：node tests/e2e-w3-login-room-interop.js
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { spawnSync, spawn } = require('node:child_process');
const { createW3LoginCenter } = require('../main/w3-login-center');
const { acquireProfileLock } = require('../core/w3-login/profile-lock');

let grant = false;
const srv = http.createServer((req, res) => {
  const has = /w3s=1/.test(req.headers.cookie || '');
  if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(has ? 200 : 401, { 'content-type': 'application/json' }); res.end(has ? '{"uid":"e2e"}' : '{}'); return; }
  if (req.url.startsWith('/probe')) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(has ? 'COOKIE-OK' : 'NO-COOKIE'); return; }
  const h = { 'content-type': 'text/html; charset=utf-8' };
  if (!has && grant) h['set-cookie'] = 'w3s=1; Path=/; HttpOnly';
  res.writeHead(200, h);
  res.end(has || grant ? `<!doctype html><body>${'门户内容 '.repeat(30)}</body>` : '<!doctype html><body>登录 <input type="password"></body>');
});

(async () => {
  const py = spawnSync('python', ['-c', 'import playwright.sync_api'], { windowsHide: true });
  if (py.status !== 0) { console.log(JSON.stringify({ skipped: 'python playwright not installed' })); process.exit(0); }
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-interop-'));
  const ev = {};
  const mk = () => createW3LoginCenter({ dataDir, env: { ...process.env, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1' }, testHooks: true, portalUrl: () => base + '/', logger: { info() {}, warn() {} } });
  try {
    let c = mk();
    grant = true; c.login(); await c._loginPromise(); grant = false;
    ev.hubLogin = c.status().state;
    await c.stop();
    const lockOpts = { profileDir: c.paths.profile };
    const hubLock = await acquireProfileLock(c.paths.lock, lockOpts);
    const engine = path.join(__dirname, '..', 'core', 'company-assistant', 'room-component', 'engine.py');
    const script = `
import importlib.util, json, sys, types
sys.modules.setdefault('msz', types.ModuleType('msz'))
cfg = types.ModuleType('msz.config'); cfg.path = lambda *a: '.'; sys.modules['msz.config'] = cfg
clk = types.ModuleType('msz.clock'); clk.wait_until = lambda *a, **k: None; sys.modules['msz.clock'] = clk
spec = importlib.util.spec_from_file_location('msz.engine', ${JSON.stringify(engine)}); eng = importlib.util.module_from_spec(spec); eng.__package__ = 'msz'; spec.loader.exec_module(eng)
from playwright.sync_api import sync_playwright
d, lockf, url = ${JSON.stringify(c.paths.profile)}, ${JSON.stringify(c.paths.lock)}, ${JSON.stringify(base + '/probe')}
lock = eng.SharedLock(lockf, d)
assert not lock.acquire(0.2), 'Python acquired the profile while Hub held it'
print('blocked-by-hub', flush=True)
assert lock.acquire(10)
print('python-holds-lock', flush=True)
assert sys.stdin.readline().strip() == 'continue', 'Hub did not probe the Python lock'
eng._fix_prefs(d)
with sync_playwright() as pw:
    ctx = pw.chromium.launch_persistent_context(user_data_dir=d, channel='msedge', headless=True, args=['--restore-last-session'])
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.goto(url)
    body = page.inner_text('body')
    for p in ctx.pages:
        try: p.goto('about:blank', timeout=2000)
        except Exception: pass
    ctx.close()
lock.release()
print(json.dumps({'body': body}))
`;
    // 必须异步起 Python：同步等待会卡住本进程里的假门户，页面永远打不开。
    let r;
    try {
      r = await new Promise(resolve => {
        const p = spawn('python', ['-c', script], { windowsHide: true });
        let stdout = '', stderr = '', probeStarted = false;
        p.stdin.on('error', () => { /* Python has already ended */ });
        p.stdout.on('data', async d => {
          stdout += d;
          if (stdout.includes('blocked-by-hub')) { ev.pythonWaited = true; hubLock.release(); }
          if (probeStarted || !stdout.includes('python-holds-lock')) return;
          probeStarted = true;
          try {
            const unexpected = await acquireProfileLock(c.paths.lock, { ...lockOpts, waitMs: 0 });
            unexpected.release();
          } catch (e) { ev.hubWaited = e.code === 'W3_PROFILE_BUSY'; }
          p.stdin.end(ev.hubWaited ? 'continue\n' : 'stop\n');
        });
        p.stderr.on('data', d => { stderr += d; });
        const t = setTimeout(() => p.kill(), 120000);
        p.on('close', status => { clearTimeout(t); resolve({ status, stdout, stderr }); });
      });
    } finally { hubLock.release(); }
    ev.pyExit = r.status;
    try { ev.py = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop()); } catch { ev.pyErr = String(r.stderr).slice(-600); }
    ev.lockReleased = !fs.existsSync(c.paths.lock);
    c = mk();
    ev.hubRecheck = (await c.check({ reason: 'user' })).state;
    await c.stop();
    ev.pass = ev.hubLogin === 'ok' && ev.pythonWaited && ev.hubWaited && ev.py?.body === 'COOKIE-OK' && ev.lockReleased && ev.hubRecheck === 'ok';
  } catch (e) { ev.error = e.message; ev.pass = false; }
  finally { srv.close(); try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* */ } }
  console.log(JSON.stringify(ev));
  process.exit(ev.pass ? 0 : 1);
})();
