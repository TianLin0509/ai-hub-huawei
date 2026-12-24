'use strict';

// 任务只归发起窗口。取消发生在写入前或两个目标之间，不中断已开始的目录替换或共享组件准备。
// 例外：官方技能的下载命令能安全中止时（core/skill-plaza/service.js 判定），由 signal 结束它的进程（#3143）。
const tasks = new Map();
function cancelInstall(sender, requestId) {
  const task = tasks.get(requestId);
  if (!task || task.owner !== sender || task.finished) return false;
  task.stop();
  return true;
}

async function runInstall(sender, requestId, work) {
  if (requestId === undefined) return work();
  if (!sender || typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new Error('安装请求无效，请重新打开技能页');
  if (tasks.has(requestId)) throw new Error('安装已在进行，请稍候');
  let rejectWait, writing = false;
  const aborter = new AbortController();
  const stopped = new Promise((_, reject) => { rejectWait = reject; });
  const task = {
    owner: sender, cancelled: false, finished: false, signal: aborter.signal,
    stop() {
      this.cancelled = true;
      if (!writing) rejectWait(new Error('已取消安装'));
      aborter.abort();
    },
    progress(step, estimate) {
      if (this.finished) return;
      try { sender.send('skill-plaza:progress', { requestId, step, estimate }); } catch { /* 窗口已关闭 */ }
    },
    check() {
      if (this.cancelled || this.finished) throw new Error('已取消安装');
    },
    begin(step, estimate) {
      this.check();
      writing = true;
      this.progress(step, estimate);
    },
  };
  tasks.set(requestId, task);
  const close = () => task.stop();
  sender.once?.('destroyed', close);
  // 首次组件准备最长 5 分钟，命令行工具最长 10 分钟，另留排队时间。
  const timer = setTimeout(() => {
    task.cancelled = true;
    rejectWait(new Error('安装超时，结果尚未确认。请重新扫描后再决定是否重试'));
  }, 18 * 60 * 1000);
  timer.unref?.();
  try {
    task.progress('正在检查安装环境', 10);
    return await Promise.race([stopped, work(task)]);
  } finally {
    task.finished = true;
    clearTimeout(timer);
    sender.removeListener?.('destroyed', close);
    tasks.delete(requestId);
  }
}
module.exports = { runInstall, cancelInstall };
