'use strict';
// 左侧栏模块按需显隐开关（#3355/#3580）：
// - 默认全部开启（hidden = []），老用户升级后界面 100% 不变；
// - 想精简界面的用户可在「设置 → 界面与侧栏 → 侧栏与主页」或侧栏「更多」菜单底部按需勾选显示/隐藏；
// - 核心入口（主页、设置、Token/账号、个人头像、主题、更多）受保护不可隐藏；
// - 隐藏通过 <html data-hub-hidden-modules> + 动态 CSS 实现，绝不改动 DOM 或破坏拖拽排序。

const STORAGE_KEY = 'hub.sidebarModules.v1';

const PROTECTED_IDS = Object.freeze(new Set([
  'btn-home',
  'btn-options',
  'btn-rail-accounts',
  'btn-profile',
  'btn-hub-more',
  'btn-theme',
]));

const MODULE_CATALOG = Object.freeze({
  'btn-company-assistant': { label: '助理', desc: '消息、待办与工作简报' },
  'btn-company-meeting': { label: '会议', desc: '会议录音、回放与纪要' },
  'btn-company-ppt': { label: 'PPT', desc: 'PPT 搜页、做页与图转可编辑' },
  'btn-company-rooms': { label: '会议室', desc: '会议室查询与自动抢订' },
  'btn-company-attendance': { label: '考勤', desc: '打卡记录与加班统计' },
  'btn-company-forum': { label: '帖子', desc: '公司发文与热帖摘要' },
  'rail-group-rules': { label: '规则与资源', desc: '默认规则、工具资源与回顾' },
  'btn-skill-plaza': { label: '技能', desc: '技能与 MCP 广场' },
  'btn-web-workspace': { label: '网页', desc: 'AI 网页会话与网页圆桌' },
  'btn-file-library': { label: '文件库', desc: '工作区文档与产物检索' },
  'btn-annual-badges': { label: '年度徽章', desc: '年度互动画像与统计' },
  'btn-community': { label: '社区', desc: '使用分享与排行榜' },
  'btn-welink-blackboard': { label: 'WeLink 公共黑板', desc: 'WeLink 登录与限流状态' },
  'btn-avatar': { label: '分身', desc: '消息盯守与草稿拟定' },
  'btn-teammates': { label: '团队', desc: '队友协作与任务进展' },
  'btn-weclaw': { label: '员工助手', desc: '员工助手模型通道' },
  'btn-qingzhou': { label: '轻舟', desc: '多出口分流与流量看板' },
  'btn-assistant': { label: '助理', desc: '进展追踪与下一步建议' },
  'btn-progress': { label: '进展', desc: '长任务白话进展视图' },
  'btn-team': { label: '团队', desc: '成员关注与周报草稿' },
  'btn-desktop-organizer': { label: '整理', desc: '一键收纳桌面文件' },
});

const SAFE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{1,80}$/;

const UI_CSS = `
.cfg-modvis { display: flex; flex-direction: column; gap: 10px; }
.cfg-modvis-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.cfg-modvis-meta { font-size: 12px; color: var(--fg-muted, #6b7080); }
.cfg-modvis-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.cfg-modvis-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 8px;
  padding-top: 4px;
}
.cfg-modvis-grid[hidden] { display: none; }
.cfg-modvis-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, #e2e6ef);
  background: var(--surface-card, #fff);
  cursor: pointer;
  font-size: 12.5px;
  line-height: 1.35;
}
:root[data-hw-shell] .cfg-modvis-item {
  background: var(--hw-surface, #fff);
  border-color: var(--hw-line, #e2e6ef);
}
.cfg-modvis-item input { margin-top: 2px; flex: none; }
.cfg-modvis-item strong { display: block; font-size: 12.5px; color: var(--fg-strong, #1f2329); }
.cfg-modvis-item small { display: block; font-size: 11px; color: var(--fg-muted, #6b7080); margin-top: 2px; }
.modvis-dialog { width: min(560px, 92vw); }
.modvis-dialog-sub { margin: 0 0 12px; font-size: 12.5px; color: var(--fg-muted, #6b7080); }
.modvis-dialog-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 14px; }
`;

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function normalizeHiddenList(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const id = String(raw || '').trim();
    if (!id || !SAFE_ID_RE.test(id) || PROTECTED_IDS.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function readHiddenModules(storage) {
  if (!storage || typeof storage.getItem !== 'function') return new Set();
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
    const arr = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.hidden) ? parsed.hidden : [];
    return new Set(normalizeHiddenList(arr));
  } catch {
    return new Set();
  }
}

