'use strict';
// 真 Edge 端到端（2026-12-09，w3 三问题修复）：用被测分支里的真实启动函数跑
//   1. 管道模式（登录中心 launchPipeEdge，参数未改）：能拿到 Browser.getVersion；
//   2. 端口模式（launchHeadlessEdge，帖子/门户路线）默认参数：能起来；「公网登录页 → 本机端口」应被拦；
//   3. 端口模式带 LOGIN_PAGE_ARGS：能起来；同一请求应放行。
// 「公网登录页」= 本机局域网 IP 上的 http 页，用 --ip-address-space-overrides 标成 public（与 12-08 LNA 实验同构）。
// 全程无头、隔离资料目录，用完关掉并删除。用法：node tests/e2e-w3-login-page-args-real-edge.js [仓库目录，默认本仓库]
const path = require('path'), fs = require('fs'), os = require('os'), http = require('http');
const repo = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const { launchPipeEdge } = require(path.join(repo, 'main/w3-edge-pipe.js'));
const { launchHeadlessEdge, LOGIN_PAGE_ARGS } = require(path.join(repo, 'main/edge-headless.js'));
const { getChildLifecycle } = require(path.join(repo, 'core/child-lifecycle.js'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const report = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); };

// 优先私网段；公司电脑常是非私网段的内网地址，退而用任意非本机 IPv4（都被下面的覆盖参数标成 public）。
const v4 = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal && !/^169\.254\./.test(i.address));
const lanIp = (v4.find(i => /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(i.address)) || v4[0])?.address;
const xgate = http.createServer((req, res) => {
  res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true', 'Content-Type': 'text/plain' });
  res.end('ok');
}).listen(0, '127.0.0.1');
const page = lanIp ? http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><body>login</body></html>');
}).listen(0, lanIp) : null;

async function cdp(port) {
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(), events = [];
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method) events.push(m); };
  const send = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
  return { ver, ws, send, events };
}

function edgePolicy() {
  const out = [];
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      const r = require('child_process').execFileSync('reg', ['query', `${hive}\\SOFTWARE\\Policies\\Microsoft\\Edge`, '/v', 'LocalNetworkAccessRestrictionsEnabled'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = /REG_DWORD\s+(0x[0-9a-f]+)/i.exec(r); if (m) out.push(`${hive}=${parseInt(m[1], 16)}`);
    } catch { /* 没有这一项 */ }
  }
  return out.join(' ') || '未设置';
}

async function portMode(label, extraArgs, expectAllowed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3fix-e2e-port-'));
  const lifecycle = getChildLifecycle({ dataDir: dir });
  const origin = `http://${lanIp}:${page.address().port}`;
  const override = `--ip-address-space-overrides=${lanIp}:${page.address().port}=public`;
  let edge = null; const t0 = Date.now();
  try {
    edge = await launchHeadlessEdge({ purpose: 'w3fix-e2e', tag: 'w3fix-e2e', logger: { info() {}, warn() {} }, lifecycle, startWaitMs: 45000,
      extraArgs: [...extraArgs, override] });
    const c = await cdp(edge.port);
    const { result: { targetId } } = await c.send('Target.createTarget', { url: origin + '/' });
    const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Network.enable', {}, sessionId);
    await sleep(1500);
    const expr = `fetch('http://127.0.0.1:${xgate.address().port}/ticket').then(r => 'status ' + r.status).catch(e => 'failed: ' + e.message)`;
    const r = await c.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    await sleep(300);
    const why = c.events.filter(m => m.method === 'Network.loadingFailed').map(m => [m.params.blockedReason, m.params.corsErrorStatus?.corsError].filter(Boolean).join('/')).filter(Boolean).join('|') || '-';
    const value = r.result?.result?.value || '';
    const allowed = value === 'status 200';
    const detail = `${c.ver.Browser} 起来 ${Date.now() - t0}ms；公网登录页→本机端口：${value}；拦截原因：${why}`;
    // expectAllowed=null：只记录不判（默认参数是否被拦取决于本机 Edge 策略，公司受管电脑常已关掉这项检查）。
    if (expectAllowed === null) console.log(`INFO 端口模式 ${label}: ${allowed ? '放行' : '被拦'}；${detail}`);
    else report(`端口模式 ${label}`, allowed === expectAllowed, detail);
    c.ws.close();
  } catch (e) {
    report(`端口模式 ${label}`, false, `${e.code || ''} ${e.message}`);
  } finally {
    if (edge) await edge.close();
    await sleep(800);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  }
}

(async () => {
  const keep = setTimeout(() => { console.log('FAIL 总超时 120 秒'); process.exit(1); }, 120000);
  // 1. 管道模式
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3fix-e2e-pipe-'));
  const t0 = Date.now();
  try {
    const edge = await launchPipeEdge({ userDataDir: path.join(dir, 'profile'), visible: false, purpose: 'w3fix-e2e', lifecycle: getChildLifecycle({ dataDir: dir }) });
    const v = await edge.conn.send('Browser.getVersion', {}, 5000);
    report('管道模式（登录中心）', !!v?.result, `${v?.result?.product || '-'} ${Date.now() - t0}ms`);
    await edge.close?.();
  } catch (e) { report('管道模式（登录中心）', false, `${e.code || ''} ${e.message}`); }
  await sleep(1000);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  // 2/3. 端口模式
  if (!lanIp) console.log('SKIP 端口模式拦截对照：本机没有局域网 IPv4');
  else {
    console.log(`INFO Edge 策略 LocalNetworkAccessRestrictionsEnabled：${edgePolicy()}`);
    await portMode('默认参数（其它路线；无策略的电脑上应被拦）', [], null);
    await portMode('带 LOGIN_PAGE_ARGS（帖子/门户，应放行）', [...LOGIN_PAGE_ARGS], true);
  }
  clearTimeout(keep);
  xgate.close(); page?.close();
  const pass = results.every(Boolean);
  console.log(`RESULT ${pass ? 'ALL PASS' : 'HAS FAIL'} ${results.filter(Boolean).length}/${results.length}`);
  process.exit(pass ? 0 : 1);
})();
