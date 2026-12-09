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
  };
  const ACTION_ICON = { 'meetings-today': 'calendar', 'meeting-prep': 'prep', 'awaiting-reply': 'reply', 'group-summary': 'group', 'mail-triage': 'mail', 'weekly-report': 'report' };
  const svg = name => '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + (P[name] || '') + '</svg>';
  document.querySelectorAll('[data-i]').forEach(el => { el.innerHTML = svg(el.getAttribute('data-i')); });

  let state = null;

  function button(cls, html, onClick, attrs = {}) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.innerHTML = html;
    for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
    b.addEventListener('click', onClick);
    return b;
  }
  const text = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function render(s) {
    state = s;
    $('avatar').src = s.role.preview || '';
    $('name').textContent = s.role.name || '桌宠';
    $('status').textContent = s.status || '';
    $('status').title = s.status || '';
    const quick = $('quick'); quick.textContent = '';
    for (const q of s.quick || []) quick.appendChild(button('item', '<span class="ico">' + svg(q.icon || 'reply') + '</span><span class="txt">' + text(q.label) + '</span>' + (q.hint ? '<span class="hint">' + text(q.hint) + '</span>' : ''), () => api.act({ type: q.type, ...(q.page ? { page: q.page } : {}) }), { role: 'menuitem' }));
    $('quick-sep').hidden = !(s.quick || []).length;
    const liveWrap = $('live-wrap');
    if (s.liveStatus && Array.isArray(s.liveStatus.items) && s.liveStatus.items.length) {
      liveWrap.hidden = false;
      const autoBtn = $('live-auto');
      autoBtn.textContent = s.liveStatus.manual ? '恢复自动' : '自动识别';
      autoBtn.classList.toggle('manual', !!s.liveStatus.manual);
      autoBtn.disabled = !s.liveStatus.manual;
      const grid = $('live-grid'); grid.textContent = '';
      for (const item of s.liveStatus.items) {
        const active = s.liveStatus.current === item.id;
        const b = button(active ? 'on' : '', '<img alt="" draggable="false"><span>' + text(item.label) + '</span>',
          () => api.act({ type: 'liveStatus', status: active && s.liveStatus.manual ? '' : item.id }),
          { role: 'radio', 'aria-checked': String(active), title: active && s.liveStatus.manual ? '点击恢复自动识别' : '切换为「' + item.label + '」（同步广场）' });
        b.querySelector('img').src = '../assets/community/props/' + item.img + '.webp';
        grid.appendChild(b);
      }
    } else {
      liveWrap.hidden = true;
    }
    const actions = $('actions'); actions.textContent = '';
    for (const a of s.actions || []) actions.appendChild(button('item', '<span class="ico">' + svg(ACTION_ICON[a.action] || 'reply') + '</span><span class="txt">' + text(a.label) + '</span>', () => api.act({ type: 'action', action: a.action }), { role: 'menuitem' }));
    const modes = $('modes'); modes.textContent = '';
    for (const m of s.modes || []) modes.appendChild(button(m.id === s.mode ? 'on' : '', text(m.label), () => api.act({ type: 'mode', mode: m.id }), { role: 'radio', 'aria-checked': String(m.id === s.mode), title: m.hint || '' }));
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
      const b = button(r.id === s.role.id ? 'on' : '', '<img alt="">', () => api.act({ type: 'role', role: r.id }), { title: r.name, 'aria-label': '换成' + r.name });
      b.querySelector('img').src = r.preview || '';
      roles.appendChild(b);
    }
    if (s.moreRoles) roles.appendChild(button('more', '更多形象 ›', () => api.act({ type: 'settings', tab: 'pet' }), { title: '在助理设置里下载更多形象' }));
    requestAnimationFrame(() => api.size({ width: Math.ceil(document.body.scrollWidth), height: Math.ceil(card.scrollHeight + 28) }));
  }

  $('focus').addEventListener('click', () => api.act({ type: 'focus', value: !(state && state.focus) }));
  $('quiet-hour').addEventListener('click', () => api.act({ type: 'quietHour', value: !(state && state.quietHour) }));
  $('silent-today').addEventListener('click', () => api.act({ type: 'silentToday', value: !(state && state.silentToday) }));
  $('notice-only').addEventListener('click', () => api.act({ type: 'showMode', value: !(state && state.noticeOnly) }));
  $('always-top').addEventListener('click', () => api.act({ type: 'alwaysTop', value: !(state && state.alwaysTop !== false) }));
  $('sound-touch').addEventListener('click', () => api.act({ type: 'soundTouch', value: !(state && state.soundTouch === true) }));
  $('live-auto').addEventListener('click', () => { if (state && state.liveStatus && state.liveStatus.manual) api.act({ type: 'liveStatus', status: '' }); });
  $('open-settings').addEventListener('click', () => api.act({ type: 'settings', tab: 'pet' }));
  $('hide-pet').addEventListener('click', () => api.act({ type: 'hide' }));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { api.act({ type: 'close' }); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...document.querySelectorAll('.head-sound, .item, .live-grid button, .seg button, .roles button')];
    const i = items.indexOf(document.activeElement);
    const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    if (next) { next.focus(); next.scrollIntoView?.({ block: 'nearest' }); e.preventDefault(); }
  });

  api.onState(s => { render(s); });
  api.onOpen(origin => {
    card.style.setProperty('--ox', origin && origin.right ? '100%' : '0');
    card.style.setProperty('--oy', origin && origin.up ? '100%' : '0');
    card.classList.remove('in'); void card.offsetWidth; card.classList.add('in');
    // 每次打开从顶部开始、不留上次的键盘焦点（菜单超高时内部会滚动）。
    card.scrollTop = 0;
    try { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch (_) {}
  });
  window.__hubPetMenuDebug = () => ({ state, height: card.getBoundingClientRect().height, items: document.querySelectorAll('.item').length });
  api.ready();
})();
