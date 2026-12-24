"use strict";
const { formatBeijingDateTime } = require("../core/beijing-time");
function createMemoryPanel({
  document,
  ipcRenderer,
  escapeHtml: esc,
  getActiveSessionInfo,
  openSession,
}) {
  let page,
    tab = "context",
    data = null,
    sid = null,
    file = null,
    preview = "",
    previewNote = "",
    previewLabel = "",
    contextSelectionKey = null,
    error = "",
    busy = false,
    epoch = 0,
    timer,
    query = "",
    scanned = [],
    scanNote = "",
    catalogData = null,
    projectId = "",
    loading = false,
    loadedKey = "",
    visibleFiles = 200,
    refreshTimer,
    refreshAgain = false,
    previewEpoch = 0,
    sourcePreview = "";
  const fmt = (n) => (n ? formatBeijingDateTime(n, { seconds: false }) : "—");
  const badge = (s) => `<span class="mp-badge">${esc(s)}</span>`;
  const button = (text, action, cls = "") =>
    `<button class="mp-btn ${cls}" data-action-mp="${action}">${text}</button>`;
  async function call(name, args = {}) {
    const r = await ipcRenderer.invoke("memory:" + name, args);
    if (!r?.ok) throw new Error(r?.error || "读取失败");
    return r.data;
  }
  function position() {
    const r = document.getElementById("scene-rail")?.getBoundingClientRect();
    if (page && r) {
      const sessionEdge = document.getElementById("session-sidebar")?.getBoundingClientRect().left;
      page.style.left = (sessionEdge ?? r.right) + "px";
      page.style.top = r.top + "px";
    }
  }
  function fail(e) {
    error = e.message || String(e);
    render();
  }
  async function read(p, paint = true) {
    const version = epoch, request = ++previewEpoch;
    file = p;
    previewLabel = "";
    previewNote = tab === 'context' ? '当前磁盘内容；加载事件没有保留当时正文，不能视为注入快照。' : '';
    preview = "读取中…";
    if (paint) render();
    const r = await ipcRenderer.invoke("read-file", p);
    if (file !== p || version !== epoch || request !== previewEpoch || page.hidden) return;
    preview = r?.error ? "读取失败：" + r.error : String(r?.content || "");
    if (paint) render();
  }
  function resetPreview() { file = null; preview = ""; previewNote = ""; previewLabel = ""; contextSelectionKey = null; sourcePreview = ""; previewEpoch++; }
  function contextEntries() {
    return [...(data?.nativeEntries || []), ...(data?.receipts || []).map(r => ({ ...r, key: 'hub:' + r.id, label: r.label || 'DREAM_INDEX.md', status: '已发送' }))];
  }
  async function selectContextEntry(entry, paint = true) {
    contextSelectionKey = entry.key;
    if (entry.snapshot === false) return read(entry.path, paint);
    previewEpoch++; file = entry.path; preview = entry.content; previewLabel = entry.label;
    previewNote = entry.source === 'native' ? '原生记录中的注入正文快照；下方路径为原始记录位置。' : '本次确认发送的正文快照。';
    if (paint) render();
  }
  function scope() { return { projectId }; }
  async function refresh(force = false) {
    const version = ++epoch, requestedTab = tab;
    sid = getActiveSessionInfo()?.id || null;
    const requestedSession = sid;
    const valid = () => version === epoch && !page.hidden && requestedTab === tab
      && (requestedTab !== 'context' || (getActiveSessionInfo()?.id || null) === requestedSession);
    const key = `${tab}:${tab === 'context' ? sid : projectId}`;
    error = ""; loading = true;
    if (loadedKey !== key) { data = null; loadedKey = key; }
    render();
    try {
      if (tab === "context") {
        if (sid) {
          const result = await call("context", {sessionId:sid, refresh:force});
          if (!valid()) return;
          data = result;
          // Preview the immutable submitted snapshot, never today's disk contents.
          const entries = contextEntries(), chosen = entries.find(e => e.key === contextSelectionKey) || entries[0];
          if (chosen) await selectContextEntry(chosen, false);
          else resetPreview();
        }
      } else {
        const result = await call("library", {refresh:force});
        if (!valid()) return;
        catalogData = result;
        if (projectId && !result.projects.some(p => p.id === projectId)) projectId = "";
        data = result;
      }
    } catch (e) { if (valid()) error = e.message || String(e); }
    finally { if (valid()) { loading = false; render(); if (refreshAgain) { refreshAgain = false; scheduleRefresh(); } } }
  }
  function scheduleRefresh() {
    if (!page || page.hidden || refreshTimer) return;
    if (loading) { refreshAgain = true; return; }
    refreshTimer = setTimeout(() => { refreshTimer = null; void refresh(); }, 100);
  }
  function projectSelect() {
    return `<label class="mp-project-label">筛选项目<select id="mp-project" aria-label="项目"><option value="">全部项目与全局记忆</option>${(catalogData?.projects || []).map(p=>`<option value="${esc(p.id)}" ${p.id===projectId ? "selected" : ""}>${esc(p.label)} · ${esc(p.cwd)}</option>`).join("")}</select></label>`;
  }
  function fileRow(f) {
    return `<button class="mp-file ${file === f.path ? "active" : ""}" data-file="${esc(f.path)}" title="${esc(f.path)}"><span class="mp-file-name">${esc(f.label || f.path.split(/[\\/]/).pop())}</span><span class="mp-meta">${esc(f.owner || "")} ${badge(f.status || "可读取")}</span><span class="mp-file-path">${esc(f.path)}</span></button>`;
  }
  function previewPane() {
    return `<section class="mp-preview"><div class="mp-preview-head"><span>${esc(previewLabel || (file ? file.split(/[\\/]/).pop() : "内容预览"))}</span>${file ? button("打开所在位置", "folder") : ""}</div>${previewNote ? `<p class="mp-note">${esc(previewNote)}</p>` : ""}<pre class="mp-preview-content">${esc(preview || "选择文件查看内容")}</pre><div class="mp-path">${esc(file || "")}</div></section>`;
  }
  function context() {
    const entries = contextEntries();
    const nativeLocation = r => esc(r.evidence || `原生记录第 ${r.line} 行`);
    return `<div class="mp-pagehead"><div><h2>本会话的记忆注入记录</h2><p>${esc(data.session.title || "当前 session")} · ${esc(data.session.kind)}</p></div>${button("返回当前会话", "close")}</div><div class="mp-two"><section class="mp-card"><div class="mp-section-title">原生规则、记忆与 Hub 索引</div>${entries.map((r,i)=>`<button class="mp-file" data-receipt="${i}"><span class="mp-file-name">${esc(r.label)} ${badge(r.status)}</span><span class="mp-meta">${esc(fmt(r.sentAt))} · ${r.source === 'native' ? nativeLocation(r) : esc(r.version?.slice(0,8) || '')}</span></button>`).join("")}${!entries.length ? '<p class="mp-empty">尚未取得可展示的注入记录，并不表示本会话没有加载规则或记忆。</p>' : ""}</section>${previewPane()}</div>${(data.warnings || []).map(w=>`<p class="mp-note">${esc(w)}</p>`).join('')}${data.unconfirmed ? `<p class="mp-note">另有 ${data.unconfirmed} 条提交尚无发送确认，未计入已注入内容。</p>` : ""}<div class="mp-note">${esc(data.note)}</div>`;
  }
  function library() {
    const seen = new Set(), q = query.toLowerCase();
    const all = [...data.files, ...scanned].filter(f=>{
      const key = f.path.replace(/\\/g,"/").toLowerCase();
      if (seen.has(key)) return false; seen.add(key);
      return (!projectId || !f.projectIds?.length || f.projectIds.includes(projectId))
        && (f.label + " " + f.path).toLowerCase().includes(q);
    });
    const historical = all.filter(f=>f.rule?.state==='unchanged');
    const regular = all.filter(f=>f.rule?.state!=='unchanged');
    const shown = regular.slice(0, visibleFiles), groups = [...new Set(shown.map(f=>f.group))];
    const historyGroups = new Map();
    for(const f of historical.slice(0, visibleFiles)) {const k=(f.rule.source||'来源未知')+'\0'+f.rule.bodyDigest; if(!historyGroups.has(k))historyGroups.set(k,[]);historyGroups.get(k).push(f);}
    const historyHtml = historical.length ? `<details class="mp-history"><summary>历史规则副本 · ${historical.length} 份（默认折叠，文件仍保留）</summary>${[...historyGroups.values()].map(files=>`<details><summary>${esc(files[0].rule.source||'来源未知')} · ${files.length} 份</summary>${files.map(fileRow).join('')}</details>`).join('')}</details>` : '';
    const globalHtml = data.globalRules?.length ? `<details class="mp-note"><summary>全局规则 · ${data.globalRulesAligned?'正文一致':'正文有差异或入口缺失，请核对'}</summary><p>固定入口分别供各家 AI 读取；不会随会话复制，也不会自动覆盖差异。</p>${data.globalRules.map(f=>f.exists?fileRow({...f,label:f.kind,status:'固定入口'}):`<p>${esc(f.kind)}：入口缺失</p>`).join('')}</details>` : '';
    return `<div class="mp-pagehead"><div><h2>记忆文件库</h2><p>全局文件库 · ${all.length} 个文件 · 不依赖打开的会话</p>${projectSelect()}${scanNote ? `<p class="mp-muted">${esc(scanNote)}</p>` : ""}</div><div class="mp-actions"><button class="mp-btn" data-action-mp="scan" ${!projectId || busy ? "disabled" : ""}>扫描所选项目文档</button></div></div>${globalHtml}${data.warnings.length ? `<details class="mp-note"><summary>${data.warnings.length} 项读取问题，结果可能不完整</summary>${data.warnings.map(x=>`<p>${esc(x)}</p>`).join("")}</details>` : ""}<div class="mp-library"><section class="mp-tree"><input id="mp-search" placeholder="搜索文件名或路径" aria-label="搜索记忆文件" value="${esc(query)}">${groups.map(g=>`<div class="mp-section-title">${esc(g)}</div>${shown.filter(f=>f.group===g).map(fileRow).join("")}`).join("")}${historyHtml}${!all.length ? '<p class="mp-empty">没有匹配的文件</p>' : ""}${regular.length>shown.length || historical.length>visibleFiles ? button(`继续显示（剩余 ${regular.length-shown.length + Math.max(0,historical.length-visibleFiles)}）`,"more") : ""}</section>${previewPane()}</div><div class="mp-note">原生记忆保留原位。文件库中存在不代表已注入；以往整理出的项目记忆索引仍保留原位。</div>`;
  }
  function render() {
    if (!page || page.hidden) return;
    position();
    page.innerHTML = `<header class="mp-header"><div><span class="mp-eyebrow">AI HUB / MEMORY</span><h1>记忆</h1></div><div class="mp-actions"><span class="mp-muted">${esc(tab === "context" ? "当前 session" : "全局记忆")}</span>${button("刷新", "refresh")}${button("关闭", "close")}</div></header><nav class="mp-tabs" role="tablist">${[
      ["context", "当前上下文"],
      ["library", "记忆文件库"],
    ]
      .map(
        ([id, name]) =>
          `<button role="tab" aria-selected="${tab === id}" class="mp-tab ${tab === id ? "active" : ""}" data-tab="${id}">${name}</button>`,
      )
      .join(
        "",
      )}</nav><div class="mp-content" role="tabpanel">${error ? `<div class="mp-error" role="alert">${esc(error)}</div>` : ""}${loading ? '<div class="mp-loading" role="status">正在读取…</div>' : ""}${data ? { context, library }[tab]() : `<div class="mp-empty">${loading ? "" : tab === "context" ? "请先打开一个 session。群聊可点击成员头像进入对应 session，再查看当前上下文。" : "暂未发现记忆文件。"}</div>`}</div>`;
  }
  async function action(b) {
    const version = epoch;
    const valid = () => version === epoch && !page.hidden;
    if (b.dataset.tab) {
      tab = b.dataset.tab;
      resetPreview();
      return refresh();
    }
    if (b.dataset.file) return read(b.dataset.file);
    if (b.dataset.receipt !== undefined) {
      const r = contextEntries()[+b.dataset.receipt];
      return selectContextEntry(r);
    }
    switch (b.dataset.actionMp) {
      case "close":
        return close();
      case "refresh":
        if (tab !== 'context') resetPreview();
        return refresh(true);
      case "folder":
        if (file) await ipcRenderer.invoke("show-in-folder", file);
        return;
      case "more": visibleFiles += 200; return render();
      case "scan": {
        if (busy) return;
        busy = true; render();
        try {
          const result = await call("scan", scope());
          if (!valid()) return;
          scanned = result.files.map(f=>({...f, projectIds:[projectId]})); scanNote = result.note;
        } finally { busy = false; if (valid()) render(); }
        return render();
      }
    }
  }
  function build() {
    if (page) return;
    page = document.createElement("section");
    page.id = "memory-page";
    page.className = "mp-overlay";
    page.hidden = true;
    page.setAttribute("aria-label", "记忆");
    document.body.appendChild(page);
    page.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      const version = epoch;
      if (b) void action(b).catch(error => { if (version === epoch && !page.hidden) fail(error); });
    });
    page.addEventListener("change", (e) => {
      const el = e.target;
      if (el.id === "mp-project") {
        projectId = el.value; scanned = []; scanNote = ""; visibleFiles = 200;
        resetPreview(); void refresh(); return;
      }
    });
    page.addEventListener("input", (e) => {
      if (e.target.id === "mp-search") {
        const n = e.target.selectionStart;
        query = e.target.value; visibleFiles = 200;
        render();
        const i = page.querySelector("#mp-search");
        i.focus();
        i.setSelectionRange(n, n);
      }
    });
  }
  async function open(options = {}) {
    build();
    page.hidden = false;
    document.body.classList.add("memory-open");
    document
      .getElementById("btn-rail-memory")
      ?.setAttribute("aria-expanded", "true");
    tab = ['context', 'library'].includes(options.tab) ? options.tab
      : options.preserve ? (tab === 'context' ? 'library' : tab)
      : getActiveSessionInfo()?.id ? "context" : "library";
    resetPreview(); data = null;
    render();
    clearInterval(timer);
    timer = setInterval(() => {
      if (tab === "context" && (getActiveSessionInfo()?.id || null) !== sid) { resetPreview(); void refresh(); }
    }, 800);
    await refresh();
  }
  function close() {
    if (!page) return;
    page.hidden = true;
    epoch++; previewEpoch++;
    refreshAgain = false;
    clearTimeout(refreshTimer); refreshTimer = null;
    clearInterval(timer);
    document.body.classList.remove("memory-open");
    document
      .getElementById("btn-rail-memory")
      ?.setAttribute("aria-expanded", "false");
    window.hubWorkspaces?.panelClosed('memory');
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest('[data-action="open-memory"]')) {
      if (window.hubWorkspaces) { window.hubWorkspaces.open('resources', 'memory'); return; }
      if (page && !page.hidden) close();
      else void open().catch(fail);
    } else if (e.target.closest("#scene-rail button") && page && !page.hidden && !page.classList.contains('hw-embedded'))
      close();
  });
  const layerTookEscape = require('./escape-layer').watchEscapeLayers(document); // 关设置、主题浮层的那一下 Esc 不顺带关本页（#2987）
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !layerTookEscape()) close();
  });
  window.addEventListener("resize", position);
  ipcRenderer.on("memory:changed", () => {
    if (page && !page.hidden) scheduleRefresh();
  });
  return { open, close };
}
module.exports = { createMemoryPanel };
