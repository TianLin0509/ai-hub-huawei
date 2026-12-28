'use strict';

/**
 * 长文本粘贴块（2026-09-26）。
 *
 * 实测：往会话输入框粘贴 500 行（2.5 万字）主线程一次卡 1.15 秒，1000 行以上卡 30 秒以上
 * —— execCommand('insertText') 把每一行都变成 DOM 节点，代价随长度超线性增长。
 * CLI 的做法是只显示 `[Pasted text +N lines]`，原文留在内存里，提交时再展开。这里照做：
 *
 *   - 输入框里只插一个不可编辑的 <span class="fi-paste-chip">，原文存在本模块的 Map 里；
 *   - span 的文字是私用区字符包起来的 id（p1），font-size:0 不可见，
 *     看到的标签来自 ::before { content: attr(data-label) }；
 *   - 所以 innerText 读出来的是「标记」，expandPasteMarkers 把标记换回原文 ——
 *     发送、草稿、复制都经过它，发出去的内容与粘贴的逐字相同。
 */

const MARK_START = '';
const MARK_END = '';
const MARKER_RE = /(p[a-z0-9]+)/g;
const MARKER_TEST_RE = /p[a-z0-9]+/;
const LOST_PLACEHOLDER = '[粘贴内容已丢失]';

// 粘贴时：多于这么多行或字就收成块（CLI 也是多行即收）。
const MIN_LINES = 10;
const MIN_CHARS = 2000;
// 整框替换（历史召回、恢复未发送的消息）时门槛更高：短一些的历史消息仍按原文可编辑，
// 只有足以卡顿的大文本才收成块。
const REPLACE_MIN_LINES = 200;
const REPLACE_MIN_CHARS = 20000;

const PREVIEW_MAX_CHARS = 20000;

const store = new Map();
let seq = 0;

function countLines(value) {
  const text = String(value || '');
  if (!text) return 0;
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines += 1;
  return text.endsWith('\n') ? lines - 1 : lines;
}

function shouldCollapsePaste(text) {
  const value = String(text || '');
  return value.length >= MIN_CHARS || countLines(value) >= MIN_LINES;
}

function shouldCollapseReplace(text) {
  const value = String(text || '');
  return value.length >= REPLACE_MIN_CHARS || countLines(value) >= REPLACE_MIN_LINES;
}

// meta 可选：卡片引用（card-quote.js）复用同一套块，带 kind:'quote' 与自己的标签、预览标题。
function registerPaste(text, meta = null) {
  const value = String(text || '');
  seq += 1;
  const id = 'p' + seq.toString(36) + Math.random().toString(36).slice(2, 6);
  const entry = { text: value, lines: countLines(value), chars: value.length };
  if (meta && meta.kind) {
    entry.kind = String(meta.kind);
    if (meta.label) entry.label = String(meta.label);
    if (meta.title) entry.title = String(meta.title);
    if (meta.previewText != null) entry.previewText = String(meta.previewText);
    // 图片块（2026-12-05）：输入框里只显示「🖼 图片 N」，悬停按本地文件现做缩略图；发送仍展开为路径原文。
    if (meta.imagePath) {
      entry.imagePath = String(meta.imagePath);
      entry.name = String(meta.name || entry.imagePath.split(/[\\/]/).pop());
      if (meta.resized) entry.resized = true;
      if (meta.from && meta.to) entry.resize = { from: meta.from, to: meta.to };
    }
  }
  store.set(id, entry);
  return id;
}

function pasteEntry(id) {
  return store.get(String(id || '')) || null;
}

function hasPasteMarkers(text) {
  return MARKER_TEST_RE.test(String(text || ''));
}

