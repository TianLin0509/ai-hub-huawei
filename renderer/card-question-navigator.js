'use strict';

function normalizeQuestionSummary(value, maxLength = 72) {
  const limit = Math.max(12, Number(maxLength) || 72);
  // 长粘贴的 <pasted_content> 外壳不显示，只显示里面的正文。
  const text = String(require('../core/prompt-submission-receipts').unwrapClaudePasteEnvelope(String(value || '').trim())).replace(/^(?:\s*\[Image #\d+\])+\s*/, '').trimStart()
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/[A-Za-z]:[\\/][^\r\n<>"`]*?\.(?:png|jpe?g|webp|gif)\b/gi, '[图片附件]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]\s)\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '（空问题）';
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function activeQuestionIndexFromTops(tops, anchor, atBottom = false) {
  if (!Array.isArray(tops) || tops.length === 0) return -1;
  if (atBottom) return tops.length - 1;
  let active = 0;
  for (let index = 0; index < tops.length; index += 1) {
    if (Number(tops[index]) <= Number(anchor)) active = index;
    else break;
  }
  return active;
}

function answerTargetFromTops(tops, scrollTop, maxScroll, direction) {
  const targets = tops.map(top => Math.max(0, Math.min(maxScroll, top)));
  return direction === 'up'
    ? targets.findLastIndex(top => top < scrollTop - 2)
    : targets.findIndex(top => top > scrollTop + 2);
}

// 目录要不要重建。cardsOnly（群聊）：只认消息卡的增删和列表容器本身的变化；
// 卡片内部的流式改动不重建（以前每个流式片段都重建目录并量全部卡片位置）。
const isGcCard = node => node?.nodeType === 1 && (node.matches?.('.mr-gc-msg') || !!node.querySelector?.('.mr-gc-msg'));
function recordsNeedRefresh(records, overlay, { cardsOnly = false } = {}) {
  if (cardsOnly) return records.some(r => r.target === overlay || [...r.addedNodes].some(isGcCard) || [...r.removedNodes].some(isGcCard));
  return records.some(r => r.target === overlay || r.target.closest?.('.mr-gc-msg') || r.addedNodes.length || r.removedNodes.length);
}

// 群聊每次整面板重画都会销毁旧目录、新建一个（renderer/meeting-room.js _renderGcPanelInto）；AI 思考中这一下很频繁。
// 新目录接着显示旧目录最后的样子：当前第几问、列表滚到哪、窄窗里点过的「固定」，按会话记在这里（2026-12-04 群聊目录闪烁）。
const carried = new Map();
// 「收起」（2026-12-04 同事诉求）：只留一条窄条，不随鼠标悬停展开、不挡对话；本机全局记住，群聊和单聊共用。
const FOLD_KEY = 'hub.questionDirectoryFolded.v1';
function carry(key, patch) {
  if (!key) return;
  const next = { ...(carried.get(key) || {}), ...patch };
  carried.delete(key); carried.set(key, next);
  if (carried.size > 64) carried.delete(carried.keys().next().value);
}

function createCardQuestionNavigator(options = {}) {
  const doc = options.document || document;
  const win = options.window || window;
  const overlay = options.overlay || doc.getElementById('msg-overlay');
  const root = options.root || doc.getElementById('card-question-nav');
  if (root) root.innerHTML = `<header class="question-directory-head"><strong>问题目录 <span class="question-directory-count"></span></strong><button type="button" class="question-directory-fold" aria-label="收起问题目录" title="收起问题目录（只留窄条）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button><button type="button" class="question-directory-toggle" aria-label="折叠问题目录" title="折叠问题目录"></button><button type="button" class="question-directory-unfold" aria-label="展开问题目录" title="展开问题目录"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg><span class="question-directory-fold-count"></span></button></header><div class="card-question-nav-track"></div><footer class="question-directory-actions">${[['top','到顶部','M5 4h14M6 15l6-6 6 6M12 9v11'],['up','上一个回答','M6 14l6-6 6 6'],['down','下一个回答','M6 10l6 6 6-6'],['latest','回到最新','M5 20h14M6 9l6 6 6-6M12 4v11']].map(([action,label,d])=>`<button type="button" data-directory-action="${action}" title="${label}" aria-label="${label}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg></button>`).join('')}</footer><div class="card-question-nav-tooltip" role="tooltip" hidden><span class="card-question-nav-tooltip-index"></span><span class="card-question-nav-tooltip-summary"></span></div>`;
  // 新建的目录先不带过渡动画：样式在下面第一次量布局时就会被计算，这时还没套上收起/固定的样式，
  // 带着过渡就会从默认的展开宽度缩回去（群聊重画一次闪一次）。第一次排好版后再恢复动画。
  if (root) root.classList.add('directory-instant');
  const track = root && root.querySelector('.card-question-nav-track');
  const tooltip = root && root.querySelector('.card-question-nav-tooltip');
  const tooltipIndex = tooltip && tooltip.querySelector('.card-question-nav-tooltip-index');
  const tooltipSummary = tooltip && tooltip.querySelector('.card-question-nav-tooltip-summary');
  const getCurrentView = typeof options.getCurrentView === 'function' ? options.getCurrentView : () => 'card';
  const getActiveSessionId = typeof options.getActiveSessionId === 'function' ? options.getActiveSessionId : () => null;
  const getTurnById = typeof options.getTurnById === 'function' ? options.getTurnById : () => null;
  const raf = typeof options.requestAnimationFrame === 'function'
    ? options.requestAnimationFrame
    : (callback) => setTimeout(callback, 0);
  const cancelRaf = typeof options.cancelAnimationFrame === 'function'
    ? options.cancelAnimationFrame
    : clearTimeout;

  let entries = [];
  let activeIndex = -1;
  let refreshFrame = null;
  let scrollFrame = null;
  let observer = null;
  let highlightedCard = null;
  let highlightTimer = null;
  let disposed = false;
  let resizeObserver = null, narrow = false, preferenceKey = '', instantFrame = null;
  let toggleState = '';
  // 目录刚新建、群聊还没把消息区滚回原位时，先沿用旧目录的第几问，等第一次滚动（或 600 ms）后再按位置算。
  let heldActive = null, heldTimer = null;
  let trackTop = 0; // 目录列表滚到哪：滚动事件和本文件自己设位置时记下，销毁时不再读 scrollTop（#1227）
  track?.addEventListener('scroll', () => { trackTop = track.scrollTop; }, { passive: true });
  let hovered = false, hoverSuppressed = false, reservedExpanded = null;
  let layoutWidth = null, navigationAnchor = null, anchorFrame = null;
  const layout = options.layoutElement || overlay?.parentElement;
  function rememberNavigation(card) {
    navigationAnchor = card ? {card, sessionId:getActiveSessionId(), epoch:overlay._cardFollowController?.capture().epoch} : null;
  }
  function clearNavigationAnchor() { navigationAnchor = null; }
  // A smooth jump targets a position computed when it started. Cards passed on the way
  // can change height and scroll anchoring can shift the page, so once scrolling goes
  // quiet the target is checked again and corrected. Anything the reader does to scroll
  // clears the navigation anchor, which ends the check.
  let settleCleanup = null;
  function settleJumpOn(card) {
    settleCleanup?.();
    let timer = null, corrections = 0;
    const SETTLE_QUIET_MS = 150, SETTLE_TOLERANCE_PX = 2, SETTLE_MAX_CORRECTIONS = 3;
    const stop = () => { clearTimeout(timer); overlay.removeEventListener('scroll', schedule); settleCleanup = null; };
    function schedule() { clearTimeout(timer); timer = setTimeout(check, SETTLE_QUIET_MS); }
    function check() {
      if (navigationAnchor?.card !== card || !card.isConnected) { stop(); return; }
      const offset = card.getBoundingClientRect().top - overlay.getBoundingClientRect().top - 10;
      if (Math.abs(offset) <= SETTLE_TOLERANCE_PX || corrections >= SETTLE_MAX_CORRECTIONS) { stop(); return; }
      corrections += 1;
      overlay.scrollTo({ top: Math.max(0, overlay.scrollTop + offset), behavior: 'instant' });
      updateActive();
      schedule();
    }
    settleCleanup = stop;
    overlay.addEventListener('scroll', schedule, { passive: true });
    schedule();
  }
  function restoreNavigationAfterLayout() {
    if (!navigationAnchor || anchorFrame !== null) return;
    anchorFrame = raf(() => {
      anchorFrame = null;
      const anchor = navigationAnchor, follow = overlay._cardFollowController;
      if (!anchor || !anchor.card.isConnected || anchor.sessionId !== getActiveSessionId()
          || follow?.isFollowing() || anchor.epoch !== follow?.capture().epoch) return;
      const top = overlay.scrollTop + anchor.card.getBoundingClientRect().top - overlay.getBoundingClientRect().top - 10;
      // Browser anchoring may select a descendant of the preceding response.
      // A deliberate answer/question jump keeps its own anchor across reflow,
      // until the reader scrolls or otherwise changes navigation intent.
      overlay.scrollTo({top:Math.max(0, top), behavior:'instant'});
      updateActive();
    });
  }
  // 目录里已经列出了没加载的旧问题（群聊长历史，card 为空的条目）时，总数就是全部，不再加「+」。
  function olderNotLoaded() { return !entries.some(entry => !entry.card) && !!overlay?.querySelector?.(':scope > .card-history-more'); }
  function directoryKey() { return 'hub.questionDirectoryPinned.v2.' + String(getActiveSessionId() || ''); }
  function storedExpanded() {
    try { return win.localStorage.getItem(preferenceKey) === 'expanded'; }
    catch { return false; }
  }
  function updateLayout() {
    if (!root || !overlay || !layout) return;
    // The old key stored an open-by-default preference; start the pin mode cleanly.
    const key = directoryKey();
    const width = layout.clientWidth;
    const nextNarrow = width < 820;
    // 窗口在宽窄之间切换时，窄窗里点过的「固定」作废；换会话、目录重建都保留各自的。
    if (key === preferenceKey && narrow !== nextNarrow) carry(key, { narrowPinned: null });
    preferenceKey = key; narrow = nextNarrow;
    const isFolded = folded();
    if (isFolded) hovered = false;
    const pinnedExpanded = !isFolded && (narrow ? (carried.get(key)?.narrowPinned ?? false) : storedExpanded());
    const collapsed = isFolded || !(pinnedExpanded || hovered);
    const reflow = layoutWidth !== width || reservedExpanded !== pinnedExpanded;
    layoutWidth = width;
    reservedExpanded = pinnedExpanded;
    root.classList.toggle('directory-collapsed', collapsed);
    root.classList.toggle('directory-pinned', pinnedExpanded);
    root.classList.toggle('directory-hover-open', hovered && !pinnedExpanded);
    root.classList.toggle('directory-auto-collapsed', !pinnedExpanded && !hovered);
    root.classList.toggle('directory-folded', isFolded);
    const space = pinnedExpanded ? '252px' : '54px';
    if (overlay.style.getPropertyValue('--question-directory-space') !== space) overlay.style.setProperty('--question-directory-space', space);
    if (options.layoutElement && layout.style.getPropertyValue('--question-directory-space') !== space) layout.style.setProperty('--question-directory-space', space);
    // 只在状态变了时改按钮：AI 输出时这里每帧都会被调到，反复重写图标会让标题栏跟着重画。
    const nextToggle = `${collapsed}|${pinnedExpanded}|${isFolded}`;
    if (toggleState !== nextToggle) {
      toggleState = nextToggle;
      const toggle = root.querySelector('.question-directory-toggle');
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-pressed', String(pinnedExpanded));
      toggle.setAttribute('aria-label', pinnedExpanded ? '取消固定问题目录' : '固定展开问题目录');
      toggle.title = pinnedExpanded ? '取消固定问题目录' : '固定展开问题目录';
      toggle.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16m${collapsed ? '-6-11-3 3 3 3' : '-6-11 3 3-3 3'}"/></svg>`;
    }
    if (root.classList.contains('directory-instant') && instantFrame === null) {
      instantFrame = raf(() => { instantFrame = raf(() => { instantFrame = null; if (!disposed) root.classList.remove('directory-instant'); }); });
    }
    if (reflow) { overlay._cardFollowController?.request(); restoreNavigationAfterLayout(); }
  }
  function toggleDirectory() {
    const pinnedExpanded = !root.classList.contains('directory-pinned');
    if (narrow) carry(preferenceKey, { narrowPinned: pinnedExpanded });
    else { try { win.localStorage.setItem(preferenceKey, pinnedExpanded ? 'expanded' : 'collapsed'); } catch (e) { console.warn('[question-directory] preference could not be saved:', e.message); } }
    if (!pinnedExpanded) { hovered = false; hoverSuppressed = true; }
    hideTooltip(); updateLayout();
  }
  function folded() {
    try { return win.localStorage.getItem(FOLD_KEY) === '1'; }
    catch { return false; }
  }
  function setFolded(value) {
    try { win.localStorage.setItem(FOLD_KEY, value ? '1' : '0'); }
    catch (e) { console.warn('[question-directory] fold preference could not be saved:', e.message); }
    // 展开时鼠标就在目录上：没固定的目录按悬停展开（否则仍是 38px 窄条，看起来点了没反应），移开后照常收回。
    hovered = !value; hoverSuppressed = !!value;
    hideTooltip(); updateLayout(); updateActive({ keepMarkerVisible: !value });
  }
  function onStripClick(event) {
    // 收起后整条窄条都能点开（按钮以外的空白处）。
    if (root.classList.contains('directory-folded') && !event.target?.closest?.('button')) setFolded(false);
  }
  function onMouseEnter() {
    if (root.classList.contains('directory-folded')) return;
    if (!hoverSuppressed && !root.classList.contains('directory-pinned')) { hovered = true; updateLayout(); }
  }
  function onMouseLeave() {
    hovered = false;
    hoverSuppressed = false;
    hideTooltip();
    updateLayout();
  }
  function navigate(action) {
    heldActive = null;
    hideTooltip();
    clearNavigationAnchor();
    const follow = overlay._cardFollowController;
    if (action === 'latest') { if (follow) follow.follow(); else overlay.scrollTop = overlay.scrollHeight; }
    else {
      follow?.pause();
      if (action === 'top') overlay.scrollTo({top: 0, behavior:'auto'});
      else {
        const {cards, tops, index} = answerTarget(action);
        if (index < 0) return;
        rememberNavigation(cards[index]);
        overlay.scrollTo({top: tops[index], behavior:'auto'});
        flashCard(cards[index]);
      }
    }
    updateActive();
  }

  function answerTarget(direction) {
    const sessionId = String(getActiveSessionId() || '');
    const candidates = options.getAnswerCards ? options.getAnswerCards()
      : [...overlay.querySelectorAll(':scope > .turn-card.assistant:not(.stage-rolled)')].filter(card =>
        !card.dataset.sessionId || card.dataset.sessionId === sessionId);
    const seen = new Set();
    const cards = candidates.filter(card => {
      if (!card.getClientRects().length || card.dataset.phase === 'activity') return false;
      // Progress and result items from one native response share one anchor.
      const key = card.dataset.responseId && JSON.stringify([card.dataset.sessionId,
        card.dataset.responseId, card.dataset.responseAgent, card.dataset.inherited]);
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      return true;
    });
    const origin = overlay.getBoundingClientRect().top;
    const tops = cards.map(card => overlay.scrollTop + card.getBoundingClientRect().top - origin - 10);
    return {cards, tops, index: answerTargetFromTops(tops, overlay.scrollTop,
      Math.max(0, overlay.scrollHeight - overlay.clientHeight), direction)};
  }

  function prefersReducedMotion() {
    try { return !!win.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
    catch { return false; }
  }

  function hideTooltip() {
    if (tooltip) tooltip.hidden = true;
  }

  function showTooltip(entry, button) {
    if (!tooltip || !entry || !button || !root) return;
    if (tooltipIndex) tooltipIndex.textContent = `问题 ${entry.index + 1} / ${entries.length}${olderNotLoaded() ? '+' : ''}`;
    if (tooltipSummary) tooltipSummary.textContent = entry.summary;
    const rootRect = root.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const desired = buttonRect.top - rootRect.top + buttonRect.height / 2;
    tooltip.hidden = false;
    const tooltipHeight = tooltip.getBoundingClientRect().height || 0;
    const half = tooltipHeight / 2;
    const minCenter = Math.max(10, half + 4);
    const maxCenter = Math.max(minCenter, rootRect.height - half - 4);
    tooltip.style.top = `${Math.max(minCenter, Math.min(maxCenter, desired))}px`;
  }

  function setVisible(visible) {
    if (!root || !overlay) return;
    root.hidden = !visible;
    overlay.classList.toggle('question-nav-visible', visible);
    if (!visible) { hovered = false; hoverSuppressed = false; hideTooltip(); }
    // 隐藏时不量布局（2026-10-13：切到后台时这一下强制排版，公司条件下每次约 90 ms）；再显示时照常量。
    if (visible) updateLayout();
  }

  function keepActiveButtonVisible(button) {
    if (!track || !button) return;
    const top = button.offsetTop;
    const bottom = top + button.offsetHeight;
    if (top < track.scrollTop) track.scrollTop = trackTop = top;
    else if (bottom > track.scrollTop + track.clientHeight) {
      track.scrollTop = trackTop = Math.max(0, bottom - track.clientHeight);
    }
  }

  function updateActive({ keepMarkerVisible = true } = {}) {
    if (!overlay || entries.length === 0 || root?.hidden) return -1;
    const overlayRect = overlay.getBoundingClientRect();
    const anchor = overlayRect.top + Math.min(180, overlayRect.height * 0.28);
    const atBottom = overlay.scrollHeight - overlay.scrollTop - overlay.clientHeight < 4;
    let next = heldActive !== null && heldActive < entries.length ? heldActive : activeQuestionIndexFromTops(
      entries.map(entry => entry.card ? entry.card.getBoundingClientRect().top : -Infinity),
      anchor,
      atBottom,
    );
    if (next < 0) return next;
    // 停在已加载的第一问上方（「加载更早」按钮、分隔条那一截）时，高亮夹到已加载的第一问，不落到还没加载的上一问（m16 审查 P2-3）。
    if (heldActive === null && !entries[next]?.card) { const firstLoaded = entries.findIndex(entry => entry.card); if (firstLoaded >= 0) next = firstLoaded; }
    const changed = activeIndex !== next;
    // 长会话性能（2026-10-30 实测：300 轮滚动时这里占 54% CPU）：只在高亮变化或目录刚重建时改按钮，
    // 每帧都重写全部按钮会让下一帧读位置时整页重算样式。
    const rebuilt = entries.some(entry => entry.button.dataset.navSynced !== '1');
    activeIndex = next;
    if (changed || rebuilt) entries.forEach((entry, index) => {
      const active = index === activeIndex;
      entry.button.dataset.navSynced = '1';
      if (entry.button.classList.contains('active') !== active) entry.button.classList.toggle('active', active);
      if (entry.button.tabIndex !== (active ? 0 : -1)) entry.button.tabIndex = active ? 0 : -1;
      if (active) { if (entry.button.getAttribute('aria-current') !== 'true') entry.button.setAttribute('aria-current', 'true'); }
      else if (entry.button.hasAttribute('aria-current')) entry.button.removeAttribute('aria-current');
    });
    const counter = root.querySelector('.question-directory-count');
    // 只加载了最近几张卡、更早的还没读时，总数后加「+」，免得「4/4」看着像全部问题（2026-12-06 压测）。
    const total = `${entries.length}${olderNotLoaded() ? '+' : ''}`;
    const count = `${activeIndex + 1}/${total}`;
    if (counter && counter.textContent !== count) counter.textContent = count;
    const countTitle = olderNotLoaded() ? '更早的问题还没加载，往上滚或点「↑ 加载更早对话」' : '';
    if (counter && counter.title !== countTitle) counter.title = countTitle;
    const foldCount = root.querySelector('.question-directory-fold-count');
    if (foldCount && foldCount.textContent !== total) foldCount.textContent = total;
    // 新目录还在沿用旧状态（消息区没滚回原位）时，底栏按钮也沿用旧目录的可用状态，不按还没还原的位置先算一遍。
    const heldActions = heldActive !== null ? carried.get(directoryKey())?.actions : null;
    const actions = {};
    for (const b of root.querySelectorAll('[data-directory-action]')) {
      const action = b.dataset.directoryAction;
      const disabled = heldActions && action in heldActions ? heldActions[action]
        : action === 'top' ? overlay.scrollTop < 2 : action === 'latest' ? atBottom : answerTarget(action).index < 0;
      actions[action] = disabled;
      if (b.disabled !== disabled) b.disabled = disabled;
    }
    if (!heldActions) carry(directoryKey(), { actions });
    if (changed && keepMarkerVisible) keepActiveButtonVisible(entries[activeIndex]?.button);
    carry(directoryKey(), { activeIndex, count: entries.length });
    return activeIndex;
  }

  function flashCard(card) {
    if (!card) return;
    if (highlightTimer) clearTimeout(highlightTimer);
    if (highlightedCard && highlightedCard !== card) highlightedCard.classList.remove('question-jump-highlight');
    highlightedCard = card;
    card.classList.remove('question-jump-highlight');
    // Restart the short visual confirmation even when clicking the same marker.
    void card.offsetWidth;
    card.classList.add('question-jump-highlight');
    highlightTimer = setTimeout(() => {
      card.classList.remove('question-jump-highlight');
      if (highlightedCard === card) highlightedCard = null;
      highlightTimer = null;
    }, prefersReducedMotion() ? 120 : 700);
  }

  function scrollToQuestion(index, { focusMarker = false } = {}) {
    const entry = entries[index];
    if (!entry || !overlay) return false;
    // 还没加载的旧问题：先加载那一轮再定位。
    if (!entry.card) { heldActive = null; return typeof entry.reveal === 'function' ? entry.reveal({ focusMarker }) !== false : !!(entry.virtual && typeof options.revealQuestion === 'function' && (void revealQuestion(entry, { focusMarker }), true)); }
    heldActive = null;
    overlay._cardFollowController?.pause();
    rememberNavigation(entry.card);
    const overlayRect = overlay.getBoundingClientRect();
    const cardRect = entry.card.getBoundingClientRect();
    const targetTop = Math.max(0, overlay.scrollTop + cardRect.top - overlayRect.top - 10);
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    try { overlay.scrollTo({ top: targetTop, behavior }); }
    catch { overlay.scrollTop = targetTop; }
    settleJumpOn(entry.card);
    activeIndex = index;
    entries.forEach((item, itemIndex) => {
      const active = itemIndex === index;
      item.button.classList.toggle('active', active);
      item.button.tabIndex = active ? 0 : -1;
      if (active) item.button.setAttribute('aria-current', 'true');
      else item.button.removeAttribute('aria-current');
    });
    keepActiveButtonVisible(entry.button);
    flashCard(entry.card);
    if (focusMarker) entry.button.focus();
    return true;
  }

  function markerKeydown(event, index) {
    let target = null;
    if (event.key === 'ArrowUp') target = Math.max(0, index - 1);
    else if (event.key === 'ArrowDown') target = Math.min(entries.length - 1, index + 1);
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = entries.length - 1;
    if (target === null || target === index) return;
    event.preventDefault();
    scrollToQuestion(target, { focusMarker: true });
  }

  function questionTextForCard(card) {
    const turnId = card.dataset.turnId || '';
    const turn = turnId ? getTurnById(turnId) : null;
    if (turn && typeof turn.text === 'string') return turn.assistantContext?.userText ?? turn.text;
    // A skipped card's innerText is empty, so this fallback must render it first.
    const skip = win._cardContentSkip?.();
    // 排除 data-copy-exclude（长引用的「展开」开关等），不把按钮字混进问题目录（#160 复审 P2）。
    const read = () => { const body = card.querySelector('.turn-body'); return body ? require('./visible-card-text').extractVisibleCardText(body) : ''; };
    return skip ? skip.withCardsRendered([card], read) : read();
  }

  function buildEntry(index, card, summary, meta, { unloaded = false } = {}) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'card-question-nav-item' + (unloaded ? ' question-unloaded' : '');
    button.tabIndex = -1;
    button.dataset.questionIndex = String(index);
    button.setAttribute('aria-label', `跳转到问题 ${index + 1}：${summary}`);
    // 不再设 title（2026-12-06）：悬停时浏览器原生的黑底提示会和下面的自定义提示同时出现；读屏靠 aria-label，悬停与聚焦用自定义提示。
    const dot = doc.createElement('span');
    dot.className = 'card-question-nav-dot';
    dot.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span');
    label.className = 'card-question-nav-label';
    label.textContent = `Q${index + 1}`;
    const title = doc.createElement('span'); title.className = 'question-directory-title'; title.textContent = summary;
    const detail = doc.createElement('small'); detail.textContent = meta; title.appendChild(detail);
    button.append(dot, label, title);
    const entry = { index, card, button, summary, meta, unloaded };
    button.addEventListener('click', () => scrollToQuestion(entry.index));
    button.addEventListener('keydown', event => markerKeydown(event, entry.index));
    button.addEventListener('mouseenter', () => showTooltip(entry, button));
    button.addEventListener('mouseleave', hideTooltip);
    button.addEventListener('focus', () => showTooltip(entry, button));
    button.addEventListener('blur', hideTooltip);
    return entry;
  }

  function releaseHeldActive() {
    clearTimeout(heldTimer); heldTimer = null;
    if (heldActive === null) return;
    heldActive = null;
    if (!disposed) updateActive();
  }

  // 点到还没加载的早期提问：先暂停跟随并分页加载卡片到该条附近，再滚动定位。
  async function revealQuestion(entry, { focusMarker = false } = {}) {
    if (!options.revealQuestion || !entry?.virtual || entry.revealing) return false;
    entry.revealing = true;
    heldActive = null;
    overlay._cardFollowController?.pause();
    entry.button.classList.add('question-loading');
    const detail = entry.button.querySelector('small');
    const before = detail ? detail.textContent : '';
    if (detail) detail.textContent = '正在加载这段对话…';
    let card = null;
    try { card = await options.revealQuestion(entry.virtual); }
    catch (error) { console.warn('[question-directory] reveal failed:', error); }
    finally {
      entry.revealing = false;
      entry.button.classList.remove('question-loading');
      if (detail && detail.isConnected) detail.textContent = before;
    }
    if (disposed) return false;
    refresh();
    let target = card ? entries.findIndex(item => item.card === card) : -1;
    if (target < 0 && entry.virtual.id) {
      target = entries.findIndex(item => item.card && item.card.dataset.turnId === String(entry.virtual.id));
    }
    // id 对不上（显示层合并过回合）：取时间上不早于它的第一条已加载提问。
    if (target < 0 && entry.virtual.ts) {
      const at = Date.parse(entry.virtual.ts) || Number(entry.virtual.ts);
      if (Number.isFinite(at) && at > 0) {
        target = entries.findIndex(item => item.card && (Date.parse(getTurnById(item.card.dataset.turnId || '')?.ts) || 0) >= at);
      }
    }
    if (target >= 0 && entries[target].card) return scrollToQuestion(target, { focusMarker });
    return false;
  }

  function refresh() {
    if (disposed || !root || !track || !overlay) return { count: 0, activeIndex: -1, visible: false };
    // 直接调用时取消已排队的那次（init 排了一次、调用方紧接着又同步刷了一次，结果一样，白量一遍位置）。
    if (refreshFrame !== null && win.__hubGcLite !== false) cancelRaf(refreshFrame);
    refreshFrame = null;
    const sessionId = String(getActiveSessionId() || '');
    const cardViewVisible = getCurrentView() === 'card' && !!sessionId && !overlay.classList.contains('hidden');
    const customEntries = cardViewVisible && options.getEntries ? options.getEntries() : null;
    const bridgeMessageKind = () => null;
    const { isTeamMessage } = require('./team-notice-identity');
    const { peerCardFold } = require('./queued-prompt-summary');
    const allSessionUserCards = cardViewVisible && !customEntries
      ? Array.from(overlay.querySelectorAll(':scope > .turn-card.user')).filter(card => (
        !card.dataset.sessionId || card.dataset.sessionId === sessionId
      ))
      : [];
    const cards = customEntries ? customEntries.map(entry => entry.card) : cardViewVisible
      ? allSessionUserCards.filter(card => (
        !bridgeMessageKind(questionTextForCard(card))
        && !isTeamMessage(questionTextForCard(card))
        && !card.dataset.noticeKind
      ))
      : [];

    // 长对话分页只挂最近几页时：更早的提问从整段索引补在前面（不提前加载卡片，点到再按需分页加载）。
    const loadedTurnIds = new Set(allSessionUserCards.map(card => card.dataset.turnId).filter(Boolean));
    const rawUnloaded = cardViewVisible && !customEntries && typeof options.getUnloadedQuestions === 'function'
      ? (options.getUnloadedQuestions() || [])
      : [];
    const firstLoadedAt = loadedTurnIds.size
      ? rawUnloaded.findIndex(q => q && loadedTurnIds.has(String(q.id)))
      : -1;
    const earlierPool = firstLoadedAt >= 0 ? rawUnloaded.slice(0, firstLoadedAt) : rawUnloaded;
    const virtual = earlierPool.filter(q => (
      q
      && !q.systemNotice
      && String(q.text || '').trim()
      && !loadedTurnIds.has(String(q.id))
      && !bridgeMessageKind(q.text)
      && !isTeamMessage(q.text)
      && !peerCardFold(q.text)
      && !/^soft-compact-/.test(String(q.clientSubmissionId || ''))
    ));

    const total = virtual.length + cards.length;
    root.classList.toggle('dense', total > 12);
    root.classList.toggle('very-dense', total > 28);
    if (total < 1) {
      track.replaceChildren();
      entries = [];
      activeIndex = -1;
      heldActive = null; clearTimeout(heldTimer); heldTimer = null;
      setVisible(false);
      return { count: total, activeIndex, visible: false };
    }

    // 群聊与单聊局部更新时：问题列表没变就不动目录 DOM，只换卡片引用；变了也只换变了的那几条，
    // 避免整表清空重建让列表回顶、标题栏和高亮跟着重画。
    const fresh = entries.length === 0;
    const previous = entries;
    const { formatBeijingClock } = require('../core/beijing-time');
    const items = [
      ...virtual.map(q => {
        const time = q.ts ? formatBeijingClock(q.ts) : '';
        return {
          card: null,
          virtual: q,
          unloaded: true,
          summary: normalizeQuestionSummary(q.text),
          meta: time || '较早的提问',
          reveal: null,
        };
      }),
      ...cards.map((card, cardIndex) => {
        const raw = customEntries?.[cardIndex]?.text ?? questionTextForCard(card);
        const turn = card ? getTurnById(card.dataset.turnId || '') : null;
        const timestamp = customEntries?.[cardIndex]?.timestamp || turn?.ts || turn?.timestamp;
        const time = timestamp ? formatBeijingClock(timestamp) : '';
        return {
          card,
          virtual: null,
          unloaded: !card,
          summary: normalizeQuestionSummary(raw),
          meta: customEntries?.[cardIndex]?.meta || time || '用户提问',
          reveal: customEntries?.[cardIndex]?.reveal || null,
        };
      }),
    ];
    const next = items.map((item, index) => {
      const old = previous[index];
      if (old && old.summary === item.summary && old.meta === item.meta && !!old.unloaded === !!item.unloaded) {
        old.index = index;
        old.card = item.card;
        old.virtual = item.virtual;
        old.reveal = item.reveal;
        return old;
      }
      const entry = buildEntry(index, item.card, item.summary, item.meta, { unloaded: item.unloaded });
      entry.virtual = item.virtual;
      entry.reveal = item.reveal;
      return entry;
    });
    entries = next;
    if (previous.length !== next.length || next.some((entry, index) => entry !== previous[index])) {
      const children = track.children;
      const kept = new Set(next.map(entry => entry.button));
      next.forEach((entry, index) => {
        const current = children[index];
        if (current === entry.button) return;
        // 换掉的那条原位替换；插入会把后面所有按钮各挪一位。
        if (current && !kept.has(current)) current.replaceWith(entry.button);
        else track.insertBefore(entry.button, current || null);
      });
      while (track.children.length > next.length) track.lastElementChild.remove();
    }
    if (activeIndex >= entries.length) activeIndex = -1;
    const memory = carried.get(directoryKey());
    if (fresh && memory && memory.count === entries.length && memory.activeIndex >= 0) {
      // 群聊整面板重画后新建的目录：消息区要稍后才滚回原位，这之前沿用旧目录的第几问和列表位置。
      heldActive = memory.activeIndex;
      clearTimeout(heldTimer);
      heldTimer = setTimeout(releaseHeldActive, 600);
    }
    setVisible(true);
    if (fresh && memory && Number.isFinite(memory.trackTop)) { track.scrollTop = memory.trackTop; trackTop = memory.trackTop; }
    updateActive({ keepMarkerVisible: false });
    return { count: entries.length, activeIndex, visible: true };
  }

  function scheduleRefresh() {
    if (disposed || refreshFrame !== null) return;
    refreshFrame = raf(refresh);
  }

  function onScroll() {
    if (disposed || scrollFrame !== null) return;
    scrollFrame = raf(() => {
      scrollFrame = null;
      if (heldActive !== null) { heldActive = null; clearTimeout(heldTimer); heldTimer = null; }
      updateActive();
    });
  }

  function init() {
    if (!root || !track || !overlay) return false;
    overlay.addEventListener('scroll', onScroll, { passive: true });
    for (const type of ['wheel','touchstart','pointerdown','keydown']) overlay.addEventListener(type, clearNavigationAnchor, {passive:true});
    if (typeof win.MutationObserver === 'function') {
      // 群聊（getEntries）：目录只由提问卡组成，成员回答流式输出时卡片内部每秒改动多次，
      // 以前每次都重建整个目录并量全部卡片位置（强制排版）。现在只在消息卡增删时重建；
      // 卡片变高引起的高亮变化由滚动事件照常更新。win.__hubGcLite=false 恢复旧判定。
      observer = new win.MutationObserver(records => {
        if (recordsNeedRefresh(records, overlay, { cardsOnly: !!options.getEntries && win.__hubGcLite !== false })) scheduleRefresh();
      });
      observer.observe(overlay, { childList: true, subtree: !!options.getEntries });
    }
    root.querySelector('.question-directory-toggle').addEventListener('click', toggleDirectory);
    root.querySelector('.question-directory-fold')?.addEventListener('click', () => setFolded(true));
    root.querySelector('.question-directory-unfold')?.addEventListener('click', () => setFolded(false));
    root.addEventListener('click', onStripClick);
    root.addEventListener('mouseenter', onMouseEnter);
    root.addEventListener('mouseleave', onMouseLeave);
    root.querySelectorAll('[data-directory-action]').forEach(b => b.addEventListener('click', () => navigate(b.dataset.directoryAction)));
    if (typeof win.ResizeObserver === 'function' && layout) { resizeObserver = new win.ResizeObserver(updateLayout); resizeObserver.observe(layout); }
    scheduleRefresh();
    return true;
  }

  function dispose() {
    // 用滚动时记下的位置，不在这里读 scrollTop：群聊整面重画前一刻读它会白白强制排版一次旧页面（#1227）。
    if (track && preferenceKey && entries.length) carry(preferenceKey, { trackTop });
    disposed = true;
    clearTimeout(heldTimer);
    if (instantFrame !== null) cancelRaf(instantFrame);
    if (refreshFrame !== null) cancelRaf(refreshFrame);
    if (scrollFrame !== null) cancelRaf(scrollFrame);
    if (anchorFrame !== null) cancelRaf(anchorFrame);
    if (highlightTimer) clearTimeout(highlightTimer);
    observer?.disconnect(); resizeObserver?.disconnect();
    root?.removeEventListener('mouseenter', onMouseEnter);
    root?.removeEventListener('click', onStripClick);
    root?.removeEventListener('mouseleave', onMouseLeave);
    overlay?.removeEventListener('scroll', onScroll);
    for (const type of ['wheel','touchstart','pointerdown','keydown']) overlay?.removeEventListener(type, clearNavigationAnchor);
    if (highlightedCard) highlightedCard.classList.remove('question-jump-highlight');
    entries = [];
    setVisible(false);
  }

  return {
    dispose,
    init,
    refresh,
    scheduleRefresh,
    scrollToQuestion,
    updateActive,
    updateLayout,
    getState: () => ({
      count: entries.length,
      activeIndex,
      visible: !!root && !root.hidden,
      collapsed: root?.classList.contains('directory-collapsed'),
      folded: root?.classList.contains('directory-folded'),
      autoCollapsed: root?.classList.contains('directory-auto-collapsed'),
      summaries: entries.map(entry => entry.summary),
    }),
  };
}

module.exports = {
  recordsNeedRefresh,
  answerTargetFromTops,
  activeQuestionIndexFromTops,
  createCardQuestionNavigator,
  normalizeQuestionSummary,
};
