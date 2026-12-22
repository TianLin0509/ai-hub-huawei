'use strict';
// 全局搜索跳进会话后，在命中的那张卡里找到写着这句话的那一段：长卡超过一屏时，滚到卡片中间看不到命中处。
// 先按搜索词找（小标题、表格单元格这类很短的命中也准）；同一个词出现在多段时，用搜索结果给的那截原文区分是哪一处。
// 那截原文带 Markdown 记号和省略号，还可能跨几段，卡片里是渲染后的文字：两边都去掉记号和空白，
// 把原文切成 8 字小片，哪一段含得最多就是哪一段。没有搜索词、或词是分散命中的，也按这个办法找。
const BLOCKS = 'p, li, td, th, h1, h2, h3, h4, h5, h6, pre';
const plain = value => String(value || '').replace(/[\s#*_`>~|\-…[\]()]/g, '').toLowerCase();

function overlap(own, text, pieces, size) {
  // 比小片还短的段（小标题、单元格）：整段出现在原文里也算。
  if (own.length < size) return own.length >= 2 && text.includes(own) ? 0.5 : 0;
  return pieces.reduce((n, piece) => n + (own.includes(piece) ? 1 : 0), 0);
}
function findHitSpot(nodes, snippet, query = '') {
  const text = plain(snippet), size = Math.min(8, text.length), pieces = [];
  if (size >= 2) for (let i = 0; i + size <= text.length; i += Math.max(1, size >> 1)) pieces.push(text.slice(i, i + size));
  const all = nodes.map(node => ({ node, own: plain(node.textContent) })).filter(x => x.own);
  // 先按原样找（C# 和 C 不是一回事），再去掉记号找：整句 → 每个词都有 → 最长的那个词，逐级放宽。
  const raw = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase(), exact = raw(query);
  const whole = plain(query), words = String(query || '').split(/\s+/).map(plain).filter(Boolean).sort((a, b) => b.length - a.length);
  const tiers = whole ? [x => raw(x.node.textContent).includes(exact), x => x.own.includes(whole), x => words.every(w => x.own.includes(w)), x => x.own.includes(words[0])] : [];
  const tier = tiers.map(test => all.filter(test)).find(found => found.length);
  if (!tier && size < 2) return null;
  let best = null, top = tier ? -1 : 0;
  for (const { node, own } of tier || all) {
    const score = overlap(own, text, pieces, size);
    if (score > top) { top = score; best = node; }
  }
  return best;
}
module.exports = { findHitSpot, BLOCKS };
