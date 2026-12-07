'use strict';
// 只说人名、没指定分身时，由接待方按「一句话说明」挑最合适的分身（团队 tab v2）。
// 不调模型：按问题与分身名称、说明的字词重合打分，打平或都不沾边时用默认分身。确定、可复现，零花费。
function grams(text) {
  const t = String(text || '').toLowerCase();
  const out = new Set();
  for (const w of t.match(/[a-z0-9_+#.-]{2,}/g) || []) out.add(w);
  const han = t.replace(/[^一-鿿]/g, ' ').split(/\s+/).filter(Boolean);
  for (const seg of han) {
    if (seg.length === 1) out.add(seg);
    for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2));
  }
  return out;
}

function pickAvatar(avatars, question) {
  const list = (Array.isArray(avatars) ? avatars : []).filter(a => a && a.id);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const q = grams(question);
  let best = null, bestScore = 0;
  for (const a of list) {
    const g = grams(`${a.name || ''} ${a.desc || ''}`);
    let score = 0;
    for (const x of g) if (q.has(x)) score += x.length >= 3 ? 2 : 1;
    if (score > bestScore || (score === bestScore && score > 0 && a.isDefault && (!best || !best.isDefault))) { best = a; bestScore = score; }
  }
  return best || list.find(a => a.isDefault) || list[0];
}

module.exports = { pickAvatar, grams };
