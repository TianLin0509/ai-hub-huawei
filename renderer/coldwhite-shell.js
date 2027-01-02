'use strict';

// Layout only: preserve each existing panel, IPC owner and stateful DOM element.
function installColdwhiteShell(doc = globalThis.document) {
  const app = doc?.getElementById('app-container');
  if (!app || doc.getElementById('hub-system-footer')) return;
  const badge = doc.getElementById('coldwhite-preview-label');
  if (badge && globalThis.process?.env?.CLAUDE_HUB_UI_PREVIEW === 'coldwhite') {
    badge.hidden = false;
    badge.textContent = '冷白预览 0.2';
  }
  const footer = doc.createElement('footer');
  footer.id = 'hub-system-footer';
  footer.setAttribute('aria-label', '系统、账户用量与网络状态；点击详情查看全部读数');
  footer.tabIndex = 0;
  const strip = doc.getElementById('sidebar-strip');
  if (strip) footer.append(strip);
  const usage = doc.getElementById('rail-usage');
  if (usage) footer.append(usage);
  const codeagentQuota = doc.getElementById('rail-codeagent-quota');
  if (codeagentQuota) footer.append(codeagentQuota);
  app.append(footer);
  require('./status-footer-layout').installStatusFooterLayout(doc);
  installHwShell(doc);
  const panelIds = ['team-page', 'teammates-page', 'avatar-page', 'weclaw-page', 'qingzhou-page', 'skill-plaza-page', 'web-workspace-page', 'cloud-page', 'hub-workspace', 'rules-panel', 'writing-panel', 'account-page', 'codeagent-accounts-page', 'xresearch-panel', 'study-panel', 'progress-panel', 'community-page', 'welink-blackboard-page'];
  const watched = new Set();
  const navigation = ['btn-home','btn-file-library','btn-rules','btn-assistant','btn-company-assistant','btn-annual-badges','btn-company-meeting','btn-company-ppt',
    'btn-company-rooms','paper-sessions',
    'btn-company-forum','btn-company-attendance','btn-profile','btn-community','btn-welink-blackboard','btn-research','btn-study','btn-progress','btn-wireless','btn-rail-memo','btn-rail-capabilities','btn-cloud','btn-team','btn-teammates','btn-avatar','btn-weclaw','btn-qingzhou','btn-skill-plaza','btn-web-workspace','btn-rail-accounts','btn-writing'];
  let scheduled = false;
  const sync = () => {
    scheduled = false;
    const visible = panelIds.some(id => {
      const panel = doc.getElementById(id);
      return panel && !panel.hidden && doc.defaultView.getComputedStyle(panel).display !== 'none';
    });
    app.classList.toggle('workspace-active', visible);
    const isVisible = id => {
      const e = doc.getElementById(id);
      return e && !e.hidden && doc.defaultView.getComputedStyle(e).display !== 'none';
    };
    let current = 'btn-home';
    if (isVisible('team-page')) {
      current = 'btn-team';
    } else if (isVisible('teammates-page')) {
      current = 'btn-teammates';
    } else if (isVisible('avatar-page')) {
      current = 'btn-avatar';
    } else if (isVisible('weclaw-page')) {
      current = 'btn-weclaw';
    } else if (isVisible('qingzhou-page')) {
      current = 'btn-qingzhou';
    } else if (isVisible('skill-plaza-page')) {
      current = 'btn-skill-plaza';
    } else if (isVisible('web-workspace-page')) {
      current = 'btn-web-workspace';
    } else if (isVisible('cloud-page')) {
      current = 'btn-cloud';
    } else if (isVisible('hub-workspace')) {
      current = doc.getElementById('hub-workspace').dataset.area === 'review' ? 'btn-rail-memo' : 'btn-rail-capabilities';
    } else {
      for (const [panel, button] of [['rules-panel','btn-rules'],['account-page','btn-rail-accounts'],['codeagent-accounts-page','btn-rail-accounts'],['writing-panel','btn-writing'],['xresearch-panel','btn-research'],['study-panel','btn-study'],['progress-panel','btn-progress']]) {
        if (isVisible(panel)) { current = button; break; }
      }
      if (current === 'btn-home' && doc.body.classList.contains('wireless-page-open')) current = 'btn-wireless';
      // 公司版「助理」页（core/company-assistant）
      if (current === 'btn-home' && doc.body.classList.contains('company-assistant-page-open')) current = 'btn-company-assistant';
      if (current === 'btn-home' && doc.body.classList.contains('annual-badges-page-open')) current = 'btn-annual-badges';
      if (current === 'btn-home' && doc.body.classList.contains('company-meeting-page-open')) current = 'btn-company-meeting';
      if (current === 'btn-home' && doc.body.classList.contains('company-ppt-page-open')) current = 'btn-company-ppt';
      if (current === 'btn-home' && doc.body.classList.contains('company-rooms-page-open')) current = 'btn-company-rooms';
      // 公司版「论坛」页（core/company-forum）
      if (current === 'btn-home' && doc.body.classList.contains('company-forum-page-open')) current = 'btn-company-forum';
      // 公司版「考勤」页（core/company-attendance）
      if (current === 'btn-home' && doc.body.classList.contains('company-attendance-page-open')) current = 'btn-company-attendance';
      // 「文件库」页（renderer/file-library-page.js，2026-12-11）；统一搜索结果页没有左栏入口，开着时左栏不标当前项
      if (current === 'btn-home' && doc.body.classList.contains('filelib-page-open')) current = 'btn-file-library';
      if (current === 'btn-home' && doc.body.classList.contains('unisearch-page-open')) current = '';
      // 「个人」页（renderer/profile-page.js）
      if (current === 'btn-home' && doc.body.classList.contains('profile-page-open')) current = 'btn-profile';
      // 「社区」页（renderer/community-page.js）
      if (current === 'btn-home' && doc.body.classList.contains('community-page-open')) current = 'btn-community';
      // 「WeLink (Beta)」公共黑板页（renderer/welink-blackboard-page.js）
      if (current === 'btn-home' && doc.body.classList.contains('welink-blackboard-page-open')) current = 'btn-welink-blackboard';
      // 左侧栏「网页」工作区、AI 网页会话与网页圆桌共用「网页」高亮
      if (current === 'btn-home' && (doc.body.classList.contains('web-workspace-page-open') || doc.body.classList.contains('web-roundtable-open') || doc.body.classList.contains('web-session-open'))) current = 'btn-web-workspace';
      if (current === 'btn-home' && (doc.body.classList.contains('assistant-session-active') || doc.body.classList.contains('assistant-page-open'))) current = 'btn-assistant';
    }
    if (current === 'btn-home' && ['library', 'chat', 'group'].includes(doc.documentElement?.dataset?.paperPage)) current = 'paper-sessions';
    for (const id of navigation) {
      const button = doc.getElementById(id);
      if (!button) continue;
      button.classList.toggle('cw-current', id === current);
      if (id === current) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    doc.dispatchEvent(new doc.defaultView.CustomEvent('hub:nav-current', { detail: current }));
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    // 切换整页时先更新输入与导航归属，后台窗口的下一帧可能要等一秒。
    if (doc.documentElement?.dataset?.paperPage) queueMicrotask(sync);
    else doc.defaultView.requestAnimationFrame(sync);
  };
  const observer = new doc.defaultView.MutationObserver(schedule);
  if (doc.documentElement) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-paper-page'] });
  observer.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
  const discover = () => {
    for (const id of panelIds) {
      const panel = doc.getElementById(id);
      if (panel && !watched.has(panel)) {
        watched.add(panel);
        observer.observe(panel, { attributes: true, attributeFilter: ['style', 'hidden', 'class', 'data-area'] });
      }
    }
    schedule();
  };
  // Observe panel mounting, not high-frequency conversation descendants.
  const mounts = new doc.defaultView.MutationObserver(discover);
  mounts.observe(doc.body, { childList: true });
  mounts.observe(app, { childList: true });
  discover();
}

// 公司版外壳换皮（定稿 CDCCBCC，样式见 styles/hw-shell.css）。只加外观钩子：
// data-hw-shell 打开换皮；分组标题是不可聚焦的说明节点；data-hw-rail 按导航实际宽度切换宽 / 窄两种排版。
// 不移动、不替换任何按钮，顺序靠 CSS order。
const HW_NAV_CAPS = [['work', '工作'], ['tools', '工具'], ['community', '社区']];
function installHwShell(doc, target = require('../core/distribution').target) {
  if (target !== 'company') return false;
  const root = doc.documentElement, rail = doc.getElementById('scene-rail');
  root.dataset.hwShell = '1';
  const list = rail?.querySelector('.rail-navigation');
  if (list && !list.querySelector('.hw-nav-cap')) {
    for (const [key, text] of HW_NAV_CAPS) {
      const cap = doc.createElement('div');
      cap.className = 'hw-nav-cap'; cap.dataset.cap = key; cap.setAttribute('aria-hidden', 'true'); cap.textContent = text;
      list.append(cap);
    }
  }
  const mode = () => { root.dataset.hwRail = (rail?.getBoundingClientRect().width || 0) >= 150 ? 'wide' : 'narrow'; };
  // 切换宽版后立即和过渡结束后各量一次，不只依赖尺寸监听（窗口在后台时它不一定触发）。
  installHwRailPref(doc, doc.defaultView?.localStorage, () => { mode(); doc.defaultView?.setTimeout?.(mode, 300); });
  mode();
  const View = doc.defaultView;
  if (rail && View?.ResizeObserver) new View.ResizeObserver(mode).observe(rail);
  return true;
}

// 导航默认是图标栏；「设置」菜单里可切回带文字的宽版，选择存在本机。
const HW_RAIL_PREF_KEY = 'hub.hwRailWide';
function readHwRailWide(storage) {
  try { return storage?.getItem(HW_RAIL_PREF_KEY) === '1'; } catch { return false; }
}
function installHwRailPref(doc, storage = doc.defaultView?.localStorage, onChange = null) {
  const root = doc.documentElement;
  const apply = wide => {
    if (wide) root.dataset.hwRailPref = 'wide'; else delete root.dataset.hwRailPref;
    if (item) {
      item.setAttribute('aria-checked', wide ? 'true' : 'false');
      item.textContent = wide ? '☰ 加宽导航栏 ✓' : '☰ 加宽导航栏';
    }
  };
  const menu = doc.getElementById('options-menu');
  let item = menu?.querySelector('#options-rail-wide') || null;
  if (menu && !item) {
    item = doc.createElement('div');
    item.className = 'options-item'; item.id = 'options-rail-wide';
    item.setAttribute('role', 'menuitemcheckbox');
    item.title = '让图标和名称并排显示，关闭后恢复窄栏。';
    item.addEventListener('click', () => {
      const wide = !readHwRailWide(storage);
      try { storage?.setItem(HW_RAIL_PREF_KEY, wide ? '1' : '0'); } catch {}
      apply(wide);
      menu.style.display = 'none';
      onChange?.(wide);
    });
    const anchor = menu.querySelector('.options-divider');
    if (anchor) menu.insertBefore(item, anchor); else menu.append(item);
  }
  apply(readHwRailWide(storage));
  return item;
}

module.exports = { installColdwhiteShell, installHwShell, installHwRailPref, HW_RAIL_PREF_KEY };
