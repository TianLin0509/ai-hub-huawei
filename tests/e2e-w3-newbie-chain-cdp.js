'use strict';
//   A 全新用户选「写代码、干活」→ 领免费模型一行先判「还没登录 w3」→ 出「登录 w3 并继续领取」→ 点它：行内显示「请在弹出的 w3 登录小窗里登录」和已用秒数、有「取消」
//     → 假门户改成已登录 → 主进程登上后自动接着领 key → 这一行打勾，gateway.json 真写盘（key 加密存，不出现明文）
//   B 再开一个全新实例：点「登录 w3 并继续领取」后点「取消」→ 这一行落终态，给回「登录 w3 并继续领取」，不留永远的「正在…」
//   全程：1440×900 准备页一屏放下、无渲染报错；诊断文件只有白名单字段。
// 日常浏览器那一步要求门户在 w3.<域>（本机假门户是 127.0.0.1，按设计不启用），由单测与绿区真机覆盖。
// 用法：node tests/e2e-w3-newbie-chain-cdp.js [--out <截图目录>]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const out = path.resolve(arg('--out', process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'w3-newbie-chain-' + Date.now())));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

function fakeServer() {
  const st = { mode: 'login', models: 0 };
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/models')) { st.models += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }, { id: 'glm-5.3-flash' }] })); return; }
    if (req.url.startsWith('/v1/')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
    if (req.url.startsWith('/next/service/rest/my/w3account/')) { res.writeHead(st.mode === 'login' ? 401 : 200, { 'content-type': 'application/json' }); res.end(st.mode === 'login' ? '{}' : '{"uid":"e2e"}'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // 登录页每秒自刷新：模拟用户在小窗里登好后页面跳到门户（假门户切成已登录后下一次刷新就是门户首页）。
    if (st.mode === 'login') res.end('<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="1"><title>登录</title><body>账号登录 <input type="password"> 忘记密码</body>');
    else res.end(`<!doctype html><meta charset="utf-8"><title>门户</title><body>${'门户首页内容 '.repeat(30)}</body>`);
  });
  return { srv, st };
}

async function open(label, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3chain-e2e-')), data = path.join(dir, 'data'), home = path.join(dir, 'home');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const base = `http://127.0.0.1:${port}/`;
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, windowMode: 'hidden', extraEnv: {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'), PATH: `${system};${path.dirname(process.execPath)}`,
    AI_HUB_FIRST_RUN_PREP: '1', AI_HUB_ONBOARDING: '1',
    CLAUDE_HUB_W3_URL: base, AI_HUB_W3_TEST_LOGIN_HEADLESS: '1', AI_HUB_W3_TEST_BLOCK_XGATE: '1', AI_HUB_TEST_FREE_CLAIM_GATEWAY: base + 'v1',
    CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  } });
  const cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
  const errors = [];
  cdp.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* */ } });
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const until = async (expr, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(150); } throw new Error('等待超时：' + what + ' · 当前行：' + await keyRow(cdp).catch(() => '')); };
  return { dir, data, hub, cdp, until, errors };
}
const keyRow = cdp => cdp.eval(`document.querySelector('#onboarding [data-ob-row="key"]')?.innerText || ''`);
const fixBtn = (act) => `document.querySelector('#onboarding [data-ob-row="key"] [data-ob-fix="${act}"]')`;
const click = (cdp, expr) => cdp.eval(`(() => { const el = ${expr}; if (!el) return false; el.click(); return true; })()`);
const scrollFree = `(() => { const c = document.querySelector('#onboarding .fr-card'); if (!c) return true; return c.scrollHeight <= c.clientHeight + 1 && c.getBoundingClientRect().bottom <= innerHeight; })()`;
// 运行组件安装要连内源：只把 cli-tools 换成「已装好」，领 key 与 w3 登录全部走真实主进程。
const STUB_TOOLS = `(() => { const { ipcRenderer } = require('electron'); if (ipcRenderer.__chainStub) return true; ipcRenderer.__chainStub = true;
  const orig = ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke = async (ch, ...a) => ch === 'cli-tools:state' ? { available: true, tools: {} } : ch === 'cli-tools:install' ? { ok: true } : orig(ch, ...a);
  return true; })()`;
async function shot(cdp, name) {
  await sleep(400);
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, name), Buffer.from((r.result || r).data, 'base64'));
  console.log('shot', name);
}
async function toNeedsLogin(s) {
  await s.until('!!document.querySelector("#onboarding .ob-tile")', '出题');
  assert.equal(await s.cdp.eval(STUB_TOOLS), true);
  await click(s.cdp, `document.querySelector('[data-ob-pick="agent"]')`);
  await s.until(`!!${fixBtn('w3-claim')}`, '领 key 判没登录后出「登录 w3 并继续领取」', 60000);
}

