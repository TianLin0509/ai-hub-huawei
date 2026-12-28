'use strict';
// w3 登录中心真机压测的公用件（2026-12-06，tests/e2e-w3-login-real.js 用）：
//   1. 假门户 + 假登录站 + 假 xGate（本机 18080）：按真实链路走「门户 → 登录站 → xGate 免密 → 单点回跳 → 门户账号接口」，
//   2. Edge 进程与可见窗口普查：区分「本次测试的 Edge」（命令行里带本次测试根目录）与「用户自己的 Edge」（只数个数，不读、不碰它的资料）；
//   3. Hub 进程树内存。
// 普查只读进程表和窗口可见性，不记命令行与窗口标题；所有子进程隐藏窗口。
const http = require('node:http'), crypto = require('node:crypto'), path = require('node:path');
const { execFile } = require('node:child_process');

const ACCOUNT_PREFIX = '/next/service/rest/my/w3account/';

function startFakeW3({ xgatePort = 18080, log = () => {} } = {}) {
  const st = { mode: 'xgate', sessions: new Set(), tickets: new Set(), hits: { portal: 0, account: 0, accountOk: 0, login: 0, xgate: 0, sso: 0 }, xgateBound: false, port: 0, down: false };
  const rnd = () => crypto.randomBytes(12).toString('hex');
  const sidOf = req => { const m = /(?:^|;\s*)w3test_sid=([a-f0-9]+)/.exec(req.headers.cookie || ''); return m && st.sessions.has(m[1]) ? m[1] : ''; };
  const portalOrigin = () => `http://w3.localhost:${st.port}`;
  const html = (res, body, code = 200) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(`<!doctype html><meta charset="utf-8"><title>w3</title><body>${body}</body>`); };
  const PWD_PAGE = '账号登录 <input type="password" autocomplete="off"> 忘记密码';
  function loginPage(res) {
    st.hits.login += 1;
    if (st.mode === 'password' || st.mode === 'intercept') return html(res, PWD_PAGE);
    if (st.mode === 'auto') {
      // 模拟用户在小窗里手动输了密码：密码框出现非空值，1.5 秒后带票据回门户
      const t = rnd(); st.tickets.add(t);
      return html(res, `账号登录 <input type="password" id="p"> 忘记密码<script>document.getElementById('p').value='x';setTimeout(()=>{location='${portalOrigin()}/sso?ticket=${t}'},1500)</script>`);
    }
    // xgate：页面先显示「正在尝试 xGate 免密登录」，去问本机 18080 要票据；拿不到（被测试钩子拦截或没装）就退成密码页
    return html(res, `<div id="m">正在尝试xGate免密登录...</div><script>
      setTimeout(()=>fetch('http://127.0.0.1:${xgatePort}/ticket',{cache:'no-store'}).then(r=>{if(!r.ok)throw 0;return r.text()})
        .then(t=>{location='${portalOrigin()}/sso?ticket='+t}).catch(()=>{document.body.innerHTML=${JSON.stringify(PWD_PAGE)}}),800)</script>`);
  }
  const handler = (req, res) => {
    const host = String(req.headers.host || '');
    const u = new URL(req.url, 'http://x');
    if (/^login\./i.test(host)) return loginPage(res);
    if (u.pathname === '/sso') {
      st.hits.sso += 1;
      const t = u.searchParams.get('ticket') || '';
      if (!st.tickets.delete(t)) return html(res, '票据无效', 400);
      const sid = rnd(); st.sessions.add(sid);
      res.writeHead(302, { 'set-cookie': `w3test_sid=${sid}; Path=/; HttpOnly`, location: '/' }); return res.end();
    }
    if (u.pathname.startsWith(ACCOUNT_PREFIX)) {
      st.hits.account += 1;
      const ok = !!sidOf(req) && st.mode !== 'intercept';
      if (ok) st.hits.accountOk += 1;
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }); return res.end(ok ? '{"uid":"e2e"}' : '{}');
    }
    st.hits.portal += 1;
    if (st.mode === 'intercept') return html(res, '访问受限：您的访问已被安全网关拦截，请联系管理员。'.repeat(3));
    if (sidOf(req)) return html(res, `<h1>门户</h1>${'门户首页内容 待办 申请 公司文件 '.repeat(20)}`);
    res.writeHead(302, { location: `http://login.localhost:${st.port}/login?redirect=${encodeURIComponent(portalOrigin() + '/')}` }); res.end();
  };
  const srv = http.createServer(handler);
  const xsrv = http.createServer((req, res) => {
    st.hits.xgate += 1;
    const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    if (req.url.startsWith('/ticket')) { const t = rnd(); st.tickets.add(t); res.writeHead(200, { ...cors, 'content-type': 'text/plain' }); return res.end(t); }
    res.writeHead(404, cors); res.end();
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      st.port = srv.address().port;
      xsrv.once('error', e => { log('fake xgate 18080 not bound: ' + e.code); resolve(api()); });
      xsrv.listen(xgatePort, '127.0.0.1', () => {
        xgatePort = xsrv.address().port;
        st.xgateBound = true;
        resolve(api());
      });
    });
  });
  function api() {
    return {
      url: `${portalOrigin()}/`, state: st,
      setMode(m) { st.mode = m; },
      expireAll() { st.sessions.clear(); },
      hits: () => ({ ...st.hits }),
      // 停服 / 恢复（网络不通）：同一端口重新监听
      async down() { if (st.down) return; st.down = true; await new Promise(r => { srv.close(() => r()); srv.closeAllConnections?.(); }); },
      async up() { if (!st.down) return; await new Promise((r, j) => { srv.once('error', j); srv.listen(st.port, '127.0.0.1', r); }); st.down = false; },
      async close() { try { srv.closeAllConnections?.(); srv.close(); } catch { /* */ } try { xsrv.closeAllConnections?.(); xsrv.close(); } catch { /* */ } },
    };
  }
}

