'use strict';

const HEIGHT_KEY = 'hub.composer.inputHeight';

function clampHeight(value, panelHeight) {
  return Math.round(Math.max(52, Math.min(Number(value) || 52, 480, panelHeight * 0.55 - 112)));
}

// 只在用户拖动或已有偏好时改尺寸，默认两行布局沿用现有样式。
function mountComposerSize({ document, window, storage, host, input }) {
  const panel = host.closest('.terminal-panel');
  const handle = document.createElement('div');
  handle.className = 'composer-resize-handle';
  handle.title = '拖动上边沿调整输入框高度';
  // 分屏时右侧重发条收起后，指针会落在调高条上。提示朝上展开，避免横跨到左侧按钮。
  handle.setAttribute('data-tip-side', 'top');
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-label', '调整输入框高度');
  handle.setAttribute('aria-orientation', 'horizontal');
  handle.tabIndex = 0;
  host.prepend(handle);
  // 窄分屏内，朝上的提示仍可能盖住本侧按钮。只观察本输入栏提示条的显隐。
  const strip = host._resendStrip?.element;
  let tipObserver, savedTip;
  if (strip) {
    function syncTip() {
      if (!strip.hidden) {
        const tip = document.__hubTooltip;
        if (tip?.anchor === handle) tip.hide(); // 同时取消尚未到时的悬停
        savedTip = handle.getAttribute('data-hub-tip') || handle.title || savedTip;
        handle.removeAttribute('data-hub-tip');
        handle.title = '';
      } else if (savedTip) {
        // 鼠标可能还停在调高条上。交还公共提示框，避免浏览器另弹原生 title。
        handle.removeAttribute('title');
        handle.setAttribute('data-hub-tip', savedTip);
        savedTip = null;
      }
    }
    tipObserver = new window.MutationObserver(syncTip);
    tipObserver.observe(strip, { attributes: true, attributeFilter: ['hidden'] });
    syncTip();
  }
  let wanted = 0, drag;
  // 单排工具条时输入栏除输入框外的高度（状态行、工具条、内边距）。从 3 级（整栏 height:auto）退回时，
  // 栏高已塌回样式表的 164px，不能再按「栏高 - 输入框」现量，用这里缓存的值（2026-12-05 审查）。
  let baseChrome = 0;
  try { wanted = Number(storage.getItem(HEIGHT_KEY)) || 0; } catch { /* 存储不可用时仍可拖动。 */ }
  function apply() {
    if (!wanted || !panel?.clientHeight || !input.getClientRects().length || host.classList.contains('composer-is-collapsed')) return;
    const height0 = clampHeight(wanted, panel.clientHeight);
    // 工具条放不下排成多排时（composer-fit 3 级）：输入框保持用户拖的高度，整栏让出高度锁、按内容长高，发送键不被裁（2026-12-05 审查）。
    if (host.querySelector?.('.composer[data-fit="3"]')) {
      for (const name of ['height', 'min-height', 'max-height']) input.style.setProperty(name, `${height0}px`, 'important');
      for (const name of ['height', 'flex-basis']) host.style.setProperty(name, 'auto');
      host.style.setProperty('min-height', '164px');
      host.style.setProperty('max-height', 'none');
      host.style.removeProperty('--fi-layout-h');
      handle.setAttribute('aria-valuenow', String(height0));
      return;
    }
    const leavingWrapped = host.style.getPropertyValue?.('height') === 'auto';
    let chrome = baseChrome;
    if (!leavingWrapped || !chrome) {
      chrome = host.getBoundingClientRect().height - input.getBoundingClientRect().height;
      if (!leavingWrapped && chrome > 0) baseChrome = chrome;
    }
    const height = clampHeight(wanted, panel.clientHeight);
    for (const name of ['height', 'min-height', 'max-height']) input.style.setProperty(name, `${height}px`, 'important');
    for (const name of ['height', 'min-height', 'max-height', 'flex-basis']) host.style.setProperty(name, `${chrome + height}px`);
    host.style.setProperty('--fi-layout-h', `${chrome + height}px`);
    handle.setAttribute('aria-valuenow', String(height));
  }
  function save() { try { storage.setItem(HEIGHT_KEY, String(wanted)); } catch { /* 不影响编辑。 */ } }
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    drag = { y: event.clientY, height: input.getBoundingClientRect().height };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (!drag) return;
    wanted = clampHeight(drag.height + drag.y - event.clientY, panel.clientHeight);
    apply();
  });
  const finish = () => { if (drag) { drag = null; if (wanted) save(); } };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('lostpointercapture', finish);
  handle.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    wanted = clampHeight(input.getBoundingClientRect().height + (event.key === 'ArrowUp' ? 20 : -20), panel.clientHeight);
    apply(); save();
  });
  const observer = new window.ResizeObserver(apply);
  observer.observe(panel);
  observer.observe(host);
  apply();
  return { apply, dispose() { tipObserver?.disconnect(); observer.disconnect(); } };
}

module.exports = { mountComposerSize, clampHeight, HEIGHT_KEY };
