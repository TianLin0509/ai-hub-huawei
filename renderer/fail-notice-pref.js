'use strict';
// 「显示执行失败提示」开关（2026-11-27）：默认开。关掉后输入框上方不再显示上一轮失败的细提示；
// 失败本身照常记在侧栏状态和 window-events.log 里。只是本机的界面偏好，存在 localStorage，切换立即生效。
const KEY = 'hub.showTurnFailNotice';

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function failNoticeEnabled() {
  const store = storage();
  if (!store) return true;
  try { return store.getItem(KEY) !== '0'; } catch { return true; }
}

function setFailNoticeEnabled(enabled) {
  const store = storage();
  if (!store) return;
  try { store.setItem(KEY, enabled ? '1' : '0'); } catch { /* 存不下就按默认开 */ }
}

module.exports = { KEY, failNoticeEnabled, setFailNoticeEnabled };
