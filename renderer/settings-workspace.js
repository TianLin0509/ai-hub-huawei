'use strict';
const { GROUPS, ACTIONS } = require('./settings-navigation');

const ICON = {
  look:'M3 5h18v14H3zM9 5v14',
  sessions:'M3 6q0-2 2-2h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2zM3 10h18',
  alerts:'M10 20q2 3 4 0m-9-7V9a7 7 0 0 1 14 0v4l2 4H3l2-4Z',
  models:'m12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
  system:'M2 12h5l3-8 4 16 3-8h5',
  support:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm-3 6a3 3 0 1 1 5 2q-2 1-2 3m0 3v.1',
};
function mount({ document:doc, window:win, view, modal, bar, activate }) {
  const content = modal.querySelector('.config-modal-content');
  if (!content) return null;
  const head = content.querySelector('.config-modal-header');
  const menu = doc.getElementById('options-menu');
  const el = (tag, cls, value) => {
    const node = doc.createElement(tag);
    node.className = cls;
    if (tag === 'button') node.type = 'button';
    if (value) node.textContent = value;
    return node;
  };
  const nav = el('nav','cfg-sections');
  nav.id = 'cfg-sections';
  nav.setAttribute('aria-label','设置分类');
  const title = el('h3','cfg-page-title');
  const tabs = el('div','cfg-page-head');
  const timing = el('span','cfg-page-timing');
  const timingByPage = {
    general:'更改即时生效', appearance:'界面字体即时生效，卡片正文需保存',
    display:'定位到最新提问需保存，其余偏好即时生效',
    files:'修改后点「保存更改」', advanced:'组队偏好需保存',
    accounts:'模型偏好需保存', server:'修改后点「保存更改」',
    resources:'更改即时生效', background:'更改即时生效', pet:'更改即时生效',
  };
  tabs.append(title, timing, bar);
  const remembered = new Map();
  const sections = GROUPS.map((g, i) => {
    if (i === 0 || i === 4) nav.append(el('span','cfg-section-caption',i === 0 ? '工作偏好' : '应用管理'));
    const button = el('button','cfg-section');
    button.dataset.cfgSection = g.id;
    button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + ICON[g.id] + '"/></svg>';
    button.append(el('span','',g.label));
    button.addEventListener('click', () => {
      const pages = Object.keys(g.pages);
      const id = remembered.get(g.id);
      activate(pages.includes(id) && present.has(id) ? id : pages.find(t => present.has(t)));
    });
    nav.append(button);
    return [g,button];
  });
  const update = el('button','cfg-quick-update','检查更新');
  const version = el('span','cfg-version');
  update.addEventListener('click', () => bound.get('options-check-update').button.click());
  nav.append(update,version);
  head.querySelector('h2').textContent = '设置';
  content.insertBefore(nav, head.nextSibling);
  view.before(tabs);

  // 不复制控件或存储，保留帐号页、外观选择器和第三方模块的原事件。
  const bound = new Map();
  function bindAction(spec) {
    const { id, tab, title, note, cta } = spec;
    const row = el('div','cfg-action');
    row.dataset.settingsPage = tab;
    const text = el('div','cfg-action-label');
    const label = el('strong','',title);
    const hint = el('span','',note);
    text.append(label,hint);
    const toggle = cta === 'switch';
    const button = el('button', toggle ? 'cfg-switch' : 'cfg-jump', toggle ? '' : cta);
    button.dataset.settingAction = id;
    button.setAttribute('aria-label',title);
    if (toggle) button.setAttribute('role','switch');
    button.addEventListener('click', () => {
      const target = doc.getElementById(id);
      if (!target || target.disabled) return;
      if (!toggle) {
        doc.getElementById('config-close').click();
        if (!modal.classList.contains('hidden')) return;
      }
      target.click();
      if (toggle) sync();
    });
    row.append(text);
    row.append(button);
    view.append(row);
    bound.set(id,{ row, button, hint, label, spec });
  }
  ACTIONS.forEach(bindAction);

  // 左侧功能栏单选（2026-12-25）：精简侧栏（默认）/ 完整侧栏 / 6 大类分组，同一时刻只生效一种。
  const { MODE_OPTIONS } = require('./rail-mode');
  const railModeRow = el('div', 'cfg-action cfg-rail-mode');
  railModeRow.id = 'cfg-rail-mode-row';
  railModeRow.dataset.settingsPage = 'general';
  const railModeHead = el('div', 'cfg-rail-mode-head');
  const railModeText = el('div', 'cfg-action-label');
  railModeText.append(el('strong', '', '左侧功能栏'), el('span', '', '同一时刻只生效一种；精简侧栏可在「更多」里挑选常用功能固定到左侧。'));
  const managePins = el('button', 'cfg-jump', '管理固定项');
  managePins.id = 'cfg-manage-pins';
  managePins.addEventListener('click', () => {
    doc.getElementById('config-close').click();
    if (modal.classList.contains('hidden')) {
      if (win.__hubRailMode?.openMore) win.__hubRailMode.openMore();
      else doc.getElementById('btn-hub-more')?.click();
    }
  });
  railModeHead.append(railModeText, managePins);
  const railModeGroup = el('div', 'cfg-rail-mode-group');
  railModeGroup.id = 'cfg-rail-mode';
  railModeGroup.setAttribute('role', 'radiogroup');
  railModeGroup.setAttribute('aria-label', '左侧功能栏');
  const railModeInputs = [];
  for (const opt of MODE_OPTIONS) {
    const card = el('label', 'cfg-rail-mode-opt');
    card.dataset.railMode = opt.value;
    const input = doc.createElement('input');
    input.type = 'radio';
    input.name = 'cfg-rail-mode';
    input.value = opt.value;
    input.id = 'cfg-rail-mode-' + opt.value;
    input.addEventListener('change', () => {
      if (!input.checked) return;
      win.__hubRailMode?.setMode?.(opt.value);
      syncRailModeUi();
    });
    const copy = el('span', 'cfg-rail-mode-copy');
    copy.append(el('strong', '', opt.label), el('small', '', opt.note));
    card.append(input, copy);
    railModeGroup.append(card);
    railModeInputs.push({ input, card, value: opt.value });
  }
  railModeRow.append(railModeHead, railModeGroup);
  view.append(railModeRow);
  function syncRailModeUi() {
    const api = win.__hubRailMode;
    railModeRow.hidden = !api;
    if (!api) return;
    const cur = api.mode || 'compact';
    managePins.hidden = cur !== 'compact';
    for (const { input, card, value } of railModeInputs) {
      const on = value === cur;
      input.checked = on;
      card.classList.toggle('is-selected', on);
    }
  }
  doc.addEventListener('hub:rail-mode-changed', syncRailModeUi);
  const layout = el('div','cfg-action cfg-layout');
  layout.dataset.settingsPage = 'general';
  const layoutLabel = el('label','cfg-action-label','首页样式');
  layoutLabel.htmlFor = 'cfg-home-layout';
  const select = el('select','');
  select.id = layoutLabel.htmlFor;
  for (const [id, name] of Object.entries(require('./hub-layout').LAYOUT_LABEL)) {
    const option = el('option','',name);
    option.value = id;
    select.append(option);
  }
  layout.append(layoutLabel,select);
  view.append(layout);
  select.addEventListener('change', async () => {
    select.disabled = true;
    try { await win.__hubHomeLayout.switchTo(select.value); }
    finally { select.value = win.__hubHomeLayout.layout; select.disabled = false; }
  });

  const { isPaletteLayout, setSearchLayout } = require('./search-palette');
  const searchLayout = el('div','cfg-action cfg-layout');
  searchLayout.dataset.settingsPage = 'general';
  const searchLabel = el('label','cfg-action-label','会话筛选样式');
  const searchSelect = el('select','');
  searchLabel.htmlFor = searchSelect.id = 'cfg-search-layout';
  for (const [value, name] of [['classic','整页'], ['palette','浮层（旧版）']]) {
    const option = el('option','',name);
    option.value = value;
    searchSelect.append(option);
  }
  searchSelect.value = isPaletteLayout(win.localStorage) ? 'palette' : 'classic';
  searchSelect.addEventListener('change', () => {
    setSearchLayout(win.localStorage, searchSelect.value);
    searchSelect.value = isPaletteLayout(win.localStorage) ? 'palette' : 'classic';
  });
  searchLayout.append(searchLabel, searchSelect);
  view.append(searchLayout);

  // 左侧栏模块按需显隐开关（#3355/#3580，默认全开，老用户与原版完全一致）。
  let modVisSection = null;
  try {
    const modVisApi = win.__hubModuleVisibility || require('./sidebar-module-visibility').mount({ document: doc, window: win });
    modVisSection = modVisApi?.mountSettingsSection?.(view) || null;
  } catch {}

  // 会话自动归档 / 一键归档入口（#3461：设置页搜索「自动归档」可直达并打开归档设置弹窗）。
  const autoArchiveRow = el('div', 'cfg-action');
  autoArchiveRow.id = 'cfg-auto-archive';
  autoArchiveRow.dataset.settingsPage = 'display';
  const autoArchiveText = el('div', 'cfg-action-label');
  autoArchiveText.append(el('strong', '', '会话自动归档'), el('span', '', '手动一键归档旧会话，或开启/关闭按时长自动归档（默认关闭）。'));
  const autoArchiveBtn = el('button', 'cfg-jump', '打开归档设置');
  autoArchiveBtn.addEventListener('click', () => {
    doc.getElementById('config-close')?.click();
    if (typeof win.__hubOpenArchiveDialog === 'function') void win.__hubOpenArchiveDialog();
    else doc.querySelector('#sidebar-archive-host .session-archive-quick')?.click();
  });
  autoArchiveRow.append(autoArchiveText, autoArchiveBtn);
  view.append(autoArchiveRow);

  // 工具选型与信息安全说明入口（#3289/#3606：反馈与帮助页按需一屏查阅）。
  const toolGuideRow = el('div', 'cfg-action');
  toolGuideRow.id = 'cfg-tool-security-guide';
  toolGuideRow.dataset.settingsPage = 'help';
  const toolGuideText = el('div', 'cfg-action-label');
  toolGuideText.append(el('strong', '', '工具选型与信息安全说明'), el('span', '', '一屏看清 CodeAgent、DSH、Claude Code 差异与适用场景，以及本机直连的安全口径。'));
  const toolGuideBtn = el('button', 'cfg-jump', '查看速查');
  toolGuideBtn.addEventListener('click', () => {
    doc.getElementById('config-close')?.click();
    try { require('./tool-selection-security-guide').openGuide({ document: doc, window: win, focus: 'tools' }); } catch {}
  });
  toolGuideRow.append(toolGuideText, toolGuideBtn);
  view.append(toolGuideRow);

  // 版本或扩展开关决定目标是否存在，动态注入的菜单命令也要有归属。
  function sync() {
    for (const source of menu?.querySelectorAll('.options-item[id]') || []) {
      if (!bound.has(source.id) && source.id !== 'options-settings' && source.id !== 'options-rail-groups' && !source.id.startsWith('options-compact-')) {
        bindAction({ id:source.id, tab:'components', title:source.textContent.trim(), cta:'打开' });
      }
    }
    syncRailModeUi();
    modVisSection?.sync?.();
    if (layout.hidden === !!win.__hubHomeLayout) layout.hidden = !win.__hubHomeLayout;
    if (!layout.hidden && !select.disabled) select.value = win.__hubHomeLayout.layout;
    for (const [id,{row,button,hint,spec}] of bound) {
      const source = doc.getElementById(id);
      const available = source && !source.hidden && (id === 'btn-theme' || win.getComputedStyle(source).display !== 'none');
      if (row.hidden === !!available) row.hidden = !available;
      if (!available) continue;
      button.disabled = !!source.disabled;
      if (spec.cta === 'switch') {
        const state = source.getAttribute('aria-checked') === 'true';
        button.setAttribute('aria-checked',String(state));
      }
      if (id === 'options-check-update') {
        update.disabled = button.disabled;
        const status = source.querySelector('.au-menu-status');
        const label = source.querySelector('.au-menu-label')?.textContent || '';
        version.textContent = source.dataset.currentVersion ? 'v' + source.dataset.currentVersion : '';
        hint.textContent = /\d+\.\d+\.\d+/.test(label) ? label.replace(/^⬆️\s*/, '')
          : status && !status.hidden && status.textContent ? status.textContent : spec.note;
        update.classList.toggle('has-news',source.classList.contains('update-has-unread'));
      }
    }
    update.hidden = bound.get('options-check-update').row.hidden;
  }
  let present = new Set();
  let current = '';
  function render(active, availableTabs) {
    present = availableTabs;
    const family = GROUPS.find(g => g.pages[active]);
    if (!family) return;
    remembered.set(family.id, active);
    for (const [g,b] of sections) {
      b.hidden = !Object.keys(g.pages).some(t => present.has(t));
      b.setAttribute('aria-pressed',String(g === family));
    }
    if (current !== active) {
      current = active;
      title.textContent = family.label;
      timing.textContent = timingByPage[active] || '';
      view.scrollTop = 0;
    }
    if (view.dataset.settingsPage !== active) view.dataset.settingsPage = active;
    if (active === 'agents' || active === 'ppt') {
      const wanted = active === 'ppt' ? 'ppt' : 'common';
      const toggle = view.querySelector('#cfg-feature-agents [data-fa-group="' + wanted + '"]');
      if (toggle?.getAttribute('aria-selected') === 'false') toggle.click();
    }
  }
  function place() {
    const search = view.querySelector(':scope > .hub-feature-search');
    if (search) head.insertBefore(search,head.querySelector('#config-close'));
  }
  return { sync, render, place };
}
module.exports = { mount };
