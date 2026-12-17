'use strict';
// 会议共享窗口的「防录屏」识别（2026-12-17）。
//
// 起因：加密会议（会议发起人开了防截屏）时，云会议（CloudMeeting）窗口被会议软件设了系统级的防录屏
// （SetWindowDisplayAffinity = WDA_EXCLUDEFROMCAPTURE，读回 0x11）。这样的窗口缩略图是空的、按窗口共享时打开设备报「读不到」。
// 这是公司的安全控制，Hub 不绕过；12-17 定（B）：认出会议窗口开了防录屏（加密会议）就一律不录（画面和声音都不录），只提示一句。
//
// 做法：起一个隐藏的 PowerShell，一次列出所有设了显示保护（affinity ≠ 0）的顶层窗口句柄。和取窗口列表的小进程并行跑，
// 不拉长「刷新」的时间；失败、超时（6 秒）或不是 Windows 时当作「都没保护」，界面与原来一致，不会更差。
const { spawn } = require('node:child_process');

const WDA_NONE = 0;
const TIMEOUT_MS = 6000;

// C# 里枚举顶层窗口（PowerShell 脚本块做回调太慢）；只输出数字，不读窗口内容。
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "Add-Type -TypeDefinition @'",
  'using System; using System.Runtime.InteropServices; using System.Text;',
  'namespace HubMeetingProtect {',
  '  public static class W {',
  '    delegate bool EnumProc(IntPtr h, IntPtr l);',
  '    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);',
  '    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
  '    [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr h, out uint a);',
  '    public static string List() {',
  '      var sb = new StringBuilder();',
  '      EnumWindows((h, l) => { if (!IsWindowVisible(h)) return true; uint a; bool ok = GetWindowDisplayAffinity(h, out a); if (ok && a == 0) return true; var t = new StringBuilder(256); GetWindowText(h, t, 256); sb.Append(h.ToInt64()).Append(\'=\').Append(ok ? a.ToString() : "F").Append(\'=\').Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(t.ToString()))).Append(\' \'); return true; }, IntPtr.Zero);',
  '      return sb.ToString().Trim(); } } }',
  "'@",
  "Write-Output ('HUBPROTECT ' + [HubMeetingProtect.W]::List())",
].join('\n');

const encode = script => Buffer.from(script, 'utf16le').toString('base64');

// 'window:<句柄>:0' → '<句柄>'；屏幕或认不出的编号返回 ''。
function hwndOf(sourceId) {
  const m = /^window:(\d+):/.exec(String(sourceId || ''));
  return m ? m[1] : '';
}

// 每项「句柄=保护值=窗口标题(base64)」；标题只用来认出是不是会议窗口（列表里还没有的新会议窗口也能认出）。
function parseOutput(text) {
  const line = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('HUBPROTECT')).pop();
  const map = new Map();
  if (!line) return null; // 没给出结果：当作读失败
  map.titles = new Map(); map.failed = new Set(); // failed：系统没读出保护值的窗口（不能当成「没保护」）
  for (const part of line.slice('HUBPROTECT'.length).trim().split(/\s+/)) {
    const m = /^(\d+)=(\d+|F)(?:=([A-Za-z0-9+/=]*))?$/.exec(part);
    if (!m) continue;
    if (m[3] !== undefined) { try { map.titles.set(m[1], Buffer.from(m[3], 'base64').toString('utf8')); } catch { /* 标题读不出不影响打标 */ } }
    if (m[2] === 'F') { map.failed.add(m[1]); continue; }
    if (Number(m[2]) === WDA_NONE) continue;
    map.set(m[1], Number(m[2]));
  }
  return map;
}
// 现在有没有开了防录屏的会议窗口（按窗口标题，与会议页「推荐」同一套规则）。
// 返回 true 有、false 明确没有、null 说不准（有会议窗口没读出保护值）。
function hasProtectedMeeting(map, meetingRank = require('../../renderer/meeting-source-pick').meetingRank) {
  let unsure = false;
  for (const [h, title] of (map && map.titles) || []) {
    if (meetingRank(title) >= 2) continue;
    if (map.get(h)) return true;
    if (map.failed && map.failed.has(h)) unsure = true;
  }
  return unsure ? null : false;
}

