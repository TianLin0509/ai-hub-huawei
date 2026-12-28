'use strict';
// 统一搜索（2026-12-11，方案 A）：顶栏一个框，一次搜功能、会话、文件、备忘；回车或「查看全部」进结果页，再加上邮件、会议纪要、PPT 页。
//   顶栏下拉：输入时即时出（只查本地，主进程 unisearch:query scope=quick），分组显示，↑↓ 选、回车进结果页（选中某条时回车直接打开它）、Esc 收起；
//   结果页：左栏按来源筛选 + 时间 + 专用搜索入口；中栏带高亮的列表，每页 10 条；右栏预览。慢源（邮件 5–25 秒）逐组追加，
//     进行中显示「搜索中·已用 X 秒」，失败只在本组写一句原因和「去专用搜索」。
//   Ctrl+K 打开这里（原来的命令面板变成其中的「功能」组：功能与设置、常用操作、打开中的会话、最近预览的文件一个不少）；Ctrl+Shift+F 也聚焦同一个框。
// 数据全部来自主进程 unisearch:* / filelib:*（IPC 契约 v1，renderer/filelib-client.js）；「功能」组由本地 feature-search 计算后并入。
// 服务没就绪时：功能组照常可用，会话和文件退回本机能直接找到的（打开中的会话标题、最近预览的文件），并写明原因。
const F = require('./filelib-format');
const P = require('./filelib-preview');
const { hideOtherFullPages } = require('./fullpage-hide');

const QUICK_LIMIT = Object.freeze({ feature: 3, sessions: 3, files: 3, memos: 2 });
const SLOW = Object.freeze(['outlook', 'meetings', 'ppt']);
const QUICK_SOURCES = Object.freeze(['feature', 'sessions', 'files', 'memos']);
// 结果页每页 8 条：结果行带摘要（三行高），1440×900 下中栏放得下 8 条不出滚动条（实测见 tests/capture-filelib-ui-cdp.js）。
const PAGE_SIZE = 8;
const SLOW_GUARD_MS = 45000; // 慢源最晚 45 秒落终态，不留永远的「搜索中」
const TIME_FILTERS = Object.freeze([[0, '不限'], [7, '7 天'], [30, '30 天']]);
const SRC_ICON = {
  feature: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.2 5.6L20 9.3l-4.5 3.8L17 19l-5-3.2L7 19l1.5-5.9L4 9.3l5.8-.7z"/></svg>',
  sessions: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/></svg>',
  files: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10.5A.5.5 0 0 1 6.5 20V4a.5.5 0 0 1 .5-.5z"/><path d="M14 3.5V8h4"/></svg>',
  memos: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6M9 13h6M9 17h3"/></svg>',
  outlook: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M4 7l8 6 8-6"/></svg>',
  meetings: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="5" width="15" height="15" rx="2"/><path d="M8 3v4M16 3v4M8 11h8M8 15h5"/></svg>',
  ppt: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="12" rx="1.5"/><path d="M12 16.5V20M8.5 20h7"/></svg>',
  all: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
};
const SEARCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 16L16 8M9 8h7v7"/></svg>';
const PRIMARY_LABEL = { 'open-session': '打开会话', 'open-file': '打开', 'open-memo': '打开备忘', 'open-meeting': '打开纪要', 'open-ppt': '打开这页', 'open-mail': '打开邮件', 'run-feature': '前往' };

// 一组的规整：缺字段补默认，items 截成数组。
function normGroup(g) {
  const src = String(g?.source || '');
  return { source: src, widened: !!g?.widened, status: g?.status || 'done', reason: g?.reason || '', elapsedMs: Number(g?.elapsedMs) || 0, total: Number(g?.total ?? (g?.items || []).length) || 0, items: Array.isArray(g?.items) ? g.items : [] };
}

// 把命令面板（renderer/keyboard-shortcuts.js 的 paletteItems）给的条目换成统一搜索的 Hit。run 留在本地执行。
function paletteHits(entries, q, prefix) {
  return (entries || []).map((e, i) => {
    const title = String(e.label || '');
    const searchTarget = e.searchTarget && prefix + ':' + e.searchTarget;
    return { id: `${prefix}-${i}`, title, snippet: String(e.sub || ''), highlights: F.localRanges(e.sub, q), titleRanges: F.localRanges(title, q), meta: e.title || '', ts: 0, action: { type: 'run-feature', payload: null }, run: e.run, local: true, searchTarget };
  });
}

