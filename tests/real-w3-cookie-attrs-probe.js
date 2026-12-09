'use strict';
// 一次性真机探针（2026-12-09，Layer 2 审查 P0-1）：定回传 Cookie 白名单与 HttpOnly 依据。
// 无头 Edge + 全新临时资料打开门户（xGate 免密登上），经该 Edge 的调试端口（仅本探针、临时资料、跑完即删）读全部 Cookie 的属性，
// 再用 Node 直接调门户账号接口，测哪些 Cookie 组合足以认出登录态。只输出名字与属性，不输出任何 Cookie 值。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { nodeRequest, ACCOUNT_PATH } = require('../core/w3-login/http');
const DOMAIN = require('../core/company-domain').DEFAULT_DOMAIN;

const EDGE = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  .filter(Boolean).map(d => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(f => fs.existsSync(f));
const wait = ms => new Promise(r => setTimeout(r, ms));

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pend = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  return { send: (method, params = {}) => new Promise(r => { id += 1; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); }), close: () => ws.close() };
}
async function account(cookies) {
  const header = cookies.map(c => `${c.name}=${c.value}`).join('; ');
  try {
    const r = await nodeRequest({ url: `https://w3.${DOMAIN}${ACCOUNT_PATH}`, headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: header }, timeoutMs: 8000 });
    let j = null; try { j = JSON.parse(r.text); } catch { /* 非 JSON */ }
    return r.status === 200 && !!(j && j.uid);
  } catch { return false; }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3attr-'));
  const child = spawn(EDGE, ['--headless=new', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    '--disable-features=LocalNetworkAccessChecks', `https://w3.${DOMAIN}/`], { windowsHide: true, stdio: 'ignore' });
  const out = { edge: !!EDGE };
  try {
    let port = 0;
    for (let i = 0; i < 50 && !port; i += 1) { await wait(200); try { port = Number(fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { /* 还没写 */ } }
    const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const c = await cdp(ver.webSocketDebuggerUrl);
    let all = [];
    for (let i = 0; i < 30; i += 1) {
      await wait(1000);
      all = (await c.send('Storage.getCookies')).result?.cookies || [];
      if (await account(all.filter(x => x.domain.endsWith(DOMAIN)))) { out.loginAfterS = i + 1; break; }
    }
    c.close();
    const mine = all.filter(x => x.domain.endsWith(DOMAIN));
    out.cookies = mine.map(x => `${x.name}|${x.domain.replace(DOMAIN, '<d>')}|${x.path}|${x.httpOnly ? 'H' : '-'}${x.secure ? 'S' : '-'}|${x.sameSite || ''}|${x.session ? 'sess' : 'persist'}`);
    // 浏览器经 http://localhost.<域> 会带上的：整域（.<域>）、非 Secure、路径 /。
    const sendable = mine.filter(x => x.domain === '.' + DOMAIN && !x.secure && x.path === '/');
    out.sendable = sendable.map(x => x.name);
    out.okAll = await account(mine);
    out.okSendable = await account(sendable);
    const SSO = ['hwsso_login', 'hwssot3', 'login_sid'];
    out.okSso3 = await account(sendable.filter(x => SSO.includes(x.name)));
    out.okEach = Object.fromEntries(await Promise.all(SSO.map(async n => [n, await account(sendable.filter(x => x.name === n))])));
    // 去掉某一个还能不能认（只对 sendable 做留一法），找出必需项。
    out.needed = [];
    for (const x of sendable) if (!await account(sendable.filter(y => y !== x))) out.needed.push(x.name);
  } catch (e) { out.error = String(e && e.message).slice(0, 160); }
  finally {
    try { child.kill(); } catch { /* 已退出 */ }
    await wait(1500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 留给系统清 */ }
  }
  console.log(JSON.stringify(out));
})();
