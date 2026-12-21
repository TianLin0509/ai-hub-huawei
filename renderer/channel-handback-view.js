'use strict';
// 结构化会话「⋯ 收起真实终端」之后回到卡片视图（C29，2026-12-13 黄区真机：收起后界面停在后台工作记录页）。
//
// 用户点了收起（to 以 structured 开头），交回可能有两种走法（core/channel/handoff-controller.js takeover）：
//   - 立即交回：takeover 返回 { ok:true }，这时就切回卡片；
//   - 回合在跑（含终端里刚回车、hook 还没认领的那一句）时登记延后：返回 { ok:true, deferred:true }，
//     真正交回要等这一轮结束、由主进程 _checkDeferred 执行，渲染端只会从 channel-state 推送里看到它。
//     以前只在「立即」时切卡片，延后的那次交回完成后界面一直停在后台视图。
// 这里统一成：点收起时登记「待回卡片」，交回真正完成（phase=active 且 channel=structured）时切。
//   - 主进程交接途中先改写权、推 channel=structured + phase=handing-off，这时还没完成，不切；
//   - 写权存盘失败（fencePersistFailed）、交接失败（failed）、见过交接中又回到终端（失败回滚）都撤登记、不切；
//     挂接摘除在交接中改成「本轮结束后」（deferredTo=structured）不算失败，继续等；
//   - 在途时重复点击，渠道层返回 busy，不清第一次的登记。
// 只在这个会话仍是当前会话、视图仍在后台（pty）时切；用户取消收起、改去打开终端、会话关闭或休眠都撤掉登记。
// 主进程自己发起的收起（离开终端 3 分钟、卡片发话交回）不登记，不动视图。

const DEFAULT_TTL_MS = 30 * 60 * 1000;

function createHandbackViewReturn({ getActiveSessionId, getCurrentView, isBackstageOf, applyCardView, stateOf, now = () => Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  const pending = new Map();

  function tryReturn(sessionId) {
    pending.delete(sessionId);
    const inBackstage = typeof isBackstageOf === 'function'
      ? isBackstageOf(sessionId)
      : (getActiveSessionId() === sessionId && getCurrentView() === 'pty');
    if (!inBackstage) return false;
    applyCardView(sessionId);
    return true;
  }

  // 按当前 channel-state 推进一次：完成就切，失败就撤，交接中 / 还没开始就继续等。
  function advance(sessionId, entry) {
    const state = stateOf(sessionId);
    if (!state) return false;
    if (state.phase === 'handing-off') { entry.sawHandoff = true; return false; }
    if (state.phase === 'failed' || state.phase === 'fencePersistFailed') { pending.delete(sessionId); return false; }
    if (state.phase !== 'active') return false;
    if (state.channel === 'structured') return tryReturn(sessionId);
    if (entry.sawHandoff) {
      // 挂接摘除改成本轮结束后再收：重新等下一次交接。
      if (state.deferredTo === 'structured') { entry.sawHandoff = false; return false; }
      // 见过交接中、又回到终端：这次交回失败回滚了。
      pending.delete(sessionId);
    }
    return false;
  }

  return {
    // 用户点了「收起真实终端」（含「立即收起」）。重复点击保留已看到的交接进度。
    arm(sessionId) {
      if (!sessionId) return;
      const prev = pending.get(sessionId);
      pending.set(sessionId, { at: now(), sawHandoff: !!(prev && prev.sawHandoff) });
    },
    // takeover 返回后：在途重复点击（busy）不动；失败撤掉；立即完成就切；登记延后的等交回真正完成。
    settle(sessionId, result) {
      const entry = pending.get(sessionId);
      if (!entry) return false;
      if (result && result.ok === false && result.error === 'busy') return false;
      if (!result || result.ok === false) { pending.delete(sessionId); return false; }
      if (result.deferred) return advance(sessionId, entry);
      return tryReturn(sessionId);
    },
    // channel-state 推送：登记过的会话按状态推进。
    onChannel(sessionId) {
      const entry = pending.get(sessionId);
      if (!entry) return false;
      if (now() - entry.at > ttlMs) { pending.delete(sessionId); return false; }
      return advance(sessionId, entry);
    },
    // 用户取消「本轮结束后收起」、改去打开真实终端、会话关闭或休眠：不再自动切。
    cancel(sessionId) {
      return pending.delete(sessionId);
    },
    isPending(sessionId) { return pending.has(sessionId); },
  };
}

module.exports = { createHandbackViewReturn, DEFAULT_TTL_MS };
