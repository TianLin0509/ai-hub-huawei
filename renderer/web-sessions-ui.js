'use strict';
// AI 网页会话与圆桌群聊侧栏界面（2026-10-25 起，2026-12-07 升级圆桌树形侧栏 + 单账号共享登录 + 停靠界面开关 + 双栏分屏）：
// - 启动中心「AI 网页」页：上半部一步创建「圆桌群聊（多网页 AI 同题讨论，自动生成下属成员网页）」，
//   下半部提供 ChatGPT / Gemini「系统浏览器停靠」界面开关及 8 家官网单账号共享登录入口。
// - 左侧栏树形展示：每个圆桌群聊作为父节点，下属各家 AI 网页作为缩进子节点；独立网页同级单列；删圆桌仅关 ownedMembers。
// - 支持主区（primary 槽位）与右分屏（secondary 槽位，createSplitView）同时或独立承载网页视图；右屏网页休眠或关闭时均展示明确提示与唤醒动作。
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS_TEXT = { dormant: '休眠', loading: '加载中', ready: '就绪', running: '回答中', error: '出错' };
const ROUNDTABLE_SITES = ['deepseek', 'chatgpt', 'gemini', 'kimi', 'qwen', 'doubao'];
const SITE_LABELS = { deepseek: 'DeepSeek', chatgpt: 'ChatGPT', gemini: 'Gemini', kimi: 'Kimi', qwen: '千问', doubao: '豆包' };
const liteHint = require('../core/web-roundtable/lite-hint');
const ICON = {
  back: '<path d="m15 18-6-6 6-6"/>',
  reload: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  home: '<path d="M4 11 12 4l8 7v9h-5v-6H9v6H4z"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  popout: '<path d="M15 3h6v6M21 3l-7 7M10 6H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5"/>',
  sleep: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  roundtable: '<circle cx="12" cy="12" r="4"/><circle cx="12" cy="3.5" r="1.6"/><circle cx="20.5" cy="12" r="1.6"/><circle cx="12" cy="20.5" r="1.6"/><circle cx="3.5" cy="12" r="1.6"/>',
};
const svg = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;

function logoHtml(item) {
  if (item?.logo) return `<span class="ai-logo logo-${esc(item.logo)} ws-logo"></span>`;
  return `<span class="ws-logo ws-logo-text">${esc(String(item?.siteName || item?.name || '?').slice(0, 1))}</span>`;
}
function relTime(ms) {
  if (!ms) return '';
  const d = Date.now() - ms;
  if (d < 60e3) return '刚刚';
  if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
  if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
  return Math.floor(d / 86400e3) + ' 天前';
}

