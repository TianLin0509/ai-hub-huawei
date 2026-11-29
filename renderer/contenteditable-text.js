'use strict';
// 输入框（contenteditable）里的文字按「用户打了几行」取出，不用 innerText。
// 2026-11-29 黄区 E2 实测 S6（PTY 与 Lite 都是 10/10）：用户 1 个空行到 CodeAgent 变成 2 个。
// 粘贴（execCommand insertText）或 CDP 输入多行时，Chromium 把每行存成段落：「a<div><br></div><div>b</div>」，
// innerText 对这种结构给出 "a\n\n\nb"（空段落多算一个换行；2 个空行变 4 个）。Shift+Enter 走 insertLineBreak、
// 存成文字里的 \n，不受影响。这里按 DOM 自己走一遍：文字原样；<br> 是一个换行；块级元素从新的一行开始，
// 空块里只占位的那个 <br> 就是那一行的换行。不依赖排版，输入框隐藏时也取得对（innerText 隐藏时会丢掉换行）。
// Serialize a contenteditable the way the user typed it: one line per block, <br> = newline, no extra newline for empty blocks.
const BLOCK = new Set(['DIV', 'P', 'LI', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'TABLE', 'TR', 'SECTION', 'ARTICLE']);
const TEXT_NODE = 3, ELEMENT_NODE = 1;

function contenteditableText(root) {
  if (!root) return '';
  // 不是 DOM 节点（单测里的简化对象只带 innerText / textContent）：照原样读。
  if (root.firstChild === undefined) return String(root.innerText ?? root.textContent ?? '');
  let out = '';
  const walk = node => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === TEXT_NODE) { out += child.nodeValue || ''; continue; }
      if (child.nodeType !== ELEMENT_NODE) continue;
      const tag = String(child.tagName || '').toUpperCase();
      if (tag === 'BR') { out += '\n'; continue; }
      if (tag === 'STYLE' || tag === 'SCRIPT') continue;
      const block = BLOCK.has(tag);
      if (block && out && !out.endsWith('\n')) out += '\n';
      walk(child);
    }
  };
  walk(root);
  return out;
}

module.exports = { contenteditableText };
