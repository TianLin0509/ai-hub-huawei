'use strict';
// 独立记录退出码，即使 Hub 先退出。停止请求由仍持有子进程句柄的本作业执行，
// 重启后的 Hub 不根据旧 PID 杀进程。无轮询，监视目录仅接收取消/超时请求。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const dir = process.argv[2];
const stop = path.join(dir, 'stop');
const result = path.join(dir, 'exit.json');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.HUB_JOB_CMD;
delete env.HUB_JOB_TIMEOUT;
env.PYTHONUTF8 ??= '1';
try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
if (fs.existsSync(stop)) {
  fs.writeFileSync(result, JSON.stringify({ code: null, stopped: 'cancelled' }));
  return;
}
const child = spawn(process.env.HUB_JOB_CMD, {
  shell: true, detached: process.platform !== 'win32', windowsHide: true, env, stdio: ['ignore', 'inherit', 'inherit']
});
let stopping = '', ended = false, deadline;
function checkStop(_event, name) {
  if (name && name !== 'stop') return;
  if (!child.pid || ended || stopping || !fs.existsSync(stop)) return;
  try { stopping = fs.readFileSync(stop, 'utf8').trim() || 'cancelled'; } catch { return; }
  if (process.platform === 'win32') {
    execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, err => {
      if (err && !ended && child.exitCode === null && child.signalCode === null) {
        try { process.kill(child.pid, 0); } catch (e) { if (e.code === 'ESRCH') return; }
        console.error(err.message);
        fs.writeFileSync(path.join(dir, 'stop-error'), '未能确认进程已停止，请核实');
        stopping = '';
      }
    });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
  }
}
let watcher, fallback;
function watchError(err) {
  console.error('停止请求监听失败，改用定时检查',err.message);
  watcher?.close();
  fallback ||= setInterval(checkStop, 5000).unref();
}
try { watcher = fs.watch(dir, checkStop).on('error',watchError); }
catch (err) { watchError(err); }
function finish(code, error) {
  if (ended) return;
  ended = true;
  watcher?.close();
  clearInterval(fallback);
  clearTimeout(deadline);
  if (error) console.error(error.message);
  fs.writeFileSync(result + '.tmp', JSON.stringify({ code, stopped: stopping, error: error?.message }));
  fs.renameSync(result + '.tmp', result);
}
// 由持有进程句柄的执行器负责超时，即使界面不在也生效。
const remaining = Number(process.env.HUB_JOB_TIMEOUT);
if (remaining) {
  deadline = setTimeout(() => {
    try { fs.writeFileSync(stop, 'timeout', { flag: 'wx' }); } catch {}
    checkStop();
  }, remaining);
}
child.once('error', error => finish(null, error));
child.once('exit', code => finish(code));
checkStop();