// 返回 Map<句柄字符串, affinity>；任何失败都返回空 Map（不抛），并在 error 里给原因供日志用。
function readProtectedWindows({ platform = process.platform, spawnFn = spawn, timeoutMs = TIMEOUT_MS } = {}) {
  if (platform !== 'win32') return Promise.resolve({ map: new Map(), error: '' });
  return new Promise(resolve => {
    let child, out = '', settled = false, timer;
    const done = (map, error = '') => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (error && child && child.exitCode == null) { try { child.kill(); } catch { /* 已退出 */ } }
      resolve({ map: map || new Map(), error });
    };
    try {
      child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encode(SCRIPT)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (error) { done(null, String(error && error.message || error)); return; }
    timer = setTimeout(() => done(null, `超过 ${Math.round(timeoutMs / 1000)} 秒没有结果`), timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', chunk => { out += chunk; if (out.length > 1024 * 1024) done(null, '输出过大'); });
    child.on('error', error => done(null, String(error && error.message || error)));
    child.on('close', code => {
      const map = code === 0 ? parseOutput(out) : null; // 异常退出时不采信部分输出
      done(map, map ? '' : `进程退出（${code}），没有给出结果`);
    });
  });
}

// 逐个窗口直接查（开始前复核用，一个进程查完）：返回 Map<句柄, { affinity } | { error }>。
// 只有系统明确读回才算数；窗口不在了、读失败都给 error（「核不出来」），由页面按原标记处理。
function windowsScript(hwnds) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Namespace HubMeetingProtect -Name One -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool IsWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool GetWindowDisplayAffinity(IntPtr h, out uint a);'",
    `foreach ($n in @(${hwnds.join(',')})) {`,
    "  $h = [IntPtr][long]$n; $a = [uint32]0",
    "  if (-not [HubMeetingProtect.One]::IsWindow($h)) { Write-Output ('HUBONE ' + $n + ' gone') }",
    "  elseif ([HubMeetingProtect.One]::GetWindowDisplayAffinity($h, [ref]$a)) { Write-Output ('HUBONE ' + $n + ' ' + $a) }",
    "  else { Write-Output ('HUBONE ' + $n + ' fail') }",
    '}',
  ].join('\n');
}
function readWindowsAffinity(hwnds, { platform = process.platform, spawnFn = spawn, timeoutMs = TIMEOUT_MS } = {}) {
  const ids = [...new Set((Array.isArray(hwnds) ? hwnds : []).map(String))].filter(h => /^\d{1,20}$/.test(h)).slice(0, 50); // 只接受数字，拼不进命令
  const all = err => new Map(ids.map(h => [h, { error: err }]));
  if (!ids.length) return Promise.resolve(new Map());
  if (platform !== 'win32') return Promise.resolve(new Map(ids.map(h => [h, { affinity: WDA_NONE }])));
  return new Promise(resolve => {
    let child, out = '', settled = false, timer;
    const done = (r, failed) => { if (settled) return; settled = true; clearTimeout(timer); if (failed && child && child.exitCode == null) { try { child.kill(); } catch { /* 已退出 */ } } resolve(r); };
    try { child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encode(windowsScript(ids))], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch (error) { done(all(String(error && error.message || error)), true); return; }
    timer = setTimeout(() => done(all(`超过 ${Math.round(timeoutMs / 1000)} 秒没有结果`), true), timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', chunk => { out += chunk; if (out.length > 64 * 1024) done(all('输出过大'), true); });
    child.on('error', error => done(all(String(error && error.message || error)), true));
    child.on('close', code => {
      if (code !== 0) { done(all(`进程退出（${code}），没有给出结果`)); return; }
      const map = all('没有给出这个窗口的结果');
      for (const m of out.matchAll(/HUBONE (\d+) (\d+|gone|fail)/g)) {
        if (!map.has(m[1])) continue;
        map.set(m[1], /^\d+$/.test(m[2]) ? { affinity: Number(m[2]) } : { error: m[2] === 'gone' ? '窗口已经不在了' : '系统没读出这个窗口的保护状态' });
      }
      done(map);
    });
  });
}

// 给窗口列表打标：被防录屏的窗口加 protected: true（屏幕不打标）。不改原数组。
function markProtected(sources, map) {
  return (Array.isArray(sources) ? sources : []).map(s => {
    const h = hwndOf(s && s.id);
    return h && map && map.has(h) ? { ...s, protected: true } : s;
  });
}

module.exports = { SCRIPT, hwndOf, parseOutput, hasProtectedMeeting, readProtectedWindows, readWindowsAffinity, windowsScript, markProtected };
