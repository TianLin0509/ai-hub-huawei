'use strict';
// 启动中心「恢复会话」页 F4 终版（2026-12-10，按 12-09 定稿原型落地）。
// 做法和「新建会话」F1 一样：不重写业务逻辑。读历史、找 Hub 里已有的同一会话、接着聊都走 past-session-modals.js
// （listPast / findHubSession / resumePast，与原来的 CodeAgent 列表同一套）；命令行选择器仍走 launch-center-controller.js 的恢复按钮。
// 这里只把界面重排成 F1 同款左右分栏，补上终版新增项：
//   - 左栏：全部记录 + 各类 AI（能读到列表的直接进列表；读不到的保留「在命令行选择器里选」入口）；
//   - 右栏：接着聊最近一条（Ctrl+Shift+N）、搜索（命中高亮）、按文件夹筛、按时间筛、每页 6 条翻页不滚动、
//     选中一条的摘要 + 打开文件夹 + 主按钮（Hub 里已有就直接跳过去，否则在原文件夹接着聊）；
//   - 读取中 / 空态 / 读取失败 / 单条恢复失败各有提示和重试。
// 能读列表的类型：Claude（~/.claude 及各订阅账号目录）、CodeAgent（所有目录，含添加的各个账号，最多 500 条）。
// Codex、Kimi、Antigravity、DeepSeek 产品里没有现成的历史列表接口，保留命令行选择器入口，不新造后端读取。
// 页面只在被切到时读一次（主进程另有 30 秒缓存），不轮询；读取中才开 1 秒计时器显示已用秒数。

const PAGE_SIZE = 6;
const LISTABLE = { 'claude-resume': 'claude', 'codeagent-resume': 'codeagent' };
const KIND_INFO = {
  'claude-resume': { name: 'Claude Code', logo: 'claude', sub: '写代码与长任务记录' },
  'codex-resume': { name: 'Codex CLI', logo: 'codex', sub: '在命令行选择器里选' },
  'codeagent-resume': { name: 'CodeAgent', logo: 'codeagent', sub: '公司内网全部目录记录' },
  'kimi-resume': { name: 'Kimi Code', logo: 'kimi', sub: '在命令行选择器里选' },
  'gemini-resume': { name: 'Antigravity', logo: 'gemini', sub: '接着最近一次会话' },
  'deepseek-resume': { name: 'DeepSeek', logo: 'deepseek', sub: '在命令行选择器里选' },
};
const PROVIDER_KIND = { claude: 'claude-resume', codeagent: 'codeagent-resume' };
const TIME_RANGES = [['all', '全部'], ['today', '今天'], ['3d', '近 3 天'], ['7d', '近 7 天']];
const LOAD_TIMEOUT_MS = 30000;

const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 等主进程回话最多这么久；一直不回时落到失败与重试，不留永远的「正在…」（绝不没有响应）。
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
function highlight(text, query) {
  const source = String(text || '');
  if (!query) return esc(source);
  const lower = source.toLowerCase(), q = query.toLowerCase();
  let out = '', i = 0;
  while (i < source.length) {
    const hit = lower.indexOf(q, i);
    if (hit < 0) { out += esc(source.slice(i)); break; }
    out += esc(source.slice(i, hit)) + '<mark>' + esc(source.slice(hit, hit + q.length)) + '</mark>';
    i = hit + q.length;
  }
  return out;
}

