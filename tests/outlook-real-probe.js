'use strict';
// 真机只读探针（不是单测，不自动跑）：在装了经典版 Outlook 的电脑上验证本机邮件检索。
// 只输出计数与耗时摘要，不输出任何邮件主题、发件人、地址、路径或附件名，可以原样回传。
// 用法：node tests/outlook-real-probe.js [关键词]      （关键词默认「周报」，只用于计数）
const { createComAdapter } = require('../core/outlook-mail/com-adapter');
const { outlookCandidates } = require('../core/outlook-mail/gate');
const fs = require('node:fs');

(async () => {
  const keyword = process.argv[2] || '周报';
  const out = { classicOutlookInstalled: outlookCandidates().some(p => fs.existsSync(p)) };
  const a = createComAdapter();
  const time = async (name, fn) => { const t = Date.now(); try { const v = await fn(); out[name] = { ok: true, ms: Date.now() - t, ...v }; } catch (e) { out[name] = { ok: false, ms: Date.now() - t, error: String(e.message).replace(/[A-Z]:\\[^\s，。]*/gi, '<路径>').slice(0, 160) }; } };
  await time('stores', async () => { const s = await a.stores(); return { count: s.length, kinds: s.reduce((m, x) => ({ ...m, [x.kind]: (m[x.kind] || 0) + 1 }), {}), broken: s.filter(x => x.ok === false).length }; });
  await time('discover', async () => ({ pstFiles: (await a.discover()).length }));
  await time('search', async () => { const r = await a.search({ keyword, limit: 20, preview: false, budgetMs: 30000, cap: 2000 }); return { total: r.total, listed: r.items.length, scanned: r.scanned, folders: r.folders, truncated: r.truncated, psElapsedMs: r.elapsedMs, skippedStores: r.stores.filter(s => !s.ok).length, withAttachments: r.items.filter(i => i.attachments > 0).length }; });
  await time('searchBySenderLastYear', async () => { const y = new Date().getFullYear() - 1; const r = await a.search({ sender: 'a', from: `${y}-01-01T00:00:00`, to: `${y}-12-31T23:59:59`, limit: 5, budgetMs: 30000, cap: 2000 }); return { total: r.total, scanned: r.scanned, truncated: r.truncated, psElapsedMs: r.elapsedMs }; });
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
})();
