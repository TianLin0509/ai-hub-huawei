'use strict';
// 主页背景（2026-11-28 主页 v3）：成对背景随主题切换（浅色主题用 -light，深色主题用 -dark），
// 在「主题」菜单的「主页背景」面板里选：AI 角色（默认 p4）/ 中国风 / 纯色，外加「每次启动随机」。
// 选择存在 localStorage（和主题同一处），重启后保持。素材随包在 renderer/assets/home-bg/，清单见 index.json。
// 只在启动、主题切换、面板里换选择时改几个 CSS 变量，不加定时器。

const STORAGE_KEY = 'hub:homeBackground';
const ASSET_DIR = 'assets/home-bg/';
// 纯色只用主题里的色块，换主题跟着变。
const SOLIDS = Object.freeze([
  Object.freeze({ id: 'solid-1', name: '画布', group: 'solid', color: 'var(--surface-canvas)' }),
  Object.freeze({ id: 'solid-2', name: '浅灰', group: 'solid', color: 'var(--surface-sunken)' }),
  Object.freeze({ id: 'solid-3', name: '卡片白', group: 'solid', color: 'var(--surface-raised)' }),
  Object.freeze({ id: 'solid-4', name: '淡强调', group: 'solid', color: 'var(--brand-tint)' }),
]);
const TABS = Object.freeze([
  Object.freeze({ id: 'ai', label: 'AI 角色（默认）' }),
  Object.freeze({ id: 'cn', label: '中国风' }),
  Object.freeze({ id: 'solid', label: '纯色' }),
]);

function loadIndex() {
  const raw = require('./assets/home-bg/index.json');
  const items = (Array.isArray(raw.items) ? raw.items : []).filter(it => it && it.id && it.light && it.dark);
  return { default: items.some(it => it.id === raw.default) ? raw.default : (items[0] && items[0].id) || 'solid-1', items };
}

function isDarkTheme(theme) {
  const { DARK_THEME_IDS } = require('../core/theme-config.js');
  return DARK_THEME_IDS.includes(String(theme || ''));
}

function allChoices(index) {
  return index.items.concat(SOLIDS);
}

function readChoice(storage, index) {
  let parsed = null;
  try { parsed = JSON.parse(storage && storage.getItem(STORAGE_KEY) || 'null'); } catch { parsed = null; }
  const known = new Set(allChoices(index).map(it => it.id));
  return {
    id: parsed && known.has(parsed.id) ? parsed.id : index.default,
    random: !!(parsed && parsed.random),
  };
}

function writeChoice(storage, choice) {
  try { if (storage) storage.setItem(STORAGE_KEY, JSON.stringify({ id: choice.id, random: !!choice.random })); } catch { /* 存不下只影响下次启动 */ }
}

// 「每次启动随机」：从图片背景里随机挑一张（纯色不参与），本次会话内固定。
function startupId(index, choice, rand = Math.random) {
  if (!choice.random || !index.items.length) return choice.id;
  return index.items[Math.min(index.items.length - 1, Math.floor(rand() * index.items.length))].id;
}

// 当前主题下实际要画的东西。
function resolveBackground(index, id, theme) {
  const solid = SOLIDS.find(s => s.id === id);
  if (solid) return { kind: 'solid', id, color: solid.color };
  const item = index.items.find(it => it.id === id) || index.items.find(it => it.id === index.default);
  if (!item) return { kind: 'solid', id: SOLIDS[0].id, color: SOLIDS[0].color };
  const dark = isDarkTheme(theme);
  return { kind: 'image', id: item.id, file: dark ? item.dark : item.light, url: ASSET_DIR + (dark ? item.dark : item.light), position: item.position || 'right bottom', dark };
}

