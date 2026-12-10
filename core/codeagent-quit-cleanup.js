'use strict';
// Hub 退出时结束各类 CodeAgent / DSH 后台（C4，2026-12-10）：逐步同步执行，每一步单独兜错——
// 以前四步串在一起，前一步抛错就跳过后面所有结束动作，后台进程留下（serve 残留）。
// steps：[[名字, 函数], ...]；返回出错的步骤 [{ step, error }]，并记一行警告。
function runQuitSteps(steps, { warn = (...a) => console.warn(...a) } = {}) {
  const errors = [];
  for (const [step, fn] of steps) {
    try { fn(); } catch (error) {
      errors.push({ step, error });
      try { warn(`[quit-cleanup] ${step} 结束失败：${error?.message || error}`); } catch { /* 记不了日志也继续 */ }
    }
  }
  return errors;
}

module.exports = { runQuitSteps };
