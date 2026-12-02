'use strict';
// 「已用 X 秒」的每秒计时器（2026-12-02 审查 P1-5）：一个页面只有一个，进行中才跑；进行完、页面关掉就停。
// 以前每点一次登录新开一个计时器、页面关掉也不停（泄漏），而页面打开时已经在读取的情况又没人开计时器（秒数冻在 0）。
// 用法：页面每次重画后调 sync()，关页面时调 stop()。active() 说「现在还在进行中吗」，tick() 刷新页面上的秒数。
function createElapsedTicker({ tick, active, every = 1000, timers = globalThis } = {}) {
  let id = null;
  const on = () => { try { return !!active(); } catch { return false; } };
  function stop() { if (id) { timers.clearInterval(id); id = null; } }
  function sync() {
    if (!on()) { stop(); return false; }
    if (!id) id = timers.setInterval(() => { if (!on()) { stop(); return; } try { tick(); } catch { /* 页面正重画 */ } }, every);
    return true;
  }
  return { sync, stop, get running() { return !!id; } };
}

module.exports = { createElapsedTicker };
