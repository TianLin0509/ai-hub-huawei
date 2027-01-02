'use strict';
// 顶栏「样式」按钮（2026-12-22）：经典 / 清爽、内容宽度、单屏 / 双屏、全屏收进一个小面板。
// 原来的按钮都还在页面上（只是不显示），这里替用户点它们：状态、快捷键、各模块接线一处不改。
const SV = d => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  style: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  single: '<rect x="3" y="4" width="18" height="16" rx="2"/>', two: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  full: '<path d="M8 3H3v5M16 3h5v5M21 16v5h-5M3 16v5h5"/>', caret: '<path d="m7 10 5 5 5-5"/>',
};
function installToolbarStylePanel({ document, window }) {
  const bar = document.getElementById('app-toolbar');
  if (!bar || document.getElementById('btn-toolbar-style')) return null;
  const { t } = require('../core/i18n');
  const $ = s => document.querySelector(s);
  const make = (id, html, title) => { const b = document.createElement('button'); b.type = 'button'; b.id = id; b.className = 'toolbar-style-btn'; b.innerHTML = html; b.title = title; return b; };
  const exit = make('btn-exit-split', `${SV(ICON.single)}<span>${t('退出双屏')}</span>`, t('回到单屏，保留当前会话'));
  const btn = make('btn-toolbar-style', `${SV(ICON.style)}<span>${t('样式')}</span>${SV(ICON.caret)}`, t('外观、内容宽度、布局、全屏'));
  btn.setAttribute('aria-haspopup', 'dialog'); btn.setAttribute('aria-expanded', 'false');
  exit.hidden = true;
  const anchor = document.getElementById('w3-login-pill') || document.getElementById('toolbar-window-controls');
  if (anchor) anchor.before(exit, btn); else bar.append(exit, btn);
  bar.classList.add('has-style-panel');
  let panel = null;

  const layout = v => $(`#session-layout-buttons [data-session-layout="${v}"]`);
  const shown = el => !!el && !el.hidden && !el.disabled && !el.closest('[hidden]');
  const isSplit = () => shown(layout('two')) && layout('two').getAttribute('aria-pressed') === 'true';
  const rows = () => {
    const width = v => $(`#card-width-switch [data-card-width="${v}"]`), quick = $('#btn-card-width');
    const pick = v => $(`#cp-view-toggle [data-card-style-pick="${v}"]`);
    return [
      ...(window.__paperLayout?.supported() ? [{
        label: t('工作区'), items: [['paper', t('一张纸')], ['original', t('原布局')]].map(([v, text]) => ({
          v, text, on: window.__paperLayout.mode() === v, el: { click: () => window.__paperLayout.setMode(v) },
        })),
      }] : []),
      { label: t('外观'), key: 'Ctrl+Shift+L', items: [['classic', t('经典')], ['clean', t('清爽')]].map(([v, text]) => ({ v, text, el: pick(v), on: pick(v)?.getAttribute('aria-selected') === 'true' })) },
      // 宽度只在会话卡片视图、两侧确有空位（或已经调宽）时有意义，和原按钮同一条件。
      { label: t('内容宽度'), off: !shown(quick), items: [['standard', t('标准')], ['wide', t('宽')], ['fill', t('铺满')]].map(([v, text]) => ({ v, text, el: width(v), on: width(v)?.getAttribute('aria-pressed') === 'true' })) },
      { label: t('布局'), off: !shown(layout('single')), items: [['single', t('单屏')], ['two', t('双屏')]].map(([v, text]) => ({ v, text, icon: ICON[v], el: layout(v), on: layout(v)?.getAttribute('aria-pressed') === 'true' })) },
      // R2-2 字号单源化（2026-12-25）：顶栏样式面板与设置「正文字号」(#cfg-card-font-size) 读写同一像素值并立即落盘。
      ...(() => {
        const slider = $('#cfg-card-font-size');
        if (!slider) return [];
        const cur = Number(document.documentElement?.dataset?.cardFontSize || slider.value) || 15;
        const choices = [14, 15, 17, 19];
        const nearest = choices.reduce((best, n) => (Math.abs(n - cur) < Math.abs(best - cur) ? n : best), 15);
        return [{
          label: t('正文字号'),
          items: choices.map(px => ({
            v: `font-${px}`,
            text: `${px}px`,
            on: cur === px || (!choices.includes(cur) && nearest === px),
            el: {
              click() {
                slider.value = String(px);
                const out = $('#cfg-card-font-size-value');
                if (out) out.textContent = `${px}px`;
                require('./card-display-settings').applyCardDisplaySettings(document, {
                  cardFontSize: px,
                  cardFontFamily: $('#cfg-card-font-family')?.value,
                });
                slider.dispatchEvent(new window.Event('input', { bubbles: true }));
                try { require('electron')?.ipcRenderer?.invoke?.('save-config', { cardFontSize: px })?.catch?.(() => {}); } catch { /* 单测无 electron 环境 */ }
              },
            },
          })),
        }];
      })(),
    ].filter(r => !r.off && r.items.every(i => i.el));
  };
  function paint() {
    if (exit.hidden === isSplit()) exit.hidden = !isSplit();
    if (!panel) return;
    const focus = panel.contains(document.activeElement) ? document.activeElement.dataset.key : '';
    panel.replaceChildren();
    for (const r of rows()) {
      const row = document.createElement('div'); row.className = 'ts-row';
      const label = document.createElement('label'); label.textContent = r.label;
      const seg = document.createElement('span'); seg.className = 'ts-seg'; seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', r.label);
      for (const i of r.items) {
        const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(!!i.on)); b.dataset.key = r.label + i.text; b.dataset.pick = i.v;
        b.innerHTML = i.icon ? SV(i.icon) : ''; b.append(i.text);
        b.addEventListener('click', () => { i.el.click(); window.requestAnimationFrame(paint); });
        seg.append(b);
      }
      row.append(label, seg);
      if (r.key) { const k = document.createElement('kbd'); k.textContent = r.key; row.append(k); }
      panel.append(row);
    }
    const full = $('#btn-session-immersive');
    if (shown(full)) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'ts-full'; b.dataset.key = 'full';
      b.innerHTML = `${SV(ICON.full)}<span></span><kbd></kbd>`; b.querySelector('span').textContent = t('全屏'); b.querySelector('kbd').textContent = t('Esc 退出');
      b.addEventListener('click', () => { close(); full.click(); });
      panel.append(b);
    }
    if (focus) [...panel.querySelectorAll('button')].find(b => b.dataset.key === focus)?.focus();
  }
  function close() { panel?.remove(); panel = null; btn.classList.remove('on'); btn.setAttribute('aria-expanded', 'false'); }
  function open() {
    panel = document.createElement('div'); panel.id = 'toolbar-style-panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', t('样式'));
    document.body.append(panel);
    btn.classList.add('on'); btn.setAttribute('aria-expanded', 'true');
    paint();
    const r = btn.getBoundingClientRect(), w = panel.getBoundingClientRect().width;
    panel.style.top = `${Math.round(r.bottom + 8)}px`;
    panel.style.left = `${Math.max(8, Math.min(Math.round(r.right - w), window.innerWidth - w - 8))}px`;
  }
  btn.addEventListener('click', () => { if (panel) close(); else open(); });
  exit.addEventListener('click', () => { close(); layout('single')?.click(); });
  document.addEventListener('mousedown', e => { if (panel && !panel.contains(e.target) && !btn.contains(e.target)) close(); }, true);
  document.addEventListener('keydown', e => { if (panel && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); btn.focus(); } }, true);
  window.addEventListener('resize', close);
  window.addEventListener('hub:card-font-size', paint);
  // 会话刷新会把相同的布局状态写回工具栏。按下和松开之间重建菜单，
  // 鼠标就落在两个不同的按钮上，浏览器不会发出原按钮的点击事件。
  const mo = new window.MutationObserver(changes => {
    if (!panel || changes.some(m => m.target.getAttribute(m.attributeName) !== m.oldValue)) paint();
  });
  mo.observe(bar, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['aria-pressed', 'aria-selected', 'hidden'] });
  const width = document.getElementById('card-width-switch');
  if (width) mo.observe(width, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['aria-pressed'] });
  paint();
  return { open: () => panel || open(), close, isOpen: () => !!panel, paint };
}
module.exports = { installToolbarStylePanel };
