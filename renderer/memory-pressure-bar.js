'use strict';
// 内存紧张就地提示（R59 方案 A，2026-11-27）界面侧：
//   - 会话栏顶部一条：整机内存紧张时出现，说清「几个会话闲着、约占多少」或「都在跑、Hub 不动它们」；
//   - 启动中心「新建会话」页顶部同一条：新建那一刻正紧张时，多给一个「改用 Lite 开新会话」；
//   - 按钮：一键休眠闲着的（走「释放内存」面板同一道闸门，点会话即可接着用）、打开低开销模式。
//   - 2026-12-07：会话栏那条改成一行细条（34px、浅底细边、小字），说明放悬停提示；× 本次启动内不再出，
//     「不再提示」持久记下（底栏内存百分比和「释放内存」面板照常可用）。
// 状态由主进程推（memory-pressure:changed），打开启动中心时主动问一次（memory-pressure:state）。

const GB = 1024 ** 3;
const MUTE_KEY = 'hub:memoryPressureBar:muted';
const CLOSING_MS = 8000;
// 会话栏细条里按钮用短名，完整说法放悬停提示。
const SHORT_LABEL = { suspend: '休眠闲置', lowOverhead: '低开销模式' };
const RESULT_MS = 8000;

// 截断取整：和左下角「内存 X%」、任务管理器一致（core/physical-memory.js）。
const pctOf = usage => Math.min(100, Math.max(0, Math.floor((Number(usage) || 0) * 100)));
const gbOf = bytes => (Number(bytes) / GB).toFixed(1);

// 纯函数：一行文字 + 可用按钮。place：'sidebar' | 'launch'；liteAvailable：启动中心当前选的是 CodeAgent（非 Lite）。
function hintModel(state, { place = 'sidebar', liteAvailable = false } = {}) {
  if (!state || state.tight !== true) return null;
  const free = state.freeBytes == null ? NaN : Number(state.freeBytes); // 读不到不写「剩 0 GB」
  let head = Number.isFinite(free) && free >= 0 ? `内存 ${pctOf(state.usage)}%，剩 ${gbOf(free)} GB` : `内存 ${pctOf(state.usage)}%`;
  let detail;
  if (state.idleCount > 0) {
    detail = state.idleBytes > 0
      ? `${state.idleCount} 个会话闲着，约占 ${gbOf(state.idleBytes)} GB`
      : `${state.idleCount} 个会话闲着，休眠后点一下即可接着用`;
  } else if (state.busyCount > 0 && state.busyCount >= state.liveCount) {
    detail = `${state.busyCount} 个会话正在运行，Hub 不会动它们；可等跑完，或关掉不用的会话`;
  } else if (state.liveCount > 0) {
    // 刚答完、正看着的会话还不算闲（闲置满 10 分钟才可休眠，与「释放内存」面板同一口径）。
    detail = `${state.liveCount} 个会话刚用过，闲置满 10 分钟后可一键休眠；点底栏内存可看是谁占的`;
  } else {
    detail = '会话占得不多，主要是其他程序；点底栏内存可看是谁';
  }
  const actions = [];
  if (state.idleCount > 0) actions.push({ id: 'suspend', label: '一键休眠闲着的', primary: true });
  if (place === 'launch' && liteAvailable) actions.push({ id: 'lite', label: '本次使用卡片模式', primary: !actions.length });
  if (!state.lowOverheadOn) actions.push({ id: 'lowOverhead', label: '打开低开销模式', primary: !actions.length });
  if (place === 'sidebar') actions.push({ id: 'mute', label: '不再提示', quiet: true });
  return { head, detail, actions };
}

function resultText(result) {
  if (!result || result.ok === false) return `没有休眠成功：${(result && result.error) || '未知原因'}`;
  if (!result.requested) return '没有可休眠的会话（可能刚有新输出，或已在运行）';
  return Number(result.freedBytes) > 0
    ? `已休眠 ${result.requested} 个会话，腾出约 ${gbOf(result.freedBytes)} GB；点会话即可接着用`
    : `已休眠 ${result.requested} 个会话；点会话即可接着用`;
}

