'use strict';
// 考勤「一键分享」卡（2026-12-08）：点「分享」弹出预览，生成一张月度考勤卡，可复制到剪贴板或另存为 PNG。
// 卡片：月份、净加班大数字、折算日均工时、平均离开、出勤天数、本月热力格、本月之最（两条）、一句趣味标签，底部品牌角标。
// 隐私：默认只放月度汇总，不出现任何一天的具体打卡时刻（「本月之最」也换成不含时刻的条目）；勾「显示每日时刻」才放。
// 不含姓名、工号、班次代码；数据只在本机渲染。
// 出图：把卡片放大到约 2 倍设备像素摆在屏幕中央，复用 message-image:capture 按真实像素截下（主题、字体与界面一致），
// 复制走 message-image:write；保存走 attendance-share:save-png（系统「另存为」，默认「图片」文件夹）。
const A = require('../core/attendance-calc');

const STYLE_HREF = 'styles/attendance-share-card.css';
const TARGET_SCALE = 2;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h1 = min => `${min < 0 ? '−' : ''}${Math.abs(min / 60).toFixed(1)}`;
// 时长统一写「14 小时」「13.8 小时」：整数不带小数，其余保留一位。
const hoursText = min => { const v = Math.round(min / 6) / 10; return `${Number.isInteger(v) ? v : v.toFixed(1)} 小时`; };
// 趣味短评里的「14h00」这类写法换成同一格式（只改显示，不改统计）。
const unifyHm = t => String(t ?? '').replace(/(\d+)h(\d{2})/g, (_, h, m) => hoursText(Number(h) * 60 + Number(m)));
const md = k => `${Number(k.slice(5, 7))} 月 ${Number(k.slice(8, 10))} 日`;

// 趣味数据（本月之最、标签、与上月同期比）统一来自 core/attendance-fun.js，年度页与分享卡共用。
const FUN = require('../core/attendance-fun');

// ---------- 卡片模型与 HTML（纯函数，单测直接测） ----------
function heatLevel(x) {
  if (!x) return 0;
  if (x.singlePunch) return 1;
  const v = x.net;
  return v <= 0 ? 1 : v < 60 ? 2 : v < 150 ? 3 : 4;
}

function buildModel(vm, fun = FUN) {
  const m = vm.month, ym = vm.ym, [y, mo] = ym.split('-').map(Number);
  const hl = fun.monthHighlights(vm.days, ym, vm.today, vm.opts) || {};
  const byDate = new Map((m.days || []).map(x => [x.date, x]));
  const cells = [];
  for (const d = new Date(y, mo - 1, 1); d.getMonth() === mo - 1; d.setDate(d.getDate() + 1)) {
    const k = A.dateKey(d), x = byDate.get(k);
    cells.push({ date: k, day: d.getDate(), future: k > vm.today, today: k === vm.today, level: heatLevel(x), rest: !A.isWorkKind(A.dayKind(k, vm.opts)) });
  }
  const lastDone = (m.days || [])[0]?.date || null;
  // 与上月比：只用同期比（attendance-fun 标了 basis:'same-period' 的才显示），不拿几天和上月整月比。
  const v = hl.vsLastMonth;
  const vs = v && v.basis === 'same-period' && Number.isFinite(v.diff) ? { diff: v.diff, sameTerm: vm.today && vm.today.slice(0, 7) === ym } : null;
  const daily = (m.days || []).filter(x => !x.singlePunch).slice().reverse().map(x => ({ date: x.date, arrive: x.arrive, leave: x.leave }));
  return { ym, year: y, month: mo, net: m.net, cap: m.cap || 80 * 60, equivalentDays: m.equivalentDays, convertedDaily: m.convertedDaily,
    avgLeave: m.avgLeave, workdays: m.workdays, lastDone, cells, hl, vs, daily };
}

function highlightItems(model, showTimes) {
  const hl = model.hl || {}, out = [];
  if (showTimes) {
    if (hl.earliest) out.push({ k: '最早到', v: A.fmtClock(hl.earliest.arrive), s: md(hl.earliest.date) });
    if (hl.latest) out.push({ k: '最晚走', v: A.fmtClock(hl.latest.leave), s: md(hl.latest.date) });
  }
  if (out.length < 2 && hl.longest) out.push({ k: '最长在岗', v: hoursText(hl.longest.span), s: md(hl.longest.date) });
  if (out.length < 2 && hl.busiestWeekday) out.push({ k: '最拼', v: hl.busiestWeekday.name, s: `平均 ${A.fmtClock(hl.busiestWeekday.avgLeave)} 离开` });
  if (out.length < 2 && hl.onTimeStreak >= 3) out.push({ k: '准点连击', v: `${hl.onTimeStreak} 天`, s: '22 点前离开' });
  return out.slice(0, 2);
}