function writeHiddenModules(storage, hiddenIterable) {
  const list = normalizeHiddenList(Array.from(hiddenIterable || []));
  if (storage && typeof storage.setItem === 'function') {
    try { storage.setItem(STORAGE_KEY, JSON.stringify({ hidden: list })); } catch { /* 忽略存储异常 */ }
  }
  return new Set(list);
}

function isModuleVisible(id, hiddenSet) {
  const key = String(id || '').trim();
  if (!key || PROTECTED_IDS.has(key)) return true;
  if (hiddenSet instanceof Set) return !hiddenSet.has(key);
  if (Array.isArray(hiddenSet)) return !hiddenSet.includes(key);
  return true;
}

function setModuleVisible(storage, id, visible) {
  const key = String(id || '').trim();
  if (!key || !SAFE_ID_RE.test(key)) return { ok: false, reason: 'invalid-id', hidden: [...readHiddenModules(storage)] };
  if (PROTECTED_IDS.has(key)) return { ok: false, reason: 'protected', hidden: [...readHiddenModules(storage)] };
  const set = readHiddenModules(storage);
  if (visible) set.delete(key); else set.add(key);
  const next = writeHiddenModules(storage, set);
  return { ok: true, hidden: [...next] };
}

function resetAllVisible(storage) {
  writeHiddenModules(storage, []);
  return { ok: true, hidden: [] };
}

// 隐藏规则豁免全局搜索专用探针（data-hub-search-probe），保证 Ctrl+K / 设置搜索仍可直达已隐藏入口（P1-2）；
// 同时保留 data-hub-probe 不豁免，使「更多」与「6 大类分组」按用户隐藏设置收起。
// 隐藏规则组容器（rail-group-rules）时一并隐藏组内子按钮，防止 6 大类分组继续显示其子入口。
function buildHideCss(hiddenSet) {
  const ids = normalizeHiddenList(Array.from(hiddenSet || []));
  if (!ids.length) return '';
  return ids.flatMap(id => {
    const base = `:root[data-hub-hidden-modules~="${id}"]:not([data-hub-search-probe]) #scene-rail #${id}`;
    return id === 'rail-group-rules'
      ? [`${base} { display: none !important; }`, `${base} .btn-shell-nav { display: none !important; }`]
      : [`${base} { display: none !important; }`];
  }).join('\n');
}

function applyHiddenModules(doc, hiddenSet) {
  if (!doc || !doc.documentElement) return;
  const ids = normalizeHiddenList(Array.from(hiddenSet || []));
  if (ids.length) doc.documentElement.dataset.hubHiddenModules = ids.join(' ');
  else delete doc.documentElement.dataset.hubHiddenModules;
  let style = doc.getElementById('hub-module-visibility-style');
  if (!ids.length) {
    if (style) style.textContent = '';
    return;
  }
  if (!style && doc.head) {
    style = doc.createElement('style');
    style.id = 'hub-module-visibility-style';
    doc.head.appendChild(style);
  }
  if (style) style.textContent = buildHideCss(ids);
}

function ensureUiStyle(doc) {
  if (!doc || !doc.head || doc.getElementById('hub-modvis-ui-style')) return;
  const style = doc.createElement('style');
  style.id = 'hub-modvis-ui-style';
  style.textContent = UI_CSS;
  doc.head.appendChild(style);
}