// 新建会话前预估（2026-12-03 按电脑配置分档）：主进程 memory-pressure:preflight 的结果 → 一行文字 + 按钮。不阻拦。
function preflightModel(advice) {
  if (!advice || advice.warn !== true) return null;
  const n = Math.max(0, Number(advice.suggest) || 0);
  const head = `内存紧张：剩 ${gbOf(advice.freeBytes)} GB，新会话约要 ${gbOf(advice.estimateBytes)} GB`;
  const detail = n > 0 ? `建议先休眠 ${n} 个闲置会话（最久没用的，点开即恢复）` : '没有可休眠的闲置会话，新建后可能变卡';
  const actions = [];
  if (n > 0) actions.push({ id: 'pf-suspend', label: '休眠并新建', primary: true });
  actions.push({ id: 'pf-go', label: '仍然新建', primary: n === 0 });
  actions.push({ id: 'pf-cancel', label: '取消', quiet: true });
  return { head, detail, actions, suggest: n };
}

const STYLE = `
.mp-bar { display: flex; flex-direction: column; gap: 6px; margin: 6px 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border-subtle); background: var(--surface-raised); font-size: 12.5px; line-height: 1.45; font-family: "Microsoft YaHei", sans-serif; color: var(--fg-default); }
.mp-bar[hidden] { display: none; }
.mp-bar .mp-head { font-weight: 600; }
.mp-bar .mp-detail { color: var(--fg-muted); }
.mp-bar .mp-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.mp-bar button { padding: 2px 10px; border-radius: 6px; border: 1px solid var(--brand); background: transparent; color: var(--brand); font: inherit; font-size: 12px; cursor: pointer; }
.mp-bar button.mp-primary { background: var(--brand); color: var(--brand-ink); }
.mp-bar button.mp-quiet { border-color: transparent; color: var(--fg-muted); }
.mp-bar button:disabled { opacity: .6; cursor: default; }
.mp-bar.mp-launch { margin: 0 0 10px; flex-direction: row; align-items: center; flex-wrap: wrap; column-gap: 10px; }
.mp-bar.mp-launch .mp-actions { margin-left: auto; }
.mp-bar.mp-strip { flex-direction: row; align-items: center; gap: 6px; box-sizing: border-box; min-height: 34px; margin: 4px 8px; padding: 3px 4px 3px 10px; border-radius: var(--radius-md, 8px); font-size: 12px; line-height: 1.4; white-space: nowrap; }
.mp-bar.mp-strip::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--status-warning, #e8780c); }
.mp-bar.mp-strip .mp-head { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
.mp-bar.mp-strip .mp-actions { flex: none; flex-wrap: nowrap; gap: 2px; }
.mp-bar.mp-strip button { padding: 1px 8px; font-size: 12px; }
.mp-bar.mp-strip button.mp-primary { background: transparent; color: var(--brand); }
.mp-bar.mp-strip button.mp-x { width: 22px; height: 22px; padding: 0; border: 0; color: var(--fg-muted); font-size: 15px; line-height: 22px; }
.mp-bar.mp-strip button.mp-x:hover, .mp-bar.mp-strip button.mp-quiet:hover { background: var(--surface-hover, rgba(0,0,0,.06)); }
:root[data-hw-shell] .mp-bar { background: var(--hw-surface); border-color: var(--hw-line); color: var(--hw-text-1); }
:root[data-hw-shell] .mp-bar .mp-detail, :root[data-hw-shell] .mp-bar button.mp-quiet { color: var(--hw-text-2); }
:root[data-hw-shell] .mp-bar button { border-color: var(--hw-brand); color: var(--hw-brand); }
:root[data-hw-shell] .mp-bar button.mp-primary { background: var(--hw-brand); color: var(--hw-text-on); }
:root[data-hw-shell] .mp-bar.mp-strip button.mp-primary { background: transparent; color: var(--hw-brand); }
:root[data-hw-shell] .mp-bar button.mp-quiet, :root[data-hw-shell] .mp-bar.mp-strip button.mp-x { border-color: transparent; }
:root[data-hw-shell] .mp-bar.mp-strip button.mp-x { color: var(--hw-text-2); }`;

