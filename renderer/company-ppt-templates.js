'use strict';
// 做页左栏「模板库」与「帮我挑模板」（2026-12-12）。company-ppt-make.js 只在几处接入：分类下拉、列表、按钮分发、弹窗。
// 分类下拉：原来的「全部 / 各分类」只列内置与自定义框架（行为不变）；下面单独一组「模板库」（全部 + 各分类），
// 小白一眼分得清哪些是随程序带的、哪些是下载来的白底研发风整页模板；没下载时这一组只有一项「模板库 · 未下载」，
// 选中后列表区就地给「一键下载」（进度、已用时间、失败变重试）。
// 帮我挑模板：把「这页要讲什么」连同精简目录发给公司模型，弹窗里三张候选并排（缩略图 + 编号名称 + 一句理由），点一张即选中。
const LIB = 'lib:';
const POINT = 'ppt-templates';

const CSS = `
.company-ppt-page .pptt-dl { display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px dashed var(--hw-line, #d6d9e0); border-radius: 8px; background: var(--hw-surface-2, #f7f8fa); }
.company-ppt-page .pptt-dl b { font-size: 13px; color: var(--hw-text-1, #1f2330); }
.company-ppt-page .pptt-dl p { margin: 0; font-size: 12px; line-height: 1.55; color: var(--hw-text-2, #5b6070); }
.company-ppt-page .pptt-dl .pptt-err { color: var(--status-danger); }
.company-ppt-page .pptt-dl .pptw-btn { align-self: stretch; }
.company-ppt-page .pptk-sk.is-lib { display: grid; grid-template-columns: 64px minmax(0, 1fr); column-gap: 8px; align-items: center; }
.company-ppt-page .pptk-sk.is-lib > img { grid-row: span 2; width: 64px; height: 36px; object-fit: cover; border: 1px solid var(--hw-line, #e3e5ea); border-radius: 3px; background: #fff; } /* theme-ok 模板预览本身是白底页面，衬底恒白 */
.company-ppt-page .pptk-sk.is-lib > b, .company-ppt-page .pptk-sk.is-lib > span { min-width: 0; }
.company-ppt-page .pptt-upd { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; padding: 4px 8px; border-radius: 6px; font-size: 12px; background: rgba(var(--rgb-warning), .12); color: var(--status-warning); }
.company-ppt-page .pptt-pickrow { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; color: var(--hw-text-2, #5b6070); }
.company-ppt-page .pptt-pick { width: min(980px, calc(100vw - 80px)); }
.company-ppt-page .pptt-pick-brief { margin: 0 0 10px; font-size: 12px; color: var(--hw-text-2, #5b6070); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.company-ppt-page .pptt-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.company-ppt-page .pptt-card { display: flex; flex-direction: column; align-items: stretch; justify-content: flex-start; height: auto; white-space: normal; line-height: 1.4; gap: 6px; padding: 8px; text-align: left; border: 1px solid var(--hw-line, #e3e5ea); border-radius: 8px; background: var(--surface-card); cursor: pointer; font: inherit; color: inherit; }
.company-ppt-page .pptt-card:hover, .company-ppt-page .pptt-card:focus-visible { border-color: var(--brand, #3478f6); box-shadow: 0 0 0 2px rgba(var(--rgb-brand), .15); outline: none; }
.company-ppt-page .pptt-thumb { aspect-ratio: 16 / 9; width: 100%; display: flex; align-items: center; justify-content: center; overflow: hidden; border: 1px solid var(--hw-line, #eceef3); border-radius: 4px; background: var(--hw-surface-3); }
.company-ppt-page .pptt-thumb img, .company-ppt-page .pptt-thumb svg { width: 100%; height: 100%; object-fit: contain; }
.company-ppt-page .pptt-thumb span { font-size: 12px; color: var(--hw-text-3, #8a8f9c); }
.company-ppt-page .pptt-card b { font-size: 13px; }
.company-ppt-page .pptt-card small { font-size: 12px; line-height: 1.5; color: var(--hw-text-2, #5b6070); }
.company-ppt-page .pptt-tag { display: inline-block; margin-right: 6px; padding: 0 6px; border-radius: 99px; font-size: 11px; font-weight: 600; border: 1px solid var(--hw-line, #d6d9e0); color: var(--hw-text-2, #5b6070); }
.company-ppt-page .pptt-tag.lib { border-color: rgba(var(--rgb-brand), .45); color: var(--brand-text); background: rgba(var(--rgb-brand), .08); }
.company-ppt-page .pptt-note { margin: 0 0 10px; padding: 6px 10px; border-radius: 6px; font-size: 12px; background: rgba(var(--rgb-warning), .12); color: var(--status-warning); }
.company-ppt-page .pptt-run { display: flex; flex-direction: column; gap: 6px; padding: 18px 4px; font-size: 13px; }
.company-ppt-page .pptt-run ol { margin: 0; padding-left: 20px; color: var(--hw-text-2, #5b6070); font-size: 12px; line-height: 1.8; }
.company-ppt-page .pptt-run li.on { color: var(--hw-text-1, #1f2330); font-weight: 600; }
.company-ppt-page .pptt-run li.ok { color: var(--status-success); }
.company-ppt-page .pptt-run .pptt-err { color: var(--status-danger); }
.company-ppt-page .pptt-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; font-size: 12px; color: var(--hw-text-2, #5b6070); }
.company-ppt-page .pptt-foot .pptk-actions { margin: 0; }
`;
let cssDone = false;
function ensureCss() {
  if (cssDone || typeof document === 'undefined' || !document.head) return;
  const style = document.createElement('style'); style.dataset.pptt = '1'; style.textContent = CSS; document.head.appendChild(style); cssDone = true;
}

