'use strict';

// 底栏「分享」（2026-12-09 同事建议、产品负责人定做）：在「用户群」右边。点一下就把
// 「一句介绍 + 最新版下载链接 + 用户群二维码」复制进剪贴板（文字、图文、卡片图三种格式一次写入），
// 用户自己去 WeLink 粘贴发给同事；同时弹出小卡片预览要发的内容，另给「只复制链接」「只复制二维码图片」兜底。
// 分享内容从主进程读（core/hub-share/share-config.js：内源 Pages 远端 → 缓存 → 默认值），这里只管界面和画卡片。
const shareConfig = require('../core/hub-share/share-config.js');

const PANEL_ID = 'hub-share-panel';
const BUTTON_TITLE = '一键分享：复制 AI HUB-H 下载链接和用户群二维码，去 WeLink 粘贴发给同事';
const COPIED_TITLE = '已复制，去 WeLink 粘贴发给同事吧';
const AUTO_CLOSE_MS = 8000;
const CONFIG_WAIT_MS = 1500;
const CARD = { width: 720, height: 300, qr: 236, pad: 32 };

const state = { open: false, busy: false };

const ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false"><circle cx="12" cy="3.6" r="1.9" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="4" cy="8" r="1.9" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="12" cy="12.4" r="1.9" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.7 7.1l4.6-2.6M5.7 8.9l4.6 2.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

function shareButtonHtml({ busy = state.busy, open = state.open } = {}) {
  return `<button type="button" class="strip-hub-share" data-hub-share aria-haspopup="dialog" aria-controls="${PANEL_ID}" aria-expanded="${open ? 'true' : 'false'}"${busy ? ' aria-busy="true"' : ''} title="${BUTTON_TITLE}">${ICON}<span class="strip-hub-share-label">${busy ? '复制中…' : '分享'}</span></button>`;
}

const STYLE = `
#${PANEL_ID} { position:fixed; z-index:2200; width:340px; max-width:calc(100vw - 16px); box-sizing:border-box; padding:12px 14px; border:1px solid var(--border-mid, #c9d1dc); border-radius:10px; background:var(--surface-overlay, #fff); color:var(--fg-default, #1f2933); box-shadow:var(--shadow-lg, 0 8px 26px rgba(20,35,55,.12)); font:12px/1.6 var(--font-sans, 'Microsoft YaHei', sans-serif); }
#${PANEL_ID}[hidden] { display:none; }
#${PANEL_ID} .hs-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; }
#${PANEL_ID} .hs-head strong { font-size:13px; }
#${PANEL_ID}[data-state='ok'] .hs-head strong { color:var(--status-success, #1a7f37); }
#${PANEL_ID}[data-state='error'] .hs-head strong { color:var(--status-danger, #c62828); }
#${PANEL_ID} .hs-close { flex:none; width:22px; height:22px; border:0; border-radius:5px; background:transparent; color:var(--fg-muted, #66707d); font-size:16px; line-height:1; cursor:pointer; }
#${PANEL_ID} .hs-close:hover { background:var(--surface-hover, #eef1f5); }
#${PANEL_ID} .hs-card { display:block; width:100%; aspect-ratio:${CARD.width} / ${CARD.height}; border:1px solid var(--border-subtle, #e3e7ee); border-radius:6px; }
#${PANEL_ID} .hs-card[hidden] { display:none; }
#${PANEL_ID} .hs-text { margin:8px 0 0; color:var(--fg-muted, #66707d); white-space:pre-wrap; word-break:break-all; max-height:8.4em; overflow-y:auto; }
#${PANEL_ID} .hs-actions { display:flex; gap:8px; margin-top:8px; }
#${PANEL_ID} .hs-actions button { height:26px; padding:0 10px; border:1px solid var(--brand, #3478f6); border-radius:6px; background:transparent; color:var(--brand, #3478f6); font:inherit; cursor:pointer; }
#${PANEL_ID} .hs-actions button:hover { background:var(--brand-tint, #eaf2ff); }
#${PANEL_ID} .hs-actions button[hidden] { display:none; }
#${PANEL_ID} .hs-actions button:disabled { opacity:.6; cursor:default; }
#${PANEL_ID} .hs-status { min-height:18px; margin:6px 0 0; color:var(--fg-muted, #66707d); }
#${PANEL_ID} .hs-status[data-level='error'] { color:var(--status-danger, #c62828); }
#sidebar-strip .strip-hub-share { cursor:pointer; white-space:nowrap; }
#sidebar-strip .strip-hub-share:focus-visible { outline:2px solid var(--brand, #3478f6); outline-offset:1px; }
#sidebar-strip .strip-hub-share[aria-busy='true'] { cursor:progress; }
`;

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function panelHtml() {
  return '<div class="hs-head"><strong data-hs-title>正在准备分享内容…</strong><button type="button" class="hs-close" data-hs-close aria-label="关闭">×</button></div>'
    + '<img class="hs-card" data-hs-card alt="分享卡片预览：二维码、介绍和下载链接" hidden>'
    + '<p class="hs-text" data-hs-text></p>'
    + '<div class="hs-actions"><button type="button" data-hs-copy="link" title="只复制介绍文字和下载链接（WeLink 粘贴一定能出来）">只复制链接</button>'
    + '<button type="button" data-hs-copy="image" title="只复制分享卡片图片（含用户群二维码）">只复制二维码图片</button>'
    + '<button type="button" data-hs-retry hidden>重试</button></div>'
    + '<p class="hs-status" data-hs-status role="status" aria-live="polite"></p>';
}

