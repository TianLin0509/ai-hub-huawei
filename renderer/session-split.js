'use strict';

const SPLIT_RATIO_STORAGE_KEY = 'hub.sessionSplit.ratio.v1';
const DEFAULT_SPLIT_RATIO = 50;
const MIN_PERSIST_RATIO = 15;
const MAX_PERSIST_RATIO = 85;

function readSavedSplitRatio(storage) {
  try {
    const raw = storage?.getItem?.(SPLIT_RATIO_STORAGE_KEY);
    if (raw == null || raw === '') return DEFAULT_SPLIT_RATIO;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= MIN_PERSIST_RATIO && value <= MAX_PERSIST_RATIO) {
      return Math.round(value * 10) / 10;
    }
  } catch {}
  return DEFAULT_SPLIT_RATIO;
}

function saveSplitRatio(storage, value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.round(Math.max(MIN_PERSIST_RATIO, Math.min(MAX_PERSIST_RATIO, num)) * 10) / 10;
  try { storage?.setItem?.(SPLIT_RATIO_STORAGE_KEY, String(clamped)); } catch {}
  return clamped;
}

// Layout owns visibility and focus only. SessionManager remains the sole owner
// of native writers, persistence and prompt submission.
function createSessionSplit({ document: doc, window: win, primary, buttons, services: s, storage = win?.localStorage }) {
  const workspace = doc.createElement('div');
  workspace.className = 'session-workspace';
  primary.before(workspace);
  const left = doc.createElement('section'); left.className = 'session-pane session-pane-left';
  const right = doc.createElement('section'); right.className = 'session-pane session-pane-right';
  const divider = doc.createElement('div'); divider.className = 'session-pane-divider';
  divider.tabIndex = 0; divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-label', '调整左右会话宽度'); divider.setAttribute('aria-orientation', 'vertical');
  const rightPanel = doc.createElement('div');
  rightPanel.className = 'terminal-panel split-secondary card-view-active';
  rightPanel.dataset.splitSecondary = 'true';
  workspace.append(left, divider, right); left.append(primary); right.append(rightPanel);
  let enabled = false, focused = 'left', view = null, opening = null, intent = 0;
  let preferredRatio = readSavedSplitRatio(storage);
  let ratio = preferredRatio;
  let previousPrimary = null;
  // 右屏会话按新权限重启（会话先休眠、再按新档拉起）期间：右屏不当成「会话关了」清掉，显示正在重启，起来后挂回。
  let holding = null;
  let backstage = null;
  function leaveBackstage() {
    if (!backstage) return;
    const old = backstage; backstage = null; enabled = false;
    old.dispose(); focus('left'); sync(); s.onBackstageExit?.();
  }
  const pending = new Set();
  function header(side, host) {
    const h = doc.createElement('div'); h.className = 'session-pane-header';
    const label = doc.createElement('span'); label.className = 'session-pane-label'; label.textContent = side === 'left' ? '左屏' : '右屏';
    const select = doc.createElement('select'); select.setAttribute('aria-label', side === 'left' ? '左屏会话' : '右屏会话');
    select.addEventListener('change', () => {
      focus(side);
      if (!select.value) { if (side === 'right') clearRight(); sync(); return; }
      void route(select.value, side).catch(error => s.alert(error.message));
    });
    h.append(label, select); host.prepend(h);
    return select;
  }
  const leftSelect = header('left', left), rightSelect = header('right', right);
  function focus(side) {
    focused = side;
    left.classList.toggle('focused', side === 'left'); right.classList.toggle('focused', side === 'right');
    s.onFocus(focusedId());
  }
  const stripButton = e => e.target?.closest?.('.composer-resend-strip button');
  for (const [side, element] of [['left', left], ['right', right]]) {
    // 聚焦会移入共享工具栏，窄屏换行会把提示条上的按钮顶出鼠标下方。
    // 只对条内按钮的主键按下推迟聚焦，仍由原生 click 触发，拖出取消不执行。
    element.addEventListener('pointerdown', e => {
      if (focused === side) return;
      if (e.button === 0 && stripButton(e)) { e.preventDefault(); return; }
      focus(side);
    }, true);
    element.addEventListener('click', e => { if (focused !== side && stripButton(e)) focus(side); }, true);
    element.addEventListener('focusin', () => { if (focused !== side) focus(side); });
  }
  // A fullscreen file preview temporarily hides the panes but still belongs
  // to the focused session. Home/group/other app pages have their own context.
  function isSecondaryFocused() { return enabled && focused === 'right' && !!view && !s.otherView() && !primary.classList.contains('home-active'); }
  function focusedId() { return isSecondaryFocused() ? view.sessionId : s.primaryId(); }
  function empty(message = '从上方选择会话，或点击左侧会话列表') {
    if (view) return;
    rightPanel.replaceChildren();
    const p = doc.createElement('div'); p.className = 'split-empty';
    const title = doc.createElement('strong'); title.textContent = '在右屏打开另一个会话';
    const detail = doc.createElement('p'); detail.textContent = message;
    p.append(title, detail); rightPanel.append(p);
  }
  function clearRight() {
    intent++; opening = null; holding = null;
    view?.dispose(); view = null; empty();
  }
  function setRatio(value, { persist = false } = {}) {
    const width = workspace.clientWidth;
    const min = width > 0 ? Math.min(45, 360 / Math.max(1, width) * 100) : MIN_PERSIST_RATIO;
    const max = width > 0 ? (100 - min) : MAX_PERSIST_RATIO;
    ratio = Math.max(min, Math.min(max, Number.isFinite(Number(value)) ? Number(value) : DEFAULT_SPLIT_RATIO));
    if (persist) {
      preferredRatio = saveSplitRatio(storage, ratio) ?? ratio;
    }
    workspace.style.setProperty('--split-left', ratio + '%');
    divider.setAttribute('aria-valuenow', String(Math.round(ratio)));
    divider.setAttribute('aria-valuemin', String(Math.ceil(min)));
    divider.setAttribute('aria-valuemax', String(Math.floor(max)));
    s.resize(); view?.resize();
  }
  divider.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
    e.preventDefault();
    setRatio(e.key === 'Home' ? DEFAULT_SPLIT_RATIO : ratio + (e.key === 'ArrowLeft' ? -3 : 3), { persist: true });
  });
  divider.addEventListener('pointerdown', e => {
    e.preventDefault(); divider.focus(); divider.setPointerCapture?.(e.pointerId);
    const bounds = workspace.getBoundingClientRect();
    let moved = false;
    const move = ev => {
      if (!bounds.width) return;
      moved = true;
      setRatio((ev.clientX - bounds.left) / bounds.width * 100, { persist: false });
    };
    const end = () => {
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', end);
      divider.removeEventListener('pointercancel', end);
      if (moved) setRatio(ratio, { persist: true });
    };
    divider.addEventListener('pointermove', move); divider.addEventListener('pointerup', end); divider.addEventListener('pointercancel', end);
  });
  function sync() {
    const active = s.primaryId();
    if (backstage && backstage.sessionId !== active) leaveBackstage();
    if (previousPrimary !== active) { previousPrimary = active; if (view?.sessionId === active) clearRight(); }
    const visible = enabled && !s.otherView() && !primary.classList.contains('home-active') && primary.style.display !== 'none';
    // These menus are hidden in single mode and other app views. Reconcile
    // synchronously when shown, so background status events do no menu work.
    if (visible && !backstage) {
      const rows = s.sessions().filter(session => session.purpose !== 'xresearch-research');
      const label = session => `${session.title || session.kind || '会话'}${session.status === 'dormant' ? ' · 休眠' : ''}`;
      // Only displayed fields invalidate options: running/idle/completed do
      // not change this menu's text and must not rebuild every option.
      const signature = JSON.stringify(rows.map(v => [v.id, label(v)]));
      for (const [select, selected] of [[leftSelect, active], [rightSelect, opening || holding || view?.sessionId]]) {
        if (select.dataset.signature !== signature) {
          select.dataset.signature = signature; select.replaceChildren();
          const emptyOption = doc.createElement('option'); emptyOption.value = ''; emptyOption.textContent = '选择会话…'; select.append(emptyOption);
          for (const session of rows) {
            const option = doc.createElement('option'); option.value = session.id;
            option.textContent = label(session); select.append(option);
          }
        }
        select.value = selected || '';
      }
    }
    workspace.classList.toggle('is-split', visible);
    workspace.classList.toggle('is-backstage-split', !!backstage);
    leftSelect.hidden = rightSelect.hidden = !!backstage;
    for (const [pane, text] of [[left, backstage ? '卡片' : '左屏'], [right, backstage ? '后台 · 同一会话' : '右屏']]) {
      const label = pane.querySelector('.session-pane-label');
      if (label && label.textContent !== text) label.textContent = text;
    }
    // Other app views remain siblings of the workspace.
    workspace.hidden = primary.style.display === 'none';
    right.hidden = divider.hidden = !visible;
    buttons.hidden = !active || !!s.otherView();
    buttons.querySelector('[data-session-layout="single"]').setAttribute('aria-pressed', String(!enabled));
    buttons.querySelector('[data-session-layout="two"]').setAttribute('aria-pressed', String(enabled));
    view?.setVisible(visible); view?.updateStatus();
    backstage?.setVisible(visible);
    left.classList.toggle('focused', focused === 'left'); right.classList.toggle('focused', focused === 'right');
  }
  async function setLayout(mode) {
    try { win.__hubFlushComposerDrafts?.(); } catch {}
    leaveBackstage();
    if (mode === 'two') {
      enabled = true; sync(); setRatio(preferredRatio);
      if (!view) { empty(); focus('right'); }
      return;
    }
    const target = focused === 'right' ? view?.sessionId : null;
    enabled = false; focus('left');
    // Dispose the secondary composer before moving its session into the primary
    // surface, so drafts always have exactly one mounted editor.
    clearRight(); sync();
    if (target && target !== s.primaryId()) await s.selectPrimary(target, { splitBypass: true });
    s.resize();
  }
  async function route(id, side = focused, opts = {}) {
    try { win.__hubFlushComposerDrafts?.(); } catch {}
    if (backstage) { leaveBackstage(); side = 'left'; }
    if (!enabled || side === 'left') {
      if (enabled && view?.sessionId === id) { focus('right'); view.focus(); return; }
      focus('left'); await s.selectPrimary(id, { ...opts, splitBypass: true }); sync(); return;
    }
    if (holding && holding !== id) holding = null;
    // quiet：重启后挂回（release）不抢焦点，焦点原本在右屏才给右屏。
    const takeFocus = () => !opts.quiet || focused === 'right';
    if (id === s.primaryId()) { if (takeFocus()) { focus('left'); s.focusPrimary(); } sync(); return; }
    if (view?.sessionId === id) { intent++; opening = null; if (holding === id) holding = null; if (takeFocus()) { focus('right'); view.focus(); } sync(); return; }
    const token = ++intent; opening = id; sync();
    try {
      const status = await s.openStatus(id);
      if (token !== intent) return;
      if (!status.available) throw new Error(status.message || '会话已被其他 Hub 占用');
      if (s.session(id)?.status === 'dormant') pending.add(id);
      try { await s.ensureOpen(id); } catch (error) { pending.delete(id); throw error; }
      if (token !== intent || !enabled) return;
      const session = s.session(id);
      if (!session || session.status === 'dormant') throw new Error('会话未能恢复，请重试');
      // Native aliases must not mount a second editor under another Hub card.
      if (id === s.primaryId() || s.sameIdentity(session, s.session(s.primaryId()))) { if (takeFocus()) { focus('left'); s.focusPrimary(); } return; }
      view?.dispose(); view = null; rightPanel.replaceChildren();
      // 重启期间用户自己把这个会话挂回了右屏：已经挂上，不再等 release。
      if (holding === id) holding = null;
      view = s.createView(id, rightPanel);
      if (takeFocus()) { focus('right'); view.focus(); }
    } catch (error) {
      if (token === intent) { if (!view) empty(error.message); s.alert(error.message); }
    } finally { if (token === intent) { opening = null; sync(); } }
  }
  buttons.addEventListener('click', e => {
    const button = e.target.closest('[data-session-layout]');
    if (button) void setLayout(button.dataset.sessionLayout).catch(error => s.alert(error.message));
  });
  const resize = new win.ResizeObserver(() => { if (enabled) setRatio(preferredRatio); }); resize.observe(workspace);
  win.addEventListener?.('storage', event => {
    if (event?.key !== SPLIT_RATIO_STORAGE_KEY) return;
    preferredRatio = readSavedSplitRatio(storage);
    if (enabled) setRatio(preferredRatio);
  });
  // Fullscreen file preview (and other views) toggle primary's display directly.
  // Without re-syncing, a sync that ran while the preview was open leaves the
  // whole workspace hidden after the preview closes: the conversation goes
  // blank and its file links can no longer be clicked.
  if (win.MutationObserver) {
    new win.MutationObserver(() => {
      if (workspace.hidden !== (primary.style.display === 'none')) sync();
    }).observe(primary, { attributes: true, attributeFilter: ['style'] });
  }
  empty(); sync();
  return {
    sync, route, focusedId, setLayout, leaveBackstage,
    isBackstage: () => !!backstage,
    // 'backstage' = 同一会话左右并排；'two' = 两个会话分屏；'single' = 单屏。
    layout: () => backstage ? 'backstage' : enabled ? 'two' : 'single',
    async showBackstage() {
      if (backstage) return;
      const target = focusedId();
      // Promote a focused secondary before mounting the same-session terminal.
      await setLayout('single');
      if (s.primaryId() !== target || s.otherView() || primary.classList.contains('home-active')) return;
      s.prepareBackstage();
      rightPanel.replaceChildren();
      rightPanel.classList.toggle('card-view-active', false);
      backstage = s.createBackstage(s.primaryId(), rightPanel);
      enabled = true; focus('left'); sync(); setRatio(preferredRatio);
    },
    getRatio: () => preferredRatio,
    routesSelection: () => enabled && !s.otherView() && primary.style.display !== 'none',
    usePrimary: () => focus('left'),
    secondary: () => view,
    isSecondaryFocused,
    isPrimaryFocused: () => !!backstage || !enabled || focused === 'left' || !!s.otherView() || primary.classList.contains('home-active'),
    isVisible: id => enabled && view?.sessionId === id && !right.hidden,
    handlesCreated: id => pending.delete(id) || opening === id || holding === id,
    // 右屏这个会话要原地重启（换权限档、报错卡「重启会话」）：先收起右屏的视图并写明正在重启，休眠事件不清右屏。
    hold(id, message = '正在按新设置重启这个会话…') {
      if (!enabled || backstage || view?.sessionId !== id) return false;
      intent++; opening = null;
      view.dispose(); view = null; holding = id;
      rightPanel.replaceChildren();
      const p = doc.createElement('div'); p.className = 'split-empty split-holding';
      const title = doc.createElement('strong'); title.textContent = message;
      const detail = doc.createElement('p'); detail.textContent = '会话起来后自动回到右屏，聊天记录接着用。';
      p.append(title, detail); rightPanel.append(p);
      sync();
      return true;
    },
    // 重启结束（成功或失败）：右屏仍在等这个会话就挂回；用户这期间换了右屏或关了分屏就不动。
    async release(id) {
      if (holding !== id) return;
      holding = null;
      // 右屏已经挂着这个会话（重启期间用户自己点开了）：不清空、不重挂。
      if (view?.sessionId === id) return;
      rightPanel.replaceChildren(); empty();
      if (enabled && !backstage) await route(id, 'right', { quiet: true });
    },
    closed(id) {
      if (holding === id) return;
      if (backstage?.sessionId === id) leaveBackstage();
      if (view?.sessionId === id) { clearRight(); focus('left'); sync(); }
      else if (enabled && id === s.primaryId() && view) {
        // Let the existing close handler finish clearing its primary surface.
        win.queueMicrotask(() => {
          if (!view) return;
          focus('right'); void setLayout('single').catch(error => s.alert(error.message));
        });
      }
    },
  };
}

module.exports = { createSessionSplit, readSavedSplitRatio, saveSplitRatio, SPLIT_RATIO_STORAGE_KEY, DEFAULT_SPLIT_RATIO };
