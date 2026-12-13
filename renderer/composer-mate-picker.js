'use strict';
// 输入框「@队友」两级选择框（团队 tab v2，2026-12-06）：
//   在开头或空白后打 @ 弹出队友列表（只列对方已支持、没有拒绝我的队友），继续打字按名字过滤；
//   选中队友后出第二级：第一行「不指定，由对方挑」，下面是对方的各个分身。
//   选好后把打出来的「@xx」换成一个不可编辑的标签块（fi-mate-chip）。
// 标签块的 DOM 文字就是发给 Agent 的完整标记（font-size:0 藏起来，看到的「@名字 / 分身」来自 data-label，
//   与长文本粘贴块同一做法）。所以发送、草稿、历史、复制读输入框文字时，拿到的已经是展开后的标记，
//   不需要在每条发送路径上另做替换；hub mate ask 的帮助里写明「照标记里的编号发」。
// 团队功能不可用、或没有可问的队友时，@ 就是普通字符，不弹框。
// 「@ 引用文件」（#2225）：AI 卡片会话（有工作目录）里同一个弹框再列工作目录下的文件和目录，
//   规则：队友在前、文件在后（没有队友就只列文件）；只打 @ 时列最近改过的 8 个文件，继续打字按名字模糊匹配。
//   选中文件插入 fi-file-chip 标签块，标签文字就是完整绝对路径（发送路径不用改）。
//   纯终端会话（PowerShell 等）不挂：那里 @ 是命令语法（如 @() 数组、@args），弹框会抢键。
const { isAiKind } = require('../core/ai-kinds');
const { contenteditableTextAt } = require('./contenteditable-text');
const fileRef = require('../core/composer-file-ref');

const CACHE_MS = 10000;
const RENDER_LIMIT = 100;
const CHIP_CLASS = 'fi-mate-chip';
const FILE_CHIP_CLASS = 'fi-file-chip';
const FILE_DEBOUNCE_MS = 200;
const FILE_TIMEOUT_MS = 6000;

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
// 文件引用标签块一并写回（文字 = 完整绝对路径）。
function expandMateChips(root) {
  if (!root?.querySelectorAll) return 0;
  let n = 0;
  for (const chip of root.querySelectorAll('.' + CHIP_CLASS)) {
    const text = mateTagText({ mateId: chip.dataset.mateId, mateName: chip.dataset.mateName, avatarId: chip.dataset.avatarId, avatarName: chip.dataset.avatarName });
    if (chip.textContent !== text) chip.textContent = text;
    n += 1;
  }
  for (const chip of root.querySelectorAll('.' + FILE_CHIP_CLASS)) {
    const text = fileRef.fileRefText({ path: chip.dataset.path, type: chip.dataset.type });
    if (chip.textContent !== text) chip.textContent = text;
    n += 1;
  }
  return n;
}