function createUnifiedSearch({
  document, window, ipcRenderer, client = require('./filelib-client').createFilelibClient({ ipcRenderer }),
  paletteItems = () => ({ features: [], actions: [], sessions: [], files: [] }), showMessage = () => {},
  openSessionHit = null, openSessionSearch = null, openFileLibrary = null, openInHubPreview = null,
  closeOtherPanels = () => {}, now = () => Date.now(),
} = {}) {
  let bar = null, input = null, drop = null, page = null, slots = {}, pageInput = null;
  // 下拉
  const dd = { q: '', groups: [], flat: [], sel: -1, seq: 0, service: null, open: false };
  // 结果页
  const rs = { q: '', requestId: '', startedAt: 0, localMs: 0, groups: new Map(), source: 'all', days: 0, page: 1, selected: '', guard: null, service: null, peek: null };
  let index = null, bannerHidden = false, quickTimer = null;
  const esc = F.esc;
  const ticker = require('./elapsed-ticker').createElapsedTicker({
    active: () => page && !page.hidden && [...rs.groups.values()].some(g => g.status === 'pending'),
    tick: () => {
      const sec = Math.max(0, Math.floor((now() - rs.startedAt) / 1000));
      page.querySelectorAll('[data-us-elapsed]').forEach(x => { x.textContent = `搜索中·已用 ${sec} 秒`; });
    },
  });

  // ---------- 顶栏 ----------
  function mountBar() {
    const toolbar = document.getElementById('app-toolbar');
    if (!toolbar || document.getElementById('unisearch-bar')) return;
    bar = document.createElement('div');
    bar.className = 'unisearch-bar'; bar.id = 'unisearch-bar';
    bar.innerHTML = `<label class="us-box">${SEARCH_ICON}<input type="text" id="unisearch-input" placeholder="搜文件、会话、功能…" spellcheck="false" autocomplete="off" aria-label="统一搜索" aria-haspopup="listbox" aria-expanded="false" aria-controls="unisearch-drop"><kbd class="us-kbd" title="任意界面按 Ctrl+K 打开">Ctrl K</kbd></label>`;
    const after = document.getElementById('hub-identity') || document.getElementById('toolbar-crumb');
    if (after && after.parentElement === toolbar) after.after(bar); else toolbar.append(bar);
    input = bar.querySelector('input');
    input.addEventListener('focus', () => { openDrop(); });
    const scheduleQuick = () => {
      if (!dd.open) {
        if (document.activeElement !== input) return;
        dd.open = true; drop.hidden = false; input.setAttribute('aria-expanded', 'true'); bar.classList.add('is-open'); placeDrop();
      }
      clearTimeout(quickTimer);
      quickTimer = setTimeout(() => void runQuick(input.value), 90);
      renderDrop();
    };
    // The final input can precede or follow compositionend. Both paths share
    // one timer. A committed edit may reopen suggestions only while focused.
    input.addEventListener('compositionstart', () => clearTimeout(quickTimer));
    input.addEventListener('compositionend', e => { if (dd.open || e.data) scheduleQuick(); });
    input.addEventListener('input', e => {
      if (e.isComposing) {
        clearTimeout(quickTimer);
        if (dd.open) drop.classList.add('is-typing');
        return;
      }
      scheduleQuick();
    });
    input.addEventListener('keydown', onBarKey);
    drop = document.createElement('div');
    drop.className = 'unisearch-drop fl-shell'; drop.id = 'unisearch-drop'; drop.hidden = true; drop.setAttribute('role', 'listbox'); drop.setAttribute('aria-label', '搜索建议');
    document.body.append(drop);
    drop.addEventListener('keydown', e => { if (e.key === 'Escape') onBarKey(e); });
    drop.addEventListener('mousedown', e => { if (e.target.closest('button, [data-us]')) e.preventDefault(); });
    drop.addEventListener('click', e => {
      const b = e.target.closest('[data-us]');
      if (!b) return;
      void dropAction(b.dataset.us, b).catch(error => showMessage(error.message));
    });
    drop.addEventListener('mousemove', e => { const it = e.target.closest('[data-us="hit"]'); if (it) { const i = Number(it.dataset.i); if (i !== dd.sel) { dd.sel = i; paintDropSel(); } } });
    document.addEventListener('mousedown', e => { if (dd.open && !drop.contains(e.target) && !bar.contains(e.target)) closeDrop(); }, true);
    window.addEventListener('resize', () => { if (dd.open) placeDrop(); if (page && !page.hidden) placePage(); });
  }

  function placeDrop() {
    const r = bar && bar.getBoundingClientRect();
    const w = Math.min(640, Math.max(560, r && r.width ? r.width + 60 : 600));
    const vw = window.innerWidth || 1440;
    let left = r && r.width ? r.left + r.width / 2 - w / 2 : (vw - w) / 2;
    left = Math.max(12, Math.min(vw - w - 12, left));
    const top = r && r.height ? r.bottom + 6 : 64;
    Object.assign(drop.style, { left: left + 'px', top: top + 'px', width: w + 'px', maxHeight: `calc(100vh - ${top + 16}px)` });
  }
  function openDrop() {
    if (!drop) return;
    dd.open = true; drop.hidden = false; input.setAttribute('aria-expanded', 'true'); bar.classList.add('is-open'); placeDrop();
    if (dd.q !== input.value || !dd.groups.length) void runQuick(input.value); else renderDrop();
  }
  function closeDrop() {
    if (!drop) return;
    clearTimeout(quickTimer);
    dd.sel = -1;
    if (dd.pending) {
      // A late result must not populate a closed dropdown or suppress a fresh lookup on reopen.
      dd.seq++;
      dd.pending = false;
      dd.groups = [];
      dd.flat = [];
    }
    dd.open = false; drop.hidden = true; input?.setAttribute('aria-expanded', 'false'); bar?.classList.remove('is-open');
  }

  // ---------- 即时（quick） ----------
  function localGroups(q, { fallback }) {
    const p = (() => { try { return paletteItems(q) || {}; } catch (error) { console.warn('[unisearch] 功能组计算失败：', error && error.message); return {}; } })();
    const features = paletteHits(p.features, q, 'f').concat(paletteHits(p.actions, q, 'a'));
    const groups = [{ source: 'feature', status: 'done', total: features.length, items: features, elapsedMs: 0, reason: '' }];
    const liveSessions = paletteHits(p.sessions, q, 's').map((h, i) => ({ ...h, hubSessionId: p.sessions[i].hubSessionId, snippet: '打开中的会话', highlights: [], action: { type: 'open-session', payload: null } }));
    const recentFiles = paletteHits(p.files, q, 'r').map(h => {
      const snippet = F.recentFolder(h.meta) || '最近预览的文件';
      return { ...h, snippet, highlights: F.localRanges(snippet, q), action: { type: 'open-file', payload: { path: h.meta } } };
    });
    if (fallback) {
      groups.push({ source: 'sessions', status: 'done', total: liveSessions.length, items: liveSessions, elapsedMs: 0, reason: '' });
      groups.push({ source: 'files', status: 'done', total: recentFiles.length, items: recentFiles, elapsedMs: 0, reason: '' });
    }
    return { groups, liveSessions, recentFiles };
  }

  function fileKey(hit) {
    const path = hit.action?.payload?.path || '';
    return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path) ? path.replace(/\//g, '\\').toLowerCase() : path;
  }

  function withLocalHits(g, { liveSessions, recentFiles }) {
    if (g.source === 'sessions' && liveSessions.length) {
      // 前两条仍优先打开中的会话，给历史正文留位置。余下的标题也能在全部结果找到。
      const indexed = new Set(g.items.map(h => h.action?.payload?.hubSessionId).filter(Boolean));
      const extra = liveSessions.filter(h => !indexed.has(h.hubSessionId));
      g.items = extra.slice(0, 2).concat(g.items, extra.slice(2));
      g.total += extra.length;
    } else if (g.source === 'files' && recentFiles.length) {
      // 索引里的原条目、排序、操作和状态均不动。只补本次查询时尚未命中的预览。
      const seen = new Set(g.items.map(fileKey));
      const extra = recentFiles.filter(h => {
        const key = fileKey(h);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      g.items = g.items.concat(extra);
      g.total += extra.length;
    }
    return g;
  }

  function mergeGroups(local, remote, suggestions) {
    const map = new Map(local.map(g => [g.source, g]));
    for (const g of remote.map(normGroup)) {
      if (g.source === 'feature') continue; // 功能组只在本地算（契约）
      map.set(g.source, withLocalHits(g, suggestions));
    }
    for (const [source, items] of [['sessions', suggestions.liveSessions], ['files', suggestions.recentFiles]]) {
      if (!map.has(source) && items.length) map.set(source, withLocalHits(normGroup({ source }), suggestions));
    }
    return F.SOURCE_KEYS.filter(k => map.has(k)).map(k => map.get(k));
  }

  async function runQuick(raw) {
    const q = String(raw || '').trim();
    const seq = ++dd.seq;
    dd.q = raw;
    dd.service = null;
    dd.pending = false;
    if (!q) {
      const { groups, liveSessions } = localGroups('', { fallback: false });
      dd.groups = [{ ...groups[0], items: groups[0].items.slice(0, 4) }, { source: 'sessions', status: 'done', items: liveSessions.slice(0, 4), total: liveSessions.length }].filter(g => g.items.length);
      dd.sel = -1; renderDrop(); return;
    }
    const first = localGroups(q, { fallback: false });
    dd.groups = mergeGroups(first.groups, [], first); dd.pending = true; dd.sel = -1; renderDrop();
    const r = await client.query({ q, scope: 'quick' });
    if (seq !== dd.seq) return;
    dd.pending = false;
    if (!r.ok) {
      dd.service = { missing: !!r.missing, error: r.error };
      const fb = localGroups(q, { fallback: true });
      dd.groups = fb.groups;
    } else {
      dd.service = null;
      dd.groups = mergeGroups(first.groups, Array.isArray(r.groups) ? r.groups : [], first);
    }
    renderDrop({ revealSelection: true });
  }

  function sameTarget(picked, hit, source) {
    if (!picked || picked.source !== source) return false;
    if (hit === picked.hit) return true;
    // A fallback rebuilds local suggestions. A preview and a system open are
    // different actions even when they refer to the same file.
    if (!hit.local || !picked.hit.local) return false;
    if (source === 'feature') return !!hit.searchTarget && hit.searchTarget === picked.hit.searchTarget;
    if (source === 'files') return !!fileKey(hit) && fileKey(hit) === fileKey(picked.hit);
    if (source === 'sessions') return !!hit.hubSessionId && hit.hubSessionId === picked.hit.hubSessionId;
    return false;
  }

  // 来源图标：文件用扩展名小字（X / MD / Py…，与文件库一致），其余用来源图标。
  function srcIcon(src, h, cls = '') {
    if (src === 'files') { const path = h.action?.payload?.path || h.title; const k = F.kindOf({ path }); return `<i class="fl-badge us-fbadge ${cls} k-${k}">${esc(F.badgeOf({ path }))}</i>`; }
    return `<i class="us-ico ${cls} s-${src}">${SRC_ICON[src] || SRC_ICON.all}</i>`;
  }
  function hitRow(h, i, src, q) {
    const titleRanges = h.titleRanges || F.localRanges(h.title, q);
    return `<div class="us-hit${i === dd.sel ? ' is-sel' : ''}" ${src === 'files' && h.local ? `title="${esc(h.meta)}" ` : ''}role="option" data-us="hit" data-i="${i}" aria-selected="${i === dd.sel}">
      ${srcIcon(src, h)}
      <div class="us-hit-main"><div class="us-hit-t" data-i18n-skip>${F.markHtml(h.title, titleRanges)}</div>${h.snippet ? `<div class="us-hit-s" data-i18n-skip>${F.markHtml(h.snippet, h.highlights)}</div>` : ''}</div>
      <span class="us-hit-r">${h.ts ? esc(F.timeText(h.ts, now())) : src === 'feature' ? '<kbd>↵</kbd>' : ''}</span></div>`;
  }
  function renderDrop({ revealSelection = false } = {}) {
    if (!drop || !dd.open) return;
    const q = String(input.value || '').trim();
    if (q !== String(dd.q || '').trim()) { drop.classList.add('is-typing'); return; }
    drop.classList.remove('is-typing');
    // Arriving results can move the selected file, or push a title out of view.
    const picked = dd.flat[dd.sel];
    dd.sel = -1;
    dd.flat = [];
    const info = F.indexInfo(index);
    const parts = [];
    if (!bannerHidden && (info.state === 'building' || info.state === 'waiting-idle')) parts.push(`<div class="us-banner"><span class="fl-bar"><i style="width:${info.pct}%"></i></span><b>${esc(info.text)}</b><span>边建边可搜</span><button type="button" class="fl-link" data-us="hide-banner">放到后台</button></div>`);
    for (const g of dd.groups) {
      const limit = q ? QUICK_LIMIT[g.source] || 3 : 4;
      const shown = g.items.slice(0, limit);
      if (!shown.length && g.status === 'done') continue;
      const label = !q && g.source === 'feature' ? '常用操作' : !q && g.source === 'sessions' ? '打开中的会话' : F.sourceLabel(g.source);
      const rows = shown.map(hit => {
        const i = dd.flat.length;
        dd.flat.push({ hit, source: g.source });
        if (dd.sel < 0 && sameTarget(picked, hit, g.source)) dd.sel = i;
        return hitRow(hit, i, g.source, q);
      }).join('');
      parts.push(`<div class="us-group"><div class="us-group-h"><span>${label}${g.widened && g.items.some(h => !h.local) ? ' · 近 7 天无结果，已查全部时间' : ''}</span><span>${g.status === 'done' ? (q ? `${F.countText(g.total)} 条` : '') : esc(F.groupStatusText(g))}</span></div>${rows}</div>`);
    }
    if (q && dd.pending && dd.flat.length <= (dd.groups[0]?.items.length || 0)) parts.push('<div class="us-pending"><span class="fl-spin"></span>正在搜会话、文件和备忘…</div>');
    if (q && !dd.pending && !dd.flat.length) parts.push(`<div class="us-none"><b>没找到“${esc(q)}”</b><span>回车在全部来源里再找一遍（含邮件、会议纪要、PPT）</span></div>`);
    if (dd.service) parts.push(`<div class="us-service">${dd.service.missing ? '会话正文、文件库和备忘的搜索服务还没就绪，先列出本机直接能找到的。' : `会话、文件和备忘这次没搜成：${esc(dd.service.error)}。`}<button type="button" class="fl-link" data-us="dedicated" data-src="sessions">打开会话筛选</button></div>`);
    const total = dd.groups.reduce((n, g) => n + (Number(g.total) || 0), 0);
    parts.push(`<div class="us-foot">${q ? `<button type="button" class="us-all" data-us="all">↵ 查看全部${total ? ` ${F.countText(total)} 条` : ''}结果</button>` : '<span class="us-tip">输入关键词，回车在全部来源里找</span>'}<span class="us-keys"><kbd>↑</kbd><kbd>↓</kbd>选择<kbd>Esc</kbd>关闭</span><span class="us-ded">专用搜索：<button type="button" data-us="dedicated" data-src="sessions">会话筛选</button>·<button type="button" data-us="dedicated" data-src="outlook">Outlook</button>·<button type="button" data-us="dedicated" data-src="ppt">PPT</button></span></div>`);
    drop.innerHTML = parts.join('');
    // Only a new result set can move the target. Index progress must not undo manual scrolling.
    if (revealSelection && dd.sel >= 0) drop.querySelector('.us-hit.is-sel')?.scrollIntoView?.({ block: 'nearest' });
  }
  function paintDropSel() {
    drop.querySelectorAll('.us-hit').forEach(el => { const on = Number(el.dataset.i) === dd.sel; el.classList.toggle('is-sel', on); el.setAttribute('aria-selected', String(on)); if (on) el.scrollIntoView({ block: 'nearest' }); });
  }
  function onBarKey(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); if (!dd.open) openDrop();
      const n = dd.flat.length; if (!n) return;
      dd.sel = e.key === 'ArrowDown' ? (dd.sel + 1 >= n ? -1 : dd.sel + 1) : (dd.sel <= -1 ? n - 1 : dd.sel - 1);
      paintDropSel();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(quickTimer);
      const picked = dd.sel >= 0 && String(dd.q).trim() === input.value.trim() ? dd.flat[dd.sel] : null;
      if (picked) { closeDrop(); input.blur(); void runHit(picked.hit, picked.source, input.value.trim()); }
      else if (input.value.trim()) openResults(input.value);
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (dd.open) closeDrop(); input.blur();
    }
  }
  async function dropAction(name, el) {
    if (name === 'hit' && String(dd.q).trim() !== input.value.trim()) return;
    if (name === 'hit') { const p = dd.flat[Number(el.dataset.i)]; if (p) { closeDrop(); input.blur(); await runHit(p.hit, p.source, input.value.trim()); } return; }
    if (name === 'all') { openResults(input.value); return; }
    if (name === 'hide-banner') { bannerHidden = true; renderDrop(); return; }
    if (name === 'dedicated') { closeDrop(); await openDedicated(el.dataset.src, input.value.trim()); }
  }

  // ---------- 打开命中 ----------
  async function runHit(hit, source, q) {
    const type = hit?.action?.type, payload = hit?.action?.payload;
    // 打开中的会话、功能项都在底层切换：先收起结果页和文件库，否则全屏页还盖在前面。
    if (typeof hit?.run === 'function') { leavePages(); hit.run(); return; }
    if (type === 'open-file') {
      const path = payload?.path || payload;
      if (!path) return;
      const r = await client.open(path);
      if (r.ok) return;
      if (r.blocked && r.preview && openInHubPreview) { hidePage(); window.__fileLibraryHide?.(); openInHubPreview(path); showMessage(r.error); return; }
      showMessage(`没打开：${r.error}`); return;
    }
    if (type === 'open-session') { leavePages(); if (openSessionHit) await openSessionHit(payload, hit); else await openDedicated('sessions', q); return; }
    const map = { 'open-memo': 'memos', 'open-meeting': 'meetings', 'open-ppt': 'ppt', 'open-mail': 'outlook' };
    if (map[type]) { await openDedicated(map[type], q, payload); return; }
    await openDedicated(source, q);
  }

  // 去专用搜索：会话筛选、文件库、助理（备忘）、助理里的全量邮件、会议、PPT。入口不在（功能没开）就说清楚。
  const waitFor = (fn, ms = 3000) => new Promise(resolve => { const t0 = Date.now(); const tick = () => { const v = fn(); if (v || Date.now() - t0 > ms) resolve(v || null); else setTimeout(tick, 80); }; tick(); });
  async function openDedicated(source, q = '', payload = null) {
    closeDrop(); input?.blur(); hidePage(); try { window.__fileLibraryHide?.(); } catch { /* 文件库自己的问题 */ }
    if (source === 'sessions' || source === 'feature' || !source) { if (openSessionSearch) openSessionSearch(q); return; }
    if (source === 'files') { openFileLibrary?.(q); return; }
    // 备忘来自个人助理（左栏「助理」→ 备忘），点具体一条直接选中它。
    if (source === 'memos' && typeof window.__assistantShowMemos === 'function') { window.__assistantShowMemos(payload && payload.id); return; }
    const navId = { memos: 'btn-assistant', outlook: 'btn-company-assistant', meetings: 'btn-company-meeting', ppt: 'btn-company-ppt' }[source];
    const nav = navId && document.getElementById(navId);
    const name = F.DEDICATED[source] || F.sourceLabel(source);
    if (!nav) { showMessage(`没开启「${name}」，设置里搜「可选功能」可打开`); return; }
    nav.click();
    if (source === 'outlook') {
      const b = await waitFor(() => { const x = document.querySelector('[data-ca="outlook-drawer"]'); return x && !x.hidden ? x : null; });
      if (b) b.click(); else showMessage('助理页里没找到「搜全量邮件」：本机 Outlook 可能还没连上，按页面提示先连上');
    } else if (source === 'ppt' && q) {
      const box = await waitFor(() => document.querySelector('[data-ppt-query]'));
      if (box) { box.value = q; box.dispatchEvent(new Event('input', { bubbles: true })); try { box.focus(); } catch { /* 焦点被占 */ } }
    }
  }

  // ---------- 结果页 ----------
  function buildPage() {
    if (page) return;
    page = document.createElement('section');
    page.className = 'unisearch-page fl-shell'; page.id = 'unisearch-page'; page.hidden = true; page.setAttribute('aria-label', '搜索结果');
    page.innerHTML = `<div class="fl-cols">
      <aside class="fl-col fl-left">
        <div class="fl-head"><h1>搜索结果</h1><p class="fl-sub" data-slot="sub">统一搜索</p></div>
        <div class="fl-sec">来源</div>
        <div class="fl-facets" data-slot="sources" role="listbox" aria-label="按来源"></div>
        <div class="fl-sec">时间</div>
        <div class="fl-seg" data-slot="days" role="tablist" aria-label="时间"></div>
        <div class="fl-sec">专用搜索</div>
        <div class="us-dedicated" data-slot="dedicated"></div>
      </aside>
      <main class="fl-col fl-mid">
        <div class="fl-toolbar"><label class="fl-filter">${SEARCH_ICON}<input type="text" data-us-q spellcheck="false" autocomplete="off" aria-label="搜索词" placeholder="搜文件、会话、邮件、PPT…"></label><span class="us-stat" data-slot="stat"></span></div>
        <div class="us-strip" data-slot="strip"></div>
        <div class="fl-list us-list" data-slot="list" role="listbox" aria-label="结果"></div>
        <footer class="fl-pager" data-slot="pager"></footer>
      </main>
      <aside class="fl-col fl-right" data-slot="detail"></aside>
    </div>`;
    document.body.append(page);
    for (const el of page.querySelectorAll('[data-slot]')) slots[el.dataset.slot] = el;
    pageInput = page.querySelector('[data-us-q]');
    pageInput.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); if (pageInput.value.trim()) openResults(pageInput.value); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSel(e.key === 'ArrowDown' ? 1 : -1); }
    });
    page.addEventListener('click', e => {
      const b = e.target.closest('[data-us]');
      if (!b || b.disabled) return;
      void pageAction(b.dataset.us, b).catch(error => showMessage(error.message));
    });
    page.addEventListener('dblclick', e => { const row = e.target.closest('.us-row'); if (row) void pageAction('run', row); });
    page.addEventListener('dragstart', e => {
      const src = e.target.closest?.('[draggable="true"][data-path]');
      if (!src || !e.dataTransfer) return;
      e.dataTransfer.setData('application/x-hub-files', JSON.stringify([src.dataset.path]));
      e.dataTransfer.setData('text/plain', src.dataset.path);
    });
    document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button')) hidePage(); });
  }
  function placePage() {
    const rail = document.getElementById('scene-rail'), tb = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    const left = rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0;
    const top = tb ? tb.getBoundingClientRect().bottom : 0;
    const bottom = footer && footer.offsetParent !== null ? footer.getBoundingClientRect().height : 0;
    Object.assign(page.style, { left: left + 'px', top: top + 'px', bottom: Math.max(0, bottom) + 'px' });
  }
  function leavePages() { hidePage(); hideOtherFullPages(window, '__unisearchPageHide'); window.hubWorkspaces?.close(); try { window.__fileLibraryHide?.(); } catch { /* 文件库自己的问题 */ } }
  function hidePage() {
    if (!page || page.hidden) return;
    page.hidden = true; document.body.classList.remove('unisearch-page-open'); ticker.stop(); clearTimeout(rs.guard);
    if (rs.requestId && [...rs.groups.values()].some(g => g.status === 'pending')) void client.cancel(rs.requestId);
  }

  function openResults(raw) {
    const q = String(raw || '').trim();
    if (!q) return;
    closeDrop(); try { input?.blur(); } catch { /* 无焦点 */ }
    if (input && input.value !== raw) input.value = raw;
    buildPage();
    if (page.hidden) {
      closeOtherPanels();
      hideOtherFullPages(window, '__unisearchPageHide');
      page.hidden = false; document.body.classList.add('unisearch-page-open'); placePage();
    }
    pageInput.value = q;
    void runFull(q);
  }

  async function runFull(q) {
    const prev = rs.requestId;
    if (prev && [...rs.groups.values()].some(g => g.status === 'pending')) void client.cancel(prev);
    clearTimeout(rs.guard);
    const requestId = client.nextRequestId();
    Object.assign(rs, { q, requestId, startedAt: now(), localMs: 0, page: 1, selected: '', service: null, peek: null });
    const local = localGroups(q, { fallback: false });
    rs.suggestions = local;
    rs.groups = new Map();
    for (const g of local.groups) rs.groups.set(g.source, g);
    for (const s of F.SOURCE_KEYS) if (!rs.groups.has(s)) rs.groups.set(s, { source: s, status: 'pending', items: [], total: 0, elapsedMs: 0, reason: '' });
    renderPage();
    const r = await client.query({ q, scope: 'full', requestId });
    if (rs.requestId !== requestId) return;
    rs.localMs = now() - rs.startedAt;
    if (!r.ok) {
      rs.service = { missing: !!r.missing, error: r.error };
      const fb = localGroups(q, { fallback: true });
      for (const g of fb.groups) rs.groups.set(g.source, g);
      const why = r.missing ? '搜索服务还没就绪' : r.error;
      for (const s of F.SOURCE_KEYS) if (rs.groups.get(s)?.status === 'pending') rs.groups.set(s, { source: s, status: 'error', reason: why, items: [], total: 0, elapsedMs: rs.localMs });
    } else {
      const merged = mergeGroups([], Array.isArray(r.groups) ? r.groups : [], local);
      for (const g of merged) rs.groups.set(g.source, g);
      // 本地组服务端没给的，算作本机没有这个来源；慢源没给的继续等推送。
      for (const s of QUICK_SOURCES) if (rs.groups.get(s)?.status === 'pending') rs.groups.set(s, { source: s, status: 'done', items: [], total: 0, elapsedMs: rs.localMs, reason: '' });
      // 页面已经关了就不再挂 45 秒的兜底计时（再打开会重新搜）。
      if (page && !page.hidden) rs.guard = setTimeout(() => {
        if (rs.requestId !== requestId) return;
        for (const s of SLOW) { const g = rs.groups.get(s); if (g && g.status === 'pending') rs.groups.set(s, { ...g, status: 'timeout', reason: '等太久没有返回' }); }
        renderPage();
      }, SLOW_GUARD_MS);
    }
    if (!rs.selected) rs.selected = visibleHits()[0]?.key || '';
    renderPage();
    void loadPeek();
  }
  function onGroup(msg) {
    if (!msg || msg.requestId !== rs.requestId || !msg.group) return;
    const g = normGroup(msg.group);
    if (g.source === 'feature') return;
    if (rs.suggestions) withLocalHits(g, rs.suggestions);
    rs.groups.set(g.source, g);
    if (!rs.selected) rs.selected = visibleHits()[0]?.key || '';
    if (page && !page.hidden) { renderPage(); if (rs.selected && !rs.peek) void loadPeek(); }
  }

  function allHits() {
    const out = [];
    for (const s of F.SOURCE_KEYS) {
      const g = rs.groups.get(s);
      if (!g) continue;
      g.items.forEach((h, i) => out.push({ key: `${s}:${h.id ?? i}`, source: s, hit: h }));
    }
    return out;
  }
  function visibleHits() {
    return allHits().filter(x => (rs.source === 'all' || x.source === rs.source) && (!rs.days || !x.hit.ts || F.withinDays(x.hit.ts, rs.days, now())));
  }
  const selectedEntry = () => visibleHits().find(x => x.key === rs.selected) || null;

  function renderPage() {
    if (!page || page.hidden) return;
    const groups = F.SOURCE_KEYS.map(s => rs.groups.get(s)).filter(Boolean);
    const total = groups.reduce((n, g) => n + (g.items.length || 0), 0);
    const pending = groups.filter(g => g.status === 'pending');
    const sources = groups.filter(g => g.status !== 'unavailable').length;
    slots.sub.textContent = `统一搜索 · ${sources} 类来源`;
    const facet = (key, label, g) => {
      const on = rs.source === key;
      const n = key === 'all' ? total : g.items.length;
      const right = g && g.status === 'pending' ? '<span class="fl-spin sm" title="搜索中"></span>'
        : g && (g.status === 'error' || g.status === 'timeout') ? `<em class="us-bad" title="${esc(F.groupStatusText(g))}">!</em>`
          : g && g.status === 'unavailable' ? `<em class="us-na" title="${esc(F.groupStatusText(g))}">—</em>` : `<em>${F.countText(n)}</em>`;
      const zero = g && !n && (g.status === 'unavailable' || g.status === 'done');
      return `<button type="button" class="fl-facet${on ? ' is-on' : ''}${zero ? ' is-zero' : ''}" role="option" aria-selected="${on}" data-us="source" data-s="${key}"><i class="us-ico sm s-${key}">${SRC_ICON[key] || SRC_ICON.all}</i><span>${label}</span>${right}</button>`;
    };
    slots.sources.innerHTML = facet('all', '全部来源', null) + groups.map(g => facet(g.source, F.sourceLabel(g.source), g)).join('');
    slots.days.innerHTML = TIME_FILTERS.map(([d, t]) => `<button type="button" role="tab" data-us="days" data-d="${d}" aria-selected="${rs.days === d}">${t}</button>`).join('');
    slots.dedicated.innerHTML = [['sessions', '会话搜索'], ['files', '文件库'], ['outlook', 'Outlook 邮件搜索'], ['ppt', 'PPT 搜索']]
      .map(([s, t]) => `<button type="button" class="us-ded-row" data-us="dedicated" data-src="${s}"><span>${t}</span>${ARROW}</button>`).join('');
    slots.stat.innerHTML = pending.length
      ? `<span class="fl-spin sm"></span><span data-us-elapsed>搜索中·已用 ${Math.max(0, Math.floor((now() - rs.startedAt) / 1000))} 秒</span>`
      : `${F.countText(total)} 条 · ${((rs.localMs || 0) / 1000).toFixed(2)} 秒`;
    // 状态条：还在搜的、没搜成的组，各一句话；没搜成的给「去专用搜索」。
    const strip = groups.filter(g => g.status !== 'done' && g.source !== 'feature').map(g => {
      if (g.status === 'pending') return `<span class="us-chip is-run"><span class="fl-spin sm"></span><b>${F.sourceLabel(g.source)}</b><span data-us-elapsed>搜索中·已用 ${Math.max(0, Math.floor((now() - rs.startedAt) / 1000))} 秒</span></span>`;
      if (g.status === 'unavailable') return `<span class="us-chip is-na"><b>${F.sourceLabel(g.source)}</b>${esc(g.reason || '本机没有这个来源')}</span>`;
      return `<span class="us-chip is-bad"><b>${F.sourceLabel(g.source)}</b>${esc(F.groupStatusText(g))}<button type="button" class="fl-link" data-us="dedicated" data-src="${g.source}">去专用搜索</button></span>`;
    });
    if (rs.service) strip.unshift(`<span class="us-chip is-bad"><b>搜索服务</b>${rs.service.missing ? '还没就绪，先列出本机直接能找到的' : esc(rs.service.error)}</span>`);
    slots.strip.innerHTML = strip.join('');
    slots.strip.hidden = !strip.length;
    renderList(total, pending);
    renderDetail();
    ticker.sync();
  }

  function renderList(total, pending) {
    const list = visibleHits();
    const pi = F.pageInfo(rs.page, PAGE_SIZE, list.length);
    rs.page = pi.page;
    const shown = list.slice((pi.page - 1) * PAGE_SIZE, pi.page * PAGE_SIZE);
    if (!shown.length) {
      if (pending.length && !total) {
        const ticks = F.SOURCE_KEYS.map(s => rs.groups.get(s)).filter(Boolean).map(g => `<span class="${g.status === 'pending' ? 'is-run' : g.status === 'done' ? 'is-ok' : 'is-bad'}">${F.sourceLabel(g.source)}${g.status === 'done' ? ' ✓' : g.status === 'pending' ? '' : ' ✕'}</span>`).join('');
        slots.list.innerHTML = `<div class="us-searching"><div class="us-searching-h"><span class="fl-spin"></span><b>正在搜索“${esc(rs.q)}”…</b></div><div class="us-ticks">${ticks}</div></div>` + Array.from({ length: 5 }, () => '<div class="fl-skel"></div>').join('');
      } else {
        const filtered = rs.source !== 'all' || rs.days;
        slots.list.innerHTML = `<div class="fl-state us-empty"><div class="fl-state-ico">${SEARCH_ICON}</div><h3>没找到“${esc(rs.q)}”</h3><p>${pending.length ? `还有 ${pending.length} 类来源在搜，结果会陆续出现。` : `已搜完 ${F.SOURCE_KEYS.filter(s => rs.groups.get(s)?.status === 'done').length} 类来源。`}换个说法，或去专用搜索看看。</p>
          <div class="us-empty-rows">${rs.q.includes(' ') ? `<div><span>换个说法</span>${rs.q.split(/\s+/).filter(Boolean).slice(0, 3).map(w => `<button type="button" class="fl-chip" data-us="requery" data-q="${esc(w)}" data-i18n-skip>${esc(w)}</button>`).join('')}</div>` : ''}
          <div><span>专用搜索</span><button type="button" class="fl-chip" data-us="dedicated" data-src="sessions">会话搜索 ↗</button><button type="button" class="fl-chip" data-us="dedicated" data-src="outlook">Outlook 邮件 ↗</button><button type="button" class="fl-chip" data-us="dedicated" data-src="ppt">PPT 搜索 ↗</button></div>
          ${filtered ? '<div><span>放宽范围</span><button type="button" class="fl-chip" data-us="widen">来源和时间改为不限</button></div>' : ''}</div></div>`;
      }
      slots.pager.innerHTML = '';
      return;
    }
    slots.list.innerHTML = shown.map(x => {
      const h = x.hit, sel = x.key === rs.selected;
      const path = x.source === 'files' ? (h.action?.payload?.path || '') : '';
      const meta = [F.sourceLabel(x.source), h.meta, h.ts ? F.whenText(h.ts, now()) : ''].filter(Boolean).map(esc).join(' · ');
      return `<div class="us-row${sel ? ' is-sel' : ''}" role="option" aria-selected="${sel}" data-us="pick" data-key="${esc(x.key)}"${path ? ` draggable="true" data-path="${esc(path)}"` : ''}>
        ${srcIcon(x.source, h)}
        <div class="us-row-main"><div class="us-row-t" data-i18n-skip>${F.markHtml(h.title, h.titleRanges || F.localRanges(h.title, rs.q))}</div>${h.snippet ? `<div class="us-row-s" data-i18n-skip>${F.markHtml(h.snippet, h.highlights)}</div>` : ''}<div class="us-row-m" data-i18n-skip>${meta}</div></div></div>`;
    }).join('');
    slots.pager.innerHTML = `<span>第 ${pi.page} / ${pi.pages} 页 · 共 ${F.countText(list.length)} 条</span><div class="fl-pages">${pi.pages > 1 ? `<button type="button" data-us="page" data-p="${pi.page - 1}" ${pi.page > 1 ? '' : 'disabled'} aria-label="上一页">‹</button>${F.pageButtons(pi.page, pi.pages).map(n => `<button type="button" data-us="page" data-p="${n}" class="${n === pi.page ? 'is-on' : ''}">${n}</button>`).join('')}<button type="button" data-us="page" data-p="${pi.page + 1}" ${pi.page < pi.pages ? '' : 'disabled'} aria-label="下一页">›</button>` : ''}</div>`;
  }

  async function loadPeek() {
    const x = selectedEntry();
    rs.peek = null;
    if (!x || x.source !== 'files') { renderDetail(); return; }
    const path = x.hit.action?.payload?.path;
    const key = x.key;
    const peek = path ? await P.peekFile({ path, exists: x.hit.action?.payload?.exists }) : { type: 'none' };
    if (rs.selected === key) { rs.peek = peek; renderDetail(); }
  }
  function renderDetail() {
    const x = selectedEntry();
    if (!x) { slots.detail.innerHTML = `<div class="fl-detail-empty">${SRC_ICON.all}<p>选中左侧结果，在这里预览</p></div>`; return; }
    const h = x.hit, type = h.action?.type || (x.source === 'feature' ? 'run-feature' : '');
    const path = x.source === 'files' ? (h.action?.payload?.path || '') : '';
    const head = `<div class="us-d-head">${srcIcon(x.source, h, 'lg')}<div><h2 data-i18n-skip>${F.markHtml(h.title, h.titleRanges || F.localRanges(h.title, rs.q))}</h2><p data-i18n-skip>${esc([F.sourceLabel(x.source), h.meta, h.ts ? F.whenText(h.ts, now()) : ''].filter(Boolean).join(' · '))}</p></div></div>`;
    const btns = `<div class="us-d-acts"><button type="button" class="fl-btn primary" data-us="run">${PRIMARY_LABEL[type] || '打开'}</button>${path ? `<button type="button" class="fl-btn" data-us="reveal">所在文件夹</button>${openInHubPreview ? '<button type="button" class="fl-btn" data-us="hub-preview">在 Hub 里预览</button>' : ''}` : ''}<button type="button" class="fl-btn" data-us="dedicated" data-src="${x.source}">${x.source === 'feature' ? '会话搜索' : '去专用搜索'}</button></div>`;
    const body = path ? `<div class="fl-peek-wrap">${P.peekHtml(rs.peek, { path, ext: F.extOf(path) })}</div><dl class="fl-kv"><dt>位置</dt><dd class="fl-path" data-i18n-skip title="${esc(path)}">${esc(F.dirOf(path))}</dd></dl>`
      : h.snippet ? `<div class="us-d-snippet" data-i18n-skip>${F.markHtml(h.snippet, h.highlights)}</div>` : '';
    slots.detail.innerHTML = head + btns + body;
  }
  function moveSel(delta) {
    const list = visibleHits();
    if (!list.length) return;
    const i = Math.max(0, list.findIndex(x => x.key === rs.selected));
    const next = list[Math.min(list.length - 1, Math.max(0, i + delta))];
    rs.selected = next.key; rs.page = Math.floor(list.indexOf(next) / PAGE_SIZE) + 1;
    renderPage(); void loadPeek();
  }

  async function pageAction(name, el) {
    if (name === 'source') { rs.source = el.dataset.s || 'all'; rs.page = 1; rs.selected = visibleHits()[0]?.key || ''; renderPage(); void loadPeek(); return; }
    if (name === 'days') { rs.days = Number(el.dataset.d) || 0; rs.page = 1; rs.selected = visibleHits()[0]?.key || ''; renderPage(); void loadPeek(); return; }
    if (name === 'widen') { rs.source = 'all'; rs.days = 0; renderPage(); return; }
    if (name === 'page') { rs.page = Math.max(1, Number(el.dataset.p) || 1); const list = visibleHits(); rs.selected = list[(rs.page - 1) * PAGE_SIZE]?.key || rs.selected; renderPage(); void loadPeek(); return; }
    if (name === 'pick') { if (rs.selected !== el.dataset.key) { rs.selected = el.dataset.key; page.querySelectorAll('.us-row').forEach(r => { const on = r.dataset.key === rs.selected; r.classList.toggle('is-sel', on); r.setAttribute('aria-selected', String(on)); }); void loadPeek(); } return; }
    if (name === 'requery') { openResults(el.dataset.q); return; }
    if (name === 'dedicated') { await openDedicated(el.dataset.src, rs.q); return; }
    const x = selectedEntry();
    if (!x) return;
    const path = x.source === 'files' ? x.hit.action?.payload?.path : '';
    if (name === 'run') {
      const label = el.textContent; el.disabled = true; el.textContent = '打开中…';
      try { await runHit(x.hit, x.source, rs.q); } finally { el.disabled = false; el.textContent = label; }
      return;
    }
    if (name === 'reveal' && path) { const r = await client.reveal(path); if (!r.ok) showMessage(`没打开所在文件夹：${r.error}`); return; }
    if (name === 'hub-preview' && path) { hidePage(); openInHubPreview?.(path); }
  }

  // ---------- 对外 ----------
  function focusBar(q) {
    if (!input) return false;
    if (typeof q === 'string') input.value = q;
    try { input.focus(); input.select(); } catch { /* 焦点被占 */ }
    if (!dd.open || dd.q !== input.value) openDrop();
    return true;
  }
  function toggle() {
    if (dd.open && document.activeElement === input) { closeDrop(); input.blur(); return; }
    focusBar();
  }

  mountBar();
  client.onGroup(onGroup);
  client.onIndexState(state => { index = state; if (dd.open) renderDrop(); });
  window.__unisearchPageHide = hidePage;
  return { open: focusBar, toggle, close: () => { closeDrop(); hidePage(); }, openResults, openDedicated, isDropOpen: () => dd.open, isPageOpen: () => !!page && !page.hidden,
    state: () => ({ dropdown: { q: dd.q, groups: dd.groups, sel: dd.sel, service: dd.service }, results: { q: rs.q, requestId: rs.requestId, source: rs.source, days: rs.days, groups: [...rs.groups.values()] } }) };
}

module.exports = { createUnifiedSearch, normGroup, paletteHits, SLOW_GUARD_MS };
