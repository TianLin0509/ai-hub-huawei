'use strict';
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid,0); return true; }
  catch(error) {if(error.code==='ESRCH')return false;if(error.code==='EPERM')return true;throw error;}
}
// 这一步在 Windows 上只能靠同步 spawn 一次 powershell（wmic 在 Win11 26200 已被
// 移除，实测 ENOENT），2026-09-22 实测 342~688 ms —— 而且它跑在 Electron 主进程
// 上，这段时间整个界面不响应。
//
// 一次「打开被中断的原生会话」最坏会对同一批 PID 问六次：claude 的 _start 两次
// （ownerPid / childPid）、claimThread 两次（hub_pid / server_pid）、
// session-open-ownership 两次（pid / server_pid），而且后两处还在 SQLite 的
// BEGIN IMMEDIATE 事务里。进程的启动时间是不会变的，所以这里按 PID 记住刚问到
// 的结果，把那六次压回两次。
//
// TTL 只为一件事存在：不跨越 PID 回收。Windows 会重用 PID 号，缓存太久可能把新
// 进程的身份当成旧的。真撞上时结论偏向「旧 writer 还活着」→ 拒绝接管，这是安全
// 的方向（宁可让人手动确认，也不抢别人的写入权）。注入 readStartedAt 的调用方
// （测试）不经过这里，所以不会被缓存影响。
// 2026-12-04 起 3 秒放宽到 15 秒：现在是「入口先异步查好、紧接着同步核对」，忙机器上两步之间可能隔几秒；
// 15 秒内同一 PID 号先死再被新进程复用极少见，真撞上仍偏向上面那个安全方向（matches 另外还核对存活）。
const BIRTH_TTL_MS = 15000;
const births = new Map();
// 主线程不再同步等子进程（2026-12-04，低配实测：换页时一次同步 powershell 冷启动拖满 5 秒超时，主进程整段卡住）。
// startedAt() 只读缓存；没缓存就在后台查（prefetch），这一次按「身份暂时核对不了」抛出——调用方原本就把它当作
// 不能接管 / 不能结束的安全分支（与原来超时同一个出口）。会走到同步核对的入口（打开、唤醒、分叉会话，原生线程登记）
// 先 await prefetch() 把要用的 PID 查好，同步核对就直接命中缓存。
const pendingBirth = new Map();
function remember(pid, birth) {
  if (!(Number.isFinite(birth) && birth > 0)) return;
  // 按探测完成的时刻计有效期：电脑忙时一次探测本身就可能超过 3 秒。
  births.set(pid, { birth, at: Date.now() });
  if (births.size > 64) {
    const now = Date.now();
    for (const [key, value] of births) if (now - value.at >= BIRTH_TTL_MS) births.delete(key);
    // 3 秒内问过 64 个不同 PID 只可能是哪里出了别的问题；宁可丢掉缓存重新探，也不留一个会一直长大的 Map。
    if (births.size > 64) births.clear();
  }
}
function cachedBirth(pid) {
  if (pid === process.pid) return Date.now() - process.uptime()*1000;
  const cached = births.get(pid);
  return cached && Date.now() - cached.at < BIRTH_TTL_MS ? cached.birth : null;
}
// 后台查一个 PID：先问常驻 PowerShell（core/process-birth-helper.js，异步等、不占主线程），它不可用再一次性异步 powershell。
function probeAsync(pid) {
  if (pendingBirth.has(pid)) return pendingBirth.get(pid);
  const job = (async () => {
    let birth = null;
    if (process.platform === 'win32') {
      try {
        const r = await require('./process-birth-helper').birthAsync(pid);
        if (r && r.ok) birth = Number.isFinite(r.birth) && r.birth > 0 ? r.birth : null;
        else birth = await startedAtAsync(pid);
      } catch { birth = await startedAtAsync(pid); }
    } else birth = await startedAtAsync(pid);
    remember(pid, birth);
    return birth;
  })().finally(() => pendingBirth.delete(pid));
  pendingBirth.set(pid, job);
  return job;
}
// 把这些 PID 的启动时间查好放进缓存（已退出的、本进程、已缓存的跳过）。不抛错；查不到的同步核对照旧走安全分支。
async function prefetch(pids) {
  const list = [...new Set((pids || []).filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid))]
    .filter(pid => cachedBirth(pid) == null && alive(pid));
  if (!list.length) return;
  await Promise.all(list.map(pid => probeAsync(pid).catch(() => null)));
}
// 等当前所有后台查询结束（调用方遇到 BIRTH_PENDING 后再试一次用）。
function settle() { return Promise.all([...pendingBirth.values()].map(p => p.catch(() => null))).then(() => {}); }
function startedAt(pid) {
  const birth = cachedBirth(pid);
  if (birth != null) return birth;
  void probeAsync(pid).catch(() => {});
  throw Object.assign(new Error('进程身份正在后台核对，请稍后重试'), { code: 'BIRTH_PENDING' });
}
// Called only on an ownership conflict/recovery, never on a polling timer.
// A live PID whose process was born after we recorded it is a reused number.
function matches(pid, observedAt, readStartedAt=startedAt) {
  if(!alive(pid))return false;
  if(!observedAt)return true; // Old records lack proof; do not steal their writer.
  let birth;
  try {birth=readStartedAt(pid);} catch(error) {if(!alive(pid))return false;throw Object.assign(Error('无法核对会话占用进程身份：'+error.message),{code:error.code});}
  if(!Number.isFinite(birth) || birth<=0)throw Error('无法核对会话占用进程的启动时间');
  return birth<=observedAt;
}
// 取不到（进程已退出、无权限）回 null；调用方按「身份未确认」处理，不按 PID 结束。
function startedAtAsync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (pid === process.pid) return Promise.resolve(Date.now() - process.uptime()*1000);
  const {execFile} = require('child_process');
  return new Promise(resolve => {
    const done = (error, out) => {
      if (error) return resolve(null);
      const birth = process.platform==='win32' ? Number(String(out).trim()) : Date.parse(String(out).trim());
      resolve(Number.isFinite(birth) && birth > 0 ? Math.round(birth) : null);
    };
    if(process.platform==='win32') {
      const script=`$ErrorActionPreference='Stop'; try { $p=Get-Process -Id ${pid}; [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch { try { $c=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if(-not $c){ exit 2 }; [DateTimeOffset]::new($c.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } catch { exit 2 } }`;
      execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:8000},done);
    } else execFile('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',windowsHide:true,timeout:5000},done);
  });
}
module.exports={alive,startedAt,startedAtAsync,prefetch,settle,matches,_births:births};
