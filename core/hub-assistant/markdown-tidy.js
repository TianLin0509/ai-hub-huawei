'use strict';
// 中文 Markdown 的加粗宽容处理：CommonMark 规定 `**注意：**这里` 这类「星号内侧是标点、外侧是汉字」的写法不算加粗，
// 结果星号原样露出来。这里把同一行内成对的 **…** 换成不可见的占位符（代码块、行内代码里不动），
// 交给 Markdown 渲染后再由 restoreBold 换回 <strong>。其余原始 HTML 仍按 Hub 全局规则转义，正文不丢字。
const OPEN = '', CLOSE = '';

function tidyBold(line) {
  return line.split(/(`[^`]*`)/).map(part => part.startsWith('`') && part.endsWith('`') && part.length > 1 ? part
    : part.replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, (_m, inner) => OPEN + inner + CLOSE)).join('');
}

// 代码区与 Markdown 实际渲染对齐（Issue #2295）：围栏按开头的符号和长度配对（四反引号里可以嵌三反引号），
// 引用块（> 前缀）里的围栏同样算；空行后比「所在容器的内容起始列」多缩进 4 格的行是缩进代码块。代码区里的 ** 原样留给渲染器。
// 列表（复审 P1）：记下最近一个列表项的内容起始列，列表里的续段、嵌套列表按它算，多 4 格才是列表内的代码块；
// 缩进代码先于列表识别（代码里的「- 」不当列表）；空行后顶格的正文结束列表。
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])( {1,4}|$)/;
const indentOf = s => { let n = 0; for (const ch of s) { if (ch === ' ') n += 1; else if (ch === '\t') n += 4 - (n % 4); else break; } return n; };
function tidyMarkdown(text) {
  let fence = null, prevBlank = true, inIndented = false, listCol = null;
  return String(text ?? '').split('\n').map(line => {
    const quote = /^(?: {0,3}>[ \t]?)*/.exec(line)[0];
    const depth = (quote.match(/>/g) || []).length;
    const body = line.slice(quote.length);
    const mark = /^\s*(`{3,}|~{3,})/.exec(body);
    // 围栏只能被同一引用层级里的结束行关掉（复审 P1：普通围栏里示范「> ```」时不提前关）；引用变浅（引用块结束）时引用里的围栏随之结束。
    if (fence && depth < fence.depth) { fence = null; prevBlank = true; }
    if (fence) {
      if (depth === fence.depth && mark && mark[1][0] === fence.char && mark[1].length >= fence.len && /^\s*(`{3,}|~{3,})\s*$/.test(body)) { fence = null; prevBlank = true; return line; }   // 围栏结束是块边界，紧跟的缩进行可以是代码块
      prevBlank = false;
      return line;
    }
    const blank = !body.trim();
    if (blank) { prevBlank = true; return line; }
    const ind = indentOf(body);
    if (ind >= (listCol ?? 0) + 4 && (prevBlank || inIndented)) { inIndented = true; prevBlank = false; return line; }
    inIndented = false;
    const li = LIST_ITEM.exec(body.replace(/^\t+/, t => ' '.repeat(t.length * 4)));
    if (li) {
      // 同一行连着的列表标记（「- 1. 第一项」）：内容起始列累计到最里层
      let col = li[1].length + li[2].length + (li[3] ? li[3].length : 1), rest = body.slice(col), more;
      while (rest && (more = /^([-*+]|\d{1,9}[.)])( {1,4})/.exec(rest))) { col += more[0].length; rest = rest.slice(more[0].length); }
      listCol = col;
    } else if (ind === 0 && prevBlank) listCol = null;   // 空行后顶格的正文：列表结束
    // ATX 标题是独立的块：紧跟的缩进行可以是代码块（复审第三轮，小改顺手修）
    prevBlank = /^ {0,3}#{1,6}(\s|$)/.test(body);
    if (mark) { fence = { char: mark[1][0], len: mark[1].length, depth }; return line; }
    return tidyBold(line);
  }).join('\n');
}
const restoreBold = html => (html == null ? '' : String(html)).split(OPEN).join('<strong>').split(CLOSE).join('</strong>');
module.exports = { tidyMarkdown, restoreBold, OPEN, CLOSE };
