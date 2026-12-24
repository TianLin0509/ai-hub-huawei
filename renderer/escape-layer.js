'use strict';
// 整页面板按 Esc 退出前先问一句：这一下 Esc 是不是在关上面的浮层（设置、主题、对话框）。
// 浮层自己的 Esc 处理可能先跑、跑完就看不出它开着过，所以在捕获阶段先记下来。
const LAYERS = '#config-modal, #options-menu, #theme-menu, #home-bg-panel, #display-preset-settings, dialog[open]';
const seen = new WeakMap(); // document -> 刚才那次 Esc 按下时有没有浮层开着
function watchEscapeLayers(doc) {
  if (!seen.has(doc)) {
    seen.set(doc, false);
    doc.addEventListener('keydown', event => {
      if (event.key === 'Escape') seen.set(doc, [...doc.querySelectorAll(LAYERS)].some(el => el.getClientRects().length > 0));
    }, true);
  }
  return () => seen.get(doc) === true;
}
module.exports = { watchEscapeLayers };
