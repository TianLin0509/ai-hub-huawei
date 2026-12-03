'use strict';
// 窗口「真实可见性」（2026-12-03 卡顿治理）。
//
// 为修「点后台画面冻住、半分钟后黑屏」，主窗口关掉了后台节流（core/window-keep-rendering.js）。副作用：
// 窗口最小化、收进托盘后页面也一直被当成「可见」，document.hidden 永远是 false，界面里所有
// 「看不见就暂停」的判断（底栏 CPU/内存采样、卡片 5 秒走时、首页与侧栏定时刷新、宠物动画……）全部失效。
//
// 做法：主进程按窗口最小化/还原、隐藏/显示算出真实可见性，经 'hub:real-visibility' 推过来；这里把
// document.hidden / document.visibilityState 改成「原生值 或 真实隐藏」，并在有效值变化时补发一次
// visibilitychange 事件 —— 已有的 20 多处判断和监听不用逐个改就跟着生效。同时给 body 加类名，
// CSS 据此暂停所有动画。后台节流本身不动，黑屏老问题不会回来；窗口只是失焦（还在屏幕上）不算隐藏。
//
// 原生值仍可经 nativeHidden() / nativeVisibilityState() 取到：界面心跳与出帧停顿记录（黑屏取证）按原生口径不变。

const CHANNEL = 'hub:real-visibility';
const BODY_CLASS = 'hub-window-hidden';

function installRealVisibility({ doc = globalThis.document, ipc = null, DocumentCtor = globalThis.Document } = {}) {
  if (!doc || !DocumentCtor) return null;
  if (doc.__hubRealVisibility) return doc.__hubRealVisibility;
  const proto = DocumentCtor.prototype;
  const hiddenDesc = Object.getOwnPropertyDescriptor(proto, 'hidden');
  const stateDesc = Object.getOwnPropertyDescriptor(proto, 'visibilityState');
  const nativeHidden = () => { try { return !!hiddenDesc.get.call(doc); } catch { return false; } };
  const nativeVisibilityState = () => { try { return String(stateDesc.get.call(doc)); } catch { return 'visible'; } };
  let windowHidden = false;
  const effectiveHidden = () => windowHidden || nativeHidden();
  const listeners = new Set();
  try {
    Object.defineProperty(doc, 'hidden', { configurable: true, get: effectiveHidden });
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => (windowHidden ? 'hidden' : nativeVisibilityState()) });
  } catch { /* 改不了就退回原生行为 */ }

  // 原生 visibilitychange 也会来（未关节流时最小化会触发）：记住最后一次通知出去的有效值，避免同一次变化派发两遍。
  let lastNotified = effectiveHidden();
  let dispatching = false;
  doc.addEventListener('visibilitychange', () => { if (!dispatching) lastNotified = effectiveHidden(); }, true);

  function applyBodyClass() {
    try { doc.body?.classList.toggle(BODY_CLASS, effectiveHidden()); } catch {}
  }
  function notify() {
    applyBodyClass();
    const now = effectiveHidden();
    if (now === lastNotified) return;
    lastNotified = now;
    dispatching = true;
    try { doc.dispatchEvent(new Event('visibilitychange')); } catch {} finally { dispatching = false; }
    for (const fn of listeners) { try { fn(now); } catch (error) { console.warn('[real-visibility] listener failed:', error && error.message); } }
  }
  function setWindowHidden(hidden) {
    const next = !!hidden;
    if (next === windowHidden) return;
    windowHidden = next;
    notify();
  }
  // 原生变化也同步一下 body 类名和订阅者。
  doc.addEventListener('visibilitychange', () => { if (!dispatching) { applyBodyClass(); for (const fn of listeners) { try { fn(effectiveHidden()); } catch {} } } });
  if (ipc && typeof ipc.on === 'function') ipc.on(CHANNEL, (_event, payload) => setWindowHidden(!!(payload && payload.hidden)));

  const api = {
    isHidden: effectiveHidden,
    isWindowHidden: () => windowHidden,
    nativeHidden,
    nativeVisibilityState,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setWindowHidden,
  };
  doc.__hubRealVisibility = api;
  return api;
}

module.exports = { installRealVisibility, CHANNEL, BODY_CLASS };
