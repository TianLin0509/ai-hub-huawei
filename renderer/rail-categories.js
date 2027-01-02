'use strict';
// 左侧功能栏「大类 + 页内页签」（2026-12-24 选定 D 方案）。只换导航外壳：
//   左栏 6 个大类 + 底部头像；同一大类的功能是窗口顶部工具栏里的一排页签。
//   原来的入口按钮一个不动、只是收起来看不见，点大类和页签都是替用户点它，所以权限、红点、打开与收起仍归各页面自己管。
//   头像菜单里可以切回原来的侧栏；两套的顺序分开存，互不改写。
const { availableEntries } = require('./hub-layout');
const { resolveRailMode, writeRailMode, applyRailModeAttrs, hasDot, badgeOf, DOTS, COUNTS } = require('./rail-mode');
const i18n = require('../core/i18n');
const KEY = 'hub.railGroups.v1';
const OLD_ORDER_KEY = 'hub.navigationOrder.hw.v1';
const CATS = Object.freeze([
  { id: 'chat', name: '会话', en: 'Chats', icon: 'M4 5h16v11H10l-4 4v-4H4z', items: ['btn-home'] },
  // 年度徽章年末限定：作为独立高亮限定入口出现在侧栏，不收进助理大类；非季节自动隐藏
  { id: 'annual-badges', name: '徽章', en: 'Badge', seasonal: true, tag: '限定', enTag: 'Ltd', icon: 'M12 15a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8.5 14.2L7 21l5-2.6L17 21l-1.5-6.8M12 7.2l.8 1.6 1.8.2-1.3 1.2.3 1.8-1.6-.9-1.6.9.3-1.8-1.3-1.2 1.8-.2z', items: ['btn-annual-badges'] },
  { id: 'assistant', name: '助理', en: 'Assist', icon: 'M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9zM18.5 16v4M16.5 18h4', items: ['btn-company-assistant', 'btn-assistant'] },
  { id: 'avatar', name: '分身', en: 'Avatar', icon: 'M8 4h12v12H8zM4 8v12h12M14 9.2a1.6 1.6 0 1 0 0-.1M11 14c.5-2 5.5-2 6 0', items: ['btn-avatar'] },
  { id: 'office', name: '办公', en: 'Office', icon: 'M4 8h16v11H4zM9 8V5h6v3M4 13h16', items: ['btn-company-meeting', 'btn-company-ppt', 'btn-company-rooms', 'btn-file-library'] },
  { id: 'info', name: '信息', en: 'Info', icon: 'M4 14l3-9h10l3 9v5H4zM4 14h5l1 2h4l1-2h5', items: ['btn-company-attendance', 'btn-company-forum', 'btn-community', 'btn-welink-blackboard'] },
  // 清单里没写到的新入口也归这一类，免得以后加了功能却找不到。
  { id: 'ability', name: '能力', en: 'Tools', icon: 'M13 3L5 13.5h6L10 21l8-10.5h-6z', items: ['btn-rules', 'btn-rail-capabilities', 'btn-rail-memo', 'btn-skill-plaza', 'btn-web-workspace', 'btn-team', 'btn-teammates', 'btn-weclaw', 'btn-qingzhou'], rest: true },
]);
const ME = Object.freeze(['btn-profile', 'btn-rail-accounts']);
const SKIP = new Set(['btn-hub-more', 'btn-rail-group-rules', 'btn-desktop-organizer', ...ME]);
const svg = path => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

