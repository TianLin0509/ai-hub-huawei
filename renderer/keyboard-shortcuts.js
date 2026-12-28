const { supportsForkSession } = require('../core/session-capabilities.js');
const { compareSidebarPlacement } = require('./session-list-renderer.js');
const { isBlockingModalOpen, isElementOpen } = require('./modal-layer-guard.js');
const { isCodexOwnedTranscript, navigateCodexTranscript } = require('./terminal-input-controller');
const featureSearch = require('./feature-search.js');

function createKeyboardShortcuts({
  document,
  ipcRenderer,
  clipboard,
  sessions,
  terminalCache,
  getActiveSessionId,
  getCurrentFontSize,
  selectSession,
  escapeToHome,
  toggleSidebar,
  openTerminalSearch,
  openPreviewQuickOpen,
  setFontSize,
  closeSession,
  createWorkspaceSession,
  copyText,
  getRecentFiles,
  openFile,
  showMessage,
  // 统一搜索（renderer/unified-search.js，2026-12-11）：给了就由它接管 Ctrl+K，返回 true 表示已处理；没挂上时退回原命令面板。
  openUnifiedSearch,
}) {
  const createSession = kind => typeof createWorkspaceSession === 'function'
    ? createWorkspaceSession(kind)
    : ipcRenderer.invoke('create-session', kind);
  const closeSessionRequest = typeof closeSession === 'function'
    ? closeSession
    : sessionId => ipcRenderer.invoke('close-session', sessionId);
  function getSortedVisibleSessionIds() {
    return Array.from(sessions.values())
      .filter((session) => session && !session.hiddenFromSidebar && session.purpose !== 'xresearch-research')
      .sort(compareSidebarPlacement)
      .map(s => s.id);
  }

  function cycleSession(direction) {
    const ids = getSortedVisibleSessionIds();
    if (ids.length === 0) return;
    const activeSessionId = getActiveSessionId();
    const i = Math.max(0, ids.indexOf(activeSessionId));
    const next = (i + direction + ids.length) % ids.length;
    selectSession(ids[next]);
  }

  function jumpToSessionByIndex(idx) {
    const ids = getSortedVisibleSessionIds();
    if (idx < 0 || idx >= ids.length) return;
    selectSession(ids[idx]);
  }

  let shortcutNoticeTimer = null;

  function showShortcutNotice(message, level = 'info') {
    if (!document || typeof document.createElement !== 'function' || !document.body) return;
    let el = typeof document.getElementById === 'function'
      ? document.getElementById('hub-shortcut-notice')
      : null;
    if (!el) {
      el = document.createElement('div');
      el.id = 'hub-shortcut-notice';
      Object.assign(el.style, {
        position: 'fixed',
        left: '50%',
        bottom: '28px',
        transform: 'translateX(-50%)',
        zIndex: '100000',
        maxWidth: 'min(520px, 90vw)',
        padding: '10px 15px',
        borderRadius: '10px',
        color: '#f5f5f7',
        font: '13px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif',
        boxShadow: '0 8px 28px rgba(0,0,0,.35)',
        pointerEvents: 'none',
      });
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.background = level === 'error' ? 'rgba(184, 47, 47, .96)' : 'rgba(34, 34, 38, .96)';
    el.style.display = 'block';
    if (shortcutNoticeTimer) clearTimeout(shortcutNoticeTimer);
    shortcutNoticeTimer = setTimeout(() => { el.style.display = 'none'; }, 2600);
  }

  async function forkSession(sourceSessionId) {
    if (!sourceSessionId) {
      showShortcutNotice('请先打开一个 Claude Code、Codex、DeepSeek 或 CodeAgent 会话', 'error');
      return null;
    }
    const source = sessions.get(sourceSessionId);
    if (!supportsForkSession(source)) {
      showShortcutNotice('当前类型不支持分支，仅支持 Claude Code、Codex、DeepSeek 和 CodeAgent', 'error');
      return null;
    }

    showShortcutNotice('正在创建独立分支会话…');
    try {
      const result = await ipcRenderer.invoke('fork-session', {
        sourceSessionId,
        sourceTitle: source.title || '',
      });
      if (!result || result.ok !== true) {
        showShortcutNotice((result && result.message) || '分支创建失败', 'error');
        return result || null;
      }
      showShortcutNotice(`已创建：${result.session && result.session.title ? result.session.title : '分支会话'}`);
      return result;
    } catch (err) {
      showShortcutNotice(`分支创建失败：${err && err.message ? err.message : String(err)}`, 'error');
      return null;
    }
  }

  function forkActiveSession() {
    return forkSession(getActiveSessionId());
  }

  // 整页功能（助理、PPT、社区、账号、规则等）盖住会话时，作用在「当前会话」上的快捷键不生效：
  // 以前 Ctrl+W 会关掉被盖住看不见的会话，Ctrl+Shift+B 给它开分支，Ctrl+F 在它的终端里搜（2026-12-06 压测）。
  function fullPageOpen() {
    const body = typeof document !== 'undefined' && document && document.body;
    if (!body || !body.classList) return false;
    return [...body.classList].some(c => /-page-open$/.test(c) || ['rules-open', 'capabilities-open', 'hub-workspace-open', 'accounts-open'].includes(c));
  }

  function handleKeydown(e) {
    if (!(e.ctrlKey || e.metaKey)) return;
    const commandPaletteOpen = document && typeof document.getElementById === 'function'
      ? document.getElementById('hub-cmdk-overlay')
      : null;
    if (commandPaletteOpen && isElementOpen(commandPaletteOpen)
        && (e.key === 'k' || e.key === 'K') && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      closeCommandPalette();
      return;
    }
    if (isBlockingModalOpen(document, { exceptIds: ['preview-quick-open'] })) return;

    const target = e.target;
    const insideQuickOpen = !!(target && (
      target.id === 'preview-quick-open-input'
      || (typeof target.closest === 'function' && target.closest('#preview-quick-open'))
    ));

    // Ctrl+O 是 Hub 级“打开路径”命令，在 xterm helper textarea 和浮动输入框
    // 聚焦时也必须可用；仅 quick-open 自己的输入框保留原按键，避免重置查询。
    if (!e.shiftKey && !e.altKey && (e.key === 'o' || e.key === 'O')) {
      if (insideQuickOpen || typeof openPreviewQuickOpen !== 'function') return;
      e.preventDefault();
      openPreviewQuickOpen();
      return;
    }

    const insidePreviewInputLayer = !!(target && typeof target.closest === 'function'
      && target.closest('#preview-quick-open, #preview-find-bar'));
    if (insidePreviewInputLayer) return;

    // #3 命令面板：兑现启动页宣传的 Ctrl+K（原为死键）。再次按下切换关闭。
    if (!e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (typeof openUnifiedSearch === 'function') {
        let handled = false;
        try { handled = !!openUnifiedSearch(); } catch (err) { console.warn('[cmdk] 统一搜索没打开，退回命令面板：', err && err.message); }
        if (handled) return;
      }
      if (_cmdk && _cmdk.overlay.style.display === 'flex') closeCommandPalette();
      else openCommandPalette();
      return;
    }

    if (!e.shiftKey && e.altKey && e.key === 'Home') {
      e.preventDefault();
      escapeToHome();
      return;
    }

    if (!e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
      e.preventDefault();
      createSession('claude');
      return;
    }

    if (!e.shiftKey && !e.altKey && (e.key === 'w' || e.key === 'W')) {
      e.preventDefault();
      if (fullPageOpen()) return;
      const activeSessionId = getActiveSessionId();
      if (activeSessionId) void closeSessionRequest(activeSessionId);
      return;
    }

    if (!e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
      e.preventDefault();
      toggleSidebar();
      return;
    }

    if (e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B' || e.code === 'KeyB')) {
      e.preventDefault();
      if (fullPageOpen()) return;
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      void forkActiveSession();
      return;
    }
    // Ctrl+Shift+M：显示并固定 / 收起功能导航（#159，收起后一键找回）。与 Ctrl+Shift+B 同一口径：捕获阶段、终端与输入框聚焦时也生效。
    if (e.shiftKey && !e.altKey && (e.key === 'm' || e.key === 'M' || e.code === 'KeyM') && document?.hubNavigation) {
      e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      if (e.repeat) return; // 长按不反复切换
      document.hubNavigation.toggle();
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      if (fullPageOpen()) return;
      cycleSession(e.shiftKey ? -1 : 1);
      return;
    }

    if (!e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      if (fullPageOpen()) return;
      jumpToSessionByIndex(parseInt(e.key, 10) - 1);
      return;
    }

    if (!e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      if (fullPageOpen()) return;
      openTerminalSearch();
      return;
    }

    if (e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C' || e.code === 'KeyC')) {
      if (fullPageOpen()) return; // 整页上不复制被盖住的终端里的选区，交给页面自己的复制
      const cached = terminalCache.get(getActiveSessionId());
      const sel = cached && cached.terminal.getSelection();
      if (sel) {
        e.preventDefault();
        if (typeof copyText === 'function') void copyText(sel);
        else clipboard.writeText(sel);
      }
      return;
    }

    if (!e.shiftKey && !e.altKey && e.key === 'End') {
      if (fullPageOpen()) return;
      const c = terminalCache.get(getActiveSessionId());
      if (isCodexOwnedTranscript(sessions.get(getActiveSessionId()), c?.terminal)) {
        if (!e.defaultPrevented) navigateCodexTranscript(sessions.get(getActiveSessionId()), c.terminal, 'bottom');
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (c) c.terminal.scrollToBottom();
      return;
    }

    if (!e.shiftKey && !e.altKey && e.key === 'Home') {
      if (fullPageOpen()) return;
      const c = terminalCache.get(getActiveSessionId());
      if (isCodexOwnedTranscript(sessions.get(getActiveSessionId()), c?.terminal)) {
        if (!e.defaultPrevented) navigateCodexTranscript(sessions.get(getActiveSessionId()), c.terminal, 'top');
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (c) c.terminal.scrollToTop();
      return;
    }

    if (!e.shiftKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (fullPageOpen()) return;
      if (e.defaultPrevented) return;
      const c = terminalCache.get(getActiveSessionId());
      if (!c || !c._minimap) return;
      const moved = e.key === 'ArrowUp' ? c._minimap.navPrev() : c._minimap.navNext();
      if (moved) e.preventDefault();
      return;
    }

    if (!e.shiftKey && !e.altKey && (e.key === '=' || e.key === '+')) {
      e.preventDefault(); setFontSize(getCurrentFontSize() + 1); return;
    }
    if (!e.shiftKey && !e.altKey && e.key === '-') {
      e.preventDefault(); setFontSize(getCurrentFontSize() - 1); return;
    }
    if (!e.shiftKey && !e.altKey && e.key === '0') {
      e.preventDefault(); setFontSize(16);
    }
  }

  // ===== #3 命令面板 (Cmd+K) =====
  // 居中 overlay：对当前会话标题模糊匹配跳转 + 新建各类会话 / 切侧栏 / 回主界面。
  // 2026-11-20 起还搜功能入口和设置项（core/help-ask/feature-index.json，与设置弹窗的搜索框同一份）和当前会话最近预览的文件。
  // 键盘优先（↑↓ 选择、Enter 执行、Esc/点遮罩 关）。数据与回调全部复用已注入的
  // sessions / selectSession / ipcRenderer / toggleSidebar / escapeToHome，
  // DOM 与样式动态创建——不依赖 index.html / renderer.js / CSS 文件改动。
  let _cmdk = null;       // { overlay, input, list }
  let _cmdkItems = [];    // 过滤后条目 [{label, sub, run}]
  let _cmdkSel = 0;

  function _cmdkEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function _cmdkEnsureStyle() {
    if (document.getElementById('hub-cmdk-style')) return;
    const css = [
      // 2026-08-26：原来是一套写死的深色 Apple 调色板，外加一组 .light 变体——
      // 但 .light 从来没有任何代码加过，是死分支。改成直接吃 Hub 的主题 token，
      // 命令面板就自动跟着 data-theme 走，不用再维护第二套色。
      '.hub-cmdk-overlay{position:fixed;inset:0;z-index:99999;display:flex;align-items:flex-start;justify-content:center;padding-top:12vh;background:rgba(var(--rgb-scrim),.45);}',
      '.hub-cmdk-panel{width:min(560px,92vw);max-height:64vh;display:flex;flex-direction:column;border-radius:var(--radius-lg);overflow:hidden;background:var(--surface-overlay);border:1px solid var(--border-mid);box-shadow:var(--shadow-lg);font-family:var(--font-sans);}',
      '.hub-cmdk-input{border:0;outline:0;padding:15px 18px;font-size:15px;background:transparent;color:var(--fg-strong);border-bottom:1px solid var(--border-mid);}',
      '.hub-cmdk-list{overflow-y:auto;padding:6px;}',
      '.hub-cmdk-item{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:var(--radius-md);cursor:pointer;color:var(--fg-strong);font-size:13.5px;}',
      '.hub-cmdk-item .sub{margin-left:auto;font-size:11.5px;color:var(--fg-muted);}',
      '.hub-cmdk-item.sel{background:rgba(var(--rgb-info),.22);}',
      '.hub-cmdk-empty{padding:18px;text-align:center;color:var(--fg-muted);font-size:13px;}',
    ].join('\n');
    const st = document.createElement('style');
    st.id = 'hub-cmdk-style';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function _cmdkBuild() {
    if (_cmdk) return _cmdk;
    _cmdkEnsureStyle();
    const overlay = document.createElement('div');
    overlay.className = 'hub-cmdk-overlay';
    overlay.id = 'hub-cmdk-overlay';
    const panel = document.createElement('div');
    panel.className = 'hub-cmdk-panel';
    const input = document.createElement('input');
    input.className = 'hub-cmdk-input';
    input.type = 'text';
    input.placeholder = '搜会话、功能、设置、最近文件…（考勤、回车、工作目录）';
    input.spellcheck = false;
    const list = document.createElement('div');
    list.className = 'hub-cmdk-list';
    panel.appendChild(input); panel.appendChild(list); overlay.appendChild(panel);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeCommandPalette(); });
    input.addEventListener('input', () => _cmdkRender(input.value));
    input.addEventListener('keydown', _cmdkKeydown);
    list.addEventListener('mousemove', (e) => {
      const it = e.target.closest('.hub-cmdk-item'); if (!it) return;
      _cmdkSel = Number(it.dataset.idx); _cmdkPaint();
    });
    list.addEventListener('click', (e) => {
      const it = e.target.closest('.hub-cmdk-item'); if (!it) return;
      _cmdkActivate(Number(it.dataset.idx));
    });
    document.body.appendChild(overlay);
    _cmdk = { overlay, input, list };
    return _cmdk;
  }

  function _cmdkActions() {
    const actions = [
      ...(typeof openPreviewQuickOpen === 'function'
        ? [{ label: '预览文件或路径', sub: 'Ctrl+O', searchTarget: 'preview', run: () => openPreviewQuickOpen() }]
        : []),
      { label: '创建当前会话分支', sub: 'Ctrl+Shift+B', searchTarget: 'fork', run: () => { void forkActiveSession(); } },
      ...(document.hubNavigation ? [{ label: '显示 / 隐藏功能导航', sub: 'Ctrl+Shift+M', searchTarget: 'navigation', run: () => document.hubNavigation.toggle() }] : []),
      { label: '新建 Claude 会话', sub: 'new', kind: 'claude', run: () => createSession('claude') },
      { label: '新建 Antigravity 会话', sub: 'new', kind: 'gemini', run: () => createSession('gemini') },
      { label: '新建 Codex 会话', sub: 'new', kind: 'codex', run: () => createSession('codex') },
      { label: '新建 Kimi Code 会话', sub: 'new', kind: 'kimi', run: () => createSession('kimi') },
      { label: '新建 DeepSeek 会话', sub: 'new', kind: 'deepseek', run: () => createSession('deepseek') },
      { label: '新建 PowerShell 终端', sub: 'new', kind: 'powershell', run: () => createSession('powershell') },
      // 只保留部分 AI 的发行版（公司纯净版只留 CodeAgent）补上它自己的入口；不允许的入口在下面滤掉。
      ...(require('../core/distribution').allowedKinds ? [{ label: '新建 CodeAgent 会话', sub: 'new', kind: 'codeagent', run: () => createSession('codeagent') }] : []),
      { label: '切换侧栏', sub: 'cmd', searchTarget: 'sidebar', run: () => toggleSidebar() },
      { label: '回到主界面', sub: 'cmd', searchTarget: 'home', run: () => escapeToHome() },
    ];
    return actions.filter(action => !action.kind || require('../core/distribution').kindAllowed(action.kind));
  }

  function _cmdkFuzzy(q, text) {
    if (!q) return true;
    q = q.toLowerCase(); text = String(text || '').toLowerCase();
    if (text.includes(q)) return true;
    let i = 0;
    for (const ch of text) { if (ch === q[i]) i++; if (i === q.length) return true; }
    return false;
  }

  // 功能与设置：只在输入了字时出现（空白时列表照旧是会话和命令）；当前版本没有的入口不列。
  function _cmdkFeatureItems(q) {
    if (!q) return [];
    const win = typeof window !== 'undefined' ? window : null;
    const notify = msg => (typeof showMessage === 'function' ? showMessage(msg) : showShortcutNotice(msg));
    return featureSearch.availableResults(document, win, featureSearch.searchFeatures(q, undefined, { limit: 6 }))
      .map(({ item, mode }) => ({
        label: item.name,
        searchTarget: item.id && `${item.id}:${mode}`,
        sub: mode === 'enable' ? item.where + ' · 未开启' : item.where,
        run: () => { void featureSearch.runFeature(item, { document, window: win, showMessage: notify }); },
      }));
  }

  // 最近文件：当前会话最近预览过的文件（与 Ctrl+O 的「最近」同源），回车在预览里打开。
  function _cmdkFileItems(q) {
    if (typeof getRecentFiles !== 'function' || typeof openFile !== 'function') return [];
    let files = [];
    try { files = getRecentFiles() || []; } catch (_) { return []; }
    return files
      .filter(f => f && f.path && (_cmdkFuzzy(q, f.name) || (q && String(f.path).toLowerCase().includes(q.toLowerCase()))))
      .slice(0, q ? 5 : 3)
      .map(f => ({ label: f.name || f.path, sub: '最近文件', title: f.path, run: () => openFile(f.path) }));
  }

  // 统一搜索的「功能」组（2026-12-11）：Ctrl+K 改开统一搜索后，原命令面板的条目一个不少地交给它——
  // 功能与设置（输入了字才有）、常用命令、打开中的会话（标题命中）、当前会话最近预览的文件。各条带 run，由统一搜索在本地执行。
  function paletteItems(query) {
    const q = (query || '').trim();
    const sessionsList = getSortedVisibleSessionIds()
      .map(id => sessions.get(id)).filter(Boolean)
      .map(s => ({ hubSessionId: s.id, label: s.title || s.kind || s.id, sub: s.kind || 'session', run: () => selectSession(s.id) }))
      .filter(it => _cmdkFuzzy(q, it.label) || _cmdkFuzzy(q, it.sub));
    return {
      features: _cmdkFeatureItems(q),
      actions: _cmdkActions().filter(it => _cmdkFuzzy(q, it.label) || _cmdkFuzzy(q, it.sub))
        .map(it => it.kind ? { ...it, searchTarget: 'new:' + it.kind } : it),
      sessions: sessionsList,
      files: _cmdkFileItems(q),
    };
  }

  function _cmdkRender(query) {
    const q = (query || '').trim();
    const sess = getSortedVisibleSessionIds()
      .map(id => sessions.get(id)).filter(Boolean)
      .map(s => ({ label: s.title || s.kind || s.id, sub: s.kind || 'session', run: () => selectSession(s.id) }))
      .filter(it => _cmdkFuzzy(q, it.label) || _cmdkFuzzy(q, it.sub));
    const actions = _cmdkActions().filter(it => _cmdkFuzzy(q, it.label) || _cmdkFuzzy(q, it.sub));
    // 输入了字：功能与设置排最前，然后会话、最近文件、命令；空白时照旧会话在前。
    _cmdkItems = q
      ? _cmdkFeatureItems(q).concat(sess, _cmdkFileItems(q), actions)
      : sess.concat(_cmdkFileItems(q), actions);
    _cmdkSel = 0;
    const { list } = _cmdk;
    if (_cmdkItems.length === 0) {
      list.innerHTML = '<div class="hub-cmdk-empty">无匹配项</div>';
      return;
    }
    list.innerHTML = _cmdkItems.map((it, i) =>
      `<div class="hub-cmdk-item${i === 0 ? ' sel' : ''}" data-idx="${i}"${it.title ? ` title="${_cmdkEsc(it.title)}"` : ''}><span>${_cmdkEsc(it.label)}</span><span class="sub">${_cmdkEsc(it.sub)}</span></div>`
    ).join('');
  }

  function _cmdkPaint() {
    const items = _cmdk.list.querySelectorAll('.hub-cmdk-item');
    items.forEach((el, i) => el.classList.toggle('sel', i === _cmdkSel));
    if (items[_cmdkSel]) items[_cmdkSel].scrollIntoView({ block: 'nearest' });
  }

  function _cmdkActivate(idx) {
    const it = _cmdkItems[idx];
    closeCommandPalette();
    if (it && typeof it.run === 'function') {
      try { it.run(); } catch (err) { console.warn('[cmdk] action failed:', err && err.message); }
    }
  }

  function _cmdkKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); closeCommandPalette(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); _cmdkSel = Math.min(_cmdkItems.length - 1, _cmdkSel + 1); _cmdkPaint(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); _cmdkSel = Math.max(0, _cmdkSel - 1); _cmdkPaint(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (_cmdkItems.length) _cmdkActivate(_cmdkSel); return; }
  }

  function openCommandPalette() {
    const { overlay, input } = _cmdkBuild();
    overlay.classList.toggle('light', /light/i.test(document.body.className));
    overlay.style.display = 'flex';
    input.value = '';
    _cmdkRender('');
    setTimeout(() => { try { input.focus(); } catch {} }, 0);
  }

  function closeCommandPalette() {
    if (_cmdk) _cmdk.overlay.style.display = 'none';
  }

  function init() {
    document.addEventListener('keydown', handleKeydown, true);
  }

  return {
    init,
    getSortedVisibleSessionIds,
    cycleSession,
    jumpToSessionByIndex,
    handleKeydown,
    forkSession,
    forkActiveSession,
    openCommandPalette,
    closeCommandPalette,
    paletteItems,
  };
}

module.exports = { createKeyboardShortcuts };
