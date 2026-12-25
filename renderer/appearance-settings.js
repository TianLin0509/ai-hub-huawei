'use strict';
// 设置 →「字体与大小」页签（2026-12-08）：界面大小、界面字体、会话栏标题字号集中在一页，拖动或选择后立即生效。
// 界面大小和会话栏标题字号与「显示参数」面板（renderer/display-presets.js）读写同一份数据，两边改了互相同步；
// 界面字体只有一份，记在本机。卡片正文字号与字体风格仍是原来那两项（同一页签下方，随设置保存）。

const UI_FONT_KEY = 'hub.uiFontFamily.v1';
const DEFAULT_UI_FONT = 'system';
// 「系统默认」不覆盖任何字体，各主题与公司外壳保持原样。
const UI_FONT_CHOICES = Object.freeze([
  { id: 'system', label: '系统默认', families: [] },
  { id: 'yahei', label: '微软雅黑', families: ['Microsoft YaHei UI', 'Microsoft YaHei'] },
  { id: 'dengxian', label: '等线', families: ['DengXian', '等线'] },
  { id: 'sourcehan', label: '思源黑体', families: ['Source Han Sans SC', 'Source Han Sans CN', 'Noto Sans CJK SC', 'Noto Sans SC', '思源黑体'] },
]);
const UI_FONT_IDS = UI_FONT_CHOICES.map(c => c.id);

function normalizeUiFont(value) {
  const id = String(value || '').trim().toLowerCase();
  return UI_FONT_IDS.includes(id) ? id : DEFAULT_UI_FONT;
}

function uiFontStack(id) {
  const choice = UI_FONT_CHOICES.find(c => c.id === normalizeUiFont(id));
  if (!choice || !choice.families.length) return '';
  return choice.families.map(f => `"${f}"`).join(', ') + ', "Segoe UI", "Microsoft YaHei UI", sans-serif';
}

function loadUiFont(storage) {
  try { return normalizeUiFont(storage && storage.getItem(UI_FONT_KEY)); } catch (_) { return DEFAULT_UI_FONT; }
}

// 把界面字体套到全局：覆盖通用字体变量（公开版 --font-sans、公司外壳 --hw-font），卡片字体选「跟随界面字体」时也跟着变。
function applyUiFont(document, id) {
  const root = document && document.documentElement;
  if (!root || !root.style) return DEFAULT_UI_FONT;
  const font = normalizeUiFont(id);
  const stack = uiFontStack(font);
  for (const name of ['--hub-ui-font', '--font-sans', '--hw-font']) {
    if (stack) root.style.setProperty(name, stack); else root.style.removeProperty(name);
  }
  if (root.dataset) {
    if (stack) root.dataset.uiFont = font; else delete root.dataset.uiFont;
  }
  return font;
}

// 本机有没有装这个字体：同一段文字分别用「目标字体，后备字体」和「后备字体」量宽，两种后备下都一样宽说明没装。
function fontInstalled(document, families) {
  if (!families || !families.length) return true;
  let ctx = null;
  try { ctx = document.createElement('canvas').getContext('2d'); } catch (_) { ctx = null; }
  if (!ctx || typeof ctx.measureText !== 'function') return true; // 量不了就不拦，选了没装也只是回落到后备字体
  const sample = '界面字体永和 AaBbWwMm 0123'; // i18n-ignore 量字宽用的样本，不显示
  for (const family of families) {
    for (const fallback of ['monospace', 'serif']) {
      ctx.font = `20px ${fallback}`;
      const base = ctx.measureText(sample).width;
      ctx.font = `20px "${family}", ${fallback}`;
      if (Math.abs(ctx.measureText(sample).width - base) > 0.5) return true;
    }
  }
  return false;
}

// renderer.js 比设置弹窗的 HTML 先加载：界面字体马上套上，控件等页面解析完再接线。
function mountAppearanceSettings(options) {
  const { document, storage } = options;
  if (!document.getElementById('cfg-ui-zoom') && document.readyState === 'loading') {
    applyUiFont(document, loadUiFont(storage));
    let api = null;
    document.addEventListener('DOMContentLoaded', () => { api = wireAppearanceSettings(options); }, { once: true });
    return {
      paint() { api?.paint?.(); },
      refreshFonts() { api?.refreshFonts?.(); },
      get font() { return api ? api.font : loadUiFont(storage); },
    };
  }
  return wireAppearanceSettings(options);
}

