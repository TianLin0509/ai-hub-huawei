'use strict';
// 内置窗口登录 实现前实测探针（2026-12-09，设计稿 v2 §5，负责人 #52 同意）：只在测试脚本里、隔离的临时分区里做，不进产品，结束清理。
// 用法（在公司电脑上）：electron tests/real-w3-electron-lna-probe.js --mode=session|global|global-wl
//   session   ：不加任何启动开关；A = 什么都不放行（对照）；B = 只放行本机证书、权限一律拒并记录；C = 再对登录站放行本机网络类权限
//   global    ：启动开关 --disable-features=LocalNetworkAccessChecks（+ 本机证书放行）
//   global-wl ：global 再加 --auth-server-whitelist=*.<公司域>
// 每种情况：隐藏窗口（show:false）打开门户，主进程每 2 秒用本分区查一次门户账号接口，40 秒内拿到 uid 即「免密登上」。
// 另测证书边界：同分区 https://localhost:8443 必须失败，https://localhost:18080 应能连上。
// 只输出一行小 JSON（成功次数、耗时、对本机端口请求的状态码/错误码、被问到的权限名），不含 Cookie 或账号。
const { app, BrowserWindow, session } = require('electron');
const DOMAIN = require('../core/company-domain').DEFAULT_DOMAIN;
const fs = require('fs');
const os = require('os');
const path = require('path');

const mode = (process.argv.find(a => a.startsWith('--mode=')) || '--mode=session').slice(7);
const runs = Number((process.argv.find(a => a.startsWith('--runs=')) || '--runs=2').slice(7)) || 2;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w3lna-'));
app.setPath('userData', tmp);
if (mode.startsWith('global')) app.commandLine.appendSwitch('disable-features', 'LocalNetworkAccessChecks');
if (mode === 'global-wl') app.commandLine.appendSwitch('auth-server-whitelist', `*.${DOMAIN}`);
app.on('window-all-closed', () => { /* 由脚本自己退出 */ });

const PORTAL = `https://w3.${DOMAIN}/`;
const ACCOUNT = `https://w3.${DOMAIN}/next/service/rest/my/w3account/v1/account/zh?profile=1&version=1&usergroup=1`;
const LOCAL = ['*://localhost/*', '*://127.0.0.1/*']; // [::1] 写法 Electron 不认（Can't find filter element）
const delay = ms => new Promise(r => setTimeout(r, ms));
const isLoop = h => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(h).toLowerCase());
const NET_PERM = /local|loopback|private/i;

function guard(ses, { grant, cert }) {
  const asked = new Set();
  ses.setPermissionRequestHandler((_wc, perm, cb, details) => {
    asked.add(perm);
    cb(!!grant && NET_PERM.test(perm) && String(details?.requestingUrl || '').startsWith(`https://login.${DOMAIN}/`));
  });
  ses.setPermissionCheckHandler((_wc, perm, origin) => {
    asked.add('chk:' + perm);
    return !!grant && NET_PERM.test(perm) && String(origin || '').startsWith(`https://login.${DOMAIN}`);
  });
  if (cert) ses.setCertificateVerifyProc((req, cb) => cb(isLoop(req.hostname) ? 0 : -3));
  const local = [];
  ses.webRequest.onBeforeRequest({ urls: LOCAL }, (d, cb) => {
    let port = 0; try { port = Number(new URL(d.url).port); } catch { /* 无端口 */ }
    const ok = port === 18080 || port === 63735;
    if (!ok) local.push(`${port}:cancel`);
    cb({ cancel: !ok });
  });
  ses.webRequest.onCompleted({ urls: LOCAL }, d => { try { local.push(`${new URL(d.url).port}:${d.statusCode}`); } catch { /* 忽略 */ } });
  ses.webRequest.onErrorOccurred({ urls: LOCAL }, d => { try { local.push(`${new URL(d.url).port}:${String(d.error).replace('net::', '')}`); } catch { /* 忽略 */ } });
  return { asked, local };
}

async function loginOnce(name, opts) {
  const part = `w3probe-${name}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`; // 非 persist：只在内存
  const ses = session.fromPartition(part);
  const g = guard(ses, opts);
  const win = new BrowserWindow({ show: false, width: 520, height: 760, webPreferences: { partition: part, sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const t0 = Date.now();
  win.loadURL(PORTAL).catch(() => {});
  let ok = false, last = '';
  while (Date.now() - t0 < 40000) {
    await delay(2000);
    try {
      const r = await ses.fetch(ACCOUNT, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, redirect: 'manual' });
      last = String(r.status);
      if (r.status === 200) { const j = await r.json().catch(() => null); if (j && j.uid) { ok = true; break; } }
    } catch (e) { last = String(e && e.message || e).slice(0, 30); }
  }
  let host = '';
  try { host = new URL(win.webContents.getURL()).host; } catch { /* 空 */ }
  const ms = Date.now() - t0;
  win.destroy();
  await ses.clearStorageData().catch(() => {});
  return { ok, ms, last, host, local: [...new Set(g.local)].slice(0, 6), asked: [...g.asked].slice(0, 6) };
}

async function certBoundary() {
  const part = `w3probe-cert-${Date.now()}`;
  const ses = session.fromPartition(part);
  guard(ses, { grant: false, cert: true });
  const one = async url => { try { const r = await ses.fetch(url, { method: 'GET' }); return String(r.status); } catch (e) { return String(e && e.message || e).replace(/^net::/, '').slice(0, 40); } };
  const out = { p8443: await one('https://localhost:8443/'), p18080: await one('https://localhost:18080/') };
  await ses.clearStorageData().catch(() => {});
  return out;
}

app.whenReady().then(async () => {
  const out = { mode, electron: process.versions.electron, chrome: process.versions.chrome, cases: {} };
  const cases = mode === 'session'
    ? [['A', { grant: false, cert: false }], ['B', { grant: false, cert: true }], ['C', { grant: true, cert: true }]]
    : [['G', { grant: false, cert: true }]];
  for (const [name, opts] of cases) {
    const rs = [];
    for (let i = 0; i < runs; i += 1) rs.push(await loginOnce(name, opts));
    out.cases[name] = { ok: `${rs.filter(r => r.ok).length}/${runs}`, ms: rs.map(r => r.ms), last: rs.map(r => r.last), host: rs[rs.length - 1].host,
      local: [...new Set(rs.flatMap(r => r.local))].slice(0, 6), asked: [...new Set(rs.flatMap(r => r.asked))].slice(0, 6) };
  }
  if (mode === 'session') out.cert = await certBoundary();
  console.log(JSON.stringify(out));
}).catch(e => console.log(JSON.stringify({ mode, fatal: String(e && e.message).slice(0, 200) })))
  .finally(() => { setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 留给系统清 */ } app.exit(0); }, 500); });
