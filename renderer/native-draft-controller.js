'use strict';

// One serialized stream per session. Main owns the durable revision; a stale
// window can retain its text but cannot overwrite a newer saved draft.
function createNativeDraftController({ sessionId, invoke, initialText = '', onRestore, onStatus }) {
  let view = { onRestore, onStatus }, current = null, pending, saving = false, failure = null;
  // 会话暂时不在主进程（CLI 断开）：草稿留在内存里排队，重新 attach 后再存，不算失败。
  let offline = false;
  // 会话已被永久删除：主进程拒收，这里安静停手，不报错也不再存。
  let deleted = false;
  let changedBeforeRead = false;
  let desired = initialText;
  let activeSave = null;
  const status = error => view.onStatus?.(error, { saving: saving || pending !== undefined || !current });
  const CONFLICT = 'NATIVE_DRAFT_CONFLICT';
  const conflictError = message => Object.assign(new Error(message), { code: CONFLICT });
  // 冲突（别的窗口改过）不自动重试，免得覆盖别处的稿；其余失败（磁盘忙、库打不开等）下次输入时清掉重试，成功后提示自动收起。
  const retryable = error => !!error && error.code !== CONFLICT;
  function pump() {
    if (saving) return activeSave;
    if (!current || failure || offline || deleted || pending === undefined) return;
    saving = true;
    activeSave = (async () => {
      // Publish the promise before invoking callbacks that may change the draft.
      await Promise.resolve();
      try {
        while (!failure && !offline && pending !== undefined) {
          const text = pending; pending = undefined; status(null);
          const response = await invoke('native-draft:save', { sessionId, text, revision: current.revision });
          if (!response?.ok && response?.code === 'session-offline') {
            if (pending === undefined) pending = text;
            offline = true;
            break;
          }
          if (!response?.ok && response?.code === 'session-deleted') { deleted = true; pending = undefined; break; }
          if (!response?.ok) throw Object.assign(new Error(response?.error || '草稿未能保存'), { code: response?.code || null });
          current = response.record;
        }
      } catch (error) { failure = error; }
      finally { saving = false; status(failure); }
    })();
    return activeSave;
  }
  // adoptLatest：用户清空了输入框（发送或手动删光），不再和别处的稿比对，接上最新版本号把空稿存下，解除冲突。
  const load = async ({ adoptLatest = false } = {}) => {
    try {
      const response = await invoke('native-draft:read', { sessionId });
      if (!response?.ok && response?.code === 'session-deleted') { deleted = true; pending = undefined; status(null); return; }
      if (!response?.ok) throw Object.assign(new Error(response?.error || '草稿未能读取'), { code: response?.code || null });
      current = response.record;
      if (adoptLatest) { /* 以本框（空）为准 */ } else if (changedBeforeRead) {
        if (current.text && current.text !== initialText && current.text !== pending) {
          throw conflictError('读取到了另一份已保存草稿；本框新输入尚未保存，请先复制保存后重新打开');
        }
      } else if (current.text !== null) {
        if (initialText && current.text !== initialText) throw conflictError('本框草稿与已保存版本不同；请先复制保留后重新打开');
        desired = current.text;
        view.onRestore?.(current.text);
      } else if (initialText) pending = initialText; // one-time import from the old browser draft
      await pump(); status(failure);
    } catch (error) { failure = error; status(error); }
  };
  let ready = load();
  return {
    get ready() { return ready; },
    async flush() {
      await ready;
      while (!failure && !offline && !deleted && (saving || pending !== undefined)) await pump();
      if (failure) throw failure;
    },
    change(text) {
      if (typeof text !== 'string') throw new TypeError('Draft must be text');
      if (deleted) return;
      if (!saving && pending === undefined && !failure && current?.text === text) return;
      desired = text;
      if (!current) changedBeforeRead = true;
      pending = text; offline = false;
      if (retryable(failure)) {
        failure = null;
        // 连读都没成功：重新读一次（读完会把这次输入存下）；读过了就直接重存。
        if (!current) { ready = load(); status(null); return; }
      } else if (failure && text === '') {
        // 冲突后用户清空了输入框：没有要保护的字了，重新读最新版本并存空稿，提示收起，后续照常自动存。
        failure = null; current = null;
        ready = load({ adoptLatest: true }); status(null); return;
      }
      void pump(); status(failure);
    },
    attach(nextView) {
      view = nextView;
      const wasOffline = offline;
      offline = false;
      if (current && !failure) view.onRestore?.(desired);
      if (wasOffline) void pump();
      status(failure);
    },
    get state() { return { current, pending, saving, failure }; },
  };
}
module.exports = { createNativeDraftController };
