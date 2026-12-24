'use strict';

// 每段回复的「复制 ▾」（2026-12-09 用户拍板，与 AI Hub 同一规格）。
// 以前只有 ≥1200 字的长消息悬停才出「复制 / 复制为图片」，短回复没有；卡片头的复制又离白色回复框很远。
// 现在每个回复正文块（单段、多段里的每一段、长消息框）悬停右上角都出同一个组件：
//   「复制」= 卡片复制口径（用户看到的正文）；「▾」下拉 = 复制为图片 / 复制为 Markdown（原文）/ 复制为 HTML。
// 卡片头「复制 ▾」（复制、图片、Markdown、HTML）也走这里的同一份实现与同一个按钮状态机。

function translate(text) { try { return require('../core/i18n').translate(text); } catch { return text; } }

// ---------- Markdown 原文表 ----------
// 回答卡按「会话|回合|段」登记（slot）：流式每一帧覆盖同一条，不新增条目，不会把早先已完成回答的原文挤掉；
// DOM 属性也稳定，段落级原地更新时不抖。没有回合上下文的调用方（群聊、进展里的长消息）按内容登记，
// 放在独立的小池子里，挤不到回答卡；同 key 不同原文（哈希碰撞）加序号区分，取回时原文一定是登记的那条。
// 单条超过池子上限的不登记，复制时退回把渲染后的 DOM 转回 Markdown。
function createPool(maxEntries, maxChars) { return { map: new Map(), chars: 0, maxEntries, maxChars }; }
const slotPool = createPool(3000, 8 * 1024 * 1024);
const contentPool = createPool(400, 2 * 1024 * 1024);

function poolSet(pool, key, raw) {
  const old = pool.map.get(key);
  if (old != null) { pool.chars -= old.length; pool.map.delete(key); }
  pool.map.set(key, raw);
  pool.chars += raw.length;
  while (pool.map.size > 0 && (pool.map.size > pool.maxEntries || pool.chars > pool.maxChars)) {
    const [oldKey, oldValue] = pool.map.entries().next().value;
    pool.map.delete(oldKey);
    pool.chars -= oldValue.length;
  }
}

function sourceKey(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return 'm' + text.length.toString(36) + '-' + (h >>> 0).toString(36);
}

// 返回写进 data-copy-src 的 key；登记不了（太长）时返回 ''。
function rememberSource(text, slot) {
  const raw = String(text == null ? '' : text);
  if (slot) {
    if (raw.length > slotPool.maxChars) {
      const old = slotPool.map.get('s:' + slot);
      if (old != null) { slotPool.chars -= old.length; slotPool.map.delete('s:' + slot); }
      return '';
    }
    const key = 's:' + slot;
    poolSet(slotPool, key, raw);
    return key;
  }
  if (raw.length > contentPool.maxChars) return '';
  const base = sourceKey(raw);
  for (let n = 0; n < 64; n++) {
    const key = n ? `${base}~${n}` : base;
    const have = contentPool.map.get(key);
    if (have === raw) { contentPool.map.delete(key); contentPool.map.set(key, raw); return key; }
    if (have == null) { poolSet(contentPool, key, raw); return key; }
  }
  return '';
}

function sourceFor(key) {
  if (!key) return null;
  const pool = key.startsWith('s:') ? slotPool : contentPool;
  return pool.map.has(key) ? pool.map.get(key) : null;
}