// ---------------------------------------------------------------- 进程与窗口普查（只读）
const PS_CENSUS = String.raw`
$ErrorActionPreference='SilentlyContinue'
if (-not ('W3RtWin3' -as [type])) { Add-Type @"
using System;using System.Runtime.InteropServices;using System.Collections.Generic;
public class W3RtWin3{
[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h,System.Text.StringBuilder s,int n); public delegate bool CB(IntPtr h,IntPtr l);
[StructLayout(LayoutKind.Sequential)] public struct Rect { public int L,T,R,B; }
[DllImport("user32.dll")] public static extern bool EnumWindows(CB cb,IntPtr l);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
[DllImport("user32.dll")] public static extern int GetSystemMetrics(int n);
[DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h,int a,out int v,int size);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
public static List<string> Visible(){
  var r=new List<string>();
  int left=GetSystemMetrics(76), top=GetSystemMetrics(77), right=left+GetSystemMetrics(78), bottom=top+GetSystemMetrics(79);
  EnumWindows((h,l)=>{
    int cloaked; Rect box;
    if(IsWindowVisible(h) && !IsIconic(h) && (DwmGetWindowAttribute(h,14,out cloaked,4)!=0 || cloaked==0)
      && GetWindowRect(h,out box) && box.R>box.L && box.B>box.T && box.L<right && box.R>left && box.T<bottom && box.B>top){
      uint p;GetWindowThreadProcessId(h,out p);var sb=new System.Text.StringBuilder(64);GetClassName(h,sb,64);r.Add(p+"|"+sb.ToString()+"|"+(box.R-box.L)+"|"+(box.B-box.T));
    }
    return true;
  },IntPtr.Zero);
  return r;
}}
"@ }
$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize
$e = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -Property ProcessId,CommandLine
$m = $env:W3_RT_PROFILE_MARKER
$edges = @($e | ForEach-Object {
  $cmd = ([string]$_.CommandLine).Replace('\','/').ToLowerInvariant()
  @{ p=$_.ProcessId; own=([bool]$m -and $cmd.Contains($m)); root=($cmd -notmatch '--type='); user=($cmd -notmatch '--user-data-dir=' -or $cmd -match 'microsoft/edge/user data') }
})
$vis = [W3RtWin3]::Visible()
@{ procs = @($all | ForEach-Object { @{ p=$_.ProcessId; pp=$_.ParentProcessId; n=$_.Name; ws=$_.WorkingSetSize } }); edges=$edges; vis = @($vis) } | ConvertTo-Json -Compress -Depth 4
`;
function runPs(script, timeoutMs = 60000, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, encoding: 'utf8', env: { ...process.env, ...extraEnv } },
      (err, out) => (err && !out ? reject(err) : resolve(out)));
  });
}
const norm = s => String(s || '').toLowerCase().replace(/\\/g, '/');
// marker：本次测试根目录（命令行里含它的 Edge 算「本次测试的」）；hubPid：统计 Hub 进程树内存。
async function census({ marker = '', hubPid = 0 } = {}) {
  const raw = JSON.parse(await runPs(PS_CENSUS, 60000, { W3_RT_PROFILE_MARKER: norm(marker) }) || '{}');
  const procs = (raw.procs || []).map(x => ({ pid: x.p, ppid: x.pp, name: String(x.n || '').toLowerCase(), ws: Number(x.ws) || 0 }));
  // 窗口行：pid|类名|宽|高（不取标题）；小于 50x50 的算幽灵窗口（不是用户能看到的弹窗）
  const rows = (raw.vis || []).map(x => { const [pid, cls, w, hgt] = String(x).split('|'); return { pid: Number(pid), cls, w: Number(w), h: Number(hgt) }; });
  // 输入法（QQ 拼音、搜狗、微软 IME 等）会把状态小窗挂到获得焦点的进程上，不是浏览器弹窗，不计入
  const IME = /IME|TSF|Pinyin|SogouPY|SoPY|MSCTF|Baidu.*IM/i;
  const vis = new Set(rows.filter(r => r.w >= 50 && r.h >= 50 && !IME.test(r.cls)).map(r => r.pid));
  const edges = raw.edges || [];
  const ours = edges.filter(p => p.own);
  // 用户自己的 Edge：没有 --user-data-dir，或 user-data-dir 是系统默认的 Edge 资料目录；别的测试/工具起的临时 Edge 不算
  const userEdges = edges.filter(p => !p.own && p.user);
  let hubMem = 0, hubProcs = 0;
  if (hubPid) {
    const set = new Set([hubPid]); let grew = true;
    while (grew) { grew = false; for (const p of procs) if (!set.has(p.pid) && set.has(p.ppid)) { set.add(p.pid); grew = true; } }
    for (const p of procs) if (set.has(p.pid) && p.name !== 'msedge.exe') { hubMem += p.ws; hubProcs += 1; }
  }
  const ourRoot = ours.filter(p => p.root);
  return {
    ourEdge: ours.length, ourEdgeRootPids: ourRoot.map(p => p.p), ourEdgeVisibleWindows: ours.filter(p => vis.has(p.p)).length,
    ourEdgeWindows: rows.filter(r => ours.some(p => p.p === r.pid)).slice(0, 4).map(r => `${r.cls}:${r.w}x${r.h}`),
    userEdge: userEdges.length, userEdgePids: userEdges.map(p => p.p), userEdgeVisibleWindows: userEdges.filter(p => vis.has(p.p)).length,
    hubMemMB: Math.round(hubMem / 1048576), hubProcs,
  };
}

// 只结束一个确切的 PID（本次测试自己起的 Edge 主进程），不按名字、不带 /T。force=false 时发关窗消息（等同用户点 ×）。
function killPid(pid, { force = true } = {}) {
  return new Promise(resolve => execFile('taskkill', [...(force ? ['/F'] : []), '/PID', String(pid)], { windowsHide: true, timeout: 20000 }, err => resolve(!err)));
}

// 资料目录里有没有 JWT 形态的串（只回命中文件数，不回内容）
function scanJwt(dir) {
  const fs = require('node:fs');
  const RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/;
  let hits = 0, files = 0;
  const walk = d => {
    let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else { files += 1; try { const s = fs.statSync(f); if (s.size < 16 * 1048576 && RE.test(fs.readFileSync(f).toString('latin1'))) hits += 1; } catch { /* 占用跳过 */ } }
    }
  };
  walk(dir);
  return { files, hits };
}

module.exports = { startFakeW3, census, killPid, scanJwt, runPs, ACCOUNT_PREFIX };
