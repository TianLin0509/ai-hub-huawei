'use strict';

function duration(value) {
  const m = typeof value === 'string' && /^([1-9]\d*)([smh])$/.exec(value);
  const ms = m && Number(m[1]) * { s: 1000, m: 60000, h: 3600000 }[m[2]];
  if (!Number.isSafeInteger(ms) || ms > 8e15) throw Error('时长请用正整数加 s、m 或 h，例如 90s、20m、2h');
  return ms;
}
function running(pid) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === 'ESRCH') return false; if (e.code === 'EPERM') return true; throw e; }
}
function reminder({ after, whenExit, timeout, message }, now) {
  if (typeof message !== 'string' || !message.trim() || message.length > 48000) throw Error('请用 --message 或 --message-file 写提醒内容，最多 48000 字');
  if ((after == null) === (whenExit == null)) throw Error('--after 和 --when-exit 二选一');
  if (after != null) {
    if (timeout != null) throw Error('--after 无需 --timeout');
    return { message, title: '定时提醒', deadline: now + duration(after) };
  }
  const pid = Number(whenExit);
  if (!/^[1-9]\d*$/.test(whenExit) || !running(pid)) throw Error('PID 无效或进程不存在');
  return { message, title: '等待进程 ' + pid, pid, deadline: now + duration(timeout ?? '6h') };
}
function trigger(r, time) {
  if (!r.pid) return time >= r.deadline ? '到点' : '';
  if (!running(r.pid)) return '进程已退出';
  return time >= r.deadline ? '等待超时，进程仍在运行' : '';
}
module.exports = { duration, running, reminder, trigger };