function relTime(ms, now = Date.now()) {
  if (!ms) return '';
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fullTime(ms) {
  if (!ms) return '';
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const shortModel = model => String(model || '').replace(/^claude-/, '').replace(/-\d{8}$/, '');
// DeepSeek 跑的是同一个 claude CLI，记录落在 ~/.claude-deepseek；用 Claude 恢复会开错账号，这里不进列表（DeepSeek 走自己的选择器）。
const isDeepseekTranscript = p => /[\\/]\.claude-deepseek[\\/]/i.test(String(p || ''));

// 纯函数：把两类记录合成一个列表（供单测）。
// 同一会话在多个项目桶里留有副本时按 来源:会话号 去重，只留修改时间最新的（一样新取文件大的），
// 否则会出两行一模一样的记录，键盘 ↓ 在两行之间原地打转（审查 P1-3）。
function normalizeItems(byProvider) {
  const best = new Map();
  for (const [provider, items] of Object.entries(byProvider || {})) {
    for (const it of items || []) {
      if (!it || !it.sessionId) continue;
      if (provider === 'claude' && isDeepseekTranscript(it.path)) continue;
      const row = {
        key: `${provider}:${it.sessionId}`, provider, kind: PROVIDER_KIND[provider], raw: it,
        title: it.customTitle || it.firstUserMessage || '', cwd: it.cwd || '', model: shortModel(it.model), turns: Number(it.turnCount) || 0, mtime: Number(it.mtime) || 0,
      };
      const cur = best.get(row.key);
      if (!cur || row.mtime > cur.mtime || (row.mtime === cur.mtime && (Number(it.size) || 0) > (Number(cur.raw.size) || 0))) best.set(row.key, row);
    }
  }
  const out = [...best.values()];
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// 纯函数：按类型、搜索词、文件夹、时间筛（供单测）。
function filterItems(items, { kind = 'all', query = '', folder = '', range = 'all', now = Date.now() } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const since = range === 'today' ? start.getTime() : range === '3d' ? now - 3 * 864e5 : range === '7d' ? now - 7 * 864e5 : 0;
  const folderKey = String(folder || '').toLowerCase();
  return (items || []).filter(it => (kind === 'all' || it.kind === kind)
    && (!folderKey || String(it.cwd || '').toLowerCase() === folderKey)
    && (!since || it.mtime >= since)
    // 会话 ID 也能搜（Issue #2265），输前几位即可。
    && (!q || `${it.title} ${it.raw?.customTitle ? it.raw.firstUserMessage || '' : ''} ${it.cwd} ${it.model} ${(KIND_INFO[it.kind] || {}).name || ''} ${it.raw?.sessionId || ''}`.toLowerCase().includes(q)));
}

function pageOf(list, page, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(list.length / size));
  const current = Math.min(Math.max(1, page), pages);
  return { pages, page: current, rows: list.slice((current - 1) * size, current * size) };
}

function installLaunchF4Resume({ document, window, ipcRenderer, pastSessions, launchCenter = null }) {
  const menu = document.getElementById('new-session-menu');
  const panel = document.getElementById('launch-center-resume-panel');
  if (!menu || !panel || !pastSessions || typeof pastSessions.listPast !== 'function' || !menu.classList.contains('lc-f1')) return null;
  const errors = window.__f34Errors = window.__f34Errors || [];
  const kindButtons = [...panel.querySelectorAll('[data-resume-kind]')];
  const kinds = kindButtons.map(b => b.dataset.resumeKind).filter(k => KIND_INFO[k]);
  if (!kinds.length) return null;
  const providers = kinds.filter(k => LISTABLE[k]).map(k => LISTABLE[k]);
  const cliKinds = kinds.filter(k => !LISTABLE[k]);
  const kindName = kind => {
    const button = kindButtons.find(b => b.dataset.resumeKind === kind);
    const strong = button && button.querySelector('strong');
    return (KIND_INFO[kind] && KIND_INFO[kind].name) || (strong ? strong.textContent.trim() : kind);
  };

  panel.classList.add('lc-f34-panel');
  const errorEl = document.getElementById('launch-center-error');
  for (const node of panel.querySelectorAll(':scope > .launch-center-panel-head, :scope > .launch-center-panel-body, :scope > .launch-center-panel-footer')) node.hidden = true;
  const root = document.createElement('div');
  root.className = 'lc-f34 lc-f4';
  root.id = 'lc-f4-resume';
  panel.append(root);

  const state = {
    load: 'idle', loadedAt: 0, loadStarted: 0, failed: '', partial: [], items: [], kind: 'all', query: '', folder: '', range: 'all', page: 1, selected: '',
    busy: '', busyAt: 0, rowError: {}, ticker: null, token: 0, done: '', flash: '', flashTimer: null, remoteMode: false,
  };
  const visible = () => menu.style.display !== 'none' && !panel.hidden;
  let remoteView = null;
  function ensureRemoteView() {
    if (remoteView) return remoteView;
    try {
      const { createRemoteLinuxResumeView } = require('./remote-linux-resume.js');
      remoteView = createRemoteLinuxResumeView({
        document,
        ipcRenderer,
        relTime,
        fullTime,
        onBack: () => { state.remoteMode = false; paint(); },
        onResumed: () => { state.remoteMode = false; remoteView?.close(); if (launchCenter && typeof launchCenter.close === 'function') launchCenter.close(); },
      });
    } catch { remoteView = null; }
    return remoteView;
  }

  function startTicker() {
    clearInterval(state.ticker);
    state.ticker = setInterval(() => {
      if (!visible() || (state.load !== 'loading' && !state.busy)) { clearInterval(state.ticker); state.ticker = null; return; }
      const el = root.querySelector('[data-f4-elapsed]');
      if (el) el.textContent = elapsedText(state.load === 'loading' ? state.loadStarted : state.busyAt);
    }, 1000);
  }
  function elapsedText(from) { const s = Math.floor((Date.now() - from) / 1000); return s >= 2 ? `（已用 ${s} 秒）` : ''; }

  async function load({ force = false } = {}) {
    if (!providers.length) { state.load = 'done'; paint(); return; }
    if (state.load === 'loading') return;
    if (!force && state.load === 'done' && Date.now() - state.loadedAt < 30000) { paint(); return; }
    const token = ++state.token;
    state.load = 'loading'; state.loadStarted = Date.now(); state.failed = ''; state.partial = [];
    paint(); startTicker();
    const byProvider = {};
    const failures = [];
    await Promise.all(providers.map(async provider => {
      let timer;
      try {
        const limit = 500;
        byProvider[provider] = await Promise.race([
          pastSessions.listPast({ provider, limit, force }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('读取超过 30 秒没有返回')), LOAD_TIMEOUT_MS); }),
        ]);
      } catch (error) {
        failures.push(`${kindName(PROVIDER_KIND[provider])}：${cleanError(error)}`);
      } finally { clearTimeout(timer); }
    }));
    if (token !== state.token) return;
    state.items = normalizeItems(byProvider);
    state.loadedAt = Date.now();
    if (failures.length && failures.length === providers.length) { state.load = 'failed'; state.failed = failures.join('；'); }
    else { state.load = 'done'; state.partial = failures; }
    paint();
  }
  function cleanError(error) {
    try { return require('./ipc-error-text').cleanIpcError(error); } catch { return (error && error.message) || String(error); }
  }

  const hubOf = item => { try { return pastSessions.findHubSession ? pastSessions.findHubSession(item.raw, item.provider) : null; } catch { return null; } };
  // 出现「有一类没读出来」黄条、选中那条恢复失败的红条或启动中心报错时，一页少显示一条，
  // 保证 1440×900 下底部「重试恢复」「打开文件夹」和命令行入口不被裁掉（审查 P1-4）。
  function pageSize() {
    const selErr = state.selected && state.rowError[state.selected];
    const globalErr = errorEl && !errorEl.hidden && errorEl.textContent.trim();
    return state.partial.length || selErr || globalErr ? PAGE_SIZE - 1 : PAGE_SIZE;
  }
  function view() {
    const listKinds = state.kind === 'all' || LISTABLE[state.kind];
    const filtered = listKinds ? filterItems(state.items, { kind: state.kind, query: state.query, folder: state.folder, range: state.range }) : [];
    const size = pageSize();
    const pg = pageOf(filtered, state.page, size);
    state.page = pg.page;
    if (!pg.rows.some(r => r.key === state.selected)) state.selected = pg.rows[0] ? pg.rows[0].key : '';
    return { listKinds, filtered, size, ...pg, selected: state.items.find(i => i.key === state.selected) || null };
  }

  // ===== 画面 =====
  function paint() {
    if (!visible()) return;
    try {
      const focusKey = document.activeElement && root.contains(document.activeElement) ? document.activeElement.dataset.f4Key : '';
      const caret = focusKey === 'search' ? document.activeElement.selectionStart : null;
      const v = view();
      const counts = {};
      for (const it of state.items) counts[it.kind] = (counts[it.kind] || 0) + 1;
      const kindRow = (kind, name, sub, logo, count) => `<button type="button" class="lc-f34-row${state.kind === kind ? ' selected' : ''}" role="option" aria-selected="${state.kind === kind}" data-f4-kind="${kind}" data-f4-key="kind-${kind}">
          ${logo ? `<span class="ai-logo logo-${logo} lc-f34-logo"></span>` : '<span class="lc-f34-logo lc-f34-logo-text">全</span>'}
          <span class="lc-f1-row-text"><strong>${esc(name)}</strong><small>${esc(sub)}</small></span>
          <span class="lc-f34-count">${count}</span></button>`;
      const loaded = state.load === 'done';
      const leftRows = [kindRow('all', '全部记录', '能直接列出的聊天记录', '', loaded ? state.items.length : '…')]
        .concat(kinds.map(k => kindRow(k, kindName(k), LISTABLE[k] ? KIND_INFO[k].sub : (k === 'gemini-resume' ? KIND_INFO[k].sub : '在命令行选择器里选'), KIND_INFO[k].logo,
          LISTABLE[k] ? (loaded ? (counts[k] || 0) : '…') : '›'))).join('');

      const latest = state.items[0];
      const quick = latest && state.load === 'done'
        ? `<div class="lc-f1-quick"><span class="lc-f1-quick-icon" aria-hidden="true">⚡</span><span class="lc-f1-quick-title">接着聊最近一条</span>
            <span class="lc-f1-quick-desc"><span data-i18n-skip>${esc(latest.title || '（没有记录到提问）')}</span> · <span>${esc(kindName(latest.kind))}</span> · <span>${esc(relTime(latest.mtime))}</span></span>
            <kbd>Ctrl+Shift+N</kbd><button type="button" class="lc-f1-btn primary" data-f4-act="quick" data-f4-key="quick"${state.busy ? ' disabled' : ''}>${state.busy === 'quick' ? '正在接着聊…' : '立即接着聊'}</button></div>`
        : '';

      let body;
      if (state.remoteMode) body = '<div class="lc-f4-remote-slot" data-f4-remote-slot></div>';
      else if (!v.listKinds) body = cliBody(state.kind);
      else body = listBody(v);

      root.innerHTML = `
        <aside class="lc-f1-left lc-f34-left" aria-label="可恢复的类型">
          <div class="lc-f1-group"><span>可恢复的类型</span><b>${kinds.length} 类</b></div>
          <div class="lc-f34-list" role="listbox" aria-label="可恢复的类型">${leftRows}</div>
          <p class="lc-f34-tip">提示：Hub 侧栏里已休眠的会话直接点开就能唤醒；这里找回各 AI 留在电脑上的历史聊天记录。</p>
        </aside>
        <div class="lc-f34-right">${state.remoteMode ? '' : quick}${state.flash ? `<div class="lc-f34-flash" role="status" data-f4-flash>${esc(state.flash)}</div>` : ''}${body}<div class="lc-f34-error-slot" data-f4-error-slot></div></div>`;
      if (state.remoteMode) {
        const remoteSlot = root.querySelector('[data-f4-remote-slot]');
        const rv = ensureRemoteView();
        if (remoteSlot && rv) { remoteSlot.append(rv.el); rv.open(); }
      }
      const slot = root.querySelector('[data-f4-error-slot]');
      if (slot && errorEl) slot.append(errorEl);
      if (focusKey) {
        const again = root.querySelector(`[data-f4-key="${CSS.escape(focusKey)}"]`);
        if (again) { again.focus({ preventScroll: true }); if (caret != null && again.setSelectionRange) again.setSelectionRange(caret, caret); }
      }
    } catch (error) {
      errors.push('f4 paint: ' + (error && error.message));
      console.warn('[launch-f4]', error);
    }
  }

  function headHtml(title, sub, withRescan) {
    return `<div class="lc-f1-titlebar">
        <div class="lc-f1-title"><span class="lc-f34-logo lc-f34-logo-text lc-f34-logo-brand" aria-hidden="true">↺</span><div><h2>${esc(title)}</h2><small>${esc(sub)}</small></div></div>
        ${withRescan ? `<div class="lc-f4-head-actions"><button type="button" class="lc-f1-btn" data-f4-act="remote-linux" data-f4-key="remote-linux" title="通过本机 SSH 发现并恢复远程 Linux 主机上的会话">远程 Linux 恢复</button><button type="button" class="lc-f1-btn" data-f4-act="rescan" data-f4-key="rescan"${state.load === 'loading' ? ' disabled' : ''}>↻ 重新扫描</button></div>` : ''}
      </div>`;
  }

  function cliBody(kind) {
    const name = kindName(kind);
    const gemini = kind === 'gemini-resume';
    return `${headHtml(`${name} 的历史`, gemini ? '接着这台电脑上最近一次 Antigravity 会话' : 'Hub 还读不到它的历史列表，用它自带的选择器挑一条', false)}
      <div class="lc-f34-cli">
        <p>${gemini ? '点下面的按钮，会新开一个会话并接着最近一次 Antigravity 的对话。' : `点下面的按钮，会新开一个 ${esc(name)} 会话并列出它的历史；用 ↑↓ 选一条，按 Enter 接着聊。`}</p>
        <button type="button" class="lc-f34-primary" data-f4-act="cli" data-f4-cli="${kind}" data-f4-key="cli">${gemini ? `接着 ${esc(name)} 最近一次会话` : `在命令行选择器里选 ${esc(name)} 的历史`}<small>Enter</small></button>
      </div>`;
  }

  function listBody(v) {
    const folders = [...new Map(state.items.filter(i => i.cwd).map(i => [i.cwd.toLowerCase(), i.cwd])).values()].sort((a, b) => a.localeCompare(b));
    const filters = `<div class="lc-f34-filters">
        <label class="lc-f34-search"><span aria-hidden="true">🔍</span><input type="search" data-f4-search data-f4-key="search" placeholder="按提问、文件夹、模型或会话 ID 搜索…" value="${esc(state.query)}" aria-label="搜索历史会话"></label>
        <select class="lc-f34-folder" data-f4-folder data-f4-key="folder" aria-label="按文件夹筛选"><option value="">全部文件夹</option>${folders.map(f => `<option value="${esc(f)}"${f.toLowerCase() === state.folder.toLowerCase() ? ' selected' : ''}>${esc(f)}</option>`).join('')}</select>
        <div class="lc-f34-seg" role="radiogroup" aria-label="时间">${TIME_RANGES.map(([k, label]) => `<button type="button" role="radio" aria-checked="${state.range === k}" data-f4-range="${k}" data-f4-key="range-${k}">${label}</button>`).join('')}</div>
      </div>`;
    let listHtml;
    if (state.load === 'loading' || state.load === 'idle') {
      listHtml = `<div class="lc-f34-state" role="status"><i class="lc-f34-spin" aria-hidden="true"></i><span>正在读取各文件夹的聊天记录…</span><span data-f4-elapsed>${elapsedText(state.loadStarted)}</span></div>`;
    } else if (state.load === 'failed') {
      listHtml = `<div class="lc-f34-state bad" role="alert"><span>聊天记录没读出来：${esc(state.failed)}</span><button type="button" class="lc-f1-btn" data-f4-act="rescan" data-f4-key="retry-load">重试</button></div>`;
    } else if (!state.items.length) {
      listHtml = `<div class="lc-f34-state" role="status"><span>没有找到历史会话。用 AI 聊过之后，记录会出现在这里。</span>${cliKinds.length ? '<span class="lc-f34-dim">其他 AI 的历史可在左边点开，在命令行选择器里选。</span>' : ''}</div>`;
    } else if (!v.filtered.length) {
      listHtml = `<div class="lc-f34-state" role="status"><span>没有符合条件的会话。</span><button type="button" class="lc-f1-btn" data-f4-act="clear" data-f4-key="clear">清除筛选</button></div>`;
    } else {
      listHtml = `<div class="lc-f34-rows" role="listbox" aria-label="历史会话">${v.rows.map(it => rowHtml(it)).join('')}</div>`;
    }
    const partial = state.partial.length ? `<div class="lc-f34-partial" role="alert">有一类没读出来：${esc(state.partial.join('；'))} <button type="button" class="lc-f1-link" data-f4-act="rescan" data-f4-key="retry-partial">重试</button></div>` : '';
    const pager = v.filtered.length ? `<div class="lc-f34-pager"><span>共 ${v.filtered.length} 条 · 第 ${v.page}/${v.pages} 页</span>
        <div class="lc-f34-pages">${pagerButtons(v.page, v.pages)}</div></div>` : '';
    // Claude 列表最多读最近 500 条；更早的从 Claude Code 自带的选择器里找（审查 P2-4）。
    const claudeOlder = kinds.includes('claude-resume') && (state.kind === 'all' || state.kind === 'claude-resume') && state.load === 'done'
      ? `<button type="button" class="lc-f1-link" data-f4-act="cli" data-f4-cli="claude-resume" data-f4-key="cli-claude-older">没找到更早的 Claude 记录？在命令行选择器里选 ›</button>` : '';
    const cliLine = (cliKinds.length && state.kind === 'all') || claudeOlder
      ? `<div class="lc-f34-cliline">${cliKinds.length && state.kind === 'all' ? `<span>${esc(cliKinds.map(kindName).join('、'))} 的历史：</span>${cliKinds.map(k => `<button type="button" class="lc-f1-link" data-f4-act="cli" data-f4-cli="${k}" data-f4-key="cli-${k}">${esc(kindName(k))} · 在命令行选择器里选 ›</button>`).join('')}` : ''}${claudeOlder}</div>` : '';
    return `${headHtml('恢复历史会话', '所有工作文件夹的聊天记录集中在这里，点一条看详情，一键接着聊', true)}${filters}${partial}${listHtml}${pager}${summaryHtml(v.selected)}${cliLine}`;
  }

  function rowHtml(it) {
    const hub = hubOf(it);
    const rowErr = state.rowError[it.key];
    const q = state.query.trim();
    return `<button type="button" class="lc-f34-hrow${it.key === state.selected ? ' selected' : ''}${rowErr ? ' bad' : ''}" role="option" aria-selected="${it.key === state.selected}" data-f4-item="${esc(it.key)}" data-f4-key="item-${esc(it.key)}">
        <span class="ai-logo logo-${KIND_INFO[it.kind].logo} lc-f34-logo"></span>
        <span class="lc-f34-hmain"><span class="lc-f34-htitle"><b data-i18n-skip>${highlight(it.title || '（没有记录到提问）', q)}</b>${hub ? '<em class="lc-f34-hub">Hub 已有</em>' : ''}${rowErr ? '<em class="lc-f34-bad">没恢复成</em>' : ''}${it.model ? `<span class="lc-f34-chipm" data-i18n-skip>${highlight(it.model, q)}</span>` : ''}</span>
          <small class="lc-f34-cwd" data-i18n-skip>📁 ${highlight(it.cwd || '（没有记录文件夹）', q)}</small></span>
        <span class="lc-f34-hmeta"><span>${esc(relTime(it.mtime))}</span><small>${it.turns} 轮对话</small></span>
      </button>`;
  }

  function pagerButtons(page, pages) {
    const nums = [];
    for (let i = 1; i <= pages; i++) if (i === 1 || i === pages || Math.abs(i - page) <= 2) nums.push(i);
    let html = `<button type="button" class="lc-f34-pg" data-f4-page="${page - 1}" data-f4-key="pg-prev"${page <= 1 ? ' disabled' : ''}>‹ 上一页</button>`;
    let prev = 0;
    for (const n of nums) {
      if (n - prev > 1) html += '<span class="lc-f34-dim">…</span>';
      html += `<button type="button" class="lc-f34-pg${n === page ? ' on' : ''}" data-f4-page="${n}" data-f4-key="pg-${n}"${n === page ? ' aria-current="page"' : ''}>${n}</button>`;
      prev = n;
    }
    html += `<button type="button" class="lc-f34-pg" data-f4-page="${page + 1}" data-f4-key="pg-next"${page >= pages ? ' disabled' : ''}>下一页 ›</button>`;
    return html;
  }

  function summaryHtml(it) {
    if (!it) return '';
    const hub = hubOf(it);
    const rowErr = state.rowError[it.key];
    const busy = state.busy === 'resume' || state.busy === 'quick';
    const label = busy ? (hub ? '正在跳过去…' : '正在接着聊…') : rowErr ? '重试恢复' : hub ? '直接跳到这个会话' : '在原文件夹接着聊';
    const note = rowErr ? '' : hub ? 'Hub 侧栏里已有这个会话，直接切过去，不会产生重复条目' : '在原来的文件夹里接着这段对话，模型和账号沿用原来的设置';
    return `<section class="lc-f34-sum-card" aria-label="选中的会话">
        <div class="lc-f34-sum-title"><span class="ai-logo logo-${KIND_INFO[it.kind].logo} lc-f34-logo"></span><b data-i18n-skip>${esc(it.title || '（没有记录到提问）')}</b><span class="lc-f34-chipm">${esc(kindName(it.kind))}</span>${it.model ? `<span class="lc-f34-chipm" data-i18n-skip>${esc(it.model)}</span>` : ''}<span class="lc-f34-chipm">${it.turns} 轮</span></div>
        <div class="lc-f34-sum-meta"><span data-i18n-skip>📁 ${esc(it.cwd || '（没有记录文件夹）')}</span><span>🕒 ${esc(fullTime(it.mtime))}</span></div>
        ${rowErr ? `<div class="lc-f34-error" role="alert"><span>这条没恢复成：${esc(rowErr)}</span></div>` : ''}
        <div class="lc-f34-sum-act"><span class="lc-f34-dim">${esc(note)}</span>
          <button type="button" class="lc-f1-btn" data-f4-act="folder" data-f4-key="folder-open"${it.cwd ? '' : ' disabled'}>打开文件夹</button>
          <button type="button" class="lc-f34-primary" data-f4-act="resume" data-f4-key="resume"${state.busy ? ' disabled' : ''} aria-busy="${busy}">${busy ? '<i class="lc-f34-spin" aria-hidden="true"></i>' : ''}<span>${esc(label)}</span><span class="lc-f34-busy" data-f4-elapsed>${busy ? elapsedText(state.busyAt) : ''}</span>${busy ? '' : '<small>Enter</small>'}</button>
        </div>
      </section>`;
  }

  // ===== 动作 =====
  async function resume(item, busyKind = 'resume') {
    if (!item || state.busy) return;
    state.selected = item.key;
    delete state.rowError[item.key];
    state.busy = busyKind; state.busyAt = Date.now();
    paint(); startTicker();
    try {
      // 一直不回时 90 秒落到失败；重试前会先认「Hub 已有」，不会重复建。
      const result = await withTimeout(pastSessions.resumePast(item.raw, item.provider), 90000, '超过 90 秒没有接上，可能还在后台打开；先看左侧会话栏，没有再重试');
      if (!result || (!result.jumped && !result.created)) throw new Error('没有建成会话');
      state.busy = '';
      if (launchCenter && typeof launchCenter.close === 'function') launchCenter.close();
    } catch (error) {
      state.rowError[item.key] = cleanError(error);
      state.busy = '';
      if (!visible() && launchCenter && typeof launchCenter.open === 'function') { try { launchCenter.open('resume'); } catch { /* 打不开就只留在页面状态里 */ } }
      paint();
    }
  }
  function selectedItem() { return state.items.find(i => i.key === state.selected) || null; }
  function openCli(kind) {
    const button = kindButtons.find(b => b.dataset.resumeKind === kind);
    if (button && !button.disabled) button.click();
  }
  function primary() {
    if (state.remoteMode) { remoteView?.resumeSelected?.(); return; }
    if (state.kind !== 'all' && !LISTABLE[state.kind]) { openCli(state.kind); return; }
    const it = selectedItem();
    if (it) void resume(it);
  }

  root.addEventListener('click', event => {
    const kind = event.target.closest('[data-f4-kind]');
    if (kind) { if (state.remoteMode) { state.remoteMode = false; remoteView?.close(); } state.kind = kind.dataset.f4Kind; state.page = 1; paint(); return; }
    const item = event.target.closest('[data-f4-item]');
    if (item) {
      if (state.selected === item.dataset.f4Item && event.detail >= 2) { primary(); return; }
      state.selected = item.dataset.f4Item; paint(); return;
    }
    const range = event.target.closest('[data-f4-range]');
    if (range) { state.range = range.dataset.f4Range; state.page = 1; paint(); return; }
    const pg = event.target.closest('[data-f4-page]');
    if (pg && !pg.disabled) { state.page = Number(pg.dataset.f4Page) || 1; state.selected = ''; paint(); return; }
    const act = event.target.closest('[data-f4-act]');
    if (!act || act.disabled) return;
    const what = act.dataset.f4Act;
    if (what === 'remote-linux') { state.remoteMode = true; paint(); }
    else if (what === 'rescan') void load({ force: true });
    else if (what === 'clear') { state.query = ''; state.folder = ''; state.range = 'all'; state.page = 1; paint(); }
    else if (what === 'resume') primary();
    else if (what === 'quick') { if (state.items[0]) void resume(state.items[0], 'quick'); }
    else if (what === 'cli') openCli(act.dataset.f4Cli);
    else if (what === 'folder') {
      const it = selectedItem();
      if (it && it.cwd) Promise.resolve(ipcRenderer.invoke('open-path', it.cwd)).then(message => {
        if (message) { state.rowError[it.key] = `文件夹打不开：${message}`; paint(); }
      }).catch(error => { state.rowError[it.key] = `文件夹打不开：${cleanError(error)}`; paint(); });
    }
  });
  // 中文输入法拼字过程中不重画（重画会打断输入法），拼完（compositionend）再筛。
  root.addEventListener('input', event => {
    if (!(event.target.matches && event.target.matches('[data-f4-search]'))) return;
    state.query = event.target.value; state.page = 1; state.selected = '';
    if (!event.isComposing) paint();
  });
  root.addEventListener('compositionend', event => {
    if (event.target.matches && event.target.matches('[data-f4-search]')) { state.query = event.target.value; state.page = 1; state.selected = ''; paint(); }
  });
  root.addEventListener('change', event => {
    if (event.target.matches && event.target.matches('[data-f4-folder]')) { state.folder = event.target.value; state.page = 1; state.selected = ''; paint(); }
  });
  root.addEventListener('keydown', event => {
    const inSearch = event.target.matches && event.target.matches('[data-f4-search]');
    const onItem = event.target.closest && event.target.closest('[data-f4-item]');
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && (inSearch || onItem)) {
      const v = view();
      const list = v.filtered;
      if (!list.length) return;
      event.preventDefault();
      const i = Math.max(0, list.findIndex(it => it.key === state.selected));
      const next = list[Math.min(list.length - 1, Math.max(0, i + (event.key === 'ArrowDown' ? 1 : -1)))];
      state.selected = next.key;
      state.page = Math.floor(list.indexOf(next) / v.size) + 1;
      paint();
      if (onItem) { const el = root.querySelector(`[data-f4-item="${CSS.escape(next.key)}"]`); if (el) el.focus({ preventScroll: true }); }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && (inSearch || onItem)) { event.preventDefault(); primary(); return; }
    // 左栏「Codex CLI」「Kimi Code」这类读不到列表的类型：右侧主按钮标着 Enter，按 Enter 就开它的选择器（审查 P1-5）。
    const kindBtn = event.target.closest && event.target.closest('[data-f4-kind]');
    if (kindBtn && event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && kindBtn.dataset.f4Kind !== 'all' && !LISTABLE[kindBtn.dataset.f4Kind]) {
      event.preventDefault(); if (state.remoteMode) { state.remoteMode = false; remoteView?.close(); } state.kind = kindBtn.dataset.f4Kind; primary();
    }
  });
  // Enter：焦点在面板本身、或停在顶栏「恢复会话」页签上（Alt+4 切过来后）时，就是右侧主按钮。
  menu.addEventListener('keydown', event => {
    if (panel.hidden || state.remoteMode || event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing) return;
    const t = event.target;
    const onTab = t && t.closest && t.closest('[data-launch-intent]');
    if (event.ctrlKey || t === menu || t === root || t === panel || onTab) { event.preventDefault(); event.stopPropagation(); primary(); }
  });
  // Ctrl+Shift+N：由 F1 的统一快捷键（带模态层守卫）在停在本页时调用（审查 P1-5）。
  function quickResume() {
    if (state.busy) { flash('正在接着聊，稍等'); return; }
    if (state.load === 'loading' || state.load === 'idle') { flash('还在读取聊天记录，读完再按 Ctrl+Shift+N'); return; }
    if (!state.items[0]) { flash('还没有可以接着聊的历史会话'); return; }
    void resume(state.items[0], 'quick');
  }
  function flash(text) {
    state.flash = text; paint();
    clearTimeout(state.flashTimer);
    state.flashTimer = setTimeout(() => { state.flash = ''; paint(); }, 3000);
  }
  window.LaunchTabQuick = Object.assign(window.LaunchTabQuick || {}, { resume: quickResume });

  window.addEventListener('launch-center:intent', event => {
    if (event && event.detail && event.detail.intent === 'resume') {
      if (state.load === 'idle' || state.load === 'failed' || Date.now() - state.loadedAt >= 30000) void load();
      else paint();
    }
  });
  // 关掉启动中心只停计时器；在途的恢复由它自己的 finally 复位 busy，免得关了再开能重复点（审查 P2-1）。
  window.addEventListener('launch-center:closed', () => {
    clearInterval(state.ticker); state.ticker = null;
    if (state.remoteMode) { state.remoteMode = false; remoteView?.close(); }
    if (!state.busy) state.rowError = {};
  });
  ipcRenderer?.on?.('codeagent-pool:changed', () => {
    state.loadedAt = 0;
    if (visible() && state.load !== 'loading') void load({ force: true });
  });

  const f4 = {
    paint, load, resume: key => resume(state.items.find(i => i.key === key)), primary, quick: quickResume,
    setQuery: q => { state.query = q; state.page = 1; paint(); },
    setKind: kind => { state.kind = kind; state.page = 1; paint(); },
    state: () => ({ load: state.load, count: state.items.length, kind: state.kind, query: state.query, folder: state.folder, range: state.range, page: state.page, selected: state.selected, busy: state.busy, rowError: { ...state.rowError }, failed: state.failed, partial: [...state.partial], flash: state.flash, pageSize: pageSize(), keys: state.items.map(i => i.key), providers: [...providers], cliKinds: [...cliKinds] }),
  };
  window.LaunchF4Resume = f4;
  return f4;
}

module.exports = { installLaunchF4Resume, normalizeItems, filterItems, pageOf, highlight, relTime, PAGE_SIZE, LISTABLE };
