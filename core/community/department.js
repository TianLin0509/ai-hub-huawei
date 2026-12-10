'use strict';
// 本机部门（2026-12-10，社区「全站动态」的部门分布）：从公司域账号（AD）的 department 字段读，
// 形如「Alpha Design Dept, XY(Demo BG)」。不依赖 WeLink、不用登录，约 1 秒。
// 缓存在 <数据目录>/community/department.json：{ d: 上次查成的日子（北京时间）, dpt: 原文或空, failAt, fails }。
// 查成（含域里确实没填部门）：当天不再查。查询失败（不在域里、域控连不上、超时）：保留上一次查到的部门，3 小时后再试，一天最多试 3 次（复审 P2-5）。
// 查不到就不带部门，不报错。PowerShell 用系统绝对路径、隐藏窗口（windowsHide + -WindowStyle Hidden），15 秒超时，Hub 退出时结束在跑的查询。
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { beijingDateKey } = require('../beijing-time');
const { cleanDept } = require('./schema');
const { writeFileAtomic } = require('../atomic-write');

const TIMEOUT_MS = 15000;
const RETRY_MS = 3 * 60 * 60 * 1000;
const MAX_FAILS_PER_DAY = 3;
// $env:USERNAME 只拿来拼 LDAP 过滤条件：先去掉过滤条件里的特殊字符（工号里本来没有），为空就直接退出；只取 department 一个字段。
const PS_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  "$u=($env:USERNAME -replace '[\\\\*()]','')",
  'if(-not $u){exit 3}',
  '$s=[adsisearcher]"(samaccountname=$u)"',
  "[void]$s.PropertiesToLoad.Add('department')",
  '$s.ClientTimeout=[TimeSpan]::FromSeconds(10)',
  '$r=$s.FindOne()',
  "if($r -and $r.Properties['department'].Count){[string]$r.Properties['department'][0]}",
].join(';');

// 返回 { ok: true, dpt } 表示查成（dpt 可能为空：域里没填部门）；{ ok: false } 表示这次没查成。
function queryDepartmentPowerShell({ timeoutMs = TIMEOUT_MS, track = () => {} } = {}) {
  return new Promise(resolve => {
    try {
      const { windowsPowerShellPath } = require('../windows-powershell');
      const child = execFile(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
        { windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 64 * 1024 },
        (error, stdout) => { process.removeListener('exit', killOnExit); track(null); resolve(error ? { ok: false } : { ok: true, dpt: String(stdout || '').trim() }); });
      // Hub 进程退出时一并结束查询（main.js 退出流程不经过社区服务的 stop）。
      const killOnExit = () => { try { child.kill(); } catch { /* 已经退出 */ } };
      process.once('exit', killOnExit);
      track(child);
    } catch { resolve({ ok: false }); }
  });
}

function createDepartmentProbe({ file, now = Date.now, query = queryDepartmentPowerShell, platform = process.platform, logger = console } = {}) {
  let cache = null, running = null, child = null;
  const load = () => {
    if (cache) return cache;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache = { d: typeof raw.d === 'string' ? raw.d : '', dpt: cleanDept(raw.dpt), failAt: Number(raw.failAt) || 0, fails: Number(raw.fails) || 0, failDay: typeof raw.failDay === 'string' ? raw.failDay : '' };
    } catch { cache = { d: '', dpt: '', failAt: 0, fails: 0, failDay: '' }; }
    return cache;
  };
  const save = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); writeFileAtomic(fs, file, JSON.stringify(cache)); } catch (e) { logger.warn?.('[community] 部门缓存保存失败：', e.message); } };
  // 要不要再查：今天已查成就不查；今天失败过 3 次、或上次失败不到 3 小时也不查。
  const due = () => {
    const c = load(), day = beijingDateKey(now());
    if (c.d === day) return false;
    if (c.failDay === day && (c.fails >= MAX_FAILS_PER_DAY || now() - c.failAt < RETRY_MS)) return false;
    return true;
  };
  function refresh() {
    if (running) return running;
    if (platform !== 'win32' || !due()) return Promise.resolve(load().dpt);
    running = (async () => {
      const day = beijingDateKey(now());
      let r;
      try { r = await query({ track: c => { child = c; } }); } catch { r = { ok: false }; }
      const c = load();
      if (r && r.ok) cache = { d: day, dpt: cleanDept(r.dpt), failAt: 0, fails: 0, failDay: '' };
      // 没查成：保留上一次查到的部门，只记下失败次数与时间。
      else cache = { ...c, failAt: now(), fails: c.failDay === day ? c.fails + 1 : 1, failDay: day };
      save();
      return cache.dpt;
    })().finally(() => { running = null; child = null; });
    return running;
  }
  return {
    // 立即返回缓存（可能是前几天查到的，部门很少变）；到了该查的时候在后台查一次，下一次心跳带上新值。
    get() { const dpt = load().dpt; if (platform === 'win32' && due()) void refresh().catch(() => {}); return dpt; },
    refresh,
    // Hub 退出 / 社区停用时结束在跑的查询，不拖住退出。
    stop() { try { child?.kill?.(); } catch { /* 已经退出 */ } child = null; },
    file,
  };
}

module.exports = { createDepartmentProbe, queryDepartmentPowerShell, PS_SCRIPT };
