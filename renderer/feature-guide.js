'use strict';
// 功能大全与「什么时候用」（2026-12-11，Issue #823 #805 #724 #729：功能都有，但不会用）。
// 数据来自功能索引 core/help-ask/feature-index.json 的 scene / when 字段（tools/help-manual/build-help-manual.js 的 GUIDE 表生成，
// 与说明书 2.7 同源），这里不另写一份。
// - 功能大全：设置菜单「📚 功能大全」、问问 Hub 顶部按钮打开；左侧按场景分页签（一个页签一屏），每项一句话 + 「去试试」，
//   「去试试」走功能搜索同一套直达步骤（renderer/feature-search.js 的 runFeature），这个版本没有的入口不列。
// - 悬停提示：左侧导航和设置菜单的按钮，悬停卡里多一行「什么时候用：…」（全局悬停卡 renderer/hub-tooltip.js 把它排成两列），不占界面位置。
const search = require('./feature-search.js');

const SCENE_HINT = {
  '开始用 AI': '会话、群聊、登录和让 AI 更懂你的设置',
  '办公助手': '消息、会议、PPT、会议室、考勤这些公司日常',
  '提醒与桌面': '答完了、该开会了，怎么提醒你',
  '社区、个人与 Beta': '看同事怎么用、看自己用了多少、试试新功能',
  '设置与外观': '皮肤、开关、让电脑不卡',
  '更新、反馈与帮助': '升级、回退、反馈和找功能',
};
const WHEN_LABEL = '什么时候用：';

function guideItems(items = search.loadFeatureIndex()) {
  return items.filter(i => i.scene && i.when);
}

function scenesOf(items) {
  // 场景顺序与说明书 2.7 一致（SCENE_HINT 的顺序 = 生成器 GUIDE_SCENES），新场景排在后面。
  const order = Object.keys(SCENE_HINT).filter(s => items.some(i => i.scene === s));
  for (const i of items) if (!order.includes(i.scene)) order.push(i.scene);
  return order.map(scene => ({ scene, items: items.filter(i => i.scene === scene) }));
}

