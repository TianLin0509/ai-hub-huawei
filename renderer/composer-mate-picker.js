'use strict';
// 输入框「@队友」两级选择框（团队 tab v2，2026-12-06）：
//   在开头或空白后打 @ 弹出队友列表（只列对方已支持、没有拒绝我的队友），继续打字按名字过滤；
//   选中队友后出第二级：第一行「不指定，由对方挑」，下面是对方的各个分身。
//   选好后把打出来的「@xx」换成一个不可编辑的标签块（fi-mate-chip）。
// 标签块的 DOM 文字就是发给 Agent 的完整标记（font-size:0 藏起来，看到的「@名字 / 分身」来自 data-label，
//   与长文本粘贴块同一做法）。所以发送、草稿、历史、复制读输入框文字时，拿到的已经是展开后的标记，
//   不需要在每条发送路径上另做替换；hub mate ask 的帮助里写明「照标记里的编号发」。
// 团队功能不可用、或没有可问的队友时，@ 就是普通字符，不弹框。
const { isAiKind } = require('../core/ai-kinds');

const CACHE_MS = 10000;
const RENDER_LIMIT = 100;
const CHIP_CLASS = 'fi-mate-chip';

function mateTagText({ mateId, mateName, avatarId, avatarName } = {}) {
  const id = String(mateId || '').trim();
  const avatar = String(avatarId || '').trim();
  const name = String(mateName || id).trim();
  const aname = avatar ? String(avatarName || '').trim() : '';
  return `【@队友 编号 ${id}${avatar ? ' 分身 ' + avatar : ''}（${name}${aname ? ' / ' + aname : ''}）】`;
}
function mateChipLabel({ mateName, mateId, avatarId, avatarName } = {}) {
  const name = String(mateName || mateId || '').trim();
  return '@' + name + (avatarId && avatarName ? ' / ' + String(avatarName).trim() : '');
}

// 光标前的文字里，最后一个「开头或空白之后的 @」到光标之间没有空白，就是在打 @ 查询。
function mateQuery(textBeforeCaret, { composing = false } = {}) {
  if (composing || typeof textBeforeCaret !== 'string') return null;
  const m = /(^|\s)([@＠])([^\s@＠]*)$/.exec(textBeforeCaret);
  if (!m) return null;
  const start = m.index + m[1].length;
  return { query: m[3], start, length: textBeforeCaret.length - start };
}

function usableMates(snapshot) {
  if (!snapshot || snapshot.ok === false || !Array.isArray(snapshot.mates)) return [];
  return snapshot.mates.filter(m => m && m.id && m.supported && !m.rejectedMe);
}
const mateName = mate => String(mate?.name || mate?.nick || mate?.id || '');
function filterMates(mates, query) {
  const q = String(query || '').toLowerCase();
  const rows = (mates || []).map((mate, i) => {
    const names = [mateName(mate), mate.nick || ''].map(s => String(s).toLowerCase());
    const s = !q ? 0 : names.some(n => n.startsWith(q)) ? 0 : names.some(n => n.includes(q)) ? 1 : -1;
    return { mate, i, s };
  }).filter(r => r.s >= 0);
  rows.sort((a, b) => a.s - b.s || (b.mate.online ? 1 : 0) - (a.mate.online ? 1 : 0) || a.i - b.i);
  return rows.map(r => r.mate);
}
function avatarRows(mate) {
  return [{ avatar: null }, ...((mate?.avatars || []).filter(a => a && a.id).map(avatar => ({ avatar })))];
}

// 发送时的展开：标签块的文字按 data 属性重新写成完整标记（防止 DOM 文字被意外改动），返回改写的块数。
// 输入框文字随后按普通文字读出，标签块所在位置就是这段标记。
function expandMateChips(root) {
  if (!root?.querySelectorAll) return 0;
  let n = 0;
  for (const chip of root.querySelectorAll('.' + CHIP_CLASS)) {
    const text = mateTagText({ mateId: chip.dataset.mateId, mateName: chip.dataset.mateName, avatarId: chip.dataset.avatarId, avatarName: chip.dataset.avatarName });
    if (chip.textContent !== text) chip.textContent = text;
    n += 1;
  }
  return n;
}

