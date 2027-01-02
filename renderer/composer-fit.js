'use strict';

// 输入框底部工具条放不下时按优先级让位，不出横向滚动条、不把字截掉（巡逻 2026-12-05：
// 1440 宽、右侧号池额度面板展开时，一打字「Enter 发送」提示出现，工具条被挤出滚动条，「速度 · 快速」被截成半个字）。
// 级别写在 .composer 的 data-fit 上，样式见 styles/fixed-session-layout.css：
//   1 收起「Enter 发送」提示（输入框占位符里已写了按键说明）；
//   2 再把各个小标签收紧（间距、内边距、推理图标和下拉箭头）；
//   3 仍放不下（如分屏半宽）就让工具条换行、输入栏向上长高，发送键始终在栏内。
const MAX_FIT = 3;
// 让过位以后，容器至少变宽这么多（或小标签变少）才值得回退重试。
const RELAX_WIDEN_PX = 4;

function overflowing(tuningControls, rail) {
  return tuningControls.scrollWidth > tuningControls.clientWidth + 1
    || (!!rail && rail.scrollWidth > rail.clientWidth + 1);
}

function visible(el) { return !!el && !!el.getClientRects && el.getClientRects().length > 0; }
// 第 3 级允许分组里的按钮直接参与外层换行（display: contents）。
// 分组本身没有矩形，仍要从可见的工具栏检测窗口重新变宽。
function canMeasure(composer, tuningControls, rail) {
  return visible(tuningControls) ||
    (composer?.dataset.fit === '3' && tuningControls && !tuningControls.hidden && visible(rail));
}
function shownChildren(tuningControls) { return [...(tuningControls.children || [])].filter(child => !child.hidden).length; }
function basisOf(tuningControls, rail) { return { width: (rail || tuningControls).clientWidth, kids: shownChildren(tuningControls) }; }

// 只读判断要不要重算：溢出了要升级；已让过位时，只有容器变宽或小标签变少才试着回退。
// 每秒的时钟、按键、提示显隐这类不改容器宽度的变化不动布局（3 级换行后右侧空白会落到第二排，不能拿空白宽度判断）。
function needsRefit(composer, tuningControls, rail) {
  if (!canMeasure(composer, tuningControls, rail)) return false;
  if (overflowing(tuningControls, rail)) return true;
  if (!composer.dataset.fit) return false;
  const basis = composer._composerFitBasis;
  if (!basis) return true;
  const now = basisOf(tuningControls, rail);
  return now.width > basis.width + RELAX_WIDEN_PX || now.kids < basis.kids;
}

// 从 0 级往上试，找到第一个放得下的级别；在同一个任务里同步完成，最终布局不变时不会再触发 ResizeObserver。
function fitComposer(composer, tuningControls, rail) {
  if (!composer || !tuningControls) return 0;
  if (!canMeasure(composer, tuningControls, rail)) return Number(composer.dataset.fit || 0);
  let level = 0;
  for (; level <= MAX_FIT; level += 1) {
    if (level) composer.dataset.fit = String(level); else delete composer.dataset.fit;
    if (!overflowing(tuningControls, rail)) break;
  }
  level = Math.min(level, MAX_FIT);
  if (level) composer._composerFitBasis = basisOf(tuningControls, rail); else delete composer._composerFitBasis;
  return level;
}

// onChange：级别变了时回调（输入框被用户拖过高度时，由 composer-size 按新级别重算整栏高度）。
function mountComposerFit({ window, composer, tuningControls, rail, onChange = null }) {
  if (!window || !composer || !tuningControls) return { refit() {}, dispose() {} };
  let frame = 0;
  let disposed = false;
  const run = () => {
    frame = 0;
    if (disposed || !needsRefit(composer, tuningControls, rail)) return;
    const before = composer.dataset.fit || '';
    fitComposer(composer, tuningControls, rail);
    if ((composer.dataset.fit || '') !== before && typeof onChange === 'function') {
      try { onChange(composer.dataset.fit || ''); } catch (error) { console.warn('[composer-fit] 重算输入栏高度失败：', error && error.message); }
    }
  };
  const schedule = () => { if (!frame && !disposed) frame = window.requestAnimationFrame(run); };
  const observers = [];
  if (typeof window.ResizeObserver === 'function') {
    const resize = new window.ResizeObserver(schedule);
    resize.observe(tuningControls);
    if (rail) resize.observe(rail);
    observers.push(resize);
  }
  if (typeof window.MutationObserver === 'function' && rail) {
    // 小标签增减、文字变化（换模型、换档位）、显隐（hidden）、停止键出现（class visible）都可能改变所需宽度。
    // 写入方已做到「值变了才写」，每秒的时钟不会再触发这里。
    const mutation = new window.MutationObserver(records => {
      // 底栏提示消失时释放的宽度不体现在小标签数量上。沿用现有观察器，只在提示收起时放宽一级重算。
      if (composer._composerFitBasis && records?.some(m => m.attributeName === 'hidden' && m.target.hidden
        && m.target.matches('.native-draft-error, .composer-queued-note'))) delete composer._composerFitBasis;
      // A delayed wrap can move Stop between pointer movement and mouse down.
      // Fit after all DOM writes in this task, before the button is painted.
      if (records?.some(m => m.attributeName === 'class' && m.target.matches?.('.floating-input-stop.visible'))) {
        if (frame) window.cancelAnimationFrame(frame);
        run();
      } else schedule();
    });
    mutation.observe(rail, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class'] });
    observers.push(mutation);
  }
  schedule();
  return {
    refit: () => fitComposer(composer, tuningControls, rail),
    dispose() {
      disposed = true;
      for (const o of observers) o.disconnect();
      observers.length = 0;
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}

module.exports = { fitComposer, needsRefit, mountComposerFit, MAX_FIT, RELAX_WIDEN_PX };
