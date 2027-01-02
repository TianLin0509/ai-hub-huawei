'use strict';

// 主输入框打字草稿防抖合并（修 #3324）：
// 会话流式输出期间，每敲一个字都读 contenteditable（触发 innerText 布局计算）+ 写 localStorage + 走 IPC 存盘，
// 会和卡片重画抢占渲染主线程导致打字掉帧。
// 这里按会话把高频 input 合并成一次 300–500ms 防抖写入；切会话、失焦、发送、关闭窗口或输入栏销毁前立即 flush，不丢字。
const DEFAULT_DRAFT_DEBOUNCE_MS = 350;

function createComposerDraftDebouncer({
  delayMs = DEFAULT_DRAFT_DEBOUNCE_MS,
  save,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof save !== 'function') throw new TypeError('save callback is required');
  const pending = new Map();

  function clearEntry(sessionId) {
    const entry = pending.get(sessionId);
    if (!entry) return null;
    if (entry.timer !== null) clearTimer(entry.timer);
    pending.delete(sessionId);
    return entry;
  }

  function schedule(sessionId, inputBox) {
    if (!sessionId || !inputBox) return;
    clearEntry(sessionId);
    if (!(delayMs > 0)) {
      save(sessionId, inputBox, { immediate: false });
      return;
    }
    const entry = { sessionId, inputBox, timer: null };
    entry.timer = setTimer(() => {
      if (pending.get(sessionId) !== entry) return;
      pending.delete(sessionId);
      save(sessionId, entry.inputBox, { immediate: false });
    }, delayMs);
    pending.set(sessionId, entry);
  }

  function flush(sessionId) {
    const entry = clearEntry(sessionId);
    if (!entry) return false;
    save(entry.sessionId, entry.inputBox, { immediate: true });
    return true;
  }

  function flushAll() {
    const ids = [...pending.keys()];
    let count = 0;
    for (const id of ids) {
      if (flush(id)) count += 1;
    }
    return count;
  }

  function cancel(sessionId) {
    return !!clearEntry(sessionId);
  }

  function cancelAll() {
    for (const id of [...pending.keys()]) clearEntry(id);
  }

  return {
    schedule,
    flush,
    flushAll,
    cancel,
    cancelAll,
    hasPending: sessionId => pending.has(sessionId),
    pendingCount: () => pending.size,
  };
}

module.exports = {
  DEFAULT_DRAFT_DEBOUNCE_MS,
  createComposerDraftDebouncer,
};
