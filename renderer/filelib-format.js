'use strict';
// 文件库 + 统一搜索（2026-12-11）的纯函数：分组、格式化、高亮、来源与状态文案。界面模块（file-library-page / unified-search-*）共用，
// 不碰 DOM、不调 IPC，单测直接测（tests/unit-filelib-ui-format.test.js）。接口字段见 IPC 契约 v1（filelib:* / unisearch:*）。

const KINDS = Object.freeze([
  { key: 'all', label: '全部' },
  { key: 'sheet', label: '表格' },
  { key: 'doc', label: '文档' },
  { key: 'slide', label: '演示' },
  { key: 'code', label: '代码' },
  { key: 'web', label: '网页' },
  { key: 'image', label: '图片' },
  { key: 'other', label: '其他' },
]);
const KIND_KEYS = Object.freeze(KINDS.map(k => k.key));

// 统一搜索的来源：顺序就是下拉与结果页里分组的顺序。quick = 输入时即时出（只查本地）；其余回车后在结果页逐组到达。
const SOURCES = Object.freeze([
  { key: 'feature', label: '功能', quick: true },
  { key: 'sessions', label: '会话', quick: true },
  { key: 'files', label: '文件', quick: true },
  { key: 'memos', label: '备忘', quick: true },
  { key: 'outlook', label: '邮件', quick: false },
  { key: 'meetings', label: '会议纪要', quick: false },
  { key: 'ppt', label: 'PPT 页', quick: false },
]);
const SOURCE_KEYS = Object.freeze(SOURCES.map(s => s.key));
const sourceLabel = key => (SOURCES.find(s => s.key === key) || { label: String(key || '') }).label;

// 各来源对应的「专用搜索」（失败或想看更全时去那里）。
const DEDICATED = Object.freeze({
  sessions: '会话搜索',
  files: '文件库',
  memos: '助理备忘',
  outlook: 'Outlook 邮件搜索',
  meetings: '会议纪要',
  ppt: 'PPT 搜索',
  feature: '设置搜索',
});

const EXT_KIND = Object.freeze({
  xlsx: 'sheet', xls: 'sheet', xlsm: 'sheet', csv: 'sheet', tsv: 'sheet', et: 'sheet',
  docx: 'doc', doc: 'doc', md: 'doc', markdown: 'doc', txt: 'doc', pdf: 'doc', rtf: 'doc', wps: 'doc', log: 'doc',
  pptx: 'slide', ppt: 'slide', pptm: 'slide', dps: 'slide',
  py: 'code', js: 'code', mjs: 'code', cjs: 'code', ts: 'code', tsx: 'code', jsx: 'code', json: 'code', yaml: 'code', yml: 'code', toml: 'code',
  c: 'code', h: 'code', cpp: 'code', hpp: 'code', cc: 'code', java: 'code', go: 'code', rs: 'code', m: 'code', ps1: 'code', sh: 'code', bat: 'code', sql: 'code', ini: 'code', xml: 'code',
  html: 'web', htm: 'web', css: 'web', svg: 'web',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', ico: 'image', tif: 'image', tiff: 'image',
});
const extOf = p => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(p || '')); return m ? m[1].toLowerCase() : ''; };
const kindOf = item => (KIND_KEYS.includes(item?.kind) && item.kind !== 'all' ? item.kind : EXT_KIND[String(item?.ext || extOf(item?.path || item?.name)).replace(/^\./, '').toLowerCase()] || 'other');

// 文件图标上的短字：Excel X、Word W、PPT P，代码按语言，其余取扩展名（最多 3 个字母）。
const BADGE = Object.freeze({ xlsx: 'X', xls: 'X', xlsm: 'X', et: 'X', docx: 'W', doc: 'W', wps: 'W', pptx: 'P', ppt: 'P', pptm: 'P', dps: 'P', py: 'Py', js: 'JS', mjs: 'JS', cjs: 'JS', ts: 'TS', tsx: 'TS', html: '</>', htm: '</>', markdown: 'MD' });
function badgeOf(item) {
  const ext = String(item?.ext || extOf(item?.path || item?.name)).replace(/^\./, '').toLowerCase();
  if (BADGE[ext]) return BADGE[ext];
  if (kindOf(item) === 'image') return '图';
  return ext ? ext.slice(0, 3).toUpperCase() : '·';
}

const pad2 = n => String(n).padStart(2, '0');
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const startOfDay = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
// 本周从周一算起。
const startOfWeek = t => { const d = new Date(startOfDay(t)); const back = (d.getDay() + 6) % 7; d.setDate(d.getDate() - back); return d.getTime(); };

