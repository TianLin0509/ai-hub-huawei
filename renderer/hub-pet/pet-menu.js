'use strict';
// 桌宠右键菜单的渲染端（2026-10-17，替换系统原生菜单）。内容由主进程推来（hub-pet-menu:state），
// 点了什么回报给主进程（hub-pet-menu:act），由主进程执行并决定是否关菜单。
(function () {
  const api = window.hubPetMenu;
  const $ = id => document.getElementById(id);
  const card = $('card');
  // 线性小图标（16px，描边 1.6），不用表情符号和彩色图标，免得喧宾夺主。
  const P = {
    calendar: '<rect x="3" y="4.5" width="14" height="12" rx="2"/><path d="M3 8.5h14M7 2.8v3.4M13 2.8v3.4"/>',
    prep: '<path d="M6 3.5h8a1.5 1.5 0 0 1 1.5 1.5v11A1.5 1.5 0 0 1 14 17.5H6A1.5 1.5 0 0 1 4.5 16V5A1.5 1.5 0 0 1 6 3.5z"/><path d="M7.5 8h5M7.5 11h5M7.5 14h3"/>',
    reply: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5z"/>',
    group: '<circle cx="7.5" cy="7.5" r="2.5"/><circle cx="13.5" cy="8.5" r="2"/><path d="M3 16c.6-2.6 2.4-4 4.5-4s3.9 1.4 4.5 4M12 12.3c2-.3 3.8.9 4.5 3.2"/>',
    mail: '<rect x="3" y="5" width="14" height="10.5" rx="1.8"/><path d="M3.5 6l6.5 5 6.5-5"/>',
    report: '<path d="M5 3.5h7l3.5 3.5v9.5A1.5 1.5 0 0 1 14 18H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5z"/><path d="M12 3.5V7h3.5M7 11.5h6M7 14.5h4"/>',
    moon: '<path d="M15.5 12.5A6 6 0 0 1 7.5 4.5a6 6 0 1 0 8 8z"/>',
    mute: '<path d="M4 8v4h3l4 3.5v-11L7 8z"/><path d="M14 8l3.5 4M17.5 8L14 12"/>',
    gear: '<circle cx="10" cy="10" r="2.6"/><path d="M10 2.8v2M10 15.2v2M2.8 10h2M15.2 10h2M4.9 4.9l1.4 1.4M13.7 13.7l1.4 1.4M4.9 15.1l1.4-1.4M13.7 6.3l1.4-1.4"/>',
    hide: '<path d="M3 10s2.6-5 7-5 7 5 7 5-2.6 5-7 5-7-5-7-5z"/><path d="M4 16L16 4"/>',
    // 2026-11-09 快捷入口：问助理、没看的通知、会议室
    ask: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5z"/><path d="M8.2 7.4a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1M10 12.2v.1"/>',
    inbox: '<path d="M3.5 11.5l2-6.5h9l2 6.5V15a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15z"/><path d="M3.5 11.5h4l1 2h3l1-2h4"/>',
    heart: '<path d="M10 16.5S3.5 12.6 3.5 8.2A3.4 3.4 0 0 1 10 6.6a3.4 3.4 0 0 1 6.5 1.6c0 4.4-6.5 8.300-6.5 8.300z"/>',
    // 2026-11-26 待办：添加待办、打开待办
    plus: '<path d="M10 4.5v11M4.5 10h11"/>',
    alarm: '<circle cx="10" cy="11" r="5.8"/><path d="M10 8v3.2l2 1.3M4 4.2 6 2.8M16 4.2 14 2.8"/>',
    // 2026-12-05 专注 25 分钟：小沙漏
    timer: '<path d="M6 3.5h8M6 16.5h8"/><path d="M7 3.5c0 3 6 3.5 6 6.5s-6 3.5-6 6.5M13 3.5c0 3-6 3.5-6 6.5s6 3.5 6 6.5"/>',
    // 2026-12-05 轻音效（#162）：小喇叭
    sound: '<path d="M4 8v4h3l4 3.5v-11L7 8z"/><path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.5 5.5a6.3 6.3 0 0 1 0 9"/>',
    pin: '<path d="M7.5 3.5h5l-.8 5 2.8 2.5H5.5l2.8-2.5z"/><path d="M10 11v5.5"/>',
    check: '<rect x="3.5" y="3.5" width="13" height="13" rx="2.5"/><path d="M7 10.2l2.1 2.1L13.3 8"/>',
    // 2026-12-05 今日小结（G10）：三根小柱
    recap: '<path d="M4 16.5h12"/><path d="M6.5 13.5v-3M10 13.5V6.5M13.5 13.5v-5"/>',
    room: '<path d="M4 17V4.5A1.5 1.5 0 0 1 5.5 3h9A1.5 1.5 0 0 1 16 4.5V17M2.5 17h15"/><path d="M8 17v-3.5h4V17M7 6.5h1.5M11.5 6.5H13M7 9.5h1.5M11.5 9.5H13"/>',
    // 2026-12-10 压缩后的二级菜单入口：让助理帮我（小星光）、说话（气泡）、恢复自动识别（循环箭头）、勾选、自动状态
    spark: '<path d="M10 3v3M10 14v3M3 10h3M14 10h3M5.2 5.2l2 2M12.8 12.8l2 2M5.2 14.8l2-2M12.8 7.2l2-2"/>',
    talk: '<path d="M4 6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H9l-3.5 3v-3H6a2 2 0 0 1-2-2z"/><path d="M7.5 8.5h.01M10 8.5h.01M12.5 8.5h.01"/>',
    auto: '<path d="M15.5 8A6 6 0 0 0 4.6 7M4.5 12a6 6 0 0 0 10.9 1"/><path d="M15.8 4.5V8h-3.5M4.2 15.5V12h3.5"/>',
    tick: '<path d="M5 10.5l3.2 3.2L15 6.8"/>',
    live: '<circle cx="10" cy="10" r="2.2"/><path d="M6.2 13.8a5.4 5.4 0 0 1 0-7.6M13.8 6.2a5.4 5.4 0 0 1 0 7.6"/>',
  };
  const ACTION_ICON = { 'meetings-today': 'calendar', 'meeting-prep': 'prep', 'awaiting-reply': 'reply', 'group-summary': 'group', 'mail-triage': 'mail', 'weekly-report': 'report' };
  const svg = name => '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + (P[name] || '') + '</svg>';
  document.querySelectorAll('[data-i]').forEach(el => { el.innerHTML = svg(el.getAttribute('data-i')); });
  document.querySelectorAll('.arrow').forEach(el => { el.innerHTML = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5.5l4.5 4.5L8 14.5"/></svg>'; });

  let state = null;
  // 二级菜单（2026-12-10）：同一窗口里的浮层。flySide 由主进程按屏幕边缘决定；openFly 是当前开着的那个。
  let flySide = 'right';
  let cardLeft = 0;
  let openFly = null;
  let closeTimer = null;   // 鼠标从入口滑到别的行时的小缓冲（斜着划向二级菜单不误关）；菜单收起时清掉，关着时不留定时器

  function button(cls, html, onClick, attrs = {}) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.innerHTML = html;
    for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
    b.addEventListener('click', onClick);
    return b;
  }
  const text = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const propImg = img => '../assets/community/props/' + img + '.webp';
  const setHint = (el, value, accent) => { el.textContent = value || ''; el.classList.toggle('accent', !!(value && accent)); };

  // 「说话」行右侧：正开着的临时开关一眼看到（专注剩几分、安静到几点、今天别说话、只在提醒时出现）。
  function talkHint(s) {
    if (s.focus) return s.focusLeft ? '专注中 剩 ' + s.focusLeft + ' 分' : '专注中';
    if (s.quietHour) return s.quietUntilText ? '安静到 ' + s.quietUntilText : '安静中';
    if (s.silentToday) return '今天别说话';
    if (s.noticeOnly) return '提醒时才出现';
    return '';
  }

  function renderQuick(s) {
    const quick = $('quick'); quick.textContent = '';
    const list = s.quick || [];
    const add = list.find(q => q.type === 'todo-add');
    for (const q of list) {
      if (q.type === 'todo-add' && list.some(x => x.type === 'todo')) continue;   // 并进「待办」那一行右边的 +
      const html = '<span class="ico">' + svg(q.icon || 'reply') + '</span><span class="txt">' + text(q.type === 'todo' && add ? '待办' : q.label) + '</span>' + (q.hint ? '<span class="hint">' + text(q.hint) + '</span>' : '');
      const b = button('item', html, () => api.act({ type: q.type, ...(q.page ? { page: q.page } : {}) }), { role: 'menuitem', 'data-k': 'q-' + q.type + (q.page || '') });
      if (q.type === 'todo' && add) {
        const wrap = document.createElement('div');
        wrap.className = 'pair';
        wrap.appendChild(b);
        wrap.appendChild(button('item mini', '<span class="ico">' + svg('plus') + '</span>', () => api.act({ type: 'todo-add' }),
          { role: 'menuitem', 'data-k': 'q-todo-add', title: add.label || '添加待办…', 'aria-label': add.label || '添加待办…' }));
        quick.appendChild(wrap);
      } else quick.appendChild(b);
    }
    $('quick-sep').hidden = !list.length;
  }

  function renderLive(s) {
    const live = s.liveStatus;
    const row = $('live-row');
    if (!(live && Array.isArray(live.items) && live.items.length)) { row.hidden = true; if (openFly === 'fly-live') closeFly(); return; }
    row.hidden = false;
    // 菜单 8 项以外的状态（广场手动选的「查资料」、自动识别的「搬砖中」等）由主进程带上名字（复审 P1-1）；「手动 / 自动」只看 manual。
    const cur = live.items.find(i => i.id === live.current) || (live.current && live.other ? { id: live.current, label: live.other.label, img: live.other.img || '' } : null);
    $('live-txt').textContent = cur ? '状态：' + cur.label : '状态：自动识别';
    setHint($('live-hint'), live.manual ? '手动' : cur ? '自动' : '', live.manual);
    $('live-ico').innerHTML = cur && cur.img ? '<img alt="" draggable="false" src="' + text(propImg(cur.img)) + '">' : svg('live');
    row.title = live.manual ? '手动选的状态，社区广场同步显示；点开可恢复自动识别' : '由系统自动识别，社区广场同步显示；点开可手动指定';
    const list = $('live-list'); list.textContent = '';
    for (const item of live.items) {
      const active = live.current === item.id;
      const b = button('item' + (active ? ' on' : ''), '<span class="ico"><img alt="" draggable="false"></span><span class="txt">' + text(item.label) + '</span>' + (active ? '<span class="ico tick">' + svg('tick') + '</span>' : ''),
        () => api.act({ type: 'liveStatus', status: active && live.manual ? '' : item.id }),
        { role: 'menuitemradio', 'aria-checked': String(active), 'data-k': 'live-' + item.id, title: active && live.manual ? '点击恢复自动识别' : '切换为「' + item.label + '」（同步广场）' });
      b.querySelector('img').src = propImg(item.img);
      list.appendChild(b);
    }
    const auto = $('live-auto');
    auto.disabled = !live.manual;
    auto.setAttribute('aria-checked', String(!live.manual));
    auto.querySelector('.txt').textContent = live.manual ? '恢复自动识别' : '正在自动识别';
    setHint($('live-auto-hint'), live.manual ? '' : '✓', true);
  }

  function render(s) {
    state = s;
    const focusedKey = document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-k');
    $('avatar').src = s.role.preview || '';
    $('name').textContent = s.role.name || '桌宠';
    $('status').textContent = s.status || '';
    $('status').title = s.status || '';
    renderQuick(s);
    renderLive(s);
    const actions = $('actions'); actions.textContent = '';
    for (const a of s.actions || []) actions.appendChild(button('item', '<span class="ico">' + svg(ACTION_ICON[a.action] || 'reply') + '</span><span class="txt">' + text(a.label) + '</span>', () => api.act({ type: 'action', action: a.action }), { role: 'menuitem', 'data-k': 'a-' + a.action }));
    $('actions-row').hidden = !(s.actions || []).length;
    const modes = $('modes'); modes.textContent = '';
    for (const m of s.modes || []) modes.appendChild(button(m.id === s.mode ? 'on' : '', text(m.label), () => api.act({ type: 'mode', mode: m.id }), { role: 'radio', 'aria-checked': String(m.id === s.mode), title: m.hint || '', 'data-k': 'm-' + m.id }));
    const modeNow = (s.modes || []).find(m => m.id === s.mode);
    $('talk-txt').textContent = modeNow ? '说话：' + modeNow.label : '说话';
    setHint($('talk-hint'), talkHint(s), true);
    $('focus').classList.toggle('on', !!s.focus);
    $('focus').setAttribute('aria-checked', String(!!s.focus));
    $('focus').querySelector('.txt').textContent = s.focusText || '专注 25 分钟';
    $('quiet-hour').classList.toggle('on', !!s.quietHour);
    $('quiet-hour').setAttribute('aria-checked', String(!!s.quietHour));
    $('quiet-hour').querySelector('.txt').textContent = s.quietHour && s.quietUntilText ? '安静到 ' + s.quietUntilText : '安静一小时';
    $('silent-today').classList.toggle('on', !!s.silentToday);
    $('silent-today').setAttribute('aria-checked', String(!!s.silentToday));
    $('notice-only').classList.toggle('on', !!s.noticeOnly);
    $('notice-only').setAttribute('aria-checked', String(!!s.noticeOnly));
    $('always-top').classList.toggle('on', s.alwaysTop !== false);
    $('always-top').setAttribute('aria-checked', String(s.alwaysTop !== false));
    // 摸它时有声音（#162）：放在头部右上角的小喇叭，开着是蓝色带声波、关着是灰色打叉，悬停写清现在开没开。
    $('sound-touch').classList.toggle('on', s.soundTouch === true);
    $('sound-touch').setAttribute('aria-checked', String(s.soundTouch === true));
    $('sound-touch').title = s.soundTouch === true ? '摸它时有声音：已开（点一下关掉；安静、开会、全屏时自动不响）' : '摸它时有声音：已关（点一下打开）';
    $('sound-touch').querySelector('.ico').innerHTML = svg(s.soundTouch === true ? 'sound' : 'mute');
    const roles = $('roles'); roles.textContent = '';
    for (const r of s.roles || []) {
      const b = button(r.id === s.role.id ? 'on' : '', '<img alt="">', () => api.act({ type: 'role', role: r.id }), { title: r.name, 'aria-label': '换成' + r.name, 'data-k': 'r-' + r.id });
      b.querySelector('img').src = r.preview || '';
      roles.appendChild(b);
    }
    if (s.moreRoles) roles.appendChild(button('more', '更多形象 ›', () => api.act({ type: 'settings', tab: 'pet' }), { title: '在助理设置里下载更多形象', 'data-k': 'r-more' }));
    $('roles-ico').innerHTML = s.role.preview ? '<img alt="" draggable="false" src="' + text(s.role.preview) + '">' : svg('heart');
    setHint($('roles-hint'), s.role.name || '', false);
    // 开关、换档、换状态后菜单留着、内容整块重画：保持二级菜单开着、键盘焦点留在原来那一项上。
    if (openFly) placeFly();
    // 原来那一项变成不可点（如键盘点「恢复自动识别」后它变灰）：焦点落到二级菜单里当前选中的那一项，键盘还能接着走（复审 P1-2）。
    if (focusedKey) {
      const el = document.querySelector('[data-k="' + focusedKey + '"]');
      if (el && !el.disabled && el.offsetParent !== null) el.focus();
      else if (openFly) { const fly = $(openFly); const next = fly.querySelector('.item.on:not(:disabled)') || focusables(fly)[0]; if (next) next.focus(); else closeFly(true); }
    }
    // 先同步报一次高度（复审 r2 P1-3）：冷启动时第一次 render 发生在窗口还藏着的时候，藏着的窗口不跑 requestAnimationFrame，
    // 只靠下一帧上报会让主进程先按初始高度亮出被截断、带滚动条的菜单再跳高。下一帧再报一次，兜住图片等晚到的排版变化。
    const box = () => ({ width: Math.ceil(document.body.scrollWidth), height: Math.ceil(card.scrollHeight + 28) });
    api.size(box());
    requestAnimationFrame(() => api.size({ width: Math.ceil(document.body.scrollWidth), height: Math.ceil(card.scrollHeight + 28) }));
  }

  // ---------- 二级菜单 ----------
  const rows = () => [...card.querySelectorAll('.item.sub')];
  const rowOf = id => rows().find(r => r.getAttribute('data-fly') === id);
  function placeFly() {
    const fly = openFly && $(openFly), row = openFly && rowOf(openFly);
    if (!fly || !row) return;
    const cardBox = card.getBoundingClientRect(), rowBox = row.getBoundingClientRect();
    const w = fly.offsetWidth || 220, gap = 4;
    // 默认按主进程给的方向；窗口被挤到屏幕边、那一侧放不下时换到另一侧。
    let side = flySide;
    if (side === 'right' && cardBox.right + gap + w > window.innerWidth) side = 'left';
    if (side === 'left' && cardBox.left - gap - w < 0) side = 'right';
    fly.style.left = Math.round(side === 'right' ? cardBox.right + gap : cardBox.left - gap - w) + 'px';
    const h = fly.offsetHeight;
    const top = Math.max(10, Math.min(window.innerHeight - 18 - h, rowBox.top - 6));
    fly.style.top = Math.round(top) + 'px';
    fly.dataset.side = side;
  }
  function openFlyout(id, focusFirst) {
    clearTimeout(closeTimer); closeTimer = null;
    if (openFly !== id) {
      if (openFly) { $(openFly).hidden = true; const old = rowOf(openFly); if (old) { old.classList.remove('open'); old.setAttribute('aria-expanded', 'false'); } }
      openFly = id;
      $(id).hidden = false;
      const row = rowOf(id);
      row.classList.add('open'); row.setAttribute('aria-expanded', 'true');
      placeFly();
    }
    if (focusFirst) { const first = focusables($(id))[0]; if (first) first.focus(); }
  }
  function closeFly(refocus) {
    clearTimeout(closeTimer); closeTimer = null;
    if (!openFly) return;
    const row = rowOf(openFly);
    $(openFly).hidden = true;
    openFly = null;
    if (row) { row.classList.remove('open'); row.setAttribute('aria-expanded', 'false'); if (refocus) row.focus(); }
  }
  const focusables = root => [...root.querySelectorAll('.head-sound, .item, .seg button, .roles button')].filter(el => !el.disabled && !el.hidden && el.offsetParent !== null);

  for (const row of rows()) {
    const id = row.getAttribute('data-fly');
    row.addEventListener('mouseenter', () => openFlyout(id, false));
    // 点击：鼠标点开（悬停已开的就留着）；键盘回车（detail 为 0）打开并把焦点移进去。
    row.addEventListener('click', e => openFlyout(id, e.detail === 0));
  }
  // 鼠标移到主卡片别的行上：稍等一下再关，斜着划向二级菜单时路过的行不会把它关掉。
  card.addEventListener('mouseover', e => {
    if (!openFly) return;
    const item = e.target.closest && e.target.closest('.item, .head-sound');
    if (!item || item.classList.contains('sub')) return;
    if (!closeTimer) closeTimer = setTimeout(() => { closeTimer = null; closeFly(); }, 220);
  });
  for (const fly of document.querySelectorAll('.fly')) fly.addEventListener('mouseenter', () => { clearTimeout(closeTimer); closeTimer = null; });
  // 点到卡片和二级菜单外面的透明处：和点菜单外一样收起。
  document.addEventListener('mousedown', e => { if (!e.target.closest || !e.target.closest('.card, .fly')) api.act({ type: 'close' }); });

  $('focus').addEventListener('click', () => api.act({ type: 'focus', value: !(state && state.focus) }));
  $('quiet-hour').addEventListener('click', () => api.act({ type: 'quietHour', value: !(state && state.quietHour) }));
  $('silent-today').addEventListener('click', () => api.act({ type: 'silentToday', value: !(state && state.silentToday) }));
  $('notice-only').addEventListener('click', () => api.act({ type: 'showMode', value: !(state && state.noticeOnly) }));
  $('always-top').addEventListener('click', () => api.act({ type: 'alwaysTop', value: !(state && state.alwaysTop !== false) }));
  $('sound-touch').addEventListener('click', () => api.act({ type: 'soundTouch', value: !(state && state.soundTouch === true) }));
  $('live-auto').addEventListener('click', () => { if (state && state.liveStatus && state.liveStatus.manual) api.act({ type: 'liveStatus', status: '' }); });
  $('open-settings').addEventListener('click', () => api.act({ type: 'settings', tab: 'pet' }));
  $('hide-pet').addEventListener('click', () => api.act({ type: 'hide' }));
  for (const [id, k] of [['focus', 't-focus'], ['quiet-hour', 't-quiet'], ['silent-today', 't-silent'], ['notice-only', 't-notice'], ['always-top', 't-top'], ['sound-touch', 'h-sound'], ['live-auto', 'live-auto'], ['open-settings', 'settings'], ['hide-pet', 'hide']]) $(id).setAttribute('data-k', k);
  for (const row of rows()) row.setAttribute('data-k', 'row-' + row.id);

  // 键盘：上下在当前这一层里移动；朝二级菜单那一侧的方向键或回车打开并进入；反方向或 Esc 退回上一层；在主卡片按 Esc 收起菜单。
  document.addEventListener('keydown', e => {
    const inFly = openFly && $(openFly).contains(document.activeElement);
    const side = (openFly && $(openFly).dataset.side) || flySide;
    const into = side === 'left' ? 'ArrowLeft' : 'ArrowRight';
    const back = side === 'left' ? 'ArrowRight' : 'ArrowLeft';
    if (e.key === 'Escape') { if (inFly) { closeFly(true); e.preventDefault(); } else api.act({ type: 'close' }); return; }
    const cur = document.activeElement;
    // 二级菜单里横排的「活泼 / 温和 / 安静」和形象头像：左右键在组内移动，到头再按反方向才退回上一层（复审 P2-2）。
    const group = inFly && cur && cur.parentElement && cur.parentElement.matches('.seg, .roles') ? [...cur.parentElement.querySelectorAll('button')] : null;
    if (group && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const next = group[group.indexOf(cur) + (e.key === 'ArrowRight' ? 1 : -1)];
      if (next) { next.focus(); e.preventDefault(); return; }
    }
    if (inFly && e.key === back) { closeFly(true); e.preventDefault(); return; }
    if (!inFly && e.key === into && cur && cur.classList && cur.classList.contains('sub')) { openFlyout(cur.getAttribute('data-fly'), true); e.preventDefault(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = focusables(inFly ? $(openFly) : card);
    const i = items.indexOf(cur);
    const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    if (next) { next.focus(); next.scrollIntoView?.({ block: 'nearest' }); e.preventDefault(); }
  });

  api.onState(s => { render(s); });
  api.onHidden(() => closeFly());
  api.onOpen(origin => {
    flySide = origin && origin.fly === 'left' ? 'left' : 'right';
    cardLeft = Math.max(0, Number(origin && origin.cardLeft) || 0);
    card.style.marginLeft = (cardLeft + 14) + 'px';
    closeFly();
    card.style.setProperty('--ox', origin && origin.right ? '100%' : '0');
    card.style.setProperty('--oy', origin && origin.up ? '100%' : '0');
    card.classList.remove('in'); void card.offsetWidth; card.classList.add('in');
    // 每次打开从顶部开始、不留上次的键盘焦点（菜单超高时内部会滚动）。
    card.scrollTop = 0;
    try { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch (_) {}
  });
  window.__hubPetMenuDebug = () => ({ state, height: card.getBoundingClientRect().height, items: card.querySelectorAll('.item').length, openFly, flySide });
  api.ready();
})();
