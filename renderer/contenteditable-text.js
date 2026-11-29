'use strict';
// 输入框（contenteditable）里的文字按「用户打了几行」取出，不用 innerText。
// 2026-11-29 黄区 E2 实测 S6（PTY 与 Lite 都是 10/10）：用户 1 个空行到 CodeAgent 变成 2 个。
// 粘贴（execCommand insertText）或 CDP 输入多行时，Chromium 把每行存成段落：「a<div><br></div><div>b</div>」，
// innerText 对这种结构给出 "a\n\n\nb"（空段落多算一个换行；2 个空行变 4 个）。Shift+Enter 走 insertLineBreak、
// 存成文字里的 \n，不受影响。
// 取法按「行」来：每个块级元素自成一行，块结束后接着的文字（块或行内）另起一行；<br> 换行，
// 但块（或整个输入框）里最后一个 <br> 只是占位，不算换行（「a<div><br></div>」= "a\n"）。
// 写回输入框时（composer-paste-chips.js renderRawComposerText）文字以换行结尾就补回这个占位 <br>，
// 读 → 写回 → 续写往返不丢、不多（复审 P1）。
// 不依赖排版，输入框隐藏时也取得对（innerText 隐藏时会丢掉换行）。
// Serialize a contenteditable line by line: one line per block, <br> = newline except a block's trailing placeholder <br>.
const BLOCK = new Set(['DIV', 'P', 'LI', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'TABLE', 'TR', 'SECTION', 'ARTICLE']);
const TEXT_NODE = 3, ELEMENT_NODE = 1;
const tagOf = node => String(node.tagName || '').toUpperCase();

// 容器里最后一个有内容的子节点（跳过空文字节点）。
function lastMeaningful(node) {
  let last = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === TEXT_NODE && !child.nodeValue) continue;
    if (child.nodeType === TEXT_NODE || child.nodeType === ELEMENT_NODE) last = child;
  }
  return last;
}

// at：{ container, offset } —— 同时记下这个 DOM 位置在取出文字里的下标（@ 提及按光标找前缀用）。
// 光标位置在整框上按同一套规则算，不对截下来的片段另算（片段里的 <br> 会被当成占位，复审 P2）。
function serialize(root, at = null) {
  const lines = [''];
  let length = 0; // 已取出文字的长度（含行间换行）
  let closed = false; // 当前这一行属于一个已经结束的块：后面再有内容就另起一行
  let caret = null;
  const newLine = () => { lines.push(''); length += 1; };
  const openLine = () => { if (lines[lines.length - 1] !== '' || closed) newLine(); closed = false; };
  const mark = () => { if (caret === null) caret = length; };
  const addText = (text, node) => {
    if (!text) { if (at && node === at.container) mark(); return; }
    if (closed) openLine();
    const parts = text.split('\n');
    let consumed = 0;
    for (let i = 0; i < parts.length; i++) {
      if (i) newLine();
      if (at && node === at.container && caret === null && at.offset <= consumed + parts[i].length) { caret = length + Math.max(0, at.offset - consumed); }
      lines[lines.length - 1] += parts[i]; length += parts[i].length;
      consumed += parts[i].length + 1;
    }
  };
  const walk = (node, container) => {
    const placeholder = container ? lastMeaningful(node) : null;
    let index = 0;
    for (let child = node.firstChild; child; child = child.nextSibling, index++) {
      if (at && node === at.container && at.offset === index) mark();
      if (child.nodeType === TEXT_NODE) { addText(child.nodeValue || '', child); continue; }
      if (child.nodeType !== ELEMENT_NODE) continue;
      const tag = tagOf(child);
      if (tag === 'STYLE' || tag === 'SCRIPT') continue;
      if (tag === 'BR') {
        if (child === placeholder) continue;
        if (closed) openLine();
        newLine();
        continue;
      }
      if (BLOCK.has(tag)) {
        openLine();
        walk(child, true);
        closed = true;
        continue;
      }
      walk(child, false);
    }
    if (at && node === at.container && at.offset >= index) mark();
  };
  walk(root, true);
  const text = lines.join('\n');
  return { text, caret: caret === null ? text.length : Math.min(caret, text.length) };
}

function contenteditableText(root) {
  if (!root) return '';
  // 不是 DOM 节点（单测里的简化对象只带 innerText / textContent）：照原样读。
  if (root.firstChild === undefined) return String(root.innerText ?? root.textContent ?? '');
  return serialize(root).text;
}

// 取文字，并给出 DOM 位置（container, offset）对应的文字下标。
function contenteditableTextAt(root, container, offset) {
  if (!root) return { text: '', caret: 0 };
  if (root.firstChild === undefined) { const text = String(root.innerText ?? root.textContent ?? ''); return { text, caret: text.length }; }
  return serialize(root, container ? { container, offset: Number(offset) || 0 } : null);
}

module.exports = { contenteditableText, contenteditableTextAt };
