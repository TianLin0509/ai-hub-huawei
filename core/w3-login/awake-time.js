'use strict';

// 只在有期限的操作进行时保留计时器。挂起时冻结剩余时间，恢复后原样继续。
let asleepAt = null, slept = 0;
const pending = new Set();
const elapsedSleep = () => slept + (asleepAt === null ? 0 : Math.max(0, Date.now() - asleepAt));
function bind(powerMonitor) {
  const suspend = () => {
    if (asleepAt !== null) return;
    asleepAt = Date.now();
    for (const item of pending) item.pause();
  };
  const resume = () => {
    if (asleepAt === null) return;
    const gap = Date.now() - asleepAt;
    slept = elapsedSleep();
    asleepAt = null;
    for (const item of pending) item.arm(gap);
  };
  powerMonitor.on('suspend', suspend);
  powerMonitor.on('resume', resume);
  return () => { powerMonitor.off('suspend', suspend); powerMonitor.off('resume', resume); };
}
function after(fn, remaining, timers = globalThis, onWake) {
  let handle, started;
  const item = {
    pause() {
      timers.clearTimeout(handle);
      remaining = Math.max(0, remaining - (Date.now() - started));
    },
    arm(gap) {
      started = Date.now();
      handle = timers.setTimeout(() => { pending.delete(item); fn(); }, remaining);
      handle?.unref?.();
      if (gap > 0) onWake?.(gap);
    },
    cancel() { pending.delete(item); timers.clearTimeout(handle); },
  };
  pending.add(item);
  if (asleepAt === null) item.arm();
  return item;
}
module.exports = { bind, elapsedSleep, after };
