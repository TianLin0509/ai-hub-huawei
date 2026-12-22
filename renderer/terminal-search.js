'use strict';

const SEARCH_OPTS = {
  decorations: {
    matchBackground: '#58a6ff66',
    matchBorder: '#58a6ff',
    matchOverviewRuler: '#58a6ff',
    activeMatchBackground: '#f0883e88',
    activeMatchBorder: '#f0883e',
    activeMatchColorOverviewRuler: '#f0883e',
  },
};

function createTerminalSearch(deps) {
  const {
    document,
    getActiveSessionId,
    getTerminalCache,
    getTranscriptRoot = () => null,
    // Whole-session card search (optional): hasOlder() whether older cards are not loaded yet;
    // isMounted(hit) whether that hit's card is on the page; search(q) searches the whole
    // session in the main process; reveal(hit) loads up to that card and returns it.
    historySearch = null,
    setTimeout: later = setTimeout,
    clearTimeout: cancel = clearTimeout,
    now = Date.now,
  } = deps;
  const HISTORY_DEBOUNCE_MS = 300, HISTORY_BUSY_VISIBLE_MS = 500;
  const idleHistory = seq => ({ query: '', sessionId: null, result: null, busy: false, busySession: null, busySince: 0, timer: null, seq, error: '' });
  let history = idleHistory(0);
  // The running reveal (loading older cards up to a hit). Esc, closing the bar or a new query cancels it.
  let reveal = null;
  function cancelReveal() {
    if (!reveal) return;
    historySearch?.cancel?.(reveal.token);
    reveal = null;
  }
  const transcript = require('./transcript-search').createTranscriptSearch(document);

  const el = document.getElementById('terminal-search');
  const input = document.getElementById('terminal-search-input');
  const count = document.getElementById('terminal-search-count');
  const prev = document.getElementById('terminal-search-prev');
  const next = document.getElementById('terminal-search-next');
  const closeBtn = document.getElementById('terminal-search-close');

  function getCached() {
    const cache = getTerminalCache();
    return cache && cache.get(getActiveSessionId());
  }

  // Highlights belong to the session that was searched, not whichever one has focus now:
  // the bar stays open across session switches (Issue #1046).
  let searchedId = null;
  function clearSearched() {
    if (searchedId == null) return;
    const cache = getTerminalCache();
    cache?.get(searchedId)?.searchAddon?.clearDecorations();
    searchedId = null;
  }

  function open() {
    if (!el || !input) return;
    el.style.display = 'flex';
    input.placeholder = getTranscriptRoot() ? (historySearch?.hasOlder() ? '查找整个对话…' : '查找当前已加载的对话…') : '查找终端…';
    cancelReveal();
    input.focus();
    input.select();
    run(1, false);
    scheduleHistorySearch();
  }
  const isCurrent = id => !!historySearch && id != null && id === historySearch.currentId();

  // Hits that are not on the page yet. All of them are older than the loaded cards; earliest first.
  function olderHits() {
    // The bar stays open across session switches: a result only applies to the session it searched.
    if (!historySearch || !history.result || history.query !== input.value || history.sessionId !== historySearch.currentId()) return [];
    const loadedFromEnd = Number(history.result.loadedFromEnd);
    const boundary = Number.isFinite(loadedFromEnd) ? loadedFromEnd : -1;
    return (history.result.hits || []).filter(hit => hit.fromEnd > boundary && !historySearch.isMounted(hit));
  }

  function showCount() {
    if (!count) return;
    const q = input.value;
    if (!q) { count.textContent = ''; count.title = ''; return; }
    const pos = transcript.position();
    const parts = [pos.query === q ? `${pos.index + 1} / ${pos.total}` : '0 / 0'];
    const older = olderHits();
    const olderCount = older.reduce((sum, hit) => sum + (hit.count || 1), 0);
    let title = '';
    if (reveal && isCurrent(reveal.sessionId)) {
      const total = Number(history.result?.totalTurns) || 0;
      parts.push(reveal.cards && total ? `正在加载更早记录 · ${Math.min(reveal.cards, total)} / ${total} · Esc 取消` : '正在加载更早记录… Esc 取消');
    }
    else if (history.busy && isCurrent(history.busySession) && now() - history.busySince >= HISTORY_BUSY_VISIBLE_MS) parts.push('正在搜索更早的记录…');
    else if (history.error && history.query === q && isCurrent(history.sessionId)) { parts.push('更早的记录未能搜索'); title = history.error; }
    else if (olderCount) { parts.push(`更早 ${olderCount} 处`); title = '这些结果在尚未加载的更早记录里；按 Shift+Enter 或 ↑ 跳转，会自动加载附近的卡片'; }
    count.textContent = parts.join(' · ');
    count.title = title;
  }

  function resetHistory() {
    cancelReveal();
    if (history.timer) cancel(history.timer);
    history = idleHistory(history.seq + 1);
  }

  function scheduleHistorySearch({ immediate = false } = {}) {
    if (!historySearch) return;
    if (history.timer) cancel(history.timer);
    history.timer = null;
    const q = input.value;
    if (!q || !getTranscriptRoot() || !historySearch.hasOlder()) { resetHistory(); return; }
    const seq = ++history.seq;
    history.timer = later(async () => {
      history.timer = null;
      const sessionId = historySearch.currentId();
      history.busy = true; history.busySession = sessionId; history.busySince = now();
      const busyTick = later(() => { if (seq === history.seq && history.busy) showCount(); }, HISTORY_BUSY_VISIBLE_MS);
      let result = null, error = '';
      try { result = await historySearch.search(q); }
      catch (err) { error = (err && err.message) || String(err); }
      cancel(busyTick);
      if (seq !== history.seq || input.value !== q) return;
      // Switched session while searching: drop this result and search the session now shown.
      if (historySearch.currentId() !== sessionId) { history.busy = false; scheduleHistorySearch({ immediate: true }); return; }
      history.busy = false; history.query = q; history.sessionId = sessionId; history.result = result && !result.error ? result : null;
      history.error = error || (result && result.error) || '';
      showCount();
      // Nothing on the loaded cards but older hits exist: jump to the nearest one.
      // The loaded-card count may still describe the session shown when the user typed (the
      // bar is shared): count again on the page now shown before deciding.
      const root = getTranscriptRoot();
      if (!immediate && root && olderHits().length) {
        const local = transcript.find(root, q, 1, false);
        if (local.total === 0) { const older = olderHits(); if (older.length) void revealHit(older[older.length - 1], q); }
        else showCount();
      }
    }, immediate ? 0 : HISTORY_DEBOUNCE_MS);
  }

  async function revealHit(hit, q, direction = 1) {
    // A reveal still running for another session (the bar stayed open across a switch) gives way.
    if (reveal && reveal.sessionId !== historySearch.currentId()) cancelReveal();
    if (reveal) return;
    const sessionId = historySearch.currentId();
    const mine = { token: { cancelled: false }, cards: 0, sessionId };
    reveal = mine; showCount();
    let card = null;
    try {
      card = await historySearch.reveal(hit, { token: mine.token, onProgress: ({ cards }) => { if (reveal === mine) { mine.cards = cards; showCount(); } } });
    } catch (err) { console.warn('[card-search] reveal failed:', err); }
    finally { if (reveal === mine) reveal = null; }
    if (mine.token.cancelled) return;
    // Switched to another session while loading: never locate in the session now shown.
    if (historySearch.currentId() !== sessionId) { showCount(); return; }
    let root = getTranscriptRoot();
    if (input.value !== q || !root) { showCount(); return; }
    // Collect the text of the freshly loaded cards in short slices before the find, so it
    // does not become one long block on a page with a thousand cards.
    if (transcript.prepare) {
      reveal = mine; showCount();
      try { await transcript.prepare(root); } finally { if (reveal === mine) reveal = null; }
      if (mine.token.cancelled || historySearch.currentId() !== sessionId) { showCount(); return; }
      root = getTranscriptRoot();
      if (input.value !== q || !root) { showCount(); return; }
    }
    transcript.find(root, q, direction, false, { within: card });
    // The hit may sit in a part the card does not render (such as thinking): bring the card into view at least.
    const current = transcript.position().current;
    if (card && !(current && card.contains(current.startContainer))) { root._cardFollowController?.pause(); card.scrollIntoView({ block: 'center' }); }
    showCount();
    // More cards are on the page now: refresh where the loaded part begins (index is cached, cheap).
    scheduleHistorySearch({ immediate: true });
  }

  function close() {
    if (!el) return;
    el.style.display = 'none';
    resetHistory();
    transcript.clear();
    clearSearched();
    if (count) { count.textContent = ''; count.title = ''; }
    const cached = getCached();
    if (cached && !getTranscriptRoot()) cached.terminal?.focus?.();
  }

  function run(direction, advance = true) {
    if (!input || !count) return;
    const root = getTranscriptRoot();
    if (root) {
      clearSearched();
      const q = input.value;
      // The bar stayed open across a session switch: search the whole of the session now shown.
      if (historySearch && q && !history.busy && history.sessionId !== historySearch.currentId()) scheduleHistorySearch({ immediate: true });
      const pos = transcript.position();
      const older = advance ? olderHits() : [];
      // Stepping back past the first loaded match (or forward past the last, wrapping)
      // continues into the older hits that are not loaded yet.
      if (older.length && pos.query === q && pos.root === root
          && (pos.total === 0 || (direction < 0 && pos.index <= 0) || (direction > 0 && pos.index >= pos.total - 1))) {
        void revealHit(direction < 0 ? older[older.length - 1] : older[0], q, direction);
        return;
      }
      transcript.find(root, q, direction, advance);
      showCount();
      return;
    }
    transcript.clear();
    resetHistory();
    count.title = '';
    const activeId = getActiveSessionId();
    if (searchedId !== activeId) clearSearched();
    const cached = getCached();
    if (!cached || !cached.searchAddon) { count.textContent = ''; return; }
    const q = input.value;
    if (!q) {
      cached.searchAddon.clearDecorations();
      searchedId = null;
      count.textContent = '';
      return;
    }
    const found = direction >= 0
      ? cached.searchAddon.findNext(q, SEARCH_OPTS)
      : cached.searchAddon.findPrevious(q, SEARCH_OPTS);
    searchedId = activeId;
    count.textContent = found ? '' : 'no match';
  }

  function init() {
    if (!el || !input || !count || !prev || !next || !closeBtn) return;
    input.addEventListener('input', () => { cancelReveal(); run(1, false); scheduleHistorySearch(); });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); run(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    prev.addEventListener('click', () => run(-1));
    next.addEventListener('click', () => run(1));
    closeBtn.addEventListener('click', close);
  }

  return {
    close,
    init,
    open,
    run,
  };
}

module.exports = {
  SEARCH_OPTS,
  createTerminalSearch,
};