// 卡片上显示的短链接：主机名 + 末段文件名，完整链接在文字格式里。
function shortLink(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname.split('/').filter(Boolean).pop() || '';
    return tail ? `${u.hostname}/…/${tail}` : u.hostname;
  } catch { return String(url || ''); }
}

// 二维码模块矩阵（true = 黑块）。纠错级别 M，与群码一致够手机扫。
function qrMatrix(text) {
  const qr = require('../core/vendor/qrcode-generator.js')(0, 'M');
  qr.addData(String(text)); qr.make();
  const n = qr.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => qr.isDark(r, c)));
}

function wrapLines(ctx, text, maxWidth, maxLines) {
  const lines = []; let line = '';
  for (const ch of Array.from(String(text))) {
    if (ctx.measureText(line + ch).width > maxWidth && line) { lines.push(line); line = ch; if (lines.length === maxLines) break; }
    else line += ch;
  }
  if (lines.length < maxLines && line) lines.push(line);
  return lines;
}

// 分享卡片图（白底，浅深主题都一样，粘到 WeLink 里对方看得清）：左边用户群二维码，右边标题、介绍、扫码提示和短链接。
function renderShareCard(doc, config) {
  const canvas = doc.createElement('canvas');
  canvas.width = CARD.width; canvas.height = CARD.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法生成卡片图片');
  const font = "'Microsoft YaHei', 'PingFang SC', sans-serif";
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, CARD.width, CARD.height);
  ctx.strokeStyle = '#dfe4ea'; ctx.lineWidth = 2; ctx.strokeRect(1, 1, CARD.width - 2, CARD.height - 2);
  const matrix = qrMatrix(config.groupQrText);
  const quiet = 2; const cells = matrix.length + quiet * 2;
  const cell = Math.floor(CARD.qr / cells); const size = cell * cells;
  const qx = CARD.pad; const qy = Math.round((CARD.height - size) / 2);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(qx, qy, size, size);
  ctx.fillStyle = '#111111';
  matrix.forEach((row, r) => row.forEach((dark, c) => { if (dark) ctx.fillRect(qx + (c + quiet) * cell, qy + (r + quiet) * cell, cell, cell); }));
  const tx = qx + size + 28; const tw = CARD.width - tx - CARD.pad;
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#1f2933'; ctx.font = `700 30px ${font}`; ctx.fillText('AI HUB-H', tx, 44);
  ctx.fillStyle = '#3478f6'; ctx.fillRect(tx, 88, 36, 3);
  ctx.fillStyle = '#334155'; ctx.font = `400 18px ${font}`;
  const intro = wrapLines(ctx, config.intro, tw, 3);
  intro.forEach((line, i) => ctx.fillText(line, tx, 106 + i * 27));
  const y = 106 + intro.length * 27 + 14;
  ctx.fillStyle = '#3478f6'; ctx.font = `600 17px ${font}`; ctx.fillText(`WeLink 扫码加入 ${config.groupName}`, tx, y, tw);
  if (config.downloadUrl) {
    ctx.fillStyle = '#66707d'; ctx.font = `400 14px ${font}`;
    wrapLines(ctx, `下载：${shortLink(config.downloadUrl)}`, tw, 2).forEach((line, i) => ctx.fillText(line, tx, y + 32 + i * 20));
  }
  return canvas.toDataURL('image/png');
}

