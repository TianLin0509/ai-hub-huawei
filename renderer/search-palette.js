'use strict';
// 昨日之我 · 浮层命令面板（2026-12-14 从五版 mock 里选定 E）的纯逻辑部分。
// 界面在 global-session-search.js，样式在 styles/global-session-search.css 的 .palette 段。

const LAYOUT_STORAGE_KEY = 'hub.search.layout';

// 默认浮层；设置成 'classic' 回到旧的「回顾 → 昨日之我」整页（一键切回用）。
function isPaletteLayout(storage) {
  try { return (storage && storage.getItem(LAYOUT_STORAGE_KEY)) !== 'classic'; } catch { return true; }
}

function setSearchLayout(storage, layout) {
  try { storage.setItem(LAYOUT_STORAGE_KEY, layout === 'classic' ? 'classic' : 'palette'); } catch { /* Optional UI preference. */ }
}

// 同一个 Hub 会话每次恢复、换号、压缩都会留下一份新的原生记录，索引把它们各算一个会话
// （2026-12-14 实测本机 33 个 Hub 会话被拆成 2–5 条）。按所属 Hub 会话合并成一条：
// 保留排名最前的那条做代表，命中数相加，其余记录挂在 foldedHits 里供底部预览逐处列出。
function foldKey(hit) {
  if (!hit) return '';
  if (hit.meetingId) return `meeting:${hit.meetingId}`;
  if (hit.hubSessionId) return `hub:${hit.hubSessionId}`;
  const own = hit.sessionKey || hit.key;
  return own ? `key:${own}` : null;
}

function foldSessionHits(hits) {
  const order = [];
  const groups = new Map();
  for (const hit of Array.isArray(hits) ? hits : []) {
    if (!hit) continue;
    const key = foldKey(hit);
    const group = key ? groups.get(key) : null;
    if (!group) {
      // 「加载更多」会把已合并的代表连同新一页再合并一次：沿用它已有的 foldedHits。
      const rep = { ...hit, foldedHits: Array.isArray(hit.foldedHits) ? [...hit.foldedHits] : [hit] };
      if (key) groups.set(key, rep);
      order.push(rep);
      continue;
    }
    const incoming = Array.isArray(hit.foldedHits) ? hit.foldedHits : [hit];
    const seenNative = new Set(group.foldedHits.map(item => item.nativeSessionId).filter(Boolean));
    for (const item of incoming) {
      const duplicate = item.nativeSessionId && seenNative.has(item.nativeSessionId);
      group.foldedHits.push(item);
      if (item.nativeSessionId) seenNative.add(item.nativeSessionId);
      if (!duplicate) group.matchCount = (Number(group.matchCount) || 0) + (Number(item.matchCount) || 0);
    }
    for (const field of ['newestMatchedEventAt', 'lastConversationAt']) {
      if ((Number(hit[field]) || 0) > (Number(group[field]) || 0)) group[field] = hit[field];
    }
    if (!group.title && hit.title) group.title = hit.title;
  }
  return order;
}

module.exports = { LAYOUT_STORAGE_KEY, isPaletteLayout, setSearchLayout, foldKey, foldSessionHits };