function createWebSessionsUi({
  document, window, ipcRenderer,
  beforeShow = () => {}, openLaunchCenter = () => {}, closeLaunchCenter = () => {},
  showToast = () => {}, openRoundtable = null, getRoundtableUi = () => null,
  routeSplitSelection = null, onSessionClosed = null, openSplit = null, splitBlocker = null,
}) {
  let data = { items: [], sites: [], identities: { main: '默认' }, shownId: null, dockAvailable: false, dockEnabled: false };
  let panelError = '';
  const webActivity = require('./viewing-state').createActivityTracker({ target: document });
  let shownId = null, occluded = false, occludeStreak = 0, visibleSyncSeq = 0, watch = null, editingId = null;
  let secondaryShownId = null;
  const collapsedTables = new Set();
  let launchPickedSites = new Set(['deepseek', 'chatgpt', 'kimi']);
  let launchCaptainSite = 'deepseek';
  try {
    const saved = JSON.parse(window.localStorage.getItem('hubWebRoundtablePrefs') || '{}');
    if (Array.isArray(saved.sites) && saved.sites.length >= 2) {
      launchPickedSites = new Set(saved.sites.filter(s => ROUNDTABLE_SITES.includes(s)));
    }
  } catch {}

  const listEl = document.getElementById('web-session-list');
  const launchHost = document.getElementById('launch-center-web-host');
  const rangeButton = document.querySelector('[data-session-days="web"]');

  async function call(channel, payload) {
    const result = await ipcRenderer.invoke(channel, payload);
    if (!result || result.ok === false) throw new Error(result?.error || '没有收到结果，请重试');
    return result;
  }
  const report = e => showToast(e?.message || String(e));

  function measureRect(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    return {
      x: Math.round(r.left), y: Math.round(r.top),
      width: Math.round(r.width), height: Math.round(r.height),
      dpr: Number(window.devicePixelRatio) || 1,
    };
  }

  // ── 主区面板（primary 槽位） ──
  const panel = document.createElement('section');
  panel.id = 'web-session-panel'; panel.className = 'web-session-panel'; panel.hidden = true; panel.setAttribute('aria-label', 'AI 网页');
  panel.innerHTML = `<header class="ws-bar"><div class="ws-who"></div><div class="ws-tools">
      <button type="button" data-ws-act="copy-answer" class="ws-engine-btn is-on" hidden title="先在本页选中本轮回答。只读取选区，不会重发提问。">复制回答进圆桌</button>
      <button type="button" data-ws-act="toggle-dock" class="ws-engine-btn" hidden></button>
      ${openRoundtable ? `<button type="button" data-ws-act="roundtable" title="圆桌群聊：多个网页 AI 同题讨论">${svg('roundtable')}</button>` : ''}
      <button type="button" data-ws-nav="back" title="后退">${svg('back')}</button>
      <button type="button" data-ws-nav="reload" title="刷新">${svg('reload')}</button>
      <button type="button" data-ws-nav="home" title="回到首页（新对话）">${svg('home')}</button>
      <button type="button" data-ws-nav="popout" class="ws-pop-btn" title="弹出为独立浏览器窗口" hidden>${svg('popout')}</button>
      <button type="button" data-ws-nav="external" title="在系统浏览器中打开当前页">${svg('external')}</button>
      <button type="button" data-ws-act="suspend" title="休眠：释放内存，登录保留，点侧栏可唤醒">${svg('sleep')}</button>
      <button type="button" data-ws-act="close" title="关闭这个网页会话">${svg('close')}</button>
    </div></header>
    <div class="ws-status" role="status" hidden></div>
    <div class="ws-slot"></div>`;
  document.body.append(panel);
  const slot = panel.querySelector('.ws-slot');
  const statusEl = panel.querySelector('.ws-status');

  function place() {
    if (panel.hidden) return;
    const host = document.getElementById('terminal-panel');
    const r = host && host.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) Object.assign(panel.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    else {
      const bar = document.getElementById('app-toolbar'), side = document.getElementById('session-sidebar') || document.getElementById('sidebar');
      const left = side ? side.getBoundingClientRect().right : 0, top = bar ? bar.getBoundingClientRect().bottom : 0;
      Object.assign(panel.style, { left: left + 'px', top: top + 'px', width: (window.innerWidth - left) + 'px', height: (window.innerHeight - top) + 'px' });
    }
  }
  function syncBounds() {
    if (panel.hidden || !shownId) return;
    place();
    const b = measureRect(slot);
    if (b) void call('web-sessions:bounds', { bounds: b, slot: 'primary' }).catch(() => {});
  }
  function checkOcclusion() {
    if (panel.hidden || !shownId) return;
    const b = slot.getBoundingClientRect();
    if (!b || b.width < 2 || b.height < 2) return;
    const points = [[b.left + b.width / 2, b.top + b.height / 2], [b.left + 24, b.top + 24], [b.right - 24, b.top + 24]];
    const covered = document.hidden || points.some(([x, y]) => { const el = document.elementFromPoint(x, y); return !el || !slot.contains(el); });
    occludeStreak = covered ? occludeStreak + 1 : 0;
    const next = covered && (occluded || occludeStreak >= 1);
    if (next !== occluded) {
      const prev = occluded;
      const seq = ++visibleSyncSeq;
      occluded = next;
      void call('web-sessions:visible', { visible: !next, slot: 'primary' }).then(() => {
        if (seq === visibleSyncSeq && !panel.hidden && shownId && !occluded) syncBounds();
      }).catch(() => {
        // 恢复或隐藏 IPC 失败时回滚本地标记，确保下一次检测会重试而不是永久空白（#3618）
        if (seq === visibleSyncSeq) occluded = prev;
      });
    }
  }
  function scheduleOcclusionRecheck() {
    if (panel.hidden || !shownId) return;
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => checkOcclusion());
    else checkOcclusion();
  }
  document.addEventListener?.('hub:rail-group-closed', scheduleOcclusionRecheck);
  document.addEventListener?.('hub:navigation-layout', () => { syncBounds(); scheduleOcclusionRecheck(); });
  document.addEventListener?.('visibilitychange', scheduleOcclusionRecheck);
  document.addEventListener?.('click', () => { if (occluded) scheduleOcclusionRecheck(); });
  const observer = window.ResizeObserver ? new window.ResizeObserver(() => syncBounds()) : null;

  async function open(id, { bypassSplit = false } = {}) {
    if (!bypassSplit && routeSplitSelection?.('web:' + id)) return;
    const item = data.items.find(i => i.id === id);
    if (!item) { report(new Error('这个网页会话已不存在')); return; }
    try { beforeShow(); } catch (e) { console.warn('[web-sessions] 关闭其他视图失败：', e.message); }
    shownId = id; occluded = false; occludeStreak = 0; visibleSyncSeq++; panelError = '';
    try { ipcRenderer.send('hub-pet:session-seen', 'web:' + id); } catch (_) {}
    panel.hidden = false;
    document.body.classList.add('web-session-open');
    place(); paintPanel(); paintList();
    window.__webSessionAfterShow?.();
    const host = document.getElementById('terminal-panel');
    if (observer && host) { observer.disconnect(); observer.observe(host); observer.observe(slot); }
    clearInterval(watch); watch = null;
    await new Promise(r => window.requestAnimationFrame(() => window.requestAnimationFrame(r)));
    if (shownId !== id) return;   // 等这两帧的时候用户已经去了别处：别再把网页盖上来
    place();
    try { accept(await call('web-sessions:show', { id, slot: 'primary', bounds: measureRect(slot) || { x: 0, y: 0, width: 1, height: 1 } })); }
    catch (e) { panelError = e.message; paintPanel(); return; }
    if (shownId !== id) return;
    panelError = '';
    syncBounds();
    watch = setInterval(checkOcclusion, 300);
    checkOcclusion();
  }
  function hidePanel({ notify = true } = {}) {
    if (panel.hidden) return;
    panel.hidden = true; shownId = null; occluded = false;
    document.body.classList.remove('web-session-open');
    clearInterval(watch); watch = null; observer?.disconnect();
    if (notify) void call('web-sessions:hide', { slot: 'primary' }).catch(() => {});
    paintList();
  }

  function syncEngineBtn(btn, item) {
    if (!btn) return;
    const canToggle = !!(data.dockAvailable && item?.dockCapable);
    btn.hidden = !canToggle;
    if (!canToggle) return;
    const isDock = item.engine === 'dock';
    btn.classList.toggle('is-on', isDock);
    btn.textContent = isDock ? '系统浏览器停靠 ✓' : '切到浏览器停靠';
    btn.title = isDock
      ? '当前使用系统真浏览器停靠（不开调试端口、多站共享谷歌登录）；点击切回内嵌页'
      : '切换为系统真浏览器停靠（原生通过谷歌验证并共享谷歌登录态）';
  }

  function renderStatusBanner(item, errText) {
    const isDock = item.engine === 'dock';
    if (isDock && item.popped) {
      return { show: true, bad: false, html: `<span>已弹出为独立浏览器窗口（登录与对话保持同步）</span> <button type="button" data-ws-nav="popin">收回到 Hub</button>` };
    }
    if (isDock && item.dockState === 'closed') {
      return { show: true, bad: false, html: `<span>浏览器窗口已关闭（登录信息与原对话地址均已保留）</span> <button type="button" data-ws-nav="reopen">重新打开</button>` };
    }
    const msg = errText || (item.status === 'error' ? item.error : item.status === 'loading' ? (isDock ? '正在启动系统浏览器…' : '网页加载中…') : item.notice || '');
    if (!msg && !item.verificationRequired) return { show: false, bad: false, html: '' };
    const failed = !!errText || item.status === 'error' || !!item.noticeBad;
    const googleFailed = failed && msg === item.notice && liteHint.googleLoginFailed(item);
    const html = failed
      ? `<span>${esc(msg)}</span> <button type="button" data-ws-nav="reload">重试</button> <button type="button" data-ws-nav="external">在浏览器打开</button>${googleFailed ? liteHintHtml() : ''}`
      : item.verificationRequired
        ? `<span>网站的人机验证已持续超过 30 秒。可在系统浏览器中打开使用。</span> <button type="button" data-ws-nav="external">在系统浏览器打开</button>${liteHintHtml()}`
        : `<span>${esc(msg)}</span>`;
    return { show: true, bad: failed, html };
  }
  // 失败互指（2026-12-13）：人机验证超时、谷歌登录交接没成时，另起一行指向 AI圆桌lite；配置里没有下载页地址就不出这一行。
  function liteHintHtml() {
    if (!liteHint.litePageUrl()) return '';
    return `<span class="ws-lite-hint"><span>${esc(liteHint.HINT_TEXT)}</span> <button type="button" class="ws-lite-link" data-ws-lite>${esc(liteHint.LINK_TEXT)}</button></span>`;
  }
  function openLitePage() {
    const url = liteHint.litePageUrl();
    if (!url) return;
    void Promise.resolve(ipcRenderer.invoke('open-external-url', url)).then(r => {
      if (r && r.success === false) throw new Error('系统浏览器没能打开 AI圆桌lite 下载页，请稍后重试');
      showToast('已在系统浏览器打开 AI圆桌lite 下载页');
    }).catch(report);
  }

  // Only the active table may switch to its original page. Do not redirect a user working elsewhere.
  const recoveries = new Map();
  // The roundtable can consume the invoke result before the batched change event.
  // Detect transitions from our own previous push, independent of listener order.
  let previousRead = new Set();
  let recoveryStateLoaded = false;
  let copyingId = null;
  ipcRenderer.on('web-roundtable:changed', (_event, state) => {
    const rt = getRoundtableUi();
    const currentId = rt?.activeTableId?.();
    const nextRead = new Set();
    const cards = [...(document.getElementById('web-roundtable-panel')?.querySelectorAll('[data-wrt-job-id]') || [])];
    recoveryStateLoaded = true;
    recoveries.clear();
    let focus = null;
    for (const table of state.tables || []) {
      for (const round of table.rounds) for (const job of round.jobs) {
        if (!job.recoveryRequired) {
          if (job.reextracting || ['queued','preparing','sending','sent','unconfirmed','streaming'].includes(job.status))
            nextRead.add(job.id);
          continue;
        }
        const entry = { tableId: table.id, jobId: job.id, member: job.member, stamp: job.updatedAt, allow:job.allowSelection };
        if (job.allowSelection && (!recoveries.has(job.member) || recoveries.get(job.member).stamp < job.updatedAt))
          recoveries.set(job.member, entry);
        // 原网页已在圆桌中。提取失败仍留在当前视图，选中文字、手动打开独立网页的入口照常保留。
        if (currentId === table.id && rt.isOpen?.() && cards.length === 1 && cards[0].dataset.wrtJobId === job.id &&
            previousRead.has(job.id) && !cards[0].querySelector?.('[data-wrt-native]')) {
          focus = entry;
        }
      }
    }
    previousRead = nextRead;
    if (shownId) paintPanel();
    for (const s of splitViews) s.paint();
    if (focus && !shownId && !splitViews.size && document.hasFocus() &&
        ![...document.querySelectorAll('dialog[open],[aria-modal="true"]')].some(e => e.getClientRects().length) &&
        !document.activeElement?.matches('textarea,input,[contenteditable="true"]') && !window.getSelection()?.toString()) {
      rt.close();
      void open(focus.member, { bypassSplit: true }).catch(report);
      showToast(focus.allow ? '未能完整提取，请在原网页选中回答，再点「复制回答进圆桌」。' : '请核对本轮提问，再回圆桌重新提取。不会重发。');
    }
  });
  function paintPanel() {
    const item = data.items.find(i => i.id === shownId);
    if (!item) return;
    const engineTag = item.engine === 'dock' ? (item.engineName || '系统浏览器') : item.siteName;
    panel.querySelector('.ws-who').innerHTML = `${logoHtml(item)}<strong>${esc(item.displayTitle)}</strong><span>${esc(item.siteName)}${engineTag !== item.siteName ? ' · ' + esc(engineTag) : ''}</span>`;
    syncEngineBtn(panel.querySelector('[data-ws-act="toggle-dock"]'), item);
    paintCopy(panel, shownId);
    const popBtn = panel.querySelector('.ws-pop-btn');
    if (popBtn) {
      popBtn.hidden = item.engine !== 'dock';
      popBtn.dataset.wsNav = item.popped ? 'popin' : 'popout';
      popBtn.title = item.popped ? '收回到 Hub 面板' : '弹出为独立浏览器窗口';
    }
    const st = renderStatusBanner(item, panelError);
    statusEl.hidden = !st.show;
    statusEl.innerHTML = st.html;
    statusEl.classList.toggle('bad', st.bad);
    syncBounds();
  }

  function paintCopy(host, id) {
    const copy = host.querySelector('[data-ws-act="copy-answer"]');
    if (!copy) return;
    if (!recoveryStateLoaded && !recoveries.has(id)) {
      for (const t of getRoundtableUi()?.state?.()?.tables || []) for (const r of t.rounds) for (const j of r.jobs) {
        if (j.member === id && j.recoveryRequired && j.allowSelection && (!recoveries.has(id) || j.updatedAt > recoveries.get(id).stamp))
          recoveries.set(id, {tableId:t.id,jobId:j.id,member:id,stamp:j.updatedAt});
      }
    }
    copy.hidden = !recoveries.has(id) && copyingId !== id;
    copy.disabled = !!copyingId;
    copy.textContent = copyingId === id ? '正在复制…' : '复制回答进圆桌';
  }
  function copyAnswer(id) {
    const request = recoveries.get(id);
    if (copyingId || !request) return;
    copyingId = id;
    const repaint = () => { paintPanel(); for (const s of splitViews) s.paint(); };
    repaint();
    void call('web-roundtable:reread', {tableId: request.tableId, jobId: request.jobId, copyAnswer: true}).then(next => {
      const table = next.tables.find(t => t.id === request.tableId);
      const job = table?.rounds.flatMap(r => r.jobs).find(j => j.id === request.jobId);
      if (job?.status !== 'done') throw new Error(job?.error || '选区没有读回，请核对本轮回答。');
      recoveries.delete(id);
      showToast('已复制回答进圆桌');
      if (shownId === request.member) {
        hidePanel({ notify: true });
        openRoundtable?.({ tableId:request.tableId });
      }
    }).catch(report).finally(() => { copyingId = null; repaint(); });
  }
  panel.addEventListener('click', event => {
    const nav = event.target.closest('[data-ws-nav]'), act = event.target.closest('[data-ws-act]');
    if (!shownId) return;
    if (event.target.closest('[data-ws-lite]')) { openLitePage(); return; }
    if (nav) {
      if (nav.dataset.wsNav === 'reload' && panelError) void open(shownId, { bypassSplit: true });
      else void call('web-sessions:navigate', { id: shownId, action: nav.dataset.wsNav }).then(accept).catch(report);
    }
    if (act?.dataset.wsAct === 'copy-answer') {
      copyAnswer(shownId);
      return;
    }
    if (act?.dataset.wsAct === 'toggle-dock') {
      const item = data.items.find(i => i.id === shownId);
      if (!item) return;
      void call('web-sessions:set-dock', { id: shownId, enabled: item.engine !== 'dock' }).then(accept).catch(report);
      return;
    }
    if (act?.dataset.wsAct === 'roundtable') {
      const item = data.items.find(i => i.id === shownId);
      hidePanel({ notify: true });
      openRoundtable?.(item?.roundtableId ? { tableId: item.roundtableId } : {});
      return;
    }
    if (act?.dataset.wsAct === 'suspend') {
      const id = shownId; hidePanel({ notify: false });
      void call('web-sessions:suspend', { id }).then(accept).catch(report);
      window.__webSessionAfterLeave?.();
    }
    if (act?.dataset.wsAct === 'close') {
      const id = shownId; hidePanel({ notify: false });
      void call('web-sessions:close', { id }).then(accept).catch(report);
      window.__webSessionAfterLeave?.();
    }
  });

  // ── 右分屏挂载（secondary 槽位：左 CodeAgent + 右 AI 网页 同屏双栏） ──
  const splitViews = new Set();
  function createSplitView(webId, hostEl) {
    let splitErr = '', splitOccluded = false, splitStreak = 0, visibleFlag = true, mounting = false;
    secondaryShownId = webId;
    try { ipcRenderer.send('hub-pet:session-seen', 'web:' + webId); } catch (_) {}
    const wrap = document.createElement('div');
    wrap.className = 'ws-split-host';
    wrap.innerHTML = `<header class="ws-bar is-compact"><div class="ws-who"></div><div class="ws-tools">
        <button type="button" data-ws-act="copy-answer" class="ws-engine-btn is-on" hidden>复制回答进圆桌</button>
        <button type="button" data-ws-act="toggle-dock" class="ws-engine-btn" hidden></button>
        <button type="button" data-ws-nav="back" title="后退">${svg('back')}</button>
        <button type="button" data-ws-nav="reload" title="刷新">${svg('reload')}</button>
        <button type="button" data-ws-nav="home" title="回到首页">${svg('home')}</button>
        <button type="button" data-ws-nav="popout" class="ws-pop-btn" title="弹出为独立窗口" hidden>${svg('popout')}</button>
        <button type="button" data-ws-nav="external" title="在系统浏览器中打开">${svg('external')}</button>
      </div></header>
      <div class="ws-status" role="status" hidden></div>
      <div class="ws-slot"></div>`;
    hostEl.append(wrap);
    const subSlot = wrap.querySelector('.ws-slot');
    const subStatus = wrap.querySelector('.ws-status');

    function syncSubBounds() {
      if (!visibleFlag || splitOccluded) return;
      const item = data.items.find(i => i.id === webId);
      if (!item || item.status === 'dormant') return;
      const b = measureRect(subSlot);
      if (b) void call('web-sessions:bounds', { bounds: b, slot: 'secondary' }).catch(() => {});
    }
    function paintSub() {
      const item = data.items.find(i => i.id === webId);
      if (!item) {
        subStatus.hidden = true;
        subSlot.innerHTML = `<div class="ws-dormant-placeholder"><strong>该网页会话已关闭</strong><p>可在右屏顶部切换其他会话，或点下方新建 AI 网页。</p><button type="button" class="wrt-primary" data-ws-act="open-launch">打开 AI 网页</button></div>`;
        return;
      }
      wrap.querySelector('.ws-who').innerHTML = `${logoHtml(item)}<strong>${esc(item.displayTitle)}</strong><span>${esc(item.siteName)}</span>`;
      syncEngineBtn(wrap.querySelector('[data-ws-act="toggle-dock"]'), item);
      paintCopy(wrap, webId);
      const popBtn = wrap.querySelector('.ws-pop-btn');
      if (popBtn) {
        popBtn.hidden = item.engine !== 'dock';
        popBtn.dataset.wsNav = item.popped ? 'popin' : 'popout';
      }
      if (item.status === 'dormant' && !mounting && !splitErr) {
        subStatus.hidden = true;
        subSlot.innerHTML = `<div class="ws-dormant-placeholder"><strong>${esc(item.displayTitle)} 已休眠</strong><p>已释放浏览器内存，登录信息与原对话地址均已保留。</p><button type="button" class="wrt-primary" data-ws-act="wake">唤醒并回到原对话</button></div>`;
        return;
      }
      if (subSlot.querySelector('.ws-dormant-placeholder')) subSlot.innerHTML = '';
      const st = renderStatusBanner(item, splitErr);
      subStatus.hidden = !st.show;
      subStatus.innerHTML = st.html;
      subStatus.classList.toggle('bad', st.bad);
      syncSubBounds();
    }
    function checkSubOcclusion() {
      if (!visibleFlag) return;
      const item = data.items.find(i => i.id === webId);
      if (!item || item.status === 'dormant') return;
      const b = subSlot.getBoundingClientRect();
      if (b.width < 2 || b.height < 2) return;
      const pts = [[b.left + b.width / 2, b.top + b.height / 2], [b.left + 20, b.top + 20]];
      const covered = document.hidden || pts.some(([x, y]) => { const el = document.elementFromPoint(x, y); return !el || !subSlot.contains(el); });
      splitStreak = covered ? splitStreak + 1 : 0;
      const next = covered && (splitOccluded || splitStreak >= 1);
      if (next !== splitOccluded) {
        splitOccluded = next;
        void call('web-sessions:visible', { visible: !splitOccluded && visibleFlag, slot: 'secondary' }).catch(() => {});
        if (!splitOccluded) syncSubBounds();
      }
    }
    const subObs = window.ResizeObserver ? new window.ResizeObserver(() => syncSubBounds()) : null;
    subObs?.observe(subSlot);
    const subTimer = setInterval(checkSubOcclusion, 300);

    wrap.addEventListener('click', ev => {
      if (ev.target.closest('[data-ws-lite]')) { openLitePage(); return; }
      const act = ev.target.closest('[data-ws-act]');
      if (act?.dataset.wsAct === 'copy-answer') { copyAnswer(webId); return; }
      if (act?.dataset.wsAct === 'wake') { void mountNow(); return; }
      if (act?.dataset.wsAct === 'open-launch') { openLaunchCenter('web'); return; }
      if (act?.dataset.wsAct === 'toggle-dock') {
        const item = data.items.find(i => i.id === webId);
        if (!item) return;
        void call('web-sessions:set-dock', { id: webId, enabled: item.engine !== 'dock' }).then(accept).catch(report);
        return;
      }
      const nav = ev.target.closest('[data-ws-nav]');
      if (!nav) return;
      const curItem = data.items.find(i => i.id === webId);
      if ((nav.dataset.wsNav === 'reload' && splitErr) || (nav.dataset.wsNav === 'reopen' && curItem?.status === 'dormant')) {
        void mountNow();
      } else {
        void call('web-sessions:navigate', { id: webId, action: nav.dataset.wsNav }).then(accept).catch(report);
      }
    });

    async function mountNow() {
      mounting = true;
      subSlot.innerHTML = '';
      await new Promise(r => window.requestAnimationFrame(() => window.requestAnimationFrame(r)));
      try {
        splitErr = '';
        accept(await call('web-sessions:show', { id: webId, slot: 'secondary', bounds: measureRect(subSlot) || { x: 0, y: 0, width: 1, height: 1 } }));
        syncSubBounds();
      } catch (e) {
        splitErr = e.message;
      } finally {
        mounting = false;
        paintSub();
      }
    }
    const entry = { webId, paint: paintSub, sync: syncSubBounds };
    splitViews.add(entry);
    paintSub();
    paintList();
    void mountNow();

    return {
      sessionId: 'web:' + webId,
      setVisible(v) {
        visibleFlag = !!v;
        wrap.hidden = !visibleFlag;
        void call('web-sessions:visible', { visible: visibleFlag && !splitOccluded, slot: 'secondary' }).catch(() => {});
        if (visibleFlag) syncSubBounds();
      },
      updateStatus() { paintSub(); },
      resize() { syncSubBounds(); },
      focus() { void call('web-sessions:navigate', { id: webId, action: 'focus' }).catch(() => {}); },
      dispose() {
        splitViews.delete(entry);
        clearInterval(subTimer);
        subObs?.disconnect();
        if (secondaryShownId === webId) secondaryShownId = null;
        void call('web-sessions:hide', { slot: 'secondary' }).catch(() => {});
        wrap.remove();
        paintList();
      },
    };
  }

  // ── 左侧栏树形渲染（圆桌群聊父节点 → 下属 AI 网页成员子节点 + 独立 AI 网页） ──
  function renderWebRow(item, { child = false, ownedChild = false } = {}) {
    const isActive = (!panel.hidden && item.id === shownId) || item.id === secondaryShownId;
    const sub = [STATUS_TEXT[item.status] || '', relTime(item.lastCompletedAt || item.lastActiveAt)].filter(Boolean).join(' · ');
    const title = editingId === item.id
      ? `<input class="ws-rename" value="${esc(item.customTitle || item.displayTitle)}" maxlength="80" aria-label="重命名">`
      : `<span class="ws-title">${esc(item.displayTitle)}</span>`;
    const cls = ['ws-item', child ? 'ws-child-item' : 'ws-standalone-item', isActive ? 'active' : '', item.status === 'dormant' ? 'dormant' : ''].filter(Boolean).join(' ');
    return `<div class="${cls}" data-ws-id="${esc(item.id)}" tabindex="0" role="button" title="${esc(item.displayTitle)}（${esc(item.siteName)}）&#10;${esc(sub)}">
      ${logoHtml(item)}<span class="ws-text">${title}${child ? '' : `<span class="ws-sub">${esc(item.siteName)}${sub ? ' · ' + esc(sub) : ''}</span>`}</span>
      <span class="ws-mark ${item.unread ? 'unread' : item.status}" aria-label="${item.unread ? '有新回答' : esc(STATUS_TEXT[item.status] || '')}"></span>
      <span class="ws-row-actions">
        <button type="button" data-ws-row="rename" title="重命名">✎</button>
        <button type="button" data-ws-row="suspend" title="休眠">${svg('sleep')}</button>
        ${ownedChild ? '' : `<button type="button" data-ws-row="close" title="关闭">${svg('close')}</button>`}
      </span>
    </div>`;
  }

  // 网页状态一直在推：没变化不重画；正按着鼠标时先记下，松手后再画，否则点到一半那一行被换掉，点击就丢了。
  let listHtml = null, listPressed = false, listPending = false;
  const releaseList = event => {
    // 失焦只认窗口自己的：页面里输入框失焦时鼠标可能还按着。
    if (!listPressed || (event.type === 'blur' && event.target !== window)) return;
    setTimeout(() => { listPressed = false; if (listPending) paintList(); }, 0);
  };
  listEl?.addEventListener('pointerdown', () => { listPressed = true; });
  for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, releaseList, true);
  function paintList() {
    if (rangeButton) {
      const unread = data.items.filter(i => i.unread).length, running = data.items.some(i => i.status === 'running');
      rangeButton.innerHTML = '网页' + (unread ? `<span class="ws-tab-count" title="${unread} 个网页会话有新回答">${unread}</span>` : running ? '<span class="ws-tab-run" title="有网页正在回答"></span>' : '');
    }
    if (!listEl) return;
    if (editingId && listEl.querySelector('.ws-rename')?.closest('[data-ws-id]')?.dataset.wsId === editingId) return;

    const rtUi = getRoundtableUi?.();
    const tables = rtUi?.state?.()?.tables || [];
    const activeRtId = rtUi?.activeTableId?.() || null;
    const itemById = new Map(data.items.map(i => [i.id, i]));
    const claimedIds = new Set();

    const tableGroupsHtml = tables.map(table => {
      const ownedSet = new Set(Array.isArray(table.ownedMembers) ? table.ownedMembers : []);
      const members = (table.members || []).map(id => itemById.get(id)).filter(Boolean);
      for (const m of members) if (ownedSet.has(m.id)) claimedIds.add(m.id);
      const isTableActive = activeRtId === table.id;
      const hasActiveChild = members.some(m => (!panel.hidden && m.id === shownId) || m.id === secondaryShownId);
      const folded = collapsedTables.has(table.id);
      const logos = members.slice(0, 2).map(m => logoHtml(m)).join('');
      const tableTitle = table.title || '新的圆桌';
      const roundCount = Array.isArray(table.rounds) ? table.rounds.length : 0;
      const subText = table.busy ? '讨论中' : roundCount ? `${roundCount} 轮 · ${members.length} 位成员` : `${members.length} 位成员`;
      return `<div class="sidebar-group wrt-sidebar-group${hasActiveChild ? ' has-active-member' : ''}${folded ? ' is-folded' : ''}" data-wrt-group="${esc(table.id)}">
        <div class="ws-item wrt-parent-item${isTableActive ? ' active' : ''}${table.busy ? ' running' : ''}" data-wrt-open="${esc(table.id)}" tabindex="0" role="button" title="圆桌群聊：${esc(tableTitle)}（${esc(subText)}）">
          <button type="button" class="wrt-fold-toggle" data-wrt-fold="${esc(table.id)}" title="${folded ? '展开成员网页' : '收起成员网页'}" aria-label="展开或收起成员网页">${folded ? '▸' : '▾'}</button>
          <span class="wrt-group-logos">${logos || svg('roundtable')}</span>
          <span class="ws-text"><span class="ws-title">${esc(tableTitle)}</span><span class="ws-sub">圆桌群聊 · ${esc(subText)}</span></span>
          <span class="ws-mark ${table.busy ? 'running' : 'ready'}"></span>
          <span class="ws-row-actions">
            <button type="button" data-wrt-del="${esc(table.id)}" title="关闭圆桌群聊">${svg('close')}</button>
          </span>
        </div>
        ${folded ? '' : `<div class="sidebar-group-children wrt-children">${members.map(m => renderWebRow(m, { child: true, ownedChild: ownedSet.has(m.id) })).join('')}</div>`}
      </div>`;
    }).join('');

    const standaloneItems = data.items.filter(i => !claimedIds.has(i.id) && i.customTitle !== '命令行代问');
    const standaloneHtml = standaloneItems.map(i => renderWebRow(i, { child: false })).join('');

    const ownerNote = data.owner && !data.owner.self && data.owner.otherPid
      ? `<p class="ws-owner-note">网页正在另一个 Hub 窗口（PID ${esc(data.owner.otherPid)}）中使用，请到该窗口打开。</p>` : '';
    const quickBar = `<div class="ws-quick-row">
      ${openRoundtable ? '<button type="button" class="ws-new ws-new-half" data-ws-roundtable>＋ 圆桌群聊</button>' : ''}
      <button type="button" class="ws-new ws-new-half" data-ws-new>＋ AI 网页</button>
    </div>`;
    listPending = listPressed;
    if (listPressed) return;
    const html = `${ownerNote}${tableGroupsHtml}${standaloneHtml}${quickBar}`;
    if (html === listHtml) return;
    listHtml = html;
    listEl.innerHTML = html;
    const input = listEl.querySelector('.ws-rename');
    if (input) { input.focus(); input.select(); }
  }

  function finishRename(input, save) {
    const id = editingId; editingId = null;
    if (save && id) void call('web-sessions:rename', { id, title: input.value }).then(accept).catch(report);
    else paintList();
  }

  listEl?.addEventListener('click', async event => {
    if (event.target.closest('[data-ws-new]')) { openLaunchCenter('web'); return; }
    if (event.target.closest('[data-ws-roundtable]')) {
      if (shownId) hidePanel({ notify: true });
      openRoundtable?.({ setup: true });
      return;
    }
    const foldBtn = event.target.closest('[data-wrt-fold]');
    if (foldBtn) {
      event.stopPropagation();
      const tid = foldBtn.dataset.wrtFold;
      if (collapsedTables.has(tid)) collapsedTables.delete(tid); else collapsedTables.add(tid);
      paintList();
      return;
    }
    const delBtn = event.target.closest('[data-wrt-del]');
    if (delBtn) {
      event.stopPropagation();
      const tid = delBtn.dataset.wrtDel;
      const rtUi = getRoundtableUi?.();
      const table = rtUi?.state?.()?.tables?.find(t => t.id === tid);
      const current = () => getRoundtableUi?.()?.state?.()?.tables?.find(t => t.id === tid);
      if (!await require('./roundtable-confirm').confirmClose(table, current)) return;
      try { await call('web-roundtable:remove', { tableId: tid, closeMembers: true }); } catch (e) { report(e); }
      return;
    }
    const rtRow = event.target.closest('[data-wrt-open]');
    if (rtRow) {
      const tid = rtRow.dataset.wrtOpen;
      if (routeSplitSelection?.('wrt:' + tid)) return;
      if (shownId) hidePanel({ notify: true });
      openRoundtable?.({ tableId: tid });
      return;
    }
    const row = event.target.closest('[data-ws-id]');
    if (!row || event.target.closest('.ws-rename')) return;
    const id = row.dataset.wsId, action = event.target.closest('[data-ws-row]')?.dataset.wsRow;
    if (action === 'rename') { editingId = id; paintList(); return; }
    if (action === 'suspend') {
      if (id === shownId) { hidePanel({ notify: false }); window.__webSessionAfterLeave?.(); }
      void call('web-sessions:suspend', { id }).then(accept).catch(report);
      return;
    }
    if (action === 'close') {
      if (id === shownId) { hidePanel({ notify: false }); window.__webSessionAfterLeave?.(); }
      void call('web-sessions:close', { id }).then(accept).catch(report);
      return;
    }
    if (routeSplitSelection?.('web:' + id)) return;
    if (id === shownId && !panel.hidden) return;
    void open(id, { bypassSplit: true });
  });
  listEl?.addEventListener('dblclick', event => {
    const row = event.target.closest('[data-ws-id]');
    if (row && !event.target.closest('[data-ws-row]')) { editingId = row.dataset.wsId; paintList(); }
  });
  listEl?.addEventListener('keydown', event => {
    const input = event.target.closest('.ws-rename');
    if (input) { if (event.key === 'Enter') finishRename(input, true); else if (event.key === 'Escape') finishRename(input, false); return; }
    const rtRow = event.target.closest('[data-wrt-open]');
    if (rtRow && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      const tid = rtRow.dataset.wrtOpen;
      if (!routeSplitSelection?.('wrt:' + tid)) { if (shownId) hidePanel({ notify: true }); openRoundtable?.({ tableId: tid }); }
      return;
    }
    const row = event.target.closest('[data-ws-id]');
    if (row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); void open(row.dataset.wsId); }
  });
  listEl?.addEventListener('focusout', event => { const input = event.target.closest?.('.ws-rename'); if (input && editingId) finishRename(input, true); });

  // ── 启动中心「AI 网页」页（一步建圆桌群聊 + 停靠界面开关 + 单账号共享登录单独打开官网） ──
  // 启动中心「AI 网页」页由 launch-f3-web.js 接管时（F1 终版布局），这里不再画旧页面，改为通知订阅者。
  let launchTakenOver = false;
  const launchSubscribers = new Set();
  function paintLaunch() {
    if (launchTakenOver) { for (const fn of launchSubscribers) { try { fn(data); } catch (e) { console.warn('[web-sessions] 启动中心刷新失败：', e.message); } } return; }
    if (!launchHost) return;
    const chosen = ROUNDTABLE_SITES.filter(s => launchPickedSites.has(s));
    if (!chosen.includes(launchCaptainSite)) launchCaptainSite = chosen.includes('deepseek') ? 'deepseek' : (chosen[0] || 'deepseek');
    const rtChips = ROUNDTABLE_SITES.map(key => {
      const s = data.sites.find(x => x.key === key) || { key, name: SITE_LABELS[key], logo: key === 'chatgpt' ? 'codex' : (key === 'doubao' ? '' : key) };
      const on = launchPickedSites.has(key);
      return `<label class="ws-rt-chip${on ? ' on' : ''}"><input type="checkbox" data-ws-rt-site="${esc(key)}"${on ? ' checked' : ''}>${logoHtml({ logo: s.logo, siteName: s.name })}<span>${esc(s.name)}</span></label>`;
    }).join('');

    const dockSwitchHtml = data.dockAvailable
      ? `<label class="ws-dock-switch"><input type="checkbox" data-ws-dock-pref${data.dockEnabled ? ' checked' : ''}><span><strong>ChatGPT / Gemini 使用系统浏览器停靠</strong><small>开启后直接复用系统 Chrome/Edge 停靠在 Hub 内，原生通过严格谷歌登录并共享谷歌登录态；默认关闭以内嵌页保留「回答中 / 完成通知」。</small></span></label>`
      : '';

    launchHost.innerHTML = `<section class="ws-launch-roundtable">
        <div class="ws-launch-sec-head">
          <div><strong>新建圆桌群聊（多网页 AI 同题讨论）</strong><small>自动创建圆桌与下属成员网页，支持一题多问、互挑错、取长补短与队长总结</small></div>
        </div>
        <div class="ws-rt-chip-grid">${rtChips}</div>
        <div class="ws-rt-launch-bar">
          <label class="ws-rt-cap-pick">队长 <select data-ws-rt-captain>${chosen.map(k => `<option value="${esc(k)}"${k === launchCaptainSite ? ' selected' : ''}>${esc(SITE_LABELS[k])}</option>`).join('') || '<option value="">选至少 2 家</option>'}</select></label>
          <button type="button" class="wrt-primary" data-ws-create-rt${chosen.length < 2 ? ' disabled' : ''}>创建圆桌群聊（${chosen.length} 位）</button>
        </div>
      </section>
      <div class="ws-launch-divider"><span>或单独打开单个 AI 网页（单账号 · 共享谷歌与 SSO 登录态）</span></div>
      ${dockSwitchHtml}
      <div class="ws-site-grid">${data.sites.map(s => {
        const count = data.items.filter(i => i.site === s.key && !i.roundtableId).length;
        const hint = s.engine === 'dock' ? '系统浏览器停靠 · 共享谷歌登录' : new URL(s.url).hostname;
        return `<button type="button" class="ws-site" data-ws-site="${esc(s.key)}">${logoHtml({ logo: s.logo, siteName: s.name })}<span><strong>${esc(s.name)}</strong><small>${esc(hint)}</small></span>${count ? `<em>已开 ${count}</em>` : ''}</button>`;
      }).join('')}</div>
      <p class="ws-launch-note">首次打开某家网站登录一次后持久记住；同一谷歌账号登录 ChatGPT 与 Gemini 自动互通。开启右上角「二分屏」可实现左 CodeAgent + 右 AI 网页并排协同。</p>`;
  }

  launchHost?.addEventListener('change', event => {
    const dockCb = event.target.closest('[data-ws-dock-pref]');
    if (dockCb) {
      void call('web-sessions:set-dock', { enabled: dockCb.checked }).then(accept).catch(e => { dockCb.checked = !dockCb.checked; report(e); });
      return;
    }
    const cb = event.target.closest('[data-ws-rt-site]');
    if (cb) {
      if (cb.checked) launchPickedSites.add(cb.dataset.wsRtSite); else launchPickedSites.delete(cb.dataset.wsRtSite);
      paintLaunch(); return;
    }
    const cap = event.target.closest('[data-ws-rt-captain]');
    if (cap) { launchCaptainSite = cap.value; }
  });

  launchHost?.addEventListener('click', async event => {
    const createRtBtn = event.target.closest('[data-ws-create-rt]');
    if (createRtBtn && !createRtBtn.disabled) {
      createRtBtn.disabled = true;
      try {
        const sites = ROUNDTABLE_SITES.filter(s => launchPickedSites.has(s));
        const rtUi = getRoundtableUi?.();
        closeLaunchCenter();
        if (rtUi?.createAndOpen) {
          await rtUi.createAndOpen({ sites, captainSite: launchCaptainSite });
        } else {
          const r = await call('web-roundtable:create', { sites, captainSite: launchCaptainSite });
          openRoundtable?.({ tableId: r.tableId });
        }
        accept(await call('web-sessions:list'));
      } catch (e) { report(e); }
      finally { createRtBtn.disabled = false; }
      return;
    }
    const site = event.target.closest('[data-ws-site]');
    if (!site || site.disabled) return;
    site.disabled = true;
    try {
      const result = await call('web-sessions:create', { site: site.dataset.wsSite, identity: 'main' });
      closeLaunchCenter();
      const list = await call('web-sessions:list');
      accept(list);
      selectWebRange();
      await open(result.id);
    } catch (e) { report(e); }
    finally { site.disabled = false; }
  });
  // 给启动中心「AI 网页」页（launch-f3-web.js）用的动作：失败都抛出带人话原因的错误，由页面就地显示。
  const launchApi = {
    takeOver() { launchTakenOver = true; if (launchHost) launchHost.innerHTML = ''; },
    subscribe(fn) { launchSubscribers.add(fn); return () => launchSubscribers.delete(fn); },
    state: () => data,
    refresh: async () => { accept(await call('web-sessions:list')); return data; },
    // mode：embed 在 Hub 里打开；dock 用系统 Chrome/Edge 停靠（仅可停靠的网站）；split 二分屏右侧打开。
    // 先打开、成功后再关启动中心：中途失败时页面还在，原因就地显示（审查 P1-1）。
    async openSite({ site, mode = 'embed' } = {}) {
      const engine = mode === 'dock' ? 'dock' : 'embed';
      if (mode === 'split') {
        if (typeof openSplit !== 'function') throw new Error('当前窗口没有启用二分屏');
        // 二分屏要「左边有一个正在看的会话」：停在主页、群聊、网页等非会话视图时右屏不会显示，先说清楚，不白建网页。
        const why = typeof splitBlocker === 'function' ? splitBlocker() : '';
        if (why) throw new Error(why);
      }
      const result = await call('web-sessions:create', { site, identity: 'main', engine });
      try { accept(await call('web-sessions:list')); } catch { /* 列表稍后由推送刷新 */ }
      selectWebRange();
      try {
        if (mode === 'split') await openSplit(result.id);
        else await open(result.id, { bypassSplit: true });
      } catch (error) {
        // 刚建的网页没能显示出来：关掉它，免得每重试一次多一个看不见的网页会话（第三轮审查 P2-4）。
        try { accept(await call('web-sessions:close', { id: result.id })); } catch { /* 关不掉由列表推送兜底 */ }
        throw error;
      }
      closeLaunchCenter();
      return result;
    },
    async openExisting(id) {
      selectWebRange();
      await open(id);
      closeLaunchCenter();
    },
    async createRoundtable({ sites, captainSite }) {
      const rtUi = getRoundtableUi?.();
      // 先建好再关启动中心：建失败时页面还在，原因就地显示。
      let r;
      if (rtUi?.createAndOpen) r = await rtUi.createAndOpen({ sites, captainSite });
      else { r = await call('web-roundtable:create', { sites, captainSite }); openRoundtable?.({ tableId: r.tableId }); }
      closeLaunchCenter();
      try { accept(await call('web-sessions:list')); } catch { /* 列表稍后由推送刷新 */ }
      return r;
    },
    openExternal: url => ipcRenderer.invoke('open-external-url', url),
  };
  function selectWebRange() { if (rangeButton && rangeButton.getAttribute('aria-pressed') !== 'true') rangeButton.click(); }

  // ── 主进程推送 ──
  function accept(next) {
    if (!next || !Array.isArray(next.items)) return;
    data = next;
    if (shownId && !data.items.some(i => i.id === shownId)) {
      hidePanel({ notify: false });
      window.__webSessionAfterLeave?.();
    }
    for (const s of [...splitViews]) {
      if (!data.items.some(i => i.id === s.webId)) {
        onSessionClosed?.('web:' + s.webId);
      }
    }
    paintList(); paintPanel(); paintLaunch();
    for (const s of splitViews) s.paint();
  }
  ipcRenderer.on('web-sessions:changed', (_e, next) => {
    accept(next);
    const done = next?.completed;
    const viewingIt = !!done && document.visibilityState === 'visible' && document.hasFocus?.() === true && webActivity.recentlyActive()
      && !panel.hidden && shownId === done.id;
    if (done?.notify && !viewingIt) {
      if (secondaryShownId !== done.id) {
        ipcRenderer.send('desktop-notification:show', { sessionId: 'web:' + done.id, title: done.title, body: `${done.siteName} 的回答已完成，点击查看。`, kind: '' });
      }
    }
  });
  ipcRenderer.on('desktop-notification:open-session', (_e, payload = {}) => {
    const id = String(payload.sessionId || '');
    if (id.startsWith('web:')) { selectWebRange(); void open(id.slice(4)); }
  });
  window.addEventListener('resize', () => {
    syncBounds();
    for (const s of splitViews) s.sync();
  });
  void call('web-sessions:hide').catch(() => {});
  void call('web-sessions:list').then(accept).catch(e => console.warn('[web-sessions] 列表读取失败：', e.message));

  return {
    open,
    hidePanel,
    createSplitView,
    refreshList: paintList,
    isOpen: () => !panel.hidden,
    activeWebId: () => (!panel.hidden ? shownId : null),
    secondaryWebId: () => secondaryShownId,
    state: () => data,
    launchApi,
  };
}

module.exports = { createWebSessionsUi };
