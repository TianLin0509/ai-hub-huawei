'use strict';

// Electron 把主进程抛的错包成「Error invoking remote method 'xxx': Error: 原因」。
// 给用户看时只留原因，前缀对同事没有意义，还会让人以为程序崩了。
function cleanIpcError(error) {
  const text = String(error && error.message ? error.message : error || '');
  return text.replace(/Error invoking remote method '[^']+': (?:Error: )?/g, '').trim();
}

const IPC_PREFIX = /Error invoking remote method '[^']+': /;

// 全局兜底（2026-12-06 压测：几十处报错把这串前缀原样显示给同事）：界面进程里所有 ipcRenderer.invoke 失败时，
// 只把 error.message 里的前缀去掉，错误对象、堆栈和其余文字不动；各处原有的手工去前缀照常工作（已经去掉了就不再变）。
function installIpcErrorCleaner(ipcRenderer) {
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function' || ipcRenderer.invoke.__cleansIpcErrors) return false;
  const original = ipcRenderer.invoke;
  const wrapped = function invoke(...args) {
    return original.apply(this, args).catch(error => {
      if (error && typeof error.message === 'string' && IPC_PREFIX.test(error.message)) {
        try { error.message = cleanIpcError(error); } catch { /* 只读的 message 就保持原样 */ }
      }
      throw error;
    });
  };
  wrapped.__cleansIpcErrors = true;
  ipcRenderer.invoke = wrapped;
  return true;
}

module.exports = { cleanIpcError, installIpcErrorCleaner };