function buildMateChip(document, { mateId, mateName: name, avatarId, avatarName }) {
  const chip = document.createElement('span');
  chip.className = CHIP_CLASS;
  chip.contentEditable = 'false';
  chip.dataset.mateId = mateId;
  chip.dataset.mateName = name;
  if (avatarId) { chip.dataset.avatarId = avatarId; chip.dataset.avatarName = avatarName || ''; }
  chip.dataset.label = mateChipLabel({ mateName: name, mateId, avatarId, avatarName });
  chip.title = avatarId ? `问队友 ${name} 的分身「${avatarName || avatarId}」` : `问队友 ${name}（由对方挑分身）`;
  chip.textContent = mateTagText({ mateId, mateName: name, avatarId, avatarName });
  return chip;
}

// 队友清单全窗口共用一份：最多 10 秒读一次，收到 teammates:update 立即作废。
const shared = { at: 0, data: null, pending: null, bound: new WeakSet() };
function bindUpdates(ipcRenderer) {
  if (!ipcRenderer?.on || shared.bound.has(ipcRenderer)) return;
  shared.bound.add(ipcRenderer);
  ipcRenderer.on('teammates:update', () => { shared.at = 0; });
}
function loadSnapshot(ipcRenderer, { now = Date.now, force = false } = {}) {
  if (!force && shared.data && now() - shared.at < CACHE_MS) return Promise.resolve(shared.data);
  if (shared.pending) return shared.pending;
  shared.pending = (async () => {
    let data;
    try { data = await ipcRenderer.invoke('teammates:snapshot'); } catch { data = { ok: false }; }
    shared.data = data && typeof data === 'object' ? data : { ok: false };
    shared.at = now();
    shared.pending = null;
    return shared.data;
  })();
  return shared.pending;
}
function cachedSnapshot(now = Date.now) { return shared.data && now() - shared.at < CACHE_MS ? shared.data : null; }
function resetMateCache() { shared.at = 0; shared.data = null; shared.pending = null; }

function canMountForSession(session) {
  if (!session) return true;
  const kind = String(session.kind || '').replace(/-resume$/, '').toLowerCase();
  if (kind !== 'codeagent') return false;
  if (session.purpose === 'teammate-visitor' || session.meetingId) return false;
  return true;
}

