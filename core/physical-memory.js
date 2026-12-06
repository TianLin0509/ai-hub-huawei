'use strict';
// 整机物理内存读数——Hub 里所有给用户看的「内存占用 / 剩余」都从这里算（2026-12-06 定）：
// 剩余 = 总内存 × (1 − 占用率)，占用率 = 1 − os.freemem() / os.totalmem()，和任务管理器、Hub 左下角的「内存 X%」同一口径。
// 不看 Windows 提交量、页面文件余量这类间接指标：用户看到内存还空着时，Hub 不该说内存不够、更不该因此休眠会话。
const GB = 1024 ** 3;

function readPhysicalMemory(osApi = require('os')) {
  let total = 0, free = 0;
  try { total = Number(osApi.totalmem()) || 0; } catch { total = 0; }
  try { free = Number(osApi.freemem()); } catch { free = NaN; }
  if (!(total > 0) || !Number.isFinite(free) || free < 0) return { totalBytes: total > 0 ? total : null, freeBytes: Number.isFinite(free) && free >= 0 ? free : null, usage: null, usagePct: null };
  const usage = Math.min(1, Math.max(0, 1 - free / total));
  // 任务管理器的内存百分比是截断取整（公司实测 57 次里 53 次与截断一致、四舍五入只 28 次）。
  return { totalBytes: total, freeBytes: free, usage, usagePct: Math.min(100, Math.max(0, Math.floor(usage * 100))) };
}

module.exports = { GB, readPhysicalMemory };