// 丢失的块（理论上不会发生：store 与渲染进程同寿命）必须可见，不能静默变成空串发出去。
//
// 图片块（有 imagePath）展开时保证后端能逐个认出路径（core/acp-attachments.js 的 imagePaths）：
//   - 含空白的路径加双引号（与终端拖入、acp-attachments 的约定一致）；
//   - 与紧邻的非空白内容（另一张图、接着打的字）之间补一个空格，避免 'a.pngb.png' / 'a.pngcompare' 粘连。
// 这两处是本模块里唯一「展开文本 ≠ 当初插入文本」的地方，以路径能被正确解析为准。
function imageSendText(entry) {
  return /\s/.test(entry.text) ? `"${entry.text}"` : entry.text;
}
function expandPasteMarkers(text) {
  const value = String(text == null ? '' : text);
  if (!value.includes(MARK_START)) return value;
  const pieces = [];
  let last = 0;
  for (const match of value.matchAll(MARKER_RE)) {
    if (match.index > last) pieces.push({ text: value.slice(last, match.index), image: false });
    const entry = store.get(match[1]);
    pieces.push(entry && entry.imagePath ? { text: imageSendText(entry), image: true }
      : { text: entry ? entry.text : LOST_PLACEHOLDER, image: false });
    last = match.index + match[0].length;
  }
  if (last < value.length) pieces.push({ text: value.slice(last), image: false });
  let out = '';
  let prev = null;
  for (const piece of pieces) {
    if (!piece.text) continue;
    if (prev && (prev.image || piece.image) && /\S$/.test(out) && /^\S/.test(piece.text)) out += ' ';
    out += piece.text;
    prev = piece;
  }
  return out;
}

function chipKind(entry) {
  return (entry && entry.kind) || 'paste';
}

function translate(text) {
  try { return require('../core/i18n').translate(text); } catch { return text; }
}