function dataUrlToBytes(dataUrl) {
  const base64 = String(dataUrl).split(',')[1] || '';
  return Uint8Array.from(Buffer.from(base64, 'base64'));
}

function attachHubShare({ document: doc, ipcRenderer, onOpen, timers = globalThis } = {}) {
  const strip = doc && doc.getElementById('sidebar-strip');
  if (!strip || !ipcRenderer || doc.getElementById(PANEL_ID)) return null;
  const style = doc.createElement('style');
  style.id = 'hub-share-style'; style.textContent = STYLE;
  doc.head.appendChild(style);
  const panel = doc.createElement('section');
  panel.id = PANEL_ID; panel.hidden = true;
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', '一键分享 AI HUB-H');
  panel.innerHTML = panelHtml();
  doc.body.appendChild(panel);
  const $ = sel => panel.querySelector(sel);
  const title = $('[data-hs-title]'); const status = $('[data-hs-status]');
  const card = $('[data-hs-card]'); const preview = $('[data-hs-text]'); const retry = $('[data-hs-retry]');
  const button = () => strip.querySelector('[data-hub-share]');
  let closeTimer = null; let current = null;

  const syncButton = () => {
    const b = button(); if (!b) return;
    b.setAttribute('aria-expanded', state.open ? 'true' : 'false');
    if (state.busy) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy');
    const label = b.querySelector('.strip-hub-share-label'); if (label) label.textContent = state.busy ? '复制中…' : '分享';
  };
  const setStatus = (text, level) => { status.textContent = text || ''; if (level) status.dataset.level = level; else delete status.dataset.level; };
  function position() {
    if (panel.hidden) return;
    let rect = (button() || strip).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) rect = (doc.getElementById('footer-status-details') || strip).getBoundingClientRect();
    const width = doc.documentElement.clientWidth;
    panel.style.left = `${Math.max(8, Math.min(rect.right - panel.offsetWidth, width - panel.offsetWidth - 8))}px`;
    panel.style.bottom = `${Math.max(8, doc.documentElement.clientHeight - rect.top + 6)}px`;
  }
  function cancelAutoClose() { if (closeTimer) { timers.clearTimeout(closeTimer); closeTimer = null; } }
  // 几秒后自动收起；鼠标停在卡片上或焦点在卡片里时不收，移开后重新计时。
  function scheduleAutoClose() {
    cancelAutoClose();
    closeTimer = timers.setTimeout(() => {
      closeTimer = null;
      if (panel.matches?.(':hover') || panel.contains(doc.activeElement)) { scheduleAutoClose(); return; }
      close();
    }, AUTO_CLOSE_MS);
  }
  function open() {
    onOpen?.();
    state.open = true; panel.hidden = false; syncButton(); position();
  }
  function close() {
    cancelAutoClose();
    if (!state.open) return;
    state.open = false; panel.hidden = true; syncButton();
  }

  // 配置每次都问主进程（主进程自带 6 小时缓存，命中时不到 1 毫秒），渲染进程只合并同时在途的请求，不长期锁住结果，
  // 这样 Hub 长开时远端换了群码也能在 6 小时内用上。
  let inFlight = null; let lastGood = null;
  const fallbackConfig = () => lastGood || shareConfig.defaultShareConfig();
  function loadConfig(refresh = false) {
    if (!inFlight) {
      inFlight = Promise.resolve(ipcRenderer.invoke('hub-share:get-config', { refresh }))
        .then(res => { if (res && res.config) lastGood = res.config; return fallbackConfig(); })
        .catch(() => fallbackConfig())
        .finally(() => { inFlight = null; });
    }
    return inFlight;
  }
  // 点击时远端 1.5 秒还没回来：先用上次读到的磁盘缓存（没有才用默认值），不让用户等网络。
  async function configNow() {
    let timer = null;
    const fallback = new Promise(resolve => {
      timer = timers.setTimeout(() => {
        Promise.resolve(ipcRenderer.invoke('hub-share:get-config', { cachedOnly: true }))
          .then(res => resolve(res && res.source !== 'default' && res.config ? res.config : fallbackConfig()))
          .catch(() => resolve(fallbackConfig()));
      }, CONFIG_WAIT_MS);
    });
    try { return await Promise.race([loadConfig(), fallback]); } finally { timers.clearTimeout(timer); }
  }
  async function prepare() {
    const config = await configNow();
    const text = shareConfig.buildShareText(config);
    let image = '';
    try { image = renderShareCard(doc, config); } catch (error) { console.warn('[hub-share] 卡片生成失败：', error.message); }
    current = { config, text, image, html: shareConfig.buildShareHtml(config, image) };
    preview.textContent = text;
    if (image) { card.src = image; card.hidden = false; } else card.hidden = true;
    position();
    return current;
  }

  const LABEL = { all: '分享内容', link: '链接', image: '二维码图片' };
  async function copy(mode = 'all') {
    if (state.busy) return;
    state.busy = true; syncButton(); cancelAutoClose();
    const wasError = panel.dataset.state === 'error';
    retry.hidden = true; delete panel.dataset.state;
    // 上一次失败的标题不留着：整份复制或失败后再点单格式，都先改成进行中。
    if (mode === 'all' || wasError) title.textContent = '正在复制…';
    setStatus(mode === 'all' ? '' : `正在复制${LABEL[mode]}…`);
    for (const b of panel.querySelectorAll('[data-hs-copy]')) b.disabled = true;
    try {
      const data = current && mode !== 'all' ? current : await prepare();
      if (mode !== 'link' && !data.image) throw new Error('分享卡片图片没生成出来，可先点「只复制链接」');
      const payload = { mode, text: data.text, html: mode === 'all' ? data.html : '', png: mode === 'link' ? null : dataUrlToBytes(data.image) };
      const res = await ipcRenderer.invoke('hub-share:copy', payload);
      if (!res || !res.ok) throw new Error(res && res.error || '剪贴板写入失败');
      panel.dataset.state = 'ok';
      title.textContent = COPIED_TITLE;
      setStatus(mode === 'all' ? '剪贴板里有文字、图文和卡片图，WeLink 聊天框按 Ctrl+V 即可' : `已仅复制${LABEL[mode]}，去 WeLink 粘贴即可`);
      scheduleAutoClose();
      return res;
    } catch (error) {
      panel.dataset.state = 'error';
      title.textContent = '没复制成功';
      setStatus(`${error && error.message || '未知原因'}。点「重试」再试一次`, 'error');
      retry.hidden = false; retry.dataset.mode = mode;
      return { ok: false, error: error && error.message };
    } finally {
      state.busy = false; syncButton();
      for (const b of panel.querySelectorAll('[data-hs-copy]')) b.disabled = false;
    }
  }
  function share() {
    open();
    return copy('all');
  }

  strip.addEventListener('click', event => {
    if (!event.target.closest?.('[data-hub-share]')) return;
    event.preventDefault();
    void share();
  });
  panel.addEventListener('click', event => {
    if (event.target.closest('[data-hs-close]')) { close(); button()?.focus(); return; }
    if (event.target.closest('[data-hs-retry]')) { void copy(retry.dataset.mode || 'all'); return; }
    const target = event.target.closest('[data-hs-copy]');
    if (target) void copy(target.dataset.hsCopy);
  });
  panel.addEventListener('pointerleave', () => { if (state.open && !state.busy && panel.dataset.state === 'ok') scheduleAutoClose(); });
  doc.addEventListener('pointerdown', event => {
    if (state.open && !state.busy && !panel.contains(event.target) && !event.target.closest?.('[data-hub-share]')) close();
  }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape' && state.open) { close(); button()?.focus(); } });
  doc.defaultView?.addEventListener('resize', position);
  // 启动后空闲时先读一次配置，点按钮时多半已就绪。
  timers.setTimeout(() => { void loadConfig(); }, 3000);
  return { open, close, share, copy, isOpen: () => state.open, panel, loadConfig };
}

module.exports = { PANEL_ID, BUTTON_TITLE, COPIED_TITLE, AUTO_CLOSE_MS, shareButtonHtml, attachHubShare, renderShareCard, qrMatrix, shortLink, escapeText, _state: state };
