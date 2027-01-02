'use strict';

// One serialized stream per session. Main owns the durable revision; a stale
// window can retain its text but cannot overwrite a newer saved draft.
function createNativeDraftController({
  sessionId,
  invoke,
  initialText = '',
  onRestore,
  onStatus,
  debounceMs = 0,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let view = { onRestore, onStatus }, current = null, pending, saving = false, failure = null;
  // 会话暂时不在主进程（CLI 断开）：草稿留在内存里排队，重新 attach 后再存，不算失败。
  let offline = false;
  // 会话已被永久删除：主进程拒收，这里安静停手，不报错也不再存。
  let deleted = false;
  let changedBeforeRead = false;
  let desired = initialText;
  let activeSave = null;
  let debounceTimer = null;
  let recovering = '', retryFailed = false;
  function cancelDebounce() {
    if (debounceTimer !== null) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
  }
  function schedulePump(immediate = false) {
    if (immediate || !(debounceMs > 0)) {
      cancelDebounce();
      void pump();
      return;
    }
    cancelDebounce();
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      void pump();
    }, debounceMs);
  }
  function status(error) {
    const busy = !offline && !deleted && (saving || pending !== undefined || !current);
    if (recovering && (error || !busy)) {
      retryFailed = !!error;
      recovering = '';
    }
    view.onStatus?.(error, { empty: !desired, saving: busy, reading: !current, recovering, retryFailed });
  }
  const CONFLICT = 'NATIVE_DRAFT_CONFLICT';
  const normalizeError = error => error?.code !== CONFLICT && require('./draft-status-note').isDraftConflict(error)
    ? conflictError(error.message) : error;
  const conflictError = message => Object.assign(new Error(message), { code: CONFLICT });
  // 冲突（别的窗口改过）不自动重试，免得覆盖别处的稿；其余失败（磁盘忙、库打不开等）下次输入时清掉重试，成功后提示自动收起。
  const retryable = error => !!error && error.code !== CONFLICT;
  function pump() {
    cancelDebounce();
    if (saving) return activeSave;
    if (!current || failure || offline || deleted || pending === undefined) return;
    saving = true;
    activeSave = (async () => {
      // Publish the promise before invoking callbacks that may change the draft.
      await Promise.resolve();
      try {
        while (!failure && !offline && pending !== undefined) {
          const text = pending; pending = undefined;
          // 保存期间可能收到两次相同的 input / blur。等上一笔成功后再去重。
          if (text === current.text) continue;
          status(null);
          const response = await invoke('native-draft:save', { sessionId, text, revision: current.revision, revisionOnly: true });
          if (!response?.ok && response?.code === 'session-offline') {
            if (pending === undefined) pending = text;
            offline = true;
            break;
          }
          if (!response?.ok && response?.code === 'session-deleted') { deleted = true; pending = undefined; break; }
          if (!response?.ok) throw Object.assign(new Error(response?.error || '草稿未能保存'), { code: response?.code || null });
          current = { revision: response.record.revision, text };
        }
      } catch (error) { failure = normalizeError(error); }
      finally { saving = false; status(failure); }
    })();
    return activeSave;
  }
  const load = async () => {
    try {
      const response = await invoke('native-draft:read', { sessionId });
      if (!response?.ok && response?.code === 'session-deleted') { deleted = true; pending = undefined; status(null); return; }
      if (!response?.ok) throw Object.assign(new Error(response?.error || '草稿未能读取'), { code: response?.code || null });
      current = response.record;
      if (changedBeforeRead) {
        if (current.text && current.text !== initialText && current.text !== pending) {
          throw conflictError('读取到了另一份已保存草稿；本框新输入尚未保存，请先复制保存后重新打开');
        }
      } else if (current.text !== null) {
        if (initialText && current.text !== initialText) throw conflictError('本框草稿与已保存版本不同；请先复制保留后重新打开');
        desired = current.text;
        view.onRestore?.(current.text);
      } else if (initialText) pending = initialText; // one-time import from the old browser draft
      initialText = ''; // 导入结束，释放旧稿引用。
      await pump(); status(failure);
    } catch (error) { failure = normalizeError(error); status(failure); }
  };
  function retry(manual = true) {
    if (!failure) return;
    if (failure.code === CONFLICT) {
      // 只在用户点取回且本框已空时重读。读取期间若又输入，仍走首次读取的冲突判断。
      if (desired) return;
      current = null;
      initialText = '';
      changedBeforeRead = false;
      pending = undefined;
    }
    retryFailed = false;
    if (manual) recovering = failure.code === CONFLICT ? 'restore' : current ? 'save' : 'read';
    failure = null;
    cancelDebounce();
    if (!current) ready = load();
    else { pending = desired; void pump(); }
    status(failure);
  }
  let ready = load();
  return {
    get ready() { return ready; },
    flushNow() {
      cancelDebounce();
      if (!failure && !offline && !deleted && current && pending !== undefined) void pump();
    },
    async flush() {
      cancelDebounce();
      await ready;
      while (!failure && !offline && !deleted && (saving || pending !== undefined)) {
        cancelDebounce();
        if (!current) await ready;
        else await pump();
      }
      // 空框与另一窗口冲突时本地没有待存文字，允许关闭，保留磁盘原稿。
      if (failure && !(failure.code === CONFLICT && !desired)) throw failure;
    },
    change(text, { immediate = false } = {}) {
      if (typeof text !== 'string') throw new TypeError('Draft must be text');
      if (deleted) return;
      if (!saving && pending === undefined && !failure && current?.text === text) {
        cancelDebounce();
        return;
      }
      // 失焦、重绘也会报同一份内容。失败后仅在真正编辑或点重试时再访问磁盘。
      if ((failure || !current) && text === desired) return;
      // 总量已满时继续追加只会反复撞同一上限。缩短、清空或点重试时再存。
      const quotaBlocked = failure?.code === 'NATIVE_DRAFT_QUOTA' && text && text.length >= desired.length;
      if (failure?.code === CONFLICT) retryFailed = false;
      desired = text;
      if (!current) changedBeforeRead = true;
      pending = text; offline = false;
      if (quotaBlocked) { cancelDebounce(); return; }
      if (retryable(failure)) { retry(false); return; }
      schedulePump(immediate); status(failure);
    },
    retry,
    refreshNote() { if (failure || recovering) status(failure); },
    attach(nextView) {
      view = nextView;
      const wasOffline = offline;
      offline = false;
      if (current || changedBeforeRead || desired) view.onRestore?.(desired);
      if (wasOffline) { cancelDebounce(); void pump(); }
      status(failure);
    },
    get state() { return { current, pending, saving, failure, debouncing: debounceTimer !== null }; },
  };
}
module.exports = { createNativeDraftController };