function chipLabel(entry, index) {
  if (entry && entry.label) return entry.label;
  if (entry && entry.imagePath) return `🖼 ${translate(`图片 ${index}`)}${entry.resized ? ` · ${translate('已自动缩放')}` : ''}`;
  return `[粘贴文本 #${index} · ${entry ? entry.lines : 0} 行]`;
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function chipHtml(id, index) {
  const entry = pasteEntry(id);
  return `<span class="fi-paste-chip" contenteditable="false" data-paste-id="${escapeAttr(id)}" data-paste-index="${index}"`
    + ` data-kind="${escapeAttr(chipKind(entry))}"${entry && entry.imagePath ? ' data-image-file="1"' : ''} data-label="${escapeAttr(chipLabel(entry, index))}">${MARK_START}${id}${MARK_END}</span>`;
}

function createChipElement(document, id, index) {
  const entry = pasteEntry(id);
  const chip = document.createElement('span');
  chip.className = 'fi-paste-chip';
  chip.contentEditable = 'false';
  chip.dataset.pasteId = id;
  chip.dataset.pasteIndex = String(index);
  chip.dataset.kind = chipKind(entry);
  if (entry && entry.imagePath) chip.dataset.imageFile = '1';
  chip.dataset.label = chipLabel(entry, index);
  chip.textContent = `${MARK_START}${id}${MARK_END}`;
  return chip;
}

// 粘贴块、引用块、图片块各自编号，互不挤占；接着现有最大号往下编，删掉中间一块后再贴不会撞号。
function nextChipIndex(inputEl, kind = 'paste') {
  return Array.from(inputEl.querySelectorAll('.fi-paste-chip'))
    .filter(chip => (chip.dataset.kind || 'paste') === kind)
    .reduce((max, chip) => Math.max(max, Number(chip.dataset.pasteIndex) || 0), 0) + 1;
}

/**
 * 在光标处插入一个粘贴块。走 execCommand('insertHTML') 以保留原生撤销栈；
 * 若浏览器剥掉了块的属性（没找到对应元素），退回 Range 直接插入。
 */
function insertPasteChip(inputEl, text, { document, window, meta = null, range = null }) {
  const id = registerPaste(text, meta);
  const index = nextChipIndex(inputEl, chipKind(pasteEntry(id)));
  let inserted = false;
  const selection = window?.getSelection?.();
  const focused = document.activeElement === inputEl;
  const ownsSelection = focused && selection?.rangeCount
    && inputEl.contains(selection.getRangeAt(0).startContainer)
    && inputEl.contains(selection.getRangeAt(0).endContainer);
  try {
    if (focused && range) { selection.removeAllRanges(); selection.addRange(range); }
    if (ownsSelection || (focused && range)) inserted = document.execCommand('insertHTML', false, chipHtml(id, index));
  } catch {
    inserted = false;
  }
  let chip = inserted ? inputEl.querySelector(`.fi-paste-chip[data-paste-id="${id}"]`) : null;
  if (!chip) {
    chip = createChipElement(document, id, index);
    const targetRange = range || (ownsSelection
      ? selection.getRangeAt(0)
      : null);
    if (targetRange) {
      targetRange.deleteContents();
      targetRange.insertNode(chip);
      targetRange.setStartAfter(chip);
      targetRange.collapse(true);
    } else {
      inputEl.appendChild(chip);
    }
  }
  if (range && inserted && chip) { range.setStartAfter(chip); range.collapse(true); }
  if (focused) placeCaretAfter(chip, window);
  return id;
}

// insertHTML 之后 Chromium 会把光标留在不可编辑的块里面，接着打的字直接丢失。
// 显式放到块后面；块后面没有文字节点时补一个空文本节点给光标落脚。
function placeCaretAfter(chip, window) {
  try {
    const document = chip.ownerDocument;
    let next = chip.nextSibling;
    if (!next || next.nodeType !== 3) {
      next = document.createTextNode('');
      chip.parentNode.insertBefore(next, chip.nextSibling);
    }
    const range = document.createRange();
    range.setStart(next, 0);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {}
}

/** 把含标记的原始文本渲染回输入框（恢复草稿用）。纯 DOM 赋值，和原来的 textContent 恢复同级。 */
function renderRawComposerText(inputEl, raw, { document }) {
  inputEl.textContent = '';
  // 恢复文本不触发 input。这里唯一可能写入的 BR 跟在正文后面，不能沿用之前的空行标记。
  inputEl.classList?.remove?.('fi-empty-line');
  const value = String(raw || '');
  let last = 0;
  const counters = {};
  for (const match of value.matchAll(MARKER_RE)) {
    if (match.index > last) inputEl.appendChild(document.createTextNode(value.slice(last, match.index)));
    const entry = pasteEntry(match[1]);
    if (entry) {
      const kind = chipKind(entry);
      counters[kind] = (counters[kind] || 0) + 1;
      inputEl.appendChild(createChipElement(document, match[1], counters[kind]));
    } else {
      inputEl.appendChild(document.createTextNode(LOST_PLACEHOLDER));
    }
    last = match.index + match[0].length;
  }
  if (last < value.length) inputEl.appendChild(document.createTextNode(value.slice(last)));
  // 以换行结尾：补一个占位 <br>，最后那一空行才可编辑、光标落得进去（pre-wrap 里结尾的 \n 不成行）。
  // 读取时这个占位不算换行（renderer/contenteditable-text.js），读 → 写回 → 续写不丢不多（2026-11-29 复审 P1）。
  if (value.endsWith('\n')) inputEl.appendChild(document.createElement('br'));
}

// 预览浮层全局只有一个，状态也只能有一份：绑在某个输入框闭包里的话，那个输入框销毁后，
// 别的输入框里「移进预览滚动」会被旧计时器收起。
let hideTimer = null;
let activeChip = null;
let activeInput = null;
const CHIP_REMOVE_HIT_PX = 18;
let thumbnailLoader = null;
// 缩略图（每张约 20–450 KB 的 data: 地址）单独按最近使用保留 THUMB_CACHE_MAX 张，不挂在块记录上长驻内存。
// 块记录本身（路径文字，百来字节）不回收：撤销（Ctrl+Z）会把删掉的块放回来，记录没了就会发出「已丢失」。
const THUMB_CACHE_MAX = 40;
const thumbCache = new Map();
const thumbPending = new Map();
function cachedThumb(imagePath) {
  const hit = thumbCache.get(imagePath);
  if (hit) { thumbCache.delete(imagePath); thumbCache.set(imagePath, hit); }
  return hit || null;
}
function storeThumb(imagePath, thumb) {
  thumbCache.delete(imagePath);
  thumbCache.set(imagePath, thumb);
  while (thumbCache.size > THUMB_CACHE_MAX) thumbCache.delete(thumbCache.keys().next().value);
}
// 同一路径同时只发一个请求；悬停期间切会话重渲染出的新块也等同一个请求，回来后按「当前显示的块」回填。
function requestThumb(imagePath) {
  if (thumbPending.has(imagePath)) return thumbPending.get(imagePath);
  const pending = Promise.resolve()
    .then(() => loadThumbnail(imagePath))
    .then(result => (result && result.ok ? result : { ok: false, error: result && result.error }))
    .catch(error => ({ ok: false, error: error && error.message }))
    .then(thumb => { if (thumb.ok) storeThumb(imagePath, thumb); thumbPending.delete(imagePath); return thumb; });
  thumbPending.set(imagePath, pending);
  return pending;
}
// 缩略图由主进程按本地文件现做（最长边几百像素的 data: 地址），大图本身不进 DOM。测试可注入。
function setImageThumbnailLoader(fn) { thumbnailLoader = typeof fn === 'function' ? fn : null; }
function loadThumbnail(imagePath) {
  if (thumbnailLoader) return thumbnailLoader(imagePath);
  try { return require('electron').ipcRenderer.invoke('composer-image-thumbnail', imagePath); }
  catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
}
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
// 预览里的 ×：整块删掉，和退格同效；触发 input 让草稿与按钮状态跟着更新。
function removeActiveChip(document) {
  const chip = activeChip, input = activeInput;
  hide(document);
  if (!chip || !chip.isConnected) return;
  chip.remove();
  if (input) {
    input.dispatchEvent(new (document.defaultView?.Event || Event)('input', { bubbles: true }));
    try { input.focus({ preventScroll: true }); } catch {}
  }
}
function renderImagePreview(el, chip, entry) {
  const thumb = el.querySelector('.fi-paste-preview-thumb');
  const meta = el.querySelector('.fi-paste-preview-head span');
  let failed = null;
  const fill = () => {
    if (activeChip !== chip) return;
    const t = cachedThumb(entry.imagePath) || failed;
    thumb.textContent = '';
    if (!t) { thumb.textContent = translate('正在生成缩略图…'); return; }
    if (!t.ok) { thumb.textContent = translate('无法生成缩略图，发送时仍按路径附上'); return; }
    const img = chip.ownerDocument.createElement('img');
    img.src = t.dataUrl;
    img.alt = entry.name;
    thumb.appendChild(img);
    meta.textContent = [t.width && t.height ? `${t.width}×${t.height}` : '', t.bytes ? formatBytes(t.bytes) : ''].filter(Boolean).join(' · ');
  };
  thumb.hidden = false;
  meta.textContent = '';
  fill();
  if (cachedThumb(entry.imagePath)) return null;
  return requestThumb(entry.imagePath).then(result => { if (!result.ok) failed = result; fill(); });
}
function cancelHide() { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } }
// 悬停时序（2026-12-06）：鼠标在块上停 220ms 才弹预览（掠过输入框时不闪一下），离开即取消；点击仍立即打开。
// 图片缩略图在悬停那一刻就开始预取，弹出时多半已经就绪。收起宽限 240ms，移进预览滚动查看更从容。
const PREVIEW_SHOW_MS = 220, PREVIEW_HIDE_MS = 240;
let showTimer = null;
function cancelShow() { if (showTimer) { clearTimeout(showTimer); showTimer = null; } }
function popover(document) {
  let el = document.querySelector('.fi-paste-preview');
  if (el) return el;
  el = document.createElement('div');
  el.className = 'fi-paste-preview';
  el.setAttribute('role', 'tooltip');
  el.hidden = true;
  const head = document.createElement('div');
  head.className = 'fi-paste-preview-head';
  const title = document.createElement('strong');
  const meta = document.createElement('span');
  head.append(title, meta);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'fi-paste-preview-remove';
  remove.textContent = '×';
  remove.title = translate('删除这张图片');
  remove.hidden = true;
  remove.addEventListener('mousedown', event => event.preventDefault());
  remove.addEventListener('click', () => removeActiveChip(document));
  head.append(remove);
  const thumb = document.createElement('div');
  thumb.className = 'fi-paste-preview-thumb';
  thumb.hidden = true;
  const body = document.createElement('pre');
  body.className = 'fi-paste-preview-body';
  const foot = document.createElement('div');
  foot.className = 'fi-paste-preview-foot';
  el.append(head, thumb, body, foot);
  // 允许把鼠标移进预览里滚动查看；离开预览再收起。
  el.addEventListener('mouseenter', cancelHide);
  el.addEventListener('mouseleave', () => scheduleHide(document));
  document.body.appendChild(el);
  return el;
}
let watchTimer = null;
function hide(document) {
  cancelHide(); cancelShow();
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  activeChip = null;
  activeInput = null;
  const el = document.querySelector('.fi-paste-preview');
  if (el) el.hidden = true;
}
function scheduleHide(document) {
  cancelHide();
  hideTimer = setTimeout(() => hide(document), PREVIEW_HIDE_MS);
}
function show(chip, { document, window, inputEl = null }) {
  cancelHide();
  if (activeChip === chip) return;
  const entry = pasteEntry(chip.dataset.pasteId);
  if (!entry) return;
  activeChip = chip;
  activeInput = inputEl;
  const el = popover(document);
  const quote = chipKind(entry) === 'quote';
  el.dataset.kind = chipKind(entry);
  const thumb = el.querySelector('.fi-paste-preview-thumb');
  el.querySelector('.fi-paste-preview-remove').hidden = !entry.imagePath;
  if (entry.imagePath) {
    el.dataset.kind = 'image-file';
    el.querySelector('.fi-paste-preview-head strong').textContent = `${translate(`图片 ${chip.dataset.pasteIndex || '?'}`)} · ${entry.name}`;
    el.querySelector('.fi-paste-preview-body').textContent = entry.resize
      ? `${entry.resize.from.width}×${entry.resize.from.height} → ${entry.resize.to.width}×${entry.resize.to.height}\n${entry.text}` : entry.text;
    el.querySelector('.fi-paste-preview-foot').textContent = translate('发送时自动换成图片路径 · 退格或 × 可整块删除');
    el.hidden = false;
    renderImagePreview(el, chip, entry);
    placePopover(el, chip, window);
    watchActiveChip(document);
    return;
  }
  thumb.hidden = true;
  thumb.textContent = '';
  el.querySelector('.fi-paste-preview-head strong').textContent = entry.title || `粘贴文本 #${chip.dataset.pasteIndex || '?'}`;
  const source = entry.previewText != null ? entry.previewText : entry.text;
  el.querySelector('.fi-paste-preview-head span').textContent = `${countLines(source)} 行 · ${source.length.toLocaleString()} 字`;
  const shown = source.length > PREVIEW_MAX_CHARS ? source.slice(0, PREVIEW_MAX_CHARS) : source;
  el.querySelector('.fi-paste-preview-body').textContent = shown;
  const hiddenLines = countLines(source) - countLines(shown);
  el.querySelector('.fi-paste-preview-foot').textContent = (hiddenLines > 0 ? `… 另有 ${hiddenLines} 行未显示 · ` : '')
    + (quote ? '发送时以「> 引用」格式放在这个位置 · 退格可整块删除' : '发送时自动展开为原文 · 退格可整块删除');
  el.hidden = false;
  el.scrollTop = 0;
  el.querySelector('.fi-paste-preview-body').scrollTop = 0;
  placePopover(el, chip, window);
  watchActiveChip(document);
}

// 块被删、输入框被整框替换、切到别的会话（输入框隐藏）时，预览跟着收起，不悬在别的页面上。
function watchActiveChip(document) {
  if (watchTimer) return;
  watchTimer = setInterval(() => {
    if (!activeChip || !activeChip.isConnected || !activeChip.getClientRects().length) hide(document);
  }, 400);
  watchTimer?.unref?.();
}

function placePopover(el, chip, window) {
  // 输入框在窗口底部：预览放在块的上方，左右夹在视口内。
  const rect = chip.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - box.width - 8));
  const above = rect.top - box.height - 8;
  const top = above >= 8 ? above : Math.min(rect.bottom + 8, window.innerHeight - box.height - 8);
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(Math.max(8, top))}px`;
}

/**
 * 把一段文字放进输入框：含标记的按标记还原块；不含标记但足以卡顿的大段纯文本
 * （发送失败退回、历史召回、重启后恢复的长草稿）整段收成一个块，不再铺满 DOM。
 */
function renderComposerValue(inputEl, value, { document }) {
  let raw = String(value || '');
  if (!hasPasteMarkers(raw) && shouldCollapseReplace(raw)) raw = MARK_START + registerPaste(raw) + MARK_END;
  renderRawComposerText(inputEl, raw, { document });
}

function selectionTextWithin(inputEl, window) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount < 1 || selection.isCollapsed) return '';
  const range = selection.getRangeAt(0);
  if (!inputEl.contains(range.commonAncestorContainer)) return '';
  return String(selection.toString() || '');
}

/**
 * 复制/剪切含块的选区时写入原文；悬停块时显示预览。
 * Ctrl+C 由全局 clipboard-controller 接管（它同样经过 expandPasteMarkers），
 * 这里兜住右键菜单复制和 Ctrl+X。
 */
function attachPasteChipBehaviors(inputEl, { document, window }) {
  if (!inputEl || inputEl.dataset.pasteChipsBound === '1') return;
  inputEl.dataset.pasteChipsBound = '1';

  const onCopyOrCut = (event) => {
    const raw = selectionTextWithin(inputEl, window);
    if (!raw || !hasPasteMarkers(raw) || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', expandPasteMarkers(raw));
    if (event.type === 'cut') document.execCommand('delete');
  };
  inputEl.addEventListener('copy', onCopyOrCut);
  inputEl.addEventListener('cut', onCopyOrCut);

  inputEl.addEventListener('mouseover', (event) => {
    const chip = event.target && event.target.closest ? event.target.closest('.fi-paste-chip') : null;
    if (!chip || !inputEl.contains(chip)) return;
    cancelHide();
    if (activeChip === chip) return;
    const entry = pasteEntry(chip.dataset.pasteId);
    if (entry && entry.imagePath && !cachedThumb(entry.imagePath)) void requestThumb(entry.imagePath);
    cancelShow();
    // 预览已经开着、移到相邻的块：直接换内容，不再等。
    const open = document.querySelector('.fi-paste-preview');
    if (activeChip && open && !open.hidden) { show(chip, { document, window, inputEl }); return; }
    showTimer = setTimeout(() => { showTimer = null; if (chip.isConnected) show(chip, { document, window, inputEl }); }, PREVIEW_SHOW_MS);
  });
  // 点一下图片块也能看缩略图（悬停不方便时）；点块右端的 × 整块删除。
  inputEl.addEventListener('mousedown', (event) => {
    const chip = event.target && event.target.closest ? event.target.closest('.fi-paste-chip') : null;
    if (chip && chip.dataset.kind === 'image' && pasteEntry(chip.dataset.pasteId)?.imagePath
        && event.clientX >= chip.getBoundingClientRect().right - CHIP_REMOVE_HIT_PX) event.preventDefault();
  });
  inputEl.addEventListener('click', (event) => {
    const chip = event.target && event.target.closest ? event.target.closest('.fi-paste-chip') : null;
    if (!chip || !inputEl.contains(chip) || chip.dataset.kind !== 'image') return;
    cancelShow();
    if (pasteEntry(chip.dataset.pasteId)?.imagePath && event.clientX >= chip.getBoundingClientRect().right - CHIP_REMOVE_HIT_PX) {
      event.preventDefault();
      show(chip, { document, window, inputEl });
      removeActiveChip(document);
      return;
    }
    show(chip, { document, window, inputEl });
  });
  // Esc 先收起开着的预览：捕获阶段抢在输入框自己的 Esc（停止本轮 / 焦点交回终端）之前，只吞这一下。
  inputEl.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !activeChip || !inputEl.contains(activeChip)) return;
    const el = document.querySelector('.fi-paste-preview');
    if (!el || el.hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hide(document);
  }, true);
  inputEl.addEventListener('mouseout', (event) => {
    const chip = event.target && event.target.closest ? event.target.closest('.fi-paste-chip') : null;
    if (!chip) return;
    const to = event.relatedTarget;
    if (to && (chip.contains(to) || (to.closest && to.closest('.fi-paste-preview')))) return;
    cancelShow();
    scheduleHide(document);
  });
  // 块被删掉、输入框被清空或发送后，别留一个悬空的预览。
  inputEl.addEventListener('input', () => {
    if (activeChip && !activeChip.isConnected) hide(document);
  });
}

module.exports = {
  MARK_END,
  MARK_START,
  attachPasteChipBehaviors,
  countLines,
  expandPasteMarkers,
  hasPasteMarkers,
  insertPasteChip,
  pasteEntry,
  registerPaste,
  renderComposerValue,
  _thumbCacheSize: () => thumbCache.size,
  renderRawComposerText,
  setImageThumbnailLoader,
  shouldCollapsePaste,
  shouldCollapseReplace,
};