function cardHtml(model, { showTimes = false } = {}) {
  const hl = model.hl || {}, tag = hl.tag || null;
  const pct = Math.max(0, Math.round(model.net / model.cap * 100));
  const pace = pct >= 100 ? '已过红线' : pct >= 75 ? '接近红线' : '节奏稳健';
  const more = model.equivalentDays >= 0 ? '多上' : '少上';
  const vs = model.vs ? `较上月${model.vs.sameTerm ? '同期' : ''} ${model.vs.diff >= 0 ? '+' : '−'}${hoursText(Math.abs(model.vs.diff))} · ` : '';
  const stat = (k, v, u) => `<div class="asc-stat"><div class="k">${k}</div><div class="v">${esc(v)}${u ? `<small>${u}</small>` : ''}</div></div>`;
  const third = hl.onTimeStreak != null && hl.onTimeStreak > 0 ? stat('准点连击', String(hl.onTimeStreak), '天') : stat('出勤', String(model.workdays), '个工作日');
  const caps = model.cells.map(c => `<i class="asc-cap l${c.future || c.today ? 'f' : c.level}${c.rest ? ' rest' : ''}${c.today ? ' today' : ''}" data-date="${c.date}"></i>`).join('');
  const items = highlightItems(model, showTimes);
  const table = showTimes && model.daily.length
    ? `<div class="asc-daily">${model.daily.map(d => `<span><b>${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8, 10))}</b>${A.fmtClock(d.arrive)}–${A.fmtClock(d.leave)}</span>`).join('')}</div>` : '';
  return `<div class="asc-card${showTimes ? ' with-times' : ''}" data-share-card><div class="asc-inner">
    <div class="asc-top">
      <div><div class="asc-title">${model.year} · ${model.month} 月考勤月报</div>${model.lastDone ? `<div class="asc-until">统计至 ${md(model.lastDone)}</div>` : ''}</div>
      ${tag ? `<div class="asc-tag"><span class="asc-badge">${esc(tag.title)}</span><div class="asc-tag-d">${esc(unifyHm(tag.desc))}</div></div>` : ''}
    </div>
    <div class="asc-hero">
      <div class="asc-hero-l"><div class="asc-big">${h1(model.net)}<small>小时</small></div><div class="asc-label">本月净加班</div></div>
      <div class="asc-hero-r"><div>${vs}相当于${more} ${Math.abs(model.equivalentDays).toFixed(1)} 天</div><div>红线进度 ${pct}% · ${pace}</div></div>
    </div>
    <div class="asc-stats">${stat('日均工时', h1(model.convertedDaily), '小时')}${stat('平均离开', model.avgLeave != null ? A.fmtClock(model.avgLeave) : '—', '')}${third}</div>
    <div class="asc-rhythm">
      <div class="asc-sec"><span>本月节奏</span><span class="asc-legend">少<i class="asc-cap l1"></i><i class="asc-cap l2"></i><i class="asc-cap l3"></i><i class="asc-cap l4"></i>多</span></div>
      <div class="asc-caps">${caps}</div>
      <div class="asc-axis"><span>1 日</span><span>${model.cells.length} 日</span></div>
    </div>
    ${items.length ? `<div class="asc-best"><span class="asc-best-k">本月之最</span>${items.map(it => `<span class="asc-best-i">${it.k} <b>${esc(it.v)}</b><small>${esc(it.s)}</small></span>`).join('')}</div>` : ''}
    ${table}
    <div class="asc-foot"><span>AI HUB-H · 考勤</span><span class="asc-made">${showTimes ? '本机生成' : '本机生成 · 仅月度汇总'}</span></div>
  </div></div>`;
}

// ---------- 弹层 ----------
function ensureStyle(document) {
  const ok = Promise.resolve();
  if (document.querySelector('link[data-attendance-share]')) return ok;
  const link = document.createElement('link');
  link.rel = 'stylesheet'; link.href = STYLE_HREF; link.dataset.attendanceShare = '1';
  const ready = new Promise(resolve => { link.onload = resolve; link.onerror = resolve; setTimeout(resolve, 1500); });
  document.head.append(link);
  return ready;
}