function readState(storage) {
  let v = null;
  try { v = JSON.parse(storage?.getItem(KEY)); } catch { /* 坏记录按没有处理 */ }
  const ids = a => (Array.isArray(a) ? a.filter(x => typeof x === 'string') : []);
  const resolved = resolveRailMode(storage);
  const classic = resolved.mode !== 'groups';
  if (v && typeof v === 'object') return { classic, last: v.last && typeof v.last === 'object' ? { ...v.last } : {}, order: ids(v.order), told: true };
  // 第一次切进 6 大类：把老用户长按排过的顺序抄一份当页签顺序，原来那份不动。
  let order = [];
  try { order = ids(JSON.parse(storage?.getItem(OLD_ORDER_KEY))); } catch { /* 没排过 */ }
  return { classic, last: {}, order, told: true };
}
// 排过的在前、按排的顺序；没排过的保持默认次序跟在后面。规则组排过就带着组里几项一起走。
function sortItems(items, order) {
  const rank = id => { const i = order.indexOf(id); return i >= 0 ? i : ['btn-rules', 'btn-rail-capabilities', 'btn-rail-memo'].includes(id) ? order.indexOf('btn-rail-group-rules') : -1; };
  return items.map((id, i) => ({ id, i, r: rank(id) })).sort((a, b) => (a.r < 0) - (b.r < 0) || a.r - b.r || a.i - b.i).map(x => x.id);
}

