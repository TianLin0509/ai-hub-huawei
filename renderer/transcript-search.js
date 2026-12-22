'use strict';

const SKIP_SELECTOR = 'script,style,button,textarea,[hidden],.turn-meta,.turn-toolbar,.body-fold-toggle,.conversation-long-preview,.stage-rollup,.brief-detail > summary';
// Content inside a closed <details> gets no computed style; each getComputedStyle read
// there forces a full style recalc (a freshly loaded long session held about a thousand
// folded blocks: 7.5 s per find). Those elements use their tag's default display instead.
const INLINE_TAGS = new Set('A ABBR B BDI BDO BR CITE CODE DATA DFN EM I IMG KBD LABEL MARK Q S SAMP SMALL SPAN STRONG SUB SUP TIME U VAR WBR SVG'.split(' '));

// Joins the visible text under root (a newline between blocks) and records each text
// node's offsets. Filters per element, not per text node: a hidden or skipped element
// rejects its whole subtree at once and each element's style is read once
// (239 cards / 78k nodes: 0.4-13 s per find before, about 0.16 s after).
function collectTextRecords(root) {
  const doc = root.ownerDocument, win = doc.defaultView;
  const display = new Map(), folded = new Map();
  // Inside the content of a closed <details> (its own <summary> still shows).
  const inFolded = el => {
    if (el === root || !el.parentElement) return false;
    let f = folded.get(el);
    if (f === undefined) {
      const parent = el.parentElement;
      f = inFolded(parent) || (parent.tagName === 'DETAILS' && !parent.open && !(el.tagName === 'SUMMARY' && parent.querySelector(':scope > summary') === el));
      folded.set(el, f);
    }
    return f;
  };
  const displayOf = el => {
    let d = display.get(el);
    if (d === undefined) {
      d = inFolded(el) ? (el.style.display || (INLINE_TAGS.has(el.tagName) ? 'inline' : 'block')) : win.getComputedStyle(el).display;
      display.set(el, d);
    }
    return d;
  };
  const records = [];
  let text = '', previousBlock;
  const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_ELEMENT | win.NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 1) {
        return node.matches(SKIP_SELECTOR) || (displayOf(node) === 'none' && !node.classList.contains('stage-rolled')) ? win.NodeFilter.FILTER_REJECT : win.NodeFilter.FILTER_SKIP;
      }
      return node.nodeValue && node.parentElement ? win.NodeFilter.FILTER_ACCEPT : win.NodeFilter.FILTER_REJECT;
    },
  });
  let node;
  while ((node = walker.nextNode())) {
    let block = node.parentElement;
    while (block !== root && ['inline', 'contents'].includes(displayOf(block))) block = block.parentElement;
    if (records.length && previousBlock !== block) text += '\n';
    const start = text.length;
    text += node.nodeValue;
    records.push({ node, start, end: text.length });
    previousBlock = block;
  }
  return { text, records };
}

function matchRanges(doc, { text, records }, query) {
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const ranges = [];
  let match, cursor = 0;
  while ((match = pattern.exec(text))) {
    const end = match.index + match[0].length;
    while (cursor < records.length && records[cursor].end <= match.index) cursor++;
    const startNode = records[cursor];
    let last = cursor;
    while (last < records.length && records[last].end < end) last++;
    const endNode = records[last];
    if (!startNode || !endNode) continue;
    const range = doc.createRange();
    range.setStart(startNode.node, match.index - startNode.start);
    range.setEnd(endNode.node, end - endNode.start);
    ranges.push(range);
  }
  return ranges;
}

// The text walk reads computed style; on content-visibility skipped cards that is over
// ten times slower than rendering them for the duration of the walk.
function collectRecordsRendered(root) {
  const win = root.ownerDocument.defaultView || {};
  const skip = root.id === 'msg-overlay' ? win._cardContentSkip?.() : null;
  return skip ? skip.withCardsRendered(root.querySelectorAll(':scope > .turn-card'), () => collectTextRecords(root)) : collectTextRecords(root);
}