function createTemplateLib({ ipcRenderer, esc, fileUrl, redraw = () => {} }) {
  ensureCss();
  const dlp = require('./download-progress-view');
  let status = null, dl = null, dlStarted = 0, pickRun = null, ticker = null;
  const thumbs = new Map(); // 内置框架的候选缩略图（现画）：id → svg | 'loading' | 'error'
  const invoke = async (action, args) => {
    const r = await ipcRenderer.invoke('company-assistant:' + action, args);
    if (r?.ok === false) throw new Error(r.error || '这一步没有完成');
    return r;
  };
  // 走秒统一判断：下载在忙（含校验、换目录）或挑模板在进行，就每秒重画对应区域；两件事互不关掉对方的计时。
  const dlBusy = () => Boolean(dl && !['error', 'done', 'cancelled'].includes(dl.phase));
  const picking = () => pickRun?.phase === 'running';
  let paused = false;
  function syncTick() {
    const need = !paused && (dlBusy() || picking());
    if (need && !ticker) ticker = setInterval(() => { if (dlBusy()) redraw('list'); if (picking()) redraw('pop'); syncTick(); }, 1000);
    if (!need && ticker) { clearInterval(ticker); ticker = null; }
  }
  dlp.subscribe(POINT, p => { if (dlBusy()) { dl = { ...dl, ...p }; redraw('list'); syncTick(); } }, ipcRenderer);

  const isLib = c => String(c || '').startsWith(LIB);
  const installed = () => Boolean(status?.installed);
  const total = () => status?.installed?.count || status?.count || 0;
  const sizeText = () => `约 ${Math.max(1, Number(status?.sizeMb) || 3)} MB`;

  async function refresh() {
    try { status = await invoke('ppt-templates-status'); } catch { status = status || { installed: null, sizeMb: 3 }; }
    return status;
  }
  // 分类下拉：原有内置组 + 「模板库」组。
  function catOptions(skeletons, category) {
    const own = skeletons.filter(s => !s.library), lib = skeletons.filter(s => s.library);
    const counts = new Map(), libCounts = new Map();
    for (const s of own) counts.set(s.category, (counts.get(s.category) || 0) + 1);
    for (const s of lib) libCounts.set(s.category, (libCounts.get(s.category) || 0) + 1);
    const opt = (value, label) => `<option value="${esc(value)}"${value === category ? ' selected' : ''}>${esc(label)}</option>`;
    const head = [['', own.length], ...counts].map(([name, n]) => opt(name, `${name || '全部'} · ${n}`)).join('');
    const libOpts = lib.length
      ? [opt(LIB, `模板库 · 全部 · ${lib.length}`), ...[...libCounts].map(([name, n]) => opt(LIB + name, `模板库 · ${name} · ${n}`))].join('')
      : opt(LIB, '模板库 · 未下载');
    return `<optgroup label="内置框架">${head}</optgroup><optgroup label="模板库（白底研发风）">${libOpts}</optgroup>`;
  }
  function visible(skeletons, category) {
    if (!isLib(category)) return skeletons.filter(s => !s.library && (!category || s.category === category));
    const sub = category.slice(LIB.length);
    return skeletons.filter(s => s.library && (!sub || s.category === sub));
  }
  const needsDownload = (skeletons, category) => isLib(category) && !skeletons.some(s => s.library);
  const groupOf = s => (s.library ? LIB : '');
  function rowInner(s) {
    if (!s.library) return '';
    return s.preview ? `<img src="${esc(fileUrl(s.preview))}" alt="">` : '';
  }
  // 列表区：没下载时就地一键下载。
  function downloadCard() {
    const running = dl && !['error', 'done'].includes(dl.phase);
    const head = `<b>模板库 · ${total() || ''} 个白底研发风整页模板</b><p>问题、价值、方案、增益、路线、总结等常用页型；下载后和内置框架一样，选中写内容就能生成。</p>`;
    if (running) return `<div class="pptt-dl" data-pptt-dl="running">${head}${dlp.html({ ...dl, startedAt: dlStarted, message: dl.phase === 'downloading' ? '' : dl.message }, { title: '下载模板库' })}<button type="button" class="pptw-btn ghost sm" data-pptk="tpl-cancel">取消</button></div>`;
    if (dl?.phase === 'error') return `<div class="pptt-dl" data-pptt-dl="error">${head}<p class="pptt-err">没下成：${esc(dl.error || dl.message || '原因不明')}</p><button type="button" class="pptw-btn pri" data-pptk="tpl-install">重试</button></div>`;
    return `<div class="pptt-dl" data-pptt-dl="idle">${head}<button type="button" class="pptw-btn pri" data-pptk="tpl-install">一键下载模板库（${sizeText()}）</button><p>只从公司内源下载，下载后逐个文件校验。</p></div>`;
  }
  function updateBar() {
    if (!status?.note || dlBusy()) return '';
    return `<div class="pptt-upd" data-pptt-upd><span>${esc(status.note)}</span><button type="button" class="pptw-btn ghost sm" data-pptk="tpl-install">${status.broken ? '重新下载' : '更新'}</button></div>`;
  }
  async function install({ reload, notice }) {
    if (dl && !['error', 'done', 'cancelled'].includes(dl.phase)) return;
    dl = { phase: 'connecting', message: '正在读取模板库清单…' }; dlStarted = Date.now(); redraw('list'); syncTick();
    try {
      const r = await invoke('ppt-templates-install');
      dl = null; syncTick();
      await refresh(); await reload();
      notice(`模板库 v${r.version} 已就绪，共 ${r.count} 个模板：在左侧「模板库」里挑一个，写好内容点「生成这一页」。`);
    } catch (error) {
      const why = error.message.replace(/^Error:\s*/, '');
      if (/已取消/.test(why)) { dl = null; notice('已取消下载模板库。'); }
      // 已装着旧库时（更新或重新下载）：旧库照常可用，失败原因用提示条说，列表不被错误卡挡住。
      else if (installed()) { dl = null; notice(`模板库没更新成：${why}。旧模板库照常可用，可稍后再点「${status?.broken ? '重新下载' : '更新'}」。`); }
      else dl = { phase: 'error', error: why };
      syncTick(); redraw('list');
    }
  }

  // ---- 帮我挑模板
  function pickButton() {
    const running = picking();
    return `<span>不知道用哪个版式？</span><button type="button" class="pptw-btn ghost sm${running ? ' is-running' : ''}" data-pptk="tpl-pick" title="${running ? '正在挑，点这里看进度' : '按你写的内容，让 AI 从内置框架和模板库里挑 3 个版式给你选'}">${running ? '正在挑…（看进度）' : '帮我挑模板'}</button>`;
  }
  async function pick({ brief, skeletons }) {
    if (pickRun?.phase === 'running') return;
    const count = skeletons.length;
    pickRun = { phase: 'running', brief, startedAt: Date.now(), count };
    redraw('pop'); syncTick();
    try {
      const r = await invoke('ppt-templates-pick', { brief });
      pickRun = { ...pickRun, phase: 'done', result: r, ms: Date.now() - pickRun.startedAt };
      for (const p of r.picks) if (!p.preview && !thumbs.has(p.id)) void drawThumb(p.id);
    } catch (error) {
      pickRun = { ...pickRun, phase: 'error', error: error.message.replace(/^Error:\s*/, '') };
    }
    syncTick(); redraw('pop');
  }
  // 内置框架没有预览图：用做页引擎现画一张示意（和点选框架时中间那张同一条路），只画一次。
  async function drawThumb(id) {
    thumbs.set(id, 'loading'); redraw('pop');
    try {
      const ex = await invoke('ppt-make-example', { skeletonId: id });
      const pv = await invoke('ppt-make-preview', { jobId: ex.job.id });
      thumbs.set(id, require('./ppt-slide-svg').sceneSvg(pv.scene, { title: '框架示意' }));
    } catch { thumbs.set(id, 'error'); }
    redraw('pop');
  }
  function thumbHtml(p) {
    if (p.preview) return `<img src="${esc(fileUrl(p.preview))}" alt="${esc(p.name)}">`;
    const t = thumbs.get(p.id);
    if (!t || t === 'loading') return '<span class="pptw-pv-loading" aria-label="正在画示意"></span>';
    if (t === 'error') return '<span>示意图没画出来，点选后中间会显示</span>';
    return t;
  }
  function pickHtml() {
    const run = pickRun;
    if (!run) return '';
    const sec = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
    const close = '<button type="button" class="pptk-x" data-pptk="pop-close" aria-label="关闭">×</button>';
    const briefLine = `<p class="pptt-pick-brief" title="${esc(run.brief)}">这页要讲：${esc(run.brief)}</p>`;
    let body = '';
    if (run.phase === 'running') {
      const steps = [['整理目录', `共 ${run.count} 个版式（内置框架${installed() ? ' + 模板库' : ''}），只发编号、名称和适用场景`], ['公司模型挑选', '通常 5–15 秒'], ['并排给你看 3 个', '']];
      const at = sec < 1 ? 0 : 1;
      body = `<div class="pptt-run" data-pptt-pick="running"><b>${sec >= 2 ? `正在第 ${at + 1} 步：${steps[at][0]}（已用 ${sec} 秒）` : '正在挑…'}</b><ol>${steps.map(([t, d], i) => `<li class="${i < at ? 'ok' : i === at ? 'on' : ''}">${esc(t)}${d ? `<small> · ${esc(d)}</small>` : ''}</li>`).join('')}</ol>${sec >= 20 ? `<p class="pptw-hint">比平时久，还在等公司模型回话（最多约 45 秒，超时会告诉你原因）。可以先关掉这个窗口，挑好后点「帮我挑模板」再看。</p>` : ''}</div>`;
    } else if (run.phase === 'error') {
      body = `<div class="pptt-run" data-pptt-pick="error"><b class="pptt-err">没挑成：${esc(run.error)}</b><div><button type="button" class="pptw-btn pri" data-pptk="tpl-pick-retry">重试</button></div></div>`;
    } else {
      const r = run.result;
      const note = !r.exact ? `<p class="pptt-note">库里没有正好对口的模板${r.note ? '：' + esc(r.note) : ''}。下面是最接近、改一改能用的 3 个。</p>` : '';
      body = `${note}<div class="pptt-cards" data-pptt-pick="done">${r.picks.map((p, i) => `<button type="button" class="pptt-card" data-pptk="tpl-choose" data-id="${esc(p.id)}" title="选用这个版式"><div class="pptt-thumb">${thumbHtml(p)}</div><b>${i + 1}. ${esc(p.name)}</b><small><span class="pptt-tag${p.library ? ' lib' : ''}">${p.library ? '模板库' : '内置'} · ${esc(p.id)}</span>${esc(p.why)}</small></button>`).join('')}</div>`
        + `<div class="pptt-foot"><span>用时 ${(run.ms / 1000).toFixed(1)} 秒${r.model ? ` · ${esc(r.model)}` : ''}${installed() ? '' : ' · 下载模板库后可多 ' + (total() || '') + ' 个白底研发风版式可挑'}</span><span class="pptk-actions"><button type="button" class="pptw-btn ghost sm" data-pptk="tpl-pick-retry">换一批</button></span></div>`;
    }
    return `<div class="pptk-pop-card pptt-pick" role="dialog" aria-modal="true" aria-label="帮我挑模板"><header><b>帮我挑模板</b>${close}</header>${briefLine}${body}</div>`;
  }

  return {
    LIB, isLib, refresh, status: () => status, catOptions, visible, needsDownload, groupOf, rowInner, downloadCard, install, pick, pickHtml, pickButton,
    pickRunning: () => pickRun?.phase === 'running', lastPick: () => pickRun,
    cancel: () => invoke('ppt-templates-cancel').catch(() => {}),
    updateBar, downloading: dlBusy, pickError: () => (pickRun?.phase === 'error' ? pickRun.error : ''),
    stop: () => { paused = true; syncTick(); },
    resume: () => { paused = false; syncTick(); },
  };
}

module.exports = { createTemplateLib, LIB };