// 公司助理正文里的出处编号（[mail:…] 等）：卡片上显示成「出处」按钮，「复制」不带它们；Markdown 口径保持一致。
// 逐行处理、跳过围栏代码块（代码里的 [mail:x] 是代码），编号不跨行；只动被去掉的编号两旁的空格，
// 别处的行尾双空格（Markdown 硬换行）原样保留。两旁都是字母数字时留一个空格，否则（中文、标点）不留。
function stripSourceMarks(text) {
  const marks = require('./assistant-source-marks');
  const valid = inner => { const ids = String(inner).split(/[,，;；、]\s*|\s+/).filter(Boolean); return ids.length && ids.every(id => marks.SOURCE_ID.test(id)); };
  const word = ch => !!ch && /[A-Za-z0-9]/.test(ch);
  let fence = null;
  return String(text || '').split('\n').map(line => {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) { if (!fence) fence = m[1]; else if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = null; return line; }
    if (fence) return line;
    let out = line.replace(/`\[([^\]`]+)\]`/g, (all, inner) => (valid(inner) ? '\u0000' : all));
    out = marks.replaceSourceMarks(out, () => '\u0000');
    if (!out.includes('\u0000')) return line;
    return out.replace(/([ \t]*)\u0000([ \t]*)/g, (all, before, after, offset, whole) => {
      const prev = whole[offset - 1], next = whole[offset + all.length];
      return before && after && word(prev) && word(next) ? ' ' : '';
    });
  }).join('\n');
}

// 卡片头整卡 Markdown：用户消息先剥 Hub 附带块（规则、工作区规则、记忆索引，同 renderMessageBody 口径）。
function cardMarkdownSource(turn) {
  if (!turn) return '';
  if (turn.role === 'user') {
    const raw = turn.assistantContext?.userText ?? turn.text;
    if (typeof raw !== 'string') return '';
    const split = require('../core/memory-index-envelope').splitMemoryIndex(raw);
    return String(split?.indexText ? split.userText : raw).trim();
  }
  const raw = require('../core/brief-detail-split').stripDetailMarkers(typeof turn.text === 'string' ? turn.text : '');
  return (turn.assistantSourceMarks ? stripSourceMarks(raw) : raw).trim();
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 组件本身：整块 data-copy-exclude，任何复制口径都不会把按钮文字带进去。
function menuHtml() {
  const t = translate;
  return '<div class="reply-copy" data-copy-exclude><div class="reply-copy-bar">'
    + `<button type="button" class="reply-copy-btn" data-reply-copy="text" title="${escapeAttr(t('只复制这一段回复的文字'))}">${escapeAttr(t('复制'))}</button>`
    + `<details class="reply-copy-menu"><summary class="reply-copy-caret" title="${escapeAttr(t('更多复制方式'))}" aria-label="${escapeAttr(t('更多复制方式'))}">▾</summary>`
    + '<div class="reply-copy-popover">'
    + `<button type="button" class="reply-copy-item" data-reply-copy="image" title="${escapeAttr(t('把这一段按界面样式复制成图片'))}">${escapeAttr(t('复制为图片'))}</button>`
    + `<button type="button" class="reply-copy-item" data-reply-copy="markdown" title="${escapeAttr(t('复制这一段的 Markdown 原文'))}">${escapeAttr(t('复制为 Markdown'))}</button>`
    + `<button type="button" class="reply-copy-item" data-reply-copy="html" title="${escapeAttr(t('带格式复制，贴进聊天软件、邮件、Word 保留加粗、表格和列表'))}">${escapeAttr(t('复制为 HTML'))}</button>`
    + `<button type="button" class="reply-copy-item reply-export-item" data-reply-copy="export-md" title="${escapeAttr(t('把这一段存成 .md 文件，选保存位置'))}">${escapeAttr(t('导出为 Markdown 文件'))}</button>`
    + `<button type="button" class="reply-copy-item" data-reply-copy="export-html" title="${escapeAttr(t('把这一段存成能直接用浏览器打开的网页文件'))}">${escapeAttr(t('导出为 HTML 文件'))}</button>`
    + '</div></details></div></div>';
}

// 宿主属性：长消息框和短回复外框都用它，复制时从按钮往上找到宿主。
function hostAttrs(raw, slot) { return ` data-reply-copy-host data-copy-src="${escapeAttr(rememberSource(raw, slot))}"`; }

// 短回复：正文外包一层宿主，组件放在正文前面（流式往后追加段落时，段落级原地更新不会把新段落和按钮错位对齐）。
function wrapBody(bodyHtml, raw, slot) {
  return `<div class="reply-copy-frame"${hostAttrs(raw, slot)}>${menuHtml()}${bodyHtml}</div>`;
}

function contentOf(host) {
  if (!host) return null;
  return host.matches?.('.conversation-long-frame') ? host.querySelector('.conversation-full-text') || host : host;
}

function markdownOf(host) {
  const raw = sourceFor(host?.getAttribute?.('data-copy-src'));
  if (raw && raw.trim()) return raw.trim();
  const el = contentOf(host);
  return require('./markdown-copy').elementToMarkdown(el) || require('./visible-card-text').extractVisibleCardText(el);
}

// ---------- 复制为 HTML ----------
// 贴进聊天软件、邮件、Word 时没有 Hub 的样式表：去掉界面按钮、非正文元素、注释、类名、脚本，只给最基本的内联样式；
// 链接与图片地址按协议白名单留存。
const CHROME = ['button', 'script', 'style', 'link', 'iframe', 'object', 'embed', 'template', 'form', 'input', 'textarea', 'select',
  'option', 'noscript', 'meta', 'base', 'svg', 'math', 'audio', 'video', 'source', 'track', 'canvas', 'frame', 'frameset', 'applet',
  'param', 'dialog', 'title', 'head',
  '.code-copy', '.code-toggle', '.body-fold-toggle', '.mr-gc-code-copy', '.mr-ft-cursor', '.mr-truncated-hint', '.conversation-entry-head',
  '.conversation-long-preview', '.stream-cursor', '.reply-copy', '[data-copy-exclude]'].join(',');
// 导出 HTML 的内联样式是给外部软件（聊天软件、邮件、Word）用的固定浅色，不随 Hub 主题变。
// Word、OneNote 导入剪贴板 HTML 时表格不继承外层字号（回落到默认字号），正文块各自写同一套字体字号；用 pt（10.5pt = 14px）。
const BASE_FONT = "font-family:'Microsoft YaHei','Segoe UI',sans-serif;font-size:10.5pt;";
const STYLE = {
  TABLE: BASE_FONT + 'border-collapse:collapse;margin:6px 0;',
  TH: BASE_FONT + 'border:1px solid #c8ccd2;padding:4px 8px;background:#f2f4f7;font-weight:bold;text-align:left;', // theme-ok 导出给外部软件的固定浅色
  TD: BASE_FONT + 'border:1px solid #c8ccd2;padding:4px 8px;', // theme-ok 导出给外部软件的固定浅色
  LI: BASE_FONT,
  PRE: 'background:#f6f8fa;border:1px solid #e1e4e8;border-radius:4px;padding:8px 10px;font-family:Consolas,Menlo,monospace;font-size:12px;white-space:pre-wrap;', // theme-ok 导出用
  CODE: 'font-family:Consolas,Menlo,monospace;background:#f2f4f7;padding:0 3px;border-radius:3px;', // theme-ok 导出用
  BLOCKQUOTE: 'margin:6px 0;padding:2px 10px;border-left:3px solid #c8ccd2;color:#555;', // theme-ok 导出用
  H1: 'font-size:20px;margin:10px 0 6px;', H2: 'font-size:18px;margin:10px 0 6px;', H3: 'font-size:16px;margin:8px 0 4px;',
  H4: 'font-size:15px;margin:8px 0 4px;', P: BASE_FONT + 'margin:4px 0;', UL: 'margin:4px 0;padding-left:22px;', OL: 'margin:4px 0;padding-left:22px;',
  HR: 'border:0;border-top:1px solid #d0d4da;margin:8px 0;', // theme-ok 导出用
};
const WRAP_STYLE = BASE_FONT + 'line-height:1.6;color:#1f2328;'; // theme-ok 导出用
const KEEP_ATTRS = { A: ['href'], IMG: ['src', 'alt', 'width', 'height'], OL: ['start'], TD: ['colspan', 'rowspan', 'align'], TH: ['colspan', 'rowspan', 'align'] };

// 地址白名单：先去掉控制字符和空白（java\tscript: 这类写法），再看协议。
// 判断用去掉控制字符和空白的串；返回值只去控制字符、首尾空白，地址里的空格（文件名、邮件主题）原样保留。
function safeUrl(tag, value) {
  const kept = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  const v = kept.replace(/\s/g, '');
  if (!v) return null;
  if (tag === 'IMG') return /^https?:/i.test(v) || /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(v) ? kept : null;
  if (/^(https?:|mailto:|tel:)/i.test(v) || v.startsWith('#')) return kept;
  // 不带协议的相对地址保留；// /\ \\ 开头的跨站写法和其余协议一律不要。
  if (!/^[a-z][a-z0-9+.-]*:/i.test(v) && !/^[\/\\]{2}/.test(v)) return kept;
  return null;
}

function removeComments(root, doc) {
  const NodeFilter = (doc.defaultView && doc.defaultView.NodeFilter) || { SHOW_COMMENT: 128 };
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  const found = [];
  while (walker.nextNode()) found.push(walker.currentNode);
  found.forEach(n => n.remove());
}

// 流式打字机（AI Hub 的 card-stream-typer.js）把还没「打」到的字暂时截掉；复制前同步还原全文、读完放回，中间不绘制。
// HUB-H 目前没有打字机，找不到时原样执行。
function withFullStreamText(target, fn) {
  const host = target?.closest?.('[data-stream-typer]') || target?.querySelector?.('[data-stream-typer]');
  const typer = host?.__streamTyper;
  if (!typer || !Array.isArray(typer.nodes) || !Array.isArray(typer.texts)) return fn();
  const saved = typer.nodes.map(node => node.nodeValue);
  const hidden = Array.from(host.querySelectorAll('.st-hide'));
  typer.nodes.forEach((node, i) => { if (node.nodeValue !== typer.texts[i]) node.nodeValue = typer.texts[i]; });
  hidden.forEach(n => n.classList.remove('st-hide'));
  try { return fn(); } finally {
    typer.nodes.forEach((node, i) => { if (node.nodeValue !== saved[i]) node.nodeValue = saved[i]; });
    hidden.forEach(n => n.classList.add('st-hide'));
  }
}

function htmlOf(el) {
  if (!el || typeof el.cloneNode !== 'function') return '';
  const doc = el.ownerDocument || document;
  const clone = el.cloneNode(true);
  // 公式：KaTeX 的字形依赖它的字体和样式，外面贴不出来；先换成 TeX 原文（之后 <math> 才能整块去掉）。
  clone.querySelectorAll('.katex-display, .katex').forEach(math => {
    if (!clone.contains(math)) return; // 外层公式已整体替换
    const ann = math.querySelector('annotation[encoding="application/x-tex"]');
    if (!ann) return;
    const display = math.classList.contains('katex-display');
    const tex = String(ann.textContent || '').trim();
    const node = doc.createElement(display ? 'div' : 'code');
    node.textContent = display ? `$$${tex}$$` : `$${tex}$`;
    math.replaceWith(node);
  });
  // 任务列表的勾选框换成字符（表单元素下面会整体删掉）。
  clone.querySelectorAll('input[type="checkbox"]').forEach(box => box.replaceWith(doc.createTextNode(box.hasAttribute('checked') || box.checked ? '☑' : '☐')));
  clone.querySelectorAll(CHROME).forEach(n => n.remove());
  removeComments(clone, doc);
  const keepStyles = new WeakMap(); // 摘掉 class 前要补的内联样式
  // 用户消息靠 CSS pre-wrap 保留换行，摘掉 class 前先写成内联样式。
  clone.querySelectorAll('.conversation-user-text').forEach(el => keepStyles.set(el, 'white-space:pre-wrap;'));
  // 长消息框、活动折叠按展开看待（与「复制」纯文本口径一致）；其余折叠按用户看到的带：收起的只留标题，展开的标题加正文。
  clone.querySelectorAll('details.conversation-long-message, details.conversation-activity').forEach(d => {
    d.querySelector(':scope > summary')?.remove();
    const box = doc.createElement('div');
    while (d.firstChild) box.appendChild(d.firstChild);
    d.replaceWith(box);
  });
  clone.querySelectorAll('details').forEach(d => {
    if (!clone.contains(d)) return;
    const summary = d.querySelector(':scope > summary');
    const box = doc.createElement('div');
    if (summary) { const head = doc.createElement('div'); keepStyles.set(head, 'font-weight:bold;'); while (summary.firstChild) head.appendChild(summary.firstChild); box.appendChild(head); summary.remove(); }
    if (d.hasAttribute('open')) while (d.firstChild) box.appendChild(d.firstChild);
    d.replaceWith(box);
  });
  for (const node of [clone, ...clone.querySelectorAll('*')]) {
    const keep = KEEP_ATTRS[node.tagName] || [];
    for (const attr of Array.from(node.attributes || [])) {
      const name = attr.name.toLowerCase();
      if (keep.includes(name)) {
        if (name !== 'href' && name !== 'src') continue;
        const safe = safeUrl(node.tagName, attr.value);
        if (safe != null) { node.setAttribute(attr.name, safe); continue; }
      }
      node.removeAttribute(attr.name);
    }
    const css = node.tagName === 'CODE' && node.parentElement?.tagName === 'PRE' ? '' : STYLE[node.tagName];
    const extra = keepStyles.get(node);
    if (css || extra) node.setAttribute('style', (css || '') + (extra || ''));
  }
  // 地址不合格的图片整张去掉（留个空 <img> 没有意义）。
  clone.querySelectorAll('img:not([src])').forEach(img => img.remove());
  return `<div style="${WRAP_STYLE}">${String(clone.innerHTML).trim()}</div>`;
}

// ---------- 按钮状态机 ----------
// 进行中锁与提示复原分开：复制一结束按钮就能再点（显示「已复制」期间点别的格式照常执行）；
// 原文字记在 JS 属性上（段落级原地更新会删掉不认识的 data- 属性），复原一律回到「复制」本身，
// 不会把上一轮的「✓」「已复制图片」当成原文字。
const LABEL = { text: '已复制', markdown: '已复制 Markdown', html: '已复制 HTML' };

function buttonState(button) {
  if (!button._replyCopy) button._replyCopy = { label: translate('复制'), title: button.title || '', busy: false, timer: null };
  return button._replyCopy;
}

function showStatus(button, label, { title = null, ms = 1800 } = {}) {
  if (!button) return;
  const st = buttonState(button);
  clearTimeout(st.timer);
  button.textContent = translate(label);
  button.title = title != null ? title : st.title;
  button.closest?.('.reply-copy')?.classList.add('is-active');
  if (!ms) return;
  st.timer = setTimeout(() => {
    st.timer = null;
    if (st.busy) return;
    button.textContent = st.label;
    button.title = st.title;
    button.closest?.('.reply-copy')?.classList.remove('is-active');
  }, ms);
}

// 写文字（可带 html）。copyText 约定返回 {ok, reason, htmlDropped}；抛错或 ok:false 都算失败。
async function writeClipboard(copyText, text, html) {
  if (!text) throw new Error(translate('这段没有可复制的文字'));
  const res = await copyText(text, html ? { html } : undefined);
  if (res && res.ok === false) {
    if (res.reason === 'superseded') return { superseded: true };
    throw new Error(res.reason || translate('剪贴板暂时不可用'));
  }
  return { ok: true, htmlDropped: !!res?.htmlDropped };
}

// 一次复制：format 为 text / markdown / html / image；el 是要复制的内容，captureEl 是截图范围。
// shownBtn 显示进度与结果（下拉点完就收起，结果写在看得见的「复制」按钮上）。
async function copyAs(format, { el, captureEl, markdown, copyText, shownBtn, notify, doc, win }) {
  const vct = require('./visible-card-text');
  const st = shownBtn ? buttonState(shownBtn) : null;
  if (st?.busy) {
    if (typeof notify === 'function') notify(translate('上一次复制还在进行，请稍候'), 'info');
    return { ok: false, busy: true };
  }
  if (st) { st.busy = true; shownBtn.setAttribute('aria-busy', 'true'); showStatus(shownBtn, format === 'image' ? '生成中…' : '复制中…', { ms: 0 }); }
  try {
    if (format === 'image') {
      const imageCopy = require('./message-image-copy');
      const result = await imageCopy.copyElementAsImage(captureEl || el, { doc, win, fallbackText: withFullStreamText(el, () => vct.copyableCardText(el)),
        copyText: value => copyText(value) });
      const shown = imageCopy.describeResult(result);
      done(shown.label, shown.notice || null, result.ok ? 1800 : 2800);
      if (shown.notice && typeof notify === 'function') notify(translate(shown.notice), result.ok ? 'info' : 'error');
      return result;
    }
    const text = format === 'markdown' ? markdown() : withFullStreamText(el, () => vct.copyableCardText(el));
    const html = format === 'html' ? withFullStreamText(el, () => htmlOf(el)) : '';
    const res = await writeClipboard(copyText, text, html);
    if (res.superseded) { done('已让位新复制'); return { ok: false, superseded: true, text, html }; }
    if (format === 'html' && res.htmlDropped) {
      const notice = translate('这里不支持带格式复制，已改为复制纯文本。');
      done('已复制文字', notice);
      if (typeof notify === 'function') notify(notice, 'info');
      return { ok: true, htmlDropped: true, text, html };
    }
    done(LABEL[format]);
    return { ok: true, text, html };
  } catch (error) {
    const reason = error?.message || String(error);
    done('复制失败', `${translate('复制失败')}：${reason}`, 2800);
    if (typeof notify === 'function') notify(`${translate('复制失败')}：${reason}`, 'error');
    return { ok: false, error: reason };
  }
  function done(label, title = null, ms = 1800) {
    if (!st) return;
    st.busy = false;
    shownBtn.removeAttribute('aria-busy');
    showStatus(shownBtn, label, { title, ms });
  }
}

// ---------- 导出这一条为文件（2026-12-11，用户原话：「只想单独只导出一个答案」） ----------
// 内容口径与「复制为 Markdown / 复制为 HTML」相同；保存走整会话导出的同一个 IPC（session-export:save：选位置对话框、默认放会话工作目录、原子写入）。
const pad2 = value => String(value).padStart(2, '0');
function replyExportFileName(markdown, format, now = new Date()) {
  const first = String(markdown || '').split('\n').map(line => line.replace(/^[\s#>*\-+`|]+/, '').replace(/[*_`#[\]()|]/g, '').trim()).find(Boolean) || '';
  const clean = first.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30).replace(/[. ]+$/, '');
  const base = !clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(clean) ? '回答' : clean;
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return `${stamp}-${base}.${format === 'html' ? 'html' : 'md'}`;
}
function replyHtmlDocument(bodyHtml, title) {
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title || '回答')}</title></head>`
    + `<body style="margin:0;background:#f6f7f9;"><main style="max-width:860px;margin:24px auto;padding:20px 28px;background:#fff;border:1px solid #e3e6ea;border-radius:8px;">${bodyHtml}</main></body></html>\n`; // theme-ok 导出给浏览器看的固定浅色
}

// 进度与结果写在看得见的「复制」按钮上（与复制同一个状态机）：导出中… → 已导出 / 已取消 / 导出失败；成功另给一行带路径的提示。
async function exportReply(format, { el, markdown, save, cwd = null, shownBtn, notify, now = () => new Date() }) {
  const st = shownBtn ? buttonState(shownBtn) : null;
  if (st?.busy) {
    if (typeof notify === 'function') notify(translate('上一次操作还在进行，请稍候'), 'info');
    return { ok: false, busy: true };
  }
  const done = (label, title = null, ms = 1800) => {
    if (!st) return;
    st.busy = false; shownBtn.removeAttribute('aria-busy');
    showStatus(shownBtn, label, { title, ms });
  };
  if (st) { st.busy = true; shownBtn.setAttribute('aria-busy', 'true'); showStatus(shownBtn, '导出中…', { ms: 0 }); }
  try {
    const md = String(markdown() || '').trim();
    if (!md) throw new Error(translate('这段没有可导出的文字'));
    const html = format === 'html';
    const name = replyExportFileName(md, format, now());
    const content = html ? replyHtmlDocument(withFullStreamText(el, () => htmlOf(el)), name.replace(/\.html$/, '')) : md + '\n';
    if (typeof save !== 'function') throw new Error(translate('这里不支持保存文件'));
    const saved = await save({ suggestedName: name, cwd, content, format: html ? 'html' : 'md' });
    if (saved?.canceled) { done('已取消', null, 1200); return { ok: true, canceled: true }; }
    if (!saved?.ok) throw new Error(saved?.error || translate('文件没有写成功'));
    done('已导出', saved.filePath);
    if (typeof notify === 'function') notify(`${translate('已导出到')} ${saved.filePath}`, 'info');
    return { ok: true, filePath: saved.filePath, content };
  } catch (error) {
    const reason = error?.message || String(error);
    done('导出失败', `${translate('导出失败')}：${reason}`, 2800);
    if (typeof notify === 'function') notify(`${translate('导出失败')}：${reason}`, 'error');
    return { ok: false, error: reason };
  }
}

function defaultSave(payload) {
  return require('electron').ipcRenderer.invoke('session-export:save', payload);
}

// ---------- 下拉开合 ----------
// 点外面、按 Esc 收起；同一时刻只开一个（卡片头的复制下拉、「更多」菜单与每段的下拉互斥）。
const MENU_SELECTOR = '.card-actions-menu, .reply-copy-menu';
function closeMenusForClick(doc, target) {
  const current = target?.closest?.(MENU_SELECTOR) || null;
  const inItem = !!target?.closest?.('.ta-btn, .reply-copy-item');
  for (const menu of doc.querySelectorAll('.card-actions-menu[open], .reply-copy-menu[open]')) {
    if (menu !== current || inItem) menu.open = false;
  }
}
function closeMenusForEscape(doc) {
  let closed = 0;
  for (const menu of doc.querySelectorAll('.card-actions-menu[open], .reply-copy-menu[open]')) {
    const restoreFocus = menu.contains(doc.activeElement);
    menu.open = false; closed++;
    if (restoreFocus) menu.querySelector('summary')?.focus();
  }
  return closed;
}

// 打开时按看得见的范围摆：下面放不下、上面更宽敞就朝上开；两边都不够高就在菜单里滚动；左边出界就往右挪（398：卡片靠底部时菜单被会话区切掉）。
const MENU_POPOVER = ':scope > .card-actions-popover, :scope > .reply-copy-popover';
function visibleArea(el, win) {
  const area = { top: 0, left: 0, right: win.innerWidth, bottom: win.innerHeight };
  for (let p = el.parentElement; p && p !== el.ownerDocument.body; p = p.parentElement) {
    const style = win.getComputedStyle(p);
    if (style.overflowY === 'visible' && style.overflowX === 'visible') continue;
    const r = p.getBoundingClientRect();
    area.top = Math.max(area.top, r.top); area.left = Math.max(area.left, r.left);
    area.right = Math.min(area.right, r.right); area.bottom = Math.min(area.bottom, r.bottom);
  }
  return area;
}
function placeMenu(menu, win = menu?.ownerDocument?.defaultView) {
  const pop = menu?.querySelector?.(MENU_POPOVER);
  if (!pop || !win) return;
  for (const key of ['top', 'bottom', 'right', 'maxHeight', 'overflowY']) pop.style[key] = '';
  if (!menu.open) return;
  const area = visibleArea(menu, win), box = menu.getBoundingClientRect(), size = pop.getBoundingClientRect(), pad = 6, gap = 3;
  const below = area.bottom - box.bottom - gap - pad, above = box.top - area.top - gap - pad;
  const up = size.height > below && above > below, room = Math.max(80, up ? above : below);
  if (up) { pop.style.top = 'auto'; pop.style.bottom = `calc(100% + ${gap}px)`; }
  if (size.height > room) { pop.style.maxHeight = Math.floor(room) + 'px'; pop.style.overflowY = 'auto'; }
  const cut = area.left + pad - size.left;
  if (cut > 0) pop.style.right = `${Math.round(box.right - size.right - cut)}px`;
}

// 事件委托入口：命中组件里的按钮返回 true（调用方据此 stopPropagation）。
function handleClick(event, { copyText, notify, doc, win, save = defaultSave, getCwd = null }) {
  const button = event.target?.closest?.('[data-reply-copy]');
  if (!button) return false;
  const host = button.closest('[data-reply-copy-host]');
  if (!host) return false;
  event.preventDefault(); event.stopPropagation();
  const menu = button.closest('details.reply-copy-menu');
  if (menu) menu.open = false;
  const shownBtn = host.querySelector(':scope > .reply-copy .reply-copy-btn') || button;
  const kind = button.dataset.replyCopy;
  if (kind === 'export-md' || kind === 'export-html') {
    let cwd = null;
    try { cwd = typeof getCwd === 'function' ? getCwd(host) : null; } catch { cwd = null; }
    void exportReply(kind === 'export-html' ? 'html' : 'md', { el: contentOf(host), markdown: () => markdownOf(host), save, cwd, shownBtn, notify });
    return true;
  }
  void copyAs(button.dataset.replyCopy, { el: contentOf(host), captureEl: host, markdown: () => markdownOf(host),
    copyText, shownBtn, notify, doc: doc || host.ownerDocument, win: win || host.ownerDocument?.defaultView });
  return true;
}

module.exports = { menuHtml, wrapBody, hostAttrs, rememberSource, sourceFor, sourceKey, contentOf, markdownOf, htmlOf, safeUrl,
  stripSourceMarks, cardMarkdownSource, withFullStreamText, copyAs, exportReply, replyExportFileName, replyHtmlDocument, handleClick, showStatus, closeMenusForClick, closeMenusForEscape, placeMenu, _pools: { slotPool, contentPool } };