// DOM ranges preserve Markdown, copy handlers and streaming card identity.
function collectTranscriptMatches(root, query) {
  if (!root || !query) return [];
  return matchRanges(root.ownerDocument, collectRecordsRendered(root), query);
}

// Consecutive keystrokes reuse one text snapshot, kept per direct child of root (one per
// card): a change inside a card re-collects only that card, and cards added by loading
// older history are collected once. prepare() collects missing cards in short slices so a
// thousand freshly loaded cards never block the page in one go (2026-12-22: one 2.2-2.5 s
// task on a 1040-card session). Inline style changes are ignored: content-visibility
// toggles on scroll and during the walk itself.
const WATCHED_ATTRIBUTES = ['open', 'hidden', 'class', 'data-journal-expanded'];
// 每片 80 张：每片都有一次整页样式重算的固定开销（约 0.2 秒），片太小总时长翻几倍（12 张一片时 1040 张卡多花约 14 秒）。
const PREPARE_BATCH = 80, PREPARE_SLICE_MS = 40;
function createTextRecordCache(win) {
  let root = null, observer = null, assembled = null;
  let segments = new WeakMap();
  function topChild(node) {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    while (el && el.parentElement !== root) el = el.parentElement;
    return el && el.parentElement === root ? el : null;
  }
  function onMutations(list) {
    for (const m of list) {
      assembled = null;
      if (m.target === root) continue; // cards added or removed: assembly only
      const child = topChild(m.target);
      if (child) segments.delete(child);
    }
  }
  function attach(nextRoot) {
    if (nextRoot === root) return;
    observer?.disconnect(); observer = null; root = nextRoot; assembled = null; segments = new WeakMap();
    if (root && typeof win.MutationObserver === 'function') {
      observer = new win.MutationObserver(onMutations);
      observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: WATCHED_ATTRIBUTES });
    }
  }
  function included(child) {
    if (child.nodeType !== 1) return child.nodeType === 3 && !!child.nodeValue;
    if (child.matches(SKIP_SELECTOR)) return false;
    // 收进「阶段汇报」的回答也要搜得到，命中后再摊开（renderer/card-stage-rollup.js）。
    if (child.classList.contains('stage-rolled')) return true;
    return (child.style.display || win.getComputedStyle(child).display) !== 'none';
  }
  const skipper = () => (root && root.id === 'msg-overlay' ? win._cardContentSkip?.() : null);
  function collectBatch(children) {
    const todo = children.filter(child => child.nodeType === 1 && !segments.has(child));
    if (!todo.length) return;
    const run = () => { for (const child of todo) segments.set(child, collectTextRecords(child)); };
    const skip = skipper();
    if (skip) skip.withCardsRendered(todo.filter(child => child.classList?.contains('turn-card')), run); else run();
  }
  function assemble() {
    const children = Array.from(root.childNodes).filter(included);
    collectBatch(children);
    let text = '';
    const records = [];
    for (const child of children) {
      const part = child.nodeType === 3
        ? { text: child.nodeValue, records: [{ node: child, start: 0, end: child.nodeValue.length }] }
        : segments.get(child);
      if (!part || !part.records.length) continue;
      if (records.length) text += '\n';
      const base = text.length;
      text += part.text;
      for (const r of part.records) records.push({ node: r.node, start: r.start + base, end: r.end + base });
    }
    return { text, records };
  }
  function get(nextRoot) {
    attach(nextRoot);
    if (!assembled || !observer) assembled = assemble();
    return assembled;
  }
  // Collect every card not collected yet in slices, yielding between them. Resolves false
  // when root changed or the cache was reset meanwhile.
  async function prepare(nextRoot, { sliceMs = PREPARE_SLICE_MS, yieldTo = () => new Promise(r => win.setTimeout ? win.setTimeout(r, 0) : setTimeout(r, 0)) } = {}) {
    attach(nextRoot);
    const owner = root;
    const pending = () => Array.from(owner.children).filter(child => !segments.has(child) && included(child));
    let started = Date.now();
    for (let todo = pending(); todo.length; todo = pending()) {
      collectBatch(todo.slice(0, PREPARE_BATCH));
      if (Date.now() - started >= sliceMs) {
        await yieldTo();
        if (root !== owner) return false;
        started = Date.now();
      }
    }
    return root === owner;
  }
  function reset() { observer?.disconnect(); observer = null; root = null; assembled = null; segments = new WeakMap(); }
  return { get, prepare, reset };
}

