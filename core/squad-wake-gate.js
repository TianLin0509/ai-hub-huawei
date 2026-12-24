'use strict';
// 小队派工前唤醒休眠成员的资源闸门（#3079，负责人 #4821：唤醒前守内存上限，到上限不唤醒、人话退回负责人）。
// 口径与新建会话前的内存提示同一套（core/hardware-tier.js preflightAdvice）：可用物理内存 − 这位成员预估占用 < 本档内存下限 → 不唤醒。
// 高配档没有内存下限（memoryRescue 关）时一律放行，和现状一致。
const tier = require('./hardware-tier');

// runMode：CodeAgent 卡片成员（codeagentRunMode='serve'）按卡片估算（0.5 GB），不按终端（1.8 GB）（#3079 审查 P1-5）。
function wakeBlocked({ policy, memory, kind, runMode = '' } = {}) {
  const floor = Number(policy && policy.memoryFloorBytes);
  if (!policy || !policy.memoryRescue || !(floor > 0)) return null;
  const freeBytes = memory && memory.freeBytes;
  if (!Number.isFinite(Number(freeBytes)) || freeBytes === null) return null;   // 读不到内存：不拦（与自救同口径）
  const advice = tier.preflightAdvice({ freeBytes, estimateBytes: tier.estimateNewSessionBytes({ kind, runMode }), floorBytes: floor });
  return advice.warn ? 'member_wake_low_memory' : null;
}

module.exports = { wakeBlocked };