// 悬停提示要挂到哪个按钮：只给「点一下就到」的入口（左侧导航 #btn-…、设置菜单 #options-…）。
function hoverTargets(items) {
  const map = new Map();
  for (const i of items) {
    const first = i.steps && i.steps[0];
    if (!first || !first.click || (i.steps.length > 1) || !/^#(btn|options)-[\w-]+$/.test(first.click)) continue;
    if (!map.has(first.click)) map.set(first.click, i.when);
  }
  return map;
}

// 已带「什么时候用」？英文界面会把它连同冒号一起改写（全角「：」变半角、或译成 When to use），都要认（审查 P1-6）。
const HAS_WHEN = /什么时候用\s*[：:]|When to use\s*:/i;
function withWhen(title, when) {
  const base = String(title || '').trim();
  if (HAS_WHEN.test(base)) return base;
  return base ? `${base}\n${WHEN_LABEL}${when}` : `${WHEN_LABEL}${when}`;
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const STYLE = `
dialog.app-update-dialog.feature-guide-dialog { width: min(900px, calc(100vw - 48px)); }
.feature-guide-dialog .fg-body { display: grid; grid-template-columns: 188px 1fr; gap: 0 18px; padding-bottom: 16px; min-height: 420px; }
.feature-guide-dialog .fg-tabs { display: flex; flex-direction: column; gap: 2px; padding-top: 6px; border-right: 1px solid var(--border-subtle); padding-right: 10px; }
.feature-guide-dialog .fg-tab { text-align: left; padding: 8px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--fg-strong); font: inherit; font-size: 13px; cursor: pointer; }
.feature-guide-dialog .fg-tab small { display: block; margin-top: 2px; font-size: 11.5px; color: var(--fg-muted); line-height: 1.35; }
.feature-guide-dialog .fg-tab:hover { background: var(--surface-canvas); }
.feature-guide-dialog .fg-tab[aria-selected="true"] { background: rgba(var(--rgb-info), .12); }
.feature-guide-dialog .fg-list { margin: 0; padding: 6px 0 0; list-style: none; min-width: 0; }
.feature-guide-dialog .fg-item { display: flex; align-items: center; gap: 12px; padding: 8px 2px; border-top: 1px solid var(--border-subtle); }
.feature-guide-dialog .fg-item:first-child { border-top: 0; }
.feature-guide-dialog .fg-main { flex: 1; min-width: 0; }
.feature-guide-dialog .fg-name { font-size: 13.5px; font-weight: 600; color: var(--fg-strong); }
.feature-guide-dialog .fg-where { margin-left: 8px; font-size: 11.5px; font-weight: 400; color: var(--fg-muted); }
.feature-guide-dialog .fg-when { margin-top: 2px; font-size: 12.5px; color: var(--fg-muted); line-height: 1.45; }
.feature-guide-dialog .fg-go { flex: none; height: 28px; padding: 0 12px; font-size: 12.5px; }
.feature-guide-dialog .fg-off { font-size: 11.5px; color: var(--fg-muted); margin-right: 4px; }
:root[data-hw-shell] .feature-guide-dialog .fg-tabs, :root[data-hw-shell] .feature-guide-dialog .fg-item { border-color: var(--hw-line); }
:root[data-hw-shell] .feature-guide-dialog .fg-tab, :root[data-hw-shell] .feature-guide-dialog .fg-name { color: var(--hw-text-1); }
:root[data-hw-shell] .feature-guide-dialog .fg-tab small, :root[data-hw-shell] .feature-guide-dialog .fg-where,
:root[data-hw-shell] .feature-guide-dialog .fg-when, :root[data-hw-shell] .feature-guide-dialog .fg-off { color: var(--hw-text-2); }`;

function mount({ document: doc, window: win, showMessage, items: given } = {}) {
  if (!doc || doc.getElementById('options-feature-guide')) return null;
  const index = () => given || search.loadFeatureIndex();
  const all = () => guideItems(index());
  let dialog = null;
  let current = null;
  let returnFocus = null;

  function paintList(list, scene) {
    const rows = search.availableResults(doc, win, all().filter(i => i.scene === scene));
    list.innerHTML = rows.map((r, n) => `<li class="fg-item"><div class="fg-main"><div class="fg-name">${esc(search.displayName(doc, r.item))}<span class="fg-where">${esc(r.item.where)}</span></div>`
      + `<div class="fg-when">${esc(r.item.when)}</div></div>`
      + `${r.mode === 'enable' ? '<span class="fg-off">还没开启</span>' : ''}<button type="button" class="au-btn fg-go" data-fg-go="${n}">${r.mode === 'enable' ? '去开启' : '去试试'}</button></li>`).join('');
    list._rows = rows;
  }

  function open(scene) {
    // 已开着就关（菜单再点一次 = 收起）。刚关上、close 事件还没处理完的那一瞬不算开着，直接清掉重开，
    // 免得「关了马上再点」被当成第二次关闭而没反应。
    if (dialog && dialog.open) { dialog.close(); return; }
    if (dialog) { dialog.remove(); dialog = null; }
    if (!doc.getElementById('feature-guide-style')) {
      const style = doc.createElement('style'); style.id = 'feature-guide-style'; style.textContent = STYLE; doc.head.appendChild(style);
    }
    const groups = scenesOf(all()).filter(g => search.availableResults(doc, win, g.items).length);
    if (!groups.length) { showMessage?.('功能大全还没有内容，可以先在设置里搜，或者点底栏「问问 Hub」直接问'); return; }
    current = groups.some(g => g.scene === scene) ? scene : (groups.some(g => g.scene === current) ? current : groups[0].scene);
    dialog = doc.createElement('dialog');
    dialog.className = 'app-update-dialog feature-guide-dialog';
    dialog.setAttribute('aria-label', '功能大全');
    // 模态：全局快捷键（Ctrl+K、Ctrl+W…）在它打开时不穿透到背后（renderer/modal-layer-guard.js 认 aria-modal，审查 P1-5）。
    dialog.setAttribute('aria-modal', 'true');
    returnFocus = doc.activeElement;
    dialog.innerHTML = '<div class="au-head"><div class="au-title"><strong>功能大全</strong><span>按场景找功能，点「去试试」直接跳过去；按钮上停一下鼠标也能看到「什么时候用」</span></div>'
      + '<button type="button" class="au-close" data-fg="close" aria-label="关闭">×</button></div>'
      + '<div class="au-body fg-body"><div class="fg-tabs" role="tablist">'
      + groups.map(g => `<button type="button" class="fg-tab" role="tab" data-fg-scene="${esc(g.scene)}" aria-selected="${g.scene === current}">${esc(g.scene)}<small>${esc(SCENE_HINT[g.scene] || '')}</small></button>`).join('')
      + '</div><ul class="fg-list" role="tabpanel"></ul></div>';
    const list = dialog.querySelector('.fg-list');
    paintList(list, current);
    dialog.addEventListener('click', event => {
      if (event.target === dialog || event.target.closest('[data-fg="close"]')) { dialog.close(); return; }
      const tab = event.target.closest('[data-fg-scene]');
      if (tab) {
        current = tab.dataset.fgScene;
        dialog.querySelectorAll('.fg-tab').forEach(t => t.setAttribute('aria-selected', String(t === tab)));
        paintList(list, current);
        return;
      }
      const go = event.target.closest('[data-fg-go]');
      if (go) {
        const row = list._rows && list._rows[Number(go.dataset.fgGo)];
        if (!row) return;
        go.disabled = true; go.textContent = '正在打开…';
        returnFocus = null;
        dialog.close();
        void search.runFeature(row.item, { document: doc, window: win, showMessage });
      }
    });
    // Esc 只关功能大全，不冒泡去关背后的账号页、设置弹窗（审查 P1-5）；原生 <dialog> 照常处理 Esc。
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
    const self = dialog;
    dialog.addEventListener('close', () => {
      self.remove();
      // 关了马上重开时，旧弹窗的 close 事件会晚一拍到：只清理它自己，不动新弹窗（2026-12-12 审查 P1-3）。
      if (dialog !== self) return;
      dialog = null;
      // 取消关闭（Esc、×）时把焦点还给打开前的位置；点「去试试」时焦点交给跳转目标。
      if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') { try { returnFocus.focus({ preventScroll: true }); } catch (_) { /* 已不可聚焦 */ } }
      returnFocus = null;
    });
    doc.body.appendChild(dialog);
    dialog.showModal();
  }

  // 设置菜单入口：放在「快捷键」后面（没有就跟在一键反馈后面）。
  const menu = doc.getElementById('options-menu');
  if (menu) {
    const item = doc.createElement('div');
    item.className = 'options-item'; item.id = 'options-feature-guide'; item.textContent = '📚 功能大全';
    item.addEventListener('click', () => { menu.style.display = 'none'; open(); });
    const after = doc.getElementById('options-shortcuts') || doc.getElementById('options-feedback');
    if (after && after.parentElement === menu) after.after(item); else menu.appendChild(item);
  }

  // 悬停提示：在全局悬停卡（document 捕获阶段）之前，从 window 捕获阶段把「什么时候用」补进 title。
  // 按钮的 title 可能被各自模块重写，所以每次悬停都看一眼，已有就不再加。
  // 悬停提示用整份索引里带「什么时候用」的项（含只悬停不进大全的，如「功能大全」「设置」按钮）。
  const targets = hoverTargets(index().filter(i => i.when));
  for (const [sel, when] of [...targets]) {
    if (sel.startsWith('#options-')) targets.set('[data-setting-action="' + sel.slice(1) + '"]', when);
  }
  const selector = [...targets.keys()].join(',');
  if (selector && win && win.addEventListener) {
    win.addEventListener('mouseover', event => {
      const el = event.target && event.target.closest ? event.target.closest(selector) : null;
      if (!el) return;
      let when = null;
      for (const [sel, w] of targets) if (el.matches(sel)) { when = w; break; }
      if (!when) return;
      // 设置菜单是屏幕中间的竖排列表：卡片放右边，不压住下面的菜单项（审查 P1-3）。
      if (el.closest('#options-menu') && !el.dataset.tipSide) el.dataset.tipSide = 'right';
      const tipped = el.getAttribute('data-hub-tip');
      if (tipped != null && !el.hasAttribute('title')) { if (!HAS_WHEN.test(tipped)) el.setAttribute('data-hub-tip', withWhen(tipped, when)); return; }
      // 本来没有 title 的菜单项（如「检查更新 · 当前 v…」）每次按当前文字重拼，不把第一次悬停时的文字固化下来（审查 P2）。
      if (!el.hasAttribute('title')) el.dataset.fgAutoTip = '1';
      const base = el.dataset.fgAutoTip === '1' ? el.textContent.replace(/\s+/g, ' ').trim() : el.getAttribute('title');
      const next = withWhen(base, when);
      if (next !== el.getAttribute('title')) el.setAttribute('title', next);
    }, true);
  }
  return { open, hoverTargets: () => targets };
}

// 场景顺序（与生成器 GUIDE_SCENES 一致，生成时校验）。
const SCENES = Object.keys(SCENE_HINT);

module.exports = { guideItems, scenesOf, hoverTargets, withWhen, mount, WHEN_LABEL, SCENES, HAS_WHEN };