// 动态收集当前版本真实存在的侧栏入口（不列出版本已裁掉的按钮，也不列出受保护的核心入口）。
function discoverModules(doc, hiddenSet = new Set()) {
  if (!doc || !doc.querySelector) return [];
  const nav = doc.querySelector('#scene-rail .rail-navigation');
  const util = doc.querySelector('#scene-rail .rail-utilities');
  const candidates = [
    ...(nav ? [...nav.children] : []),
    ...(util ? [...util.querySelectorAll(':scope > .btn-shell-nav[id]')] : []),
  ];
  const root = doc.documentElement;
  const view = doc.defaultView;
  const savedHidden = root?.dataset?.hubHiddenModules;
  const probing = !!(root && typeof root.setAttribute === 'function' && !root.hasAttribute('data-hub-probe'));
  if (probing) root.setAttribute('data-hub-probe', '');
  if (savedHidden !== undefined) delete root.dataset.hubHiddenModules;
  const out = [];
  const seen = new Set();
  try {
    for (const el of candidates) {
      const id = el && el.id;
      if (!id || !SAFE_ID_RE.test(id) || PROTECTED_IDS.has(id) || seen.has(id)) continue;
      if (el.hidden || el.style?.display === 'none') continue;
      // 如果被版本裁剪样式永久隐藏（如 progress-view.css / edition-trim），则不展示给用户开关。
      try {
        if (view?.getComputedStyle && view.getComputedStyle(el).display === 'none') continue;
      } catch {}
      seen.add(id);
      const meta = MODULE_CATALOG[id] || {};
      const labelNode = el.querySelector?.('.btn-label') || el.querySelector?.('.rail-group-trigger .btn-label');
      const label = meta.label || (labelNode?.textContent || el.getAttribute?.('aria-label') || el.title || id).trim().split(/\s*·\s*/)[0];
      const rawTitle = (el.title || el.querySelector?.('.rail-group-trigger')?.title || '').trim();
      const desc = meta.desc || (rawTitle.includes('·') ? rawTitle.split('·').slice(1).join('·').replace(/\s*·\s*长按调整顺序$/, '').trim() : '');
      out.push({ id, label, desc, visible: isModuleVisible(id, hiddenSet) });
    }
  } finally {
    if (savedHidden !== undefined) root.dataset.hubHiddenModules = savedHidden;
    if (probing) root.removeAttribute('data-hub-probe');
  }
  return out;
}

