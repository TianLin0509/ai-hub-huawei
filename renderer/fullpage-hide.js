'use strict';
// 全屏页互斥收起（2026-12-12）：各全屏页都把自己的收起函数挂在 window.__<名字>Hide 上。
// 打开一个全屏页时按这个约定把其余的全部收起，不再逐个硬写名单（逐个写的名单每加一个新页就会漏）。
const HIDE_KEY = /^__[A-Za-z0-9]+Hide$/;

function hideOtherFullPages(win, except = []) {
  if (!win) return [];
  // 切换整页面板前先即时刷盘所有未落盘的防抖输入框草稿，防止隐藏后丢字（修 #3324 / P0-2）。
  try { win.__hubFlushComposerDrafts?.(); } catch {}
  const skip = new Set(Array.isArray(except) ? except : [except]);
  const called = new Set();
  const hidden = [];
  for (const key of Object.keys(win)) {
    if (!HIDE_KEY.test(key) || skip.has(key)) continue;
    const fn = win[key];
    // 同一个收起函数挂了多个名字（如进度页的 __ranHide / __devBoardHide）只调一次。
    if (typeof fn !== 'function' || called.has(fn)) continue;
    called.add(fn);
    try { fn(); hidden.push(key); } catch { /* 那一页自己的收起出错，不挡当前页打开 */ }
  }
  return hidden;
}

module.exports = { hideOtherFullPages, HIDE_KEY };
