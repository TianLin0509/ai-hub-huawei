'use strict';
// 点一下 = 用这个 Agent 上次的配置直接开新会话，走启动中心现成的「按上次配置启动」（launch-f1.js quickStart），
// 启动窗口在后台走完、不露面；要用户处理时（没登录、没模型、目录没了）才把窗口露出来。右键可固定或换成别的。
const rank = require('./quick-launch-rank');
const WAIT_LIMIT_MS = 90000;
const SILENT_LIMIT_MS = 15000; // 超过这个时间还没开好就把启动窗口露出来，让用户看到卡在哪一步

function installSidebarQuickLaunch({ document, window, storage = window.localStorage, toast = () => {}, allowed = () => true }) {
  const host = document.getElementById('sidebar-quick-launch');
  if (!host) return null;
  const { KIND_META } = require('./launch-f1');
  const t = require('../core/i18n').t || ((s, ...a) => s.replace(/\{(\d)\}/g, (_, i) => a[i]));
  const f1 = () => window.LaunchF1;
  const name = kind => (KIND_META[kind] || {}).name || kind;
  const choices = () => [...document.querySelectorAll('#new-session-menu .new-session-option[data-kind]')].map(b => b.dataset.kind)
    .filter((k, i, all) => k !== 'powershell' && all.indexOf(k) === i && allowed(k));
  const usable = kind => choices().includes(kind);
  let slots = rank.slotsAtStartup(storage, { allowed: usable }), busyKind = '', menu = null;

  const state = kind => (f1()?.kindState ? f1().kindState(kind) : 'ok');
  function tip(kind) {
    if (busyKind === kind) return t('正在启动 {0}…', name(kind));
    if (state(kind) === 'missing') return `${t('{0} 还没安装', name(kind))}\n${t('点一下打开安装，装好后自动开始会话')}`;
    if (state(kind) === 'repair') return `${t('{0} 已安装，但需要处理', name(kind))}\n${f1()?.repairPlan?.(kind) === 'manual' ? t('点一下查看原因和处理办法') : t('点一下查看原因并修复，修好后自动开始会话')}`;
    const last = f1()?.lastFor?.(kind);
    return `${name(kind)}\n${last ? last : t('用默认配置')}\n${t('点一下按上次配置直接开 · 右键可固定或更换')}`;
  }
  // 提示要在鼠标移上来之前就写好，否则第一次悬停不出提示；正在显示时原文在 data-hub-tip 里（hub-tooltip.js），改那一份，不再冒出系统提示。
  function setTip(b, text) { const attr = b.hasAttribute('data-hub-tip') ? 'data-hub-tip' : 'title'; if (b.getAttribute(attr) !== text) b.setAttribute(attr, text); }
  function paint() {
    slots.forEach((kind, i) => {
      let b = host.children[i];
      if (!b) { b = document.createElement('button'); b.type = 'button'; b.className = 'quick-launch-btn'; b.dataset.tipSide = 'bottom'; b.innerHTML = '<span aria-hidden="true"></span>'; host.append(b); }
      b.hidden = !kind;
      if (!kind) return;
      if (b.dataset.quickKind !== kind) { b.dataset.quickKind = kind; b.firstElementChild.className = `ai-logo logo-${kind}`; }
      b.dataset.slot = String(i);
      b.classList.toggle('is-missing', state(kind) === 'missing');
      const busy = busyKind === kind;
      b.classList.toggle('is-loading', busy);
      if (busy) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy');
      setTip(b, tip(kind));
      b.setAttribute('aria-label', t('用 {0} 开新会话', name(kind)));
    });
    host.hidden = !slots.some(Boolean);
  }

  const silent = on => { if (on) document.documentElement.dataset.quickLaunching = '1'; else delete document.documentElement.dataset.quickLaunching; };
  async function trigger(kind, homeTask = null) {
    if (!f1()?.quickStart) { document.getElementById('btn-new')?.click(); return false; }
    // 正在开的那个自己在转圈，再点不用说；点了别的要说一声。
    if (busyKind) { if (kind !== busyKind) toast(t('上一个会话还在创建，等它建好再点'), 'info'); return false; }
    closeMenu();
    if (['missing', 'repair'].includes(state(kind))) { f1().installKind(kind); return false; }
    busyKind = kind; paint();
    const wasOpen = document.getElementById('new-session-menu')?.style.display !== 'none';
    silent(!wasOpen);
    let created = false;
    const reveal = setTimeout(() => silent(false), SILENT_LIMIT_MS);
    const show = () => silent(false);
    try {
      const run = f1().quickStart(kind, { waitMs: WAIT_LIMIT_MS, ...(homeTask ? { homeTask } : {}) }); // 它自己开窗是同步的，下面只会听到用户手动打开的那次
      window.addEventListener('launch-center:session-opened', show);
      created = (await run)?.created === true;
    }
    catch (error) { toast(t('{0} 没能启动：{1}', name(kind), error?.message || t('原因未知')), 'error'); }
    finally { clearTimeout(reveal); window.removeEventListener('launch-center:session-opened', show); silent(false); busyKind = ''; paint(); }
    return created;
  }

  function closeMenu() { menu?.remove(); menu = null; }
  function openMenu(button) {
    closeMenu();
    const slot = Number(button.dataset.slot), kind = button.dataset.quickKind, pinned = rank.pins(storage)[slot] === kind;
    menu = document.createElement('div');
    menu.className = 'quick-launch-menu'; menu.setAttribute('role', 'menu');
    const item = (label, run, { logo = '', checked = false } = {}) => {
      const b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'menuitem');
      if (logo) { const s = document.createElement('span'); s.className = `ai-logo logo-${logo}`; s.setAttribute('aria-hidden', 'true'); b.append(s); }
      const text = document.createElement('span'); text.textContent = label; b.append(text);
      if (checked) { const c = document.createElement('em'); c.textContent = '✓'; b.append(c); }
      b.addEventListener('click', () => { closeMenu(); run(); paint(); });
      menu.append(b);
    };
    const line = text => { const d = document.createElement('div'); d.className = text ? 'ql-label' : 'ql-line'; d.textContent = text || ''; menu.append(d); };
    const head = document.createElement('div'); head.className = 'ql-head';
    const headLogo = document.createElement('span'); headLogo.className = `ai-logo logo-${kind}`; headLogo.setAttribute('aria-hidden', 'true');
    const headName = document.createElement('span'); headName.textContent = name(kind); head.append(headLogo, headName); menu.append(head);
    item(t('固定在这里'), () => { slots = pinned ? rank.unpin(storage, slot) : rank.pin(storage, slot, kind); }, { checked: pinned });
    line(); line(t('换成'));
    for (const other of choices()) if (other !== kind) item(name(other), () => { slots = rank.pin(storage, slot, other); }, { logo: other });
    line();
    item(t('恢复自动排列'), () => { slots = rank.resetAuto(storage, { allowed: usable }); });
    document.body.append(menu);
    const r = button.getBoundingClientRect(), m = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - m.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(r.bottom + 6, window.innerHeight - m.height - 8))}px`;
    menu.querySelector('button')?.focus();
  }

  host.addEventListener('click', event => { const b = event.target.closest('button[data-quick-kind]'); if (b) void trigger(b.dataset.quickKind); });
  host.addEventListener('contextmenu', event => { const b = event.target.closest('button[data-quick-kind]'); if (b) { event.preventDefault(); openMenu(b); } });
  host.addEventListener('mouseover', event => { if (event.target.closest('button[data-quick-kind]')) paint(); });
  document.addEventListener('mousedown', event => { if (menu && !menu.contains(event.target)) closeMenu(); }, true);
  document.addEventListener('keydown', event => {
    if (!menu) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const all = [...menu.querySelectorAll('button')], i = all.indexOf(document.activeElement);
      event.preventDefault(); all[(i + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
    }
  }, true);
  window.addEventListener('launch-center:created', event => rank.record(storage, event.detail?.record?.kind || event.detail?.session?.kind));
  // 装没装是后台查出来写到启动中心按钮上的（data-installed 和徽标）：一变就重画图标，不用等鼠标移上来。
  let queued = false;
  const watcher = new window.MutationObserver(() => { if (!queued) { queued = true; window.requestAnimationFrame(() => { queued = false; paint(); }); } });
  for (const b of document.querySelectorAll('#new-session-menu .new-session-option[data-kind]')) watcher.observe(b, { attributes: true, attributeFilter: ['data-installed', 'data-harness', 'hidden'], childList: true, characterData: true, subtree: true });
  paint();
  const api = { trigger, slots: () => slots.slice(), busy: () => busyKind, openMenu, paint };
  window.SidebarQuickLaunch = api;
  return api;
}
module.exports = { installSidebarQuickLaunch };
