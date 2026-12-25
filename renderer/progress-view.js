/* 「进展」视图（2026-10-27，取代原「开发」看板入口）。
 *
 * 长任务的 Agent 在进展卡第一块写「## 给用户看」白话（状态 / 一句话 / 进度 / 新发现 / 等你拍板），
 * 主进程 main/progress-card-service.js 找卡、读卡、久未更新时代写，推 progress-cards:changed 过来。这里画三处：
 *   ① 左侧栏「进展」页：所有带进展卡的会话按「需要你做什么」分四列；
 *   ② 会话顶部进展条（只在卡片视图）：一行现状，点开看详情；等你拍板时变橙，「按推荐回复」只填输入框、不发送；
 *   ③ 会话列表行的状态点 / 待拍板标签（session-list-renderer.js 调 window.__progressBadgeFor）。
 * 交互原型：D:\AIWork\20261027-hub-progress-card\20261027-Hub进展卡片-原型-claude.html（v2，用户 2026-10-27 确认）。 */
(function () {
  'use strict';
  const { ipcRenderer, shell } = require('electron');
  const cards = new Map();                 // sessionId → 主进程推来的条目
  let root = null, opened = false, strip = null, stripOpen = new Set(), shownFor = null, lastKey = '[]', ghostwriteEnabled = false;
  // 团队事项黑板（2026-12-22）：负责人 / 成员会话的进展条多一段团队汇总（renderer/team-board-view.js）。没有团队时 model() 直接返回 null。
  let TB = null;
  try { TB = require('./team-board-view.js'); } catch (error) { console.warn('[progress-view] 团队事项未加载：', error && error.message); }
  let lastBoard = null;          // 进展条当前画的团队汇总（输入框按键时直接用，不重算）
  const teamMini = new Set();   // 团队汇总手动收起的会话（有新的待处理时自动展开）
  let deferredStrip = false;    // 正在进展条里输入时推迟的重画，失焦后补上
  const boardOf = id => { try { return TB && id ? TB.model(id, cards, c => pending(c)) : null; } catch (error) { console.warn('[progress-view] 团队事项汇总失败：', error && error.message); return null; } };

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function ago(ms) {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分前` : `${Math.floor(m / 1440)} 天前`;
  }
  const minutes = ms => Math.max(0, Math.round((Date.now() - ms) / 60000));
  function activeId() { try { return typeof activeSessionId !== 'undefined' ? activeSessionId : null; } catch { return null; } }  // renderer.js 的全局
  // 手动操作（2026-10-28）：「已处理」消掉这条拍板，「收起」把进展条收成小标签。都只对这一版卡有效，
  // 卡一更新（修改时间变了）就自动失效、重新显示。存在本机 localStorage，重启 Hub 仍记得。
  const DISMISS_KEY = 'hub.progress.dismiss.v1';
  let dismissed = {};
  try { dismissed = JSON.parse(localStorage.getItem(DISMISS_KEY) || '{}') || {}; } catch { dismissed = {}; }
  function dismissOf(c) { const d = dismissed[c.cardPath]; return d && d.mtimeMs === c.mtimeMs ? d : {}; }
  function setDismiss(c, patch) {
    dismissed[c.cardPath] = { ...dismissOf(c), ...patch, mtimeMs: c.mtimeMs };
    for (const k of Object.keys(dismissed)) if (!dismissed[k].decision && !dismissed[k].strip) delete dismissed[k];
    const keys = Object.keys(dismissed); if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete dismissed[k];
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(dismissed)); } catch {}
    refreshAll();
  }
  // 还在等你拍板：卡上有拍板，你在卡更新后没回复过（主进程按对话记录判断），也没手动标记处理。
  const pending = c => Boolean(c.plain && c.plain.decision && !c.decisionAnsweredAt && !dismissOf(c).decision);
  function handledNote(c) {
    if (!c.plain || !c.plain.decision || pending(c)) return '';
    return c.decisionAnsweredAt ? `你 ${ago(c.decisionAnsweredAt)}已在对话里回复，等 AI 更新进展卡` : '你已标记为处理过';
  }
  function statusOf(c) {
    if (pending(c)) return { cls: 'decide', label: '待拍板' };
    if (c.stale) return { cls: 'stale', label: '久未更新' };
    const s = c.plain && c.plain.status;
    return s ? { cls: { 顺利: 'ok', 有风险: 'risk', 卡住: 'stuck', 已完成: 'done' }[s], label: s } : { cls: 'unknown', label: '未写白话' };
  }
  // 一句话现状：Agent 写的优先；久未更新或没写白话块时用代写，并标出来。
  function lineOf(c) {
    const own = c.plain && c.plain.line;
    if (c.ghost && (c.stale || !own)) return { text: c.ghost.line, ghost: true };
    return { text: own || c.cardTitle || '这张进展卡还没有「给用户看」白话块', ghost: false };
  }
  const countText = c => (c.total ? `${c.done ?? 0}/${c.total}` : '');
  const whenText = c => c.stale ? `已 ${minutes(c.mtimeMs)} 分钟没更新` : `更新于 ${ago(c.mtimeMs)}`;

  // ③ 会话行：标题前一个状态点；待拍板时换成橙色小标签。悬停标题能看到白话现状。
  window.__progressBadgeFor = function (sessionId) {
    const c = cards.get(sessionId);
    if (!c) return null;
    const st = statusOf(c), line = lineOf(c);
    const tip = `进展：${st.label} · ${line.ghost ? '［系统代写］' : ''}${line.text}${pending(c) ? ` · 等你拍板：${c.plain.decision.question}` : ''} · ${whenText(c)}`;
    const html = st.cls === 'decide'
      ? `<span class="pg-row-ask" title="${esc(tip)}">待拍板</span>`
      : `<span class="pg-row-dot pg-${st.cls}" title="${esc(tip)}"></span>`;
    // 会话栏 S2 要状态类别和一句话本身（行首五态图形、悬停浮层、选中行展开），一并给出。
    return { html, tip, cls: st.cls, label: st.label, line: line.text, ghost: line.ghost, ask: pending(c) ? c.plain.decision.question : '' };
  };

  // ② 顶部进展条
  function ensureStrip() {
    if (strip && strip.isConnected) return strip;
    strip = document.getElementById('session-progress-strip');
    if (!strip) return null;
    strip.addEventListener('click', onStripClick);
    strip.addEventListener('focusout', () => { if (deferredStrip) setTimeout(() => { if (!strip.contains(document.activeElement)) renderStrip(true); }, 0); });
    strip.addEventListener('input', e => { if (TB && e.target && e.target.dataset && e.target.dataset.tbNote) TB.onInput(e.target, { model: lastBoard }); });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => syncStripHeight()).observe(strip);
    }
    return strip;
  }
  function syncStripHeight() {
    const panel = document.getElementById('terminal-panel');
    if (panel && strip) panel.style.setProperty('--progress-strip-h', `${strip.hidden ? 0 : strip.offsetHeight}px`);
  }
  function stripHtml(c) {
    const st = statusOf(c), line = lineOf(c), open = stripOpen.has(c.sessionId), d = pending(c) ? c.plain.decision : null;
    if (dismissOf(c).strip) {
      return `<button type="button" class="pg-mini" data-pg-action="unmini" title="展开进展条">${st.cls === 'decide' ? '<span class="pg-ask">待拍板</span>' : `<i class="pg-dot pg-${st.cls}"></i>`}进展 ▸</button>`;
    }
    const pct = c.total ? Math.round(100 * (c.done || 0) / c.total) : 0;
    const head = `<div class="pg-bar" data-pg-action="toggle" role="button" tabindex="0" aria-expanded="${open}">
        <span class="pg-caret">${open ? '▾' : '▸'}</span>
        ${st.cls === 'decide' ? '<span class="pg-ask">待你拍板</span>' : `<span class="pg-chip"><i class="pg-dot pg-${st.cls}"></i>${esc(st.label)}</span>`}
        <span class="pg-line">${line.ghost ? '<b class="pg-ghost-tag">［系统代写］</b>' : ''}${esc(d ? d.question : line.text)}</span>
        ${c.total ? `<span class="pg-prog"><span class="pg-track"><span class="pg-fill" style="width:${pct}%"></span></span>${esc(countText(c))}</span>` : ''}
        <span class="pg-when${c.stale ? ' pg-late' : ''}">${esc(whenText(c))}</span>
        ${d ? '<button type="button" class="pg-tool" data-pg-action="dismiss-decision" title="这条拍板已经处理过了，不再标橙；卡更新后若还有拍板会重新出现">已处理</button>' : ''}
        <button type="button" class="pg-tool" data-pg-action="mini" title="收起进展条；卡更新后自动重新展开" aria-label="收起进展条">收起</button></div>`;
    if (!open) return head;
    return `${head}<div class="pg-detail">${cardDetailInner(c, { withDecide: true })}</div>`;
  }
  // 进展卡详情（现状各行、代写说明、拍板框、已处理说明、打开卡/目录）。团队负责人的拍板已列在「待你处理」里，不再重复拍板框。
  function cardDetailInner(c, { withDecide }) {
    const line = lineOf(c), d = pending(c) ? c.plain.decision : null;
    const rows = [['目标', c.goal], ['现状', c.plain && c.plain.line], ['进度', c.plain && c.plain.progress], ['新发现', c.plain && c.plain.finding]]
      .filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
    const ghost = line.ghost ? `<div class="pg-ghost">Agent 已 ${minutes(c.mtimeMs)} 分钟没更新进展卡。上面这句是 Hub 用低档模型读进展卡和最近的对话代写的，可能不准；Agent 下次更新卡后自动换回它写的版本。</div>` : '';
    const handled = handledNote(c);
    const decideDone = handled ? `<div class="pg-decide-box pg-handled"><div>拍板：${esc(c.plain.decision.question)}</div><div class="pg-handled-note">✓ ${esc(handled)}</div></div>` : '';
    const decide = d && withDecide ? `<div class="pg-decide-box"><div class="pg-q">等你拍板：${esc(d.question)}</div>${d.recommendation ? `<div>推荐：${esc(d.recommendation)}</div>` : ''}
        <div class="pg-acts">${d.recommendation ? '<button type="button" class="pg-btn pg-pri" data-pg-action="reply-rec">按推荐回复</button>' : ''}<button type="button" class="pg-btn" data-pg-action="reply-own">我自己回复</button></div></div>` : '';
    return `${ghost}<dl>${rows || '<dt>现状</dt><dd>这张进展卡还没有「给用户看」白话块。</dd>'}</dl>${decide}${decideDone}
      <div class="pg-links"><button type="button" class="pg-link" data-pg-action="open-card">打开进展卡</button><button type="button" class="pg-link" data-pg-action="open-folder">打开所在文件夹</button><span class="pg-path">${esc(c.cardPath)}</span></div>`;
  }
  // 团队会话的进展条：团队汇总一行，展开为团队事项（中间滚动、底部提交栏固定），本会话自己的进展卡详情附在后面。
  function teamStripHtml(c, tb, id) {
    if (teamMini.has(id)) return { html: TB.miniHtml(tb), split: false, mini: true };
    const open = stripOpen.has(id);
    const st = c ? statusOf(c) : null;
    const cardChip = st && st.cls !== 'decide' ? `<span class="pg-chip"><i class="pg-dot pg-${st.cls}"></i>${esc(st.label)}</span>` : '';
    // 成员自己的进展卡上有拍板时，保留原进展条的「已处理」（负责人的拍板在「待你处理」里有同名按钮）。
    const cardTools = c && tb.role === 'member' && pending(c) ? '<button type="button" class="pg-tool" data-pg-action="dismiss-decision" title="这条拍板已经处理过了，不再标橙；卡更新后若还有拍板会重新出现">已处理</button>' : '';
    const head = TB.headHtml(tb, { open, cardChip, cardLine: c ? lineOf(c).text : '', cardTools });
    if (!open) return { html: head, split: false };
    const cardDetail = c ? `<div class="tb-sec"><h4>本会话进展卡</h4>${cardDetailInner(c, { withDecide: tb.role !== 'lead' })}</div>` : '';
    const { body, foot } = TB.detailHtml(tb, { cardDetail });
    return { html: `${head}<div class="pg-detail tb-body">${body}</div>${foot}`, split: !!foot };
  }
  function renderStrip(force = false) {
    const el = ensureStrip();
    if (!el) { notifyViewOpen(); return; }
    const id = activeId(), c = id && cards.get(id);
    const tb = boardOf(id);
    // 有新的待处理时，手动收起的团队汇总自动展开。
    if (tb && teamMini.has(id) && tb.role === 'lead' && tb.pending.length && !teamMini.has(id + '\0' + tb.pending.map(p => p.id).join('|'))) teamMini.delete(id);
    // 正在团队汇总里输入（补充一句）时不重画，失焦后补画，免得打断输入。
    if (tb && shownFor === id && el.contains(document.activeElement) && document.activeElement.matches('input, textarea')) { deferredStrip = true; notifyViewOpen(); return; }
    deferredStrip = false;
    lastBoard = tb;
    const team = tb ? teamStripHtml(c, tb, id) : null;
    const html = team ? team.html : c ? stripHtml(c) : '';
    if (!force && shownFor === id && el._html === html) { notifyViewOpen(); return; }
    shownFor = id; el._html = html;
    el.classList.toggle('pg-asking', tb ? Boolean(tb.role === 'lead' && tb.pending.length) : Boolean(c && pending(c) && !dismissOf(c).strip));
    el.classList.toggle('pg-minimized', team ? Boolean(team.mini) : Boolean(c && dismissOf(c).strip));
    el.classList.toggle('tb-split', Boolean(team && team.split));
    el.classList.toggle('tb-team-strip', Boolean(team));
    el.classList.toggle('tb-team-open', Boolean(team && !team.mini && stripOpen.has(id)));
    el.innerHTML = html;
    el.hidden = !c && !tb;
    syncStripHeight();
    notifyViewOpen();
  }
  function fillComposer(sessionId, text) {
    const box = document.querySelector(`.floating-input-bar[data-session-id="${CSS.escape(sessionId)}"] .floating-input-box`);
    if (!box) return false;
    box.textContent = text;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
    const sel = window.getSelection(), range = document.createRange();
    range.selectNodeContents(box); range.collapse(false); sel.removeAllRanges(); sel.addRange(range);
    return true;
  }
  function onStripClick(e) {
    const id = shownFor, c = id && cards.get(id);
    const tbBtn = TB && e.target.closest('[data-tb-action]');
    if (tbBtn) {
      const tb = boardOf(id);
      TB.onClick(tbBtn, { model: tb, rerender: () => renderStrip(true), fillComposer,
        selectSession: sid => { try { if (typeof selectSession === 'function' && sid !== id) selectSession(sid); } catch {} },
        // 收起展开区，露出负责人会话的对话，方便核对刚发的那条。
        collapse: () => { stripOpen.delete(id); renderStrip(true); },
        dismissCardDecision: sid => { const cc = cards.get(sid); if (cc) setDismiss(cc, { decision: true }); },
        // 收起时记下当前这批待处理；以后出现新的待处理再自动展开。
        setMini: on => { if (on) { teamMini.add(id); if (tb && tb.role === 'lead') teamMini.add(id + '\0' + tb.pending.map(p => p.id).join('|')); } else teamMini.delete(id); renderStrip(true); } });
      return;
    }
    const btn = e.target.closest('[data-pg-action]');
    if (btn && btn.dataset.pgAction === 'toggle' && id && !c && boardOf(id)) { stripOpen.has(id) ? stripOpen.delete(id) : stripOpen.add(id); renderStrip(true); return; }
    if (!btn || !c) return;
    const a = btn.dataset.pgAction, d = c.plain && c.plain.decision;
    if (a === 'toggle') { stripOpen.has(id) ? stripOpen.delete(id) : stripOpen.add(id); renderStrip(true); }
    else if (a === 'dismiss-decision') setDismiss(c, { decision: true });
    else if (a === 'mini') setDismiss(c, { strip: true });
    else if (a === 'unmini') setDismiss(c, { strip: false });
    else if (a === 'reply-rec' && d) fillComposer(id, `按推荐：${d.recommendation}`);
    else if (a === 'reply-own') fillComposer(id, d ? `关于「${d.question}」：` : '');
    else if (a === 'open-card') void shell.openPath(c.cardPath);
    else if (a === 'open-folder') shell.showItemInFolder(c.cardPath);
  }

  // ① 「进展」页
  const GROUPS = [
    { key: 'decide', title: '待你拍板', cls: 'decide', empty: 'Agent 需要你定方向时，问题和推荐会出现在这里。' },
    { key: 'risk', title: '有风险或卡住', cls: 'risk', empty: '卡上写了有风险或卡住，或会话在跑却 40 分钟没更新时，出现在这里。' },
    { key: 'ok', title: '进行中', cls: 'ok', empty: '长任务开跑后，Agent 每到一个阶段更新一次白话进展。' },
    { key: 'done', title: '已完成，待验收', cls: 'done', empty: 'Agent 把卡标成已完成后放在这里，等你验收。' },
  ];
  function groupOf(c) {
    if (c.group === 'decide' && !pending(c)) {          // 手动标了处理：按卡上的状态重新归栏
      const s = c.plain && c.plain.status;
      return s === '已完成' ? 'done' : (c.stale || s === '有风险' || s === '卡住') ? 'risk' : 'ok';
    }
    return c.group === 'unknown' ? 'ok' : c.group;
  }
  // 超过 24 小时没更新、会话也没在跑的卡收进「较早」（还在等你拍板的除外）。
  const OLDER_MS = 24 * 3600 * 1000;
  const isOlder = c => !c.running && !pending(c) && Date.now() - c.mtimeMs > OLDER_MS;
  let olderOpen = false;
  function build() {
    if (root) return true;
    root = document.getElementById('progress-panel');
    if (!root) return false;
    root.innerHTML = `<header class="pg-head"><div class="pg-head-row"><h2>进展</h2><label class="pg-ghost-toggle" title="开启后，进展卡超过 40 分钟未更新时由低档模型自动代写一句现状"><input type="checkbox" id="pg-ghost-toggle" /><span>久未更新自动代写</span></label></div><p id="pg-subtitle"></p></header><div class="pg-board"><div class="pg-cols" id="pg-cols"></div></div>`;
    const toggle = root.querySelector('#pg-ghost-toggle');
    if (toggle) {
      toggle.checked = ghostwriteEnabled;
      toggle.addEventListener('change', async () => {
        const next = !!toggle.checked;
        try {
          const r = await ipcRenderer.invoke('progress-cards:set-ghostwrite', next);
          if (r && r.ok) ghostwriteEnabled = !!r.ghostwriteEnabled;
        } catch (e) { console.warn('[progress-view] 切换代写开关失败：', e && e.message); }
        toggle.checked = ghostwriteEnabled;
      });
    }
    root.addEventListener('toggle', e => { if (e.target.matches && e.target.matches('.pg-older')) olderOpen = e.target.open; }, true);
    root.addEventListener('click', e => {
      const done = e.target.closest('[data-pg-dismiss]');
      if (done) { e.stopPropagation(); const c = cards.get(done.dataset.pgDismiss); if (c) setDismiss(c, { decision: true }); return; }
      const card = e.target.closest('[data-pg-session]');
      if (!card) return;
      const id = card.dataset.pgSession;
      stripOpen.add(id);
      setPanelVisible(false);
      if (typeof selectSession === 'function') void Promise.resolve(selectSession(id, { forceScrollBottom: true })).then(() => renderStrip(true));
    });
    return true;
  }
  function boardCard(c) {
    const line = lineOf(c), d = pending(c) ? c.plain.decision : null, handled = handledNote(c);
    return `<div class="pg-card" data-pg-session="${esc(c.sessionId)}" role="button" tabindex="0">
      <div class="pg-ct">${esc(c.title || c.cardTitle || '未命名会话')}</div>
      <div class="pg-cl">${line.ghost ? '<b class="pg-ghost-tag">［系统代写］</b>' : ''}${esc(line.text)}</div>
      ${d ? `<div class="pg-cq">${esc(d.question)}${d.recommendation ? `<br>推荐：${esc(d.recommendation)}` : ''}<button type="button" class="pg-tool pg-cq-done" data-pg-dismiss="${esc(c.sessionId)}" title="这条拍板已经处理过了">已处理</button></div>` : ''}
      ${handled ? `<div class="pg-handled-note">✓ ${esc(handled)}</div>` : ''}
      <div class="pg-cm"><span>${esc([countText(c), c.running ? '运行中' : '未运行'].filter(Boolean).join(' · '))}</span><span class="${c.stale ? 'pg-late' : ''}">${esc(c.stale ? whenText(c) : ago(c.mtimeMs))}</span></div></div>`;
  }
  function renderBoard() {
    if (!opened || !build()) return;
    const every = [...cards.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    const older = every.filter(isOlder), all = every.filter(c => !isOlder(c));
    const by = k => all.filter(c => groupOf(c) === k);
    const ask = by('decide').length, risk = by('risk').length;
    root.querySelector('#pg-subtitle').textContent = all.length
      ? `${all.length} 个会话在维护进展卡 · ${ask} 件等你拍板 · ${risk} 个有风险或久未更新${older.length ? ` · 另有 ${older.length} 张较早的卡收在下面` : ''}。每张卡是 Agent 最近写的白话；点卡片进入会话。`
      : older.length ? `眼下没有活跃的进展卡，${older.length} 张较早的卡收在下面。` : '这里汇总长任务的进展和待你决定的事。还没有进展卡时，可以对正在工作的 AI 说：『请为这项任务维护进展卡，写清当前进展、下一步和需要我决定的事。』建卡后会显示在这里。';
    root.querySelector('#pg-cols').innerHTML = GROUPS.map(g => {
      const xs = by(g.key);
      return `<section class="pg-col" data-pg-group="${g.key}"><h3><i class="pg-dot pg-${g.cls}"></i>${esc(g.title)}（${xs.length}）</h3>${xs.map(boardCard).join('') || `<div class="pg-empty">${esc(g.empty)}</div>`}</section>`;
    }).join('') + (older.length ? `<details class="pg-older"${olderOpen ? ' open' : ''}><summary>较早的进展卡（${older.length}）· 超过 24 小时没更新、会话也没在跑</summary><div class="pg-older-list">${older.map(boardCard).join('')}</div></details>` : '');
  }
  function setNavCount() {
    const nav = document.getElementById('btn-progress');
    if (!nav) return;
    const n = [...cards.values()].filter(pending).length;
    let b = nav.querySelector('.pg-nav-count');
    if (!b) { b = document.createElement('b'); b.className = 'pg-nav-count'; nav.appendChild(b); }
    b.textContent = n ? String(n) : ''; b.hidden = !n;
    nav.title = n ? `进展 · ${n} 件等你拍板` : '进展 · 各长任务的白话进展';
  }
  function syncGhostToggle() {
    const toggle = root?.querySelector('#pg-ghost-toggle');
    if (toggle) toggle.checked = ghostwriteEnabled;
  }
  let lastViewOpen = null;
  function isStripVisible() {
    const id = activeId();
    if (!id || !cards.has(id)) return false;
    const el = strip || document.getElementById('session-progress-strip');
    if (!el || el.hidden) return false;
    const panel = document.getElementById('terminal-panel');
    if (panel && panel.style && panel.style.display === 'none') return false;
    return true;
  }
  function computeViewOpen() {
    if (typeof document !== 'undefined' && document.hidden) return false;
    return !!(opened || isStripVisible());
  }
  function notifyViewOpen() {
    const next = computeViewOpen();
    if (next === lastViewOpen) return;
    lastViewOpen = next;
    try { ipcRenderer.send('progress-cards:view-open', next); } catch {}
  }
  function setPanelVisible(visible) {
    if (!build()) return;
    opened = visible;
    root.style.display = visible ? 'flex' : 'none';
    const nav = document.getElementById('btn-progress');
    nav?.classList.toggle('active', visible);
    if (nav) { if (visible) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current'); }
    if (visible) {
      const home = document.getElementById('btn-home'); home?.classList.remove('active'); home?.removeAttribute('aria-current');
      window.__xresearchHide?.(); window.__studyHide?.(); window.__writingHide?.(); window.__rulesHide?.(); window.__qingzhouHide?.();
      for (const id of ['terminal-panel', 'meeting-room-panel']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; }
      void refresh();
      renderBoard();
    }
    notifyViewOpen();
  }

  function refreshAll() {
    if (typeof scheduleSessionListRender === 'function') scheduleSessionListRender();
    setNavCount(); renderStrip(true); renderBoard();
  }
  function accept(list) {
    const next = new Map();
    for (const c of Array.isArray(list) ? list : []) if (c && typeof c.sessionId === 'string') next.set(c.sessionId, c);
    cards.clear(); for (const [k, v] of next) cards.set(k, v);
    const key = JSON.stringify([...cards.values()].map(c => [c.sessionId, c.mtimeMs, c.group, c.stale, c.ghost && c.ghost.at, c.title]));
    if (key !== lastKey) { lastKey = key; if (typeof scheduleSessionListRender === 'function') scheduleSessionListRender(); }
    setNavCount(); renderStrip(); renderBoard();
  }
  async function refresh() {
    try {
      const r = await ipcRenderer.invoke('progress-cards:get');
      if (r && r.ok) {
        if (typeof r.ghostwriteEnabled === 'boolean') { ghostwriteEnabled = r.ghostwriteEnabled; syncGhostToggle(); }
        accept(r.cards);
      }
    } catch (e) { console.warn('[progress-view] 读取失败：', e && e.message); }
  }

  ipcRenderer.on('progress-cards:changed', (_e, p) => {
    if (p && typeof p.ghostwriteEnabled === 'boolean') { ghostwriteEnabled = p.ghostwriteEnabled; syncGhostToggle(); }
    accept(p && p.cards);
  });
  // 其他页面靠这几个名字互相关闭；「开发」页撤掉后，旧名字指向「进展」页，调用方不用逐个改。
  // 组队数据变了（renderer/team-ui.js）：重画进展条；正在进展条里输入或选字时不打断。
  window.__progressRefreshStrip = () => {
    // 正在进展条里选字时不打断；正在输入由 renderStrip 自己推迟到失焦后（按钮保留焦点不算）。
    const sel = window.getSelection && window.getSelection(), anchor = sel && sel.anchorNode;
    if (strip && anchor && strip.contains(anchor) && !sel.isCollapsed) return;
    renderStrip(true);
  };
  window.__progressHide = () => { if (opened) setPanelVisible(false); };
  window.__progressShow = () => setPanelVisible(true);
  window.__ranHide = window.__progressHide; window.__devBoardHide = window.__progressHide;
  window.__ranShow = window.__progressShow; window.__devBoardShow = window.__progressShow;

  function init() {
    build(); ensureStrip();
    document.querySelectorAll('#btn-progress,[data-progress-entry]').forEach(b => b.addEventListener('click', () => setPanelVisible(true)));
    void refresh();
    // 把界面上判断为「在跑」的会话报给主进程（代写只对在跑的会话做）。和会话列表绿圈用同一个判断。
    const { getSessionRuntimeTruth } = require('../core/session-runtime-truth.js');
    let lastRunning = '', lastSentAt = 0, keepAlive = null;
    // 看得见时每 3 秒报一次；另外侧栏每次重画（会话状态有变化）时 renderer.js 调 __progressReportRunning，
    // 所以窗口隐藏时「在跑」集合一变也会立刻报（包5 返工#6）。主进程只认 30 秒内的报告，过期就退回自己的判断——
    // 那会把靠界面解析钩子判断运行态的老式终端会话误判成没在跑。所以隐藏时只要还有会话在跑，就留一个 15 秒的保活（离 30 秒过期线留一半余量）；
    // 一个都没在跑就不留任何定时器。
    const KEEPALIVE_MS = 15000;
    function reportRunning() {
      let ids = [];
      try { if (typeof sessions !== 'undefined') ids = [...sessions.values()].filter(s => getSessionRuntimeTruth(s, { now: Date.now() }).state === 'running').map(s => s.id).sort(); } catch {}
      const key = ids.join(',');
      if (key !== lastRunning || Date.now() - lastSentAt > 10000) { lastRunning = key; lastSentAt = Date.now(); ipcRenderer.send('progress-cards:running', ids); }
      if (document.hidden && ids.length) {
        if (!keepAlive) keepAlive = setTimeout(() => { keepAlive = null; reportRunning(); }, KEEPALIVE_MS);
      } else if (keepAlive) { clearTimeout(keepAlive); keepAlive = null; }
    }
    window.__progressReportRunning = reportRunning;
    document.addEventListener('visibilitychange', () => { if (document.hidden) reportRunning(); });
    // 下面三个周期任务只在窗口看得见时走（包5#1）：最小化、收托盘时定时器整个撤掉。
    const { visibleInterval } = require('./visible-interval.js');
    visibleInterval(reportRunning, 3000, { label: 'progress-running' });
    // 切换会话、相对时间刷新：每 0.5 秒检查当前会话与进展条可见态，有变化才重画或上报（包4#8）。
    // 窗口最小化、收托盘时定时器整个撤掉（document.hidden，见 real-visibility.js）；回来时下面立刻补画并上报一次。
    visibleInterval(() => {
      if (document.hidden) return;
      if (activeId() !== shownFor) renderStrip();
      else notifyViewOpen();
    }, 500, { runOnShow: false, label: 'progress-strip' });
    document.addEventListener('visibilitychange', () => { notifyViewOpen(); if (!document.hidden) { renderStrip(true); renderBoard(); } });
    notifyViewOpen();
    // 「几分钟前」每 30 秒刷新一次；正在进展条里点按、选字时跳过，免得丢焦点和选区。
    visibleInterval(() => {
      if (document.hidden) return;
      const sel = window.getSelection(), anchor = sel && sel.anchorNode;
      const busy = strip && (strip.contains(document.activeElement) || (anchor && strip.contains(anchor) && !sel.isCollapsed));
      if (!busy) renderStrip(true);
      renderBoard();
    }, 30000, { runOnShow: false, label: 'progress-ago' });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
