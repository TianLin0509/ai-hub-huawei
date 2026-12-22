'use strict';
const INITIAL_CARDS = 8, PAGE_CARDS = 24;
// onUserOlder：用户亲手要更早对话（点按钮）时先通知跟随滚动停下，加载收尾才会按看着的那张卡回位；
// 否则拖滚动条/程序滚到顶时跟随状态仍是「贴底」，加载完被拉回最底部（2026-12-06 压测）。
function createCardHistoryPager({ document: doc, activeId, load, onUserOlder = () => {} }) {
  const states = new Map();
  const get = id => { if (!states.has(id)) states.set(id, { limit: INITIAL_CARDS, more: false, busy: false }); return states.get(id); };
  function render(id, container) {
    if (id !== activeId()) return;
    const state = get(id);
    let button = container.querySelector(':scope > .card-history-more');
    if (!state.more) { button?.remove(); return; }
    if (!button) {
      button = doc.createElement('button'); button.type = 'button'; button.className = 'card-history-more';
      button.addEventListener('click', () => { const s = get(id); if (s.more && !s.busy) onUserOlder(id); void more(id, container); });
      container.prepend(button);
    }
    button.disabled = state.busy;
    button.textContent = state.busy ? '正在读取更早对话…' : '↑ 加载更早对话';
  }
  // { limitTo }：Ctrl+F 整段搜索的命中在更早的部分时，一次加载到至少最近 limitTo 条（不用一页页点）。
  // 只认对象参数：旧调用方传的数字照旧忽略，行为与原来一致（顶栏搜索的补载节奏不在本处改）。
  async function more(id, container, request = null) {
    const limitTo = request && typeof request === 'object' ? Number(request.limitTo) || 0 : 0;
    const state = get(id);
    if (!state.more || state.busy || id !== activeId()) return;
    state.busy = true; render(id, container);
    try { await load(id, { incremental: true, older: true, limitTo }); }
    catch (error) { console.warn('[card-history] older page failed:', error); }
    finally { state.busy = false; render(id, container); }
  }
  function bind(container) {
    container.addEventListener('wheel', event => {
      if (event.deltaY < 0 && !event.ctrlKey && !event.metaKey && container.scrollTop < 100
          && !event.target.closest?.('pre,textarea,input,[contenteditable="true"]')) void more(activeId(), container);
    }, { passive: true });
  }
  return { get, render, bind, more, reset(id) { states.delete(id); }, INITIAL_CARDS, PAGE_CARDS };
}
module.exports = { createCardHistoryPager, INITIAL_CARDS, PAGE_CARDS };
