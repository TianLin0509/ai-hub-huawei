'use strict';
// PPT 页「库地图」Tab（v3.0 精品版）：
// 唯一核心使命：让你对整个 PPT 素材库有一个「一眼看懂的全貌目录」。
// 彻底去掉「抽查 50 页」「材料类型 / 按页面类型」多维切换与内部黑话；
// 只保留直观的「顶部全貌主题分布条 + 左侧 主题 → PPT 文稿 目录树 + 中间页列表 + 右侧原页大图与操作」。
function createPptMap({ root, ipcRenderer, notice, openPage, copyPage = null, onSearchInScope = null, onSendToMake = null, onInstallDoctor = null }) {
  const { pathToFileURL } = require('node:url');
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fileUrl = file => { try { return file ? pathToFileURL(file).href : ''; } catch { return ''; } };
  const call = async (action, args) => {
    const r = await ipcRenderer.invoke('company-assistant:' + action, args);
    if (r?.ok === false) throw new Error(r.error || '这一步没有完成');
    return r;
  };
  let shown = false, state = null, tree = null, query = '', selected = '', expanded = new Set(), treePage = 0;
  let list = null, listPage = 0, listSize = 8, pickedPage = '', pollTimer = null, autoStarted = false, renaming = '';
  let collapsed = new Set(), openMap = new Map();
  let pagesReqSeq = 0;
  let taxonomy = null, taxonomyDraft = null, doctor = null, pop = '';
  const PREVIEW_MAX = 120;
  const has = { taxonomy: true };
  const MISSING = /No handler registered/i;
  const soft = async (action, args, key) => {
    try { return await call(action, args); }
    catch (error) { if (MISSING.test(error.message)) { if (key) has[key] = false; return null; } throw error; }
  };
  const previews = new Map(), queue = [];
  let running = 0;
  const ROW = 34, ITEM = 68;

  root.innerHTML = `<div class="pptg-top"><div class="pptw-bar pptg-search"><svg class="pptw-bar-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg><label class="pptw-sr" for="company-ppt-map-query">搜索主题或文件名</label><input id="company-ppt-map-query" data-pptg-query autocomplete="off" placeholder="搜主题名或 PPT 文件名"></div>
    <div class="pptg-acts"><button type="button" class="pptw-btn ghost sm" data-pptg="cancel" hidden>取消</button><button type="button" class="pptw-btn sec sm" data-pptg="update">更新全貌</button><button type="button" class="pptw-btn ghost sm" data-pptg="taxonomy" title="可选内置分类预设，或自定义主题名称与关键词">分类主题设置</button></div></div>
    <div class="pptg-overview" data-pptg-overview hidden></div>
    <p class="pptg-status" data-pptg-status role="status" aria-live="polite" hidden></p>
    <p class="pptg-warn" data-pptg-warn role="status" hidden></p>
    <div class="pptg-body" data-pptg-body>
      <nav class="pptg-tree" aria-label="主题目录"><div class="pptg-tree-list" data-pptg-tree role="tree"></div><div class="pptm-pager" data-pptg-tree-pager></div></nav>
      <section class="pptg-main"><header class="pptg-main-head" data-pptg-head></header><div class="pptg-list" data-pptg-list></div><div class="pptm-pager" data-pptg-pager></div></section>
      <aside class="pptg-detail" data-pptg-detail aria-label="选中页"></aside>
    </div>
    <div class="pptg-guide" data-pptg-guide hidden></div>
    <div class="pptg-pop" data-pptg-pop hidden></div>`;
  const $ = sel => root.querySelector(sel);

  function thumbHtml(p) {
    if (p.thumbnail) return `<img src="${esc(fileUrl(p.thumbnail))}" alt="" loading="lazy">`;
    const v = previews.get(p.id);
    if (v?.svg) return v.svg;
    if (v?.state === 'error') return `<span class="pptm-pv-err">${esc(v.short)}</span>`;
    if (!v) { previews.set(p.id, { state: 'queued' }); queue.push(p.id); pump(); }
    return '<span class="pptw-pv-loading" aria-label="正在画预览"></span>';
  }
  function pump() {
    while (running < 2 && queue.length) {
      const id = queue.shift(); running++;
      Promise.resolve().then(() => ipcRenderer.invoke('company-assistant:ppt-map-preview', { id })).then(r => {
        previews.set(id, r?.ok && r.scene ? { state: 'ok', svg: require('./ppt-slide-svg').sceneSvg(r.scene), scene: r.scene } : { state: 'error', short: r?.code === 'UNSUPPORTED_FORMAT' ? '旧版 .ppt' : '画不出版式' });
        while (previews.size > PREVIEW_MAX) previews.delete(previews.keys().next().value);
      }).catch(() => previews.set(id, { state: 'error', short: '画不出版式' })).finally(() => {
        running--;
        for (const el of root.querySelectorAll('[data-pptg-thumb]')) if (el.dataset.pptgThumb === id) { const p = pageOf(id); if (p) el.innerHTML = thumbHtml(p); }
        pump();
      });
    }
  }
  const pageOf = id => list?.items.find(p => p.id === id);

  const dur = ms => { const s = Math.max(0, Math.round((ms || 0) / 1000)); return s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor(s % 3600 / 60)} 分`; };
  const when = t => t ? new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  // 旧版本存下的原因可能还带终端颜色码、边框字符（Issue #132）：显示前再整理一遍
  function tidy(text) { return require('../core/ansi-utils').cleanReason(text); }
  function statusText() {
    const s = state, j = s?.job || {};
    if (!s) return '';
    if (j.state === 'running' || j.state === 'canceling') {
      if (j.mode === 'deck') {
        const step = j.state === 'canceling' ? '正在停下' : (j.phase || '本地规则快速整理全貌');
        const files = !j.unclassifiedTotal && j.filesTodo ? ` · ${Math.min(j.filesDone + 1, j.filesTodo)}/${j.filesTodo} 份` : '';
        return `${step}${files} · 已用 ${dur(j.elapsedMs)}`;
      }
      const eta = j.filesDone >= 3 && j.elapsedMs > 10000 && j.filesTodo > j.filesDone ? `，预计还要约 ${dur(j.elapsedMs / j.filesDone * (j.filesTodo - j.filesDone))}` : '';
      const files = j.filesTodo ? `第 ${Math.min(j.filesDone + 1, j.filesTodo)}/${j.filesTodo} 份` : '';
      return `${j.state === 'canceling' ? '正在停下' : '正在按主题整理全貌'}${files ? ' · ' + files : ''} · 用时 ${dur(j.elapsedMs)}${eta}`;
    }
    if (j.state === 'canceled') {
      if (j.mode === 'deck' && j.unclassifiedTotal) return `已取消：规则全貌已保存，AI 已${j.aiAll ? '重判' : '补判'} ${j.unclassifiedDone}/${j.unclassifiedTotal} 份${j.aiAll ? '' : '未归类'}文稿，再点「更新全貌」可继续`;
      return `已取消：已整理 ${j.filesDone}/${j.filesTodo} 份并保存，再点「更新全貌」可继续`;
    }
    if (j.state === 'error') return `这次没整理完：${tidy(j.error)}`;
    if (!s.built) return s.needsIndex ? '' : '还没生成全貌目录';
    const aiNote = j.unclassifiedDone ? `，AI ${j.aiAll ? '重判' : '补判'} ${j.unclassifiedDone} 份` : '';
    const last = j.state === 'done' && (j.filesTodo || j.unclassifiedDone) ? ` · 本次用时 ${dur(j.elapsedMs)}（规则秒出${aiNote}）` : '';
    return `${when(s.updatedAt)} 已整理：${s.files} 份文稿、${s.pages} 页${last}`;
  }
  function warnText() {
    const j = state?.job || {};
    if (j.ruleOnly) return `当前未连通 AI 模型（${tidy(j.reason)}），已用本地规则整理出全部文稿；连上后点「更新全貌」可由 AI 补判未归类文稿。`;
    if (j.modelFailedBatches) return `有 ${j.modelFailedBatches} 批未归类文稿暂未完成 AI 补判（${tidy(j.modelError)}），已先按规则归类，下次点「更新全貌」会补齐。`;
    return '';
  }
  function drawStatus() {
    const j = state?.job || {}, busy = j.state === 'running' || j.state === 'canceling';
    const w = $('[data-pptg-warn]'), wt = state?.needsIndex ? '' : warnText(), flip = w.hidden === !!wt; w.textContent = wt; w.title = wt; w.hidden = !wt;
    if (flip) onResize();
    const el = $('[data-pptg-status]'); const before = el.hidden; el.textContent = statusText(); el.title = el.textContent; el.hidden = !el.textContent;
    if (before !== el.hidden) onResize();
    el.dataset.state = busy ? 'busy' : j.state === 'error' ? 'error' : j.ruleOnly || j.modelFailedBatches ? 'warn' : '';
    $('[data-pptg="cancel"]').hidden = !busy; $('[data-pptg="cancel"]').disabled = j.state === 'canceling';
    const updBtn = $('[data-pptg="update"]');
    if (updBtn) {
      updBtn.disabled = busy || !!state?.needsIndex;
      const fresh = !busy && !!state?.upToDate;
      updBtn.textContent = '更新全貌';
      updBtn.classList.toggle('ghost', fresh);
      updBtn.classList.toggle('sec', !fresh);
      updBtn.title = fresh ? '当前已是最新，点击可重新核对' : '按最新索引和分类设置增量更新全貌';
    }
    if (!selected) {
      const sub = $('[data-pptg-head] > small'); if (sub) sub.textContent = idleHeadText();
      if (!list?.items?.length) { const empty = $('[data-pptg-list] > .pptw-empty'); if (empty) empty.textContent = idleListText(); }
    }
  }
  function drawGuide() {
    const g = $('[data-pptg-guide]'), s = state;
    const need = !!s?.needsIndex, empty = !need && !s?.built && !['running', 'canceling'].includes(s?.job?.state);
    g.hidden = !(need || (empty && s?.job?.state === 'error'));
    $('[data-pptg-body]').hidden = !g.hidden;
    root.dataset.empty = g.hidden ? '0' : '1';
    if (g.hidden) return;
    const indexing = s.index?.indexing;
    const install = onInstallDoctor && ['missing', 'upgrade'].includes(doctor) ? `<button type="button" class="pptw-btn pri" data-pptg="install-doctor">一键安装 PPT Doctor</button>` : '';
    const idxBtnCls = install ? 'pptw-btn sec' : 'pptw-btn pri';
    g.innerHTML = need ? `<span class="pptw-guide-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 5h6v6H4zM14 5h6v6h-6zM4 15h6v4H4zM14 15h6v4h-6z"/></svg></span><div class="pptw-guide-copy"><strong>${indexing ? '正在建立素材索引' : '库地图要先有素材索引'}</strong><p>${indexing ? esc(s.index.message || '建好后会自动按主题整理全貌，请稍等。') : '选好存放 PPT 的文件夹并建好索引后，这里会自动按主题整理出全貌目录。'}</p></div><div class="pptw-guide-actions">${install}<button type="button" class="${idxBtnCls}" data-pptg="build-index"${indexing ? ' disabled' : ''}>${indexing ? '正在建索引…' : '先建索引'}</button></div>`
      : `<div class="pptw-guide-copy"><strong>这次没整理完</strong><p>${esc(tidy(s.job.error))}</p></div><div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-pptg="update">再试一次</button></div>`;
  }

  // 把后端 3 层树（主题 → 材料类型 → 文件）拍平为清晰的 2 层树（主题 → 文件），彻底消除「材料类型」概念干扰
  function flattenTopicTree(rawNodes) {
    return (rawNodes || []).map(topic => {
      const files = [];
      for (const child of topic.children || []) {
        if (child.kind === 'file') files.push(child);
        else if (child.children) for (const f of child.children) if (f.kind === 'file') files.push(f);
      }
      return { ...topic, files: files.length, children: files };
    }).filter(t => t.children.length > 0);
  }

  // 全貌主题概览条：一眼看清各主题各有多少份 PPT，点胶囊直接定位
  function drawOverview(nodes) {
    const bar = $('[data-pptg-overview]');
    if (!bar) return;
    if (!nodes.length || state?.needsIndex) { bar.hidden = true; bar.innerHTML = ''; return; }
    const totalFiles = state?.files || nodes.reduce((n, t) => n + t.children.length, 0);
    bar.hidden = false;
    bar.innerHTML = `<span class="pptg-ov-sum">全库共 <b>${totalFiles}</b> 份文稿</span><div class="pptg-ov-pills">${nodes.map(t => `<button type="button" class="pptg-ov-pill${selected === t.id ? ' on' : ''}" data-pptg="node" data-id="${esc(t.id)}">${esc(t.label)} <i>${t.children.length}</i></button>`).join('')}</div>`;
  }

  function filtered(nodes) {
    const q = query.toLowerCase(), hit = n => !q || String(n.label).toLowerCase().includes(q);
    const keep = (n, above) => {
      const self = above || hit(n);
      if (!n.children) return self ? n : null;
      const kids = n.children.map(c => keep(c, self)).filter(Boolean);
      return kids.length ? { ...n, children: kids, open: !!q && !hit(n) } : null;
    };
    return nodes.map(n => keep(n, false)).filter(Boolean);
  }
  function rows() {
    const out = []; openMap = new Map();
    const walk = (nodes, depth, parent = null) => {
      for (const n of nodes) {
        const open = Boolean(n.children?.length) && (expanded.has(n.id) || Boolean(n.open)) && !collapsed.has(n.id);
        openMap.set(n.id, open);
        const row = { n, depth, open, parent };
        out.push(row);
        if (open) walk(n.children, depth + 1, row);
      }
    };
    walk(filtered(tree?.flatNodes || []), 0, null);
    return out;
  }
  function treeSize() { const h = $('[data-pptg-tree]').clientHeight; return Math.max(5, Math.floor((h || 600) / ROW)); }
  // 展开分类跨页时，第 2 页及后续页首自动置顶该所属分类行（占 1 行容量，不撑破一屏），可直接点 ▾ 或「收起」缩回，不必翻回第 1 页
  function buildTreePages(all, size) {
    const cap = Math.max(2, size);
    const pageList = [];
    let i = 0;
    while (i < all.length) {
      const page = [];
      if (all[i].depth > 0 && all[i].parent) {
        page.push({ ...all[i].parent, pinned: true });
      }
      while (i < all.length && page.length < cap) {
        page.push(all[i++]);
      }
      pageList.push(page);
    }
    return pageList.length ? pageList : [[]];
  }
  function treePageForNode(nodeId, all = rows(), size = treeSize()) {
    const pageList = buildTreePages(all, size);
    const idx = pageList.findIndex(pg => pg.some(r => r.n.id === nodeId && !r.pinned));
    return idx >= 0 ? idx : 0;
  }
  function drawTree() {
    drawOverview(tree?.flatNodes || []);
    const all = rows(), size = treeSize(), pageList = buildTreePages(all, size), pages = pageList.length;
    if (treePage >= pages) treePage = pages - 1;
    if (treePage < 0) treePage = 0;
    const slice = pageList[treePage] || [];
    const pencil = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>';
    $('[data-pptg-tree]').innerHTML = slice.length ? slice.map(({ n, depth, open, pinned }) => {
      const hasKids = !!n.children?.length;
      const count = n.kind === 'file' ? `${n.pages} 页` : `${n.children.length} 份`;
      const dim = n.kind === 'topic' ? 'topic' : '';
      if (!pinned && renaming === n.id) return `<div class="pptg-node renaming" style="--d:${depth}"><input class="pptg-rename" data-pptg-rename data-dim="${dim}" data-key="${esc(n.key)}" value="${esc(n.label)}" maxlength="30" aria-label="新名字（回车保存，Esc 取消）"></div>`;
      return `<div class="pptg-node${n.id === selected ? ' on' : ''}${n.kind === 'file' ? ' file' : ''}${pinned ? ' is-pinned' : ''}" role="treeitem" aria-selected="${n.id === selected}"${hasKids ? ` aria-expanded="${open}"` : ''}${pinned ? ' data-pinned="1"' : ''} style="--d:${depth}" data-pptg="node" data-id="${esc(n.id)}"${n.kind === 'file' ? ` draggable="true" data-path="${esc(n.path)}"` : ''}${n.kind === 'topic' ? ` data-drop="topic" data-topic="${esc(n.key)}" data-key="${esc(n.key)}"` : ''} title="${esc(n.label)}${pinned ? '（跨页置顶，点此可收起）' : ''}">`
        + `<span class="pptg-caret${hasKids ? '' : ' none'}" data-pptg="toggle" data-id="${esc(n.id)}" aria-hidden="true">${hasKids ? (open ? '▾' : '▸') : ''}</span>`
        + `<span class="pptg-label">${n.kind === 'file' ? '<i class="pptg-file-ico" aria-hidden="true"></i>' : ''}<span class="pptg-name">${esc(n.label)}</span></span>`
        + (pinned ? `<button type="button" class="pptg-pin-collapse" data-pptg="toggle" data-id="${esc(n.id)}" title="收起「${esc(n.label)}」" aria-label="收起「${esc(n.label)}」">收起</button>` : (dim ? `<button type="button" class="pptg-edit" data-pptg="rename" data-id="${esc(n.id)}" title="修改主题名称" aria-label="给「${esc(n.label)}」改名">${pencil}</button>` : ''))
        + `<i class="pptg-count">${count}</i></div>`;
    }).join('') : `<p class="pptw-empty">${query ? '没有匹配的主题或文稿，换个词试试。' : state?.built ? '库里还没有文稿。' : '正在整理全貌…'}</p>`;
    $('[data-pptg-tree-pager]').innerHTML = pages > 1 ? `<button type="button" class="pptw-btn ghost sm" data-pptg="tree-prev"${treePage ? '' : ' disabled'} aria-label="目录上一页">‹</button><span>${treePage + 1} / ${pages}</span><button type="button" class="pptw-btn ghost sm" data-pptg="tree-next"${treePage < pages - 1 ? '' : ' disabled'} aria-label="目录下一页">›</button>` : '';
    const input = $('[data-pptg-rename]'); if (input) { input.focus(); input.select(); }
  }
  // 左侧还没有主题可点时，中栏表头与正文统一按真实任务状态和树是否为空驱动（进度在上方状态栏，不另写预计时间）。
  function mapBuilding() { const j = state?.job?.state; return !(tree?.flatNodes || []).length && !state?.needsIndex && (j === 'running' || j === 'canceling'); }
  function idleStateKind() {
    if ((tree?.flatNodes || []).length || state?.needsIndex) return 'ready';
    const j = state?.job?.state;
    if (j === 'canceling') return 'canceling';
    if (j === 'running') return 'running';
    if (state?.built) return 'empty';
    if (j === 'canceled') return 'canceled';
    if (j !== 'error') return 'unbuilt';
    return 'error';
  }
  function idleHeadText() {
    const k = idleStateKind();
    if (k === 'running') return '正在整理全貌，完成后可在左侧选择';
    if (k === 'canceling') return '正在停下整理';
    if (k === 'empty') return '当前没有可显示的主题或文稿';
    if (k === 'canceled') return '已取消，点「更新全貌」可继续';
    if (k === 'unbuilt') return '尚未生成全貌目录';
    return '左侧选一个主题或 PPT 文稿';
  }
  function idleListText() {
    const k = idleStateKind();
    if (k === 'canceling') return '正在停止生成库地图，稍候可重新更新。';
    if (k === 'running') return '正在生成库地图，完成后可点左侧节点查看。进度见上方状态栏。';
    if (k === 'empty') return '全貌已整理，但库里暂时没有可显示的文稿。';
    if (k === 'canceled') return '库地图生成已取消，点上方「更新全貌」可继续。';
    if (k === 'unbuilt') return '还没生成全貌目录，点上方「更新全貌」开始。';
    return '左侧选一个主题或文稿查看页面。';
  }
  function findNode(id, nodes = tree?.flatNodes || []) { for (const n of nodes) { if (n.id === id) return n; const c = n.children && findNode(id, n.children); if (c) return c; } return null; }
  function parentsOf(id, nodes = tree?.flatNodes || [], trail = []) { for (const n of nodes) { if (n.id === id) return trail; const r = n.children && parentsOf(id, n.children, [...trail, n]); if (r) return r; } return null; }

  function listSizeNow() { const h = $('[data-pptg-list]').clientHeight; return Math.max(3, Math.floor((h || 560) / ITEM)); }
  async function loadPages() {
    if (!selected) { list = null; pagesReqSeq++; drawList(); return; }
    listSize = listSizeNow();
    const want = selected, mine = ++pagesReqSeq;
    const r = await call('ppt-map-pages', { node: selected, offset: listPage * listSize, limit: listSize, deckType: '' });
    if (want !== selected || mine !== pagesReqSeq) return;
    list = r;
    if (!list.items.some(p => p.id === pickedPage)) pickedPage = list.items[0]?.id || '';
    drawList();
  }
  function drawList() {
    const node = findNode(selected), head = $('[data-pptg-head]');
    const trail = (parentsOf(selected) || []).map(n => n.label);
    head.innerHTML = node ? `<div class="pptg-crumb">${trail.map(t => `<span>${esc(t)}</span>`).join('<i>›</i>')}${trail.length ? '<i>›</i>' : ''}<b title="${esc(node.label)}">${esc(node.label)}</b></div><small>${list ? `${list.total} 页` : ''}${node.kind === 'file' ? ' · 双击直接打开原稿' : ''}</small>` : `<div class="pptg-crumb"><b>库地图</b></div><small>${esc(idleHeadText())}</small>`;
    const items = list?.items || [];
    $('[data-pptg-list]').innerHTML = items.length ? items.map(p => `<button type="button" class="pptg-item${p.id === pickedPage ? ' on' : ''}" data-pptg="pick" data-id="${esc(p.id)}" title="${esc(p.name)} 第 ${p.page} 页">`
      + `<span class="pptg-no">P${p.page}</span><span class="pptg-thumb" data-pptg-thumb="${esc(p.id)}">${thumbHtml(p)}</span>`
      + `<span class="pptg-copy"><strong>${esc(p.title || '（无标题页）')}</strong><small>${node?.kind === 'file' ? esc(p.topicLabels.join('、') || '') : esc(p.name)}</small></span></button>`).join('')
      : `<p class="pptw-empty">${selected ? '这个主题下暂时没有页面。' : esc(idleListText())}</p>`;
    const pages = list ? Math.max(1, Math.ceil(list.total / listSize)) : 1;
    $('[data-pptg-pager]').innerHTML = list && list.total > listSize ? `<button type="button" class="pptw-btn ghost sm" data-pptg="prev"${listPage ? '' : ' disabled'} aria-label="上一页">‹ 上一页</button><span>${listPage + 1} / ${pages}</span><button type="button" class="pptw-btn ghost sm" data-pptg="next"${listPage < pages - 1 ? '' : ' disabled'} aria-label="下一页">下一页 ›</button>` : '';
    drawDetail();
  }
  function drawDetail() {
    const panel = $('[data-pptg-detail]'), p = pageOf(pickedPage);
    if (!p) { panel.innerHTML = '<p class="pptw-empty">选中一页，看大图并打开原稿；调整文稿归属可直接拖动左侧文稿到任意主题。</p>'; return; }
    const midBtns = [
      copyPage ? `<button type="button" class="pptw-btn sec" data-pptg="copy" data-id="${esc(p.id)}">复制到当前 PPT</button>` : '',
      onSendToMake ? `<button type="button" class="pptw-btn sec" data-pptg="to-make" data-id="${esc(p.id)}">以此页去做页</button>` : '',
    ].filter(Boolean);
    const extra = midBtns.length > 1 ? `<div class="pptw-row">${midBtns.join('')}</div>` : midBtns.join('');
    panel.innerHTML = `<div class="pptm-big pptg-big" data-pptg-thumb="${esc(p.id)}">${thumbHtml(p)}</div><div class="pptw-dt-body"><div class="pptw-tags"><span class="pptw-tag">第 ${esc(p.page)} 页</span>${p.topicLabels.map(t => `<span class="pptw-tag">${esc(t)}</span>`).join('')}</div><h2 title="${esc(p.name)}">${esc(p.name)}</h2></div><div class="pptw-detail-actions"><button type="button" class="pptw-btn pri" data-pptg="open" data-id="${esc(p.id)}">打开原页</button>${extra}<button type="button" class="pptw-btn ghost" data-pptg="folder" data-id="${esc(p.id)}">所在文件夹</button></div>`;
  }

  // 分类主题设置：支持内置预设预览 + 自定义主题（可增删主题与关键词，「无线通信」可一键填入作示例）
  function cloneTopics(list) {
    return (list || []).map(x => ({
      label: String(x?.label || '').trim(),
      keywords: Array.isArray(x?.keywords) ? x.keywords.join('，') : String(x?.keywords || ''),
    })).filter(x => x.label || x.keywords);
  }
  function syncCustomDraftFromDom() {
    if (!taxonomyDraft || taxonomyDraft.previewId !== 'custom') return;
    const rowsEl = [...root.querySelectorAll('[data-pptg-tx-row]')];
    if (!rowsEl.length) return;
    taxonomyDraft.customTopics = rowsEl.map(row => ({
      label: String(row.querySelector('[data-pptg-tx-label]')?.value || ''),
      keywords: String(row.querySelector('[data-pptg-tx-kw]')?.value || ''),
    }));
  }
  function drawPop() {
    const box = $('[data-pptg-pop]');
    box.hidden = !pop;
    if (!pop) { box.innerHTML = ''; return; }
    if (pop === 'tx-done') {
      box.innerHTML = `<div class="pptg-pop-card"><header><b>已保存主题分类设置</b><button type="button" class="pptk-x" data-pptg="pop-close" aria-label="关闭">×</button></header><p class="pptw-hint">要现在按新分类重新整理一遍吗？你手动改过名的主题、手动归类过的文件都会保留，不会被覆盖。<br>· <b>按新分类快速更新</b>：几秒按关键词重算全库，仅未归类文稿交 AI；<br>· <b>全部交 AI 按新主题重判</b>：把所有未手动锁定的文稿交 AI 按新主题重新识别（适合新增了含缩写或别名未填全的分类）。</p><div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-pptg="tx-rebuild">按新分类快速更新</button><button type="button" class="pptw-btn sec" data-pptg="tx-rebuild-ai">全部交 AI 按新主题重判</button><button type="button" class="pptw-btn ghost" data-pptg="pop-close">稍后再说</button></div></div>`;
      return;
    }
    const presets = taxonomy?.presets || [];
    const curId = taxonomy?.presetId || '';
    const viewId = taxonomyDraft?.previewId || curId || presets[0]?.id || 'custom';
    const isCustom = viewId === 'custom';
    const active = presets.find(ps => ps.id === viewId) || presets[0];
    const presetCards = [
      ...presets.map(ps => `<button type="button" class="pptg-preset${ps.id === viewId ? ' on' : ''}" data-pptg="tx-preview" data-id="${esc(ps.id)}" aria-pressed="${ps.id === viewId}"><b>${esc(ps.name)}${ps.id === curId ? ' <em>当前</em>' : ''}</b><span>${esc(ps.desc)}</span></button>`),
      `<button type="button" class="pptg-preset${isCustom ? ' on' : ''}" data-pptg="tx-preview" data-id="custom" aria-pressed="${isCustom}"><b>自定义主题${curId === 'custom' ? ' <em>当前</em>' : ''}</b><span>按你的业务自由增删主题与关键词，规则与 AI 分类都会生效</span></button>`,
    ].join('');

    let detailHtml = '';
    let footerHtml = '';
    if (isCustom) {
      const list = taxonomyDraft?.customTopics?.length ? taxonomyDraft.customTopics : cloneTopics(taxonomy?.taxonomy?.topics);
      if (taxonomyDraft && !taxonomyDraft.customTopics?.length) taxonomyDraft.customTopics = list.length ? list : [{ label: '', keywords: '' }];
      const editRows = (taxonomyDraft?.customTopics || list).map((row, idx) => `<div class="pptg-tx-row" data-pptg-tx-row="${idx}"><input type="text" class="pptg-lbl-in pptg-tx-label" data-pptg-tx-label value="${esc(row.label)}" maxlength="30" placeholder="主题名，如：架构演进"><input type="text" class="pptg-lbl-in pptg-tx-kw" data-pptg-tx-kw value="${esc(row.keywords)}" maxlength="240" placeholder="关键词（逗号分隔，可留空让 AI 结合主题名判断）"><button type="button" class="pptk-x" data-pptg="tx-row-del" data-i="${idx}" title="删除这条主题" aria-label="删除这条主题">×</button></div>`).join('');
      const sampleBtns = presets.map(ps => `<button type="button" class="pptw-btn ghost sm" data-pptg="tx-seed" data-id="${esc(ps.id)}">填入「${esc(ps.name.replace(/（经典）/, ''))}」示例</button>`).join('');
      detailHtml = `<div class="pptg-tx-preview-box pptg-tx-editor">
        <div class="pptg-tx-ed-top"><span>自定义主题列表（${(taxonomyDraft?.customTopics || list).length} 个）</span><div class="pptg-tx-samples">${sampleBtns}</div></div>
        <div class="pptg-tx-rows">${editRows}</div>
        <div class="pptg-tx-ed-add"><button type="button" class="pptw-btn sec sm" data-pptg="tx-row-add">+ 添加主题</button><small>关键词用逗号分隔，规则会优先按关键词秒归类，未命中的交由 AI 结合主题名补判。</small></div>
      </div>`;
      footerHtml = `<button type="button" class="pptw-btn pri" data-pptg="tx-save-custom">保存自定义主题并应用</button><button type="button" class="pptw-btn sec" data-pptg="pop-close">关闭</button>`;
    } else {
      const topics = (active?.topics || taxonomy?.taxonomy?.topics || []).map(x => x.label).filter(Boolean);
      const isCurrent = active && active.id === curId;
      detailHtml = `<div class="pptg-tx-preview-box">
        <div class="pptg-tx-pv-sec"><span>包含主题（${topics.length} 个）</span><div class="pptg-pv-tags">${topics.map(t => `<span class="pptw-tag">${esc(t)}</span>`).join('') || '<small>无</small>'}</div></div>
      </div>`;
      footerHtml = `<button type="button" class="pptw-btn pri" data-pptg="tx-apply" data-id="${esc(active?.id || '')}"${isCurrent ? ' disabled' : ''}>${isCurrent ? '当前已在用这套预设' : `应用「${esc(active?.name || '')}」`}</button><button type="button" class="pptw-btn sec" data-pptg="tx-customize" data-id="${esc(active?.id || '')}">基于此预设自定义编辑</button><button type="button" class="pptw-btn ghost" data-pptg="pop-close">关闭</button>`;
    }

    box.innerHTML = `<div class="pptg-pop-card pptg-tx-preview"><header><b>分类主题设置</b><button type="button" class="pptk-x" data-pptg="pop-close" aria-label="关闭">×</button></header>
      <p class="pptw-hint">可选内置预设，也可以切到「自定义主题」自由增删主题和关键词；你手动改过名的主题、手动归类过的文件都会保留。</p>
      <div class="pptg-tx-presets">${presetCards}</div>
      ${detailHtml}
      <div class="pptw-guide-actions">${footerHtml}</div></div>`;
  }
  async function loadTaxonomy() {
    const r = await soft('ppt-map-taxonomy-get', undefined, 'taxonomy');
    if (r) taxonomy = r;
    return r;
  }

  async function loadState() {
    state = await call('ppt-map-state');
    if (state?.needsIndex && doctor === null) { try { doctor = (await call('ppt-status'))?.ppt?.state || ''; } catch { doctor = ''; } }
    drawStatus(); drawGuide(); return state;
  }
  async function loadTree() {
    const raw = await call('ppt-map-tree', { group: 'topic' });
    tree = { ...raw, flatNodes: flattenTopicTree(raw.nodes || []) };
    if (!selected || !findNode(selected)) {
      const first = tree.flatNodes[0];
      selected = first?.id || ''; if (first) expanded.add(first.id); listPage = 0;
    }
    drawTree(); await loadPages();
  }
  function schedule() {
    clearTimeout(pollTimer);
    if (!shown) return;
    const busy = ['running', 'canceling'].includes(state?.job?.state) || state?.index?.indexing;
    pollTimer = setTimeout(() => void tick(), busy ? 1000 : 15000);
  }
  let lastSeen = '';
  async function tick() {
    try {
      const s = await loadState();
      if (!s.needsIndex && ((!s.built && s.job.state === 'idle') || s.resume) && !autoStarted) { autoStarted = true; notice(''); await call('ppt-map-start', { mode: 'deck' }); await loadState(); }
      const seen = `${s.files}|${s.pages}|${s.updatedAt}|${s.job.state}|${s.job.unclassifiedDone || 0}`;
      if (seen !== lastSeen && !renaming && !s.needsIndex) { lastSeen = seen; await loadTree(); }
    } catch (error) { notice(error.message); }
    schedule();
  }

  let filterTimer = null;
  $('[data-pptg-query]').addEventListener('input', e => { clearTimeout(filterTimer); filterTimer = setTimeout(() => { query = e.target.value.trim(); treePage = 0; drawTree(); }, 120); });
  async function move(file, patch) {
    await call('ppt-map-move', { path: file, ...patch });
    await loadTree();
    const nodeId = 'f:' + file; selected = nodeId; for (const p of parentsOf(nodeId) || []) { expanded.add(p.id); collapsed.delete(p.id); }
    treePage = treePageForNode(nodeId); drawTree(); await loadPages();
    notice('已调整这份文稿的主题归属。');
  }
  root.addEventListener('click', e => {
    if (pop && e.target === $('[data-pptg-pop]')) { pop = ''; drawPop(); return; }
    const b = e.target.closest('[data-pptg]'); if (!b || b.disabled) return;
    e.preventDefault();
    void act(b.dataset.pptg, b, e).catch(err => notice(err.message));
  });
  root.addEventListener('dblclick', e => { const b = e.target.closest('[data-pptg="pick"]'); if (b) void act('open', b).catch(err => notice(err.message)); });
  root.addEventListener('keydown', e => {
    const input = e.target.closest('[data-pptg-rename]');
    if (input) { if (e.key === 'Enter') { e.preventDefault(); void saveRename(input).catch(err => notice(err.message)); } else if (e.key === 'Escape') { e.preventDefault(); renaming = ''; drawTree(); } }
  });
  root.addEventListener('focusout', e => { const input = e.target.closest?.('[data-pptg-rename]'); if (input && renaming) void saveRename(input).catch(err => notice(err.message)); });
  async function saveRename(input) {
    if (!renaming) return;
    renaming = '';
    const to = input.value.trim(), old = input.defaultValue;
    if (to === old) { drawTree(); return; }
    try { await call('ppt-map-rename', { dim: input.dataset.dim, key: input.dataset.key, to }); notice(to ? `已把主题名称改为「${to}」。` : '已恢复默认名称。'); }
    finally { await loadTree(); }
  }
  async function act(name, b, e) {
    if (name === 'toggle') {
      e?.stopPropagation();
      const id = b.dataset.id;
      const wasOpen = openMap.get(id);
      if (wasOpen) { collapsed.add(id); expanded.delete(id); treePage = treePageForNode(id); }
      else { collapsed.delete(id); expanded.add(id); }
      drawTree();
      return;
    }
    if (name === 'node') {
      if (e?.target.closest('[data-pptg="toggle"]')) return act('toggle', e.target.closest('[data-pptg="toggle"]'), e);
      selected = b.dataset.id; listPage = 0; pickedPage = '';
      if (findNode(selected)?.children?.length) { expanded.add(selected); collapsed.delete(selected); }
      if (b.classList.contains('pptg-ov-pill')) treePage = treePageForNode(selected);
      drawTree(); return loadPages();
    }
    if (name === 'rename') { e?.stopPropagation(); renaming = b.dataset.id; drawTree(); return; }
    if (name === 'pick') { pickedPage = b.dataset.id; for (const el of root.querySelectorAll('.pptg-item')) el.classList.toggle('on', el.dataset.id === pickedPage); drawDetail(); return; }
    if (name === 'prev' || name === 'next') { listPage += name === 'next' ? 1 : -1; return loadPages(); }
    if (name === 'tree-prev' || name === 'tree-next') { treePage += name === 'tree-next' ? 1 : -1; drawTree(); return; }
    if (name === 'update') { await call('ppt-map-start', { mode: 'deck' }); await loadState(); notice('已开始快速整理全貌：规则几秒出全库，仅对未归类文稿用 AI 补判。'); schedule(); return; }
    if (name === 'cancel') { await call('ppt-map-cancel'); await loadState(); schedule(); return; }
    if (name === 'build-index') {
      b.disabled = true;
      try {
        const st = await call('ppt-status');
        if (st.ppt?.roots?.length) await call('ppt-index'); else { const r = await call('ppt-pick-folders'); if (r.canceled) return; }
        autoStarted = false; notice(''); await loadState(); schedule();
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'open') {
      const id = b.dataset.id; b.disabled = true;
      try { const r = await openPage(id); notice(r?.pageFocused === false ? `已打开文件，请手动查看第 ${r.page} 页。` : `已打开到第 ${r?.page ?? ''} 页。`); }
      finally { b.disabled = false; }
      return;
    }
    if (name === 'folder') { await call('ppt-show-folder', { id: b.dataset.id }); return; }
    if (name === 'install-doctor') { if (!onInstallDoctor) { notice('请到页头「素材库设置」中一键安装 PPT Doctor。'); return; } b.disabled = true; try { await onInstallDoctor(); } finally { b.disabled = false; } return; }
    if (name === 'copy') {
      if (!copyPage) return;
      b.disabled = true;
      try { const r = await copyPage(b.dataset.id); notice(r?.ok === false ? r.error : `已复制到${r?.target ? `「${r.target}」第 ${r.page} 页` : '当前 PPT'}。`); }
      finally { b.disabled = false; }
      return;
    }
    if (name === 'to-make') {
      const page = pageOf(b.dataset.id); if (!page || !onSendToMake) return;
      b.disabled = true;
      try {
        let brief = String(page.text || page.snippet || page.textSnippet || '');
        if (!brief) { try { const d = await call('ppt-page-detail', { id: page.id }); if (d?.page?.text) brief = String(d.page.text); } catch { /* 忽略 */ } }
        onSendToMake({
          brief: (brief || page.title || '').slice(0, 1200),
          title: page.title || '',
          sourceLabel: `库地图：${page.name} 第 ${page.page} 页`,
          refId: page.id,
          thumbnail: page.thumbnail || '',
          previewChannel: 'ppt-map-preview',
          svg: previews.get(page.id)?.svg || '',
          scene: previews.get(page.id)?.scene || null,
        });
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'scope') {
      if (!onSearchInScope) return;
      onSearchInScope({ folder: String(b.dataset.path || '').replace(/[\\/][^\\/]+$/, ''), query: '' });
      return;
    }
    if (name === 'taxonomy') {
      b.disabled = true;
      try {
        const r = taxonomy || await loadTaxonomy();
        if (!r) { notice('当前版本不支持主题分类设置。'); return; }
        taxonomyDraft = {
          previewId: r.presetId || r.presets?.[0]?.id || 'custom',
          customTopics: cloneTopics(r.taxonomy?.topics),
        };
        pop = 'taxonomy'; drawPop();
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'pop-close') { pop = ''; drawPop(); return; }
    if (name === 'tx-preview') {
      syncCustomDraftFromDom();
      taxonomyDraft = { ...(taxonomyDraft || {}), previewId: b.dataset.id };
      drawPop(); return;
    }
    if (name === 'tx-customize' || name === 'tx-seed') {
      const ps = (taxonomy?.presets || []).find(x => x.id === b.dataset.id);
      const seeded = ps ? cloneTopics(ps.topics) : cloneTopics(taxonomy?.taxonomy?.topics);
      taxonomyDraft = { previewId: 'custom', customTopics: seeded.length ? seeded : [{ label: '', keywords: '' }] };
      drawPop(); return;
    }
    if (name === 'tx-row-add') {
      syncCustomDraftFromDom();
      taxonomyDraft = taxonomyDraft || { previewId: 'custom', customTopics: [] };
      taxonomyDraft.customTopics = [...(taxonomyDraft.customTopics || []), { label: '', keywords: '' }];
      drawPop();
      const inputs = root.querySelectorAll('[data-pptg-tx-label]');
      inputs[inputs.length - 1]?.focus();
      return;
    }
    if (name === 'tx-row-del') {
      syncCustomDraftFromDom();
      const idx = Number(b.dataset.i);
      if (taxonomyDraft?.customTopics && Number.isInteger(idx)) {
        taxonomyDraft.customTopics.splice(idx, 1);
        if (!taxonomyDraft.customTopics.length) taxonomyDraft.customTopics.push({ label: '', keywords: '' });
      }
      drawPop(); return;
    }
    if (name === 'tx-save-custom') {
      syncCustomDraftFromDom();
      const topics = (taxonomyDraft?.customTopics || [])
        .map(x => ({
          label: String(x.label || '').trim(),
          keywords: String(x.keywords || '').split(/[,，、;\n]+/).map(s => s.trim()).filter(Boolean),
        }))
        .filter(x => x.label);
      if (!topics.length) { notice('请至少填写 1 个主题名称。'); return; }
      b.disabled = true;
      try {
        const r = await soft('ppt-map-taxonomy-save', { presetId: 'custom', topics }, 'taxonomy');
        if (!r) return;
        taxonomy = { ...(taxonomy || {}), presetId: r.presetId, taxonomy: r.taxonomy };
        taxonomyDraft = { previewId: 'custom', customTopics: cloneTopics(r.taxonomy?.topics) };
        if (r.needsRebuild) pop = 'tx-done'; else { pop = ''; notice('已保存自定义主题分类。'); }
        drawPop();
        void loadState();
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'tx-apply') {
      b.disabled = true;
      try {
        const r = await soft('ppt-map-taxonomy-save', { presetId: b.dataset.id }, 'taxonomy');
        if (!r) return;
        taxonomy = { ...(taxonomy || {}), presetId: r.presetId, taxonomy: r.taxonomy };
        taxonomyDraft = { previewId: r.presetId, customTopics: cloneTopics(r.taxonomy?.topics) };
        if (r.needsRebuild) pop = 'tx-done'; else { pop = ''; notice('已切换主题分类预设。'); }
        drawPop();
        void loadState();
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'tx-rebuild') { pop = ''; drawPop(); await call('ppt-map-start', { mode: 'deck', restart: true }); await loadState(); notice('已开始按新分类快速整理全貌目录。'); schedule(); return; }
    if (name === 'tx-rebuild-ai') { pop = ''; drawPop(); await call('ppt-map-start', { mode: 'deck', restart: true, force: true, aiAll: true }); await loadState(); notice('已开始全库交 AI 按新主题重新分类（手动拖拽调整过的文稿会保留）。'); schedule(); return; }
  }
  root.addEventListener('dragstart', e => { const f = e.target.closest?.('[data-path]'); if (!f) return; e.dataTransfer.setData('text/x-ppt-map-file', f.dataset.path); e.dataTransfer.effectAllowed = 'move'; root.dataset.dragging = '1'; });
  root.addEventListener('dragend', () => { delete root.dataset.dragging; for (const el of root.querySelectorAll('.drop-over')) el.classList.remove('drop-over'); });
  root.addEventListener('dragover', e => { const t = e.target.closest?.('[data-drop]'); if (!t || !e.dataTransfer?.types?.includes('text/x-ppt-map-file')) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; for (const el of root.querySelectorAll('.drop-over')) if (el !== t) el.classList.remove('drop-over'); t.classList.add('drop-over'); });
  root.addEventListener('drop', e => {
    const t = e.target.closest?.('[data-drop]'), file = e.dataTransfer?.getData('text/x-ppt-map-file'); delete root.dataset.dragging;
    for (const el of root.querySelectorAll('.drop-over')) el.classList.remove('drop-over');
    if (!t || !file) return; e.preventDefault();
    void move(file, { topic: t.dataset.topic }).catch(err => notice(err.message));
  });
  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (!shown) return; drawTree(); if (listSizeNow() !== listSize) { listPage = 0; void loadPages().catch(() => {}); } }, 120); };
  return {
    async show() {
      shown = true; window.addEventListener('resize', onResize);
      if (has.taxonomy && !taxonomy) void loadTaxonomy().catch(() => {});
      void tick();
    },
    hide() { shown = false; clearTimeout(pollTimer); clearTimeout(filterTimer); clearTimeout(resizeTimer); window.removeEventListener('resize', onResize); },
    onResize,
  };
}
module.exports = { createPptMap };
