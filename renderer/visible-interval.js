'use strict';
// 只在窗口看得见时才走的周期定时器（按需降开销 包5#1，2026-12-10）。
//
// 窗口最小化、收进托盘时 document.hidden 为真（真实可见性见 renderer/real-visibility.js）：这时把定时器整个撤掉，
// 而不是让它照常每隔几秒醒一次再判断「看不见就算了」——撤掉才是 0 次唤醒。窗口回来时先立刻补跑一次，再按原周期继续。

function visibleInterval(fn, ms, { doc = globalThis.document, setTimer = (f, t) => setInterval(f, t), clearTimer = id => clearInterval(id), runOnShow = true, label = '' } = {}) {
  let id = null;
  const hidden = () => { try { return !!(doc && doc.hidden); } catch { return false; } };
  const run = () => { try { fn(); } catch (error) { try { console.warn(`[visible-interval${label ? ' ' + label : ''}]`, error && error.message); } catch {} } };
  const start = () => {
    if (id != null) return false;
    id = setTimer(run, ms);
    try { id && id.unref && id.unref(); } catch {}
    return true;
  };
  const stop = () => { if (id == null) return; clearTimer(id); id = null; };
  const sync = () => {
    if (hidden()) { stop(); return; }
    if (start() && runOnShow) run();
  };
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', sync);
  if (!hidden()) start();
  return {
    running: () => id != null,
    sync,
    dispose() { stop(); if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', sync); },
  };
}

module.exports = { visibleInterval };
