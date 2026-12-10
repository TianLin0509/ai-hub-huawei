'use strict';
// 假 Outlook（单测夹具）：与 core/outlook-mail/com-adapter.js 同接口，数据在内存里。
// 过滤口径与 ps-scripts.js 的 SEARCH 一致：关键词按空白拆开、每个词都要出现在「主题 + 发件人」里（不分大小写）；
// 发件人是子串；时间取 ReceivedTime。加密库抛错并在 stores 里标 ok:false。
function createFakeOutlook({ stores = defaultStores(), mails = defaultMails(), truncateAfter = Infinity } = {}) {
  const calls = [];
  const byId = (entryId, storeId) => mails.find(m => m.entryId === entryId && m.storeId === storeId);
  return {
    calls,
    async stores() { calls.push(['stores']); return stores.map(s => ({ ...s })); },
    async discover() { calls.push(['discover']); return [{ path: 'D:\\归档\\2023Q4.pst', size: 1024, mtime: '2024-01-02T00:00:00' }, { path: stores[1]?.path || '', size: 1, mtime: '' }]; },
    async search(q) {
      calls.push(['search', { ...q }]);
      const words = String(q.keyword || '').toLowerCase().split(/\s+/).filter(Boolean), snd = String(q.sender || '').toLowerCase();
      const from = q.from ? new Date(q.from).getTime() : -Infinity, to = q.to ? new Date(q.to).getTime() : Infinity;
      const want = Array.isArray(q.stores) && q.stores.length ? new Set(q.stores) : null;
      let scanned = 0, budgetTruncated = false; const hits = [], storeStat = [];
      for (const s of stores) {
        if (want && !want.has(s.storeId)) continue;
        if (s.ok === false) { storeStat.push({ name: s.name, storeId: s.storeId, path: s.path || '', kind: s.kind, ok: false, scanned: 0 }); continue; }
        let n = 0;
        for (const m of mails.filter(x => x.storeId === s.storeId)) {
          if (scanned >= truncateAfter) { budgetTruncated = true; break; }
          scanned++; n++;
          const at = new Date(m.at).getTime(), hay = (m.subject + ' ' + m.sender).toLowerCase();
          if (at < from || at > to) continue;
          if (snd && !m.sender.toLowerCase().includes(snd)) continue;
          if (words.some(w => !hay.includes(w))) continue;
          hits.push({ entryId: m.entryId, storeId: m.storeId, store: s.name, folder: m.folder || 'Inbox', subject: m.subject, sender: m.sender, at: m.at,
            attachments: (m.attachments || []).length, preview: q.preview ? String(m.body || '').slice(0, 160) : '' });
        }
        storeStat.push({ name: s.name, storeId: s.storeId, path: s.path || '', kind: s.kind, ok: true, scanned: n });
      }
      const cap = Math.max(1, Number(q.cap) || 2000);
      const total = hits.length;
      const capTruncated = total > cap;
      hits.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
      const kept = hits.slice(0, cap);
      return { items: kept.slice(0, q.limit || 30), total, scanned, folders: storeStat.length,
        truncated: budgetTruncated || capTruncated, budgetTruncated, capTruncated, cap, elapsedMs: 12, stores: storeStat };
    },
    async read(refs, maxChars) {
      calls.push(['read', refs.length, maxChars]);
      const attObj = a => (typeof a === 'string' ? { name: a, size: 10 } : { name: a.name, size: Number(a.size) || 10 });
      return refs.map(r => { const m = byId(r.entryId, r.storeId); return m ? { id: r.id, ok: true, subject: m.subject, sender: m.sender, to: '我', cc: '', at: m.at, body: String(m.body || '').slice(0, maxChars), truncated: String(m.body || '').length > maxChars, attachments: (m.attachments || []).map(attObj) } : { id: r.id, ok: false, error: '读不到' }; });
    },
    async open(ref) { calls.push(['open', ref.entryId]); if (!byId(ref.entryId, ref.storeId)) throw new Error('这封邮件找不到了'); return true; },
    async extract(ref, dir, exts, limits = {}) {
      calls.push(['extract', ref.entryId, dir, exts.length, limits]);
      const m = byId(ref.entryId, ref.storeId);
      const raw = (m?.attachments || []).map(a => (typeof a === 'string' ? { name: a, size: 1024 } : { name: a.name, size: Number(a.size) || 0 }));
      const maxFile = Number(limits.maxFileBytes) || 50 * 1024 * 1024;
      const maxCount = Number(limits.maxCount) || 20;
      const maxTotal = Number(limits.maxTotalBytes) || 200 * 1024 * 1024;
      const saved = [], skipped = [], skippedDetail = [];
      let totalBytes = 0;
      for (const a of raw) {
        const ext = (a.name.split('.').pop() || '').toLowerCase();
        if (!exts.includes(ext) || /^image\d{3}\./i.test(a.name)) { skipped.push(a.name); skippedDetail.push({ name: a.name, reason: 'type' }); continue; }
        if (saved.length >= maxCount) { skipped.push(a.name); skippedDetail.push({ name: a.name, reason: 'count' }); continue; }
        if (a.size > maxFile) { skipped.push(a.name); skippedDetail.push({ name: a.name, reason: 'file_size', size: a.size }); continue; }
        if (totalBytes + a.size > maxTotal) { skipped.push(a.name); skippedDetail.push({ name: a.name, reason: 'total_size', size: a.size }); continue; }
        totalBytes += a.size;
        saved.push(dir + '\\' + a.name);
      }
      return { saved, skipped, skippedDetail, totalBytes, dir };
    },
    async draft(d) { calls.push(['draft', d.subject, d.html.length]); this.lastDraft = d; return true; },
    async mount(paths) { calls.push(['mount', paths.length]); return { mounted: paths.filter(p => /\.pst$/i.test(p)), failed: [] }; },
  };
}

function defaultStores() {
  const pst = (q, ok = true) => ({ name: q + ' 归档', storeId: 'S-' + q, path: `D:\\归档\\${q}.pst`, kind: 'pst', ok, error: ok ? '' : '打不开（可能加密或损坏）' });
  return [{ name: 'zhang.san@example.com', storeId: 'S-main', path: '', kind: 'primary', ok: true, error: '' },
    pst('2024Q1'), pst('2024Q2'), pst('2024Q3'), pst('2024Q4'), pst('2025Q1'), pst('2025Q3'), pst('加密', false)];
}
function defaultMails() {
  return [
    { entryId: 'E1', storeId: 'S-main', subject: 'RRM 调度周报 第 49 周', sender: '李四', at: '2025-12-05T09:30:00.0000000+08:00', body: '本周调度算法进展……', attachments: ['周报.xlsx', 'image001.png'] },
    { entryId: 'E2', storeId: 'S-2024Q1', subject: 'MSG 立项评审材料', sender: '王五', at: '2024-02-10T14:00:00.0000000+08:00', body: '评审材料见附件', attachments: ['立项.pptx', '纪要.docx', 'setup.exe'] },
    { entryId: 'E3', storeId: 'S-2024Q3', subject: 'Re: RRM 调度 参数讨论', sender: '李四', at: '2024-08-01T10:00:00.0000000+08:00', body: '参数如下', attachments: [] },
    { entryId: 'E4', storeId: 'S-2025Q1', subject: '年度预算', sender: '赵六', at: '2025-03-03T08:00:00.0000000+08:00', body: '预算', attachments: ['预算.pdf'] },
  ];
}

module.exports = { createFakeOutlook, defaultStores, defaultMails };