function mount({ document: doc, window: win = doc && doc.defaultView, storage = null } = {}) {
  if (!doc) return null;
  let store = storage;
  if (!store) { try { store = win?.localStorage || null; } catch { store = null; } }

  let hidden = readHiddenModules(store);
  applyHiddenModules(doc, hidden);

  function notify() {
    applyHiddenModules(doc, hidden);
    if (typeof win?.CustomEvent === 'function' && typeof doc.dispatchEvent === 'function') {
      doc.dispatchEvent(new win.CustomEvent('hub:module-visibility-changed', { detail: { hidden: [...hidden] } }));
    }
  }

  function setVisible(id, visible) {
    const res = setModuleVisible(store, id, visible);
    if (!res.ok) return res;
    hidden = new Set(res.hidden);
    notify();
    return res;
  }

  function resetAll() {
    const res = resetAllVisible(store);
    hidden = new Set();
    notify();
    return res;
  }

  function list() {
    return discoverModules(doc, hidden);
  }

  function renderCheckboxes(host) {
    const items = list();
    if (!items.length) {
      host.innerHTML = '<span class="cfg-modvis-meta">当前没有可折叠的额外入口。</span>';
      return 0;
    }
    host.innerHTML = items.map(item => ''
      + `<label class="cfg-modvis-item" data-modvis-id="${esc(item.id)}">`
      + `  <input type="checkbox" data-modvis-toggle="${esc(item.id)}"${item.visible ? ' checked' : ''}>`
      + `  <span><strong>${esc(item.label)}</strong>${item.desc ? `<small>${esc(item.desc)}</small>` : ''}</span>`
      + '</label>').join('');
    return items.filter(i => !i.visible).length;
  }

  function mountSettingsSection(container) {
    if (!container || doc.getElementById('cfg-module-visibility')) return null;
    ensureUiStyle(doc);
    const wrap = doc.createElement('div');
    wrap.className = 'cfg-action cfg-modvis';
    wrap.id = 'cfg-module-visibility';
    wrap.dataset.settingsPage = 'general';

    const head = doc.createElement('div');
    head.className = 'cfg-modvis-head';
    const labelBox = doc.createElement('div');
    labelBox.className = 'cfg-action-label';
    const title = doc.createElement('strong');
    title.textContent = '左侧栏模块显示';
    const note = doc.createElement('span');
    note.className = 'cfg-modvis-meta';
    labelBox.append(title, note);

    const actions = doc.createElement('div');
    actions.className = 'cfg-modvis-actions';
    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'cfg-jump';
    resetBtn.textContent = '全部恢复显示';
    const expandBtn = doc.createElement('button');
    expandBtn.type = 'button';
    expandBtn.className = 'cfg-jump';
    expandBtn.textContent = '按需显隐';
    actions.append(resetBtn, expandBtn);
    head.append(labelBox, actions);

    const grid = doc.createElement('div');
    grid.className = 'cfg-modvis-grid';
    grid.hidden = true;
    wrap.append(head, grid);

    let expanded = false;
    const syncUi = () => {
      const hiddenCount = renderCheckboxes(grid);
      note.textContent = hiddenCount
        ? `默认全部开启；当前已隐藏 ${hiddenCount} 个不常用入口（主页与设置始终保留）。`
        : '默认全部开启（与原版完全一致）；可按需勾选隐藏自己不用的入口。';
      resetBtn.hidden = hiddenCount === 0;
      grid.hidden = !expanded;
      expandBtn.textContent = expanded ? '收起列表' : '按需显隐';
    };

    expandBtn.addEventListener('click', () => { expanded = !expanded; syncUi(); });
    resetBtn.addEventListener('click', () => { resetAll(); syncUi(); });
    grid.addEventListener('change', event => {
      const input = event.target?.closest?.('input[data-modvis-toggle]');
      if (!input) return;
      setVisible(input.dataset.modvisToggle, input.checked);
      syncUi();
    });
    doc.addEventListener('hub:module-visibility-changed', syncUi);
    container.appendChild(wrap);
    syncUi();
    return { element: wrap, sync: syncUi, expand: () => { expanded = true; syncUi(); } };
  }

  function openDialog() {
    ensureUiStyle(doc);
    const existing = doc.getElementById('hub-modvis-dialog');
    if (existing) existing.remove();
    const dialog = doc.createElement('dialog');
    dialog.id = 'hub-modvis-dialog';
    dialog.className = 'hub-dialog modvis-dialog';
    dialog.setAttribute('aria-label', '左侧栏模块显示开关');
    dialog.innerHTML = ''
      + '<h2>左侧栏模块显示</h2>'
      + '<p class="modvis-dialog-sub">默认全部开启；取消勾选即可把不常用的入口从左侧栏隐藏，随时可再勾回（主页与设置始终保留）。</p>'
      + '<div class="cfg-modvis-grid" data-modvis-list></div>'
      + '<div class="modvis-dialog-foot">'
      + '  <button type="button" class="hub-button" data-modvis-reset>全部恢复显示</button>'
      + '  <button type="button" class="hub-button hub-button-primary" data-modvis-close>完成</button>'
      + '</div>';
    const grid = dialog.querySelector('[data-modvis-list]');
    const resetBtn = dialog.querySelector('[data-modvis-reset]');
    const repaint = () => {
      const hiddenCount = renderCheckboxes(grid);
      if (resetBtn) resetBtn.disabled = hiddenCount === 0;
    };
    grid.addEventListener('change', event => {
      const input = event.target?.closest?.('input[data-modvis-toggle]');
      if (!input) return;
      setVisible(input.dataset.modvisToggle, input.checked);
      repaint();
    });
    dialog.addEventListener('click', event => {
      if (event.target?.closest?.('[data-modvis-close]')) { dialog.close(); dialog.remove(); return; }
      if (event.target?.closest?.('[data-modvis-reset]')) { resetAll(); repaint(); }
    });
    dialog.addEventListener('cancel', () => dialog.remove());
    doc.body.appendChild(dialog);
    repaint();
    dialog.showModal();
    return dialog;
  }

  const api = {
    list,
    isVisible: id => isModuleVisible(id, hidden),
    setVisible,
    resetAll,
    hiddenIds: () => [...hidden],
    mountSettingsSection,
    openDialog,
  };
  if (win) win.__hubModuleVisibility = api;
  return api;
}

module.exports = {
  STORAGE_KEY,
  PROTECTED_IDS,
  MODULE_CATALOG,
  normalizeHiddenList,
  readHiddenModules,
  writeHiddenModules,
  isModuleVisible,
  setModuleVisible,
  resetAllVisible,
  buildHideCss,
  applyHiddenModules,
  discoverModules,
  mount,
};
