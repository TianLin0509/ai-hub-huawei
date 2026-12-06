'use strict';
//   1. 在持久资料的默认上下文登录假门户（拿到会话 Cookie）；
//   2. 功能页经 withPage 在临时上下文里跑 runInEdge：只有带着搬过去的单点 Cookie 才能进假内源，假内源把一个假 JWT 写进 localStorage；
//   3. 正常关闭后、以及跑到一半强杀浏览器后，扫描整个资料目录，都不能出现这个假 JWT；
//   4. 资料里的单点 Cookie 仍在（重开后确认仍是已登录）。
// 用法：node tests/e2e-w3-login-token-disk.js [--out <目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { createW3LoginCenter } = require('../main/w3-login-center');
const { runInEdge } = require('../main/company-edge-capture');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };

const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ0ZXN0IjoidzNsb2dpbi1lMmUtdG9rZW4ifQ.c2lnbmF0dXJlLWZha2UtMTIz';
let grant = false;
const srv = http.createServer((req, res) => {
  const has = /w3s=1/.test(req.headers.cookie || '');
  const h = { 'content-type': 'text/html; charset=utf-8' };
  if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(has ? 200 : 401, { 'content-type': 'application/json' }); res.end(has ? '{"uid":"e2e"}' : '{}'); return; }
  if (req.url === '/fixture-response') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"fixture":true}'); return; }
  if (req.url.startsWith('/openx')) {
    res.writeHead(200, h);
    res.end(has ? `<!doctype html><body>内源 ${'内容 '.repeat(30)}<script>localStorage.setItem('token', ${JSON.stringify(FAKE_JWT)})</script></body>` : '<!doctype html><body>登录 <input type="password"></body>');
    return;
  }
  if (!has && grant) h['set-cookie'] = 'w3s=1; Path=/; HttpOnly';
  res.writeHead(200, h);
  res.end(has || grant ? `<!doctype html><body>${'门户内容 '.repeat(30)}</body>` : '<!doctype html><body>登录 <input type="password"></body>');
});

function scanFor(dir, needle) {
  const hits = [];
  const walk = d => {
    let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else { try { if (fs.statSync(f).size < 32 * 1024 * 1024 && fs.readFileSync(f).includes(needle)) hits.push(path.relative(dir, f)); } catch { /* 占用跳过 */ } }
    }
  };
  walk(dir);
  return hits;
}

async function main() {
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'w3-token-disk-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-token-disk-'));
  const ev = {};
  const mk = () => createW3LoginCenter({ dataDir, env: { ...process.env, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1' }, testHooks: true, portalUrl: () => base + '/', logger: { info() {}, warn() {} } });
  try {
    let c = mk();
    grant = true; c.login(); await c._loginPromise(); grant = false;
    ev.login = c.status().state;
    const response = await c.withPage({ feature: 'response-body-e2e' }, async page => {
      const requests = new Set();
      let done;
      const finished = new Promise(resolve => { done = resolve; });
      const watch = ({ method, params }) => {
        if (method === 'Network.responseReceived' && params.response.url === `${base}/fixture-response`) requests.add(params.requestId);
        if (method === 'Network.loadingFinished' && requests.has(params.requestId)) done(params.requestId);
      };
      page.on(watch);
      let timer;
      try {
        await page.send('Network.enable');
        await page.send('Page.enable');
        await page.send('Page.navigate', { url: `${base}/fixture-response` });
        const requestId = await Promise.race([finished, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
        if (!requestId) return { ok: false, error: 'Network.loadingFinished not received' };
        const body = await page.send('Network.getResponseBody', { requestId });
        return { ok: body.result?.body === '{"fixture":true}', error: body.error?.message || '' };
      } finally { clearTimeout(timer); page.off(watch); }
    });
    ev.responseBody = response;
    const r = await c.withPage({ feature: 'openx-e2e' }, async page => {
      const rr = await runInEdge({ page, url: base + '/openx', readyUrl: /\/openx/, script: `localStorage.getItem('token')`,
        accept: v => !!v, timeoutMs: 30000, loginGraceMs: 6000 });
      ev.beforeClose = scanFor(c.paths.profile, FAKE_JWT);
      return rr;
    });
    ev.featureOk = r.ok; ev.featureGotToken = r.value === FAKE_JWT; ev.featureShared = !!r.loginCopy?.shared;
    await c.stop();
    ev.afterGraceful = scanFor(c.paths.profile, FAKE_JWT);
    ev.cookieFilePresent = fs.existsSync(path.join(c.paths.profile, 'Default', 'Network', 'Cookies'));
    c = mk();
    const interrupted = await c.withPage({ feature: 'openx-error', writes: true }, async page => {
      const rr = await runInEdge({ page, url: base + '/openx', readyUrl: /\/openx/, script: `localStorage.getItem('token')`,
        accept: v => !!v, timeoutMs: 30000, loginGraceMs: 6000 });
      ev.interruptedPageGotToken = rr.value === FAKE_JWT;
      ev.beforeException = scanFor(c.paths.profile, FAKE_JWT);
      throw new Error('intentional test interruption');
    });
    ev.interruptionPreserved = interrupted.uncertain === true;
    await c.stop();
    // 强杀：功能页跑到 localStorage 写完后直接结束浏览器进程
    c = mk();
    // 在临时上下文还开着、令牌已写进 localStorage 的时候，直接按进程树强杀这份资料的 Edge（模拟崩溃 / 断电前一刻）
    const { findByUserDataDir } = require('../main/edge-headless');
    const { execFileSync } = require('node:child_process');
    const killed = await c.withPage({ feature: 'openx-kill' }, async page => {
      const rr = await runInEdge({ page, url: base + '/openx', readyUrl: /\/openx/, script: `localStorage.getItem('token')`, accept: v => !!v, timeoutMs: 30000, loginGraceMs: 6000 });
      const procs = (await findByUserDataDir(c.paths.profile)) || [];
      ev.killedPids = procs.length;
      for (const p of procs) { try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* 已退 */ } }
      return rr;
    });
    ev.killRunOk = killed.ok;
    await new Promise(r => setTimeout(r, 1500));
    ev.afterKill = scanFor(c.paths.profile, FAKE_JWT);
    await c.stop().catch(() => {});
    // 重开后仍是已登录（单点 Cookie 留在资料里）
    c = mk();
    ev.recheck = (await c.check({ reason: 'user' })).state;
    await c.stop();
    ev.pass = ev.login === 'ok' && ev.responseBody.ok && ev.featureOk && ev.featureGotToken && ev.featureShared && !ev.beforeClose.length
      && !ev.afterGraceful.length && ev.interruptedPageGotToken && !ev.beforeException.length && ev.interruptionPreserved
      && ev.cookieFilePresent && ev.killedPids > 0 && ev.killRunOk && !ev.afterKill.length && ev.recheck === 'ok';
  } catch (e) { ev.error = e.message; ev.pass = false; }
  finally {
    srv.close();
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(ev, null, 1));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(JSON.stringify({ ...ev, out }));
  process.exit(ev.pass ? 0 : 1);
}
main();
