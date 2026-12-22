'use strict';
// 加载更早记录后的卡片顺序：快照里的卡按快照顺序排；快照里没有的卡（加载途中到的新回答、刚发出的话、命令记录）
// 跟在它原来前面那张卡之后。原来只把快照里的卡依次挪到末尾，快照外的新回答就被挤到了最前面。
// page 是历史卡插进来之前的页面顺序：插入后再认前驱，页面最前面那几张旧卡会被当成跟在新插入的历史后面。
// 刚被认领的临时提问由调用方换成它的正式卡，所以途中到的回答跟在提问后面，提问前执行的命令留在提问前。
function orderOlderPage(page, desired) {
  const known = new Set(desired), followers = new Map(), leading = [];
  let anchor = null;
  for (const card of page) {
    if (known.has(card)) { anchor = card; continue; }
    if (!anchor) leading.push(card);
    else if (followers.has(anchor)) followers.get(anchor).push(card);
    else followers.set(anchor, [card]);
  }
  return leading.concat(desired.flatMap(card => [card, ...(followers.get(card) || [])]));
}
module.exports = { orderOlderPage };
