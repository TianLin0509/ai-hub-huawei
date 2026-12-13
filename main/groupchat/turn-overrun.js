'use strict';
// 成员这一棒到了时限、却还在干活时怎么办（#1155）。只做判断，不碰定时器与结算，派发器按结果执行。
//
// 小队派成员（squad: true）：不问用户，自动续等。
// - 最近仍有输出 / 工具调用（graceMs 内）：续等，最长到总上限 = 时限 × capFactor（默认 3 倍）。
// - 没有新输出、但这一轮仍在运行（慢工具、长命令）：超过时限后再静默 silentGraceMs 就交回。
// - 到总上限仍在干活、或静默超宽限：交回负责人，标为「仍在跑、已交回部分结果」（partial），不是失败。
// - 既没有输出也不在运行：按「等待回答超时」收（与原来一致）。
// - 停在审批 / 提问上由派发器继续等；它调 touch() 记一笔，等完回来的静默从这时算起。
//
// 其他场景（squad: false）与原来逐分支一致：活跃就有界顺延到「时限 + silentGraceMs」，之后按超时收。

function createTurnOverrun({ startTs, hardTimeoutMs, silentGraceMs, graceMs, extendMs, squad = false, capFactor = 3,
  onAutoExtend = null, onAutoExtendEnd = null, info = {}, now = Date.now, warn = () => {} } = {}) {
  const limitAt = startTs + hardTimeoutMs;
  const capAt = startTs + hardTimeoutMs * capFactor;
  const legacyAt = limitAt + silentGraceMs;
  let touchedAt = 0;
  let announced = false;
  let ended = false;
  const announce = () => {
    if (announced || ended || typeof onAutoExtend !== 'function') return;
    announced = true;
    try { onAutoExtend({ ...info, elapsedMs: now() - startTs, autoUntil: capAt }); }
    catch (error) { warn('[group-chat] auto-extend notify failed:', error && error.message); }
  };
  return {
    capAt,
    touch() { touchedAt = now(); },
    // 返回 { wait: 毫秒 } 继续等；{ end: 'timeout' } 按超时收；{ end: 'partial', kind: 'cap'|'silent' } 交回部分结果。
    decide({ lastAt = 0, running = false } = {}) {
      const t = now();
      if (!squad) {
        const recent = lastAt > startTs && t - lastAt <= graceMs;
        if ((recent || running) && t < legacyAt) return { wait: Math.min(extendMs, legacyAt - t) };
        return { end: 'timeout' };
      }
      const last = Math.max(lastAt > startTs ? lastAt : 0, touchedAt);
      const recent = last > 0 && t - last <= graceMs;
      if (!recent && !running) return { end: 'timeout' };
      if (t >= capAt) return { end: 'partial', kind: 'cap' };
      if (!recent) {
        const silentFrom = Math.max(last, limitAt);
        if (t - silentFrom >= silentGraceMs) return { end: 'partial', kind: 'silent' };
        announce();
        return { wait: Math.max(1, Math.min(extendMs, capAt - t, silentFrom + silentGraceMs - t)) };
      }
      announce();
      return { wait: Math.max(1, Math.min(extendMs, capAt - t)) };
    },
    // 这一棒结束（无论怎么结束）：进度条上的「自动续等」状态收起。
    end() {
      if (ended) return;
      ended = true;
      if (!announced || typeof onAutoExtendEnd !== 'function') return;
      try { onAutoExtendEnd({ ...info }); } catch (error) { warn('[group-chat] auto-extend end notify failed:', error && error.message); }
    },
  };
}

module.exports = { createTurnOverrun };