function wireAppearanceSettings({ document, storage, displayPresets, tr = s => s }) {
  const zoom = document.getElementById('cfg-ui-zoom');
  const zoomValue = document.getElementById('cfg-ui-zoom-value');
  const font = document.getElementById('cfg-ui-font-family');
  const title = document.getElementById('cfg-session-title-font');
  const titleValue = document.getElementById('cfg-session-title-font-value');
  const note = document.getElementById('cfg-appearance-note');
  let currentFont = applyUiFont(document, loadUiFont(storage));
  if (!zoom || !font || !title || !displayPresets) return { paint() {}, refreshFonts() {}, get font() { return currentFont; } };

  // 没装的字体置灰并注明；当前选中的即使没装也保留可见，免得下拉框变空。
  let missing = [];
  const paintFontOptions = () => {
    missing = [];
    for (const option of font.options) {
      const choice = UI_FONT_CHOICES.find(c => c.id === option.value);
      if (!choice) continue;
      const installed = fontInstalled(document, choice.families);
      option.disabled = !installed && option.value !== currentFont;
      option.textContent = tr(choice.label) + (installed ? '' : tr('（本机未安装）'));
      if (!installed) missing.push(tr(choice.label));
    }
  };

  const paint = () => {
    const profile = displayPresets.profile;
    zoom.value = String(profile.zoomPercent ?? 100);
    if (zoomValue) zoomValue.textContent = `${zoom.value}%`;
    const titlePx = displayPresets.sessionTitleFont();
    title.value = String(titlePx);
    if (titleValue) titleValue.textContent = `${titlePx}px`;
    font.value = currentFont;
    if (note) {
      const parts = [];
      if (displayPresets.mode === 'phone') parts.push(tr('当前是手机显示模式，界面大小和标题字号按手机模式单独记住。'));
      if (missing.length) parts.push(tr('置灰的字体本机没有安装，装好后重开设置即可选择。'));
      note.textContent = parts.join(' ');
      note.hidden = !parts.length;
    }
  };

  zoom.addEventListener('input', () => { displayPresets.update('zoomPercent', Number(zoom.value)); paint(); });
  title.addEventListener('input', () => { displayPresets.update('sessionTitleFontSize', Number(title.value)); paint(); });
  // R2-2 字号单源化（2026-12-25）：设置「正文字号」(#cfg-card-font-size) 与 displayPresets.fontSize 双向同源同步。
  const cardSize = document.getElementById('cfg-card-font-size');
  const cardSizeValue = document.getElementById('cfg-card-font-size-value');
  let syncingCardFont = false;
  if (cardSize) {
    cardSize.addEventListener('input', () => {
      if (syncingCardFont) return;
      const px = Number(cardSize.value);
      if (!Number.isFinite(px)) return;
      syncingCardFont = true;
      try {
        if (displayPresets.mode !== 'phone' && typeof displayPresets.record === 'function') displayPresets.record('fontSize', px);
        document.defaultView?.dispatchEvent?.(new (document.defaultView.CustomEvent || CustomEvent)('hub:card-font-size', { detail: { cardFontSize: px } }));
      } finally { syncingCardFont = false; }
    });
  }
  font.addEventListener('change', () => {
    currentFont = applyUiFont(document, font.value);
    try { storage.setItem(UI_FONT_KEY, currentFont); } catch (_) {}
    paint();
  });
  for (const button of document.querySelectorAll('[data-appearance-reset]')) {
    button.addEventListener('click', () => {
      const field = button.dataset.appearanceReset;
      if (field === 'uiFont') {
        currentFont = applyUiFont(document, DEFAULT_UI_FONT);
        try { storage.removeItem(UI_FONT_KEY); } catch (_) {}
      } else displayPresets.update(field, null);
      paint();
    });
  }
  displayPresets.onChange((profile, mode) => {
    paint();
    if (!syncingCardFont && cardSize && mode !== 'phone' && Number.isFinite(Number(profile?.fontSize))) {
      const clamped = Math.max(13, Math.min(22, Math.round(Number(profile.fontSize))));
      const modalEl = document.getElementById('config-modal');
      if ((!modalEl || modalEl.classList.contains('hidden')) && String(cardSize.value) !== String(clamped)) {
        syncingCardFont = true;
        try {
          cardSize.value = String(clamped);
          if (cardSizeValue) cardSizeValue.textContent = `${clamped}px`;
          require('./card-display-settings').applyCardDisplaySettings(document, {
            cardFontSize: clamped,
            cardFontFamily: document.getElementById('cfg-card-font-family')?.value,
          });
        } finally { syncingCardFont = false; }
      }
    }
  });
  paintFontOptions();
  paint();
  // 每次打开设置重查一遍：字体可能刚装好，会话列表渲染后标题默认字号也能量准了。
  const modal = document.getElementById('config-modal');
  const Observer = document.defaultView && document.defaultView.MutationObserver;
  if (modal && typeof Observer === 'function') {
    new Observer(() => { if (!modal.classList.contains('hidden')) { paintFontOptions(); paint(); } })
      .observe(modal, { attributes: true, attributeFilter: ['class'] });
  }
  return {
    paint,
    refreshFonts() { paintFontOptions(); paint(); },
    get font() { return currentFont; },
  };
}

module.exports = {
  UI_FONT_KEY,
  DEFAULT_UI_FONT,
  UI_FONT_CHOICES,
  normalizeUiFont,
  uiFontStack,
  loadUiFont,
  applyUiFont,
  fontInstalled,
  mountAppearanceSettings,
};
