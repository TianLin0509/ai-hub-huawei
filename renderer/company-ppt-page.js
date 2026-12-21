'use strict';
// Functional skeleton. Final visual refinements follow the approved m5 layout.
const backstage = require('./backstage-jump');
// 找页大图浮层（#2684）：右侧详情栏宽度不变，点预览看大图；复用做页「参考原页大图」的浮层样式（.pptk-ref-modal）。
// inner 是已转义的预览 HTML（截图 <img> 或版式 SVG）；drawn=true 表示是按版式绘制，不是截图。
function zoomCardHtml({ id, name, pageNo, inner, drawn, esc }) {
  return `<div class="pptk-pop-card pptk-ref-modal pptw-zoom-card" tabindex="-1" role="dialog" aria-modal="true" aria-label="第 ${esc(pageNo)} 页大图"><header><b title="${esc(name)}">${esc(name)} · 第 ${esc(pageNo)} 页</b><button type="button" class="pptk-x" data-ppt="zoom-close" aria-label="关闭">×</button></header><div class="pptk-ref-big" data-ppt-thumb="${esc(id)}">${inner}</div>${drawn ? '<p class="pptw-hint">按原稿版式绘制（不是截图），以打开原稿为准。</p>' : ''}<div class="pptw-zoom-acts"><button type="button" class="pptw-btn pri" data-ppt="open" data-id="${esc(id)}">打开到第 ${esc(pageNo)} 页</button></div></div>`;
}
function createCompanyPptPage({ document, window, ipcRenderer, openSession, hasSession = () => true, closeOtherPanels = () => {}, showMessage }) {
  const { pathToFileURL } = require('node:url');
  let page, status, timer, conversionId, lastConversionJob = null, chatId, md, searching = false, converting = false, candidates = [], selectedId = '', searched = false;
  // AI 找页（2026-11-08 用户：Hub 的 PPT 主打 Agent 搜索）：ai = 本轮 AI 检索状态；aiItems = AI 推荐；keywordState = 关键词即时检索状态。
  let materials = null, make = null, libraryMap = null;
  let ai = null, aiItems = [], keywordState = '', keywordError = '', lastQuery = '', userPicked = false, aiSignature = '', missingPolls = 0;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // 装了多个版本的 PPT Doctor（2026-11-07）：页头下方一行提示，点开是版本选择器（renderer/tool-version-picker.js）。
  const toolPicker = require('./tool-version-picker').createToolVersionPicker({ document, ipcRenderer });
  // r58：PPT Doctor、识别组件、团队素材包的下载按钮旁都显示公司内源状态。
  const sourceView = require('./download-source-view');
  async function toolHint() {
    const slot = page?.querySelector('[data-ppt-tool-hint]');
    if (!slot) return;
    try { const s = await ipcRenderer.invoke('tool-discovery:list', { tool: 'ppt-doctor' }); slot.innerHTML = s?.ok === false ? '' : toolPicker.hintHtml(s); }
    catch { slot.innerHTML = ''; }
  }
  document.addEventListener('tool-version-changed', e => { if (e.detail?.tool === 'ppt-doctor' && page && !page.hidden) void call('ppt-status').then(r => renderStatus(r.ppt)).catch(error => notice(error.message)); });
  const fileUrl = file => file && require('node:path').isAbsolute(file) ? pathToFileURL(file).href : '';
  const call = async (action, data) => {
    const r = await ipcRenderer.invoke('company-assistant:' + action, data);
    if (r?.ok === false) throw new Error(r.error || '这一步没有完成');
    return r;
  };
  const notice = message => { if (page) page.querySelector('[data-ppt-notice]').textContent = message || ''; };
  function showReport(text, empty) {
    const report = page.querySelector('[data-ppt-report]'); report.hidden = false; report.open = !!empty;
    const body = report.querySelector('.pptw-report-body');
    try { if (!md) md = { marked: require('marked').marked, purify: require('dompurify') }; body.innerHTML = md.purify.sanitize(md.marked.parse(String(text || ''), { breaks: true, gfm: true })); }
    catch (error) { console.warn('[ppt-page] 报告排版失败，显示完整原文', error.message); body.textContent = text || ''; }
  }
  function nav() {
    const existing = document.getElementById('btn-company-ppt'); if (existing) return existing;
    const anchor = document.getElementById('btn-company-meeting') || document.getElementById('btn-company-assistant'); if (!anchor) return null;
    const b = document.createElement('button'); b.type = 'button'; b.id = 'btn-company-ppt'; b.className = 'btn-shell-nav'; b.setAttribute('aria-label', 'PPT'); b.title = 'PPT · AI 找页与图片转可编辑';
    b.innerHTML = '<span class="btn-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="4" width="18" height="13" rx="1.5"/><path d="M12 17v4m-4 0h8M7 13V8h3a2 2 0 0 1 0 4H7"/></svg></span><span class="btn-label">PPT</span>';
    anchor.after(b); b.addEventListener('click', () => { void open(); }); return b;
  }
  function build() {
    if (page) return;
    page = document.createElement('section'); page.id = 'company-ppt-page'; page.className = 'company-ppt-page'; page.dataset.view = 'home'; page.hidden = true; page.setAttribute('aria-label', 'PPT 素材工作台');
    // 版式按定稿 CDCCBCC · PPT C（2026-11-04 换皮）：首屏居中检索，有结果后左结果右详情，转字三步。
    // 全部 data-ppt* 钩子与原逻辑不变；data-view / data-step 只给样式用。
    page.innerHTML = `<header class="pptw-head"><h1>PPT</h1><div class="pptw-tabs" role="tablist" aria-label="PPT 功能"><button type="button" role="tab" class="pptw-tab on" data-ppt-tab="find" aria-selected="true">找页</button><button type="button" role="tab" class="pptw-tab" data-ppt-tab="map" aria-selected="false">库地图</button><button type="button" role="tab" class="pptw-tab" data-ppt-tab="materials" aria-selected="false">素材</button><button type="button" role="tab" class="pptw-tab" data-ppt-tab="make" aria-selected="false">做页</button></div><span class="pptw-sub" data-ppt-sub>AI 帮你找讲过的原页，把图片变成可编辑页</span><div class="pptw-head-right" data-ppt-head-slot><details class="pptw-settings"><summary>素材库设置</summary><div class="pptw-settings-pop"><b>PPT 工作目录 <span tabindex="0" role="img" aria-label="目录说明" title="优先使用单独选择的 PPT 目录；未选择时依次跟随 Hub 工作文件根目录、新建会话默认工作目录（环境变量优先），都未设置则保持原位置。新任务和缓存使用新目录，进行中的任务和旧文件保留原处，不自动搬迁。PPT Doctor 程序安装目录保持不变。">ⓘ</span></b><div data-ppt-work-dir class="pptw-hint"></div><input type="text" data-ppt-work-input aria-label="PPT 工作目录" spellcheck="false"><div class="pptw-actions"><button type="button" data-ppt="work-dir-save">保存</button><button type="button" data-ppt="work-dir">选择…</button><button type="button" data-ppt="work-dir-reset">跟随工作根</button></div><div data-ppt-work-dir-error role="status"></div><b>素材文件夹</b><div data-ppt-roots></div><p class="pptw-hint">旧的 Hub 索引保留可查；新增素材文件夹后，请点「更新索引」。</p><div class="pptw-actions"><button type="button" data-ppt="folders">选择素材文件夹…</button><button type="button" data-ppt="index">更新索引</button><button type="button" data-ppt="refresh">重新检查</button><button type="button" data-ppt="doctor">选择 Doctor 程序…</button><button type="button" data-ppt="pick-index">选择已有索引…</button><button type="button" data-ppt="doctor-install">一键安装 / 升级 Doctor（公司内源）</button></div><p class="dl-src" data-dl-source="ppt-doctor"></p></div></details><div class="pptw-status" data-ppt-status role="status"></div></div></header>
      <div class="pptw-scroll"><div class="pptw-body">
      <div class="pptw-guide-slot" data-ppt-guide-slot></div>
      <div class="pptw-tool-hint" data-ppt-tool-hint></div>
      <p data-ppt-notice class="pptw-notice" role="status" aria-live="polite"></p><div data-ppt-dlp class="pptw-dlp"></div>
      <section class="pptw-workspace" data-ppt-search-panel><div class="pptw-main">
        <div class="pptw-hero"><span class="pptw-hero-kicker"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.2 6.3 6.3 2.2-6.3 2.2L12 19.5l-2.2-6.3L3.5 11l6.3-2.2z"/></svg>AI 找页</span><h2>说清这页要讲什么，AI 帮你翻遍素材库</h2><p>AI 会换几种说法检索、逐页读原文核对，再告诉你推荐哪几页、为什么；关键词命中同时即时显示</p></div>
        <form data-ppt-form class="pptw-search"><label for="company-ppt-query" class="pptw-sr">描述要找的页面</label><div class="pptw-bar"><svg class="pptw-bar-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg><input id="company-ppt-query" data-ppt-query autocomplete="off" placeholder="描述这页要讲什么，例如：证明 MU 配对增益的外场对比页"><label class="pptw-folder-label" for="company-ppt-folder"><span class="pptw-sr">素材范围</span><select id="company-ppt-folder" data-ppt-folder><option value="">全部素材文件夹</option></select></label><button type="submit" data-ppt-search class="pptw-btn pri pptw-ai-go" title="AI 检索 + 关键词即时命中（回车）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.2 6.3 6.3 2.2-6.3 2.2L12 19.5l-2.2-6.3L3.5 11l6.3-2.2z"/></svg>AI 找页</button><button type="button" data-ppt="keyword" class="pptw-btn sec pptw-kw-go" title="按关键词即时匹配，不经过 AI">关键词秒搜</button></div>
          <div class="pptw-modes"><button type="button" data-ppt="lookup">用图片找原页</button><button type="button" data-ppt="convert-mode">图片转可编辑</button></div>
          <div class="pptw-examples" aria-label="试试这样问"><small>试试这样问</small><button type="button" data-ppt="example" data-q="讲清 SRS 信道估计原理的那一页">讲清 SRS 信道估计原理的那一页</button><button type="button" data-ppt="example" data-q="有外场数据证明调度增益的对比页">有外场数据证明调度增益的对比页</button><button type="button" data-ppt="example" data-q="技术路线逐年演进的路标图">技术路线逐年演进的路标图</button></div></form>
        <details data-ppt-report class="pptw-report" hidden><summary>查看 AI 核验报告与引用</summary><div class="pptw-report-body"></div></details>
        <div class="pptw-results" data-ppt-results><p class="pptw-empty">描述要找的页面，AI 会读页核对后推荐。</p></div>
      </div><aside class="pptw-detail" data-ppt-detail aria-label="选中页详情"><p class="pptw-empty">选中一页，查看出处与可用操作。</p></aside></section>
      <section class="pptw-convert" data-ppt-convert-panel data-step="1" hidden><div class="pptw-conv-card">
        <div class="pptw-section-head"><h2>图片转可编辑</h2><button type="button" class="pptw-btn ghost sm" data-ppt="search-mode">返回找页</button></div>
        <ol class="pptw-stepper" aria-label="转换步骤"><li data-n="1"><span>1</span>上传图片</li><li class="pptw-stp-line" aria-hidden="true"></li><li data-n="2"><span>2</span>识别文字和图案</li><li class="pptw-stp-line" aria-hidden="true"></li><li data-n="3"><span>3</span>预览与复核</li></ol>
        <div class="pptw-drop" data-ppt-drop tabindex="0" role="button" aria-label="选择或拖入PPT图片"><span class="pptw-drop-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 16V5M7 9.5l5-5 5 5M5 19h14"/></svg></span><span class="pptw-drop-title">把一张 PPT 截图拖到这里，或</span><button type="button" class="pptw-btn pri" data-ppt="image">选择图片</button><small>先识别文字，再由 CodeAgent 看图修正；保留预览与复核项。</small></div>
        <div class="pptw-conversion" data-ppt-conversion></div>
      </div><aside class="pptw-conv-side" data-ppt-conv-side><h3>转换说明</h3><p>文字转成可改的文本框，图案切成可拖动的贴图。拿不准的文字和位置会列进复核项，在 PowerPoint 里对照原图检查。</p></aside></section>
      <section class="pptg" data-ppt-map-panel hidden></section>
      <section class="pptm" data-ppt-materials-panel hidden></section>
      <section class="pptk" data-ppt-make-panel hidden></section>
      </div></div><div class="pptk-pop" data-ppt-zoom hidden></div>`;
    document.body.append(page);
    page.querySelector('.pptw-settings')?.addEventListener('toggle', event => { if (event.currentTarget.open) void sourceView.fill(event.currentTarget, { ipcRenderer }); });
    materials = require('./company-ppt-materials').createPptMaterials({ root: page.querySelector('[data-ppt-materials-panel]'), ipcRenderer, notice, doctorState: () => status?.state || '' });
    make = require('./company-ppt-make').createPptMake({ root: page.querySelector('[data-ppt-make-panel]'), ipcRenderer, notice, hasSession, openSession: openSession ? id => { close(); return openSession(id); } : null });
    libraryMap = require('./company-ppt-map').createPptMap({
      root: page.querySelector('[data-ppt-map-panel]'),
      ipcRenderer,
      notice,
      openPage: id => call('ppt-open', { id }),
      copyPage: id => call('ppt-copy', { id }),
      onSearchInScope: ({ folder: f, query } = {}) => {
        tab('find');
        const sel = page.querySelector('[data-ppt-folder]');
        if (sel && f) {
          if (![...sel.options].some(o => o.value === f)) { const o = document.createElement('option'); o.value = f; o.textContent = f.split(/[\\/]/).pop() || f; sel.append(o); }
          sel.value = f;
        }
        const q = page.querySelector('[data-ppt-query]');
        if (q) { if (query) q.value = query; q.focus(); }
      },
      onSendToMake: payload => {
        if (make?.isBusy?.()) {
          notice('AI 做页正在进行中，请等当前页面完成、失败或停止后再「以此页去做页」。');
          return;
        }
        tab('make', { skipMakeShow: true });
        if (typeof make?.openWithBrief === 'function') void make.openWithBrief(payload);
      },
      doctorState: () => status?.state || '',
    });
    page.querySelector('.pptw-tabs').addEventListener('click', e => { const t = e.target.closest('[data-ppt-tab]'); if (t) tab(t.dataset.pptTab); });
    page.querySelector('[data-ppt-form]').addEventListener('submit', e => { e.preventDefault(); void search(true); }); // 回车与「AI 找页」：AI 检索 + 关键词即时命中
    page.querySelector('[data-ppt-folder]').addEventListener('change', () => { drawResults(); if (page.querySelector('[data-ppt-query]').value.trim()) void search(false); });
    page.querySelector('[data-ppt-zoom]').addEventListener('click', e => { if (e.target === e.currentTarget) zoom(''); });
    page.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !page.querySelector('[data-ppt-zoom]').hidden) { e.preventDefault(); zoom(''); }
      else if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset?.ppt === 'zoom') { e.preventDefault(); zoom(e.target.dataset.id); }
    });
    page.addEventListener('click', e => { const b = e.target.closest('[data-ppt]'); if (b) { e.preventDefault(); void action(b.dataset.ppt, b).catch(err => notice(err.message)); } });
    const drop = page.querySelector('[data-ppt-drop]');
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.dataset.drag = 'over'; });
    drop.addEventListener('dragleave', () => { delete drop.dataset.drag; });
    drop.addEventListener('drop', e => {
      e.preventDefault(); delete drop.dataset.drag; const file = e.dataTransfer?.files?.[0]; if (!file) return;
      try { const imagePath = require('electron').webUtils?.getPathForFile(file) || file.path; void convert(imagePath).catch(err => notice(err.message)); }
      catch (error) { notice('图片路径无法读取，请点「选择图片」：' + error.message); }
    });
    drop.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === drop) { e.preventDefault(); void action('image').catch(err => notice(err.message)); } });
  }
  function place() {
    if (!page || page.hidden) return;
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    Object.assign(page.style, { left: (rail?.getBoundingClientRect().right || 0) + 'px', top: (bar?.getBoundingClientRect().bottom || 0) + 'px', bottom: (footer?.getBoundingClientRect().height || 0) + 'px' });
  }
  function renderStatus(p) {
    const wasUpgrade = status?.state === 'upgrade';
    status = p; const at = p.indexUpdatedAt ? new Date(p.indexUpdatedAt < 1e12 ? p.indexUpdatedAt * 1000 : p.indexUpdatedAt).toLocaleString('zh-CN') : '尚未更新';
    const busy = p.indexing?.state === 'indexing';
    const noIndex = !p.available || !p.pages;
    const upgrade = p.state === 'upgrade';
    const guide = !upgrade && (!!p.error || noIndex);
    const statusEl = page.querySelector('[data-ppt-status]');
    statusEl.dataset.state = busy ? 'indexing' : p.state || (p.available ? 'ready' : 'missing');
    // 旧版在页头就地提示升级；缺失或出错时移到正文顶部引导，检索区照常可用。
    page.querySelector(guide ? '[data-ppt-guide-slot]' : '[data-ppt-head-slot]').append(statusEl);
    statusEl.classList.toggle('pptw-guide', guide);
    if (p.error) statusEl.removeAttribute('title');
    const download = ['missing', 'upgrade'].includes(p.state);
    statusEl.innerHTML = p.error ? `<span class="pptw-guide-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3l9 5v8l-9 5-9-5V8z"/><path d="M12 8v8M8 10v4M16 10v4" class="cut"/></svg></span><div class="pptw-guide-copy"><strong>${esc(p.error)}</strong><p>PPT 检索和图片转可编辑都靠 PPT Doctor 在本机运行。</p>${download ? '' : '<div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-ppt="refresh">重试</button></div>'}</div>${window.HubErrorCard ? window.HubErrorCard.knownHtml({ area: 'ppt-doctor', title: p.errorSafe || p.error, details: p.detail || p.errorSafe || p.error }) + window.HubErrorCard.assistHtml({ area: 'ppt-doctor', title: p.errorSafe || p.error, details: p.detail || p.errorSafe || p.error }) : ''}${download ? '<div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-ppt="doctor-install">' + (p.state === 'upgrade' ? '一键升级 Doctor' : '一键安装 Doctor') + '（公司内源）</button><button type="button" class="pptw-btn ghost" data-ppt="doctor">已有程序，手动指定</button></div>' + sourceView.slotHtml('ppt-doctor', 'div') : ''}` : `<i class="pptw-dot" aria-hidden="true"></i><span>${p.doctorVersion ? 'PPT Doctor ' + esc(p.doctorVersion) : 'PPT Doctor'} · ${p.available ? `${p.files || 0}份文稿 / ${p.pages || 0}页 · 索引更新 ${esc(at)}` : '请选择素材文件夹并更新索引'}${busy ? `<br>${esc(p.indexing.message || '正在更新索引…')}` : ''}</span>`;
    if (upgrade) statusEl.innerHTML = `<span>检测到旧版 ${esc(p.installedVersion || '版本未知')}，需升级</span><button type="button" class="pptw-btn sec" data-ppt="doctor-install">一键升级</button><span role="img" aria-label="升级说明" title="${esc(p.error || '此版本缺少 Hub 联动能力，请升级 PPT Doctor。')}">ⓘ</span>`;
    if (p.error && !upgrade) void sourceView.fill(statusEl, { ipcRenderer });
    if (!p.error && noIndex) statusEl.innerHTML = `<span class="pptw-guide-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3l9 5v8l-9 5-9-5V8z"/><path d="M12 8v8M8 10v4M16 10v4" class="cut"/></svg></span><div class="pptw-guide-copy"><strong>${busy ? '正在建立素材索引' : '还没有可检索的素材索引'}</strong><p>${busy ? esc(p.indexing.message || '建好后就能找页，请稍等。') : '先选择存放 PPT 的素材文件夹，选完会自动建立索引。'}</p></div><div class="pptw-guide-actions"><button type="button" class="pptw-btn pri" data-ppt="folders"${busy ? ' disabled' : ''}>选择素材文件夹…</button></div>`;
    page.querySelector('[data-ppt-work-dir]').textContent = p.workDir?.path || '';
    page.querySelector('[data-ppt-work-dir-error]').textContent = p.workDirError || '';
    const workInput = page.querySelector('[data-ppt-work-input]');
    if (!workInput.dataset.loaded) {
      workInput.value = p.workDir?.from === 'ppt' ? p.workDir.path : '';
      workInput.placeholder = p.workDir?.path || '跟随工作根'; workInput.dataset.loaded = '1';
    }
    page.querySelector('[data-ppt-roots]').textContent = (p.roots || []).join('；') || '尚未指定素材文件夹';
    page.querySelector('[data-ppt="index"]').disabled = busy || !p.roots?.length;
    page.querySelector('[data-ppt="folders"]').disabled = busy;
    const select = page.querySelector('[data-ppt-folder]'), previous = select.value, folders = [...new Set([...(p.folders || p.roots || []), ...(previous ? [previous] : [])])];
    const shortFolderLabel = f => {
      const s = String(f || '').trim();
      if (s.length <= 34) return s;
      const parts = s.split(/[\\/]/).filter(Boolean);
      if (parts.length <= 2) return s.slice(0, 16) + '…' + s.slice(-15);
      const compact = `${parts[0]}\\…\\${parts[parts.length - 1]}`;
      return compact.length <= 36 ? compact : (parts[0] + '\\…\\' + parts[parts.length - 1].slice(-22));
    };
    const optionsHtml = '<option value="">全部素材文件夹</option>' + folders.map(folder => `<option value="${esc(folder)}" title="${esc(folder)}">${esc(shortFolderLabel(folder))}</option>`).join('');
    if (select.dataset.options !== optionsHtml) { select.innerHTML = optionsHtml; select.dataset.options = optionsHtml; select.value = previous; } // 轮询时列表没变就不重建，展开的下拉框不会被收起
    if (!p.error) statusEl.title = statusEl.textContent.trim();
    if (!page.hidden && page.dataset.tab === 'map' && wasUpgrade !== upgrade) void libraryMap.show();
    void toolHint();
  }
  const folder = () => page.querySelector('[data-ppt-folder]').value;
  function inFolder(c) {
    if (!folder()) return true;
    const path = require('node:path'), relative = path.relative(folder(), (c.ref || c).path || '');
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }
  // 一类信息一个 Tab（2026-11-10）：找页（含图片转可编辑）/ 库地图（2026-11-17 r28g）/ 素材 / 做页（2026-11-11）。
  const SUBS = { map: '整个素材库按主题分好类，几秒看清全貌，点开就是原页', materials: '团队素材与自拆图形：收藏置顶，一键插入到当前 PPT', make: '选框架、写一句话或带入参考页，生成一页可编辑的汇报页' };
  function tab(name, { skipMakeShow = false } = {}) {
    const materialsTab = name === 'materials', makeTab = name === 'make', mapTab = name === 'map';
    page.dataset.tab = materialsTab ? 'materials' : makeTab ? 'make' : mapTab ? 'map' : 'find';
    for (const b of page.querySelectorAll('[data-ppt-tab]')) { const on = b.dataset.pptTab === page.dataset.tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
    page.querySelector('[data-ppt-sub]').textContent = SUBS[page.dataset.tab] || 'AI 帮你找讲过的原页，把图片变成可编辑页';
    page.querySelector('[data-ppt-map-panel]').hidden = !mapTab;
    page.querySelector('[data-ppt-materials-panel]').hidden = !materialsTab;
    page.querySelector('[data-ppt-make-panel]').hidden = !makeTab;
    notice('');
    if (materialsTab) void materials.show(); else materials.hide();
    if (makeTab) { if (!skipMakeShow) void make.show(); } else make.hide();
    if (mapTab) void libraryMap.show(); else libraryMap.hide();
    if (materialsTab || makeTab || mapTab) { page.querySelector('[data-ppt-search-panel]').hidden = true; page.querySelector('[data-ppt-convert-panel]').hidden = true; }
    else mode(page.dataset.view === 'convert');
  }
  function mode(convert) {
    const away = ['materials', 'make', 'map'].includes(page.dataset.tab); // 在素材 / 做页 Tab 时后台检索结果回来也不把找页面板翻出来
    page.querySelector('[data-ppt-convert-panel]').hidden = away || !convert; page.querySelector('[data-ppt-search-panel]').hidden = away || convert; page.querySelector('[data-ppt-form]').hidden = convert;
    view(convert);
    const report = page.querySelector('[data-ppt-report]'); report.hidden = convert || !report.querySelector('.pptw-report-body').textContent.trim();
  }
  // 样式用：还没出过结果时是居中检索首屏，出过一次结果（含零命中、AI 在找）后是左结果右详情。
  function view(convert) { page.dataset.view = convert ? 'convert' : searched ? 'results' : 'home'; }
  function results(items) { candidates = items; keywordState = 'done'; searched = true; mode(false); drawResults(); }

  // ---------------- 版式预览（2026-11-08）：Doctor 有截图缓存就用截图，否则主进程直接读 pptx 画版式（core/company-assistant/ppt-slide-preview.js）
  const previews = new Map(), previewQueue = [];
  let previewRunning = 0;
  const thumbOf = c => c?.thumbnail || null;
  function previewHtml(c, alt) {
    const image = fileUrl(thumbOf(c));
    if (image) return `<img src="${esc(image)}" alt="${esc(alt)}" loading="lazy">`;
    const p = previews.get(c?.id);
    if (p?.svg) return p.svg;
    if (p?.state === 'error') return `<span class="pptw-pv-text"><b>${esc(p.short || '没能画出版式')}</b>${c.snippet ? `<i>${esc(String(c.snippet).slice(0, 80))}</i>` : ''}</span>`;
    if (c?.id) queuePreview(c.id);
    return '<span class="pptw-pv-loading" aria-label="正在画版式预览"></span>';
  }
  // 新一轮检索：没开始画的排队项作废（新结果不用排在旧结果后面），画失败的页下次重试（例如当时文稿正在保存）。
  function resetPreviews() {
    for (const id of previewQueue.splice(0)) previews.delete(id);
    for (const [id, p] of previews) if (p.state === 'error') previews.delete(id);
  }
  function queuePreview(id) {
    if (!id || previews.has(id)) return;
    previews.set(id, { state: 'queued' }); previewQueue.push(id); pumpPreviews();
  }
  function pumpPreviews() {
    while (previewRunning < 2 && previewQueue.length) {
      const id = previewQueue.shift(); previewRunning++;
      Promise.resolve().then(() => ipcRenderer.invoke('company-assistant:ppt-preview', { id })).then(r => {
        if (r?.ok && r.scene) previews.set(id, { state: 'ok', svg: require('./ppt-slide-svg').sceneSvg(r.scene), scene: r.scene });
        else previews.set(id, { state: 'error', short: r?.code === 'UNSUPPORTED_FORMAT' ? '旧版 .ppt，只显示文字' : r?.code === 'UNKNOWN_PAGE' ? '请重新检索' : '暂时画不出版式' });
      }).catch(() => previews.set(id, { state: 'error', short: '暂时画不出版式' })).finally(() => {
        previewRunning--; paintPreview(id); pumpPreviews();
      });
    }
  }
  function paintPreview(id) {
    if (!page) return;
    const c = allItems().find(x => x.id === id) || traceItems().find(x => x.id === id) || { id };
    for (const el of page.querySelectorAll('[data-ppt-thumb]')) if (el.dataset.pptThumb === id) el.innerHTML = previewHtml(c, '预览');
  }

  // ---------------- 结果：AI 推荐（主）+ 关键词命中（即时）
  const allItems = () => [...aiItems, ...candidates.filter(c => !aiItems.some(a => a.id === c.id))];
  const traceItems = () => (ai?.trace?.events || []).flatMap(e => e.pages || e.top || []);
  function terms(c) {
    const words = new Set([...(c.matched_queries || []).map(q => q.query), ...String(lastQuery || '').split(/\s+/)].map(w => String(w || '').trim()).filter(w => w.length >= 2 || /[一-鿿]/.test(w)));
    return [...words].sort((a, b) => b.length - a.length).slice(0, 8);
  }
  function marked(text, c) {
    let html = esc(text);
    for (const w of terms(c)) { const e = esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); html = html.replace(new RegExp(`(${e})(?![^<]*>)`, 'gi'), '<mark>$1</mark>'); }
    return html;
  }
  function card(c, isAi) {
    const ref = c.ref || c, name = ref.name || c.name || '', pageNo = ref.page ?? c.page;
    const body = isAi ? (c.reason ? `<span class="pptw-reason">${esc(c.reason)}</span>` : '') : (c.snippet ? `<span class="pptw-hit">${marked(c.snippet, c)}</span>` : '');
    return `<article class="pptw-result${c.id === selectedId ? ' selected' : ''}${isAi ? ' is-ai' : ''}" data-ppt-result><button type="button" class="pptw-select" data-ppt="select" data-id="${esc(c.id)}" aria-pressed="${c.id === selectedId}"><span class="pptw-preview" data-ppt-thumb="${esc(c.id)}">${previewHtml(c, `第${pageNo}页预览`)}</span><span class="pptw-result-copy"><strong title="${esc(name)}">${isAi ? '<i class="pptw-ai-badge">AI 推荐</i>' : ''}${esc(name)}</strong><span class="pptw-meta">第 ${esc(pageNo)} 页</span>${body}</span></button></article>`;
  }
  function drawResults() {
    const items = candidates.filter(inFolder), picks = aiItems.filter(inFolder);
    const all = [...picks, ...items.filter(c => !picks.some(p => p.id === c.id))];
    if (!all.some(c => c.id === selectedId)) selectedId = all[0]?.id || '';
    const kw = items.filter(c => !picks.some(p => p.id === c.id));
    const kwHead = `<header class="pptw-sec-head"><h3>关键词命中<span>${kw.length} 页</span></h3><small>按文字直接匹配，即时出结果；没经 AI 读页核对</small></header>`;
    const kwBody = kw.length ? `<div class="pptw-grid">${kw.map(c => card(c, false)).join('')}</div>`
      : `<p class="pptw-empty">${keywordState === 'loading' ? '正在按关键词检索…' : keywordState === 'error' ? esc(keywordError) : items.length ? '关键词命中的页都已在上面的 AI 推荐里。' : ai?.state === 'running' ? '关键词没有直接命中；AI 正在换说法继续找。' : ai ? '关键词没有直接命中。' : '本轮没有命中，可改用更短的关键词，或点「AI 找页」让 AI 换说法找。'}</p>`;
    page.querySelector('[data-ppt-results]').innerHTML = (ai ? `<section class="pptw-ai" data-ppt-ai data-state="${esc(ai.state)}">${aiHtml(picks)}</section>` : '')
      + (keywordState || candidates.length ? `<section class="pptw-kw">${kwHead}${kwBody}</section>` : '');
    detail(all.find(c => c.id === selectedId));
  }
  function seconds(ms) { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; }
  // AI 面板：步骤和数字全部来自真实调用轨迹（ppt_find / ppt_read / 报告核对），没有的就不写。
  function aiHtml(picks) {
    const ev = ai.trace?.events || [], finds = ev.filter(e => e.kind === 'find'), reads = ev.filter(e => e.kind === 'read'), report = ev.find(e => e.kind === 'report');
    const queries = [...new Set(finds.flatMap(e => e.queries || []))], hits = finds.reduce((n, e) => n + (Number(e.total) || 0), 0);
    const readPages = []; for (const e of reads) for (const p of e.pages || []) if (!readPages.some(x => x.id === p.id)) readPages.push(p);
    const chat = ai.chat || {}, running = ai.state === 'running';
    const started = chat.state === 'running' && !!chat.answeringAt;
    const stage = ai.state === 'done' ? 4 : report ? 3 : reads.length ? 2 : finds.length || started ? 1 : 0;
    const steps = [
      // 方式没回来之前不猜：先写中性的「正在准备」，拿到实际路线（接口 + 工具 / 会话）再按路线写。
      [!chat.runtime ? '正在准备' : chat.runtime === 'toolloop' ? '接上公司模型' : '唤起 CodeAgent', stage > 0 ? (chat.toolStep || '已就绪') : !chat.runtime ? '正在准备…' : ai.phase ? require('./wait-progress').waitText(ai.phase) : '开会话并送入你的需求，通常 10–20 秒'],
      ['换说法多路检索', queries.length ? `试了 ${queries.length} 种说法 · 初筛 ${hits} 页` : '把需求改写成同义词、中英文、缩写'],
      ['逐页读原文', readPages.length ? `已读 ${readPages.length} 页，核对用途、数值和年份` : '读排在前面的页，确认真的讲了这件事'],
      ['核验并推荐', report ? `核对 ${report.checked} 页引用 · 推荐 ${report.recommended} 页` : '只推荐读过且原文对得上的页'],
    ];
    const elapsed = seconds((ai.endedAt || Date.now()) - ai.startedAt);
    const noSearch = ai.state === 'done' && !finds.length && !reads.length && !report && !picks.length;
    const mark = '<span class="pptw-ai-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 2.5l2.2 6.3 6.3 2.2-6.3 2.2L12 19.5l-2.2-6.3L3.5 11l6.3-2.2z"/></svg></span>';
    const head = running
      ? `<header class="pptw-ai-head">${mark}<div><h3>AI 正在帮你找<span class="pptw-dots" aria-hidden="true"><i></i><i></i><i></i></span></h3><small>「${esc(ai.query)}」 · 已用 <b data-ppt-elapsed>${elapsed}</b>，公司模型要逐页读原文核对，通常 5–15 分钟；下面的关键词命中可以先看</small></div></header>`
      : ai.state === 'error'
        ? `<header class="pptw-ai-head">${mark}<div><h3>AI 这次没找完</h3><small>${esc(ai.error || '助理检索未完成')}${backstage.backstageLinkHtml({ sessionId: ai.chat?.sessionId || '', from: 'ppt' })}</small></div>${ai.chat?.handoffConfirm ? `<button type="button" class="pptw-btn pri sm" data-ppt="ai-handoff">确认后交给${esc(ai.chat.handoffConfirm.label || '会话')}</button>` : ''}<button type="button" class="pptw-btn sec sm" data-ppt="ai-retry">再让 AI 找一次</button></header>`
        : noSearch
          ? `<header class="pptw-ai-head">${mark}<div><h3>本轮未完成检索<span class="pptw-ai-warn">助理未调用检索工具</span></h3><small>「${esc(ai.query)}」 · 用时 ${elapsed} · 可直接重试或先看下方关键词命中</small></div><div class="pptw-ai-head-acts"><button type="button" class="pptw-btn pri sm" data-ppt="ai-retry">再让 AI 找一次</button></div></header>`
          : `<header class="pptw-ai-head">${mark}<div><h3>AI 推荐 ${picks.length} 页<span class="pptw-ai-ok">${picks.length && picks.every(c => c.unverified) ? '已读原文，建议对照原稿核对' : '已逐页读原文核对'}</span></h3><small>「${esc(ai.query)}」 · 用时 ${elapsed}${queries.length ? ` · 试了 ${queries.length} 种说法、读了 ${readPages.length} 页` : ''}</small></div></header>`;
    const flow = `<ol class="pptw-ai-steps">${steps.map(([t, d], k) => `<li class="${(!noSearch && (k < stage || ai.state === 'done')) ? 'done' : k === stage && running ? 'now' : ''}"><b>${t}</b><small>${esc(d)}</small></li>`).join('')}</ol>`;
    const chips = queries.length ? `<div class="pptw-ai-queries" aria-label="AI 用过的检索说法"><small>AI 换的说法</small>${queries.slice(0, 12).map(q => `<span>${esc(q)}</span>`).join('')}</div>` : '';
    const peek = running && readPages.length ? `<div class="pptw-ai-peek"><small>AI 刚读过的页</small><div>${readPages.slice(-6).map(p => `<span class="pptw-preview" data-ppt-thumb="${esc(p.id)}" title="${esc(p.name)} · 第 ${esc(p.page)} 页">${previewHtml(p, '')}</span>`).join('')}</div></div>` : '';
    // 降级提示（AG 审查）：已改用 X，原因 Y，旁边「改回」；下一次先用接口 + 工具。
    const runtimeNote = ai.chat?.runtimeNotice ? `<p class="pptw-ai-runtime"><small>${esc(ai.chat.runtimeNotice)}</small> <button type="button" class="pptw-btn ghost sm" data-ppt="revert-runtime">改回接口 + 工具</button></p>` : '';
    const sessionLink = `<div class="pptw-ai-session">${backstage.backstageButtonHtml({ sessionId: ai.chat?.sessionId || '', from: 'ppt' })}${ai.chat?.sessionId ? '<button type="button" class="pptw-btn sec sm" data-ppt="ai-session">查看会话</button>' : ''}</div>`;
    if (ai.state === 'done') {
      const emptyMsg = noSearch
        ? '助理这一轮没有实际去翻素材库（有时把简短关键词误认成了提问）。点右上角「再让 AI 找一次」，或直接看下方关键词命中。'
        : '读过的页里没有原文对得上的，原因见核验报告；可以换个说法再找，或先看下面的关键词命中。';
      const grid = picks.length ? `<div class="pptw-grid">${picks.map(c => card(c, true)).join('')}</div>` : `<p class="pptw-empty">${emptyMsg}</p>`;
      return head + runtimeNote + sessionLink + grid + `<details class="pptw-ai-how"><summary>AI 是怎么找的</summary>${flow}${chips}</details>`;
    }
    // 等用户确认的动作（读过外部内容后要写文件等）：不确认就一直等，所以必须在这里给出按钮，不能只在助理页显示
    const pa = running && chat.pendingAction;
    const confirmCard = pa ? `<div class="pptw-ai-confirm" role="alert"><div><b>助理要执行：${esc(pa.text)}</b><small>${esc(pa.reason || '')}</small></div><button type="button" class="pptw-btn pri sm" data-ppt="action-ok" data-id="${esc(pa.id)}">执行</button><button type="button" class="pptw-btn sec sm" data-ppt="action-no" data-id="${esc(pa.id)}">不执行</button></div>` : '';
    return head + confirmCard + runtimeNote + sessionLink + (ai.state === 'error' ? flow : `<div class="pptw-ai-live${running ? ' pptw-thinking' : ''}">${flow}${chips}${peek}</div>`);
  }
  function detail(c) {
    const panel = page.querySelector('[data-ppt-detail]');
    if (!c) { panel.innerHTML = `<p class="pptw-empty">${ai?.state === 'running' ? 'AI 找到后会在这里显示推荐理由；也可以先点左边的关键词命中。' : '选中一页，查看出处与可用操作。'}</p>`; return; }
    const ref = c.ref || c, pageNo = ref.page ?? c.page, dir = require('node:path').dirname(ref.path || c.path || ''), image = fileUrl(thumbOf(c));
    const isAi = aiItems.some(a => a.id === c.id), kw = candidates.find(k => k.id === c.id) || c;
    panel.innerHTML = `<div class="pptw-preview pptw-zoomable" data-ppt-thumb="${esc(c.id)}" data-ppt="zoom" data-id="${esc(c.id)}" role="button" tabindex="0" title="点击看大图" aria-label="看第 ${esc(pageNo)} 页大图">${previewHtml(c, `选中的第${pageNo}页`)}</div><div class="pptw-dt-body"><div class="pptw-tags"><span class="pptw-tag">第 ${esc(pageNo)} 页</span>${isAi ? `<span class="pptw-tag ai"${c.unverified ? ' title="助理已读取原页内容，建议打开原稿核对关键数字"' : ''}>AI 推荐</span>` : '<span class="pptw-tag">关键词命中</span>'}</div><h2>${esc(ref.name || c.name)}</h2>${isAi && c.reason ? `<div class="pptw-why"><b>为什么推荐</b><p>${esc(c.reason)}</p></div>` : ''}${kw.snippet ? `<div class="pptw-why plain"><b>命中原文</b><p>${marked(kw.snippet, kw)}</p></div>` : ''}<dl><dt>文件</dt><dd>${esc(ref.name || c.name)}</dd><dt>目录</dt><dd>${esc(dir)}</dd></dl>${image ? '' : '<p class="pptw-hint">预览按原稿版式绘制（不是截图），图表与特殊字体可能有出入，以打开原稿为准。</p>'}</div><div class="pptw-detail-actions"><button type="button" class="pptw-btn pri" data-ppt="open" data-id="${esc(c.id)}">打开到第 ${esc(pageNo)} 页</button><div class="pptw-row"><button type="button" class="pptw-btn sec" data-ppt="copy" data-id="${esc(c.id)}">复制到当前 PPT</button><button type="button" class="pptw-btn sec" data-ppt="to-make" data-id="${esc(c.id)}">以此页去做页</button></div><button type="button" class="pptw-btn ghost" data-ppt="show-folder" data-id="${esc(c.id)}">所在文件夹</button></div>`;
  }
  function zoom(id) {
    const box = page.querySelector('[data-ppt-zoom]'), c = id && (allItems().find(x => x.id === id) || traceItems().find(x => x.id === id));
    box.hidden = !c; if (!c) { box.innerHTML = ''; return; }
    const ref = c.ref || c;
    box.innerHTML = zoomCardHtml({ id: c.id, name: ref.name || c.name || '', pageNo: ref.page ?? c.page, inner: previewHtml(c, '大图'), drawn: !fileUrl(thumbOf(c)), esc });
    box.querySelector('[data-ppt="zoom-close"]')?.focus();
  }
  async function keywordSearch(query) {
    keywordState = 'loading'; keywordError = ''; candidates = []; drawResults();
    try {
      const r = await call('ppt-search', { query, folder: folder() });
      candidates = r.candidates || []; keywordState = 'done';
      if (!ai) notice(`${candidates.length} 页关键词命中，只按文字匹配。想让 AI 读页核对，点「AI 找页」。${r.errors?.length ? ' 部分查询失败：' + r.errors.map(e => e.message).join('；') : ''}${r.truncated ? ' 结果有截断，可缩小关键词范围。' : ''}`);
    } catch (error) { keywordState = 'error'; keywordError = error.message; if (!ai) notice(error.message); }
    drawResults();
  }
  // 默认（回车 /「AI 找页」）：AI 检索 + 关键词即时命中同时跑；「只搜关键词」只跑后者。
  async function search(withAgent) {
    if (!status?.available || !status.pages) { notice(status?.indexing?.state === 'indexing' ? '素材索引正在建立，请完成后再检索。' : '还没有素材索引，请先点「选择素材文件夹…」，选完会自动建立索引。'); return; }
    if (searching) return; const query = page.querySelector('[data-ppt-query]').value.trim(); if (!query) { notice('先输入要找的内容，例如“讲清 SRS 信道估计原理的那页”。'); return; }
    if (withAgent && ai?.state === 'running') { notice('上一轮 AI 还在找，完成后再发起新的；关键词检索不受影响，可点「只搜关键词」。'); return; }
    searching = true; page.querySelector('[data-ppt-search]').disabled = true; lastQuery = query; searched = true;
    const report = page.querySelector('[data-ppt-report]'); report.hidden = true; report.open = false; report.querySelector('.pptw-report-body').textContent = '';
    aiItems = []; selectedId = ''; userPicked = false; resetPreviews();
    if (!withAgent && ai?.state !== 'running') ai = null;
    mode(false); notice('');
    try {
      if (withAgent) {
        ai = { query, state: 'running', startedAt: Date.now(), chat: { state: 'queued' }, trace: null };
        drawResults();
        const asking = call('ppt-ask', { question: folder() ? `${query}\n本次只找素材目录「${folder()}」中的页面。` : query })
          .then(r => { chatId = r.item.id; ai.chatId = chatId; poll(); })
          .catch(error => { ai.state = 'error'; ai.error = error.message; ai.endedAt = Date.now(); drawResults(); });
        await Promise.all([keywordSearch(query), asking]);
      } else await keywordSearch(query);
    } finally { searching = false; page.querySelector('[data-ppt-search]').disabled = false; }
  }
  const PHASES = [['识别文字', '找出文字框与位置'], ['CodeAgent 看图修正', '核对文字、位置与公式'], ['生成可编辑 PPT', '装配文本框与贴图'], ['完成', '在 PowerPoint 中对照原图复核']];
  const PHASE_OF = { seeding: 0, running: 0, waiting_agent: 1, building: 2, done: 3 };
  // 停下来等用户操作的状态：不再轮询，也允许换一张图重新开始（needs_component = 识别组件要先更新，r54）。
  const TERMINAL = ['done', 'error', 'needs_component'];
  function step(n, failed = false) { const panel = page.querySelector('[data-ppt-convert-panel]'); panel.dataset.step = String(n); panel.toggleAttribute('data-failed', failed); }
  function renderConversion(job) {
    lastConversionJob = job;
    page.querySelector('[data-ppt-conversion]').dataset.jobId = job.id;
    conversionId = job.id; const r = job.result, preview = fileUrl(r?.preview || job.seed?.preview), reviews = r?.reviewItems || job.seed?.reviewItems || [];
    const running = !TERMINAL.includes(job.state), phase = PHASE_OF[job.state] ?? 0;
    step(job.state === 'done' ? 3 : 2, job.state === 'error');
    const recovery = job.needsOutputCheck ? '<p class="pptw-conv-note">本次可能已有部分产物。请先检查目录，再决定是否重试。</p><button type="button" class="pptw-btn sec" data-ppt="conversion-workdir">打开产物目录</button>' : '';
    const retryLabel = job.needsOutputCheck ? '已检查产物，让 CodeAgent 重试' : '让 CodeAgent 重试';
    // 识别组件过旧（r54）：开工前或装配时发现，都只给一个【一键更新】；更新完自动接着做，不再给两个必然失败的重试按钮。
    const component = ['needs_component', 'updating'].includes(job.state), updating = job.state === 'updating';
    const componentActions = component ? `<button type="button" class="pptw-btn pri" data-ppt="conversion-update-component"${updating ? ' disabled' : ''}>${updating ? `正在更新${job.progress ? ' ' + Number(job.progress) + '%' : '…'}` : job.resume === 'build' ? '一键更新并继续' : '一键更新'}</button>` : '';
    const doctorUpgrade = job.needsDoctorUpgrade ? '<button type="button" class="pptw-btn pri" data-ppt="doctor-install">一键升级 Doctor（公司内源）</button>' + sourceView.slotHtml('ppt-doctor', 'span') : '';
    // 等 CodeAgent 看图修正时（公司模型下可能十几分钟）：显示已等时长，给「不等了，先用 OCR 初稿装配」与「停止」，不把用户锁在这一张上（2026-11-28 黄区实测）。
    const waiting = job.state === 'waiting_agent';
    const waitedSec = waiting && job.askedAt ? Math.max(0, Math.round((Date.now() - job.askedAt) / 1000)) : 0;
    const waitNote = waiting && job.askedAt ? `<span data-ppt-agent-waited>已等 ${waitedSec >= 60 ? Math.floor(waitedSec / 60) + ' 分 ' : ''}${waitedSec % 60} 秒</span>` : '';
    const waitActions = waiting ? '<button type="button" class="pptw-btn pri" data-ppt="conversion-fallback">不等了，导出纯文字识别版 PPT</button><button type="button" class="pptw-btn sec" data-ppt="conversion-stop">停止 CodeAgent</button>' : '';
    const backstageBtn = (job && job.state && job.state !== 'idle') ? backstage.backstageButtonHtml({ sessionId: job.sessionId || '', from: 'ppt-imgtext' }) : '';
    const doneActions = r ? '<button type="button" class="pptw-btn pri" data-ppt="conversion-open">打开 PPT</button><button type="button" class="pptw-btn sec" data-ppt="conversion-show-file">打开所在文件夹</button>' : '';
    const componentNote = component ? `${sourceView.slotHtml('ppt-ocr', 'span')}<span>只更新 PPT Doctor 的识别组件，不改动 Doctor 本体和素材库；更新完自动继续这张图${job.resume === 'build' ? '（沿用 CodeAgent 已提交的修正）' : ''}。</span>${updating ? require('./download-progress-view').html({ ...(job.download || {}), phase: job.download?.phase || 'connecting', message: job.download?.phase === 'downloading' ? '' : job.step, startedAt: job.updateStartedAt || 0 }, { title: '更新识别组件' }) : ''}` : '';
    // 主区：画面 + 当前状态 + 可用操作。AI 处理中画面底部才有流光（只用于 AI 思考中）。
    page.querySelector('[data-ppt-conversion]').innerHTML = `<div class="pptw-conv-main" data-conversion-state="${esc(job.state)}"><div class="pptw-conv-stage${running && !updating ? ' pptw-thinking' : ''}">${preview ? `<img class="pptw-conversion-preview" src="${esc(preview)}" alt="图片转字近似预览">` : '<span class="pptw-empty">识别完成后在这里显示预览</span>'}</div><div class="pptw-conv-status"><b class="${job.state === 'error' ? 'is-error' : ''}">${esc(job.error || job.step || job.state)}</b>${waitNote}${r ? `<span>已生成可编辑PPT · ${esc(r.mode === 'image_fallback' ? '纯文字识别版（尚未经 AI 看图核对）' : 'AI 已看图核对修正')} · 预览为近似效果，需在PowerPoint中复核。</span>${r.pixel_gate?.passed === false ? '<span class="is-warn">质量检查尚未通过，请核对右侧复核项。</span>' : ''}` : ''}${componentNote}</div><div class="pptw-conv-actions">${doneActions}${waitActions}${backstageBtn}${componentActions}${doctorUpgrade}${recovery}${job.state === 'error' && job.seed && !job.needsDoctorUpgrade ?`<button type="button" class="pptw-btn ${job.needsOutputCheck ? 'sec' : 'pri'}" data-ppt="conversion-retry">${retryLabel}</button><button type="button" class="pptw-btn sec" data-ppt="conversion-fallback">${job.needsOutputCheck ? '已检查产物，导出纯文字识别版 PPT' : '导出纯文字识别版 PPT'}</button>` : ''}</div></div>`;
    void sourceView.fill(page.querySelector('[data-ppt-conversion]'), { ipcRenderer });
    // 右栏：有复核项时列复核项，否则按真实状态画处理进展（不编造时间和百分比）。
    const items = reviews.map(item => esc(typeof item === 'string' ? item : item.message || item.reason || '请对照原图检查本页文字和位置'));
    page.querySelector('[data-ppt-conv-side]').innerHTML = items.length
      ? `<h3>复核项<span class="pptw-tag amber">${items.length} 项待看</span></h3><ul class="pptw-reviews">${items.map(t => `<li><i aria-hidden="true">!</i><span>${t}</span></li>`).join('')}</ul>`
      : component
        ? `<h3>需要更新识别组件</h3><p>增强转字（CodeAgent 看图修正后装配可编辑 PPT）要用新版识别组件。这台电脑上的识别组件${job.component?.installed === false ? '还没装' : job.component?.version ? ' v' + esc(job.component.version) + ' 版本较旧' : '版本较旧'}。</p><p>点【${job.resume === 'build' ? '一键更新并继续' : '一键更新'}】后 Hub 从公司内源自动下载、逐个文件校验后换上，完成后自动继续这张图，不用重新选图。</p>${job.error ? `<p class="is-error">${esc(job.error)}</p>` : ''}`
      : job.state === 'error'
        ? `<h3>没有完成</h3><p>${esc(job.error || '这一步没有完成')}</p>`
        : `<h3>处理进展${running ? '<span class="pptw-dots" aria-hidden="true"><i></i><i></i><i></i></span>' : ''}</h3><ol class="pptw-phases">${PHASES.map(([t, d], k) => `<li class="${k < phase || job.state === 'done' ? 'done' : k === phase ? 'now' : ''}"><b>${t}</b><small>${k === phase && running ? esc(job.step || d) : d}</small></li>`).join('')}</ol>`;
  }
  async function convert(imagePath) {
    if (!imagePath) throw new Error('图片路径无法读取，请点「选择图片」');
    return startConversion('ppt-imgtext-start', { imagePath });
  }
  async function startConversion(channel, args) {
    if (converting || conversionId) throw new Error('当前图片仍在处理，请等本轮完成');
    converting = true; mode(true); step(2); page.querySelector('[data-ppt-conversion]').textContent = '正在识别图片文字和布局，通常数十秒…';
    try { const job = await call(channel, args); renderConversion(job); if (TERMINAL.includes(job.state)) conversionId = null; poll(); }
    catch (error) { page.querySelector('[data-ppt-conversion]').textContent = error.message; throw error; }
    finally { converting = false; }
  }
  function poll() {
    clearTimeout(timer); if (!page || page.hidden) return;
    timer = setTimeout(async () => {
      try {
        if (conversionId) { const r = await call('ppt-imgtext-status', { jobId: conversionId }); renderConversion(r.job); if (TERMINAL.includes(r.job.state)) conversionId = null; }
        if (chatId) {
          const r = await call('ppt-page-state', { chatId }); renderStatus(r.ppt);
          if (ai && ai.chatId === chatId) { ai.chat = r.chat || ai.chat; ai.trace = r.trace || ai.trace; ai.phase = require('./wait-progress').assistantChatPhase(r.chat); } // 排队 / 准备中用公共等待文案（renderer/wait-progress.js）
          if (r.chat?.state === 'done') {
            aiItems = (r.chat.pptResults || []).map(x => ({ ...x, ref: { name: x.name, path: x.path, page: x.page } })); if (!userPicked) selectedId = aiItems[0]?.id || selectedId;
            if (ai) { ai.state = 'done'; ai.endedAt = Date.now(); ai.report = !!r.chat.a; }
            if (r.chat.a) showReport(r.chat.a, false);
            chatId = null;
          } else if (r.chat?.state === 'error') { if (ai) { ai.state = 'error'; ai.error = r.chat.error || '助理检索未完成，请重试'; ai.endedAt = Date.now(); } chatId = null; }
          else if (!r.chat && ++missingPolls >= 4) { if (ai) { ai.state = 'error'; ai.error = '找不到这次 AI 检索的记录（可能已被清理），请再找一次'; ai.endedAt = Date.now(); } chatId = null; }
          if (r.chat) missingPolls = 0;
          // 每 1.5 秒轮询一次，但只有 AI 真的有新进展才重画结果区（避免整列重建打断点选、收起下拉框）；用时数字原地更新。
          const sig = ai ? JSON.stringify([ai.state, r.chat?.state, r.chat?.sessionId, !!r.chat?.answeringAt, ai.phase?.label, ai.trace?.events?.length || 0, r.chat?.pendingAction?.id || '', r.chat?.toolStep || '']) : '';
          if (sig !== aiSignature) { aiSignature = sig; drawResults(); }
          else if (ai) { const el = page.querySelector('[data-ppt-elapsed]'); if (el) el.textContent = seconds(Date.now() - ai.startedAt); }
        }
        if (status?.indexing?.state === 'indexing') renderStatus((await call('ppt-page-state')).ppt);
      } catch (error) { notice(error.message); }
      if (conversionId || chatId || status?.indexing?.state === 'indexing') poll();
    }, 1500);
  }
  async function action(name, button) {
    if (['work-dir', 'work-dir-save', 'work-dir-reset'].includes(name)) {
      const error = page.querySelector('[data-ppt-work-dir-error]'); error.textContent = ''; button.disabled = true;
      try {
        const r = await call(name === 'work-dir' ? 'ppt-pick-work-dir' : name === 'work-dir-save' ? 'ppt-set-work-dir' : 'ppt-reset-work-dir',
          { path: page.querySelector('[data-ppt-work-input]').value });
        if (!r.canceled) { delete page.querySelector('[data-ppt-work-input]').dataset.loaded; renderStatus(r.ppt); notice('PPT 工作目录已保存，新任务起生效'); }
      } catch (e) { error.textContent = e.message; }
      finally { button.disabled = false; }
      return;
    }
    if (name === 'select') { selectedId = button.dataset.id; userPicked = true; drawResults(); return; }
    if (name === 'search-mode' || name === 'convert-mode') { mode(name === 'convert-mode'); return; }
    if (name === 'lookup') {
      const picked = await call('ppt-pick-image'); if (picked.canceled) return;
      button.disabled = true; notice('正在识别截图文字并查找原稿，通常数十秒。');
      try { const r = await call('ppt-lookup-frame', { imagePath: picked.imagePath, limit: 10 }); if (ai?.state !== 'running') ai = null; aiItems = []; lastQuery = ''; results(r.candidates || []); notice(r.coverage + (r.errors?.length ? '；部分索引未完成：' + r.errors.map(e => e.message).join('；') : '')); }
      finally { button.disabled = false; } return;
    }
    if (name === 'refresh') return renderStatus((await call('ppt-status')).ppt);
    if (name === 'ask' || name === 'ai-retry') return search(true);
    // 读过外部内容、动作被拒后没有自动交给会话（C32）：用户确认后重问一次，直接走会话；失败时按钮回到可点的「重试交给会话」并写明原因。
    if (name === 'ai-handoff') {
      const id = ai?.chatId; if (!id || !ai.chat?.handoffConfirm) return;
      button.disabled = true; button.textContent = '正在交给会话…';
      try {
        const r = await call('handoff-chat', { id });
        chatId = r.item.id; ai = { query: ai.query, state: 'running', startedAt: Date.now(), chat: r.item, trace: null, chatId };
        aiSignature = ''; drawResults(); poll();
      } catch (error) { button.disabled = false; button.textContent = '重试交给会话'; notice(`没有交给会话：${error.message}。可以点「重试交给会话」再试`); }
      return;
    }
    if (name === 'action-ok' || name === 'action-no') {
      const id = ai?.chatId; if (!id) return;
      button.disabled = true; button.textContent = name === 'action-ok' ? '执行中…' : '已取消';
      for (const b of page.querySelectorAll('[data-ppt="action-ok"],[data-ppt="action-no"]')) b.disabled = true;
      try { await call('confirm-action', { chatId: id, actionId: button.dataset.id, ok: name === 'action-ok' }); }
      catch (error) { notice(error.message); }
      if (ai?.chat?.pendingAction?.id === button.dataset.id) ai.chat = { ...ai.chat, pendingAction: null };
      aiSignature = ''; drawResults(); return;
    }
    if (name === 'revert-runtime') { try { await call('revert-runtime', { feature: ai?.chat?.runtimeFeature || 'pptFind' }); notice('已改回：下次先用接口 + 工具'); } catch (error) { notice(error.message); } return; }
    if (name === 'ai-session') { const id = ai?.chat?.sessionId; if (!id) return; if (!hasSession(id)) { notice('这次的会话已经关闭，没有可回看的记录；再找一次会开新的会话。'); return; } close(); return openSession?.(id); }
    if (name === 'keyword') return search(false);
    if (name === 'example') { const q = page.querySelector('[data-ppt-query]'); q.value = button.dataset.q || ''; q.focus(); return search(true); }
    if (name === 'open-report') { const report = page.querySelector('[data-ppt-report]'); report.hidden = false; report.open = true; report.scrollIntoView({ block: 'nearest' }); return; }
    if (name === 'show-folder') return call('ppt-show-folder', { id: button.dataset.id });
    if (name === 'convert-page') return startConversion('ppt-convert-page', { id: button.dataset.id });
    if (name === 'copy') {
      button.disabled = true; notice('正在复制到当前 PPT 的当前页后，通常数秒；不会自动保存。');
      try { const r = await call('ppt-copy', { id: button.dataset.id }); notice(`已复制到「${r.target}」第${r.page}页，请在目标 PPT 中检查并保存。`); }
      finally { button.disabled = false; } return;
    }
    if (name === 'to-make') {
      if (make?.isBusy?.()) {
        notice('AI 做页正在进行中，请等当前页面完成、失败或停止后再「以此页去做页」。');
        return;
      }
      const c = allItems().find(x => x.id === button.dataset.id);
      if (!c) return;
      const ref = c.ref || c, pageNo = ref.page ?? c.page, title = ref.name || c.name || '';
      button.disabled = true;
      try {
        let brief = String(c.snippet || '');
        try { const d = await call('ppt-page-detail', { id: c.id }); if (d?.page?.text) brief = String(d.page.text); } catch { /* 使用现有摘要 */ }
        if (!brief && c.reason) brief = String(c.reason);
        tab('make', { skipMakeShow: true });
        if (typeof make?.openWithBrief === 'function') {
          await make.openWithBrief({
            brief: brief.slice(0, 1200),
            title,
            sourceLabel: `找页：${title} 第 ${pageNo} 页`,
            refId: c.id,
            thumbnail: thumbOf(c) || '',
            previewChannel: 'ppt-preview',
            svg: previews.get(c.id)?.svg || '',
            scene: previews.get(c.id)?.scene || null,
          });
        }
      } finally { button.disabled = false; }
      return;
    }
    if (name === 'zoom') { zoom(button.dataset.id); return; }
    if (name === 'zoom-close') { zoom(''); return; }
    if (name === 'open') {
      if (button.closest('[data-ppt-zoom]')) zoom(''); // 关掉浮层，让下面的进度提示看得见
      button.disabled = true; notice('正在打开原稿并定位页码，首次启动 PowerPoint 可能需要约一分钟。');
      try { const r = await call('ppt-open', { id: button.dataset.id }); notice(r.pageFocused === false ? `已打开文件，请手动查看第${r.page}页；当前环境未能自动跳页。` : `已打开到第${r.page}页。`); }
      finally { button.disabled = false; }
      return;
    }
    if (name === 'image') { const r = await call('ppt-pick-image'); if (!r.canceled) await convert(r.imagePath); return; }
    if (name === 'conversion-open') {
      button.disabled = true;
      try {
        const r = await call('ppt-imgtext-open', { jobId: lastConversionId() });
        const fname = r?.path ? String(r.path).split(/[\\/]/).pop() : '可编辑 PPT';
        notice(`已请求系统打开「${fname}」；若 PowerPoint 以管理员权限运行导致窗口未弹出，请点右侧「打开所在文件夹」直接双击打开。`);
      } finally { button.disabled = false; }
      return;
    }
    if (name === 'conversion-show-file') {
      button.disabled = true;
      try {
        await call('ppt-imgtext-show-file', { jobId: lastConversionId() });
        notice('已在文件资源管理器中定位可编辑 PPT，双击即可打开。');
      } finally { button.disabled = false; }
      return;
    }
    if (name === 'conversion-workdir') return call('ppt-imgtext-workdir', { jobId: lastConversionId() });
    if (name === 'doctor-install') {
      button.disabled = true; notice('正在下载并安装 PPT Doctor，可能需要几分钟，不会动原来的安装。');
      // r59：统一进度条（进度、速度、剩余时间、来源），放在提示行下面，切页签也看得到。
      // 解压校验最多约 3 分钟没有新进度：每秒重画一次「已用 X 秒」，看得出没卡住（2026-12-02）。
      const startedAt = Date.now(); let last = null;
      const bar = state => { last = state; const host = page && page.querySelector('[data-ppt-dlp]'); if (host) host.innerHTML = state ? require('./download-progress-view').html({ ...state, startedAt, message: state.phase === 'downloading' ? '' : state.message }, { title: '安装 PPT Doctor' }) : ''; };
      const ticker = setInterval(() => { if (last && last.phase !== 'done') bar(last); }, 1000);
      const progress = (_event, state) => { if (!state) return; bar(state); };
      bar({ phase: 'connecting' });
      ipcRenderer.on('components:doctor-state', progress);
      let ok = false;
      try {
        const r = await ipcRenderer.invoke('components:doctor-install');
        if (!r?.ok) { notice(r?.error || '安装未完成，可以重试'); button.textContent = '重试安装 Doctor'; return; }
        ok = true; bar({ ...(r.state || {}), phase: 'done', message: r.state?.message || 'PPT Doctor 已安装' }); notice('');
        const status = await call('ppt-status'); if (status?.ppt) renderStatus(status.ppt);
      } finally {
        clearInterval(ticker); ipcRenderer.removeListener('components:doctor-state', progress); button.disabled = false;
        if (ok) setTimeout(() => bar(null), 6000); else bar(null);
      }
      return;
    }
    if (name === 'conversion-update-component') { button.disabled = true; const r = await call('ppt-imgtext-update-component', { jobId: lastConversionId() }); renderConversion(r); poll(); return; }
    if (name === 'conversion-stop') { button.disabled = true; const r = await call('ppt-imgtext-stop', { jobId: lastConversionId() }); renderConversion(r); poll(); return; }
    if (name === 'conversion-retry' || name === 'conversion-fallback') {
      const jobId = lastConversionId();
      // 失败时也按后台的真实状态重画（例如装配时发现识别组件过旧，任务已转成「需要更新」），不留着点过的旧按钮。
      try { const r = await call(name === 'conversion-retry' ? 'ppt-imgtext-retry' : 'ppt-imgtext-fallback', { jobId }); renderConversion(r); }
      catch (error) { const s = await call('ppt-imgtext-status', { jobId }).catch(() => null); if (s?.job) renderConversion(s.job); throw error; }
      poll(); return;
    }
    const channels = { folders: 'ppt-pick-folders', index: 'ppt-index', doctor: 'ppt-pick-doctor', 'pick-index': 'ppt-pick-index' };
    if (channels[name]) { const r = await call(channels[name]); if (r?.ppt) renderStatus(r.ppt); poll(); }
  }
  const openPptLane = (lane, featureAgent) => async sessionId => (await call('open-session', { sessionId: sessionId || '', lane, featureAgent }))?.sessionId || '';
  backstage.registerBackstageSource('ppt', {
    label: 'PPT',
    // 只认这次点的会话就是找页会话时的报错（做页另有来源 ppt-make），免得拿上一轮找页的错误去诊断当前做页。
    diagnose: sessionId => ({ error: ai?.state === 'error' && ai.chat?.sessionId === sessionId ? (ai.error || '助理检索未完成') : '', area: 'codeagent' }),
    emptyText: '这次还没有后台会话：让 AI 找页或做页时才会起会话。',
    closedText: '这次的会话已经关闭，没有可看的后台；再找一次会开新的会话。',
    reopen: () => open(),
    recreate: openPptLane('ppt', 'ppt'),
  });
  backstage.registerBackstageSource('ppt-make', {
    label: 'PPT 做页',
    emptyText: '这次做页还没有后台会话：开始生成时才会起会话。',
    closedText: '这次做页的会话已经关闭；重新生成会开新的会话。',
    reopen: async () => { await open(); tab('make'); },
    recreate: openPptLane('pptMake', 'pptMake'),
    diagnose: sessionId => make?.diagnose?.(sessionId) || {},
  });
  backstage.registerBackstageSource('ppt-imgtext', {
    label: 'PPT 图片转可编辑',
    emptyText: '这次图片转可编辑还没有后台会话：进入 AI 看图修正后才会起会话。',
    closedText: '这次图片转可编辑的会话已经关闭；重新发起修正会开新的会话。',
    reopen: async () => { await open(); tab('find'); mode(true); },
    recreate: openPptLane('pptImgtext', 'pptImgtext'),
    diagnose: sessionId => (lastConversionJob?.state === 'error' && lastConversionJob.sessionId === sessionId ? { error: lastConversionJob.error || '图片转可编辑未完成', area: 'codeagent' } : {}),
  });
  function lastConversionId() { return page.querySelector('[data-ppt-conversion]').dataset.jobId; }
  async function open() {
    build(); closeOtherPanels();
    for (const name of ['__companyAssistantHide', '__companyMeetingHide', '__companyForumHide', '__companyAttendanceHide', '__companyW3Hide', '__profileHide', '__assistantHide', '__cloudHide', '__wirelessHide', '__rulesHide', '__writingHide', '__xresearchHide', '__studyHide', '__ranHide']) window[name]?.();
    if (page.dataset.tab === 'materials') void materials.show();
    if (page.dataset.tab === 'make') void make.show();
    if (page.dataset.tab === 'map') void libraryMap.show();
    page.hidden = false; document.body.classList.add('company-ppt-page-open'); nav()?.classList.add('active'); window.setShellNavActive?.('company-ppt'); place(); window.addEventListener('resize', place);
    try { renderStatus((await call('ppt-status')).ppt); poll(); } catch (error) { notice(error.message); }
  }
  function close() { if (!page) return; zoom(''); materials?.hide(); make?.hide(); libraryMap?.hide(); page.hidden = true; document.body.classList.remove('company-ppt-page-open'); nav()?.classList.remove('active'); clearTimeout(timer); window.removeEventListener('resize', place); }
  nav(); document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button:not(#btn-company-ppt)')) close(); });
  return { open, close, isOpen: () => !!page && !page.hidden, tab: name => { build(); tab(name); } };
}
module.exports = { createCompanyPptPage, zoomCardHtml };
