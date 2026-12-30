'use strict';
// 左侧栏「网页」工作区页（参考 AI HUB-C coding-web.js，适配公司版 HUB-H 浮岛外壳与精简侧栏「更多」入口）：
//   - 保留会话侧栏既有的「AI 网页与圆桌」分组与事件链，不破坏已有入口与单测；
//   - 提供一屏可达的网页圆桌新建入口、进行中的圆桌/独立网页直达列表，以及 8 家常用 AI 官网卡片；
//   - 打开或切走时与其他整页视图严格互斥，不留遮挡或残留态。

const { SITE_ORDER } = require('./launch-f3-web');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STATUS_LABEL = Object.freeze({
  running: '回答中',
  loading: '加载中',
  ready: '就绪',
  dormant: '休眠',
  error: '出错',
});
// 别的整页面板：body 上的类名，以及只改自己显隐的主区面板节点（对齐 skill-plaza-page.js）。
const OTHER_OPEN = /-page-open$|^(rules|hub-workspace|accounts|capabilities|web-session|web-roundtable)-open$/;
const PANEL_IDS = [
  'writing-panel', 'xresearch-panel', 'study-panel', 'progress-panel',
  'cloud-page', 'account-page', 'codeagent-accounts-page', 'rules-panel',
  'wireless-page', 'wireless-panel', 'hub-workspace', 'memo-panel',
  'team-page', 'avatar-page', 'weclaw-page', 'qingzhou-page',
  'skill-plaza-page', 'meeting-room-panel',
];
const IGNORED_NAV_IDS = new Set([
  'btn-web-workspace', 'btn-hub-more',
  'rail-pin', 'rail-edge-trigger', 'nav-edit-done', 'btn-options', 'btn-theme',
]);

function logoHtml(site) {
  const logo = site?.logo && /^[a-z0-9_-]+$/i.test(site.logo) ? site.logo : '';
  if (logo) return `<span aria-hidden="true" class="ai-logo logo-${esc(logo)} wwp-logo"></span>`;
  return `<span aria-hidden="true" class="wwp-logo wwp-letter">${esc(String(site?.siteName || site?.name || '?').slice(0, 1))}</span>`;
}

function buildSiteCardsHtml(sites = []) {
  const byKey = new Map((sites || []).map(item => [item.key, item]));
  const ordered = SITE_ORDER.map(key => byKey.get(key)).filter(Boolean);
  if (!ordered.length) return '<button type="button" class="wwp-site-card" data-wwp-act="new-web"><strong>选择 AI 网站</strong></button>';
  return ordered.map(site => `<button type="button" class="wwp-site-card" data-wwp-site="${esc(site.key)}">${logoHtml(site)}<strong>${esc(site.name)}</strong></button>`).join('');
}

function buildActiveHtml(tables = [], items = []) {
  const activeTables = Array.isArray(tables) ? tables : [];
  const standalone = (Array.isArray(items) ? items : []).filter(item => item && !item.roundtableId && item.customTitle !== '命令行代问');
  if (!activeTables.length && !standalone.length) return '';
  const tableRows = activeTables.map(t => {
    const members = Array.isArray(t.memberInfo) ? t.memberInfo : [];
    const logos = members.slice(0, 4).map(m => logoHtml({ logo: m.logo, siteName: m.name || m.site })).join('');
    const meta = t.busy ? '讨论中' : `${members.length || (t.members?.length || 0)} 位成员`;
    return `<button type="button" class="wwp-active-item" data-wwp-table="${esc(t.id)}">`
      + `<span class="wwp-active-logos">${logos}</span>`
      + `<span class="wwp-active-text"><strong>${esc(t.title || '新的圆桌')}</strong><small>网页圆桌 · ${esc(meta)}</small></span>`
      + `<span class="wwp-active-tag${t.busy ? ' is-busy' : ''}">${t.busy ? '进行中' : '进入'}</span>`
      + `</button>`;
  }).join('');
  const webRows = standalone.map(item => {
    const st = STATUS_LABEL[item.status] || '已打开';
    return `<button type="button" class="wwp-active-item" data-wwp-web="${esc(item.id)}">`
      + `${logoHtml(item)}`
      + `<span class="wwp-active-text"><strong>${esc(item.displayTitle || item.customTitle || item.title || item.siteName || item.site)}</strong><small>${esc(item.siteName || item.site)} · ${esc(st)}</small></span>`
      + `<span class="wwp-active-tag${item.status === 'running' ? ' is-busy' : ''}">${item.status === 'dormant' ? '唤醒' : '打开'}</span>`
      + `</button>`;
  }).join('');
  return `<section class="wwp-section" aria-label="进行中的圆桌与网页">`
    + `<div class="wwp-sec-head"><h2>进行中的圆桌与网页</h2><span class="wwp-sec-count">${activeTables.length + standalone.length} 项</span></div>`
    + `<div class="wwp-active-grid">${tableRows}${webRows}</div>`
    + `</section>`;
}

