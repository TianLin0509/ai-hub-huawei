'use strict';

// 输入栏把滚轮转给后面的终端；但鼠标停在栏内自己能滚的区域（提问表单、授权详情、多行回答框）时，
// 滚轮归那块区域，滚到头也不转给终端。输入框本身另有规则（滚到头接着滚终端），这里不管它。
function scrollsInsideComposer(target, bar) {
  let node = target?.nodeType === 1 ? target : target?.parentElement;
  if (!node || node.closest?.('.floating-input-box')) return false;
  const view = bar.ownerDocument.defaultView;
  for (; node && node !== bar; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(view.getComputedStyle(node).overflowY)) return true;
  }
  return false;
}

module.exports = { scrollsInsideComposer };
