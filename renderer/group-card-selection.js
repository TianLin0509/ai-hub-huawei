'use strict';

// The existing multi-select controller owns selection and clipboard feedback.
// This adapter supplies group message identity and member names, while the
// stable panel survives replacement of the conversation's child nodes.
function mountGroupCardSelection({ panel, getMeetingId, extractText, copyText, hasMore = () => false, loadAll = () => Promise.resolve() }) {
  const document = panel.ownerDocument, window = document.defaultView;
  const bar = document.createElement('div');
  bar.className = 'card-multi-select-bar gc-multi-select-bar';
  bar.hidden = true;
  bar.innerHTML = '<span class="cms-count" aria-live="polite"></span>'
    + '<button type="button" class="cms-btn" data-multi-all>全选</button>'
    + '<button type="button" class="cms-btn cms-primary" data-multi-copy>一键复制</button>'
    + '<button type="button" class="cms-btn" data-multi-exit>取消</button>';
  panel.before(bar);
  const body = card => card.querySelector('.gc-journal-text') || card.querySelector('.mr-gc-bubble');
  const controller = require('./card-multi-select').createCardMultiSelectController({
    document, window, container: panel, copyText,
    getActiveSessionId: getMeetingId,
    cardSelector: '.mr-gc-msg', getCardId: card => card.dataset.gcMsgId,
    passThroughSelector: '[data-gc-history-more]', hasMore,
    // Empty/pending/status placeholders and search-hidden cards cannot silently
    // inflate the selected count. Only the current rendered message range is selected.
    getCards: root => [...root.querySelectorAll('.mr-gc-msg[data-gc-msg-id]')]
      .filter(card => card.dataset.gcMsgId && !card.classList.contains('pending')
        && card.getClientRects().length && window.getComputedStyle(card).display !== 'none'
        && !card.querySelector('.mr-gc-empty-placeholder,.mr-gc-waiting') && body(card)?.textContent.trim()),
    getEntry: card => ({
      role: card.classList.contains('mine') ? 'user' : 'assistant',
      sender: card.querySelector('.mr-gc-name')?.textContent.trim() || 'AI',
      text: extractText(body(card)),
      time: card.dataset.readTurn ? `第 ${card.dataset.readTurn} 轮` : '',
    }),
    elements: { bar, count: bar.querySelector('.cms-count'), all: bar.querySelector('[data-multi-all]'),
      copy: bar.querySelector('[data-multi-copy]'), exit: bar.querySelector('[data-multi-exit]') },
  });
  // 长历史只画了最近几轮（#1227）：还有没加载的轮时，「全选」先分批把它们全加载出来，再由选择控制器全选。
  // 拦在选择控制器之前（同一按钮上的捕获监听先跑），加载期间按钮显示进度、不能重复点（m16 审查 P1-5）。
  const all = bar.querySelector('[data-multi-all]');
  const loadAllThenSelect = event => {
    if (all.dataset.mode === 'clear' || !hasMore()) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (all.dataset.loading) return;
    all.dataset.loading = '1'; all.disabled = true; all.textContent = '正在加载全部…';
    // 记下点全选时的群：加载期间切到别的群（又进了多选）就不替新群全选，只把按钮复原（m16 复审 P2-R3）。
    const mid = getMeetingId();
    Promise.resolve().then(loadAll)
      .catch(error => console.warn('[group-select] load all failed:', error.message))
      .finally(() => {
        delete all.dataset.loading; all.disabled = false;
        if (getMeetingId() === mid) controller.selectAll(); else if (controller.isActive()) controller.syncDom();
      });
  };
  all.addEventListener('click', loadAllThenSelect, true);
  controller.init();
  const enter = event => {
    const button = event.target.closest('[data-gc-multi-select]');
    if (!button) return;
    event.preventDefault(); event.stopPropagation();
    panel.querySelector('.mr-gc-messages')?._cardFollowController?.pause();
    controller.enter(button.closest('.mr-gc-msg')?.dataset.gcMsgId);
  };
  panel.addEventListener('click', enter);
  return {
    // 没在多选时整面重画出来的都是新卡，不带勾选状态：不用逐张量可见性（每次都强制排版，#1227）。
    sync() { controller.setVisible(!!getMeetingId()); if (controller.isActive()) controller.syncDom(); },
    hide() { controller.setVisible(false); },
    destroy() { controller.destroy(); panel.removeEventListener('click', enter); all.removeEventListener('click', loadAllThenSelect, true); bar.remove(); },
  };
}

module.exports = { mountGroupCardSelection };