function createTranscriptSearch(document) {
  const win = document.defaultView || {};
  const textCache = createTextRecordCache(win);
  let root = null, query = '', matches = [], index = -1;
  function clear() {
    win.CSS?.highlights?.delete('session-find-all');
    win.CSS?.highlights?.delete('session-find-current');
    textCache.reset();
    root = null; query = ''; matches = []; index = -1;
  }
  // within: after whole-session search loads older cards, land on the first match inside
  // that card (falls back to the normal rule when it has none).
  function find(nextRoot, nextQuery, direction = 1, advance = true, { within = null } = {}) {
    const previous = matches[index];
    const changed = root !== nextRoot || query !== nextQuery;
    root = nextRoot; query = nextQuery;
    matches = root && query ? matchRanges(document, textCache.get(root), query) : [];
    const attachedIndex = changed ? -1 : matches.findIndex(r => previous && r.startContainer === previous.startContainer && r.startOffset === previous.startOffset);
    // History hydration can replace a card between keystrokes. Keep the ordinal
    // when its Range detached instead of jumping back to the first result.
    const priorIndex = changed ? -1 : attachedIndex >= 0 ? attachedIndex : Math.min(index, matches.length - 1);
    // Going backwards lands on the card's last match, going forwards on its first.
    const inside = !within ? -1 : direction < 0 ? matches.findLastIndex(r => within.contains(r.startContainer)) : matches.findIndex(r => within.contains(r.startContainer));
    index = inside >= 0 ? inside : matches.length ? (priorIndex < 0 ? (direction < 0 ? matches.length - 1 : 0)
      : (priorIndex + (advance ? direction : 0) + matches.length) % matches.length) : -1;
    win.CSS?.highlights?.delete('session-find-all');
    win.CSS?.highlights?.delete('session-find-current');
    if (index >= 0) {
      const current = matches[index];
      let parent = current.startContainer.parentElement;
      const article = parent.closest('.mr-gc-msg.gc-journal-long');
      if (article && article.dataset.journalExpanded !== 'true') article.querySelector('.gc-journal-expand')?.click();
      require('./card-stage-rollup').reveal(parent);
      for (let el = parent; el && el !== root; el = el.parentElement) {
        if (el.tagName === 'DETAILS') el.open = true;
        if (el.classList.contains('folded')) {
          el.closest('.turn-card')?.querySelector('[data-action="body-expand"]')?.click();
        }
      }
      if (win.CSS?.highlights && win.Highlight) {
        win.CSS.highlights.set('session-find-all', new win.Highlight(...matches));
        win.CSS.highlights.set('session-find-current', new win.Highlight(current));
      }
      root._cardFollowController?.pause();
      const rect = current.getBoundingClientRect(), bounds = root.getBoundingClientRect();
      if (rect.top < bounds.top + 8 || rect.bottom > bounds.bottom - 8) root.scrollTop += rect.top - bounds.top - root.clientHeight * .4;
    }
    return { index: index + 1, total: matches.length };
  }
  const position = () => ({ root, query, index, total: matches.length, current: matches[index] || null });
  // Before a find over many freshly loaded cards: collect their text in short slices first.
  const prepare = target => textCache.prepare(target);
  return { clear, find, position, prepare };
}
module.exports = { collectTranscriptMatches, collectTextRecords, createTranscriptSearch };