function mountMatePicker({ document, window, input, anchor, ipcRenderer, getSession = () => null, saveDraft = () => {}, isOtherOpen = () => false, now = Date.now }) {
  if (!document || !input || !ipcRenderer?.invoke) return null;
  const session = getSession();
  if (session && (!isAiKind(String(session.kind || '').replace(/-resume$/, '')) || !canMountForSession(session))) return null;
  bindUpdates(ipcRenderer);
  const pop = document.createElement('div'); pop.className = 'hub-slash-pop hub-mate-pop'; pop.hidden = true;
  pop.innerHTML = '<div class="hub-slash-head"><span class="hub-slash-title">问队友</span><span class="hub-slash-kind"></span><span class="hub-slash-count"></span></div>'
    + '<div class="hub-slash-list" role="listbox" aria-label="队友"></div>'
    + '<div class="hub-slash-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择　<kbd>Enter</kbd>/<kbd>Tab</kbd> 确定　<kbd>Esc</kbd> 关闭</span><span class="hub-mate-hint"></span></div>';
  document.body.appendChild(pop);
  const list = pop.querySelector('.hub-slash-list');
  let opened = false, level = 1, query = '', index = 0, choices = [], picked = null, composing = false, disposed = false;
  const esc = value => String(value ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

  function caretInfo() {
    try {
      const selection = window.getSelection();
      if (!selection?.isCollapsed || !selection.rangeCount) return null;
      const caret = selection.getRangeAt(0);
      if (!input.contains(caret.startContainer)) return null;
      const range = document.createRange(); range.selectNodeContents(input); range.setEnd(caret.startContainer, caret.startOffset);
      return { before: range.toString(), container: caret.startContainer, offset: caret.startOffset };
    } catch { return null; }
  }
  function position() {
    const rect = (anchor || input).getBoundingClientRect();
    const width = Math.min(460, Math.max(300, rect.width), window.innerWidth - 16);
    pop.style.width = width + 'px';
    pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px';
    pop.style.bottom = Math.max(8, window.innerHeight - rect.top + 6) + 'px';
  }
  function paint() {
    if (!opened) return;
    const head = pop.querySelector('.hub-slash-kind'), count = pop.querySelector('.hub-slash-count');
    let html = '';
    if (level === 1) {
      const all = filterMates(usableMates(cachedSnapshot(now) || shared.data), query);
      choices = all.slice(0, RENDER_LIMIT).map(mate => ({ mate }));
      head.textContent = '选队友'; count.textContent = query ? `匹配 ${all.length} 位` : `${all.length} 位`;
      pop.querySelector('.hub-mate-hint').textContent = '选好后再挑分身';
      choices.forEach(({ mate }, i) => {
        const avs = (mate.avatars || []).filter(a => a && a.id);
        const n = avs.length;
        const desc = n === 1 ? (avs[0].desc || avs[0].name || (mate.online ? '在线' : '离线')) : (mate.online ? '在线' : '离线');
        html += '<div class="hub-slash-row hub-mate-row" role="option" data-i="' + i + '" aria-selected="' + (i === index) + '" title="' + esc(mate.online ? '在线' : '离线，问题会排队到对方上线') + '">'
          + '<span class="hub-slash-ic"><i class="hub-mate-dot' + (mate.online ? ' on' : '') + '"></i></span>'
          + '<span class="hub-slash-name hub-mate-name">' + esc(mateName(mate)) + '</span>'
          + '<span class="hub-slash-desc">' + esc(desc) + '</span>'
          + '<span class="hub-slash-tags"><span class="hub-slash-tag">' + n + ' 个分身</span></span></div>';
      });
      if (!choices.length) html = '<div class="hub-slash-empty">没有匹配「' + esc(query) + '」的队友 · 按 Esc 关闭，@ 按普通文字保留</div>';
    } else {
      choices = avatarRows(picked);
      head.textContent = mateName(picked); count.textContent = `${choices.length - 1} 个分身`;
      pop.querySelector('.hub-mate-hint').textContent = 'Backspace / ← 返回 · 选一个分身来回答';
      choices.forEach(({ avatar }, i) => {
        html += '<div class="hub-slash-row hub-mate-row" role="option" data-i="' + i + '" aria-selected="' + (i === index) + '">'
          + '<span class="hub-slash-ic">' + (avatar ? '<i class="hub-mate-dot on"></i>' : '·') + '</span>'
          + '<span class="hub-slash-name hub-mate-name">' + (avatar ? esc(avatar.name || avatar.id) : '不指定，由对方挑') + '</span>'
          + '<span class="hub-slash-desc">' + esc(avatar ? (avatar.desc || '') : '对方按问题挑最合适的分身') + '</span>'
          + '<span class="hub-slash-tags">' + (avatar?.isDefault ? '<span class="hub-slash-tag">默认</span>' : '') + '</span></div>';
      });
    }
    list.innerHTML = html;
    list.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' });
    position();
  }
  function open(next) {
    opened = true; level = 1; picked = null; query = next.query; index = 0; pop.hidden = false; paint();
  }
  function close() { if (!opened) return; opened = false; pop.hidden = true; level = 1; picked = null; }

  // 把光标前打出来的「@xx」换成标签块，标签后补一个空格，光标落在空格后。
  function insertChip(avatar) {
    const info = caretInfo();
    const q = info && mateQuery(info.before);
    const chip = buildMateChip(document, { mateId: picked.id, mateName: mateName(picked), avatarId: avatar?.id || '', avatarName: avatar?.name || '' });
    close();
    if (!info || !q) return;
    try {
      const range = document.createRange();
      const typed = info.before.slice(q.start);
      const node = info.container;
      if (node.nodeType === 3 && node.nodeValue.slice(Math.max(0, info.offset - typed.length), info.offset) === typed) {
        range.setStart(node, info.offset - typed.length); range.setEnd(node, info.offset);
      } else { range.setStart(info.container, info.offset); range.collapse(true); }
      range.deleteContents();
      const space = document.createTextNode(' ');
      range.insertNode(space); range.insertNode(chip);
      const after = document.createRange(); after.setStart(space, 1); after.collapse(true);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(after);
    } catch { return; }
    input.focus();
    saveDraft();
    try { input.dispatchEvent(new window.Event('input', { bubbles: true })); } catch { /* 草稿已存 */ }
  }
  function choose(row) {
    if (!row) return;
    if (level === 1) {
      picked = row.mate;
      const avs = (picked.avatars || []).filter(a => a && a.id);
      if (avs.length <= 1) { insertChip(null); return; }
      level = 2; index = 0; paint(); return;
    }
    insertChip(row.avatar);
  }
  function evaluate(info = caretInfo()) {
    if (disposed) return;
    const next = info && mateQuery(info.before, { composing });
    if (!next) { close(); return; }
    if (opened) {
      if (level === 2 && next.query === query) return;
      level = 1; picked = null; query = next.query; index = 0; paint(); return;
    }
    if (isOtherOpen()) return;
    const snap = cachedSnapshot(now);
    if (snap) { if (usableMates(snap).length) open(next); return; }
    void loadSnapshot(ipcRenderer, { now }).then(data => {
      if (disposed || opened || !usableMates(data).length || isOtherOpen()) return;
      const again = caretInfo(); const q = again && mateQuery(again.before, { composing });
      if (q) open(q);
    });
  }
  const onInput = () => evaluate();
  // 返回 true 表示按键已被选择框处理，调用方不要再当发送或换行。
  function onKeyDown(event) {
    if (!opened || composing || event.isComposing || event.keyCode === 229) return false;
    if (!mateQuery(caretInfo()?.before ?? '', { composing })) { close(); return false; }
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (event.key === 'Escape') close();
    else if (level === 2 && (event.key === 'Backspace' || event.key === 'ArrowLeft') && plain) {
      level = 1; picked = null; index = 0; paint();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && plain) {
      if (!choices.length) return false;
      index = (index + (event.key === 'ArrowDown' ? 1 : choices.length - 1)) % choices.length;
      for (const row of list.querySelectorAll('.hub-slash-row')) row.setAttribute('aria-selected', String(Number(row.dataset.i) === index));
      list.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' });
    } else if ((event.key === 'Enter' || event.key === 'Tab') && plain) {
      if (!choices.length) { close(); return false; }
      choose(choices[index]);
    } else return false;
    event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    return true;
  }
  const onCompositionStart = () => { composing = true; close(); };
  const onCompositionEnd = () => { composing = false; setTimeout(onInput, 0); };
  const onCaretMove = event => { if (opened && (event.type === 'mouseup' || ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))) evaluate(); };
  const onBlur = () => close();
  const onFocus = () => { if (!cachedSnapshot(now)) void loadSnapshot(ipcRenderer, { now }); };
  const outside = event => { if (opened && !pop.contains(event.target) && !input.contains(event.target)) close(); };
  const onListClick = event => { const row = event.target.closest?.('.hub-slash-row'); if (row) choose(choices[Number(row.dataset.i)]); };
  const keepFocus = event => event.preventDefault();
  input.addEventListener('compositionstart', onCompositionStart);
  input.addEventListener('compositionend', onCompositionEnd);
  input.addEventListener('input', onInput);
  input.addEventListener('keyup', onCaretMove);
  input.addEventListener('mouseup', onCaretMove);
  input.addEventListener('blur', onBlur);
  input.addEventListener('focus', onFocus);
  list.addEventListener('mousedown', keepFocus);
  list.addEventListener('click', onListClick);
  document.addEventListener('mousedown', outside, true);
  window.addEventListener?.('resize', position);
  return {
    onKeyDown, close, isOpen: () => opened, element: pop,
    dispose() {
      disposed = true; close();
      input.removeEventListener('compositionstart', onCompositionStart); input.removeEventListener('compositionend', onCompositionEnd);
      input.removeEventListener('input', onInput); input.removeEventListener('keyup', onCaretMove); input.removeEventListener('mouseup', onCaretMove);
      input.removeEventListener('blur', onBlur); input.removeEventListener('focus', onFocus);
      document.removeEventListener('mousedown', outside, true); window.removeEventListener?.('resize', position);
      pop.remove();
    },
  };
}

module.exports = { mountMatePicker, canMountForSession, mateTagText, mateChipLabel, mateQuery, usableMates, filterMates, avatarRows, expandMateChips, buildMateChip, loadSnapshot, resetMateCache, CHIP_CLASS, CACHE_MS };
