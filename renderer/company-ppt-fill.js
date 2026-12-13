'use strict';
// 做页 Tab 的「按模板填」（2026-12-12）：选本机 .pptx → 看缩略图勾要填的页 → 贴材料 → 开始填写。
// Hub 复制原稿写一份「原名-已填写-时间.pptx」，只换勾选页的文字；过程显示步骤和已用时间，结果卡片给打开、打开所在文件夹和填写报告。
// 一屏放下：缩略图按页分屏翻（每屏 8 张），不出现纵向滚动。界面上不出现 JSON 或字段名。
function createPptFill({ root, ipcRenderer, notice = () => {}, openSession = null, onDone = () => {}, onState = () => {} }) {
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const { sceneSvg } = require('./ppt-slide-svg');
  const ACTIVE = ['waiting_agent', 'revising'];
  const STEPS = ['读模板', '写内容', '检查', '生成文件'];
  const PER_SCREEN = 8;
  const call = async (action, args) => {
    const r = await ipcRenderer.invoke('company-assistant:' + action, args);
    if (r?.ok === false) throw new Error(r.error || '这一步没有完成');
    return r;
  };
  // 状态：view = pick | run | done | error
  let view = 'pick', tpl = null, chosen = new Set(), screen = 0, material = '', keepFont = false;
  // job = 弹窗正在看的任务；runJob = 正在跑、在轮询的任务（从历史点开旧记录时两者不同，不能顶掉在跑的轮询）
  let runJob = null;
  // 后台跑完、当时弹窗关着或正看别的记录：记下来，下次点「按模板填」先给看这份刚完成的
  let finished = null;
  let job = null, startedAt = 0, starting = false, pollTimer = null, tick = null, reportOpen = false, lastError = '', resultSvg = '';
  const thumbs = new Map(); // 页码 → svg 字符串（'' 表示正在画，null 表示画不出）
  const box = document.createElement('div');
  box.className = 'pptk-pop pptf-pop';
  box.hidden = true;
  box.setAttribute('data-pptf', '');
  root.appendChild(box);
  const $ = sel => box.querySelector(sel);
  const running = () => Boolean(starting || (runJob && ACTIVE.includes(runJob.state)));
  const viewingRun = () => Boolean(starting || (runJob && job && job.id === runJob.id));
  const elapsed = () => {
    const s = Math.max(0, Math.round((Date.now() - (startedAt || Date.now())) / 1000));
    return s < 60 ? `已用 ${s} 秒` : `已用 ${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  };

  function stepIndex() {
    if (starting) return 0;
    if (!job) return 0;
    if (job.state === 'done') return STEPS.length;
    if (job.state === 'revising') return 2;
    return 1;
  }
  function stepsHtml() {
    const cur = stepIndex();
    return `<ol class="pptf-steps">${STEPS.map((s, i) => {
      const cls = i < cur ? 'ok' : i === cur ? (view === 'error' ? 'bad' : 'on') : '';
      const mark = i < cur ? '✓' : i === cur ? (view === 'error' ? '!' : '<i class="pptk-spin sm" aria-hidden="true"></i>') : String(i + 1);
      return `<li class="${cls}"><span class="pptf-dot">${mark}</span>${esc(s)}</li>`;
    }).join('')}</ol>`;
  }
  function runDetail() {
    if (starting) return '正在读模板里的文字位置…';
    if (!job) return '';
    if (job.state === 'revising') return job.waiting || '已生成一版，有几处比模板原文长，助理正在缩写…';
    return job.waiting || '已把模板和材料交给助理，正在写这几页的文字…';
  }

  function pageCard(n) {
    const t = tpl.pages.find(p => p.page === n)?.title || `第 ${n} 页`;
    const svg = thumbs.get(n);
    const pic = svg ? svg : svg === null ? '<span class="pptf-noprev">预览画不出来</span>' : '<span class="pptw-pv-loading" aria-label="正在画缩略图"></span>';
    const on = chosen.has(n);
    return `<button type="button" class="pptf-page${on ? ' on' : ''}" data-pptf-act="toggle" data-page="${n}" aria-pressed="${on}" title="${esc(t)}"><span class="pptf-thumb">${pic}</span><span class="pptf-cap"><b>${on ? '☑' : '☐'} 第 ${n} 页</b><small>${esc(t)}</small></span></button>`;
  }
  function draw() {
    onState();
    if (box.hidden) return;
    let body = '';
    if (view === 'pick' && tpl) {
      const screens = Math.max(1, Math.ceil(tpl.totalPages / PER_SCREEN));
      screen = Math.min(screen, screens - 1);
      const from = screen * PER_SCREEN + 1, to = Math.min(tpl.totalPages, from + PER_SCREEN - 1);
      const nums = []; for (let n = from; n <= to; n++) nums.push(n);
      const picked = [...chosen].sort((a, b) => a - b);
      const ready = picked.length && material.trim();
      body = `<div class="pptf-pick">
        <section class="pptf-pages" aria-label="勾选要填的页">
          <div class="pptf-grid">${nums.map(pageCard).join('')}</div>
          <div class="pptf-pager"><button type="button" class="pptw-btn ghost sm" data-pptf-act="prev"${screen ? '' : ' disabled'}>上一屏</button><span>第 ${from}–${to} 页 / 共 ${tpl.totalPages} 页</span><button type="button" class="pptw-btn ghost sm" data-pptf-act="next"${screen < screens - 1 ? '' : ' disabled'}>下一屏</button></div>
        </section>
        <section class="pptf-form">
          <p class="pptf-picked">${picked.length ? `要填：第 ${picked.join('、')} 页` : '先在左边点选要填的页（可多选）'}</p>
          <label class="pptf-lab" for="pptf-material">要填的材料</label>
          <textarea id="pptf-material" class="pptf-material" data-pptf-material placeholder="把要填进去的内容贴在这里：项目清单、要点、数字都行，可多行。没给的数字和人名会写成 XX。">${esc(material)}</textarea>
          <label class="pptf-check"><input type="checkbox" data-pptf-font${keepFont ? ' checked' : ''}> 保持模板原字体（默认把写入的文字设成微软雅黑）</label>
          <div class="pptk-actions"><button type="button" class="pptw-btn pri" data-pptf-act="go"${ready ? '' : ' disabled'}>开始填写</button><button type="button" class="pptw-btn sec" data-pptf-act="repick">换一份模板</button></div>
          <p class="pptw-hint">原稿不会被改动：Hub 另存一份「${esc(tpl.baseName)}-已填写-时间.pptx」，其余页、版式和图片原样保留，不会打开 PowerPoint。</p>
        </section>
      </div>`;
    } else if (view === 'run') {
      body = `<div class="pptf-run">${stepsHtml()}<p class="pptf-now" data-pptf-now>${esc(runDetail())}</p><p class="pptf-time" data-pptf-time>${esc(elapsed())}，一般 1–3 分钟</p>
        <div class="pptk-actions"><button type="button" class="pptw-btn sec" data-pptf-act="hide">放到后台</button>${job ? '<button type="button" class="pptw-btn ghost" data-pptf-act="stop">停止</button>' : ''}${openSession && job?.sessionId ? '<button type="button" class="pptw-btn ghost" data-pptf-act="session">看助理在做什么</button>' : ''}</div>
        <p class="pptw-hint">可以先去做别的，填好后会提醒你，结果也会出现在「历史记录」里。</p></div>`;
    } else if (view === 'done' && job) {
      const lines = Array.isArray(job.fillLines) ? job.fillLines : [];
      const name = String(job.path || '').split(/[\\/]/).pop();
      body = `<div class="pptf-done">
        <div class="pptf-result">
          <div class="pptf-result-pv" data-pptf-pv>${resultSvg || '<span class="pptw-pv-loading" aria-label="正在画预览"></span>'}</div>
          <div class="pptf-result-meta">
            ${stepsHtml()}
            <p class="pptf-file"><b>${esc(name)}</b><small>${esc(job.path || '')}</small></p>
            <p class="pptf-sum">${esc(lines[0] || '已填好')}${job.fillReport?.continued ? `；${esc(lines.find(l => /续页/.test(l)) || '')}` : ''}</p>
            <div class="pptk-actions"><button type="button" class="pptw-btn pri" data-pptf-act="open">打开</button><button type="button" class="pptw-btn sec" data-pptf-act="folder">打开所在文件夹</button><button type="button" class="pptw-btn ghost" data-pptf-act="report" aria-expanded="${reportOpen}">填写报告</button><button type="button" class="pptw-btn ghost" data-pptf-act="again">再填一份</button></div>
            ${reportOpen ? `<ul class="pptf-report">${lines.map(l => `<li>${esc(l)}</li>`).join('') || '<li>没有需要注意的地方</li>'}</ul>` : ''}
          </div>
        </div></div>`;
    } else if (view === 'error') {
      body = `<div class="pptf-run">${stepsHtml()}<p class="pptf-err" role="alert">${esc(lastError || '这次没有填完')}</p>
        <div class="pptk-actions"><button type="button" class="pptw-btn pri" data-pptf-act="retry">重试</button><button type="button" class="pptw-btn sec" data-pptf-act="back">返回修改</button><button type="button" class="pptw-btn ghost" data-pptf-act="close">关闭</button></div></div>`;
    }
    const title = tpl ? `按模板填 · ${tpl.fileName}` : '按模板填';
    box.innerHTML = `<div class="pptk-pop-card pptf-card" role="dialog" aria-modal="true" aria-label="按模板填"><header><b title="${esc(title)}">${esc(title)}</b><button type="button" class="pptk-x" data-pptf-act="${running() ? 'hide' : 'close'}" aria-label="关闭">×</button></header>${body}</div>`;
    if (view === 'pick') loadThumbs();
    if (view === 'done') loadResultPreview();
  }
  // 只画当前这一屏的缩略图，一张一张来，不一次压满
  let thumbBusy = false;
  async function loadThumbs() {
    if (thumbBusy || !tpl) return;
    thumbBusy = true;
    try {
      const from = screen * PER_SCREEN + 1, to = Math.min(tpl.totalPages, from + PER_SCREEN - 1), file = tpl.filePath;
      for (let n = from; n <= to; n++) {
        if (thumbs.has(n)) continue;
        thumbs.set(n, '');
        try {
          const r = await call('ppt-make-fill-page', { filePath: file, page: n });
          if (!tpl || tpl.filePath !== file) return;
          thumbs.set(n, r?.scene ? sceneSvg(r.scene, { title: `第 ${n} 页`, fit: true }) : null);
        } catch { thumbs.set(n, null); }
        const el = box.querySelector(`[data-pptf-act="toggle"][data-page="${n}"] .pptf-thumb`);
        if (el) el.innerHTML = thumbs.get(n) || '<span class="pptf-noprev">预览画不出来</span>';
      }
    } finally {
      thumbBusy = false;
      // 画的过程中翻了屏：接着画新的一屏
      if (tpl && view === 'pick' && !box.hidden) {
        const from = screen * PER_SCREEN + 1, to = Math.min(tpl.totalPages, from + PER_SCREEN - 1);
        for (let n = from; n <= to; n++) if (!thumbs.has(n)) { loadThumbs(); break; }
      }
    }
  }
  let pvKey = '';
  async function loadResultPreview() {
    if (!job?.path) return;
    const key = `${job.id}|${job.rev}|${job.previewPage}`;
    if (pvKey === key) return;
    pvKey = key;
    try {
      const r = await call('ppt-make-preview', { jobId: job.id, page: job.previewPage || 1 });
      if (pvKey !== key) return;
      resultSvg = r?.scene ? sceneSvg(r.scene, { title: '填好的页', fit: true }) : '<span class="pptf-noprev">预览画不出来，点「打开」查看</span>';
    } catch { resultSvg = '<span class="pptf-noprev">预览画不出来，点「打开」查看</span>'; }
    const pv = $('[data-pptf-pv]');
    if (pv) pv.innerHTML = resultSvg;
  }

  function stopTimers() { clearTimeout(pollTimer); pollTimer = null; clearInterval(tick); tick = null; }
  function startTimers() {
    stopTimers();
    tick = setInterval(() => {
      const t = $('[data-pptf-time]');
      if (t && viewingRun()) t.textContent = `${elapsed()}，一般 1–3 分钟`;
    }, 1000);
    poll();
  }
  // 进度只局部更新步骤条和当前说明，不整卡重画：不抹掉「正在停止…」这类按钮状态，也不抢焦点
  function patchRun() {
    const steps = $('.pptf-steps'), now = $('[data-pptf-now]');
    if (!steps || !now) { draw(); return; }
    steps.outerHTML = stepsHtml();
    now.textContent = runDetail();
    onState();
  }
  async function poll() {
    clearTimeout(pollTimer);
    if (!runJob) return;
    const polled = runJob;
    let next;
    try { next = (await call('ppt-make-status', { jobId: polled.id })).job; }
    catch (error) { next = { ...polled, state: 'error', error: error.message }; }
    // 等结果期间可能已换成新任务（重试、再填一份）：旧结果作废
    if (runJob !== polled) return;
    // 「是否正在看这个任务」要在拿到结果之后再判断：等待期间用户可能点开了历史里的别的记录
    const watching = viewingRun();
    runJob = next;
    if (watching) job = runJob;
    if (ACTIVE.includes(runJob.state)) {
      if (watching && view === 'run' && !box.hidden) patchRun();
      pollTimer = setTimeout(poll, 1500);
      return;
    }
    stopTimers();
    const fin = runJob;
    const name = String(fin.path || '').split(/[\\/]/).pop();
    if (fin.state === 'done') onDone(fin);
    if (watching && !box.hidden) { showFinished(fin); return; }
    notice(fin.state === 'done' ? `按模板填好了：${name}，点「按模板填」查看结果。` : `按模板填没有完成：${fin.error || '这次没有填完'}`);
    finished = fin;
    onState();
  }

  function showFinished(fin) {
    finished = null; job = fin;
    if (fin.state === 'done') { view = 'done'; reportOpen = false; resultSvg = ''; pvKey = ''; }
    else { view = 'error'; lastError = fin.error || '这次没有填完'; }
    draw();
  }
  async function pick() {
    const r = await call('ppt-make-fill-pick', {});
    if (!r || r.canceled) return false;
    tpl = r; chosen = new Set(); screen = 0; thumbs.clear();
    view = 'pick';
    return true;
  }
  async function start() {
    if (!tpl || !chosen.size || !material.trim() || running()) return;
    starting = true; startedAt = Date.now(); view = 'run'; job = null; runJob = null; finished = null; lastError = '';
    draw();
    startTimers();
    try {
      const r = await call('ppt-make-fill-start', { filePath: tpl.filePath, pages: [...chosen].sort((a, b) => a - b), material: material.trim(), keepFont });
      job = runJob = r.job;
    } catch (error) {
      starting = false; stopTimers();
      view = 'error'; lastError = error.message;
      draw();
      return;
    }
    starting = false;
    draw();
    poll();
  }

  box.addEventListener('input', e => {
    if (e.target.matches('[data-pptf-material]')) {
      material = e.target.value;
      const go = $('[data-pptf-act="go"]');
      if (go) go.disabled = !(chosen.size && material.trim());
    }
  });
  box.addEventListener('change', e => { if (e.target.matches('[data-pptf-font]')) keepFont = e.target.checked; });
  box.addEventListener('click', async e => {
    if (e.target === box && !running()) { close(); return; }
    const b = e.target.closest('[data-pptf-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.pptfAct;
    try {
      if (act === 'toggle') {
        const n = Number(b.dataset.page);
        if (chosen.has(n)) chosen.delete(n); else chosen.add(n);
        const keep = $('[data-pptf-material]'); if (keep) material = keep.value;
        draw();
      } else if (act === 'prev' || act === 'next') { screen += act === 'next' ? 1 : -1; draw(); }
      else if (act === 'go') { b.disabled = true; b.textContent = '填写中…'; await start(); }
      else if (act === 'repick') { b.disabled = true; b.textContent = '正在打开…'; if (!(await pick())) b.disabled = false; draw(); }
      else if (act === 'hide') { box.hidden = true; onState(); }
      else if (act === 'close') close();
      else if (act === 'stop' && runJob) { b.disabled = true; b.textContent = '正在停止…'; await call('ppt-make-stop', { jobId: runJob.id }); await poll(); }
      else if (act === 'session' && job?.sessionId && openSession) { box.hidden = true; openSession(job.sessionId); }
      else if (act === 'open' && job) { b.disabled = true; b.textContent = '正在打开…'; try { await call('ppt-make-open', { jobId: job.id }); } finally { b.disabled = false; b.textContent = '打开'; } }
      else if (act === 'folder' && job) await call('ppt-make-folder', { jobId: job.id });
      else if (act === 'report') { reportOpen = !reportOpen; draw(); }
      else if (act === 'retry' || act === 'back' || act === 'again') {
        // 重试：同一份模板、同样的页和材料再填一次；返回修改 / 再填一份：回到选页；从历史打开时没有选页状态，先重新选模板
        if (act === 'retry' && tpl && chosen.size && material.trim()) { await start(); return; }
        job = act === 'back' ? job : null;
        if (!tpl) { b.disabled = true; if (!(await pick())) { b.disabled = false; return; } }
        view = 'pick'; draw();
      }
    } catch (error) {
      notice(error.message || '这一步没有完成');
      draw();
    }
  });
  box.addEventListener('keydown', e => { if (e.key === 'Escape') { if (running()) box.hidden = true; else close(); } });

  function close() { box.hidden = true; if (!running()) stopTimers(); }
  return {
    // 入口按钮：在跑的任务直接回到进度；否则先选文件
    async open() {
      if (running()) { job = runJob || job; view = 'run'; box.hidden = false; draw(); return true; }
      if (finished) { box.hidden = false; showFinished(finished); return true; }
      if (job && (view === 'done' || view === 'error')) { box.hidden = false; draw(); return true; }
      if (!tpl || view !== 'pick') { if (!(await pick())) return false; }
      box.hidden = false; draw();
      return true;
    },
    // 历史记录里点开一份按模板填的成品
    showJob(j) {
      // 正在跑的那个任务：回到进度；别的（历史成品）：只换弹窗里看的内容，在跑的轮询照常继续
      if (running() && runJob && j.id === runJob.id) { job = runJob; view = 'run'; box.hidden = false; draw(); return; }
      if (finished && finished.id === j.id) finished = null;
      job = j; view = j.state === 'done' ? 'done' : 'error';
      lastError = j.error || ''; reportOpen = false; resultSvg = ''; pvKey = '';
      if (j.fill && j.fill.source && (!tpl || tpl.filePath !== j.fill.source)) tpl = null;
      box.hidden = false; draw();
    },
    running,
    label: () => (running() ? '按模板填（填写中…）' : '按模板填'),
  };
}

module.exports = { createPptFill };