function buildFileChip(document, { path: full, name, type }) {
  const chip = document.createElement('span');
  chip.className = FILE_CHIP_CLASS;
  chip.contentEditable = 'false';
  chip.dataset.path = full;
  chip.dataset.type = type === 'directory' ? 'directory' : 'file';
  chip.dataset.label = fileRef.fileChipLabel({ path: full, name, type });
  chip.title = full;
  chip.textContent = fileRef.fileRefText({ path: full, type });
  return chip;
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
// 「@ 引用文件」：AI 会话、有工作目录；访客会话（别人的问题）和群聊成员不列本机文件。
function fileRefsAvailable(session) {
  if (!session || typeof session.cwd !== 'string' || !session.cwd.trim()) return false;
  if (!isAiKind(String(session.kind || '').replace(/-resume$/, ''))) return false;
  // 远程 CodeAgent 跑在别的机器上，访客接入的会话是别人在问：都不列本机文件。
  if (session.purpose === 'teammate-visitor' || session.meetingId || session.visitorAccess || session.codeagentRemote) return false;
  return true;
}
// 文件区要显示什么：rows 候选，note 一句状态（正在找 / 出错原因 / 没有匹配），retry 是否给「重新查找」。
function fileSection({ state, query, root, elapsedMs = 0 }) {
  const result = state?.result;
  const fresh = state?.resultKey === fileKey(root, query);
  const rows = result?.ok ? (fresh ? result.entries || [] : fileRef.rankEntries(result.entries || [], query)) : [];
  if (state?.loading && !rows.length) return { rows, note: '正在找…' + (elapsedMs >= 1000 ? `（已用 ${Math.floor(elapsedMs / 1000)} 秒）` : ''), retry: false };
  if (result && !result.ok) return { rows: [], note: fileRef.describeScanFailure(result, root), retry: true };
  if (!result) return { rows, note: '正在找…', retry: false };
  // 到时限或条数上限只扫了一部分：0 命中不能说「没有」，给「重新查找」；有命中也提示只找了一部分。
  const partial = !!(result.timedOut || result.truncated) && fresh;
  if (!rows.length && partial) {
    return { rows, retry: true, note: query ? `目录较大，只找了一部分，暂未找到「${query}」；继续打字缩小范围或重新查找` : '目录较大，只找了一部分，暂未列到文件；继续打字缩小范围或重新查找' };
  }
  if (!rows.length) return { rows, note: query ? `工作目录里没有匹配「${query}」的文件或目录` : '工作目录里还没有文件', retry: false };
  return { rows, note: partial ? '目录较大，只找了一部分，继续打字缩小范围' : '', retry: false };
}
const fileKey = (root, query) => String(root || '') + '|' + String(query || '');

function mountMatePicker({ document, window, input, anchor, ipcRenderer, getSession = () => null, saveDraft = () => {}, isOtherOpen = () => false, now = Date.now }) {
  if (!document || !input || !ipcRenderer?.invoke) return null;
  const session = getSession();
  if (session && (!isAiKind(String(session.kind || '').replace(/-resume$/, '')) || (!canMountForSession(session) && !fileRefsAvailable(session)))) return null;
  bindUpdates(ipcRenderer);
  const pop = document.createElement('div'); pop.className = 'hub-slash-pop hub-mate-pop'; pop.hidden = true;
  pop.innerHTML = '<div class="hub-slash-head"><span class="hub-slash-title">问队友</span><span class="hub-slash-kind"></span><span class="hub-slash-count"></span></div>'
    + '<div class="hub-slash-list" role="listbox" aria-label="队友或文件"></div>'
    + '<div class="hub-slash-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择　<kbd>Enter</kbd>/<kbd>Tab</kbd> 确定　<kbd>Esc</kbd> 关闭</span><span class="hub-mate-hint"></span></div>';
  document.body.appendChild(pop);
  const list = pop.querySelector('.hub-slash-list');
  let opened = false, level = 1, query = '', index = 0, choices = [], picked = null, composing = false, disposed = false;
  // 文件候选：key = 工作目录 + 查询词；换词 200 ms 防抖，旧结果先按新词在本地过滤，不让列表空着等。
  const files = { key: null, loading: false, result: null, startedAt: 0 };
  let fileGen = 0, fileTimer = null, tickTimer = null;
  const matesOn = () => canMountForSession(getSession());
  const filesOn = () => fileRefsAvailable(getSession());
  const esc = value => String(value ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const ICON_FILE = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 2.5h5.5L12 5v8.5H4z"/></svg>';
  const ICON_DIR = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z"/></svg>';

  function caretInfo() {
    try {
      const selection = window.getSelection();
      if (!selection?.isCollapsed || !selection.rangeCount) return null;
      const caret = selection.getRangeAt(0);
      if (!input.contains(caret.startContainer)) return null;
      const range = document.createRange(); range.selectNodeContents(input); range.setEnd(caret.startContainer, caret.startOffset);
      // 按「行」取光标前的文字（<br>、多行 <div> 算换行），第二行行首的 @ 才认得出；
      // Range.toString() 只拼文字节点，换行会丢。简化的测试 DOM（没有 firstChild）照旧用它。
      let before;
      if (input.firstChild !== undefined) { const at = contenteditableTextAt(input, caret.startContainer, caret.startOffset); before = at.text.slice(0, at.caret); }
      else before = range.toString();
      return { before, container: caret.startContainer, offset: caret.startOffset };
    } catch { return null; }
  }
  function position() {
    const rect = (anchor || input).getBoundingClientRect();
    const width = Math.min(filesOn() ? 560 : 460, Math.max(300, rect.width), window.innerWidth - 16);
    pop.style.width = width + 'px';
    pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px';
    pop.style.bottom = Math.max(8, window.innerHeight - rect.top + 6) + 'px';
  }
  function requestFiles(q, { immediate = false } = {}) {
    if (!filesOn()) return;
    const root = getSession()?.cwd;
    const key = fileKey(root, q);
    // 同一个词 10 秒内复用（AI 刚建的文件 10 秒后再打 @ 就能看到）。
    if (files.key === key && (files.loading || (files.result?.ok && now() - files.at < 10000))) return;
    clearTimeout(fileTimer);
    files.key = key; files.loading = true; files.startedAt = now();
    const gen = ++fileGen;
    fileTimer = setTimeout(async () => {
      let result, timer = null;
      try {
        result = await Promise.race([
          ipcRenderer.invoke('file-manager:scan', { purpose: 'composer-ref', root, query: q }),
          new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), FILE_TIMEOUT_MS); }),
        ]);
      } catch (error) { result = { ok: false, error: error?.message || String(error) }; }
      finally { clearTimeout(timer); }
      if (disposed || gen !== fileGen) return;
      files.loading = false; files.at = now(); files.resultKey = key; files.result = result && typeof result === 'object' ? result : { ok: false, error: 'empty response' };
      if (opened && level === 1) paint();
    }, immediate ? 0 : FILE_DEBOUNCE_MS);
    // 超过 1 秒还在找：每秒刷新一次「已用 X 秒」。
    clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      if (disposed || gen !== fileGen || !files.loading) { clearInterval(tickTimer); return; }
      if (opened && level === 1 && now() - files.startedAt >= 1000) paint();
    }, 1000);
  }
  function retryFiles() { files.key = null; files.result = null; files.resultKey = null; requestFiles(query, { immediate: true }); paint(); }
  function fileRowHtml(entry, i) {
    const dir = entry.type === 'directory';
    const rel = String(entry.rel || entry.name || '');
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    return '<div class="hub-slash-row hub-mate-row hub-file-row" role="option" data-i="' + i + '" aria-selected="' + (i === index) + '" title="' + esc(entry.path) + '">'
      + '<span class="hub-slash-ic">' + (dir ? ICON_DIR : ICON_FILE) + '</span>'
      + '<span class="hub-slash-name hub-mate-name">' + esc(entry.name) + (dir ? '/' : '') + '</span>'
      + '<span class="hub-slash-desc">' + esc(parent ? parent + '/' : '工作目录') + '</span>'
      + '<span class="hub-slash-tags">' + (dir ? '<span class="hub-slash-tag">目录</span>' : '') + '</span></div>';
  }
  function paint() {
    if (!opened) return;
    const title = pop.querySelector('.hub-slash-title'), head = pop.querySelector('.hub-slash-kind'), count = pop.querySelector('.hub-slash-count');
    const hint = pop.querySelector('.hub-mate-hint');
    let html = '';
    if (level === 1) {
      const mates = matesOn() ? filterMates(usableMates(cachedSnapshot(now) || shared.data), query) : [];
      const fOn = filesOn();
      const root = getSession()?.cwd || '';
      const section = fOn ? fileSection({ state: files, query, root, elapsedMs: now() - files.startedAt }) : { rows: [], note: '', retry: false };
      choices = [...mates.slice(0, RENDER_LIMIT).map(mate => ({ mate })), ...section.rows.map(file => ({ file }))];
      if (section.retry) choices.push({ retry: true });
      index = Math.max(0, Math.min(index, choices.length - 1));
      title.textContent = !fOn ? '问队友' : mates.length ? '@ 队友或文件' : '引用文件';
      head.textContent = fOn && !mates.length ? (root.split(/[\\/]/).filter(Boolean).pop() || root) : '选队友';
      head.title = fOn ? root : '';
      count.textContent = [mates.length ? `${mates.length} 位队友` : '', section.rows.length ? `${section.rows.length} 项` : ''].filter(Boolean).join(' · ');
      hint.textContent = mates.length ? '队友选好后再挑分身' : fOn ? '插入完整路径，AI 直接读' : '选好后再挑分身';
      const groups = mates.length && fOn;
      if (groups) html += '<div class="hub-slash-group">队友<b>' + mates.length + '</b></div>';
      choices.forEach((row, i) => {
        if (row.mate) {
          const mate = row.mate;
          const avs = (mate.avatars || []).filter(a => a && a.id);
          const n = avs.length;
          const desc = n === 1 ? (avs[0].desc || avs[0].name || (mate.online ? '在线' : '离线')) : (mate.online ? '在线' : '离线');
          html += '<div class="hub-slash-row hub-mate-row" role="option" data-i="' + i + '" aria-selected="' + (i === index) + '" title="' + esc(mate.online ? '在线' : '离线，问题会排队到对方上线') + '">'
            + '<span class="hub-slash-ic"><i class="hub-mate-dot' + (mate.online ? ' on' : '') + '"></i></span>'
            + '<span class="hub-slash-name hub-mate-name">' + esc(mateName(mate)) + '</span>'
            + '<span class="hub-slash-desc">' + esc(desc) + '</span>'
            + '<span class="hub-slash-tags"><span class="hub-slash-tag">' + n + ' 个分身</span></span></div>';
          return;
        }
        if (row.file) {
          if (groups && (i === 0 || !choices[i - 1].file)) html += '<div class="hub-slash-group">文件<b>' + section.rows.length + '</b></div>';
          html += fileRowHtml(row.file, i);
          return;
        }
        if (row.retry) {
          if (section.note) html += '<div class="hub-slash-empty hub-file-note is-error">' + esc(section.note) + '</div>';
          html += '<div class="hub-slash-row hub-mate-row hub-file-retry" role="option" data-i="' + i + '" aria-selected="' + (i === index) + '">'
            + '<span class="hub-slash-ic">↻</span><span class="hub-slash-name hub-mate-name">重新查找</span><span class="hub-slash-desc">Enter 重试</span><span class="hub-slash-tags"></span></div>';
        }
      });
      // 正在找 / 没有匹配 / 只找了一部分：放在文件区末尾（出错说明已放在「重新查找」上面）。
      if (fOn && section.note && !section.retry) {
        if (groups && !section.rows.length) html += '<div class="hub-slash-group">文件</div>';
        html += '<div class="hub-slash-empty hub-file-note">' + esc(section.note) + '</div>';
      }
      if (!choices.length && !fOn) html = `<div class="hub-slash-empty">没有匹配「${esc(query)}」的队友 · 按 Esc 关闭，@ 按普通文字保留</div>`;
    } else {
      choices = avatarRows(picked);
      title.textContent = '问队友';
      head.textContent = mateName(picked); head.title = ''; count.textContent = `${choices.length - 1} 个分身`;
      hint.textContent = 'Backspace / ← 返回 · 选一个分身来回答';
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
    opened = true; level = 1; picked = null; query = next.query; index = 0; pop.hidden = false;
    requestFiles(query, { immediate: true });
    paint();
  }
  function close() { if (!opened) return; opened = false; pop.hidden = true; level = 1; picked = null; }

  // 把光标前打出来的「@xx」换成标签块，标签后补一个空格，光标落在空格后。
  function insertNode(chip) {
    const info = caretInfo();
    const q = info && mateQuery(info.before);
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
  function insertChip(avatar) {
    insertNode(buildMateChip(document, { mateId: picked.id, mateName: mateName(picked), avatarId: avatar?.id || '', avatarName: avatar?.name || '' }));
  }
  function choose(row) {
    if (!row) return;
    if (level === 1) {
      if (row.retry) { retryFiles(); return; }
      if (row.file) { insertNode(buildFileChip(document, row.file)); return; }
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
      level = 1; picked = null; query = next.query; index = 0; requestFiles(query); paint(); return;
    }
    if (isOtherOpen()) return;
    const mOn = matesOn();
    const snap = mOn ? cachedSnapshot(now) : null;
    if (filesOn()) {
      open(next);
      if (mOn && !snap) void loadSnapshot(ipcRenderer, { now }).then(() => { if (!disposed && opened && level === 1) paint(); });
      return;
    }
    if (!mOn) return;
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
      // 文件还在找、列表暂时空着：先吞掉这次按键，免得把半截「@xx」发出去；找完（或超时出错）后再按。
      if (!choices.length && level === 1 && files.loading && filesOn()) { /* wait for the list */ }
      else if (!choices.length) { close(); return false; }
      else choose(choices[index]);
    } else return false;
    event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    return true;
  }
  const onCompositionStart = () => { composing = true; close(); };
  const onCompositionEnd = () => { composing = false; setTimeout(onInput, 0); };
  const onCaretMove = event => { if (opened && (event.type === 'mouseup' || ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))) evaluate(); };
  const onBlur = () => close();
  const onFocus = () => { if (matesOn() && !cachedSnapshot(now)) void loadSnapshot(ipcRenderer, { now }); };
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
      disposed = true; close(); clearTimeout(fileTimer); clearInterval(tickTimer); fileGen += 1;
      input.removeEventListener('compositionstart', onCompositionStart); input.removeEventListener('compositionend', onCompositionEnd);
      input.removeEventListener('input', onInput); input.removeEventListener('keyup', onCaretMove); input.removeEventListener('mouseup', onCaretMove);
      input.removeEventListener('blur', onBlur); input.removeEventListener('focus', onFocus);
      document.removeEventListener('mousedown', outside, true); window.removeEventListener?.('resize', position);
      pop.remove();
    },
  };
}

module.exports = { mountMatePicker, canMountForSession, fileRefsAvailable, fileSection, fileKey, mateTagText, mateChipLabel, mateQuery, usableMates, filterMates, avatarRows, expandMateChips, buildMateChip, buildFileChip, loadSnapshot, resetMateCache, CHIP_CLASS, FILE_CHIP_CLASS, CACHE_MS };