function mountMemoryPressureBar({ document: doc, window: win, ipcRenderer, escapeHtml = s => String(s), lowOverhead = null, now = Date.now } = {}) {
  if (!doc || !ipcRenderer) return null;
  if (!doc.getElementById('mp-bar-style')) {
    const style = doc.createElement('style');
    style.id = 'mp-bar-style';
    style.textContent = STYLE;
    doc.head.appendChild(style);
  }
  let state = null;
  let closedThisRun = false; // × 过：本次启动内会话栏不再出
  let closingTimer = null;   // × 之后留 8 秒一行「本次不再显示 · 以后都不提示」，给持久关闭的机会
  const muted = () => { try { return win?.localStorage?.getItem(MUTE_KEY) === '1'; } catch { return false; } };
  let pending = null;   // 新建前预估：等用户选择时的 { resolve }
  let busy = false;
  const results = { sidebar: '', launch: '' };
  const resultTimers = {};

  function host(place) {
    const id = place === 'launch' ? 'mp-bar-launch' : 'mp-bar-sidebar';
    let el = doc.getElementById(id);
    if (el) return el;
    const anchor = place === 'launch'
      ? doc.querySelector('#launch-center-session-panel .session-create-body')
      : doc.getElementById('session-list');
    if (!anchor) return null;
    el = doc.createElement('div');
    el.id = id;
    el.className = 'mp-bar' + (place === 'launch' ? ' mp-launch' : ' mp-strip');
    el.setAttribute('role', 'status');
    el.hidden = true;
    if (place === 'launch') anchor.insertBefore(el, anchor.firstChild);
    else anchor.parentNode.insertBefore(el, anchor);
    el.addEventListener('click', event => {
      const btn = event.target.closest('[data-mp-action]');
      if (btn && !btn.disabled) void act(btn.dataset.mpAction, place);
    });
    // 会话栏细条：焦点在条内时 ESC 等同 ×（本次启动内不再出）。启动中心那条是新建前的选择，不在这里接 ESC。
    if (place === 'sidebar') el.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || el.hidden) return;
      event.preventDefault(); event.stopPropagation();
      void act(closingTimer ? 'close-now' : 'close', place);  // 已在「本次不再显示」那一行时直接收起
    });
    return el;
  }

  function liteAvailable() {
    return win?.WorkspaceController?.canUseCodeagentCardOnce?.() === true;
  }

  function paint(place) {
    if (place === 'launch' && pending) return;   // 新建前预估的选择还在等用户，不被定时推送盖掉
    const el = host(place);
    if (!el) return;
    const model = hintModel(state, { place, liteAvailable: place === 'launch' && liteAvailable() });
    const hideSidebar = place === 'sidebar' && ((closedThisRun && !closingTimer) || muted());
    if ((!model || hideSidebar) && !results[place]) { el.hidden = true; el.innerHTML = ''; return; }
    const closeX = place === 'sidebar' ? '<button type="button" class="mp-x" data-mp-action="close" title="关闭（本次启动不再显示）" aria-label="关闭">×</button>' : '';
    if (place === 'sidebar' && closingTimer && !muted()) {
      el.innerHTML = '<span class="mp-head">本次启动不再显示</span><span class="mp-actions"><button type="button" class="mp-quiet" data-mp-action="mute">以后都不提示</button>'
        + '<button type="button" class="mp-x" data-mp-action="close-now" title="关闭" aria-label="关闭">×</button></span>';
      el.title = '';
      el.hidden = false;
      return;
    }
    if (results[place]) {
      el.innerHTML = `<span class="mp-head">${escapeHtml(results[place])}</span>`;
      if (closeX) el.insertAdjacentHTML('beforeend', `<span class="mp-actions">${closeX}</span>`);
      el.title = place === 'sidebar' ? results[place] : '';
      el.hidden = false;
      return;
    }
    if (place === 'sidebar') {
      // 一行细条：标题 + 一个主按钮（短名）+ ×；说明放悬停提示里，「以后都不提示」在点 × 后给出。
      const main = model.actions.find(a => a.primary && !a.quiet);
      const btns = main ? `<button type="button" data-mp-action="${main.id}" class="mp-primary" title="${escapeHtml(main.label)}"${busy ? ' disabled' : ''}>${escapeHtml(SHORT_LABEL[main.id] || main.label)}</button>` : '';
      el.innerHTML = `<span class="mp-head">${escapeHtml(model.head)}</span><span class="mp-actions">${btns}${closeX}</span>`;
      el.title = model.head + '：' + model.detail;
      el.hidden = false;
      return;
    }
    const buttons = model.actions.map(a => `<button type="button" data-mp-action="${a.id}" class="${a.primary ? 'mp-primary' : ''}${a.quiet ? ' mp-quiet' : ''}"${busy ? ' disabled' : ''}>${escapeHtml(a.label)}</button>`).join('');
    el.innerHTML = `<span class="mp-head">${escapeHtml(model.head)}</span><span class="mp-detail">${escapeHtml(model.detail)}</span><span class="mp-actions">${buttons}</span>`;
    el.hidden = false;
  }
  const paintAll = () => { paint('sidebar'); paint('launch'); };

  function showResult(place, text) {
    results[place] = text;
    clearTimeout(resultTimers[place]);
    resultTimers[place] = setTimeout(() => { results[place] = ''; paintAll(); }, RESULT_MS);
    paintAll();
  }

  async function refresh() {
    try {
      const next = await ipcRenderer.invoke('memory-pressure:state');
      if (next && next.ok !== false) state = next;
    } catch { /* 主进程没准备好：保持上次 */ }
    paintAll();
    return state;
  }

  async function act(action, place) {
    const endClosing = () => { clearTimeout(closingTimer); closingTimer = null; paintAll(); };
    if (action === 'close') {
      closedThisRun = true; results.sidebar = '';
      clearTimeout(closingTimer); closingTimer = setTimeout(endClosing, CLOSING_MS);
      paintAll(); return;
    }
    if (action === 'close-now') { endClosing(); return; }
    if (action === 'mute') { try { win?.localStorage?.setItem(MUTE_KEY, '1'); } catch { /* 存不了就只关本次 */ } closedThisRun = true; endClosing(); return; }
    if (action === 'lite') {
      win?.WorkspaceController?.useCodeagentCardOnce?.();
      win?.setTimeout?.(paintAll, 0);
      return;
    }
    busy = true; paintAll();
    try {
      if (action === 'suspend') {
        const result = await ipcRenderer.invoke('memory-pressure:suspend-idle');
        if (result && result.state) state = result.state;
        showResult(place, resultText(result));
      } else if (action === 'lowOverhead') {
        const result = lowOverhead && typeof lowOverhead.set === 'function'
          ? await lowOverhead.set({ on: true })
          : await ipcRenderer.invoke('low-overhead:set', { on: true });
        if (result && result.ok === false) showResult(place, `低开销模式没打开：${result.error || result.message || '未知原因'}`);
        else if (result && result.partial) showResult(place, result.message || '低开销模式只部分生效');
        else showResult(place, '低开销模式已打开：闲着的会话会按上限自动休眠');
        await refresh();
      }
    } catch (error) {
      showResult(place, `操作失败：${error && error.message ? error.message : error}`);
    } finally {
      busy = false; paintAll();
    }
  }

  // 从设置或内存面板切了低开销模式：按钮立刻跟上，不等下一轮 60 秒巡检（R59 审查 P2）。
  lowOverhead?.onChange?.(mode => { if (state && mode) { state = { ...state, lowOverheadOn: mode.on === true }; paintAll(); } });

  ipcRenderer.on('memory-pressure:changed', (_event, next) => {
    if (!next) return;
    state = next;
    paintAll();
  });

  // 启动中心打开那一刻主动问一次（「新建会话前可用不足 4 GB」也在这里体现）；切换 AI 类型时重画（Lite 按钮跟着变）。
  const menu = doc.getElementById('new-session-menu');
  if (menu && typeof win?.MutationObserver === 'function') {
    let wasOpen = false;
    new win.MutationObserver(() => {
      const open = menu.style.display !== 'none' && !menu.hidden;
      if (open && !wasOpen) void refresh();
      // 启动中心关掉了：等选择的新建前预估按「取消」收尾，不留悬挂（审查 P1）。
      if (!open && wasOpen && pending) pending.cancel();
      wasOpen = open;
    }).observe(menu, { attributes: true, attributeFilter: ['style', 'hidden'] });
    menu.addEventListener('click', event => {
      if (event.target.closest('.new-session-option')) win.setTimeout(() => paint('launch'), 0);
    });
    menu.addEventListener('change', event => {
      if (event.target.matches('#new-session-run-mode, #new-session-workspace-guard-input, #new-session-lead')) {
        win.setTimeout(() => paint('launch'), 0);
      }
    });
  }

  // 新建会话前：问主进程要不要提示；要提示就在启动中心顶部就地给「休眠并新建 / 仍然新建 / 取消」，等用户选。
  // 返回 { proceed }：两个新建按钮都 proceed=true（「休眠并新建」先休眠完再返回）；取消 false。
  async function confirmBeforeCreate({ kind = '', runMode = '' } = {}) {
    let advice = null;
    try { advice = await ipcRenderer.invoke('memory-pressure:preflight', { kind, runMode }); } catch { advice = null; }
    const model = preflightModel(advice);
    const el = model && host('launch');
    if (!model || !el) return { proceed: true };
    if (pending) pending.cancel();
    return new Promise(resolve => {
      let settled = false;
      // 只清自己这一次：较早一次的「休眠并新建」晚到时，不能把新一次的选择条抹掉（审查 P1）。
      const done = result => {
        if (settled) return;
        settled = true;
        el.removeEventListener('click', onClick, true);
        if (pending === mine) { pending = null; paint('launch'); }
        resolve(result);
      };
      const mine = { resolve: done, cancel: () => done({ proceed: false }) };
      pending = mine;
      const draw = (note = '', disabled = false) => {
        const buttons = model.actions.map(a => `<button type="button" data-pf-action="${a.id}" class="${a.primary ? 'mp-primary' : ''}${a.quiet ? ' mp-quiet' : ''}"${disabled ? ' disabled' : ''}>${escapeHtml(a.label)}</button>`).join('');
        el.innerHTML = `<span class="mp-head">${escapeHtml(model.head)}</span><span class="mp-detail">${escapeHtml(note || model.detail)}</span><span class="mp-actions">${buttons}</span>`;
        el.hidden = false;
      };
      async function onClick(event) {
        const btn = event.target.closest('[data-pf-action]');
        if (!btn || btn.disabled) return;
        event.stopPropagation();
        const action = btn.dataset.pfAction;
        if (action === 'pf-cancel') return done({ proceed: false });
        if (action === 'pf-go') return done({ proceed: true });
        // 休眠并新建：按钮立刻变「休眠中…」，完成后接着新建；休眠失败也照样新建（不阻拦），结果写一行。
        draw(`正在休眠 ${model.suggest} 个闲置会话…`, true);
        let result = null;
        try { result = await ipcRenderer.invoke('memory-pressure:suspend-oldest', { count: model.suggest }); } catch (error) { result = { ok: false, error: error && error.message }; }
        done({ proceed: true, suspended: result && result.requested || 0 });
        showResult('launch', resultText(result));
      }
      el.addEventListener('click', onClick, true);
      draw();
      try { el.scrollIntoView({ block: 'nearest' }); } catch { /* 老环境没有 */ }
    });
  }

  void refresh();
  const api = { refresh, state: () => state, paint: paintAll, confirmBeforeCreate };
  if (win) win.__hubMemoryPressureBar = api;
  return api;
}

module.exports = {
  preflightModel, mountMemoryPressureBar, hintModel, resultText, MUTE_KEY };