function createWebWorkspacePage({
  document,
  window,
  webUi,
  roundtableUi = null,
  launchCenter = null,
  closeOtherPanels = () => {},
  onShow = () => {},
  onClose = () => {},
  showToast = () => {},
}) {
  if (!document?.body || !webUi) return null;
  let page = document.getElementById('web-workspace-page');
  if (!page) {
    page = document.createElement('section');
    page.id = 'web-workspace-page';
    page.className = 'web-workspace-page';
    page.hidden = true;
    page.setAttribute('aria-label', 'AI 网页');
    page.innerHTML = `<div class="wwp-inner">
      <header class="wwp-head">
        <div class="wwp-title-wrap"><h1>AI 网页</h1><p>统一管理网页圆桌与各家 AI 官网会话</p></div>
        <div class="wwp-head-acts">
          <button type="button" class="wwp-btn" data-wwp-act="new-web">＋ 新建网页</button>
          ${roundtableUi ? '<button type="button" class="wwp-btn wwp-primary" data-wwp-act="new-roundtable">＋ 新建圆桌</button>' : ''}
        </div>
      </header>
      <section class="wwp-hero" aria-label="网页圆桌">
        <div class="wwp-hero-copy">
          <h2>AI 网页圆桌</h2>
          <p>多家 AI 同题作答，并排对照看原网页，互评后由队长汇总。</p>
        </div>
        ${roundtableUi ? '<button type="button" class="wwp-btn wwp-primary" data-wwp-act="new-roundtable">新建圆桌</button>' : ''}
      </section>
      <div class="wwp-active-host"></div>
      <section class="wwp-section" aria-label="常用 AI 网站">
        <div class="wwp-sec-head"><h2>常用网站</h2></div>
        <div class="wwp-sites"></div>
      </section>
      <p class="wwp-privacy">提问会发送给你选中的外部网站，请勿输入公司代码、内部文档或令牌。</p>
    </div>`;
    document.body.append(page);
  }

  const activeHost = page.querySelector('.wwp-active-host');
  const sitesHost = page.querySelector('.wwp-sites');
  let lastActiveHtml = null;
  let lastSitesHtml = null;
  let bodyObs = null;
  let panelWatch = null;
  let visibleAtOpen = new Set();

  const shown = el => Boolean(
    el && !el.hidden && (typeof window?.getComputedStyle === 'function'
      ? window.getComputedStyle(el).display !== 'none'
      : el.style?.display !== 'none')
  );

  function render() {
    if (page.hidden) return;
    const webState = webUi.state?.() || { items: [], sites: [] };
    const rtState = roundtableUi?.state?.() || { tables: [] };
    const activeHtml = buildActiveHtml(rtState.tables, webState.items);
    if (activeHtml !== lastActiveHtml) {
      activeHost.innerHTML = activeHtml;
      lastActiveHtml = activeHtml;
    }
    const sitesHtml = buildSiteCardsHtml(webState.sites);
    if (sitesHtml !== lastSitesHtml) {
      sitesHost.innerHTML = sitesHtml;
      lastSitesHtml = sitesHtml;
    }
  }

  function open() {
    try { closeOtherPanels(); } catch (error) { console.warn('[web-workspace] 收起其他视图失败：', error?.message); }
    page.hidden = false;
    document.body.classList.add('web-workspace-page-open');
    if (panelWatch) {
      panelWatch.disconnect();
      const panels = PANEL_IDS.map(id => document.getElementById?.(id)).filter(Boolean);
      visibleAtOpen = new Set(panels.filter(shown).map(el => el.id));
      for (const el of panels) panelWatch.observe(el, { attributes: true, attributeFilter: ['style', 'hidden', 'class'] });
    }
    render();
    onShow();
  }

  function close() {
    panelWatch?.disconnect();
    if (page.hidden && !document.body.classList.contains('web-workspace-page-open')) return;
    page.hidden = true;
    document.body.classList.remove('web-workspace-page-open');
    onClose();
  }

  function isOpen() {
    return !page.hidden;
  }

  // 双向自收起守卫（对齐 skill-plaza-page.js）：别的整页面板经 body 类名或主区显隐打开时自动收起。
  const ObserverCtor = window?.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
  if (ObserverCtor) {
    bodyObs = new ObserverCtor(() => {
      if (!isOpen()) return;
      const classes = typeof document.body.classList?.[Symbol.iterator] === 'function'
        ? [...document.body.classList]
        : String(document.body.className || '').split(/\s+/).filter(Boolean);
      if (classes.some(c => c !== 'web-workspace-page-open' && OTHER_OPEN.test(c))) close();
    });
    bodyObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    panelWatch = new ObserverCtor(records => {
      if (!isOpen()) return;
      for (const r of records) {
        if (shown(r.target) && !visibleAtOpen.has(r.target.id)) {
          close();
          return;
        }
      }
    });
  }

  // 点左侧栏其他入口时捕获阶段立即收起，排除当前页按钮、精简侧栏「更多」/固定开关、6 大类触发器与浮层菜单按钮。
  const onDocClick = event => {
    const b = event.target?.closest?.('#scene-rail button:not(.rail-cat), .btn-shell-nav');
    if (
      !b || !isOpen()
      || b.classList?.contains('rail-cat')
      || IGNORED_NAV_IDS.has(b.id)
      || b.classList?.contains('hub-rail-pin')
      || b.closest?.('.hub-rail-pin, #options-menu, #theme-menu')
      || b.dataset?.railGroupTrigger
    ) return;
    close();
  };
  document.addEventListener?.('click', onDocClick, true);

  page.addEventListener('click', event => {
    const tableBtn = event.target.closest?.('[data-wwp-table]');
    if (tableBtn && roundtableUi) {
      close();
      void roundtableUi.open({ tableId: tableBtn.dataset.wwpTable }).catch(err => showToast('打开圆桌失败：' + (err?.message || '请重试')));
      return;
    }
    const webBtn = event.target.closest?.('[data-wwp-web]');
    if (webBtn) {
      close();
      void webUi.open(webBtn.dataset.wwpWeb, { bypassSplit: true }).catch(err => showToast('打开网页失败：' + (err?.message || '请重试')));
      return;
    }
    const siteBtn = event.target.closest?.('[data-wwp-site]');
    if (siteBtn) {
      launchCenter?.open?.('web');
      window?.LaunchF3Web?.select?.(siteBtn.dataset.wwpSite);
      return;
    }
    const actBtn = event.target.closest?.('[data-wwp-act]');
    if (!actBtn) return;
    const act = actBtn.dataset.wwpAct;
    if (act === 'new-roundtable' && roundtableUi) {
      close();
      void roundtableUi.open({ setup: true }).catch(err => showToast('打开圆桌失败：' + (err?.message || '请重试')));
      return;
    }
    if (act === 'new-web') {
      launchCenter?.open?.('web');
    }
  });

  const unsubWeb = webUi.launchApi?.subscribe?.(() => render());
  const unsubRt = roundtableUi?.subscribe?.(() => render());

  return {
    element: page,
    open,
    close,
    isOpen,
    render,
    dispose() {
      document.removeEventListener?.('click', onDocClick, true);
      bodyObs?.disconnect();
      panelWatch?.disconnect();
      unsubWeb?.();
      unsubRt?.();
      close();
      page.remove();
    },
  };
}

module.exports = { createWebWorkspacePage, buildSiteCardsHtml, buildActiveHtml };