function installRailCategories(doc = globalThis.document, { target = require('../core/distribution').target } = {}) {
  const rail = doc?.getElementById('scene-rail'), bar = doc?.getElementById('app-toolbar'), list = rail?.querySelector('.rail-navigation');
  if (target !== 'company' || !list || !bar || doc.getElementById('rail-cats')) return null;
  const win = doc.defaultView, root = doc.documentElement;
  let storage; try { storage = win.localStorage; } catch { /* 存不了就只在本窗口生效 */ }
  const state = readState(storage);
  const save = () => {
    try {
      let prev = null;
      try { prev = JSON.parse(storage.getItem(KEY)); } catch {}
      // 不把从当前模式推导出的 classic 写回旧键，避免覆盖旧状态或误导迁移判据；原记录已有布尔值时原样保留。
      const out = { last: state.last, order: state.order, told: state.told };
      if (prev && typeof prev === 'object' && typeof prev.classic === 'boolean') out.classic = prev.classic;
      storage.setItem(KEY, JSON.stringify(out));
    } catch { /* 同上 */ }
  };
  const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const nav = el('div', 'rail-cats'); nav.id = 'rail-cats';
  const me = el('button', 'rail-cat rail-me'); me.type = 'button'; me.id = 'rail-me';
  me.dataset.hubTipFocus = 'keyboard'; me.setAttribute('data-i18n-skip', ''); me.setAttribute('aria-haspopup', 'menu'); me.setAttribute('aria-expanded', 'false');
  const tabs = el('div', 'cat-tabs'); tabs.id = 'cat-tabs'; tabs.setAttribute('role', 'tablist'); tabs.hidden = true;
  list.before(nav); rail.append(me);
  (doc.getElementById('toolbar-crumb') || bar.firstChild).before(tabs);

  let current = 'btn-home', groups = [], menu = null, queued = false;
  const button = id => doc.getElementById(id);
  const labelOf = b => (b.id === 'btn-team' ? i18n.t('私人团队') : b.id === 'btn-weclaw' && i18n.isEnglish() ? 'WeClaw' : (b.querySelector('.btn-label')?.textContent || b.getAttribute('aria-label') || '').trim());
  // 大类名在窄栏里只放得下短词，英文单独给，不走词典。
  const catName = g => (i18n.isEnglish() ? g.en : g.name);
  // 悬停说明沿用原按钮的：它自己的 title，加功能大全里那句「什么时候用」。
  let whens = null;
  const whenOf = b => {
    if (!whens) { try { const f = require('./feature-search'); whens = require('./feature-guide').hoverTargets(f.loadFeatureIndex().filter(i => i.when)); } catch { whens = new Map(); } }
    const w = whens.get('#' + b.id); return w ? i18n.t(w) : '';
  };
  // 去掉原按钮说明后面那句「长按调整顺序」（中英文都有）：这里是拖页签，照抄会说错。
  const HOLD = / · (?:长按调整顺序|Hold to reorder)/g;
  const titleOf = b => (b.getAttribute('title') || b.getAttribute('data-hub-tip') || labelOf(b)).replace(HOLD, '').split('\n').filter(x => !/什么时候用|When to use/i.test(x)).map(x => i18n.t(x)).join('\n');
  const tipOf = b => [titleOf(b), ...badgeOf([b]).notes, whenOf(b) && i18n.t('什么时候用：') + whenOf(b)].filter(Boolean).join('\n');
  // 悬停卡开着时文字挪在 data-hub-tip 上，这时改 title 会多冒出一张系统提示。
  const setTip = (n, v) => { const k = n.hasAttribute('data-hub-tip') && !n.hasAttribute('title') ? 'data-hub-tip' : 'title'; if (n.getAttribute(k) !== v) n.setAttribute(k, v); };
  const setBadge = (n, b) => {
    n.classList.toggle('dot', b.on);
    const i = n.querySelector('.cat-dot'), cls = 'cat-dot' + (b.tone ? ' ' + b.tone : '') + (b.text ? ' num' : '');
    if (i.className !== cls) i.className = cls; if (i.textContent !== b.text) i.textContent = b.text;
  };
  function collect() {
    const known = new Set(CATS.flatMap(c => c.items));
    const rest = [...list.querySelectorAll('.btn-shell-nav[id]')].map(b => b.id).filter(id => !known.has(id) && !SKIP.has(id));
    return CATS.map(c => {
      const ids = sortItems([...c.items, ...(c.rest ? rest : [])], state.order);
      if (c.id === 'chat' && root.dataset.paperPage && button('paper-sessions')) ids.push('paper-sessions');
      return { ...c, buttons: availableEntries(doc, ids.map(button).filter(Boolean)) };
    }).filter(c => c.buttons.length);
  }
  // 有的入口再点一次会把页面关掉，所以已经开着的不再点；刚点过、页面还没来得及打开的一秒内也不重复点。
  // 选中了却没真打开（比如页面加载失败）的，要能再点一次重试。
  let clickedAt = 0;
  const settled = id => id === current
    && (id !== 'btn-web-workspace' || !!doc.body?.classList?.contains('web-workspace-page-open'))
    && (!!button(id)?.classList.contains('cw-current') || win.Date.now() - clickedAt < 1000);
  const go = id => { const b = button(id); if (b && (id === 'btn-home' || !settled(id))) { clickedAt = win.Date.now(); mark(id); b.click(); } };
  const catIdFor = id => {
    const hit = groups.find(g => g.buttons.some(b => b.id === id));
    if (hit) return hit.id;
    const direct = CATS.find(c => c.items.includes(id));
    if (direct) return direct.id;
    return !SKIP.has(id) ? (CATS.find(c => c.rest)?.id || '') : '';
  };
  // 先把选中态画上，再等页面打开：点下去立刻有反应。非分组模式只记当前页，不重绘隐藏的六大类 DOM。
  function mark(id) {
    current = id;
    const catId = catIdFor(id);
    if (catId && state.last[catId] !== id) { state.last[catId] = id; save(); }
    if (state.classic) return;
    paint();
  }
  // 只改有变化的地方，不重建节点：切页签时焦点和悬停都不丢。
  function sync(box, wanted, make, update) {
    const have = new Map([...box.children].map(n => [n.dataset.key, n]));
    wanted.forEach((w, i) => {
      let n = have.get(w.key); have.delete(w.key);
      if (!n) { n = make(w); n.dataset.key = w.key; }
      if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null);
      update(n, w);
    });
    for (const n of have.values()) n.remove();
  }
  const set = (n, k, v) => { if (n.getAttribute(k) !== v) n.setAttribute(k, v); };
  function paint() {
    const active = groups.find(g => g.buttons.some(b => b.id === current));
    sync(nav, groups.map(g => ({ key: g.id, g })), ({ g }) => {
      const b = el('button', g.seasonal ? 'rail-cat rail-cat-seasonal' : 'rail-cat'); b.type = 'button'; b.setAttribute('data-i18n-skip', ''); b.dataset.hubTipFocus = 'keyboard';
      if (g.seasonal) b.dataset.seasonal = '1';
      b.innerHTML = svg(g.icon); b.append(el('span', 'rail-cat-name'), ...(g.seasonal ? [el('em', 'rail-cat-tag', g.tag || '限定')] : []), el('i', 'cat-dot'));
      return b;
    }, (n, { g }) => {
      const on = g === active, badge = badgeOf(g.buttons);
      n.classList.toggle('on', on); set(n, 'aria-current', on ? 'true' : 'false'); setBadge(n, badge);
      const name = n.querySelector('.rail-cat-name'), shown = catName(g), en = i18n.isEnglish();
      if (name.textContent !== shown) name.textContent = shown;
      if (g.seasonal) {
        const srcBtn = g.buttons[0], busy = !!srcBtn?.classList.contains('ab-busy');
        const rawTag = srcBtn?.querySelector('.ab-nav-tag')?.textContent?.trim() || '';
        const tagEl = n.querySelector('.rail-cat-tag');
        n.classList.toggle('busy', busy);
        const tagText = en ? (busy ? (/^\d+\/\d+$/.test(rawTag) ? rawTag : 'Run') : (g.enTag || 'Ltd')) : (rawTag || g.tag || '限定');
        if (tagEl && tagEl.textContent !== tagText) tagEl.textContent = tagText;
      }
      const more = badge.on && badge.tone !== 'busy' ? i18n.t(' · 有新消息或需要处理') : '';
      // 一类只有一页：就是原按钮那张卡。有几页：每页一行，写它什么时候用，没有这句的写原来的说明。
      const seasonalTip = g.seasonal && en ? 'Annual Badges · Year-end limited edition' : '';
      setTip(n, seasonalTip || (g.buttons.length === 1 ? tipOf(g.buttons[0]) : [`${shown} · ${i18n.t('什么时候用')}${more}`,
        ...g.buttons.map(b => `${labelOf(b)}${en ? ': ' : '：'}${whenOf(b) || titleOf(b).split('\n')[0].split(' · ').slice(1).join(' · ') || labelOf(b)}`)].join('\n')));
    });
    const many = !!active && active.buttons.length > 1;
    if (tabs.hidden === many) tabs.hidden = !many;
    root.toggleAttribute('data-cat-tabs', many && !state.classic);
    if (many) { set(tabs, 'aria-label', catName(active)); tabs.classList.toggle('dense', i18n.isEnglish()); };
    sync(tabs, many ? active.buttons.map(b => ({ key: b.id, b })) : [], ({ b }) => {
      const t = el('button', 'cat-tab'); t.type = 'button'; t.draggable = true; t.setAttribute('role', 'tab'); t.setAttribute('data-i18n-skip', '');
      t.dataset.hubTipFocus = 'keyboard'; t.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight');
      t.append(el('span', 'cat-tab-name', labelOf(b)));
      t.append(el('i', 'cat-dot'));
      return t;
    }, (n, { b }) => {
      const on = b.id === current;
      n.classList.toggle('on', on); set(n, 'aria-selected', String(on)); set(n, 'tabindex', on ? '0' : '-1');
      setBadge(n, badgeOf([b]));
      const name = n.querySelector('.cat-tab-name'), label = labelOf(b);
      if (name.textContent !== label) name.textContent = label;
      setTip(n, tipOf(b));
    });
    const avatar = button('btn-profile')?.querySelector('[data-slot="avatar"]')?.innerHTML || '<span>我</span>';
    if (me.dataset.src !== avatar) { me.dataset.src = avatar; me.innerHTML = '<span class="rail-me-face">' + avatar + '</span><i class="cat-dot"></i>'; }
    me.classList.toggle('on', ME.includes(current));
    const mine = ME.map(button).filter(Boolean);
    setBadge(me, badgeOf([...mine, button('btn-options')].filter(Boolean)));
    setTip(me, [i18n.t('个人主页、Token、主题、设置'), ...mine.map(b => titleOf(b).split('\n')[0]), ...badgeOf(mine).notes].join('\n'));
  }
  const refresh = () => { queued = false; if (state.classic) return; groups = collect(); paint(); };
  const schedule = () => { if (state.classic || queued) return; queued = true; win.requestAnimationFrame(refresh); };

  nav.addEventListener('click', event => {
    const cat = groups.find(g => g.id === event.target.closest('.rail-cat')?.dataset.key);
    if (!cat) return;
    // 各页面都在监听「点了左栏别的按钮就收起自己」。这一下不能冒上去，否则刚打开的页面又被它关掉。
    event.stopPropagation(); closeMenu();
    if (cat.id === 'chat' && cat.buttons.some(b => b.id === 'paper-sessions')) { go('paper-sessions'); return; }
    if (cat.id !== 'chat' && cat.buttons.some(b => b.id === current)) { go(current); return; }
    go((cat.buttons.find(b => b.id === state.last[cat.id]) || cat.buttons[0]).id);
  });
  tabs.addEventListener('click', event => { const t = event.target.closest('.cat-tab'); if (t) { closeMenu(); go(t.dataset.key); } });
  tabs.addEventListener('keydown', event => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key], all = [...tabs.children], at = all.indexOf(event.target.closest('.cat-tab'));
    if (!step || at < 0) return;
    event.preventDefault();
    if (event.altKey) { const to = at + step; if (all[to]) { move(all[at].dataset.key, all[to].dataset.key); [...tabs.children].find(n => n === all[at])?.focus(); } return; }
    const next = all[(at + step + all.length) % all.length]; next.focus(); go(next.dataset.key); keepFocus(next);
  });
  // 有的页面一打开就把光标放进自己的输入框（如文件库）。用方向键切页签时焦点留在页签上，好接着切；用户自己再按键或点鼠标就不管了。
  let release = null;
  function keepFocus(node) {
    release?.();
    const back = event => { if (!tabs.contains(event.target) && node.isConnected) node.focus({ preventScroll: true }); };
    const off = () => { win.clearTimeout(timer); doc.removeEventListener('focusin', back, true); doc.removeEventListener('keydown', off, true); doc.removeEventListener('pointerdown', off, true); release = null; };
    const timer = win.setTimeout(off, 1000); release = off;
    doc.addEventListener('focusin', back, true); doc.addEventListener('keydown', off, true); doc.addEventListener('pointerdown', off, true);
  }
  // 把一个页签挪到另一个的位置，拖动和 Alt+左右方向键共用（原来的侧栏是 Alt+上下）。
  function move(key, over) {
    const ids = [...tabs.children].map(n => n.dataset.key), from = ids.indexOf(key), to = ids.indexOf(over);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    state.order = [...state.order.filter(id => !ids.includes(id)), ...ids]; save(); refresh();
  }
  // 拖页签换位置（原来左栏的长按排序在新侧栏里对应这个），只写自己的顺序。
  let drag = '';
  tabs.addEventListener('dragstart', event => { drag = event.target.closest?.('.cat-tab')?.dataset.key || ''; event.dataTransfer.effectAllowed = 'move'; });
  tabs.addEventListener('dragover', event => { if (drag) event.preventDefault(); });
  tabs.addEventListener('dragend', () => { drag = ''; });
  tabs.addEventListener('drop', event => {
    const over = event.target.closest('.cat-tab');
    if (!drag || !over || over.dataset.key === drag) return;
    event.preventDefault();
    move(drag, over.dataset.key); drag = '';
  });

  function closeMenu(focus = false) {
    if (!menu) return;
    menu.remove(); menu = null; me.setAttribute('aria-expanded', 'false');
    doc.dispatchEvent(new win.Event('hub:rail-group-closed'));   // 自动收起的左栏等菜单关了再决定收不收
    if (focus) me.focus();
  }
  function openMenu() {
    menu = el('div', 'rail-me-menu'); menu.setAttribute('role', 'menu');
    const add = (key, name, run, from = null) => {
      const b = el('button', '', name); b.type = 'button'; b.dataset.key = key; b.setAttribute('role', 'menuitem'); b.append(el('i', 'cat-dot'));
      if (from) { b.title = tipOf(from); b.dataset.tipSide = 'right'; b.dataset.hubTipFocus = 'keyboard'; b.setAttribute('data-i18n-skip', ''); b.firstChild.data = i18n.t(name); setBadge(b, badgeOf([from])); }
      b.addEventListener('click', event => { event.stopPropagation(); closeMenu(); run(); }); menu.append(b);
    };
    const [profile] = availableEntries(doc, [button('btn-profile')]), [token] = availableEntries(doc, [button('btn-rail-accounts')]);
    if (profile) add('btn-profile', '个人主页', () => go('btn-profile'), profile);
    if (token) add('btn-rail-accounts', 'Token', () => go('btn-rail-accounts'), token);
    add('btn-theme', '主题', () => button('btn-theme')?.click(), button('btn-theme'));
    add('btn-options', '设置', () => button('options-settings')?.click(), button('btn-options'));
    menu.append(el('hr'));
    add('compact', '用回精简侧栏', () => switchMode('compact'));
    add('classic', '用回完整侧栏', () => switchMode('full'));
    menu.addEventListener('keydown', event => {
      const all = [...menu.querySelectorAll('button')], at = all.indexOf(doc.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
      if (to === undefined) return;
      event.preventDefault(); all[(to + all.length) % all.length].focus();
    });
    doc.body.append(menu);
    const r = me.getBoundingClientRect();
    menu.style.left = Math.round(r.right + 8) + 'px';
    menu.style.top = Math.max(8, Math.round(r.bottom - menu.offsetHeight)) + 'px';
    me.setAttribute('aria-expanded', 'true');
    menu.querySelector('button')?.focus();
  }
  me.addEventListener('click', event => { event.stopPropagation(); if (menu) closeMenu(); else openMenu(); });
  doc.addEventListener('pointerdown', event => { if (menu && !menu.contains(event.target) && !me.contains(event.target)) closeMenu(); }, true);
  doc.addEventListener('keydown', event => { if (menu && event.key === 'Escape') { event.stopPropagation(); closeMenu(true); } }, true);

  const watch = new win.MutationObserver(schedule);
  const tools = rail.querySelector('.rail-utilities');
  let watching = false;
  function setWatching(on) {
    if (on === watching) return;
    watching = on;
    if (!on) { watch.disconnect(); return; }
    watch.observe(list, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'style', 'class', 'title'] });
    if (tools) watch.observe(tools, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'title'] });
    watch.observe(root, { attributes: true, attributeFilter: ['data-of-nav-hidden', 'data-paper-page', 'data-hub-hidden-modules'] });
  }
  // 6 大类只作为「设置 → 界面与侧栏」中的单选可选项保留，不再默认开启、不再弹 403 提示、不再挂进旧菜单。
  // 非分组模式（精简/完整侧栏）下暂停观察与重绘，切回分组模式当帧立即完整重算。
  function apply() {
    if (state.classic) {
      delete root.dataset.railGroups;
      if (typeof root.removeAttribute === 'function') root.removeAttribute('data-cat-tabs');
      else root.toggleAttribute?.('data-cat-tabs', false);
      tabs.hidden = true;
      queued = false;
      setWatching(false);
      return;
    }
    applyRailModeAttrs(root, 'groups');
    setWatching(true);
    refresh();
  }
  function switchMode(nextMode) {
    closeMenu();
    if (win.__hubRailMode && typeof win.__hubRailMode.setMode === 'function') {
      win.__hubRailMode.setMode(nextMode);
      return;
    }
    state.classic = nextMode !== 'groups';
    state.told = true;
    try { writeRailMode(storage, nextMode, { told: true }); } catch {}
    apply();
    if (typeof win?.CustomEvent === 'function' && typeof doc.dispatchEvent === 'function') {
      doc.dispatchEvent(new win.CustomEvent('hub:rail-mode-changed', { detail: { mode: nextMode } }));
    }
  }
  function setClassic(on) {
    switchMode(on ? 'full' : 'groups');
  }

  doc.addEventListener('hub:rail-mode-changed', event => {
    const mode = event?.detail?.mode;
    if (!mode) return;
    const nextClassic = mode !== 'groups';
    if (state.classic !== nextClassic) {
      state.classic = nextClassic;
      closeMenu();
      apply();
    }
  });
  doc.addEventListener('hub:nav-current', event => { const id = event.detail || ''; if (id !== current) mark(id); });
  i18n.onLanguageChange(schedule);
  apply();
  return { setClassic, switchMode, refresh, state: () => ({ ...state, current }) };
}

module.exports = { installRailCategories, readState, sortItems, hasDot, badgeOf, CATS, KEY };