// 时间分组：今天 / 昨天 / 本周 / 更早。昨天若早于本周一，仍归「昨天」（周一看周日的文件，最自然的说法还是昨天）。
function dayBucket(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  const today = startOfDay(now), yesterday = today - 86400000;
  if (t >= today) return 'today';
  if (t >= yesterday) return 'yesterday';
  if (t >= startOfWeek(now)) return 'week';
  return 'earlier';
}
const BUCKET_LABEL = Object.freeze({ today: '今天', yesterday: '昨天', week: '本周', earlier: '更早' });
const dateLine = ts => { const d = new Date(Number(ts) || 0); return `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${WEEK[d.getDay()]}`; };

// 把一页条目按时间分组（保持后端给的顺序，只在分组切换处断开）。
function groupByDay(items, now = Date.now()) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const key = dayBucket(item?.ts, now);
    let g = out[out.length - 1];
    if (!g || g.key !== key) {
      g = { key, label: BUCKET_LABEL[key], sub: key === 'today' || key === 'yesterday' ? dateLine(item?.ts) : '', items: [] };
      out.push(g);
    }
    g.items.push(item);
  }
  return out;
}

// 列表里的时间：今天、昨天只写钟点；本周写「周三 22:10」；更早写「12/3」，跨年写「2025/12/3」。
function timeText(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const d = new Date(t), hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const b = dayBucket(t, now);
  if (b === 'today') return hm;
  if (b === 'yesterday') return `昨天 ${hm}`;
  if (b === 'week') return `周${WEEK[d.getDay()]} ${hm}`;
  return d.getFullYear() === new Date(now).getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}
