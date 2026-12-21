'use strict';

// 卡片划词「问一下」（2026-12-21）：在会话卡片（正文、思考块、代码块）里选中文字、松开鼠标后，
// 选区旁浮出「问一下」，点它打开现有的问一下抽屉（renderer/ask-aside-ui.js），把选中文字作为引用带进去。
// 和已有的「❝ 引用」浮钮（renderer/card-quote.js）并排：引用浮钮在时贴在它左边，不在时（如思考块）自己占选区右上角。
// 不弹：选区不到 2 个字、还没松开鼠标、选区在输入框或问一下抽屉里、当前会话不支持问一下（含卡片方式的 Claude Code / Codex，
// 服务端只支持它们的终端会话）、选区不属于当前会话、设置里关掉了。
// 收起：Esc、点别处、滚动。

const MIN_CHARS = 2;
const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], .ask-aside';

function countChars(text) {
  return Array.from(String(text || '').replace(/\s+/g, '')).length;
}

function createCardSelectionAskButton({
  document,
  window,
  getAskUi = () => window.__askAsideUi || null,
  getCardSessionId = () => null,
  quoteController = null,
  readSelection = null,
  enabled = () => document.documentElement?.dataset?.cardSelectionAsk !== 'off',
}) {
  let button = null;
  let pending = null;
  let dragging = false; // 左键还按着（拖选中）：不浮出，键盘事件也不例外

  function hide() {
    if (button) button.hidden = true;
    pending = null;
  }

  function nodeElement(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  // 只认聊天视图里的会话卡片；群聊成员卡片没有对应的单会话问一下，不弹。
  function findCard(node) {
    if (!node || !node.closest) return null;
    if (node.closest(EDITABLE)) return null;
    const card = node.closest('.msg-overlay .turn-card');
    if (!card || card.closest('[data-group-member]')) return null;
    return card;
  }

  function ensureButton() {
    if (button) return button;
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'card-ask-float';
    button.textContent = '问一下';
    button.title = '把选中的这段带进「问一下」，基于这个会话的上下文另开后台回答，不打断会话';
    button.hidden = true;
    // 按下时别让选区消失。
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      const current = pending;
      hide();
      // 点之前切了会话、卡片已不在页面上或已问不了：丢弃，不把上一会话的选文带进当前会话。
      if (current && (!current.card.isConnected || !askable(current.card) || current.sessionId !== currentSessionId())) return;
      try { quoteController?.hide?.(); } catch {}
      if (!current) return;
      const ui = getAskUi();
      if (!ui || typeof ui.openWithQuote !== 'function') return;
      try { window.getSelection().removeAllRanges(); } catch {}
      ui.openWithQuote(current.text);
    });
    document.body.appendChild(button);
    return button;
  }

  function currentSessionId() {
    const ui = getAskUi();
    return ui && typeof ui.currentSessionId === 'function' ? ui.currentSessionId() : null;
  }

  function askable(card) {
    if (!enabled()) return false;
    const ui = getAskUi();
    if (!ui || typeof ui.openWithQuote !== 'function' || !ui.button || ui.button.hidden) return false;
    // 卡片方式的 Claude Code / Codex 会话问一下一直不可用：不浮出，免得点了只看到「不支持」。
    if (typeof ui.quoteBlocked === 'function' && ui.quoteBlocked()) return false;
    const current = typeof ui.currentSessionId === 'function' ? ui.currentSessionId() : null;
    const owner = getCardSessionId(card);
    // 卡片属于别的会话（如分屏另一侧）时不弹：问一下只问当前会话。
    if (owner && current && String(owner) !== String(current)) return false;
    return true;
  }

  function evaluate() {
    const selection = window.getSelection && window.getSelection();
    if (dragging || !selection || selection.rangeCount < 1 || selection.isCollapsed) { hide(); return; }
    const anchor = nodeElement(selection.anchorNode);
    const focus = nodeElement(selection.focusNode);
    const card = anchor && findCard(anchor);
    if (!card || !focus || findCard(focus) !== card || !askable(card)) { hide(); return; }
    const plain = String(selection.toString() || '');
    if (countChars(plain) < MIN_CHARS) { hide(); return; }
    let text = '';
    try { text = readSelection ? readSelection(selection, card) : ''; } catch { text = ''; }
    if (!String(text || '').trim()) text = plain;
    let rect = null;
    try { rect = selection.getRangeAt(0).getBoundingClientRect(); } catch {}
    if (!rect || (!rect.width && !rect.height)) { hide(); return; }
    pending = { card, text, sessionId: currentSessionId() };
    const el = ensureButton();
    el.hidden = false;
    const width = el.offsetWidth || 60;
    const height = el.offsetHeight || 26;
    const quote = quoteController?.button || null;
    let left, top;
    const qr = quote && !quote.hidden && typeof quote.getBoundingClientRect === 'function' ? quote.getBoundingClientRect() : null;
    if (qr && qr.width) {
      // 贴在「❝ 引用」左边，同一行。
      left = qr.left - width - 4;
      top = qr.top;
    } else {
      left = rect.right - width;
      const above = rect.top - height - 6;
      top = above >= 8 ? above : Math.min(rect.bottom + 6, window.innerHeight - height - 8);
    }
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function init() {
    document.addEventListener('mouseup', event => {
      if (!event.button) dragging = false;
      if (button && event.target && button.contains(event.target)) return;
      // 「❝ 引用」浮钮也在 mouseup 后的下一拍定位；再晚一拍读它的位置。
      window.setTimeout(() => window.setTimeout(evaluate, 0), 0);
    });
    document.addEventListener('keyup', event => {
      if (event.shiftKey || event.key === 'Shift') window.setTimeout(() => window.setTimeout(evaluate, 0), 0);
    });
    window.addEventListener?.('blur', () => { dragging = false; });
    document.addEventListener('mousedown', event => {
      if (!event.button && !(button && event.target && button.contains(event.target))) dragging = true;
      if (button && !button.hidden && !(event.target && button.contains(event.target))) hide();
    });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
    document.addEventListener('scroll', () => { if (button && !button.hidden) hide(); }, true);
    return true;
  }

  return { init, hide, evaluate, get pending() { return pending; }, get button() { return button; } };
}

module.exports = { createCardSelectionAskButton, countChars, MIN_CHARS };
