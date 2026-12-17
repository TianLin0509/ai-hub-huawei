'use strict';
// PPT 页「素材」Tab（v3.0）：
// 1) 支持团队素材包与 PPT Doctor 素材库；
// 2) 核心突破：拖入或选择任意普通 .pptx，3 秒本地智能识别其中的组合图示、卡片、箭头与表格，
//    先预览勾选，一键加入素材库并可直接插入当前 PPT（原生可编辑形状）；
// 3) 透明 SVG 预览底色自动跟随 AI Hub 浅色/深色主题，无需手动切换。
function createPptMaterials({ root, ipcRenderer, notice, doctorState = () => '' }) {
  const { pathToFileURL } = require('node:url');
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fileUrl = file => { try { return file ? pathToFileURL(file).href : ''; } catch { return ''; } };
  let category = '', query = '', pageNo = 0, pageSize = 12, selectedId = '', data = null, loading = null, emptyTimer = null, shown = false, checked = false;
  const previews = new Map(), queue = [];
  let running = 0;
  let loadSeq = 0, pop = '', packs = null, warnHidden = false, importModal = null, renamingId = '', dragCat = '', confirmSourceIdx = -1;
  // 智能拆素材预览态：{ filePath, fileName, packName, totalPages, items, selected: Set, cat: '' }
  let scanState = null, scanning = false, importingExtracted = false, importingImages = false;
  const PREVIEW_MAX = 120;
  const has = { packs: true, scan: true, m2: true };
  const MISSING = /No handler registered/i;
  const soft = async (action, args, key) => {
    try { return await call(action, args); }
    catch (error) { if (MISSING.test(error.message)) { if (key) has[key] = false; return null; } throw error; }
  };
  const call = async (action, args) => {
    const r = await ipcRenderer.invoke('company-assistant:' + action, args);
    if (r?.ok === false) throw new Error(r.error || '这一步没有完成');
    return r;
  };

  root.innerHTML = `<nav class="pptm-cats" data-pptm-cats aria-label="素材分类"></nav>
    <div class="pptm-main"><div class="pptm-bar"><div class="pptw-bar pptm-search"><svg class="pptw-bar-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg><label class="pptw-sr" for="company-ppt-material-query">按名称筛选素材</label><input id="company-ppt-material-query" data-pptm-query autocomplete="off" placeholder="筛选素材名称"></div><span class="pptm-count" data-pptm-count></span><button type="button" class="pptw-btn sec sm" data-pptm="import-menu" title="支持拆任意 PPT 图形、导入本机图片，也可以批量导入整个文件夹">导入素材…</button><button type="button" class="pptw-btn ghost sm" data-pptm="team-pack" data-pptm-team hidden></button><button type="button" class="pptw-btn ghost sm" data-pptm="packs" title="查看素材来源，或移除已导入素材包">管理来源</button><button type="button" class="pptw-btn ghost sm" data-pptm="refresh">刷新</button></div>
    <div class="pptm-src-row pptm-team-src" data-dl-source="ppt-materials" data-pptm-team-src hidden></div>
    <p class="pptm-alert" data-pptm-alert role="status" hidden></p>
    <div class="pptm-dlp" data-pptm-dlp></div>
    <div class="pptm-grid" data-pptm-grid></div><div class="pptm-pager" data-pptm-pager></div></div>
    <aside class="pptm-detail" data-pptm-detail aria-label="选中素材"></aside>
    <div class="pptm-pop" data-pptm-pop hidden></div>`;
  const $ = sel => root.querySelector(sel);

  let dlpTimer = null;
  const unsubscribe = require('./download-progress-view').subscribe('ppt-materials', state => {
    const host = $('[data-pptm-dlp]'); if (!host) return;
    clearTimeout(dlpTimer);
    host.innerHTML = state.phase === 'error' ? '' : require('./download-progress-view').html(state, { title: '下载团队素材包' });
    if (state.phase === 'done') dlpTimer = setTimeout(() => { host.innerHTML = ''; }, 30000);
  }, ipcRenderer);

  // ---- 团队素材库·第二期（12-13，可选）：「素材来源管理」里的一行，一键下载（进度、已用秒数、取消；失败变重试；装好自动刷新列表）。
  // 状态：m2Active = 本页发起的安装（含装好后刷新列表）还没结束；m2Cancelling = 点了取消、等主进程落终态。
  // 别处发起或页面重开时主进程仍在装（status.busy），就接管它的进度，收到终态再刷新。
  const dlp = require('./download-progress-view');
  let m2 = null, m2dl = null, m2Started = 0, m2Ticker = null, m2Active = false, m2Cancelling = false;
  const m2End = phase => ['error', 'done', 'cancelled'].includes(phase);
  const m2Busy = () => m2Active || Boolean(m2dl && !m2End(m2dl.phase));
  const m2Paint = () => { const el = root.querySelector('[data-pptm-m2]'); if (el) el.outerHTML = m2Row(); };
  function m2Tick() {
    const need = shown && m2Busy() && pop === 'packs';
    if (need && !m2Ticker) m2Ticker = setInterval(() => { m2Paint(); m2Tick(); }, 1000);
    if (!need && m2Ticker) { clearInterval(m2Ticker); m2Ticker = null; }
  }
  // 接管来的下载落了终态：装好就刷新状态和列表，失败给原因加重试。
  async function m2FinishAdopted(p) {
    m2Cancelling = false;
    if (p.phase === 'error') m2dl = { phase: 'error', error: p.error || p.message || '原因不明' };
    else if (p.phase === 'cancelled') m2dl = null;
    else {
      // 刷新期间保持「已装好，正在刷新素材列表…」，不让走秒重画闪回「未下载」。
      m2Active = true;
      try {
        await m2Refresh();
        category = ''; pageNo = 0; previews.clear();
        await load({ force: true }).catch(() => {});
      } finally { m2dl = null; m2Active = false; }
      if (pop === 'packs') { packs = (await soft('ppt-material-packs', undefined, 'packs')) || packs; drawPop(); }
    }
    m2Tick(); m2Paint();
  }
  const unsubscribeM2 = dlp.subscribe('ppt-materials2', p => {
    if (!m2Busy()) return;
    m2dl = { ...m2dl, ...p };
    if (m2End(p.phase) && !m2Active) { void m2FinishAdopted(p); return; }
    m2Paint();
  }, ipcRenderer);
  async function m2Refresh() {
    try { m2 = await soft('ppt-materials2-status', undefined, 'm2'); } catch { m2 = m2 || null; }
    if (m2?.busy && !m2Busy() && m2.progress && !m2End(m2.progress.phase)) { m2dl = { ...m2.progress }; m2Started = Date.now(); }
    return m2;
  }
  function m2Row() {
    if (!has.m2 && !m2) return '';
    const name = '<b>团队素材库·第二期（可选）</b>';
    const size = `约 ${Math.max(1, Number(m2?.sizeMb) || 1)} MB`;
    if (m2Busy()) {
      const done = m2dl?.phase === 'done';
      const btn = done ? '' : m2Cancelling ? '<button type="button" class="pptw-btn ghost sm" data-pptm="m2-cancel" disabled>正在取消…</button>' : '<button type="button" class="pptw-btn ghost sm" data-pptm="m2-cancel">取消</button>';
      const state = { ...(m2dl || { phase: 'connecting' }), startedAt: m2Started };
      state.message = done ? '已装好，正在刷新素材列表…' : state.phase === 'downloading' ? '' : state.message;
      return `<div class="pptm-pk-base-row pptm-m2" data-pptm-m2="running">${name}${btn}<div class="pptm-m2-dl">${dlp.html(state, { title: '下载第二期素材库' })}</div></div>`;
    }
    if (m2dl?.phase === 'error') {
      return `<div class="pptm-pk-base-row pptm-m2" data-pptm-m2="error">${name}<span class="pptm-m2-err">没下成：${esc(m2dl.error || m2dl.message || '原因不明')}</span><button type="button" class="pptw-btn pri sm" data-pptm="m2-install">重试</button></div>`;
    }
    const got = m2?.installed;
    if (got) {
      const fix = m2.note ? `<button type="button" class="pptw-btn ghost sm" data-pptm="m2-install" title="${esc(m2.note)}">${m2.broken ? '重新下载' : '更新'}</button>` : '';
      return `<div class="pptm-pk-base-row pptm-m2" data-pptm-m2="installed">${name}<span>${got.version ? `已装 v${esc(got.version)} · ${Number(got.count) || 0} 条` : esc(m2.note || '安装记录损坏')}</span>${fix}</div>`;
    }
    return `<div class="pptm-pk-base-row pptm-m2" data-pptm-m2="idle">${name}<span title="只从公司内源下载，下载后逐个文件校验；装好后和基础素材包并列，按综合分排在前面">未下载${m2?.count ? ` · ${Number(m2.count)} 条精选` : ''}</span><button type="button" class="pptw-btn pri sm" data-pptm="m2-install">一键下载第二期（${size}）</button></div>`;
  }
  async function m2Install() {
    if (m2Busy()) return;
    m2Active = true; m2Cancelling = false;
    m2dl = { phase: 'connecting', message: '正在读取第二期素材清单…' }; m2Started = Date.now(); m2Paint(); m2Tick();
    try {
      const r = await call('ppt-materials2-install');
      // 装好后先保持「正在刷新素材列表…」，状态和列表都刷新完再收起，不闪回「未下载」。
      m2dl = { ...m2dl, phase: 'done' }; m2Paint();
      await m2Refresh();
      category = ''; pageNo = 0; previews.clear();
      await load({ force: true });
      m2dl = null; m2Active = false;
      if (pop === 'packs') { packs = (await soft('ppt-material-packs', undefined, 'packs')) || packs; drawPop(); }
      notice(`第二期素材库 v${r.version} 已就绪，共 ${r.count} 条，已并入素材列表（按综合分排在前面）。`);
    } catch (error) {
      const why = String(error.message || '').replace(/^Error:\s*/, '');
      if (/已取消/.test(why)) { m2dl = null; notice('已取消下载第二期素材库。'); }
      else if (m2?.installed?.version) { m2dl = null; notice(`第二期素材库没更新成：${why}。已装的照常可用，可稍后再试。`); }
      else m2dl = { phase: 'error', error: why };
    } finally {
      m2Active = false; m2Cancelling = false;
      m2Tick(); m2Paint();
    }
  }

  function thumbHtml(item) {
    if (item.preview) return `<img src="${esc(fileUrl(item.preview))}" alt="" loading="lazy">`;
    const p = previews.get(item.id);
    if (p?.svg) return p.svg;
    if (p?.state === 'error') return '<span class="pptm-pv-err">画不出预览</span>';
    if (!p) { previews.set(item.id, { state: 'queued' }); queue.push(item.id); pump(); }
    return '<span class="pptw-pv-loading" aria-label="正在画预览"></span>';
  }
  function pump() {
    while (running < 3 && queue.length) {
      const id = queue.shift(); running++;
      Promise.resolve().then(() => ipcRenderer.invoke('company-assistant:ppt-material-preview', { id })).then(r => {
        previews.set(id, r?.ok && r.scene ? { state: 'ok', svg: require('./ppt-slide-svg').sceneSvg(r.scene, { fit: true, transparent: true, title: '素材预览' }) } : { state: 'error' });
        while (previews.size > PREVIEW_MAX) previews.delete(previews.keys().next().value);
      }).catch(() => previews.set(id, { state: 'error' })).finally(() => {
        running--;
        for (const el of root.querySelectorAll('[data-pptm-thumb]')) if (el.dataset.pptmThumb === id) { const it = itemOf(id); if (it) el.innerHTML = thumbHtml(it); }
        pump();
      });
    }
  }
  const itemOf = id => data?.items.find(i => i.id === id);

  function measure() {
    const grid = $('[data-pptm-grid]');
    const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(grid) : null;
    const padX = (parseFloat(cs?.paddingLeft) || 0) + (parseFloat(cs?.paddingRight) || 0);
    const padY = (parseFloat(cs?.paddingTop) || 0) + (parseFloat(cs?.paddingBottom) || 0);
    const w = Math.max(0, grid.clientWidth - padX), h = Math.max(0, grid.clientHeight - padY);
    if (!w || !h) return pageSize;
    const cols = Math.max(1, Math.floor((w + 12) / (168 + 12))), rows = Math.max(1, Math.floor((h + 12) / (128 + 12)));
    return cols * rows;
  }
  function drawCats() {
    const cats = data?.categories || [], total = data?.library?.total || 0, favCount = Number(data?.favoriteCount) || 0;
    if (!cats.length && !total) { $('[data-pptm-cats]').innerHTML = ''; return; }
    const favRow = `<button type="button" class="pptm-cat pptm-cat-fav${category === '__favorites__' ? ' on' : ''}" data-pptm="cat" data-cat="__favorites__" aria-pressed="${category === '__favorites__'}"><span class="pptm-cat-lead is-star" aria-hidden="true">★</span><span class="pptm-cat-label">已收藏</span><i>${favCount}</i></button>`;
    $('[data-pptm-cats]').innerHTML = `<b class="pptm-cats-title">分类<small class="pptm-cats-tip" title="按住分类项上下拖动即可调整显示顺序">可拖动排序</small></b>`
      + `<button type="button" class="pptm-cat${category === '' ? ' on' : ''}" data-pptm="cat" data-cat="" aria-pressed="${category === ''}">`
      + `<span class="pptm-cat-lead" aria-hidden="true"></span><span class="pptm-cat-label">全部</span><i>${total}</i></button>`
      + favRow
      + cats.map(c => `<button type="button" class="pptm-cat pptm-cat-drag${c.name === category ? ' on' : ''}" draggable="true" data-pptm="cat" data-cat="${esc(c.name)}" aria-pressed="${c.name === category}" title="点击筛选；按住上下拖动可排序"><span class="pptm-cat-grip" aria-hidden="true">⋮⋮</span><span class="pptm-cat-label">${esc(c.name)}</span><i>${c.count}</i></button>`).join('');
  }
  function emptyHtml() {
    const lib = data?.library || {}, state = doctorState();
    const errors = (lib.errors || []).length ? `<p class="pptm-err">${esc(lib.errors.join('；'))}</p>` : '';
    if (category === '__favorites__' && !query) return '<p class="pptw-empty">还没有收藏的素材。点素材卡片右上角的 ☆ 即可收藏置顶，方便反复取用。</p>';
    if (query || category) return `<p class="pptw-empty">没有符合条件的素材，换个词或点「全部」。</p>`;
    const doctorBtn = ['missing', 'upgrade'].includes(state) ? '' : '<button type="button" class="pptw-btn ghost" data-pptm="open-doctor">在 PPT Doctor 里管理</button>';
    return `<div class="pptm-guide"><span class="pptw-guide-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="8" height="7" rx="1.5"/><rect x="13" y="4" width="8" height="7" rx="3.5"/><path d="M3 15h8l-2 5H5z"/><path d="M13 14h8v6h-8z"/></svg></span><div class="pptw-guide-copy"><strong>把常用 PPT 图形与本机图片收进个人素材库</strong><p>支持从任意 .pptx 拆图形、直接导入本机图片，或扫描整个文件夹批量入库；也可以下载官方基础素材包。</p>${errors}</div><div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-pptm="import-menu" title="支持拆任意 PPT 图形、导入本机图片，也可以批量导入整个文件夹">导入素材…</button><button type="button" class="pptw-btn ghost" data-pptm="team-pack">下载团队基础素材包</button>${doctorBtn}${has.m2 ? '<button type="button" class="pptw-btn ghost" data-pptm="packs" title="团队素材库·第二期（可选）在这里一键下载">管理来源</button>' : ''}</div>${require('./download-source-view').slotHtml('ppt-materials', 'div')}</div>`;
  }
  function drawAlert() {
    const el = root.querySelector('[data-pptm-alert]'), errors = (data?.library?.errors || []).filter(Boolean);
    const show = errors.length && !warnHidden && (data?.library?.total || 0) > 0;
    el.hidden = !show;
    el.innerHTML = show ? `<span title="${esc(errors.join('；'))}">有 ${errors.length} 个素材来源读不出来：${esc(errors.join('；').slice(0, 160))}</span><button type="button" class="pptw-btn ghost sm" data-pptm="packs">管理来源</button><button type="button" class="pptm-x" data-pptm="alert-close" aria-label="关闭提示">×</button>` : '';
  }

  function drawPop() {
    const box = root.querySelector('[data-pptm-pop]');
    box.hidden = !pop;
    if (!pop) { box.innerHTML = ''; return; }
    if (pop === 'import-hub') {
      box.innerHTML = `<div class="pptm-pop-card pptm-import-modal" role="dialog" aria-modal="true" aria-label="导入素材">
        <header><b>导入素材</b><button type="button" class="pptm-x" data-pptm="pop-close" aria-label="关闭">×</button></header>
        <p class="pptw-hint">也可以直接把 .pptx 或图片文件拖进素材页面。</p>
        <div class="pptm-imp-grid">
          <button type="button" class="pptm-imp-opt" data-pptm="scan-pptx"><b>从任意 PPT 拆图形</b><span>选一份 .pptx，自动识别组合图示、卡片、箭头与表格，勾选后入库</span></button>
          <button type="button" class="pptm-imp-opt" data-pptm="import-images"><b>导入本机图片</b><span>选择单张或多张 PNG / JPG / WebP 等图片直接加入素材库</span></button>
          <button type="button" class="pptm-imp-opt" data-pptm="scan-folder"><b>批量导入文件夹</b><span>一次扫描整个文件夹里的图片与 PPT 图形，预览勾选入库</span></button>
        </div>
        <div class="pptw-guide-actions"><button type="button" class="pptw-btn sec sm" data-pptm="pop-close">取消</button></div>
      </div>`;
      return;
    }
    if (pop === 'scan' && scanState) {
      const s = scanState;
      const isFolder = s.mode === 'folder';
      const svgMod = require('./ppt-slide-svg');
      const cats = [...new Set(s.items.map(it => it.category))];
      const visible = s.cat ? s.items.filter(it => it.category === s.cat) : s.items;
      const selCount = s.selected.size;
      const dupCount = s.items.filter(it => it.alreadyImported).length;
      const cardsHtml = visible.length
        ? visible.map(it => {
          const on = s.selected.has(it.id);
          const dup = Boolean(it.alreadyImported);
          const thumbInner = it.kind === 'image' && it.previewPath
            ? `<img src="${esc(fileUrl(it.previewPath))}" alt="" loading="lazy">`
            : (it._svg || (it._svg = svgMod.sceneSvg(it.scene, { fit: true, transparent: true, title: it.name })));
          const sub = it.kind === 'image'
            ? `本机图片 · ${it.w}×${it.h}`
            : (isFolder && it.sourceName ? `${it.sourceName} · P${it.page}` : `P${it.page} · ${it.category}`);
          return `<button type="button" class="pptm-scan-card${on ? ' on' : ''}${dup ? ' is-dup' : ''}" data-pptm="scan-toggle" data-id="${esc(it.id)}" aria-pressed="${on}"${dup ? ' title="素材库中已有相同内容，导入时会自动跳过"' : ''}>
            <span class="pptm-scan-chk" aria-hidden="true">${on ? '✓' : ''}</span>
            ${dup ? '<span class="pptm-scan-dup">已在库中</span>' : ''}
            <span class="pptm-thumb">${thumbInner}</span>
            <span class="pptm-scan-meta"><b title="${esc(it.name)}">${esc(it.name)}</b><small title="${esc(sub)}">${esc(sub)}</small></span>
          </button>`;
        }).join('')
        : '<p class="pptw-empty">这个分类下没有可提取的素材。</p>';
      const modalTitle = isFolder
        ? `从文件夹「${esc(s.dirName)}」扫描到 ${s.items.length} 个素材`
        : `从「${esc(s.fileName)}」智能识别到 ${s.items.length} 个图形`;
      const dupTip = dupCount ? ` 其中 ${dupCount} 个已在素材库中，已自动取消勾选避免重复。` : '';
      const modalHint = (isFolder
        ? `已扫描 ${s.scannedImages || 0} 张本机图片、${s.scannedPptx || 0} 份 PPT（自动过滤纯文本框与底图）。勾选想复用的素材，入库后即可一键插入当前 PPT。`
        : `已扫描 ${s.scannedPages}/${s.totalPages} 页，自动过滤了纯文字框和背景底图。勾选你想复用的图形，入库后即可一键插入任意 PPT。`) + dupTip;
      box.innerHTML = `<div class="pptm-pop-card pptm-scan-modal" role="dialog" aria-modal="true" aria-label="批量识别与导入素材">
        <header><b>${modalTitle}</b><button type="button" class="pptm-x" data-pptm="pop-close" aria-label="关闭">×</button></header>
        <p class="pptw-hint">${modalHint}</p>
        <div class="pptm-scan-bar">
          <div class="pptm-scan-cats">${['', ...cats].map(c => `<button type="button" class="pptw-btn ${s.cat === c ? 'sec' : 'ghost'} sm" data-pptm="scan-cat" data-cat="${esc(c)}">${esc(c || `全部 (${s.items.length})`)}</button>`).join('')}</div>
          <div class="pptm-scan-sel"><button type="button" class="pptw-btn ghost sm" data-pptm="scan-all">全选当前</button><button type="button" class="pptw-btn ghost sm" data-pptm="scan-none">取消勾选</button></div>
        </div>
        <div class="pptm-scan-grid">${cardsHtml}</div>
        <div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-pptm="scan-import"${!selCount || importingExtracted ? ' disabled' : ''}>${importingExtracted ? '正在入库…' : `加入素材库（已选 ${selCount} 个）`}</button><button type="button" class="pptw-btn sec" data-pptm="pop-close">取消</button></div>
      </div>`;
      return;
    }
    if (pop === 'import-err' && importModal) {
      const fname = importModal.filePath ? String(importModal.filePath).split(/[\\/]/).pop() : '';
      const retryAction = importModal.retryAction || 'scan-pptx';
      const retryText = importModal.retryText || '换一份 PPT 试试…';
      box.innerHTML = `<div class="pptm-pop-card pptm-err-modal" role="alertdialog" aria-modal="true" aria-label="素材导入提示"><header><b>${esc(importModal.title || '没有识别到可复用图形')}</b><button type="button" class="pptm-x" data-pptm="pop-close" aria-label="关闭">×</button></header>
        <p class="pptm-modal-msg">${fname ? `「<b>${esc(fname)}</b>」` : ''}${esc(importModal.message || '未检测到可提取的矢量图形、组合图示或表格。')}</p>
        <div class="pptw-guide-actions"><button type="button" class="pptw-btn pri sm" data-pptm="pop-close">知道了</button><button type="button" class="pptw-btn sec sm" data-pptm="${esc(retryAction)}">${esc(retryText)}</button></div></div>`;
      return;
    }
    const team = packs?.teamPack || {}, doc = packs?.doctor || {}, builtin = packs?.builtinIcons || null, mine = packs?.sources || packs?.packs || [];
    const baseRow = (name, detail, extra = '') => `<div class="pptm-pk-base-row"><b>${name}</b><span>${detail}</span>${extra}</div>`;
    const formatDate = ts => {
      if (!ts) return '';
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} 导入`;
    };
    const mineRows = mine.length
      ? mine.map((k, idx) => {
        const displayName = k.displayName || k.name || String(k.path).split(/[\\/]/).pop();
        const dateTag = formatDate(k.importedAt);
        const dup = Number(k.duplicateCount) || 0;
        const cnt = Number(k.count) || 0;
        const tipPath = Array.isArray(k.paths) && k.paths.length > 1 ? k.paths.join('\n') : (k.path || displayName);
        let statusTxt;
        if (k.error) statusTxt = `读不出来：${k.error}`;
        else if (k.exists === false) statusTxt = '文件已不存在';
        else if (cnt === 0 && dup > 0) statusTxt = [dateTag, '均为重复素材，可清理'].filter(Boolean).join(' · ');
        else statusTxt = [dateTag, `${cnt} 个`].filter(Boolean).join(' · ');
        const isWarn = Boolean(k.error || k.exists === false);
        const isPureDup = !isWarn && cnt === 0 && dup > 0;
        const actionHtml = isPureDup
          ? `<button type="button" class="pptw-btn ghost sm" data-pptm="pk-del-go" data-idx="${idx}" title="清理这条冗余的重复来源记录，不会删除素材库里已有的素材">清理重复项</button>`
          : confirmSourceIdx === idx
            ? `<span class="pptm-pk-confirm"><small>移除这 ${cnt} 个素材？</small><button type="button" class="pptw-btn pri sm" data-pptm="pk-del-go" data-idx="${idx}">确认移除</button><button type="button" class="pptw-btn ghost sm" data-pptm="pk-del-cancel">取消</button></span>`
            : `<button type="button" class="pptw-btn ghost sm" data-pptm="pk-del-ask" data-idx="${idx}" title="从素材库移除该来源的全部素材">移除整组</button>`;
        return `<li class="pptm-pk-item${isWarn ? ' is-warn' : ''}${isPureDup ? ' is-dup-pack' : ''}"><span class="pptm-pk-name" title="${esc(tipPath)}">${esc(displayName)}</span><span class="pptm-pk-meta">${esc(statusTxt)}</span>${actionHtml}</li>`;
      }).join('')
      : '<li class="pptm-pk-empty">还没导入过个人素材；可点素材页顶部的「导入素材…」拆 PPT、导图片或批量导文件夹。</li>';
    box.innerHTML = `<div class="pptm-pop-card pptm-packs-modal" role="dialog" aria-modal="true" aria-label="素材来源管理"><header><b>素材来源管理</b><button type="button" class="pptm-x" data-pptm="pop-close" aria-label="关闭">×</button></header>
      <div class="pptm-pk-base">
        ${builtin?.count ? baseRow('内置现代图标（Lucide 开源）', `v${esc(builtin.version || '1.91.0')} · ${Number(builtin.count) || 0} 个 · 原生矢量`) : ''}
        ${baseRow('团队基础素材包', team.installed ? `v${esc(team.installed)} · ${Number(team.items) || 0} 个` : '未下载', team.installed ? '' : '<button type="button" class="pptw-btn pri sm" data-pptm="team-pack">一键下载</button>')}
        ${m2Row()}
        ${baseRow('PPT Doctor 素材库', doc.available ? `${Number(doc.count) || 0} 个` : '未检测到', !doc.available || ['missing', 'upgrade'].includes(doctorState()) ? '' : '<button type="button" class="pptw-btn ghost sm" data-pptm="open-doctor">在 PPT Doctor 里管理</button>')}
      </div>
      <div class="pptm-pk-head"><b>我导入的素材来源</b><span>${mine.length} 个</span></div>
      <ul class="pptm-pk-list">${mineRows}</ul>
      <div class="pptw-guide-actions"><span class="pptw-hint" style="margin:0">「移除整组」仅取消素材库引用，不会删除磁盘原文件。</span><button type="button" class="pptw-btn sec sm" data-pptm="pop-close">关闭</button></div></div>`;
  }
  function syncScanSelection() {
    if (pop !== 'scan' || !scanState) return;
    const box = root.querySelector('[data-pptm-pop]');
    for (const card of box.querySelectorAll('[data-pptm="scan-toggle"]')) {
      const on = scanState.selected.has(card.dataset.id);
      card.classList.toggle('on', on);
      card.setAttribute('aria-pressed', String(on));
      const chk = card.querySelector('.pptm-scan-chk');
      if (chk) chk.textContent = on ? '✓' : '';
    }
    const btn = box.querySelector('[data-pptm="scan-import"]');
    if (btn) {
      const selCount = scanState.selected.size;
      btn.disabled = !selCount || importingExtracted;
      btn.textContent = importingExtracted ? '正在入库…' : `加入素材库（已选 ${selCount} 个）`;
    }
  }

  function draw() {
    if (!data) return;
    drawCats(); drawAlert();
    if (pop !== 'scan') drawPop();
    const lib = data.library || {}, hasAny = lib.total > 0;
    // 内置图标不算用户素材：用户自己的素材还没有时照旧每 5 秒自动看一次 Doctor 首批导入
    const hasOwn = lib.total - (Number(lib.builtinIcons?.count) || 0) > 0;
    root.dataset.empty = hasAny ? '0' : '1';
    $('[data-pptm-count]').textContent = hasAny ? `${data.total} 个${category || query ? '符合' : ''}素材` : '';
    const team = lib.teamPack || {}, teamBtn = $('[data-pptm-team]');
    teamBtn.hidden = !hasAny || Boolean(team.installed && !team.update);
    teamBtn.textContent = team.update ? `更新团队素材包（v${team.latest}）` : '下载基础素材包';
    const teamSrc = $('[data-pptm-team-src]'); if (teamSrc) { teamSrc.hidden = teamBtn.hidden; if (!teamBtn.hidden) void require('./download-source-view').fill(teamSrc, { ipcRenderer }).then(() => { if (shown && data && measure() !== pageSize) draw(); }).catch(() => {}); }
    pageSize = measure();
    const pages = Math.max(1, Math.ceil(data.total / pageSize));
    pageNo = Math.min(pageNo, pages - 1);
    const items = data.items.slice(pageNo * pageSize, pageNo * pageSize + pageSize);
    $('[data-pptm-grid]').innerHTML = items.length ? items.map(it => `<div class="pptm-card${it.id === selectedId ? ' on' : ''}${it.favorite ? ' is-fav' : ''}" role="button" tabindex="0" data-pptm="pick" data-id="${esc(it.id)}" title="${esc(it.name)} · ${esc(it.category)}">${it.removable ? `<button type="button" class="pptm-del" data-pptm="del-item" data-id="${esc(it.id)}" aria-label="删除素材" title="从素材库删除这条导入的素材">×</button>` : ''}<button type="button" class="pptm-fav${it.favorite ? ' on' : ''}" data-pptm="fav" data-id="${esc(it.id)}" aria-label="${it.favorite ? '取消收藏' : '收藏置顶'}" title="${it.favorite ? '已收藏置顶（点击取消）' : '收藏并置顶'}">${it.favorite ? '★' : '☆'}</button><span class="pptm-thumb${it.mono ? ' is-mono-icon' : ''}" data-pptm-thumb="${esc(it.id)}">${thumbHtml(it)}</span><span class="pptm-name">${esc(it.name)}</span></div>`).join('') : emptyHtml();
    if (!items.length) void require('./download-source-view').fill($('[data-pptm-grid]'), { ipcRenderer });
    $('[data-pptm-pager]').innerHTML = data.total > pageSize ? `<button type="button" class="pptw-btn ghost sm" data-pptm="prev"${pageNo ? '' : ' disabled'} aria-label="上一页">‹ 上一页</button><span>${pageNo + 1} / ${pages}</span><button type="button" class="pptw-btn ghost sm" data-pptm="next"${pageNo < pages - 1 ? '' : ' disabled'} aria-label="下一页">下一页 ›</button>` : '';
    detail();
    clearTimeout(emptyTimer);
    // 弹窗开着或正在改名时不刷新（会关掉弹窗、冲掉输入），但定时继续，关掉后照样自动同步 Doctor 首批导入
    const tick = () => { if (!shown) return; if (pop || renamingId) { emptyTimer = setTimeout(tick, 5000); return; } void load({ force: true }); };
    if (!hasOwn && shown) emptyTimer = setTimeout(tick, 5000);
  }
  function detail() {
    const panel = $('[data-pptm-detail]'), it = itemOf(selectedId);
    if (!it) { renamingId = ''; panel.innerHTML = `<p class="pptw-empty">${data?.library?.total ? '选中一个素材，查看大图并插入到当前 PPT。' : '从你的任意 PPT 拆出图形，或下载基础素材包后即可预览和插入。'}</p>`; return; }
    if (renamingId && renamingId !== it.id) renamingId = '';
    const source = it.sourceLabel || (it.source === 'doctor' ? 'PPT Doctor 素材库' : '素材包 · ' + (String(it.pptx).split(/[\\/]/).pop()));
    const titleBlock = renamingId === it.id
      ? `<div class="pptm-rename-row"><input type="text" class="pptm-rename-in" data-pptm-rename-in value="${esc(it.name)}" maxlength="60" aria-label="修改素材名称"><div class="pptm-rename-acts"><button type="button" class="pptw-btn pri sm" data-pptm="rename-save" data-id="${esc(it.id)}">保存</button><button type="button" class="pptw-btn ghost sm" data-pptm="rename-cancel">取消</button></div></div>`
      : `<div class="pptm-title-row"><h2>${esc(it.name)}</h2><button type="button" class="pptw-btn ghost sm" data-pptm="rename-open" data-id="${esc(it.id)}" title="修改这条素材的显示名称">改名</button></div>`;
    const delBtn = it.removable ? `<button type="button" class="pptw-btn ghost pptm-detail-del" data-pptm="del-item" data-id="${esc(it.id)}">删除这条素材</button>` : '';
    panel.innerHTML = `<div class="pptm-big${it.mono ? ' is-mono-icon' : ''}" data-pptm-thumb="${esc(it.id)}">${thumbHtml(it)}</div><div class="pptw-dt-body"><div class="pptw-tags"><span class="pptw-tag">${esc(it.category)}</span><button type="button" class="pptw-btn ${it.favorite ? 'sec' : 'ghost'} sm pptm-detail-fav${it.favorite ? ' on' : ''}" data-pptm="fav" data-id="${esc(it.id)}">${it.favorite ? '★ 已收藏置顶' : '☆ 收藏置顶'}</button></div>${titleBlock}<dl><dt>来源</dt><dd title="${esc(it.pptx || source)}">${esc(source)}</dd></dl><p class="pptw-hint">插入会贴到 PowerPoint 当前打开文稿的当前页，保持原生可编辑形状；不会自动保存。</p></div><div class="pptw-detail-actions"><button type="button" class="pptw-btn pri" data-pptm="insert" data-id="${esc(it.id)}">插入到当前 PPT</button><button type="button" class="pptw-btn sec" data-pptm="copy" data-id="${esc(it.id)}">复制形状（Ctrl+V 粘贴）</button>${delBtn}</div>`;
    if (renamingId === it.id) {
      const inp = panel.querySelector('[data-pptm-rename-in]');
      if (inp) { inp.focus(); inp.select(); }
    }
  }
  async function load({ force = false } = {}) {
    const mine = ++loadSeq;
    const job = (async () => {
      const r = await call('ppt-materials', { query, category, limit: 2200, force });
      if (mine !== loadSeq) return;
      data = r;
      if (category && category !== '__favorites__' && !r.categories.some(c => c.name === category)) { category = ''; return load(); }
      if (!selectedId || !itemOf(selectedId)) selectedId = r.items[0]?.id || '';
      draw();
    })();
    loading = job;
    try { await job; } finally { if (loading === job) loading = null; }
  }
  let filterTimer = null;
  $('[data-pptm-query]').addEventListener('input', e => { clearTimeout(filterTimer); filterTimer = setTimeout(() => { query = e.target.value.trim(); pageNo = 0; void load().catch(err => notice(err.message)); }, 150); });
  root.addEventListener('click', e => {
    if (pop && e.target === $('[data-pptm-pop]')) { pop = ''; importModal = null; scanState = null; drawPop(); return; }
    const b = e.target.closest('[data-pptm]'); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    void act(b.dataset.pptm, b).catch(err => notice(err.message));
  });
  root.addEventListener('keydown', e => {
    if (e.target.matches?.('[data-pptm-rename-in]')) {
      if (e.key === 'Enter') {
        e.preventDefault();
        const saveBtn = root.querySelector('[data-pptm="rename-save"]');
        if (saveBtn) void act('rename-save', saveBtn).catch(err => notice(err.message));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        renamingId = '';
        detail();
      }
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.pptm-card[data-pptm="pick"]')) {
      e.preventDefault();
      void act('pick', e.target).catch(err => notice(err.message));
    }
  });

  // 左侧素材分类支持拖动排序并持久化
  const catsNav = $('[data-pptm-cats]');
  const clearCatDragClasses = () => {
    for (const el of catsNav.querySelectorAll('.pptm-cat-drag')) el.classList.remove('is-dragging', 'drag-before', 'drag-after');
  };
  catsNav.addEventListener('dragstart', e => {
    const btn = e.target.closest?.('.pptm-cat-drag');
    if (!btn) return;
    dragCat = btn.dataset.cat || '';
    if (!dragCat) return;
    btn.classList.add('is-dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-pptm-cat', dragCat); } catch { /* 忽略 */ }
  });
  catsNav.addEventListener('dragover', e => {
    if (!dragCat) return;
    const btn = e.target.closest?.('.pptm-cat-drag');
    if (!btn || btn.dataset.cat === dragCat) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = btn.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    for (const el of catsNav.querySelectorAll('.pptm-cat-drag')) if (el !== btn) el.classList.remove('drag-before', 'drag-after');
    btn.classList.toggle('drag-before', before);
    btn.classList.toggle('drag-after', !before);
  });
  catsNav.addEventListener('dragleave', e => {
    const btn = e.target.closest?.('.pptm-cat-drag');
    if (btn && !btn.contains(e.relatedTarget)) btn.classList.remove('drag-before', 'drag-after');
  });
  catsNav.addEventListener('drop', e => {
    if (!dragCat) return;
    const btn = e.target.closest?.('.pptm-cat-drag');
    const sourceCat = dragCat;
    dragCat = '';
    if (!btn || btn.dataset.cat === sourceCat || !Array.isArray(data?.categories)) { clearCatDragClasses(); return; }
    e.preventDefault();
    e.stopPropagation();
    const rect = btn.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    const targetCat = btn.dataset.cat;
    clearCatDragClasses();
    const names = data.categories.map(c => c.name).filter(n => n !== sourceCat);
    const idx = names.indexOf(targetCat);
    if (idx < 0) return;
    names.splice(before ? idx : idx + 1, 0, sourceCat);
    const byName = new Map(data.categories.map(c => [c.name, c]));
    data.categories = names.map(n => byName.get(n)).filter(Boolean);
    drawCats();
    void call('ppt-material-category-order', { order: names })
      .then(() => notice('分类顺序已保存。'))
      .catch(err => notice(err.message));
  });
  catsNav.addEventListener('dragend', () => { dragCat = ''; clearCatDragClasses(); });

  async function runScanPptx(filePath = '') {
    if (scanning) return;
    scanning = true;
    try {
      const r = await soft('ppt-material-scan-pptx', filePath ? { filePath } : {}, 'scan');
      if (!r) { notice('当前版本暂不支持从普通 PPT 智能拆素材。'); return; }
      if (r.canceled) return;
      if (!Array.isArray(r.items) || !r.items.length) {
        importModal = {
          title: '没有识别到可复用的图形素材',
          message: '里主要是纯文字或背景图，未发现独立的组合图示、卡片、箭头或表格。',
          filePath: r.filePath || filePath,
        };
        pop = 'import-err';
        drawPop();
        return;
      }
      scanState = {
        mode: 'pptx',
        filePath: r.filePath,
        fileName: r.fileName,
        packName: r.packName,
        totalPages: r.totalPages,
        scannedPages: r.scannedPages,
        items: r.items,
        selected: new Set(r.items.filter(it => !it.alreadyImported).slice(0, 24).map(it => it.id)),
        cat: '',
      };
      pop = 'scan';
      drawPop();
    } catch (error) {
      importModal = { title: '无法解析这份 PPT', message: error.message || '读取文件失败。', filePath };
      pop = 'import-err';
      drawPop();
    } finally {
      scanning = false;
    }
  }

  function formatImportNotice(r, noun = '素材') {
    const added = Number(r?.added) || 0;
    const skipped = Number(r?.skipped) || 0;
    if (added === 0 && skipped > 0) return `所选 ${skipped} 个${noun}均已在素材库中，未重复导入。`;
    if (added > 0 && skipped > 0) return `已入库 ${added} 个新${noun}，已自动跳过 ${skipped} 个重复${noun}。`;
    return `已入库 ${added} 个${noun}，可直接点击插入到当前 PPT。`;
  }

  async function runImportImages(files = []) {
    if (importingImages) return;
    importingImages = true;
    try {
      const r = await call('ppt-material-import-images', files.length ? { files } : {});
      if (r.canceled) return;
      if (Number(r.added) > 0) {
        category = ''; pageNo = 0; previews.clear();
        await load({ force: true });
      }
      notice(formatImportNotice(r, '图片素材'));
    } finally {
      importingImages = false;
    }
  }

  async function runScanFolder(dirPath = '') {
    if (scanning) return;
    scanning = true;
    try {
      const r = await call('ppt-material-scan-folder', dirPath ? { dirPath } : {});
      if (r.canceled) return;
      if (!Array.isArray(r.items) || !r.items.length) {
        importModal = {
          title: '文件夹里没有发现可导入的素材',
          message: `在「${r.dirName || dirPath}」中未扫描到图片（PNG/JPG/GIF/BMP/WebP）或含可复用图形的 .pptx 文件。`,
          filePath: '',
          retryAction: 'scan-folder',
          retryText: '换个文件夹试试…',
        };
        pop = 'import-err';
        drawPop();
        return;
      }
      scanState = {
        mode: 'folder',
        dirPath: r.dirPath,
        dirName: r.dirName,
        packName: r.packName,
        scannedImages: r.scannedImages,
        scannedPptx: r.scannedPptx,
        items: r.items,
        selected: new Set(r.items.filter(it => !it.alreadyImported).slice(0, 36).map(it => it.id)),
        cat: '',
      };
      pop = 'scan';
      drawPop();
    } catch (error) {
      importModal = { title: '无法扫描该文件夹', message: error.message || '读取文件夹失败。', filePath: '', retryAction: 'scan-folder', retryText: '换个文件夹试试…' };
      pop = 'import-err';
      drawPop();
    } finally {
      scanning = false;
    }
  }

  async function act(name, b) {
    if (name === 'alert-close') { warnHidden = true; drawAlert(); return; }
    if (name === 'pop-close') { pop = ''; importModal = null; scanState = null; confirmSourceIdx = -1; drawPop(); m2Tick(); return; }
    if (name === 'm2-install') return m2Install();
    if (name === 'm2-cancel') { if (m2Cancelling) return; m2Cancelling = true; m2Paint(); try { await call('ppt-materials2-cancel'); } catch { /* 下载已结束 */ } return; }
    if (name === 'import-menu') { pop = 'import-hub'; drawPop(); return; }
    if (name === 'scan-pptx') { if (pop === 'import-hub') { pop = ''; drawPop(); } return runScanPptx(''); }
    if (name === 'import-images') { if (pop === 'import-hub') { pop = ''; drawPop(); } return runImportImages([]); }
    if (name === 'scan-folder') { if (pop === 'import-hub') { pop = ''; drawPop(); } return runScanFolder(''); }
    if (name === 'scan-cat' && scanState) { scanState.cat = b.dataset.cat || ''; drawPop(); return; }
    if (name === 'scan-toggle' && scanState) {
      const id = b.dataset.id;
      if (scanState.selected.has(id)) scanState.selected.delete(id); else scanState.selected.add(id);
      syncScanSelection(); return;
    }
    if (name === 'scan-all' && scanState) {
      const vis = scanState.cat ? scanState.items.filter(it => it.category === scanState.cat) : scanState.items;
      for (const it of vis) if (!it.alreadyImported) scanState.selected.add(it.id);
      syncScanSelection(); return;
    }
    if (name === 'scan-none' && scanState) {
      const vis = scanState.cat ? scanState.items.filter(it => it.category === scanState.cat) : scanState.items;
      for (const it of vis) scanState.selected.delete(it.id);
      syncScanSelection(); return;
    }
    if (name === 'scan-import' && scanState) {
      if (importingExtracted || !scanState.selected.size) return;
      importingExtracted = true; syncScanSelection();
      try {
        let r;
        if (scanState.mode === 'folder') {
          const selections = scanState.items
            .filter(it => scanState.selected.has(it.id))
            .map(it => it.kind === 'image'
              ? { kind: 'image', filePath: it.filePath, name: it.name, category: it.category }
              : { kind: 'pptx', filePath: it.filePath, page: it.page, elementIndex: it.elementIndex, name: it.name, category: it.category });
          r = await call('ppt-material-import-folder', { dirPath: scanState.dirPath, selections, packName: scanState.packName });
        } else {
          const selections = scanState.items
            .filter(it => scanState.selected.has(it.id))
            .map(it => ({ page: it.page, elementIndex: it.elementIndex, name: it.name, category: it.category }));
          r = await call('ppt-material-import-extracted', { filePath: scanState.filePath, selections, packName: scanState.packName });
        }
        pop = ''; scanState = null; drawPop();
        if (Number(r.added) > 0) {
          category = ''; pageNo = 0; previews.clear();
          await load({ force: true });
        }
        notice(formatImportNotice(r, '素材'));
      } finally {
        importingExtracted = false;
        if (pop === 'scan') syncScanSelection();
      }
      return;
    }
    if (name === 'packs') {
      b.disabled = true;
      try {
        const r = await soft('ppt-material-packs', undefined, 'packs');
        if (!r) { notice('当前版本不支持素材来源管理。'); return; }
        await m2Refresh();
        packs = r; confirmSourceIdx = -1; pop = 'packs'; drawPop(); m2Tick();
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'pk-del-ask') {
      confirmSourceIdx = Number(b.dataset.idx);
      drawPop();
      return;
    }
    if (name === 'pk-del-cancel') {
      confirmSourceIdx = -1;
      drawPop();
      return;
    }
    if (name === 'pk-del-go' || name === 'pk-del') {
      b.disabled = true;
      try {
        const list = packs?.sources || packs?.packs || [];
        const entry = Number.isInteger(Number(b.dataset.idx)) ? list[Number(b.dataset.idx)] : null;
        const payload = entry?.paths?.length ? { files: entry.paths } : { file: entry?.path || b.dataset.file };
        const r = await soft('ppt-material-remove-pack', payload, 'packs');
        if (!r) { notice('当前版本不能移除素材包。'); return; }
        confirmSourceIdx = -1;
        packs = r.packs ? { ...packs, packs: r.packs, ...(r.sources ? { sources: r.sources } : {}) } : packs;
        previews.clear(); await load({ force: true });
        packs = (await soft('ppt-material-packs', undefined, 'packs')) || packs;
        drawPop();
        notice(entry && !entry.count && entry.duplicateCount ? '已清理冗余的重复来源记录。' : `已从素材库移除来源「${entry?.displayName || '该来源'}」（磁盘原文件未删除）。`);
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'fav') {
      b.disabled = true;
      try {
        const r = await call('ppt-material-favorite', { id: b.dataset.id });
        await load();
        notice(r.favorite ? '已收藏并置顶，排在列表最前面。' : '已取消收藏。');
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'del-item') {
      const id = b.dataset.id;
      const it = itemOf(id);
      const prevIdx = Array.isArray(data?.items) ? data.items.findIndex(x => x.id === id) : -1;
      b.disabled = true;
      try {
        await call('ppt-material-delete', { id });
        previews.delete(id);
        const wasSelected = selectedId === id;
        if (wasSelected) selectedId = '';
        if (renamingId === id) renamingId = '';
        await load({ force: true });
        if (wasSelected && prevIdx >= 0 && Array.isArray(data?.items) && data.items.length) {
          selectedId = data.items[Math.min(prevIdx, data.items.length - 1)].id;
          draw();
        }
        notice(`已删除「${it?.name || '该素材'}」（仅删除这一条，同来源其他素材保留）。`);
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'rename-open') {
      renamingId = b.dataset.id || selectedId;
      detail();
      return;
    }
    if (name === 'rename-cancel') {
      renamingId = '';
      detail();
      return;
    }
    if (name === 'rename-save') {
      const id = b.dataset.id || renamingId;
      const inp = root.querySelector('[data-pptm-rename-in]');
      const nextName = (inp?.value || '').trim();
      if (!nextName) { notice('素材名称不能为空。'); inp?.focus(); return; }
      b.disabled = true;
      try {
        await call('ppt-material-rename', { id, name: nextName });
        renamingId = '';
        await load({ force: true });
        notice(`素材名称已修改为「${nextName}」。`);
      } finally { b.disabled = false; }
      return;
    }
    if (name === 'cat') { category = b.dataset.cat || ''; pageNo = 0; selectedId = ''; return load(); }
    if (name === 'pick') { selectedId = b.dataset.id; for (const c of root.querySelectorAll('.pptm-card')) c.classList.toggle('on', c.dataset.id === selectedId); detail(); return; }
    if (name === 'prev' || name === 'next') { pageNo += name === 'next' ? 1 : -1; draw(); return; }
    if (name === 'refresh') { previews.clear(); await load({ force: true }); notice('素材库已刷新。'); return; }
    if (name === 'pack') return openPack();
    if (name === 'team-pack') {
      clearTimeout(emptyTimer); emptyTimer = null;
      const old = b.textContent; b.disabled = true; b.textContent = '正在下载…';
      try {
        const r = await call('ppt-team-pack-install');
        notice(`团队基础素材包 v${r.version} 已就绪，共 ${r.items} 个素材。`);
        category = ''; pageNo = 0; previews.clear();
        await load({ force: true });
        if (pop === 'packs') {
          packs = (await soft('ppt-material-packs', undefined, 'packs')) || packs;
          drawPop();
        }
      }
      finally { b.disabled = false; if (b.isConnected && b.textContent === '正在下载…') b.textContent = old; }
      return;
    }
    if (name === 'open-doctor') { b.disabled = true; try { await call('ppt-open-doctor'); notice('已打开 PPT Doctor：收藏或导入的素材会自动同步到这里。'); } finally { b.disabled = false; } return; }
    if (name === 'insert' || name === 'copy') {
      const it = itemOf(b.dataset.id); b.disabled = true;
      notice(name === 'insert' ? `正在把「${it?.name || '素材'}」插入到当前 PPT…` : `正在复制「${it?.name || '素材'}」…`);
      try {
        const r = await call(name === 'insert' ? 'ppt-material-insert' : 'ppt-material-copy', { id: b.dataset.id });
        notice(name === 'insert' ? `已插入到「${r.target}」第 ${r.page} 页（${r.count} 个形状），请在 PowerPoint 中调整并保存。` : '已复制为原生可编辑形状，到目标页按 Ctrl+V 粘贴。');
      } finally { b.disabled = false; }
    }
  }

  // 打开或拖入任意 .pptx：如果是标准素材包直接入库；如果是普通 PPT，自动转入智能识别拆素材弹窗！
  async function openPack(file = '') {
    try {
      const r = await ipcRenderer.invoke('company-assistant:ppt-material-pick-pack', file ? { file } : undefined);
      if (r?.ok === false) {
        if (r.code === 'NOT_MATERIAL_PACK' && r.filePath) {
          return runScanPptx(r.filePath);
        }
        importModal = { title: '无法导入这份文件', message: r.error || '读取文件失败。', filePath: r.filePath || file };
        pop = 'import-err'; drawPop();
        return;
      }
      if (r.canceled) return;
      pop = ''; importModal = null; drawPop();
      if (Number(r.added) > 0) {
        category = ''; pageNo = 0; previews.clear();
        await load({ force: true });
      }
      notice(r.alreadyImported ? '这个素材包已经在素材库中，未重复导入。' : formatImportNotice(r, '素材'));
    } catch (error) {
      importModal = { title: '无法导入这份文件', message: error.message || '读取文件失败。', filePath: file };
      pop = 'import-err'; drawPop();
    }
  }

  root.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); root.dataset.drag = 'over'; } });
  root.addEventListener('dragleave', e => { if (!root.contains(e.relatedTarget)) delete root.dataset.drag; });
  root.addEventListener('drop', e => {
    const rawFiles = [...(e.dataTransfer?.files || [])]; delete root.dataset.drag;
    if (!rawFiles.length) return; e.preventDefault();
    const paths = rawFiles.map(file => {
      try { return require('electron').webUtils?.getPathForFile(file) || file.path || ''; } catch { return file.path || ''; }
    }).filter(Boolean);
    const images = paths.filter(p => /\.(png|jpe?g|gif|bmp|webp)$/i.test(p));
    if (images.length) { void runImportImages(images).catch(err => notice(err.message)); return; }
    const pptx = paths.find(p => /\.pptx$/i.test(p));
    if (pptx) { void openPack(pptx).catch(err => notice(err.message)); return; }
    notice('请拖入 .pptx 演示文稿或 PNG/JPG/GIF/BMP/WebP 图片');
  });
  let resizeTimer = null, gridObserver = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (shown && data && measure() !== pageSize) draw(); }, 120); };
  // 网格可用高度不只随窗口变：顶栏下的内源状态条是异步填上的，填完网格变矮。按网格自身尺寸重算每页张数，
  // 最后一行卡片不会被分页条拦腰切断（2026-12-06）。
  const watchGrid = on => {
    if (!on) { gridObserver?.disconnect(); gridObserver = null; return; }
    const grid = $('[data-pptm-grid]'), RO = window.ResizeObserver;
    if (!gridObserver && grid && typeof RO === 'function') { gridObserver = new RO(onResize); gridObserver.observe(grid); }
  };
  return {
    async show({ query: q, category: cat } = {}) {
      shown = true; window.addEventListener('resize', onResize); watchGrid(true);
      const jumped = q !== undefined || cat !== undefined;
      if (q !== undefined) { query = String(q || '').trim(); const box = $('[data-pptm-query]'); if (box) box.value = query; }
      if (cat !== undefined) category = String(cat || '');
      if (jumped) { pageNo = 0; selectedId = ''; }
      try { await load({ force: !data }); } catch (error) { notice(error.message); }
      if (pop === 'packs') { m2Paint(); m2Tick(); }   // 切回来时第二期的已用秒数接着走
      if (!checked) { checked = true; void ipcRenderer.invoke('company-assistant:ppt-team-pack-check').then(r => { if (r?.update && shown) return load({ force: true }); }).catch(() => {}); }
    },
    hide() {
      shown = false;
      clearTimeout(emptyTimer); clearTimeout(filterTimer); clearTimeout(resizeTimer); clearTimeout(dlpTimer); clearInterval(m2Ticker); m2Ticker = null;
      window.removeEventListener('resize', onResize); watchGrid(false);
    },
    onResize,
    dispose() { watchGrid(false); clearInterval(m2Ticker); m2Ticker = null; try { unsubscribe?.(); unsubscribeM2?.(); } catch { /* 忽略 */ } },
  };
}
module.exports = { createPptMaterials };
