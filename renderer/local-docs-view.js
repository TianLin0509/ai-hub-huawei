'use strict';
/**
 * 「规则 › 本地资料夹」子页签（2026-12-09）：由 renderer/rules.js 在切到该页签时惰性加载。
 *
 * 用户把 1–5 个常用工作资料夹加进来（按钮或直接拖进面板），Hub 建本地全文索引；
 * 新建的 AI 会话就能用 local_docs 工具毫秒级检索 Word / Excel / PDF / PPT / Markdown，并标出页码与行号。
 * 页面一屏：上面一张说明 + 状态卡，下面左列资料夹、右列「毫秒试搜」。
 * 数据都在主进程 main/ipc/local-docs-handlers.js → core/local-docs/service.js。
 */
const { ipcRenderer } = require('electron');

const S = { snap: null, busy: '', progress: null, query: '', result: null, searching: false, error: '' };
let host = null;   // 当前挂载的容器
let ctx = null;    // { h, toast, when }
let listening = false;

async function call(name, args) {
  const r = await ipcRenderer.invoke('local-docs:' + name, args || {});
  if (!r || !r.ok) throw new Error((r && r.error) || '调用失败');
  return r.data;
}

function onProgress(_e, p) {
  S.progress = p;
  const el = host && host.querySelector('[data-ld-progress]');
  if (el) el.textContent = progressText();
}
function progressText() {
  const p = S.progress;
  if (!p) return '正在扫描文件夹…';
  return `正在建索引：${p.done} / ${p.total} · ${String(p.current || '').split('/').pop()}`;
}

const mb = n => (n >= 1024 * 1024 ? `${(n / 1048576).toFixed(1)} MB` : n > 0 ? `${Math.max(1, Math.round(n / 1024))} KB` : '0 MB');