function escapeText(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function panelHtml(index, { tab, selected, random }) {
  const esc = escapeText;
  const thumb = it => `<button type="button" class="hbg-thumb${it.id === selected ? ' on' : ''}" data-hbg-pick="${esc(it.id)}" aria-pressed="${it.id === selected}" title="${esc(it.name)}">`
    + `<span style="background-image:url('${ASSET_DIR}${esc(it.light)}')"></span><span style="background-image:url('${ASSET_DIR}${esc(it.dark)}')"></span><em class="hbg-thumb-name">${esc(it.name)}</em></button>`;
  const list = group => index.items.filter(it => it.group === group);
  let body;
  if (tab === 'solid') {
    body = '<div class="hbg-sec"><b>纯色</b>最省资源，颜色跟着主题走</div><div class="hbg-solids">'
      + SOLIDS.map(s => `<button type="button" class="hbg-solid${s.id === selected ? ' on' : ''}" data-hbg-pick="${s.id}" aria-pressed="${s.id === selected}" title="${esc(s.name)}"><i class="hbg-swatch" style="background:${s.color}" aria-hidden="true"></i><span>${esc(s.name)}</span></button>`).join('') + '</div>';
  } else {
    const items = list(tab);
    body = `<div class="hbg-sec"><b>${tab === 'cn' ? '中国风' : 'AI 角色'}</b>成对背景：浅色主题用白天版，深色主题用夜景版</div>`
      + `<div class="hbg-thumbs${tab === 'cn' ? ' is-cn' : ''}">${items.map(thumb).join('')}</div>`
      + '<p class="hbg-note">每张左半浅色版、右半深色版，切换主题时自动换成对应那一张</p>';
  }
  return '<div class="hbg-head"><h3>主题 · 背景</h3>'
    + `<label class="hbg-random"><span>每次启动随机</span><input type="checkbox" role="switch" data-hbg="random"${random ? ' checked' : ''}><i aria-hidden="true"></i></label>`
    + '<button type="button" class="hbg-close" data-hbg="close" aria-label="关闭">✕</button></div>'
    + '<p class="hbg-sub">主页背景，只影响主页这一块；浅色、深色主题都可用</p>'
    + `<div class="hbg-tabs" role="tablist">${TABS.map(t => `<button type="button" role="tab" data-hbg-tab="${t.id}" aria-selected="${t.id === tab}">${esc(t.label)}</button>`).join('')}</div>`
    + body;
}

function mount({ document: doc, window: win = doc && doc.defaultView, storage = win && win.localStorage, rand = Math.random } = {}) {
  if (!doc) return null;
  const index = loadIndex();
  let choice = readChoice(storage, index);
  let current = startupId(index, choice, rand);
  let panel = null, tab = null;
  const root = doc.documentElement;
  const theme = () => (root && root.getAttribute('data-theme')) || '';

  function absoluteUrl(rel) {
    try { return new URL(rel, doc.baseURI || (win && win.location && win.location.href)).href; } catch { return rel; }
  }

  function apply() {
    const home = doc.getElementById('empty-state');
    if (!home) return null;
    const bg = resolveBackground(index, current, theme());
    home.dataset.homeBg = bg.kind;
    home.dataset.homeBgId = bg.id;
    if (bg.kind === 'image') {
      // 写成绝对地址：CSS 变量里的相对 url() 会按用到它的样式表（styles/）去解析，图就找不到了。
      home.style.setProperty('--home-bg-image', `url("${absoluteUrl(bg.url)}")`);
      home.style.setProperty('--home-bg-position', bg.position);
      home.style.removeProperty('--home-bg-color');
    } else {
      home.style.setProperty('--home-bg-image', 'none');
      home.style.setProperty('--home-bg-color', bg.color);
    }
    return bg;
  }

  function select(id) {
    if (!allChoices(index).some(it => it.id === id)) return false;
    choice = { ...choice, id };
    current = id;
    writeChoice(storage, choice);
    apply();
    renderPanel();
    return true;
  }
  function setRandom(on) {
    choice = { ...choice, random: !!on };
    writeChoice(storage, choice);
    renderPanel();
  }

  function groupOf(id) {
    const it = allChoices(index).find(x => x.id === id);
    return it ? it.group : 'ai';
  }
  function renderPanel() {
    if (!panel || panel.hidden) return;
    panel.innerHTML = panelHtml(index, { tab: tab || groupOf(current), selected: current, random: choice.random });
  }
  function close() { if (panel) panel.hidden = true; }
  function open() {
    if (!panel) {
      panel = doc.createElement('section');
      panel.id = 'home-bg-panel';
      panel.className = 'hbg-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', '主页背景');
      panel.addEventListener('click', event => {
        const t = event.target;
        if (!t || !t.closest) return;
        const pick = t.closest('[data-hbg-pick]');
        if (pick) { select(pick.dataset.hbgPick); return; }
        const tabBtn = t.closest('[data-hbg-tab]');
        if (tabBtn) { tab = tabBtn.dataset.hbgTab; renderPanel(); return; }
        if (t.closest('[data-hbg="close"]')) close();
      });
      panel.addEventListener('change', event => { if (event.target && event.target.dataset.hbg === 'random') setRandom(event.target.checked); });
      doc.addEventListener('keydown', event => { if (event.key === 'Escape' && panel && !panel.hidden) close(); });
      doc.addEventListener('mousedown', event => {
        if (!panel || panel.hidden || panel.contains(event.target)) return;
        if (event.target.closest && event.target.closest('#options-home-bg')) return;
        close();
      });
      doc.body.append(panel);
    }
    tab = groupOf(current);
    panel.hidden = false;
    renderPanel();
    return panel;
  }

  // 主题切换（data-theme 变化）时换成对应的浅/深那张。
  if (root && win && win.MutationObserver) new win.MutationObserver(() => apply()).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  const entry = doc.getElementById('options-home-bg');
  if (entry) entry.addEventListener('click', event => {
    event.stopPropagation();
    const menu = doc.getElementById('theme-menu'); if (menu) menu.style.display = 'none';
    const btn = doc.getElementById('btn-theme'); if (btn) btn.setAttribute('aria-expanded', 'false');
    open();
  });
  apply();
  const api = { apply, select, setRandom, open, close, current: () => ({ id: current, random: choice.random, saved: choice.id }) };
  if (win) win.__homeBackground = api;
  return api;
}

module.exports = { STORAGE_KEY, SOLIDS, TABS, loadIndex, isDarkTheme, readChoice, writeChoice, startupId, resolveBackground, panelHtml, mount };
