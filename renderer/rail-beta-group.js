'use strict';

// 2026-12-25：产品界面取消 Beta 蓝框、角标与强排末尾；所有原 Beta 入口按普通入口参与固定与长按排序。
// 保留导出签名作为无副作用清理钩子，避免旧调用方或单测桩报错。
function installRailBetaGroup(doc = globalThis.document) {
  const list = doc?.querySelector?.('#scene-rail .rail-navigation');
  if (!list) return null;
  for (const label of [...(list.querySelectorAll?.('.rail-beta-label') || [])]) label.remove?.();
  for (const el of [...(list.children || [])]) {
    el.classList?.remove?.('rail-beta-member', 'rail-beta-first', 'rail-beta-last');
    if (el.dataset?.betaOrder) {
      el.style?.removeProperty?.('order');
      delete el.dataset.betaOrder;
    }
  }
  return { regroup() {} };
}

module.exports = { installRailBetaGroup };