function fmtWhen(ts) {
  if (!ts) return '尚未同步';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} 同步`;
}

function distribution(stats) {
  const by = stats?.byExt || {};
  const order = ['Word', 'Excel', 'PDF', 'PPT', 'MD', 'CSV', 'TXT'];
  const parts = order.filter(k => by[k]).map(k => `${k} ${by[k]}`);
  return `${Number(stats?.docs) || 0} 份文档${parts.length ? ' · ' + parts.join(' / ') : ''}`;
}

function extraNotes(f) {
  const s = f.stats || {};
  const notes = [];
  const un = s.unreadable || {};
  const bad = Object.values(un).reduce((a, b) => a + b, 0);
  if (bad) notes.push(`另有 ${bad} 份未能读取${un.scanned ? `（扫描件 ${un.scanned}）` : ''}`);
  if (s.skippedLargeCount) notes.push(`已跳过 ${s.skippedLargeCount} 个超过 25 MB 的大文件`);
  if (s.capped) notes.push('已达 2000 份文档上限，其余未收录');
  if (f.missing) notes.push('文件夹已不存在（可能被移动或删除）');
  else if (s.unsafe) notes.push(s.unsafe);
  return notes.join(' · ');
}

// 把检索词在片段里标亮（纯 DOM，不拼 HTML）
function highlight(text, terms) {
  const { h } = ctx;
  const list = (terms || []).filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!list.length) return [text];
  const re = new RegExp(`(${list.join('|')})`, 'ig');
  return String(text).split(re).map((part, i) => (i % 2 ? h('mark', { class: 'ld-mark', text: part }) : part));
}

async function act(label, fn) {
  if (S.busy) return;
  S.busy = label; S.progress = null; paint();
  try { await fn(); }
  catch (e) { ctx.toast(e.message || String(e), true); }
  finally { S.busy = ''; S.progress = null; paint(); }
}

async function refreshSnap() {
  try { S.snap = await call('snapshot'); S.error = ''; }
  catch (e) { S.error = e.message; }
}

async function addPaths(paths) {
  for (const p of paths) {
    S.snap = await call('add-folder', { path: p });
    const f = S.snap.folders[S.snap.folders.length - 1];
    if (f) ctx.toast(`已加入「${f.name}」：${distribution(f.stats)}`);
  }
}

async function runSearch() {
  const q = S.query.trim();
  if (!q || S.searching) return;
  S.searching = true; paint();
  try { S.result = await call('search', { query: q, limit: 5 }); }
  catch (e) { S.result = { ok: false, message: e.message }; }
  finally { S.searching = false; paint(); }
}

function header() {
  const { h } = ctx;
  const snap = S.snap || { folders: [], active: 0, totalDocs: 0, indexBytes: 0 };
  const has = snap.folders.length > 0;
  const badge = snap.active
    ? h('span', { class: 'rl-chip on', 'data-ld-badge': true }, h('b', { text: '开' }), ` 已启用 ${snap.active} 个 · 共 ${snap.totalDocs} 份文档 · 索引 ${mb(snap.indexBytes)}`)
    : h('span', { class: 'rl-chip off', 'data-ld-badge': true }, h('b', { text: '关' }), ' 当前未启用 · 后台占用 0 MB');
  const busy = !!S.busy;
  return h('div', { class: 'rl-card ld-head' },
    h('div', { class: 'rl-row' },
      h('div', { class: 'rl-grow' },
        h('div', { class: 'ld-title-row' }, h('span', { class: 'rl-strong', text: '本地资料夹' }), badge),
        h('div', { class: 'rl-muted' }, '把常用的工作资料夹加进来（支持 Word .docx、Excel .xlsx、PDF、PPT .pptx、Markdown、CSV/TXT），新建的 AI 会话就能毫秒级检索并标出页码与行号。'),
        h('div', { class: 'rl-muted ld-zero', text: '未添加或全部关闭时 0 内存、0 后台开销。' })),
      h('button', { type: 'button', class: 'rl-btn primary', 'data-ld-add': true, disabled: busy, text: S.busy === 'add' ? '添加中…' : '+ 添加资料夹',
        onclick: () => act('add', async () => { const r = await call('pick-folder'); if (r) { S.snap = r; const f = r.folders[r.folders.length - 1]; if (f) ctx.toast(`已加入「${f.name}」：${distribution(f.stats)}`); } }) }),
      has ? h('button', { type: 'button', class: 'rl-btn', 'data-ld-refresh': true, disabled: busy, text: S.busy === 'refresh' ? '更新中…' : '↻ 增量更新索引',
        onclick: () => act('refresh', async () => { S.snap = await call('refresh'); ctx.toast('索引已是最新：只重读了新增和改动的文件'); }) }) : null),
    busy ? h('div', { class: 'ld-progress', 'data-ld-progress': true, role: 'status', text: S.busy === 'add' || S.busy === 'refresh' || S.busy === 'toggle' ? progressText() : '处理中…' }) : null);
}

function emptyCard() {
  const { h } = ctx;
  return h('div', { class: 'ld-drop', 'data-ld-drop': true },
    h('div', { class: 'ld-drop-icon', text: '📁' }),
    h('div', { class: 'rl-strong', text: '拖拽 1–5 个常用工作资料夹到这里，或点击「添加资料夹」' }),
    h('div', { class: 'rl-muted', text: '例如：方案文档、3GPP 协议、团队表格 · 当前未启用，后台占用 0 MB' }),
    h('div', { class: 'rl-muted ld-fine', text: '只建本机索引、只读不改；单文件 ≤ 25 MB，合计 ≤ 2000 份。磁盘根目录、用户主目录和系统目录不能添加。' }));
}

function folderRow(f) {
  const { h } = ctx;
  const notes = extraNotes(f);
  const busy = !!S.busy;
  return h('div', { class: 'ld-folder' + (f.enabled ? '' : ' off'), 'data-ld-folder': f.id },
    h('button', { type: 'button', class: 'rl-switch' + (f.enabled ? ' on' : ''), role: 'switch', 'aria-checked': String(f.enabled), 'aria-label': `启用「${f.name}」`, disabled: busy,
      onclick: () => act('toggle', async () => { S.snap = await call('set-enabled', { id: f.id, enabled: !f.enabled }); ctx.toast(f.enabled ? `已停用「${f.name}」：新会话不再检索它` : `已启用「${f.name}」`); }) },
      h('span', { class: 'knob' })),
    h('div', { class: 'ld-folder-main' },
      h('div', { class: 'ld-folder-name' }, h('span', { class: 'rl-strong', text: f.name }), h('span', { class: 'ld-dist', text: distribution(f.stats) })),
      h('div', { class: 'rl-path', title: f.path, text: f.path }),
      h('div', { class: 'ld-folder-foot' },
        h('span', { class: 'rl-muted', title: notes, text: fmtWhen(f.lastIndexedAt) + (notes ? ` · ${notes}` : '') }),
        folderOps(f, busy))));
}

function folderOps(f, busy) {
  const { h } = ctx;
  return h('div', { class: 'ld-folder-ops' },
      h('button', { type: 'button', class: 'rl-btn', disabled: busy, text: '打开', title: '在资源管理器里打开这个文件夹', onclick: () => call('open-folder', { id: f.id }).catch(e => ctx.toast(e.message, true)) }),
      h('button', { type: 'button', class: 'rl-btn', disabled: busy, text: '更新', onclick: () => act('refresh', async () => { S.snap = await call('refresh'); ctx.toast(`「${f.name}」已更新`); }) }),
      h('button', { type: 'button', class: 'rl-btn', disabled: busy, text: '移除索引（不删原文件）',
        onclick: () => act('remove', async () => { S.snap = await call('remove', { id: f.id }); ctx.toast(`已移除「${f.name}」的索引，原文件夹没有任何改动`); }) }));
}

function searchCard() {
  const { h } = ctx;
  const snap = S.snap;
  const ready = snap && snap.active > 0 && snap.totalDocs > 0;
  const input = h('input', { type: 'search', class: 'ld-input', 'data-ld-query': true, placeholder: '输入关键词试试毫秒检索效果，如方案名、参数名…', value: S.query, disabled: !ready,
    oninput: e => { S.query = e.target.value; }, onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } } });
  const body = [];
  const r = S.result;
  if (!ready) body.push(h('div', { class: 'rl-muted ld-hint', text: snap && snap.folders.length ? '启用的资料夹里还没有可检索的文档。' : '添加资料夹后，可以在这里当场试搜。' }));
  else if (S.searching) body.push(h('div', { class: 'rl-muted ld-hint', text: '检索中…' }));
  else if (r && !r.ok) body.push(h('div', { class: 'rl-muted ld-hint', text: r.message || '检索失败' }));
  else if (r) {
    body.push(h('div', { class: 'ld-stat', 'data-ld-stat': true, text: `耗时 ${r.tookMs} ms · 命中 ${r.count} 处` }));
    if (!r.hits.length) body.push(h('div', { class: 'rl-muted ld-hint', text: '没有命中，换个关键词试试。' }));
    for (const hit of r.hits) {
      body.push(h('div', { class: 'ld-hit', title: `${hit.folderName} / ${hit.relativePath}` },
        h('div', { class: 'ld-hit-head' },
          h('span', { class: 'ld-hit-title', text: hit.title }),
          h('span', { class: 'ld-hit-where', text: `${hit.folderName} / ${hit.relativePath}` }),
          h('span', { class: 'rl-pill', text: hit.locator })),
        h('div', { class: 'ld-hit-snip' }, ...highlight(hit.snippet, r.terms))));
    }
  } else {
    body.push(h('div', { class: 'rl-muted ld-hint', text: '回车即搜，展示前 5 个命中片段、出处与耗时。会话里的 AI 用的是同一套检索。' }));
  }
  return h('div', { class: 'rl-card ld-search' },
    h('div', { class: 'rl-strong', text: '⚡ 毫秒试搜' }),
    h('div', { class: 'ld-search-row' }, input,
      h('button', { type: 'button', class: 'rl-btn primary', disabled: !ready || S.searching, text: S.searching ? '检索中…' : '搜索', onclick: runSearch })),
    h('div', { class: 'ld-results', 'data-ld-results': true }, ...body));
}

function paint() {
  if (!host || !ctx) return;
  const { h } = ctx;
  if (!S.snap) { host.replaceChildren(h('div', { class: 'rl-empty', text: S.error ? '读取失败：' + S.error : '正在读取本地资料夹…' })); return; }
  const folders = S.snap.folders;
  const left = folders.length
    ? h('div', { class: 'rl-card ld-list', 'data-ld-drop': true },
      h('div', { class: 'ld-list-head' }, h('span', { class: 'rl-strong', text: `资料夹（${folders.length} / ${S.snap.limits?.maxFolders || 5}）` }),
        h('span', { class: 'rl-muted', text: '也可以把文件夹直接拖到这里' })),
      ...folders.map(folderRow))
    : emptyCard();
  host.replaceChildren(h('div', { class: 'rl-view ld-view' }, header(), h('div', { class: 'ld-grid' }, left, searchCard())));
}

function bindDrop(el) {
  el.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); el.classList.add('ld-dragging'); } });
  el.addEventListener('dragleave', e => { if (e.target === el) el.classList.remove('ld-dragging'); });
  el.addEventListener('drop', e => {
    e.preventDefault();
    el.classList.remove('ld-dragging');
    const { webUtils } = require('electron');
    const paths = [...(e.dataTransfer?.files || [])].map(f => { try { return webUtils.getPathForFile(f); } catch { return ''; } }).filter(Boolean);
    if (paths.length) act('add', () => addPaths(paths));
  });
}

// rules.js 调用：container 是页签正文里的一个空 div
function mount(container, context) {
  host = container;
  ctx = context;
  if (!listening) { ipcRenderer.on('local-docs:progress', onProgress); listening = true; }
  bindDrop(container);
  paint();
  refreshSnap().then(paint);
}

module.exports = { mount };
