'use strict';
// 会话原地换后台（卡片改用终端方式）时，输入栏怎么交接：
// 换之前旧输入栏原样留在屏上照常打字（hold）；正在输入法组字就等这个词打完（composed）；
// 换的那一刻记下焦点和光标位置（take），新输入栏挂好后放回去（restore）。
// 文字由草稿带过去，这里不管文字、不发 IPC。
function createComposerHandover({ document, window }) {
  const held = new Map(), heldAt = new Map(); // sessionId -> 旧输入框 / 留下的时刻
  let composingBox = null, waiters = [];
  const settle = () => { const list = waiters; waiters = []; for (const done of list) done(); };
  document.addEventListener('compositionstart', event => { composingBox = event.target; }, true);
  document.addEventListener('compositionend', () => { composingBox = null; if (waiters.length) window.setTimeout(() => { if (!composingBox) settle(); }, 0); }, true);

  function hold(sessionId, bar) {
    const box = bar?.dataset?.sessionId === String(sessionId) ? bar.querySelector('.floating-input-box') : null;
    if (!box) return false;
    held.set(sessionId, box); heldAt.set(sessionId, Date.now());
    return true;
  }
  const isHeld = (sessionId, withinMs = Infinity) => held.has(sessionId) && Date.now() - heldAt.get(sessionId) < withinMs;
  const isComposing = sessionId => {
    const box = held.get(sessionId);
    return !!box && box.isConnected && !!composingBox && (composingBox === box || box.contains(composingBox));
  };
  const composed = sessionId => (isComposing(sessionId) ? new Promise(resolve => waiters.push(resolve)) : Promise.resolve());

  // 光标在框里第几个字（按文本节点数）；没有焦点返回 null。
  function caretOf(box) {
    if (!box || document.activeElement !== box) return null;
    const selection = window.getSelection();
    if (!selection?.rangeCount || !box.contains(selection.getRangeAt(0).startContainer)) return { text: box.textContent, start: null, end: null };
    const range = selection.getRangeAt(0), head = document.createRange();
    head.selectNodeContents(box); head.setEnd(range.startContainer, range.startOffset);
    const start = head.toString().length;
    return { text: box.textContent, start, end: start + range.toString().length };
  }
  function take(sessionId, dispose) {
    if (!held.has(sessionId)) return null;
    const caret = caretOf(held.get(sessionId));
    held.delete(sessionId);
    dispose();
    settle();
    return caret;
  }
  function pointAt(box, offset) {
    const walker = document.createTreeWalker(box, window.NodeFilter.SHOW_TEXT);
    let left = offset, node = walker.nextNode(), last = null;
    for (; node; last = node, node = walker.nextNode()) { if (left <= node.length) return [node, left]; left -= node.length; }
    return last ? [last, last.length] : [box, 0];
  }
  // 新框里文字一样就放回原处，不一样（多行、粘贴块重新排过）放到末尾。
  function restore(caret, box, toEnd) {
    if (!caret || !box) return false;
    box.focus();
    if (caret.start === null || box.textContent !== caret.text) { toEnd(box); return true; }
    const range = document.createRange();
    range.setStart(...pointAt(box, caret.start)); range.setEnd(...pointAt(box, caret.end));
    const selection = window.getSelection();
    selection.removeAllRanges(); selection.addRange(range);
    return true;
  }
  const drop = sessionId => { if (held.delete(sessionId)) settle(); };
  return { hold, isHeld, isComposing, composed, take, restore, drop };
}
module.exports = { createComposerHandover };
