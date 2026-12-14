'use strict';

// 左栏 Beta 入口归拢（2026-11-28）：社区、WeLink、分身、员工助手等带 Beta 标的入口
// 排在一起放到导航末尾，外面一圈淡蓝框、只在框顶写一个「Beta」，不再每个入口各挂一个角标。
// 不另包容器：长按排序脚本按 .rail-navigation 的直接子节点读写顺序，这里只调相对位置、加样式类。
const MEMBER = 'rail-beta-member', FIRST = 'rail-beta-first', LAST = 'rail-beta-last';

// 公司版外壳用 CSS order 固定入口位置（个别还带 !important），只改 DOM 次序不够：
// 组内统一给一个排在最后的 order（内联 important 才压得过），同 order 时按 DOM 次序排。
const ORDER = '90', LABEL_ORDER = '89';
function setOrder(el, value) {
  if (value) { if (el.style.getPropertyValue('order') !== value) el.style.setProperty('order', value, 'important'); el.dataset.betaOrder = '1'; }
  else if (el.dataset.betaOrder) { el.style.removeProperty('order'); delete el.dataset.betaOrder; }
}

function isShown(el) {
  return !el.hidden && el.style.display !== 'none';
}

function installRailBetaGroup(doc = globalThis.document) {
  const list = doc?.querySelector('#scene-rail .rail-navigation');
  if (!list || list.dataset.betaGroupInstalled) return null;
  list.dataset.betaGroupInstalled = 'true';
  const rail = doc.getElementById('scene-rail');
  const label = doc.createElement('div');
  label.className = 'rail-beta-label';
  label.textContent = 'Beta';
  label.title = '试验中的功能，欢迎反馈';
  label.setAttribute('aria-hidden', 'true');
  let scheduled = false;

  function regroup() {
    scheduled = false;
    // 用户正在拖动排序时不插手，结束编辑后再归拢。
    if (rail?.classList.contains('rail-editing')) return;
    const entries = [...list.children].filter(el => el.classList.contains('btn-shell-nav'));
    const betas = entries.filter(el => isShown(el) && el.querySelector(':scope > .rail-beta'));
    const qzIdx = betas.findIndex(el => el.id === 'btn-qingzhou');
    if (qzIdx >= 0 && qzIdx !== betas.length - 1) betas.push(...betas.splice(qzIdx, 1));
    for (const el of entries) if (!betas.includes(el)) { el.classList.remove(MEMBER, FIRST, LAST); setOrder(el, ''); }
    if (!betas.length) { label.remove(); return; }
    // 已经连在一起并排在所有可见普通入口之后就不动，避免和观察器互相触发。
    const shown = [...list.children].filter(el => el.classList.contains('btn-shell-nav') && isShown(el));
    const tail = shown.slice(shown.length - betas.length);
    if (!betas.every((el, i) => tail[i] === el)) for (const el of betas) list.append(el);
    if (label.nextElementSibling !== betas[0]) list.insertBefore(label, betas[0]);
    setOrder(label, LABEL_ORDER);
    betas.forEach((el, i) => {
      el.classList.add(MEMBER);
      setOrder(el, ORDER);
      el.classList.toggle(FIRST, i === 0);
      el.classList.toggle(LAST, i === betas.length - 1);
    });
  }
  const schedule = () => { if (!scheduled) { scheduled = true; Promise.resolve().then(regroup); } };
  const win = doc.defaultView;
  new win.MutationObserver(schedule).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] });
  if (rail) new win.MutationObserver(schedule).observe(rail, { attributes: true, attributeFilter: ['class'] });
  regroup();
  return { regroup };
}

module.exports = { installRailBetaGroup };
