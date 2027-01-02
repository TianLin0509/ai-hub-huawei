'use strict';

// 工作区的呈现与会话的生命周期分开。主页只让列表暂时让出宽度，
// 不拆换会话树，也不修改其他页面和老布局使用的折叠、宽度、分组偏好。
const STYLE_KEY = 'hub.workspaceStyle';
const icons = {
  chat: 'M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3Z',
  write: 'M13 5H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-6M17 3a2 2 0 0 1 3 3L11 15l-4 1 1-4z',
  group: 'M3 5h14v10H9l-4 3v-3H3zM20 9h1v10h-2v2l-4-2h-4',
  search: 'M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM15.5 15.5 21 21',
  plus: 'M4 12h16M12 4v16',
  shield: 'M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6zM9 12l2 2 4-5',
  arrow: 'M12 20V4m-7 7 7-7 7 7',
  down: 'M6 9l6 6 6-6',
  more: 'M5 12h.5M12 12h.5M19 12h.5',
};
function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[name]}"/></svg>`;
}
function pageFor(view, target, browsing) {
  if (view === '主页') return browsing ? 'library' : 'home';
  if (target?.type === 'meeting' && (!view || view === '群聊')) return 'group';
  if (!view && target?.type === 'session') return 'chat';
  return 'other';
}
function homeChoice(records, allowed, kinds = []) {
  const record = records.find(row => row.kind && row.kind !== 'powershell' && row.taskMode !== 'native' && allowed(row.kind));
  const first = allowed('codeagent') ? 'codeagent' : kinds.find(kind => kind && kind !== 'powershell' && allowed(kind));
  return record || { kind: first || 'codeagent' };
}
function mount({ document: doc, window: win, ipcRenderer, launchCenter, showToast, droppedFilePath,
  readText, currentView, current, available, select, search, showSidebar, reflow }) {
  if (require('../core/distribution').target !== 'company') return null;
  const root = doc.documentElement;
  const byId = id => doc.getElementById(id);
  const side = byId('session-sidebar'), rail = byId('scene-rail'), home = byId('btn-home');
  const portals = doc.querySelector('.home-welcome-portals');
  if (!side || !rail || !home || !portals) return null;
  const make = (tag, cls, markup = '') => {
    const e = doc.createElement(tag); e.className = cls; e.innerHTML = markup; return e;
  };
  function button(id, title, content, action) {
    const b = make('button', 'paper-control', content);
    b.id = id; b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
    b.addEventListener('click', action);
    return b;
  }

  let mode = 'paper', browsing = false, last = null, openedCollapsed = false, outside = false;
  try { if (win.localStorage.getItem(STYLE_KEY) === 'original') mode = 'original'; }
  catch (error) { console.warn('[paper-layout] 无法读取外观设置', error); }
  const supported = () => root.dataset.displayMode !== 'phone' && !['agent', 'office'].includes(root.dataset.hubLayout);
  const enabled = () => mode === 'paper' && supported();
  const active = () => ['library', 'chat', 'group'].includes(root.dataset.paperPage);

  const tab = button('paper-sessions', '会话', icon('chat') + '<span>会话</span>', () => locate(true));
  tab.setAttribute('aria-controls', 'session-sidebar');
  const write = button('paper-write', '新建会话', icon('write'), () => launchCenter.open('session'));
  home.after(write, tab);
  const headline = make('div', 'paper-control paper-identity', '<strong>AI HUB-H</strong>');
  headline.append(button('paper-search', '搜索会话', icon('search'), search));
  side.prepend(headline);
  const create = button('paper-group', '新建 AI 群聊', icon('group'), () => launchCenter.open('group'));
  byId('new-session-wrapper').querySelector('.launch-split').append(create);
  const compose = make('div', 'paper-control paper-compose', `
    <div id="paper-input" role="textbox" aria-label="输入任务" aria-multiline="true" contenteditable="plaintext-only" data-placeholder="写下任务，或者粘贴材料…"></div>
    <div class="paper-status" role="status"></div><div class="paper-tools"></div>`);
  portals.before(compose);
  const input = compose.querySelector('#paper-input'), tools = compose.querySelector('.paper-tools');
  const status = compose.querySelector('.paper-status');
  const attach = make('button', 'paper-control', icon('plus'));
  attach.id = 'paper-attach'; attach.type = 'button'; attach.title = '添加文件'; attach.setAttribute('aria-label', attach.title);
  const permission = button('paper-permission', '选择权限模式', icon('shield')+'<span></span>', () => configure(true));
  const model = button('paper-model', '选择模型与工作目录', '<i class="ai-logo"></i><span></span>'+icon('down'), () => configure(false));
  const send = button('paper-send', '新建会话并发送', icon('arrow'), () => void submit());
  tools.append(attach, permission, model, send);
  let choice, pending = false;
  const { normalizeKind } = require('./quick-launch-rank');
  const { KIND_META } = require('./launch-f1');
  const keys = require('./composer-enter-key');
  function refreshChoice() {
    const rows = win.LaunchF1?.history.list() || [];
    const kinds = [...doc.querySelectorAll('#new-session-menu [data-kind].new-session-option:not([hidden])')].map(el => normalizeKind(el.dataset.kind));
    choice = homeChoice(rows, kind => kinds.includes(normalizeKind(kind)), kinds);
    const kind = normalizeKind(choice.kind);
    const name = KIND_META[kind]?.name || choice.kind;
    model.querySelector('i').className = 'ai-logo logo-' + kind;
    model.querySelector('span').textContent = choice.modelLabel || choice.model || name;
    model.title = [name, choice.modelLabel, choice.workspace?.path || choice.workspacePath, '选择模型与工作目录'].filter(Boolean).join(' · ');
    permission.querySelector('span').textContent = choice.permissionLabel || '权限设置';
    send.title = require('../core/i18n').t('用 {0} 新建会话并发送 · {1}', name, keys.sendKeyName(win.localStorage));
  }
  byId('cfg-composer-enter')?.addEventListener('change', () => win.queueMicrotask(refreshChoice));
  function task(permissions = false) {
    const text = readText(input).trim();
    if (text.length > 8000) { showToast('启动中心的初始指令最多 8000 字，请缩短或改用附件。', 'warn'); return null; }
    const version = draftVersion;
    return { text, kind: choice.kind, permissions, accepted() {
      if (draftVersion === version && readText(input).trim() === text) input.replaceChildren();
    } };
  }
  function configure(permissions) {
    if (pending) return;
    const t = task(permissions);
    if (!t) return;
    launchCenter.open('session', { kind: t.kind });
    if (!win.LaunchF1?.useHomeTask(t, true) && t.text) showToast('当前启动方式不接收提问，内容仍保留在主页。', 'warn');
  }
  async function submit() {
    if (pending) return;
    const t = task();
    if (!t) return;
    if (!t.text) { input.focus(); return; }
    const f1 = win.LaunchF1;
    if (!f1 || !win.SidebarQuickLaunch || !choice.at || ['missing', 'repair'].includes(f1.kindState(normalizeKind(t.kind)))) {
      configure(false); return;
    }
    pending = send.disabled = true;
    send.setAttribute('aria-busy', 'true');
    try {
      const created = await win.SidebarQuickLaunch.trigger(normalizeKind(t.kind), t);
      if (!created && byId('new-session-menu').style.display === 'none') showToast('会话尚未创建，内容保留在主页。', 'info');
    } finally {
      pending = send.disabled = false;
      send.removeAttribute('aria-busy');
    }
  }
  let draftVersion = 0;
  input.addEventListener('input', () => { draftVersion++; });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || outside) return;
    const mode = keys.readMode(win.localStorage);
    if (keys.isNewlineKey(e, mode)) {
      e.preventDefault(); e.stopPropagation();
      doc.execCommand('insertLineBreak');
      return;
    }
    if (!keys.isSendKey(e, mode)) return;
    e.preventDefault(); e.stopPropagation();
    if (!e.repeat) void submit();
  });
  const files = require('./file-attachments');
  win.attachContenteditablePasteImage(input, { collapseLongText: true, imageChips: true });
  require('./composer-paste-chips').attachPasteChipBehaviors(input, { document: doc, window: win });
  files.bindFileAttachments({ document: doc, target: compose, button: attach, filePath: droppedFilePath,
    onError: error => showToast('添加附件失败：' + error.message, 'error'),
    onFiles: async paths => {
      const insert = files.captureAttachmentTarget(input, { document: doc, window: win, atEnd: true });
      const items = await files.prepareFilePaths(ipcRenderer, paths);
      insert(items, { chips: true, imageChips: true, prefix: readText(input).trim() ? '\n' : '' });
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
      input.focus();
    },
  });
  require('./voice-input').attachVoiceInput({
    input, rail: tools, getStatusHost: () => status, getTarget: () => ({ id: 'home', project: choice?.workspace?.path || choice?.workspacePath || '' }),
    isActive: () => ['home', 'library'].includes(root.dataset.paperPage) && !pending && !outside,
  });
  tools.append(send);

  // 只有显式去「会话」才恢复上次所看目标。刷新、启动和主题变化不会唤醒休眠会话。
  function locate(fromTab = false) {
    if (!enabled() || (!fromTab && root.dataset.paperPage === 'other')) return false;
    if (fromTab && root.dataset.paperPage === 'other') {
      require('./fullpage-hide').hideOtherFullPages(win);
      home.click();
      outside = false;
    }
    const focused = ['group', 'chat'].includes(root.dataset.paperPage);
    if (!focused && last && available(last)) {
      Promise.resolve(select(last)).catch(e => showToast('打开会话失败：' + e.message, 'error'));
      return true;
    }
    if (!focused) {
      browsing = true;
      sync('主页');
    }
    const tabs = win.__hubSidebarV3;
    if (tabs && tabs.tab() !== 'session') tabs.setTab('session');
    const selected = side.querySelector('.session-item.active, .session-item.selected, [aria-current="true"]');
    selected?.scrollIntoView({ block: 'nearest' });
    selected?.focus({ preventScroll: true });
    return true;
  }
  function returnHome() { browsing = false; outside = false; sync(); }
  function sync(view = currentView()) {
    const target = current();
    // 清爽外观将导航收进会话栏的菜单，主页也必须留出这个入口。
    const next = enabled() ? pageFor(outside ? 'other' : view, target, browsing || root.dataset.cardStyle === 'clean') : '';
    if (next === 'chat' || next === 'group') { last = target; browsing = false; }
    const changed = next !== (root.dataset.paperPage || '');
    if (changed) {
      if (next) root.dataset.paperPage = next;
      else delete root.dataset.paperPage;
    }
    if (changed) {
      if (active()) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    if (active() && byId('app-container').classList.contains('sidebar-collapsed')) {
      openedCollapsed = true;
      showSidebar();
    } else if (!next && openedCollapsed) {
      openedCollapsed = false;
      win.__hubSidebar?.restore();
    }
    if (changed && (next === 'home' || next === 'library')) refreshChoice();
  }
  function setMode(next) {
    if (!['paper', 'original'].includes(next) || next === mode) return;
    mode = next; browsing = false;
    try { win.localStorage.setItem(STYLE_KEY, mode); }
    catch (error) { showToast('外观已切换，本次设置未能保存。', 'warn'); }
    sync();
    reflow();
  }
  // 复用外壳识别全屏页的结果，避免复制各业务页面的打开、关闭条件。
  doc.addEventListener('hub:nav-current', e => {
    const next = !['btn-home', 'paper-sessions'].includes(e.detail);
    if (outside !== next) { outside = next; sync(); }
  });
  new win.MutationObserver(() => { sync(); reflow(); }).observe(root, { attributes: true, attributeFilter: ['data-display-mode', 'data-hub-layout', 'data-card-style'] });
  sync();
  if (enabled()) reflow();
  function composerTools(rail, before, onResize) {
    const b = make('button', 'paper-control paper-more', icon('more'));
    b.type = 'button';
    function update(expanded) {
      b.title = expanded ? '收起会话工具' : '更多会话工具';
      b.setAttribute('aria-label', b.title);
      b.setAttribute('aria-expanded', String(expanded));
      rail.classList.toggle('paper-expanded', expanded);
    }
    update(false);
    b.addEventListener('click', () => { update(!rail.classList.contains('paper-expanded')); onResize(); });
    rail.insertBefore(b, before);
  }
  return { locate, sync, returnHome, composerTools, setMode, mode: () => mode, supported };
}
module.exports = { mount, homeChoice, pageFor, STYLE_KEY };