async function scenarioLoginAndClaim(port, st) {
  st.mode = 'login';
  const s = await open('w3chain-a', port);
  try {
    await toNeedsLogin(s);
    assert.equal(await s.cdp.eval(`${fixBtn('w3-claim')}.textContent`), '登录 w3 并继续领取');
    await shot(s.cdp, '01-领key-还没登录w3.png');
    const t0 = Date.now();
    await click(s.cdp, fixBtn('w3-claim'));
    await s.until(`/请在弹出的 w3 登录小窗里登录/.test(document.querySelector('#onboarding [data-ob-row="key"]')?.innerText || '')`, '行内显示当前这一步', 30000);
    await s.until(`/已用 [1-9]/.test(document.querySelector('#onboarding [data-ob-row="key"] .ob-r')?.textContent || '')`, '已用秒数在走', 10000);
    assert.equal(await s.cdp.eval(`!!${fixBtn('w3-cancel')}`), true, '进行中可取消');
    assert.equal(await s.cdp.eval(scrollFree), true, '准备页一屏放下');
    await shot(s.cdp, '02-登录中-第几步与取消.png');
    st.mode = 'ok';
    await s.until(`/已登录 w3 并领到免费模型/.test(document.querySelector('#onboarding [data-ob-row="key"]')?.innerText || '') || !document.querySelector('#onboarding')`, '登上后自动领到 key', 120000);
    const took = Math.round((Date.now() - t0) / 1000);
    if (await s.cdp.eval(`!!document.querySelector('#onboarding')`)) await shot(s.cdp, '03-登上后自动领到key.png');
    const gw = JSON.parse(fs.readFileSync(path.join(s.data, 'api-gateway', 'gateway.json'), 'utf8'));
    const raw = JSON.stringify(gw);
    assert.ok(gw.encryptedKey || gw.keyEnc || /key/i.test(Object.keys(gw).join(',')), 'gateway.json 写了 key');
    assert.ok(!raw.includes('e2e0fake0free0key'), 'key 不以明文落盘');
    assert.ok(st.models >= 1, '保存时用假网关验证过 key');
    const diag = JSON.parse(fs.readFileSync(path.join(s.data, 'w3-login', 'chain-diag.json'), 'utf8')).entries;
    const last = diag[diag.length - 1];
    console.log('诊断：', JSON.stringify(last));
    assert.deepEqual([last.source, last.outcome, last.claimCode], ['onboarding', 'ok', 'ok']);
    assert.ok(!/127\.0\.0\.1|e2e0fake|uid/.test(JSON.stringify(diag)), '诊断不含网址、key、账号');
    assert.deepEqual(s.errors, [], '无渲染报错');
    console.log(`A 通过：点「登录 w3 并继续领取」到领到 key 共 ${took} 秒（含等假门户切成已登录）`);
  } finally { await gracefulQuit(s.hub).catch(() => {}); fs.rmSync(s.dir, { recursive: true, force: true }); }
}

async function scenarioCancel(port, st) {
  st.mode = 'login';
  const s = await open('w3chain-b', port);
  try {
    await toNeedsLogin(s);
    await click(s.cdp, fixBtn('w3-claim'));
    await s.until(`!!${fixBtn('w3-cancel')}`, '出现取消', 30000);
    const t0 = Date.now();
    await click(s.cdp, fixBtn('w3-cancel'));
    await s.until(`/正在取消/.test(document.querySelector('#onboarding [data-ob-row="key"]')?.innerText || '')`, '点取消后 1 秒内显示「正在取消」', 1000);
    console.log(`点取消到出现「正在取消」 ${Date.now() - t0} 毫秒`);
    await s.until(`!!${fixBtn('w3-claim')}`, '取消后落终态并给回主按钮', 30000);
    const row = await keyRow(s.cdp);
    console.log('取消后这一行：', row.replace(/\s+/g, ' '));
    assert.ok(!/正在/.test(row.split('\n')[0] || ''), '不留「正在…」');
    await shot(s.cdp, '04-取消后-给回主按钮.png');
    assert.deepEqual(s.errors, [], '无渲染报错');
    console.log(`B 通过：点取消到落终态 ${Math.round((Date.now() - t0) / 100) / 10} 秒`);
  } finally { await gracefulQuit(s.hub).catch(() => {}); fs.rmSync(s.dir, { recursive: true, force: true }); }
}

(async () => {
  const { srv, st } = fakeServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  let code = 0;
  try {
    await scenarioLoginAndClaim(port, st);
    await scenarioCancel(port, st);
    console.log('ALL PASS · 截图目录 ' + out);
  } catch (e) { code = 1; console.error('FAIL', e && e.stack || e); }
  finally { srv.close(); }
  process.exit(code);
})();