// 详情里的时间：「今天 14:32」「昨天 09:10」「周二 22:40」「12 月 3 日 10:05」。
function whenText(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const d = new Date(t), hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const b = dayBucket(t, now);
  if (b === 'today') return `今天 ${hm}`;
  if (b === 'yesterday') return `昨天 ${hm}`;
  if (b === 'week') return `周${WEEK[d.getDay()]} ${hm}`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`;
}

function sizeText(bytes) {
  if (bytes == null || bytes === '') return '';
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 * 1024 * 1024) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
const opText = op => (op === 'create' ? '生成' : op === 'script' ? '脚本生成' : '修改');
const countText = n => Number(n || 0).toLocaleString('en-US');

// ---------- 高亮 ----------
// highlights 是 snippet 上的 [start, end) 下标；越界、重叠、倒序都先规整，再切成「普通 / 命中」段。
function normalizeRanges(ranges, length) {
  const list = (Array.isArray(ranges) ? ranges : [])
    .map(r => [Math.max(0, Math.floor(Number(r?.[0]))), Math.min(length, Math.floor(Number(r?.[1])))])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of list) { const last = out[out.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push(r.slice()); }
  return out;
}
function segments(text, ranges) {
  const s = String(text ?? '');
  const rs = normalizeRanges(ranges, s.length);
  const out = [];
  let at = 0;
  for (const [a, b] of rs) { if (a > at) out.push({ text: s.slice(at, a), hit: false }); out.push({ text: s.slice(a, b), hit: true }); at = b; }
  if (at < s.length || !out.length) out.push({ text: s.slice(at), hit: false });
  return out.filter(x => x.text || out.length === 1);
}
// 本地算命中（功能组、标题没带下标时）：按空格拆词，不分大小写，所有出现处都标出来。
function localRanges(text, query) {
  const s = String(text ?? '').toLowerCase();
  const out = [];
  for (const w of String(query || '').toLowerCase().split(/\s+/).filter(Boolean)) {
    let i = s.indexOf(w);
    while (i >= 0 && out.length < 50) { out.push([i, i + w.length]); i = s.indexOf(w, i + w.length); }
  }
  return normalizeRanges(out, s.length);
}
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function markHtml(text, ranges) {
  return segments(text, ranges).map(x => (x.hit ? `<mark>${esc(x.text)}</mark>` : esc(x.text))).join('');
}

// ---------- 状态与原因 ----------
// 索引状态一句话：建立中给「已可搜 N 个」和百分比，界面边建边可搜。
function indexInfo(index) {
  const st = index && typeof index === 'object' ? index : null;
  if (!st) return { state: 'unknown', text: '', pct: 0 };
  const done = Number(st.done) || 0, total = Number(st.total) || 0, searchable = Number(st.searchable) || 0;
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : 0;
  if (st.state === 'building') return { state: 'building', pct, searchable, text: total > 0 ? `索引建立中 ${pct}% · 已可搜 ${countText(searchable)} 个` : `索引建立中 · 已可搜 ${countText(searchable)} 个` };
  if (st.state === 'waiting-idle') return { state: 'waiting-idle', pct, searchable, text: `索引排队中 · 已可搜 ${countText(searchable)} 个` };
  if (st.state === 'error') return { state: 'error', pct, searchable, text: '索引没建成，可以先用专用搜索' };
  return { state: 'ready', pct: 100, searchable, text: `索引就绪 · ${countText(searchable)} 个` };
}

// 把 IPC 错误翻成一句人话。后端还没接上（当前版本没有这项服务）时，Electron 报「No handler registered」。
function reasonText(error) {
  const m = String(error?.message || error?.error || error || '');
  if (/No handler registered/i.test(m)) return '这个版本的搜索服务还没就绪';
  if (/timed? ?out|超时/i.test(m)) return '等太久没有返回';
  return m.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').slice(0, 80) || '原因未知';
}
const isMissingHandler = error => /No handler registered/i.test(String(error?.message || error || ''));

// 一组结果的状态一句话：结果页的来源栏和中栏状态条用。
function groupStatusText(group, nowElapsedMs) {
  const g = group || {};
  const sec = Math.max(0, Math.floor((nowElapsedMs ?? g.elapsedMs ?? 0) / 1000));
  if (g.status === 'pending') return `搜索中·已用 ${sec} 秒`;
  if (g.status === 'timeout') return g.reason ? `超时：${g.reason}` : '超时没有返回';
  if (g.status === 'error') return g.reason ? `没搜成：${g.reason}` : '没搜成';
  if (g.status === 'unavailable') return g.reason || '本机没有这个来源';
  return `${countText(g.total ?? (g.items || []).length)} 条`;
}

// 分页：「第 1–10 个，共 28 个」。
function pageInfo(page, pageSize, total) {
  const size = Math.max(1, Number(pageSize) || 10), all = Math.max(0, Number(total) || 0);
  const pages = Math.max(1, Math.ceil(all / size));
  const p = Math.min(Math.max(1, Number(page) || 1), pages);
  const from = all ? (p - 1) * size + 1 : 0, to = Math.min(all, p * size);
  return { page: p, pages, from, to, text: all ? `第 ${from}–${to} 个，共 ${countText(all)} 个` : '共 0 个' };
}
// 页码条：最多 5 个数字，当前页居中。
function pageButtons(page, pages) {
  const n = Math.max(1, pages), p = Math.min(Math.max(1, page), n);
  let a = Math.max(1, p - 2); const b = Math.min(n, a + 4); a = Math.max(1, b - 4);
  const out = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}

// 来源会话的小圆点颜色：按会话 key 稳定取色（只用设计变量）。
const DOT_COLORS = Object.freeze(['var(--hw-brand)', 'var(--hw-tint-assist)', 'var(--hw-tint-ppt)', 'var(--hw-tint-meet)', 'var(--hw-aux-2)', 'var(--hw-tint-forum)', 'var(--hw-aux-1)']);
function dotColor(key) {
  let h = 0;
  for (const ch of String(key || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return DOT_COLORS[h % DOT_COLORS.length];
}

// 结果页「时间」筛选：不限 / 7 天 / 30 天（在已到达的结果上就地过滤，不重新查）。
function withinDays(ts, days, now = Date.now()) {
  if (!days) return true;
  const t = Number(ts) || 0;
  return t > 0 && now - t <= days * 86400000;
}

const dirOf = p => { const s = String(p || ''); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i > 0 ? s.slice(0, i) : s; };
const nameOf = p => { const s = String(p || ''); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i >= 0 ? s.slice(i + 1) : s; };

// 最近预览的文件名已经单列。长路径保留末尾目录，完整路径在悬停提示和打开动作里。
function recentFolder(file) {
  const dir = dirOf(file);
  if (!dir || dir === file) return '';
  const chars = Array.from(dir);
  return chars.length <= 32 ? dir : '…' + chars.slice(-31).join('');
}

module.exports = {
  recentFolder,
  KINDS, KIND_KEYS, SOURCES, SOURCE_KEYS, DEDICATED, sourceLabel,
  extOf, kindOf, badgeOf, dayBucket, BUCKET_LABEL, dateLine, groupByDay, timeText, whenText, sizeText, opText, countText,
  normalizeRanges, segments, localRanges, esc, markHtml,
  indexInfo, reasonText, isMissingHandler, groupStatusText, pageInfo, pageButtons, dotColor, withinDays, dirOf, nameOf,
};