// 等 n 帧；窗口在后台或被挡住时 requestAnimationFrame 可能一直不回调，最多等 maxMs 就往下走，不让截图卡死。
const frames = (win, n = 2, maxMs = 500) => new Promise(resolve => {
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(); } };
  setTimeout(finish, typeof win.requestAnimationFrame !== 'function' ? 32 : maxMs);
  if (typeof win.requestAnimationFrame !== 'function') return;
  const step = left => (left <= 0 ? finish() : win.requestAnimationFrame(() => step(left - 1)));
  step(n);
});

// 给一个 Promise 加时限：超时就以 message 失败（截图、写剪贴板都不该无限等）。
function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(t));
}

const ABORTED = Symbol('share-card-aborted');

function zoomFactor() {
  try { const { webFrame } = require('electron'); return webFrame && typeof webFrame.getZoomFactor === 'function' ? webFrame.getZoomFactor() : 1; } catch { return 1; }
}

let current = null;

function openShareCard({ document, window, ipcRenderer, vm, status, showMessage } = {}) {
  if (current) current.close();
  if (!vm || !vm.month) { showMessage?.('还没有考勤数据，读到打卡记录后再分享'); return null; }
  const model = buildModel(vm);
  const state = { showTimes: false, busy: false, last: null, timer: null, closed: false, layer: null };
  const alive = () => { if (state.closed) throw ABORTED; };
  const overlay = document.createElement('div');
  overlay.className = 'asc-overlay';
  overlay.innerHTML = `<div class="asc-dialog" role="dialog" aria-modal="true" aria-label="分享本月考勤">
      <header class="asc-head"><div><h2>分享本月考勤</h2><p>图片不含姓名和工号，默认也不含每天的打卡时刻</p></div>
        <button type="button" class="asc-x" data-asc="close" aria-label="关闭" title="关闭（Esc）">×</button></header>
      <div class="asc-stage"><div class="asc-frame" data-asc-frame></div></div>
      <footer class="asc-bar">
        <label class="asc-switch"><input type="checkbox" data-asc-times><span class="asc-knob" aria-hidden="true"></span>显示每日时刻</label>
        <span class="asc-status" data-asc-status aria-live="polite"></span>
        <button type="button" class="asc-btn" data-asc="save">保存 PNG</button>
        <button type="button" class="asc-btn primary" data-asc="copy">复制图片</button>
      </footer></div>`;
  const $ = sel => overlay.querySelector(sel);
  const frame = $('[data-asc-frame]'), statusEl = $('[data-asc-status]');
  const styleReady = ensureStyle(document);

  function fit() {
    const card = frame.firstElementChild; if (!card) return;
    frame.style.zoom = '1';
    const stage = $('.asc-stage'), r = stage.getBoundingClientRect();
    const z = Math.min(1, (r.width - 32) / card.offsetWidth, (r.height - 32) / card.offsetHeight);
    frame.style.zoom = String(Math.max(0.4, Math.floor(z * 100) / 100));
  }
  function render() { frame.innerHTML = cardHtml(model, { showTimes: state.showTimes }); fit(); }
  function setStatus(text, kind = '', retry = false) {
    statusEl.className = 'asc-status' + (kind ? ' ' + kind : '');
    statusEl.innerHTML = esc(text) + (retry ? ' <button type="button" class="asc-link" data-asc="retry">重试</button>' : '');
  }
  function setBusy(on, which) {
    state.busy = on;
    for (const b of overlay.querySelectorAll('[data-asc="copy"],[data-asc="save"]')) {
      b.disabled = on;
      b.textContent = on && b.dataset.asc === which ? '正在生成…' : b.dataset.asc === 'copy' ? '复制图片' : '保存 PNG';
    }
    $('[data-asc-times]').disabled = on;
    overlay.classList.toggle('busy', on);
  }

  // 把卡片放大摆在屏幕中央（带一圈底色衬边）按真实像素截下，返回 PNG。
  async function capturePng(forClipboard) {
    await styleReady; alive();
    const layer = document.createElement('div');
    layer.className = 'asc-capture';
    layer.innerHTML = `<div class="asc-mat">${cardHtml(model, { showTimes: state.showTimes })}</div>`;
    layer.style.visibility = 'hidden';
    document.body.append(layer);
    state.layer = layer;
    try {
      const mat = layer.firstElementChild;
      const dpr = window.devicePixelRatio || 1;
      const s = Math.min(TARGET_SCALE / dpr, (window.innerWidth - 8) / mat.offsetWidth, (window.innerHeight - 8) / mat.offsetHeight);
      mat.style.zoom = String(Math.max(0.5, s));
      layer.style.visibility = '';
      // 等放大层真正画上屏再截：后台窗口或机器繁忙时两帧不够，窗口截图会拿到上一帧（弹层里的预览）。
      await frames(window, 3); alive();
      await new Promise(r => setTimeout(r, 120)); alive();
      await frames(window, 1); alive();
      const r = mat.getBoundingClientRect();
      const x = Math.ceil(r.left), y = Math.ceil(r.top);
      const rect = { x, y, width: Math.floor(r.right) - x, height: Math.floor(r.bottom) - y };
      if (rect.width < 8 || rect.height < 8) throw new Error('卡片没有显示出来');
      const z = zoomFactor();
      // 保存 PNG 不进剪贴板顺序（clipboard:false），不会被之前残留的复制状态判成「让位」。
      const res = await withTimeout(ipcRenderer.invoke('message-image:capture', { x: rect.x * z, y: rect.y * z, width: rect.width * z, height: rect.height * z,
        first: !!forClipboard, clipboard: !!forClipboard }), 10000, '截图超时（窗口可能被最小化），请把 Hub 窗口放到前面再试');
      alive();
      if (!res || !res.ok) throw new Error(res?.error || '截图失败');
      return res.png;
    } finally { layer.remove(); if (state.layer === layer) state.layer = null; }
  }

  async function run(kind) {
    if (state.busy) return;
    state.last = kind;
    clearTimeout(state.timer);
    setBusy(true, kind);
    setStatus('正在生成…', 'busy');
    try {
      const png = await capturePng(kind === 'copy');
      if (kind === 'copy') {
        const res = await withTimeout(ipcRenderer.invoke('message-image:write', png), 10000, '写入剪贴板超时，请重试');
        alive();
        if (!res || !res.ok) throw new Error(res?.error || '写入剪贴板失败');
        setStatus('已复制，去聊天窗口粘贴即可', 'ok');
      } else {
        setStatus('正在打开保存窗口…', 'busy');
        const res = await ipcRenderer.invoke('attendance-share:save-png', { png, ym: model.ym, suggestedName: `${model.ym} 考勤.png` });
        alive();
        if (res && res.canceled) { setBusy(false); setStatus('已取消保存'); return; }
        if (!res || !res.ok) throw new Error(res?.error || '保存失败');
        setStatus(`已保存到 ${res.filePath}`, 'ok');
      }
      setBusy(false);
      const btn = $(`[data-asc="${kind}"]`);
      if (btn) btn.textContent = kind === 'copy' ? '已复制' : '已保存';
      state.timer = setTimeout(() => { if (!state.busy && btn) btn.textContent = kind === 'copy' ? '复制图片' : '保存 PNG'; }, 1800);
    } catch (error) {
      if (error === ABORTED || state.closed) return; // 弹层已关：中止，不再改界面
      setBusy(false);
      setStatus(`${kind === 'copy' ? '复制' : '保存'}失败：${error.message || error}`, 'err', true);
    }
  }

  function close() {
    if (current !== api) return;
    current = null;
    // 进行中的生成就地中止：放大层立刻移除，后续步骤（写剪贴板、弹保存窗口）不再执行。
    state.closed = true;
    state.layer?.remove(); state.layer = null;
    clearTimeout(state.timer);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', fit);
    overlay.remove();
  }
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }

  overlay.addEventListener('click', e => {
    if (e.target === overlay) { close(); return; }
    const b = e.target.closest('[data-asc]');
    if (!b) return;
    const act = b.dataset.asc;
    if (act === 'close') close();
    else if (act === 'retry') void run(state.last || 'copy');
    else if (act === 'copy' || act === 'save') void run(act);
  });
  overlay.addEventListener('change', e => {
    if (!e.target.matches('[data-asc-times]')) return;
    state.showTimes = e.target.checked;
    setStatus(state.showTimes ? '图片里会出现每天的到、走时刻' : '');
    render();
  });
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', fit);
  document.body.append(overlay);
  const api = { close, overlay, model, run, get showTimes() { return state.showTimes; } };
  current = api;
  render();
  void styleReady.then(() => { if (current === api) { fit(); overlay.classList.add('ready'); } });
  $('[data-asc="copy"]').focus();
  return api;
}

// 考勤页关闭或切走时调用：关掉打开着的分享弹层（没有就什么也不做）。
function closeShareCard() { current?.close(); }

module.exports = { openShareCard, closeShareCard, frames, withTimeout, buildModel, cardHtml, highlightItems, heatLevel };
